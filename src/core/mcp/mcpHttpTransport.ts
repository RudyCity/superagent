/**
 * mcpHttpTransport.ts - MCP over Streamable HTTP (tunnel mode).
 *
 * Exposes the Superagent MCP server over HTTP so it can be reached through
 * a Cloudflare quick tunnel by remote MCP clients.
 *
 * SECURITY MODEL (read before changing):
 * - Binds ONLY to 127.0.0.1. The tunnel is the sole network exposure.
 * - Every request requires `Authorization: Bearer <token>` (constant-time
 *   comparison). Tokens are NEVER accepted via query params (they leak into
 *   logs) and NEVER written to disk/logs by this module.
 * - Tool allowlist: by default only read-only ("safe") tools are exposed.
 *   Dangerous tools (command execution, file writes, agent control, ...)
 *   require explicit opt-in (`allowDangerous: true`, i.e. `--allow-dangerous`).
 * - Every tool invocation is appended to an audit log (JSONL).
 * - Treat the tunnel URL as PUBLIC. Security comes solely from the bearer.
 */

import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  createSuperagentMcpServer,
  type McpServerOptions,
} from "./superagentMcpServer.js";
import { McpOAuthStore } from "./mcpOAuthStore.js";
import {
  handleOAuthRoute,
  protectedResourceMetadataUrl,
  type McpOAuthRoutesConfig,
} from "./mcpOAuthRoutes.js";
import {
  createDefaultAccessSetupProvider,
  type McpOAuthAccessSetupProvider,
} from "./mcpOAuthAccessSetup.js";
import {
  extractBearerToken,
  verifyStaticBearer,
  buildBearerChallenge,
  classifyAuthHeader,
  sha256Hex,
  type McpAuthHeaderKind,
  type McpAuthMode,
  type McpIdentity,
} from "./mcpAuth.js";
import { R1_OWNER_TOOLS } from "./mcpSafeOwnerPolicy.js";
import {
  McpSessionRegistry,
  safeMcpClaimedClientLabel,
  type McpConnectedAgentSession,
  type McpSessionEntry,
  type McpSessionRegistryStats,
  type McpSessionRemovalReason,
} from "./mcpSessionRegistry.js";
import { registerMcpSessionTelemetry } from "./mcpSessionTelemetry.js";
import { createMcpResponseLease } from "./mcpResponseLease.js";
import { summarizeArgs, argShape } from "./mcpLogSanitizer.js";
import { recordMcpOAuthAudit } from "./mcpOAuthAudit.js";
import { recordMcpIdentityPresence } from "./mcpIdentityPresence.js";
import {
  MCP_TOOL_CLASSIFICATION as MCP_TOOL_CLASSIFICATION_SRC,
  DISABLED_MCP_TOOLS,
  MCP_TOOL_DEFINITIONS,
} from "./superagentMcpServer.js";
/** Re-exported for backward compatibility; canonical in superagentMcpServer.ts. */
export const MCP_TOOL_CLASSIFICATION = MCP_TOOL_CLASSIFICATION_SRC;



export function getDefaultSafeTools(): string[] {
  return MCP_TOOL_DEFINITIONS
    .map((tool) => tool.name)
    .filter((name) => MCP_TOOL_CLASSIFICATION[name] === "safe" && !DISABLED_MCP_TOOLS.has(name));
}

/** 256-bit bearer token (64 hex chars). Generate fresh per tunnel session. */
export function generateMcpBearerToken(): string {
  return crypto.randomBytes(32).toString("hex");
}

/**
 * Stateless MCP requests do not have an MCP session id, but Delegate-CDP
 * claims still need a stable authenticated actor across consecutive calls.
 * Bind that actor to the exact verified credential (plus auth mode/subject)
 * rather than to the short-lived stateless Server instance.
 *
 * The returned value is not a credential: credentialHash is already SHA-256
 * and is domain-separated + hashed again before use.
 */
export function deriveStatelessDelegatePrincipalSessionId(identity: McpIdentity): string {
  return "stateless-" + sha256Hex(
    "superagent:delegate-mcp:stateless:v1\0" +
    identity.mode + "\0" + identity.subject + "\0" + identity.credentialHash
  );
}

export function isAuthorized(req: http.IncomingMessage, expectedToken: string): boolean {
  return verifyStaticBearer(extractBearerToken(req), expectedToken);
}

/**
 * Safe diagnostics for a rejected endpoint probe. Records whether a credential
 * was presented and an irreversible correlation prefix (first 12 hex chars of
 * SHA-256), which distinguishes "client sent no token" from "client sent a token
 * this owner never issued" without ever logging the credential.
 */
export function describeUnauthorizedRequest(req: http.IncomingMessage): {
  authHeader: McpAuthHeaderKind;
  credentialHashPrefix?: string;
} {
  const authHeader = classifyAuthHeader(req);
  const presented = authHeader === "bearer" ? extractBearerToken(req) : null;
  return {
    authHeader,
    ...(presented ? { credentialHashPrefix: sha256Hex(presented).slice(0, 12) } : {}),
  };
}

// summarizeArgs moved to mcpLogSanitizer.ts (redacting version).
export type McpAuditInfo = {
  tool: string;
  args: unknown;
  ok: boolean;
  error?: string;
  durationMs?: number;
  /** SHA-256 prefix of the session credential (never the credential). */
  sessionHash?: string;
  correlationId?: string;
  principalHash?: string;
  projectId?: string | null;
  providerKind?: string | null;
  requiredCapability?: string;
  authorizationDecision?: "allowed" | "denied" | "not_applicable";
  errorCode?: string;
};

function sanitizeAuditError(error: string): string {
  return String(error)
    .replace(/Bearer\s+\S+/gi, "Bearer [REDACTED]")
    .replace(/(token|password|secret|api[-_ ]?key)\s*[:=]\s*\S+/gi, "$1=[REDACTED]")
    .replace(/ssh:\/\/[^\s]+/gi, "ssh://[REDACTED]")
    .slice(0, 240);
}

export interface McpAuditLoggerOptions {
  /** Maximum current-file size before rotating, in bytes. Defaults to 10 MiB. */
  maxBytes?: number;
  /** Number of numbered archives to retain beside the current log. Defaults to 5. */
  maxArchives?: number;
}

/** Append-only JSONL audit logger with bounded per-file growth and numbered archives. */
export function createMcpAuditLogger(logPath: string, options: McpAuditLoggerOptions = {}): (info: McpAuditInfo) => void {
  const maxBytes = Math.max(128, Math.floor(options.maxBytes ?? 10 * 1024 * 1024));
  const maxArchives = Math.max(0, Math.min(20, Math.floor(options.maxArchives ?? 5)));
  try {
    fs.mkdirSync(path.dirname(logPath), { recursive: true, mode: 0o700 });
    const fd = fs.openSync(logPath, "a", 0o600);
    fs.closeSync(fd);
  } catch {
    /* ignore; logger remains non-throwing and retries during append */
  }

  const rotateIfNeeded = (nextLineBytes: number) => {
    if (maxArchives <= 0 || !fs.existsSync(logPath)) return;
    const currentSize = fs.statSync(logPath).size;
    if (currentSize === 0 || currentSize + nextLineBytes <= maxBytes) return;
    for (let index = maxArchives; index >= 1; index -= 1) {
      const source = index === 1 ? logPath : `${logPath}.${index - 1}`;
      const destination = `${logPath}.${index}`;
      if (!fs.existsSync(source)) continue;
      if (fs.existsSync(destination)) fs.rmSync(destination, { force: true });
      fs.renameSync(source, destination);
    }
  };

  return (info: McpAuditInfo) => {
    try {
      const line = JSON.stringify({
        ts: new Date().toISOString(),
        tool: info.tool,
        args: summarizeArgs(info.args),
        argShape: argShape(info.args),
        ok: info.ok,
        error: info.errorCode || (info.error ? sanitizeAuditError(info.error) : undefined),
        errorCode: info.errorCode,
        durationMs: info.durationMs,
        sessionHash: info.sessionHash,
        correlationId: info.correlationId,
        principalHash: info.principalHash,
        projectId: info.projectId,
        providerKind: info.providerKind,
        requiredCapability: info.requiredCapability,
        authorizationDecision: info.authorizationDecision,
      });
      const record = line + "\n";
      rotateIfNeeded(Buffer.byteLength(record, "utf8"));
      fs.appendFileSync(logPath, record, { encoding: "utf8", mode: 0o600 });
    } catch {
      /* audit logging must never break tool execution */
    }
  };
}

function readJsonBody(req: http.IncomingMessage, maxBytes = 16 * 1024 * 1024): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let rejected = false;
    req.on("data", (c: Buffer) => {
      if (rejected) return; // drain remaining bytes
      size += c.length;
      if (size > maxBytes) {
        rejected = true;
        // Do NOT destroy the socket: the caller sends a 413 response.
        reject(new Error("request body too large"));
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      if (rejected) return;
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        reject(new Error("invalid JSON body"));
      }
    });
    req.on("error", reject);
  });
}

/**
 * Normalizes the incoming Accept header to ensure compatibility with
 * @modelcontextprotocol/sdk Streamable HTTP requirements (requires both
 * application/json and text/event-stream).
 */
export function normalizeAcceptHeader(req: http.IncomingMessage): void {
  const desired = "application/json, text/event-stream";
  const rawAccept = req.headers["accept"];
  if (!rawAccept || rawAccept === "*/*" || !rawAccept.includes("text/event-stream") || !rawAccept.includes("application/json")) {
    req.headers["accept"] = desired;
    let found = false;
    if (Array.isArray(req.rawHeaders)) {
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        if (req.rawHeaders[i].toLowerCase() === "accept") {
          req.rawHeaders[i + 1] = desired;
          found = true;
        }
      }
      if (!found) {
        req.rawHeaders.push("Accept", desired);
      }
    }
  }
}

export function isInitializePayload(body: unknown): boolean {
  if (!body || typeof body !== "object") return false;
  if (Array.isArray(body)) {
    return body.some((item) => item && typeof item === "object" && (item as any).method === "initialize");
  }
  return (body as any).method === "initialize";
}

/**
 * Host/Origin validation policy (defense in depth).
 * Validation runs before auth and before any session is created.
 */
export interface McpHostOriginPolicy {
  /**
   * Explicit extra allowed Host header values (full "host[:port]").
   * Loopback (127.0.0.1, localhost) and the configured public tunnel hostname
   * are always allowed.
   */
  allowedHosts?: string[];
  /**
   * Explicit allowed Origin header values. When set, requests carrying an
   * Origin header must match; when unset, Origin is not validated.
   */
  allowedOrigins?: string[];
  /** Allow requests without an Origin header (server-to-server). Default true. */
  allowNoOrigin?: boolean;
}

/** Host validation: loopback always allowed; otherwise must match the public
 *  tunnel hostname or the explicit allowlist. */
export function isHostAllowed(
  hostHeader: string | undefined,
  publicHostname: string | undefined,
  allowedHosts: string[] | undefined
): boolean {
  if (!hostHeader) return false;
  const h = hostHeader.trim().toLowerCase();
  const hostname = h.split(":")[0];
  if (hostname === "127.0.0.1" || hostname === "localhost") return true;
  if (publicHostname && hostname === publicHostname.toLowerCase()) return true;
  if (allowedHosts && allowedHosts.map((x) => x.trim().toLowerCase()).includes(h)) return true;
  return false;
}

/** Origin validation: absent Origin allowed only if allowNoOrigin; present
 *  Origin must be in the allowlist when one is configured. */
export function isOriginAllowed(
  origin: string | undefined,
  allowedOrigins: string[] | undefined,
  allowNoOrigin: boolean
): boolean {
  if (origin === undefined || origin === "") return allowNoOrigin;
  if (!allowedOrigins) return true;
  return allowedOrigins.map((x) => x.trim()).includes(origin.trim());
}

export interface McpOAuthServerConfig {
  /** Public base URL for metadata, e.g. https://xxx.trycloudflare.com */
  publicBaseUrl: string;
  /** SHA-256 hex of the one-time bootstrap approval code. */
  bootstrapCodeHash: string;
  getBootstrapCodeHash?: () => string;
  consumeBootstrapCode?: (usedHash: string) => void;
  /** Optional post-consent project access setup; defaults to the local registry provider. */
  accessSetup?: McpOAuthAccessSetupProvider;
}

export interface McpHttpServerOptions {
  port: number;
  /** New independent issuer only; legacy production defaults to in-memory. */
  oauthStore?: McpOAuthStore;
  /**
   * Static bearer token. Required in static-bearer mode (the default);
   * ignored in oauth mode.
   */
  bearerToken?: string;
  allowDangerous: boolean;
  /** Optional compact stable MCP gateway catalog for clients with static tool schemas. */
  toolExposure?: "full" | "gateway";
  auditLogPath?: string;
  /** Auth mode: "static-bearer" (default) or "oauth". See ADR-006. */
  authMode?: McpAuthMode;
  /** Required when authMode is "oauth". */
  oauth?: McpOAuthServerConfig;
  /** Public base URL used for the WWW-Authenticate challenge metadata hint. */
  publicBaseUrl?: string;
  /** Max concurrent MCP sessions (default 64, or SUPERAGENT_MCP_MAX_SESSIONS). */
  maxSessions?: number;
  /** Max concurrent sessions for one authenticated principal (default 16/32, or SUPERAGENT_MCP_MAX_SESSIONS_PER_PRINCIPAL). */
  maxSessionsPerPrincipal?: number;
  /** Close sessions idle longer than this (default 10 min, or SUPERAGENT_MCP_SESSION_IDLE_TIMEOUT_MS). */
  sessionIdleTimeoutMs?: number;
  /** Hard cap on session age (default 4 hours, or SUPERAGENT_MCP_SESSION_MAX_LIFETIME_MS). */
  sessionMaxLifetimeMs?: number;
  /** Minimum idle duration in ms before an inactive session can be evicted under capacity contention (default 1000ms). */
  sessionMinIdleAgeMs?: number;
  /** Internal lifecycle observer used by durable ingress owners. */
  onSessionClosed?: (sessionId: string, reason: McpSessionRemovalReason) => void;
  /** Host/Origin validation policy (defense in depth). */
  hostOriginPolicy?: McpHostOriginPolicy;
  /**
   * INTERNAL loopback owner management, opt-in only. The control credential is
   * never reused as an MCP client bearer and owner routes require a loopback
   * Host header even when the MCP listener is exposed through a tunnel.
   */
  ownerControlToken?: string;
  /** Staging remains safe-only by default; managed-tunnel is explicit. */
  ownerControlMode?: "static-bearer-local" | "managed-tunnel";
  /** Whether this owner is attached to an external/public MCP ingress. */
  ownerPublicTunnelStarted?: boolean;
  /** Graceful stop callback used only after drain + zero sessions/requests. */
  ownerStopHandler?: () => void | Promise<void>;
  /** Hard ceiling for independent safe-tool owners, immune to global YOLO. */
  lockSafeTools?: boolean;
  /** Immutable generation start timestamp, verified against private lease. */
  ownerStartedAt?: number;
}

export interface McpHttpServerHandle {
  /** Local URL of the MCP endpoint, e.g. http://127.0.0.1:9227/mcp */
  url: string;
  /** Actual bound port (useful when port 0 was requested). */
  port: number;
  close: () => Promise<void>;
  /** Aggregate-only session telemetry; never exposes ids or principals. */
  getSessionStats: () => McpSessionRegistryStats;
  /** Only token-free, opaque session handles and untrusted client labels. */
  getConnectedAgentSessions: () => McpConnectedAgentSession[];
  /** Private worker IPC only; never publish session identifiers in telemetry. */
  getActiveSessionIds: () => string[];
  /** Count of currently executing tools/call requests. */
  getInFlightToolCalls: () => number;
  /** OAuth store (only set in oauth mode); used for status/diagnostics. */
  oauthStore?: McpOAuthStore;
}

export const MCP_HTTP_PATH = "/mcp";

export async function startMcpHttpServer(opts: McpHttpServerOptions): Promise<McpHttpServerHandle> {
  const authMode: McpAuthMode = opts.authMode ?? "static-bearer";

  let oauthStore: McpOAuthStore | undefined;
  let oauthRoutesConfig: McpOAuthRoutesConfig | undefined;
  if (authMode === "oauth") {
    if (!opts.oauth?.publicBaseUrl || !opts.oauth?.bootstrapCodeHash) {
      throw new Error("OAuth mode requires opts.oauth.publicBaseUrl and opts.oauth.bootstrapCodeHash.");
    }
    oauthStore = opts.oauthStore ?? new McpOAuthStore();
    oauthRoutesConfig = {
      store: oauthStore,
      publicBaseUrl: opts.oauth.publicBaseUrl,
      bootstrapCodeHash: opts.oauth.bootstrapCodeHash,
      getBootstrapCodeHash: opts.oauth.getBootstrapCodeHash,
      consumeBootstrapCode: opts.oauth.consumeBootstrapCode,
      accessSetup: opts.oauth.accessSetup ?? createDefaultAccessSetupProvider(),
    };
  } else {
    if (opts.oauthStore) throw new Error("OAuth store supplied to non-OAuth listener");
    if (!opts.bearerToken || opts.bearerToken.length < 32) {
      throw new Error("MCP bearer token must be at least 32 characters (use generateMcpBearerToken()).");
    }
  }

  const metadataBase =
    opts.oauth?.publicBaseUrl ?? opts.publicBaseUrl ?? `http://127.0.0.1:${opts.port}`;

  // Defense in depth: Host/Origin policy, validated before auth and before
  // any session is created.
  const policy = opts.hostOriginPolicy ?? {};
  const allowNoOrigin = policy.allowNoOrigin !== false;
  let publicHostname: string | undefined;
  try {
    publicHostname = new URL(metadataBase).hostname;
  } catch {
    publicHostname = undefined;
  }

  // MCP security approval (not chat YOLO or --allow-dangerous) grants execution.
  // Only explicitly safe-only owners retain a hard tool allowlist.
  const allowedTools = opts.lockSafeTools ? [...R1_OWNER_TOOLS] : undefined;
  // A safe-only lock is coherent only when an allowlist exists and dangerous
  // tools are disabled. Owner-controlled listeners keep that lock for stateless
  // requests, but combining it with `--allow-dangerous` made
  // createSuperagentMcpServer throw, so every non-initialize POST without an
  // mcp-session-id returned 500 (clients reported "action discovery failed").
  // Only lock the combinations that can actually be enforced.
  const ownerStatelessLockSafeTools = Boolean(opts.lockSafeTools);
  const auditLogPath = opts.auditLogPath || path.join(os.homedir(), ".superagent-r", "mcp-audit.log");
  const audit = createMcpAuditLogger(auditLogPath);

  // Per-session transports: no singleton remains. Every initialize creates a
  // fresh transport + MCP server pair, registered by mcp-session-id. A session
  // ID alone grants nothing: every request still requires valid credentials,
  // and a session is only usable with the identity it was created under.
  const registry = new McpSessionRegistry({
    maxSessions: opts.maxSessions,
    maxSessionsPerPrincipal: opts.maxSessionsPerPrincipal,
    idleTimeoutMs: opts.sessionIdleTimeoutMs,
    maxLifetimeMs: opts.sessionMaxLifetimeMs,
    minIdleAgeMs: opts.sessionMinIdleAgeMs,
    onSessionRemoved: opts.onSessionClosed,
  });
  let inFlightToolCalls = 0;
  if (opts.lockSafeTools && opts.allowDangerous !== false) {
    throw new Error("Safe-only MCP cannot enable dangerous tools");
  }
  const ownerMode = opts.ownerControlMode ?? "static-bearer-local";
  if (opts.ownerControlToken && (
      !/^[a-f0-9]{64}$/.test(opts.ownerControlToken) ||
      opts.ownerControlToken === opts.bearerToken ||
      !Number.isSafeInteger(opts.ownerStartedAt) || opts.ownerStartedAt! <= 0 ||
      (ownerMode === "static-bearer-local" &&
        (authMode !== "static-bearer" || opts.allowDangerous !== false))
    )) {
    throw new Error("Private owner control must be isolated from MCP client authentication");
  }
  if (!opts.ownerControlToken && (opts.ownerControlMode || opts.ownerStopHandler || opts.ownerPublicTunnelStarted)) {
    throw new Error("MCP owner-control metadata requires a private control token");
  }
  if (ownerMode === "managed-tunnel" && opts.ownerControlToken && !opts.ownerStopHandler) {
    throw new Error("Managed MCP tunnel owner requires a graceful stop handler");
  }
  // Existing MCP/OAuth instances without ownerControlToken are unchanged.
  let ownerDraining = false;
  let inFlightMcpRequests = 0;

  const httpServer = http.createServer(async (req, res) => {
    try {
      const pathname = new URL(req.url || "/", "http://127.0.0.1").pathname;
      // The opt-in private owner must count in-progress initialize and tool
      // requests; zero registered sessions does not imply a quiescent host.
      if (opts.ownerControlToken && (pathname === MCP_HTTP_PATH || pathname === "/")) {
        inFlightMcpRequests++;
        let finished = false;
        const settle = () => {
          if (!finished) { finished = true; inFlightMcpRequests--; }
        };
        res.once("finish", settle);
        res.once("close", settle);
      }
      // 1. Host validation (before everything else).
      if (!isHostAllowed(req.headers["host"], publicHostname, policy.allowedHosts)) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "invalid host" }));
        return;
      }
      // 2. Origin validation (before auth).
      if (!isOriginAllowed(req.headers["origin"], policy.allowedOrigins, allowNoOrigin)) {
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "origin not allowed" }));
        return;
      }
      if (pathname === "/_internal/owner/status" ||
          pathname === "/_internal/owner/drain" ||
          pathname === "/_internal/owner/stop") {
        // Owner-control is intentionally reachable only through a loopback Host
        // header. A public tunnel forwards its public Host and therefore cannot
        // use this route even if a control token were somehow disclosed.
        if (!opts.ownerControlToken) {
          res.writeHead(404, { "Cache-Control": "no-store" });
          res.end();
          return;
        }
        const ownerHost = String(req.headers["host"] || "").toLowerCase();
        const expectedLoopbackHosts = new Set([
          `127.0.0.1:${opts.port}`,
          `localhost:${opts.port}`,
        ]);
        if (!expectedLoopbackHosts.has(ownerHost)) {
          res.writeHead(404, { "Cache-Control": "no-store" });
          res.end();
          return;
        }
        if (!isAuthorized(req, opts.ownerControlToken)) {
          res.writeHead(401, { "Cache-Control": "no-store" });
          res.end();
          return;
        }
        const isStatus = pathname.endsWith("/status");
        if (req.method !== (isStatus ? "GET" : "POST")) {
          res.writeHead(405, { "Cache-Control": "no-store" });
          res.end();
          return;
        }
        if (pathname.endsWith("/drain")) ownerDraining = true;
        if (pathname.endsWith("/stop")) {
          if (!opts.ownerStopHandler) {
            res.writeHead(404, { "Cache-Control": "no-store" });
            res.end();
            return;
          }
          const stopUrl = new URL(req.url || "/", "http://127.0.0.1");
          const isForced = stopUrl.searchParams.get("force") === "1" || stopUrl.searchParams.get("force") === "true";
          if (!isForced && (!ownerDraining || registry.size !== 0 || inFlightMcpRequests !== 0)) {
            res.writeHead(409, { "Content-Type": "application/json", "Cache-Control": "no-store" });
            res.end(JSON.stringify({
              error: "owner must be drained with zero sessions and requests before stop",
              draining: ownerDraining,
              activeSessions: registry.size,
              inFlightRequests: inFlightMcpRequests,
            }));
            return;
          }
        }
        const ownerStatus = {
          version: 1, kind: "private_mcp_owner",
          port: opts.port, pid: process.pid, startedAt: opts.ownerStartedAt,
          mode: ownerMode,
          draining: ownerDraining, activeSessions: registry.size,
          inFlightRequests: inFlightMcpRequests,
          // Number of unresolved external tool effects is NOT tracked by
          // the transport and must never be incorrectly reported as zero.
          inflightToolEffects: "unknown" as const,
          safeToolsOnly: Boolean(opts.lockSafeTools),
          oauthEnabled: authMode === "oauth",
          publicTunnelStarted: Boolean(opts.ownerPublicTunnelStarted),
        };
        res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
        res.end(JSON.stringify(ownerStatus));
        if (pathname.endsWith("/stop")) {
          setImmediate(() => {
            void Promise.resolve(opts.ownerStopHandler?.()).catch(() => {});
          });
        }
        return;
      }
      // OAuth discovery/authorization/token endpoints are public by design
      // (RFC 8414 / RFC 9728). They never require the MCP access token.
      if (oauthRoutesConfig) {
        const oauthResult = await handleOAuthRoute(req, oauthRoutesConfig);
        if (oauthResult.handled) {
          res.writeHead(oauthResult.statusCode, oauthResult.headers);
          res.end(oauthResult.body);
          return;
        }
      }
      if (pathname !== MCP_HTTP_PATH && pathname !== "/") {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "not found" }));
        return;
      }
      normalizeAcceptHeader(req);
      if (req.method !== "POST" && req.method !== "GET" && req.method !== "HEAD" && req.method !== "DELETE") {
        res.writeHead(405, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "method not allowed" }));
        return;
      }
      // Authenticate before touching any MCP state. Produces the identity
      // that new sessions are bound to.
      let identity: McpIdentity | null = null;
      if (authMode === "oauth" && oauthStore) {
        const token = extractBearerToken(req);
        const canonicalResource = `${metadataBase}/mcp`;
        const record = token ? oauthStore.verifyAccessToken(token, canonicalResource) : null;
        if (record && token) {
          identity = {
            mode: "oauth",
            subject: record.clientId,
            scopes: record.scope,
            ownerConnectionName: record.ownerConnectionName ?? null,
            credentialHash: sha256Hex(token),
          };
        }
      } else if (isAuthorized(req, opts.bearerToken as string)) {
        const token = extractBearerToken(req) as string;
        identity = {
          mode: "static-bearer",
          subject: "bearer",
          scopes: [],
          credentialHash: sha256Hex(token),
        };
      }
      if (!identity) {
        const challenge = buildBearerChallenge(protectedResourceMetadataUrl(metadataBase), {
          invalidToken: classifyAuthHeader(req) === "bearer",
        });
        res.writeHead(challenge.statusCode, {
          "Content-Type": "application/json",
          "Cache-Control": "no-store",
          ...challenge.headers,
        });
        if (req.method === "HEAD" || req.method === "POST") {
          recordMcpOAuthAudit({
            stage: "mcp.endpoint_probe",
            method: req.method,
            statusCode: 401,
            ...describeUnauthorizedRequest(req),
          });
        }
        // HEAD must never return a body, while keeping authentication discovery
        // available through the WWW-Authenticate response header.
        res.end(req.method === "HEAD" ? undefined : JSON.stringify(challenge.body));
        return;
      }

      // Record authenticated presence for the local operator / project browser UI
      recordMcpIdentityPresence(identity);

      // A client may probe the protected endpoint before starting OAuth. Return
      // headers only, with no MCP session allocation or tool dispatch.
      if (req.method === "HEAD") {
        res.writeHead(204, {
          "Cache-Control": "no-store",
          "Content-Length": "0",
        });
        recordMcpOAuthAudit({
          stage: "mcp.endpoint_probe",
          method: "HEAD",
          statusCode: 204,
        });
        res.end();
        return;
      }

      const sessionIdHeader = req.headers["mcp-session-id"];
      const requestSessionId = typeof sessionIdHeader === "string" ? sessionIdHeader : undefined;
      if (ownerDraining && req.method === "POST" && !requestSessionId) {
        // No new stateless calls or initialize requests after drain. Requests
        // for already-bound sessions can finish normally until deleted/expired.
        res.writeHead(503, { "Content-Type": "application/json", "Retry-After": "5" });
        res.end(JSON.stringify({ error: "MCP owner draining: new requests disabled" }));
        return;
      }

      // Session servers capture the initialization identity in getIdentity().
      // Bind them to the *exact* current credential, not just OAuth client_id:
      // a refreshed token must initialize a fresh session, and a read-scoped
      // token from the same client must never inherit an old write-scoped one.
      const isSessionBound = (session: McpSessionEntry): boolean => {
        const id = identity as McpIdentity;
        return session.identity.mode === id.mode
          && session.identity.subject === id.subject
          && session.identity.credentialHash === id.credentialHash;
      };

      const readBody = async (): Promise<{ ok: true; body: unknown } | { ok: false }> => {
        try {
          return { ok: true, body: await readJsonBody(req) };
        } catch (e: any) {
          const tooLarge = e && typeof e.message === "string" && e.message.includes("too large");
          res.writeHead(tooLarge ? 413 : 400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: tooLarge ? "request body too large" : "invalid JSON body" }));
          return { ok: false };
        }
      };

      if (req.method === "DELETE") {
        if (!requestSessionId) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "mcp-session-id header required" }));
          return;
        }
        const toRemove = registry.get(requestSessionId);
        if (toRemove && !isSessionBound(toRemove)) {
          res.writeHead(403, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "session credential mismatch" }));
          return;
        }
        const removed = await registry.remove(requestSessionId, "client_delete");
        res.writeHead(removed ? 200 : 404, { "Content-Type": "application/json" });
        res.end(JSON.stringify(removed ? { ok: true } : { error: "unknown session" }));
        return;
      }

      if (requestSessionId) {
        const session = registry.get(requestSessionId);
        if (!session) {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "unknown mcp-session-id" }));
          return;
        }
        if (!isSessionBound(session)) {
          res.writeHead(403, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "session credential mismatch" }));
          return;
        }
        if (registry.isRetiring(requestSessionId)) {
          // Lifetime expired during another active request. Never repurpose
          // its credential-bound session or interrupt the in-flight work.
          res.writeHead(404, { "Content-Type": "application/json", "Cache-Control": "no-store" });
          res.end(JSON.stringify({ error: "MCP session expired; initialize a new session" }));
          return;
        }
        let body: unknown = undefined;
        if (req.method === "POST") {
          const r = await readBody();
          if (!r.ok) return;
          body = r.body;
        }
        if (registry.get(requestSessionId) !== session || registry.isRetiring(requestSessionId)) {
          // Session can expire/delete while a large POST body is being read.
          res.writeHead(404, { "Content-Type": "application/json", "Cache-Control": "no-store" });
          res.end(JSON.stringify({ error: "MCP session expired; initialize a new session" }));
          return;
        }
        registry.beginRequest(requestSessionId);
        if ((body as any)?.method === "tools/call") {
          registry.noteToolRequest(requestSessionId, (body as any)?.params?.name);
        }
        const diagnosticStage = getMcpDiagnosticStage(body);
        const diagnosticStart = performance.now();
        const isToolCall = diagnosticStage === "mcp.tools_call";
        if (isToolCall) inFlightToolCalls++;
        // A disconnected HTTP response does not cancel a still-running tool.
        // An SSE response can remain open after handleRequest resolves.
        const lease = createMcpResponseLease(res, () => {
          registry.endRequest(requestSessionId);
          if (isToolCall) inFlightToolCalls = Math.max(0, inFlightToolCalls - 1);
          if (diagnosticStage) {
            recordMcpOAuthAudit({
              stage: diagnosticStage,
              method: "POST",
              statusCode: res.statusCode || 200,
              durationMs: performance.now() - diagnosticStart,
            });
          }
        });
        try {
          await session.transport.handleRequest(req, res, body);
          lease.handlerResolved();
        } catch (error) {
          lease.handlerRejected();
          throw error;
        }
        return;
      }

      // No active session in registry: this must be a POST request.
      if (req.method !== "POST") {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "mcp-session-id header required for non-initialize requests" }));
        return;
      }
      const rb = await readBody();
      if (!rb.ok) return;

      const isInit = isInitializePayload(rb.body);
      if (isInit) {
        if (ownerDraining) {
          res.writeHead(503, { "Content-Type": "application/json", "Retry-After": "5" });
          res.end(JSON.stringify({ error: "MCP owner draining: new sessions disabled" }));
          return;
        }
        if (registry.isFull()) {
          registry.evictOldestIdle();
          if (registry.isFull()) {
            res.writeHead(503, { "Content-Type": "application/json", "Retry-After": "5" });
            res.end(JSON.stringify({ error: "too many concurrent MCP sessions" }));
            return;
          }
        }
        if (registry.isFullFor(identity as McpIdentity)) {
          registry.evictOldestIdle(identity as McpIdentity);
          if (registry.isFullFor(identity as McpIdentity)) {
            res.writeHead(429, { "Content-Type": "application/json", "Retry-After": "5" });
            res.end(JSON.stringify({ error: "too many concurrent MCP sessions for principal" }));
            return;
          }
        }
        const newTransport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => crypto.randomUUID(),
        });
        const sessionCtx: { sessionHash?: string } = {
          sessionHash: (identity as McpIdentity).credentialHash.slice(0, 16),
        };
        const sessionAudit = (info: McpAuditInfo) => audit({ ...info, sessionHash: sessionCtx.sessionHash });
        // Bind Delegate-CDP actor identity to the verified credential so multi-turn
        // Streamable HTTP reconnects retain ownership of claimed browser tabs.
        const principalSessionKey = deriveStatelessDelegatePrincipalSessionId(identity as McpIdentity);
        const principalWorkspaces = (globalThis as any).__superagentPrincipalWorkspaces ??= new Map();
        const savedWs = principalWorkspaces.get(principalSessionKey);
        const newServer = createSuperagentMcpServer({
          toolExposure: opts.toolExposure,
          allowedTools,
          onToolCall: sessionAudit,
          authMode,
          allowDangerous: opts.allowDangerous,
          lockSafeTools: Boolean(opts.lockSafeTools),
          getIdentity: () => identity,
          delegatePrincipalSessionId: principalSessionKey,
          workspace: process.cwd(),
          initialWorkspace: savedWs?.workspace,
          initialProjectId: savedWs?.projectId ?? null,
          initialProjectGrantRequired: savedWs?.requiresProjectGrant ?? false,
          onWorkspaceChanged: (state: unknown) => principalWorkspaces.set(principalSessionKey, state),
        } as McpServerOptions);
        await newServer.connect(newTransport);
        try {
          const diagnosticStage = getMcpDiagnosticStage(rb.body);
          const diagnosticStart = performance.now();
          try {
            await newTransport.handleRequest(req, res, rb.body);
          } finally {
            if (diagnosticStage) {
              recordMcpOAuthAudit({
                stage: diagnosticStage,
                method: "POST",
                statusCode: res.statusCode || 200,
                durationMs: performance.now() - diagnosticStart,
              });
            }
          }
        } finally {
          const assignedId = newTransport.sessionId;
          if (assignedId) {
            try {
              registry.add({
                sessionId: assignedId,
                transport: newTransport,
                identity: identity as McpIdentity,
                createdAt: Date.now(),
                lastActivityAt: Date.now(),
                ownerConnectionName: (identity as McpIdentity).mode === "oauth"
                  ? oauthStore?.ownerConnectionNameForTokenHash((identity as McpIdentity).credentialHash) ?? null
                  : null,
                claimedClientName: safeMcpClaimedClientLabel((rb.body as any)?.params?.clientInfo?.name),
                claimedClientVersion: safeMcpClaimedClientLabel((rb.body as any)?.params?.clientInfo?.version, 32),
              });
            } catch {
              try { await newTransport.close(); } catch { /* ignore */ }
              return;
            }
            newTransport.onclose = () => {
              void registry.remove(assignedId, "transport_close");
            };
          } else {
            try { await newTransport.close(); } catch { /* ignore */ }
          }
        }
        return;
      }

      // Stateless execution: handles direct POST requests without prior initialization
      // (e.g. tools/call, tools/list) as well as graceful recovery from stale/evicted session IDs.
      const statelessTransport = new StreamableHTTPServerTransport();
      const sessionCtx: { sessionHash?: string } = {
        sessionHash: (identity as McpIdentity).credentialHash.slice(0, 16),
      };
      const sessionAudit = (info: McpAuditInfo) => audit({ ...info, sessionHash: sessionCtx.sessionHash });
      const requestMethod = typeof (rb.body as any)?.method === "string" ? (rb.body as any).method : "";
      const isToolOnlyRequest = requestMethod.startsWith("tools/");
      const statelessPrincipalKey = deriveStatelessDelegatePrincipalSessionId(identity as McpIdentity);
      const statelessPrincipalWorkspaces = (globalThis as any).__superagentPrincipalWorkspaces ??= new Map();
      const savedStatelessWs = statelessPrincipalWorkspaces.get(statelessPrincipalKey);
      const statelessServer = createSuperagentMcpServer({
        toolExposure: opts.toolExposure,
        allowedTools,
        onToolCall: sessionAudit,
        authMode,
        allowDangerous: opts.allowDangerous,
        lockSafeTools: ownerStatelessLockSafeTools,
        getIdentity: () => identity,
        delegatePrincipalSessionId: statelessPrincipalKey,
        workspace: process.cwd(),
        initialWorkspace: savedStatelessWs?.workspace,
        initialProjectId: savedStatelessWs?.projectId ?? null,
        initialProjectGrantRequired: savedStatelessWs?.requiresProjectGrant ?? false,
        onWorkspaceChanged: (state: unknown) => statelessPrincipalWorkspaces.set(statelessPrincipalKey, state),
        skipResourcesAndPrompts: isToolOnlyRequest,
      } as McpServerOptions);
      await statelessServer.connect(statelessTransport);
      try {
        const diagnosticStage = getMcpDiagnosticStage(rb.body);
        const diagnosticStart = performance.now();
        const isToolCall = diagnosticStage === "mcp.tools_call";
        if (isToolCall) inFlightToolCalls++;
        try {
          await statelessTransport.handleRequest(req, res, rb.body);
        } finally {
          if (isToolCall) inFlightToolCalls = Math.max(0, inFlightToolCalls - 1);
          if (diagnosticStage) {
            recordMcpOAuthAudit({
              stage: diagnosticStage,
              method: "POST",
              statusCode: res.statusCode || 200,
              durationMs: performance.now() - diagnosticStart,
            });
          }
        }
      } finally {
        try { await statelessTransport.close(); } catch { /* ignore */ }
      }
    } catch {
      if (!res.headersSent) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "internal server error" }));
      }
    }
  });

  await new Promise<void>((resolve, reject) => {
    httpServer.once("error", reject);
    // SECURITY: bind loopback only. The Cloudflare tunnel is the sole network exposure.
    httpServer.listen(opts.port, "127.0.0.1", () => {
      httpServer.removeListener("error", reject);
      resolve();
    });
  });

  const boundPort = (httpServer.address() as any)?.port ?? opts.port;
  const unregisterSessionTelemetry = registerMcpSessionTelemetry(() => registry.snapshot());
  return {
    url: `http://127.0.0.1:${boundPort}${MCP_HTTP_PATH}`,
    port: boundPort,
    oauthStore,
    getSessionStats: () => registry.snapshot(),
    getConnectedAgentSessions: () => registry.connectedAgentSessions(),
    getActiveSessionIds: () => registry.activeSessionIds(),
    getInFlightToolCalls: () => inFlightToolCalls,
    close: () =>
      new Promise<void>((resolve) => {
        void (async () => {
          unregisterSessionTelemetry();
          try { await registry.closeAll(); } catch {}
          try {
            const { standaloneSshProjectProvider } = await import("./tools/standaloneSshProjectTools.js");
            await standaloneSshProjectProvider.closeAll();
          } catch {}
          httpServer.close(() => resolve());
        })();
      }),
  };
}

function getMcpDiagnosticStage(body: unknown): "mcp.initialize" | "mcp.tools_list" | "mcp.tools_call" | null {
  if (!body || typeof body !== "object") return null;
  const messages = Array.isArray(body) ? body : [body];
  for (const message of messages) {
    if (!message || typeof message !== "object") continue;
    const method = (message as { method?: unknown }).method;
    if (method === "initialize") return "mcp.initialize";
    if (method === "tools/list") return "mcp.tools_list";
    if (method === "tools/call") return "mcp.tools_call";
  }
  return null;
}
