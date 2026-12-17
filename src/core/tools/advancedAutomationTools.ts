import { Tool } from "./types.js";
// PERF: `remoteChromeBridge` and `browserMacroTools` both pull in heavy
// modules (ws, http server, browser macro registry). Lazy-load them so
// the cost is paid only when a headless-automation tool actually runs.
let _bridge: { ensureRemoteChromeBridge: () => Promise<boolean> } | null = null;
async function getBridge() {
  if (!_bridge) {
    _bridge = (await import("./remoteChromeBridge.js")) as unknown as { ensureRemoteChromeBridge: () => Promise<boolean> };
  }
  return _bridge;
}
type BrowserMacro = { browserControlHandler: ((action: string, target: string, value?: string, instanceId?: string) => Promise<string>) | null };
let _macro: BrowserMacro | null = null;
async function getMacro() {
  if (!_macro) {
    _macro = (await import("./browserMacroTools.js")) as BrowserMacro;
  }
  return _macro;
}

/** Local no-connection message (kept local: this file lazy-loads heavy modules for perf, so no static import of chromeCommon). */
const NO_BROWSER_CONTROL_MSG =
  "No active browser control connection. The Superagent Chrome Extension must be installed and connected on the target Chrome browser. Ensure `superagent --server` is running and the extension is active.";

/** A browser-bridge reply that starts like a failure must not be wrapped as success. */
function handlerFailure(reply: unknown): boolean {
  return /^(?:error|failed|no active browser control connection|unknown|unsupported)\b/i.test(String(reply ?? "").trim());
}

/** Accept either a raw payload string or a JSON envelope ({text}/{key}). */
function payloadField(raw: string, field: "text" | "key"): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      const value = parsed[field] ?? parsed.value ?? parsed.text ?? parsed.key;
      if (typeof value === "string") return value;
    } catch {
      // Not JSON: fall through to the raw payload.
    }
  }
  return trimmed;
}

/**
 * 1. Headless Browser Automation Tool
 */
export const runHeadlessBrowserTool: Tool = {
  name: "run_headless_browser",
  description: "Execute background headless browser operations (navigation, content extraction, or background form interaction) without taking over physical window focus. Requires the Superagent Chrome Extension to be installed and connected on the target Chrome browser. Without it, this tool fails fast with an explicit error.",
  parameters: {
    type: "object",
    properties: {
      url: {
        type: "string",
        description: "Target URL to navigate to in background headless mode.",
      },
      action: {
        type: "string",
        enum: ["navigate", "extract_text", "extract_html", "eval_script"],
        description: "Action to perform in the background headless session.",
      },
      script: {
        type: "string",
        description: "Optional JavaScript snippet to evaluate if action is 'eval_script'.",
      },
    },
    required: ["url", "action"],
  },
  execute: async (args: Record<string, unknown>) => {
    const url = String(args.url || "");
    const action = String(args.action || "");
    const script = args.script ? String(args.script) : undefined;
    const { ensureRemoteChromeBridge } = await getBridge();
    const { browserControlHandler } = await getMacro();

    await ensureRemoteChromeBridge();
    if (!browserControlHandler) {
      return NO_BROWSER_CONTROL_MSG;
    }
    try {
      if (action === "navigate") {
        const navRes = await browserControlHandler("navigate", url);
        return handlerFailure(navRes) ? `Error: headless navigate failed: ${navRes}` : `[Headless Session] ${navRes}`;
      } else if (action === "extract_text") {
        const textRes = await browserControlHandler("text", "");
        return handlerFailure(textRes) ? `Error: headless extract_text failed: ${textRes}` : `[Headless Extracted Text]\n${textRes}`;
      } else if (action === "extract_html") {
        const htmlRes = await browserControlHandler("html", "");
        return handlerFailure(htmlRes) ? `Error: headless extract_html failed: ${htmlRes}` : `[Headless Extracted HTML]\n${htmlRes.substring(0, 2000)}...`;
      } else if (action === "eval_script") {
        const evalRes = await browserControlHandler("eval_js", "", script || "");
        return handlerFailure(evalRes) ? `Error: headless eval_script failed: ${evalRes}` : `[Headless Script Output]\n${evalRes}`;
      }
      return `Action '${action}' completed in background headless session.`;
    } catch (err: any) {
      return `Headless browser operation failed: ${err.message}`;
    }
  },
};

/**
 * 2. Multi-Cursor Virtual Input Simulator Tool
 */
export const simulateVirtualCursorTool: Tool = {
  name: "simulate_virtual_cursor",
  description: "Simulate multi-cursor virtual caret movements, clicks, and text typing without disturbing the OS physical mouse or keyboard. Requires the Superagent Chrome Extension to be installed and connected on the target Chrome browser. Without it, this tool fails fast with an explicit error.",
  parameters: {
    type: "object",
    properties: {
      targetSelector: {
        type: "string",
        description: "CSS selector of the element to interact with using the virtual caret.",
      },
      action: {
        type: "string",
        enum: ["click_caret", "type_virtual", "hover_virtual"],
        description: "Virtual cursor interaction type.",
      },
      textValue: {
        type: "string",
        description: "Text to type if action is 'type_virtual'.",
      },
    },
    required: ["targetSelector", "action"],
  },
  execute: async (args: Record<string, unknown>) => {
    const targetSelector = String(args.targetSelector || "");
    const action = String(args.action || "");
    const textValue = args.textValue ? String(args.textValue) : undefined;
    const { ensureRemoteChromeBridge } = await getBridge();
    const { browserControlHandler } = await getMacro();

    await ensureRemoteChromeBridge();
    if (!browserControlHandler) {
      return NO_BROWSER_CONTROL_MSG;
    }
    try {
      if (action === "click_caret") {
        const clickRes = await browserControlHandler("click", targetSelector);
        return handlerFailure(clickRes) ? `Error: virtual click failed: ${clickRes}` : `[Virtual Cursor] Clicked target '${targetSelector}': ${clickRes}`;
      } else if (action === "type_virtual") {
        const typeRes = await browserControlHandler("type", targetSelector, textValue || "");
        return handlerFailure(typeRes) ? `Error: virtual typing failed: ${typeRes}` : `[Virtual Cursor] Typed text into target '${targetSelector}': ${typeRes}`;
      } else if (action === "hover_virtual") {
        const hoverRes = await browserControlHandler("hover", targetSelector);
        return handlerFailure(hoverRes) ? `Error: virtual hover failed: ${hoverRes}` : `[Virtual Cursor] Hovered target '${targetSelector}': ${hoverRes}`;
      }
      return `Virtual cursor action '${action}' executed.`;
    } catch (err: any) {
      return `Virtual cursor simulation failed: ${err.message}`;
    }
  },
};

/**
 * 3. Isolated CDP Background Tab Router Tool
 */
export const controlIsolatedCdpTool: Tool = {
  name: "control_isolated_cdp",
  description: "Route low-level Chrome DevTools Protocol (CDP) commands directly to isolated background tab targets. Network.clearBrowserCache is applied as a per-tab cache-bypass reload (the extension has no global browsingData permission). Requires the Superagent Chrome Extension to be installed and connected on the target Chrome browser. Without it, this tool fails fast with an explicit error.",
  parameters: {
    type: "object",
    properties: {
      command: {
        type: "string",
        enum: ["Input.insertText", "Input.dispatchKeyEvent", "Page.printToPDF", "Network.clearBrowserCache"],
        description: "CDP command to execute on the isolated background tab.",
      },
      payload: {
        type: "string",
        description: "JSON string or text payload for the CDP command.",
      },
      targetSelector: {
        type: "string",
        description: "Optional CSS selector to focus before executing the CDP command.",
      },
    },
    required: ["command"],
  },
  execute: async (args: Record<string, unknown>) => {
    const command = String(args.command || "");
    const payload = args.payload === undefined || args.payload === null ? "" : String(args.payload);
    const targetSelector = args.targetSelector ? String(args.targetSelector) : undefined;
    const { ensureRemoteChromeBridge } = await getBridge();
    const { browserControlHandler } = await getMacro();

    await ensureRemoteChromeBridge();
    if (!browserControlHandler) {
      return NO_BROWSER_CONTROL_MSG;
    }
    try {
      if (command === "Page.printToPDF") {
        const pdfData = await browserControlHandler("capture_pdf", "");
        if (handlerFailure(pdfData)) return `Error: Page.printToPDF failed: ${pdfData}`;
        return `[Isolated CDP] Captured PDF snapshot (${pdfData.length} characters).`;
      }
      if (command === "Input.insertText") {
        const text = payloadField(payload, "text");
        if (!targetSelector) {
          return "Error: Input.insertText requires targetSelector so the isolated tab knows which caret receives the text.";
        }
        if (!text) return "Error: Input.insertText requires a non-empty payload string.";
        const insertRes = await browserControlHandler("paste", targetSelector, text);
        if (handlerFailure(insertRes)) return `Error: Input.insertText failed: ${insertRes}`;
        return `[Isolated CDP] Inserted ${text.length} character(s) into '${targetSelector}'.`;
      }
      if (command === "Input.dispatchKeyEvent") {
        const key = payloadField(payload, "key");
        if (!key) return 'Error: Input.dispatchKeyEvent requires payload with a key name, e.g. "Enter".';
        const keyRes = await browserControlHandler("keypress", targetSelector || "", key);
        if (handlerFailure(keyRes)) return `Error: Input.dispatchKeyEvent failed: ${keyRes}`;
        return `[Isolated CDP] Dispatched key '${key}'.`;
      }
      if (command === "Network.clearBrowserCache") {
        const cacheRes = await browserControlHandler("clear_cache", targetSelector || "", "");
        if (handlerFailure(cacheRes)) return `Error: Network.clearBrowserCache failed: ${cacheRes}`;
        return `[Isolated CDP] ${cacheRes}. Scope: the active isolated tab only (per-tab cache bypass); a global browsingData wipe is not available to the extension.`;
      }
      return `Error: Unsupported isolated CDP command '${command}'. Supported commands: Input.insertText, Input.dispatchKeyEvent, Page.printToPDF.`;
    } catch (err: any) {
      return `Isolated CDP command failed: ${err.message}`;
    }
  },
};
