/**
 * Chrome Remote Debugging (CDP) automation — drives the user's REAL Chrome
 * browser directly via http://127.0.0.1:9222, WITHOUT the Superagent Chrome
 * Extension and without any isolated background tab.
 *
 * Requires Chrome to be started with --remote-debugging-port=9222
 * (close ALL Chrome windows, then reopen Chrome from the taskbar shortcut).
 *
 * Every network hop is timeout-guarded: a closed debug port, a dead target,
 * or a silent tab fails fast with an actionable message instead of hanging.
 */
import { Tool } from "./types.js";
import { createHash } from "node:crypto";
import { get as httpGet, request as httpRequest } from "http";
import {
  CdpTarget, SnapshotEntry, PageOverview, snapshotStore, snapshotPrevStore,
  SNAPSHOT_JS, READ_PAGE_JS, buildExtractLinksJs, READY_STATE_JS,
  buildClickJs, buildTypeJs, buildWaitForJs, parseActionResult, parseTimeoutMs,
  formatSnapshotEntry, formatSnapshotDiff, formatContextHeader, resolveActionSelector,
  waitForInPage, handleIncomingCdpEvent, getRecentDialogs, clearCdpDialogs,
  formatDialogEntry, executeGetDialogsCommand, executeHandleDialogCommand,
} from "./chromeCdpHelpers.js";
import type { DomStateSnapshot } from "./chromeCdpTransition.js";
import { forgetPersistentCursorRegistrations } from "./chromeCdpCursor.js";
import { forgetManagedCdpTabIndicatorRegistration } from "./chromeCdpTabIndicator.js";
import type { CdpCursorKind } from "./chromeCdpCursorPresence.js";
import { CDP_AUDIT_COMMANDS, type CdpAuditCommand } from "./chromeCdpAudits.js";
import { CDP_DIAGNOSTIC_COMMANDS, recordCdpDebugEvent, type CdpDiagnosticCommand } from "./chromeCdpDiagnostics.js";
import { recordCdpSessionDiagnostic } from "./chromeCdpSessionArchive.js";
import { captureFileChooserEvent, type FileUploadCommand } from "./chromeCdpFileUpload.js";

import { AsyncLocalStorage } from "node:async_hooks";
import { listCdpSessions, getCdpExecutionState,
  type CdpParticipantRole } from "./chromeCdpSessionManager.js";
import type {
  GoogleWorkspaceApp,
  DocsVerificationScopes,
  WorkspaceFailureReason,
} from "./googleWorkspaceReader.js";

/**
 * Test hooks — read lazily so unit tests can point the tool at a mock CDP
 * server by setting env vars before each call.
 */
let resolvedHost: string | null = null;
let chromeCommonMod: typeof import("./chromeCommon.js") | null = null;
async function loadChromeCommon(): Promise<typeof import("./chromeCommon.js")> {
  return chromeCommonMod ??= await import("./chromeCommon.js");
}
const terminalCdpConfig = new AsyncLocalStorage<{ port: number }>();
const cdpAgentContext = new AsyncLocalStorage<{ agentId?: string; sessionToken?: string }>();
async function recorderScope(targetId: string): Promise<{ targetKey: string; actorId: string; generation: string }> {
  const actorId = cdpAgentContext.getStore()?.agentId;
  if (!actorId) throw new Error("Recording requires a claimed, authenticated CDP agent.");
  const session = (await listCdpSessions()).find(s =>
    s.port === cdpPort() && s.targetId === targetId &&
    s.participants.some(participant => participant.agentId === actorId));
  if (!session || !session.generation) throw new Error("Recording requires a live target lease.");
  return { targetKey: "managed:" + cdpPort() + ":" + targetId,
    actorId, generation: session.generation };
}
const snapshotKey = (targetId: string) =>
  `${cdpPort()}:${cdpAgentContext.getStore()?.agentId || "legacy"}:${targetId}:${getCdpExecutionState()?.revision ?? 0}`;


function cdpHost(): string {
  if (process.env.SUPERAGENT_CDP_HOST) return process.env.SUPERAGENT_CDP_HOST;
  return resolvedHost || "127.0.0.1";
}

function alternateHost(current: string): string | null {
  if (process.env.SUPERAGENT_CDP_HOST) return null;
  if (current === "127.0.0.1") return "::1";
  if (current === "::1") return "127.0.0.1";
  return null;
}

function cdpPort(): number {
  return terminalCdpConfig.getStore()?.port || Number(process.env.SUPERAGENT_CDP_PORT) || 9222;
}

function cdpTimeoutMs(): number {
  return Number(process.env.SUPERAGENT_CDP_TIMEOUT_MS) || 20000;
}

/** Exact user-facing message when the Chrome debug port is not reachable. */
export { CDP_PORT_CLOSED_MSG } from "./chromeCdpMessages.js";
import { CDP_PORT_CLOSED_MSG } from "./chromeCdpMessages.js";

function truncate(s: string, n: number): string {
  return s.length > n ? s.slice(0, n) + `… [truncated, ${s.length} chars total]` : s;
}

function httpGetJson(path: string, isRetry = false, overrideHost?: string): Promise<any> {
  const host = overrideHost || cdpHost();
  return new Promise((resolve, reject) => {
    const req = httpGet(
      { host, port: cdpPort(), path, timeout: cdpTimeoutMs() },
      (res) => {
        let data = "";
        res.on("data", (chunk) => {
          data += chunk;
        });
        res.on("end", () => {
          if (res.statusCode === 426) {
            wsGetJson(path).then(resolve, reject);
            return;
          }
          if (res.statusCode !== 200) {
            reject(new Error(`CDP endpoint ${path} returned HTTP ${res.statusCode}; expected 200 with a JSON body.`));
            return;
          }
          try {
            if (!overrideHost && !process.env.SUPERAGENT_CDP_HOST) {
              resolvedHost = host;
            }
            resolve(JSON.parse(data));
          } catch (e: any) {
            reject(new Error(`Invalid JSON from CDP endpoint ${path}: ${e.message}`));
          }
        });
      }
    );
    req.on("timeout", () => {
      req.destroy();
      reject(new Error(`Timed out after ${cdpTimeoutMs()}ms reaching the CDP endpoint ${path}.`));
    });
    req.on("error", async (err: any) => {
      if (err && (err.code === "ECONNREFUSED" || err.code === "ECONNRESET")) {
        const alt = alternateHost(host);
        if (alt && !overrideHost) {
          try {
            const altRes = await httpGetJson(path, isRetry, alt);
            resolvedHost = alt;
            resolve(altRes);
            return;
          } catch {
            // Alternate host also failed, proceed to auto-launch check
          }
        }
        if (!isRetry && !terminalCdpConfig.getStore()) {
          const started = await (await loadChromeCommon()).ensureCdpRunning(cdpHost(), cdpPort());
          if (started) {
            try {
              const retryRes = await httpGetJson(path, true);
              resolve(retryRes);
              return;
            } catch {}
          }
        }
        reject(new Error(terminalCdpConfig.getStore()
          ? "Configured local Electron/Chromium CDP port " + cdpPort() + " is not available; enable the app's remote debugging endpoint and retry. No process was started."
          : CDP_PORT_CLOSED_MSG));
      } else {
        reject(err);
      }
    });
  });
}

function httpPutJson(path: string, isRetry = false, overrideHost?: string): Promise<any> {
  const host = overrideHost || cdpHost();
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host, port: cdpPort(), path, method: "PUT", timeout: cdpTimeoutMs() },
      (res) => {
        let data = "";
        res.on("data", (chunk) => {
          data += chunk;
        });
        res.on("end", () => {
          try {
            if (!overrideHost && !process.env.SUPERAGENT_CDP_HOST) {
              resolvedHost = host;
            }
            resolve(data ? JSON.parse(data) : data);
          } catch {
            resolve(data);
          }
        });
      }
    );
    req.on("timeout", () => {
      req.destroy();
      reject(new Error(`Timed out after ${cdpTimeoutMs()}ms reaching the CDP endpoint ${path}.`));
    });
    req.on("error", async (err: any) => {
      if (err && (err.code === "ECONNREFUSED" || err.code === "ECONNRESET")) {
        const alt = alternateHost(host);
        if (alt && !overrideHost) {
          try {
            const altRes = await httpPutJson(path, isRetry, alt);
            resolvedHost = alt;
            resolve(altRes);
            return;
          } catch {}
        }
        if (!isRetry && !terminalCdpConfig.getStore()) {
          const started = await (await loadChromeCommon()).ensureCdpRunning(cdpHost(), cdpPort());
          if (started) {
            try {
              const retryRes = await httpPutJson(path, true);
              resolve(retryRes);
              return;
            } catch {}
          }
        }
        reject(new Error(terminalCdpConfig.getStore()
          ? "Configured local Electron/Chromium CDP port " + cdpPort() + " is not available; enable the app's remote debugging endpoint and retry. No process was started."
          : CDP_PORT_CLOSED_MSG));
      } else {
        reject(err);
      }
    });
    req.end();
  });
}

function wsGetJson(path: string): Promise<any> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      fn();
    };
    const fail = (msg: string): void => {
      done(() => reject(new Error(msg)));
    };
    (async () => {
      try {
        const { WebSocket } = await getWsModule();
        const host = cdpHost();
        const hostUrl = host.includes(":") ? `[${host}]` : host;
        const url = `ws://${hostUrl}:${cdpPort()}${path}`;
        const ws = new WebSocket(url, {
          handshakeTimeout: cdpTimeoutMs(),
          origin: `http://${hostUrl}:${cdpPort()}`,
        });
        const timer = setTimeout(() => {
          try {
            ws.close();
          } catch {
            /* ignore */
          }
          fail(
            `CDP discovery via WebSocket timed out for ${path}: the DevTools server answered HTTP 426 ` +
              `(Upgrade Required) but did not send the JSON document over the upgraded connection. ` +
              `This Chrome version may have removed plain discovery; try an older Chrome build.`
          );
        }, cdpTimeoutMs());
        ws.on("message", (data: any) => {
          clearTimeout(timer);
          const text = String(data);
          try {
            ws.close();
          } catch {
            /* ignore */
          }
          done(() => {
            try {
              resolve(JSON.parse(text));
            } catch (e: any) {
              reject(new Error(`Invalid JSON from CDP WebSocket endpoint ${path}: ${e.message}`));
            }
          });
        });
        ws.on("error", (err: any) => {
          clearTimeout(timer);
          fail(
            `CDP discovery via WebSocket failed for ${path}: ${(err && err.message) || String(err)}. ` +
              `The DevTools server answered HTTP 426 (Upgrade Required) but the WebSocket fallback did not yield the JSON document.`
          );
        });
        ws.on("close", (code: number) => {
          clearTimeout(timer);
          fail(
            `CDP discovery via WebSocket closed (code ${code}) for ${path} without sending the JSON document. ` +
              `The DevTools server answered HTTP 426 (Upgrade Required); this Chrome version may require a different discovery mechanism.`
          );
        });
      } catch (e: any) {
        fail(`CDP discovery via WebSocket could not start for ${path}: ${(e && e.message) || String(e)}`);
      }
    })();
  });
}

/** Public browser locator for the cross-IDE CDP coordinator.
 * Never accepts a caller-provided remote host. The CDP host is local only. */
export async function discoverCdpPages(port: number): Promise<Array<{ targetId: string; title: string; url: string }>> {
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error("Invalid CDP port.");
  return terminalCdpConfig.run({ port }, async () => (await listPageTargets()).slice(0, 100)
    .map(t => ({ targetId: t.id, title: t.title.slice(0, 160), url: t.url.slice(0, 2048) })));
}
/** Hash only the current CDP document URL for an operator preview binding.
 * Raw URL and query strings are never returned to the native WebView. */
export async function getLocalCdpTargetUrlDigest(port: number, targetId: string): Promise<string> {
  if (!Number.isInteger(port) || port < 1024 || port > 65535 ||
      !/^[A-Za-z0-9_-]{1,128}$/.test(targetId)) throw new Error("Invalid preview target.");
  return terminalCdpConfig.run({port}, async () => {
    const target = (await listPageTargets()).find(page => page.id === targetId);
    if (!target || typeof target.url !== "string" || !target.url)
      throw new Error("Preview document identity unavailable.");
    return createHash("sha256").update(target.url).digest("hex");
  });
}

/** Screenshot only for authenticated native operator preview after a verified
 * managed registration and active lease have been checked by the caller.
 * No output file or persistent image cache is created. */
export async function captureLocalCdpJpeg(port: number, targetId: string): Promise<string> {
  if (!Number.isInteger(port) || port < 1024 || port > 65535 ||
      !/^[A-Za-z0-9_-]{1,128}$/.test(targetId)) {
    throw new Error("Invalid native managed CDP preview target.");
  }
  return terminalCdpConfig.run({ port }, async () => {
    // Never call pickTarget: it could create or activate a tab as a side effect.
    const target = (await listPageTargets()).find(page => page.id === targetId);
    if (!target) throw new Error("Preview target is no longer an active page.");
    const response = await cdpSend(target, "Page.captureScreenshot", {
      format: "jpeg", quality: 55, captureBeyondViewport: false,
      fromSurface: true, optimizeForSpeed: true,
    });
    if (typeof response?.data !== "string")
      throw new Error("CDP preview unavailable.");
    return response.data;
  });
}

async function listPageTargets(): Promise<CdpTarget[]> {
  const targets: any = await httpGetJson("/json/list");
  if (!Array.isArray(targets)) {
    throw new Error("Unexpected response from CDP /json/list (not an array).");
  }
  return targets.filter((t: any) => t && (t.type === "page" || t.type === "webview") && t.webSocketDebuggerUrl);
}

async function pickTarget(targetId?: string, autoActivate = false, requireExplicitWhenMultiple = false): Promise<CdpTarget> {
  let pages = await listPageTargets();
  if (pages.length === 0) {
    try {
      await httpPutJson("/json/new");
      pages = await listPageTargets();
    } catch {
      /* continue to check */
    }
  }
  if (pages.length === 0) {
    throw new Error("No page targets found on the Chrome remote-debugging endpoint. Open a tab in Chrome and retry.");
  }
  pruneCdpConnections(pages.map((p) => p.webSocketDebuggerUrl));
  if ((requireExplicitWhenMultiple || !!cdpAgentContext.getStore()?.agentId) && !targetId && pages.length > 1) {
    throw new Error("Multiple Chrome/Electron CDP targets found. Specify targetId from list_targets before sending terminal input.");
  }
  const target = targetId ? pages.find((p) => p.id === targetId) : pages[0];
  if (!target) {
    throw new Error(`No page target with id '${targetId}'. Run command 'list_targets' to see available targets.`);
  }
  if (autoActivate && target.id) {
    httpPutJson(`/json/activate/${target.id}`).catch(() => {});
  }
  return target;
}

interface PendingCdpCall {
  resolve: (value: any) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  method: string;
}

interface CdpConnection {
  ws: any;
  url: string;
  nextId: number;
  pending: Map<number, PendingCdpCall>;
  lastUsed: number;
}

const cdpConnections = new Map<string, CdpConnection>();
const CDP_CONN_IDLE_MS = 60000;
let wsModule: any = null;

async function getWsModule(): Promise<any> {
  if (!wsModule) wsModule = await import("ws");
  return wsModule;
}

function closeCdpConnection(url: string, reason: string): void {
  const conn = cdpConnections.get(url);
  if (!conn) return;
  cdpConnections.delete(url);
  forgetPersistentCursorRegistrations(url);
  for (const p of conn.pending.values()) {
    clearTimeout(p.timer);
    p.reject(new Error(reason));
  }
  conn.pending.clear();
  try {
    conn.ws.close();
  } catch {
    /* ignore */
  }
}

function pruneCdpConnections(liveUrls: string[]): void {
  const live = new Set(liveUrls);
  for (const url of Array.from(cdpConnections.keys())) {
    // Connections on a different Electron CDP port belong to another target scope.
    try { if (Number(new URL(url).port) !== cdpPort()) continue; } catch { continue; }
    if (!live.has(url)) {
      closeCdpConnection(url, "CDP target is no longer open in Chrome; connection dropped.");
    }
  }
}

const cdpConnectionOpenings = new Map<string, Promise<CdpConnection>>();
async function getCdpConnection(target: CdpTarget): Promise<CdpConnection> {
  const key = target.webSocketDebuggerUrl + "|" + cdpHost();
  const pending = cdpConnectionOpenings.get(key);
  if (pending) return pending;
  const opening = openCdpConnection(target);
  cdpConnectionOpenings.set(key, opening);
  try { return await opening; }
  finally {
    if (cdpConnectionOpenings.get(key) === opening) cdpConnectionOpenings.delete(key);
  }
}
async function openCdpConnection(target: CdpTarget): Promise<CdpConnection> {
  let url = target.webSocketDebuggerUrl;
  if (resolvedHost === "::1" && url.includes("://127.0.0.1:")) {
    url = url.replace("://127.0.0.1:", "://[::1]:");
  } else if (resolvedHost === "127.0.0.1" && url.includes("://[::1]:")) {
    url = url.replace("://[::1]:", "://127.0.0.1:");
  }
  const existing = cdpConnections.get(url);
  if (existing) {
    let open = false;
    try {
      open = existing.ws.readyState === 1;
    } catch {
      open = false;
    }
    if (open && Date.now() - existing.lastUsed <= CDP_CONN_IDLE_MS) {
      existing.lastUsed = Date.now();
      return existing;
    }
    closeCdpConnection(
      url,
      "CDP connection to the target tab was closed or idle too long; it will be re-established on the next command."
    );
  }
  const { WebSocket } = await getWsModule();
  const timeoutMs = cdpTimeoutMs();
  const connectionPort = cdpPort();
  const conn: CdpConnection = { ws: null as any, url, nextId: 1, pending: new Map(), lastUsed: Date.now() };
  const ws = new WebSocket(url, { handshakeTimeout: timeoutMs });
  conn.ws = ws;
  cdpConnections.set(url, conn);
  ws.on("message", (data: any) => {
    let msg: any;
    try {
      msg = JSON.parse(String(data));
    } catch {
      return;
    }
    if (msg && typeof msg.id === "number") {
      const p = conn.pending.get(msg.id);
      if (!p) return;
      conn.pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.error) {
        p.reject(new Error(`CDP '${p.method}' error: ${msg.error.message || JSON.stringify(msg.error)}`));
      } else {
        p.resolve(msg.result !== undefined ? msg.result : {});
      }
    } else if (msg && msg.id === undefined && typeof msg.method === "string") {
      const safeDebugEvent = recordCdpDebugEvent(target.id, msg.method, msg.params);
      if (safeDebugEvent) recordCdpSessionDiagnostic("managed:" + connectionPort + ":" + target.id, safeDebugEvent);
      captureFileChooserEvent(target.id, msg.method, msg.params);
      handleIncomingCdpEvent(target.id, msg.method, msg.params, (m, p) => {
        try {
          ws.send(JSON.stringify({ id: conn.nextId++, method: m, params: p }));
        } catch {}
      });
    }
  });
  const onDead = (why: string) => {
    if (cdpConnections.get(url) === conn) {
      if (conn.pending.size > 0) closeCdpConnection(url, why);
      else {
        cdpConnections.delete(url);
        forgetPersistentCursorRegistrations(url);
        forgetManagedCdpTabIndicatorRegistration(url);
      }
    }
  };
  ws.on("error", (err: any) => onDead(`CDP WebSocket error: ${(err && err.message) || String(err)}`));
  ws.on("close", () => onDead("CDP WebSocket to the target tab closed unexpectedly."));
  const opened = await new Promise<boolean>((resolve) => {
    const t = setTimeout(() => resolve(false), timeoutMs);
    ws.once("open", () => { clearTimeout(t); resolve(true); });
    ws.once("error", () => { clearTimeout(t); resolve(false); });
    ws.once("close", () => { clearTimeout(t); resolve(false); });
  });
  if (!opened || cdpConnections.get(url) !== conn) {
    closeCdpConnection(url, `Timed out after ${timeoutMs}ms opening CDP WebSocket to the target tab.`);
    throw new Error(`Timed out after ${timeoutMs}ms opening CDP WebSocket to the target tab.`);
  }
  try {
    ws.send(JSON.stringify({ id: conn.nextId++, method: "Page.enable", params: {} }));
  } catch {}
  conn.lastUsed = Date.now();
  return conn;
}

async function cdpSend(target: CdpTarget, method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<any> {
  const conn = await getCdpConnection(target);
  const timeoutMs = cdpTimeoutMs();
  const id = conn.nextId++;
  return new Promise<any>((resolve, reject) => {
    const timer = setTimeout(() => {
      conn.pending.delete(id);
      reject(new Error(`Timed out after ${timeoutMs}ms waiting for CDP '${method}' response from the target tab.`));
    }, timeoutMs);
    conn.pending.set(id, { resolve, reject, timer, method });
    conn.lastUsed = Date.now();
    try {
      conn.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? {sessionId} : {}) }));
    } catch (e: any) {
      conn.pending.delete(id);
      clearTimeout(timer);
      const msg = `CDP WebSocket send failed for '${method}': ${(e && e.message) || String(e)}`;
      closeCdpConnection(conn.url, msg);
      reject(new Error(msg));
    }
  });
}

async function waitForCdpDocumentReady(target: CdpTarget, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await cdpSend(target, "Runtime.evaluate", {
        expression: READY_STATE_JS,
        returnByValue: true,
      });
      const state = r?.result?.value;
      if (state === "complete" || state === "interactive") return;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

async function openTemporaryCdpReadTarget(url: string): Promise<CdpTarget> {
  const res: any = await httpPutJson("/json/new?" + encodeURIComponent(url));
  const id = res && res.id ? String(res.id) : "";
  if (!id) throw new Error("Chrome did not return a target id for the temporary Workspace read tab.");
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const pages = await listPageTargets();
    const target = pages.find((t) => t.id === id);
    if (target) {
      await waitForCdpDocumentReady(target, 5000);
      const contentDeadline = Date.now() + 8000;
      while (Date.now() < contentDeadline) {
        try {
          const probe = await cdpSend(target, "Runtime.evaluate", {
            expression: "(() => ({ body: String(document.body && document.body.innerText || '').length, frames: document.querySelectorAll('iframe').length, tables: document.querySelectorAll('table').length }))()",
            returnByValue: true,
          });
          const state = probe?.result?.value;
          if (state && (Number(state.body) > 100 || Number(state.frames) > 0 || Number(state.tables) > 0)) break;
        } catch {}
        await new Promise((resolve) => setTimeout(resolve, 150));
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
      return target;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("Temporary Workspace read tab did not become available.");
}

async function closeTemporaryCdpReadTarget(target: CdpTarget | null): Promise<void> {
  if (!target) return;
  try {
    await httpPutJson("/json/close/" + target.id);
  } catch {}
  closeCdpConnection(target.webSocketDebuggerUrl, "Temporary Workspace read tab closed.");
}

function axNamesFromTree(tree: any): string[] {
  const nodes = Array.isArray(tree?.nodes) ? tree.nodes : [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const node of nodes) {
    const role = String(node?.role?.value || "");
    if (!["StaticText", "InlineTextBox", "heading", "paragraph", "link", "cell"].includes(role)) continue;
    const name = String(node?.name?.value || "").replace(/\s+/g, " ").trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    out.push(name);
  }
  return out;
}

async function enrichDocsWithAccessibility(target: CdpTarget, value: any): Promise<any> {
  try {
    await cdpSend(target, "Accessibility.enable", {});
    const tree = await cdpSend(target, "Accessibility.getFullAXTree", {});
    const names = axNamesFromTree(tree);
    const axText = names.join("\n");
    if (axText) {
      value.axText = axText;
      if (axText.length > String(value.bodyText || "").length) value.bodyText = axText;
    }

    const pagesSeen = new Set<number>();
    let pageCount = Number(value.pageCount || 0);
    for (const name of names) {
      const re = /\b(?:page\s*)?(\d+)\s+(?:of|dari)\s+(\d+)\b/ig;
      let match: RegExpExecArray | null;
      while ((match = re.exec(name))) {
        pagesSeen.add(Number(match[1]));
        pageCount = Math.max(pageCount, Number(match[2]));
      }
      const onPage = name.match(/\bon page\s+(\d+)\b/i);
      if (onPage) pagesSeen.add(Number(onPage[1]));
    }
    value.pageCount = pageCount || undefined;
    value.pagesSeen = Array.from(pagesSeen).filter((n) => Number.isFinite(n)).sort((a, b) => a - b);
    value.pagesRead = value.pagesSeen.length || (pageCount === 1 && value.bodyText ? 1 : 0);
    value.completeCandidate = Boolean(pageCount > 0 && value.pagesRead >= pageCount);
    if (!value.completeCandidate) {
      value.warnings = [
        ...(Array.isArray(value.warnings) ? value.warnings : []),
        pageCount > 1
          ? "Docs preview content was extracted, but all pages were not independently observed through the accessibility tree."
          : "Docs completeness could not be proven from the current preview/accessibility representation.",
      ];
    }
  } catch (error: any) {
    value.completeCandidate = false;
    value.warnings = [
      ...(Array.isArray(value.warnings) ? value.warnings : []),
      "Accessibility traversal unavailable: " + (error?.message || String(error)),
    ];
  }
  return value;
}

async function fetchDocsTextExport(target: CdpTarget, originalUrl: string): Promise<string | null> {
  try {
    if ((await listCdpSessions()).some((session) => session.port === cdpPort())) return null;
    const url = new URL(originalUrl);
    const parts = url.pathname.split("/").filter(Boolean);
    const dIndex = parts.indexOf("d");
    const documentId = dIndex >= 0 ? parts[dIndex + 1] : "";
    if (!documentId) return null;
    const uIndex = parts.indexOf("u");
    const accountPrefix =
      uIndex >= 0 && /^\d+$/.test(parts[uIndex + 1] || "")
        ? "/u/" + parts[uIndex + 1]
        : (url.searchParams.get("authuser") && /^\d+$/.test(url.searchParams.get("authuser") || "")
          ? "/u/" + url.searchParams.get("authuser")
          : "");

    const cookieResp = await cdpSend(target, "Network.getCookies", {
      urls: ["https://docs.google.com/", "https://accounts.google.com/"],
    });
    const cookies = Array.isArray(cookieResp?.cookies) ? cookieResp.cookies : [];
    const cookieHeader = cookies
      .filter((c: any) => c && c.name && c.value)
      .map((c: any) => String(c.name) + "=" + String(c.value))
      .join("; ");
    if (!cookieHeader) return null;

    const exportUrl =
      "https://docs.google.com/document" +
      accountPrefix +
      "/d/" +
      encodeURIComponent(documentId) +
      "/export?format=txt";
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    let response: Response;
    try {
      response = await fetch(exportUrl, {
        headers: {
          Cookie: cookieHeader,
          "User-Agent": "Mozilla/5.0",
        },
        redirect: "follow",
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
    if (!response.ok) return null;
    const contentType = String(response.headers.get("content-type") || "").toLowerCase();
    if (!contentType.includes("text/plain")) return null;
    const text = await response.text();
    return text.trim() ? text : null;
  } catch {
    return null;
  }
}

export const _cdpTestHooks = {
  connectionCount: (): number => cdpConnections.size,
  closeAll: (): void => {
    for (const url of Array.from(cdpConnections.keys())) {
      closeCdpConnection(url, "CDP test teardown: connection closed.");
    }
  },
  clearSnapshots: (): void => {
    snapshotStore.clear();
    snapshotPrevStore.clear();
    clearCdpDialogs();
  },
  resetResolvedHost: (): void => {
    resolvedHost = null;
  },
};

/**
 * Drive the real Chrome via remote debugging - no extension needed.
 */
export const controlChromeCdpTool: Tool = {
  name: "control_chrome_cdp",
  description:
    "Control the user's real Chrome via CDP port 9222 (--remote-debugging-port=9222); no extension required. Supports tabs/navigation, DOM snapshot/extraction, read_terminal for xterm.js/hterm, click/type/forms, dialogs, screenshots/PDF, cookies, media, cursor/drag-and-drop, device emulation, upload_file/list_file_inputs/handle_file_chooser/verify_upload (direct CDP and optional Windows native Open dialog), and UI transition verification. " +
    "Audits: page_audit, accessibility_audit, seo_audit, responsive_audit, performance_metrics. Diagnostics: start_debug_capture/read_debug_capture/stop_debug_capture/clear_debug_capture for bounded console, exception, and network metadata. " +
    "Use evaluate only for trusted, intentional page JavaScript. Cookie values and large artifacts are summarized by default. Arguments can be passed at top level or inside payload.",
  parameters: {
    type: "object",
    properties: {
      command: {
        type: "string",
        enum: [
          "list_targets", "claim_target", "release_target", "recover_session", "recover_target", "list_sessions", "coordinator_status", "transport_status",
          "heartbeat_session", "pause_target", "resume_target", "share_target", "stop_sharing", "invite_agent", "join_target", "leave_target", "revoke_agent", "handover_target", "session_participants", "shared_snapshot", "new_tab", "close_tab", "activate", "navigate", "evaluate", "snapshot", "read_page", "read_workspace", "read_accessibility_tree", "inspect_frames", "capture_dom_snapshot", "read_terminal", "read_terminal_delta", "write_terminal", "send_terminal_key", "list_terminal_sessions", "clear_terminal_sessions", "monitor_terminal_agents", "watch_terminal", "execute_terminal", "recover_terminal", "discover_desktop_targets", "extract_links", "click", "type", "wait_for",
          "select_option", "check_form", "verify_action", "get_dialogs", "handle_dialog", "list_file_inputs", "upload_file", "handle_file_chooser", "verify_upload", "screenshot", "pdf",
          "get_cookies", "inspect_media_devices", "mock_display_media", "handle_screen_share", "move_cursor", "hover_cursor", "click_cursor", "scroll_cursor", "show_cursor", "hide_cursor", "get_cursor",
          "drag_and_drop", "drag", "emulate_device", "highlight_target", "clear_highlight",
           "inspect_qualified_frames", "frame_read", "frame_highlight", "frame_click",
           "frame_snapshot", "frame_type", "frame_scroll",
           "record_start", "record_stop", "record_status", "record_export",
           "record_session_start", "record_session_stop", "record_session_status",
           "replay_preview", "replay_cursor",
            "replay_prepare_click", "replay_execute_click",
           "workflow_start", "workflow_status", "workflow_skip",
           ...CDP_AUDIT_COMMANDS, ...CDP_DIAGNOSTIC_COMMANDS,
        ],
        description: "CDP command to execute on the real Chrome browser.",
      },
      transport: { type: "string", enum: ["managed", "delegate", "auto"], description: "Browser transport. Omitted remains managed for v1.8 compatibility." },
      delegateClientId: { type: "string", description: "Explicit connected Delegate Chrome profile ID." },
      delegateTabId: { type: "number", description: "Explicit Chrome tab ID inside the selected Delegate profile." },
      connectionId: { type: "string", description: "Optional backend connection identity; for Delegate this is the clientId." },
      payload: {
        type: "string",
        description:
          'JSON string or object payload. new_tab: {"url": "https://..."}. navigate: {"url": "https://...", "screenshot": true}. evaluate: {"expression": "document.title"}. snapshot: {} (numbered interactive-element list). read_page: {} (generic visible text/headings/alerts/frames). read_workspace: {} (structured Google Docs/Sheets/Slides/Drive/Forms reader with verification). extract_links: {"pattern": "verify"}. click: {"index": 3, "observe": true, "smooth": true} or {"selector": "#login"}. select_option: {"index": 5, "option": "Paket Basic"} or {"selector": "[role=combobox]", "option": "Yes"}. check_form: {"selector": "form"} (pre-flight check for missing required fields & submit readiness). drag_and_drop: {"source": "#card", "target": "#column", "mode": "mouse"|"html5", "screenshot": true}. emulate_device: {"preset": "mobile"|"tablet"|"desktop"|"reset", "orientation": "portrait"|"landscape", "screenshot": true}. verify_action: {"index": 3}. get_dialogs: {"clear": false}. handle_dialog: {"accept": true, "promptText": "..."}. inspect_media_devices: {"grantPermissions": true}. move_cursor: {"x": 400, "y": 300, "visualCursor": true}. hover_cursor: {"selector":"#menu","dwell_ms":500} sends native pointer events, awaits tooltip hover state. click_cursor: {"selector":"#button"} sends one native press/release (unlike DOM click). type: {"index": 2, "text": "hello"}. screenshot: {"fullPage": true, "outputPath": "shot.png"}.',
      },
       files: { type: "array", items: { type: "string" }, description: "1-10 absolute local file paths for upload_file." },
       filePath: { type: "string", description: "One absolute local path to upload." },
       inputIndex: { type: "number", description: "Zero-based matching file input index when multiple exist." },
       allowOutsideWorkspace: { type: "boolean", description: "Allow explicitly requested file outside workspace; requires confirmExternalFile=true." },
       confirmExternalFile: { type: "boolean", description: "Explicit acknowledgment that file outside workspace may be sent to this website." },
       successSelector: { type: "string", description: "Optional selector for page-level upload evidence; not proof of server storage." },
       nativeDialog: { type: "boolean", description: "Opt-in Windows UI Automation fallback for an already-open native Chrome Open File dialog." },
       confirmNativeDialog: { type: "boolean", description: "Explicit confirmation required to interact with native Windows dialog." },
       windowTitle: { type: "string", description: "Optional exact native Open dialog title for disambiguation." },
       arm: { type: "boolean", description: "handle_file_chooser: intercept next chooser (managed transport)." },
       triggerSelector: { type: "string", description: "Delegate handle_file_chooser: click selector while interception is active." },
       url: { type: "string", description: "Optional top-level URL convenience shortcut for new_tab or navigate." },
      index: { type: "number", description: "Optional top-level element index for click/type or terminal index for read/write_terminal." },
      text: { type: "string", description: "Optional top-level text convenience shortcut for type or wait_for." },
      selector: { type: "string", description: "Optional top-level CSS selector convenience shortcut for click, type, wait_for, select_option, check_form, or read_terminal." },
      max_lines: { type: "number", description: "read_terminal maximum lines per page (default 80, max 200)." },
      before_line: { type: "number", description: "read_terminal: exclusive zero-based end line; pass the previous startLine to fetch older scrollback." },
      enter: { type: "boolean", description: "write_terminal: explicitly send Enter after typing (default false)." },
      terminal_id: { type: "string", description: "Opaque terminal ID returned by read_terminal, remains stable across pane reordering until reload." },
      allow_dangerous: { type: "boolean", description: "Explicit acknowledgment for high-risk terminal shell commands." },
      multiline_mode: { type: "string", enum: ["reject", "bracketed", "base64", "raw"], description: "Terminal multiline input mode; base64 requires verify_shell:posix." },
      allow_visual_fallback: { type: "boolean", description: "Explicitly allow cropped screenshot for canvas-only terminal; no output verification." },
      auto_crop_screenshot: { type: "boolean", description: "Alias for allow_visual_fallback." },
      expected_output: { type: "string", description: "execute_terminal/watch_terminal: literal text to look for in fresh terminal output." },
      wait_ms: { type: "number", description: "watch_terminal/execute_terminal: bounded wait, max 15000ms." },
      verify_shell: { type: "string", enum: ["posix", "powershell"], description: "execute_terminal: opt-in shell-specific exit-code marker. Without it exit status remains unknown." },
      force_new_command: { type: "boolean", description: "Explicitly override a still-pending verified shell command on the same pane." },
      rebind_on_reload: { type: "boolean", description: "recover_terminal: reconnect to one uniquely detected terminal if the old terminal_id is stale after reload." },
      debug_port: { type: "number", description: "Local Chromium/Electron CDP port, e.g. 9222 or TLine's explicitly enabled port." },
      debug_ports: { type: "string", description: "discover_desktop_targets: comma-separated local debugging ports." },
      key: { type: "string", description: "send_terminal_key: Enter, Tab, Escape, Backspace, Delete, arrows, Home/End, PageUp/PageDown, Insert, Ctrl+A/C/D/E/K/L/R/U/W/Z, F1-F12." },
      viewport_only: { type: "boolean", description: "read_terminal: read only visible viewport from exposed xterm buffer." },
      option: { type: "string", description: "Optional option label, text, or value to select for select_option." },
      exact: { type: "boolean", description: "Optional exact match flag for select_option." },
      pattern: { type: "string", description: "Optional top-level keyword filter pattern for extract_links." },
      source: { type: "string", description: "Optional source selector or index for drag_and_drop." },
      target: { type: "string", description: "Optional target selector or index for drag_and_drop." },
      mode: { type: "string", enum: ["mouse", "html5", "both"], description: "Optional drag_and_drop mode ('mouse' [default], 'html5', or 'both')." },
      preset: { type: "string", description: "Optional device preset for emulate_device ('mobile', 'tablet', 'desktop', 'android', 'laptop', 'reset')." },
      device: { type: "string", description: "Alias for preset in emulate_device." },
      orientation: { type: "string", enum: ["portrait", "landscape"], description: "Optional screen orientation for emulate_device ('portrait' or 'landscape')." },
      width: { type: "number", description: "Optional custom viewport width in pixels for emulate_device or set_viewport." },
      height: { type: "number", description: "Optional custom viewport height in pixels for emulate_device or set_viewport." },
      scale: { type: "number", description: "Optional device pixel ratio scale factor (e.g. 1, 2, 3) for emulate_device." },
      touch: { type: "boolean", description: "Optional flag to enable or disable touch emulation for emulate_device." },
      userAgent: { type: "string", description: "Optional custom User-Agent override for emulate_device." },
      native: { type: "boolean", description: "Optional top-level flag to dispatch native CDP Input keystrokes." },
      screenshot: { type: "boolean", description: "Optional top-level flag to capture a visual screenshot alongside the action." },
      outputPath: { type: "string", description: "Optional custom file path to save the screenshot image PNG." },
      fullPage: { type: "boolean", description: "Optional flag to capture full scrollable page beyond current viewport." },
      format: { type: "string", enum: ["png", "jpeg", "webp"], description: "Optional image format for screenshot (default 'png')." },
      quality: { type: "number", description: "Optional compression quality for jpeg/webp screenshot (0-100)." },
      grantPermissions: { type: "boolean", description: "Optional flag to grant microphone, camera, and speakerSelection permissions via CDP." },
      resetPermissions: { type: "boolean", description: "Optional flag to reset permissions via CDP." },
      smooth: { type: "boolean", description: "Glide named cursor along actual CDP mouseMoved events before clicking." },
      nativeClick: { type: "boolean", description: "Opt in to native CDP mousePressed/mouseReleased instead of a DOM click (never both). Prefer click_cursor for explicit real mouse interactions." },
      dwell_ms: { type: "number", description: "hover_cursor native hover dwell 0-5000 ms (default 450); click_cursor dwell before press." },
      press_ms: { type: "number", description: "click_cursor button hold duration 0-1000 ms (default 65)." },
      x: { type: "number", description: "Optional x coordinate for cursor movement or positioning." },
      y: { type: "number", description: "Optional y coordinate for cursor movement or positioning." },
      deltaX: { type: "number", description: "scroll_cursor horizontal native CDP wheel delta." },
      deltaY: { type: "number", description: "scroll_cursor vertical native CDP wheel delta." },
      steps: { type: "number", description: "Optional step count for cursor trajectory interpolation." },
      visualCursor: { type: "boolean", description: "Named CDP pointer overlay is enabled by default for mouse actions; set false to disable." },
      cursorName: { type: "string", description: "Optional visible cursor label (up to 40 characters). Agent identity remains authenticated separately." },
      ttlMs: { type: "number", description: "highlight_target marker lifetime in milliseconds, clamped to 250-5000." },
      highlightBeforeClick: { type: "boolean", description: "Preflight and re-check visible, unobscured element before clicking; fail closed if layout changes." },
      frameId: { type: "string", description: "Explicit qualified iframe CDP frameId from inspect_qualified_frames. Never falls back to parent DOM." },
      recordingId: { type: "string", description: "Opaque ID returned by record_start; required for export and replay." },
      video: { type: "boolean", description: "record_session_start: enabled by default; capture exact authorized Chrome tab as MP4 under the CURRENT PROJECT .superagent/recordings/cdp directory." },
      videoPreset: { type: "string", enum: ["compact","standard","detail"], description: "record_session_start: compact 640x360 3 FPS; standard 960x540 5 FPS (default); detail 1280x720 5 FPS." },
      confirmSensitiveVideo: { type: "boolean", description: "record_session_start: required explicit true. Video may contain passwords, messages, and other visible sensitive page data. 10-minute maximum, no audio." },
      workflowId: { type: "string", description: "Opaque workflow ID returned by workflow_start; enforces recorded action order." },
      confirmSkip: { type: "boolean", description: "Required true to skip a manual-only workflow step." },
      approvalId: { type: "string", description: "Opaque one-time request ID from replay_prepare_click after local operator approval." },
      sequence: { type: "number", description: "Recorded action sequence for replay_preview/replay_cursor." },
      confirmReplay: { type: "boolean", description: "Required true for replay_cursor; only harmless pointer movement is replayable." },
      targetId: { type: "string", description: "Optional CDP target id. Pass explicitly when multiple agents control tabs." },
      agentId: { type: "string", description: "Stable agent identity for CDP tab ownership." },
      sessionToken: { type: "string", description: "Secret capability returned by claim_target. Required for actions on claimed tabs." },
      previousTargetId: { type: "string", description: "recover_target: previous owned tab ID; targetId is the explicitly selected replacement tab ID." },
      recoverByUrl: { type: "boolean", description: "Recover only when exactly one Chrome tab has expectedUrl; no ambiguous takeover." },
      expectedUrl: { type: "string", description: "Required for resume_target: exact current tab URL after fresh snapshot; also used for recover_target." },
      memberId: { type: "string", description: "invite_agent/revoke_agent/handover_target: named participant agentId." },
      role: { type: "string", enum: ["observer", "contributor"], description: "invite_agent participant permission." },
      inviteId: { type: "string", description: "join_target: invitation identifier issued by owner." },
      invitationToken: { type: "string", description: "join_target: one-time secret invitation capability; never log." },
      priority: { type: "number", description: "Optional queue priority 0 (highest) through 9 (lowest), default 5." },
      expectedRevision: { type: "number", description: "Optimistic tab revision. Reject stale writes." },
      queue_wait_ms: { type: "number", description: "Maximum time to wait in the per-tab queue (0-120000ms)." },
      includeImageData: { type: "boolean", description: "Include screenshot data inline; disabled by default." }, includeValues: { type: "boolean", description: "Expose sensitive cookie values; disabled by default." }, includeBase64: { type: "boolean", description: "Include bounded PDF base64; disabled by default." },
      gid: { type: "number", description: "read_workspace: optional Google Sheets gid override for reading a specific sheet tab." }, all_sheets: { type: "boolean", description: "read_workspace: read all sheets in the workbook rather than only the active sheet." }, rich_blocks: { type: "boolean", description: "read_workspace: for Google Docs, extract ordered rich blocks (paragraphs, headings, lists, images, tables) preserving image anchors and positions." }, cursor: { type: "number", description: "read_workspace/read_accessibility_tree pagination cursor." }, max_items: { type: "number", description: "read_workspace/read_accessibility_tree maximum structured items per page." }, max_chars: { type: "number", description: "Bounded page/audit report output." }, max_links: { type: "number", description: "Maximum links returned by read_page." }, limit: { type: "number", description: "Maximum debug events returned (1-300)." }
    },
    required: ["command"],
  },
  execute: async (args: Record<string, unknown>, _cwd: string, signal?: AbortSignal) => {
    const [
      { captureCdpScreenshot, formatScreenshotResult, attachScreenshotIfRequested },
      { executeVerifyAction, captureDomState, observeActionTransition, formatTransitionSummary },
      { executeInspectMediaDevices, executeMockDisplayMedia, executeHandleScreenSharePrompt },
      { executeDeviceEmulationCommand },
      { executeTargetHighlightCommand },
      { inspectCdpFrameTree, executeQualifiedFrameAction },
      { executeFrameUtility },
      { prepareReplayClick, consumeApprovedReplayClick },
      { startRecordedWorkflow, getRecordedWorkflow, activeRecordedWorkflowId, assertNextWorkflowStep, consumeNextWorkflowStep, skipManualWorkflowStep },
      { publishCdpCursorPresence, removeCdpCursorPresence },
      { executeCursorCommand, dispatchHumanMouseMove, dispatchHumanMouseClick, resolveElementCenterPoint, executeDragAndDropCommand, removePersistentCursorOverlay, getCursorPosition },
      { showManagedCdpTabIndicator, hideManagedCdpTabIndicator },
      { beginBrowserActionRecording, stopBrowserActionRecording, browserActionRecordingStatus, appendBrowserActionRecord, hasActiveBrowserActionRecording, readBrowserActionRecording, previewSafeCursorReplay },
      { executeSelectOptionCommand, executeCheckFormCommand },
      { executeCdpAuditCommand },
      { executeCdpDiagnosticsCommand, isCdpDebugCaptureActive },
      { saveCdpPdfArtifact },
      { startCdpSessionArchive, stopCdpSessionArchive, getCdpSessionArchiveStatus, recordCdpSessionCommand },
      { executeCdpTerminalCommand },
      { executeFileUploadCommand },
      { discoverDesktopTargets },
      { claimCdpTarget, releaseCdpTarget, withCdpTargetWrite, withCdpTargetRead, cdpCoordinatorStatus, rebindCdpTarget, setCdpSharing, inviteCdpAgent, joinCdpTarget, leaveCdpTarget, revokeCdpAgent, handoverCdpTarget, getCdpParticipation, heartbeatCdpSession, pauseCdpTarget, resumeCdpTarget, withCdpOwnedTabIndicator },
      { classifyCdpCommand },
      { executeDelegateChromeCommand },
      { isDelegateMcpBoundary, assertDelegateMcpActorForCommand },
      { getBrowserTransport, resolveBrowserTransport },
      { parseBrowserTargetId, serializeBrowserTarget },
      { detectGoogleWorkspaceApp, buildWorkspaceReadRoute, buildWorkspaceReadExpression, INSPECT_FRAMES_JS, paginateWorkspaceValue, detectWorkspaceFailure, WORKSPACE_FAILURE_DETECTION_JS },
    ] = await Promise.all([
      import("./chromeCdpScreenshot.js"),
      import("./chromeCdpTransition.js"),
      import("./chromeCdpMedia.js"),
      import("./chromeCdpEmulation.js"),
      import("./chromeCdpTargetHighlight.js"),
      import("./chromeCdpFrames.js"),
      import("./chromeCdpFrameExtras.js"),
      import("./chromeCdpReplayApprovals.js"),
      import("./chromeCdpWorkflowReplay.js"),
      import("./chromeCdpCursorPresence.js"),
      import("./chromeCdpCursor.js"),
      import("./chromeCdpTabIndicator.js"),
      import("./chromeCdpActionRecorder.js"),
      import("./chromeCdpForm.js"),
      import("./chromeCdpAudits.js"),
      import("./chromeCdpDiagnostics.js"),
      import("./chromeCdpArtifacts.js"),
      import("./chromeCdpSessionArchive.js"),
      import("./chromeCdpTerminalCommands.js"),
      import("./chromeCdpFileUpload.js"),
      import("./chromeCdpDesktop.js"),
      import("./chromeCdpSessionManager.js"),
      import("./chromeCdpCommandPolicy.js"),
      import("../delegate/cdpTransport.js"),
      import("../browserTransport/delegatePrincipalPolicy.js"),
      import("../browserTransport/router.js"),
      import("../browserTransport/targetIdentity.js"),
      import("./googleWorkspaceReader.js"),
    ]);
    let command = String(args.command || args.cmd || "");
    if (!command) {
      if (args.preset || args.device || args.orientation) command = "emulate_device";
      else if (args.source && args.target) command = "drag_and_drop";
      else if (args.option || args.optionText) command = "select_option";
      else if (args.action === "accept" || args.action === "dismiss" || args.tabIndex !== undefined) command = "handle_screen_share";
    }
    let payload: Record<string, unknown> = {};
    if (args.payload !== undefined && args.payload !== "") {
      if (typeof args.payload === "object" && args.payload !== null) {
        payload = { ...(args.payload as Record<string, unknown>) };
      } else {
        try {
          payload = JSON.parse(String(args.payload));
        } catch {
          return "control_chrome_cdp failed: 'payload' must be a valid JSON string.";
        }
      }
    }
    const convenienceKeys = [
      "files", "filePaths", "filePath", "paths", "path", "inputIndex", "input_index", "allowOutsideWorkspace", "confirmExternalFile", "successSelector", "expectedNames", "fileNames", "nativeDialog", "confirmNativeDialog", "windowTitle", "arm", "triggerSelector", "expectedRevision", "recoverByUrl", "expectedUrl", "url", "index", "text", "selector", "option", "optionText", "optionIndex", "exact", "wait_ms", "pattern", "query", "filter", "expression", "compact", "diff", "max_elements", "timeout_ms", "clear", "native", "wait_for_elements", "auto_snapshot", "screenshot", "auto_screenshot", "outputPath", "output_path", "fullPage", "full_page", "format", "quality", "verify", "observe", "debounce_ms", "accept", "promptText", "prompt_text", "max_lines", "before_line", "viewport_only", "enter", "key", "terminal_id", "allow_dangerous", "multiline_mode", "allow_visual_fallback", "auto_crop_screenshot", "expected_output", "verify_shell", "force_new_command", "wait_ms", "rebind_on_reload", "debug_port", "debug_ports",
      "grantPermissions", "grant_permissions", "resetPermissions", "reset_permissions", "smooth", "human", "realistic", "x", "y", "steps", "step_delay_ms", "dwell_ms", "press_ms", "visualCursor", "visual", "cursorName", "nativeClick", "deltaX", "deltaY", "source", "target", "sourceIndex", "targetIndex", "source_index", "target_index", "sourceSelector", "targetSelector", "source_selector", "target_selector", "sourceX", "sourceY", "fromX", "fromY", "startX", "startY", "targetX", "targetY", "toX", "toY", "endX", "endY", "dx", "dy", "deltaX", "deltaY",
      "mode", "ttlMs", "highlightBeforeClick", "recordingId", "video", "videoPreset", "confirmSensitiveVideo", "workflowId", "confirmSkip", "sequence", "confirmReplay", "holdDurationMs", "hold_duration_ms", "dropDwellMs", "drop_dwell_ms", "preset", "device", "orientation", "screenOrientation", "width", "height", "scale", "deviceScaleFactor", "mobile", "touch", "userAgent", "platform", "list_presets", "action", "tabIndex", "tab_index", "includeAudio", "include_audio", "fps", "label", "includeImageData", "include_image_data", "includeValues", "include_values", "includeBase64", "include_base64", "gid", "all_sheets", "allSheets", "cursor", "max_items", "maxItems", "max_chars", "maxChars", "max_links", "maxLinks", "limit",
    ];
    for (const key of convenienceKeys) {
      if (args[key] !== undefined && payload[key] === undefined) payload[key] = args[key];
    }
    let targetId = args.targetId ? String(args.targetId) : payload.targetId ? String(payload.targetId) : undefined;
    const agentId = args.agentId !== undefined ? args.agentId : payload.agentId;
    const sessionToken = args.sessionToken !== undefined ? args.sessionToken : payload.sessionToken;
    const revisionArg = payload.expectedRevision ?? args.expectedRevision;
    const expectedRevision = revisionArg === undefined ? undefined : Number(revisionArg);
    if (expectedRevision !== undefined && (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0))
      return "control_chrome_cdp failed: expectedRevision must be a nonnegative integer.";
    const opts = { sessionToken: sessionToken === undefined ? undefined : String(sessionToken),
      priority: Number(payload.priority ?? args.priority ?? 5),
      waitMs: Number(payload.queue_wait_ms ?? args.queue_wait_ms ?? 8000),
      expectedRevision };

    const uploadWorkspace = typeof _cwd === "string" && _cwd ? _cwd
      : typeof args.__uploadWorkspace === "string" ? args.__uploadWorkspace : process.cwd();
    // Recording must never silently default to the SuperAgent installation.
    // _cwd is the active tool/project working directory, not process.cwd().
    const recordingWorkspace = typeof _cwd === "string" && _cwd.trim() ? _cwd
      : typeof args.__recordingWorkspace === "string" && args.__recordingWorkspace.trim()
        ? args.__recordingWorkspace : "";
    const requestedTransport = String(args.transport ?? payload.transport ?? "") as "" | "managed" | "delegate" | "auto";
    const delegateClientId = String(args.delegateClientId ?? payload.delegateClientId ?? args.connectionId ?? payload.connectionId ?? "") || undefined;
    const delegateTabRaw = args.delegateTabId ?? payload.delegateTabId;
    const delegateTabId = delegateTabRaw === undefined ? undefined : Number(delegateTabRaw);
    if (delegateTabId !== undefined && (!Number.isSafeInteger(delegateTabId) || delegateTabId < 1)) {
      return "control_chrome_cdp failed: delegateTabId must be a positive integer.";
    }
    let route: "managed" | "delegate" | "auto";
    try {
      route = resolveBrowserTransport({
        transport: requestedTransport || undefined,
        targetId,
        delegateClientId,
        delegateTabId,
        command,
      });
    } catch (error: any) {
      return "control_chrome_cdp failed: " + (error?.code ? error.code + ": " : "") + error.message;
    }

    if (route === "delegate") {
      try {
        // Resolve before transport routing, not after a potentially unauthenticated
        // bridge call. This also rejects forged agentId on read-only commands.
        assertDelegateMcpActorForCommand(command, args.agentId, payload.agentId);
        return await executeDelegateChromeCommand(
          command,
          { ...args, delegateClientId, delegateTabId, targetId, __uploadWorkspace: uploadWorkspace, __recordingWorkspace: recordingWorkspace },
          { ...payload, delegateClientId, delegateTabId, targetId },
          signal,
        );
      } catch (error: any) {
        return "control_chrome_cdp failed: " + (error?.code ? error.code + ": " : "") + error.message;
      }
    }

    if (route === "auto") {
      if (command === "list_targets") {
        const [managedResult, delegateResult] = await Promise.allSettled([
          getBrowserTransport("managed").listTargets(undefined, signal),
          getBrowserTransport("delegate").listTargets(delegateClientId, signal),
        ]);
        const targets = [
          ...(managedResult.status === "fulfilled" ? managedResult.value : []),
          // In mixed transport inventory, Delegate's coordinator lives in Core
          // and cannot be reliably filtered from a separate MCP process.
          // Require explicit transport=delegate for principal-filtered listing.
          ...(delegateResult.status === "fulfilled" && !isDelegateMcpBoundary() ? delegateResult.value : []),
        ].map(target => ({
          transport: target.kind,
          connectionId: target.connectionId,
          targetId: serializeBrowserTarget(target),
          ...(target.tabId ? { tabId: target.tabId } : {}),
          ...(target.title !== undefined ? { title: target.title } : {}),
          ...(target.url !== undefined ? { url: target.url } : {}),
        }));
        const errors = [
          ...(managedResult.status === "rejected" ? [{ transport: "managed", message: String(managedResult.reason?.message || managedResult.reason) }] : []),
          ...(delegateResult.status === "rejected" ? [{ transport: "delegate", message: String(delegateResult.reason?.message || delegateResult.reason) }] : []),
        ];
        return JSON.stringify({ targets, ...(errors.length ? { errors } : {}) });
      }
      if (!["list_targets", "transport_status", "list_sessions", "coordinator_status"].includes(command)) {
        return "control_chrome_cdp failed: BROWSER_TRANSPORT_AMBIGUOUS: transport=auto requires an explicit qualified target for this command.";
      }
      const delegateResult = await executeDelegateChromeCommand(
        command, { ...args, transport: "delegate", delegateClientId }, { ...payload, delegateClientId }, signal,
      ).catch((error: any) => "control_chrome_cdp failed: " + (error?.code ? error.code + ": " : "") + error.message);
      const managedPayload = { ...payload };
      delete managedPayload.transport;
      delete managedPayload.delegateClientId;
      delete managedPayload.delegateTabId;
      delete managedPayload.connectionId;
      const managedResult = await controlChromeCdpTool.execute(
        { ...args, transport: "managed", delegateClientId: undefined, delegateTabId: undefined, connectionId: undefined, payload: managedPayload },
        _cwd, signal,
      );
      return ["[managed]", managedResult, "", "[delegate]", delegateResult].join("\n");
    }

    const qualifiedTarget = targetId ? parseBrowserTargetId(targetId) : null;
    if (qualifiedTarget?.kind === "managed") {
      targetId = qualifiedTarget.targetId;
      if (payload.debug_port === undefined) payload.debug_port = Number(qualifiedTarget.connectionId);
    }

    if (command === "transport_status") {
      return JSON.stringify({ transport: "managed", host: cdpHost(), port: cdpPort(), sessions: await listCdpSessions() });
    }

    if (payload.debug_port !== undefined) {
      const port = Number(payload.debug_port);
      if (!Number.isSafeInteger(port) || port < 1024 || port > 65535) {
        return "control_chrome_cdp failed: debug_port must be an explicitly selected local port between 1024 and 65535.";
      }
      const withoutPort = { ...payload };
      delete withoutPort.debug_port;
      return terminalCdpConfig.run({ port }, () =>
        controlChromeCdpTool.execute({ ...args, debug_port: undefined, payload: withoutPort, __uploadWorkspace: uploadWorkspace, __recordingWorkspace: recordingWorkspace }, {} as any));
    }
    if (!cdpAgentContext.getStore()) {
      const agent = agentId === undefined ? undefined : String(agentId);
      if (agent && ["handle_screen_share", "accept_screen_share", "dismiss_screen_share"].includes(command)) {
        return "control_chrome_cdp failed: global screen-share prompts cannot be safely controlled by an agent-scoped CDP session.";
      }
      const category = classifyCdpCommand(command, payload);
      if (category === "write") {
        let selectedTargetId: string | undefined;
        try {
          const selected = await pickTarget(targetId, false, !!agent);
          selectedTargetId = selected.id;
          const result = await withCdpTargetWrite(cdpPort(), selected.id, agent, () =>
             cdpAgentContext.run({ agentId: agent, sessionToken: opts.sessionToken }, async () => {
               const result = await controlChromeCdpTool.execute(
                 { ...args, targetId: selected.id, payload, __uploadWorkspace: uploadWorkspace, __recordingWorkspace: recordingWorkspace }, {} as any);
               const key = "managed:" + cdpPort() + ":" + selected.id;
               const successCategory = typeof result === "string" ? (
                 command === "move_cursor" || command === "move_mouse"
                   ? result.startsWith("control_chrome_cdp: cursor moved")
                   : command === "hover_cursor" ? result.startsWith("control_chrome_cdp: native mouse hover")
                   : command === "click_cursor" ? result.startsWith("control_chrome_cdp: native mouse click dispatched once")
                   : command === "click" ? (
                     result.startsWith("control_chrome_cdp: clicked") ||
                     result.startsWith("control_chrome_cdp: native click dispatched"))
                   : command === "type" ? result.startsWith("control_chrome_cdp: typed")
                   : command === "drag_and_drop" || command === "drag"
                     ? result.startsWith("control_chrome_cdp: dragged")
                   : command === "navigate" ? result.startsWith("control_chrome_cdp: navigated")
                   : command === "scroll_cursor" ? result.startsWith("control_chrome_cdp: real CDP wheel")
                   : false) : false;
               if (agent) {
                 try {
                   const scope = await recorderScope(selected.id);
                   recordCdpSessionCommand(scope,command,String(result));
                 } catch { /* Recording is strictly opt-in; never change browser action result. */ }
               }
               if (agent && successCategory) {
                 // Successful physical effects must never be auto-retried because telemetry failed.
                 try {
                   const scope = await recorderScope(selected.id);
                   const action = command === "move_mouse" || command === "hover_cursor" ? "move_cursor"
                     : command === "click_cursor" ? "click"
                     : command === "drag" ? "drag_and_drop" : command;
                   const position = action === "move_cursor"
                     ? getCursorPosition(selected.id, agent) : undefined;
                   if (hasActiveBrowserActionRecording(key, agent)) {
                     const clickBinding = action === "click" && typeof payload.selector === "string" &&
                       payload.selector.length > 0 && payload.selector.length <= 500
                         ? { locator: payload.selector, url: selected.url } : undefined;
                     appendBrowserActionRecord(scope.targetKey, scope.actorId, scope.generation,
                       action, position, clickBinding);
                   }
                   const kind: CdpCursorKind | undefined = action === "move_cursor" ? "move"
                     : action === "click" ? "click" : action === "drag_and_drop" ? "drag"
                     : action === "scroll_cursor" ? "scroll" : action === "type" ? "type" : undefined;
                   if (kind) {
                     const point = kind === "type" ? undefined : getCursorPosition(selected.id, agent);
                     await publishCdpCursorPresence({ port: cdpPort(), targetId: selected.id,
                       actorId: scope.actorId, generation: scope.generation, kind, at: Date.now(),
                       ...(point ? { x: point.x, y: point.y } : {}) });
                   }
                 } catch {
                   console.warn("[CDP] best-effort cursor activity metadata unavailable; original action result preserved.");
                 }
               }
               return result;
             }), { ...opts, ownerOnly: command === "close_tab" || command === "activate" });
          if (command === "close_tab" && agent && typeof result === "string" &&
              result.startsWith("control_chrome_cdp: closed tab")) {
            await releaseCdpTarget(cdpPort(), selected.id, agent, opts.sessionToken);
            await removeCdpCursorPresence(cdpPort(), selected.id, agent).catch(() => {});
          }
          return result;
        } catch (error: any) {
          if (agent) {
            try {
              if (!selectedTargetId) throw new Error("No verified recording target.");
              const scope=await recorderScope(selectedTargetId);
              recordCdpSessionCommand(scope,command,"control_chrome_cdp failed: "+String(error?.message??error));
            } catch { /* Optional audit must not modify original failure result. */ }
          }
          return "control_chrome_cdp failed: " + error.message;
        }
      }
      if (command === "get_cookies" && (await listCdpSessions()).some(s => s.port === cdpPort())) {
        return "control_chrome_cdp failed: cookies are unavailable while multi-agent CDP sessions exist (browser-context scope).";
      }
      const openRead = new Set([
        "list_targets", "claim_target", "recover_session", "recover_target", "release_target",
        "list_sessions", "coordinator_status", "discover_desktop_targets", "new_tab",
        "share_target", "stop_sharing", "invite_agent", "join_target", "leave_target", "revoke_agent",
        "handover_target", "session_participants", "heartbeat_session",
        "pause_target", "resume_target",
      ]);
      if (!targetId && !agent && !openRead.has(command) &&
          (await listCdpSessions()).some(s => s.port === cdpPort())) {
        return "control_chrome_cdp failed: specify targetId for all operations while multi-agent sessions are active.";
      }
      if (!openRead.has(command) && (targetId || agent)) {
        try {
          const selected = await pickTarget(targetId, false, !!agent);
          return await withCdpTargetRead(cdpPort(), selected.id, { ...opts, agentId: agent, sharedOnly: command === "shared_snapshot" }, () =>
            cdpAgentContext.run({ agentId: agent, sessionToken: opts.sessionToken }, () =>
               controlChromeCdpTool.execute({ ...args, targetId: selected.id, payload, __uploadWorkspace: uploadWorkspace, __recordingWorkspace: recordingWorkspace }, {} as any)));
        } catch (error: any) { return "control_chrome_cdp failed: " + error.message; }
      }
      return cdpAgentContext.run({ agentId: agent, sessionToken: opts.sessionToken }, () =>
         controlChromeCdpTool.execute({ ...args, payload, __uploadWorkspace: uploadWorkspace, __recordingWorkspace: recordingWorkspace }, {} as any));
    }
    try {
      if (["share_target", "stop_sharing", "invite_agent", "join_target", "leave_target",
            "revoke_agent", "handover_target", "session_participants", "heartbeat_session",
            "pause_target", "resume_target"].includes(command)) {
        if (!targetId || !agentId) throw new Error("Shared tab command requires targetId and agentId.");
        const ownerId = String(agentId);
        const token = opts.sessionToken || "";
        const memberId = String(args.memberId || payload.memberId || "");
        switch (command) {
          case "heartbeat_session": {
            const session = await heartbeatCdpSession(cdpPort(), targetId, ownerId, token);
            try {
              const page = await pickTarget(targetId, false, true);
              await withCdpOwnedTabIndicator(cdpPort(), targetId, ownerId, token,
                () => showManagedCdpTabIndicator(cdpSend, page, session.expiresAt));
            } catch { /* Cosmetic heartbeat must never affect lease renewal. */ }
            return JSON.stringify(session);
          }
          case "share_target": return JSON.stringify({ status: "shared", session: await setCdpSharing(cdpPort(), targetId, ownerId, token, true) });
          case "stop_sharing": return JSON.stringify({ status: "isolated", session: await setCdpSharing(cdpPort(), targetId, ownerId, token, false) });
          case "invite_agent": return JSON.stringify(await inviteCdpAgent(cdpPort(), targetId, ownerId, token, memberId, String(args.role || payload.role || "") as CdpParticipantRole));
          case "join_target": return JSON.stringify({ status: "joined", ...await joinCdpTarget(cdpPort(), targetId, ownerId,
            String(args.inviteId || payload.inviteId || ""), String(args.invitationToken || payload.invitationToken || "")) });
          case "leave_target": await leaveCdpTarget(cdpPort(), targetId, ownerId, token); return JSON.stringify({ status: "left", agentId: ownerId, targetId });
          case "revoke_agent": return JSON.stringify({ status: "revoked", session: await revokeCdpAgent(cdpPort(), targetId, ownerId, token, memberId) });
          case "handover_target": return JSON.stringify({ status: "handed_over", session: await handoverCdpTarget(cdpPort(), targetId, ownerId, token, memberId) });
          case "session_participants": return JSON.stringify({ session: await getCdpParticipation(cdpPort(), targetId, ownerId, token) });
          case "pause_target": return JSON.stringify({ status: "paused",
            session: await pauseCdpTarget(cdpPort(), targetId, ownerId, token) });
          case "resume_target": {
            if (expectedRevision === undefined)
              throw new Error("resume_target requires an explicit expectedRevision.");
            const expectedUrl = String(args.expectedUrl || payload.expectedUrl || "");
            if (!expectedUrl || expectedUrl.length > 4096)
              throw new Error("resume_target requires exact expectedUrl from a fresh target snapshot.");
            return JSON.stringify({ status: "resumed", session: await resumeCdpTarget(
              cdpPort(), targetId, ownerId, token, expectedRevision, async () => {
                const target = await pickTarget(targetId, false, true);
                if (target.url !== expectedUrl)
                  throw new Error("Resume target URL changed; refresh snapshot and expectedUrl.");
                const state = await cdpSend(target, "Runtime.evaluate", {
                  expression: "Boolean(document.documentElement && document.documentElement.isConnected)",
                  returnByValue: true,
                });
                return state?.result?.value === true;
              }) });
          }
        }
      }
      if (command === "recover_target") {
        const previousTargetId = String(args.previousTargetId || payload.previousTargetId || "");
        const expectedUrl = String(args.expectedUrl || payload.expectedUrl || "");
        const recoverByUrl = args.recoverByUrl === true || payload.recoverByUrl === true;
        if (!previousTargetId || !agentId || !opts.sessionToken || (!targetId && !recoverByUrl)) {
          return "control_chrome_cdp failed: recover_target requires previousTargetId, agentId, sessionToken and explicit targetId or recoverByUrl with exact expectedUrl.";
        }
        let selected;
        if (!targetId && recoverByUrl) {
          if (!expectedUrl) throw new Error("recoverByUrl requires exact expectedUrl.");
          const pages = await listPageTargets();
          const matching = pages.filter(t => t.url === expectedUrl);
          if (matching.length !== 1) throw new Error("Recovery target ambiguous or missing: expected one exact URL match.");
          selected = matching[0];
        } else {
          selected = await pickTarget(targetId, false, true);
          if (expectedUrl && selected.url !== expectedUrl)
            throw new Error("Recovery target URL mismatch; refusing unsafe rebind.");
        }
        const next = await rebindCdpTarget(cdpPort(), previousTargetId, selected.id, String(agentId), opts.sessionToken);
        return JSON.stringify({
          status: "rebound", verification: targetId ? "explicit_target" : "unique_exact_url",
          participantsReinviteRequired: true, ...next,
        });
      }
      if (["claim_target", "recover_session", "release_target"].includes(command)) {
        if (!targetId || !agentId) return "control_chrome_cdp failed: targetId and agentId are required.";
        const selected = await pickTarget(targetId, false, true);
        if (command === "release_target") {
          // Clear any Page.addScriptToEvaluateOnNewDocument registrations before
          // invalidating the owner capability; never bypass the existing write gate.
          // If Chrome is unavailable, still release the lease but surface the warning.
          let cursorCleanupIncomplete = false;
          let tabIndicatorCleanupIncomplete = false;
          const owned = (await listCdpSessions()).find(session =>
            session.port === cdpPort() && session.targetId === selected.id &&
            session.agentId === String(agentId));
          if (owned) {
            try {
              await withCdpTargetWrite(cdpPort(), selected.id, String(agentId), async () => {
                for (const participant of owned.participants) {
                  try { await removePersistentCursorOverlay(cdpSend, selected, participant.agentId); }
                  catch { cursorCleanupIncomplete = true; }
                }
              }, { ...opts, ownerOnly: true });
            } catch {
              cursorCleanupIncomplete = true;
            }
          }
          // Only a cosmetic marker: ownership continues to be enforced by the CDP lease.
          if (owned) {
            try {
              await withCdpOwnedTabIndicator(cdpPort(), selected.id, String(agentId),
                opts.sessionToken || "", () => hideManagedCdpTabIndicator(cdpSend, selected));
            } catch { tabIndicatorCleanupIncomplete = true; }
          }
          await releaseCdpTarget(cdpPort(), selected.id, String(agentId), opts.sessionToken);
          if (owned) {
            for (const participant of owned.participants) {
              await removeCdpCursorPresence(cdpPort(), selected.id, participant.agentId).catch(() => {});
            }
          }
          return `control_chrome_cdp: released target ${selected.id} for agent ${agentId}` +
            (cursorCleanupIncomplete ? " (visual cursor cleanup unavailable; browser may require reinjection cleanup)." : "") +
            (tabIndicatorCleanupIncomplete ? " (CDP tab marker cleanup unavailable; marker will expire automatically)." : "");
        }
        const session = await claimCdpTarget(cdpPort(), selected.id, String(agentId), opts.sessionToken);
        // The tab label survives navigation and SPA title changes; cosmetic failure
        // must never change a successful lease claim.
        try {
          await withCdpOwnedTabIndicator(cdpPort(), selected.id, String(agentId),
            session.sessionToken,
            () => showManagedCdpTabIndicator(cdpSend, selected, session.expiresAt));
        } catch { /* Cosmetic indicator is non-authoritative. */ }
        return JSON.stringify({ status: command === "recover_session" ? "recovered" : "claimed", ...session });
      }
      if (command === "list_sessions") return JSON.stringify({ sessions: await listCdpSessions() });
      if (command === "coordinator_status") return JSON.stringify(await cdpCoordinatorStatus(cdpPort()));
      if (command === "discover_desktop_targets") {
        return JSON.stringify(await discoverDesktopTargets(
          String(payload.debug_ports || process.env.SUPERAGENT_ELECTRON_CDP_PORTS || cdpPort())));
      }
      if ([
        "read_terminal", "read_terminal_delta", "write_terminal", "send_terminal_key",
        "list_terminal_sessions", "clear_terminal_sessions", "monitor_terminal_agents",
        "watch_terminal", "execute_terminal", "recover_terminal",
      ].includes(command)) {
        return await executeCdpTerminalCommand(command, payload, targetId, {
          pickTarget, send: cdpSend,
          scopeTarget: (target) => "port" + cdpPort() + ":" + target.id,
        });
      }
      switch (command) {
        case "list_targets": {
          const pages = await listPageTargets();
          if (pages.length === 0) return "control_chrome_cdp: connected, but no page targets are open in Chrome.";
          return pages.map((t) => `- id: ${t.id}\n  title: ${t.title}\n  url: ${t.url}`).join("\n");
        }
        case "new_tab": {
          const url = String(payload.url || "about:blank");
          const path = `/json/new?${encodeURIComponent(url)}`;
          const res: any = await httpPutJson(path);
          const newId = res && res.id ? res.id : undefined;
          const issued = newId && agentId ? await claimCdpTarget(cdpPort(), newId, String(agentId)) : undefined;
          if (issued) return JSON.stringify({ status: "opened", url, targetId: newId, agentId, sessionToken: issued.sessionToken });
          return `control_chrome_cdp: opened new tab '${url}'${newId ? ` (targetId: ${newId})` : ""}`;
        }
        case "close_tab": {
          const target = await pickTarget(targetId, false);
          await httpPutJson(`/json/close/${target.id}`);
          closeCdpConnection(target.webSocketDebuggerUrl, "Tab closed via close_tab command.");
          return `control_chrome_cdp: closed tab '${truncate(target.title, 80)}' (id: ${target.id})`;
        }
        case "activate": {
          const target = await pickTarget(targetId, false);
          await httpPutJson(`/json/activate/${target.id}`);
          return `control_chrome_cdp: activated tab '${truncate(target.title, 80)}' (id: ${target.id})`;
        }
        case "navigate": {
          const url = String(payload.url || "");
          if (!url) return 'control_chrome_cdp failed: command \'navigate\' needs payload {"url": "https://..."}.';
          const target = await pickTarget(targetId);
          await cdpSend(target, "Page.navigate", { url });

          const readyDeadline = Date.now() + 3000;
          while (Date.now() < readyDeadline) {
            try {
              const r = await cdpSend(target, "Runtime.evaluate", { expression: READY_STATE_JS, returnByValue: true });
              const s = r?.result?.value;
              if (s === "complete" || s === "interactive" || (s && s !== "loading")) break;
            } catch { break; }
            await new Promise((res) => setTimeout(res, 100));
          }

          const skipSnapshot = payload.auto_snapshot === false || payload.autoSnapshot === false || payload.snapshot === false;
          let snapSuffix = "";
          if (!skipSnapshot) {
            try {
              const sRes: any = await cdpSend(target, "Runtime.evaluate", { expression: SNAPSHOT_JS, returnByValue: true });
              const sVal = sRes && sRes.result ? sRes.result.value : undefined;
              let fresh: SnapshotEntry[] = [];
              let pageOverview: PageOverview | null = null;
              if (Array.isArray(sVal)) {
                fresh = sVal;
              } else if (sVal && typeof sVal === "object" && Array.isArray((sVal as any).elements)) {
                fresh = (sVal as any).elements;
                pageOverview = sVal as any;
              }
              snapshotPrevStore.set(snapshotKey(target.id), snapshotStore.get(snapshotKey(target.id)) ?? []);
              snapshotStore.set(snapshotKey(target.id), fresh);
              const maxElements = 35;
              const entries = fresh.slice(0, maxElements);
              const contextHeader = formatContextHeader(pageOverview);
              if (entries.length > 0) {
                snapSuffix =
                  `\n\nInteractive elements (${entries.length}${fresh.length > maxElements ? ` of ${fresh.length}` : ""}):` +
                  (contextHeader ? `${contextHeader}\n` : "\n") +
                  entries.map((e) => formatSnapshotEntry(e, true)).join("\n") +
                  `\nUse click/type with {"index": N}.`;
              }
            } catch {
              /* keep navigate response clean even if auto-snapshot errors */
            }
          }
          const baseNavResult = `control_chrome_cdp: navigated tab '${truncate(target.title, 80)}' to ${url}${snapSuffix}`;
          return await attachScreenshotIfRequested(cdpSend, target, payload, baseNavResult, true);
        }
        case "evaluate": {
          const expression = String(payload.expression || "");
          if (!expression) return 'control_chrome_cdp failed: command \'evaluate\' needs payload {"expression": "..."}.';
          const target = await pickTarget(targetId);
          const evalStartTs = Date.now() - 2;
          const res: any = await cdpSend(target, "Runtime.evaluate", {
            expression,
            returnByValue: true,
            awaitPromise: true,
          });
          if (res?.exceptionDetails) {
            const errMsg = res.exceptionDetails.exception?.description || res.exceptionDetails.text || "Evaluation threw an exception";
            return `control_chrome_cdp: evaluate error: ${truncate(String(errMsg), 4000)}`;
          }
          const value = res && res.result ? res.result.value : undefined;
          const out = value === undefined ? "undefined" : typeof value === "string" ? value : (JSON.stringify(value) ?? String(value));
          const recentDialogs = getRecentDialogs(target.id, evalStartTs);
          const dialogSuffix = recentDialogs.length > 0 ? `\nIntercepted Native Dialog(s): ${recentDialogs.map(formatDialogEntry).join(" | ")}` : "";
          const baseResult = `control_chrome_cdp: evaluate result: ${truncate(out, 4000)}${dialogSuffix}`;
          return await attachScreenshotIfRequested(cdpSend, target, payload, baseResult, false);
        }
        case "shared_snapshot":
        case "snapshot": {
          const target = await pickTarget(targetId);
          const compact = payload.compact !== undefined ? Boolean(payload.compact) : true;
          const diff = Boolean(payload.diff);
          let maxElements: number = 100;
          if (payload.max_elements !== undefined && payload.max_elements !== null && payload.max_elements !== "") {
            maxElements = Math.floor(Number(payload.max_elements));
            if (!Number.isFinite(maxElements) || maxElements < 1) {
              return `control_chrome_cdp failed: 'max_elements' must be a positive integer.`;
            }
          }

          let res: any = await cdpSend(target, "Runtime.evaluate", { expression: SNAPSHOT_JS, returnByValue: true });
          let value = res && res.result ? res.result.value : undefined;
          let fresh: SnapshotEntry[] = [];
          let pageOverview: PageOverview | null = null;
          if (Array.isArray(value)) {
            fresh = value;
          } else if (value && typeof value === "object" && Array.isArray((value as any).elements)) {
            fresh = (value as any).elements;
            pageOverview = value as any;
          }

          if (fresh.length === 0 && payload.wait_for_elements) {
            const deadline = Date.now() + parseTimeoutMs(payload.wait_for_elements, 2000);
            while (Date.now() < deadline) {
              await new Promise((r) => setTimeout(r, 200));
              try {
                res = await cdpSend(target, "Runtime.evaluate", { expression: SNAPSHOT_JS, returnByValue: true });
                value = res?.result?.value;
                if (Array.isArray(value)) fresh = value;
                else if (value && typeof value === "object" && Array.isArray((value as any).elements)) {
                  fresh = (value as any).elements;
                  pageOverview = value as any;
                }
                if (fresh.length > 0) break;
              } catch { break; }
            }
          }

          const prev: SnapshotEntry[] = snapshotStore.get(snapshotKey(target.id)) ?? [];
          snapshotPrevStore.set(snapshotKey(target.id), prev);
          snapshotStore.set(snapshotKey(target.id), fresh);
          const entries = fresh.slice(0, maxElements);
          const title = `'${truncate(target.title, 60)}'`;

          if (diff) {
            const diffResult = formatSnapshotDiff(title, entries, prev, compact);
            return await attachScreenshotIfRequested(cdpSend, target, payload, diffResult, false);
          }
          if (entries.length === 0) {
            const emptyResult = "control_chrome_cdp: snapshot found no interactive elements on this page.";
            return await attachScreenshotIfRequested(cdpSend, target, payload, emptyResult, false);
          }
          const isLimited = (payload.max_elements !== undefined && payload.max_elements !== "") || fresh.length > maxElements;
          const contextHeader = formatContextHeader(pageOverview);
          const snapshotResult =
            `control_chrome_cdp: snapshot of ${title} - ${entries.length} interactive element(s)` +
            (getCdpExecutionState()?.mode === "shared" ? ` [tabRevision=${getCdpExecutionState()?.revision ?? 0}]` : "") +
            (compact ? " (compact)" : "") +
            (isLimited ? ` (limited to ${maxElements})` : "") +
            `.\n` +
            (contextHeader ? `${contextHeader}\n` : "") +
            `Use click/type with {"index": N}.\n${entries.map((e) => formatSnapshotEntry(e, compact)).join("\n")}`;
          return await attachScreenshotIfRequested(cdpSend, target, payload, snapshotResult, false);
        }
        case "inspect_frames": {
          const target = await pickTarget(targetId);
          const res: any = await cdpSend(target, "Runtime.evaluate", {
            expression: INSPECT_FRAMES_JS,
            returnByValue: true,
            awaitPromise: true,
          });
          return JSON.stringify({ frames: res?.result?.value || [] }, null, 2);
        }
        case "read_accessibility_tree": {
          const target = await pickTarget(targetId);
          await cdpSend(target, "Accessibility.enable", {});
          const tree = await cdpSend(target, "Accessibility.getFullAXTree", {});
          const names = axNamesFromTree(tree);
          const cursor = Math.max(0, Math.floor(Number(payload.cursor || 0)));
          const requested = Number(payload.max_items ?? payload.maxItems ?? 100);
          const maxItems = Number.isFinite(requested) ? Math.max(1, Math.min(500, Math.floor(requested))) : 100;
          const page = names.slice(cursor, cursor + maxItems);
          const nextCursor = cursor + page.length < names.length ? cursor + page.length : null;
          return JSON.stringify({
            status: nextCursor === null ? "verified" : "partial",
            nodeCount: Array.isArray(tree?.nodes) ? tree.nodes.length : 0,
            namedTextCount: names.length,
            cursor,
            nextCursor,
            hasMore: nextCursor !== null,
            names: page,
          }, null, 2);
        }
        case "capture_dom_snapshot": {
          const target = await pickTarget(targetId);
          const snap = await cdpSend(target, "DOMSnapshot.captureSnapshot", {
            computedStyles: [],
            includePaintOrder: false,
            includeDOMRects: false,
            includeBlendedBackgroundColors: false,
            includeTextColorOpacities: false,
          });
          const docs = Array.isArray(snap?.documents) ? snap.documents : [];
          const strings = Array.isArray(snap?.strings) ? snap.strings : [];
          return JSON.stringify({
            status: "verified",
            documents: docs.length,
            nodeCounts: docs.map((d: any) => Array.isArray(d?.nodes?.nodeType) ? d.nodes.nodeType.length : 0),
            layoutCounts: docs.map((d: any) => Array.isArray(d?.layout?.nodeIndex) ? d.layout.nodeIndex.length : 0),
            stringTableSize: strings.length,
            sampleStrings: strings.filter((x: any) => typeof x === "string" && x.trim()).slice(0, 100),
          }, null, 2);
        }
        case "read_workspace": {
          const original = await pickTarget(targetId);
          const initialFailure = detectWorkspaceFailure(original);
          if (initialFailure.failed) {
            return JSON.stringify({
              kind: "google_workspace",
              status: "failed",
              complete: false,
              failed: true,
              reason: initialFailure.reason,
              error: initialFailure.message,
              url: original.url,
              title: original.title,
              warnings: [initialFailure.message],
            }, null, 2);
          }
          const app = detectGoogleWorkspaceApp(original.url);
          if (app === "unknown") {
            return "control_chrome_cdp: read_workspace supports Google Docs, Sheets, Slides, Drive, and Forms URLs. Use read_page for generic websites.";
          }
          const allSheets = Boolean(payload.all_sheets ?? payload.allSheets ?? (args as any).all_sheets ?? (args as any).allSheets);
          const route = buildWorkspaceReadRoute(original.url, payload.gid as string | number | null | undefined);
          let working = original;
          let temporary: CdpTarget | null = null;
          try {

            const isRichBlocksRequested = Boolean(
              payload.rich_blocks ?? payload.richBlocks ?? (args as any).rich_blocks ?? (args as any).richBlocks
            );
            if (app === "docs" && !isRichBlocksRequested) {
              const exportedText = await fetchDocsTextExport(original, original.url);
              if (exportedText) {
                const docsScopes: DocsVerificationScopes = {
                  text_content: "verified",
                  block_order: "unavailable",
                  image_order: "unavailable",
                  image_anchor: "unavailable",
                  image_binary: "unavailable",
                  tables: "not_read",
                  headings: "not_read",
                  lists: "not_read",
                  captions: "unavailable",
                  comments: "not_read",
                  suggestions: "not_read",
                  drawings: "not_read",
                  footnotes: "not_read",
                  document_tabs: "not_read",
                  images: "not_read",
                };
                const value = paginateWorkspaceValue({
                  kind: "google_docs",
                  source: "authenticated_export_txt",
                  verificationScope: "text_content",
                  verificationScopes: docsScopes,
                  title: original.title,
                  originalUrl: original.url,
                  readUrl: original.url,
                  routeSource: "authenticated_export_txt",
                  bodyText: exportedText,
                  completeCandidate: true,
                  warnings: [
                    "Text content verified through authenticated Google Docs export; rich formatting, tables, images, drawings, comments, suggestions, and footnotes are outside this verification scope and marked not_read.",
                  ],
                }, payload.cursor, payload.max_items ?? payload.maxItems, payload.max_chars ?? payload.maxChars);
                return JSON.stringify(value, null, 2);
              }
            }
            if (route && route.source !== "current" && route.url !== original.url) {
              temporary = await openTemporaryCdpReadTarget(route.url);
              working = temporary;
            }

            try {
              const probeFail: any = await cdpSend(working, "Runtime.evaluate", {
                expression: WORKSPACE_FAILURE_DETECTION_JS,
                returnByValue: true,
              });
              const fState = probeFail?.result?.value;
              if (fState && fState.failed) {
                return JSON.stringify({
                  kind: `google_${app}`,
                  status: "failed",
                  complete: false,
                  failed: true,
                  reason: fState.reason,
                  error: fState.message,
                  url: working.url,
                  title: working.title,
                  warnings: [fState.message],
                }, null, 2);
              }
            } catch {}

            if (app === "sheets") {
              const sheetDeadline = Date.now() + 8000;
              let sheetReady = false;
              while (Date.now() < sheetDeadline) {
                try {
                  const probe = await cdpSend(working, "Runtime.evaluate", {
                    expression: "(() => Array.from(document.querySelectorAll('iframe')).some(f => { try { return !!(f.contentDocument && f.contentDocument.querySelectorAll('tr').length > 1); } catch { return false; } }))()",
                    returnByValue: true,
                  });
                  if (probe?.result?.value === true) {
                    sheetReady = true;
                    break;
                  }
                } catch {}
                await new Promise((resolve) => setTimeout(resolve, 150));
              }
              if (!sheetReady) {
                const failDetect = detectWorkspaceFailure({ url: working.url, title: working.title });
                if (failDetect.failed) {
                  return JSON.stringify({
                    kind: "google_sheets",
                    status: "failed",
                    complete: false,
                    failed: true,
                    reason: failDetect.reason,
                    error: failDetect.message,
                    url: working.url,
                    title: working.title,
                    warnings: [failDetect.message],
                  }, null, 2);
                }
              }
            }

            if (app === "docs") {
              try {
                const support = await cdpSend(working, "Runtime.evaluate", {
                  expression: "(() => Array.from(document.querySelectorAll('a,[role=button]')).some(e => /turn on screen reader support|aktifkan dukungan pembaca layar/i.test(String(e.innerText || e.getAttribute('aria-label') || ''))))()",
                  returnByValue: true,
                });
                if (support?.result?.value === true) {
                  await cdpSend(working, "Input.dispatchKeyEvent", { type: "rawKeyDown", key: "z", code: "KeyZ", modifiers: 3 });
                  await cdpSend(working, "Input.dispatchKeyEvent", { type: "keyUp", key: "z", code: "KeyZ", modifiers: 3 });
                  await new Promise((resolve) => setTimeout(resolve, 500));
                }
              } catch {}
            }

            const evalRes: any = await cdpSend(working, "Runtime.evaluate", {
              expression: buildWorkspaceReadExpression(app as GoogleWorkspaceApp, { allSheets }),
              returnByValue: true,
              awaitPromise: true,
            });
            let value: any = evalRes?.result?.value;
            if (!value || typeof value !== "object") {
              throw new Error("Workspace extractor returned no structured value.");
            }
            if (value.failed === true || value.status === "failed") {
              return JSON.stringify(value, null, 2);
            }
            if (app === "docs") {
              value = await enrichDocsWithAccessibility(working, value);
              const exportedText = await fetchDocsTextExport(original, original.url);
              if (exportedText) {
                if (!value.blocks || value.blocks.length === 0) {
                  value.bodyText = exportedText;
                  value.source = "authenticated_export_txt";
                  value.verificationScope = "text_content";
                  value.verificationScopes = {
                    text_content: "verified",
                    block_order: "unavailable",
                    image_order: "unavailable",
                    image_anchor: "unavailable",
                    image_binary: "unavailable",
                    tables: "not_read",
                    headings: "not_read",
                    lists: "not_read",
                    captions: "unavailable",
                    comments: "not_read",
                    suggestions: "not_read",
                    drawings: "not_read",
                    footnotes: "not_read",
                    document_tabs: "not_read",
                    images: "not_read",
                  };
                  value.completeCandidate = true;
                  value.warnings = [
                    "Text content verified through authenticated Google Docs export; rich formatting, tables, images, drawings, comments, suggestions, and footnotes are outside this verification scope and marked not_read.",
                  ];
                } else {
                  if (value.verificationScopes) {
                    value.verificationScopes.text_content = "verified";
                  }
                }
              }
              if (isRichBlocksRequested && value.blocks && value.blocks.length > 0) {
                value.verificationScope = "rich_blocks";
              }
            }
            value.originalUrl = original.url;
            value.readUrl = working.url;
            value.routeSource = route?.source || "current";
            const paged = paginateWorkspaceValue(
              value,
              payload.cursor,
              payload.max_items ?? payload.maxItems,
              payload.max_chars ?? payload.maxChars
            );
            return JSON.stringify(paged, null, 2);
          } catch (err: any) {
            const errMsg = String(err?.message || err);
            let reason: WorkspaceFailureReason = "google_error";
            if (/target closed|session closed|websocket|connection/i.test(errMsg)) reason = "target_closed";
            else if (/timeout/i.test(errMsg)) reason = "timeout";
            return JSON.stringify({
              kind: `google_${app}`,
              status: "failed",
              complete: false,
              failed: true,
              reason,
              error: errMsg,
              url: working ? working.url : original.url,
              title: working ? working.title : original.title,
              warnings: [errMsg],
            }, null, 2);
          } finally {
            await closeTemporaryCdpReadTarget(temporary);
          }
        }
        case "read_page": {
          const target = await pickTarget(targetId);
          const res: any = await cdpSend(target, "Runtime.evaluate", {
            expression: READ_PAGE_JS,
            returnByValue: true,
          });
          const data = res && res.result ? res.result.value : undefined;
          if (!data || typeof data !== "object") {
            return `control_chrome_cdp: could not read page content from tab '${truncate(target.title, 80)}'.`;
          }
          const title = String(data.title || target.title);
          const url = String(data.url || target.url);
          const headings: Array<{ tag: string; text: string }> = Array.isArray(data.headings) ? data.headings : [];
          const domAlerts: string[] = Array.isArray(data.alerts) ? data.alerts : [];
          const nativeDialogs = getRecentDialogs(target.id).map(formatDialogEntry);
          const alerts = [...nativeDialogs, ...domAlerts];
          const bodyText: string = String(data.bodyText || "").trim();
          const sourceBodyLength = Number(data.bodyLength ?? bodyText.length);
          const links: Array<{ text: string; href: string }> = Array.isArray(data.links) ? data.links : [];

          const sections: string[] = [];
          sections.push(`control_chrome_cdp: page content for '${title}' (${url}):`);
          if (data.viewMode) sections.push(`View Mode: [${String(data.viewMode).toUpperCase()}]`);
          if (headings.length > 0) sections.push(`Headings:\n` + headings.map((h) => `- [${h.tag.toUpperCase()}] ${h.text}`).join("\n"));
          if (alerts.length > 0) sections.push(`Alerts / Status:\n` + alerts.map((a) => `- ${a}`).join("\n"));
          const requestedChars = Number(payload.max_chars ?? payload.maxChars ?? 5000);
          const maxChars = Number.isFinite(requestedChars) ? Math.max(500, Math.min(20000, Math.floor(requestedChars))) : 5000;
          const clipped = bodyText.length > maxChars ? bodyText.slice(0, maxChars) : bodyText;
          sections.push(clipped ? `Visible Content:\n${clipped}` : `Visible Content: (no visible text)`);
          if (bodyText.length > maxChars) {
            sections.push(`Read Status: [PARTIAL] returned ${maxChars} of ${bodyText.length} extracted characters. Retry with a larger max_chars (up to 20000) or use read_workspace pagination for Google Workspace content.`);
          } else {
            sections.push(`Read Status: [VERIFIED_VISIBLE_DOM] ${bodyText.length} extracted characters${sourceBodyLength !== bodyText.length ? ` (source reports ${sourceBodyLength})` : ""}. Same-origin frames: ${Number(data.sameOriginFrames || 0)}; cross-origin frames: ${Number(data.crossOriginFrames || 0)}.`);
          }
          const requestedLinks = Number(payload.max_links ?? payload.maxLinks ?? 20);
          const maxLinks = Number.isFinite(requestedLinks) ? Math.max(0, Math.min(30, Math.floor(requestedLinks))) : 20;
          if (links.length > 0 && maxLinks > 0) {
            sections.push(`Key Links (showing ${Math.min(links.length, maxLinks)} of ${links.length}):\n` + links.slice(0, maxLinks).map((l) => `- "${truncate(l.text || '(no text)', 100)}" -> ${truncate(l.href, 500)}`).join("\n"));
          }
          return sections.join("\n\n");
        }
        case "extract_links": {
          const target = await pickTarget(targetId);
          const pattern = String(payload.pattern || payload.query || payload.filter || "");
          const res: any = await cdpSend(target, "Runtime.evaluate", {
            expression: buildExtractLinksJs(pattern),
            returnByValue: true,
          });
          const links: Array<{ text: string; href: string }> = res && res.result && Array.isArray(res.result.value) ? res.result.value : [];
          const title = truncate(target.title, 60);
          if (links.length === 0) {
            return `control_chrome_cdp: found 0 links on '${title}'${pattern ? ` matching '${pattern}'` : ""}.`;
          }
          const formatted = links.map((l) => `- "${l.text || '(no text)'}" -> ${l.href}`).join("\n");
          return `control_chrome_cdp: extracted ${links.length} link(s) on '${title}'${pattern ? ` matching '${pattern}'` : ""}:\n${formatted}`;
        }
        case "click": {
          const target = await pickTarget(targetId);
          const resolved = resolveActionSelector(payload, snapshotKey(target.id));
          if ("error" in resolved) return resolved.error;
          const clickWaitMs = parseTimeoutMs(payload.timeout_ms, 10000);
          if (clickWaitMs > 0) {
            const w = await waitForInPage(cdpSend, target, { selector: resolved.selector, timeoutMs: clickWaitMs });
            if (!w.ok) {
              return (
                `control_chrome_cdp: click timed out after ${clickWaitMs}ms waiting for '${resolved.selector}' to appear and become visible. ` +
                `Run 'snapshot' to refresh the element list, or 'wait_for' with a longer timeout.`
              );
            }
          }
          const guardedHighlight = payload.highlightBeforeClick === true;
          let initialRect: { x: number; y: number; width: number; height: number } | null = null;
          const verifyTargetBeforeClick = async (point?: { x: number; y: number }) => {
            const actor = cdpAgentContext.getStore()?.agentId || "legacy";
            const status = await executeTargetHighlightCommand(cdpSend, target, "highlight_target", {
              selector: resolved.selector, ttlMs: 1200,
            }, actor);
            if (!status.startsWith("{")) throw new Error(status);
            const value = JSON.parse(status);
            const box = value.rect;
            if (!box || ![box.x, box.y, box.width, box.height].every(Number.isFinite))
              throw new Error("CDP target rectangle unavailable before click.");
            if (initialRect && (Math.abs(box.x - initialRect.x) > 4 ||
                Math.abs(box.y - initialRect.y) > 4 ||
                Math.abs(box.width - initialRect.width) > 4 ||
                Math.abs(box.height - initialRect.height) > 4))
              throw new Error("CDP target geometry changed since highlight; action aborted.");
            const center = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
            if (point && (Math.abs(point.x - center.x) > 5 || Math.abs(point.y - center.y) > 5))
              throw new Error("CDP target moved away from cursor; action aborted.");
            initialRect ??= box;
          };
          if (guardedHighlight) {
            try { await verifyTargetBeforeClick(); }
            catch (error: any) { return "control_chrome_cdp failed: " + error.message; }
          }
          let beforeState: DomStateSnapshot | undefined;
          if (payload.verify || payload.observe) {
            beforeState = await captureDomState(cdpSend, target);
          }
          let smoothInfo = "";
          const showPointer = payload.visualCursor !== false && payload.visual !== false;
          const nativeClick = payload.nativeClick === true;
          let nativeClickInfo: { x: number; y: number; steps: number } | null = null;
          const clickStartTs = Date.now() - 2;
          if (showPointer || payload.smooth || payload.human || payload.realistic || nativeClick) {
            const centerPt = await resolveElementCenterPoint(cdpSend, target, resolved.selector);
            if (centerPt && Number.isFinite(centerPt.x) && Number.isFinite(centerPt.y)) {
              const actor = cdpAgentContext.getStore()?.agentId || "legacy";
              const name = typeof payload.cursorName === "string" && payload.cursorName.trim()
                ? payload.cursorName : actor === "legacy" ? "SuperAgent" : actor;
              const cursorOptions = { visualCursor: showPointer, cursorId: actor, cursorName: name };
              if (nativeClick) {
                nativeClickInfo = await dispatchHumanMouseClick(cdpSend, target, centerPt,
                  { ...cursorOptions, ...(guardedHighlight ? { beforePress: () => verifyTargetBeforeClick(centerPt) } : {}) });
              } else {
                // Real CDP mouseMoved events drive a named visual twin; preserve one DOM click.
                const move = await dispatchHumanMouseMove(cdpSend, target, centerPt, cursorOptions);
                if (payload.smooth || payload.human || payload.realistic) {
                  smoothInfo = " [human-like cursor at (" + centerPt.x + ", " + centerPt.y +
                    ") across " + move.stepsDispatched + " steps]";
                }
              }
            } else if (nativeClick) {
              return "control_chrome_cdp failed: nativeClick requires an element with valid viewport coordinates.";
            }
          }
          let clickResult = "";
          if (nativeClickInfo) {
            clickResult = "control_chrome_cdp: native click dispatched at (" + nativeClickInfo.x +
              ", " + nativeClickInfo.y + ") across " + nativeClickInfo.steps + " steps.";
          } else {
            if (guardedHighlight) {
              try { await verifyTargetBeforeClick(); }
              catch (error: any) { return "control_chrome_cdp failed: " + error.message; }
            }
            const res: any = await cdpSend(target, "Runtime.evaluate", {
              expression: buildClickJs(resolved.selector),
              returnByValue: true,
            });
            const value = res && res.result ? res.result.value : undefined;
            const parsed = parseActionResult(typeof value === "string" ? value : JSON.stringify(value));
            if (!parsed.ok) return "control_chrome_cdp: click failed - " + (parsed.reason || "unknown reason") + ".";
            const textStr = parsed.text ? ' "' + parsed.text + '"' : "";
            clickResult = "control_chrome_cdp: clicked <" + parsed.tag + ">" + textStr + smoothInfo + ".";
          }
          const recentDialogs = getRecentDialogs(target.id, clickStartTs);
          if (recentDialogs.length > 0) {
            clickResult += `\nIntercepted Native Dialog(s): ${recentDialogs.map(formatDialogEntry).join(" | ")}`;
          }
          if (beforeState) {
            const debounceMs = parseTimeoutMs(payload.debounce_ms, 200);
            const diff = await observeActionTransition(cdpSend, target, beforeState, debounceMs, clickStartTs);
            clickResult += `\n${formatTransitionSummary(diff)}`;
          }
          return await attachScreenshotIfRequested(cdpSend, target, payload, clickResult, false);
        }
        case "type": {
          const text = String(payload.text ?? "");
          if (!text) {
            return 'control_chrome_cdp failed: command \'type\' needs payload {"text": "..."} plus {"index": N} (from \'snapshot\') or {"selector": "<css>"}.';
          }
          const clear = payload.clear === undefined ? true : Boolean(payload.clear);
          const target = await pickTarget(targetId);
          const resolved = resolveActionSelector(payload, snapshotKey(target.id));
          if ("error" in resolved) return resolved.error;
          const typeWaitMs = parseTimeoutMs(payload.timeout_ms, 10000);
          if (typeWaitMs > 0) {
            const w = await waitForInPage(cdpSend, target, { selector: resolved.selector, timeoutMs: typeWaitMs });
            if (!w.ok) {
              return (
                `control_chrome_cdp: type timed out after ${typeWaitMs}ms waiting for '${resolved.selector}' to appear and become visible. ` +
                `Run 'snapshot' to refresh the element list, or 'wait_for' with a longer timeout.`
              );
            }
          }
          const res: any = await cdpSend(target, "Runtime.evaluate", {
            expression: buildTypeJs(resolved.selector, text, clear, Boolean(payload.native || payload.dispatch_keys)),
            returnByValue: true,
          });
          const value = res && res.result ? res.result.value : undefined;
          const parsed = parseActionResult(typeof value === "string" ? value : JSON.stringify(value));
          if (!parsed.ok) return `control_chrome_cdp: type failed - ${parsed.reason || "unknown reason"}.`;
          if (payload.native || payload.dispatch_keys) await cdpSend(target, "Input.insertText", { text });
          const typeResult = `control_chrome_cdp: typed into <${parsed.tag}>: "${truncate(parsed.typed || text, 80)}".`;
          return await attachScreenshotIfRequested(cdpSend, target, payload, typeResult, false);
        }
        case "wait_for": {
          const selector = String(payload.selector || "");
          const text = String(payload.text || "");
          if (!selector && !text) {
            return `control_chrome_cdp failed: command 'wait_for' needs payload {"selector": "<css>"} or {"text": "<teks>"} (optionally "timeout_ms").`;
          }
          const waitMs = parseTimeoutMs(payload.timeout_ms, 15000);
          const target = await pickTarget(targetId);
          const w = await waitForInPage(cdpSend, target, {
            selector: selector || undefined,
            text: text || undefined,
            timeoutMs: waitMs,
          });
          if (!w.ok) return `control_chrome_cdp: wait_for ${w.reason || "timed out"}.`;
          const what =
            w.kind === "text"
              ? `text "${w.text}"`
              : `selector '${selector}'` + (w.tag ? ` (<${w.tag}>${w.foundText ? ` "${w.foundText}"` : ""})` : "");
          const waitResult = `control_chrome_cdp: wait_for matched ${what}.`;
          return await attachScreenshotIfRequested(cdpSend, target, payload, waitResult, false);
        }
        case "verify_action": {
          const target = await pickTarget(targetId);
          return await executeVerifyAction(cdpSend, target, payload, attachScreenshotIfRequested);
        }
        case "list_file_inputs":
        case "upload_file":
        case "handle_file_chooser":
        case "verify_upload": {
          const target = await pickTarget(targetId);
          return executeFileUploadCommand(command as FileUploadCommand,
            (method, params) => cdpSend(target, method, params), target.id, payload, uploadWorkspace);
        }
        case "get_dialogs": {
          const target = await pickTarget(targetId, false);
          return executeGetDialogsCommand(target, payload);
        }
        case "handle_dialog": {
          const target = await pickTarget(targetId, false);
          return await executeHandleDialogCommand(cdpSend, target, payload);
        }
        case "screenshot": {
          const target = await pickTarget(targetId);
          const outPath = payload.outputPath || payload.output_path;
          const format = payload.format as any;
          const quality = payload.quality !== undefined ? Number(payload.quality) : undefined;
          const fullPage = Boolean(payload.full_page || payload.fullPage);
          const shot = await captureCdpScreenshot(cdpSend, target, {
            outputPath: outPath ? String(outPath) : undefined,
            format,
            quality,
            fullPage,
          });
          return formatScreenshotResult(shot, "control_chrome_cdp:", payload.includeImageData === true || payload.include_image_data === true);
        }
        case "pdf": {
          const target = await pickTarget(targetId);
          const res: any = await cdpSend(target, "Page.printToPDF", {});
          const data = String((res && res.data) || "");
          if (!data) return "control_chrome_cdp: printToPDF returned no data.";
          const outPath = payload.outputPath || payload.output_path;
          const artifact = await saveCdpPdfArtifact(data, outPath ? String(outPath) : undefined);
          const includeBase64 = payload.includeBase64 === true || payload.include_base64 === true;
          return `control_chrome_cdp: PDF saved to ${artifact.savedPath} (${artifact.byteSize} bytes). ${includeBase64 ? `Base64 (limited to 1,000,000 chars):\n${truncate(data, 1000000)}` : "Binary payload omitted by default."}`;
        }
        case "get_cookies": {
          const target = await pickTarget(targetId);
          const res: any = await cdpSend(target, "Storage.getCookies", {});
          const cookies = res && Array.isArray(res.cookies) ? res.cookies : [];
          const summary = cookies.map((c: any) => ({
            name: c.name,
            value: payload.includeValues === true || payload.include_values === true ? String(c.value).slice(0, 48) : "[REDACTED]",
            domain: c.domain,
          }));
          return `control_chrome_cdp: ${cookies.length} cookie(s)${payload.includeValues === true || payload.include_values === true ? "" : " (values redacted; set includeValues: true to expose them)"}:\n${JSON.stringify(summary, null, 1)}`;
        }
        case "inspect_media_devices":
        case "media_devices": {
          const target = await pickTarget(targetId);
          const grant = Boolean(payload.grantPermissions ?? payload.grant_permissions);
          const reset = Boolean(payload.resetPermissions ?? payload.reset_permissions);
          return await executeInspectMediaDevices(cdpSend, target, {
            grantPermissions: grant,
            resetPermissions: reset,
          });
        }
        case "mock_display_media":
        case "mock_screen_share":
        case "bypass_screen_share": {
          const target = await pickTarget(targetId);
          return await executeMockDisplayMedia(cdpSend, target, payload);
        }
        case "handle_screen_share":
        case "accept_screen_share":
        case "dismiss_screen_share": {
          const action = command === "dismiss_screen_share" ? "dismiss" : ((payload.action as any) || "accept");
          const tabIndex = payload.tabIndex !== undefined ? payload.tabIndex : payload.tab_index;
          return await executeHandleScreenSharePrompt({ action, tabIndex: tabIndex as any });
        }
        case "record_session_start":
        case "record_session_stop":
        case "record_session_status":
        case "record_start":
        case "record_stop":
        case "record_status":
        case "record_export":
        case "replay_preview":
        case "replay_cursor":
        case "replay_prepare_click":
        case "replay_execute_click":
        case "workflow_start":
        case "workflow_status":
        case "workflow_skip": {
          const target = await pickTarget(targetId, false, true);
          const scope = await recorderScope(target.id);
          if (command === "record_session_status")
            return JSON.stringify(getCdpSessionArchiveStatus(scope));
          if (command === "record_session_start") {
            if (payload.confirmSensitiveVideo !== true || payload.video === false)
              throw new Error("Recording requires explicit confirmSensitiveVideo:true (video enabled by default).");
            const lease = (await listCdpSessions()).find(session =>
              session.port === cdpPort() && session.targetId === target.id &&
              session.generation === scope.generation);
            if (!lease || lease.agentId !== scope.actorId)
              throw new Error("Only the verified managed CDP tab owner can start sensitive video recording.");
            if (browserActionRecordingStatus(scope.targetKey,scope.actorId,scope.generation).active)
              throw new Error("Stop the previous action journal before starting a session archive.");
            const wasDebugActive = isCdpDebugCaptureActive(target.id);
            if (!wasDebugActive)
              await executeCdpDiagnosticsCommand(cdpSend,target,"start_debug_capture");
            try {
              const recorded = await startCdpSessionArchive(scope,{
                projectDirectory:recordingWorkspace,
                video: payload.video !== false,
                videoPreset: payload.videoPreset as "compact" | "standard" | "detail" | undefined,
                confirmSensitiveVideo:payload.confirmSensitiveVideo === true,
                captureFrame:async() => {
                  const screenshot = await cdpSend(target,"Page.captureScreenshot",{
                    format:"jpeg",quality:42,captureBeyondViewport:false,
                    fromSurface:true,optimizeForSpeed:true,
                  });
                  if (typeof screenshot?.data !== "string")
                    throw Error("CDP screenshot unavailable for the active project recording.");
                  return screenshot.data;
                },
                checkLease:async() => (await listCdpSessions()).some(session =>
                  session.port === cdpPort() && session.targetId === target.id &&
                  session.generation === scope.generation && session.agentId === scope.actorId &&
                  session.expiresAt > Date.now()),
                ...(!wasDebugActive ? { stopDiagnostics:async() => {
                  await executeCdpDiagnosticsCommand(cdpSend,target,"stop_debug_capture");
                }} : {}),
              });
              const journal = beginBrowserActionRecording(scope.targetKey,scope.actorId,scope.generation);
              return JSON.stringify({...recorded,actionRecordingId:journal.recordingId});
            } catch (error) {
              if (!wasDebugActive)
                await executeCdpDiagnosticsCommand(cdpSend,target,"stop_debug_capture").catch(()=>{});
              throw error;
            }
          }
          if (command === "record_session_stop") {
            const journal = browserActionRecordingStatus(scope.targetKey,scope.actorId,scope.generation);
            if (journal.active) stopBrowserActionRecording(scope.targetKey,scope.actorId,scope.generation);
            let actions: object | undefined;
            if ("recordingId" in journal && typeof journal.recordingId === "string") {
              try {
                actions = readBrowserActionRecording(scope.targetKey,scope.actorId,
                  scope.generation,journal.recordingId);
              } catch { /* Prior action journal may already have expired. */ }
            }
            return JSON.stringify(await stopCdpSessionArchive(scope,actions));
          }
          if (command === "record_start")
            return JSON.stringify({ status: "recording",
              ...beginBrowserActionRecording(scope.targetKey, scope.actorId, scope.generation) });
          if (command === "record_stop")
            return JSON.stringify({ status: "stopped",
              ...stopBrowserActionRecording(scope.targetKey, scope.actorId, scope.generation) });
          const recordingId = typeof payload.recordingId === "string" ? payload.recordingId : "";
          if (command === "record_status")
            return JSON.stringify(browserActionRecordingStatus(scope.targetKey, scope.actorId,
              scope.generation, recordingId || undefined));
          if (!recordingId || recordingId.length > 80)
            return "control_chrome_cdp failed: recordingId is required for export/replay.";
          if (command === "record_export")
            return JSON.stringify(readBrowserActionRecording(scope.targetKey, scope.actorId,
              scope.generation, recordingId));
          const workflowId = typeof payload.workflowId === "string" ? payload.workflowId : "";
          if (command === "workflow_start") {
            if (expectedRevision === undefined || getCdpExecutionState()?.revision !== expectedRevision)
              throw new Error("Workflow start requires the current CDP revision.");
            const trace = readBrowserActionRecording(scope.targetKey,scope.actorId,
              scope.generation,recordingId);
            if (trace.active) throw new Error("Stop recording before starting a replay workflow.");
            return JSON.stringify(startRecordedWorkflow(scope.targetKey,scope.actorId,
              scope.generation,recordingId,trace.events));
          }
          if (command === "workflow_status")
            return JSON.stringify(getRecordedWorkflow(scope.targetKey,scope.actorId,
              scope.generation,workflowId));
          const sequence = Number(payload.sequence);
          if (!Number.isSafeInteger(sequence) || sequence < 1)
            return "control_chrome_cdp failed: a positive recorded action sequence is required.";
          if (command === "workflow_skip") {
            if (expectedRevision === undefined || getCdpExecutionState()?.revision !== expectedRevision)
              throw new Error("Workflow skip requires a fresh CDP revision.");
            return JSON.stringify(skipManualWorkflowStep(scope.targetKey,scope.actorId,
              scope.generation,workflowId,sequence,payload.confirmSkip === true));
          }
          const activeWorkflow = activeRecordedWorkflowId(scope.targetKey,scope.actorId,scope.generation);
          if (activeWorkflow && workflowId !== activeWorkflow &&
              ["replay_prepare_click","replay_execute_click","replay_cursor"].includes(command))
            throw new Error("An active replay workflow requires its workflowId; action order cannot be bypassed.");
          if (command === "replay_prepare_click" || command === "replay_execute_click") {
            if (workflowId)
              assertNextWorkflowStep(scope.targetKey,scope.actorId,scope.generation,
                workflowId,sequence,"approval");
            if (expectedRevision === undefined || getCdpExecutionState()?.revision !== expectedRevision)
              throw new Error("Replay click requires exact current target revision.");
            const trace = readBrowserActionRecording(scope.targetKey, scope.actorId,
              scope.generation, recordingId);
            if (trace.active) throw new Error("Stop recording before requesting replay approval.");
            const step = trace.events.find(item => item.sequence === sequence);
            if (!step || step.action !== "click")
              throw new Error("Replay click requires a recorded click action; type and navigation cannot be replayed.");
            const selector = typeof payload.selector === "string" ? payload.selector : "";
            if (!selector.trim() || selector.length > 500)
              throw new Error("Replay click requires an explicit fresh CSS selector.");
            const locatorDigest=createHash("sha256").update(selector).digest("hex");
            const pageDigest=createHash("sha256").update(target.url).digest("hex");
            if (!step.locatorDigest || !step.pageDigest ||
                step.locatorDigest!==locatorDigest || step.pageDigest!==pageDigest)
              throw new Error("Replay click refused: recorded selector or document URL no longer matches.");
            const check = async () => {
              const raw = await executeTargetHighlightCommand(cdpSend, target, "highlight_target",
                {selector,ttlMs:1500}, scope.actorId);
              if (!raw.startsWith("{")) throw new Error("Replay target unavailable: " + raw);
              const result = JSON.parse(raw) as {rect?: {x:number;y:number;width:number;height:number}};
              const rect = result.rect;
              if (!rect || ![rect.x,rect.y,rect.width,rect.height].every(Number.isFinite) ||
                  rect.width <= 0 || rect.height <= 0)
                throw new Error("Replay target geometry cannot be verified.");
              return rect;
            };
            if (command === "replay_prepare_click") {
              await check();
              const request = await prepareReplayClick({
                port:cdpPort(),targetId:target.id,actorId:scope.actorId,
                generation:scope.generation,recordingId,sequence,selector,
                targetUrl:target.url,revision:expectedRevision,
              });
              return JSON.stringify({...request,approvalState:"awaiting_local_operator_approval",
                note:"No browser click executed. Inspect the exact live target in SuperAgent Tray."});
            }
            if (payload.confirmReplay !== true)
              throw new Error("replay_execute_click requires confirmReplay=true in addition to native operator approval.");
            const approvalId = typeof payload.approvalId === "string" ? payload.approvalId : "";
            const before = await check();
            // Consumed BEFORE any physical click. Failure is not retryable.
            await consumeApprovedReplayClick({approvalId,port:cdpPort(),targetId:target.id,
              actorId:scope.actorId,generation:scope.generation,recordingId,sequence,
              revision:expectedRevision,selector,targetUrl:target.url});
            if (workflowId) consumeNextWorkflowStep(scope.targetKey,scope.actorId,
              scope.generation,workflowId,sequence,"approval");
            const center = {x:before.x+before.width/2,y:before.y+before.height/2};
            const dispatched = await dispatchHumanMouseClick(cdpSend,target,center,{
              visualCursor:true,cursorId:scope.actorId,cursorName:scope.actorId,
              beforePress:async()=>{
                const fresh = await check();
                if ([fresh.x,fresh.y,fresh.width,fresh.height].some((value,i)=>
                    Math.abs(value-[before.x,before.y,before.width,before.height][i]!)>4))
                  throw new Error("Replay click target moved after approval; action blocked.");
              },
            });
            return JSON.stringify({status:"approved_click_dispatched_once",approvalId,
              recordingId,sequence,steps:dispatched.steps,
              note:"One native click dispatched; no duplicate retry on uncertain outcome."});
          }
          const preview = previewSafeCursorReplay(scope.targetKey, scope.actorId,
            scope.generation, recordingId, sequence);
          if (command === "replay_preview") return JSON.stringify({ status: "dry-run", ...preview });
          if (payload.confirmReplay !== true || expectedRevision === undefined)
            return "control_chrome_cdp failed: replay_cursor requires confirmReplay=true and expectedRevision.";
          if (workflowId) {
            assertNextWorkflowStep(scope.targetKey,scope.actorId,scope.generation,
              workflowId,sequence,"cursor");
            consumeNextWorkflowStep(scope.targetKey,scope.actorId,scope.generation,
              workflowId,sequence,"cursor");
          }
          const moved = await dispatchHumanMouseMove(cdpSend, target, preview.position, {
            cursorId: scope.actorId, cursorName: scope.actorId, visualCursor: true,
          });
          return JSON.stringify({ status: "cursor_movement_dispatched",
            recordingId, sequence, steps: moved.stepsDispatched,
            note: "No click, type, navigation or form submission was replayed." });
        }
        case "frame_snapshot":
        case "frame_type":
        case "frame_scroll": {
          const target=await pickTarget(targetId,false,true);
          const actor=cdpAgentContext.getStore()?.agentId||"legacy";
          return executeFrameUtility(cdpSend,target,command,{
            frameId:payload.frameId,selector:payload.selector,text:payload.text,
            deltaX:payload.deltaX,deltaY:payload.deltaY,
          },actor);
        }
        case "inspect_qualified_frames": {
          const target = await pickTarget(targetId,false,true);
          return JSON.stringify({status:"qualified_frame_tree",
            frames:await inspectCdpFrameTree(cdpSend,target)});
        }
        case "frame_read":
        case "frame_highlight":
        case "frame_click": {
          const target = await pickTarget(targetId,false,true);
          const actor = cdpAgentContext.getStore()?.agentId || "legacy";
          return executeQualifiedFrameAction(cdpSend,target,command,{
            frameId:payload.frameId,selector:payload.selector,
          },actor);
        }
        case "highlight_target":
        case "clear_highlight": {
          const target = await pickTarget(targetId);
          const actor = cdpAgentContext.getStore()?.agentId || "legacy";
          return await executeTargetHighlightCommand(cdpSend, target, command, payload, actor);
        }
        case "scroll_cursor":
        case "move_cursor":
        case "move_mouse":
        case "hover_cursor":
        case "click_cursor":
        case "show_cursor":
        case "hide_cursor":
        case "get_cursor": {
          const target = await pickTarget(targetId);
          const actor = cdpAgentContext.getStore()?.agentId || "legacy";
          const name = typeof payload.cursorName === "string" && payload.cursorName.trim()
            ? payload.cursorName : actor === "legacy" ? "SuperAgent" : actor;
          return await executeCursorCommand(cdpSend, target, command, payload, actor, name);
        }
        case "drag_and_drop":
        case "drag":
        case "drag_drop": {
          const target = await pickTarget(targetId);
          const actor = cdpAgentContext.getStore()?.agentId || "legacy";
          const name = typeof payload.cursorName === "string" && payload.cursorName.trim()
            ? payload.cursorName : actor === "legacy" ? "SuperAgent" : actor;
          const dragResult = await executeDragAndDropCommand(cdpSend, target, payload, actor, name);
          return await attachScreenshotIfRequested(cdpSend, target, payload, dragResult, false);
        }
        case "emulate_device":
        case "set_device":
        case "set_viewport":
        case "emulate_viewport": {
          const target = await pickTarget(targetId);
          const emuResult = await executeDeviceEmulationCommand(cdpSend, target, payload);
          return await attachScreenshotIfRequested(cdpSend, target, payload, emuResult, false);
        }
        case "select_option":
        case "select_dropdown":
        case "pick_option": {
          const target = await pickTarget(targetId);
          const selResult = await executeSelectOptionCommand(cdpSend, target, payload);
          return await attachScreenshotIfRequested(cdpSend, target, payload, selResult, false);
        }
        case "check_form":
        case "check_form_readiness":
        case "audit_form": {
          const target = await pickTarget(targetId);
          const formResult = await executeCheckFormCommand(cdpSend, target, payload);
          return await attachScreenshotIfRequested(cdpSend, target, payload, formResult, false);
        }
        case "page_audit": case "accessibility_audit": case "seo_audit": case "responsive_audit": case "performance_metrics": {
          const target = await pickTarget(targetId);
          return await executeCdpAuditCommand(cdpSend, target, command as CdpAuditCommand, payload);
        }
        case "start_debug_capture": case "read_debug_capture": case "stop_debug_capture": case "clear_debug_capture": {
          const target = await pickTarget(targetId, false);
          return await executeCdpDiagnosticsCommand(cdpSend, target, command as CdpDiagnosticCommand, payload);
        }
        default:
          const validCommands = (controlChromeCdpTool.parameters as any).properties.command.enum as string[];
          return "control_chrome_cdp failed: unknown command '" + command + "'. Valid commands: " + validCommands.join(", ") + ".";
      }
    } catch (err: any) {
      return `control_chrome_cdp failed: ${(err && err.message) || String(err)}`;
    }
  },
};
