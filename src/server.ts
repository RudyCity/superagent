import http from "http";
import crypto from "node:crypto";
import { URL } from "url";
import fs from "fs";
import path from "path";
import { Agent } from "./core/agent.js";
import { agentLocalStorage } from "./core/agentLocalStorage.js";
import type { AgentEvent } from "./core/agent.js";
import { getConfig, getSettings, getConfiguredProviders, addTrustedDirectory, ensureDirectoryTrusted, getPresets, getActivePresetId, setActivePresetId, updateSettings, listHistorySessions, getTrustedDirectories, closeHistoryDb, generateSessionId, purgeEmptySessions, getPackageRootDir, getInstalledSkills, getSuperAgentVersion, getRootConfigDir, enablePerAgentPresets } from "./core/config.js";
import { subagentInstances, backgroundTasks, scheduledJobs, subscribeToActiveOutput, subscribeToSubagents, registerQuestionHandler, registerPlanHandler, type PlanApprovalDecision } from "./core/tools/state.js";
import { evaluateCoreDrain } from "./core/runtime/coreDrainInspection.js";
import { isPortInUse } from "./core/runtime/portProbe.js";
import { setBrowserControlHandler } from "./core/tools/otherTools.js";
import { getBrowserMacros, saveBrowserMacro, deleteBrowserMacro } from "./core/config/browserMacros.js";
import { execSync } from "child_process";
import { handleServerRoute } from "./serverRoutes.js";
import { lockEventEmitter } from "./core/storage/sharedMemory.js";
import { buildCorsHeaders, ensureServerAuthToken, isRequestAuthorized, isPathInsideOrEqual } from "./core/utils/serverSecurity.js";
import { isCanonicalMotionWorkspaceAllowed } from "./core/motion/workspaceAccess.js";
import { shouldDeliverEventToClient } from "./core/utils/sessionEventScope.js";
import { SessionEventReplay } from "./core/utils/sessionEventReplay.js";
import {
  logToSuperAgentServerFile,
  serverRuntimeLog,
  setRuntimeLogTerminalEcho,
} from "./core/utils/runtimeLog.js";
import { logCliSync } from "./core/utils/unifiedLogger.js";
import { appendChatEvent, pruneChatRuntimeLedger, recoverInterruptedChatTurns, replayChatEvents, PromptRegistry, SessionService } from "./core/conversation/index.js";
import { recordAgentTimeline, projectAgentTimelineEnvelope, bindTlineRootAgent } from "./core/channels/tlineAgentTimeline.js";
import { resolveConversationObserver } from "./core/channels/index.js";
import { describeClientSurface } from "./core/surfaces/index.js";
import type { StudioAgentProfile } from "./core/studio/studioAgentProfile.js";
import { isSessionHarvestable } from "./core/runtime/sessionBinding.js";

// Forward lock events to connected t-line desktop clients
lockEventEmitter.on("tline_bridge_sync", (syncPayload) => {
  broadcastEvent({
    type: "tline_bridge_sync",
    ...syncPayload
  });
});

// The durable runtime log (SuperAgent Tray renders it) and its terminal-echo
// policy live in one module so every Core/server host shares the same contract.
export { logToSuperAgentServerFile, serverRuntimeLog };

// Global Process Crash Handlers to prevent silent crashes and log to superagent-server.log
process.on('uncaughtException', (err: Error) => {
  const errStr = `[FATAL CRASH] Uncaught Exception: ${err?.stack || err?.message || String(err)}`;
  console.error(errStr);
  logToSuperAgentServerFile(errStr);
  serverExitReason = "uncaughtException";
  process.exit(1);
});

process.on('unhandledRejection', (reason: any) => {
  const errStr = `[FATAL ERROR] Unhandled Promise Rejection: ${reason?.stack || reason?.message || String(reason)}`;
  console.error(errStr);
  logToSuperAgentServerFile(errStr);
  serverExitReason = "unhandledRejection";
  process.exit(1);
});

// Set by signal/fatal handlers before process.exit() so the exit handler can
// record *why* this server process ended (previously every exit was silent).
let serverExitReason: string | undefined;

// Synchronous exit record for the server/Core process. logToSuperAgentServerFile
// is already appendFileSync-based; logCliSync mirrors the record into
// cli-debug.log so server exits are visible next to CLI exits. Never throws:
// logging must not break shutdown.
function logServerExitSync(): void {
  const record = {
    pid: process.pid,
    code: process.exitCode ?? 0,
    reason: serverExitReason ?? "unknown (natural event-loop drain or process.exit without a recorded reason)",
    uptimeSec: Math.round(process.uptime()),
    argv: process.argv.slice(2),
  };
  try { logToSuperAgentServerFile(`SuperAgent Server exiting | ${JSON.stringify(record)}`); } catch {}
  try { logCliSync("Superagent Server exiting", record); } catch {}
}

export type ClientMode = "chrome-extension" | "tline";

interface AgentSession {
  agent: Agent;
  workspace: string;
  mode: "single";
  clientMode: ClientMode;
  sessionId: string;
  isCliSession: boolean;
  /** Dedicated editor profile; normal chats leave this undefined. */
  agentProfile?: StudioAgentProfile;
  lastActiveTime?: number;
}

let serverDefaultClientMode: ClientMode = "tline";

export function resolveClientMode(
  req: http.IncomingMessage,
  body?: any,
  defaultMode: ClientMode = serverDefaultClientMode
): ClientMode {
  const headerMode = req.headers["x-client-mode"] as string;
  const parsedUrl = new URL(req.url || "", `http://${req.headers.host || "localhost"}`);
  const queryMode = parsedUrl.searchParams.get("clientMode") || parsedUrl.searchParams.get("client_mode");
  const bodyMode = body?.clientMode || body?.client_mode;

  const raw = (bodyMode || headerMode || queryMode || "").toLowerCase();
  if (raw.includes("chrome") || raw.includes("extension") || raw === "ext") {
    return "chrome-extension";
  }
  if (raw.includes("tline") || raw.includes("cli")) {
    return "tline";
  }
  return defaultMode;
}

async function createAgentForMode(
  targetWorkspace: string,
  targetMode: "single",
  targetClientMode: ClientMode,
  agentProfile?: StudioAgentProfile
): Promise<Agent> {
  let customSystemPrompt: string | undefined = undefined;
  let customTools: any[] | undefined = undefined;
  // One descriptor decides the host's prompt authority, toolset and surface.
  const surface = describeClientSurface(targetClientMode, agentProfile);

  if (surface.surface === "studio") {
    // Dedicated editor chat: Studio-only prompt and tools, no delegate or
    // discovery augmentation, so it is isolated from the general chat agent.
    const { STUDIO_AGENT_SYSTEM_PROMPT } = await import("./core/prompts.js");
    const { studioChatToolset } = await import("./core/tools/toolsets.js");
    let studioAgent: Agent;
    studioAgent = new Agent(
      (event: AgentEvent) => onEvent(event, studioAgent),
      (toolCall: any, description: string) => onPermission(toolCall, description, studioAgent),
      (question: any, options?: string[], isMultiSelect?: boolean, initialCheckedIndices?: number[], inputType?: string) =>
        onQuestion(question, options, isMultiSelect, initialCheckedIndices, inputType, studioAgent),
      STUDIO_AGENT_SYSTEM_PROMPT,
      studioChatToolset,
      targetWorkspace
    );
    studioAgent.tier = "single";
    // The editor profile always executes edits. Without the explicit implement
    // mode the request classifier would narrow the tiny Studio toolset away on
    // conversational prompts, leaving the model with no tool schemas at all.
    studioAgent.activeModeOverride = "implement";
    return studioAgent;
  }

  if (surface.surface === "chrome") {
    const { CHROME_EXTENSION_SYSTEM_PROMPT } = await import("./core/prompts.js");
    const { chromeExtensionToolset } = await import("./core/tools/toolsets.js");
    customSystemPrompt = CHROME_EXTENSION_SYSTEM_PROMPT;
    // Extension-chat mode: the 12 extension-dependent browser tools STAY ACTIVE
    // here -- this is the only mode where the extension is guaranteed present
    // (the server serves the extension sidepanel chat).
    customTools = chromeExtensionToolset;
  } else {
    // tline mode (SuperAgent CLI / Desktop equivalent): hide the 12
    // extension-dependent browser tools -- the extension is not guaranteed
    // present here. control_chrome_cdp remains as the extension-free path.
    const { filterExtensionChatTools } = await import("./core/tools/toolsets.js");
    const { superagentToolset } = await import("./core/tools/toolsets.js");
    customSystemPrompt = undefined;
    customTools = filterExtensionChatTools(superagentToolset);
  }

  // Delegate is a single-agent capability, not a Master orchestration tool.
  if (customTools) {
    const { delegateToolset } = await import("./core/tools/toolsets.js");
    customTools = [...customTools, ...delegateToolset];
  }

  // Discover only tools visible in the actual client mode.
  // T-Line keeps the existing 12 extension-dependent tools hidden.
  if (customTools) {
    const { withModeAwareDiscoveryTools } = await import("./core/tools/toolsets.js");
    customTools = withModeAwareDiscoveryTools(customTools, surface.toolset === "extension");
  }

  let agent: Agent;
  agent = new Agent(
    (event: AgentEvent) => onEvent(event, agent),
    (toolCall: any, description: string) => onPermission(toolCall, description, agent),
    (question: any, options?: string[], isMultiSelect?: boolean, initialCheckedIndices?: number[], inputType?: string) =>
      onQuestion(question, options, isMultiSelect, initialCheckedIndices, inputType, agent),
    customSystemPrompt,
    customTools,
    targetWorkspace
  );

  agent.tier = "single";
  agent.visualContentSurface = surface.surface === "chrome" ? "chrome"
    : surface.surface === "cli" ? "cli" : "tline";

  return agent;
}

export const activeSessions = new Map<string, AgentSession>();
let lastActiveWorkspace: string = process.cwd();
let isBrowseDialogOpen = false;
let visionServerProcess: any = null;

export const killVisionServerProcess = () => {
  if (visionServerProcess) {
    try {
      if (process.platform === "win32") {
        try {
          execSync(`taskkill /F /T /PID ${visionServerProcess.pid}`, { stdio: "ignore", windowsHide: true });
        } catch {}
      } else {
        visionServerProcess.kill();
      }
    } catch {}
  }
};

function resolveSession(
  req: http.IncomingMessage,
  requestedSessionId?: string,
  explicitWorkspace?: string
): AgentSession | null {
  const parsedUrl = new URL(req.url || "", `http://${req.headers.host || "localhost"}`);
  let wsPath = explicitWorkspace || (req.headers["x-workspace-path"] as string) || parsedUrl.searchParams.get("workspace") || "";
  const querySessionId = parsedUrl.searchParams.get("sessionId");
  const sessionHeader = req.headers["x-session-id"];
  const targetSessionId = requestedSessionId || querySessionId ||
    (typeof sessionHeader === "string" ? sessionHeader : undefined);
  const reqClientMode = resolveClientMode(req);

  if (wsPath) {
    wsPath = (wsPath.startsWith("ssh:") || wsPath.startsWith("ssh://") || wsPath.startsWith("chain:"))
      ? wsPath
      : path.resolve(wsPath);
  }

  // A session ID is not sufficient authorization on its own. Bind lookups to
  // the requested client mode and workspace so cross-project IDs fail closed.
  if (targetSessionId) {
    for (const session of activeSessions.values()) {
      if (session.sessionId !== targetSessionId || session.clientMode !== reqClientMode) {
        continue;
      }

      if (wsPath && session.workspace.toLowerCase() !== wsPath.toLowerCase()) {
        continue;
      }

      session.lastActiveTime = Date.now();
      return session;
    }
    return null;
  }

  if (wsPath) {
    for (const session of activeSessions.values()) {
      if (session.clientMode === reqClientMode && session.workspace.toLowerCase() === wsPath.toLowerCase()) {
        session.lastActiveTime = Date.now();
        return session;
      }
    }
  }

  for (const session of activeSessions.values()) {
    if (session.clientMode === reqClientMode && session.isCliSession) {
      if (!wsPath || session.workspace.toLowerCase() === wsPath.toLowerCase()) {
        session.lastActiveTime = Date.now();
        return session;
      }
    }
  }

  return null;
}
function isRemoteWorkspaceTarget(p: string): boolean {
  return p.startsWith("ssh:") || p.startsWith("ssh://") || p.startsWith("chain:");
}

function getValidWorkspaceRoots(): string[] {
  const roots = new Set<string>([path.resolve(process.cwd())]);
  // A trusted directory explicitly approved in SuperAgent is a valid API workspace.
  // It is still scoped to this exact trusted root (or its children).
  const candidates: string[] = [lastActiveWorkspace, ...getTrustedDirectories()];
  for (const session of activeSessions.values()) {
    candidates.push(session.workspace);
    const agentWs = (session.agent as any)?.workingDirectory;
    if (typeof agentWs === "string") candidates.push(agentWs);
  }
  for (const c of candidates) {
    if (c && !isRemoteWorkspaceTarget(c)) {
      roots.add(path.resolve(c));
    }
  }
  return Array.from(roots);
}

export function resolveWorkspacePath(req: http.IncomingMessage): string | null {
  const parsedUrl = new URL(req.url || "", `http://${req.headers.host || "localhost"}`);
  const headerWs = req.headers["x-workspace-path"] as string;
  const paramWs = parsedUrl.searchParams.get("workspace");
  const supplied = headerWs || paramWs;
  if (supplied) {
    if (isRemoteWorkspaceTarget(supplied)) return supplied;
    const resolved = path.resolve(supplied);
    const validRoots = getValidWorkspaceRoots();
    if (!validRoots.some((root) => isPathInsideOrEqual(root, resolved))
      || ((parsedUrl.pathname.startsWith("/api/studio") || parsedUrl.pathname.startsWith("/api/motion")) && !isCanonicalMotionWorkspaceAllowed(resolved, validRoots))) {
      logToSuperAgentServerFile(`[Security] Rejected workspace path outside trusted real roots: ${resolved}`);
      return null;
    }
    return resolved;
  }

  const session = resolveSession(req);
  return session ? session.workspace : lastActiveWorkspace;
}

export function registerCliAgent(agent: Agent, workspace: string, mode: "single", clientMode: ClientMode = "tline") {
  const targetWorkspace = (workspace.startsWith("ssh:") || workspace.startsWith("ssh://") || workspace.startsWith("chain:"))
    ? workspace
    : path.resolve(workspace);
  activeSessions.set(`${clientMode}:${targetWorkspace}:cli`, {
    agent,
    workspace: targetWorkspace,
    mode,
    clientMode,
    sessionId: generateSessionId(),
    isCliSession: true
  });
  lastActiveWorkspace = targetWorkspace;
}


interface BrowserInstance {
  res: http.ServerResponse;
  clientId: string;
  windowId: string;
  tabTitle: string;
  tabUrl: string;
  profileName: string;
  source: string;
  lastActive: number;
}
const sseClients = new Set<http.ServerResponse>();
const sseClientContexts = new Map<http.ServerResponse, { sessionId?: string; workspace?: string }>();
const browserInstances = new Map<string, BrowserInstance>();

/**
 * Kernel prompt authority. Prompt lifetimes, TTLs and expiry events live in the
 * registry; this host only supplies the transport emitter and the mounted
 * channel observer. Routes receive this instance and never own a prompt map.
 */
const prompts = new PromptRegistry({
  emit: (event) => broadcastEvent(event),
  observer: resolveConversationObserver(),
});
const sessions = new SessionService(
  (event) => broadcastEvent(event),
  resolveConversationObserver(),
);
const pendingBrowserControls = new Map<string, {
  resolve: (val: string) => void;
  reject: (err: any) => void;
  controlToken: string;
}>();

/** Max time to wait for the sidepanel client to answer a browser-control request.
 *  Without this, a dead-but-connected sidepanel would hang the caller forever. */
const BROWSER_CONTROL_TIMEOUT_MS = 15000;

function executeBrowserControlOnClient(action: string, target: string, value?: string, instanceId?: string): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const controlId = crypto.randomUUID();
    const controlToken = crypto.randomBytes(32).toString("base64url");
    // Fail-fast: never leave the caller hanging if the sidepanel never answers.
    const timer = setTimeout(() => {
      if (pendingBrowserControls.delete(controlId)) {
        reject(new Error(
          `Timed out after ${BROWSER_CONTROL_TIMEOUT_MS / 1000}s waiting for the Chrome extension sidepanel to respond to '${action}'. ` +
          `The Superagent Chrome Extension must be installed and connected on the target Chrome browser, with its sidepanel open and responsive.`
        ));
      }
    }, BROWSER_CONTROL_TIMEOUT_MS);
    pendingBrowserControls.set(controlId, {
      resolve: (val: string) => { clearTimeout(timer); resolve(val); },
      reject: (err: any) => { clearTimeout(timer); reject(err); },
      controlToken,
    });

    const event = {
      type: "browser_control_required",
      controlId,
      controlToken,
      action,
      target,
      value: value ?? ""
    };

    // Never broadcast executable browser commands to unrelated sessions or tabs.
    // Ambiguous multi-client dispatch must fail closed until the caller selects an instance.
    const live = [...browserInstances.entries()].filter(([, inst]) =>
      inst.res && !inst.res.destroyed && !inst.res.writableEnded);
    const match = instanceId
      ? live.find(([key]) => key === instanceId)
      : live.length === 1 ? live[0] : undefined;
    if (!match) {
      clearTimeout(timer);
      pendingBrowserControls.delete(controlId);
      reject(new Error(instanceId
        ? "Requested Chrome extension instance is not connected."
        : "Browser control needs exactly one connected extension; select an instance explicitly."));
      return;
    }
    const [key, inst] = match;
    try {
      inst.res.write(`data: ${JSON.stringify(event)}\n\n`);
      inst.lastActive = Date.now();
    } catch (err) {
      browserInstances.delete(key);
      clearTimeout(timer);
      pendingBrowserControls.delete(controlId);
      reject(new Error(`Failed to send browser control event: ${err}`));
    }
  });
}

setBrowserControlHandler((action, target, value, instanceId) => {
  if (action === "list_instances") {
    const list = Array.from(browserInstances.entries()).map(([key, inst]) => ({
      instanceId: key,
      clientId: inst.clientId,
      windowId: inst.windowId,
      profileName: inst.profileName,
      tabTitle: inst.tabTitle,
      tabUrl: inst.tabUrl,
      lastActive: new Date(inst.lastActive).toISOString()
    }));
    return Promise.resolve(JSON.stringify(list, null, 2));
  }
  return executeBrowserControlOnClient(action, target, value, instanceId);
});

const chatEventReplay = new SessionEventReplay();
function broadcastEvent(event: any) {
  // Normalize SSE event types for client backward compatibility
  const normalizedEvent = { ...event };
  if (event?.type === "superagent-sessions-changed") {
    normalizedEvent.event = "sessions_changed";
  }

  const sensitiveTypes = new Set([
    "agent_event", "permission_required", "question_required",
    "tool_progress", "browser_control_required",
    "tline_bridge_sync", "error", "subagents_update", "superagents_update",
    "chat_turn_status", "chat_replay_gap",
  ]);
  if (sensitiveTypes.has(normalizedEvent.type) &&
      !normalizedEvent.sessionId && !normalizedEvent.workspace) {
    return; // Fail closed: no recipient context for a sensitive stream.
  }
  // Event journal is T-Line-only and strictly bound to a server-owned active
  // workspace/session pair. Never persist raw event payloads or capability tokens.
  if (typeof normalizedEvent.sessionId === "string" &&
      typeof normalizedEvent.workspace === "string") {
    const owner = [...activeSessions.values()].find(session =>
      session.clientMode === "tline" &&
      session.sessionId === normalizedEvent.sessionId &&
      session.workspace.toLowerCase() === normalizedEvent.workspace.toLowerCase());
    if (owner) {
      // Legacy live subscriptions may fall back to workspace-only ownership.
      // Never persist a subagent from another session into this journal.
      const journalEnvelope = normalizedEvent.type === "subagents_update"
        ? { ...normalizedEvent, subagents: (Array.isArray(normalizedEvent.subagents)
          ? normalizedEvent.subagents : []).filter((sa: any) => {
          const inst = typeof sa?.id === "string" ? subagentInstances.get(sa.id) : undefined;
          return !!inst && (inst.parentAgent === owner.agent ||
            inst.agent?.sessionId === owner.sessionId);
        }) } : normalizedEvent;
      const scope = { sessionId: owner.sessionId, workspace: owner.workspace };
      for (const item of projectAgentTimelineEnvelope(journalEnvelope)) {
        recordAgentTimeline(scope, item);
      }
    }
  }
  const eventJson = JSON.stringify(normalizedEvent);
  let data = `data: ${eventJson}\n\n`;
  if (typeof normalizedEvent.sessionId === "string") {
    try {
      const id = appendChatEvent(normalizedEvent.sessionId, eventJson);
      data = id === null ? data : `id: ${id}\n${data}`;
    } catch (error) {
      // Temporary journal failure must not silently drop live chat progress.
      data = chatEventReplay.publish(normalizedEvent.sessionId, eventJson);
      serverRuntimeLog("warn", "[chat] event journal unavailable; using bounded in-memory replay");
    }
  }
  
  // Log event to the server debug log file
  // Log metadata only; event payloads can include secret browser capabilities.
  logToSuperAgentServerFile(`[Broadcast Event] type=${String(normalizedEvent.type || "unknown")} scoped=${Boolean(normalizedEvent.sessionId || normalizedEvent.workspace)}`);
  
  if (process.env.LOG_STREAM_RESPONSE === 'true') {
    if (normalizedEvent?.event?.type === 'text_delta') {
      process.stdout.write(normalizedEvent.event.text || normalizedEvent.event.delta || '');
    } else if (normalizedEvent?.event?.type === 'message') {
      const sub = normalizedEvent.event;
      const contentStr = typeof sub.content === 'string' ? sub.content : JSON.stringify(sub.content);
      serverRuntimeLog("info", `\n[SuperAgent][Stream Message] [${sub.role || 'assistant'}]: ${contentStr}`);
    } else if (normalizedEvent?.event?.type) {
      serverRuntimeLog("info", `\n[SuperAgent][Stream Event] [${normalizedEvent.event.type}]`, JSON.stringify(normalizedEvent.event));
    } else {
      serverRuntimeLog("info", `\n[SuperAgent][Stream Event]`, JSON.stringify(normalizedEvent));
    }
  }
  for (const client of sseClients) {
    const context = sseClientContexts.get(client);
    if (!shouldDeliverEventToClient(normalizedEvent, context)) continue;

    try {
      client.write(data);
    } catch {
      sseClients.delete(client);
      sseClientContexts.delete(client);
    }
  }
}



function sendJSON(res: http.ServerResponse, status: number, data: any) {
  logToSuperAgentServerFile(`[Response] Status: ${status}`);
  res.writeHead(status, {
    "Content-Type": "application/json",
    ...buildCorsHeaders(res.req),
  });
  res.end(JSON.stringify(data));
}

/**
 * Buffer a request body as UTF-8.
 *
 * `maxBytes` defaults to the global 32 MiB ceiling so every existing caller
 * keeps its contract. Hot paths with a tighter contract (plugin webhook routes
 * carry their own `maxBodyBytes`) pass their cap so an oversized flood is
 * refused mid-stream instead of being buffered up to the global limit first.
 */
function readBody(req: http.IncomingMessage, maxBytes = 32 * 1024 * 1024): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let failed = false;
    req.on("data", (chunk: Buffer) => {
      if (failed) return;
      size += chunk.length;
      if (size > maxBytes) {
        failed = true;
        req.pause();
        reject(new Error(`Request body too large: limit ${maxBytes} bytes`));
        return;
      }
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    req.on("end", () => {
      if (failed) return;
      // Decode once: per-chunk decoding corrupts multi-byte UTF-8 split across
      // TCP frames, which would break raw-body webhook signatures.
      resolve(Buffer.concat(chunks).toString("utf8"));
    });
    req.on("error", err => { if (!failed) reject(err); });
  });
}

function getSessionForAgent(agentRef?: Agent): AgentSession | undefined {
  if (!agentRef) return undefined;
  for (const session of activeSessions.values()) {
    if (session.agent === agentRef) return session;
  }
  return undefined;
}

// Global Agent Event Handlers
const onEvent = (event: AgentEvent, agentRef?: Agent) => {
  const session = getSessionForAgent(agentRef);
  const sessionId = session?.sessionId || agentRef?.sessionId;
  if (session?.sessionId && agentRef && agentRef.sessionId !== session.sessionId) {
    agentRef.sessionId = session.sessionId;
  }
  const workspace = session?.workspace || agentRef?.workingDirectory;
  const metadata = { ...(sessionId ? { sessionId } : {}), ...(workspace ? { workspace } : {}) };
  if (session) {
    session.lastActiveTime = Date.now();
    if (agentRef && session.clientMode === "tline") {
      bindTlineRootAgent(agentRef, { workspace: session.workspace, sessionId: session.sessionId });
    }
  }
  broadcastEvent({ type: "agent_event", event, ...metadata });
};

// Subscribe to active tool output streaming and broadcast it to SSE clients
subscribeToActiveOutput((_output) => {
  // Legacy process-wide output lacks a session key. Agent-scoped events already
  // deliver progress; do not leak unscoped tool output to other workspaces.
});

// Subscribe to subagents/superagents completion notifications to broadcast and/or resume the agent
subscribeToSubagents(() => {
  const activeList = Array.from(subagentInstances.values());

  // Subagent results and prompts are private to the owning workspace/session.
  for (const session of activeSessions.values()) {
    const owned = activeList.filter((inst) => {
      if (inst.parentAgent) return inst.parentAgent === session.agent;
      const wd = inst.agent?.workingDirectory;
      return !!wd && !!session.workspace && path.resolve(wd) === path.resolve(session.workspace);
    });
    if (!owned.length) continue;
    broadcastEvent({
      type: "subagents_update",
      sessionId: session.sessionId,
      workspace: session.workspace,
      subagents: owned.map((inst) => ({
        id: inst.id,
        typeName: inst.typeName,
        role: inst.role,
        status: inst.status,
        result: inst.result,
        logs: inst.logs || [],
        prompt: inst.prompt,
        completedAt: inst.completedAt
      }))
    });
  }

  activeList.forEach((inst) => {
    if (inst.status === "completed" && inst.result && !(inst as any).notified) {
      (inst as any).notified = true;
      const msg = `🤖 [SUBAGENT NOTIFICATION]: Subagent ${inst.id} (${inst.role || inst.typeName}) has completed!\nReport Summary:\n${inst.result}`;
      
      // The matching session receives this notification below.

      for (const session of activeSessions.values()) {
        const instWd = inst.agent?.workingDirectory;
        const isMatch = inst.parentAgent
          ? session.agent === inst.parentAgent
          : !!instWd && !!session.workspace && path.resolve(session.workspace) === path.resolve(instWd);
        if (!isMatch) continue;
        broadcastEvent({
          type: "agent_event",
          event: { type: "system", content: msg },
          sessionId: session.sessionId,
          workspace: session.workspace,
        });
        if (!session.agent.isAgentRunning()) {
          broadcastEvent({
            type: "agent_event",
            event: { type: "text", content: `\n[SYSTEM TRIGGER] ${msg}\n` },
            sessionId: session.sessionId,
            workspace: session.workspace,
          });
          session.agent.sendMessage(msg).catch(err => {
            broadcastEvent({
              type: "error", message: err.message || String(err),
              sessionId: session.sessionId, workspace: session.workspace,
            });
          });
        }
      }
    }
  });
});

function getPromptOwner(ownerAgent?: Agent): { sessionId?: string; workspace: string } {
  if (ownerAgent) {
    for (const session of activeSessions.values()) {
      if (session.agent === ownerAgent) {
        return { sessionId: session.sessionId, workspace: session.workspace };
      }
    }
    const agentWorkspace = (ownerAgent as any).workingDirectory;
    return {
      workspace: typeof agentWorkspace === "string" && agentWorkspace ? agentWorkspace : process.cwd(),
      sessionId: (ownerAgent as any).sessionId,
    };
  }

  // Global/subagent question handlers have no direct agent reference. Only associate
  // them when there is one unambiguous running session in the last active workspace.
  const candidates = [...activeSessions.values()].filter(session =>
    session.agent.isAgentRunning() &&
    session.workspace.toLowerCase() === lastActiveWorkspace.toLowerCase()
  );
  if (candidates.length === 1) {
    return { sessionId: candidates[0].sessionId, workspace: candidates[0].workspace };
  }
  return { workspace: lastActiveWorkspace };
}

const onPermission = async (toolCall: any, description: string, ownerAgent: Agent) => {
  // Cryptographic uniqueness avoids colliding active permission prompts.
  const owner = getPromptOwner(ownerAgent);
  // Main-process YOLO policy (single decision authority for delegated
  // permissions): a team subagent's request reaches this handler through
  // its lead session agent, so the lead's YOLO mode decides here before
  // any prompt is registered. Owners that disable ambient YOLO
  // (daemon/headless) skip the policy. Mirrors app.tsx / cliMain.tsx.
  if (!ownerAgent?.disableAmbientYoloMode) {
    try {
      const { isFullYoloMode, isYoloMode, isToolCallWithinYoloScope } = await import("./core/permissions.js");
      if (isFullYoloMode()) return true;
      if (isYoloMode() && isToolCallWithinYoloScope(toolCall, owner.workspace) && !description.includes("model-config.json")) return true;
    } catch {}
  }
  return prompts.requestPermission({
    permissionId: crypto.randomUUID(),
    toolCall,
    description,
    ownerAgent,
    sessionId: owner.sessionId,
    workspace: owner.workspace,
  });
};

const onQuestion = (
  question: any,
  options?: string[],
  isMultiSelect?: boolean,
  initialCheckedIndices?: number[],
  inputType?: string,
  ownerAgent?: Agent,
) => {
  const owner = getPromptOwner(ownerAgent);
  // A prompt with no owning session resolves null (fail-closed, same as the
  // pre-kernel handler produced); the legacy handler type predates that case.
  return prompts.requestQuestion({
    questionId: Math.random().toString(36).substring(2, 9),
    question,
    options,
    isMultiSelect,
    initialCheckedIndices,
    inputType,
    ownerAgent,
    sessionId: owner.sessionId,
    workspace: owner.workspace,
  }) as Promise<string | string[]>;
};

const onPlan = (plan: string, title?: string, ownerAgent?: Agent) => {
  const owner = getPromptOwner(ownerAgent);
  return prompts.requestPlan({
    planId: crypto.randomUUID(),
    plan,
    title,
    ownerAgent,
    sessionId: owner.sessionId,
    workspace: owner.workspace,
  });
};

// Best-effort teardown of an idle harvested session: abort any in-flight agent
// work and kill background processes owned by its workspace before removal.
async function teardownIdleSession(session: AgentSession): Promise<void> {
  try {
    session.agent.abort();
  } catch {}
  try {
    const { backgroundTasks, isTaskInWorkspace } = await import("./core/tools/state.js");
    const { killProcessTree } = await import("./core/tools/shellTools.js");
    for (const [id, task] of backgroundTasks.entries()) {
      if (isTaskInWorkspace(task.cwd, session.workspace)) {
        try {
          killProcessTree(task.process.pid);
        } catch {}
        backgroundTasks.delete(id);
      }
    }
  } catch {}
}

export async function runServer(port: number, silent = false, defaultClientMode: ClientMode = "tline") {
  // Record every server-process exit synchronously (registered before the
  // duplicate-port process.exit(0) below so that path is covered too).
  process.on("exit", logServerExitSync);
  // An embedded server (interactive CLI, supervised worker, tunnel-owned host)
  // keeps runtime messages in the log file only: SuperAgent Tray reads that
  // file, and writing the same lines over the CLI's terminal corrupts the
  // screen the operator is typing into. A foreground `--server` keeps echoing.
  setRuntimeLogTerminalEcho(
    !silent,
    silent ? "embedded host (CLI/Tray-owned/tunnel server)" : "foreground server",
  );

  // Override console methods to write server logs to file
  const originalLog = console.log;
  const originalError = console.error;
  const originalWarn = console.warn;

  console.log = (...args: any[]) => {
    originalLog.apply(console, args);
    logToSuperAgentServerFile(`[INFO] ${args.map(a => typeof a === 'object' ? JSON.stringify(a) : String(a)).join(' ')}`);
  };

  console.error = (...args: any[]) => {
    originalError.apply(console, args);
    logToSuperAgentServerFile(`[ERROR] ${args.map(a => typeof a === 'object' ? JSON.stringify(a) : String(a)).join(' ')}`);
  };

  console.warn = (...args: any[]) => {
    originalWarn.apply(console, args);
    logToSuperAgentServerFile(`[WARN] ${args.map(a => typeof a === 'object' ? JSON.stringify(a) : String(a)).join(' ')}`);
  };

  logToSuperAgentServerFile(`Initializing SuperAgent Server on port ${port}...`);
  const serverAuthToken = ensureServerAuthToken();

  const inUse = await isPortInUse(port);
  if (inUse) {
    if (!silent) {
      serverRuntimeLog("warn", `\n⚠️ SuperAgent Server is already running on port ${port}.`);
      serverRuntimeLog("info", `💡 Exiting to prevent duplicate server instance.\n`);
      serverExitReason = "duplicate server instance (port already in use)";
      process.exit(0);
    }
    return null;
  }

  serverDefaultClientMode = defaultClientMode;
  registerQuestionHandler(onQuestion);
  registerPlanHandler(onPlan);
  // A supervised core restart adds a *new* worker while original sessions
  // remain active on their old workers. Never mark another generation's
  // running turns interrupted by applying global crash recovery here.
  try {
    pruneChatRuntimeLedger();
    if (process.env.SUPERAGENT_CORE_WORKER !== "1") {
      recoverInterruptedChatTurns();
    }
  } catch (err: any) {
    serverRuntimeLog("warn", "[chat] turn recovery unavailable:", String(err?.message || err));
  }

  try {
    purgeEmptySessions(24);
  } catch {}

  try {
    const { bootstrapProcessSupervisorOnStartup } = await import("./core/process/processSupervisor.js");
    await bootstrapProcessSupervisorOnStartup({ workspaceRoot: process.cwd(), silent });
  } catch {}

  // Idle workspace session harvesting. Non-CLI sessions are reclaimed after
  // 30 min of inactivity; CLI-attached sessions get a longer 2h grace window
  // because they may simply be paused by a human at the terminal, but they
  // are still reaped eventually to keep the session map bounded in long-
  // running server deployments. A session that is executing, or that is
  // waiting for an approval or an answer, is never harvested: dropping that
  // prompt would lose a decision the user has not made yet.
  const harvestTimer = setInterval(() => {
    const now = Date.now();
    for (const [key, session] of activeSessions.entries()) {
      const hasPendingWork = prompts.hasPendingForSession(session.sessionId);
      if (!isSessionHarvestable(session, { now, hasPendingWork })) continue;
      void teardownIdleSession(session).finally(() => {
        // Only remove this exact binding: a replacement session may already
        // own the same key by the time teardown settles.
        if (activeSessions.get(key) === session) {
          activeSessions.delete(key);
          serverRuntimeLog("info", `[session] reaped idle binding ${session.sessionId} (${session.workspace})`);
        }
      });
    }
  }, 5 * 60 * 1000);

  // Start the Python Vision Server in the background

  if (process.env.VITEST || process.env.NODE_ENV === "test") {
    const cleanup = () => {
      clearInterval(harvestTimer);
      try {
        closeHistoryDb();
      } catch {}
      try {
        const portServerInfoPath = path.join(getRootConfigDir(), `server-info-${port}.json`);
        if (fs.existsSync(portServerInfoPath)) {
          fs.unlinkSync(portServerInfoPath);
        }
      } catch {}
    };
    process.on("exit", cleanup);
    process.on("SIGINT", () => { cleanup(); process.exit(0); });
    process.on("SIGTERM", () => { cleanup(); process.exit(0); });
  } else {
    // Internal rolling generations share a single fixed-port vision helper.
    // Supervised Core workers never own fixed-port Vision. Vision is managed
    // by its independent lifecycle; legacy direct servers retain historical
    // startup behavior for backward compatibility.
    //
    // Default is lazy spawn: the daemon is Python/Torch (~365MB resident) and
    // every caller already wakes it through ensureVisionDaemon(). Set
    // SUPERAGENT_VISION_EAGER=1 to keep the historical boot-time spawn.
    const { shouldEagerStartVisionProcess } = await import("./core/runtime/visionDaemonWake.js");
    if (process.env.SUPERAGENT_CORE_WORKER !== "1" && shouldEagerStartVisionProcess()) {
    try {
      const { execa } = await import("execa");
      const { applyProcessIntent } = await import("./core/process/processSpawnPolicy.js");
      const { resolveVisionPython, visionModelCacheDir } = await import("./core/runtime/visionPythonRuntime.js");
      const scriptPath = path.join(getPackageRootDir(), "scripts", "vision_server.py");
      const visionPython = resolveVisionPython()?.executable || "python";
      const pythonOpts = applyProcessIntent(
        { stdio: "ignore" as const, reject: false, env: { ...process.env, HF_HOME: visionModelCacheDir() } },
        "headless",
        { caller: "server.visionServer", executable: visionPython }
      );
      visionServerProcess = execa(visionPython, [scriptPath, "8095"], pythonOpts);
      if (!silent) {
        serverRuntimeLog("info", "🚀 Starting Python UI-DETR-1 Vision Server on port 8095...");
      }

      visionServerProcess.catch((err: any) => {
        if (!silent) {
          serverRuntimeLog("error", "[Vision Server Process Terminated/Failed]", err.message);
        }
      });
    } catch (err: any) {
      if (!silent) {
        serverRuntimeLog("error", "Failed to spawn Python Vision Server:", err.message);
      }
    }
    }
    const cleanup = () => {
      clearInterval(harvestTimer);
      killVisionServerProcess();
      try {
        closeHistoryDb();
      } catch {}
      try {
        const portServerInfoPath = path.join(getRootConfigDir(), `server-info-${port}.json`);
        if (fs.existsSync(portServerInfoPath)) {
          fs.unlinkSync(portServerInfoPath);
        }
      } catch {}
    };
    process.on("exit", cleanup);
    process.on("SIGINT", () => { serverExitReason = "SIGINT"; cleanup(); process.exit(0); });
    process.on("SIGTERM", () => { serverExitReason = "SIGTERM"; cleanup(); process.exit(0); });
  }
  enablePerAgentPresets();
  const server = http.createServer(async (req, res) => {
    // A malformed request (e.g. an invalid Host header) must never reject this
    // async listener: the process-level unhandledRejection handler exits the Core.
    try {
    const parsedUrl = new URL(req.url || "", `http://${req.headers.host || "localhost"}`);
    const pathname = parsedUrl.pathname;

    // Private, loopback-only process inspection. The supervisor explicitly
    // blocks this route from the public listener before proxying.
    if (pathname === "/_core/internal/drain") {
      const secret = process.env.SUPERAGENT_CORE_INSPECT_TOKEN || "";
      const headerValue = req.headers["x-superagent-internal-token"];
      const provided = typeof headerValue === "string" ? headerValue : "";
      const a = Buffer.from(provided);
      const b = Buffer.from(secret);
      const authorized = process.env.SUPERAGENT_CORE_WORKER === "1" &&
        secret.length === 64 && req.method === "GET" &&
        (req.socket.remoteAddress === "127.0.0.1" || req.socket.remoteAddress === "::1") &&
        a.length === b.length && crypto.timingSafeEqual(a, b);
      if (!authorized) { res.writeHead(404); res.end(); return; }
      try {
        const { listSessions, listDetachedSessions } = await import("./core/tools/cliBridgeSession.js");
        const { getActiveRemoteTaskSnapshot } = await import("./core/remoteAgent/taskRunner.js");
        const { isMuseWatcherActive } = await import("./core/remoteAgent/museWatcherRegistry.js");
        const { daemonScheduler } = await import("./core/daemon/daemonScheduler.js");
        const report = evaluateCoreDrain(process.pid, process.env.SUPERAGENT_CORE_GENERATION_ID || "", {
          transportIsolated: process.env.SUPERAGENT_CORE_TRANSPORT_ISOLATED === "1",
          visionOwner: process.env.SUPERAGENT_CORE_VISION_OWNER === "1",
          metrics: {
            sessions: activeSessions.size,
            sseClients: sseClients.size,
            browserClients: browserInstances.size,
            pendingPrompts: prompts.counts().permission + prompts.counts().question + pendingBrowserControls.size,
            backgroundTasks: [...backgroundTasks.values()].filter(t => !t.hasExited).length,
            // Conservative: even completed instance records can own references.
            agents: subagentInstances.size,
            cliBridgeSessions: listSessions().filter(t => t.status !== "exited" && t.status !== "errored").length,
            detachedCliBridgeSessions: listDetachedSessions().length,
            scheduledJobs: scheduledJobs.size,
            remoteTasks: getActiveRemoteTaskSnapshot() ? 1 : 0,
            daemonRunning: daemonScheduler.isRunning() ? 1 : 0,
            museWatcher: isMuseWatcherActive() ? 1 : 0,
          },
        });
        res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
        res.end(JSON.stringify(report));
      } catch {
        res.writeHead(503, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ safe: false, blockers: ["worker inspection failed"] }));
      }
      return;
    }

    // Device Tunnel is a deliberately tiny public companion ingress. It owns
    // independent one-time enrollment and per-device authentication and must
    // never inherit the long-lived Core bearer token or workspace routing.
    if (pathname.startsWith("/api/device-tunnel/")) {
      const { handleDeviceTunnelPublicRoute } = await import("./core/deviceTunnel/http.js");
      if (await handleDeviceTunnelPublicRoute(req, res, pathname)) return;
    }

    logToSuperAgentServerFile(`[Request] ${req.method} ${pathname} (workspaceHeader=${Boolean(req.headers["x-workspace-path"])})`);

    // Auth gate for the HTTP API (OPTIONS preflight passes through)
    const isApiRoute = pathname === "/api" || pathname.startsWith("/api/");
    if (isApiRoute && req.method === "OPTIONS") {
      res.writeHead(204, buildCorsHeaders(req));
      res.end();
      return;
    }
    // Local-only invitation bootstrap uses per-session cryptographic capabilities,
    // never the long-lived Core server token. Reverse proxies are NOT authorized by
    // default; this exception is restricted to local socket and loopback Host.
    const takeoverLocal = (req.socket.remoteAddress === "127.0.0.1" ||
      req.socket.remoteAddress === "::1" || req.socket.remoteAddress === "::ffff:127.0.0.1") &&
      /^(?:127\.0\.0\.1|localhost)(?::\d+)?$/i.test(String(req.headers.host || ""));
    const localInvitationRoute = takeoverLocal && (
      (pathname === "/api/browser/takeover/ui" && req.method === "GET") ||
      (pathname === "/api/browser/takeover/redeem" && req.method === "POST") ||
      (pathname === "/api/browser/takeover/return" && req.method === "POST") ||
      (pathname === "/api/browser/takeover/cancel" && req.method === "POST") ||
      (pathname.startsWith("/api/browser/takeover/vendor/") && req.method === "GET")
    );
    // The Chrome sidepanel cannot read the Core's server-info file, so a local
    // Chrome extension origin may bootstrap the bearer token over loopback.
    // Accept POST (Chromium omits Origin on CORS-exempt GET requests with host
    // permissions, whereas POST always sends Origin) as well as GET.
    const extensionTokenBootstrapRoute = takeoverLocal &&
      pathname === "/api/auth/extension-token" &&
      (req.method === "POST" || req.method === "GET") &&
      /^chrome-extension:\/\/[a-p]{32}$/i.test(String(req.headers.origin || "")) &&
      String(req.headers["x-client-mode"] || "").toLowerCase().includes("chrome");
    // Plugin-contributed routes are mounted at /api/plugin/<id>/<path>. The
    // dispatch layer owns their authentication: operator routes re-check the
    // Core bearer credential, and public POST webhooks require the per-plugin
    // webhook secret (or a loopback peer with no proxy headers). Exempting the
    // reserved prefix here is what lets an external webhook ever reach dispatch.
    const pluginWebhookRoute = req.method === "POST" &&
      (pathname === "/api/plugin" || pathname.startsWith("/api/plugin/"));
    if (isApiRoute && !localInvitationRoute && !extensionTokenBootstrapRoute && !pluginWebhookRoute && !isRequestAuthorized(req, parsedUrl)) {
      sendJSON(res, 401, { error: "Unauthorized" });
      return;
    }

    // Optional UI-DETR-1 model readiness + explicit download API (extension model panel,
    // CLI/T-Line operators). No workspace context is required.
    if (pathname.startsWith("/api/browser/vision-model")) {
      const { handleVisionModelRoute } = await import("./core/runtime/visionModelApi.js");
      if (await handleVisionModelRoute(req, res, pathname, sendJSON)) return;
    }

    // Resolve a request-local workspace mode; never mutate the process-global mode
    // while handling HTTP requests because multiple workspaces may run concurrently.
    const targetWorkspace = resolveWorkspacePath(req);
    if (targetWorkspace === null) {
      sendJSON(res, 403, { error: "Forbidden workspace" });
      return;
    }

    const { workspaceMode } = await import("./core/ssh/workspaceMode.js");
    const requestSshConfig =
      targetWorkspace && (targetWorkspace.startsWith("ssh:") || targetWorkspace.startsWith("ssh://"))
        ? workspaceMode.parseSshTarget(targetWorkspace) ?? undefined
        : undefined;

    // CORS preflight for non-API routes (none mutate state today)
    if (req.method === "OPTIONS") {
      res.writeHead(204, buildCorsHeaders(req));
      res.end();
      return;
    }

    const { workspaceChainManager } = await import("./core/workspace/WorkspaceChainManager.js");
    await workspaceChainManager.runWithRequestContext(() =>
      workspaceMode.runWithWorkspaceConfig(requestSshConfig, async () => {
        try {
          // Chain activation and route execution share request-local workspace and chain state.
          if (targetWorkspace?.startsWith("chain:")) {
            const chainId = targetWorkspace.substring(6);
            const activeChain = workspaceChainManager.getActiveChain(targetWorkspace);
            if (!activeChain || activeChain.id !== chainId) {
              await workspaceChainManager.activateChain(chainId, targetWorkspace);
            }
          }

          const routeDeps = {
            activeSessions,
            lastActiveWorkspace,
            setLastActiveWorkspace: (ws: string) => { lastActiveWorkspace = ws; },
            isBrowseDialogOpen,
            setIsBrowseDialogOpen: (v: boolean) => { isBrowseDialogOpen = v; },
            serverDefaultClientMode,
            sseClients,
            sseClientContexts,
            browserInstances,
            prompts,
            pendingBrowserControls,
            replaySessionEvents: (res: http.ServerResponse, sessionId: string, cursor?: string) => {
              if (cursor === undefined) return;
              try {
                const replay = replayChatEvents(sessionId, cursor);
                if (replay.gap && !res.writableEnded) {
                  res.write(`data: ${JSON.stringify({ type: "chat_replay_gap", sessionId })}\n\n`);
                }
                for (const event of replay.events) {
                  if (!res.writableEnded) res.write(event);
                }
              } catch {
                for (const event of chatEventReplay.since(sessionId, cursor)) {
                  if (!res.writableEnded) res.write(event);
                }
              }
            },
            resolveSession,
            resolveWorkspacePath,
            resolveClientMode,
            createAgentForMode,
            broadcastEvent,
            sendJSON,
            readBody,
            executeBrowserControlOnClient,
            killVisionServerProcess
          };
          // Per-session preset isolation (T-Line): when the client sends an
          // explicit sessionId, run the route inside that session's Agent
          // context so preset reads/writes resolve to that window's preset
          // instead of disk/process-global state. No sessionId = legacy
          // global handling (backward compatible).
          const explicitSessionId = parsedUrl.searchParams.get("sessionId") || (req.headers["x-session-id"] as string) || "";
          let handled = false;
          if (explicitSessionId) {
            try {
              const presetSession = resolveSession(req, explicitSessionId);
              const presetAgent = presetSession?.agent;
              handled = presetAgent && agentLocalStorage.getStore() !== presetAgent
                ? await agentLocalStorage.run(presetAgent, () => handleServerRoute(req, res, pathname, parsedUrl, routeDeps))
                : await handleServerRoute(req, res, pathname, parsedUrl, routeDeps);
            } catch {
              handled = await handleServerRoute(req, res, pathname, parsedUrl, routeDeps);
            }
          } else {
            handled = await handleServerRoute(req, res, pathname, parsedUrl, routeDeps);
          }

          if (!handled) {
            sendJSON(res, 404, { error: "Not Found" });
          }
        } catch (err: any) {
          serverRuntimeLog("error", "[SERVER ERROR]", err);
          logToSuperAgentServerFile(`[SERVER ROUTE ERROR] ${err?.stack || err?.message || String(err)}`);
          sendJSON(res, 500, { error: err.message || String(err) });
        }
      })
    );
    } catch (err: any) {
      logToSuperAgentServerFile(`[SERVER REQUEST ERROR] ${err?.stack || err?.message || String(err)}`);
      try {
        if (!res.headersSent) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Bad Request" }));
        } else if (!res.writableEnded) {
          res.end();
        }
      } catch {}
    }
  });

  server.on("error", (err: any) => {
    logToSuperAgentServerFile(`[SERVER SOCKET ERROR] ${err?.stack || err?.message || String(err)}`);
    if (!silent) {
      serverRuntimeLog("error", "[Server Error]", err);
    }
  });

    server.on("upgrade", async (req, socket, head) => {
    try {
    const parsedUrl = new URL(req.url || "", `http://${req.headers.host || "127.0.0.1"}`);
    if (parsedUrl.pathname === "/api/browser/takeover/ws") {
      try {
        const { getTakeoverWebsocketProxy } = await import("./core/browserTakeover/index.js");
        const proxy = getTakeoverWebsocketProxy();
        await proxy.handleUpgrade(req, socket as any, head, isRequestAuthorized);
      } catch {
        socket.destroy();
      }
      return;
    }
    socket.destroy();
    } catch {
      try { socket.destroy(); } catch {}
    }
  });

  server.listen(port, '127.0.0.1', () => {
    // Launch only after successful server bind, never from tests/private Core
    // workers. GUI startup is best-effort and may never block API readiness.
    if (process.env.SUPERAGENT_CORE_WORKER !== "1") {
      void import("./core/runtime/trayAutoLauncher.js")
        .then(({ autoLaunchSuperAgentTray }) => autoLaunchSuperAgentTray())
        .catch(() => {});
    }
    // Muse auto-start is explicit opt-in in remote-agent.json. It never starts
    // a public tunnel, and its Telegram path is protected by a cross-process
    // polling lease so blue/green workers cannot both own getUpdates.
    void import("./core/runtime/museAutoStart.js")
      .then(({scheduleMuseAutoStart})=>scheduleMuseAutoStart())
      .catch(()=>{});
    // The dedicated Delegate Chrome extension is a WebSocket CLIENT.
    // Start the local listener when the SuperAgent server is ready, not
    // on the first delegate tool invocation (which left port 17341 closed).
    void import("./core/delegate/lifecycle.js")
      .then(({ startDelegateBridgeForAgentHost }) => startDelegateBridgeForAgentHost())
      .catch((error) => serverRuntimeLog("warn", "[Delegate] Bridge bootstrap failed:", error));
    // T-Line's SuperAgent REST core uses this same startup path. Start only
    // the isolated shared-model watchdog; never touch T-Line/MCP/tunnels.
    if(process.env.SUPERAGENT_CORE_WORKER!=="1") {
      void import("./core/senopatiLifecycle.js")
        .then(({scheduleSenopatiLifecycle})=>scheduleSenopatiLifecycle())
        .catch(()=>{});
    }
    // The supervisor owns public auth metadata; private workers must not
    // overwrite shared server-info or invalidate existing client tokens.
    if (process.env.SUPERAGENT_CORE_WORKER !== "1") {
    try {
      const serverInfoPath = path.join(getRootConfigDir(), "server-info.json");
      const portServerInfoPath = path.join(getRootConfigDir(), `server-info-${port}.json`);
      const infoPayload = JSON.stringify({
        port,
        pid: process.pid,
        authToken: serverAuthToken,
        startedAt: Date.now()
      }, null, 2);
      // Atomic replace with best-effort owner-only mode; clients must
      // never observe a partially written token during restart.
      for (const destination of [serverInfoPath, portServerInfoPath]) {
        const pending = destination + "." + process.pid + ".tmp";
        try {
          fs.writeFileSync(pending, infoPayload, { encoding: "utf-8", mode: 0o600 });
          fs.renameSync(pending, destination);
          try { fs.chmodSync(destination, 0o600); } catch { /* Windows ACL may differ */ }
        } finally {
          try { fs.rmSync(pending, { force: true }); } catch {}
        }
      }
    } catch {}
    }
    // Never expose bearer credentials in persisted diagnostic logs.
    logToSuperAgentServerFile('[SERVER] Auth token initialized (redacted).');
    if (!silent) {
      console.log(`\n🚀 SuperAgent Server v${getSuperAgentVersion()} is running at http://localhost:${port}`);
      console.log(`💡 Mode: REST API & Server-Sent Events (SSE)`);
      console.log(`🎯 Default Client Mode: ${serverDefaultClientMode}`);
      console.log(`📂 Current Workspace: ${lastActiveWorkspace}`);
      console.log('[SERVER] Auth token saved to protected server-info (redacted).');
      console.log("💡 API clients should authenticate with Authorization: Bearer or x-auth-token headers. SSE uses authenticated fetch.\n");
    }
  });

  // Start the Chrome Remote WSS bridge silently in the background if not in a test environment
  if (!process.env.VITEST && process.env.NODE_ENV !== "test" && process.env.SUPERAGENT_CORE_WORKER !== "1") {
    try {
      const { ensureRemoteChromeBridge } = await import("./core/tools/remoteChromeBridge.js");
      ensureRemoteChromeBridge().catch(() => {});
    } catch {}
  }

  return server;
}
