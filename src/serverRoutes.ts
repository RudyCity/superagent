import { registerActiveSessionProvider, queryWorkspaceCatalog, getWorkspaceCatalogEntry, type WorkspaceClassification, type WorkspaceCatalogSource } from "./core/project/workspaceCatalog.js";
import { getProject, registerProject, updateProject, removeProject } from "./core/project/projectRegistry.js";
import {
  grantProjectAccess,
  revokeProjectAccess,
  revokeAllProjectAccess,
  listProjectAccess,
  PROJECT_ACCESS_CAPABILITIES,
  type ProjectAccessCapability,
} from "./core/project/projectAccessPolicy.js";
import { isFullYoloMode } from "./core/permissions.js";
import { standaloneSshProjectProvider } from "./core/mcp/tools/standaloneSshProjectTools.js";
import {
  listSanitizedMcpIdentities,
  getMcpIdentityByHandle,
  getMostRecentMcpIdentityHandle,
} from "./core/mcp/mcpIdentityPresence.js";
import http from "http";
import crypto from "node:crypto";
import {
  acceptChatTurn, cancelChatSessionTurns, changeChatTurnState,
  deleteChatSessionTurnData, getChatTurn, getChatTurnMetrics, listChatTurns,
  resumeRecoverableChatTurns, startSessionTurnWorker, stopSessionTurnWorker,
} from "./core/conversation/index.js";
import {
  readCoreAgentSessionReceipt, writeCoreAgentSessionReceipt,
  noteCoreAgentSessionTurn, decideExplicitCoreSessionResume,
} from "./core/runtime/coreAgentSessionCheckpoint.js";
import { collectSessionOwnedAgents } from "./core/utils/sessionAgentOwnership.js";
import {
  SESSION_BOUND_ELSEWHERE,
  decideSessionBinding, decideSessionRelease, sameChatWorkspace as sameChatWorkspaceShared,
} from "./core/runtime/sessionBinding.js";
import { getSessionWorkingDirectoryFromDb } from "./core/storage/historyDb.js";
import path from "path";
import fs from "fs";
import { URL } from "url";
import { logE2E } from "./core/utils/unifiedLogger.js";
import type { Agent } from "./core/agent.js";
import { normalizeClientTimeZone } from "./core/context/timeContext.js";
import { attachVisualBlocks } from "./core/content/visualBlocks.js";
import { 
  getSettings,
  getModelPresets, 
  addTrustedDirectory, 
  ensureDirectoryTrusted, 
  getPresets, 
  getActivePresetId, 
  getActivePreset,
  setActivePresetId, 
  applyModelPreset,
  saveModelPreset,
  deleteModelPreset,
  convertModelPresetToJSON,
  syncPresetsToModelConfig,
  savePreset,
  deletePreset,
  getProviders,
  addProvider,
  removeProvider,
  switchActiveProvider,
  loadModelConfig,
  mutateModelConfig,
  updateSettings, 
  listHistorySessions, 
  listHistorySessionsPaginated,
  getTrustedDirectories, 
  generateSessionId, 
  getInstalledSkills,
  exportSession,
  saveWorkspaceToDb,
  saveSessionToDb,
  loadSessionFromDb,
  clearHistoryCache,
  getWorkspaceId,
  getWorkspaceFromDb,
  getSuperAgentVersion
} from "./core/config.js";
import { subagentInstances, backgroundTasks } from "./core/tools/state.js";
import { getBrowserMacros, saveBrowserMacro, deleteBrowserMacro } from "./core/config/browserMacros.js";
import { getRMemoryClient, getRMemoryProjectId, isRmemoryActive } from "./core/rmemoryUtil.js";
import { createMemoryRecordMetadata } from "./core/memoryRecord.js";
import { detectScopedMemoryConflicts, filterEligibleMemoryRecords, previewMemoryRetention } from "./core/memoryLifecycle.js";
import { getRootConfigDir } from "./core/config/paths.js";
import { buildCorsHeaders, isPathInsideOrEqual } from "./core/utils/serverSecurity.js";
import { parseStoredHistoryContent } from "./core/utils/parseStoredHistoryContent.js";
import { maskApiKey, isMaskedApiKey } from "./core/config.js";
import { isPendingPromptOwner } from "./core/agent/pendingPromptOwnership.js";
import { recordAgentTimeline } from "./core/channels/tlineAgentTimeline.js";
import { readSenopatiReadiness } from "./core/senopatiReadiness.js";
import { cancelTlineApproval, decideTlineApproval, getTlineApproval, listTlineApprovals } from "./core/channels/tlineApprovalRegistry.js";
import { getNormalizedProjectPath } from "./core/tools/helpers.js";
import { serverRuntimeLog } from "./core/utils/runtimeLog.js";

/** Persist an atomic memory under a canonical project/global scope. Never trust a client-supplied project ID. */
async function saveScopedAtomicMemory(
  client: any,
  options: { id: string; content: string; type?: string; scope?: string; projectId: string; source: string },
): Promise<void> {
  const scope = options.scope === "global" ? "global" : "project";
  const now = new Date().toISOString();
  const prefix = scope === "global" ? "[global]" : `[project:${options.projectId}]`;
  const contentWithoutCallerScope = String(options.content || "").replace(/^\[(?:global|project(?::[^\]]+)?)\]\s*/i, "");
  await client.updateAtomic({
    id: options.id,
    content: `${prefix} ${contentWithoutCallerScope}`,
    metadata: createMemoryRecordMetadata({
      memoryId: options.id,
      memoryType: options.type || "fact",
      scope,
      projectId: options.projectId,
      source: options.source,
      now,
    }),
  });
}

function isSharedMemoryVisible(entry: any, scope: "all" | "project" | "global", activeProjectPath: string): boolean {
  if (entry?.scope === "global") return scope !== "project";
  if (scope === "global" || entry?.scope !== "project" || typeof entry.projectPath !== "string" || !entry.projectPath) return false;
  try { return getNormalizedProjectPath(entry.projectPath) === activeProjectPath; } catch { return false; }
}

function isAtomicMemoryVisible(item: any, scope: "all" | "project" | "global", projectId: string): boolean {
  const metadata = item?.metadata || {};
  const content = String(item?.content || "");
  const isGlobal = metadata.scope === "global" || (!metadata.scope && content.startsWith("[global]"));
  const isProject = (metadata.scope === "project" && metadata.projectId === projectId) || (!metadata.scope && content.startsWith(`[project:${projectId}]`));
  return scope === "project" ? isProject : scope === "global" ? isGlobal : isGlobal || isProject;
}

function upsertSharedMemoryEntry(options: { key: string; value: string; source: string; scope?: string; workspace: string }): void {
  const scope = options.scope === "global" ? "global" : "project";
  const projectPath = getNormalizedProjectPath(options.workspace);
  const sharedMemPath = path.join(getRootConfigDir(), "shared-memory.json");
  fs.mkdirSync(path.dirname(sharedMemPath), { recursive: true });
  let memories: any[] = [];
  if (fs.existsSync(sharedMemPath)) {
    try { memories = JSON.parse(fs.readFileSync(sharedMemPath, "utf-8")); } catch {}
    if (!Array.isArray(memories)) memories = [];
  }
  const entry = { key: options.key, value: options.value, source: options.source, timestamp: Date.now(), scope, ...(scope === "project" ? { projectPath } : {}) };
  const index = memories.findIndex((candidate: any) => {
    if (String(candidate.key || "").toLowerCase() !== options.key.toLowerCase() || (candidate.scope || "project") !== scope) return false;
    if (scope === "global") return true;
    if (typeof candidate.projectPath !== "string" || !candidate.projectPath) return false;
    try { return getNormalizedProjectPath(candidate.projectPath) === projectPath; } catch { return false; }
  });
  if (index >= 0) memories[index] = { ...memories[index], ...entry };
  else memories.push(entry);
  const tempPath = sharedMemPath + ".tmp";
  fs.writeFileSync(tempPath, JSON.stringify(memories, null, 2), "utf-8");
  fs.renameSync(tempPath, sharedMemPath);
}

function sameChatWorkspace(a: string, b: string): boolean {
  return sameChatWorkspaceShared(a, b);
}

function startChatTurnRuntime(session: any, broadcastEvent: (event: any) => void): void {
  startSessionTurnWorker(session, broadcastEvent, async (_current, queuedMessage) => {
    if (session.clientMode === "tline") {
      const { runWithTrustedTlineCreator } = await import("./core/channels/tlineJobCreator.js");
      await runWithTrustedTlineCreator({
        clientMode: "tline", sessionId: session.sessionId, workspace: session.workspace,
      }, () => session.agent.sendMessage(queuedMessage as any));
    } else {
      await session.agent.sendMessage(queuedMessage as any);
    }
  });
}

/** Team board projection for the read-only T-Line panel. `blockers` is a count,
 * not the strings: the desktop only renders a badge and the payload stays small.
 * A named team other than the active one resolves to `null` (the route rejects
 * it), so a caller cannot select an arbitrary board. A disabled layer or a
 * missing team is an empty board, never an error: an older desktop must render
 * an empty state instead of failing.
 *
 * The board is scoped by the route-validated workspace, so this payload is
 * deliberately workspace-free: the client already knows which workspace it
 * asked for, cannot choose another one, and the panel renders the resolved
 * board only. A legacy board (`workspace IS NULL`) is still served from any
 * workspace — that rule lives in `listTeams`, not here. */
export interface TeamStatePayload {
  team: {
    id: string;
    status: string;
    goal: { objective: string; acceptance: string[]; revision: number };
  } | null;
  members: Array<{
    agentId: string;
    role: string;
    status: string;
    currentTaskId: string | null;
  }>;
  tasks: Array<{
    id: string;
    title: string;
    status: string;
    assignee: string | null;
    leaseExpiresAt: number | null;
    dependsOn: string[];
    blockers: number;
  }>;
  counts: { total: number; pending: number; claimed: number; done: number };
}

export function emptyTeamStatePayload(): TeamStatePayload {
  return {
    team: null,
    members: [],
    tasks: [],
    counts: { total: 0, pending: 0, claimed: 0, done: 0 },
  };
}

export async function buildTeamStatePayload(requestedTeamId?: string, workspace?: string): Promise<TeamStatePayload | null> {
  try {
    const { isTeamCoordinationEnabled, resolveActiveTeamId } = await import("./core/team/teamContext.js");
    if (!isTeamCoordinationEnabled()) return emptyTeamStatePayload();
    // The workspace is a server-resolved scope, never a client input: the route
    // hands over the one it validated against the active T-Line session. With
    // it omitted the newest open team profile-wide wins (pre-workspace
    // behaviour); with it the store's rule applies — this workspace's boards
    // plus legacy NULL-workspace boards, newest first. Naming a different team
    // is a mismatch to reject, not an arbitrary lookup to serve.
    const activeTeamId = resolveActiveTeamId(undefined, workspace);
    if (!activeTeamId) return emptyTeamStatePayload();
    if (requestedTeamId && requestedTeamId !== activeTeamId) return null;
    const { getTeam } = await import("./core/team/teamStore.js");
    const state = getTeam(activeTeamId);
    if (!state) return emptyTeamStatePayload();
    const tasks = state.tasks.map((task) => ({
      id: task.id,
      title: task.title,
      status: task.status,
      assignee: task.assignee ?? null,
      leaseExpiresAt: task.leaseExpiresAt ?? null,
      dependsOn: [...task.dependsOn],
      blockers: task.blockers.length,
    }));
    return {
      team: {
        id: state.id,
        status: state.status,
        goal: {
          objective: state.goal.objective,
          acceptance: [...state.goal.acceptance],
          revision: state.goal.revision,
        },
      },
      members: state.members.map((member) => ({
        agentId: member.agentId,
        role: member.role,
        status: member.status,
        currentTaskId: member.currentTaskId ?? null,
      })),
      tasks,
      counts: {
        total: tasks.length,
        // Same convention as team_status / buildTeamSnapshot: claimed folds
        // in_progress in, done is terminal completion only.
        pending: tasks.filter((task) => task.status === "pending").length,
        claimed: tasks.filter((task) => task.status === "claimed" || task.status === "in_progress").length,
        done: tasks.filter((task) => task.status === "done").length,
      },
    };
  } catch {
    // An unreadable store must render as an empty board, never as a failure.
    return emptyTeamStatePayload();
  }
}

export async function handleServerRoute(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  pathname: string,
  parsedUrl: URL,
  ctx: {
    activeSessions: Map<string, any>;
    lastActiveWorkspace: string;
    setLastActiveWorkspace: (ws: string) => void;
    isBrowseDialogOpen: boolean;
    setIsBrowseDialogOpen: (v: boolean) => void;
    serverDefaultClientMode: any;
    sseClients: Set<http.ServerResponse>;
    sseClientContexts: Map<http.ServerResponse, { sessionId?: string; workspace?: string }>;
    browserInstances: Map<string, any>;
    pendingPermissions: Map<string, { resolve: (approval: boolean | "session") => void; ownerAgent?: any; sessionId?: string; workspace: string }>;
    pendingQuestions: Map<string, { resolve: (answer: any) => void; ownerAgent?: any; sessionId?: string; workspace: string }>;
    pendingPlans: Map<string, { resolve: (decision: { approved: boolean; feedback?: string }) => void; ownerAgent?: any; sessionId?: string; workspace: string }>;
    pendingBrowserControls: Map<string, { resolve: (val: string) => void; reject: (err: any) => void; controlToken: string }>;
    replaySessionEvents: (res: http.ServerResponse, sessionId: string, cursor?: string) => void;
    resolveSession: (req: http.IncomingMessage, sessionId?: string, explicitWorkspace?: string) => any;
    resolveWorkspacePath: (req: http.IncomingMessage) => string | null;
    resolveClientMode: (req: http.IncomingMessage, body?: any, defaultMode?: any) => any;
    createAgentForMode: (targetWorkspace: string, targetMode: "single", targetClientMode: any, agentProfile?: any) => Promise<Agent>;
    broadcastEvent: (event: any) => void;
    sendJSON: (res: http.ServerResponse, status: number, data: any) => void;
    readBody: (req: http.IncomingMessage, maxBytes?: number) => Promise<string>;
    executeBrowserControlOnClient: (action: string, target: string, value?: string, instanceId?: string) => Promise<string>;
    killVisionServerProcess: () => void;
  }
): Promise<boolean> {
  const {
    activeSessions,
    lastActiveWorkspace,
    setLastActiveWorkspace,
    serverDefaultClientMode,
    sseClients,
    sseClientContexts,
    browserInstances,
    pendingPermissions,
    pendingQuestions,
    pendingPlans,
    pendingBrowserControls,
    replaySessionEvents,
    resolveSession,
    resolveWorkspacePath,
    resolveClientMode,
    createAgentForMode,
    broadcastEvent,
    sendJSON,
    readBody,
    executeBrowserControlOnClient,
    killVisionServerProcess
  } = ctx;

  // ─── Plugin-contributed HTTP routes (reserved singular `/api/plugin/` prefix) ──
  // Plugins can never claim a Core path: their routes are mounted under
  // `/api/plugin/<pluginId>/<path>`, while the plural `/api/plugins` management
  // endpoints stay owned by Core further down this routing table.
  if (pathname === "/api/plugin" || pathname.startsWith("/api/plugin/")) {
    const { pluginHttpRegistry, invokePluginHttpRoute } = await import("./core/plugins/httpRoutes.js");
    const method = req.method || "GET";
    const match = pluginHttpRegistry.match(method, pathname);
    if (!match) {
      sendJSON(res, 404, { success: false, error: `No plugin route for ${method} ${pathname}` });
      return true;
    }
    const definition = match.definition;
    const { verifyWebhookRequest, getWebhookSecret, checkWebhookRateLimit, WEBHOOK_SIGNATURE_HEADER, WEBHOOK_SECRET_HEADER } =
      await import("./core/plugins/webhookAuth.js");
    const { logWebhookRequest } = await import("./core/plugins/webhookAudit.js");
    const maxBodyBytes = definition.maxBodyBytes || 5 * 1024 * 1024;
    const audit = (status: number, outcome: "delivered" | "rejected" | "error", reason?: string) => {
      if (definition.auth !== "public") return;
      logWebhookRequest({
        pluginId: definition.pluginId,
        routeId: definition.id,
        mode: definition.verify,
        method,
        remoteAddress: req.socket.remoteAddress,
        status,
        outcome,
        bytes: Buffer.byteLength(rawBody),
        reason,
      });
    };

    let rawBody = "";
    const rejectBodyTooLarge = () => {
      audit(413, "rejected", "body_too_large");
      sendJSON(res, 413, { success: false, error: "PLUGIN_WEBHOOK_BODY_TOO_LARGE", limit: maxBodyBytes });
    };
    const readRawBody = async (): Promise<boolean> => {
      if (!(method === "POST" || method === "PUT" || method === "PATCH")) return true;
      try {
        // Hand the route's own cap to the reader so an oversized flood is
        // refused while it is still streaming, not after buffering up to the
        // global 32 MiB ceiling that other callers share.
        rawBody = await readBody(req, maxBodyBytes);
      } catch (error) {
        if (error instanceof Error && /too large/i.test(error.message)) {
          rejectBodyTooLarge();
          return false;
        }
        sendJSON(res, 400, { success: false, error: "Unreadable request body" });
        return false;
      }
      // Defense in depth: the reader caps bytes on the wire, this caps the
      // decoded body (invalid UTF-8 can grow when replacement-decoded).
      if (Buffer.byteLength(rawBody) > maxBodyBytes) {
        rejectBodyTooLarge();
        return false;
      }
      return true;
    };

    if (definition.auth === "operator") {
      // Reuse the same Core operator credential check as every other `/api/*`
      // route; the outer bearer gate may already have run, so this rejects
      // callers that reached dispatch without the operator credential.
      const { isRequestAuthorized } = await import("./core/utils/serverSecurity.js");
      if (!isRequestAuthorized(req, parsedUrl)) {
        sendJSON(res, 401, { success: false, error: "Unauthorized" });
        return true;
      }
      if (!(await readRawBody())) return true;
    } else if (definition.auth === "public") {
      // Rate limit first: an unauthenticated flood must never reach the body
      // reader, the audit log or the reply path.
      if (!checkWebhookRateLimit(definition.pluginId, req.socket.remoteAddress)) {
        sendJSON(res, 429, { success: false, error: "PLUGIN_WEBHOOK_RATE_LIMITED" });
        return true;
      }
      // Public contributions are POST webhooks only and never expose data.
      if (method !== "POST") {
        audit(403, "rejected", "post_only");
        sendJSON(res, 403, { success: false, error: "PLUGIN_PUBLIC_ROUTE_POST_ONLY" });
        return true;
      }
      // A browser page must never reach a local webhook via DNS rebinding.
      if (req.headers.origin || req.headers.referer) {
        audit(403, "rejected", "browser_origin");
        sendJSON(res, 403, { success: false, error: "PLUGIN_PUBLIC_ROUTE_BROWSER_ORIGIN" });
        return true;
      }
      if (!(await readRawBody())) return true;

      if (definition.verify !== "plugin") {
        // `verify:"plugin"` delegates signature checking to the handler; every
        // other public route uses the SuperAgent webhook HMAC.
        const hasCredential =
          Boolean(req.headers[WEBHOOK_SIGNATURE_HEADER]) || Boolean(req.headers[WEBHOOK_SECRET_HEADER]);
        let authorized = false;
        let reason = getWebhookSecret(definition.pluginId) ? "missing_signature" : "no_secret";

        if (hasCredential) {
          const verdict = verifyWebhookRequest({
            pluginId: definition.pluginId,
            headers: req.headers,
            rawBody,
            remoteAddress: req.socket.remoteAddress,
            skipRateLimit: true,
          });
          authorized = verdict.ok;
          if (!verdict.ok) reason = verdict.reason;
        }

        if (!authorized) {
          // An unsigned loopback call is an explicit per-route opt-in: any
          // header-transparent TCP forward (ssh -R, socat) also appears local,
          // so this shortcut cannot be assumed safe. Host must name the exact
          // local port and no proxy header may be present.
          if (definition.allowUnsignedLoopback) {
            const privatePeer = ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress || "");
            const forwarded = ["forwarded", "x-forwarded-for", "x-forwarded-host", "x-forwarded-proto",
              "x-real-ip", "x-client-ip", "true-client-ip", "x-forwarded-port", "via", "proxy-connection",
              "cdn-loop", "cf-connecting-ip", "cf-ray"].some(name => Object.hasOwn(req.headers, name));
            let privateHost = false;
            try {
              const host = String(req.headers.host || "");
              const parsedHost = new URL("http://" + host);
              const localPort = (req.socket as any).localPort;
              const hostPort = Number(parsedHost.port || ((req.socket as any).encrypted ? 443 : 80));
              privateHost = parsedHost.host === host && !parsedHost.username &&
                (parsedHost.hostname === "localhost" || parsedHost.hostname === "127.0.0.1" ||
                 parsedHost.hostname === "[::1]") &&
                (localPort === undefined || hostPort === localPort);
            } catch {
              // Reject malformed/DNS-rebinding host headers.
            }
            authorized = privatePeer && privateHost && !forwarded;
            if (!authorized) reason = forwarded ? "loopback_required" : reason;
          }
        }

        if (!authorized) {
          audit(401, "rejected", reason);
          sendJSON(res, 401, {
            success: false,
            error: "Invalid webhook authentication",
            reason,
          });
          return true;
        }
      }
    } else {
      // Unknown auth mode: fail closed rather than serving it as public.
      sendJSON(res, 403, { success: false, error: "PLUGIN_ROUTE_AUTH_INVALID" });
      return true;
    }

    let body: unknown;
    if (method === "POST" || method === "PUT" || method === "PATCH") {
      try {
        body = rawBody.trim() ? JSON.parse(rawBody) : {};
      } catch {
        // A plugin-verified webhook still gets the exact raw body; only our own
        // JSON-shaped routes require a parsable payload.
        if (definition.verify !== "plugin") {
          audit(400, "rejected", "invalid_json");
          sendJSON(res, 400, { success: false, error: "Invalid JSON body" });
          return true;
        }
        body = null;
      }
    }

    try {
      const query: Record<string, string> = {};
      parsedUrl.searchParams.forEach((value, key) => { query[key] = value; });
      const result = await invokePluginHttpRoute(match, {
        method,
        query,
        body,
        rawBody,
        headers: req.headers,
      });
      audit(result.status, result.status >= 400 ? "rejected" : "delivered");
      sendJSON(res, result.status, result.body);
    } catch (err: any) {
      audit(502, "error", err?.message ? String(err.message) : "handler_failed");
      sendJSON(res, 502, {
        success: false,
        plugin: definition.pluginId,
        error: err?.message ? String(err.message) : "Plugin route failed",
      });
    }
    return true;
  }

  // Wire active session snapshots for Workspace Catalog and MCP discovery
  registerActiveSessionProvider(() => {
    return Array.from(activeSessions.values()).map((s: any) => ({
      workspace: s.workspace,
      sessionId: s.sessionId,
      lastActiveTime: s.lastActiveTime || Date.now(),
    }));
  });

  // Only the SAME Core-owned Delegate bridge may execute forwarded MCP calls.
  // The outer /api bearer gate is retained, but bearer + loopback alone never
  // establish originating MCP identity. Signed, one-use attestations do.
  if (pathname === "/api/delegate/mcp-dispatch") {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Content-Type-Options", "nosniff");
    const local = ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress || "");
    const localHost = /^(?:127\.0\.0\.1|localhost)(?::\d+)?$/i.test(String(req.headers.host || ""));
    if (!local || !localHost || req.headers.origin || req.headers.referer ||
        req.headers["x-forwarded-for"] || req.headers["x-forwarded-host"] ||
        req.headers["x-forwarded-proto"] || req.headers["cf-connecting-ip"] ||
        req.headers["cf-ray"]) {
      sendJSON(res, 403, { success: false, error: "DELEGATE_MCP_LOCAL_ONLY" });
      return true;
    }
    const { isRequestAuthorized } = await import("./core/utils/serverSecurity.js");
    const bearer = typeof req.headers.authorization === "string" &&
      /^Bearer [^\s]+$/.test(req.headers.authorization);
    const headerToken = typeof req.headers["x-auth-token"] === "string" &&
      req.headers["x-auth-token"].length > 0;
    if ((!bearer && !headerToken) || !isRequestAuthorized(req, parsedUrl)) {
      sendJSON(res, 401, { success: false, error: "DELEGATE_MCP_AUTH_REQUIRED" });
      return true;
    }
    if (req.method !== "POST") {
      sendJSON(res, 405, { success: false, error: "DELEGATE_MCP_POST_REQUIRED" });
      return true;
    }

    let parsed: unknown;
    try {
      const raw = await readBody(req);
      // The signed envelope adds attestation metadata around arguments whose
      // canonical payload is independently capped at 105,000 bytes.
      if (Buffer.byteLength(raw, "utf8") > 112_000) {
        sendJSON(res, 413, { success: false, error: "DELEGATE_MCP_PAYLOAD_TOO_LARGE" });
        return true;
      }
      parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        sendJSON(res, 400, { success: false, error: "DELEGATE_MCP_INVALID_REQUEST" });
        return true;
      }
    } catch {
      sendJSON(res, 400, { success: false, error: "DELEGATE_MCP_INVALID_REQUEST" });
      return true;
    }

    try {
      const { withVerifiedDelegateForwardedPrincipal } =
        await import("./core/browserTransport/delegateForwardedPrincipal.js");
      // Do not inspect or dispatch caller-provided names or arguments until the
      // verifier authenticates their MAC, target, age, and consumes the nonce.
      // All downstream awaited operations retain the verified MCP ALS principal.
      await withVerifiedDelegateForwardedPrincipal(parsed, async verified => {
        const { name, arguments: args } = verified;
        const { DELEGATE_MCP_TOOL_NAMES, validateDelegateMcpArgs } =
          await import("./core/mcp/tools/delegateMcpTools.js");
        const browserTool = name === "superagent_chrome_cdp" || name === "superagent_chrome_vision";
        // A valid MAC binds each selector, but a signed request can still
        // combine contradictory qualified target/profile/tab hints. Reject
        // these before reaching *any* host-owned browser handler.
        if (browserTool && verified.target.targetId) {
          const { parseBrowserTargetId } =
            await import("./core/browserTransport/targetIdentity.js");
          const target = parseBrowserTargetId(verified.target.targetId);
          if (!target || target.kind !== "delegate" ||
              (verified.target.clientId !== null &&
               target.connectionId !== verified.target.clientId) ||
              (verified.target.tabId !== null &&
               target.tabId !== verified.target.tabId)) {
            sendJSON(res, 403, { success: false, error: "DELEGATE_MCP_TARGET_DENIED" });
            return;
          }
        }
        const invalid = browserTool
          ? (await import("./core/mcp/tools/chromeMcpTools.js"))
              .validateDelegateBrowserHostArgs(name, args)
          : validateDelegateMcpArgs(name, args);
        if (invalid) {
          // Do not leak raw caller payloads or secret-bearing validation messages.
          sendJSON(res, 400, { success: false, error: "DELEGATE_MCP_ARGUMENTS_REJECTED" });
          return;
        }
        if (browserTool) {
          const [{ handleControlChromeCdp, handleControlChromeVision }, { sanitizeDelegateBrowserDispatchError }] =
            await Promise.all([
              import("./core/mcp/tools/chromeMcpTools.js"),
              import("./core/browserTransport/delegateDispatchError.js"),
            ]);
          const response = name === "superagent_chrome_cdp"
            ? await handleControlChromeCdp(args, { hostOwned: true })
            : await handleControlChromeVision(args, { hostOwned: true });
          const failed = response.isError === true;
          const result = response.content.map(item => item.type === "text" ? item.text : "").join("\n");
          sendJSON(res, failed ? 409 : 200, {
            success: !failed,
            ...(failed ? { error: sanitizeDelegateBrowserDispatchError(result) } : { result }),
          });
          return;
        }
        const {
          delegateReadChatTool, delegateListChatsTool, delegateReadChatFullTool,
          delegateSearchHistoryTool, delegateSyncHistoryTool, delegateSearchIndexTool,
          delegateDoctorTool, delegateRunUntilDoneTool, delegateInspectChatConfigTool, delegateConfigureChatTool,
          delegateCreateChatTool, delegateSendMessageTool, delegateStopGenerationTool,
        } = await import("./core/tools/delegateTools.js");
        const tools: Record<string, typeof delegateReadChatTool> = {
          [DELEGATE_MCP_TOOL_NAMES.read]: delegateReadChatTool,
          [DELEGATE_MCP_TOOL_NAMES.list]: delegateListChatsTool,
          [DELEGATE_MCP_TOOL_NAMES.readFull]: delegateReadChatFullTool,
          [DELEGATE_MCP_TOOL_NAMES.search]: delegateSearchHistoryTool,
          [DELEGATE_MCP_TOOL_NAMES.sync]: delegateSyncHistoryTool,
          [DELEGATE_MCP_TOOL_NAMES.searchIndex]: delegateSearchIndexTool,
          [DELEGATE_MCP_TOOL_NAMES.doctor]: delegateDoctorTool,
          [DELEGATE_MCP_TOOL_NAMES.runUntilDone]: delegateRunUntilDoneTool,
          [DELEGATE_MCP_TOOL_NAMES.inspectConfig]: delegateInspectChatConfigTool,
          [DELEGATE_MCP_TOOL_NAMES.configure]: delegateConfigureChatTool,
          [DELEGATE_MCP_TOOL_NAMES.create]: delegateCreateChatTool,
          [DELEGATE_MCP_TOOL_NAMES.send]: delegateSendMessageTool,
          [DELEGATE_MCP_TOOL_NAMES.stop]: delegateStopGenerationTool,
        };
        const handler = tools[name];
        if (!handler) {
          sendJSON(res, 400, { success: false, error: "DELEGATE_MCP_TOOL_NOT_ALLOWED" });
          return;
        }
        const result = await handler.execute(args, process.cwd());
        const failed = result.startsWith("Error:");
        const safeFailureCode = failed
          ? (result.match(/(?:DELEGATE|CHATGPT)_[A-Z0-9_]+/)?.[0] || "DELEGATE_MCP_TOOL_FAILED")
          : null;
        sendJSON(res, failed ? 409 : 200, {
          success: !failed,
          ...(failed ? { error: safeFailureCode } : { result }),
        });
      });
    } catch (error) {
      // All verifier failures are explicit denies, including when private
      // channel bootstrap is absent. Never echo the MAC, token, target or URL.
      const code = error instanceof Error ? error.message : "";
      const replay = code === "DELEGATE_FORWARD_REPLAY" ||
        code === "DELEGATE_FORWARD_REPLAY_CACHE_FULL";
      sendJSON(res, replay ? 409 : 403, {
        success: false,
        error: replay ? "DELEGATE_MCP_ATTESTATION_REPLAY" : "DELEGATE_MCP_ATTESTATION_DENIED",
      });
    }
    return true;
  }

  // An explicit abort settles the read-only UI registry as well as the real
  // pending permission promise. Never turn historical metadata into authority.
  const markCancelledTlinePermission = (
    id: string, pending: { sessionId?: string; workspace: string },
  ) => {
    if (cancelTlineApproval(id, pending.sessionId, pending.workspace)) {
      recordAgentTimeline({ workspace: pending.workspace, sessionId: pending.sessionId! }, {
        kind: "permission_decided", actor: "main", status: "cancelled",
      });
    }
  };

  if (pathname === "/api/tline/agent-timeline" ||
      pathname === "/api/tline/agent-timeline/stream") {
    const { handleTlineAgentTimelineRoute } = await import("./core/channels/tlineAgentTimelineHttp.js");
    return handleTlineAgentTimelineRoute(req, res, pathname, parsedUrl, { resolveSession, sendJSON });
  }

  if (pathname === "/api/tline/approvals") {
    if (req.method !== "GET") { sendJSON(res, 405, { error: "GET required" }); return true; }
    const sessionId = parsedUrl.searchParams.get("sessionId");
    const workspace = parsedUrl.searchParams.get("workspace");
    const session = sessionId && workspace ? resolveSession(req, sessionId, workspace) : null;
    if (!session || session.clientMode !== "tline" || session.workspace !== workspace ||
        session.sessionId !== sessionId || req.headers["x-workspace-path"] !== workspace ||
        req.headers["x-client-mode"] !== "tline") {
      sendJSON(res, 403, { error: "Exact active T-Line owner required" }); return true;
    }
    res.setHeader("Cache-Control", "no-store");
    sendJSON(res, 200, { success: true, sessionId, approvals: listTlineApprovals(sessionId!, workspace!) });
    return true;
  }

  // Session-scoped assistant task metadata. The outer server authentication and
  // request-local workspace policy run before this endpoint is reached.
  if (pathname.startsWith("/api/assistant/tasks")) {
    const { handleAssistantTaskHttpRoute } = await import("./core/assistant/assistantTaskHttpRoutes.js");
    if (await handleAssistantTaskHttpRoute(req, res, pathname, parsedUrl, {
      resolveSession, readBody, sendJSON,
    })) return true;
  }

  // Motion API reuses the existing /api authorization and validated workspace gate.
  if (pathname === "/api/studio" || pathname.startsWith("/api/studio/") || pathname === "/api/motion" || pathname.startsWith("/api/motion/")) {
    const { handleMotionHttpRoute } = await import("./core/motion/motionRoutes.js");
    return handleMotionHttpRoute(req, res, pathname, parsedUrl, { resolveWorkspacePath, sendJSON });
  }

  // ─── Omnichannel Gateway Routes ─────────────────────────────────────────────
  if (pathname.startsWith("/api/gateway")) {
    const { handleGatewayRoutes } = await import("./core/gateway/gatewayRoutes.js");
    const handled = await handleGatewayRoutes(req, res, pathname, parsedUrl, {
      sendJSON,
      readBody,
      executeAgentPrompt: async (prompt: string, workspace: string, sessionId?: string) => {
        let session = resolveSession(req, sessionId, workspace);
        if (!session) {
          const agent = await createAgentForMode(workspace, "single", serverDefaultClientMode);
          session = {
            agent,
            workspace,
            mode: "single",
            clientMode: serverDefaultClientMode,
            sessionId: sessionId || (agent as any).sessionId || `sess_${Date.now()}`,
            isCliSession: false
          };
          activeSessions.set(session.sessionId, session);
        }
        let accumulated = "";
        const origOnEvent = (session.agent as any).onEvent;
        const interceptor = (event: any) => {
          if (event?.type === "text" && event?.content) accumulated += event.content;
          if (origOnEvent) origOnEvent(event);
        };
        (session.agent as any).onEvent = interceptor;
        try {
          await session.agent.sendMessage(prompt);
        } finally {
          (session.agent as any).onEvent = origOnEvent;
        }
        return accumulated || "[Action completed]";
      }
    });
    if (handled) return true;
  }

  // External ChatGPT worker lifecycle (authenticated local Core operator API).
  {
    const { handleExternalLifecycleRoutes } = await import("./core/lifecycle/lifecycleRoutes.js");
    if (await handleExternalLifecycleRoutes(req, res, pathname, { sendJSON, readBody })) return true;
  }

  // ─── Headless Daemon & Cron Scheduler Routes ────────────────────────────────
  if (pathname.startsWith("/api/daemon")) {
    const { handleDaemonRoutes } = await import("./core/daemon/daemonRoutes.js");
    const handled = await handleDaemonRoutes(req, res, pathname, parsedUrl, {
      sendJSON,
      readBody
    });
    if (handled) return true;
  }

  // ─── Autonomous Skill Synthesizer Routes ────────────────────────────────────
  if (pathname.startsWith("/api/skills/synthesiz") || pathname === "/api/skills/candidates") {
    const { handleSkillRoutes } = await import("./core/skills/skillRoutes.js");
    const handled = await handleSkillRoutes(req, res, pathname, parsedUrl, {
      sendJSON,
      readBody,
      resolveWorkspacePath
    });
    if (handled) return true;
  }

  // SSE Endpoint
  if (pathname === "/api/events" && req.method === "GET") {
    const requestedSessionId = parsedUrl.searchParams.get("sessionId") || undefined;
    if (resolveClientMode(req) === "chrome-extension" && !requestedSessionId) {
      sendJSON(res, 400, { error: "SSE requires a sessionId." });
      return true;
    }
    const resolvedSession = requestedSessionId ? resolveSession(req, requestedSessionId) : null;
    if (requestedSessionId && !resolvedSession) {
      sendJSON(res, 404, { error: "SSE session does not exist in this workspace." });
      return true;
    }
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      "Connection": "keep-alive",
      ...buildCorsHeaders(req),
    });
    try { (res.socket as any)?.setNoDelay(true); } catch {}
    sseClients.add(res);
    res.write(": connected\n\n");
    if (resolvedSession && parsedUrl.searchParams.has("lastEventId")) {
      replaySessionEvents(res, resolvedSession.sessionId, parsedUrl.searchParams.get("lastEventId") || undefined);
    }
    const requestedWorkspace = parsedUrl.searchParams.get("workspace") || undefined;
    const resolvedWorkspace = requestedWorkspace ? resolveWorkspacePath(req) || undefined : resolvedSession?.workspace;
    sseClientContexts.set(res, {
      ...(resolvedSession?.sessionId ? { sessionId: resolvedSession.sessionId } : {}),
      ...(resolvedWorkspace ? { workspace: resolvedWorkspace } : {}),
    });
    res.on("close", () => {
      clearInterval(keepAliveInterval);
      sseClients.delete(res);
      sseClientContexts.delete(res);
      const clientId = parsedUrl.searchParams.get("clientId") || "";
      const windowId = parsedUrl.searchParams.get("windowId") || "";
      const instanceKey = clientId && windowId ? `${clientId}:${windowId}` : "";
      if (instanceKey && browserInstances.get(instanceKey)?.res === res) {
        browserInstances.delete(instanceKey);
      }
    });

    const clientId = parsedUrl.searchParams.get("clientId") || "";
    const windowId = parsedUrl.searchParams.get("windowId") || "";
    const tabTitle = parsedUrl.searchParams.get("tabTitle") || "";
    const tabUrl = parsedUrl.searchParams.get("tabUrl") || "";
    const profileName = parsedUrl.searchParams.get("profileName") || "";

    const instanceKey = clientId && windowId ? `${clientId}:${windowId}` : "";
    if (instanceKey) {
      browserInstances.set(instanceKey, {
        res,
        clientId,
        windowId,
        tabTitle,
        tabUrl,
        profileName,
        source: parsedUrl.searchParams.get("source") || "sidepanel",
        lastActive: Date.now()
      });
    }

    const keepAliveInterval = setInterval(() => {
      try { res.write(": keepalive\n\n"); } catch { clearInterval(keepAliveInterval); }
    }, 15000);

    return true;
  }

  // Local extension token bootstrap: the Chrome sidepanel cannot read
  // ~/.superagent-r/server-info-*.json, so a same-machine Chrome extension
  // origin may fetch the running Core token over loopback. Socket, Origin and
  // client mode are all re-checked here; nothing else can read the token.
  // Support POST (always carries Origin in Chromium extensions) and GET.
  if (pathname === "/api/auth/extension-token" && (req.method === "POST" || req.method === "GET")) {
    const { ensureServerAuthToken, isAllowedExtensionOrigin } = await import("./core/utils/serverSecurity.js");
    const remote = req.socket.remoteAddress || "";
    const isLoopback = remote === "127.0.0.1" || remote === "::1" || remote === "::ffff:127.0.0.1";
    const claimsExtensionMode = String(req.headers["x-client-mode"] || "").toLowerCase().includes("chrome");
    if (!isLoopback || !isAllowedExtensionOrigin(String(req.headers.origin || "")) || !claimsExtensionMode) {
      sendJSON(res, 403, { error: "Extension token bootstrap is limited to allowlisted local Chrome extension origins." });
      return true;
    }
    sendJSON(res, 200, { token: ensureServerAuthToken() });
    return true;
  }

  // Ping
  if (pathname === "/api/ping" && req.method === "GET") {
    sendJSON(res, 200, {
      status: "ok",
      version: getSuperAgentVersion(),
      timestamp: Date.now(),
    });
    return true;
  }

  // Authenticated server-owned capability manifest for desktop parity.
  // A command in the registry is not automatically an HTTP-executable action.
  if (pathname === "/api/tline/capabilities" && req.method === "GET") {
    const { buildTlineCapabilityManifest } = await import("./core/channels/tlineCapabilities.js");
    sendJSON(res, 200, buildTlineCapabilityManifest(getSuperAgentVersion()));
    return true;
  }

  // Read-only team board for the T-Line desktop panel. This reuses the exact
  // T-Line read gate from the inspection surface (an active tline-mode session
  // bound to the request's workspace, both validated against trusted roots), so
  // no new auth scheme exists here and the client can never choose the
  // workspace: it is the one this gate just validated. The board is scoped to
  // that workspace (legacy workspace-less boards stay visible from every
  // workspace, per the store); a `teamId` naming anything but the active team
  // fails closed. Layer off / no board for this workspace returns 200 with an
  // empty board so an older desktop hides the panel instead of erroring.
  if (pathname === "/api/team/state") {
    if (req.method !== "GET") {
      sendJSON(res, 405, { success: false, error: "Read-only endpoint." });
      return true;
    }
    const workspace = resolveWorkspacePath(req);
    const session = resolveSession(req);
    if (!workspace || !session || session.clientMode !== "tline" ||
      session.workspace.toLowerCase() !== workspace.toLowerCase()) {
      sendJSON(res, 403, { success: false, error: "Active T-Line session is required for this workspace." });
      return true;
    }
    const requestedTeamId = parsedUrl.searchParams.get("teamId")?.trim() || undefined;
    const payload = await buildTeamStatePayload(requestedTeamId, workspace);
    if (!payload) {
      sendJSON(res, 403, { success: false, error: "Requested team is not the active team for this workspace." });
      return true;
    }
    res.setHeader("Cache-Control", "no-store");
    sendJSON(res, 200, payload);
    return true;
  }

  // Explicit fresh-instruction retry: server-validated session and per-source
  // durable claim. No implicit re-execution of old prompts or arbitrary CLI.
  if (pathname === "/api/tline/tasks/retry/prepare" || pathname === "/api/tline/tasks/retry/confirm") {
    if (req.method !== "POST") {
      sendJSON(res, 405, { success: false, error: "POST required." });
      return true;
    }
    if (process.env.SUPERAGENT_TLINE_TASK_RETRY !== "1") {
      sendJSON(res, 403, { success: false, error: "TLine retry is disabled." });
      return true;
    }
    let body: Record<string, unknown>;
    try {
      const raw = await readBody(req);
      if (raw.length > 6500) throw new Error("Oversized request.");
      body = JSON.parse(raw || "{}");
      if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("Invalid request.");
    } catch {
      sendJSON(res, 400, { success: false, error: "Invalid retry request." });
      return true;
    }
    const workspace = resolveWorkspacePath(req);
    const requested = body.sessionId;
    const session = typeof requested === "string" ? resolveSession(req, requested) : null;
    if (!workspace || !session || session.clientMode !== "tline" ||
      session.workspace.toLowerCase() !== workspace.toLowerCase() ||
      typeof body.workspace !== "string" ||
      path.resolve(body.workspace).toLowerCase() !== workspace.toLowerCase()) {
      sendJSON(res, 403, { success: false, error: "Exact active TLine workspace/session required." });
      return true;
    }
    const { prepareTlineRetry, confirmTlineRetry } =
      await import("./core/channels/tlineTaskRetry.js");
    const input = { workspace, sessionId: session.sessionId, jobId: body.jobId };
    try {
      const result = pathname.endsWith("/prepare")
        ? await prepareTlineRetry({ ...input, prompt: body.prompt } as Parameters<typeof prepareTlineRetry>[0])
        : await confirmTlineRetry({ ...input, challenge: body.challenge } as Parameters<typeof confirmTlineRetry>[0]);
      sendJSON(res, result.status, result.body);
    } catch {
      sendJSON(res, 503, { success: false, error: "Retry service unavailable." });
    }
    return true;
  }

  // Opt-in, two-phase local workspace-operator cancellation. The session and
  // runtime process handle are rechecked; never accept a PID or raw command.
  if (pathname === "/api/tline/tasks/cancel/prepare" || pathname === "/api/tline/tasks/cancel/confirm") {
    if (req.method !== "POST") {
      sendJSON(res, 405, { success: false, error: "POST required." });
      return true;
    }
    if (process.env.SUPERAGENT_TLINE_WORKSPACE_CANCEL !== "1") {
      sendJSON(res, 403, { success: false, error: "Workspace operator cancellation is disabled." });
      return true;
    }
    let body: Record<string, unknown>;
    try {
      const raw = await readBody(req);
      if (raw.length > 2048) throw new Error("Payload too large.");
      body = JSON.parse(raw || "{}");
      if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("Invalid payload.");
    } catch {
      sendJSON(res, 400, { success: false, error: "Invalid cancellation request." });
      return true;
    }
    const workspace = resolveWorkspacePath(req);
    const requestedSessionId = body.sessionId;
    const session = typeof requestedSessionId === "string"
      ? resolveSession(req, requestedSessionId) : null;
    if (!workspace || !session || session.clientMode !== "tline" ||
      session.workspace.toLowerCase() !== workspace.toLowerCase() ||
      typeof body.workspace !== "string" ||
      (body.workspace.startsWith("ssh:") || body.workspace.startsWith("chain:")
        ? body.workspace !== workspace
        : path.resolve(body.workspace).toLowerCase() !== workspace.toLowerCase())) {
      sendJSON(res, 403, { success: false, error: "Exact active T-Line workspace/session required." });
      return true;
    }
    const { prepareTlineCancel, confirmTlineCancel } =
      await import("./core/channels/tlineTaskCancel.js");
    const request = { workspace, sessionId: session.sessionId, jobId: body.jobId };
    try {
      const result = pathname.endsWith("/prepare")
        ? await prepareTlineCancel(request as {workspace:string;sessionId:string;jobId:string})
        : await confirmTlineCancel({ ...request, challenge: body.challenge } as {
            workspace:string;sessionId:string;jobId:string;challenge:string });
      sendJSON(res, result.status, result.body);
    } catch {
      sendJSON(res, 503, { success: false, error: "Task control temporarily unavailable." });
    }
    return true;
  }

  // Workspace-scoped, credential-free desktop inspection. The CLI registry
  // itself does not grant execution privileges to a desktop caller.
  if (pathname === "/api/tline/tasks/events") {
    if (req.method !== "GET") {
      sendJSON(res, 405, { success: false, error: "Read-only stream." });
      return true;
    }
    const workspace = resolveWorkspacePath(req);
    const requestedSessionId = parsedUrl.searchParams.get("sessionId") || "";
    const session = requestedSessionId ? resolveSession(req, requestedSessionId) : null;
    if (!workspace || !session || session.clientMode !== "tline" ||
      session.workspace.toLowerCase() !== workspace.toLowerCase()) {
      sendJSON(res, 403, { success: false, error: "Exact active T-Line workspace and session required." });
      return true;
    }
    const rawLast = req.headers["last-event-id"];
    const lastId = typeof rawLast === "string" ? rawLast : parsedUrl.searchParams.get("lastEventId") || undefined;
    if (lastId && !/^[0-9a-f]{16}\.\d{1,12}$/.test(lastId)) {
      sendJSON(res, 400, { success: false, error: "Invalid event replay ID." });
      return true;
    }
    const { collectTlineTaskSnapshot } = await import("./core/channels/tlineTaskCollector.js");
    const { recordTaskFeed, replayTaskFeed, latestTaskFeed, encodeTlineSse,
      acquireTaskSseSlot, taskFeedPersistenceAvailable } =
      await import("./core/channels/tlineTaskFeed.js");
    const releaseStreamSlot = acquireTaskSseSlot();
    if (!releaseStreamSlot) {
      sendJSON(res, 429, { success: false, error: "Task stream listener limit reached." });
      return true;
    }
    let first;
    try {
      first = await collectTlineTaskSnapshot(workspace, session.sessionId);
      recordTaskFeed(workspace, session.sessionId, first);
    } catch {
      releaseStreamSlot();
      sendJSON(res, 503, { success: false, error: "Task stream source unavailable." });
      return true;
    }
    const replay = replayTaskFeed(workspace, session.sessionId, lastId);
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      "Connection": "keep-alive",
      "X-Accel-Buffering": "no",
    });
    let closed = false;
    let busy = false;
    const send = (kind: string, data: unknown, id?: string) => {
      if (!closed && !res.destroyed) res.write(encodeTlineSse(kind, data, id));
    };
    if (replay.reset) {
      send("reset", { reason: lastId ? "replay-gap-or-expired" : "initial-connection",
        durableReplay: false });
      const current = latestTaskFeed(workspace, session.sessionId);
      if (current) send(current.event, current.data, current.id);
    } else {
      if (replay.recovered) send("warning", {
        source: "tasks", reason: "restart-observation-gap",
        message: "Only previously observed snapshots were recovered; transitions while offline are unavailable.",
      });
      for (const event of replay.events) send(event.event, event.data, event.id);
    }
    let ledgerWarningSent = false;
    if (!taskFeedPersistenceAvailable(workspace, session.sessionId)) {
      send("warning", { source: "tasks", reason: "ledger-unavailable" });
      ledgerWarningSent = true;
    }
    const timer = setInterval(async () => {
      if (closed || busy) return;
      // Stop streaming as soon as the exact T-Line session is removed.
      const valid = resolveSession(req, requestedSessionId);
      if (!valid || valid.clientMode !== "tline" || valid.workspace.toLowerCase() !== workspace.toLowerCase()) {
        send("reset", { reason: "session-revoked", durableReplay: false });
        res.end();
        return;
      }
      busy = true;
      try {
        const sampled = await collectTlineTaskSnapshot(workspace, session.sessionId);
        const event = recordTaskFeed(workspace, session.sessionId, sampled);
        if (event) {
          send(event.event, event.data, event.id);
          if (!taskFeedPersistenceAvailable(workspace, session.sessionId) && !ledgerWarningSent) {
            send("warning", { source: "tasks", reason: "ledger-unavailable" });
            ledgerWarningSent = true;
          }
        } else send("heartbeat", { at: Date.now() });
      } catch {
        send("warning", { source: "tasks", reason: "temporarily-unavailable" });
      } finally { busy = false; }
    }, 3000);
    timer.unref?.();
    const cleanup = () => {
      if (closed) return;
      closed = true;
      clearInterval(timer);
      releaseStreamSlot();
    };
    res.on("close", cleanup);
    req.on("aborted", cleanup);
    return true;
  }

  if (pathname.startsWith("/api/tline/inspect/")) {
    if (req.method !== "GET") {
      sendJSON(res, 405, { success: false, error: "Read-only endpoint." });
      return true;
    }
    const action = pathname.slice("/api/tline/inspect/".length);
    const allowed = new Set(["mcp.status", "tools.catalog", "selfdev.status", "muse.status", "tasks.snapshot"]);
    if (!allowed.has(action)) {
      sendJSON(res, 404, { success: false, error: "Unknown T-Line inspection action." });
      return true;
    }
    const workspace = resolveWorkspacePath(req);
    const session = resolveSession(req);
    if (!workspace || !session || session.clientMode !== "tline" ||
      session.workspace.toLowerCase() !== workspace.toLowerCase()) {
      sendJSON(res, 403, { success: false, error: "Active T-Line session is required for this workspace." });
      return true;
    }
    const { summarizeMcpServers, summarizeTools, summarizeMuse, summarizeSelfdev } =
      await import("./core/channels/tlineInspection.js");
    try {
      if (action === "tasks.snapshot") {
        // Snapshot+cursor polling, not SSE replay. A cursor never grants access.
        const cursor = parsedUrl.searchParams.get("cursor") || undefined;
        if (cursor && !/^[0-9a-f]{64}$/.test(cursor)) {
          sendJSON(res, 400, { success: false, error: "Invalid task cursor." });
          return true;
        }
        const { collectTlineTaskSnapshot } = await import("./core/channels/tlineTaskCollector.js");
        const snapshot = await collectTlineTaskSnapshot(workspace, session.sessionId);
        sendJSON(res, 200, cursor === snapshot.cursor
          ? { ...snapshot, changed: false, tasks: undefined }
          : snapshot);
      } else if (action === "mcp.status") {
        const { loadModelConfig } = await import("./core/config/jsonConfig.js");
        const { connectedServers } = await import("./core/mcp/McpManager.js");
        sendJSON(res, 200, summarizeMcpServers(loadModelConfig().mcpServers || {}, connectedServers));
      } else if (action === "tools.catalog") {
        const { getToolDefinitions } = await import("./core/tools/index.js");
        sendJSON(res, 200, summarizeTools(getToolDefinitions()));
      } else if (action === "selfdev.status") {
        const { getSelfDevMetricsReport } = await import("./core/selfdev/diagnostics.js");
        sendJSON(res, 200, summarizeSelfdev(await getSelfDevMetricsReport(workspace)));
      } else {
        const { loadRemoteAgentConfig } = await import("./core/remoteAgent/config.js");
        const { getActiveRemoteTaskSnapshot } = await import("./core/remoteAgent/taskRunner.js");
        const { isMuseWatcherActive } = await import("./core/remoteAgent/museWatcherRegistry.js");
        sendJSON(res, 200, summarizeMuse(workspace, loadRemoteAgentConfig(),
          getActiveRemoteTaskSnapshot(), isMuseWatcherActive()));
      }
    } catch {
      sendJSON(res, 503, { success: false, error: "T-Line inspection data temporarily unavailable." });
    }
    return true;
  }

  // Native Tray-only Managed Chrome lifecycle. This is deliberately not an
  // MCP/Delegate endpoint; the caller must already pass Core Bearer auth,
  // localhost ingress checks and focused native operator confirmation.
  if (pathname === "/api/desktop/chrome-runtime") {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Content-Type-Options", "nosniff");
    const peer = req.socket.remoteAddress || "";
    const loopback = ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(peer);
    const host = /^(?:127\.0\.0\.1|localhost):([0-9]{2,5})$/i.exec(String(req.headers.host || ""));
    const localPort = host ? Number(host[1]) : 0;
    const forwarded = ["origin", "x-forwarded-for", "x-forwarded-host", "cf-connecting-ip", "cf-ray", "forwarded"];
    if (!loopback || !host || localPort < 1024 || localPort > 65535 ||
        forwarded.some(header => req.headers[header])) {
      sendJSON(res, 403, { success: false, error: "MANAGED_CDP_LOCAL_TRAY_ONLY" });
      return true;
    }
    if (req.method !== "POST") {
      sendJSON(res, 405, { success: false, error: "MANAGED_CDP_POST_REQUIRED" });
      return true;
    }
    try {
      const raw = await readBody(req);
      if (Buffer.byteLength(raw, "utf8") > 1200) {
        sendJSON(res, 413, { success: false, error: "MANAGED_CDP_REQUEST_TOO_LARGE" });
        return true;
      }
      const { trayManagedChromeAction } = await import("./core/browserRuntime/trayManagedChrome.js");
      const result = await trayManagedChromeAction(JSON.parse(raw));
      sendJSON(res, 200, result);
    } catch (error) {
      const message = error instanceof Error ? error.message : "MANAGED_CDP_REQUEST_FAILED";
      const code = /^MANAGED_CDP_[A-Z_]+$/.test(message)
        ? message : "MANAGED_CDP_OPERATION_FAILED";
      sendJSON(res, 409, { success: false, error: code });
    }
    return true;
  }

  // New service connections from the *local authenticated* SuperAgent Tray.
  // Core remains the sole lifecycle owner. Never accept remote requests,
  // arbitrary subprocesses, raw CLI arguments, existing-owner takeovers,
  // or secrets in the response.
  if (pathname === "/api/desktop/create-connection") {
    res.setHeader("Cache-Control", "no-store");
    const loopback = ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress || "");
    const host = String(req.headers.host || "");
    const localHost = /^(?:127\.0\.0\.1|localhost):([0-9]{2,5})$/i.exec(host);
    const ingressPort = localHost ? Number(localHost[1]) : 0;
    if (!loopback || !localHost || ingressPort < 1024 || ingressPort > 65535 ||
      req.headers.origin || req.headers["x-forwarded-for"] ||
      req.headers["x-forwarded-host"] || req.headers["cf-connecting-ip"] ||
      req.headers["cf-ray"]) {
      sendJSON(res, 403, {success:false,error:"TRAY_CONNECTION_LOCAL_AUTHENTICATED_ONLY"});
      return true;
    }
    if (req.method !== "POST") {
      sendJSON(res, 405, {success:false,error:"POST required"});
      return true;
    }
    try {
      const raw = await readBody(req);
      if (Buffer.byteLength(raw,"utf8") > 3072) {
        sendJSON(res, 413, {success:false,error:"Connection request too large"});
        return true;
      }
      const {parseNewTrayConnection,createTrayConnection} =
        await import("./core/runtime/trayConnectionCreation.js");
      const request = parseNewTrayConnection(JSON.parse(raw),ingressPort);
      const result = await createTrayConnection(request);
      sendJSON(res, 200, result);
    } catch (error) {
      // Known validation errors are operator-actionable. Never propagate
      // raw tunnel command output, OAuth tokens, or private owner metadata.
      const message = error instanceof Error ? error.message : "Connection rejected";
      const safe = message
        .replace(/Bearer\s+[\w.~-]+/gi,"Bearer [REDACTED]")
        .replace(/(token|secret|api.key|bootstrap.code)=\S+/gi,"$1=[REDACTED]")
        .slice(0,240);
      sendJSON(res, 409, {success:false,error:safe});
    }
    return true;
  }

  // Explicit operator token rotation from the local authenticated tray.
  // Public tunnel URLs and active OAuth grants are NOT rotated. New secrets
  // are copied by the owner to the local OS clipboard, never returned in JSON.
  if (pathname === "/api/desktop/regenerate-token") {
    res.setHeader("Cache-Control","no-store");
    const loopback = ["127.0.0.1","::1","::ffff:127.0.0.1"]
      .includes(req.socket.remoteAddress || "");
    const host = /^(?:127\.0\.0\.1|localhost):([0-9]{2,5})$/i
      .exec(String(req.headers.host || ""));
    const ingressPort=host ? Number(host[1]) : 0;
    if (!loopback || !host || ingressPort < 1024 || ingressPort > 65535 ||
      req.headers.origin || req.headers["x-forwarded-for"] ||
      req.headers["x-forwarded-host"] || req.headers["cf-connecting-ip"] ||
      req.headers["cf-ray"]) {
      sendJSON(res,403,{success:false,error:"TRAY_TOKEN_ROTATION_LOCAL_AUTHENTICATED_ONLY"});
      return true;
    }
    if (req.method !== "POST") {
      sendJSON(res,405,{success:false,error:"POST required"});
      return true;
    }
    try {
      const raw=await readBody(req);
      if (Buffer.byteLength(raw,"utf8") > 256) {
        sendJSON(res,413,{success:false,error:"Token rotation request too large"});
        return true;
      }
      const {parseTrayTokenTarget,regenerateTrayToken} =
        await import("./core/runtime/desktopTokenRegeneration.js");
      const target=parseTrayTokenTarget(JSON.parse(raw));
      if (target.kind === "muse-core" &&
          (target.pid !== process.pid || target.port !== ingressPort)) {
        sendJSON(res,409,{success:false,error:"Core Muse token owner did not match"});
        return true;
      }
      const result=await regenerateTrayToken(target);
      sendJSON(res,200,result);
    } catch (error) {
      // Avoid leaking private owner errors to the WebView; regeneration may
      // have happened before a clipboard copy error.
      const message=error instanceof Error ? error.message : "Token rotation rejected";
      const safe=message
        .replace(/Bearer\s+[\w.~-]+/gi,"Bearer [REDACTED]")
        .replace(/(token|secret|api.key|bootstrap.code)=\S+/gi,"$1=[REDACTED]")
        .slice(0,240);
      sendJSON(res,409,{success:false,error:safe});
    }
    return true;
  }

  // Local-only Muse Telegram configuration for SuperAgent Tray.
  // Bot tokens are write-only from the WebView perspective: GET returns only
  // configured/masked state; POST save/test never returns the raw credential.
  if (pathname === "/api/desktop/muse-telegram-settings") {
    res.setHeader("Cache-Control","no-store");
    const loopback=["127.0.0.1","::1","::ffff:127.0.0.1"]
      .includes(req.socket.remoteAddress||"");
    const host=/^(?:127\.0\.0\.1|localhost):([0-9]{2,5})$/i
      .exec(String(req.headers.host||""));
    if (!loopback || !host || req.headers.origin || req.headers["x-forwarded-for"] ||
        req.headers["x-forwarded-host"] || req.headers["cf-connecting-ip"] || req.headers["cf-ray"]) {
      sendJSON(res,403,{success:false,error:"MUSE_TELEGRAM_SETTINGS_LOCAL_ONLY"});
      return true;
    }
    try {
      const {
        readMuseTelegramSettings,
        updateMuseTelegramSettings,
        testMuseTelegramSettings,
        regenerateMuseWsTokenForTray,
      } = await import("./core/runtime/desktopMuseTelegramSettings.js");
      if (req.method==="GET") {
        sendJSON(res,200,{success:true,settings:await readMuseTelegramSettings()});
        return true;
      }
      if (req.method!=="POST") {
        sendJSON(res,405,{success:false,error:"GET or POST required"});
        return true;
      }
      const raw=await readBody(req);
      if (Buffer.byteLength(raw,"utf8")>16384) {
        sendJSON(res,413,{success:false,error:"Muse settings request too large"});
        return true;
      }
      const body=JSON.parse(raw) as Record<string,unknown>;
      if (!body || Array.isArray(body) || typeof body!=="object") {
        sendJSON(res,400,{success:false,error:"Invalid Muse settings request"});
        return true;
      }
      if (body.action==="test" && Object.keys(body).sort().join(",")==="action") {
        sendJSON(res,200,{success:true,test:await testMuseTelegramSettings()});
        return true;
      }
      if (body.action==="save" && Object.keys(body).sort().join(",")==="action,settings") {
        sendJSON(res,200,{success:true,settings:await updateMuseTelegramSettings(body.settings)});
        return true;
      }
      if (body.action==="regenerate-ws-token" &&
          Object.keys(body).sort().join(",")==="action") {
        sendJSON(res,200,await regenerateMuseWsTokenForTray());
        return true;
      }
      sendJSON(res,400,{success:false,error:"Unsupported Muse settings action"});
    } catch (error) {
      const safe=(error instanceof Error?error.message:"Muse Telegram settings rejected")
        .replace(/[0-9]{5,20}:[A-Za-z0-9_-]{20,180}/g,"[REDACTED_BOT_TOKEN]")
        .slice(0,240);
      sendJSON(res,409,{success:false,error:safe});
    }
    return true;
  }

  // Local-only and bearer-authenticated LAN Client management for SuperAgent Tray.
  // No pairing code, remote command, or terminal credential is written to Core logs.
  // Native Android controller grant: separate from view/capture and from the
  // general Core bearer. Only a fresh signed, attended main-Tray approval can
  // mint an input lease; WebView clients never receive the controller token.
  if (pathname.startsWith("/api/desktop/lan-controller/")) {
    res.setHeader("Cache-Control","no-store");
    res.setHeader("Referrer-Policy","no-referrer");
    const peer=req.socket.remoteAddress || "";
    const host=String(req.headers.host || "");
    const loopback=["127.0.0.1","::1","::ffff:127.0.0.1"].includes(peer);
    const hostValid=/^(?:127\.0\.0\.1|localhost):[0-9]{2,5}$/i.test(host);
    const forwarded=["forwarded","x-forwarded-for","x-forwarded-host",
      "x-forwarded-proto","cf-connecting-ip","cf-ray","x-real-ip"]
      .some(header=>req.headers[header]!==undefined);
    if(!loopback||!hostValid||forwarded||req.headers.origin) {
      sendJSON(res,403,{success:false,error:"ANDROID_CONTROLLER_LOCAL_ONLY"});
      return true;
    }
    if(req.method!=="POST") {
      sendJSON(res,405,{success:false,error:"METHOD_NOT_ALLOWED"});
      return true;
    }
    const action=pathname.slice("/api/desktop/lan-controller/".length);
    if(!["challenge","approve","status","revoke"].includes(action)) {
      sendJSON(res,404,{success:false,error:"UNKNOWN_CONTROLLER_ACTION"});
      return true;
    }
    // These are host-native, proof-bound approval operations, not autonomous
    // agent YOLO operations. A challenge never grants input. Only the attended
    // HMAC and exact Core controller lease permit input or revocation.
    try {
      const raw=await readBody(req);
      if(Buffer.byteLength(raw,"utf8")>512)throw Error("INVALID_CONTROLLER_REQUEST");
      const parsed:unknown=JSON.parse(raw);
      if(!parsed||typeof parsed!=="object"||Array.isArray(parsed))
        throw Error("INVALID_CONTROLLER_REQUEST");
      const body=parsed as Record<string,unknown>;
      const expected:Record<string,string>={
        challenge:"deviceId,kind",
        approve:"deviceId,fingerprint,kind,mac,nonce",
        status:"controllerToken,deviceId,kind",
        revoke:"controllerToken,deviceId,kind",
      };
      if(Object.keys(body).sort().join(",")!==expected[action])
        throw Error("INVALID_CONTROLLER_REQUEST");
      const {nativeAndroidControllerApproval:gate}=await import(
        "./core/desktopUi/nativeAndroidControllerApproval.js");
      let result:unknown;
      if(action==="challenge")result=gate.challenge(body.deviceId,body.kind);
      else if(action==="approve")result=gate.confirm(body);
      else if(action==="status")result=gate.status(body.deviceId,body.controllerToken,body.kind);
      else {
        gate.authorize(body.deviceId,body.controllerToken,body.kind);
        gate.revoke(body.controllerToken,body.kind);
        result={approved:false};
      }
      sendJSON(res,200,{success:true,...(result as object)});
    } catch(error) {
      const code=error instanceof Error&&/^ANDROID_CONTROLLER_[A-Z_]+$/.test(error.message)
        ? error.message:"ANDROID_CONTROLLER_REQUEST_REJECTED";
      sendJSON(res,409,{success:false,error:code});
    }
    return true;
  }

  if (pathname === "/api/desktop/lan-support") {
    res.setHeader("Cache-Control", "no-store");
    const peer = req.socket.remoteAddress || "";
    const host = String(req.headers.host || "");
    const localPeer = ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(peer);
    const localHost = /^(?:127\.0\.0\.1|localhost):[0-9]{2,5}$/i.test(host);
    if (!localPeer || !localHost || req.headers.origin ||
        req.headers["x-forwarded-for"] || req.headers["x-forwarded-host"] ||
        req.headers["cf-connecting-ip"] || req.headers["cf-ray"]) {
      sendJSON(res, 403, { success: false, error: "LAN_TRAY_LOCAL_ONLY" });
      return true;
    }
    if (req.method !== "POST") {
      sendJSON(res, 405, { success: false, error: "POST required" });
      return true;
    }
    try {
      const body = await readBody(req);
      if (Buffer.byteLength(body, "utf8") > 8192) {
        sendJSON(res, 413, { success: false, error: "LAN request too large" });
        return true;
      }
      const { dispatchTrayLanAction } = await import("./core/runtime/trayLanBridge.js");
      const result = await dispatchTrayLanAction(JSON.parse(body || "{}"));
      sendJSON(res, 200, result);
    } catch (error) {
      // Never reflect untrusted remote output, pairing secrets or command text.
      const reason = error instanceof Error ? error.message : "LAN support operation failed";
      const safe = reason.replace(/[a-f0-9]{64}/gi, "[fingerprint]")
        .replace(/\b\d{8}\b/g, "[code]").slice(0, 220);
      sendJSON(res, 409, { success: false, error: safe });
    }
    return true;
  }

  // Authenticated, fixed-shape Muse lifecycle control for the local tray.
  // Only this Core's watcher instance may be stopped/restarted, and active
  // work is explicitly refused (no PID kill, token forwarding, or replay).
  if (pathname === "/api/desktop/muse-lifecycle") {
    if (req.method !== "POST") {
      sendJSON(res, 405, { success: false, error: "POST required" });
      return true;
    }
    try {
      const raw = await readBody(req);
      if (raw.length > 256) {
        sendJSON(res, 413, {success:false,error:"Lifecycle request too large"});
        return true;
      }
      const body = JSON.parse(raw) as Record<string,unknown>;
      if (!body || Array.isArray(body) || typeof body !== "object" ||
          body.pid !== process.pid) {
        sendJSON(res, 400, {success:false,error:"Invalid or mismatched Core lifecycle target"});
        return true;
      }
      const action=String(body.action||"");
      if (action==="start") {
        if (Object.keys(body).sort().join(",") !== "action,mode,pid,port" ||
            !["telegram","websocket","tunnel"].includes(String(body.mode)) ||
            !Number.isSafeInteger(body.port) || Number(body.port)<1024 || Number(body.port)>65535) {
          sendJSON(res,400,{success:false,error:"Invalid Muse start request"});
          return true;
        }
      } else if (!["stop","restart","apply-restart"].includes(action) ||
                 Object.keys(body).sort().join(",") !== "action,pid") {
        sendJSON(res,400,{success:false,error:"Invalid Muse lifecycle request"});
        return true;
      }
      const {controlCoreLocalMuse} = await import("./core/runtime/desktopMuseLifecycle.js");
      const result = await controlCoreLocalMuse(action, body.pid as number,
        action==="start"
          ? {mode:body.mode as "telegram"|"websocket"|"tunnel",port:Number(body.port)}
          : {});
      sendJSON(res, 200, result);
    } catch (error) {
      sendJSON(res, 409, {success:false,error:
        error instanceof Error ? error.message.slice(0,240) : "Muse lifecycle rejected"});
    }
    return true;
  }

  // File Transfer Manager for the *local authenticated* SuperAgent Tray.
  // These routes reject browser Origin/proxy ingress and expose only validated,
  // fixed actions. File paths originate from the native one-use file dialog
  // ticket, not from a free-text input in the WebView.
  if (pathname.startsWith("/api/desktop/muse-files/")) {
    res.setHeader("Cache-Control", "no-store");
    const loopback = ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress || "");
    const host = /^(?:127\.0\.0\.1|localhost):([0-9]{2,5})$/i.exec(String(req.headers.host || ""));
    if (!loopback || !host || req.headers.origin || req.headers["x-forwarded-for"] ||
        req.headers["x-forwarded-host"] || req.headers["cf-connecting-ip"] || req.headers["cf-ray"]) {
      sendJSON(res, 403, { success: false, error: "MUSE_FILE_MANAGER_LOCAL_AUTHENTICATED_ONLY" });
      return true;
    }
    const action = pathname.slice("/api/desktop/muse-files/".length);
    const methods: Record<string, string> = {
      status: "GET", settings: "POST", start: "POST", pause: "POST",
      resume: "POST", cancel: "POST",
    };
    if (!Object.hasOwn(methods, action)) {
      sendJSON(res, 404, { success: false, error: "Unknown file transfer action" });
      return true;
    }
    if (req.method !== methods[action]) {
      sendJSON(res, 405, { success: false, error: methods[action] + " required" });
      return true;
    }
    try {
      const { getDesktopMuseFileManager } = await import("./core/runtime/desktopMuseFileManager.js");
      const manager = getDesktopMuseFileManager();
      if (action === "status") {
        sendJSON(res, 200, manager.status());
        return true;
      }
      const raw = await readBody(req);
      if (Buffer.byteLength(raw, "utf8") > 4096) {
        sendJSON(res, 413, { success: false, error: "Transfer control payload too large" });
        return true;
      }
      const body: unknown = JSON.parse(raw);
      if (!body || typeof body !== "object" || Array.isArray(body)) throw Error("Expected object");
      const data = body as Record<string, unknown>;
      const required: Record<string, string> = {
        start: "filePath,kind", pause: "id", resume: "id",
        cancel: "id", settings: "settings",
      };
      if (Object.keys(data).sort().join(",") !== required[action]) {
        throw Error("Unexpected file-transfer control fields");
      }
      let result: unknown;
      if (action === "start") {
        result = await manager.start(data.filePath as string, data.kind as any);
      } else if (action === "settings") {
        result = { success: true, settings: manager.updateSettings(data.settings) };
      } else {
        if (typeof data.id !== "string" ||
            !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(data.id)) {
          throw Error("Invalid transfer job identifier");
        }
        if (action === "pause") result = manager.pause(data.id);
        else if (action === "resume") result = await manager.resume(data.id);
        else result = manager.cancel(data.id);
      }
      sendJSON(res, 200, result);
    } catch (error) {
      const message = error instanceof Error ? error.message : "File transfer action failed";
      // Never return local file paths or transport credentials to the WebView.
      const safe = message.includes("Cannot") || message.includes("Invalid") ||
        message.includes("Muse") || message.includes("Telegram") ||
        message.includes("transfer") || message.includes("paused")
        ? message.replace(/[A-Za-z]:\\[^\s]+/g, "[local path]")
          .replace(/Bearer\s+[^\s]+/gi, "Bearer [REDACTED]").slice(0, 240)
        : "File transfer action could not be completed";
      sendJSON(res, 409, { success: false, error: safe });
    }
    return true;
  }

  // Native Tauri lifecycle bridge: private loopback + existing Core bearer
  // authentication + constrained service-manager protocol. Never an arbitrary
  // command runner; owner and operator confirmation stay in manageServices.
  if (pathname === "/api/desktop/lifecycle") {
    const {handleNativeTrayLifecycleHttp}=
      await import("./core/runtime/nativeTrayLifecycleBridge.js");
    await handleNativeTrayLifecycleHttp(req,res,readBody,sendJSON);
    return true;
  }

  // One-click unified drain for SuperAgent Tray & local Desktop UI:
  // Drains in-memory subagents, daemon scheduler, MCP servers, Cloudflare tunnels, Muse watchers, and Core.
  if (pathname === "/api/desktop/drain-all" && req.method === "POST") {
    res.setHeader("Cache-Control", "no-store");
    try {
      const { drainAllServices } = await import("./core/runtime/unifiedDrain.js");
      const report = await drainAllServices();
      sendJSON(res, 200, { success: true, ...report });
    } catch (err: any) {
      sendJSON(res, 500, { success: false, error: err?.message || String(err) });
    }
    return true;
  }

  // Authenticated, read-only service health for the local Tauri runtime panel.
  // The server's existing /api bearer gate applies; never return remote URLs,
  // bot identifiers, MCP tool definitions or protected transport credentials.
  // Operator YOLO mode state for SuperAgent Tray & local Desktop UI.
  if (pathname === "/api/desktop/yolo") {
    res.setHeader("Cache-Control", "no-store");
    if (req.method === "GET") {
      const { getYoloModeState } = await import("./core/permissions.js");
      sendJSON(res, 200, { success: true, mode: getYoloModeState() });
      return true;
    }
    if (req.method === "POST") {
      let body: any = {};
      try {
        body = JSON.parse(await readBody(req));
      } catch {}
      const targetMode = String(body.mode || "");
      const { setYoloMode, setFullYoloMode, getYoloModeState } = await import("./core/permissions.js");
      if (targetMode === "full") {
        setFullYoloMode(true);
      } else if (targetMode === "scoped") {
        setYoloMode(true);
      } else if (targetMode === "off") {
        setYoloMode(false);
      } else {
        sendJSON(res, 400, { success: false, error: "Invalid mode. Allowed: off, scoped, full" });
        return true;
      }
      sendJSON(res, 200, { success: true, mode: getYoloModeState() });
      return true;
    }
    sendJSON(res, 405, { success: false, error: "Method not allowed" });
    return true;
  }

  // =========================================================================
  // Desktop Security Approval & Access Manager (MCP Project Broker)
  // All access-management data and mutations are local-operator-only.
  // A general Core bearer token or a request arriving via public tunnel is
  // NOT sufficient authority to mint or inspect persistent MCP project grants.
  // =========================================================================
  if (pathname.startsWith("/api/desktop/access/") ||
      ((pathname === "/api/projects/browser/grant" || pathname === "/api/projects/browser/revoke") && req.method === "POST")) {
    const localPeer = ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket?.remoteAddress || "");
    const host = String(req.headers.host || "");
    const localHost = /^(?:localhost|127\.0\.0\.1)(?::\d+)?$/i.test(host);
    const forwarded = ["forwarded", "x-forwarded-for", "x-forwarded-host",
      "x-forwarded-proto", "x-real-ip", "cf-connecting-ip", "cf-ray"]
      .some(header => req.headers[header] !== undefined);
    const origin = req.headers.origin;
    let sameLocalOrigin = origin === undefined;
    if (typeof origin === "string") {
      try {
        const parsedOrigin = new URL(origin);
        sameLocalOrigin = (parsedOrigin.protocol === "http:" || parsedOrigin.protocol === "https:") &&
          parsedOrigin.host.toLowerCase() === host.toLowerCase();
      } catch { sameLocalOrigin = false; }
    }
    const { isRequestAuthorized } = await import("./core/utils/serverSecurity.js");
    const headerAuth = typeof req.headers.authorization === "string" &&
      /^Bearer [^\s]+$/.test(req.headers.authorization);
    const headerToken = typeof req.headers["x-auth-token"] === "string" &&
      req.headers["x-auth-token"].length > 0;
    if (!localPeer || !localHost || forwarded || !sameLocalOrigin ||
        !["none", "same-origin", undefined].includes(req.headers["sec-fetch-site"] as string | undefined) ||
        (!headerAuth && !headerToken) || !isRequestAuthorized(req, parsedUrl)) {
      sendJSON(res, 403, { success: false, code: "LOCAL_OPERATOR_AUTH_REQUIRED",
        error: "Project access approval and identity inventory require a local authenticated operator." });
      return true;
    }
  }
  // This endpoint is intentionally inside the local-operator-only
  // /api/desktop/access/* boundary, not the general MCP service status.
  // Read-only full MCP tool inventory for the authenticated local native Tray.
  // Never expose it over the public MCP listener or infer approval from a grant.
  if (pathname === "/api/desktop/access/tools" && req.method === "GET") {
    res.setHeader("Cache-Control", "no-store");
    const keys = [...parsedUrl.searchParams.keys()];
    const identityHandle = parsedUrl.searchParams.get("identityHandle") || undefined;
    const projectId = parsedUrl.searchParams.get("projectId") || undefined;
    if (keys.some(key => !["identityHandle","projectId"].includes(key)) ||
        keys.length > 2 || new Set(keys).size !== keys.length ||
        (identityHandle && !/^idh_[a-f0-9]{16}$/.test(identityHandle)) ||
        (projectId && !/^[a-z0-9][a-z0-9-]{0,62}$/.test(projectId))) {
      sendJSON(res, 400, { success: false, code: "INVALID_TOOL_INVENTORY_SELECTION" });
      return true;
    }
    try {
      const { buildTrayToolInventory } = await import("./core/mcp/mcpTrayToolInventory.js");
      sendJSON(res, 200, buildTrayToolInventory({ identityHandle, projectId }));
    } catch {
      sendJSON(res, 503, { success: false, code: "TOOL_INVENTORY_UNAVAILABLE" });
    }
    return true;
  }
  if (pathname === "/api/desktop/access/connected-clients" && req.method === "GET") {
    res.setHeader("Cache-Control", "no-store");
    const { reconcileVerifiedMcpConnections, listLastObservedMcpConnections } =
      await import("./core/mcp/mcpConnectedClientRegistry.js");
    let ownerPort: number | null = null;
    const unavailable = () => {
      // Historical sightings are deliberately unverified here, even if they
      // were marked online during a previous successful owner probe.
      let history: ReturnType<typeof listLastObservedMcpConnections> = [];
      try {
        if (ownerPort !== null) history = listLastObservedMcpConnections(ownerPort);
      } catch { /* an invalid ledger must never look like verified presence */ }
      sendJSON(res, 200, {
        success:true, state:"unavailable", clients:null,
        registeredConnections:history, registrationState:"unverified",
      });
    };
    try {
      const { inspectServices } = await import("./core/runtime/serviceManager.js");
      const { readManagedMcpTunnelLease, verifyManagedOwnerIdentity,
        probeManagedMcpTunnelOwner } = await import("./core/runtime/mcpManagedTunnelOwner.js");
      const observed = (await inspectServices("mcp"))[0];
      const port = observed?.port;
      const pid = observed?.ownerPid;
      if (Number.isSafeInteger(port)) ownerPort = port!;
      if (!observed?.ownershipVerified || !Number.isSafeInteger(port) ||
          !Number.isSafeInteger(pid) || !observed.details?.reloadable) {
        unavailable(); return true;
      }
      const lease = readManagedMcpTunnelLease(port!);
      if (!lease || lease.pid !== pid) {
        unavailable(); return true;
      }
      await verifyManagedOwnerIdentity(lease, {timeoutMs:1100});
      const live = await probeManagedMcpTunnelOwner(lease);
      if (!live || live.pid !== pid || live.connectedAgentsState !== "verified" ||
          !Array.isArray(live.connectedAgents) || live.connectedAgents.length > 64 ||
          !Number.isSafeInteger(live.connectedAgentsObservedAt) ||
          Date.now()-live.connectedAgentsObservedAt! > 15_000 ||
          live.connectedAgentsObservedAt! > Date.now()+1000) {
        unavailable(); return true;
      }
      const clients = live.connectedAgents.map(item => {
        if (!item || typeof item !== "object") return null;
        const row = item as Record<string,unknown>;
        if (typeof row.sessionHandle !== "string" || !/^ses_[a-f0-9]{12}$/.test(row.sessionHandle) ||
            typeof row.principalHandle !== "string" || !/^idh_[a-f0-9]{16}$/.test(row.principalHandle) ||
            !["oauth","static-bearer"].includes(String(row.authMode)) ||
            !["active","idle","retiring"].includes(String(row.state)) ||
            !Number.isSafeInteger(row.inFlight) || Number(row.inFlight) < 0 ||
            !Number.isSafeInteger(row.createdAt) || !Number.isSafeInteger(row.lastSeenAt) ||
            Number(row.createdAt) > Number(row.lastSeenAt) ||
            Number(row.lastSeenAt) > Date.now()+1000) return null;
        const label = (value:unknown,max:number) =>
          typeof value === "string" && value.length > 0 && value.length <= max &&
          !/[\u0000-\u001f\u007f-\u009f]/.test(value) ? value : null;
        return {
          sessionHandle:row.sessionHandle, principalHandle:row.principalHandle,
          authMode:row.authMode, state:row.state, inFlight:row.inFlight,
          createdAt:row.createdAt, lastSeenAt:row.lastSeenAt,
          claimedClientName:label(row.claimedClientName,64),
          ownerConnectionName:label(row.ownerConnectionName,64),
          claimedClientVersion:label(row.claimedClientVersion,32),
          lastToolRequest:typeof row.lastToolRequest==="string" &&
            /^[A-Za-z0-9_./-]{1,80}$/.test(row.lastToolRequest)
              ? row.lastToolRequest : null,
        };
      });
      if (clients.some(item=>item===null) ||
          !Number.isSafeInteger(live.activeSessions) ||
          clients.length !== live.activeSessions) {
        unavailable(); return true;
      }
      // Register only from the fully reconciled, authenticated backend session
      // snapshot, not from a claimed client name or a Core-side stale identity.
      // This is metadata registration, NEVER permission registration.
      let registeredConnections: ReturnType<typeof reconcileVerifiedMcpConnections> = [];
      let registrationState: "verified" | "unavailable" = "verified";
      try {
        registeredConnections = reconcileVerifiedMcpConnections(port!, clients as
          import("./core/mcp/mcpConnectedClientRegistry.js").TrustedMcpSessionMetadata[]);
      } catch {
        registrationState = "unavailable";
      }
      sendJSON(res, 200, {success:true,state:"verified",clients,
        registeredConnections, registrationState,
        observedAt:live.connectedAgentsObservedAt});
    } catch {
      unavailable();
    }
    return true;
  }
  if (pathname === "/api/desktop/access/requests" && req.method === "GET") {
    res.setHeader("Cache-Control", "no-store");
    try {
      const { listProjectAccessRequests } = await import("./core/project/projectAccessRequestStore.js");
      const statusFilter = parsedUrl.searchParams.get("status") as any;
      const requests = listProjectAccessRequests(statusFilter ? { status: statusFilter } : undefined);
      // Never expose the internal credential binding to the browser UI.
      sendJSON(res, 200, { success: true, requests: requests.map(({ credentialHash: _credentialHash, ...record }) => record) });
    } catch (err: any) {
      sendJSON(res, 500, { success: false, error: err.message || "Failed to list access requests" });
    }
    return true;
  }

  if (pathname === "/api/desktop/access/requests/approve" && req.method === "POST") {
    res.setHeader("Cache-Control", "no-store");
    try {
      const body = JSON.parse(await readBody(req));
      const requestId = String(body.requestId || "").trim();
      if (!requestId) {
        sendJSON(res, 400, { success: false, error: "requestId is required" });
        return true;
      }
      const { approveProjectAccessRequest } = await import("./core/project/projectAccessRequestStore.js");
      const result = approveProjectAccessRequest(requestId, {
        approvedCapabilities: Array.isArray(body.capabilities) ? body.capabilities : undefined,
        decidedBy: "human-tray",
      });
      sendJSON(res, 200, result);
    } catch (err: any) {
      sendJSON(res, 400, { success: false, error: err.message || "Failed to approve request" });
    }
    return true;
  }

  if (pathname === "/api/desktop/access/requests/deny" && req.method === "POST") {
    res.setHeader("Cache-Control", "no-store");
    try {
      const body = JSON.parse(await readBody(req));
      const requestId = String(body.requestId || "").trim();
      if (!requestId) {
        sendJSON(res, 400, { success: false, error: "requestId is required" });
        return true;
      }
      const { denyProjectAccessRequest } = await import("./core/project/projectAccessRequestStore.js");
      const result = denyProjectAccessRequest(requestId, body.reason, { decidedBy: "human-tray" });
      sendJSON(res, 200, result);
    } catch (err: any) {
      sendJSON(res, 400, { success: false, error: err.message || "Failed to deny request" });
    }
    return true;
  }

  if (pathname === "/api/desktop/access/requests/revoke" && req.method === "POST") {
    res.setHeader("Cache-Control", "no-store");
    try {
      const body = JSON.parse(await readBody(req));
      const requestId = String(body.requestId || "").trim();
      if (!requestId) {
        sendJSON(res, 400, { success: false, error: "requestId is required" });
        return true;
      }
      const { revokeProjectAccessRequest } = await import("./core/project/projectAccessRequestStore.js");
      const result = revokeProjectAccessRequest(requestId, { decidedBy: "human-tray" });
      sendJSON(res, 200, result);
    } catch (err: any) {
      sendJSON(res, 400, { success: false, error: err.message || "Failed to revoke request" });
    }
    return true;
  }

  // Project registry mutations are proof-gated inside this existing local
  // authenticated operator-only boundary, never the general MCP bearer path.
  {
    const { handleProjectOperatorRoute } = await import("./core/project/projectOperatorRoutes.js");
    if (await handleProjectOperatorRoute(req, res, pathname, readBody, sendJSON)) return true;
  }

  // The native Tray only needs registered, enabled projects. Never present
  // catalog discoveries, test fixtures, disabled entries, or paginated results
  // as directly grantable project choices.
  if (pathname === "/api/desktop/access/projects" && req.method === "GET") {
    res.setHeader("Cache-Control", "no-store");
    try {
      const { listProjects } = await import("./core/project/projectRegistry.js");
      const projects = listProjects().filter(project => project.enabled).map(project => ({
        projectId: project.id,
        name: project.name,
        type: project.type,
        target: project.type === "local" ? project.root : project.target,
      }));
      sendJSON(res, 200, { success: true, projects });
    } catch (err: any) {
      sendJSON(res, 500, { success: false, error: err?.message || "Failed to list approved project targets" });
    }
    return true;
  }

  if (pathname === "/api/desktop/access/identities" && req.method === "GET") {
    res.setHeader("Cache-Control", "no-store");
    try {
      const { listSanitizedMcpIdentities } = await import("./core/mcp/mcpIdentityPresence.js");
      const { listRequestedMcpIdentityCandidates } = await import("./core/project/projectAccessRequestStore.js");
      const { listLastObservedMcpConnections } = await import("./core/mcp/mcpConnectedClientRegistry.js");
      const { inspectServices } = await import("./core/runtime/serviceManager.js");
      const nameByHandle = new Map<string, string>();
      try {
        const observedMcp = (await inspectServices("mcp"))[0];
        if (observedMcp && Number.isSafeInteger(observedMcp.port)) {
          for (const conn of listLastObservedMcpConnections(observedMcp.port!)) {
            if (conn.ownerConnectionName && !nameByHandle.has(conn.connectionHandle)) {
              nameByHandle.set(conn.connectionHandle, conn.ownerConnectionName);
            }
          }
        }
      } catch { /* fallback without connection names */ }
      const present = listSanitizedMcpIdentities();
      const requested = listRequestedMcpIdentityCandidates();
      const seen = new Set(present.map(identity => identity.identityHandle));
      const merged = [...present, ...requested.filter(identity => !seen.has(identity.identityHandle))]
        .map(identity => ({
          ...identity,
          ownerConnectionName: nameByHandle.get(identity.identityHandle) ?? null,
        }));
      sendJSON(res, 200, { success: true, identities: merged });
    } catch (err: any) {
      sendJSON(res, 500, { success: false, error: err.message || "Failed to list identities" });
    }
    return true;
  }

  if (pathname === "/api/desktop/access/direct-grant" && req.method === "POST") {
    res.setHeader("Cache-Control", "no-store");
    try {
      const body = JSON.parse(await readBody(req));
      const identityHandle = String(body.identityHandle || "").trim();
      const projectId = String(body.projectId || "").trim();
      const capabilities = Array.isArray(body.capabilities) ? body.capabilities : null;
      if (!identityHandle || !projectId || !capabilities || capabilities.length === 0) {
        sendJSON(res, 400, { success: false, error: "identityHandle, projectId, and capabilities array are required." });
        return true;
      }
      const { getMcpIdentityByHandle } = await import("./core/mcp/mcpIdentityPresence.js");
      const { getRequestedMcpIdentityByHandle } = await import("./core/project/projectAccessRequestStore.js");
      const identity = getMcpIdentityByHandle(identityHandle) ||
        getRequestedMcpIdentityByHandle(identityHandle);
      if (!identity) {
        sendJSON(res, 404, { success: false,
          error: "Identity is not currently verified. Reconnect the MCP client and submit a new access request." });
        return true;
      }
      const { getProject } = await import("./core/project/projectRegistry.js");
      const { MCP_CONNECTION_PROJECT_ID, grantProjectAccessToIdentity } = await import("./core/project/projectAccessRequestStore.js");
      const project = projectId === MCP_CONNECTION_PROJECT_ID
        ? { enabled: true } : getProject(projectId);
      if (!project) {
        sendJSON(res, 404, { success: false, error: `Project not found: ${projectId}` });
        return true;
      }
      if (!project.enabled) {
        sendJSON(res, 403, { success: false, error: "Project is disabled." });
        return true;
      }
      const approved = grantProjectAccessToIdentity(identity, projectId, capabilities);
      sendJSON(res, 200, { success: true, grant: {
        projectId: approved.projectId, capabilities: approved.capabilities
      }, requestId: approved.requestId });
    } catch (err: any) {
      sendJSON(res, 400, { success: false, error: err.message || "Failed to grant access" });
    }
    return true;
  }

  // Native Tray-only MCP agent knowledge prompt. The saved text extends the
  // canonical MCP initialize instructions for every owner; it never grants
  // OAuth scopes, Security Approval, project access or host file rights.
  // The /preview variant composes a candidate draft without persisting it.
  if (pathname === "/api/desktop/mcp-agent-prompt" ||
      pathname === "/api/desktop/mcp-agent-prompt/preview") {
    const previewOnly = pathname.endsWith("/preview");
    res.setHeader("Cache-Control", "no-store");
    const loopback = ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress || "");
    const localHost = /^(?:127\.0\.0\.1|localhost):([0-9]{2,5})$/i.exec(String(req.headers.host || ""));
    if (!loopback || !localHost || req.headers.origin || req.headers["x-forwarded-for"] ||
        req.headers["x-forwarded-host"] || req.headers["cf-connecting-ip"] || req.headers["cf-ray"]) {
      sendJSON(res, 403, { success: false, error: "MCP_PROMPT_LOCAL_AUTHENTICATED_ONLY" });
      return true;
    }
    const { readMcpAgentPrompt, saveMcpAgentPrompt, sanitizeMcpAgentPrompt,
      MCP_AGENT_PROMPT_MAX_CHARS } = await import("./core/mcp/mcpAgentPrompt.js");
    const { composeMcpSessionInstructions } = await import("./core/mcp/resourcesAndPrompts.js");
    if (req.method === "GET" && !previewOnly) {
      const current = readMcpAgentPrompt();
      sendJSON(res, 200, {
        success: true,
        prompt: current.prompt,
        length: current.prompt.length,
        updatedAt: current.updatedAt,
        history: current.history,
        maxChars: MCP_AGENT_PROMPT_MAX_CHARS,
      });
      return true;
    }
    if (req.method !== "POST") {
      sendJSON(res, 405, { success: false, error: "MCP_PROMPT_POST_REQUIRED" });
      return true;
    }
    try {
      const raw = await readBody(req);
      if (Buffer.byteLength(raw, "utf8") > 24_000) {
        sendJSON(res, 413, { success: false, error: "MCP_PROMPT_REQUEST_TOO_LARGE" });
        return true;
      }
      const body = JSON.parse(raw) as Record<string, unknown>;
      if (!body || typeof body !== "object" || Array.isArray(body) ||
          Object.keys(body).length !== 1 || typeof body.instructions !== "string") {
        sendJSON(res, 400, { success: false, error: "MCP_PROMPT_REQUEST_INVALID" });
        return true;
      }
      if (previewOnly) {
        const draft = sanitizeMcpAgentPrompt(body.instructions);
        const effective = composeMcpSessionInstructions(draft);
        sendJSON(res, 200, {
          success: true,
          length: draft.length,
          effective,
          effectiveLength: effective.length,
          maxChars: MCP_AGENT_PROMPT_MAX_CHARS,
        });
        return true;
      }
      const saved = saveMcpAgentPrompt(body.instructions);
      const { applyMcpAgentPromptToRunningOwners } =
        await import("./core/runtime/mcpManagedTunnelOwner.js");
      const apply = await applyMcpAgentPromptToRunningOwners();
      sendJSON(res, 200, {
        success: true,
        prompt: saved.prompt,
        length: saved.length,
        updatedAt: saved.updatedAt,
        history: saved.history,
        maxChars: MCP_AGENT_PROMPT_MAX_CHARS,
        applied: apply.applied,
        skipped: apply.skipped,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : "";
      sendJSON(res, /^MCP_AGENT_PROMPT_/.test(message) ? 400 : 409, {
        success: false,
        error: /^MCP_[A-Z0-9_]+/.test(message) ? message : "MCP_PROMPT_SAVE_FAILED",
      });
    }
    return true;
  }

  if (pathname === "/api/desktop/configure-mcp" && req.method === "POST") {
    res.setHeader("Cache-Control", "no-store");
    try {
      const raw = await readBody(req);
      if (raw.length > 2048) throw new Error("MCP_CONFIG_BODY_TOO_LARGE");
      const body = JSON.parse(raw) as Record<string, unknown>;
      const allowed = new Set(["port", "pid", "toolMode", "toolExposure"]);
      if (!body || typeof body !== "object" || Array.isArray(body) ||
          Object.keys(body).length !== allowed.size ||
          Object.keys(body).some(key => !allowed.has(key)) ||
          !Number.isSafeInteger(body.port) || Number(body.port) < 1024 || Number(body.port) > 65535 ||
          !Number.isSafeInteger(body.pid) || Number(body.pid) <= 0 ||
          (body.toolMode !== "safe" && body.toolMode !== "dangerous") ||
          (body.toolExposure !== "gateway" && body.toolExposure !== "full")) {
        sendJSON(res, 400, {success:false, error:"MCP_CONFIG_REQUEST_INVALID"});
        return true;
      }
      const { configureManagedMcpTunnel } = await import("./core/runtime/mcpManagedTunnelOwner.js");
      const result = await configureManagedMcpTunnel(Number(body.port), Number(body.pid), {
        toolMode: body.toolMode,
        toolExposure: body.toolExposure,
      });
      sendJSON(res, 200, result);
    } catch (error) {
      sendJSON(res, 409, {
        success:false,
        error:error instanceof Error ? error.message : "MCP_CONFIG_FAILED",
      });
    }
    return true;
  }

  if (pathname === "/api/desktop/runtime-services") {
    if (req.method !== "GET") { sendJSON(res, 405, { success: false, error: "Read-only endpoint." }); return true; }
    try {
      const [{ getRemoteServiceStatus }, { projectDesktopServices }] = await Promise.all([
        import("./core/remoteAgent/remoteStatusService.js"),
        import("./core/runtime/desktopServiceProjection.js"),
      ]);
      const services = projectDesktopServices(await getRemoteServiceStatus());
      const { getMuseWatcher } = await import("./core/remoteAgent/museWatcherRegistry.js");
      // This is a *Core-process-local* owner, not proof of a watcher owned
      // by the separate CLI or a remote channel host.
      services.muse.ownerPresent = Boolean(getMuseWatcher());
      res.setHeader("Cache-Control", "no-store");
      sendJSON(res, 200, services);
    } catch {
      sendJSON(res, 503, { success: false, error: "Runtime services temporarily unavailable." });
    }
    return true;
  }

  // Authenticated, read-only Connection Logs endpoint for desktop companions.
  if (pathname === "/api/desktop/connection-logs") {
    res.setHeader("Cache-Control", "no-store");
    if (req.method !== "GET" && req.method !== "POST") {
      sendJSON(res, 405, { success: false, error: "GET or POST required." });
      return true;
    }
    try {
      let queryParams: any = {};
      if (req.method === "POST") {
        const raw = await readBody(req);
        if (raw) queryParams = JSON.parse(raw);
      } else {
        const parsedUrl = new URL(req.url || "/", "http://127.0.0.1");
        queryParams = {
          page: parsedUrl.searchParams.get("page") ? Number(parsedUrl.searchParams.get("page")) : undefined,
          pageSize: parsedUrl.searchParams.get("pageSize") ? Number(parsedUrl.searchParams.get("pageSize")) : undefined,
          search: parsedUrl.searchParams.get("search") || undefined,
          source: parsedUrl.searchParams.get("source") || undefined,
          direction: parsedUrl.searchParams.get("direction") || undefined,
          status: parsedUrl.searchParams.get("status") || undefined,
          timeRange: parsedUrl.searchParams.get("timeRange") || undefined,
          sortBy: parsedUrl.searchParams.get("sortBy") as any,
          sortOrder: parsedUrl.searchParams.get("sortOrder") as any,
        };
      }
      const { queryConnectionLogs } = await import("./core/runtime/desktopConnectionLogs.js");
      const result = queryConnectionLogs(queryParams);
      sendJSON(res, 200, result);
    } catch {
      sendJSON(res, 500, { success: false, error: "Failed to read connection logs." });
    }
    return true;
  }

  // Minimal CDP lease inventory for an authenticated LOCAL operator only.
  // Core's outer /api bearer gate remains mandatory; verify it again here so
  // direct route callers cannot bypass the privacy boundary. Query-string
  // tokens are not accepted by this sensitive endpoint.
  if (pathname === "/api/delegate/multitab/status") {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Content-Type-Options", "nosniff");
    const local = ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress || "");
    const localHost = /^(?:127\.0\.0\.1|localhost)(?::[0-9]{2,5})?$/i.test(String(req.headers.host || ""));
    if (!local || !localHost || req.headers.origin || req.headers.referer ||
        req.headers["x-forwarded-for"] || req.headers["x-forwarded-host"] ||
        req.headers["x-forwarded-proto"] || req.headers["cf-connecting-ip"] ||
        req.headers["cf-ray"]) {
      sendJSON(res, 403, { success: false, error: "DELEGATE_TRAY_LOCAL_ONLY" });
      return true;
    }
    const { isRequestAuthorized } = await import("./core/utils/serverSecurity.js");
    const bearer = typeof req.headers.authorization === "string" &&
      /^Bearer [^\s]+$/.test(req.headers.authorization);
    const headerToken = typeof req.headers["x-auth-token"] === "string" &&
      req.headers["x-auth-token"].length > 0;
    if ((!bearer && !headerToken) || !isRequestAuthorized(req, parsedUrl)) {
      sendJSON(res, 401, { success: false, error: "DELEGATE_TRAY_AUTH_REQUIRED" });
      return true;
    }
    if (req.method !== "GET") {
      sendJSON(res, 405, { success: false, error: "DELEGATE_TRAY_GET_ONLY" });
      return true;
    }
    const clientId = parsedUrl.searchParams.get("clientId");
    if (parsedUrl.searchParams.has("token") ||
        [...parsedUrl.searchParams.keys()].some(key => key !== "clientId") ||
        (clientId !== null && !/^[A-Za-z0-9_-]{8,80}$/.test(clientId))) {
      sendJSON(res, 400, { success: false, error: "DELEGATE_TRAY_INVALID_FILTER" });
      return true;
    }
    try {
      const { readDelegateTrayStatus } =
        await import("./core/delegate/delegateStatusProjection.js");
      sendJSON(res, 200, { success: true, transport: "delegate",
        ...readDelegateTrayStatus(clientId ?? undefined) });
    } catch {
      // Never disclose raw coordinator, journal, profile or filesystem errors.
      sendJSON(res, 503, { success: false, error: "DELEGATE_TRAY_STATUS_UNKNOWN" });
    }
    return true;
  }

  // Native desktop application preview. One exact local window per explicit
  // operator consent; never expose this endpoint through a public tunnel.
  if (["/api/desktop/live/access-executable", "/api/desktop/live/windows", "/api/desktop/live/challenge", "/api/desktop/live/start",
       "/api/desktop/live/frame", "/api/desktop/live/stop",
       "/api/desktop/live/remote/status", "/api/desktop/live/remote/stop", "/api/desktop/live/manage", "/api/desktop/live/manage/stop",
       "/api/desktop/ui/session-requests", "/api/desktop/ui/session-requests/challenge", "/api/desktop/ui/session-requests/decision",
       "/api/desktop/tray-password/status", "/api/desktop/tray-password/set", "/api/desktop/tray-remote/status", "/api/desktop/tray-remote/start", "/api/desktop/tray-remote/start-quick", "/api/desktop/tray-remote/stop"].includes(pathname)) {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Content-Type-Options", "nosniff");
    const loopback = ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress || "");
    const safeHost = /^(?:127\.0\.0\.1|localhost)(?::[0-9]{2,5})?$/i.test(String(req.headers.host || ""));
    const forwarded = ["forwarded", "x-forwarded-for", "x-forwarded-host", "x-forwarded-proto",
      "x-real-ip", "true-client-ip", "cf-connecting-ip", "cf-ray", "cf-visitor",
      "cf-worker", "proxy-authorization"].some(name => Object.hasOwn(req.headers, name));
    const { isRequestAuthorized } = await import("./core/utils/serverSecurity.js");
    const bearer = typeof req.headers.authorization === "string" &&
      /^Bearer [^\s]+$/.test(req.headers.authorization);
    if (!loopback || !safeHost || forwarded ||
        Object.hasOwn(req.headers, "origin") || Object.hasOwn(req.headers, "referer") ||
        !bearer || !isRequestAuthorized(req, parsedUrl)) {
      sendJSON(res, 403, { success: false, error: "DESKTOP_LIVE_LOCAL_OPERATOR_AUTH_REQUIRED" });
      return true;
    }
    // No query strings at all: in particular, never tolerate URL credentials.
    if (parsedUrl.search) {
      sendJSON(res, 403, { success: false, error: "DESKTOP_LIVE_URL_CREDENTIALS_FORBIDDEN" });
      return true;
    }
    if (((pathname === "/api/desktop/live/access-executable" || pathname === "/api/desktop/live/windows" ||
          pathname === "/api/desktop/live/manage" || pathname === "/api/desktop/ui/session-requests" ||
          pathname === "/api/desktop/tray-password/status" || pathname === "/api/desktop/tray-remote/status" || pathname === "/api/desktop/live/remote/status") ?
          req.method !== "GET" : req.method !== "POST")) {
      sendJSON(res, 405, { success: false, error: "DESKTOP_LIVE_INVALID_METHOD" });
      return true;
    }
    try {
      if (pathname === "/api/desktop/live/access-executable") {
        // The native Tray independently attests the actual executing Core
        // worker binary. Never accept a WebView PID/executable path for policy.
        sendJSON(res, 200, { success: true, pid: process.pid });
      } else if (pathname === "/api/desktop/ui/session-requests") {
        const { desktopUiSessionAccessRequests } = await import("./core/desktopUi/desktopUiSessionAccessRequests.js");
        sendJSON(res, 200, { success: true, requests: desktopUiSessionAccessRequests.list() });
      } else if (pathname === "/api/desktop/ui/session-requests/challenge") {
        const raw = await readBody(req);
        if (Buffer.byteLength(raw, "utf8") > 512) throw Error("Oversized Desktop UI approval challenge.");
        const body = JSON.parse(raw);
        if (!body || typeof body !== "object" || Array.isArray(body) ||
            Object.keys(body).length !== 2 ||
            Object.keys(body).some(key => key !== "requestId" && key !== "decision")) {
          throw Error("Invalid Desktop UI approval challenge.");
        }
        const { desktopUiSessionAccessRequests } = await import("./core/desktopUi/desktopUiSessionAccessRequests.js");
        sendJSON(res, 200, { success: true, challenge:
          desktopUiSessionAccessRequests.issueChallenge(body.requestId, body.decision) });
      } else if (pathname === "/api/desktop/ui/session-requests/decision") {
        const raw = await readBody(req);
        if (Buffer.byteLength(raw, "utf8") > 1024) throw Error("Oversized Desktop UI approval decision.");
        const body = JSON.parse(raw);
        if (!body || typeof body !== "object" || Array.isArray(body) ||
            Object.keys(body).length !== 4 ||
            Object.keys(body).some(key => !["requestId", "decision", "nonce", "mac"].includes(key))) {
          throw Error("Invalid Desktop UI approval decision.");
        }
        const { desktopUiSessionAccessRequests } = await import("./core/desktopUi/desktopUiSessionAccessRequests.js");
        sendJSON(res, 200, { success: true,
          request: desktopUiSessionAccessRequests.decide(body) });
      } else if (pathname === "/api/desktop/live/manage") {
        const { listDesktopLiveInventory } = await import("./core/desktopUi/desktopLiveInventory.js");
        sendJSON(res, 200, { success:true, ...await listDesktopLiveInventory() });
      } else if (pathname === "/api/desktop/live/manage/stop") {
        const raw = await readBody(req);
        if (Buffer.byteLength(raw,"utf8") > 500) throw Error("Oversized stop request.");
        const { stopDesktopLiveHandle } = await import("./core/desktopUi/desktopLiveInventory.js");
        sendJSON(res, 200, { success:true, ...await stopDesktopLiveHandle(JSON.parse(raw),"human") });
      } else if (pathname === "/api/desktop/tray-password/status") {
        const { trayManagementPassword } = await import("./core/desktopUi/trayManagementPassword.js");
        sendJSON(res, 200, { success:true, ...trayManagementPassword.status() });
      } else if (pathname === "/api/desktop/tray-password/set") {
        const raw = await readBody(req);
        if (Buffer.byteLength(raw,"utf8") > 500) throw Error("Oversized password update.");
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) ||
            Object.keys(parsed).some(k => !["currentPassword","newPassword"].includes(k))) {
          throw Error("Invalid password update.");
        }
        const { trayManagementPassword } = await import("./core/desktopUi/trayManagementPassword.js");
        const result=trayManagementPassword.set(parsed);
        // A password rotation must revoke existing remote cookies and exposure.
        const { stopTrayRemoteManagement }=await import("./core/desktopUi/trayRemoteRuntime.js");
        await stopTrayRemoteManagement();
        sendJSON(res, 200, { success:true, ...result });
      } else if (pathname === "/api/desktop/tray-remote/status") {
        const { trayRemoteStatus }=await import("./core/desktopUi/trayRemoteRuntime.js");
        sendJSON(res,200,{success:true,...trayRemoteStatus()});
      } else if (pathname === "/api/desktop/tray-remote/start") {
        const raw=await readBody(req);
        if(Buffer.byteLength(raw,"utf8")>384)throw Error("Oversized remote origin request.");
        const { startTrayRemoteManagement }=await import("./core/desktopUi/trayRemoteRuntime.js");
        sendJSON(res,200,{success:true,...await startTrayRemoteManagement(JSON.parse(raw))});
      } else if (pathname === "/api/desktop/tray-remote/start-quick") {
        const raw=await readBody(req);
        if(Buffer.byteLength(raw,"utf8")>96)throw Error("Oversized Quick Tunnel request.");
        const { startTrayQuickManagement }=await import("./core/desktopUi/trayRemoteRuntime.js");
        sendJSON(res,200,{success:true,...await startTrayQuickManagement(JSON.parse(raw))});
      } else if (pathname === "/api/desktop/tray-remote/stop") {
        if(await readBody(req)!=="{}")throw Error("Invalid remote stop request.");
        const { stopTrayRemoteManagement }=await import("./core/desktopUi/trayRemoteRuntime.js");
        sendJSON(res,200,{success:true,...await stopTrayRemoteManagement()});
      } else if (pathname === "/api/desktop/live/remote/status") {
        const { remotePrivateHostOperator } = await import("./core/desktopUi/remotePrivateOperator.js");
        sendJSON(res, 200, { success: true, ...remotePrivateHostOperator.status() });
      } else if (pathname === "/api/desktop/live/remote/stop") {
        if (await readBody(req) !== "{}") throw Error("Invalid private remote stop request.");
        const { remotePrivateHostOperator } = await import("./core/desktopUi/remotePrivateOperator.js");
        sendJSON(res, 200, { success: true, ...remotePrivateHostOperator.humanTakeover() });
      } else {
        const { nativeWindowPreviewManager } = await import("./core/desktopUi/livePreview.js");
        if (pathname === "/api/desktop/live/windows") {
          sendJSON(res, 200, { success: true, ...await nativeWindowPreviewManager.discover() });
        } else if (pathname === "/api/desktop/live/challenge") {
          const raw = await readBody(req);
          if (raw !== "{}") throw Error("Invalid challenge payload.");
          const { nativeDesktopApprovalGuard } = await import("./core/desktopUi/nativeApprovalProof.js");
          sendJSON(res, 200, { success: true, ...nativeDesktopApprovalGuard.issue() });
        } else {
          const raw = await readBody(req);
          if (Buffer.byteLength(raw, "utf8") >
              (pathname === "/api/desktop/live/start" ? 4096 : 1000)) {
            throw Error("Oversized private preview request.");
          }
          const parsed = JSON.parse(raw);
          const result = pathname === "/api/desktop/live/start"
            ? await nativeWindowPreviewManager.start(
                (await import("./core/desktopUi/nativeApprovalProof.js"))
                  .nativeDesktopApprovalGuard.consume(parsed))
            : pathname === "/api/desktop/live/frame"
              ? await nativeWindowPreviewManager.frame(parsed)
              : nativeWindowPreviewManager.stop(parsed);
          sendJSON(res, 200, { success: true, ...result });
        }
      }
    } catch {
      // Do not echo titles, native identifiers, tokens, screenshots, OS errors.
      sendJSON(res, 409, { success: false, error: "DESKTOP_LIVE_UNAVAILABLE_OR_UNAUTHORIZED" });
    }
    return true;
  }

  // Legacy LAN HTTP Desktop Live is LOOPBACK ONLY. Never send screenshots
  // unencrypted across a LAN: private remote viewing requires the separately
  // approved mTLS host/viewer transport. A local preview token never grants
  // input or takeover, even when a caller reaches these deprecated endpoints.
  if (pathname === "/api/desktop/live/lan-preview" || pathname === "/api/desktop/live/lan-frame" ||
      pathname === "/api/desktop/live/lan-takeover" || pathname === "/api/desktop/live/lan-input") {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
    const peer = (req.socket.remoteAddress || "").replace(/^::ffff:/, "");
    const privatePeer = peer === "127.0.0.1" || peer === "::1";
    const forwarded = ["forwarded", "x-forwarded-for", "x-forwarded-host",
      "x-forwarded-proto", "cf-connecting-ip", "cf-ray"].some(key =>
        Object.hasOwn(req.headers, key));
    const host = typeof req.headers.host === "string" ? req.headers.host : "";
    let privateHost = false;
    try {
      const parsedHost = new URL("http://" + host);
      privateHost = parsedHost.host === host && !parsedHost.username &&
        (parsedHost.hostname === "localhost" || parsedHost.hostname === "127.0.0.1" ||
         parsedHost.hostname === "[::1]");
    } catch { /* Reject malformed/dns-rebinding host headers. */ }
    if (!privatePeer || !privateHost || forwarded) {
      sendJSON(res, 403, { success: false, error: "LAN_STREAM_LOOPBACK_REQUIRED" });
      return true;
    }
    if (pathname === "/api/desktop/live/lan-takeover" ||
        pathname === "/api/desktop/live/lan-input") {
      sendJSON(res, 403, {
        success: false,
        error: "SEPARATE_NATIVE_CONTROLLER_APPROVAL_REQUIRED",
      });
      return true;
    }
    if (pathname === "/api/desktop/live/lan-preview") {
      if (req.method !== "GET") {
        sendJSON(res, 405, { success: false, error: "METHOD_NOT_ALLOWED" });
        return true;
      }
      // The viewer has no embedded capability or control action. The approved
      // preview capability travels only in a fragment, never an HTTP URL.
      const nonce = crypto.randomBytes(16).toString("base64");
      const { renderLanReadOnlyViewer } = await import("./core/desktopUi/lanReadOnlyViewer.js");
      res.setHeader("Content-Security-Policy",
        "default-src 'none'; script-src 'nonce-" + nonce +
        "'; style-src 'unsafe-inline'; img-src data:; connect-src 'self'; " +
        "base-uri 'none'; form-action 'none'; frame-ancestors 'none'; object-src 'none'");
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.writeHead(200);
      res.end(renderLanReadOnlyViewer(nonce));
      return true;
    }
    // The frame capability must be POSTed from the same LAN viewer origin.
    // GET/query-string token delivery is intentionally unsupported.
    if (req.method !== "POST") {
      sendJSON(res, 405, { success: false, error: "METHOD_NOT_ALLOWED" });
      return true;
    }
    if (req.headers.origin !== "http://" + host ||
        (typeof req.headers["sec-fetch-site"] === "string" &&
         req.headers["sec-fetch-site"] !== "same-origin") ||
        String(req.headers["content-type"] || "").split(";")[0].trim().toLowerCase() !== "application/json") {
      sendJSON(res, 403, { success: false, error: "SAME_ORIGIN_JSON_REQUIRED" });
      return true;
    }
    let body: Record<string, unknown>;
    try {
      const declared = Number(req.headers["content-length"] ?? "0");
      if (!Number.isSafeInteger(declared) || declared < 0 || declared > 512)
        throw Error("INVALID_FRAME_SIZE");
      let raw = "";
      for await (const chunk of req) {
        raw += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
        if (Buffer.byteLength(raw, "utf8") > 512) throw Error("INVALID_FRAME_SIZE");
      }
      const parsed = JSON.parse(raw) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
        throw Error("INVALID_FRAME_BODY");
      body = parsed as Record<string, unknown>;
      if (Object.keys(body).some(key => !["token", "knownHash", "quality", "maxWidth"].includes(key)) ||
          typeof body.token !== "string" || !/^[a-f0-9]{64}$/.test(body.token) ||
          (body.knownHash !== undefined &&
           (typeof body.knownHash !== "string" || !/^[a-f0-9]{64}$/.test(body.knownHash))) ||
          (body.quality !== undefined &&
           (!Number.isSafeInteger(body.quality) || Number(body.quality) < 40 || Number(body.quality) > 85)) ||
          (body.maxWidth !== undefined &&
           (!Number.isSafeInteger(body.maxWidth) || Number(body.maxWidth) < 320 || Number(body.maxWidth) > 1920)))
        throw Error("INVALID_FRAME_BODY");
    } catch {
      sendJSON(res, 400, { success: false, error: "INVALID_FRAME_REQUEST" });
      return true;
    }
    try {
      const { nativeWindowPreviewManager } = await import("./core/desktopUi/livePreview.js");
      sendJSON(res, 200, { success: true, ...await nativeWindowPreviewManager.frame({
        token: body.token as string, codec: "jpeg",
        knownHash: body.knownHash as string | undefined,
        quality: (body.quality as number | undefined) ?? 75,
        maxWidth: (body.maxWidth as number | undefined) ?? 1280,
      }) });
    } catch {
      sendJSON(res, 409, { success: false, error: "FRAME_UNAVAILABLE_OR_REVOKED" });
    }
    return true;
  }

  // Authenticated native Tray only. Video bytes never traverse HTTP,
  // public tunnels, CDP, or the WebView; native OS players open local files.
  if (pathname === "/api/desktop/cdp/recordings") {
    res.setHeader("Cache-Control","no-store");
    res.setHeader("Referrer-Policy","no-referrer");
    res.setHeader("X-Content-Type-Options","nosniff");
    const local=["127.0.0.1","::1","::ffff:127.0.0.1"].includes(req.socket.remoteAddress || "");
    const host=/^(?:127\.0\.0\.1|localhost)(?::[0-9]{2,5})?$/i.test(String(req.headers.host || ""));
    const forwarded=["forwarded","x-forwarded-for","x-forwarded-host","x-forwarded-proto",
      "x-real-ip","cf-connecting-ip","cf-ray","proxy-authorization"].some(name=>Object.hasOwn(req.headers,name));
    const {isRequestAuthorized}=await import("./core/utils/serverSecurity.js");
    const bearer=typeof req.headers.authorization==="string" &&
      /^Bearer [^\s]+$/.test(req.headers.authorization);
    if (!local || !host || forwarded || req.headers.origin || req.headers.referer ||
        !bearer || !isRequestAuthorized(req,parsedUrl)) {
      sendJSON(res,403,{success:false,error:"CDP_RECORDINGS_LOCAL_OPERATOR_REQUIRED"});
      return true;
    }
    if (req.method!=="POST" || parsedUrl.search) {
      sendJSON(res,405,{success:false,error:"CDP_RECORDINGS_POST_ONLY"});
      return true;
    }
    try {
      const raw=await readBody(req);
      if (Buffer.byteLength(raw,"utf8")>8192) throw Error("Oversized request.");
      const body=JSON.parse(raw);
      if (!body || typeof body!=="object" || Array.isArray(body) ||
          typeof body.action!=="string") throw Error("Invalid body.");
      if (body.action==="native-preview") {
        if (Object.keys(body).length!==2 ||
            Object.keys(body).some(k=>!["action","previewToken"].includes(k)))
          throw Error("Invalid native preview request.");
        const {inspectNativeWindowRecordingPreview}=
          await import("./core/desktopUi/nativeWindowRecorder.js");
        sendJSON(res,200,{success:true,
          window:inspectNativeWindowRecordingPreview(body.previewToken)});
        return true;
      }
      if (body.action==="native-challenge") {
        if (Object.keys(body).length!==1)throw Error("Invalid native challenge.");
        const {nativeWindowRecordingApprovalGuard}=
          await import("./core/desktopUi/nativeApprovalProof.js");
        sendJSON(res,200,{success:true,...nativeWindowRecordingApprovalGuard.issue()});
        return true;
      }
      if (body.action==="start-native") {
        const keys=["action","projectDirectory","previewToken","pid","nativeId",
          "expectedTitle","expectedApplication","expectedBounds","videoPreset","consent","approvalProof"];
        if (Object.keys(body).length!==keys.length ||
            Object.keys(body).some(k=>!keys.includes(k)))
          throw Error("Invalid approved recording request.");
        const {nativeWindowRecordingApprovalGuard}=
          await import("./core/desktopUi/nativeApprovalProof.js");
        const {startApprovedNativeWindowRecording}=
          await import("./core/desktopUi/nativeWindowRecorder.js");
        const approved=nativeWindowRecordingApprovalGuard.consume(body);
        sendJSON(res,200,{success:true,...await startApprovedNativeWindowRecording(approved)});
        return true;
      }
      if (Object.keys(body).some(k=>!["action","projectDirectory","recordingId","confirmDelete"].includes(k)) ||
          typeof body.projectDirectory!=="string")throw Error("Invalid archive manager request.");
      const {listProjectCdpRecordings,locateProjectCdpRecording,
        stopProjectCdpRecording,deleteProjectCdpRecording,exportProjectCdpRecording}=
        await import("./core/tools/chromeCdpRecordingLibrary.js");
      let result;
      switch (body.action) {
        case "list":
          if (body.recordingId!==undefined || body.confirmDelete!==undefined) throw Error("Unexpected selector.");
          result=await listProjectCdpRecordings(body.projectDirectory); break;
        case "video": case "folder":
          if (typeof body.recordingId!=="string" || body.confirmDelete!==undefined)
            throw Error("Recording selector required.");
          result=await locateProjectCdpRecording(body.projectDirectory,body.recordingId,body.action);
          break;
        case "stop":
          if (typeof body.recordingId!=="string" || body.confirmDelete!==undefined)
            throw Error("Recording selector required.");
          result=await stopProjectCdpRecording(body.projectDirectory,body.recordingId);
          break;
        case "export-zip":
          if (typeof body.recordingId!=="string" || body.confirmDelete!==undefined)
            throw Error("Recording selector required.");
          result=await exportProjectCdpRecording(body.projectDirectory,body.recordingId);
          break;
        case "delete":
          if (typeof body.recordingId!=="string" || body.confirmDelete!==true)
            throw Error("Confirmation required.");
          result=await deleteProjectCdpRecording(body.projectDirectory,body.recordingId,true);
          break;
        default: throw Error("Unsupported recording manager action.");
      }
      sendJSON(res,200,{success:true,...result});
    } catch {
      // Never echo arbitrary paths, page contents, or filesystem exceptions.
      sendJSON(res,409,{success:false,error:"CDP_RECORDINGS_ACTION_UNAVAILABLE"});
    }
    return true;
  }

  // Native-only managed CDP live updates and manual human hold. These routes
  // never accept browser content, owner capability, arbitrary CDP commands, or
  // bearer tokens in the URL. The Tray authenticates using its native bridge.
  if (pathname === "/api/desktop/cdp/live" || pathname === "/api/desktop/cdp/control" ||
      pathname === "/api/desktop/cdp/approval" || pathname === "/api/desktop/cdp/preview") {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Content-Type-Options", "nosniff");
    const local = ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress || "");
    const host = /^(?:127\.0\.0\.1|localhost)(?::[0-9]{2,5})?$/i.test(String(req.headers.host || ""));
    const forwarded = ["x-forwarded-for", "x-forwarded-host", "x-forwarded-proto",
      "cf-connecting-ip", "cf-ray"].some(name => Boolean(req.headers[name]));
    const { isRequestAuthorized } = await import("./core/utils/serverSecurity.js");
    const bearer = typeof req.headers.authorization === "string" &&
      /^Bearer [^\s]+$/.test(req.headers.authorization);
    if (!local || !host || forwarded || req.headers.origin || req.headers.referer ||
        !bearer || !isRequestAuthorized(req, parsedUrl)) {
      sendJSON(res, 403, { success:false, error:"CDP_LOCAL_OPERATOR_AUTH_REQUIRED" });
      return true;
    }
    if (pathname === "/api/desktop/cdp/live") {
      if (req.method !== "GET" || [...parsedUrl.searchParams.keys()].some(key => key !== "cursor")) {
        sendJSON(res, 405, { success:false, error:"CDP_LIVE_INVALID_REQUEST" });
        return true;
      }
      const cursor = parsedUrl.searchParams.get("cursor");
      if (cursor !== null && !/^[a-f0-9]{64}$/.test(cursor)) {
        sendJSON(res, 400, { success:false, error:"CDP_LIVE_INVALID_CURSOR" });
        return true;
      }
      const disconnected = new AbortController();
      const onClose = () => disconnected.abort();
      res.once("close", onClose);
      req.once("aborted", onClose);
      try {
        const { watchManagedCdpLive } = await import("./core/tools/chromeCdpLiveFeed.js");
        const data = await watchManagedCdpLive(cursor, { signal:disconnected.signal });
        if (!res.destroyed) sendJSON(res, 200, { success:true, ...data });
      } catch {
        if (!res.destroyed) sendJSON(res, 503, { success:false, error:"CDP_LIVE_UNAVAILABLE" });
      } finally {
        res.off("close", onClose);
        req.off("aborted", onClose);
      }
      return true;
    }
    if (pathname === "/api/desktop/cdp/preview") {
      if (req.method !== "POST" || parsedUrl.search) {
        sendJSON(res, 405, { success:false, error:"CDP_PREVIEW_POST_ONLY" });
        return true;
      }
      try {
        const raw = await readBody(req);
        if (Buffer.byteLength(raw,"utf8") > 300) throw Error("Oversized preview request.");
        const { captureQualifiedManagedPreview } = await import("./core/tools/chromeCdpVisualPreview.js");
        const result = await captureQualifiedManagedPreview(JSON.parse(raw));
        sendJSON(res, 200, { success:true, ...result });
      } catch {
        sendJSON(res, 409, { success:false, error:"CDP_PREVIEW_UNAVAILABLE_OR_UNAUTHORIZED" });
      }
      return true;
    }
    if (pathname === "/api/desktop/cdp/approval") {
      if (req.method !== "POST" || parsedUrl.search) {
        sendJSON(res, 405, { success:false, error:"CDP_APPROVAL_POST_ONLY" });
        return true;
      }
      try {
        const raw = await readBody(req);
        if (Buffer.byteLength(raw,"utf8") > 300) throw Error("Oversized approval request.");
        const body = JSON.parse(raw);
        if (!body || typeof body !== "object" || Array.isArray(body) ||
            Object.keys(body).some(k => !["approvalId","decision"].includes(k)) ||
            typeof body.approvalId !== "string" || !/^[0-9a-f-]{36}$/.test(body.approvalId) ||
            !["approve","deny"].includes(body.decision)) throw Error("Invalid approval.");
        const { reviewReplayApproval } = await import("./core/tools/chromeCdpReplayApprovals.js");
        const result = await reviewReplayApproval(body.approvalId,body.decision);
        sendJSON(res, 200, { success:true, approval:result });
      } catch {
        sendJSON(res, 409, { success:false, error:"CDP_REPLAY_APPROVAL_STALE_OR_DENIED" });
      }
      return true;
    }
    if (req.method !== "POST" || parsedUrl.search) {
      sendJSON(res, 405, { success:false, error:"CDP_CONTROL_POST_ONLY" });
      return true;
    }
    try {
      const raw = await readBody(req);
      if (Buffer.byteLength(raw, "utf8") > 800) throw new Error("Request too large.");
      const body = JSON.parse(raw);
      if (!body || typeof body !== "object" || Array.isArray(body) ||
          Object.keys(body).some(key => !["port","targetId","mode","expectedRevision"].includes(key)) ||
          !Number.isSafeInteger(body.port) || body.port < 1024 || body.port > 65535 ||
          typeof body.targetId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(body.targetId) ||
          !["human","agent"].includes(body.mode) ||
          !Number.isSafeInteger(body.expectedRevision) || body.expectedRevision < 0)
        throw new Error("Invalid managed CDP control request.");
      const { listManagedBrowserRegistrations } = await import("./core/tools/managedBrowserRegistry.js");
      const registration = listManagedBrowserRegistrations().find(row =>
        row.port === body.port && row.targetId === body.targetId);
      if (!registration) throw new Error("Target not registered to managed Core.");
      const { setManagedBrowserControl } = await import("./core/tools/managedBrowserControl.js");
      const state = await setManagedBrowserControl({
        mode:body.mode, port:registration.port, targetId:registration.targetId,
        profileId:registration.profileId, generation:registration.generation,
        browserFingerprint:registration.browserFingerprint,
      }, undefined, body.expectedRevision);
      sendJSON(res, 200, { success:true, ...state, port:body.port, targetId:body.targetId,
        note: state.mode === "human"
          ? "Human control granted; agent mutations blocked until explicit return."
          : "Manual hold released; paused CDP agents remain paused until owner-authorized resume." });
    } catch {
      sendJSON(res, 409, { success:false, error:"CDP_CONTROL_DENIED_OR_TARGET_STALE" });
    }
    return true;
  }

  // Native Tray multi-tab orchestration. Authenticated by Core's global bearer gate,
  // and further restricted to localhost. Never accept arbitrary delegate RPC names.
  if (pathname === "/api/desktop/delegate/orchestrator") {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    const local = ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress || "");
    const host = /^(?:127\.0\.0\.1|localhost)(?::\d+)?$/i.test(String(req.headers.host || ""));
    if (!local || !host || req.headers.origin) {
      sendJSON(res, 403, { success: false, error: "MULTITAB_LOCAL_ONLY" });
      return true;
    }
    if (req.method !== "GET" && req.method !== "POST") {
      sendJSON(res, 405, { success: false, error: "MULTITAB_METHOD_INVALID" });
      return true;
    }
    try {
      const { delegateMultiTabOrchestrator: orchestrator } =
        await import("./core/delegate/multiTabOrchestrator.js");
      if (req.method === "GET") {
        void orchestrator.reconcilePendingReadOnly().catch(() => {});
        // Native Tauri already requests this URL via its authenticated Core
        // bridge. Provide the same safe CDP projection without modifying Rust.
        // Never expose CDP sessions to a direct unverified route invocation.
        let cdpStatus: { sessionsStatus: "known" | "unknown"; sessions: unknown[];
          observedAt?: number; truncated?: boolean } =
          { sessionsStatus: "unknown", sessions: [] };
        let managedCdp: { status: "known" | "unknown"; observedAt: number; sessions: unknown[];
          truncated: boolean; summary: { agents: number; tabs: number; queued: number; busy: number } } = {
          status: "unknown", observedAt: Date.now(), sessions: [], truncated: false,
          summary: { agents: 0, tabs: 0, queued: 0, busy: 0 },
        };
        const { isRequestAuthorized } = await import("./core/utils/serverSecurity.js");
        const hasHeaderCredential = Boolean(req.headers.authorization || req.headers["x-auth-token"]);
        if (hasHeaderCredential && isRequestAuthorized(req, parsedUrl)) {
          try {
            const { readDelegateTrayStatus } =
              await import("./core/delegate/delegateStatusProjection.js");
            cdpStatus = readDelegateTrayStatus();
          } catch {
            // Preserve the orchestrator dashboard but mark CDP data unknown.
          }
          try {
            const { currentManagedCdpLiveSnapshot } = await import("./core/tools/chromeCdpLiveFeed.js");
            managedCdp = await currentManagedCdpLiveSnapshot();
          } catch {
            // Managed sessions must remain UNKNOWN on errors, never interpreted as empty.
          }
        }
        sendJSON(res, 200, { success: true, ...orchestrator.snapshot(),
          profiles: await orchestrator.tabs(), ...cdpStatus, managedCdp });
        return true;
      }
      const raw = await readBody(req);
      if (Buffer.byteLength(raw, "utf8") > 25_000) {
        sendJSON(res, 413, { success: false, error: "MULTITAB_PAYLOAD_TOO_LARGE" });
        return true;
      }
      const body: unknown = JSON.parse(raw);
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        sendJSON(res, 400, { success: false, error: "MULTITAB_INVALID_BODY" });
        return true;
      }
      const args = body as Record<string, unknown>;
      const action = args.action;
      const allowed: Record<string, string[]> = {
        "new-tab": ["clientId"],
        "claim": ["clientId", "tabId", "workerId"],
        "release": ["clientId", "tabId", "workerId"],
        "enqueue": ["requestId", "clientId", "tabId", "workerId", "message", "title", "priority", "chatId", "maxRuntimeMs"],
        "parallel": ["requestId", "clientId", "tabIds", "goal"],
        "cancel": ["taskId"],
        "reconcile": ["taskId"],
        "stop-generation": ["taskId"],
        "forward": ["sourceTaskId", "requestId", "clientId", "tabId", "workerId", "priority"],
        "aggregate": ["taskIds"],
        "set-concurrency": ["maxConcurrent"],
      };
      if (typeof action !== "string" || !Object.hasOwn(allowed, action) ||
          Object.keys(args).some(key => key !== "action" && !allowed[action].includes(key))) {
        sendJSON(res, 400, { success: false, error: "MULTITAB_ACTION_NOT_ALLOWED" });
        return true;
      }
      const result = action === "new-tab" ? await orchestrator.newTab(args.clientId)
        : action === "claim" ? orchestrator.claim(args.clientId, args.tabId, args.workerId)
        : action === "release" ? (orchestrator.release(args.clientId, args.tabId, args.workerId), { released: true })
        : action === "enqueue" ? orchestrator.enqueue(args)
        : action === "parallel" ? orchestrator.enqueueParallel(args)
        : action === "cancel" ? orchestrator.cancel(args.taskId)
        : action === "reconcile" ? await orchestrator.reconcile(args.taskId)
        : action === "stop-generation" ? await orchestrator.stopTask(args.taskId)
        : action === "forward" ? orchestrator.forward(args)
        : action === "set-concurrency" ? { maxConcurrent: orchestrator.setConcurrency(args.maxConcurrent) }
        : orchestrator.aggregate(args.taskIds);
      sendJSON(res, 200, { success: true, result });
    } catch (error) {
      sendJSON(res, 409, { success: false, error: String(
        error instanceof Error ? error.message : error).slice(0, 280) });
    }
    return true;
  }

  // Authenticated, loopback-only Delegate Management endpoints for desktop companion.
  if (pathname === "/api/desktop/delegate/status") {
    res.setHeader("Cache-Control", "no-store");
    if (req.method !== "GET") {
      sendJSON(res, 405, { success: false, error: "GET required." });
      return true;
    }
    try {
      const { delegateBridge } = await import("./core/delegate/bridge.js");
      const { readDelegateListenerPreference } = await import("./core/delegate/delegateListenerPreference.js");
      const desiredEnabled = readDelegateListenerPreference();
      const status = delegateBridge.getStatus();
      const { inspectDelegateListenerHealth } =
        await import("./core/delegate/delegateListenerHealth.js");
      const health = await inspectDelegateListenerHealth(status.running, desiredEnabled);
      // Verified lease tabs only, from in-memory state: no live RPC on a 15s poll.
      let tabTelemetry: unknown = null;
      try {
        const { readDelegateTrayStatus, projectDelegateTabTelemetry } =
          await import("./core/delegate/delegateStatusProjection.js");
        tabTelemetry = projectDelegateTabTelemetry(readDelegateTrayStatus());
      } catch {
        tabTelemetry = null;
      }
      sendJSON(res, 200, { success: true, ...status, ...health, tabTelemetry });
    } catch (err: any) {
      sendJSON(res, 500, { success: false, error: err?.message || "Failed to inspect delegate status" });
    }
    return true;
  }

  if (pathname === "/api/desktop/delegate/renew-pair-code") {
    res.setHeader("Cache-Control", "no-store");
    if (req.method !== "POST") {
      sendJSON(res, 405, { success: false, error: "POST required." });
      return true;
    }
    try {
      const { delegateBridge } = await import("./core/delegate/bridge.js");
      if (!delegateBridge.isRunning()) {
        sendJSON(res, 409, { success: false, error: "DELEGATE_LISTENER_NOT_RUNNING" });
        return true;
      }
      const pair = delegateBridge.renewPairingCode();
      sendJSON(res, 200, { success: true, ...pair });
    } catch (err: any) {
      sendJSON(res, 400, { success: false, error: err?.message || "Failed to renew pairing code" });
    }
    return true;
  }

  if (pathname === "/api/desktop/delegate/disconnect") {
    res.setHeader("Cache-Control", "no-store");
    if (req.method !== "POST") {
      sendJSON(res, 405, { success: false, error: "POST required." });
      return true;
    }
    try {
      const raw = await readBody(req);
      const body = JSON.parse(raw);
      const clientId = String(body.clientId || "");
      if (!clientId) {
        sendJSON(res, 400, { success: false, error: "clientId is required" });
        return true;
      }
      const { delegateBridge } = await import("./core/delegate/bridge.js");
      const disconnected = delegateBridge.disconnectClient(clientId);
      sendJSON(res, 200, { success: true, disconnected, clientId });
    } catch (err: any) {
      sendJSON(res, 400, { success: false, error: err?.message || "Failed to disconnect delegate client" });
    }
    return true;
  }

  if (pathname === "/api/desktop/delegate/lifecycle") {
    res.setHeader("Cache-Control", "no-store");
    if (req.method !== "POST") {
      sendJSON(res, 405, { success: false, error: "POST required." });
      return true;
    }
    try {
      const raw = await readBody(req);
      const body = JSON.parse(raw);
      const action = String(body.action || "");
      if (action !== "start" && action !== "stop") {
        sendJSON(res, 400, { success: false, error: "Action must be start or stop" });
        return true;
      }
      const transient = body.transient === true;
      if (!transient && action === "start" &&
          process.env.SUPERAGENT_DELEGATE_BRIDGE === "0") {
        sendJSON(res, 409, { success: false, error: "DELEGATE_DISABLED_BY_HOST_CONFIGURATION" });
        return true;
      }
      if (transient) {
        // Only the supervisor with the private inspection capability can
        // transfer ownership without changing the operator's saved preference.
        const { timingSafeEqual } = await import("node:crypto");
        const secret = process.env.SUPERAGENT_CORE_INSPECT_TOKEN || "";
        const provided = req.headers["x-superagent-internal-token"];
        const value = typeof provided === "string" ? provided : "";
        if (process.env.SUPERAGENT_CORE_WORKER !== "1" ||
            secret.length !== 64 || value.length !== secret.length ||
            !timingSafeEqual(Buffer.from(value), Buffer.from(secret))) {
          sendJSON(res, 403, { success: false, error: "DELEGATE_TRANSIENT_SUPERVISOR_ONLY" });
          return true;
        }
      }
      const { delegateBridge } = await import("./core/delegate/bridge.js");
      const { applyDelegateListenerAction } = await import("./core/delegate/delegateListenerLifecycle.js");
      await applyDelegateListenerAction(delegateBridge, action, {
        transient,
        recover: transient ? undefined : async () => {
          const { recoverDelegateListenerFromRetained } =
            await import("./core/delegate/delegateListenerRecovery.js");
          await recoverDelegateListenerFromRetained(() => delegateBridge.start());
        },
        stopStale: transient ? undefined : async () => {
          if (process.env.SUPERAGENT_CORE_WORKER !== "1") return;
          const { stopRetainedDelegateListener } =
            await import("./core/delegate/delegateListenerRecovery.js");
          await stopRetainedDelegateListener();
        },
      });
      const { readDelegateListenerPreference } = await import("./core/delegate/delegateListenerPreference.js");
      const status = delegateBridge.getStatus();
      const desiredEnabled = readDelegateListenerPreference();
      const { inspectDelegateListenerHealth } =
        await import("./core/delegate/delegateListenerHealth.js");
      const health = await inspectDelegateListenerHealth(status.running, desiredEnabled);
      if (!transient && !health.healthy) {
        sendJSON(res, 409, { success: false,
          error: health.portOwnerUnknown
            ? "DELEGATE_LISTENER_PORT_OCCUPIED_BY_UNKNOWN_OWNER"
            : "DELEGATE_LISTENER_STATE_UNVERIFIED",
          ...status, ...health });
        return true;
      }
      sendJSON(res, 200, { success: true,
        action: action === "start" ? "started" : "stopped",
        ...status, ...health });
    } catch (err: any) {
      sendJSON(res, 400, { success: false, error: err?.message || "Lifecycle action failed" });
    }
    return true;
  }


  // Authenticated Terminal & Background Process Management for desktop companion
  if (pathname === "/api/desktop/terminal/tasks") {
    res.setHeader("Cache-Control", "no-store");
    if (req.method !== "GET") {
      sendJSON(res, 405, { success: false, error: "GET required." });
      return true;
    }
    try {
      const { DesktopTerminalManager } = await import("./core/runtime/desktopTerminalManager.js");
      const runningOnly = parsedUrl.searchParams.get("runningOnly") === "true";
      const search = parsedUrl.searchParams.get("search") || undefined;
      const result = await DesktopTerminalManager.listTasks({ runningOnly, search });
      sendJSON(res, 200, { success: true, ...result });
    } catch (err: any) {
      sendJSON(res, 500, { success: false, error: err?.message || "Failed to list terminal tasks" });
    }
    return true;
  }

  if (pathname === "/api/desktop/terminal/kill") {
    res.setHeader("Cache-Control", "no-store");
    if (req.method !== "POST") {
      sendJSON(res, 405, { success: false, error: "POST required." });
      return true;
    }
    try {
      const raw = await readBody(req);
      const body = JSON.parse(raw || "{}");
      const taskId = String(body.taskId || "").trim();
      if (!taskId) {
        sendJSON(res, 400, { success: false, error: "taskId is required" });
        return true;
      }
      const { DesktopTerminalManager } = await import("./core/runtime/desktopTerminalManager.js");
      const result = DesktopTerminalManager.killTask(taskId);
      sendJSON(res, 200, { ...result });
    } catch (err: any) {
      sendJSON(res, 500, { success: false, error: err?.message || "Failed to kill terminal task" });
    }
    return true;
  }

  if (pathname === "/api/desktop/terminal/control") {
    res.setHeader("Cache-Control", "no-store");
    if (req.method !== "POST") {
      sendJSON(res, 405, { success: false, error: "POST required." });
      return true;
    }
    try {
      const body = JSON.parse((await readBody(req)) || "{}");
      const taskId = typeof body.taskId === "string" ? body.taskId.trim() : "";
      const action = body.action;
      if (!/^term-bg-[a-z0-9]{7}$/.test(taskId) ||
          !["start", "pause", "resume"].includes(action)) {
        sendJSON(res, 400, { success: false, error: "Valid Tray taskId and start/pause/resume action are required" });
        return true;
      }
      const { DesktopTerminalManager } = await import("./core/runtime/desktopTerminalManager.js");
      const result = action === "start"
        ? DesktopTerminalManager.startTask(taskId)
        : await DesktopTerminalManager.controlTask(taskId, action);
      sendJSON(res, 200, result);
    } catch (err: any) {
      sendJSON(res, 409, { success: false, error: err?.message || "Terminal control action failed" });
    }
    return true;
  }

  if (pathname === "/api/desktop/terminal/external") {
    res.setHeader("Cache-Control", "no-store");
    if (req.method !== "POST") {
      sendJSON(res, 405, { success: false, error: "POST required." });
      return true;
    }
    if (!isFullYoloMode()) {
      sendJSON(res, 403, { success: false, error: "External process control requires local Full YOLO mode." });
      return true;
    }
    try {
      const raw = await readBody(req);
      if (raw.length > 8192) throw new Error("External control request too large.");
      const body = JSON.parse(raw || "{}");
      const taskId = typeof body.taskId === "string" ? body.taskId : "";
      const action = body.action;
      if (!/^external-win-[1-9]\d{0,9}$/.test(taskId) ||
          !["configure", "plan-stop", "stop", "start"].includes(action) ||
          Object.keys(body).some((key) => !["taskId", "action", "operationId", "command", "cwd"].includes(key))) {
        sendJSON(res, 400, { success: false, error: "Invalid external process lifecycle request." });
        return true;
      }
      const { DesktopTerminalManager } = await import("./core/runtime/desktopTerminalManager.js");
      const result = await DesktopTerminalManager.externalTaskAction({
        taskId, action,
        command: typeof body.command === "string" ? body.command : undefined,
        cwd: typeof body.cwd === "string" ? body.cwd : undefined,
        operationId: typeof body.operationId === "string" ? body.operationId : undefined,
      });
      sendJSON(res, 200, result);
    } catch (err: any) {
      sendJSON(res, 409, { success: false, error: err?.message || "External process control failed." });
    }
    return true;
  }

  if (pathname === "/api/desktop/terminal/prune") {
    res.setHeader("Cache-Control", "no-store");
    if (req.method !== "POST") {
      sendJSON(res, 405, { success: false, error: "POST required." });
      return true;
    }
    try {
      const wsPath = resolveWorkspacePath(req);
      const { DesktopTerminalManager } = await import("./core/runtime/desktopTerminalManager.js");
      const result = DesktopTerminalManager.pruneStaleTasks(wsPath ?? undefined);
      sendJSON(res, 200, { ...result });
    } catch (err: any) {
      sendJSON(res, 500, { success: false, error: err?.message || "Failed to prune terminal tasks" });
    }
    return true;
  }

  if (pathname === "/api/desktop/terminal/launch") {
    res.setHeader("Cache-Control", "no-store");
    if (req.method !== "POST") {
      sendJSON(res, 405, { success: false, error: "POST required." });
      return true;
    }
    try {
      const raw = await readBody(req);
      const body = JSON.parse(raw || "{}");
      const wsPath = resolveWorkspacePath(req);
      const { DesktopTerminalManager } = await import("./core/runtime/desktopTerminalManager.js");
      const result = DesktopTerminalManager.launchTask({
        command: body.command,
        presetName: body.presetName,
        cwd: body.cwd || (wsPath ?? undefined),
      });
      sendJSON(res, 200, { ...result });
    } catch (err: any) {
      sendJSON(res, 400, { success: false, error: err?.message || "Failed to launch terminal task" });
    }
    return true;
  }

  if (pathname === "/api/desktop/terminal/logs") {
    res.setHeader("Cache-Control", "no-store");
    if (req.method !== "GET") {
      sendJSON(res, 405, { success: false, error: "GET required." });
      return true;
    }
    try {
      const taskId = parsedUrl.searchParams.get("taskId") || "";
      if (!taskId) {
        sendJSON(res, 400, { success: false, error: "taskId parameter is required" });
        return true;
      }
      const { DesktopTerminalManager } = await import("./core/runtime/desktopTerminalManager.js");
      const result = await DesktopTerminalManager.getLogs(taskId);
      sendJSON(res, 200, { success: true, ...result });
    } catch (err: any) {
      sendJSON(res, 500, { success: false, error: err?.message || "Failed to get terminal logs" });
    }
    return true;
  }

  if (pathname === "/api/desktop/terminal/presets") {
    res.setHeader("Cache-Control", "no-store");
    if (req.method !== "GET") {
      sendJSON(res, 405, { success: false, error: "GET required." });
      return true;
    }
    try {
      const wsPath = resolveWorkspacePath(req);
      const { DesktopTerminalManager } = await import("./core/runtime/desktopTerminalManager.js");
      const presets = DesktopTerminalManager.getPresets(wsPath ?? undefined);
      sendJSON(res, 200, { success: true, presets });
    } catch (err: any) {
      sendJSON(res, 500, { success: false, error: err?.message || "Failed to get presets" });
    }
    return true;
  }

  // Status
  if (pathname === "/api/status" && req.method === "GET") {
    const session = resolveSession(req);
    sendJSON(res, 200, {
      status: "online",
      version: getSuperAgentVersion(),
      workspace: resolveWorkspacePath(req),
      mode: session ? session.mode : "single",
      clientMode: session ? session.clientMode : serverDefaultClientMode,
      sessionId: session ? session.sessionId : null,
      agentActive: !!session,
      agentRunning: session ? session.agent.isAgentRunning() : false,
      // Last-known inference health only; absence never disconnects a valid
      // T-Line session or triggers automatic replay of a chat/action.
      senopatiInference: readSenopatiReadiness(),
      chatTurnMetrics: session ? getChatTurnMetrics(session.sessionId) : [],
      isCliSession: session ? session.isCliSession : false,
    });
    return true;
  }

  // Workspaces List
  if (pathname === "/api/workspaces" && req.method === "GET") {
    const workspaces = Array.from(activeSessions.values()).map(s => {
      const wsId = s.workspace ? getWorkspaceId(s.workspace) : "";
      const wsRecord = wsId ? getWorkspaceFromDb(wsId) : null;
      return {
        sessionId: s.sessionId,
        workspace: s.workspace,
        name: wsRecord?.name || (s.workspace ? path.basename(s.workspace) : undefined),
        mode: s.mode,
        clientMode: s.clientMode,
        isCliSession: s.isCliSession,
        agentRunning: s.agent.isAgentRunning(),
        lastActiveTime: s.lastActiveTime || Date.now()
      };
    });
    sendJSON(res, 200, { success: true, workspaces });
    return true;
  }

  // Durable Workspace Catalog List & Filter
  if (pathname === "/api/workspaces/catalog" && req.method === "GET") {
    const VALID_CLASSIFICATIONS = new Set<string>([
      "project",
      "nested-project",
      "worktree",
      "temporary",
      "test-fixture",
      "missing",
      "unsafe",
      "unknown",
    ]);
    const VALID_TYPES = new Set<string>(["local", "ssh", "chain"]);
    const VALID_SOURCES = new Set<string>(["registry", "history", "trusted", "active", "chain"]);

    // Strict boolean parser
    function parseStrictBool(paramName: string, val: string | null): boolean | undefined {
      if (val === null) return undefined;
      if (val === "true") return true;
      if (val === "false") return false;
      throw new Error(`Invalid boolean parameter '${paramName}'. Expected 'true' or 'false'.`);
    }

    let registered: boolean | undefined;
    let available: boolean | undefined;
    let trusted: boolean | undefined;
    let active: boolean | undefined;
    let importableOnly: boolean | undefined;

    try {
      registered = parseStrictBool("registered", parsedUrl.searchParams.get("registered"));
      available = parseStrictBool("available", parsedUrl.searchParams.get("available"));
      trusted = parseStrictBool("trusted", parsedUrl.searchParams.get("trusted"));
      active = parseStrictBool("active", parsedUrl.searchParams.get("active"));
      importableOnly = parseStrictBool("importableOnly", parsedUrl.searchParams.get("importableOnly"));
    } catch (err: any) {
      sendJSON(res, 400, { success: false, error: err.message });
      return true;
    }

    const classificationParam = parsedUrl.searchParams.get("classification");
    if (classificationParam !== null) {
      if (!VALID_CLASSIFICATIONS.has(classificationParam)) {
        sendJSON(res, 400, {
          success: false,
          error: `Invalid classification filter '${classificationParam}'.`,
        });
        return true;
      }
    }
    const classification = (classificationParam as WorkspaceClassification) || undefined;

    const typeParam = parsedUrl.searchParams.get("type");
    if (typeParam !== null) {
      if (!VALID_TYPES.has(typeParam)) {
        sendJSON(res, 400, {
          success: false,
          error: `Invalid type filter '${typeParam}'. Expected 'local', 'ssh', or 'chain'.`,
        });
        return true;
      }
    }
    const type = (typeParam as "local" | "ssh" | "chain") || undefined;

    const sourceParam = parsedUrl.searchParams.get("source");
    if (sourceParam !== null) {
      if (!VALID_SOURCES.has(sourceParam)) {
        sendJSON(res, 400, {
          success: false,
          error: `Invalid source filter '${sourceParam}'. Expected 'registry', 'history', 'trusted', 'active', or 'chain'.`,
        });
        return true;
      }
    }
    const source = (sourceParam as WorkspaceCatalogSource) || undefined;

    let limit: number | undefined;
    const limitParam = parsedUrl.searchParams.get("limit");
    if (limitParam !== null) {
      if (!/^\d+$/.test(limitParam)) {
        sendJSON(res, 400, {
          success: false,
          error: "Invalid limit parameter. Expected an integer between 1 and 200.",
        });
        return true;
      }
      const parsed = parseInt(limitParam, 10);
      if (parsed < 1 || parsed > 200) {
        sendJSON(res, 400, {
          success: false,
          error: "Invalid limit parameter. Expected an integer between 1 and 200.",
        });
        return true;
      }
      limit = parsed;
    }

    let offset: number | undefined;
    const offsetParam = parsedUrl.searchParams.get("offset");
    if (offsetParam !== null) {
      if (!/^\d+$/.test(offsetParam)) {
        sendJSON(res, 400, {
          success: false,
          error: "Invalid offset parameter. Expected an integer >= 0.",
        });
        return true;
      }
      offset = parseInt(offsetParam, 10);
    }

    const queryParam = parsedUrl.searchParams.get("query");
    if (queryParam !== null && queryParam.length > 500) {
      sendJSON(res, 400, {
        success: false,
        error: "Query parameter exceeds maximum length of 500 characters.",
      });
      return true;
    }
    const query = queryParam || undefined;

    const activeSessionSnapshots = Array.from(activeSessions.values()).map((s: any) => ({
      workspace: s.workspace,
      sessionId: s.sessionId,
      lastActiveTime: s.lastActiveTime || Date.now(),
    }));

    const catalogResult = queryWorkspaceCatalog(
      {
        classification,
        registered,
        available,
        trusted,
        active,
        type,
        source,
        importableOnly,
        query,
        limit,
        offset,
      },
      {
        activeSessions: activeSessionSnapshots,
      },
    );

    sendJSON(res, 200, {
      success: true,
      catalog: catalogResult.entries,
      total: catalogResult.total,
      limit: catalogResult.limit,
      offset: catalogResult.offset,
    });
    return true;
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // M6 T-Line Project Browser Operator Endpoints
  // ─────────────────────────────────────────────────────────────────────────────

  const PROJECT_BROWSER_FORBIDDEN_FIELDS = new Set([
    "root",
    "target",
    "token",
    "bearerToken",
    "credentialHash",
    "principalKey",
  ]);
  const hasForbiddenProjectBrowserField = (body: Record<string, unknown>): string | null => {
    for (const key of Object.keys(body)) {
      if (PROJECT_BROWSER_FORBIDDEN_FIELDS.has(key)) return key;
    }
    return null;
  };

  // GET /api/projects/browser - List catalog candidates with Discovered/Registered/Authorized/Unavailable state
  if (pathname === "/api/projects/browser" && req.method === "GET") {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");

    const VALID_FILTERS = new Set<string>(["all", "registered", "discovered", "active", "unavailable"]);
    const rawFilter = (parsedUrl.searchParams.get("filter") || "all").toLowerCase().trim();
    if (!VALID_FILTERS.has(rawFilter)) {
      sendJSON(res, 400, {
        success: false,
        error: `Invalid filter '${rawFilter}'. Valid filters: all, registered, discovered, active, unavailable.`,
      });
      return true;
    }
    const filter = rawFilter as "all" | "registered" | "discovered" | "active" | "unavailable";

    const rawQuery = parsedUrl.searchParams.get("query");
    if (rawQuery !== null && rawQuery.length > 500) {
      sendJSON(res, 400, {
        success: false,
        error: "Query parameter exceeds maximum length of 500 characters.",
      });
      return true;
    }
    const query = rawQuery ? rawQuery.trim() : "";

    const rawLimit = parsedUrl.searchParams.get("limit");
    let limit = 50;
    if (rawLimit !== null) {
      const parsed = Number(rawLimit);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 200) {
        sendJSON(res, 400, {
          success: false,
          error: "Invalid limit parameter. Expected an integer between 1 and 200.",
        });
        return true;
      }
      limit = parsed;
    }

    const rawOffset = parsedUrl.searchParams.get("offset");
    let offset = 0;
    if (rawOffset !== null) {
      const parsed = Number(rawOffset);
      if (!Number.isInteger(parsed) || parsed < 0) {
        sendJSON(res, 400, {
          success: false,
          error: "Invalid offset parameter. Expected a non-negative integer.",
        });
        return true;
      }
      offset = parsed;
    }

    const includeNoise = parsedUrl.searchParams.get("includeNoise") === "true";

    // MCP Identity resolution for project authorization mapping
    const availableIdentities = listSanitizedMcpIdentities();
    const requestedHandle = parsedUrl.searchParams.get("identityHandle")?.trim();
    let selectedIdentityHandle: string | null = null;
    let selectedIdentity = null;

    if (requestedHandle) {
      if (!/^idh_[a-f0-9]{16}$/.test(requestedHandle)) {
        sendJSON(res, 400, { success: false, error: "Invalid identityHandle format." });
        return true;
      }
      selectedIdentity = getMcpIdentityByHandle(requestedHandle);
      if (!selectedIdentity) {
        sendJSON(res, 400, { success: false, error: `Unknown or expired MCP identity handle: ${requestedHandle}` });
        return true;
      }
      selectedIdentityHandle = requestedHandle;
    } else {
      const recentHandle = getMostRecentMcpIdentityHandle();
      if (recentHandle) {
        selectedIdentityHandle = recentHandle;
        selectedIdentity = getMcpIdentityByHandle(recentHandle);
      }
    }

    const grantMap = new Map<string, ProjectAccessCapability[]>();
    if (selectedIdentity) {
      try {
        const grants = listProjectAccess(selectedIdentity);
        for (const g of grants) {
          grantMap.set(g.projectId, g.capabilities);
        }
      } catch {
        // Fail-safe: empty grants
      }
    }

    const activeSessionSnapshots = Array.from(activeSessions.values()).map((s: any) => ({
      workspace: s.workspace,
      sessionId: s.sessionId,
      lastActiveTime: s.lastActiveTime || Date.now(),
    }));

    const catalogResult = queryWorkspaceCatalog(
      { query: query || undefined },
      { activeSessions: activeSessionSnapshots },
    );

    let filtered = catalogResult.entries;

    // By default, exclude noise (worktrees, temp folders, test fixtures, unsafe paths)
    if (!includeNoise) {
      filtered = filtered.filter(
        (e) =>
          e.classification !== "worktree" &&
          e.classification !== "temporary" &&
          e.classification !== "test-fixture" &&
          e.classification !== "unsafe",
      );
    }

    // Apply primary filter
    if (filter === "registered") {
      filtered = filtered.filter((e) => e.registered);
    } else if (filter === "discovered") {
      filtered = filtered.filter((e) => !e.registered && e.available && e.importable);
    } else if (filter === "active") {
      filtered = filtered.filter((e) => e.active);
    } else if (filter === "unavailable") {
      filtered = filtered.filter((e) => !e.available || e.classification === "missing");
    }

    const total = filtered.length;
    const paged = filtered.slice(offset, offset + limit);

    const entries = paged.map((entry) => {
      const isRegistered = Boolean(entry.registered);
      const isUnavailable = Boolean(!entry.available || entry.classification === "missing");
      const isDiscovered = Boolean(!isRegistered && entry.available && entry.importable);

      let enabled: boolean | undefined = undefined;
      if (isRegistered && entry.registeredProjectId) {
        const proj = getProject(entry.registeredProjectId);
        enabled = proj ? proj.enabled : false;
      }

      const capabilities = (isRegistered && entry.registeredProjectId && grantMap.get(entry.registeredProjectId)) || [];
      const authorized = isRegistered && capabilities.length > 0;

      return {
        catalogId: entry.catalogId,
        name: entry.displayName,
        target: entry.canonicalTarget,
        type: entry.type,
        discovered: isDiscovered,
        registered: isRegistered,
        unavailable: isUnavailable,
        authorized,
        capabilities,
        registeredProjectId: entry.registeredProjectId,
        enabled,
        sources: entry.sources,
        active: entry.active,
        sessionCount: entry.sessionCount,
        requiresManualProfile: Boolean(entry.requiresManualProfile),
        rejectionReasons: entry.rejectionReasons,
        classification: entry.classification,
        lastUsedAt: entry.lastUsedAt,
      };
    });

    sendJSON(res, 200, {
      success: true,
      projects: entries,
      total,
      limit,
      offset,
      selectedIdentityHandle,
      identities: availableIdentities,
    });
    return true;
  }

  // POST /api/projects/browser/import - Import discovered project candidate into MCP registry
  if (pathname === "/api/projects/browser/import" && req.method === "POST") {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");

    if (!isFullYoloMode()) {
      sendJSON(res, 403, {
        success: false,
        error: "Importing a project candidate requires Full YOLO mode to be enabled locally.",
      });
      return true;
    }

    let body: any;
    try {
      const raw = await readBody(req);
      if (raw.length > 32768) throw new Error("Request body too large.");
      body = JSON.parse(raw);
    } catch (err: any) {
      sendJSON(res, 400, { success: false, error: err.message || "Invalid JSON body." });
      return true;
    }
    const forbiddenImportField = hasForbiddenProjectBrowserField(body || {});
    if (forbiddenImportField) {
      sendJSON(res, 400, {
        success: false,
        error: `Field '${forbiddenImportField}' is not accepted by the project browser operator API.`,
      });
      return true;
    }

    const catalogId = typeof body?.catalogId === "string" ? body.catalogId.trim() : "";
    if (!/^cat_[a-f0-9]{16}$/.test(catalogId)) {
      sendJSON(res, 400, { success: false, error: "A valid catalogId is required to import a project candidate." });
      return true;
    }

    const entry = getWorkspaceCatalogEntry(catalogId);
    if (!entry) {
      sendJSON(res, 404, { success: false, error: `Catalog entry not found: ${catalogId}` });
      return true;
    }
    if (entry.registered) {
      sendJSON(res, 409, { success: false, error: `Project is already registered with ID: ${entry.registeredProjectId}` });
      return true;
    }
    if (!entry.available) {
      sendJSON(res, 400, {
        success: false,
        error: `Cannot import unavailable workspace: ${entry.rejectionReasons.join("; ") || "Target not available"}`,
      });
      return true;
    }
    if (!entry.importable) {
      sendJSON(res, 400, {
        success: false,
        error: `Cannot import ${entry.classification}: ${entry.rejectionReasons.join("; ") || "Not importable"}`,
      });
      return true;
    }

    const customProjectId = typeof body.projectId === "string" && body.projectId.trim() ? body.projectId.trim() : undefined;
    if (customProjectId && !/^[a-z0-9](?:[a-z0-9-]{0,62})$/.test(customProjectId)) {
      sendJSON(res, 400, { success: false, error: "Invalid projectId format." });
      return true;
    }
    const customName = typeof body.name === "string" && body.name.trim() ? body.name.trim() : undefined;
    if (customName && customName.length > 120) {
      sendJSON(res, 400, { success: false, error: "Project name must be at most 120 characters." });
      return true;
    }

    try {
      const registered = registerProject({
        id: customProjectId,
        name: customName || entry.displayName,
        type: entry.type,
        root: entry.type === "local" ? entry.canonicalTarget : undefined,
        target: entry.type !== "local" ? entry.canonicalTarget : undefined,
        tags: ["catalog", "imported"],
      });

      sendJSON(res, 200, {
        success: true,
        project: registered,
        capabilitiesGranted: false,
        message: "Project successfully registered in MCP registry. Explicit capability grants remain required before MCP operations can be performed.",
      });
    } catch (err: any) {
      sendJSON(res, 400, { success: false, error: err.message || "Failed to register project." });
    }
    return true;
  }

  // POST /api/projects/browser/grant - Explicitly grant project capabilities to an MCP identity
  if (pathname === "/api/projects/browser/grant" && req.method === "POST") {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");


    let body: any;
    try {
      const raw = await readBody(req);
      if (raw.length > 32768) throw new Error("Request body too large.");
      body = JSON.parse(raw);
    } catch (err: any) {
      sendJSON(res, 400, { success: false, error: err.message || "Invalid JSON body." });
      return true;
    }
    const forbiddenGrantField = hasForbiddenProjectBrowserField(body || {});
    if (forbiddenGrantField) {
      sendJSON(res, 400, {
        success: false,
        error: `Field '${forbiddenGrantField}' is not accepted by the project browser operator API.`,
      });
      return true;
    }

    const projectId = typeof body?.projectId === "string" ? body.projectId.trim() : "";
    const identityHandle = typeof body?.identityHandle === "string" ? body.identityHandle.trim() : "";
    const capabilities = Array.isArray(body?.capabilities) ? body.capabilities : null;

    if (!/^[a-z0-9](?:[a-z0-9-]{0,62})$/.test(projectId)) {
      sendJSON(res, 400, { success: false, error: "A valid projectId is required." });
      return true;
    }
    if (!/^idh_[a-f0-9]{16}$/.test(identityHandle)) {
      sendJSON(res, 400, { success: false, error: "A valid identityHandle is required." });
      return true;
    }
    if (
      !capabilities ||
      capabilities.length === 0 ||
      capabilities.length > PROJECT_ACCESS_CAPABILITIES.length ||
      capabilities.some(
        (capability: unknown) =>
          typeof capability !== "string" ||
          !(PROJECT_ACCESS_CAPABILITIES as readonly string[]).includes(capability),
      )
    ) {
      sendJSON(res, 400, {
        success: false,
        error: `capabilities must contain one or more of: ${PROJECT_ACCESS_CAPABILITIES.join(", ")}.`,
      });
      return true;
    }

    const identity = getMcpIdentityByHandle(identityHandle);
    if (!identity) {
      sendJSON(res, 400, { success: false, error: `Unknown or expired MCP identity handle: ${identityHandle}` });
      return true;
    }

    const project = getProject(projectId);
    if (!project) {
      sendJSON(res, 404, { success: false, error: `Project not found: ${projectId}` });
      return true;
    }
    if (!project.enabled) {
      sendJSON(res, 400, { success: false, error: `Project is disabled: ${projectId}` });
      return true;
    }

    try {
      // Use the same auditable broker as the Security Approval Manager.
      const { grantProjectAccessToIdentity } = await import("./core/project/projectAccessRequestStore.js");
      const approved = grantProjectAccessToIdentity(identity, projectId, capabilities as ProjectAccessCapability[]);
      sendJSON(res, 200, {
        success: true,
        grant: { projectId: approved.projectId, capabilities: approved.capabilities },
        requestId: approved.requestId,
      });
    } catch (err: any) {
      sendJSON(res, 400, { success: false, error: err.message || "Failed to grant project access." });
    }
    return true;
  }

  // POST /api/projects/browser/revoke - Explicitly revoke project access for an MCP identity
  if (pathname === "/api/projects/browser/revoke" && req.method === "POST") {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");


    let body: any;
    try {
      const raw = await readBody(req);
      if (raw.length > 32768) throw new Error("Request body too large.");
      body = JSON.parse(raw);
    } catch (err: any) {
      sendJSON(res, 400, { success: false, error: err.message || "Invalid JSON body." });
      return true;
    }
    const forbiddenRevokeField = hasForbiddenProjectBrowserField(body || {});
    if (forbiddenRevokeField) {
      sendJSON(res, 400, {
        success: false,
        error: `Field '${forbiddenRevokeField}' is not accepted by the project browser operator API.`,
      });
      return true;
    }

    const projectId = typeof body?.projectId === "string" ? body.projectId.trim() : "";
    const identityHandle = typeof body?.identityHandle === "string" ? body.identityHandle.trim() : "";

    if (!/^[a-z0-9](?:[a-z0-9-]{0,62})$/.test(projectId)) {
      sendJSON(res, 400, { success: false, error: "A valid projectId is required." });
      return true;
    }
    if (!/^idh_[a-f0-9]{16}$/.test(identityHandle)) {
      sendJSON(res, 400, { success: false, error: "A valid identityHandle is required." });
      return true;
    }

    if (!getProject(projectId)) {
      sendJSON(res, 404, { success: false, error: `Project not found: ${projectId}` });
      return true;
    }
    const identity = getMcpIdentityByHandle(identityHandle);
    if (!identity) {
      sendJSON(res, 400, { success: false, error: `Unknown or expired MCP identity handle: ${identityHandle}` });
      return true;
    }

    try {
      const revoked = revokeProjectAccess(identity, projectId);
      sendJSON(res, 200, { success: true, projectId, revoked });
    } catch (err: any) {
      sendJSON(res, 400, { success: false, error: err.message || "Failed to revoke project access." });
    }
    return true;
  }

  // POST /api/projects/browser/disable - Disable or re-enable project; disabling revokes all grants
  if (pathname === "/api/projects/browser/disable" && req.method === "POST") {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");

    if (!isFullYoloMode()) {
      sendJSON(res, 403, {
        success: false,
        error: "Modifying project state requires Full YOLO mode to be enabled locally.",
      });
      return true;
    }

    let body: any;
    try {
      const raw = await readBody(req);
      if (raw.length > 32768) throw new Error("Request body too large.");
      body = JSON.parse(raw);
    } catch (err: any) {
      sendJSON(res, 400, { success: false, error: err.message || "Invalid JSON body." });
      return true;
    }
    const forbiddenDisableField = hasForbiddenProjectBrowserField(body || {});
    if (forbiddenDisableField) {
      sendJSON(res, 400, {
        success: false,
        error: `Field '${forbiddenDisableField}' is not accepted by the project browser operator API.`,
      });
      return true;
    }

    const projectId = typeof body?.projectId === "string" ? body.projectId.trim() : "";
    if (!/^[a-z0-9](?:[a-z0-9-]{0,62})$/.test(projectId)) {
      sendJSON(res, 400, { success: false, error: "A valid projectId is required." });
      return true;
    }
    if (typeof body?.enabled !== "boolean") {
      sendJSON(res, 400, { success: false, error: "enabled (boolean) is required." });
      return true;
    }
    const enabled = body.enabled;

    const project = getProject(projectId);
    if (!project) {
      sendJSON(res, 404, { success: false, error: `Project not found: ${projectId}` });
      return true;
    }

    const revokedGrantsCount = !enabled ? revokeAllProjectAccess(projectId) : 0;
    const updated = updateProject(projectId, { enabled });
    if (!enabled) {
      await standaloneSshProjectProvider.closeProject(projectId);
    }

    sendJSON(res, 200, {
      success: true,
      project: updated,
      allGrantsRevoked: !enabled,
      revokedGrantsCount,
    });
    return true;
  }

  // DELETE /api/projects/browser/:projectId - Remove project from registry, revoke all grants, close SSH
  if (pathname.startsWith("/api/projects/browser/") && req.method === "DELETE") {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");

    if (!isFullYoloMode()) {
      sendJSON(res, 403, {
        success: false,
        error: "Removing a registered project requires Full YOLO mode to be enabled locally.",
      });
      return true;
    }

    let projectId = "";
    try {
      projectId = decodeURIComponent(pathname.replace("/api/projects/browser/", "").trim());
    } catch {
      sendJSON(res, 400, { success: false, error: "Invalid projectId encoding." });
      return true;
    }
    if (!/^[a-z0-9](?:[a-z0-9-]{0,62})$/.test(projectId)) {
      sendJSON(res, 400, { success: false, error: "A valid projectId is required." });
      return true;
    }

    const project = getProject(projectId);
    if (!project) {
      sendJSON(res, 404, { success: false, error: `Project not found: ${projectId}` });
      return true;
    }

    await standaloneSshProjectProvider.closeProject(projectId);
    const revokedGrants = revokeAllProjectAccess(projectId);
    const removed = removeProject(projectId);
    if (!removed) {
      sendJSON(res, 404, { success: false, error: `Project not found: ${projectId}` });
      return true;
    }
    sendJSON(res, 200, {
      success: true,
      removed: projectId,
      filesDeleted: false,
      revokedGrants,
    });
    return true;
  }

  // Local, authenticated native desktop registration. This is a short-lived
  // directory entry, NOT a CDP owner claim or token issuance.
  if (pathname === "/api/browser/managed/register") {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    if (req.method !== "POST") {
      sendJSON(res, 405, { success: false, error: "POST required." });
      return true;
    }
    const remote = req.socket.remoteAddress;
    if (remote !== "127.0.0.1" && remote !== "::1" && remote !== "::ffff:127.0.0.1") {
      sendJSON(res, 403, { success: false, error: "Local desktop registration only." });
      return true;
    }
    let registration: unknown;
    try {
      const raw = await readBody(req);
      if (raw.length > 1200) throw new Error("Request too large.");
      const { registerManagedBrowser } = await import("./core/tools/managedBrowserRegistry.js");
      registration = await registerManagedBrowser(JSON.parse(raw));
    } catch {
      sendJSON(res, 400, { success: false, error: "Invalid or unavailable managed browser registration." });
      return true;
    }
    sendJSON(res, 200, { success: true, registration });
    return true;
  }

  // Native desktop-only control handoff, protected by the existing Core bearer
  // authentication and loopback binding. The Rust caller proves live ownership.
  if (pathname === "/api/browser/managed/control") {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    if (req.method !== "POST") {
      sendJSON(res, 405, { success: false, error: "POST required." });
      return true;
    }
    const remote = req.socket.remoteAddress;
    if (remote !== "127.0.0.1" && remote !== "::1" && remote !== "::ffff:127.0.0.1") {
      sendJSON(res, 403, { success: false, error: "Local desktop control only." });
      return true;
    }
    try {
      const raw = await readBody(req);
      if (raw.length > 1200) throw new Error("Oversized control request.");
      const { setManagedBrowserControl } = await import("./core/tools/managedBrowserControl.js");
      const state = await setManagedBrowserControl(JSON.parse(raw));
      sendJSON(res, 200, { success: true, ...state });
    } catch {
      sendJSON(res, 409, { success: false, error: "Browser control handoff failed: live identity or registration unavailable." });
    }
    return true;
  }

  // Read-only CDP session projection for authenticated local desktop clients.
  // Returns claim metadata only: no tokens, cookies, or page content.
  if (pathname === "/api/browser/sessions") {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    if (req.method !== "GET") {
      sendJSON(res, 405, { ok: false, error: "GET required." });
      return true;
    }
    const { isLoopbackRemote, projectCdpSessions } = await import("./core/browserSessionProjection.js");
    if (!isLoopbackRemote(req.socket.remoteAddress)) {
      sendJSON(res, 403, { ok: false, error: "Local desktop clients only." });
      return true;
    }
    try {
      const { listCdpSessions } = await import("./core/tools/chromeCdpSessionManager.js");
      sendJSON(res, 200, projectCdpSessions(await listCdpSessions()));
    } catch {
      sendJSON(res, 500, { ok: false, error: "CDP session metadata unavailable." });
    }
    return true;
  }

  // Explicitly scoped browser sharing API for authenticated T-Line clients.
  // No arbitrary CDP action execution through this endpoint.
    // Secure Human Takeover API & UI (Milestone M3)
  if (pathname.startsWith("/api/browser/takeover/")) {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");

    // Serve local installed noVNC ESM modules, never arbitrary filesystem paths.
    // The HTTP listener remains loopback only and the parent auth gate limits
    // this bootstrap to local Host+socket. Remote proxying is disabled.
    if (pathname.startsWith("/api/browser/takeover/vendor/")) {
      if (req.method !== "GET") { sendJSON(res, 405, { error: "GET required." }); return true; }
      const relative = pathname.slice("/api/browser/takeover/vendor/".length);
      if (!/^[a-zA-Z0-9_./-]+$/.test(relative) || relative.includes("..") ||
          !(relative.startsWith("core/") || relative.startsWith("vendor/")) || !relative.endsWith(".js")) {
        sendJSON(res, 403, { error: "Invalid noVNC module path." }); return true;
      }
      try {
        const fsp = await import("node:fs/promises");
        const pathLib = await import("node:path");
        const fileUrl = await import("node:url");
        const root = process.env.SUPERAGENT_NOVNC_ASSETS_DIR ||
          pathLib.dirname(pathLib.dirname(fileUrl.fileURLToPath(import.meta.resolve("@novnc/novnc"))));
        const filePath = pathLib.resolve(root, relative);
        if (!filePath.startsWith(pathLib.resolve(root) + pathLib.sep)) {
          sendJSON(res, 403, { error: "Forbidden asset." }); return true;
        }
        const content = await fsp.readFile(filePath);
        res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8",
          "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
        res.end(content);
      } catch {
        sendJSON(res, 404, { error: "noVNC modules not installed. Install the distro novnc package." });
      }
      return true;
    }

    // UI Landing Page
    if (pathname === "/api/browser/takeover/ui") {
      if (req.method !== "GET") {
        sendJSON(res, 405, { success: false, error: "GET required." });
        return true;
      }
      const sessionId = parsedUrl.searchParams.get("sessionId") || "";
      const token = parsedUrl.searchParams.get("token") || "";
      if (!sessionId || !/^[a-f0-9-]{36}$/.test(sessionId)) {
        res.writeHead(400, { "Content-Type": "text/plain" });
        res.end("Invalid or missing sessionId.");
        return true;
      }
      try {
        const { loadTakeoverSession, renderTakeoverHtml } = await import("./core/browserTakeover/index.js");
        const session = await loadTakeoverSession(sessionId);
        if (!session) {
          res.writeHead(404, { "Content-Type": "text/plain" });
          res.end("Takeover session not found.");
          return true;
        }
        const { getTakeoverSessionManager } = await import("./core/browserTakeover/index.js");
        const allowed = await getTakeoverSessionManager().verifyInvitation(sessionId, token);
        if (!allowed) {
          res.writeHead(403, { "Content-Type": "text/plain", "Cache-Control": "no-store" });
          res.end("Invalid or expired takeover invitation.");
          return true;
        }
        const html = renderTakeoverHtml(session, token);
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(html);
      } catch (err: any) {
        res.writeHead(500, { "Content-Type": "text/plain" });
        res.end(`Internal Error: ${err.message || String(err)}`);
      }
      return true;
    }

    // Operator-only authenticated retrieval, never included in agent outputs.
    // The global Core bearer auth gate is mandatory for this route; local
    // sockets alone do not grant permission to read invitation secrets.
    if (pathname === "/api/browser/takeover/pending") {
      if (req.method !== "GET") {
        sendJSON(res, 405, { success: false, error: "GET required." }); return true;
      }
      const local = ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress || "");
      if (!local || !/^(?:localhost|127\.0\.0\.1)(?::\d+)?$/i.test(String(req.headers.host || ""))) {
        sendJSON(res, 403, { success: false, error: "Local operator only." }); return true;
      }
      const { getTakeoverSessionManager } = await import("./core/browserTakeover/index.js");
      const invitations = await getTakeoverSessionManager().listPendingInvitations();
      sendJSON(res, 200, { success: true, invitations });
      return true;
    }

    // Request new takeover session
    if (pathname === "/api/browser/takeover/request") {
      if (req.method !== "POST") {
        sendJSON(res, 405, { success: false, error: "POST required." });
        return true;
      }
      try {
        const raw = await readBody(req);
        if (raw.length > 2048) throw new Error("Request too large.");
        const body = JSON.parse(raw);
        const { getTakeoverSessionManager } = await import("./core/browserTakeover/index.js");
        const manager = getTakeoverSessionManager();
        const invitation = await manager.requestTakeover(body);
        sendJSON(res, 200, { success: true, ...invitation });
      } catch (err: any) {
        sendJSON(res, 400, { success: false, error: err.message || "Failed to create takeover session." });
      }
      return true;
    }

    // Inspect session public status
    if (pathname === "/api/browser/takeover/session") {
      if (req.method !== "GET") {
        sendJSON(res, 405, { success: false, error: "GET required." });
        return true;
      }
      const sessionId = parsedUrl.searchParams.get("sessionId") || "";
      if (!sessionId || !/^[a-f0-9-]{36}$/.test(sessionId)) {
        sendJSON(res, 400, { success: false, error: "Valid sessionId required." });
        return true;
      }
      try {
        const { loadTakeoverSession, sanitizePublicSession } = await import("./core/browserTakeover/index.js");
        const session = await loadTakeoverSession(sessionId);
        if (!session) {
          sendJSON(res, 404, { success: false, error: "Session not found." });
          return true;
        }
        sendJSON(res, 200, { success: true, session: sanitizePublicSession(session) });
      } catch (err: any) {
        sendJSON(res, 500, { success: false, error: err.message || "Failed to load session." });
      }
      return true;
    }

    // Redeem one-time invitation nonce
    if (pathname === "/api/browser/takeover/redeem") {
      if (req.method !== "POST") {
        sendJSON(res, 405, { success: false, error: "POST required." });
        return true;
      }
      try {
        const raw = await readBody(req);
        if (raw.length > 1024) throw new Error("Request too large.");
        const body = JSON.parse(raw);
        const { getTakeoverSessionManager, sanitizePublicSession } = await import("./core/browserTakeover/index.js");
        const manager = getTakeoverSessionManager();
        const { session, authorized, operatorToken, vncPassword } = await manager.redeemInvitation(body);
        sendJSON(res, 200, { success: true, authorized, operatorToken, vncPassword, session: sanitizePublicSession(session) });
      } catch (err: any) {
        sendJSON(res, 400, { success: false, error: err.message || "Failed to redeem invitation." });
      }
      return true;
    }

    // Return to agent & verify
    if (pathname === "/api/browser/takeover/return") {
      if (req.method !== "POST") {
        sendJSON(res, 405, { success: false, error: "POST required." });
        return true;
      }
      try {
        const raw = await readBody(req);
        if (raw.length > 2048) throw new Error("Request too large.");
        const body = JSON.parse(raw);
        const { getTakeoverSessionManager } = await import("./core/browserTakeover/index.js");
        const manager = getTakeoverSessionManager();
        await manager.requestReturn(body);
        const result = await manager.verifyAndResume(body.sessionId);
        sendJSON(res, 200, { success: result.resumed, ...result });
      } catch (err: any) {
        sendJSON(res, 400, { success: false, error: err.message || "Failed to return control to agent." });
      }
      return true;
    }

    // Local Core-bearer + redeemed operator token required. Only clears a
    // provably dead verification mutex, never the human hold or target lease.
    if (pathname === "/api/browser/takeover/reconcile-verifier") {
      if (req.method !== "POST") {
        sendJSON(res, 405, { success: false, error: "POST required." }); return true;
      }
      const local = ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress || "");
      if (!local || !/^(?:localhost|127\.0\.0\.1)(?::\d+)?$/i.test(String(req.headers.host || ""))) {
        sendJSON(res, 403, { success: false, error: "Local authorized operator only." }); return true;
      }
      try {
        const raw = await readBody(req);
        if (raw.length > 1024) throw new Error("Request too large.");
        const body = JSON.parse(raw);
        const { getTakeoverSessionManager } = await import("./core/browserTakeover/index.js");
        const result = await getTakeoverSessionManager().reconcileInterruptedVerification(body);
        sendJSON(res, 200, { success: true, ...result });
      } catch (err: any) {
        sendJSON(res, 409, { success: false, error: err.message || "Verification reconciliation denied." });
      }
      return true;
    }

    // Cancel takeover
    if (pathname === "/api/browser/takeover/cancel") {
      if (req.method !== "POST") {
        sendJSON(res, 405, { success: false, error: "POST required." });
        return true;
      }
      try {
        const raw = await readBody(req);
        if (raw.length > 1024) throw new Error("Request too large.");
        const body = JSON.parse(raw);
        const { getTakeoverSessionManager, sanitizePublicSession } = await import("./core/browserTakeover/index.js");
        const manager = getTakeoverSessionManager();
        const session = await manager.cancelTakeover(body);
        sendJSON(res, 200, { success: true, session: sanitizePublicSession(session) });
      } catch (err: any) {
        sendJSON(res, 400, { success: false, error: err.message || "Failed to cancel takeover." });
      }
      return true;
    }

    sendJSON(res, 404, { success: false, error: "Unknown takeover route." });
    return true;
  }

  if (pathname === "/api/browser/shared-control") {
    if (req.method !== "POST") {
      sendJSON(res, 405, { error: "POST required." });
      return true;
    }
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    let body: Record<string, unknown>;
    try {
      const raw = await readBody(req);
      if (raw.length > 2500) throw new Error("Request too large.");
      body = JSON.parse(raw);
      if (!body || Array.isArray(body) || typeof body !== "object") throw new Error("Invalid body.");
    } catch {
      sendJSON(res, 400, { error: "Invalid browser sharing request." });
      return true;
    }
    try {
      const {
        setCdpSharing, inviteCdpAgent, revokeCdpAgent, handoverCdpTarget, getCdpParticipation,
      } = await import("./core/tools/chromeCdpSessionManager.js");
      const action = String(body.action || "");
      const port = Number(body.port || 9222);
      const targetId = String(body.targetId || "");
      const agentId = String(body.agentId || "");
      const token = String(body.sessionToken || "");
      const memberId = String(body.memberId || "");
      // Never echo the owner's token, including when invalid.
      if (!token || token.length > 160) throw new Error("Owner capability required.");
      let result: unknown;
      switch (action) {
        case "share": result = await setCdpSharing(port, targetId, agentId, token, true); break;
        case "stop": result = await setCdpSharing(port, targetId, agentId, token, false); break;
        case "invite":
          result = await inviteCdpAgent(port, targetId, agentId, token, memberId,
            String(body.role || "") as "observer" | "contributor");
          break;
        case "revoke": result = await revokeCdpAgent(port, targetId, agentId, token, memberId); break;
        case "handover": result = await handoverCdpTarget(port, targetId, agentId, token, memberId); break;
        case "participants": result = await getCdpParticipation(port, targetId, agentId, token); break;
        default: sendJSON(res, 400, { error: "Unknown browser sharing action." }); return true;
      }
      sendJSON(res, 200, { success: true, result });
    } catch (e: any) {
      const message = e instanceof Error ? e.message : "Browser sharing request denied.";
      sendJSON(res, 403, { success: false, error: message.slice(0, 250) });
    }
    return true;
  }

  // Get chat history
  if (pathname === "/api/history" && req.method === "GET") {
    let targetSessionId = parsedUrl.searchParams.get("sessionId") || parsedUrl.searchParams.get("id");
    const limitParam = parsedUrl.searchParams.get("limit");
    const offsetParam = parsedUrl.searchParams.get("offset");
    const limit = limitParam ? parseInt(limitParam, 10) : undefined;
    const offset = offsetParam ? parseInt(offsetParam, 10) : 0;

    if (!targetSessionId) {
      const activeSession = resolveSession(req);
      if (activeSession) {
        targetSessionId = activeSession.sessionId;
      }
    }

    logE2E("SUPERAGENT-SERVER", `GET /api/history`, { targetSessionId, limit, offset });
    if (targetSessionId) {
      // First check SQLite database persistent storage for complete history
      const dbResult = loadSessionFromDb(targetSessionId);
      const requestedWorkspace = resolveWorkspacePath(req);
      if (dbResult.session?.workingDirectory && requestedWorkspace &&
          !sameChatWorkspace(dbResult.session.workingDirectory, requestedWorkspace)) {
        sendJSON(res, 403, { error: "Chat history belongs to a different workspace." });
        return true;
      }
      logE2E("SUPERAGENT-SERVER", `GET /api/history dbResult`, { targetSessionId, found: !!dbResult?.session, count: dbResult?.messages?.length });
      if (dbResult && dbResult.session && dbResult.messages.length > 0) {
        const formattedMsgs = dbResult.messages.map((m) => {
          // Historical rows may hold JSON arrays or literal markdown
          // such as "[RMemory] ...". Preserve original text.
          const content = parseStoredHistoryContent(m.content);

          let toolCalls = undefined;
          if (m.toolCalls) {
            try { toolCalls = JSON.parse(m.toolCalls); } catch (e) { console.debug("[serverRoutes] toolCalls JSON.parse failed:", (e as Error)?.message); }
          }
          let toolResults = undefined;
          if (m.toolResults) {
            try { toolResults = JSON.parse(m.toolResults); } catch (e) { console.debug("[serverRoutes] toolResults JSON.parse failed:", (e as Error)?.message); }
          }
          return attachVisualBlocks({
            role: m.role,
            content,
            toolCalls,
            toolResults,
            turnId: (m as { turnId?: string }).turnId,
            timestamp: m.timestamp
          });
        });

        // Check if in-memory session has newer unpersisted messages
        const session = resolveSession(req, targetSessionId);
        let finalMsgs: Array<Record<string, unknown>> = formattedMsgs;
        if (session && session.sessionId === targetSessionId) {
          const memMsgs = session.agent.getConversationMessages();
          if (memMsgs && memMsgs.length > formattedMsgs.length) {
            finalMsgs = (memMsgs as Array<Record<string, unknown>>).map(attachVisualBlocks);
          }
        }

        const totalCount = finalMsgs.length;
        const paginatedMsgs = limit !== undefined ? finalMsgs.slice(offset, offset + limit) : finalMsgs.slice(offset);
        const hasMore = limit !== undefined ? offset + limit < totalCount : false;
        sendJSON(res, 200, { success: true, messages: paginatedMsgs, totalCount, hasMore });
        return true;
      }

      // Fallback to active in-memory session if DB entry is empty
      const session = resolveSession(req, targetSessionId);
      if (session && session.sessionId === targetSessionId) {
        const msgs = session.agent.getConversationMessages();
        if (msgs && msgs.length > 0) {
          const withBlocks = (msgs as Array<{ role?: string; content?: unknown }>).map(attachVisualBlocks);
          const totalCount = withBlocks.length;
          const paginatedMsgs = limit !== undefined ? withBlocks.slice(offset, offset + limit) : withBlocks.slice(offset);
          const hasMore = limit !== undefined ? offset + limit < totalCount : false;
          sendJSON(res, 200, { success: true, messages: paginatedMsgs, totalCount, hasMore });
          return true;
        }
      }
    }
    sendJSON(res, 200, { success: true, messages: [], totalCount: 0, hasMore: false });
    return true;
  }

  // Get list of previous history sessions
  if (pathname === "/api/history/sessions" && req.method === "GET") {
    const workspacePath = resolveWorkspacePath(req) || lastActiveWorkspace || parsedUrl.searchParams.get("workspace") || undefined;
    const queryMode = parsedUrl.searchParams.get("mode") || "all";
    const crossSession = resolveClientMode(req) !== "chrome-extension" &&
      parsedUrl.searchParams.get("crossSession") === "true";
    const limitParam = parsedUrl.searchParams.get("limit");
    const offsetParam = parsedUrl.searchParams.get("offset");
    const limit = limitParam ? parseInt(limitParam, 10) : undefined;
    const offset = offsetParam ? parseInt(offsetParam, 10) : 0;

    const { sessions, totalCount, hasMore } = listHistorySessionsPaginated({
      crossSession,
      workspaceDir: workspacePath,
      limit,
      offset,
      modeFilter: queryMode === "single" ? "single" : "all"
    });

    sendJSON(res, 200, { success: true, sessions, totalCount, hasMore });
    return true;
  }

  // Search history messages via FTS5 / LIKE search
  if (pathname === "/api/history/search" && req.method === "GET") {
    const query = parsedUrl.searchParams.get("q") || parsedUrl.searchParams.get("query") || "";
    const workspacePath = resolveWorkspacePath(req) || lastActiveWorkspace || parsedUrl.searchParams.get("workspace") || undefined;
    const limitParam = parsedUrl.searchParams.get("limit");
    const limit = limitParam ? parseInt(limitParam, 10) : 50;

    if (!query.trim()) {
      sendJSON(res, 200, { success: true, results: [] });
      return true;
    }

    try {
      const { searchMessagesInDb } = await import("./core/storage/historyDb.js");
      const rawResults = searchMessagesInDb(query.trim(), limit * 3);

      let filteredResults = rawResults;
      if (workspacePath) {
        const { loadSessionFromDb } = await import("./core/storage/historyDb.js");
        const { normalizeAndCheckSubpath } = await import("./core/config/history.js");
        filteredResults = rawResults.filter((r) => {
          const loaded = loadSessionFromDb(r.sessionId);
          const sessDir = loaded.session?.workingDirectory;
          return sessDir ? normalizeAndCheckSubpath(sessDir, workspacePath) : false;
        });
      }

      const results = filteredResults.slice(0, limit);
      sendJSON(res, 200, { success: true, results });
    } catch (err: any) {
      sendJSON(res, 500, { error: err.message });
    }
    return true;
  }

  // Delete a history session by ID
  if (pathname.startsWith("/api/history/session/") && req.method === "DELETE") {
    const sessionId = decodeURIComponent(pathname.replace("/api/history/session/", ""));
    if (!sessionId) {
      sendJSON(res, 400, { error: "Missing session ID" });
      return true;
    }
    try {
      const requestedWorkspace = resolveWorkspacePath(req);
      const stored = loadSessionFromDb(sessionId).session;
      if (stored?.workingDirectory && requestedWorkspace &&
          !sameChatWorkspace(stored.workingDirectory, requestedWorkspace)) {
        sendJSON(res, 403, { error: "Cannot delete a chat from another workspace." });
        return true;
      }
      const foreignActive = [...activeSessions.values()].some((session: any) =>
        session.sessionId === sessionId && requestedWorkspace &&
        !sameChatWorkspace(session.workspace, requestedWorkspace));
      if (foreignActive) {
        sendJSON(res, 403, { error: "Cannot delete a chat from another workspace." });
        return true;
      }
      const { deleteSessionFromDb, clearHistoryCache } = await import("./core/config.js");
      deleteSessionFromDb(sessionId);
      deleteChatSessionTurnData(sessionId);
      clearHistoryCache();

      for (const [key, session] of activeSessions.entries()) {
        if (session.sessionId === sessionId) {
          stopSessionTurnWorker(session);
          if (session.agent.isAgentRunning()) session.agent.abort();
          activeSessions.delete(key);
        }
      }

      broadcastEvent({ type: "superagent-sessions-changed", action: "delete", sessionId });
      sendJSON(res, 200, { success: true });
    } catch (err: any) {
      sendJSON(res, 500, { error: err.message });
    }
    return true;
  }

  // Save or update session metadata (title, messages) in SQLite DB
  if (pathname === "/api/history/session" && req.method === "POST") {
    try {
      const bodyStr = await readBody(req);
      const body = JSON.parse(bodyStr || "{}");
      const { session, messages } = body;
      if (!session || !session.id) {
        sendJSON(res, 400, { error: "Session metadata with id is required" });
        return true;
      }
      const workspacePath = resolveWorkspacePath(req) || lastActiveWorkspace;
      const sessionId = session.id;
      
      const { saveSessionToDb, loadSessionFromDb, clearHistoryCache } = await import("./core/config.js");
      
      const existing = loadSessionFromDb(sessionId);
      if (existing.session?.workingDirectory &&
          !sameChatWorkspace(existing.session.workingDirectory, workspacePath)) {
        sendJSON(res, 403, { error: "Cannot overwrite another workspace's chat." });
        return true;
      }
      const filePath = existing.session?.filePath || session.filePath || "";

      let title = session.title || session.displayName || "New Chat";
      if ((!title || title === "New Chat") && existing.session?.displayName && existing.session.displayName !== "New Chat") {
        title = existing.session.displayName;
      }
      
      const msgsToSave = Array.isArray(messages) && messages.length > 0 ? messages.map((m: any, idx: number) => {
        let role = m.role || "user";
        let reasoning = m.reasoning || m.thought;
        let content = typeof m.text === "string" ? m.text : (typeof m.content === "string" ? m.content : JSON.stringify(m.content || m.text || ""));

        if (role === "thought") {
          role = "assistant";
          if (!reasoning) reasoning = content;
        } else if (role === "tool") {
          role = "assistant";
        }

        return {
          sessionId,
          role,
          content,
          toolCalls: m.toolCalls ? JSON.stringify(m.toolCalls) : undefined,
          toolResults: m.toolResults ? JSON.stringify(m.toolResults) : undefined,
          reasoning,
          timestamp: m.timestamp || Date.now(),
          sequenceOrder: idx
        };
      }) : (existing.messages || []);

      const userMsgs = msgsToSave.filter((m: any) => m.role === "user" && m.content);
      const firstUserContent = userMsgs[0]?.content || null;
      const lastUserContent = userMsgs[userMsgs.length - 1]?.content || null;

      saveSessionToDb(
        {
          id: sessionId,
          filePath,
          displayName: title,
          messageCount: msgsToSave.length,
          lastModified: session.updatedAt || Date.now(),
          preview: title,
          workingDirectory: workspacePath,
          firstChat: firstUserContent || title,
          lastChat: lastUserContent || title,
          // A metadata save must not erase preset/token state the caller did not
          // send; the upsert writes these columns unconditionally.
          activePreset: session.activePreset ?? existing.session?.activePreset,
          extraData: session.extraData ?? existing.session?.extraData
        },
        msgsToSave
      );

      clearHistoryCache();
      broadcastEvent({
        type: "superagent-sessions-changed",
        action: existing.session ? "update" : "create",
        sessionId,
        title,
        workspace: workspacePath
      });
      sendJSON(res, 200, { success: true });
    } catch (err: any) {
      sendJSON(res, 500, { error: err.message });
    }
    return true;
  }

  // Get input history for a workspace
  if (pathname === "/api/input-history" && req.method === "GET") {
    const workspacePath = resolveWorkspacePath(req);
    if (!workspacePath) {
      sendJSON(res, 200, { success: true, history: [] });
      return true;
    }
    try {
      const { getWorkspaceId } = await import("./core/config/paths.js");
      const { getInputHistoryFromDb } = await import("./core/storage/historyDb.js");
      const wsId = getWorkspaceId(workspacePath);
      const history = getInputHistoryFromDb(wsId, 200);
      sendJSON(res, 200, { success: true, history });
    } catch (err: any) {
      sendJSON(res, 200, { success: true, history: [] });
    }
    return true;
  }

  // Save input history for a workspace
  if (pathname === "/api/input-history" && req.method === "POST") {
    const workspacePath = resolveWorkspacePath(req);
    if (!workspacePath) {
      sendJSON(res, 400, { error: "No workspace path" });
      return true;
    }
    try {
      const bodyStr = await readBody(req);
      const body = JSON.parse(bodyStr || "{}");
      const { command } = body;
      if (!command || typeof command !== "string" || !command.trim()) {
        sendJSON(res, 400, { error: "Missing or empty 'command' field" });
        return true;
      }
      const { getWorkspaceId } = await import("./core/config/paths.js");
      const { saveInputHistoryToDb } = await import("./core/storage/historyDb.js");
      const wsId = getWorkspaceId(workspacePath);
      saveInputHistoryToDb(wsId, command.trim());
      sendJSON(res, 200, { success: true });
    } catch (err: any) {
      sendJSON(res, 500, { error: err.message });
    }
    return true;
  }

  // Initialize session
  if (pathname === "/api/init" && req.method === "POST") {
    const bodyStr = await readBody(req);
    const body = JSON.parse(bodyStr || "{}");
    const { workspace, resume, initialPrompt, sessionId: customSessionId } = body;
    // Same client-zone contract as /api/chat. Storing it at init means a turn
    // that omits the field (older desktop build, queued retry) still renders
    // "now" in the zone the user actually reads.
    const initClientTimeZone = normalizeClientTimeZone(body.browserTimeZone);
    const { resolveStudioAgentProfile, validateStudioAgentSessionRequest } =
      await import("./core/studio/studioAgentProfile.js");
    const agentProfile = resolveStudioAgentProfile(body.agentProfile);
    const profileError = validateStudioAgentSessionRequest(agentProfile, customSessionId);
    if (profileError) {
      sendJSON(res, 400, { error: profileError, code: "STUDIO_SESSION_ID_REQUIRED" });
      return true;
    }

    const targetWorkspace = workspace
      ? ((workspace.startsWith("ssh:") || workspace.startsWith("ssh://") || workspace.startsWith("chain:"))
        ? workspace
        : path.resolve(workspace))
      : process.cwd();
    addTrustedDirectory(targetWorkspace);
    await ensureDirectoryTrusted(targetWorkspace);

    const targetMode = "single";
    const targetClientMode = resolveClientMode(req, body, serverDefaultClientMode);
    const sessionId = customSessionId || resume || generateSessionId();
    const allowWorkspaceMove = body.allowWorkspaceMove === true;

    const sessionKey = `${targetClientMode}:${sessionId}`;
    let existingSession = activeSessions.get(sessionKey);

    if (!existingSession) {
      // Find existing active session by sessionId across any key
      for (const sess of activeSessions.values()) {
        if (sess.sessionId === sessionId && sess.clientMode === targetClientMode) {
          existingSession = sess;
          break;
        }
      }
    }

    // A session ID keeps the profile it was created with: a Studio editor chat
    // must never be adopted by the general assistant or vice versa.
    if (existingSession && (existingSession.agentProfile ?? null) !== (agentProfile ?? null)) {
      sendJSON(res, 409, {
        error: "Session already belongs to a different agent profile",
        code: "SESSION_PROFILE_MISMATCH",
        sessionId,
        agentProfile: existingSession.agentProfile ?? null,
      });
      return true;
    }

    // One session ID, one workspace. The live binding is checked first; when the
    // Core restarted (or an idle binding was released) durable history still
    // decides, so the first init after a restart can never silently adopt a chat
    // that belongs to another project. `allowWorkspaceMove` is an explicit,
    // user-initiated exception for a project that was renamed on disk.
    let storedHistoryWorkspace: string | null = null;
    if (!existingSession) {
      try { storedHistoryWorkspace = getSessionWorkingDirectoryFromDb(sessionId); } catch {}
    }
    const binding = decideSessionBinding({
      existing: existingSession
        ? {
            workspace: existingSession.workspace,
            mode: existingSession.mode,
            clientMode: existingSession.clientMode,
          }
        : null,
      storedHistoryWorkspace,
      target: {
        workspace: targetWorkspace,
        mode: targetMode,
        clientMode: targetClientMode,
      },
      allowWorkspaceMove,
    });
    if (!binding.allow) {
      // The reason is actionable: the client must open the chat in its own
      // workspace or start a new session here. It is never retried blindly.
      sendJSON(res, binding.statusCode, {
        error: binding.reason,
        code: binding.code,
        sessionId,
        workspace: binding.boundWorkspace,
        mode: binding.boundMode,
        clientMode: binding.boundClientMode,
      });
      return true;
    }

    if (existingSession) {
      existingSession.lastActiveTime = Date.now();
      if (initClientTimeZone && existingSession.agent) {
        existingSession.agent.browserTimeZone = initClientTimeZone;
      }
      sendJSON(res, 200, {
        success: true,
        sessionId: existingSession.sessionId,
        workspace: existingSession.workspace,
        mode: existingSession.mode,
        clientMode: existingSession.clientMode,
        agentProfile: existingSession.agentProfile ?? null,
      });
      return true;
    }

    if (process.env.SUPERAGENT_CORE_WORKER === "1") {
      // The supervisor can rebind a dead worker's session only after the user
      // explicitly asks to resume that exact ID. Never silently create empty
      // history or replay an uncertain tool turn on a different worker.
      if (resume && (typeof resume !== "string" || resume !== sessionId || initialPrompt)) {
        sendJSON(res, 409, { error: "Explicit resume must match sessionId and must not include initialPrompt" });
        return true;
      }
      let checkpoint;
      try { checkpoint = readCoreAgentSessionReceipt(sessionId); }
      catch {
        sendJSON(res, 503, { error: "Session receipt corrupt; recovery blocked" });
        return true;
      }
      if (resume) {
        const savedBundle = loadSessionFromDb(resume);
        const saved = savedBundle.session;
        const decision = decideExplicitCoreSessionResume({
          receipt: checkpoint, sessionId, workspace: targetWorkspace,
          mode: targetMode, clientMode: targetClientMode,
          hasSavedHistory: Boolean(saved &&
            saved.workingDirectory && sameChatWorkspace(saved.workingDirectory, targetWorkspace)),
          historyLastModified: saved?.lastModified,
          historyMessageCount: savedBundle.messages.length,
          turns: getChatTurnMetrics(sessionId),
        });
        if (decision !== "allow") {
          sendJSON(res, 409, { error: "Safe resume blocked: " + decision + "; review durable chat turns and history" });
          return true;
        }
      } else if (checkpoint) {
        sendJSON(res, 409, { error: "Session ID already registered; explicit verified resume required" });
        return true;
      }
    }

    // Do NOT abort running agents when user switches views in UI.
    const agent = await createAgentForMode(targetWorkspace, targetMode, targetClientMode, agentProfile);
    agent.sessionId = sessionId;
    if (initClientTimeZone) agent.browserTimeZone = initClientTimeZone;
    // The binding decision above already honoured allowWorkspaceMove; carry the
    // same opt-in into history loading so an explicit move is not rejected twice.
    agent.allowWorkspaceMove = allowWorkspaceMove;
    (agent as any).currentHistoryFilePath = agent.resolveHistoryFilePath(sessionId);

    let resumeWarning: string | undefined;
    if (resume) {
      try {
        await agent.loadHistory(resume);
      } catch (err: any) {
        resumeWarning = `Failed to restore history for session '${resume}': ${err?.message || String(err)}. Session starts with empty context.`;
        serverRuntimeLog("warn", `[WARN] ${resumeWarning}`);
      }
    }

    if (process.env.SUPERAGENT_CORE_WORKER === "1") {
      if (resumeWarning || agent.sessionId !== sessionId) {
        sendJSON(res, 503, { error: "Durable history could not be restored; session not acknowledged" });
        return true;
      }
      try {
        writeCoreAgentSessionReceipt({
          sessionId, workspace: targetWorkspace, mode: targetMode,
          clientMode: targetClientMode,
        });
      } catch {
        sendJSON(res, 503, { error: "Durable session registration failed; no session acknowledged" });
        return true;
      }
    }
    const sessionRecord = {
      agent,
      workspace: targetWorkspace,
      mode: targetMode,
      clientMode: targetClientMode,
      sessionId,
      isCliSession: false,
      ...(agentProfile ? { agentProfile } : {}),
      lastActiveTime: Date.now()
    };
    activeSessions.set(sessionKey, sessionRecord);
    setLastActiveWorkspace(targetWorkspace);

    sendJSON(res, 200, {
      success: true,
      sessionId,
      workspace: targetWorkspace,
      mode: targetMode,
      clientMode: targetClientMode,
      agentProfile: agentProfile ?? null,
      ...(resumeWarning ? { warning: resumeWarning } : {})
    });

    if (initialPrompt && initialPrompt.trim()) {
      const activePresetId = getActivePresetId(targetMode);
      const presetsForMode = getPresets(targetMode) || [];
      const hasValidActivePreset = Boolean(
        activePresetId &&
        presetsForMode.some(p => p.id?.toLowerCase() === activePresetId.toLowerCase() || p.name?.toLowerCase() === activePresetId.toLowerCase())
      );
      if (hasValidActivePreset) {
        // The initial prompt is a normal turn: it must be accepted by the
        // durable ledger and dispatched by the session worker, not sent around it.
        setTimeout(() => {
          try {
            acceptChatTurn({
              turnId: crypto.randomUUID(),
              sessionId,
              workspace: targetWorkspace,
              clientMode: targetClientMode,
              message: initialPrompt,
            });
            startChatTurnRuntime(sessionRecord, broadcastEvent);
          } catch (err: any) {
            broadcastEvent({ type: "error", message: err?.message || String(err) });
          }
        }, 100);
      } else {
        broadcastEvent({ type: "error", message: `Cannot run initial prompt: No active model preset configured for ${targetMode} mode.` });
      }
    }
    return true;
  }

  // Release an idle session binding without touching durable history.
  //
  // Idle harvesting already frees stale sessions, but it is time-based and a
  // human should not have to wait (or restart the Core) after a workspace
  // switch. This is the explicit, owner-matched path: it drops only the live
  // agent binding, and only when nothing is running and nothing awaits an
  // approval or an answer. Another client can then bind the same ID in its own
  // workspace, or a new session can be created there.
  if (pathname === "/api/session/release" && req.method === "POST") {
    let body: any;
    try {
      body = JSON.parse(await readBody(req) || "{}");
      if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("Invalid JSON object");
    } catch {
      sendJSON(res, 400, { error: "Invalid release request body" });
      return true;
    }
    const requestedSessionId = typeof body.sessionId === "string" ? body.sessionId.trim() : "";
    if (!requestedSessionId) {
      sendJSON(res, 400, { error: "sessionId is required" });
      return true;
    }
    const clientMode = resolveClientMode(req, body, serverDefaultClientMode);
    const requestedWorkspace = typeof body.workspace === "string" && body.workspace.trim()
      ? (body.workspace.startsWith("ssh:") || body.workspace.startsWith("ssh://") || body.workspace.startsWith("chain:")
          ? body.workspace
          : path.resolve(body.workspace))
      : null;

    let target: [string, any] | null = null;
    for (const entry of activeSessions.entries()) {
      const [, session] = entry;
      if (session.sessionId !== requestedSessionId || session.clientMode !== clientMode) continue;
      if (requestedWorkspace && !sameChatWorkspace(session.workspace, requestedWorkspace)) {
        sendJSON(res, 403, {
          error: "Only the owning workspace can release this session.",
          code: SESSION_BOUND_ELSEWHERE,
          sessionId: requestedSessionId,
          workspace: session.workspace,
        });
        return true;
      }
      target = entry;
      break;
    }

    if (!target) {
      sendJSON(res, 200, { success: true, released: false, reason: "not-active", sessionId: requestedSessionId });
      return true;
    }

    const [targetKey, session] = target;
    const hasPendingWork = [...pendingPermissions.values()].some(p => p.sessionId === requestedSessionId) ||
      [...pendingQuestions.values()].some(q => q.sessionId === requestedSessionId);
    const release = decideSessionRelease({
      running: session.agent.isAgentRunning(),
      hasPendingWork,
    });
    if (!release.allow) {
      sendJSON(res, release.statusCode, {
        error: release.reason, code: release.code, sessionId: requestedSessionId,
      });
      return true;
    }

    stopSessionTurnWorker(session);
    // Delete every alias: a CLI/agent session can be reachable through more than
    // one key, and leaving a half-released entry behind reintroduces the 409.
    for (const [key, candidate] of activeSessions.entries()) {
      if (candidate === session) activeSessions.delete(key);
    }
    serverRuntimeLog("info", `[session] released idle binding ${requestedSessionId} (${session.workspace})`);
    sendJSON(res, 200, {
      success: true,
      released: true,
      sessionId: requestedSessionId,
      workspace: session.workspace,
      mode: session.mode,
      clientMode: session.clientMode,
    });
    return true;
  }

  // Durable chat turn inspection; never return private prompts from metadata APIs.
  if (pathname === "/api/chat/turns" && req.method === "GET") {
    const requested = parsedUrl.searchParams.get("sessionId") || "";
    const session = requested ? resolveSession(req, requested) : null;
    if (!session) {
      sendJSON(res, 400, { error: "Valid sessionId required" });
      return true;
    }
    const turns = listChatTurns(session.sessionId, 100).map(turn => ({
      turnId: turn.turnId, state: turn.state,
      createdAt: turn.createdAt, startedAt: turn.startedAt,
      finishedAt: turn.finishedAt, updatedAt: turn.updatedAt,
      error: turn.error,
    }));
    sendJSON(res, 200, { success: true, sessionId: session.sessionId,
      metrics: getChatTurnMetrics(session.sessionId), turns });
    return true;
  }
  if (pathname === "/api/chat/turns/recover" && req.method === "POST") {
    let body: any;
    try { body = JSON.parse(await readBody(req) || "{}"); }
    catch { sendJSON(res, 400, { error: "Invalid recovery payload" }); return true; }
    const session = body?.sessionId ? resolveSession(req, body.sessionId) : null;
    if (!session) { sendJSON(res, 400, { error: "Valid sessionId required" }); return true; }
    const resumed = resumeRecoverableChatTurns(session.sessionId);
    if (resumed) startChatTurnRuntime(session, broadcastEvent);
    sendJSON(res, 200, { success: true, sessionId: session.sessionId, resumed });
    return true;
  }

  // Send chat message
  if (pathname === "/api/chat" && req.method === "POST") {
    let body: any;
    try {
      const bodyStr = await readBody(req);
      body = JSON.parse(bodyStr || "{}");
      if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("Invalid JSON object");
    } catch (error: any) {
      const oversized = String(error?.message || "").includes("too large");
      sendJSON(res, oversized ? 413 : 400, { error: oversized ? "Chat payload exceeds 32 MiB" : "Invalid chat request body" });
      return true;
    }
    const { message, sessionId: reqSessionId, engine: reqEngine } = body;
    if (resolveClientMode(req) === "chrome-extension" &&
        (typeof reqSessionId !== "string" || !reqSessionId.trim())) {
      sendJSON(res, 400, { error: "Chat requires an explicit sessionId." });
      return true;
    }

    const session = resolveSession(req, reqSessionId);
    if (!session) {
      sendJSON(res, 400, { error: "Session not initialized" });
      return true;
    }

    if (reqEngine && typeof reqEngine === "string" && typeof session.agent?.setExecutionEngine === "function") {
      session.agent.setExecutionEngine(reqEngine);
    }

    // Optional IANA zone of the requesting client. Validated, never trusted
    // verbatim: an invalid value is ignored and the time-context block falls
    // back to the host zone instead of throwing or echoing junk into the prompt.
    const clientTimeZone = normalizeClientTimeZone(body.browserTimeZone);
    if (clientTimeZone && session.agent) {
      session.agent.browserTimeZone = clientTimeZone;
    }

    if (!(typeof message === "string" ? message.trim().length > 0 :
      Array.isArray(message) && message.length > 0)) {
      sendJSON(res, 400, { error: "Empty message", sessionId: session.sessionId });
      return true;
    }

    const activePresetId = getActivePresetId(session.mode);
    const presetsForMode = getPresets(session.mode) || [];
    const hasValidActivePreset = Boolean(
      activePresetId &&
      presetsForMode.some(p => p.id?.toLowerCase() === activePresetId.toLowerCase() || p.name?.toLowerCase() === activePresetId.toLowerCase())
    );
    if (!hasValidActivePreset) {
      sendJSON(res, 400, { error: `No active model preset configured for ${session.mode} mode. Please select an active preset first.`, sessionId: session.sessionId });
      return true;
    }

    let parsedMessage = message;
    if (typeof message === "string" && (message.trim().startsWith("[") || message.trim().startsWith("{"))) {
      try {
        parsedMessage = JSON.parse(message);
      } catch {}
    }

    if (typeof parsedMessage === "string" && parsedMessage.startsWith("!")) {
      const command = parsedMessage.slice(1).trim();
      if (!command) {
        sendJSON(res, 400, { error: "Empty terminal command", sessionId: session.sessionId });
        return true;
      }
      // The chat shortcut is an agent request, never an unrestricted shell.
      // Execution must pass through the normal permitted shell-tool policy.
      parsedMessage = `Execute this user-requested terminal command using the authorized shell tool in the current workspace. Apply tool permission and safety policies; report the result: ${command}`;
    }

    const goalMatch = typeof parsedMessage === "string" ? parsedMessage.match(/^\/(?:goal|loop)\s+(.+)/is) : null;
    if (goalMatch || body.goalMode || body.loop) {
      const goalText = goalMatch
        ? goalMatch[1].trim()
        : (body.goalMode ? String(body.goalMode).trim() : (typeof parsedMessage === "string" ? parsedMessage.trim() : "Autonomous execution"));
      session.agent.goalMode = goalText;
      parsedMessage = `GOAL MODE: Your primary objective is to achieve the following goal completely and verifiably:\n\n"${goalText}"\n\nBegin immediately. Plan thoroughly, execute step by step, verify completion, and report back with GOAL_COMPLETE or GOAL_PARTIAL.`;
    }

    const requestedMessageId = typeof body.clientMessageId === "string" ? body.clientMessageId : "";
    if (requestedMessageId && !/^[a-zA-Z0-9_-]{8,128}$/.test(requestedMessageId)) {
      sendJSON(res, 400, { error: "Invalid clientMessageId" });
      return true;
    }
    const turnId = requestedMessageId || crypto.randomUUID();
    let accepted: ReturnType<typeof acceptChatTurn>;
    try {
      accepted = acceptChatTurn({
        turnId, sessionId: session.sessionId, workspace: session.workspace,
        clientMode: session.clientMode, message: parsedMessage,
        queueHint: session.agent.isAgentRunning(),
      });
    } catch (error: any) {
      const message = String(error?.message || error);
      sendJSON(res, message.includes("conflict") ? 409 : message.includes("full") ? 429 : 400,
        { error: message, sessionId: session.sessionId });
      return true;
    }
    if (!accepted.duplicate && process.env.SUPERAGENT_CORE_WORKER === "1" && !session.isCliSession) {
      try { noteCoreAgentSessionTurn(session.sessionId, turnId); }
      catch {
        sendJSON(res, 503, { error: "Durable session turn checkpoint failed; execution not started",
          sessionId: session.sessionId, turnId });
        return true;
      }
    }
    if (!accepted.duplicate) startChatTurnRuntime(session, broadcastEvent);
    sendJSON(res, 200, { success: true, duplicate: accepted.duplicate,
      sessionId: session.sessionId, turnId, state: accepted.turn.state });
    return true;
  }

  // Advisor Status & Events routes for Chrome Extension / Web Panel
  if (pathname === "/api/advisor/status" && req.method === "GET") {
    const { getAdvisorMetrics } = await import("./core/advisorLogger.js");
    const { getSettings } = await import("./core/config/jsonConfig.js");
    const metrics = getAdvisorMetrics();
    const settings = getSettings();
    const config = {
      enabled: settings.enableAdvisor !== false,
      warnThreshold: settings.advisorWarningThreshold ?? 3,
      pauseThreshold: settings.advisorPauseThreshold ?? 5,
      errorThreshold: settings.advisorErrorThreshold ?? 5,
      readRepeatWindow: settings.advisorReadRepeatWindow ?? 4,
      adaptiveScaling: settings.advisorAdaptiveScaling !== false,
      patternMemory: settings.advisorPatternMemory !== false,
    };
    sendJSON(res, 200, { success: true, config, metrics });
    return true;
  }

  if (pathname === "/api/advisor/events" && req.method === "GET") {
    const { getAdvisorEvents } = await import("./core/advisorLogger.js");
    const limit = parseInt(parsedUrl.searchParams.get("limit") || "50", 10);
    const events = getAdvisorEvents(limit);
    sendJSON(res, 200, { success: true, events });
    return true;
  }

  // Handle Permission Approval — a prompt can only be resolved by its owning session.
  if (pathname === "/api/approve" && req.method === "POST") {
    const bodyStr = await readBody(req);
    const body = JSON.parse(bodyStr || "{}");
    const { permissionId, approval, sessionId } = body;
    const pending = pendingPermissions.get(permissionId);
    if (!pending) {
      sendJSON(res, 404, { error: "Permission request not found" });
      return true;
    }
    const session = resolveSession(req, sessionId);
    if (!isPendingPromptOwner(pending, session)) {
      sendJSON(res, 403, { error: "Permission request belongs to a different session" });
      return true;
    }
    // Reject unexpected JSON values as denial. The Core permission handler
    // accepts only true, false, or exact session authorization.
    const decision: boolean | "session" = approval === "session" ? "session" : approval === true;
    if (session?.clientMode === "tline") {
      const tracked = getTlineApproval(permissionId);
      if (tracked && !decideTlineApproval(permissionId, session.sessionId, session.workspace,
          decision === "session" ? "approved_session" : decision === true ? "approved" : "denied")) {
        sendJSON(res, 409, { success: false, error: "Approval already decided or expired" });
        return true;
      }
    }
    pending.resolve(decision);
    pendingPermissions.delete(permissionId);
    if (session?.clientMode === "tline") {
      recordAgentTimeline({ workspace: session.workspace, sessionId: session.sessionId }, {
        kind: "permission_decided", actor: "main",
        status: decision === "session" ? "approved_session" : decision === true ? "approved" : "denied",
      });
    }
    sendJSON(res, 200, { success: true });
    return true;
  }

  // Handle Question Answer — a prompt can only be resolved by its owning session.
  if (pathname === "/api/answer" && req.method === "POST") {
    const bodyStr = await readBody(req);
    const body = JSON.parse(bodyStr || "{}");
    const { questionId, answer, sessionId } = body;
    const pending = pendingQuestions.get(questionId);
    if (!pending) {
      sendJSON(res, 404, { error: "Question request not found" });
      return true;
    }
    const session = resolveSession(req, sessionId);
    if (!isPendingPromptOwner(pending, session)) {
      sendJSON(res, 403, { error: "Question request belongs to a different session" });
      return true;
    }
    pending.resolve(answer);
    pendingQuestions.delete(questionId);
    sendJSON(res, 200, { success: true });
    return true;
  }

  // Handle Plan Approval — the plan is a body of work, so the decision is
  // session-scoped. planId is optional for older clients: with exactly one
  // pending plan in the session, that plan is resolved; otherwise 409.
  if (pathname === "/api/plan/respond" && req.method === "POST") {
    const bodyStr = await readBody(req);
    const body = JSON.parse(bodyStr || "{}");
    const { planId, decision, feedback, sessionId } = body;
    const session = resolveSession(req, sessionId);
    if (!session) {
      sendJSON(res, 403, { error: "Plan decision requires an active session." });
      return true;
    }
    const candidates = planId
      ? (pendingPlans.has(String(planId)) ? [String(planId)] : [])
      : [...pendingPlans.entries()]
        .filter(([, pending]) => pending.sessionId === session.sessionId)
        .map(([id]) => id);
    if (candidates.length === 0) {
      sendJSON(res, 404, { error: "Plan request not found" });
      return true;
    }
    if (candidates.length > 1) {
      sendJSON(res, 409, { error: "Multiple pending plans; pass planId." });
      return true;
    }
    const targetId = candidates[0];
    const pending = pendingPlans.get(targetId)!;
    if (!isPendingPromptOwner(pending, session)) {
      sendJSON(res, 403, { error: "Plan request belongs to a different session" });
      return true;
    }
    if (decision !== "approve" && decision !== "reject") {
      sendJSON(res, 400, { error: "decision must be 'approve' or 'reject'" });
      return true;
    }
    pendingPlans.delete(targetId);
    pending.resolve({
      approved: decision === "approve",
      feedback: typeof feedback === "string" ? feedback.slice(0, 4000) : undefined,
    });
    broadcastEvent({
      type: "plan_decided",
      planId: targetId,
      decision,
      sessionId: session.sessionId,
      workspace: session.workspace,
    });
    if (session.clientMode === "tline") {
      recordAgentTimeline({ workspace: session.workspace, sessionId: session.sessionId }, {
        kind: "plan_decided", actor: "main",
        status: decision === "approve" ? "approved" : "rejected",
      } as any);
    }
    sendJSON(res, 200, { success: true, approved: decision === "approve" });
    return true;
  }

  // Update browser instance (upsert)
  if (pathname === "/api/browser/update-instance" && req.method === "POST") {
    try {
      const bodyStr = await readBody(req);
      const { clientId, windowId, tabTitle, tabUrl, profileName, source } = JSON.parse(bodyStr || "{}");
      const instanceKey = clientId && windowId ? `${clientId}:${windowId}` : "";
      if (instanceKey) {
        if (browserInstances.has(instanceKey)) {
          const inst = browserInstances.get(instanceKey)!;
          if (tabTitle !== undefined) inst.tabTitle = tabTitle;
          if (tabUrl !== undefined) inst.tabUrl = tabUrl;
          if (profileName !== undefined) inst.profileName = profileName;
          if (source !== undefined) inst.source = source;
          inst.lastActive = Date.now();
        } else {
          browserInstances.set(instanceKey, {
            res: null as any,
            clientId: clientId || "",
            windowId: windowId || "",
            tabTitle: tabTitle || "",
            tabUrl: tabUrl || "",
            profileName: profileName || "",
            source: source || "sidepanel",
            lastActive: Date.now()
          });
        }
        sendJSON(res, 200, { success: true });
      } else {
        sendJSON(res, 400, { error: "Missing clientId or windowId" });
      }

    } catch (err: any) {
      sendJSON(res, 400, { error: err.message });
    }
    return true;
  }

  // Handle Browser Control Result
  if (pathname === "/api/browser/result" && req.method === "POST") {
    const bodyStr = await readBody(req);
    const body = JSON.parse(bodyStr || "{}");
    const { controlId, controlToken, result, isError } = body;

    const resolver = pendingBrowserControls.get(controlId);
    // Every response must carry the random, one-request-only capability
    // delivered over the selected extension's authenticated SSE stream.
    const submitted = typeof controlToken === "string" ? Buffer.from(controlToken) : Buffer.alloc(0);
    const expected = resolver ? Buffer.from(resolver.controlToken) : Buffer.alloc(0);
    if (resolver && submitted.length !== expected.length) {
      sendJSON(res, 403, { error: "Browser control capability mismatch" });
      return true;
    }
    if (resolver && !crypto.timingSafeEqual(submitted, expected)) {
      sendJSON(res, 403, { error: "Browser control capability mismatch" });
      return true;
    }
    if (resolver) {
      if (isError) {
        resolver.reject(new Error(result));
      } else {
        if (typeof result === "string" && result.startsWith("data:image/png;base64,")) {
          try {
            const base64Data = result.replace(/^data:image\/png;base64,/, "");
            const wsPath = resolveWorkspacePath(req) || lastActiveWorkspace;
            const outputPath = path.join(wsPath, "chrome_screenshot.png");
            fs.writeFileSync(outputPath, base64Data, "base64");
            resolver.resolve(`Screenshot saved to workspace at: ${outputPath}`);
          } catch (writeErr: any) {
            resolver.reject(new Error(`Failed to save screenshot: ${writeErr.message}`));
          }
        } else {
          resolver.resolve(result);
        }
      }
      pendingBrowserControls.delete(controlId);
      sendJSON(res, 200, { success: true });
    } else {
      sendJSON(res, 404, { error: "Browser control request not found" });
    }
    return true;
  }

  // Vision Elements Detection via UI-DETR-1
  if (pathname === "/api/browser/detect-ui" && req.method === "POST") {
    try {
      const bodyStr = await readBody(req);
      const body = JSON.parse(bodyStr || "{}");
      const threshold = parseFloat(body.threshold ?? "0.35");
      
      const screenshotResult = await executeBrowserControlOnClient("screenshot", "", "");
      if (screenshotResult.includes("Error") || screenshotResult.includes("failed")) {
        sendJSON(res, 500, { error: `Failed to capture screenshot: ${screenshotResult}` });
        return true;
      }
      
      let screenshotPath: string = "";
      let screenshotBase64: string = "";
      const wsPath = resolveWorkspacePath(req);
      
      if (screenshotResult.startsWith("data:image/png;base64,")) {
        screenshotBase64 = screenshotResult.replace(/^data:image\/png;base64,/, "");
        const os = await import("os");
        screenshotPath = path.join(os.tmpdir(), "sa_detect_ui.png");
        fs.writeFileSync(screenshotPath, screenshotBase64, "base64");
      } else {
        const match = screenshotResult.match(/Screenshot saved to workspace at: (.+)/);
            screenshotPath = match ? match[1].trim() : path.join(wsPath || lastActiveWorkspace, "chrome_screenshot.png");
      }
      
      // The Vision daemon sleeps when idle and may have exited; wake it first.
      const { ensureVisionDaemon } = await import("./core/runtime/visionDaemonWake.js");
      try {
        await ensureVisionDaemon({ port: 8095 });
      } catch (wakeError: any) {
        sendJSON(res, 503, { error: `Vision service unavailable: ${wakeError?.message || String(wakeError)}` });
        return true;
      }

      const response = await fetch("http://127.0.0.1:8095/detect", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          image_base64: screenshotBase64 || undefined,
          image_path: screenshotBase64 ? undefined : screenshotPath,
          threshold
        })
      });
      
      const data = await response.json() as any;
      if (data.error) {
        sendJSON(res, 500, { error: `Vision Server Error: ${data.error}` });
        return true;
      }
      
      if (!screenshotBase64 && fs.existsSync(screenshotPath)) {
        screenshotBase64 = fs.readFileSync(screenshotPath).toString("base64");
      }
      
      sendJSON(res, 200, { elements: data.elements ?? [], screenshotBase64 });
    } catch (err: any) {
      sendJSON(res, 500, { error: err.message });
    }
    return true;
  }

  // Browser Macro Presets CRUD
  if (pathname === "/api/browser/macros" && req.method === "GET") {
    sendJSON(res, 200, getBrowserMacros());
    return true;
  }

  if (pathname === "/api/browser/macros" && req.method === "POST") {
    try {
      const bodyStr = await readBody(req);
      const macro = JSON.parse(bodyStr || "{}");
      if (!macro.name || !Array.isArray(macro.steps)) {
        sendJSON(res, 400, { error: "Macro must have 'name' and 'steps' fields." });
        return true;
      }
      saveBrowserMacro(macro);
      sendJSON(res, 200, { success: true, name: macro.name });
    } catch (err: any) {
      sendJSON(res, 400, { error: err.message || "Invalid macro payload." });
    }
    return true;
  }

  if (pathname === "/api/browser/macros" && req.method === "DELETE") {
    try {
      const bodyStr = await readBody(req);
      const { name } = JSON.parse(bodyStr || "{}");
      if (!name) {
        sendJSON(res, 400, { error: "'name' field is required." });
        return true;
      }
      const deleted = deleteBrowserMacro(name);
      if (deleted) sendJSON(res, 200, { success: true });
      else sendJSON(res, 404, { error: `Macro "${name}" not found.` });
    } catch (err: any) {
      sendJSON(res, 400, { error: err.message || "Invalid delete payload." });
    }
    return true;
  }

  // Abort agent execution
  if (pathname === "/api/abort" && req.method === "POST") {
    let abortBody: any = {};
    try {
      const rawAbortBody = await readBody(req);
      abortBody = rawAbortBody ? JSON.parse(rawAbortBody) : {};
    } catch {}
    const abortAll = abortBody?.all === true || parsedUrl.searchParams.get("all") === "true";
    if (abortAll && resolveClientMode(req) === "chrome-extension") {
      sendJSON(res, 403, { error: "Global abort is not available from a Chrome chat session." });
      return true;
    }
    const requestedAbortSessionId = typeof abortBody?.sessionId === "string"
      ? abortBody.sessionId : parsedUrl.searchParams.get("sessionId") || undefined;
    if (resolveClientMode(req) === "chrome-extension" && !abortAll && !requestedAbortSessionId) {
      sendJSON(res, 400, { error: "Abort requires an explicit sessionId." });
      return true;
    }

    // Global abort is opt-in: it is the only path that touches every session / every project.
    if (abortAll) {
      for (const s of activeSessions.values()) {
        stopSessionTurnWorker(s);
        const cancelledTurnIds = cancelChatSessionTurns(s.sessionId);
        s.agent.abort();
        for (const turnId of cancelledTurnIds) {
          broadcastEvent({
            type: "chat_turn_status", sessionId: s.sessionId, workspace: s.workspace,
            turnId, state: "cancelled",
          });
        }
      }
      for (const sub of subagentInstances.values()) {
        if (sub.status === "running") sub.status = "error";
      }
      for (const [id, pending] of pendingPermissions) {
        markCancelledTlinePermission(id, pending);
        pending.resolve(false);
      }
      for (const pending of pendingQuestions.values()) pending.resolve(null);
      for (const pending of pendingPlans.values()) {
        pending.resolve({ approved: false, feedback: "Run aborted before the plan was reviewed." });
      }
      pendingPermissions.clear();
      pendingQuestions.clear();
      pendingPlans.clear();
      broadcastEvent({ type: "status", text: "Agent execution aborted by user." });
      sendJSON(res, 200, { success: true, scope: "all" });
      return true;
    }

    const session = resolveSession(req, requestedAbortSessionId);
    if (!session) {
      sendJSON(res, 400, {
        error: "No matching session to abort. Pass a sessionId, an x-workspace-path header, or all=true to abort every session.",
      });
      return true;
    }
    stopSessionTurnWorker(session);
    const cancelledTurnIds = cancelChatSessionTurns(session.sessionId);
    session.agent.abort();

    // Only terminate exact child agents of this chat. A shared workspace is
    // never proof of ownership: independent sessions often run in the same cwd.
    const ownedAgents = collectSessionOwnedAgents(session.agent, session.sessionId,
      [...subagentInstances.values()]);
    for (const sub of subagentInstances.values()) {
      if (sub.status === "running" && sub.agent && ownedAgents.has(sub.agent)) {
        if (sub.agent !== session.agent) sub.agent.abort();
        sub.status = "error";
      }
    }

    // Cancel only prompts owned by this session and its nested child agents.
    for (const [id, pending] of pendingPermissions) {
      if (pending.ownerAgent && ownedAgents.has(pending.ownerAgent) ||
          pending.sessionId === session.sessionId) {
        markCancelledTlinePermission(id, pending);
        pending.resolve(false);
        pendingPermissions.delete(id);
      }
    }
    for (const [id, pending] of pendingQuestions) {
      if (pending.ownerAgent && ownedAgents.has(pending.ownerAgent) ||
          pending.sessionId === session.sessionId) {
        pending.resolve(null);
        pendingQuestions.delete(id);
      }
    }
    for (const [id, pending] of pendingPlans) {
      if (pending.ownerAgent && ownedAgents.has(pending.ownerAgent) ||
          pending.sessionId === session.sessionId) {
        pending.resolve({ approved: false, feedback: "Run aborted before the plan was reviewed." });
        pendingPlans.delete(id);
      }
    }

    const metadata = { sessionId: session.sessionId, workspace: session.workspace };
    for (const turnId of cancelledTurnIds) {
      broadcastEvent({ type: "chat_turn_status", ...metadata, turnId, state: "cancelled" });
    }
    broadcastEvent({ type: "status", text: "Agent execution aborted by user.", ...metadata });

    sendJSON(res, 200, { success: true, scope: "session", sessionId: session.sessionId });
    return true;
  }

  // Shutdown server process
  if (pathname === "/api/shutdown" && req.method === "POST") {
    sendJSON(res, 200, { success: true, message: "Server shutting down..." });
    killVisionServerProcess();
    setTimeout(() => { process.exit(0); }, 500);
    return true;
  }

  // Fetch active subagents instances & background procs
  if (pathname === "/api/instances" && req.method === "GET") {
    const subagents = Array.from(subagentInstances.entries()).map(([id, inst]) => ({
      id,
      typeName: inst.typeName,
      role: inst.role,
      status: inst.status,
      result: inst.result,
      logs: inst.logs || [],
      prompt: inst.prompt,
      currentTask: inst.prompt,
      completedAt: inst.completedAt,
      // Owning chat session of this subagent; omitted until the parent agent
      // is bound to a session (never invented, never workspace-guessed).
      sessionId: inst.parentAgent?.sessionId || undefined
    }));
    const procs = Array.from(backgroundTasks.values())
      .filter(t => !t.isHidden)
      .map(t => {
        let logs: string[] = t.output || [];
        if (t.logPath && fs.existsSync(t.logPath)) {
          try {
            const raw = fs.readFileSync(t.logPath, "utf-8");
            const lines = raw.split("\n").filter(l => l.trim().length > 0);
            if (lines.length > 0) logs = lines.slice(-1000);
          } catch {}
        }
        return {
          id: t.id,
          pid: t.process?.pid || 0,
          name: t.command,
          status: t.hasExited ? 'stopped' : 'running',
          commandLine: t.command,
          hasExited: !!t.hasExited,
          logs
        };
      });
    sendJSON(res, 200, { subagents, superagents: [], procs });
    return true;
  }

  // Fetch workspace files
  if (pathname === "/api/workspace/files" && req.method === "GET") {
    const wsPath = resolveWorkspacePath(req);
    if (!wsPath) {
      sendJSON(res, 200, { success: true, files: [] });
      return true;
    }
    try {
      const { execa } = await import("execa");
      const { stdout } = await execa("git", ["ls-files"], { cwd: wsPath, reject: false, windowsHide: true });
      const files = stdout.split("\n").filter(Boolean);
      sendJSON(res, 200, { success: true, files });
    } catch (err: any) {
      sendJSON(res, 200, { success: true, files: [], error: err.message });
    }
    return true;
  }

  // Read workspace file content
  if (pathname === "/api/workspace/file/read" && req.method === "POST") {
    const bodyStr = await readBody(req);
    const body = JSON.parse(bodyStr || "{}");
    const { filepath } = body;
    if (!filepath) {
      sendJSON(res, 400, { error: "Missing filepath" });
      return true;
    }
    const wsPath = resolveWorkspacePath(req);
    if (!wsPath) {
      sendJSON(res, 400, { error: "No active workspace select" });
      return true;
    }
    const fullPath = path.resolve(wsPath, filepath);
    if (!isPathInsideOrEqual(wsPath, fullPath)) {
      sendJSON(res, 403, { error: "Access denied (path traversal)" });
      return true;
    }
    try {
      if (fs.existsSync(fullPath) && fs.statSync(fullPath).isFile()) {
        const content = fs.readFileSync(fullPath, "utf-8");
        sendJSON(res, 200, { success: true, content });
      } else {
        sendJSON(res, 404, { error: "File not found" });
      }
    } catch (err: any) {
      sendJSON(res, 500, { error: err.message });
    }
    return true;
  }

  // Open workspace file
  if (pathname === "/api/workspace/file/open" && req.method === "POST") {
    const bodyStr = await readBody(req);
    const body = JSON.parse(bodyStr || "{}");
    const { filepath } = body;
    if (!filepath) {
      sendJSON(res, 400, { error: "Missing filepath" });
      return true;
    }
    const wsPath = resolveWorkspacePath(req);
    if (!wsPath) {
      sendJSON(res, 400, { error: "No active workspace select" });
      return true;
    }
    let fullPath = filepath;
    if (!path.isAbsolute(filepath)) fullPath = path.resolve(wsPath, filepath);

    if (!isPathInsideOrEqual(wsPath, fullPath)) {
      sendJSON(res, 403, { error: "Access denied (outside workspace)" });
      return true;
    }
    try {
      if (fs.existsSync(fullPath)) {
        const { execa } = await import("execa");
        const isWindows = process.platform === "win32";
        const isMac = process.platform === "darwin";
        const command = isWindows ? "cmd" : (isMac ? "open" : "xdg-open");
        const args = isWindows ? ["/c", "start", '""', fullPath] : [fullPath];
        await execa(command, args, { shell: isWindows, windowsHide: true });
        sendJSON(res, 200, { success: true });
      } else {
        sendJSON(res, 404, { error: "File not found" });
      }
    } catch (err: any) {
      sendJSON(res, 500, { error: err.message });
    }
    return true;
  }

  // Fetch Git changes
  if (pathname === "/api/git/changes" && req.method === "GET") {
    const wsPath = resolveWorkspacePath(req);
    if (!wsPath) {
      sendJSON(res, 200, { success: true, changes: [] });
      return true;
    }
    try {
      const { execa } = await import("execa");
      const { stdout } = await execa("git", ["status", "--porcelain"], { cwd: wsPath, reject: false, windowsHide: true });
      const changes = stdout.split("\n").filter(Boolean).map(line => ({
        status: line.slice(0, 2).trim(),
        filepath: line.slice(3).trim()
      }));
      sendJSON(res, 200, { success: true, changes });
    } catch (err: any) {
      sendJSON(res, 200, { success: true, changes: [], error: err.message });
    }
    return true;
  }

  // Fetch active background tasks
  if (pathname === "/api/background-tasks" && req.method === "GET") {
    try {
      const { backgroundTasks } = await import("./core/tools/state.js");
      const list = Array.from(backgroundTasks.entries()).map(([id, task]) => ({
        id,
        command: task.command,
        hasExited: !!task.hasExited,
        exitCode: task.exitCode ?? null,
        cwd: task.cwd,
        output: task.output.slice(-20)
      }));
      sendJSON(res, 200, { success: true, tasks: list });
    } catch (err: any) {
      sendJSON(res, 500, { error: err.message });
    }
    return true;
  }

  // Kill active background task
  if (pathname === "/api/background-tasks/kill" && req.method === "POST") {
    const bodyStr = await readBody(req);
    const body = JSON.parse(bodyStr || "{}");
    const { id } = body;
    if (!id) {
      sendJSON(res, 400, { error: "Missing process ID" });
      return true;
    }
    try {
      const { backgroundTasks } = await import("./core/tools/state.js");
      const task = backgroundTasks.get(id);
      if (task) {
        if (task.process && typeof task.process.kill === "function") {
          task.process.kill("SIGTERM");
        }
        task.hasExited = true;
        task.exitCode = -1;
        backgroundTasks.delete(id);
        sendJSON(res, 200, { success: true });
      } else {
        sendJSON(res, 404, { error: "Process not found" });
      }
    } catch (err: any) {
      sendJSON(res, 500, { error: err.message });
    }
    return true;
  }

  // Skills list
  if (pathname === "/api/skills" && req.method === "GET") {
    try {
      const skills = getInstalledSkills();
      sendJSON(res, 200, { skills });
    } catch (err: any) {
      sendJSON(res, 500, { error: err.message || String(err) });
    }
    return true;
  }
  // Revision API: previews are read-only; writes require explicit confirmation and a version token.
  if (pathname === "/api/memory/revise" && req.method === "POST") {
    try {
      const body = JSON.parse(await readBody(req) || "{}");
      const action = String(body.action || "preview");
      const id = typeof body.id === "string" ? body.id.trim() : "";
      const scope: "project" | "global" = body.scope === "global" ? "global" : "project";
      const workspace = resolveWorkspacePath(req) || lastActiveWorkspace || process.cwd();
      const projectId = getRMemoryProjectId(workspace);
      if (!id) { sendJSON(res, 400, { error: "id is required" }); return true; }
      const client = getRMemoryClient();
      if (action === "history") {
        const revisions = await client.listAtomicRevisions({ id, scope, projectId, limit: Number(body.limit) || 20 });
        sendJSON(res, 200, { id, scope, count: revisions.length, revisions: revisions.map((r: any) => ({ revisionId: r.revisionId, revisionNumber: r.revisionNumber, revisionCreatedAt: r.revisionCreatedAt, sourceUpdatedAt: r.sourceUpdatedAt, content: r.content })) });
        return true;
      }
      if (action === "preview" || action === "apply") {
        if (typeof body.content !== "string" || !body.content.trim()) { sendJSON(res, 400, { error: "content is required" }); return true; }
        const preview = await client.previewAtomicRevision({ id, content: body.content, scope, projectId });
        if (!preview) { sendJSON(res, 404, { error: "Memory not found in requested scope" }); return true; }
        if (action === "preview") { sendJSON(res, 200, { mode: "preview_only", id, scope, expectedUpdatedAt: preview.expectedUpdatedAt, revisionNumber: preview.revisionNumber, before: preview.currentContent, after: preview.proposedContent }); return true; }
        if (body.confirm !== true) { sendJSON(res, 400, { error: "apply requires confirm=true" }); return true; }
        if (typeof body.expectedUpdatedAt !== "string" || !body.expectedUpdatedAt.trim()) { sendJSON(res, 400, { error: "expectedUpdatedAt from preview is required" }); return true; }
        let matches = false; try { matches = new Date(body.expectedUpdatedAt).toISOString() === preview.expectedUpdatedAt; } catch {}
        if (!matches) { sendJSON(res, 409, { status: "conflict", currentUpdatedAt: preview.expectedUpdatedAt }); return true; }
        const result = await client.reviseAtomic({ id, content: body.content, scope, projectId, expectedUpdatedAt: body.expectedUpdatedAt, reason: String(body.reason || "api_owner_confirmed_revision") });
        sendJSON(res, result.status === "conflict" ? 409 : result.status === "not_found" ? 404 : 200, result); return true;
      }
      if (action === "restore") {
        if (body.confirm !== true) { sendJSON(res, 400, { error: "restore requires confirm=true" }); return true; }
        if (typeof body.revisionId !== "string" || !body.revisionId.trim() || typeof body.expectedUpdatedAt !== "string" || !body.expectedUpdatedAt.trim()) { sendJSON(res, 400, { error: "revisionId and expectedUpdatedAt are required" }); return true; }
        const result = await client.restoreAtomicRevision({ id, revisionId: body.revisionId, scope, projectId, expectedUpdatedAt: body.expectedUpdatedAt });
        sendJSON(res, result.status === "conflict" ? 409 : result.status === "not_found" ? 404 : 200, result); return true;
      }
      sendJSON(res, 400, { error: "action must be preview, apply, history, or restore" });
    } catch (err: any) { sendJSON(res, 500, { error: err.message || String(err) }); }
    return true;
  }

  // Memory review API. A preview is read-only; state transitions require confirm + an updatedAt token.
  if (pathname === "/api/memory/review" && req.method === "POST") {
    try {
      const body = JSON.parse(await readBody(req) || "{}");
      const action = String(body.action || "conflicts");
      const workspace = resolveWorkspacePath(req) || lastActiveWorkspace || process.cwd();
      const projectId = getRMemoryProjectId(workspace);
      const scope: "project" | "global" = body.scope === "global" ? "global" : "project";
      const client = getRMemoryClient();
      if (action === "conflicts") {
        const exported = await client.exportAtomic({ projectId, includeGlobal: true, limit: 500 });
        const conflicts = detectScopedMemoryConflicts((exported.items || []).map((item: any) => ({ id: item.id, content: item.content, scope: item.scope, metadata: item.metadata || {} }))).slice(0, Math.max(1, Math.min(200, Number(body.limit) || 50)));
        sendJSON(res, 200, { mode: "review_preview_only", scanned: exported.items.length, truncated: exported.truncated, conflicts }); return true;
      }
      if (action === "preview_legacy_mapping" || action === "map_legacy") {
        const sourceId = typeof body.sourceId === "string" ? body.sourceId.trim() : "";
        const targetId = typeof body.id === "string" ? body.id.trim() : sourceId;
        if (!sourceId || !targetId) { sendJSON(res, 400, { error: "sourceId and target id are required" }); return true; }
        if (body.scope !== "project" && body.scope !== "global") { sendJSON(res, 400, { error: "Explicit scope=project or scope=global is required; legacy scope is never inferred" }); return true; }
        const mapping = await client.previewLegacyAtomicMapping({ sourceId, targetId, content: typeof body.content === "string" ? body.content : undefined, scope: body.scope, projectId });
        if (!mapping) { sendJSON(res, 404, { error: "Legacy source not found" }); return true; }
        if (action === "preview_legacy_mapping") { sendJSON(res, 200, { mode: "preview_only", ...mapping }); return true; }
        if (body.confirm !== true) { sendJSON(res, 400, { error: "map_legacy requires confirm=true after preview" }); return true; }
        if (body.expectedSourceFingerprint !== mapping.expectedSourceFingerprint) { sendJSON(res, 409, { status: "source_changed" }); return true; }
        if (mapping.targetExists) { sendJSON(res, 409, { status: "target_conflict", error: "Target exists; nothing was overwritten" }); return true; }
        const result = await client.mapLegacyAtomicMemory({ sourceId, targetId, content: typeof body.content === "string" ? body.content : undefined, scope: body.scope, projectId, expectedSourceFingerprint: String(body.expectedSourceFingerprint), reason: String(body.reason || "api_owner_confirmed_legacy_mapping"), agentTier: "owner-api" });
        sendJSON(res, result.status === "source_changed" || result.status === "target_conflict" ? 409 : result.status === "not_found" ? 404 : 200, result); return true;
      }
      const id = typeof body.id === "string" ? body.id.trim() : "";
      if (!id) { sendJSON(res, 400, { error: "id is required" }); return true; }
      const current = await client.inspectAtomic({ id, scope, projectId });
      if (!current) { sendJSON(res, 404, { error: "Memory not found in requested scope" }); return true; }
      if (body.confirm !== true) { sendJSON(res, 400, { error: "Review transitions require confirm=true" }); return true; }
      if (typeof body.expectedUpdatedAt !== "string" || !body.expectedUpdatedAt.trim()) { sendJSON(res, 400, { error: "expectedUpdatedAt is required" }); return true; }
      let matches = false; try { matches = new Date(body.expectedUpdatedAt).toISOString() === new Date(String(current.metadata.updatedAt || "")).toISOString(); } catch {}
      if (!matches) { sendJSON(res, 409, { status: "conflict", currentUpdatedAt: current.metadata.updatedAt }); return true; }
      if (action === "mark_conflicted" || action === "resolve_conflict") {
        const withId = typeof body.withId === "string" ? body.withId.trim() : "";
        if (!withId || withId === id) { sendJSON(res, 400, { error: "A different withId is required for pair review" }); return true; }
        const peer = await client.inspectAtomic({ id: withId, scope, projectId });
        if (!peer) { sendJSON(res, 404, { error: "Conflict peer not found in the same scope" }); return true; }
        const result = action === "mark_conflicted"
          ? await client.reviewAtomicConflictPair({ first: { id, expectedUpdatedAt: body.expectedUpdatedAt }, second: { id: withId, expectedUpdatedAt: String(peer.metadata.updatedAt || "") }, scope, projectId, reviewedBy: "owner-api", reason: String(body.reason || "Owner API confirmed conflicting assertions") })
          : await client.resolveAtomicConflictPair({ first: { id, expectedUpdatedAt: body.expectedUpdatedAt }, second: { id: withId, expectedUpdatedAt: String(peer.metadata.updatedAt || "") }, scope, projectId, reviewedBy: "owner-api" });
        sendJSON(res, result.status === "conflict" ? 409 : result.status === "not_found" ? 404 : 200, result); return true;
      }
      if (!["verify", "quarantine", "unquarantine"].includes(action)) { sendJSON(res, 400, { error: "Unsupported review action" }); return true; }
      const result = await client.reviewAtomic({ id, scope, projectId, expectedUpdatedAt: body.expectedUpdatedAt, action: action as any, reason: String(body.reason || "Owner API review"), reviewedBy: "owner-api" });
      sendJSON(res, result.status === "conflict" ? 409 : result.status === "not_found" ? 404 : 200, result);
    } catch (err: any) { sendJSON(res, 500, { error: err.message || String(err) }); }
    return true;
  }

  // Retention API is preview-first. Marking stale never deletes the underlying record.
  if (pathname === "/api/memory/retention-review" && req.method === "POST") {
    try {
      const body = JSON.parse(await readBody(req) || "{}");
      const action = String(body.action || "preview");
      const workspace = resolveWorkspacePath(req) || lastActiveWorkspace || process.cwd();
      const projectId = getRMemoryProjectId(workspace);
      const client = getRMemoryClient();
      if (action === "preview") {
        const exported = await client.exportAtomic({ projectId, includeGlobal: true, limit: 500 });
        const preview = previewMemoryRetention(exported.items as any[], { limit: Math.max(1, Math.min(500, Number(body.limit) || 100)) });
        sendJSON(res, 200, { mode: "preview_only", ...preview, exportTruncated: exported.truncated, note: "No records were changed or deleted." }); return true;
      }
      if (action !== "mark_stale") { sendJSON(res, 400, { error: "action must be preview or mark_stale" }); return true; }
      const id = typeof body.id === "string" ? body.id.trim() : "";
      const scope: "project" | "global" = body.scope === "global" ? "global" : "project";
      if (!id) { sendJSON(res, 400, { error: "id is required" }); return true; }
      if (body.confirm !== true) { sendJSON(res, 400, { error: "mark_stale requires confirm=true after preview" }); return true; }
      const current = await client.inspectAtomic({ id, scope, projectId });
      if (!current) { sendJSON(res, 404, { error: "Memory not found in requested scope" }); return true; }
      const eligible = previewMemoryRetention([{ id: current.id, content: current.content, scope: current.scope, metadata: current.metadata }], { limit: 1 });
      if (!eligible.items.some(item => item.id === id && item.scope === scope)) { sendJSON(res, 422, { error: "Memory is not eligible for type-aware retention marking" }); return true; }
      const result = await client.markAtomicStale({ id, scope, projectId, expectedUpdatedAt: String(body.expectedUpdatedAt || ""), reason: String(body.reason || "retention_review") });
      sendJSON(res, result.status === "conflict" ? 409 : result.status === "not_found" ? 404 : result.status === "needs_migration" ? 422 : 200, result); return true;
    } catch (err: any) { sendJSON(res, 500, { error: err.message || String(err) }); }
    return true;
  }

 // Memory: search atomic rmemory + shared memory
  if (pathname === "/api/memory/search" && req.method === "GET") {
    try {
      const query = parsedUrl.searchParams.get("query") || "";
      const requestedScope = parsedUrl.searchParams.get("scope") || "all";
      const scope: "all" | "project" | "global" = requestedScope === "project" || requestedScope === "global" ? requestedScope : "all";
      const memoryWorkspace = resolveWorkspacePath(req) || lastActiveWorkspace || process.cwd();
      const activeProjectPath = getNormalizedProjectPath(memoryWorkspace);
      const projectId = getRMemoryProjectId(memoryWorkspace);
      const isActive = await isRmemoryActive();
      let memory: any[] = [];
      let memoryRecall: Record<string, unknown> = { status: query ? "unavailable" : "not_queried", scopedCount: 0, injectedCount: 0, withheldCount: 0, crossScopeRejectedCount: 0, conflictPairCount: 0 };
      if (isActive && query) {
        const client = getRMemoryClient();
        try {
          const result = await client.searchAtomic({ query, limit: 50, projectId });
          const filtered = filterEligibleMemoryRecords((result.items || []) as any[], { projectId, scope });
          memory = filtered.items;
          memoryRecall = { status: filtered.withheldCount > 0 ? (filtered.conflictPairCount > 0 ? "conflict" : "partial") : (memory.length ? "ok" : "empty"),
            scopedCount: filtered.scopedCount, injectedCount: memory.length, withheldCount: filtered.withheldCount,
            crossScopeRejectedCount: filtered.crossScopeRejectedCount, conflictPairCount: filtered.conflictPairCount };
          if (filtered.withheldCount === 0 && filtered.crossScopeRejectedCount === 0 && !memory.length) memoryRecall.status = "empty";
        } catch {}
      }
      let sharedMemory: any[] = [];
      try {
        const sharedMemPath = path.join(getRootConfigDir(), "shared-memory.json");
        if (fs.existsSync(sharedMemPath)) {
          const raw = fs.readFileSync(sharedMemPath, "utf-8");
          const allShared = JSON.parse(raw);
          if (Array.isArray(allShared)) {
            sharedMemory = allShared.filter((e: any) => isSharedMemoryVisible(e, scope, activeProjectPath));
            if (query) {
              const q = query.toLowerCase();
              sharedMemory = sharedMemory.filter((e: any) =>
                (e.key && e.key.toLowerCase().includes(q)) ||
                (e.value && e.value.toLowerCase().includes(q))
              );
            }
          }
        }
      } catch {}
      sendJSON(res, 200, { memory, sharedMemory, memoryRecall });
    } catch (err: any) {
      sendJSON(res, 500, { error: err.message || String(err) });
    }
    return true;
  }

  // Memory: save atomic memory
  if (pathname === "/api/memory/save" && req.method === "POST") {
    try {
      const body = await readBody(req);
      const data = JSON.parse(body);
      const client = getRMemoryClient();
      const isActive = await isRmemoryActive();
      if (!isActive) {
        sendJSON(res, 200, { success: false, error: "RMemory not enabled" });
        return true;
      }
      const { id, content, type, scope: memScope, key, value } = data;
      if (key && value) {
        const memoryWorkspace = resolveWorkspacePath(req) || lastActiveWorkspace || process.cwd();
        upsertSharedMemoryEntry({ key: String(key), value: String(value), source: "api", scope: memScope, workspace: memoryWorkspace });
        sendJSON(res, 200, { success: true });
      } else if (id && content) {
        const memoryWorkspace = resolveWorkspacePath(req) || lastActiveWorkspace || process.cwd();
        await saveScopedAtomicMemory(client, {
          id: String(id), content: String(content), type: typeof type === "string" ? type : undefined,
          scope: memScope, projectId: getRMemoryProjectId(memoryWorkspace), source: "api_memory_save",
        });
        sendJSON(res, 200, { success: true });
      } else {
        sendJSON(res, 400, { error: "Missing id+content or key+value" });
      }
    } catch (err: any) {
      sendJSON(res, 500, { error: err.message || String(err) });
    }
    return true;
  }

  // Memory: generic get (list/search all)
  if (pathname === "/api/memory" && req.method === "GET") {
    try {
      const query = (parsedUrl.searchParams.get("query") || "").trim();
      const requestedScope = parsedUrl.searchParams.get("scope") || "all";
      const scope = requestedScope === "project" || requestedScope === "global" ? requestedScope : "all";
      const memoryWorkspace = resolveWorkspacePath(req) || lastActiveWorkspace || process.cwd();
      const projectId = getRMemoryProjectId(memoryWorkspace);
      const isActive = await isRmemoryActive();
      let memory: any[] = [];
      let memoryRecall: Record<string, unknown> = { status: isActive ? "empty" : "unavailable", scopedCount: 0, injectedCount: 0, withheldCount: 0, crossScopeRejectedCount: 0, conflictPairCount: 0 };
      if (isActive) {
        const client = getRMemoryClient();
        try {
          const snapshot = query
            ? await client.searchAtomic({ query, limit: 50, projectId })
            : await client.exportAtomic({ projectId, includeGlobal: scope !== "project", limit: 50 });
          const items = Array.isArray(snapshot.items) ? snapshot.items : [];
          const filtered = filterEligibleMemoryRecords(items as any[], { projectId, scope });
          memory = filtered.items;
          memoryRecall = { status: filtered.withheldCount > 0 ? (filtered.conflictPairCount > 0 ? "conflict" : "partial") : (memory.length ? "ok" : "empty"),
            scopedCount: filtered.scopedCount, injectedCount: memory.length, withheldCount: filtered.withheldCount,
            crossScopeRejectedCount: filtered.crossScopeRejectedCount, conflictPairCount: filtered.conflictPairCount };
        } catch {}
      }
      let sharedMemory: any[] = [];
      try {
        const sharedMemPath = path.join(getRootConfigDir(), "shared-memory.json");
        if (fs.existsSync(sharedMemPath)) {
          const raw = fs.readFileSync(sharedMemPath, "utf-8");
          const allShared = JSON.parse(raw);
          if (Array.isArray(allShared)) {
            sharedMemory = allShared.filter((e: any) => isSharedMemoryVisible(e, scope, getNormalizedProjectPath(memoryWorkspace)));
            if (query) {
              const q = query.toLowerCase();
              sharedMemory = sharedMemory.filter((e: any) =>
                (e.key && e.key.toLowerCase().includes(q)) ||
                (e.value && e.value.toLowerCase().includes(q))
              );
            }
          }
        }
      } catch {}
      sendJSON(res, 200, { memory, sharedMemory, memoryRecall });
    } catch (err: any) {
      sendJSON(res, 500, { error: err.message || String(err) });
    }
    return true;
  }

  // Memory: generic post (save)
  if (pathname === "/api/memory" && req.method === "POST") {
    try {
      const body = await readBody(req);
      const data = JSON.parse(body);
      const { id, content, scope: memScope, key, value } = data;
      const isActive = await isRmemoryActive();
      if (key && value) {
        const memoryWorkspace = resolveWorkspacePath(req) || lastActiveWorkspace || process.cwd();
        upsertSharedMemoryEntry({ key: String(key), value: String(value), source: "api", scope: memScope, workspace: memoryWorkspace });
        sendJSON(res, 200, { success: true });
      } else if (isActive && id && content) {
        const client = getRMemoryClient();
        const memoryWorkspace = resolveWorkspacePath(req) || lastActiveWorkspace || process.cwd();
        await saveScopedAtomicMemory(client, {
          id: String(id), content: String(content), type: typeof data.type === "string" ? data.type : undefined,
          scope: memScope, projectId: getRMemoryProjectId(memoryWorkspace), source: "api_memory_post",
        });
        sendJSON(res, 200, { success: true });
      } else {
        sendJSON(res, 400, { error: "Missing id+content or key+value" });
      }
    } catch (err: any) {
      sendJSON(res, 500, { error: err.message || String(err) });
    }
    return true;
  }
  if (pathname === "/api/memory/delete" && req.method === "DELETE") {
    try {
      const body = await readBody(req);
      const data = JSON.parse(body || "{}");
      if (data.confirm !== true) {
        sendJSON(res, 400, { success: false, error: "Deletion requires explicit confirmation: set confirm=true." });
        return true;
      }
      const scope = data.scope === undefined ? "project" : data.scope;
      if (scope !== "project" && scope !== "global") {
        sendJSON(res, 400, { success: false, error: "scope must be project or global; global deletion requires explicit scope=global." });
        return true;
      }
      const rawIds: unknown[] = Array.isArray(data.ids) ? data.ids : (data.id ? [data.id] : []);
      const ids: string[] = Array.from(new Set<string>(rawIds.filter((id: unknown): id is string => typeof id === "string" && id.trim().length > 0))).slice(0, 100);
      if (ids.length === 0) {
        sendJSON(res, 400, { success: false, error: "Provide id or ids (maximum 100 logical memory IDs)." });
        return true;
      }
      const memoryWorkspace = resolveWorkspacePath(req) || lastActiveWorkspace || process.cwd();
      const projectId = getRMemoryProjectId(memoryWorkspace);
      const client = getRMemoryClient();
      const results = await Promise.all(ids.map(async (id: string) => ({
        id,
        deleted: await client.deleteAtomicScoped({ id, scope, projectId }),
      })));
      sendJSON(res, 200, {
        success: true,
        scope,
        deletedIds: results.filter((result) => result.deleted).map((result) => result.id),
        notFoundIds: results.filter((result) => !result.deleted).map((result) => result.id),
      });
    } catch (err: any) {
      sendJSON(res, 500, { error: err.message || String(err) });
    }
    return true;
  }

  // Helper: derive active provider profile id from active preset's main tier
  const deriveActiveProviderId = (): string => {
    try {
      const preset = getActivePreset<any>("single");
      const tier = preset.models?.superagent;
      return tier?.providerProfileId || "";
    } catch { return ""; }
  };

  // Fetch Config (full snapshot: settings, providers, presets, activePresetId)
  if (pathname === "/api/config" && req.method === "GET") {
    const settings = getSettings();
    const config = loadModelConfig();
    const configSingle: any[] = getPresets("single") || [];
    let cliSingle: any[] = [];
    try {
      cliSingle = getModelPresets("single") || [];
    } catch (e) {}

    syncPresetsToModelConfig();
    const mergePresets = (configList: any[], cliList: any[]) => {
      const map = new Map<string, any>();
      for (const p of configList) {
        if (p && (p.name || p.id)) {
          const key = (p.id || p.name).toLowerCase();
          map.set(key, { ...p, id: p.id || p.name });
        }
      }
      for (const p of cliList) {
        if (p && p.name) {
          const key = (p.id || p.name).toLowerCase();
          const structured = convertModelPresetToJSON(p, "single");
          const existing = map.get(key) || {};
          map.set(key, {
            ...existing,
            ...structured,
            id: structured.id,
            name: p.name,
            description: p.description || existing.description || "",
            models: structured.models,
          });
        }
      }
      return Array.from(map.values());
    };

    const singlePresets = mergePresets(configSingle, cliSingle);
    const activeSinglePresetId = getActivePresetId("single");
    const trustedDirectories = getTrustedDirectories();
    sendJSON(res, 200, {
      settings,
      superagentVersion: getSuperAgentVersion(),
      providers: (config.providers || []).map((p: any) => ({ ...p, apiKey: maskApiKey(p.apiKey) })),    // ALL providers with masked keys
      presets: { single: singlePresets },
      activePresetId: { single: activeSinglePresetId },
      activeProviderProfileId: deriveActiveProviderId(),
      trustedDirectories
    });
    return true;
  }

  // Update Config (settings + active preset switching)
  if (pathname === "/api/config" && req.method === "POST") {
    try {
      const bodyStr = await readBody(req);
      const body = JSON.parse(bodyStr || "{}");
      if (body.settings) updateSettings(body.settings);
      if (body.activePresetId) {
        const activePreset = typeof body.activePresetId === "string"
          ? body.activePresetId
          : body.activePresetId.single;
        if (activePreset) applyModelPreset(activePreset, "single", true);
      }
      sendJSON(res, 200, { success: true });
    } catch (err: any) {
      sendJSON(res, 400, { success: false, error: err.message || String(err) });
    }
    return true;
  }

  // Set Active Preset
  if (pathname === "/api/config/active-preset" && req.method === "POST") {
    try {
      const bodyStr = await readBody(req);
      const { presetId } = JSON.parse(bodyStr || "{}");
      if (!presetId) {
        sendJSON(res, 400, { error: "presetId is required" });
        return true;
      }
      applyModelPreset(presetId, "single", true);
      sendJSON(res, 200, {
        success: true,
        activePresetId: {
          single: getActivePresetId("single")
        },
        activeProviderProfileId: deriveActiveProviderId()
      });
    } catch (err: any) {
      sendJSON(res, 400, { success: false, error: err.message || String(err) });
    }
    return true;
  }

  // Save/Update a Preset
  if (pathname === "/api/config/preset" && req.method === "POST") {
    try {
      const bodyStr = await readBody(req);
      const { preset } = JSON.parse(bodyStr || "{}");
      if (!preset?.name) {
        sendJSON(res, 400, { error: "preset.name is required" });
        return true;
      }
      const presetId = (preset.id || preset.name).toLowerCase().replace(/\s+/g, "-");
      const jsonPreset = {
        id: presetId,
        name: preset.name,
        description: preset.description || "Custom model preset.",
        models: preset.models || {}
      };
      savePreset("single", jsonPreset);
      // CLI compat: convert structured models to MODEL_* flat format for model-presets.json
      try {
        const raw = preset.models || {};
        const fmtTier = (tier: any): string => {
          if (!tier?.model) return "";
          return tier.providerProfileId ? `${tier.providerProfileId}@${tier.model}` : tier.model;
        };
        const cliModels: Record<string, string> = {};
        const sv = fmtTier(raw.superagent); if (sv) cliModels.MODEL_SINGLE_SUPERAGENT = sv;
        const dv = fmtTier(raw.subagentDefault); if (dv) cliModels.MODEL_SINGLE_SUBAGENT = dv;
        for (const [k, v] of Object.entries(raw.subagentDetails || {})) {
          const fv = fmtTier(v); if (fv) cliModels[`MODEL_SINGLE_SUBAGENT_${k.toUpperCase()}`] = fv;
        }
        if (Object.keys(cliModels).length > 0) saveModelPreset(preset.name, preset.description || "", cliModels, "single");
      } catch {}
      const singlePresets = getPresets("single");
      sendJSON(res, 200, {
        success: true,
        presets: { single: singlePresets },
        activePresetId: { single: getActivePresetId("single") }
      });
    } catch (err: any) {
      sendJSON(res, 400, { success: false, error: err.message || String(err) });
    }
    return true;
  }

  // Delete a Preset
  if (pathname.startsWith("/api/config/preset/") && req.method === "DELETE") {
    try {
      const parts = pathname.replace("/api/config/preset/", "").split("/");
      const presetId = decodeURIComponent(parts[1] || "");
      if (!presetId) {
        sendJSON(res, 400, { error: "preset id is required" });
        return true;
      }
      deletePreset("single", presetId);
      // Resolve preset name from model-config.json for model-presets.json cleanup
      try {
        const cfg = loadModelConfig();
        const match = (cfg.presets.single as any[]).find(
          (p) => p.id?.toLowerCase() === presetId.toLowerCase() || p.name?.toLowerCase() === presetId.toLowerCase()
        );
        const nameToDelete = match?.name || presetId;
        deleteModelPreset(nameToDelete, "single");
      } catch {}
      const singlePresets = getPresets("single");
      sendJSON(res, 200, {
        success: true,
        presets: { single: singlePresets },
        activePresetId: { single: getActivePresetId("single") }
      });
    } catch (err: any) {
      sendJSON(res, 400, { success: false, error: err.message || String(err) });
    }
    return true;
  }

  // Save/Update a Provider Profile
  if (pathname === "/api/config/provider" && req.method === "POST") {
    try {
      const bodyStr = await readBody(req);
      const { provider } = JSON.parse(bodyStr || "{}");
      if (!provider?.id || !provider?.name) {
        sendJSON(res, 400, { error: "provider.id and provider.name are required" });
        return true;
      }
      let apiKey = (provider.apiKey || "").trim();
      if (apiKey && isMaskedApiKey(apiKey)) {
        // Client echoed a masked key back — preserve the stored real key
        const existing = (loadModelConfig().providers || []).find((p: any) => p.id === provider.id);
        apiKey = existing?.apiKey || "";
      }
      addProvider({
        id: provider.id,
        name: provider.name,
        provider: provider.type || provider.provider || "openai",
        apiKey,
        baseUrl: provider.baseUrl || ""
      });
      const config = loadModelConfig();
      sendJSON(res, 200, {
        success: true,
        providers: (config.providers || []).map((p: any) => ({ ...p, apiKey: maskApiKey(p.apiKey) })),
        activeProviderProfileId: deriveActiveProviderId()
      });
    } catch (err: any) {
      sendJSON(res, 400, { success: false, error: err.message || String(err) });
    }
    return true;
  }

  // Delete a Provider Profile
  if (pathname.startsWith("/api/config/provider/") && req.method === "DELETE") {
    try {
      const providerId = decodeURIComponent(pathname.replace("/api/config/provider/", ""));
      if (!providerId) {
        sendJSON(res, 400, { error: "provider id is required" });
        return true;
      }
      removeProvider(providerId);
      const config = loadModelConfig();
      sendJSON(res, 200, {
        success: true,
        providers: (config.providers || []).map((p: any) => ({ ...p, apiKey: maskApiKey(p.apiKey) })),
        activeProviderProfileId: (config as any).activeProviderProfileId || ""
      });
    } catch (err: any) {
      sendJSON(res, 400, { success: false, error: err.message || String(err) });
    }
    return true;
  }

  // Set Active Provider Profile
  if (pathname === "/api/config/active-provider" && req.method === "POST") {
    try {
      const bodyStr = await readBody(req);
      const { providerId } = JSON.parse(bodyStr || "{}");
      if (!providerId) {
        sendJSON(res, 400, { error: "providerId is required" });
        return true;
      }
      switchActiveProvider(providerId);
      sendJSON(res, 200, {
        success: true,
        activeProviderProfileId: providerId
      });
    } catch (err: any) {
      sendJSON(res, 400, { success: false, error: err.message || String(err) });
    }
    return true;
  }

  // Fetch Provider Models (live from provider API)
  if (pathname === "/api/config/provider-models" && req.method === "GET") {
    const parsedQs = new URL("http://localhost" + req.url!).searchParams;
    const providerId = parsedQs.get("providerId") || "";
    try {
      const config = loadModelConfig();
      const providers = config.providers || [];
      const provider = (providerId ? providers.find((p: any) => p.id === providerId) : null) || providers[0];

      const DEFAULT_PROVIDER_MODELS: Record<string, string[]> = {
        openai: ["gpt-4o", "gpt-4o-mini", "o1", "o1-mini", "o3-mini", "gpt-4-turbo"],
        anthropic: ["claude-3-5-sonnet-20241022", "claude-3-5-haiku-20241022", "claude-3-opus-20240229"],
        gemini: ["gemini-2.5-flash", "gemini-2.5-pro", "gemini-1.5-flash", "gemini-1.5-pro"],
        deepseek: ["deepseek-chat", "deepseek-coder", "deepseek-reasoner"],
        openrouter: ["anthropic/claude-3.5-sonnet", "openai/gpt-4o", "google/gemini-2.5-flash", "deepseek/deepseek-r1"],
        groq: ["llama-3.3-70b-versatile", "llama-3.1-8b-instant", "mixtral-8x7b-32768", "deepseek-r1-distill-llama-70b"],
        mistral: ["mistral-large-latest", "mistral-small-latest", "codestral-latest"],
        ollama: ["llama3.2", "qwen2.5-coder", "deepseek-r1", "mistral", "phi4", "codellama"],
        azure: ["gpt-4o", "gpt-4o-mini"],
        tokenrouter: ["gpt-4o-mini", "claude-3-5-haiku-20241022"],
        commandcode: ["gpt-4o-mini", "claude-3-5-haiku-20241022"],
        zenmux: ["gpt-4o-mini", "claude-3-5-haiku-20241022"],
        kilo: ["openai/gpt-4o-mini", "anthropic/claude-3.5-sonnet", "google/gemini-2.5-flash", "deepseek/deepseek-r1"]
      };

      if (!provider) {
        sendJSON(res, 200, { models: DEFAULT_PROVIDER_MODELS.openai, providerType: "openai", isRealFetched: false });
        return true;
      }

      const providerType = ((provider as any).provider || (provider as any).type || "openai").toLowerCase();
      const defaultModels = DEFAULT_PROVIDER_MODELS[providerType] || DEFAULT_PROVIDER_MODELS.openai;
      const apiKey = (provider.apiKey || "").trim();
      let baseUrl = (provider.baseUrl || "").trim().replace(/\/+$/, "");
      let fetchedModels: string[] = [];
      let isRealFetched = false;
      let fetchError: string | undefined;

      const controller = new AbortController();
      const tid = setTimeout(() => controller.abort(), 5000);
      try {
        if (providerType === "ollama") {
          const url = baseUrl ? (baseUrl.endsWith("/api/tags") ? baseUrl : `${baseUrl}/api/tags`) : "http://localhost:11434/api/tags";
          const r = await fetch(url, { signal: controller.signal });
          if (r.ok) { const d: any = await r.json(); if (Array.isArray(d.models)) { fetchedModels = d.models.map((m: any) => m.name || m.model).filter(Boolean); isRealFetched = fetchedModels.length > 0; } }
        } else if (providerType === "anthropic") {
          if (apiKey) {
            const url = baseUrl ? `${baseUrl}/v1/models` : "https://api.anthropic.com/v1/models";
            const r = await fetch(url, { headers: { "x-api-key": apiKey, "anthropic-version": "2023-06-01" }, signal: controller.signal });
            if (r.ok) { const d: any = await r.json(); const raw = Array.isArray(d.data) ? d.data : (Array.isArray(d.models) ? d.models : []); fetchedModels = raw.map((m: any) => m.id || m.name).filter(Boolean); isRealFetched = fetchedModels.length > 0; }
          }
        } else if (providerType === "gemini") {
          if (apiKey) {
            const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models?key=${apiKey}`, { signal: controller.signal });
            if (r.ok) { const d: any = await r.json(); if (Array.isArray(d.models)) { fetchedModels = d.models.map((m: any) => (m.name || "").replace(/^models\//, "")).filter((n: string) => n && n.includes("gemini")); isRealFetched = fetchedModels.length > 0; } }
          }
        } else {
          if (apiKey || providerType === "custom") {
            if (!baseUrl) {
              if (providerType === "openai") baseUrl = "https://api.openai.com/v1";
              else if (providerType === "deepseek") baseUrl = "https://api.deepseek.com/v1";
              else if (providerType === "openrouter") baseUrl = "https://openrouter.ai/api/v1";
              else if (providerType === "groq") baseUrl = "https://api.groq.com/openai/v1";
              else if (providerType === "mistral") baseUrl = "https://api.mistral.ai/v1";
              else if (providerType === "tokenrouter") baseUrl = "https://tokenrouter.me/v1";
              else if (providerType === "commandcode") baseUrl = "https://api.commandcode.ai/v1";
              else if (providerType === "zenmux") baseUrl = "https://zenmux.ai/api/v1";
              else if (providerType === "kilo") baseUrl = "https://api.kilo.ai/api/gateway";
            }
            if (baseUrl) {
              const url = baseUrl.endsWith("/models") ? baseUrl : `${baseUrl}/models`;
              const headers: Record<string, string> = {};
              if (apiKey) headers["Authorization"] = `Bearer ${apiKey}`;
              if (providerType === "azure") headers["api-key"] = apiKey;
              const r = await fetch(url, { headers, signal: controller.signal });
              if (r.ok) { const d: any = await r.json(); const raw = Array.isArray(d.data) ? d.data : (Array.isArray(d.models) ? d.models : []); fetchedModels = raw.map((m: any) => m.id || m.name).filter(Boolean); isRealFetched = fetchedModels.length > 0; }
              else { fetchError = `${providerType} API returned HTTP ${r.status}`; }
            }
          }
        }
      } catch (e: any) {
        fetchError = e.name === "AbortError" ? "Provider request timed out (5s)" : e.message;
      } finally { clearTimeout(tid); }

      const combined = isRealFetched ? Array.from(new Set([...fetchedModels, ...defaultModels])) : defaultModels;
      sendJSON(res, 200, { models: combined, providerType, isRealFetched, error: fetchError });
    } catch (err: any) {
      sendJSON(res, 200, { models: [], providerType: "openai", isRealFetched: false, error: err.message });
    }
    return true;
  }

  // Switch workspace
  if (pathname === "/api/switch-workspace" && req.method === "POST") {
    const bodyStr = await readBody(req);
    const body = JSON.parse(bodyStr || "{}");
    const { workspace } = body;
    if (!workspace) {
      sendJSON(res, 400, { error: "workspace path is required" });
      return true;
    }
    const targetWorkspace = (workspace.startsWith("ssh:") || workspace.startsWith("ssh://") || workspace.startsWith("chain:"))
      ? workspace
      : path.resolve(workspace);
    if (!targetWorkspace.startsWith("ssh:") && !targetWorkspace.startsWith("chain:")) {
      const { isFilesystemRootPath } = await import("./core/utils/serverSecurity.js");
      if (isFilesystemRootPath(targetWorkspace)) {
        sendJSON(res, 400, { error: "A filesystem root cannot be trusted as a workspace." });
        return true;
      }
    }
    addTrustedDirectory(targetWorkspace);
    await ensureDirectoryTrusted(targetWorkspace);

    const targetMode = "single";
    const targetClientMode = resolveClientMode(req, body, serverDefaultClientMode);
    const reqSessionId = body?.sessionId || body?.id || parsedUrl.searchParams.get("sessionId");

    let session: any = null;
    if (reqSessionId) {
      session = activeSessions.get(`${targetClientMode}:${reqSessionId}`) || null;
      if (!session) {
        for (const sess of activeSessions.values()) {
          if (sess.sessionId === reqSessionId && sess.clientMode === targetClientMode) {
            session = sess;
            break;
          }
        }
      }
    }

    if (session && (!sameChatWorkspace(session.workspace, targetWorkspace) ||
        session.mode !== targetMode)) {
      sendJSON(res, 409, { error: "Chat session belongs to another workspace or mode." });
      return true;
    }
    if (!session) {
      if (reqSessionId) {
        const saved = loadSessionFromDb(reqSessionId).session;
        if (saved?.workingDirectory && !sameChatWorkspace(saved.workingDirectory, targetWorkspace)) {
          sendJSON(res, 409, { error: "Chat history belongs to a different workspace." });
          return true;
        }
        if (process.env.SUPERAGENT_CORE_WORKER === "1") {
          try {
            if (readCoreAgentSessionReceipt(reqSessionId) || saved) {
              sendJSON(res, 409, { error: "Existing session requires explicit /api/init resume with verified history" });
              return true;
            }
          } catch {
            sendJSON(res, 503, { error: "Session receipt integrity check failed" });
            return true;
          }
        }
      }
      const sessionId = reqSessionId || generateSessionId();
      const agent = await createAgentForMode(targetWorkspace, targetMode, targetClientMode);
      agent.sessionId = sessionId;
      (agent as any).currentHistoryFilePath = agent.resolveHistoryFilePath(sessionId);

      let historyError = false;
      try { await agent.loadHistory(sessionId); }
      catch (e) {
        historyError = true;
        console.debug("[serverRoutes] loadHistory failed:", (e as Error)?.message);
      }
      if (process.env.SUPERAGENT_CORE_WORKER === "1") {
        if (historyError || agent.sessionId !== sessionId) {
          sendJSON(res, 503, { error: "Session init history verification failed" });
          return true;
        }
        try {
          writeCoreAgentSessionReceipt({
            sessionId, workspace: targetWorkspace, mode: targetMode,
            clientMode: targetClientMode,
          });
        } catch {
          sendJSON(res, 503, { error: "Durable session registration failed" });
          return true;
        }
      }
      session = {
        agent,
        workspace: targetWorkspace,
        mode: targetMode,
        clientMode: targetClientMode,
        sessionId,
        isCliSession: false,
        lastActiveTime: Date.now()
      };
      activeSessions.set(`${targetClientMode}:${sessionId}`, session);
    }

    setLastActiveWorkspace(targetWorkspace);
    sendJSON(res, 200, {
      success: true,
      sessionId: session.sessionId,
      workspace: targetWorkspace,
      mode: session.mode,
      clientMode: session.clientMode
    });
    return true;
  }

  // ─── MCP Server Config CRUD ─────────────────────────────────────────────────

  // List MCP servers + connection status
  if (pathname === "/api/config/mcp" && req.method === "GET") {
    const config = loadModelConfig();
    const mcpServers = config.mcpServers || {};
    let statusMap: Record<string, { status: string; tools: string[]; error?: string }> = {};
    try {
      const { connectedServers } = await import("./core/mcp/McpManager.js");
      for (const [name, srv] of connectedServers.entries()) {
        statusMap[name] = { status: srv.status, tools: srv.tools, error: srv.error };
      }
    } catch {}
    const servers = Object.entries(mcpServers).map(([name, cfg]) => ({
      name,
      transport: (cfg.transport === "http" || cfg.transport === "streamable-http") ? cfg.transport : (cfg.transport || "stdio"),
      ...( "url" in cfg
        ? { url: cfg.url, headersFromEnv: cfg.headersFromEnv || {}, oauth: cfg.oauth || false }
        : { command: cfg.command, args: cfg.args || [], env: cfg.env || {} }),
      disabled: cfg.disabled || false,
      ...(statusMap[name.trim().toLowerCase()] || { status: "not-connected", tools: [] })
    }));
    sendJSON(res, 200, { success: true, servers });
    return true;
  }

  // Add / update a MCP server
  if (pathname === "/api/config/mcp" && req.method === "POST") {
    try {
      const bodyStr = await readBody(req);
      const { name, transport, url, headersFromEnv, oauth, command, args, env, disabled } = JSON.parse(bodyStr || "{}");
      if (!name) {
        sendJSON(res, 400, { error: "name is required" });
        return true;
      }
      let entry: any;
      if (transport === "http" || transport === "streamable-http") {
        let parsedUrl: URL;
        try { parsedUrl = new URL(url); } catch {
          sendJSON(res, 400, { error: "a valid absolute HTTP(S) url is required for remote MCP servers" });
          return true;
        }
        if (parsedUrl.protocol !== "https:" && parsedUrl.protocol !== "http:") {
          sendJSON(res, 400, { error: "remote MCP url must use http or https" });
          return true;
        }
        if (headersFromEnv !== undefined && (!headersFromEnv || typeof headersFromEnv !== "object" || Array.isArray(headersFromEnv) ||
          Object.values(headersFromEnv).some((value: unknown) => typeof value !== "string" || !value.trim()))) {
          sendJSON(res, 400, { error: "headersFromEnv must map header names to environment variable names" });
          return true;
        }
        entry = { transport, url: parsedUrl.toString(), headersFromEnv: headersFromEnv || {}, oauth: Boolean(oauth) };
      } else {
        if (!command || typeof command !== "string") {
          sendJSON(res, 400, { error: "command is required for stdio MCP servers" });
          return true;
        }
        entry = { transport: "stdio", command, args: Array.isArray(args) ? args : [] };
        if (env && Object.keys(env).length > 0) entry.env = env;
      }
      if (disabled !== undefined) entry.disabled = Boolean(disabled);
      mutateModelConfig((config) => {
        if (!config.mcpServers) config.mcpServers = {};
        config.mcpServers[name] = entry;
      });
      const config = loadModelConfig();
      sendJSON(res, 200, { success: true, mcpServers: config.mcpServers || {} });
    } catch (err: any) {
      sendJSON(res, 400, { success: false, error: err.message || String(err) });
    }
    return true;
  }

  // Reload (close all + reinit) MCP servers
  if (pathname === "/api/config/mcp/reload" && req.method === "POST") {
    try {
      const { closeMcpServers, initMcpServers, connectedServers } = await import("./core/mcp/McpManager.js");
      await closeMcpServers();
      await initMcpServers();
      const servers = Array.from(connectedServers.entries()).map(([name, srv]) => ({
        name, status: srv.status, tools: srv.tools, error: srv.error
      }));
      sendJSON(res, 200, { success: true, servers });
    } catch (err: any) {
      sendJSON(res, 400, { success: false, error: err.message || String(err) });
    }
    return true;
  }

  // Delete a MCP server
  if (pathname.startsWith("/api/config/mcp/") && req.method === "DELETE") {
    try {
      const name = decodeURIComponent(pathname.replace("/api/config/mcp/", ""));
      if (!name) {
        sendJSON(res, 400, { error: "MCP server name is required" });
        return true;
      }
      mutateModelConfig((config) => {
        if (config.mcpServers) delete config.mcpServers[name];
      });
      const config = loadModelConfig();
      sendJSON(res, 200, { success: true, mcpServers: config.mcpServers || {} });
    } catch (err: any) {
      sendJSON(res, 400, { success: false, error: err.message || String(err) });
    }
    return true;
  }

  // ─── Session Export / Import ─────────────────────────────────────────────────

  // Export session as JSON or Markdown
  if (pathname.startsWith("/api/history/session/") && pathname.endsWith("/export") && req.method === "GET") {
    const format = (parsedUrl.searchParams.get("format") || "json") as "json" | "markdown";
    const sessionId = decodeURIComponent(pathname.replace("/api/history/session/", "").replace("/export", ""));
    if (!sessionId) {
      sendJSON(res, 400, { error: "Session ID required" });
      return true;
    }
    const content = exportSession(sessionId, format);
    if (!content) {
      sendJSON(res, 404, { error: "Session not found" });
      return true;
    }
    const contentType = format === "markdown" ? "text/markdown; charset=utf-8" : "application/json; charset=utf-8";
    res.writeHead(200, { "Content-Type": contentType });
    res.end(content);
    return true;
  }

  // Import session from JSON body { session, messages }
  if (pathname === "/api/history/import" && req.method === "POST") {
    try {
      const bodyStr = await readBody(req);
      const { session, messages } = JSON.parse(bodyStr || "{}");
      if (!session?.id) {
        sendJSON(res, 400, { error: "session.id is required" });
        return true;
      }
      saveSessionToDb(session, messages || []);
      clearHistoryCache();
      sendJSON(res, 200, { success: true, id: session.id });
    } catch (err: any) {
      sendJSON(res, 400, { success: false, error: err.message || String(err) });
    }
    return true;
  }

  // ─── Trusted Directory Write ─────────────────────────────────────────────────

  // Add a trusted directory
  if (pathname === "/api/config/trusted-directory" && req.method === "POST") {
    try {
      const bodyStr = await readBody(req);
      const { path: dirPath, name } = JSON.parse(bodyStr || "{}");
      if (!dirPath) {
        sendJSON(res, 400, { error: "path is required" });
        return true;
      }
      const { isFilesystemRootPath } = await import("./core/utils/serverSecurity.js");
      if (isFilesystemRootPath(String(dirPath))) {
        sendJSON(res, 400, { error: "A filesystem root cannot be trusted as a workspace." });
        return true;
      }
      addTrustedDirectory(dirPath, name);
      sendJSON(res, 200, { success: true, trustedDirectories: getTrustedDirectories() });
    } catch (err: any) {
      sendJSON(res, 400, { success: false, error: err.message || String(err) });
    }
    return true;
  }

  // Remove trust from a directory
  if (pathname === "/api/config/trusted-directory" && req.method === "DELETE") {
    try {
      const bodyStr = await readBody(req);
      const { path: dirPath } = JSON.parse(bodyStr || "{}");
      if (!dirPath) {
        sendJSON(res, 400, { error: "path is required" });
        return true;
      }
      const resolvedPath = path.resolve(dirPath);
      const wsId = getWorkspaceId(resolvedPath);
      saveWorkspaceToDb({ id: wsId, path: resolvedPath, isTrusted: false });
      sendJSON(res, 200, { success: true, trustedDirectories: getTrustedDirectories() });
    } catch (err: any) {
      sendJSON(res, 400, { success: false, error: err.message || String(err) });
    }
    return true;
  }

  // --- Workspace Chain Endpoints ---
  if (pathname === "/api/workspace/chains" && req.method === "GET") {
    try {
      const workspace = resolveWorkspacePath(req) || lastActiveWorkspace;
      const { getWorkspaceChains } = await import("./core/workspace/WorkspaceChainConfig.js");
      const filterStr = parsedUrl.searchParams.get("filter");
      const filterByWorkspace = filterStr !== "false";
      const chains = getWorkspaceChains(workspace, filterByWorkspace);
      sendJSON(res, 200, { success: true, chains });
    } catch (err: any) {
      sendJSON(res, 500, { success: false, error: err.message || String(err) });
    }
    return true;
  }

  if (pathname === "/api/workspace/chains/active" && req.method === "GET") {
    try {
      const workspace = resolveWorkspacePath(req) || lastActiveWorkspace;
      const { getActiveChainId, getWorkspaceChains } = await import("./core/workspace/WorkspaceChainConfig.js");
      const { workspaceChainManager } = await import("./core/workspace/WorkspaceChainManager.js");
      const matchingChains = getWorkspaceChains(workspace, true);

      let activeChainId: string | null = null;
      let activeChain: any = null;

      if (matchingChains.length > 0) {
        activeChainId = getActiveChainId(workspace);
        if (activeChainId) {
          activeChain = matchingChains.find((c) => c.id === activeChainId) || null;
        }
        if (!activeChain && workspaceChainManager.isChainActive(workspace)) {
          const mgrChain = workspaceChainManager.getActiveChain(workspace);
          if (mgrChain && matchingChains.some((c) => c.id === mgrChain.id)) {
            activeChain = mgrChain;
            activeChainId = mgrChain.id;
          }
        }
        if (!activeChain) {
          activeChain = matchingChains[0];
          activeChainId = activeChain.id;
        }
      }

      const activeNodeId = (activeChain && workspaceChainManager.getActiveNode()?.id) || activeChain?.primaryNodeId || "";
      sendJSON(res, 200, {
        success: true,
        activeChainId: activeChainId || null,
        activeChain: activeChain || null,
        activeNodeId,
        allChains: matchingChains,
      });
    } catch (err: any) {
      sendJSON(res, 500, { success: false, error: err.message || String(err) });
    }
    return true;
  }

  if (pathname === "/api/workspace/chains/active" && req.method === "POST") {
    try {
      const workspace = resolveWorkspacePath(req) || lastActiveWorkspace;
      const bodyStr = await readBody(req);
      const { chainId } = JSON.parse(bodyStr || "{}");
      const { workspaceChainManager } = await import("./core/workspace/WorkspaceChainManager.js");
      if (chainId) {
        await workspaceChainManager.activateChain(chainId, workspace);
      } else {
        await workspaceChainManager.deactivateChain(workspace);
      }
      sendJSON(res, 200, { success: true });
    } catch (err: any) {
      sendJSON(res, 500, { success: false, error: err.message || String(err) });
    }
    return true;
  }

  if (pathname === "/api/workspace/chains" && req.method === "POST") {
    try {
      const bodyStr = await readBody(req);
      const { chainId, name, description, nodes, primaryNodeId } = JSON.parse(bodyStr || "{}");
      const { createWorkspaceChain, updateWorkspaceChain } = await import("./core/workspace/WorkspaceChainConfig.js");
      let chain;
      if (chainId) {
        chain = updateWorkspaceChain(chainId, { name, description, nodes, primaryNodeId });
      } else {
        chain = createWorkspaceChain(name, description, nodes, primaryNodeId);
      }
      sendJSON(res, 200, { success: true, chain });
    } catch (err: any) {
      sendJSON(res, 500, { success: false, error: err.message || String(err) });
    }
    return true;
  }

  if (pathname === "/api/workspace/chains" && req.method === "DELETE") {
    try {
      const bodyStr = await readBody(req);
      const { chainId } = JSON.parse(bodyStr || "{}");
      if (!chainId) {
        sendJSON(res, 400, { success: false, error: "chainId is required" });
        return true;
      }
      const workspace = resolveWorkspacePath(req) || lastActiveWorkspace;
      const { deleteWorkspaceChain } = await import("./core/workspace/WorkspaceChainConfig.js");
      const { workspaceChainManager } = await import("./core/workspace/WorkspaceChainManager.js");
      if (workspaceChainManager.getActiveChain(workspace)?.id === chainId) {
        await workspaceChainManager.deactivateChain(workspace);
      }
      deleteWorkspaceChain(chainId);
      sendJSON(res, 200, { success: true });
    } catch (err: any) {
      sendJSON(res, 500, { success: false, error: err.message || String(err) });
    }
    return true;
  }

  if (pathname === "/api/workspace/chains/nodes" && req.method === "POST") {
    try {
      const bodyStr = await readBody(req);
      const { chainId, node } = JSON.parse(bodyStr || "{}");
      const { addNodeToChain } = await import("./core/workspace/WorkspaceChainConfig.js");
      const updatedChain = addNodeToChain(chainId, node);
      sendJSON(res, 200, { success: true, chain: updatedChain });
    } catch (err: any) {
      sendJSON(res, 500, { success: false, error: err.message || String(err) });
    }
    return true;
  }

  if (pathname === "/api/workspace/chains/nodes" && req.method === "DELETE") {
    try {
      const bodyStr = await readBody(req);
      const { chainId, nodeId } = JSON.parse(bodyStr || "{}");
      const { removeNodeFromChain } = await import("./core/workspace/WorkspaceChainConfig.js");
      const updatedChain = removeNodeFromChain(chainId, nodeId);
      sendJSON(res, 200, { success: true, chain: updatedChain });
    } catch (err: any) {
      sendJSON(res, 500, { success: false, error: err.message || String(err) });
    }
    return true;
  }

  if (pathname === "/api/workspace/chains/switch-node" && req.method === "POST") {
    try {
      const bodyStr = await readBody(req);
      const { nodeId } = JSON.parse(bodyStr || "{}");
      const workspace = resolveWorkspacePath(req) || lastActiveWorkspace;
      const { workspaceChainManager } = await import("./core/workspace/WorkspaceChainManager.js");
      workspaceChainManager.getActiveChain(workspace);
      const success = workspaceChainManager.setActiveNode(nodeId);
      if (success) {
        sendJSON(res, 200, { success: true, activeNodeId: nodeId });
      } else {
        sendJSON(res, 400, { success: false, error: `Failed to set active node to ${nodeId}` });
      }
    } catch (err: any) {
      sendJSON(res, 500, { success: false, error: err.message || String(err) });
    }
    return true;
  }

  if (pathname === "/api/workspace/chains/health" && req.method === "GET") {
    try {
      const workspace = resolveWorkspacePath(req) || lastActiveWorkspace;
      const { workspaceChainManager } = await import("./core/workspace/WorkspaceChainManager.js");
      if (workspaceChainManager.isChainActive(workspace)) {
        const activeChain = workspaceChainManager.getActiveChain(workspace);
        const promises = activeChain!.nodes.map((node) => {
          const healthPromise = workspaceChainManager.getNodeHealth(node.id);
          const timeoutPromise = new Promise((_, reject) =>
            setTimeout(() => reject(new Error("Health check timeout")), 2500)
          );
          return Promise.race([healthPromise, timeoutPromise]).catch((err) => ({
            nodeId: node.id,
            label: node.label,
            type: node.type,
            role: node.role,
            status: "ERROR" as const,
            pingMs: -1,
            osInfo: "Unknown",
            uptime: "Offline",
            ramUsage: "N/A",
            diskUsage: "N/A",
            error: err.message || String(err)
          }));
        });
        const results = await Promise.all(promises);
        const table = await workspaceChainManager.getChainHealth();
        sendJSON(res, 200, { success: true, healthTable: table, healthData: results });
      } else {
        sendJSON(res, 200, { success: true, healthTable: "No active workspace chain.", healthData: [] });
      }
    } catch (err: any) {
      sendJSON(res, 500, { success: false, error: err.message || String(err) });
    }
    return true;
  }

  if (pathname === "/api/workspace/chains/status" && req.method === "GET") {
    try {
      const workspace = resolveWorkspacePath(req) || lastActiveWorkspace;
      const { workspaceChainManager } = await import("./core/workspace/WorkspaceChainManager.js");
      if (workspaceChainManager.isChainActive(workspace)) {
        sendJSON(res, 200, {
          success: true,
          status: workspaceChainManager.getConnectionStatus(),
          activeNodeId: workspaceChainManager.getActiveNodeId()
        });
      } else {
        sendJSON(res, 200, { success: true, status: [], activeNodeId: null });
      }
    } catch (err: any) {
      sendJSON(res, 500, { success: false, error: err.message || String(err) });
    }
    return true;
  }

  // ─── Git Worktrees Endpoints ────────────────────────────────────────────────
  if (pathname === "/api/git/worktrees" && req.method === "GET") {
    const wsPath = resolveWorkspacePath(req);
    if (!wsPath) {
      sendJSON(res, 400, { error: "No active workspace path" });
      return true;
    }
    try {
      const { listIsolatedWorktrees } = await import("./core/tools/cliBridgeWorktreeManager.js");
      const entries = await listIsolatedWorktrees(wsPath);
      const worktrees = entries.map((entry) => ({
        path: entry.worktreePath,
        sha: entry.headSha,
        branch: entry.branch ? (entry.branch.startsWith("refs/heads/") ? entry.branch.slice("refs/heads/".length) : entry.branch) : entry.bare ? "bare" : "detached",
      }));
      sendJSON(res, 200, { success: true, worktrees });
    } catch (err: any) {
      sendJSON(res, 500, { error: err.message });
    }
    return true;
  }

  if (pathname === "/api/git/worktrees/prune" && req.method === "POST") {
    const wsPath = resolveWorkspacePath(req);
    if (!wsPath) {
      sendJSON(res, 400, { error: "No active workspace path" });
      return true;
    }
    try {
      const { execa } = await import("execa");
      await execa("git", ["worktree", "prune"], { cwd: wsPath, windowsHide: true });
      sendJSON(res, 200, { success: true });
    } catch (err: any) {
      sendJSON(res, 500, { error: err.message });
    }
    return true;
  }

  if (pathname === "/api/git/worktrees/remove" && req.method === "POST") {
    const wsPath = resolveWorkspacePath(req);
    if (!wsPath) {
      sendJSON(res, 400, { error: "No active workspace path" });
      return true;
    }
    let body: any;
    try {
      const raw = await readBody(req);
      if (Buffer.byteLength(raw, "utf8") > 8192) throw new Error("Worktree removal request is too large.");
      body = JSON.parse(raw || "{}");
    } catch (err: any) {
      sendJSON(res, 400, { error: err.message || "Invalid worktree removal request." });
      return true;
    }
    if (!body || typeof body !== "object" || Array.isArray(body) ||
        Object.keys(body).some((key) => key !== "path" && key !== "force") ||
        typeof body.path !== "string" || !body.path ||
        (body.force !== undefined && typeof body.force !== "boolean")) {
      sendJSON(res, 400, { error: "A registered worktree path and optional boolean force flag are required." });
      return true;
    }
    try {
      const { resolveRegisteredWorktreeRemovalTarget, removeIsolatedWorktree } =
        await import("./core/tools/cliBridgeWorktreeManager.js");
      const target = await resolveRegisteredWorktreeRemovalTarget(wsPath, body.path, wsPath);
      await removeIsolatedWorktree({
        repoRoot: wsPath,
        worktreePath: target.worktreePath,
        force: body.force === true,
      });
      sendJSON(res, 200, { success: true });
    } catch (err: any) {
      sendJSON(res, 409, { error: err.message || "Git worktree removal was refused." });
    }
    return true;
  }

  // ─── Multi-Agent Orchestration Endpoints (M6) ──────────────────────────────
  if (pathname === "/api/orchestration/status" && req.method === "GET") {
    const wsPath = resolveWorkspacePath(req);
    try {
      const { getOrchestrationLiveStatus } = await import("./core/tools/cliBridgeOrchestrationFeed.js");
      const feed = await getOrchestrationLiveStatus(wsPath || undefined);
      sendJSON(res, 200, { success: true, ...feed });
    } catch (err: any) {
      sendJSON(res, 500, { success: false, error: err.message || String(err) });
    }
    return true;
  }

  if (pathname === "/api/orchestration/metrics" && req.method === "GET") {
    const wsPath = resolveWorkspacePath(req);
    try {
      const { getOrchestrationMetrics } = await import("./core/tools/cliBridgeOrchestrationFeed.js");
      const metrics = await getOrchestrationMetrics(wsPath || undefined);
      sendJSON(res, 200, { success: true, metrics });
    } catch (err: any) {
      sendJSON(res, 500, { success: false, error: err.message || String(err) });
    }
    return true;
  }

  if (pathname === "/api/orchestration/dags" && req.method === "GET") {
    const wsPath = resolveWorkspacePath(req);
    try {
      const { listActiveDags } = await import("./core/tools/cliBridgeOrchestrationFeed.js");
      sendJSON(res, 200, { success: true, dags: listActiveDags(wsPath || undefined) });
    } catch (err: any) {
      sendJSON(res, 500, { success: false, error: err.message || String(err) });
    }
    return true;
  }

  if (pathname === "/api/orchestration/dag" && req.method === "POST") {
    const wsPath = resolveWorkspacePath(req);
    try {
      const bodyStr = await readBody(req);
      const payload = JSON.parse(bodyStr || "{}");
      const { createDagGraph, executeDagGraph } = await import("./core/tools/cliBridgeDag.js");
      const { registerActiveDag } = await import("./core/tools/cliBridgeOrchestrationFeed.js");

      // Workspace boundary: the server-resolved workspace (wsPath) is authoritative. A
      // client-supplied workspaceRoot may only confirm/narrow it, never redirect the DAG
      // into a foreign workspace. Remote targets are compared by exact identity, not path math.
      const isRemoteTarget = (p: string) =>
        p.startsWith("ssh:") || p.startsWith("ssh://") || p.startsWith("chain:");
      const rawRequested =
        typeof payload.workspaceRoot === "string" && payload.workspaceRoot.trim()
          ? payload.workspaceRoot.trim()
          : undefined;
      const requestedWorkspace = rawRequested
        ? isRemoteTarget(rawRequested)
          ? rawRequested
          : path.resolve(rawRequested)
        : undefined;
      if (requestedWorkspace) {
        if (!wsPath) {
          sendJSON(res, 400, {
            success: false,
            error: "Caller workspace context is required to create DAG",
          });
          return true;
        }
        const withinCaller = isRemoteTarget(wsPath) || isRemoteTarget(requestedWorkspace)
          ? wsPath === requestedWorkspace
          : isPathInsideOrEqual(path.resolve(wsPath), requestedWorkspace);
        if (!withinCaller) {
          sendJSON(res, 403, {
            success: false,
            error: "Unauthorized: DAG workspaceRoot is outside the caller workspace.",
          });
          return true;
        }
      }
      const workspaceRoot = requestedWorkspace || wsPath || process.cwd();

      const dag = createDagGraph({
        name: payload.name || "TLine-DAG",
        workspaceRoot,
        nodes: payload.nodes || [],
        maxFanOut: payload.maxFanOut,
        failFast: payload.failFast,
      });

      registerActiveDag(dag);
      if (payload.autoStart !== false) {
        void executeDagGraph(dag).catch((error) => serverRuntimeLog("error", "[Motion] DAG execution failed:", error));
      }
      sendJSON(res, 201, { success: true, dag });
    } catch (err: any) {
      sendJSON(res, 400, { success: false, error: err.message || String(err) });
    }
    return true;
  }

  if (pathname === "/api/orchestration/dag/cancel" && req.method === "POST") {
    try {
      const bodyStr = await readBody(req);
      const payload = JSON.parse(bodyStr || "{}");
      const { cancelActiveDag } = await import("./core/tools/cliBridgeOrchestrationFeed.js");
      const { loadDagGraph, saveDagGraph } = await import("./core/tools/cliBridgeDag.js");
      const { cancelDelegateJob } = await import("./core/tools/cliBridgeDelegateJobs.js");
      if (!payload.graphId) {
        sendJSON(res, 400, { success: false, error: "graphId is required" });
        return true;
      }
      const dag = await loadDagGraph(payload.graphId);
      if (!dag) {
        sendJSON(res, 404, { success: false, error: `DAG '${payload.graphId}' not found` });
        return true;
      }
      const callerWorkspace = payload.workspaceRoot || resolveWorkspacePath(req) || (req.headers["x-superagent-workspace"] as string);
      if (!callerWorkspace) {
        sendJSON(res, 400, { success: false, error: "Caller workspace context is required to cancel DAG" });
        return true;
      }
      if (dag.workspaceRoot && path.resolve(dag.workspaceRoot).toLowerCase() !== path.resolve(callerWorkspace).toLowerCase()) {
        sendJSON(res, 403, { success: false, error: "Unauthorized: DAG belongs to a different workspace" });
        return true;
      }
      cancelActiveDag(payload.graphId);
      dag.status = "cancelled";
      dag.completedAt = Date.now();
      for (const node of Object.values(dag.nodes)) {
        if (node.status === "running" && node.jobId) {
          await cancelDelegateJob(node.jobId).catch(() => {});
          node.status = "cancelled";
        } else if (node.status === "pending") {
          node.status = "cancelled";
        }
      }
      await saveDagGraph(dag);
      sendJSON(res, 200, { success: true, message: `DAG ${payload.graphId} cancelled` });
    } catch (err: any) {
      sendJSON(res, 500, { success: false, error: err.message || String(err) });
    }
    return true;
  }

  // ─── Checkpoints Endpoints ──────────────────────────────────────────────────
  if (pathname === "/api/checkpoints" && req.method === "GET") {
    const session = resolveSession(req);
    if (!session) {
      sendJSON(res, 400, { error: "Session not initialized" });
      return true;
    }
    try {
      const sessionFilePath = session.agent.getCurrentHistoryFilePath();
      const { listCheckpointsForSession } = await import("./core/checkpoints.js");
      const checkpoints = await listCheckpointsForSession(sessionFilePath);
      sendJSON(res, 200, { success: true, checkpoints });
    } catch (err: any) {
      sendJSON(res, 500, { error: err.message });
    }
    return true;
  }

  if (pathname === "/api/checkpoints" && req.method === "POST") {
    const session = resolveSession(req);
    if (!session) {
      sendJSON(res, 400, { error: "Session not initialized" });
      return true;
    }
    try {
      const bodyStr = await readBody(req);
      const { name } = JSON.parse(bodyStr || "{}");
      if (!name) {
        sendJSON(res, 400, { error: "Missing name" });
        return true;
      }
      const sessionFilePath = session.agent.getCurrentHistoryFilePath();
      const messages = session.agent.getHistory().getMessages();
      const { createCheckpoint } = await import("./core/checkpoints.js");
      const checkpoint = await createCheckpoint(
        sessionFilePath,
        name,
        messages,
        session.workspace
      );
      sendJSON(res, 200, { success: true, checkpoint });
    } catch (err: any) {
      sendJSON(res, 500, { error: err.message });
    }
    return true;
  }

  if (pathname === "/api/checkpoints/restore" && req.method === "POST") {
    const session = resolveSession(req);
    if (!session) {
      sendJSON(res, 400, { error: "Session not initialized" });
      return true;
    }
    try {
      const bodyStr = await readBody(req);
      const { id } = JSON.parse(bodyStr || "{}");
      if (!id) {
        sendJSON(res, 400, { error: "Missing id" });
        return true;
      }
      const sessionFilePath = session.agent.getCurrentHistoryFilePath();
      const { restoreCheckpointById, terminateActiveTasksAndSubagents } = await import("./core/checkpoints.js");
      const checkpoint = await restoreCheckpointById(id, sessionFilePath);
      if (!checkpoint) {
        sendJSON(res, 404, { error: `Checkpoint with ID "${id}" not found.` });
        return true;
      }
      terminateActiveTasksAndSubagents(session.workspace);
      if (session.agent.loadHistory) {
        await session.agent.loadHistory(session.sessionId);
      }
      
      if (checkpoint.gitSha) {
        const { execa } = await import("execa");
        await execa("git", ["stash", "--include-untracked"], { cwd: session.workspace, reject: false, windowsHide: true });
        await execa("git", ["checkout", checkpoint.gitSha], { cwd: session.workspace, reject: false, windowsHide: true });
      }
      sendJSON(res, 200, { success: true, checkpoint });
    } catch (err: any) {
      sendJSON(res, 500, { error: err.message });
    }
    return true;
  }

  if (pathname === "/api/checkpoints" && req.method === "DELETE") {
    const session = resolveSession(req);
    if (!session) {
      sendJSON(res, 400, { error: "Session not initialized" });
      return true;
    }
    try {
      const bodyStr = await readBody(req);
      const { id } = JSON.parse(bodyStr || "{}");
      if (!id) {
        sendJSON(res, 400, { error: "Missing id" });
        return true;
      }
      const sessionFilePath = session.agent.getCurrentHistoryFilePath();
      const { deleteCheckpointById } = await import("./core/checkpoints.js");
      const deleted = await deleteCheckpointById(id, sessionFilePath);
      sendJSON(res, 200, { success: deleted });
    } catch (err: any) {
      sendJSON(res, 500, { error: err.message });
    }
    return true;
  }

  // ─── Pinned Knowledge Endpoints ─────────────────────────────────────────────
  if (pathname === "/api/knowledge" && req.method === "GET") {
    const query = parsedUrl.searchParams.get("query") || "";
    const limitParam = parsedUrl.searchParams.get("limit");
    const limit = limitParam ? parseInt(limitParam, 10) : 50;
    try {
      const { getAllKnowledge, searchKnowledge } = await import("./core/pinnedKnowledge.js");
      let entries = [];
      if (query.trim()) {
        entries = await searchKnowledge(query.trim(), { limit });
      } else {
        entries = getAllKnowledge({ limit });
      }
      sendJSON(res, 200, { success: true, entries });
    } catch (err: any) {
      sendJSON(res, 500, { error: err.message });
    }
    return true;
  }

  if (pathname === "/api/knowledge" && req.method === "POST") {
    const session = resolveSession(req);
    if (!session) {
      sendJSON(res, 400, { error: "Session not initialized" });
      return true;
    }
    try {
      const bodyStr = await readBody(req);
      const { content, role, tag, timestamp } = JSON.parse(bodyStr || "{}");
      if (!content || !role) {
        sendJSON(res, 400, { error: "Missing content or role" });
        return true;
      }
      const sessionFilePath = session.agent.getCurrentHistoryFilePath();
      const { addToKnowledge } = await import("./core/pinnedKnowledge.js");
      const entry = {
        id: `pin_${Date.now()}`,
        role,
        content,
        timestamp: timestamp || Date.now(),
        pinnedAt: Date.now(),
        originalIndex: 0,
        agentTag: {
          tier: session.agent.tier || "unknown",
          subagentType: session.agent.subagentType,
          workingDirectory: session.workspace
        },
        tag: tag || undefined
      };
      addToKnowledge(entry, sessionFilePath, session.workspace);
      sendJSON(res, 200, { success: true });
    } catch (err: any) {
      sendJSON(res, 500, { error: err.message });
    }
    return true;
  }

  if (pathname === "/api/knowledge" && req.method === "DELETE") {
    try {
      const bodyStr = await readBody(req);
      const { id } = JSON.parse(bodyStr || "{}");
      if (!id) {
        sendJSON(res, 400, { error: "Missing id" });
        return true;
      }
      const { removeFromKnowledge } = await import("./core/pinnedKnowledge.js");
      const deleted = removeFromKnowledge(id);
      sendJSON(res, 200, { success: deleted });
    } catch (err: any) {
      sendJSON(res, 500, { error: err.message });
    }
    return true;
  }

  // ─── Context Compaction Endpoints ───────────────────────────────────────────
  if (pathname === "/api/history/compaction" && req.method === "GET") {
    const limitParam = parsedUrl.searchParams.get("limit");
    const limit = limitParam ? parseInt(limitParam, 10) : 50;
    try {
      const { getCompactionHistoryFromDb } = await import("./core/storage/historyDb.js");
      const history = getCompactionHistoryFromDb(limit);
      sendJSON(res, 200, { success: true, history });
    } catch (err: any) {
      sendJSON(res, 500, { error: err.message });
    }
    return true;
  }

  if (pathname === "/api/history/compaction/clear" && req.method === "POST") {
    try {
      const { clearCompactionHistoryInDb } = await import("./core/storage/historyDb.js");
      clearCompactionHistoryInDb();
      sendJSON(res, 200, { success: true });
    } catch (err: any) {
      sendJSON(res, 500, { error: err.message });
    }
    return true;
  }

  if (pathname === "/api/history/compaction/compact" && req.method === "POST") {
    const session = resolveSession(req);
    if (!session) {
      sendJSON(res, 400, { error: "Session not initialized" });
      return true;
    }
    try {
      const conversation = session.agent.getHistory();
      const cm = conversation?.getContextManager?.();
      if (!cm) {
        sendJSON(res, 400, { error: "ContextManager not initialized" });
        return true;
      }
      const messages = conversation.getMessages();
      const tokensBefore = cm.estimateTokensForAll(messages).total;
      const result = await cm.compact(messages);
      conversation.replaceMessages(result.messages);
      const tokensAfter = cm.estimateTokensForAll(result.messages).total;
      sendJSON(res, 200, {
        success: true,
        strategy: result.metadata.strategy,
        tokensBefore,
        tokensAfter,
        messagesBefore: messages.length,
        messagesAfter: result.messages.length
      });
    } catch (err: any) {
      sendJSON(res, 500, { error: err.message });
    }
    return true;
  }

  // ─── Goal Mode Endpoints ────────────────────────────────────────────────────
  if (pathname === "/api/goal" && req.method === "GET") {
    const session = resolveSession(req);
    if (!session) {
      sendJSON(res, 400, { error: "Session not initialized" });
      return true;
    }
    sendJSON(res, 200, { success: true, goal: session.agent.goalMode });
    return true;
  }

  if (pathname === "/api/goal" && req.method === "POST") {
    const session = resolveSession(req);
    if (!session) {
      sendJSON(res, 400, { error: "Session not initialized" });
      return true;
    }
    try {
      const bodyStr = await readBody(req);
      const body: unknown = JSON.parse(bodyStr || "{}");
      const objective = body && typeof body === "object" && "goal" in body ? body.goal : undefined;
      if (typeof objective !== "string" || !objective.trim()) {
        sendJSON(res, 400, { error: "Goal objective must be a non-empty string" });
        return true;
      }
      const goal = objective.trim();
      session.agent.goalMode = goal;
      
      try {
        const fsPromises = await import("fs/promises");
        const scratchDir = path.resolve(session.workspace, "scratch");
        await fsPromises.mkdir(scratchDir, { recursive: true });
        const scratchPath = path.join(scratchDir, "scratchpad.md");
        let existing = "";
        try { existing = await fsPromises.readFile(scratchPath, "utf-8"); } catch {}
        const goalBlock = `\n\n## 🎯 ACTIVE GOAL (set ${new Date().toISOString()})\n${goal}\n`;
        const cleaned = existing.replace(/\n\n## 🎯 ACTIVE GOAL[\s\S]*?(?=\n\n##|$)/g, "");
        await fsPromises.writeFile(scratchPath, cleaned + goalBlock, "utf-8");
      } catch {}

      session.agent.sendMessage(
        `GOAL MODE: Your primary objective is to achieve the following goal completely and verifiably:\n\n"${goal}"\n\nBegin immediately. Plan thoroughly, execute step by step, verify completion, and report back with GOAL_COMPLETE or GOAL_PARTIAL.`
      ).catch(() => {});

      sendJSON(res, 200, { success: true });
    } catch (err: any) {
      sendJSON(res, 500, { error: err.message });
    }
    return true;
  }

  if (pathname === "/api/goal" && req.method === "DELETE") {
    const session = resolveSession(req);
    if (!session) {
      sendJSON(res, 400, { error: "Session not initialized" });
      return true;
    }
    session.agent.goalMode = null;
    session.agent.abort();
    sendJSON(res, 200, { success: true });
    return true;
  }

  // ─── Terminal Presets Endpoints ─────────────────────────────────────────────
  if (pathname === "/api/terminal/presets" && req.method === "GET") {
    const wsPath = resolveWorkspacePath(req);
    if (!wsPath) {
      sendJSON(res, 400, { error: "No active workspace path" });
      return true;
    }
    try {
      const os = await import("os");
      const localPresetDir = path.join(wsPath, ".superagent-r");
      const localPresetPath = path.join(localPresetDir, "terminal-presets.json");
      const localRootPresetPath = path.join(wsPath, "terminal-presets.json");
      const globalPresetPath = path.join(os.homedir(), ".superagent-r", "terminal-presets.json");
      const paths = [localPresetPath, localRootPresetPath, globalPresetPath];
      let presets: Record<string, any> = {};
      for (const p of paths) {
        try {
          const content = fs.readFileSync(p, "utf-8");
          const data = JSON.parse(content);
          presets = data?.presets ?? data;
          break;
        } catch {}
      }
      sendJSON(res, 200, { success: true, presets });
    } catch (err: any) {
      sendJSON(res, 500, { error: err.message });
    }
    return true;
  }

  if (pathname === "/api/terminal/presets" && req.method === "POST") {
    const wsPath = resolveWorkspacePath(req);
    if (!wsPath) {
      sendJSON(res, 400, { error: "No active workspace path" });
      return true;
    }
    try {
      const bodyStr = await readBody(req);
      const { presets } = JSON.parse(bodyStr || "{}");
      if (!presets) {
        sendJSON(res, 400, { error: "Missing presets data" });
        return true;
      }
      const localPresetDir = path.join(wsPath, ".superagent-r");
      if (!fs.existsSync(localPresetDir)) {
        fs.mkdirSync(localPresetDir, { recursive: true });
      }
      const localPresetPath = path.join(localPresetDir, "terminal-presets.json");
      fs.writeFileSync(localPresetPath, JSON.stringify({ presets }, null, 2), "utf-8");
      sendJSON(res, 200, { success: true });
    } catch (err: any) {
      sendJSON(res, 500, { error: err.message });
    }
    return true;
  }

  if (pathname === "/api/terminal/run" && req.method === "POST") {
    const wsPath = resolveWorkspacePath(req);
    if (!wsPath) {
      sendJSON(res, 400, { error: "No active workspace path" });
      return true;
    }
    try {
      const bodyStr = await readBody(req);
      const { command, presetName } = JSON.parse(bodyStr || "{}");
      if (!command && !presetName) {
        sendJSON(res, 400, { error: "Missing command or presetName" });
        return true;
      }
      
      const os = await import("os");
      const localPresetDir = path.join(wsPath, ".superagent-r");
      const localPresetPath = path.join(localPresetDir, "terminal-presets.json");
      const localRootPresetPath = path.join(wsPath, "terminal-presets.json");
      const globalPresetPath = path.join(os.homedir(), ".superagent-r", "terminal-presets.json");
      const paths = [localPresetPath, localRootPresetPath, globalPresetPath];
      let presets: Record<string, any> = {};
      for (const p of paths) {
        try {
          const content = fs.readFileSync(p, "utf-8");
          const data = JSON.parse(content);
          presets = data?.presets ?? data;
          break;
        } catch {}
      }

      let commandStr = command || "";
      let runCwd = wsPath;
      let runEnv = { ...process.env };

      const { findPreset } = await import("./core/commands/types.js");
      if (presetName) {
        const found = findPreset(presets, presetName);
        if (!found) {
          sendJSON(res, 404, { error: `Preset "${presetName}" not found` });
          return true;
        }
        const val = found.value;
        if (typeof val === "object" && val !== null) {
          commandStr = val.command || "";
          if (val.cwd) {
            runCwd = path.resolve(wsPath, val.cwd);
          }
          if (val.env) {
            runEnv = { ...runEnv, ...val.env };
          }
        } else {
          commandStr = String(val);
        }
      }

      const taskId = `term-bg-${Math.random().toString(36).substring(2, 9)}`;
      const session = resolveSession(req);
      const sessionPath = session?.agent?.getCurrentHistoryFilePath();
      const { getWorkspaceTasksLogDir } = await import("./core/config.js");
      const tasksLogDir = sessionPath
        ? path.join(path.dirname(sessionPath), "tasks")
        : getWorkspaceTasksLogDir();
      if (!fs.existsSync(tasksLogDir)) fs.mkdirSync(tasksLogDir, { recursive: true });
      const logPath = path.join(tasksLogDir, `${taskId}.log`);
      fs.writeFileSync(logPath, "");

      let shellPath: string | boolean = true;
      if (process.platform === "win32") {
        shellPath = "powershell.exe";
      }

      const { execa } = await import("execa");
      const proc = execa(commandStr, {
        shell: shellPath,
        cwd: runCwd,
        env: runEnv,
        reject: false,
        all: true,
        windowsHide: true,
      });

      const { notifyTasksChanged } = await import("./core/tools/state.js");
      const task = {
        id: taskId,
        command: commandStr,
        process: proc,
        output: [] as string[],
        logPath,
        cwd: runCwd,
      };

      backgroundTasks.set(taskId, task as any);
      notifyTasksChanged();

      proc.all?.on("data", (data: Buffer) => {
        const text = data.toString();
        task.output.push(text);
        if (task.output.length > 1000) task.output.shift();
        try { fs.appendFileSync(logPath, text); } catch {}
      });

      proc.on("close", (code: number | null) => {
        (task as any).hasExited = true;
        (task as any).exitCode = code;
        const exitMsg = `\n[Process exited with code ${code}]`;
        task.output.push(exitMsg);
        try { fs.appendFileSync(logPath, exitMsg); } catch {}
        notifyTasksChanged();
      });

      sendJSON(res, 200, { success: true, taskId, command: commandStr, logPath });
    } catch (err: any) {
      sendJSON(res, 500, { error: err.message });
    }
    return true;
  }

  // ─── Internal Hooks Endpoints ───────────────────────────────────────────────
  if (pathname === "/api/internal-hooks" && req.method === "GET") {
    try {
      const { getAvailableHooks } = await import("./core/tools/dynamicHooks.js");
      sendJSON(res, 200, { success: true, hooks: getAvailableHooks() });
    } catch (err: any) {
      sendJSON(res, 500, { error: err.message });
    }
    return true;
  }

  if (pathname === "/api/internal-hooks/active" && req.method === "POST") {
    const wsPath = resolveWorkspacePath(req);
    if (!wsPath) {
      sendJSON(res, 400, { error: "No active workspace path" });
      return true;
    }
    try {
      const bodyStr = await readBody(req);
      const { activeHooks } = JSON.parse(bodyStr || "{}");
      if (!Array.isArray(activeHooks)) {
        sendJSON(res, 400, { error: "activeHooks must be an array of strings" });
        return true;
      }
      const { saveActiveHooksForProject } = await import("./core/tools/dynamicHooks.js");
      saveActiveHooksForProject(wsPath, activeHooks);
      sendJSON(res, 200, { success: true });
    } catch (err: any) {
      sendJSON(res, 500, { error: err.message });
    }
    return true;
  }

  // ─── Plugin Endpoints (successor of internal hooks) ─────────────────────────
  if (pathname === "/api/plugins" && req.method === "GET") {
    try {
      const { pluginHost } = await import("./core/plugins/host.js");
      sendJSON(res, 200, {
        success: true,
        plugins: pluginHost.getStatuses(),
        staged: pluginHost.getStagedStatuses(),
        diagnostics: pluginHost.getDiagnostics(),
      });
    } catch (err: any) {
      sendJSON(res, 500, { error: err.message });
    }
    return true;
  }

  if (pathname === "/api/plugins/active" && req.method === "POST") {
    const wsPath = resolveWorkspacePath(req);
    if (!wsPath) {
      sendJSON(res, 400, { error: "No active workspace path" });
      return true;
    }
    try {
      const bodyStr = await readBody(req);
      const { activePlugins } = JSON.parse(bodyStr || "{}");
      if (!Array.isArray(activePlugins)) {
        sendJSON(res, 400, { error: "activePlugins must be an array of strings" });
        return true;
      }
      const { saveActiveHooksForProject } = await import("./core/plugins/host.js");
      saveActiveHooksForProject(wsPath, activePlugins);
      const { refreshDynamicHooks } = await import("./core/tools/index.js");
      refreshDynamicHooks();
      sendJSON(res, 200, { success: true });
    } catch (err: any) {
      sendJSON(res, 500, { error: err.message });
    }
    return true;
  }

  if (pathname.startsWith("/api/plugins/") && pathname.endsWith("/action") && req.method === "POST") {
    const rawId = decodeURIComponent(pathname.slice("/api/plugins/".length, -"/action".length)).replace(/\/+$/, "");
    try {
      const bodyStr = await readBody(req);
      const { action } = JSON.parse(bodyStr || "{}");
      const { pluginHost } = await import("./core/plugins/host.js");
      const { promoteStagedPlugin, setPluginActive } = await import("./core/plugins/lifecycle.js");
      const reloadRuntime = async () => {
        const { refreshDynamicHooks } = await import("./core/tools/index.js");
        refreshDynamicHooks();
      };
      const wsPath = resolveWorkspacePath(req);

      if (action === "reload") {
        pluginHost.reload();
        await reloadRuntime();
        sendJSON(res, 200, { success: true });
        return true;
      }

      if (action === "discard") {
        const staged = pluginHost
          .getStagedStatuses()
          .find((entry) => entry.id === rawId || entry.dirName === rawId);
        if (!staged) {
          sendJSON(res, 404, { success: false, error: `No staged plugin "${rawId}"` });
          return true;
        }
        try {
          fs.rmSync(path.join(process.cwd(), "plugins", ".staging", staged.dirName), { recursive: true, force: true });
        } catch (error: any) {
          sendJSON(res, 500, { success: false, error: `Failed to discard: ${error?.message || error}` });
          return true;
        }
        pluginHost.reload();
        await reloadRuntime();
        sendJSON(res, 200, { success: true, discarded: staged.id });
        return true;
      }

      if (action === "promote") {
        const promoted = promoteStagedPlugin(rawId);
        if (!promoted.ok) {
          sendJSON(res, 400, { success: false, error: promoted.error });
          return true;
        }
        if (wsPath) setPluginActive(wsPath, promoted.id, true);
        await reloadRuntime();
        sendJSON(res, 200, { success: true, promoted });
        return true;
      }

      if (action === "enable" || action === "disable") {
        if (!wsPath) {
          sendJSON(res, 400, { error: "No active workspace path" });
          return true;
        }
        const status = [...pluginHost.getStatuses(), ...pluginHost.getStagedStatuses()]
          .find((entry) => entry.id === rawId || entry.dirName === rawId);
        if (!status) {
          sendJSON(res, 404, { success: false, error: `Plugin "${rawId}" not found` });
          return true;
        }
        if (action === "enable" && (status.status === "quarantined" || status.status === "staged")) {
          sendJSON(res, 409, {
            success: false,
            error: "Plugin is not loadable: fix its manifest or promote it first",
          });
          return true;
        }
        const activation = setPluginActive(wsPath, rawId, action === "enable");
        await reloadRuntime();
        sendJSON(res, 200, { success: true, active: activation.active });
        return true;
      }

      sendJSON(res, 400, { success: false, error: `Unknown action "${action}"` });
    } catch (err: any) {
      sendJSON(res, 500, { error: err.message });
    }
    return true;
  }

  if (pathname.startsWith("/api/plugins/") && pathname.endsWith("/logs") && req.method === "GET") {
    const rawId = decodeURIComponent(pathname.slice("/api/plugins/".length, -"/logs".length)).replace(/\/+$/, "");
    try {
      const requestUrl = new URL(req.url || "/", "http://127.0.0.1");
      const requested = Number.parseInt(requestUrl.searchParams.get("lines") || "80", 10);
      const lineCount = Math.max(1, Math.min(400, Number.isFinite(requested) ? requested : 80));
      const { tailPluginLog } = await import("./core/plugins/lifecycle.js");
      const { pluginHost } = await import("./core/plugins/host.js");
      const known = [...pluginHost.getStatuses(), ...pluginHost.getStagedStatuses()]
        .some((entry) => entry.id === rawId || entry.dirName === rawId);
      if (!known) {
        sendJSON(res, 404, { success: false, error: `Plugin "${rawId}" not found` });
        return true;
      }
      sendJSON(res, 200, { success: true, ...tailPluginLog(rawId, lineCount) });
    } catch (err: any) {
      sendJSON(res, 500, { error: err.message });
    }
    return true;
  }

  // Declarative UI manifests contributed by plugins. Views are inert data the
  // client renders without executing plugin code in the renderer.
  if (pathname.startsWith("/api/plugins/") && pathname.endsWith("/ui") && req.method === "GET") {
    try {
      const rawId = decodeURIComponent(pathname.slice("/api/plugins/".length, -"/ui".length)).replace(/\/+$/, "");
      if (!rawId) {
        sendJSON(res, 400, { success: false, error: "Missing plugin id" });
        return true;
      }
      const { pluginUiRegistry } = await import("./core/plugins/uiRegistry.js");
      sendJSON(res, 200, { success: true, views: pluginUiRegistry.list(rawId) });
    } catch (err: any) {
      sendJSON(res, 500, { error: err.message });
    }
    return true;
  }

  if (pathname.startsWith("/api/plugins/") && req.method === "GET") {
    try {
      const rawId = decodeURIComponent(pathname.slice("/api/plugins/".length)).replace(/\/+$/, "");
      const { pluginHost } = await import("./core/plugins/host.js");
      const plugin = [...pluginHost.getStatuses(), ...pluginHost.getStagedStatuses()]
        .find((status) => status.id === rawId || status.dirName === rawId);
      if (!plugin) {
        sendJSON(res, 404, { success: false, error: `Plugin "${rawId}" not found` });
        return true;
      }
      sendJSON(res, 200, { success: true, plugin, diagnostics: pluginHost.getDiagnostics() });
    } catch (err: any) {
      sendJSON(res, 500, { error: err.message });
    }
    return true;
  }

  // ─── Skills Endpoints ───────────────────────────────────────────────────────
  if (pathname === "/api/skills" && req.method === "POST") {
    try {
      const bodyStr = await readBody(req);
      const { name } = JSON.parse(bodyStr || "{}");
      if (!name) {
        sendJSON(res, 400, { error: "Missing skill name (owner/repo)" });
        return true;
      }
      const isWin = process.platform === "win32";
      const shell = isWin ? "powershell.exe" : true;
      const { execa } = await import("execa");
      const result = await execa("bunx", ["skills", "add", "-y", name], {
        shell,
        cwd: process.cwd(),
        reject: false,
        windowsHide: true,
      });
      if (result.failed) {
        sendJSON(res, 500, { error: result.stderr || result.stdout || "Failed to install skill" });
      } else {
        sendJSON(res, 200, { success: true, output: result.stdout });
      }
    } catch (err: any) {
      sendJSON(res, 500, { error: err.message });
    }
    return true;
  }

  return false;
}
