import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { visionWeightsPath, visionWeightsReady, visionModelCacheDir } from "../src/core/runtime/visionPythonRuntime.js";
import { buildVisionDownloadOffer } from "../src/core/tools/chromeVisionTools.js";
import { CHROME_EXTENSION_SYSTEM_PROMPT } from "../src/core/prompts.js";
import { getSystemPrompt } from "../src/core/config/base.js";

const originalHfHome = process.env.HF_HOME;
const tempRoots: string[] = [];

function tempCache(withWeights: boolean): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vision-cache-"));
  tempRoots.push(dir);
  process.env.HF_HOME = dir;
  if (withWeights) {
    const snapshot = path.join(dir, "hub", "models--racineai--UI-DETR-1", "snapshots", "abc123");
    fs.mkdirSync(snapshot, { recursive: true });
    fs.writeFileSync(path.join(snapshot, "model.pth"), "stub-weights");
  }
  return dir;
}

afterEach(() => {
  if (originalHfHome === undefined) delete process.env.HF_HOME;
  else process.env.HF_HOME = originalHfHome;
  for (const dir of tempRoots.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("vision model download offer", () => {
  it("detects missing versus cached UI-DETR-1 weights in the shared HF cache", () => {
    tempCache(false);
    expect(visionWeightsReady()).toBe(false);
    expect(visionWeightsPath()).toBeNull();

    tempCache(true);
    const weights = visionWeightsPath();
    expect(weights).toBeTruthy();
    expect(weights!.endsWith(path.join("snapshots", "abc123", "model.pth"))).toBe(true);
    expect(visionWeightsReady()).toBe(true);
  });

  it("builds a consent-first offer with size, both entry points and a decline path", () => {
    const offer = buildVisionDownloadOffer("weights missing");
    expect(offer).toContain("VISION_MODEL_OFFER");
    expect(offer).toContain("~510 MB");
    expect(offer).toContain("control_chrome_vision command='setup' download=true");
    expect(offer).toContain("bun scripts/setup-vision-venv.ts --download-model");
    expect(offer).toContain("engine 'dom'");
    expect(offer).toContain("Never download silently");
    expect(offer).toContain("user declines");
  });

  it("teaches the same offer to the Chrome client and to CLI/T-Line", () => {
    for (const prompt of [CHROME_EXTENSION_SYSTEM_PROMPT, getSystemPrompt("single")]) {
      expect(prompt).toContain("VISION_MODEL_OFFER");
      expect(prompt).toContain("~510 MB");
      expect(prompt).toContain("download=true");
      expect(prompt).toContain("DOM/AX");
    }
  });

  it("keeps the cache directory writable and deterministic", () => {
    const dir = tempCache(false);
    expect(visionModelCacheDir()).toBe(path.resolve(dir));
    expect(fs.existsSync(dir)).toBe(true);
  });
});
