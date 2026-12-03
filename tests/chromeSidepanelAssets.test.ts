import { describe, expect, it } from "vitest";
import fs from "fs";
import path from "path";
import { CHROME_EXTENSION_SYSTEM_PROMPT } from "../src/core/prompts.js";

const extensionDir = path.join(process.cwd(), "chrome-extension");
const read = (name: string) => fs.readFileSync(path.join(extensionDir, name), "utf8");
const html = read("sidepanel.html");
const manifest = JSON.parse(read("manifest.json"));

describe("chrome sidepanel assets", () => {
  it("keeps the MV3 side panel wired to sidepanel.html", () => {
    expect(manifest.manifest_version).toBe(3);
    expect(manifest.permissions).toContain("sidePanel");
    expect(manifest.side_panel?.default_path).toBe("sidepanel.html");
    expect(fs.existsSync(path.join(extensionDir, manifest.side_panel.default_path))).toBe(true);
  });

  it("loads every script it references and ships the new panel modules", () => {
    const scripts = [...html.matchAll(/<script src="([^"]+)"><\/script>/g)].map((m) => m[1]);
    expect(scripts.length).toBeGreaterThan(8);
    for (const script of scripts) {
      expect(fs.existsSync(path.join(extensionDir, script)), script).toBe(true);
    }
    expect(scripts).toContain("sidepanel-context.js");
    expect(scripts).toContain("sidepanel-config.js");
  });

  it("provides the DOM hooks the new modules bind to", () => {
    for (const id of [
      "context-meter",
      "btn-context-compact",
      "btn-refresh-compaction",
      "compaction-history-list",
      "model-provider-select",
      "model-catalog-select",
      "model-catalog-status",
      "btn-refresh-models",
      "btn-apply-preset",
      "new-preset-name",
      "btn-create-preset",
    ]) {
      expect(html, id).toContain(`id="${id}"`);
    }
  });

  it("opens straight into chat instead of asking for a token, mode and launch press", () => {
    expect(html).not.toContain("INITIALIZE ENGINE");
    expect(html).not.toContain("LAUNCH SESSION");
    expect(html).not.toContain("Orchestration Mode");
    expect(html).toContain('id="connection-hint"');
    expect(html).toContain('id="btn-retry-connect"');

    const source = read("sidepanel.js");
    expect(source).toContain("async function bootSidepanel(");
    expect(source).toContain("async function connectWithToken(");
    expect(source).toContain("void bootSidepanel();");
    expect(source).not.toContain("launchWelcomeSession");
  });

  it("checks status adaptively instead of every second and idles while hidden", () => {
    const source = read("sidepanel.js");
    expect(source).not.toContain("setInterval(checkServerStatus");
    expect(source).toContain("function startStatusMonitor(");
    expect(source).toContain("STATUS_CHECK_CONNECTED_MS = 20000");
    expect(source).toContain("STATUS_CHECK_DISCONNECTED_MS = 5000");
    expect(source).toContain('document.addEventListener("visibilitychange"');
    expect(source).not.toContain("setup screen");
    expect(read("sidepanel-monitor.js")).toContain("if (document.hidden) return;");
    expect(read("sidepanel-explorer.js")).toContain("if (document.hidden) return;");
    expect(read("sidepanel.src.css")).not.toContain(".mode-card");
  });
});

describe("chrome sidepanel hardening", () => {
  it("opens the extension prompt with the execution contract", () => {
    expect(CHROME_EXTENSION_SYSTEM_PROMPT.trimStart().startsWith("# EXECUTION CONTRACT")).toBe(true);
    expect(CHROME_EXTENSION_SYSTEM_PROMPT.match(/# EXECUTION CONTRACT/g)).toHaveLength(1);
  });

  it("defines the connection helper used by the shutdown and SSE paths", () => {
    const source = read("sidepanel.js");
    expect(source).toMatch(/function setConnectionStatus\(/);
    expect(source).toContain("handleAuthFailure");
    expect(source).toContain('data.type === "error"');
  });

  it("escapes monitor and vision content instead of interpolating it raw", () => {
    const monitor = read("sidepanel-monitor.js");
    expect(monitor).toContain("function monitorEscape(");
    expect(monitor).toContain("${monitorEscape(t.command)}");
    expect(monitor).not.toContain('title="${t.command}"');

    const vision = read("sidepanel-vision.js");
    expect(vision).toContain("function visionEscape(");
    expect(vision).toContain("${visionEscape(el.label)}");
    expect(vision).toContain("VISION_FIELD_LABELS");

    const markdown = read("sidepanel-markdown.js");
    expect(markdown).toContain("const mdEscape =");
    expect(markdown).toContain("${mdEscape(command)}");
  });

  it("lets panel-initiated browser actions run without a server control token", () => {
    const browser = read("sidepanel-browser.js");
    expect(browser).toContain("LOCAL_CONTROL_ID");
    expect(browser).toContain("function isLocalBrowserControl(");
    expect(browser).toContain("if (isLocalBrowserControl(controlId)) return;");
  });

  it("wires context compaction and the model catalogue to existing core endpoints", () => {
    const context = read("sidepanel-context.js");
    expect(context).toContain("/api/history/compaction/compact");
    expect(context).toContain("/api/history/compaction?limit=10");
    expect(context).toContain("contextWindowLimit");

    const config = read("sidepanel-config.js");
    expect(config).toContain("/api/config/provider-models");
    expect(config).toContain("/api/config/active-preset");
    expect(config).toContain("/api/config/preset");
  });

  it("adds copy affordances for messages and tool results", () => {
    const ui = read("sidepanel-ui.js");
    expect(ui).toContain("async function copyToClipboard(");
    expect(ui).toContain("msg-copy-btn");
    expect(read("sidepanel.js")).toContain("tool-copy-btn");
  });

  it("honours ask_question inputType and default selections", () => {
    const ui = read("sidepanel-ui.js");
    expect(ui).toContain('customInput.type = inputType === "password" ? "password" : "text"');
    expect(ui).toContain("initialCheckedIndices");
    expect(read("sidepanel.js")).toContain("data.initialCheckedIndices");
  });
});

describe("local extension token bootstrap", () => {
  it("hands the core token to loopback Chrome extension origins only", () => {
    const routes = fs.readFileSync(path.join(process.cwd(), "src", "serverRoutes.ts"), "utf8");
    expect(routes).toContain('pathname === "/api/auth/extension-token"');
    expect(routes).toContain('req.method === "POST"');
    expect(routes).toContain("isLoopback");
    expect(routes).toContain("isAllowedExtensionOrigin");
    expect(routes).toContain("ensureServerAuthToken()");

    const server = fs.readFileSync(path.join(process.cwd(), "src", "server.ts"), "utf8");
    expect(server).toContain("extensionTokenBootstrapRoute");
    expect(server).toContain('req.method === "POST"');
    expect(server).toContain("!extensionTokenBootstrapRoute");
  });

  it("hides the app header until a core answers", () => {
    expect(html).toContain('id="app-header"');
    expect(html).toMatch(/<header id="app-header" class="[^"]*\bhidden\b/);

    const source = read("sidepanel.js");
    expect(source).toContain("function setHeaderVisible(");
    expect(source).toContain("setHeaderVisible(false)");
    expect(source).toContain("setHeaderVisible(true)");
  });

  it("keeps the manual token strip collapsed and logs bootstrap diagnostics", () => {
    expect(html).toContain('id="btn-toggle-token"');
    const source = read("sidepanel.js");
    expect(source).toContain("async function diagnoseLocalAuth()");
    expect(source).toContain('console.warn("[auth] extension-token bootstrap ->"');
    // The strip is opt-in, never shown automatically on 401.
    expect(source).toContain('if (panel) panel.classList.add("hidden");\n    const toggle = document.getElementById("btn-toggle-token");\n    if (toggle) toggle.classList.remove("hidden");');
  });

  it("lets the sidepanel discover the token before asking the user", () => {
    const source = read("sidepanel.js");
    expect(source).toContain("async function fetchLocalCoreToken()");
    expect(source).toContain("/api/auth/extension-token");
    expect(source).toContain('requestExtensionToken("POST")');
    expect(source).toContain("async function refreshLocalToken()");
    // Discovery must run on every 401, not only when no token is stored: a new
    // core generation rotates the token.
    expect(source).toContain("if (!probe || probe.unauthorized) {");
    expect(source).toContain("if (await refreshLocalToken()) probe = await probeCoreStatus();");
    expect(source).toContain("if (await refreshLocalToken()) void bootSidepanel(true);");
  });
});

describe("r-ui refinement layer", () => {
  const refreshCss = path.join(extensionDir, "ui-refresh.css");

  it("loads the refinement stylesheet after the generated one", () => {
    expect(fs.existsSync(refreshCss)).toBe(true);
    const generated = html.indexOf('href="sidepanel.css"');
    const refresh = html.indexOf('href="ui-refresh.css"');
    expect(generated).toBeGreaterThan(-1);
    expect(refresh).toBeGreaterThan(generated);
  });

  it("keeps every interactive module loaded and token-conformant", () => {
    for (const script of ["sidepanel-select.js", "sidepanel-toast.js"]) {
      expect(html).toContain(`src="${script}"`);
      expect(fs.existsSync(path.join(extensionDir, script)), script).toBe(true);
    }
    const css = fs.readFileSync(refreshCss, "utf8");
    // Existing project tokens are reused; no rogue hardcoded hexes are allowed.
    expect(css).not.toMatch(/#[0-9a-f]{3,8}\s*[;,)]/i);
    expect(css).toContain("--ui-accent-rgb");
    expect(css).toContain(":focus-visible");
    expect(css).toContain(".rui-select-trigger");
    expect(css).toContain(".rui-toast");
  });

  it("replaces the seven native selects with the accessible combobox", () => {
    for (const id of [
      "quick-preset-select",
      "quick-workspace-select",
      "input-preset-select",
      "model-preset",
      "setting-concurrency",
      "model-provider-select",
      "model-catalog-select",
    ]) {
      expect(html, id).toMatch(new RegExp(`<select id="${id}" data-rui-select`));
    }

    const select = read("sidepanel-select.js");
    expect(select).toContain('trigger.setAttribute("role", "combobox")');
    expect(select).toContain('trigger.setAttribute("aria-expanded", "false")');
    expect(select).toContain('list.setAttribute("role", "listbox")');
    expect(select).toContain('"ArrowDown"');
    expect(select).toContain("select.dispatchEvent(new Event(\"change\"");
  });

  it("ships an aria-live toast stack and a keyboard focus trap", () => {
    const toast = read("sidepanel-toast.js");
    expect(toast).toContain('stack.setAttribute("aria-live", "polite")');
    expect(toast).toContain('toast.setAttribute("role", meta.role)');
    expect(toast).toContain('event.key !== "Tab"');
    expect(toast).toContain('overlay.dataset.dismissable === "true"');
  });
});
