import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";

/**
 * The Core prepends model-only blocks (compaction and context restoration
 * notices) to the transcript. The panel must never draw them as
 * chat turns when it replays saved history, otherwise a reopened chat opens on
 * injected bookkeeping instead of the conversation.
 */

const extensionDir = path.join(process.cwd(), "chrome-extension");
const read = (name: string) => fs.readFileSync(path.join(extensionDir, name), "utf8");

interface NoiseModule {
  isInjectedContextText: (text: unknown) => boolean;
}

function loadNoiseModule(): NoiseModule {
  const sandbox: { SidepanelNoise?: NoiseModule } = {};
  new Function("window", read("sidepanel-noise.js"))(sandbox);
  if (!sandbox.SidepanelNoise) throw new Error("sidepanel-noise.js did not expose window.SidepanelNoise");
  return sandbox.SidepanelNoise;
}

describe("sidepanel injected-context guard", () => {
  const noise = loadNoiseModule();

  it("drops a raw relevant-memories payload and the other injected headers", () => {
    expect(noise.isInjectedContextText("<relevant-memories>\n- memory\n</relevant-memories>")).toBe(true);
    expect(noise.isInjectedContextText("[Context Restoration] previous session summary")).toBe(true);
    expect(noise.isInjectedContextText("[Emergency Summary] truncated transcript")).toBe(true);
    expect(noise.isInjectedContextText("[TencentDB memory] legacy block")).toBe(true);
  });

  it("keeps real user and system turns", () => {
    for (const text of [
      "current tab?",
      "cek current tab",
      "System: tool approved",
      "Why does the injected-context filter exist?",
      "Retrieval notes belong to the model, not the transcript.",
    ]) {
      expect(noise.isInjectedContextText(text), text).toBe(false);
    }
  });

  it("is defensive about non-string and blank payloads", () => {
    expect(noise.isInjectedContextText(null)).toBe(false);
    expect(noise.isInjectedContextText(undefined)).toBe(false);
    expect(noise.isInjectedContextText({ text: "System context" })).toBe(false);
    expect(noise.isInjectedContextText(["System context"])).toBe(false);
    expect(noise.isInjectedContextText("   \n\t  ")).toBe(false);
  });
});

describe("sidepanel replay paths use the guard", () => {
  it("loads the guard before the renderers that depend on it", () => {
    const html = read("sidepanel.html");
    const guard = html.indexOf('src="sidepanel-noise.js"');
    expect(guard).toBeGreaterThan(-1);
    expect(guard).toBeLessThan(html.indexOf('src="sidepanel-ui.js"'));
    expect(guard).toBeLessThan(html.indexOf('src="sidepanel-history.js"'));
  });

  it("filters both the UI replay and the fallback replay", () => {
    const ui = read("sidepanel-ui.js");
    const skippedInReplay = ui.match(/!isInjectedContextText\(text\)/g) || [];
    expect(skippedInReplay).toHaveLength(2);

    const history = read("sidepanel-history.js");
    expect(history).toContain("isInjectedContextText(text)) continue;");
    expect(history).toContain("window.SidepanelNoise");
  });
});
