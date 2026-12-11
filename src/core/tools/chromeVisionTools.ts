/**
 * Vision-Based Chrome Automation & Set-of-Mark (SoM) Perception Engine.
 *
 * Provides pure visual perception and spatial grounding for AI agents using
 * the local UI-DETR-1 vision server (http://127.0.0.1:8095).
 *
 * Core Capabilities:
 *  1. `perceive_page` — Captures screenshot, runs UI-DETR-1, embeds Set-of-Mark (SoM)
 *     numbered visual tags ([1], [2], [3]...) onto the image, enriches elements
 *     with spatial/DOM metadata, and returns the vision payload directly to the LLM.
 *  2. `click_id` — Clicks an element by its visual SoM ID ([1], [2]...) directly at
 *     its center coordinates via CDP Input.dispatchMouseEvent.
 *  3. `type_id` — Focuses an element by visual SoM ID and types text via CDP Input.insertText.
 *  4. `verify_visual_state` — Captures before/after screenshots and evaluates visual diffs
 *     to confirm whether a click/action actually changed the UI.
 *  5. `audit_layout` — Runs an automated visual audit detecting overlapping elements,
 *     clipped off-screen targets, touch-target size violations (<24px), and missing labels.
 *  6. `click_label` / `type_label` — Fuzzy matching by label text (backward-compatible).
 *  7. `status` / `setup` — Readiness checks and weight verification.
 */
import type { Tool } from "./types.js";
import { get as httpGet, request as httpRequest } from "http";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";

// Lazy loaders: heavy modules load on first use so importing this registry
// module stays cheap (RSS slimming). Each loader caches after first load.
let _cdpSession: typeof import("./chromeCdpSessionManager.js") | undefined;
async function loadCdpSession() {
  return (_cdpSession ??= await import("./chromeCdpSessionManager.js"));
}
let _cdpTransport: typeof import("../delegate/cdpTransport.js") | undefined;
async function loadCdpTransport() {
  return (_cdpTransport ??= await import("../delegate/cdpTransport.js"));
}
let _targetIdentity: typeof import("../browserTransport/targetIdentity.js") | undefined;
async function loadTargetIdentity() {
  return (_targetIdentity ??= await import("../browserTransport/targetIdentity.js"));
}
let _browserRouter: typeof import("../browserTransport/router.js") | undefined;
async function loadBrowserRouter() {
  return (_browserRouter ??= await import("../browserTransport/router.js"));
}
let _visionPython: typeof import("../runtime/visionPythonRuntime.js") | undefined;
async function loadVisionPython() {
  return (_visionPython ??= await import("../runtime/visionPythonRuntime.js"));
}
let _visionDaemon: typeof import("../runtime/visionDaemonWake.js") | undefined;
async function loadVisionDaemon() {
  return (_visionDaemon ??= await import("../runtime/visionDaemonWake.js"));
}
let _sessionCoordinator: typeof import("../browserTransport/sessionCoordinator.js") | undefined;
async function loadSessionCoordinator() {
  return (_sessionCoordinator ??= await import("../browserTransport/sessionCoordinator.js"));
}
let _visionDom: typeof import("./chromeVisionDom.js") | undefined;
async function loadVisionDom() {
  return (_visionDom ??= await import("./chromeVisionDom.js"));
}
let _cdpMessages: typeof import("./chromeCdpMessages.js") | undefined;
async function loadCdpMessages() {
  return (_cdpMessages ??= await import("./chromeCdpMessages.js"));
}

function cdpHost(): string {
  return process.env.SUPERAGENT_CDP_HOST || "127.0.0.1";
}
function cdpPort(): number {
  return Number(process.env.SUPERAGENT_CDP_PORT) || 9222;
}
function cdpTimeoutMs(): number {
  return Number(process.env.SUPERAGENT_CDP_TIMEOUT_MS) || 20000;
}
function visionHost(): string {
  return process.env.SUPERAGENT_VISION_HOST || "127.0.0.1";
}
function visionPort(): number {
  return Number(process.env.SUPERAGENT_VISION_PORT) || 8095;
}

export { CDP_PORT_CLOSED_MSG } from "./chromeCdpMessages.js";

export const VISION_NOT_RUNNING_MSG =
  "UI-DETR-1 Vision service could not be started automatically. " +
  "Start it manually with: python scripts/vision_server.py 8095 " +
  "(from the superagent repo root).";

/**
 * Consent-first download offer. The visual fallback needs a one-time ~510 MB
 * weight download (plus an operator Python venv); the agent must offer it to
 * the user instead of downloading silently or failing with a bare error.
 */
export function buildVisionDownloadOffer(reason?: string): string {
  return [
    "VISION_MODEL_OFFER: the UI-DETR-1 visual fallback is not ready" + (reason ? " (" + reason + ")" : "") + ".",
    "- Needs: operator venv (Python 3.10-3.13) + wheels + racineai/UI-DETR-1 weights (~510 MB, one-time download).",
    "- The DOM/AX engine (engine 'dom', default) keeps working with no download.",
    "- Ask the user before downloading. Only after explicit approval run:",
    "  control_chrome_vision command='setup' download=true   (weights; requires the venv)",
    "  shell: bun scripts/setup-vision-venv.ts --download-model   (venv + wheels + weights)",
    "- Never download silently, never retry in a loop, and report 'not available' if the user declines.",
  ].join("\n");
}

/** Resolve a real Python executable (not an app alias or launcher PID).
 * A Windows MCP owner often runs without the interactive shell's PATH.
 */
async function findPython(): Promise<string | null> {
  const { resolveVisionPython } = await loadVisionPython();
  return resolveVisionPython()?.executable ?? null;
}

/** Quick check: is the UI-DETR-1 service responding on /health? */
export async function checkVisionServerHealth(): Promise<boolean> {
  return await visionHealth();
}

async function visionHealth(): Promise<boolean> {
  try {
    const res: any = await httpGetJson(visionHost(), visionPort(), "/health");
    return res && (res.status === "healthy" || typeof res.status === "string");
  } catch {
    return false;
  }
}

async function ensureVisionRunning(): Promise<void> {
  const { ensureVisionDaemon } = await loadVisionDaemon();
  await ensureVisionDaemon({ port: visionPort() });
}

interface CdpTarget {
  id: string;
  type: string;
  title: string;
  url: string;
  webSocketDebuggerUrl: string;
  transport?: "managed" | "delegate";
  connectionId?: string;
  tabId?: number;
}

export interface VisionElement {
  id: number;
  label: string;
  score: number;
  box: [number, number, number, number];
  center: [number, number];
  text?: string;
  domSelector?: string;
}

// Perception must never bleed between agents or Chrome targets.
const visionAgentContext = new AsyncLocalStorage<{
  agentId?: string;
  sessionToken?: string;
  transport?: "managed" | "delegate";
  delegateClientId?: string;
  delegateTabId?: number;
}>();
type VisionCache = { target: CdpTarget; elements: VisionElement[]; screenshot: string; at: number };
const visionCaches = new Map<string, VisionCache>();
let legacyLastTargetId: string | undefined;
const visionKey = (target: CdpTarget) => {
  const actor = visionAgentContext.getStore()?.agentId || "legacy";
  return target.transport === "delegate"
    ? `delegate:${target.connectionId || "unknown"}:${target.tabId || 0}:${actor}:${target.id}`
    : `managed:${cdpPort()}:${actor}:${target.id}`;
};
const cachedVision = (target: CdpTarget): VisionCache | undefined => {
  const cached = visionCaches.get(visionKey(target));
  if (!cached || Date.now() - cached.at > 120_000 || cached.target.url !== target.url) return undefined;
  return cached;
};
function rememberVision(target: CdpTarget, elements: VisionElement[], screenshot: string): void {
  const key = visionKey(target);
  visionCaches.delete(key);
  visionCaches.set(key, { target, elements, screenshot, at: Date.now() });
  if (!visionAgentContext.getStore()?.agentId) legacyLastTargetId = target.id;
  while (visionCaches.size > 32) visionCaches.delete(visionCaches.keys().next().value!);
}

function httpGetJson(host: string, port: number, path: string): Promise<any> {
  return new Promise((resolve, reject) => {
    const req = httpGet(
      { host, port, path, timeout: cdpTimeoutMs() },
      (res) => {
        let data = "";
        res.on("data", (c) => (data += c));
        res.on("end", () => {
          try {
            resolve(JSON.parse(data));
          } catch (e: any) {
            reject(new Error(`Invalid JSON from http://${host}:${port}${path}: ${e.message}`));
          }
        });
      }
    );
    req.on("timeout", () => {
      req.destroy();
      reject(new Error(`Timed out reaching http://${host}:${port}${path}.`));
    });
    req.on("error", async (err: any) => {
      if (err && (err.code === "ECONNREFUSED" || err.code === "ECONNRESET")) {
        const msg = port === cdpPort() ? (await loadCdpMessages()).CDP_PORT_CLOSED_MSG : VISION_NOT_RUNNING_MSG;
        reject(new Error(msg));
      } else {
        reject(err);
      }
    });
  });
}

function httpPostJson(host: string, port: number, path: string, payload: any): Promise<any> {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(payload);
    const req = httpRequest(
      {
        host,
        port,
        path,
        method: "POST",
        headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) },
        timeout: 120000,
      },
      (res) => {
        let data = "";
        res.on("data", (c) => (data += c));
        res.on("end", () => {
          if (res.statusCode !== 200) {
            reject(new Error(`Vision service returned HTTP ${res.statusCode}: ${data.substring(0, 200)}`));
            return;
          }
          try {
            resolve(JSON.parse(data));
          } catch (e: any) {
            reject(new Error(`Invalid JSON from Vision service: ${e.message}`));
          }
        });
      }
    );
    req.on("timeout", () => {
      req.destroy();
      reject(new Error("Timed out waiting for UI-DETR-1 Vision service."));
    });
    req.on("error", (err: any) => {
      if (err && (err.code === "ECONNREFUSED" || err.code === "ECONNRESET")) {
        reject(new Error(VISION_NOT_RUNNING_MSG));
      } else {
        reject(err);
      }
    });
    req.write(body);
    req.end();
  });
}

async function listPageTargets(): Promise<CdpTarget[]> {
  const context = visionAgentContext.getStore();
  if (context?.transport === "delegate") {
    const { delegateCdpTransport } = await loadCdpTransport();
    const { delegateTargetId } = await loadTargetIdentity();
    const targets = await delegateCdpTransport.listTargets(context.delegateClientId);
    return targets.map((target) => ({
      id: delegateTargetId(target.connectionId, target.tabId!),
      type: "page",
      title: target.title || "",
      url: target.url || "",
      webSocketDebuggerUrl: `delegate://${encodeURIComponent(target.connectionId)}/${target.tabId}`,
      transport: "delegate" as const,
      connectionId: target.connectionId,
      tabId: target.tabId,
    }));
  }
  const targets: any = await httpGetJson(cdpHost(), cdpPort(), "/json/list");
  if (!Array.isArray(targets)) throw new Error("Unexpected /json/list response.");
  return targets
    .filter((t: any) => t && t.type === "page" && t.webSocketDebuggerUrl)
    .map((t: any) => ({ ...t, transport: "managed" as const, connectionId: String(cdpPort()) }));
}

async function pickTarget(targetId?: string): Promise<CdpTarget> {
  const context = visionAgentContext.getStore();
  const { parseBrowserTargetId, delegateTargetId } = await loadTargetIdentity();
  const parsed = targetId ? parseBrowserTargetId(targetId) : null;
  if (parsed?.kind === "delegate") {
    if (context?.transport === "managed") throw new Error("Delegate target cannot be used with managed vision transport.");
    const { delegateCdpTransport } = await loadCdpTransport();
    const targets = await delegateCdpTransport.listTargets(parsed.connectionId);
    const selected = targets.find((target) => target.tabId === parsed.tabId);
    if (!selected) throw new Error(`No Delegate tab matches targetId '${targetId}'.`);
    return {
      id: delegateTargetId(selected.connectionId, selected.tabId!),
      type: "page",
      title: selected.title || "",
      url: selected.url || "",
      webSocketDebuggerUrl: `delegate://${encodeURIComponent(selected.connectionId)}/${selected.tabId}`,
      transport: "delegate",
      connectionId: selected.connectionId,
      tabId: selected.tabId,
    };
  }
  const managedId = parsed?.kind === "managed" ? parsed.targetId : targetId;
  const pages = await listPageTargets();
  if (!pages.length) throw new Error(context?.transport === "delegate" ? "No controllable Delegate tabs found." : "No open Chrome tabs found.");
  if (context?.transport === "delegate" && context.delegateTabId) {
    const selected = pages.find((page) => page.tabId === context.delegateTabId);
    if (!selected) throw new Error(`No Delegate tab matches delegateTabId '${context.delegateTabId}'.`);
    return selected;
  }
  if (managedId) {
    const selected = pages.find((p) => p.id === managedId || p.id.startsWith(managedId));
    if (!selected) throw new Error(`No tab matches targetId '${targetId}'.`);
    return selected;
  }
  if ((context?.agentId || context?.transport === "delegate") && pages.length > 1) {
    throw new Error(context?.transport === "delegate"
      ? "Multiple Delegate tabs: specify delegateTabId or a qualified targetId for vision operations."
      : "Multiple CDP tabs: specify targetId for agent-scoped vision operations.");
  }
  return pages[0];
}

async function cdpSend(wsUrl: string, method: string, params: Record<string, unknown> = {}): Promise<any> {
  const delegate = /^delegate:\/\/([^/]+)\/(\d+)$/.exec(wsUrl);
  if (delegate) {
    const connectionId = decodeURIComponent(delegate[1]);
    const tabId = Number(delegate[2]);
    const target = { kind: "delegate" as const, connectionId, targetId: `tab:${tabId}`, tabId };
    const { delegateCdpTransport } = await loadCdpTransport();
    await delegateCdpTransport.attach(target);
    try {
      return await delegateCdpTransport.command(
        target,
        method,
        params,
        undefined,
        method === "Runtime.evaluate" ? { trustedGenerated: true } : {},
      );
    } finally {
      try { await delegateCdpTransport.detach(target); } catch {}
    }
  }
  const { WebSocket } = await import("ws");
  return new Promise((resolve, reject) => {
    const ws: any = new WebSocket(wsUrl, { handshakeTimeout: cdpTimeoutMs() });
    const id = 1;
    const timer = setTimeout(() => {
      try { ws.close(); } catch {}
      reject(new Error(`CDP '${method}' timed out after ${cdpTimeoutMs()}ms.`));
    }, cdpTimeoutMs());
    ws.on("open", () => ws.send(JSON.stringify({ id, method, params })));
    ws.on("message", (data: any) => {
      let msg: any;
      try { msg = JSON.parse(String(data)); } catch { return; }
      if (msg && msg.id === id) {
        clearTimeout(timer);
        try { ws.close(); } catch {}
        if (msg.error) reject(new Error(`CDP '${method}' error: ${msg.error.message || JSON.stringify(msg.error)}`));
        else resolve(msg.result || {});
      }
    });
    ws.on("error", (e: any) => {
      clearTimeout(timer);
      reject(new Error(`CDP WebSocket error: ${(e && e.message) || String(e)}`));
    });
  });
}

async function captureScreenshot(target: CdpTarget): Promise<string> {
  const res: any = await cdpSend(target.webSocketDebuggerUrl, "Page.captureScreenshot", { format: "png" });
  if (!res.data) throw new Error("Page.captureScreenshot returned no data.");
  return res.data as string;
}

async function clickAt(target: CdpTarget, x: number, y: number, smooth = false): Promise<void> {
  const wsUrl = target.webSocketDebuggerUrl;
  if (smooth) {
    const { dispatchHumanMouseClick } = await import("./chromeCdpCursor.js");
    const send = async (_t: any, method: string, params?: any) => cdpSend(wsUrl, method, params);
    await dispatchHumanMouseClick(send, { id: target.id }, { x, y });
    return;
  }
  for (const type of ["mousePressed", "mouseReleased"]) {
    await cdpSend(wsUrl, "Input.dispatchMouseEvent", {
      type, x, y, button: "left", clickCount: 1,
    });
  }
}

async function typeText(target: CdpTarget, text: string): Promise<void> {
  await cdpSend(target.webSocketDebuggerUrl, "Input.insertText", { text });
}

async function inspectElementAtPoint(target: CdpTarget, x: number, y: number): Promise<{ text: string; selector?: string }> {
  try {
    const expr = `(() => {
      const el = document.elementFromPoint(${x}, ${y});
      if (!el) return null;
      const text = (el.innerText || el.value || el.getAttribute('aria-label') || el.title || el.placeholder || '').trim().slice(0, 50);
      let sel = el.id ? '#' + el.id : el.tagName.toLowerCase();
      if (el.className && typeof el.className === 'string') {
        const cls = el.className.trim().split(/\\s+/)[0];
        if (cls) sel += '.' + cls;
      }
      return { text, selector: sel };
    })()`;
    const res: any = await cdpSend(target.webSocketDebuggerUrl, "Runtime.evaluate", {
      expression: expr,
      returnByValue: true,
    });
    return res.result?.value || { text: "" };
  } catch {
    return { text: "" };
  }
}

function matchLabel(candidate: string, query: string): boolean {
  const l = (candidate || "").toLowerCase();
  return query.toLowerCase().split(/\s+/).filter(Boolean).every((w) => l.includes(w));
}

function formatElements(elements: VisionElement[]): string {
  if (!elements.length) return "No UI elements detected by UI-DETR-1.";
  const lines = elements.map((e) => {
    const textHint = e.text ? ` "${e.text}"` : "";
    const selHint = e.domSelector ? ` (${e.domSelector})` : "";
    const [xmin, ymin, xmax, ymax] = e.box;
    const w = xmax - xmin;
    const h = ymax - ymin;
    return `[${e.id}] ${e.label}${textHint} @ center:(${e.center[0]}, ${e.center[1]})${selHint} [${w}x${h}] score:${Math.round(e.score * 100)}%`;
  });
  return lines.join("\n");
}

type VisionEngine = "auto" | "dom" | "ui-detr";

function normalizeEngine(value: unknown): VisionEngine {
  const engine = String(value || "auto").toLowerCase();
  return engine === "dom" || engine === "ui-detr" ? engine : "auto";
}

async function runPerception(
  target: CdpTarget,
  threshold = 0.35,
  annotate = true,
  engine: VisionEngine = "auto"
): Promise<{ elements: VisionElement[]; annotatedImage?: string; rawScreenshot: string; engine: VisionEngine }> {
  // DOM/AX engine first: deterministic, instant, no model or Python needed.
  if (engine === "dom" || engine === "auto") {
    try {
      const { collectDomSom, shouldFallbackToUiDetr, annotateDomScreenshot } = await loadVisionDom();
      const dom = await collectDomSom((method, params) => cdpSend(target.webSocketDebuggerUrl, method, params));
      const needsFallback = engine === "auto" && shouldFallbackToUiDetr(dom);
      if (!needsFallback) {
        const domScreenshot = await captureScreenshot(target);
        const domAnnotated = annotate ? await annotateDomScreenshot(domScreenshot, dom.elements, dom.viewport) : undefined;
        rememberVision(target, dom.elements, domScreenshot);
        return { elements: dom.elements, annotatedImage: domAnnotated || undefined, rawScreenshot: domScreenshot, engine: "dom" };
      }
    } catch (error) {
      if (engine === "dom") throw error;
      // auto: keep the UI-DETR fallback path alive.
    }
  }

  await ensureVisionRunning();
  const rawScreenshot = await captureScreenshot(target);
  const res: any = await httpPostJson(visionHost(), visionPort(), annotate ? "/perceive" : "/detect", {
    image_base64: rawScreenshot,
    threshold,
    annotate,
  });

  const rawElements = res?.elements || [];
  const elements: VisionElement[] = [];

  for (let i = 0; i < rawElements.length; i++) {
    const raw = rawElements[i];
    const [cx, cy] = raw.center || [0, 0];
    const dom = await inspectElementAtPoint(target, cx, cy);
    elements.push({
      id: raw.id || i + 1,
      label: raw.label,
      score: raw.score,
      box: raw.box,
      center: raw.center,
      text: dom.text,
      domSelector: dom.selector,
    });
  }

  rememberVision(target, elements, rawScreenshot);

  return {
    elements,
    annotatedImage: res.annotated_image,
    rawScreenshot,
    engine: "ui-detr",
  };
}

async function cmdPerceivePage(payload: any): Promise<string> {
  const target = await pickTarget(payload?.targetId);
  const threshold = typeof payload?.threshold === "number" ? payload.threshold : 0.35;
  const engine = normalizeEngine(payload?.engine);
  let perception: Awaited<ReturnType<typeof runPerception>>;
  try {
    perception = await runPerception(target, threshold, true, engine);
  } catch (error: any) {
    // A missing venv/weights must surface as an approval offer, not a dead end.
    if (engine === "dom") throw error;
    return buildVisionDownloadOffer(error?.message || String(error));
  }
  const { elements, annotatedImage, engine: usedEngine } = perception;

  const formatted = formatElements(elements);
  const imgPayload = annotatedImage ? `\n${annotatedImage}\n` : "";
  const engineLine = usedEngine === "dom"
    ? "engine: dom (live DOM/AX — real selectors, no model)"
    : "engine: ui-detr (visual model fallback — canvas/visual-only page)";

  return (
    `[Visual Page Perception - Set-of-Mark (SoM)] (${engineLine}):${imgPayload}` +
    `\nDetected ${elements.length} Interactive UI Elements:\n` +
    `To interact with any element, use command='click_id' payload='{"id": N}' or command='type_id' payload='{"id": N, "text": "..."}'.\n\n` +
    formatted
  );
}

/**
 * A screenshot may change because of a caret, animation or timer. When the
 * visual frame differs, allow interaction only if a unique stable DOM selector
 * still resolves to the same target within a small geometric tolerance.
 * Never blindly reuse stale coordinates.
 */
async function freshVisionPoint(target: CdpTarget, el: VisionElement, screenshot: string): Promise<[number, number]> {
  const current = await captureScreenshot(target);
  if (createHash("sha256").update(current).digest("hex") ===
      createHash("sha256").update(screenshot).digest("hex")) return el.center;
  if (!el.domSelector) {
    throw new Error("Visual state changed; target lacks a stable selector. Run perceive_page again.");
  }
  const expression = `(() => {
    const selector = ${JSON.stringify(el.domSelector)};
    const matched = document.querySelectorAll(selector);
    if (matched.length !== 1) return null;
    const node = matched[0], rect = node.getBoundingClientRect();
    if (!rect.width || !rect.height) return null;
    const x = rect.left + rect.width / 2, y = rect.top + rect.height / 2;
    const onTop = document.elementFromPoint(x, y);
    if (onTop !== node && !node.contains(onTop)) return null;
    return { x, y };
  })()`;
  const result = await cdpSend(target.webSocketDebuggerUrl, "Runtime.evaluate", {
    expression, returnByValue: true,
  }).catch(() => null);
  const point = result?.result?.value;
  if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y) ||
      Math.hypot(point.x - el.center[0], point.y - el.center[1]) > 24) {
    throw new Error("Visual element moved or no longer matches its unique DOM selector. Re-run perceive_page.");
  }
  return [point.x, point.y];
}

async function cmdClickId(payload: any): Promise<string> {
  const id = Number(payload?.id);
  if (!id || isNaN(id)) {
    throw new Error("click_id requires payload {\"id\": <number>}. Run perceive_page first to get element IDs.");
  }

  const target = await pickTarget(payload?.targetId || (!visionAgentContext.getStore()?.agentId ? legacyLastTargetId : undefined));
  if (!cachedVision(target)) await runPerception(target, 0.35, true);
  const cache = cachedVision(target)!;
  const el = cache.elements.find((e) => e.id === id);
  if (!el) {
    const available = cache.elements.map((e) => `[${e.id}] ${e.label}`).slice(0, 15).join(", ");
    throw new Error(`Element ID [${id}] not found in perceived page. Available: ${available || "(none)"}. Run perceive_page to refresh.`);
  }

  const [cx, cy] = await freshVisionPoint(target, el, cache.screenshot);
  await clickAt(target!, cx, cy, Boolean(payload?.smooth || payload?.human));
  const textHint = el.text ? ` ("${el.text}")` : "";

  // Brief pause and post-action diff check if requested
  let diffFeedback = "";
  if (payload?.verify) {
    await new Promise((r) => setTimeout(r, 600));
    const newScreenshot = await captureScreenshot(target!);
    try {
      const diffRes: any = await httpPostJson(visionHost(), visionPort(), "/diff", {
        image_before: cache.screenshot,
        image_after: newScreenshot,
      });
      diffFeedback = ` | Visual State Verification: ${diffRes.changed ? "CHANGED (UI responded, diff ratio " + diffRes.diff_ratio + ")" : "NO VISUAL CHANGE DETECTED"}`;
    } catch (_) {}
  }

  return `Clicked visual element [${el.id}] ${el.label}${textHint} at center (${cx}, ${cy})${diffFeedback}.`;
}

async function cmdTypeId(payload: any): Promise<string> {
  const id = Number(payload?.id);
  const text = payload?.text;
  if (!id || isNaN(id) || typeof text !== "string") {
    throw new Error("type_id requires payload {\"id\": <number>, \"text\": \"...\"}. Run perceive_page first to get element IDs.");
  }

  const target = await pickTarget(payload?.targetId || (!visionAgentContext.getStore()?.agentId ? legacyLastTargetId : undefined));
  if (!cachedVision(target)) await runPerception(target, 0.35, true);
  const cache = cachedVision(target)!;
  const el = cache.elements.find((e) => e.id === id);
  if (!el) {
    const available = cache.elements.map((e) => `[${e.id}] ${e.label}`).slice(0, 15).join(", ");
    throw new Error(`Element ID [${id}] not found in perceived page. Available: ${available || "(none)"}.`);
  }

  const [cx, cy] = await freshVisionPoint(target, el, cache.screenshot);
  await clickAt(target!, cx, cy, Boolean(payload?.smooth || payload?.human));
  await new Promise((r) => setTimeout(r, 200));
  await typeText(target!, text);

  const textHint = el.text ? ` ("${el.text}")` : "";
  return `Clicked visual element [${el.id}] ${el.label}${textHint} at center (${cx}, ${cy}) and typed ${text.length} char(s).`;
}

async function cmdVerifyVisualState(payload: any): Promise<string> {
  const target = await pickTarget(payload?.targetId);
  const cache = cachedVision(target);
  if (!cache) {
    throw new Error("No fresh agent-scoped perception for this tab. Run perceive_page with the same targetId/agentId.");
  }

  const freshScreenshot = await captureScreenshot(target);
  const diffRes: any = await httpPostJson(visionHost(), visionPort(), "/diff", {
    image_before: cache.screenshot,
    image_after: freshScreenshot,
  });

  const perception = await runPerception(target, 0.35, true);
  const imgPayload = perception.annotatedImage ? `\n${perception.annotatedImage}\n` : "";

  return (
    `[Visual State Verification Result]:\n` +
    `- Page Changed: ${diffRes.changed ? "YES" : "NO"}\n` +
    `- Diff Pixel Ratio: ${diffRes.diff_ratio || 0.0}\n` +
    `- Current Active Elements: ${perception.elements.length}\n` +
    `${imgPayload}\n` +
    formatElements(perception.elements)
  );
}

async function cmdAuditLayout(payload: any): Promise<string> {
  const target = await pickTarget(payload?.targetId);
  const { elements, annotatedImage } = await runPerception(target, 0.3, true);

  const defects: string[] = [];

  // 1. Detect overlapping interactive elements
  for (let i = 0; i < elements.length; i++) {
    for (let j = i + 1; j < elements.length; j++) {
      const a = elements[i];
      const b = elements[j];
      const xOverlap = Math.max(0, Math.min(a.box[2], b.box[2]) - Math.max(a.box[0], b.box[0]));
      const yOverlap = Math.max(0, Math.min(a.box[3], b.box[3]) - Math.max(a.box[1], b.box[1]));
      const overlapArea = xOverlap * yOverlap;
      const minArea = Math.min((a.box[2] - a.box[0]) * (a.box[3] - a.box[1]), (b.box[2] - b.box[0]) * (b.box[3] - b.box[1]));

      if (minArea > 0 && overlapArea / minArea > 0.4) {
        defects.push(`- OVERLAP: [${a.id}] ${a.label} overlaps with [${b.id}] ${b.label} (overlap area: ${overlapArea}px, ${Math.round((overlapArea / minArea) * 100)}%). Potential click interception hazard.`);
      }
    }
  }

  // 2. Detect touch-target size violations (< 24x24 px for interactive elements)
  for (const el of elements) {
    if (["button", "field", "link"].includes(el.label)) {
      const w = el.box[2] - el.box[0];
      const h = el.box[3] - el.box[1];
      if (w < 24 || h < 24) {
        defects.push(`- SMALL TOUCH TARGET: [${el.id}] ${el.label} "${el.text || ""}" is only ${w}x${h}px (minimum recommended is 24x24px).`);
      }
    }
  }

  // 3. Detect interactive elements with missing labels
  for (const el of elements) {
    if (["button", "link"].includes(el.label) && !el.text) {
      defects.push(`- UNLABELED ELEMENT: [${el.id}] ${el.label} at (${el.center[0]}, ${el.center[1]}) has no visible text or aria-label.`);
    }
  }

  const imgPayload = annotatedImage ? `\n${annotatedImage}\n` : "";
  const defectSummary = defects.length > 0 ? `Detected ${defects.length} Layout/Accessibility Anomalies:\n` + defects.join("\n") : "Zero layout anomalies detected (no overlaps, all click targets meet minimum dimensions).";

  return (
    `[Visual Layout & Accessibility Audit]:${imgPayload}\n` +
    `Total UI Elements Checked: ${elements.length}\n\n` +
    defectSummary
  );
}

async function findByLabel(payload: any): Promise<{ target: CdpTarget; el: VisionElement }> {
  const query = payload?.label;
  if (!query || typeof query !== "string") {
    throw new Error("click_label/type_label need payload {\"label\": \"...\"}.");
  }
  const target = await pickTarget(payload?.targetId);
  const { elements } = await runPerception(target, 0.25, false);

  const matches = elements.filter(
    (e) => matchLabel(e.label, query) || (e.text && matchLabel(e.text, query))
  );

  if (!matches.length) {
    const available = elements
      .map((e) => (e.text ? `${e.label}("${e.text}")` : e.label))
      .slice(0, 20)
      .join(", ");
    throw new Error(`No UI-DETR-1 element matches label/text "${query}". Available: ${available || "(none)"}`);
  }

  matches.sort((a, b) => b.score - a.score);
  return { target, el: matches[0] };
}

async function cmdClickLabel(payload: any): Promise<string> {
  const { target, el } = await findByLabel(payload);
  const [cx, cy] = el.center;
  await clickAt(target, cx, cy, Boolean(payload?.smooth || payload?.human));
  const textHint = el.text ? ` ("${el.text}")` : "";
  return `Clicked UI-DETR element ${el.label}${textHint} at center (${cx}, ${cy}).`;
}

async function cmdTypeLabel(payload: any): Promise<string> {
  const text = payload?.text;
  if (typeof text !== "string") {
    throw new Error("type_label need payload {\"label\": \"...\", \"text\": \"...\"}.");
  }
  const { target, el } = await findByLabel(payload);
  const [cx, cy] = el.center;
  await clickAt(target, cx, cy, Boolean(payload?.smooth || payload?.human));
  await new Promise((r) => setTimeout(r, 200));
  await typeText(target, text);
  const labelHint = el.text ? ` ("${el.text}")` : "";
  return `Clicked UI-DETR element ${el.label}${labelHint} at center (${cx}, ${cy}) and typed ${text.length} char(s).`;
}

async function cmdSetup(payload: any = {}): Promise<string> {
  const python = await findPython();
  const { visionWeightsPath, visionModelCacheDir } = await loadVisionPython();
  const weights = visionWeightsPath();
  const cacheDir = visionModelCacheDir();
  const lines = [
    "UI-DETR-1 visual model setup:",
    `- Python interpreter: ${python || "not found (install Python 3.10-3.13 or set SUPERAGENT_VISION_PYTHON)"}`,
    `- Weights: ${weights ? "ready at " + weights : "not downloaded (~510 MB, one-time)"}`,
    `- Cache: ${cacheDir}`,
  ];
  if (weights) {
    lines.push("- Nothing to download; the daemon loads the model on the first ui-detr request.");
    return lines.join("\n");
  }
  if (payload?.download !== true) {
    lines.push("", buildVisionDownloadOffer("weights missing"));
    return lines.join("\n");
  }
  if (!python) {
    throw new Error(
      "No Python interpreter found for the vision daemon. Install Python 3.10-3.13 " +
      "or run bun scripts/setup-vision-venv.ts, then retry."
    );
  }
  const { execFile } = await import("child_process");
  const code = `
from huggingface_hub import hf_hub_download
print("Downloading racineai/UI-DETR-1 model.pth (~510 MB)...")
path = hf_hub_download(repo_id="racineai/UI-DETR-1", filename="model.pth")
print(f"UI-DETR-1 model cached at: {path}")
`;
  return new Promise((resolve, reject) => {
    execFile(
      python,
      ["-c", code],
      { timeout: 15 * 60 * 1000, windowsHide: true, env: { ...process.env, HF_HOME: cacheDir } },
      (err: any, stdout: string, stderr: string) => {
        if (err) reject(new Error(`UI-DETR setup failed: ${err.message}\n${stderr}`));
        else resolve(`UI-DETR-1 weights downloaded and ready.\n${stdout.trim()}`);
      }
    );
  });
}

async function cmdStatus(): Promise<string> {
  const context = visionAgentContext.getStore();
  let cdpOk = false;
  let chromeLine: string;
  if (context?.transport === "delegate") {
    try {
      const { delegateCdpTransport } = await loadCdpTransport();
      const health = await delegateCdpTransport.health(context.delegateClientId);
      cdpOk = health.ok;
      chromeLine = `- Chrome Delegate-CDP (${context.delegateClientId || "auto"}): ${cdpOk ? "connected" : "not ready"}`;
    } catch (error: any) {
      chromeLine = `- Chrome Delegate-CDP: not reachable (${String(error?.code || error?.message || error)})`;
    }
  } else {
    try {
      await httpGetJson(cdpHost(), cdpPort(), "/json/version");
      cdpOk = true;
    } catch {
      cdpOk = false;
    }
    chromeLine = `- Chrome CDP (port ${cdpPort()}): ${cdpOk ? "connected" : "not reachable"}`;
  }
  const { probeVisionDaemon } = await loadVisionDaemon();
  const daemon = await probeVisionDaemon(visionPort());
  const serviceUp = daemon.healthy;
  const serviceLine = !serviceUp
    ? "stopped (wakes on demand)"
    : daemon.asleep
      ? "running, asleep (model unloaded; the next request reloads it)"
      : "running";
  const idleLine = serviceUp
    ? `- Idle sleep: model unloaded after ${daemon.idleUnloadSeconds ?? 0}s idle; ` +
      (daemon.managed
        ? "managed daemon never exits on its own"
        : `daemon exits after ${daemon.idleExitSeconds ?? 0}s idle and the next request restarts it`)
    : "- Idle sleep: default unload 300s / exit 1800s after the last request (never when managed)";
  const { resolveVisionPython, visionWeightsReady } = await loadVisionPython();
  const pythonRuntime = resolveVisionPython();
  const lines = [
    "UI-DETR-1 Set-of-Mark (SoM) Vision Status:",
    chromeLine,
    `- Perception engines: dom (live DOM/AX, always available) + UI-DETR-1 (${serviceUp ? "running" : "stopped (auto-starts on demand)"})`,
    `- UI-DETR-1 weights: ${visionWeightsReady() ? "cached" : "missing (~510 MB; command='setup' offers the download)"}`,
    `- Vision daemon (port ${visionPort()}): ${serviceLine}`,
    idleLine,
    `- Model: racineai/UI-DETR-1 (~535MB RF-DETR Medium)`,
    `- Endpoints: /detect, /perceive (SoM tags), /diff (visual state verification)`,
    `- Cached Perception Sessions: ${visionCaches.size}`,
    `- Python runtime: ${pythonRuntime ? "Python "+pythonRuntime.version+" ("+pythonRuntime.source+")" : "not available to MCP (set SUPERAGENT_VISION_PYTHON)"}`,
  ];
  return lines.join("\n");
}

export const controlChromeVisionTool: Tool = {
  name: "control_chrome_vision",
  description:
    "Vision-Based Chrome CDP Perception & Automation via local UI-DETR-1 AI (no manual DOM selectors needed). " +
    "Provides Set-of-Mark (SoM) visual perception, ID-based coordinate clicking, typing, before/after visual state verification, and automated layout defect auditing. " +
    "PRIMARY COMMANDS: " +
    "1. 'perceive_page': Takes screenshot, overlays Set-of-Mark [1, 2, 3...] tags, and embeds the visual image for direct LLM multimodal inspection. " +
    "2. 'click_id': Clicks perceived element by ID (e.g. payload: {\"id\": 1, \"verify\": true}). " +
    "3. 'type_id': Clicks element by ID and types text (e.g. payload: {\"id\": 2, \"text\": \"my-email\"}). " +
    "4. 'verify_visual_state': Takes post-action screenshot and calculates visual diff ratio to confirm UI transition. " +
    "5. 'audit_layout': Visually audits overlapping elements, tiny touch targets (<24px), and missing labels. " +
    "6. 'click_label' / 'type_label': Fuzzy matching by label text. " +
    "7. 'status' / 'setup': Daemon health check and weight verification. 'setup' reports readiness and offers the one-time ~510 MB weight download; pass download=true only after the user approves. " +
    "ENGINES: 'dom' (default) reads the live DOM/Accessibility tree - instant, no model, real selectors and labels; " +
    "'ui-detr' uses the local visual model for canvas/WebGL pages; 'auto' prefers DOM and falls back to UI-DETR " +
    "when the DOM yields fewer than 2 targets or canvas covers most of the viewport.",
  parameters: {
    type: "object",
    properties: {
      command: {
        type: "string",
        enum: [
          "perceive_page",
          "click_id",
          "type_id",
          "verify_visual_state",
          "audit_layout",
          "parse_screenshot",
          "click_label",
          "type_label",
          "status",
          "setup"
        ],
        description: "Vision command to execute.",
      },
      transport: { type: "string", enum: ["managed", "delegate", "auto"], description: "Vision browser transport. Omitted remains managed." },
      engine: {
        type: "string",
        enum: ["auto", "dom", "ui-detr"],
        description:
          "Perception engine. 'auto' (default) prefers the live DOM/AX pass and falls back to UI-DETR for canvas-heavy or DOM-empty pages; " +
          "'dom' forces the dependency-free DOM engine; 'ui-detr' forces the local vision model.",
      },
      delegateClientId: { type: "string", description: "Connected Delegate Chrome profile ID." },
      download: {
        type: "boolean",
        description:
          "For command='setup' only. true approves the one-time ~510 MB UI-DETR-1 weight download; " +
          "omit it to receive a readiness report plus a user-facing download offer.",
      },
      delegateTabId: { type: "number", description: "Explicit Delegate Chrome tab ID." },
      connectionId: { type: "string", description: "Optional backend connection ID; Delegate uses clientId." },
      targetId: { type: "string", description: "Managed or backend-qualified Delegate target ID." },
      agentId: { type: "string", description: "Stable browser session owner ID." },
      sessionToken: { type: "string", description: "Capability returned by claim_target when the tab is claimed." },
      payload: {
        type: "string",
        description:
          "JSON string. perceive_page: {\"threshold\": 0.35, \"targetId\": \"...\" (optional)}. " +
          "click_id: {\"id\": 1, \"verify\": true, \"targetId\": \"...\" (optional)}. " +
          "type_id: {\"id\": 2, \"text\": \"hello\", \"targetId\": \"...\" (optional)}. " +
          "verify_visual_state: {\"targetId\": \"...\" (optional)}. " +
          "audit_layout: {\"targetId\": \"...\" (optional)}. " +
          "click_label: {\"label\": \"Submit\", \"targetId\": \"...\" (optional)}. " +
          "type_label: {\"label\": \"Username\", \"text\": \"admin\"}. " +
          "status / setup: none.",
      },
    },
    required: ["command"],
  },
  execute: async (args: any) => {
    const command = args?.command;
    let payload: any = {};
    if (args?.payload) {
      try {
        payload = typeof args.payload === "string" ? JSON.parse(args.payload) : { ...args.payload };
      } catch {
        throw new Error("'payload' must be a valid JSON string.");
      }
    }
    if (args.agentId !== undefined && payload.agentId === undefined) payload.agentId = args.agentId;
    if (args.targetId !== undefined && payload.targetId === undefined) payload.targetId = args.targetId;
    if (args.transport !== undefined && payload.transport === undefined) payload.transport = args.transport;
    if (args.delegateClientId !== undefined && payload.delegateClientId === undefined) payload.delegateClientId = args.delegateClientId;
    if (args.delegateTabId !== undefined && payload.delegateTabId === undefined) payload.delegateTabId = args.delegateTabId;
    if (args.connectionId !== undefined && payload.connectionId === undefined) payload.connectionId = args.connectionId;
    const execute = async (): Promise<string> => {
    switch (command) {
      case "perceive_page":
      case "parse_screenshot":
        return cmdPerceivePage(payload);
      case "click_id":
        return cmdClickId(payload);
      case "type_id":
        return cmdTypeId(payload);
      case "verify_visual_state":
        return cmdVerifyVisualState(payload);
      case "audit_layout":
        return cmdAuditLayout(payload);
      case "click_label":
        return cmdClickLabel(payload);
      case "type_label":
        return cmdTypeLabel(payload);
      case "status":
        return cmdStatus();
      case "setup":
        return cmdSetup(payload);
      default:
        throw new Error(
          `Unknown vision command '${command}'. Use perceive_page, click_id, type_id, verify_visual_state, audit_layout, click_label, type_label, status, or setup.`
        );
    }
    };
    const agentId = payload.agentId === undefined ? undefined : String(payload.agentId);
    const sessionToken = payload.sessionToken === undefined ? undefined : String(payload.sessionToken);
    const delegateClientId = String(payload.delegateClientId ?? payload.connectionId ?? "") || undefined;
    const delegateTabId = payload.delegateTabId === undefined ? undefined : Number(payload.delegateTabId);
    const { resolveBrowserTransport } = await loadBrowserRouter();
    const { withCdpTargetWrite, withCdpTargetRead } = await loadCdpSession();
    const { authorizeDelegateTarget, noteDelegateWriteSuccess, withDelegateTargetLock } = await loadSessionCoordinator();
    let route: "managed" | "delegate" | "auto";
    try {
      route = resolveBrowserTransport({
        transport: payload.transport,
        targetId: payload.targetId,
        delegateClientId,
        delegateTabId,
        command: command === "status" || command === "setup" ? "transport_status" : "navigate",
      });
    } catch (error: any) {
      throw new Error((error?.code ? error.code + ": " : "") + error.message);
    }
    if (route === "auto" && !["status", "setup"].includes(command)) {
      throw new Error("BROWSER_TRANSPORT_AMBIGUOUS: vision mutations require an explicit backend-qualified target.");
    }
    const transport = route === "delegate" ? "delegate" : "managed";
    return visionAgentContext.run({ agentId, sessionToken, transport, delegateClientId, delegateTabId }, async () => {
      if (transport === "delegate") {
        if (["status", "setup"].includes(command)) return execute();
        const target = await pickTarget(payload.targetId || (!agentId ? legacyLastTargetId : undefined));
        if (!target.connectionId || !target.tabId) throw new Error("Delegate vision target identity is incomplete.");
        return withDelegateTargetLock(target.connectionId, target.tabId, async () => {
          const write = ["click_id", "type_id", "click_label", "type_label"].includes(command);
          const expectedRevisionRaw = payload.expectedRevision;
          const expectedRevision = expectedRevisionRaw === undefined ? undefined : Number(expectedRevisionRaw);
          if (expectedRevision !== undefined && (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0)) {
            throw new Error("expectedRevision must be a non-negative integer.");
          }
          authorizeDelegateTarget(
            target.connectionId!,
            target.tabId!,
            agentId,
            sessionToken,
            write,
            expectedRevision,
          );
          const result = await executeWithTarget(target.id);
          if (write) noteDelegateWriteSuccess(target.connectionId!, target.tabId!, agentId, sessionToken);
          return result;
        });
      }
      if (["click_id", "type_id", "click_label", "type_label"].includes(command)) {
        const target = await pickTarget(payload.targetId || (!agentId ? legacyLastTargetId : undefined));
        return withCdpTargetWrite(cdpPort(), target.id, agentId, () =>
          executeWithTarget(target.id), { sessionToken });
      }
      if (["status", "setup"].includes(command)) return execute();
      const target = await pickTarget(payload.targetId);
      return withCdpTargetRead(cdpPort(), target.id, { agentId, sessionToken }, () => executeWithTarget(target.id));
    });
    async function executeWithTarget(targetId: string): Promise<string> {
      payload.targetId = targetId;
      return execute();
    }
  },
};
