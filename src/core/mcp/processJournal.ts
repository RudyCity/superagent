/**
 * processJournal.ts — Real-time persistent process and session registry for Superagent CLI & Server.
 *
 * Allows MCP servers, background daemons, and external tools to discover all live running
 * Superagent interactive CLI sessions, servers, and multi-agent workers across the machine
 * with deep runtime visibility (current prompt/task, active tool, status, model, tokens, recent logs).
 */

import fs from "fs";
import path from "path";
import { getMcpWorkspacePath } from "./tools/workspaceContext.js";
import { getRootConfigDir } from "../config/paths.js";
import {
  subagentInstances,
  backgroundTasks,
  masterAgentRef,
  getProcessActivity,
  subscribeToProcessActivity,
  masterPromptTokens,
  masterCompletionTokens,
  getActiveToolOutput,
} from "../tools/state.js";
import { getCurrentCommandLogPath } from "../tools/commandLogger.js";

export interface ActiveProcessSuperagent {
  id: string;
  role: string;
  branch: string;
  status: string;
  task?: string;
  worktreePath?: string;
  historyFilePath?: string;
}

export interface ActiveProcessEntry {
  pid: number;
  mode: "single" | "multi" | "server" | "mcp" | "cli";
  workingDirectory: string;
  startedAt: number;
  lastHeartbeat: number;
  isAgentRunning?: boolean;
  currentTask?: string;
  currentTaskStep?: string;
  currentTaskStatus?: "in_progress" | "pending" | "completed" | "none";
  currentTool?: string;
  currentStatus?: string;
  sessionId?: string;
  model?: string;
  promptTokens?: number;
  completionTokens?: number;
  activeSuperagents?: ActiveProcessSuperagent[];
  activeSubagents?: Array<{ id: string; typeName: string; role: string; status: string; prompt?: string }>;
  backgroundTaskCount?: number;
  recentLogs?: string[];
  currentCommandLogPath?: string;
  activeToolOutput?: string;
}

function getProcessJournalPath(): string {
  return path.join(getRootConfigDir(), "active-processes.json");
}

export function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    return err.code === "EPERM"; // Process exists but we don't have permission to signal it
  }
}

/**
 * Parent-session resolution walks every history directory with a synchronous
 * stat, which costs milliseconds on Windows with a long session history.
 * Cache the outcome per session id so the periodic journal heartbeat reads it
 * instead of rescanning the tree, and refresh at most once per TTL.
 */
const parentSessionCache = new Map<string, { value: string | null; at: number }>();
const PARENT_SESSION_CACHE_TTL_MS = 60_000;

export function resolveRootSessionId(sessionId: string): string | undefined {
  const cached = parentSessionCache.get(sessionId);
  const now = Date.now();
  if (cached && now - cached.at < PARENT_SESSION_CACHE_TTL_MS) {
    return cached.value ?? undefined;
  }

  let rootSessionId: string | undefined;
  try {
    const historyRoot = path.join(getRootConfigDir(), "history");
    for (const m of ["single", "multi"]) {
      const modeDir = path.join(historyRoot, m);
      if (!fs.existsSync(modeDir)) continue;
      const parents = fs.readdirSync(modeDir);
      for (const parent of parents) {
        const subDir = path.join(modeDir, parent, "subagents", sessionId);
        if (fs.existsSync(subDir)) {
          rootSessionId = parent;
          break;
        }
      }
      if (rootSessionId) break;
    }
  } catch {}

  // Long-lived servers see many session ids; keep the cache bounded.
  if (parentSessionCache.size > 512) parentSessionCache.clear();
  parentSessionCache.set(sessionId, { value: rootSessionId ?? null, at: now });
  return rootSessionId;
}

export function normalizeProcessSession(
  entry: ActiveProcessEntry,
  resolveParent: boolean = true
): { entry: ActiveProcessEntry; changed: boolean } {
  let changed = false;

  // If the session is a subagent session, report its parent session id so
  // observers attribute activity to the main terminal.
  if (resolveParent && entry.sessionId) {
    const rootSessionId = resolveRootSessionId(entry.sessionId);
    if (rootSessionId && entry.sessionId !== rootSessionId) {
      entry.sessionId = rootSessionId;
      changed = true;
    }
  }

  return { entry, changed };
}

export function loadActiveProcesses(): ActiveProcessEntry[] {
  try {
    const filePath = getProcessJournalPath();
    if (!fs.existsSync(filePath)) return [];
    const content = fs.readFileSync(filePath, "utf-8");
    const list = JSON.parse(content);
    if (!Array.isArray(list)) return [];

    const now = Date.now();
    const alive: ActiveProcessEntry[] = [];
    let dirty = false;

    for (const item of list) {
      if (item && typeof item.pid === "number") {
        // Drop processes that died or haven't sent a heartbeat in > 20 seconds
        if (isPidAlive(item.pid) && now - (item.lastHeartbeat || 0) < 20000) {
          // Only this process can resolve its own subagent parent, and only it
          // needs to: readers want the recorded session id, not a rescan of
          // every history directory for foreign PIDs.
          const { entry, changed } = normalizeProcessSession(item, item.pid === process.pid);
          if (changed) dirty = true;
          alive.push(entry);
        } else {
          dirty = true;
        }
      }
    }

    if (dirty) {
      saveActiveProcesses(alive);
    }
    return alive;
  } catch {
    return [];
  }
}

let persistedPayload: string | null = null;

function saveActiveProcesses(list: ActiveProcessEntry[]): void {
  try {
    const payload = JSON.stringify(list, null, 2);
    // Activity bursts re-render the same journal rows; rewriting an identical
    // file is pure disk work with no observable effect.
    if (payload === persistedPayload) return;
    const filePath = getProcessJournalPath();
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, payload, "utf-8");
    persistedPayload = payload;
  } catch {}
}

let heartbeatTimer: NodeJS.Timeout | null = null;
let globalTriggerUpdate: (() => void) | null = null;

// Activity updates arrive in bursts (streaming tokens, retry banners, tool
// progress). Each one used to re-read the journal, rescan session directories
// and rewrite the file, so a process that looked idle still paid that cost many
// times per second. Collapse bursts into one write per interval; the heartbeat
// keeps its own cadence so external readers never see a stale row.
const MIN_UPDATE_INTERVAL_MS = 1000;
let pendingUpdateTimer: NodeJS.Timeout | null = null;
let lastUpdateAt = 0;

export function triggerProcessUpdate(): void {
  try {
    globalTriggerUpdate?.();
  } catch {}
}

export function registerCurrentProcess(mode: "single" | "multi" | "server" | "mcp" | "cli"): void {
  const pid = process.pid;
  const cwd = getMcpWorkspacePath();
  const startedAt = Date.now();
  // Idle heartbeat economy: readers drop rows whose heartbeat is >20s old,
  // so a heartbeat tick whose payload (ignoring lastHeartbeat) is unchanged
  // only needs a real journal write every 5th tick (~10s) instead of every
  // 2s. Activity-triggered updates always write immediately.
  let lastHeartbeatSignature = "";
  let idleHeartbeatTicks = 0;

  const runUpdate = (trigger: "activity" | "heartbeat" = "activity") => {
    lastUpdateAt = Date.now();
    try {
      // The 3-tier registry is retired; the field stays in the journal shape so
      // readers of older journal rows keep working, and new rows report none.
      const activeSuperagents: any[] = [];

      const activeSubagents = [...subagentInstances.values()].map((s) => ({
        id: s.id,
        typeName: s.typeName,
        role: s.role,
        status: s.status,
        prompt: s.prompt,
      }));

      const activity = getProcessActivity();
      const isRunning =
        activity.isAgentRunning ||
        (masterAgentRef ? (masterAgentRef.isAgentRunning?.() ?? false) : false);

      const entry: ActiveProcessEntry = {
        pid,
        mode,
        workingDirectory: activity.workingDirectory || cwd,
        startedAt,
        lastHeartbeat: Date.now(),
        isAgentRunning: isRunning,
        currentTask: activity.currentTask,
        currentTaskStatus: activity.currentTaskStatus || (isRunning ? "in_progress" : "pending"),
        currentTool: activity.currentTool,
        sessionId: masterAgentRef?.sessionId || (masterAgentRef?.getSessionId ? masterAgentRef.getSessionId() : undefined) || activity.sessionId,
        model: activity.model,
        promptTokens: activity.promptTokens || masterPromptTokens,
        completionTokens: activity.completionTokens || masterCompletionTokens,
        activeSuperagents,
        activeSubagents,
        backgroundTaskCount: backgroundTasks.size,
        recentLogs: (activity.recentLogs || []).slice(-30),
        currentCommandLogPath: getCurrentCommandLogPath(),
        activeToolOutput: getActiveToolOutput() || undefined,
      };

      const { entry: normalizedEntry } = normalizeProcessSession(entry);
      const signature = JSON.stringify({ ...normalizedEntry, lastHeartbeat: 0 });
      if (trigger === "heartbeat" && signature === lastHeartbeatSignature && ++idleHeartbeatTicks < 5) {
        return;
      }
      idleHeartbeatTicks = 0;
      lastHeartbeatSignature = signature;
      const currentList = loadActiveProcesses().filter((p) => p.pid !== pid);
      currentList.push(normalizedEntry);
      saveActiveProcesses(currentList);
    } catch {}
  };

  const requestUpdate = () => {
    try {
      if (pendingUpdateTimer) return;
      const wait = lastUpdateAt + MIN_UPDATE_INTERVAL_MS - Date.now();
      if (wait <= 0) {
        runUpdate();
        return;
      }
      pendingUpdateTimer = setTimeout(() => {
        pendingUpdateTimer = null;
        runUpdate();
      }, wait);
      pendingUpdateTimer.unref?.();
    } catch {}
  };

  globalTriggerUpdate = requestUpdate;
  runUpdate();

  // Read-your-write is preserved through the coalescing window: the trailing
  // update always lands, it just does not repeat the full journal reload for
  // every event in the burst.
  subscribeToProcessActivity(() => requestUpdate());

  if (!heartbeatTimer) {
    heartbeatTimer = setInterval(() => runUpdate("heartbeat"), 2000);
    heartbeatTimer.unref();
  }

  // Start IPC mailbox listener so external MCP tools and agents can steer or pause this process
  try {
    import("../ipc/processMailbox.js").then(({ startMailboxListener }) => {
      startMailboxListener(pid, (env) => {
        try {
          if (env.type === "message" && env.message) {
            if (masterAgentRef) {
              if (masterAgentRef.isAgentRunning?.()) {
                masterAgentRef.queueMessage(env.message);
              } else if (masterAgentRef.sendMessage) {
                masterAgentRef.sendMessage(env.message).catch(() => {});
              }
            }
          } else if (env.type === "pause") {
            if (masterAgentRef?.pause) {
              masterAgentRef.pause();
            } else if (masterAgentRef) {
              masterAgentRef.isPaused = true;
            }
          } else if (env.type === "resume") {
            if (masterAgentRef?.resume) {
              masterAgentRef.resume();
            } else if (masterAgentRef) {
              masterAgentRef.isPaused = false;
            }
          } else if (env.type === "interrupt") {
            if (masterAgentRef?.abort) {
              masterAgentRef.abort();
            }
          }
        } catch (err) {
          console.error("[processJournal] Error handling mailbox envelope:", err);
        }
      });
    }).catch(() => {});
  } catch {}

  const cleanup = () => {
    try {
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      if (pendingUpdateTimer) {
        clearTimeout(pendingUpdateTimer);
        pendingUpdateTimer = null;
      }
      const remaining = loadActiveProcesses().filter((p) => p.pid !== pid);
      saveActiveProcesses(remaining);
      // Process exit cannot await an asynchronous import. Delete only
      // this PID's mailbox; never an unrelated instance.
      const ownMailbox = path.join(getRootConfigDir(), "ipc", pid + ".json");
      try { fs.rmSync(ownMailbox, { force: true }); } catch {}
    } catch {}
  };

  process.on("exit", cleanup);
  process.on("SIGINT", cleanup);
  process.on("SIGTERM", cleanup);
}
