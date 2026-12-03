import { afterAll, describe, expect, it } from "vitest";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { resolveVisionPython, visionModelCacheDir } from "../src/core/runtime/visionPythonRuntime.js";

const scriptPath = path.join(process.cwd(), "scripts", "vision_server.py");

function resolvesPythonWithVisionDeps(): string | null {
  const candidates: string[] = [];
  const resolved = resolveVisionPython();
  if (resolved?.executable) candidates.push(resolved.executable);
  const venvPython =
    process.platform === "win32"
      ? path.join(process.cwd(), ".superagent-vision-venv", "Scripts", "python.exe")
      : path.join(process.cwd(), ".superagent-vision-venv", "bin", "python");
  if (fs.existsSync(venvPython)) candidates.push(venvPython);
  candidates.push("python", "py", "python3");
  for (const candidate of candidates) {
    try {
      execFileSync(candidate, ["-c", "import torch, rfdetr, transformers, numpy, PIL"], {
        stdio: "ignore",
        timeout: 120_000,
      });
      return candidate;
    } catch {
      continue;
    }
  }
  return null;
}

function decideIdleActions(python: string, cases: unknown[][]): string[] {
  const code = [
    "import json, runpy, sys",
    "ns = runpy.run_path(sys.argv[1])",
    "f = ns['decide_idle_action']",
    "print(json.dumps([f(*case) for case in json.loads(sys.argv[2])]))",
  ].join("\n");
  const stdout = execFileSync(python, ["-c", code, scriptPath, JSON.stringify(cases)], {
    encoding: "utf8",
    timeout: 180_000,
  });
  const lastLine = stdout.trim().split(/\r?\n/).filter(Boolean).at(-1) ?? "[]";
  return JSON.parse(lastLine) as string[];
}

async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as net.AddressInfo).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

async function waitForHealth(port: number, timeoutMs: number): Promise<any | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 400));
    try {
      const response = await fetch(`http://127.0.0.1:${port}/health`);
      if (response.ok) return await response.json();
    } catch {}
  }
  return null;
}

const python = resolvesPythonWithVisionDeps();
const children: ReturnType<typeof spawn>[] = [];

afterAll(() => {
  for (const child of children.splice(0)) {
    try { child.kill(); } catch {}
  }
});

describe("Vision idle sleep", () => {
  const runOrSkip = python ? it : it.skip;

  runOrSkip(
    "decides unload/exit from inactivity, model state, ownership and in-flight work",
    () => {
      const cases: unknown[][] = [
        [10, 300, 1800, true, false, 0],
        [400, 300, 1800, true, false, 0],
        [2000, 300, 1800, true, false, 0],
        [2000, 300, 1800, true, true, 0],
        [2000, 300, 1800, false, false, 0],
        [2000, 300, 1800, true, false, 1],
        [2000, 0, 1800, true, false, 0],
        [2000, 300, 0, true, false, 0],
        [0, 0, 0, true, false, 0],
      ];

      expect(decideIdleActions(python!, cases)).toEqual([
        "none",
        "unload",
        "exit",
        "unload",
        "exit",
        "none",
        "exit",
        "unload",
        "none",
      ]);
    },
    180_000,
  );

  runOrSkip(
    "unloads the idle daemon by exiting, and reports the policy on /health",
    async () => {
      const port = await freePort();
      const child = spawn(python!, [scriptPath, String(port)], {
        env: {
          ...process.env,
          HF_HOME: visionModelCacheDir(),
          SUPERAGENT_VISION_IDLE_UNLOAD_SECONDS: "0",
          SUPERAGENT_VISION_IDLE_EXIT_SECONDS: "8",
        },
        stdio: "ignore",
        windowsHide: true,
      });
      children.push(child);

      const health = await waitForHealth(port, 90_000);
      expect(health).not.toBeNull();
      expect(health).toMatchObject({
        status: "healthy",
        idle_unload_seconds: 0,
        idle_exit_seconds: 8,
        asleep: false,
      });
      expect(typeof health.idle_seconds).toBe("number");

      const exited = await new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => resolve(false), 30_000);
        child.once("exit", () => {
          clearTimeout(timer);
          resolve(true);
        });
      });
      expect(exited).toBe(true);
      await expect(fetch(`http://127.0.0.1:${port}/health`)).rejects.toThrow();
    },
    180_000,
  );
});
