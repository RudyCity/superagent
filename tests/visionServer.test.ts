import { describe, it, expect, afterAll } from "vitest";
import { execa } from "execa";
import { execFileSync, execSync } from "child_process";
import fs from "node:fs";
import path from "path";

import { getPackageRootDir } from "../src/core/config.js";
import { resolveVisionPython, visionModelCacheDir, visionWeightsReady } from "../src/core/runtime/visionPythonRuntime.js";

// Check if Python and all required vision dependencies are available synchronously
function hasPythonVisionDependencies(): { available: boolean; cmd: string } {
  const commands = ["python", "py", "python3"];
  // Prefer the operator venv / configured interpreter resolved by Core.
  const resolved = resolveVisionPython();
  if (resolved?.executable && !commands.includes(resolved.executable)) commands.unshift(resolved.executable);
  const venvPython = process.platform === "win32"
    ? path.join(process.cwd(), ".superagent-vision-venv", "Scripts", "python.exe")
    : path.join(process.cwd(), ".superagent-vision-venv", "bin", "python");
  if (fs.existsSync(venvPython) && !commands.includes(venvPython)) commands.push(venvPython);
  for (const cmd of commands) {
    try {
      // 1. Fast sanity check: does the command exist and respond quickly?
      execFileSync(cmd, ["--version"], { stdio: "ignore", timeout: 2000 });
      
      // 2. Heavy check: can it import dependencies? Add strict timeout to prevent hangs.
      execFileSync(cmd, ["-c", "import sys, torch, huggingface_hub, rfdetr, PIL, numpy"], { stdio: "ignore", timeout: 30000 });
      return { available: true, cmd };
    } catch {
      continue;
    }
  }
  return { available: false, cmd: "python" };
}

describe("Python Vision Inference Server daemon", () => {
  let serverProcess: any = null;
  const testPort = 8096;
  const { available, cmd: pythonCmd } = hasPythonVisionDependencies();

  const cleanup = () => {
    if (serverProcess) {
      try {
        if (process.platform === "win32") {
          execSync(`taskkill /F /T /PID ${serverProcess.pid}`, { stdio: "ignore" });
        } else {
          serverProcess.kill();
        }
      } catch {}
      serverProcess = null;
    }
  };

  afterAll(async () => {
    cleanup();
  });

  // Handle unexpected test runner exits (e.g. watch mode interrupts, SIGINT)
  process.on("exit", cleanup);
  process.on("SIGINT", () => { cleanup(); process.exit(130); });
  process.on("SIGTERM", () => { cleanup(); process.exit(143); });

  const runOrSkip = available ? it : it.skip;

  runOrSkip("spawns local Python HTTP server and responds on /health", async () => {
    const scriptPath = path.join(getPackageRootDir(), "scripts", "vision_server.py");
    
    // Spawn the daemon
    serverProcess = execa(pythonCmd, [scriptPath, String(testPort)], {
      env: { ...process.env, HF_HOME: visionModelCacheDir() },
    });
    serverProcess.catch(() => {});
    
    // Wait for server to boot (give it enough time to import torch/transformers)
    let isHealthy = false;
    for (let i = 0; i < 90; i++) {
      await new Promise(r => setTimeout(r, 1000));
      try {
        const res = await fetch(`http://127.0.0.1:${testPort}/health`);
        if (res.ok) {
          const body = await res.json() as any;
          if (body.status === "healthy") {
            isHealthy = true;
            break;
          }
        }
      } catch {}
    }
    
    expect(isHealthy).toBe(true);

    if (!visionWeightsReady()) {
      console.log("VISION_TEST_WEIGHTS_MISSING: /detect assertion skipped (no ~510 MB download in tests)");
      return;
    }
    
    // Test detection endpoint
    const base64Pixel = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
    const res = await fetch(`http://127.0.0.1:${testPort}/detect`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ image_base64: base64Pixel })
    });
    expect(res.ok).toBe(true);
    const detectResult = await res.json() as any;
    expect(detectResult.success).toBe(true);
    expect(Array.isArray(detectResult.elements)).toBe(true);
  }, 120000);
});
