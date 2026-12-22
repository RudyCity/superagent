#!/usr/bin/env bun
/**
 * Operator setup for the optional UI-DETR-1 vision daemon.
 *
 * The DOM/AX perception engine needs nothing (it runs over CDP), but the
 * visual fallback for canvas/WebGL pages needs Python wheels plus the model.
 * This script builds an isolated venv that visionPythonRuntime.ts detects
 * automatically at <repo>/.superagent-vision-venv.
 *
 * Usage:
 *   bun scripts/setup-vision-venv.ts                # wheels only
 *   bun scripts/setup-vision-venv.ts --download-model
 *   bun scripts/setup-vision-venv.ts --check        # verify an existing venv
 */
import { spawnSync } from "node:child_process";
import os from "node:os";
import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dir, "..");
const venvDir = path.join(root, ".superagent-vision-venv");
const isWindows = process.platform === "win32";
const venvPython = isWindows
  ? path.join(venvDir, "Scripts", "python.exe")
  : path.join(venvDir, "bin", "python");
const args = new Set(process.argv.slice(2));

// Optional out-of-repo cache: --cache-dir "C:\Users\me\AppData\Local\superagent-vision\hf-cache"
const cacheArgIndex = process.argv.indexOf("--cache-dir");
if (cacheArgIndex > -1 && process.argv[cacheArgIndex + 1]) {
  process.env.SUPERAGENT_VISION_CACHE_DIR = process.argv[cacheArgIndex + 1];
}

// One shared writable model cache. Core passes the same HF_HOME to the daemon;
// a spawned Python child may be confined to the workspace, so the repo-local
// default is the safest choice unless the operator names another directory.
process.env.HF_HOME = process.env.HF_HOME?.trim()
  || process.env.SUPERAGENT_VISION_CACHE_DIR?.trim()
  || path.join(root, ".hf-cache");
mkdirSync(process.env.HF_HOME, { recursive: true });
console.log(`[vision-setup] model cache: ${process.env.HF_HOME}`);

function run(command: string, commandArgs: string[], label: string): boolean {
  console.log(`\n[vision-setup] ${label}`);
  console.log(`  $ ${command} ${commandArgs.join(" ")}`);
  const result = spawnSync(command, commandArgs, { stdio: "inherit", cwd: root, env: process.env });
  if (result.error || result.status !== 0) {
    console.error(`[vision-setup] FAILED: ${label}`);
    return false;
  }
  return true;
}

function capture(command: string, commandArgs: string[]): { ok: boolean; output: string } {
  const result = spawnSync(command, commandArgs, { cwd: root, encoding: "utf8", env: process.env });
  return { ok: !result.error && result.status === 0, output: String(result.stdout || "").trim() };
}

function probeInterpreter(command: string, flags: string[]): { ok: boolean; version: string; executable: string } {
  const script = "import json,sys;print(json.dumps({'v':list(sys.version_info[:2]),'exe':sys.executable}))";
  const probe = capture(command, [...flags, "-c", script]);
  if (!probe.ok) return { ok: false, version: "", executable: "" };
  try {
    const data = JSON.parse(probe.output.split(/\r?\n/).at(-1) || "{}");
    return { ok: true, version: `${data.v[0]}.${data.v[1]}`, executable: String(data.exe || "") };
  } catch {
    return { ok: false, version: "", executable: "" };
  }
}

function findBaseInterpreter(): { command: string; flags: string[]; version: string } | null {
  const candidates: Array<[string, string[]]> = [];
  if (isWindows) {
    candidates.push(["py", ["-3.11"]], ["py", ["-3.12"]], ["py", ["-3.13"]]);
    for (const name of ["Python311", "Python312", "Python313"]) {
      const base = process.env.LOCALAPPDATA && path.win32.join(process.env.LOCALAPPDATA, "Programs", "Python", name, "python.exe");
      if (base && existsSync(base)) candidates.push([base, []]);
    }
    if (process.env.APPDATA) {
      const uvRoot = path.win32.join(process.env.APPDATA, "uv", "python");
      if (existsSync(uvRoot)) {
        const { readdirSync } = require("node:fs") as typeof import("node:fs");
        for (const entry of readdirSync(uvRoot)) {
          if (!/^cpython-3\.(1[0-3])/.test(entry)) continue;
          const exe = path.win32.join(uvRoot, entry, "python.exe");
          if (existsSync(exe)) candidates.push([exe, []]);
        }
      }
    }
  } else {
    candidates.push(["python3.11", []], ["python3.12", []], ["python3.13", []], ["python3", []]);
  }
  candidates.push(["python", []]);

  for (const [command, flags] of candidates) {
    const probe = probeInterpreter(command, flags);
    if (!probe.ok) continue;
    const [major, minor] = probe.version.split(".").map(Number);
    if (major !== 3 || minor < 10 || minor > 13) {
      console.log(`[vision-setup] skip Python ${probe.version} (${command}): torch wheels target 3.10-3.13`);
      continue;
    }
    return { command, flags, version: probe.version };
  }
  return null;
}

function verifyVenv(): boolean {
  if (!existsSync(venvPython)) {
    console.error(`[vision-setup] venv interpreter missing: ${venvPython}`);
    return false;
  }
  return run(
    venvPython,
    ["-c", "import torch, torchvision.ops, transformers, rfdetr, huggingface_hub, PIL, numpy; print('vision deps OK, torch', torch.__version__, 'torchvision', torchvision.__version__); assert hasattr(torch.ops, 'torchvision')"],
    "verify vision dependencies"
  );
}

if (args.has("--check")) {
  const ok = verifyVenv();
  if (ok) console.log(`\n[vision-setup] ready: ${venvPython}`);
  process.exit(ok ? 0 : 1);
}

if (!existsSync(venvPython)) {
  const base = findBaseInterpreter();
  if (!base) {
    console.error(
      "[vision-setup] no Python 3.10-3.13 found. Install CPython 3.11 (e.g. `py -3.11` or uv) and re-run.\n" +
      "The DOM/AX engine (default) still works without Python."
    );
    process.exit(1);
  }
  console.log(`[vision-setup] base interpreter: Python ${base.version} (${base.command} ${base.flags.join(" ")})`);
  mkdirSync(root, { recursive: true });
  if (!run(base.command, [...base.flags, "-m", "venv", venvDir], "create isolated venv")) process.exit(1);
}

/**
 * Prefer uv when available: it resolves and installs the vision stack in
 * minutes, while pip can stall for a long time on the PyTorch CPU wheel.
 */
function findUv(): string | null {
  const candidates = [
    process.env.UV_EXE,
    process.env.USERPROFILE && path.join(process.env.USERPROFILE, ".local", "bin", isWindows ? "uv.exe" : "uv"),
    "uv",
  ].filter((value): value is string => typeof value === "string" && value.length > 0);
  for (const candidate of candidates) {
    const probe = capture(candidate, ["--version"]);
    if (probe.ok) return candidate;
  }
  return null;
}

function installPackages(packages: string[], extraArgs: string[], label: string): boolean {
  const uv = findUv();
  if (uv) return run(uv, ["pip", "install", "--python", venvPython, ...packages, ...extraArgs], label + " [uv]");
  return run(venvPython, ["-m", "pip", "install", ...packages, ...extraArgs], label + " [pip]");
}

const uv = findUv();
if (!uv && !run(venvPython, ["-m", "pip", "install", "--upgrade", "pip"], "upgrade pip")) process.exit(1);
if (!uv) console.log("[vision-setup] uv not found; falling back to pip (slower)");

const torchArgs = process.platform === "darwin" ? [] : ["--index-url", "https://download.pytorch.org/whl/cpu"];
// torch + torchvision must come from the same index in one transaction:
// torchvision from PyPI is built against a different torch ABI and its C++
// ops (e.g. torchvision::nms used by rfdetr) fail to register.
if (!installPackages(["torch", "torchvision"], torchArgs, "install PyTorch + torchvision (CPU)")) process.exit(1);
if (!installPackages(["transformers", "rfdetr", "huggingface_hub", "pillow", "numpy"], [], "install vision model dependencies")) process.exit(1);

if (args.has("--download-model")) {
  run(
    venvPython,
    ["-c", "from huggingface_hub import hf_hub_download; p=hf_hub_download(repo_id='racineai/UI-DETR-1', filename='model.pth'); print('weights:', p)"],
    "download UI-DETR-1 weights (~535 MB)"
  );
}

const verified = verifyVenv();
console.log(
  verified
    ? `\n[vision-setup] DONE. Core auto-detects the venv at ${venvDir}.\n` +
      "Restart Core, then run: control_chrome_vision command='status'."
    : "\n[vision-setup] venv created but dependency verification failed; inspect the pip output above."
);
process.exit(verified ? 0 : 1);
