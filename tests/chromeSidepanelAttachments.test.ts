import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";

/**
 * Contract guard for the SidePanel composer: images, text files and the current
 * tab reference must reach `/api/chat` as the multimodal part shape the Core
 * already serializes (`{ type: "text", text }` / `{ type: "image", image, mimeType }`).
 * The legacy `{ type, data }` shape degraded to `text: undefined` in the model
 * message builder, so it must never come back.
 */

const extensionDir = path.join(process.cwd(), "chrome-extension");
const readFile = (file: string) => fs.readFileSync(path.join(extensionDir, file), "utf8");

const html = readFile("sidepanel.html");
const input = readFile("sidepanel-input.js");
const shell = readFile("sidepanel.js");
const browser = readFile("sidepanel-browser.js");

describe("chrome sidepanel chat attachments", () => {
  it("declares the composer attachment controls the input module binds", () => {
    for (const id of ["composer-attachments", "composer-chips", "btn-attach-image", "btn-attach-doc", "btn-attach-tab"]) {
      expect(html).toContain('id="' + id + '"');
    }
    for (const id of ["composer-chips", "btn-attach-image", "btn-attach-doc", "btn-attach-tab"]) {
      expect(input).toContain('"' + id + '"');
    }
    expect(html).toContain('aria-label="Attach image"');
    expect(html).toContain('aria-label="Attach file"');
    expect(html).toContain('aria-label="Reference the current tab"');
  });

  it("resolves the tab reference through the browser module instead of a second tab query", () => {
    expect(browser).toContain("async function browserReadActiveTabReference()");
    expect(browser).toMatch(/readActiveTabReference:\s*browserReadActiveTabReference/);
    expect(input).toContain("window.SidepanelBrowser");
    expect(input).toContain("readActiveTabReference");
    expect(input).not.toContain("chrome.tabs.query");
  });

  it("sends the multimodal part shape the model builder serializes", () => {
    expect(input).toContain('{ type: "image", image: attachment.dataUrl, mimeType: attachment.mimeType }');
    expect(input).toContain('{ type: "text", text: composed }');
    expect(input).toContain('"### Attached image: " + attachment.name');
    expect(input).not.toMatch(/data:\s*data\b/);
    expect(input).toContain("buildMessageParts");
    expect(input).toContain("buildMessageParts: buildMessageParts");
  });

  it("keeps every turn inside the durable payload budget", () => {
    expect(input).toContain("const MAX_ATTACHMENTS = 4;");
    expect(input).toContain("const MAX_TOTAL_IMAGE_BYTES = 12 * 1024 * 1024;");
    expect(input).toContain("const MAX_TEXT_CHARS = 120000;");
    expect(input).toContain("const MAX_TOTAL_TEXT_CHARS = 240000;");
    expect(input).toContain("const IMAGE_MAX_EDGE = 1600;");
    expect(input).toContain("IMAGE_DOWNSCALE_AFTER_BYTES");
  });

  it("accepts text documents only and rejects binary or PDF attachments", () => {
    expect(input).toContain("TEXT_DOCUMENT_EXTENSIONS");
    expect(input).not.toContain(".pdf");
    expect(input).toContain('looks like a binary file and cannot be attached');
    expect(input).toContain('is not a text file; only text-based documents and images can be attached');
  });

  it("clears attachments only after the accepted turn and keeps them on rejection", () => {
    const submit = shell.slice(shell.indexOf("async function submitChat()"), shell.indexOf("async function abortTurn()"));
    expect(submit).toContain("buildMessageParts");
    expect(submit).toContain("body: JSON.stringify({ message, sessionId: state.sessionId, clientMessageId })");
    expect(submit).toContain("clearAttachments");
    expect(submit.indexOf("clearAttachments")).toBeGreaterThan(submit.indexOf("if (!response.ok)"));
  });

  it("references the tab without copying page content and delegates reading to chrome tools", () => {
    expect(input).toContain("### Current tab");
    expect(input).toContain("- Tab id: ");
    expect(input).toContain("Read this tab with the chrome browser-control tools");
    expect(input).toContain("the page itself is not in this message");
    expect(input).toContain("attachmentLabel(attachment);");
  });

  it("supports pasting an image from the clipboard", () => {
    expect(input).toContain('input.addEventListener("paste"');
    expect(input).toContain("clipboardData");
    expect(input).toContain("getAsFile");
  });
});

/**
 * The module is a classic script, so it is loaded into an isolated context with
 * only the panel globals it touches. This proves the turn payload and the
 * document guards by running them, not by matching source text.
 */
describe("chrome sidepanel attachment behavior", () => {
  type ComposerModule = {
    buildMessageParts(): { message: string | Array<Record<string, unknown>>; displayText: string };
    cancelAttachment?: never;
    addTabReference(): Promise<void>;
    createAttachment(file: unknown): Promise<Record<string, any>>;
    clearAttachments(): void;
  };

  function loadComposer(composerText: string): { module: ComposerModule; window: any } {
    const document = {
      getElementById: (id: string) => (id === "chat-input" ? { value: composerText } : null),
      createElement: () => ({
        style: {}, classList: { add() {}, remove() {} }, dataset: {},
        appendChild() {}, setAttribute() {}, addEventListener() {}, click() {}
      }),
      body: { appendChild() {} }
    };
    const window: any = { document };
    const sandbox: any = {
      window,
      document,
      console: { log() {}, warn() {}, error() {}, info() {} },
      setTimeout,
      clearTimeout,
      crypto,
      Image: class {},
      MutationObserver: class {}
    };
    sandbox.window.SA = null;
    sandbox.window.SidepanelBrowser = null;
    const context = vm.createContext(sandbox);
    vm.runInContext(input, context, { filename: "sidepanel-input.js" });
    return { module: window.SidepanelInput as ComposerModule, window };
  }

  it("composes composer text with the tab reference and nothing else", async () => {
    const { module, window } = loadComposer("summarize this page");
    window.SidepanelBrowser = {
      readActiveTabReference: async () => ({ tabId: 42, title: "Example", url: "https://example.com/a" })
    };
    await module.addTabReference();
    const built = module.buildMessageParts();
    expect(typeof built.message).toBe("string");
    const text = String(built.message);
    expect(text.startsWith("summarize this page")).toBe(true);
    expect(text).toContain("### Current tab");
    expect(text).toContain("- Title: Example");
    expect(text).toContain("- URL: https://example.com/a");
    expect(text).toContain("- Tab id: 42");
    expect(text).toContain("Read this tab with the chrome browser-control tools");
    expect(text).not.toContain("<html");
    expect(built.displayText).toContain("[Attached \u00b7 tab: Example]");
  });

  it("returns the plain string when nothing is attached and clears after send", async () => {
    const { module, window } = loadComposer("hello");
    expect(module.buildMessageParts()).toEqual({ message: "hello", displayText: "hello" });
    window.SidepanelBrowser = {
      readActiveTabReference: async () => ({ tabId: 7, title: "Tab", url: "https://example.com/" })
    };
    await module.addTabReference();
    module.clearAttachments();
    expect(module.buildMessageParts()).toEqual({ message: "hello", displayText: "hello" });
  });

  it("accepts a text document and rejects PDF and binary payloads", async () => {
    const { module } = loadComposer("read this");
    const attachment = await module.createAttachment({
      name: "notes.md", size: 12, type: "text/markdown", text: async () => "# Notes\nbody"
    });
    expect(attachment).toMatchObject({
      type: "text", kind: "text", name: "notes.md", mimeType: "text/markdown", text: "# Notes\nbody"
    });
    await expect(module.createAttachment({
      name: "paper.pdf", size: 12, type: "application/pdf", text: async () => "%PDF-1.7"
    })).rejects.toThrow(/not a text file/);
    await expect(module.createAttachment({
      name: "binary.txt", size: 12, type: "text/plain", text: async () => "a\u0000b"
    })).rejects.toThrow(/binary file/);
  });

  it("rejects a tab reference when no tab is available", async () => {
    const { module, window } = loadComposer("hi");
    window.SidepanelBrowser = { readActiveTabReference: async () => null };
    await module.addTabReference();
    expect(module.buildMessageParts()).toEqual({ message: "hi", displayText: "hi" });
  });
});
