import { afterAll, describe, expect, it } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";
import { visionModelCacheDir, visionWeightsReady } from "../src/core/runtime/visionPythonRuntime.js";
import { freeLoopbackPort, resolveVisionTestPython, waitForVisionHealth } from "./visionTestPython.js";

/**
 * Proves the expensive half of idle sleep: a model that was really loaded is
 * released when the daemon goes idle, and the next detection reloads it. This
 * needs the cached ~510 MB UI-DETR-1 weights; without them it skips instead of
 * downloading anything.
 */

const scriptPath = path.join(process.cwd(), "scripts", "vision_server.py");
const python = resolveVisionTestPython();
const weightsReady = visionWeightsReady();
const ONE_PIXEL_PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

const children: ChildProcess[] = [];

afterAll(() => {
  for (const child of children.splice(0)) {
    try { child.kill(); } catch {}
  }
});

async function detect(port: number): Promise<any> {
  const response = await fetch(`http://127.0.0.1:${port}/detect`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ image_base64: ONE_PIXEL_PNG }),
  });
  expect(response.ok).toBe(true);
  return await response.json();
}

async function waitForHealthState(
  port: number,
  matches: (health: any) => boolean,
  timeoutMs: number,
): Promise<any | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 500));
    try {
      const response = await fetch(`http://127.0.0.1:${port}/health`);
      if (!response.ok) continue;
      const health = await response.json();
      if (matches(health)) return health;
    } catch {}
  }
  return null;
}

describe("Vision model unload while idle", () => {
  const runOrSkip = python && weightsReady ? it : it.skip;

  runOrSkip(
    "releases a loaded model when the daemon idles and reloads it on the next detection",
    async () => {
      const port = await freeLoopbackPort();
      const child = spawn(python!, [scriptPath, String(port)], {
        env: {
          ...process.env,
          HF_HOME: visionModelCacheDir(),
          SUPERAGENT_VISION_IDLE_UNLOAD_SECONDS: "3",
          SUPERAGENT_VISION_IDLE_EXIT_SECONDS: "0",
        },
        stdio: "ignore",
        windowsHide: true,
      });
      children.push(child);

      const booted = await waitForVisionHealth(port, 120_000);
      expect(booted).not.toBeNull();
      expect(booted.model_loaded).toBe(false);
      expect(booted.asleep).toBe(false);

      const first = await detect(port);
      expect(first.success).toBe(true);
      expect(Array.isArray(first.elements)).toBe(true);

      const loaded = await waitForHealthState(port, (health) => health.model_loaded === true, 30_000);
      expect(loaded).not.toBeNull();
      expect(loaded.asleep).toBe(false);

      const asleep = await waitForHealthState(port, (health) => health.asleep === true, 90_000);
      expect(asleep).not.toBeNull();
      expect(asleep.model_loaded).toBe(false);
      expect(asleep.status).toBe("healthy");

      const woken = await detect(port);
      expect(woken.success).toBe(true);

      const reloaded = await waitForHealthState(
        port,
        (health) => health.model_loaded === true && health.asleep === false,
        60_000,
      );
      expect(reloaded).not.toBeNull();
    },
    300_000,
  );
});
