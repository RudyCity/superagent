import { execFileSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { resolveVisionPython } from "../src/core/runtime/visionPythonRuntime.js";

/**
 * Shared plumbing for the daemon tests that need a real interpreter. Import
 * from a `.test.ts` only: probing spawns Python and imports torch/rfdetr.
 */
export function resolveVisionTestPython(): string | null {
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

export async function freeLoopbackPort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as net.AddressInfo).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

export async function waitForVisionHealth(port: number, timeoutMs: number): Promise<any | null> {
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
