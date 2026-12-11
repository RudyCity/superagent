import path from "path";
import fs from "fs";
import { getGlobalConfigDir, ensureGlobalConfigDir, getRootConfigDir, getWorkspaceTasksFilePath, getWorkspaceId } from "../config/paths.js";
import { 
  BackgroundTask, 
  TaskChangeListener, 
  ActiveOutputListener, 
  ScheduleJob, 
  SubagentType, 
  SubagentInstance, 
  QuestionHandler 
} from "./types.js";
import { saveWorkspaceTaskToDb, getWorkspaceTasksFromDb, deleteWorkspaceTaskFromDb, deleteWorkspaceDataFromDb } from "../storage/historyWorkspaces.js";
import { resolveCarriageReturns } from "../../utils/terminalStream.js";

let backgroundTasksHydrated = false;
let backgroundTasksHydrating = false;
let backgroundTaskSyncStarted = false;

function startBackgroundTaskSync(): void {
  if (backgroundTaskSyncStarted || isTestEnv) return;
  backgroundTaskSyncStarted = true;
  setInterval(loadAndSyncPersistedTasks, 3000).unref();
  setInterval(cleanupStaleInstances, 5 * 60 * 1000).unref();
  setTimeout(() => { cleanupStaleWorkspaceDirs(); }, 5000).unref();
  setInterval(cleanupStaleWorkspaceDirs, 24 * 60 * 60 * 1000).unref();
}

function ensureBackgroundTasksHydrated(): void {
  if (backgroundTasksHydrated || backgroundTasksHydrating) return;
  if (isTestEnv) {
    backgroundTasksHydrated = true;
    return;
  }
  backgroundTasksHydrating = true;
  try {
    loadAndSyncPersistedTasks();
  } catch {
    // Hydration is best-effort; in-memory state remains usable.
  } finally {
    backgroundTasksHydrating = false;
    backgroundTasksHydrated = true;
  }
}

class BackgroundTasksMap extends Map<string, BackgroundTask> {
  override get(key: string): BackgroundTask | undefined {
    ensureBackgroundTasksHydrated();
    return super.get(key);
  }
  override has(key: string): boolean {
    ensureBackgroundTasksHydrated();
    return super.has(key);
  }
  override set(key: string, value: BackgroundTask): this {
    ensureBackgroundTasksHydrated();
    return super.set(key, value);
  }
  override delete(key: string): boolean {
    ensureBackgroundTasksHydrated();
    return super.delete(key);
  }
  override clear(): void {
    ensureBackgroundTasksHydrated();
    super.clear();
  }
  override entries() {
    ensureBackgroundTasksHydrated();
    return super.entries();
  }
  override keys() {
    ensureBackgroundTasksHydrated();
    return super.keys();
  }
  override values() {
    ensureBackgroundTasksHydrated();
    return super.values();
  }
  override forEach(callbackfn: (value: BackgroundTask, key: string, map: Map<string, BackgroundTask>) => void, thisArg?: unknown): void {
    ensureBackgroundTasksHydrated();
    super.forEach(callbackfn, thisArg);
  }
  override get size(): number {
    ensureBackgroundTasksHydrated();
    return super.size;
  }
  override [Symbol.iterator]() {
    ensureBackgroundTasksHydrated();
    return super[Symbol.iterator]();
  }
}

export const backgroundTasks = new BackgroundTasksMap();
export const taskChangeListeners = new Set<TaskChangeListener>();
export const activeOutputListeners = new Set<ActiveOutputListener>();
export let activeToolOutput = "";
let activeOutputThrottleTimer: ReturnType<typeof setTimeout> | null = null;
const ACTIVE_OUTPUT_THROTTLE_MS = 50;

interface PersistedTask {
  id: string;
  command: string;
  pid: number;
  logPath?: string;
  isDetachedWindow?: boolean;
  windowLabel?: string;
  autoRetry?: boolean;
  onExit?: string;
  hasExited: boolean;
  exitCode?: number | null;
  completedAt?: number;
  isHidden?: boolean;
  cwd?: string;
}

// Global flag to prevent re-entrant calls to loadAndSyncPersistedTasks
let isSyncing = false;
let legacyWorkspaceTasksMigrated = false;

export function resetWorkspaceTasksMigrationFlag(): void {
  legacyWorkspaceTasksMigrated = false;
}

function migrateGlobalTasksToWorkspace(): void {
  try {
    const rootDir = getRootConfigDir();
    const legacyPath = path.join(rootDir, "background-tasks.json");
    if (!fs.existsSync(legacyPath)) return;

    const content = fs.readFileSync(legacyPath, "utf-8");
    const allTasks = JSON.parse(content) as PersistedTask[];
    const cwd = process.cwd();

    const mine = allTasks.filter((t) => {
      if (!t.cwd) return false;
      try {
        let p = path.resolve(cwd);
        let c = path.resolve(t.cwd);
        if (process.platform === "win32") { p = p.toLowerCase(); c = c.toLowerCase(); }
        const rel = path.relative(p, c);
        return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
      } catch { return false; }
    });

    if (mine.length > 0) {
      const workspaceId = getWorkspaceId();
      for (const t of mine) {
        saveWorkspaceTaskToDb(workspaceId, t);
      }
    }

    fs.unlinkSync(legacyPath);
  } catch {
    // Migration is best-effort
  }
}

function migrateWorkspaceTasksToSqlite(): void {
  if (legacyWorkspaceTasksMigrated) return;

  migrateGlobalTasksToWorkspace();

  const tasksFilePath = getWorkspaceTasksFilePath();
  if (fs.existsSync(tasksFilePath)) {
    try {
      const content = fs.readFileSync(tasksFilePath, "utf-8");
      const list = JSON.parse(content) as PersistedTask[];
      const workspaceId = getWorkspaceId();
      for (const t of list) {
        saveWorkspaceTaskToDb(workspaceId, t);
      }
      fs.unlinkSync(tasksFilePath);
      const lockPath = tasksFilePath + ".lock";
      if (fs.existsSync(lockPath)) {
        fs.unlinkSync(lockPath);
      }
    } catch {}
  }
  legacyWorkspaceTasksMigrated = true;
}

export function savePersistedTasks(): void {
  migrateWorkspaceTasksToSqlite();

  try {
    const workspaceId = getWorkspaceId();
    for (const [id, task] of backgroundTasks.entries()) {
      if (task.hasExited && !task.completedAt) {
        task.completedAt = Date.now();
      }
      saveWorkspaceTaskToDb(workspaceId, {
        id: task.id,
        command: task.command,
        pid: task.process?.pid || 0,
        logPath: task.logPath,
        isDetachedWindow: task.isDetachedWindow,
        windowLabel: task.windowLabel,
        autoRetry: task.autoRetry,
        onExit: task.onExit,
        hasExited: !!task.hasExited,
        exitCode: task.exitCode,
        completedAt: task.completedAt,
        isHidden: task.isHidden,
        cwd: task.cwd,
      });
    }
  } catch (err) {
    // Ignore errors
  }
}

export function loadAndSyncPersistedTasks(): void {
  if (isSyncing) return;
  backgroundTasksHydrated = true;
  startBackgroundTaskSync();
  isSyncing = true;

  try {
    migrateWorkspaceTasksToSqlite();

    const workspaceId = getWorkspaceId();
    const list = getWorkspaceTasksFromDb(workspaceId);
    let changed = false;

    for (const item of list) {
      let isAlive = false;
      const alreadyExited = item.hasExited || !!item.completedAt || (item.exitCode !== null && item.exitCode !== undefined);
      if (alreadyExited) {
        // Once marked exited or completed in storage, the task never comes back to life.
        // Never query process.kill(pid, 0) because recycled PIDs in OS will falsely match.
        isAlive = false;
      } else if (item.pid > 0) {
        try {
          process.kill(item.pid, 0);
          isAlive = true;
        } catch (e: any) {
          isAlive = (e.code === "EPERM");
        }
      } else if (process.env.VITEST && (item.pid === 0 || !item.pid)) {
        isAlive = true;
      }

      const hasExited = alreadyExited || !isAlive;
      const exitCode = hasExited ? (item.exitCode ?? -1) : null;
      const completedAt = hasExited ? (item.completedAt ?? Date.now()) : undefined;

      const existing = backgroundTasks.get(item.id);
      if (existing) {
        let itemChanged = false;
        // Once marked exited in memory, a task can never be resurrected by a recycled PID
        const effectiveHasExited = existing.hasExited ? true : hasExited;
        if (existing.hasExited !== effectiveHasExited) {
          existing.hasExited = effectiveHasExited;
          existing.exitCode = exitCode;
          existing.completedAt = completedAt;
          itemChanged = true;
        }
        const expectedHidden = item.isHidden !== undefined ? item.isHidden : (item.id === "rmemory-gateway" ? true : undefined);
        if (existing.isHidden !== expectedHidden) {
          existing.isHidden = expectedHidden;
          itemChanged = true;
        }
        if (itemChanged) {
          changed = true;
        }
      } else {
        if (item.hasExited) {
          continue;
        }
        const restoredTask: BackgroundTask = {
          id: item.id,
          command: item.command,
          process: {
            pid: item.pid,
            killed: hasExited,
            stdin: null,
          },
          output: [],
          logPath: item.logPath,
          hasExited,
          exitCode,
          isDetachedWindow: item.isDetachedWindow,
          windowLabel: item.windowLabel,
          autoRetry: item.autoRetry,
          onExit: item.onExit,
          completedAt,
          isHidden: item.isHidden !== undefined ? item.isHidden : (item.id === "rmemory-gateway" ? true : undefined),
          cwd: item.cwd,
        };
        if (item.logPath && fs.existsSync(item.logPath)) {
          try {
            const logs = fs.readFileSync(item.logPath, "utf-8");
            restoredTask.output = logs.split("\n").map(l => l + "\n").slice(-1000);
          } catch {}
        }
        backgroundTasks.set(item.id, restoredTask);
        changed = true;
      }
    }

    if (changed) {
      for (const [id, task] of backgroundTasks.entries()) {
        if (task.hasExited && !task.completedAt) {
          task.completedAt = Date.now();
        }
        saveWorkspaceTaskToDb(workspaceId, {
          id: task.id,
          command: task.command,
          pid: task.process?.pid || 0,
          logPath: task.logPath,
          isDetachedWindow: task.isDetachedWindow,
          windowLabel: task.windowLabel,
          autoRetry: task.autoRetry,
          onExit: task.onExit,
          hasExited: !!task.hasExited,
          exitCode: task.exitCode,
          completedAt: task.completedAt,
          isHidden: task.isHidden,
          cwd: task.cwd,
        });
      }
    }

    if (changed) {
      setTimeout(() => {
        for (const listener of taskChangeListeners) {
          listener();
        }
      }, 0);
    }
  } catch (err) {
    // Ignore errors
  } finally {
    isSyncing = false;
  }
}

/**
 * Runs one change listener in isolation: a faulty UI/server listener must
 * never abort the state transition that triggered the notification (e.g. a
 * subagent resume whose status already changed would otherwise surface as a
 * tool error and make callers retry the transition).
 */
function notifyListenerSafely(invoke: () => void): void {
  try {
    invoke();
  } catch {
    /* listener faults are contained; the state change above stands */
  }
}

export function subscribeToTasks(listener: TaskChangeListener) {
  ensureBackgroundTasksHydrated();
  taskChangeListeners.add(listener);
  return () => {
    taskChangeListeners.delete(listener);
  };
}

export function notifyTasksChanged() {
  if (!isSyncing) {
    savePersistedTasks();
  }
  for (const listener of taskChangeListeners) {
    notifyListenerSafely(listener);
  }
}

export function subscribeToActiveOutput(listener: ActiveOutputListener) {
  activeOutputListeners.add(listener);
  return () => {
    activeOutputListeners.delete(listener);
  };
}

export function getActiveToolOutput() {
  return activeToolOutput;
}

export function clearActiveToolOutput() {
  activeToolOutput = "";
  // Cancel any pending throttled notification and immediately notify with empty string
  if (activeOutputThrottleTimer) {
    clearTimeout(activeOutputThrottleTimer);
    activeOutputThrottleTimer = null;
  }
  for (const listener of activeOutputListeners) {
    notifyListenerSafely(() => listener(""));
  }
}

export function appendActiveToolOutput(text: string) {
  activeToolOutput += text;
  if (activeToolOutput.includes("\r")) {
    activeToolOutput = resolveCarriageReturns(activeToolOutput);
  }
  const lines = activeToolOutput.split("\n");
  if (lines.length > 100) {
    activeToolOutput = lines.slice(lines.length - 100).join("\n");
  }
  // Throttle UI listener notifications to prevent excessive re-renders
  if (!activeOutputThrottleTimer) {
    activeOutputThrottleTimer = setTimeout(() => {
      activeOutputThrottleTimer = null;
      for (const listener of activeOutputListeners) {
        notifyListenerSafely(() => listener(activeToolOutput));
      }
    }, ACTIVE_OUTPUT_THROTTLE_MS);
  }
}

export const scheduledJobs = new Map<string, ScheduleJob>();
export type ScheduleChangeListener = (jobId: string, prompt: string) => void;
export const scheduleChangeListeners = new Set<ScheduleChangeListener>();

export function subscribeToSchedules(listener: ScheduleChangeListener) {
  scheduleChangeListeners.add(listener);
  return () => {
    scheduleChangeListeners.delete(listener);
  };
}

export function notifyScheduleTriggered(jobId: string, prompt: string) {
  for (const listener of scheduleChangeListeners) {
    notifyListenerSafely(() => listener(jobId, prompt));
  }
}

export const subagentTypes = new Map<string, SubagentType>();
export const subagentInstances = new Map<string, SubagentInstance>();

export type SubagentChangeListener = () => void;
export const subagentChangeListeners = new Set<SubagentChangeListener>();

export function subscribeToSubagents(listener: SubagentChangeListener) {
  subagentChangeListeners.add(listener);
  return () => {
    subagentChangeListeners.delete(listener);
  };
}

export function notifySubagentsChanged() {
  for (const listener of subagentChangeListeners) {
    notifyListenerSafely(listener);
  }
}

export function registerSubagentType(
  name: string,
  description: string,
  systemPrompt: string,
  options?: { toolset?: string; baseType?: string; enableWriteTools?: boolean }
) {
  subagentTypes.set(name, {
    name,
    description,
    systemPrompt,
    toolset: options?.toolset,
    baseType: options?.baseType,
    enableWriteTools: options?.enableWriteTools,
  });
}

export let activeQuestionHandler: QuestionHandler | null = null;

export function registerQuestionHandler(handler: QuestionHandler | null) {
  activeQuestionHandler = handler;
}

export function getActiveQuestionHandler(): QuestionHandler | null {
  return activeQuestionHandler;
}

// ─── Plan Approval ───────────────────────────────────────────────────────────
// The plan gate is intentionally separate from permissions: a plan is a body of
// work, not a single tool call, and must be approved before edits begin.

export interface PlanApprovalDecision {
  approved: boolean;
  feedback?: string;
}

export type PlanApprovalHandler = (
  plan: string,
  title?: string,
  ownerAgent?: any,
) => Promise<PlanApprovalDecision>;

export let activePlanHandler: PlanApprovalHandler | null = null;

export function registerPlanHandler(handler: PlanApprovalHandler | null) {
  activePlanHandler = handler;
}

export function getActivePlanHandler(): PlanApprovalHandler | null {
  return activePlanHandler;
}

// ─── Master Agent Reference ──────────────────────────────────────────────────
// Global reference to the Master Agent instance. Used by Subagents and
// Superagents to route ask_question requests to the Master for answering
// (instead of forwarding directly to the user UI).

export let masterAgentRef: any = null;

export function registerMasterAgent(agent: any | null) {
  masterAgentRef = agent;
}

export function getMasterAgent(): any {
  return masterAgentRef;
}

export let activeDevHook: string | null = null;

export function setActiveDevHookGlobal(name: string | null): void {
  activeDevHook = name;
}

export function getActiveDevHookGlobal(): string | null {
  return activeDevHook;
}


// ─── Superagent Instances ────────────────────────────────────────────────────

export let historicalSuperagentTokens = 0;
export function addHistoricalSuperagentTokens(tokens: number) {
  historicalSuperagentTokens += tokens || 0;
}
export function setHistoricalSuperagentTokens(tokens: number) {
  historicalSuperagentTokens = tokens || 0;
}

export let masterPromptTokens = 0;
export let masterCompletionTokens = 0;
export let lastMasterPromptTokens = 0;

export function addMasterTokens(prompt: number, completion: number) {
  masterPromptTokens += prompt || 0;
  masterCompletionTokens += completion || 0;
  lastMasterPromptTokens = prompt || 0;
}

export function setMasterTokens(prompt: number, completion: number) {
  masterPromptTokens = prompt || 0;
  masterCompletionTokens = completion || 0;
}

export function setLastMasterPromptTokens(prompt: number) {
  lastMasterPromptTokens = prompt || 0;
}

// ─── Master Log Listeners & Process Activity ──────────────────────────────────

export interface ProcessActivity {
  isAgentRunning: boolean;
  currentTask?: string;
  currentTaskStatus?: "in_progress" | "pending" | "completed" | "none";
  currentTool?: string;
  currentStatus?: string;
  sessionId?: string;
  workingDirectory?: string;
  model?: string;
  promptTokens?: number;
  completionTokens?: number;
  recentLogs: string[];
  updatedAt: number;
}

const currentProcessActivity: ProcessActivity = {
  isAgentRunning: false,
  currentStatus: "Idle",
  recentLogs: [],
  updatedAt: Date.now(),
};

export type ProcessActivityListener = (activity: ProcessActivity) => void;
export const processActivityListeners = new Set<ProcessActivityListener>();

export function subscribeToProcessActivity(listener: ProcessActivityListener) {
  processActivityListeners.add(listener);
  return () => {
    processActivityListeners.delete(listener);
  };
}

export function updateProcessActivity(updates: Partial<ProcessActivity>): void {
  Object.assign(currentProcessActivity, updates);
  currentProcessActivity.updatedAt = Date.now();
  for (const listener of processActivityListeners) {
    try {
      listener(currentProcessActivity);
    } catch {}
  }
}

export function getProcessActivity(): ProcessActivity {
  return { ...currentProcessActivity, recentLogs: [...currentProcessActivity.recentLogs] };
}

export function appendProcessLog(msg: string): void {
  if (!msg) return;
  const line = `[${new Date().toISOString()}] ${msg.trim()}`;
  currentProcessActivity.recentLogs.push(line);
  if (currentProcessActivity.recentLogs.length > 100) {
    currentProcessActivity.recentLogs.shift();
  }
}

export type MasterLogListener = (msg: string) => void;
export const masterLogListeners = new Set<MasterLogListener>();

export function subscribeToMasterLogs(listener: MasterLogListener) {
  masterLogListeners.add(listener);
  return () => {
    masterLogListeners.delete(listener);
  };
}

export function appendMasterLog(msg: string) {
  appendProcessLog(msg);
  for (const listener of masterLogListeners) {
    listener(msg);
  }
}

// ─── Execution-Scoped Progress Callbacks (DEEP-04) ───────────────────────────
import { AsyncLocalStorage } from "node:async_hooks";
import { agentLocalStorage } from "../agentLocalStorage.js";

export type ProgressCallback = (event: any) => void;
export const progressStorage = new AsyncLocalStorage<ProgressCallback>();
let fallbackProgressCallback: ProgressCallback | null = null;

export function runWithProgressCallback<T>(callback: ProgressCallback, fn: () => T): T {
  return progressStorage.run(callback, fn);
}

export function registerProgressCallback(callback: ProgressCallback) {
  fallbackProgressCallback = callback;
}

export function getProgressCallback(): ProgressCallback | null {
  const scoped = progressStorage.getStore();
  if (scoped) return scoped;

  const active = agentLocalStorage.getStore();
  if (active && typeof active.onEvent === "function") {
    return (event: any) => active.onEvent(event);
  }

  return fallbackProgressCallback;
}

// ─── Tools Error Log ─────────────────────────────────────────────────────────
// Dedicated log file for tool execution errors across all tiers.

export function appendToolsErrorLog(tier: string, depth: number, toolName: string, message: string, meta?: Record<string, unknown>): void {
  try {
    ensureGlobalConfigDir();
    const logPath = path.join(getGlobalConfigDir(), "superagent-tools.log");
    const timestamp = new Date().toISOString();
    const metaStr = meta && Object.keys(meta).length > 0 ? ` | meta:${JSON.stringify(meta)}` : "";
    const line = `[${timestamp}] [tier:${tier}] [depth:${depth}] [tool:${toolName}] ${message}${metaStr}\n`;
    fs.appendFileSync(logPath, line, "utf-8");
  } catch {
    // Ignore log write errors to prevent crashing the agent
  }
}

// ─── TTL Cleanup ─────────────────────────────────────────────────────────────

export const INSTANCE_TTL_MS = 10 * 60 * 1000; // 10 minutes

/** Maximum number of log/output entries retained per agent instance or background task. */
export const MAX_LOG_ENTRIES = 500;

/**
 * Appends an item to an array while capping its length at `max` entries.
 * When the cap is exceeded, the oldest entries are dropped from the front,
 * so consumers doing `.join("")` keep working on the most recent output.
 */
export function appendCapped<T>(arr: T[], item: T, max: number = MAX_LOG_ENTRIES): void {
  arr.push(item);
  if (arr.length > max) {
    arr.splice(0, arr.length - max);
  }
}

/**
 * Evicts stale instances from shared state.
 *
 * Subagent instances: "completed" instances older than `ttlMs` are evicted.
 * The retired 3-tier superagent registry no longer exists; only subagents,
 * background tasks and the process activity log carry live instance state.
 */
export function cleanupStaleInstances(opts?: { now?: number; ttlMs?: number }): void {
  const now = opts?.now ?? Date.now();
  const ttlMs = opts?.ttlMs ?? INSTANCE_TTL_MS;
  for (const [id, inst] of subagentInstances.entries()) {
    if (inst.status === "completed" && inst.completedAt) {
      if (now - inst.completedAt > ttlMs) {
        subagentInstances.delete(id);
      }
    }
  }
  let tasksChanged = false;
  for (const [id, task] of backgroundTasks.entries()) {
    if (task.hasExited && task.completedAt) {
      if (now - task.completedAt > ttlMs) {
        backgroundTasks.delete(id);
        tasksChanged = true;
      }
    }
  }
  if (tasksChanged) {
    notifyTasksChanged();
  }
}

// Workspaces older than 7 days with no active tasks are safe to prune
const WORKSPACE_DIR_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Removes stale workspace task directories under ~/.superagent-r/workspaces/
 * that have not been modified in WORKSPACE_DIR_TTL_MS. Prevents unbounded
 * growth when Superagent is used across many different projects over time.
 */
export function cleanupStaleWorkspaceDirs(): void {
  try {
    const rootDir = getRootConfigDir();
    const workspacesRoot = path.join(rootDir, "workspaces");
    if (!fs.existsSync(workspacesRoot)) return;

    const currentWsId = getWorkspaceId();
    const entries = fs.readdirSync(workspacesRoot);
    const now = Date.now();

    for (const entry of entries) {
      if (entry === currentWsId) continue; // never prune the active workspace
      const dirPath = path.join(workspacesRoot, entry);
      try {
        const stat = fs.statSync(dirPath);
        if (!stat.isDirectory()) continue;
        if (now - stat.mtimeMs > WORKSPACE_DIR_TTL_MS) {
          fs.rmSync(dirPath, { recursive: true, force: true });
          try {
            deleteWorkspaceDataFromDb(entry);
          } catch {}
        }
      } catch { /* ignore per-entry errors */ }
    }
  } catch {
    // Cleanup is best-effort — never crash
  }
}

const isTestEnv = process.env.NODE_ENV === "test" || Boolean(process.env.VITEST) || Boolean(process.env.BUN_ENV) || Boolean(process.env.BUN_TEST) || typeof (globalThis as any).it !== "undefined";

export function isTaskInWorkspace(taskCwd: string | undefined, workspacePath: string): boolean {
  if (!taskCwd) {
    return false;
  }
  try {
    let p = path.resolve(workspacePath);
    let c = path.resolve(taskCwd);
    if (process.platform === "win32") {
      p = p.toLowerCase();
      c = c.toLowerCase();
    }
    const relative = path.relative(p, c);
    return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
  } catch {
    return false;
  }
}

// Background-task hydration and periodic sync start lazily on first
// backgroundTasks access (see BackgroundTasksMap) instead of opening the
// SQLite DB at import time. Explicit loadAndSyncPersistedTasks() calls
// (e.g. desktopTerminalManager) also start the sync timers.
