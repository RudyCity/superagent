/**
 * On-demand wake for the local UI-DETR-1 Vision daemon.
 *
 * The daemon sleeps when it is unused (`scripts/vision_server.py`): it drops
 * the model after an idle window and, when it is not owned by the managed
 * Vision lifecycle, exits so the Python/Torch footprint returns to the OS.
 * Every caller that needs inference therefore has to be able to start it
 * again. A daemon with an owner record belongs to the service-manager
 * lifecycle: this module never spawns a second one behind that record.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { getPackageRootDir } from "../config/paths.js";
import { resolveVisionPython, visionModelCacheDir } from "./visionPythonRuntime.js";

export interface VisionDaemonStatus {
  /** The port answered /health with a live (non-stopping) daemon. */
  healthy: boolean;
  /** The port answered /health at all, including a finishing idle shutdown. */
  reachable: boolean;
  /** The daemon released the model and will reload it on the next request. */
  asleep: boolean;
  modelLoaded: boolean;
  idleSeconds: number | null;
  idleUnloadSeconds: number | null;
  idleExitSeconds: number | null;
  managed: boolean;
}

export const VISION_AUTOSTART_DISABLED_MSG =
  "UI-DETR-1 Vision autostart is disabled (SUPERAGENT_VISION_AUTOSTART=0). " +
  "Start it manually with: python scripts/vision_server.py 8095";

export function visionManagedStoppedMsg(port: number): string {
  return (
    `UI-DETR-1 Vision port ${port} has a managed owner record but no verified daemon. ` +
    "The service-manager lifecycle owns it; start or stop it through the managed Vision " +
    "service instead of spawning an unowned daemon."
  );
}

export function visionWakeTimeoutMsg(port: number, timeoutMs: number): string {
  return `UI-DETR-1 Vision service started but did not become ready on port ${port} within ${timeoutMs}ms.`;
}

export function configuredVisionPort(): number {
  return Number(process.env.SUPERAGENT_VISION_PORT) || 8095;
}

export function visionAutostartDisabled(): boolean {
  const raw = (process.env.SUPERAGENT_VISION_AUTOSTART ?? "").trim().toLowerCase();
  return raw === "0" || raw === "false" || raw === "off";
}

/**
 * Whether the Core should spawn the Vision daemon at boot instead of waiting
 * for the first vision request.
 *
 * Default is lazy: the Python/Torch daemon costs several hundred MB resident,
 * and every consumer (`/api/browser/detect-ui`, browser macros, chrome vision
 * tools, toCode analysis) already calls `ensureVisionDaemon()` first. Set
 * `SUPERAGENT_VISION_EAGER=1` to restore the historical boot-time spawn.
 */
export function shouldEagerStartVisionProcess(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = (env.SUPERAGENT_VISION_EAGER ?? "").trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "on";
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const EMPTY_STATUS: VisionDaemonStatus = {
  healthy: false,
  reachable: false,
  asleep: false,
  modelLoaded: false,
  idleSeconds: null,
  idleUnloadSeconds: null,
  idleExitSeconds: null,
  managed: false,
};

function finiteOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export async function probeVisionDaemon(
  port = configuredVisionPort(),
  timeoutMs = 1500,
): Promise<VisionDaemonStatus> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (status: VisionDaemonStatus) => {
      if (settled) return;
      settled = true;
      resolve(status);
    };
    const request = http.get(
      { host: "127.0.0.1", port, path: "/health", timeout: timeoutMs },
      (response) => {
        let body = "";
        response.on("data", (chunk) => (body += chunk));
        response.on("end", () => {
          let parsed: any = null;
          try {
            parsed = JSON.parse(body);
          } catch {
            parsed = null;
          }
          if (response.statusCode !== 200 || !parsed || typeof parsed !== "object") {
            finish({ ...EMPTY_STATUS, reachable: true });
            return;
          }
          finish({
            healthy: parsed.status === "healthy",
            reachable: true,
            asleep: parsed.asleep === true,
            modelLoaded: parsed.model_loaded === true,
            idleSeconds: finiteOrNull(parsed.idle_seconds),
            idleUnloadSeconds: finiteOrNull(parsed.idle_unload_seconds),
            idleExitSeconds: finiteOrNull(parsed.idle_exit_seconds),
            managed: parsed.managed === true,
          });
        });
      },
    );
    request.on("timeout", () => {
      request.destroy();
      finish(EMPTY_STATUS);
    });
    request.on("error", () => finish(EMPTY_STATUS));
  });
}

async function hasOwnerRecord(port: number): Promise<boolean> {
  try {
    const { visionOwnerFile } = await import("./managedVisionControl.js");
    return fs.existsSync(visionOwnerFile(port));
  } catch {
    return false;
  }
}

const starting = new Map<number, Promise<void>>();

export interface EnsureVisionDaemonOptions {
  port?: number;
  timeoutMs?: number;
  probe?: (port: number) => Promise<VisionDaemonStatus>;
}

/**
 * Wake the Vision daemon if it is absent. Resolves when the port is healthy;
 * coalesces concurrent callers onto one spawn, and fails closed on a managed
 * owner record, a disabled autostart, or a missing interpreter/script.
 */
export async function ensureVisionDaemon(options: EnsureVisionDaemonOptions = {}): Promise<void> {
  const port = options.port ?? configuredVisionPort();
  const probe = options.probe ?? ((target: number) => probeVisionDaemon(target));

  const first = await probe(port);
  if (first.healthy) return;
  if (first.reachable) {
    // An idle shutdown is in progress: let it release the port before spawning.
    const drainDeadline = Date.now() + 10_000;
    while (Date.now() < drainDeadline) {
      await delay(250);
      const status = await probe(port);
      if (status.healthy) return;
      if (!status.reachable) break;
    }
  }

  const inFlight = starting.get(port);
  if (inFlight) {
    await inFlight;
    if ((await probe(port)).healthy) return;
    throw new Error(visionWakeTimeoutMsg(port, options.timeoutMs ?? 60_000));
  }

  const start = (async () => {
    if (await hasOwnerRecord(port)) throw new Error(visionManagedStoppedMsg(port));
    if (visionAutostartDisabled()) throw new Error(VISION_AUTOSTART_DISABLED_MSG);

    const python = resolveVisionPython()?.executable ?? null;
    if (!python) {
      throw new Error(
        "Vision Python unavailable to MCP: configure SUPERAGENT_VISION_PYTHON with an " +
          "absolute executable path or install Python for the service account.",
      );
    }
    const root = getPackageRootDir();
    const script = path.join(root, "scripts", "vision_server.py");
    if (!fs.existsSync(script)) {
      throw new Error("Vision server script not found (scripts/vision_server.py).");
    }

    const child = spawn(python, [script, String(port)], {
      detached: true,
      stdio: "ignore",
      cwd: root,
      windowsHide: true,
      env: { ...process.env, HF_HOME: visionModelCacheDir() },
    });
    child.unref();

    const timeoutMs = options.timeoutMs ?? 60_000;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await delay(1000);
      if ((await probe(port)).healthy) return;
    }
    throw new Error(visionWakeTimeoutMsg(port, timeoutMs));
  })();

  starting.set(port, start);
  try {
    await start;
  } finally {
    starting.delete(port);
  }
}
