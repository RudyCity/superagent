/**
 * Vision model status/download API for the Chrome sidepanel and other clients.
 *
 * The UI-DETR-1 visual fallback is optional and its weights are a one-time
 * ~510 MB download. This module owns the readiness probe and the explicit,
 * user-initiated download (never triggered implicitly by a chat turn).
 */
import { execFile } from "node:child_process";
import fs from "node:fs";
import {
  resolveVisionPython,
  visionModelCacheDir,
  visionWeightsPath,
  visionWeightsReady,
} from "./visionPythonRuntime.js";
import { probeVisionDaemon } from "./visionDaemonWake.js";

export interface VisionModelStatus {
  python: string | null;
  pythonVersion: string | null;
  venvReady: boolean;
  weightsReady: boolean;
  weightsPath: string | null;
  cacheDir: string;
  sizeMb: number;
  downloading: boolean;
  lastError: string | null;
  daemonHealthy: boolean;
  /** The daemon released the model after being idle; the next detection reloads it. */
  daemonAsleep: boolean;
  /** Seconds since the last inference request, as reported by the daemon. */
  idleSeconds: number | null;
  /** Idle window before the model is unloaded (0 = never). */
  idleUnloadSeconds: number | null;
  /** Idle window before an unowned daemon exits (0 = never). */
  idleExitSeconds: number | null;
  daemonManaged: boolean;
  domEngineAvailable: boolean;
}

type DownloadOutcome = { ok: boolean; path?: string; error?: string };

let downloadInFlight: Promise<DownloadOutcome> | null = null;
let lastDownloadError: string | null = null;

function visionPort(): number {
  return Number(process.env.SUPERAGENT_VISION_PORT) || 8095;
}

export function isVisionModelDownloadRunning(): boolean {
  return downloadInFlight !== null;
}

export async function getVisionModelStatus(): Promise<VisionModelStatus> {
  const python = resolveVisionPython();
  const weightsPath = visionWeightsPath();
  let sizeMb = 510;
  if (weightsPath) {
    try {
      sizeMb = Math.max(1, Math.round(fs.statSync(weightsPath).size / (1024 * 1024)));
    } catch {
      sizeMb = 510;
    }
  }
  const daemon = await probeVisionDaemon(visionPort());
  return {
    python: python?.executable ?? null,
    pythonVersion: python?.version ?? null,
    venvReady: Boolean(python && /[\\/]\.superagent-vision-venv[\\/]/.test(python.executable)),
    weightsReady: weightsPath !== null,
    weightsPath,
    cacheDir: visionModelCacheDir(),
    sizeMb,
    downloading: downloadInFlight !== null,
    lastError: lastDownloadError,
    daemonHealthy: daemon.healthy,
    daemonAsleep: daemon.asleep,
    idleSeconds: daemon.idleSeconds,
    idleUnloadSeconds: daemon.idleUnloadSeconds,
    idleExitSeconds: daemon.idleExitSeconds,
    daemonManaged: daemon.managed,
    domEngineAvailable: true,
  };
}

export function startVisionModelDownload(): { started: boolean; alreadyRunning: boolean; reason?: string } {
  if (downloadInFlight) return { started: false, alreadyRunning: true };
  if (visionWeightsReady()) return { started: false, alreadyRunning: false, reason: "already downloaded" };
  const python = resolveVisionPython();
  if (!python) {
    return {
      started: false,
      alreadyRunning: false,
      reason:
        "No Python 3.10-3.13 interpreter found. Run bun scripts/setup-vision-venv.ts " +
        "(or set SUPERAGENT_VISION_PYTHON), then retry.",
    };
  }
  const cacheDir = visionModelCacheDir();
  const code = [
    "from huggingface_hub import hf_hub_download",
    "print('Downloading racineai/UI-DETR-1 model.pth (~510 MB)...')",
    "path = hf_hub_download(repo_id='racineai/UI-DETR-1', filename='model.pth')",
    "print(path)",
  ].join("\n");
  lastDownloadError = null;
  downloadInFlight = new Promise<DownloadOutcome>((resolve) => {
    execFile(
      python.executable,
      ["-c", code],
      { timeout: 15 * 60 * 1000, windowsHide: true, env: { ...process.env, HF_HOME: cacheDir } },
      (error, stdout, stderr) => {
        if (error) {
          lastDownloadError = String(stderr || error.message || error).slice(-1500);
          resolve({ ok: false, error: lastDownloadError });
        } else {
          lastDownloadError = null;
          resolve({ ok: true, path: String(stdout || "").trim().split(/\r?\n/).filter(Boolean).at(-1) });
        }
        downloadInFlight = null;
      }
    );
  });
  return { started: true, alreadyRunning: false };
}

export async function waitForVisionModelDownload(): Promise<DownloadOutcome | null> {
  return downloadInFlight ? await downloadInFlight : null;
}

type SendJSON = (res: any, status: number, data: any) => void;

/**
 * Handles GET /api/browser/vision-model/status and
 * POST /api/browser/vision-model/download. Returns true when the route matched.
 */
export async function handleVisionModelRoute(
  req: any,
  res: any,
  pathname: string,
  sendJSON: SendJSON
): Promise<boolean> {
  if (pathname === "/api/browser/vision-model/status" && req.method === "GET") {
    sendJSON(res, 200, { ok: true, ...(await getVisionModelStatus()) });
    return true;
  }
  if (pathname === "/api/browser/vision-model/download" && req.method === "POST") {
    const outcome = startVisionModelDownload();
    if (outcome.alreadyRunning) {
      sendJSON(res, 202, { ok: true, started: false, alreadyRunning: true, message: "Download already in progress." });
      return true;
    }
    if (!outcome.started) {
      const alreadyHave = outcome.reason === "already downloaded";
      sendJSON(res, alreadyHave ? 200 : 409, {
        ok: alreadyHave,
        started: false,
        reason: outcome.reason,
        ...(alreadyHave ? {} : { hint: "Run bun scripts/setup-vision-venv.ts --download-model" }),
      });
      return true;
    }
    sendJSON(res, 202, { ok: true, started: true, message: "Downloading UI-DETR-1 weights (~510 MB)." });
    return true;
  }
  return false;
}
