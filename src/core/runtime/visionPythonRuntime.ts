/** Bounded, shell-free discovery of a real Python interpreter for Vision.
 * MCP/Tray processes on Windows often do not inherit the interactive shell's
 * PATH. Never treat a Windows Store alias or launcher as the server owner PID.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

// Repo-local operator venv created by scripts/setup-vision-venv.ts. Works from
// both src/core/runtime (dev) and dist/core/runtime (packaged build).
const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

/**
 * Writable Hugging Face cache for the UI-DETR-1 weights. Default
 * ~/.cache/huggingface is not writable in every Windows profile, so Core, the
 * vision daemon and the setup script share one explicit HF_HOME.
 */
export function visionModelCacheDir(): string {
  // Precedence: HF_HOME (operator override) -> SUPERAGENT_VISION_CACHE_DIR
  // (e.g. %LOCALAPPDATA%\superagent-vision\hf-cache) -> repo-local workspace cache.
  const configured = process.env.HF_HOME?.trim() || process.env.SUPERAGENT_VISION_CACHE_DIR?.trim();
  const dir = configured || path.join(PROJECT_ROOT, ".hf-cache");
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch {
    // Read-only profiles surface the real error at download time.
  }
  return dir;
}

/** Absolute path of the cached UI-DETR-1 weights, or null when not downloaded. */
export function visionWeightsPath(): string | null {
  const repoDir = path.join(
    visionModelCacheDir(),
    "hub",
    "models--racineai--UI-DETR-1",
    "snapshots",
  );
  try {
    if (!fs.existsSync(repoDir)) return null;
    for (const snapshot of fs.readdirSync(repoDir)) {
      const candidate = path.join(repoDir, snapshot, "model.pth");
      if (fs.existsSync(candidate)) return candidate;
    }
  } catch {
    // Unreadable cache behaves like a missing model.
  }
  return null;
}

export function visionWeightsReady(): boolean {
  return visionWeightsPath() !== null;
}

export type VisionPython = { executable: string; version: string; source: "configured" | "path" | "windows-install" };
export type VisionPythonCandidate = { command: string; flags: string[]; source: VisionPython["source"] };

const VISION_VENV_PACKAGES = ["torch", "rfdetr", "transformers", "PIL", "numpy"];

/** A half-built venv must never shadow a working interpreter. */
export function isVisionVenvReady(venvRoot: string, platform: NodeJS.Platform = process.platform): boolean {
  const pythonPath = platform === "win32"
    ? path.win32.join(venvRoot, "Scripts", "python.exe")
    : path.join(venvRoot, "bin", "python");
  if (!fs.existsSync(pythonPath)) return false;
  const siteDirs = platform === "win32"
    ? [path.win32.join(venvRoot, "Lib", "site-packages")]
    : [10, 11, 12, 13].map((minor) => path.join(venvRoot, "lib", `python3.${minor}`, "site-packages"));
  return siteDirs.some((siteDir) =>
    fs.existsSync(siteDir) && VISION_VENV_PACKAGES.every((name) => fs.existsSync(path.join(siteDir, name))));
}

export function visionPythonCandidates(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): VisionPythonCandidate[] {
  const configured = env.SUPERAGENT_VISION_PYTHON?.trim();
  // Explicit configuration must never silently fall back to a different
  // interpreter with different site-packages or a different security identity.
  if(configured)return [{command:configured,flags:[],source:"configured"}];
  const result: VisionPythonCandidate[] = [];
  if (isVisionVenvReady(path.join(PROJECT_ROOT, ".superagent-vision-venv"), platform)) {
    result.push({
      command: platform === "win32"
        ? path.win32.join(PROJECT_ROOT, ".superagent-vision-venv", "Scripts", "python.exe")
        : path.join(PROJECT_ROOT, ".superagent-vision-venv", "bin", "python"),
      flags: [],
      source: "path",
    });
  }
  result.push(
    {command:"python",flags:[],source:"path"},
    {command:"python3",flags:[],source:"path"},
    {command:"py",flags:["-3"],source:"path"},
  );
  if(platform==="win32"){
    const roots=[
      env.LOCALAPPDATA && path.win32.join(env.LOCALAPPDATA,"Programs","Python"),
      env.ProgramFiles,
      env.ProgramFiles && path.win32.join(env.ProgramFiles,"Python"),
    ].filter((v):v is string=>typeof v==="string"&&path.win32.isAbsolute(v));
    for(const root of roots){
      for(const name of ["Python313","Python312","Python311","Python310","Python314"]){
        result.push({command:path.win32.join(root,name,"python.exe"),flags:[],source:"windows-install"});
      }
    }
  }
  return result;
}
export function resolveVisionPython(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  run: typeof spawnSync = spawnSync,
): VisionPython | null {
  const script="import json,sys; print(json.dumps({'exe':sys.executable,'version':sys.version.split()[0]}))";
  for(const candidate of visionPythonCandidates(env,platform)){
    try{
      const probe=run(candidate.command,[...candidate.flags,"-c",script],{
        windowsHide:true,timeout:5000,encoding:"utf8",
        stdio:["ignore","pipe","ignore"],env,
      });
      if(probe.error||probe.status!==0||typeof probe.stdout!=="string")continue;
      const lines=probe.stdout.trim().split(/\r?\n/);
      const data=JSON.parse(lines.at(-1)||"{}") as {exe?:unknown;version?:unknown};
      if(typeof data.exe!=="string"||!path.isAbsolute(data.exe)||
         typeof data.version!=="string"||!/^[0-9]+\.[0-9]+(?:\.[0-9]+)?$/.test(data.version))continue;
      // Verify the actual binary. Launch sys.executable itself (not the shim)
      // so PID/kernel owner checks remain meaningful.
      const real=fs.realpathSync.native(data.exe);
      const stat=fs.statSync(real);
      if(!stat.isFile())continue;
      return {executable:data.exe,version:data.version,source:candidate.source};
    }catch{
      // One missing alias or a Store stub must not break other candidates.
    }
  }
  return null;
}
