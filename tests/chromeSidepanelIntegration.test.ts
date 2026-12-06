import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { CHROME_EXTENSION_SYSTEM_PROMPT } from "../src/core/prompts.js";

const extensionDir = path.join(process.cwd(), "chrome-extension");
const html = fs.readFileSync(path.join(extensionDir, "sidepanel.html"), "utf8");
const scripts = fs.readdirSync(extensionDir).filter((file) => file.endsWith(".js")).sort();
const sources = new Map(scripts.map((file) => [file, fs.readFileSync(path.join(extensionDir, file), "utf8")]));

// ids injected into the target page (not the panel document) are expected to be absent here.
const INJECTED_PAGE_IDS = new Set(["__sa_detr_overlay__"]);

describe("chrome sidepanel integration contract", () => {
  it("binds every referenced DOM id to an element declared in sidepanel.html", () => {
    const declared = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((match) => match[1]));
    const missing: string[] = [];

    for (const [file, source] of sources) {
      const patterns = [
        /getElementById\(\s*"([^"]+)"\s*\)/g,
        /querySelector(?:All)?\(\s*["']#([A-Za-z0-9_-]+)/g
      ];
      for (const pattern of patterns) {
        for (const match of source.matchAll(pattern)) {
          const id = match[1];
          if (declared.has(id) || INJECTED_PAGE_IDS.has(id)) continue;
          missing.push(file + " -> #" + id);
        }
      }
    }

    expect([...new Set(missing)]).toEqual([]);
  });

  it("loads every script the panel declares, in a single shared global scope", () => {
    const declaredScripts = [...html.matchAll(/<script src="([^"]+)"><\/script>/g)].map((match) => match[1]);
    expect(declaredScripts.length).toBeGreaterThan(8);
    for (const script of declaredScripts) {
      expect(fs.existsSync(path.join(extensionDir, script)), script).toBe(true);
    }
    expect(declaredScripts).toContain("sidepanel-context.js");
    expect(declaredScripts).toContain("sidepanel-config.js");
  });

  it("never redeclares a top-level const/let/class across two classic scripts", () => {
    const owners = new Map<string, Set<string>>();
    for (const [file, source] of sources) {
      let depth = 0;
      for (const line of source.split("\n")) {
        const trimmed = line.trim();
        if (depth === 0) {
          const match = trimmed.match(/^(?:const|let|class|var)\s+([A-Za-z_$][\w$]*)/);
          if (match) {
            const name = match[1];
            if (!owners.has(name)) owners.set(name, new Set());
            owners.get(name)!.add(file);
          }
        }
        for (const char of line) {
          if (char === "{") depth += 1;
          else if (char === "}") depth = Math.max(0, depth - 1);
        }
      }
    }
    const collisions = [...owners.entries()]
      .filter(([, files]) => files.size > 1)
      .map(([name, files]) => name + " <- " + [...files].join(", "));
    expect(collisions).toEqual([]);
  });

  it("keeps module transports behind the authenticated shell wrapper", () => {
    const offLimits = ["sidepanel.js", "sidepanel-sse.js"];
    for (const [file, source] of sources) {
      if (offLimits.includes(file)) continue;
      if (!file.startsWith("sidepanel-")) continue;
      if (file === "sidepanel-sse.js") continue;
      // Modules must not bypass the shell wrapper with unauthenticated fetches.
      expect(/(?<![\w.])fetch\s*\(\s*["'`]/.test(source), file + " raw fetch").toBe(false);
      expect(source.includes("http://localhost:7888"), file + " hardcoded core url").toBe(false);
    }
  });

  it("groups each tool batch into one auto-collapsing container per turn segment", () => {
    const ui = sources.get("sidepanel-ui.js") || "";
    const cards = sources.get("sidepanel-toolcards.js") || "";
    const css = fs.readFileSync(path.join(extensionDir, "sidepanel.src.css"), "utf8");

    expect(html).toContain('src="sidepanel-toolcards.js"');
    // Tool cards are appended to the batch container, never to the message body.
    expect(cards).toContain('details.className = "tool-group"');
    expect(cards).toContain('body.className = "tool-group-body"');
    expect(cards).toContain("COLLAPSE_DELAY_MS");
    // Auto-hide after the batch settles, while the summary stays expandable.
    expect(cards).toContain("group.details.open = false");
    expect(cards).toContain("collapseAll");

    // Text after a tool batch starts a new block, preserving chronological order.
    expect(ui).toContain("msg-text-block");
    expect(ui).toContain("ensureTextBlock");
    expect(ui).toContain("createToolGroup");

    expect(css).toContain(".tool-group-summary");
    expect(css).toContain(".tool-group-chevron");
    expect(css).toContain(".msg-text-block + .tool-group");
  });

  it("collapses arguments and result into one tool row with a parameter preview", () => {
    const ui = sources.get("sidepanel-ui.js") || "";
    const cards = sources.get("sidepanel-toolcards.js") || "";
    const css = fs.readFileSync(path.join(extensionDir, "sidepanel.src.css"), "utf8");

    // The row builder owns one <details> per tool call; the shell delegates to it.
    expect(ui).toContain("function summarizeToolArgs(");
    expect(ui).toContain("api.buildRow(");
    expect(ui).toContain("api.applyResult(");
    expect(cards).toContain("function summarizeArgs(");
    expect(cards).toContain('row.className = "tool-row"');
    expect(cards).toContain('summary.className = "tool-row-summary"');
    expect(cards).toContain('paramsEl.className = "tool-params"');
    expect(cards).toContain('body.className = "tool-row-body"');
    expect(cards).toContain('namesEl.className = "tool-group-names"');
    expect(cards).toContain('failEl.className = "tool-group-fail hidden"');
    expect(cards).toContain('buildSection("Arguments"');
    expect(cards).toContain('isError ? "Error output" : "Result"');
    // No separate nested collapsibles for args/result any more.
    expect(ui + cards).not.toContain('details.className = "tool-args"');
    expect(ui + cards).not.toContain('details.className = "tool-result"');

    expect(css).toContain(".tool-row-summary");
    expect(css).toContain(".tool-params");
    expect(css).toContain(".tool-row[open] > .tool-row-summary::before");
    expect(css).toContain(".tool-row-body");
    expect(css).toContain(".tool-dot");
    expect(css).toContain(".tool-group-fail");
    expect(css).toContain(".tool-section-head");
    expect(css).toContain(".tool-section-label");
  });

  it("keeps the Chrome panel narration optional and bounded", () => {
    expect(CHROME_EXTENSION_SYSTEM_PROMPT.trimStart().startsWith("# EXECUTION CONTRACT")).toBe(true);
    expect(CHROME_EXTENSION_SYSTEM_PROMPT).toContain("NARRATION: A short progress line is allowed, not required");
    expect(CHROME_EXTENSION_SYSTEM_PROMPT).toContain("ACT (NARRATE ONLY WHEN USEFUL)");
    expect(CHROME_EXTENSION_SYSTEM_PROMPT).not.toContain("Never open a turn with a bare tool call");
    // The Chrome prompt stays isolated from the retired remote bridge.
    expect(CHROME_EXTENSION_SYSTEM_PROMPT).not.toContain("9223");
    // Whitespace-only stream chunks never leave an empty block above tools.
    const ui = sources.get("sidepanel-ui.js") || "";
    expect(ui).toContain("block.raw.trim() ?");
  });

  it("strengthens the Chrome prompt with browser tool handling rules", () => {
    const prompt = CHROME_EXTENSION_SYSTEM_PROMPT;
    expect(prompt).toContain("# BROWSER_TOOL_HANDLING");
    // Transport choice, first contact and verification discipline.
    expect(prompt).toContain("FIRST_CONTACT");
    expect(prompt).toContain("chrome_extension_status");
    expect(prompt).toContain("get_active_browser_tabs");
    expect(prompt).toContain("TRANSPORT_SELECT");
    expect(prompt).toContain("control_browser_tab");
    expect(prompt).toContain("control_chrome_cdp");
    expect(prompt).toContain("VERIFY_EACH_ACTION");
    expect(prompt).toContain("extract_page_content_markdown");
    expect(prompt).toContain("control_chrome_vision");
    expect(prompt).toContain("LOGS_FIRST");
    expect(prompt).toContain("get_browser_console_logs");
    // Guard rails stay explicit.
    expect(prompt).toContain("CONSENT_AND_URLS");
    expect(prompt).toContain("chrome-devtools://");
    expect(prompt).toContain("EMULATION_RESET");
    expect(prompt).toContain("PREREQUISITE_CHECK");
    expect(prompt).toContain("ui-detr");
    expect(prompt).toContain("engine 'dom'");

    expect(prompt).toContain("8095");
    expect(prompt).toContain("requires the sidepanel bridge online");
    // Still the first block, still isolated from the retired bridge.
    expect(prompt.trimStart().startsWith("# EXECUTION CONTRACT")).toBe(true);
    expect(prompt.match(/# EXECUTION CONTRACT/g)).toHaveLength(1);
    expect(prompt).not.toContain("9223");
  });

  it("documents every Chrome-side browser tool in the tool map", () => {
    const prompt = CHROME_EXTENSION_SYSTEM_PROMPT;
    expect(prompt).toContain("# BROWSER_TOOL_MAP");
    expect(prompt.match(/# BROWSER_TOOL_MAP/g)).toHaveLength(1);

    const browserTools = [
      "chrome_extension_status", "get_active_browser_tabs", "list_chrome_profiles",
      "launch_chrome_profile", "list_running_chrome", "list_chrome_extensions",
      "extract_page_content_markdown", "capture_tab_fullpage_pdf",
      "get_browser_console_logs", "get_browser_network_logs", "screenshot",
      "playwright_screenshot", "simulate_virtual_cursor", "control_browser_tab",
      "control_browser_macro_save", "control_browser_macro_run",
      "set_browser_emulation", "set_network_conditions",
      "manage_browser_cookies_storage", "control_chrome_cdp",
      "control_isolated_cdp", "control_chrome_vision", "run_headless_browser",
      "manage_chrome_bookmarks", "manage_chrome_history",
      "manage_chrome_downloads", "close_chrome_profile"
    ];
    for (const tool of browserTools) expect(prompt, tool).toContain(tool);
  });
});
