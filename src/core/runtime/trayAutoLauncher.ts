/**
 * One-way, best-effort launch of the companion SuperAgent Tray utility.
 *
 * Only long-lived verified hosts call this. Tray never starts/controls an
 * agent/server; the native single-instance plugin owns the one-tray invariant.
 * A missing/old binary must not block CLI/server startup or run a shell.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { getPackageRootDir, getRootConfigDir } from "../config/paths.js";
import {getActiveReleaseBinary} from "./trayReleaseStore.js";

type Environment = NodeJS.ProcessEnv;

export function shouldAutoLaunchTray(
  environment: Environment = process.env,
  platform: NodeJS.Platform = process.platform,
): boolean {
  return platform === "win32" &&
    environment.SUPERAGENT_TRAY_AUTOSTART !== "0" &&
    environment.SUPERAGENT_TRAY_CHILD !== "1" &&
    environment.SUPERAGENT_CORE_WORKER !== "1" &&
    environment.NODE_ENV !== "test" &&
    environment.VITEST !== "true" &&
    !environment.VITEST &&
    !environment.BUN_TEST &&
    // The connected SuperAgent host may set CI=1 even on the user's desktop.
    // Only a specifically identified headless CI runner suppresses GUI launch.
    !environment.GITHUB_ACTIONS &&
    !environment.TF_BUILD;
}

/**
 * The Settings toggle controls *future* CLI/server-triggered launches.
 * Environment SUPERAGENT_TRAY_AUTOSTART=0/1 has higher priority.
 * Only a small, strict local file is read; we never load Core secrets here.
 * Invalid, oversize or symlinked preferences fail closed (manual Tray works).
 */
export function trayPreferencesAllowAutoLaunch(
  configDir: string,
  environment: Environment = process.env,
): boolean {
  if (environment.SUPERAGENT_TRAY_AUTOSTART === "0") return false;
  if (environment.SUPERAGENT_TRAY_AUTOSTART === "1") return true;
  const file = path.join(configDir, "tray-settings.json");
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 4096) return false;
    const value = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
    const keys = [
      "version", "autoLaunchWithSuperagent", "notificationsEnabled",
      "closeToTray", "runtimeScanSeconds", "jobsRefreshSeconds",
      "notificationPollSeconds", "startupPage",
    ];
    if (!value || typeof value !== "object" || Array.isArray(value) ||
      Object.keys(value).sort().join(",") !== keys.sort().join(",") ||
      value.version !== 1 ||
      typeof value.autoLaunchWithSuperagent !== "boolean" ||
      typeof value.notificationsEnabled !== "boolean" ||
      typeof value.closeToTray !== "boolean" ||
      ![10, 20, 30, 60, 120].includes(value.runtimeScanSeconds as number) ||
      ![15, 30, 60, 120].includes(value.jobsRefreshSeconds as number) ||
      ![15, 30, 60, 120].includes(value.notificationPollSeconds as number) ||
      !["jobs", "runtime", "history"].includes(value.startupPage as string)) return false;
    return value.autoLaunchWithSuperagent === true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return true;
    return false;
  }
}

/** Ordered, absolute and predictable candidates. No PATH command lookup. */
export function trayExecutableCandidates(
  projectRoot: string,
  configDir: string,
  explicitPath?: string,
): string[] {
  // A verified immutable release is always preferred to the legacy
  // installed filename and build-tree debug executable.
  let activeRelease:string|null=null;
  try{activeRelease=getActiveReleaseBinary(configDir);}
  catch{return [];} // A corrupted manifest must never launch a fallback.
  const localAppData = process.env.LOCALAPPDATA;
  const programFiles = process.env.PROGRAMFILES || "C:\\Program Files";
  const standardWindowsPaths = process.platform === "win32" ? [
    localAppData ? path.join(localAppData, "SuperAgent", "superagent-tray.exe") : null,
    localAppData ? path.join(localAppData, "Programs", "SuperAgent", "superagent-tray.exe") : null,
    localAppData ? path.join(localAppData, "Programs", "superagent", "superagent-tray.exe") : null,
    path.join(programFiles, "SuperAgent", "superagent-tray.exe"),
    path.join(programFiles, "superagent", "superagent-tray.exe"),
    path.join(path.dirname(projectRoot), "superagent-tray.exe"),
  ].filter((p): p is string => typeof p === "string" && fs.existsSync(p)) : [];
  const candidates = [
    activeRelease,
    explicitPath,
    path.join(configDir, "bin", "superagent-tray.exe"),
    ...standardWindowsPaths,
    path.join(projectRoot, "apps", "superagent-tray", "src-tauri", "target", "release", "superagent-tray.exe"),
    path.join(projectRoot, "apps", "superagent-tray", "src-tauri", "target", "debug", "superagent-tray.exe"),
  ];
  return [...new Set(candidates.filter((candidate): candidate is string => Boolean(candidate))
    .filter(candidate => path.isAbsolute(candidate)))];
}

function hasSafeExecutable(candidate: string): boolean {
  try {
    const stat = fs.lstatSync(candidate);
    return stat.isFile() && !stat.isSymbolicLink();
  } catch { return false; }
}

export type TrayLaunchFailureReason =
  | "unsupported_platform"
  | "autostart_disabled"
  | "preference_disabled"
  | "executable_missing"
  | "spawn_failed";

export interface TrayLaunchOptions {
  /**
   * Explicit operator or agent request (`/tray start`, `control_superagent_tray`).
   * Bypasses the autostart environment gates and the saved preference; the
   * platform check and executable-safety checks still apply.
   */
  manual?: boolean;
  /** Candidate executable override, always validated as a regular file. */
  executablePath?: string;
}

export interface TrayLaunchResult {
  launched: boolean;
  manual: boolean;
  executable?: string;
  pid?: number;
  reason?: TrayLaunchFailureReason;
  detail: string;
}

export interface TrayRuntimeStatus {
  platform: NodeJS.Platform;
  supported: boolean;
  executable: string | null;
  installedReleases: number;
  activeDigest: string | null;
  owner: { pid: number; alive: boolean; executablePath: string } | null;
  autostart: { allowed: boolean; blockedBy: string | null };
}

function readJsonObject<T>(file: string): T | null {
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > 64 * 1024) return null;
    return JSON.parse(fs.readFileSync(file, "utf8")) as T;
  } catch { return null; }
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code !== "ESRCH";
  }
}

export function resolveTrayExecutable(explicitPath?: string): string | null {
  const candidates = trayExecutableCandidates(
    getPackageRootDir(),
    getRootConfigDir(),
    explicitPath ?? process.env.SUPERAGENT_TRAY_EXECUTABLE,
  );
  return candidates.find(hasSafeExecutable) ?? null;
}

/** Why an automatic launch would be skipped, or null when it is allowed. */
export function autostartBlockedBy(configDir = getRootConfigDir()): string | null {
  if (process.platform !== "win32") return "platform";
  if (process.env.SUPERAGENT_TRAY_AUTOSTART === "0") return "SUPERAGENT_TRAY_AUTOSTART=0";
  if (process.env.SUPERAGENT_TRAY_CHILD === "1") return "running inside the Tray";
  if (process.env.SUPERAGENT_CORE_WORKER === "1") return "headless Core worker";
  if (process.env.NODE_ENV === "test" || process.env.VITEST || process.env.BUN_TEST) return "test environment";
  if (process.env.GITHUB_ACTIONS || process.env.TF_BUILD) return "CI runner";
  if (!trayPreferencesAllowAutoLaunch(configDir)) return "tray-settings.json preference";
  return null;
}

export function launchSuperAgentTray(options: TrayLaunchOptions = {}): TrayLaunchResult {
  const manual = options.manual === true;
  if (process.platform !== "win32") {
    return { launched: false, manual, reason: "unsupported_platform", detail: "SuperAgent Tray is a Windows companion app." };
  }
  const blockedBy = manual ? null : autostartBlockedBy();
  if (blockedBy) {
    return {
      launched: false, manual,
      reason: blockedBy === "tray-settings.json preference" ? "preference_disabled" : "autostart_disabled",
      detail: `Automatic tray launch is disabled by ${blockedBy}.`,
    };
  }
  const executable = resolveTrayExecutable(options.executablePath);
  if (!executable) {
    if (process.env.SUPERAGENT_TRAY_DEBUG === "1") {
      console.warn("[SuperAgent Tray] Executable not installed; run bun scripts/install-superagent-tray.ts");
    }
    return {
      launched: false, manual, reason: "executable_missing",
      detail: "No tray executable is installed; run bun scripts/install-superagent-tray.ts.",
    };
  }
  try {
    const child = spawn(executable, ["--background"], {
      cwd: path.dirname(executable),
      detached: true,
      windowsHide: true,
      stdio: "ignore",
      env: { ...process.env, SUPERAGENT_TRAY_CHILD: "1" },
    });
    // Spawn can fail asynchronously after returning a ChildProcess.
    child.on("error", (error) => {
      if (process.env.SUPERAGENT_TRAY_DEBUG === "1") {
        console.warn("[SuperAgent Tray] Launch failed:", error.message);
      }
    });
    child.unref();
    return {
      launched: true, manual, executable, pid: child.pid,
      detail: manual
        ? "Tray launch requested by an explicit operator or agent action."
        : "Tray autostart requested; PID is not verified by the OS.",
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (process.env.SUPERAGENT_TRAY_DEBUG === "1") {
      console.warn("[SuperAgent Tray] Launch failed:", message);
    }
    return { launched: false, manual, reason: "spawn_failed", detail: `Tray launch failed: ${message}` };
  }
}

export function getTrayRuntimeStatus(): TrayRuntimeStatus {
  const configDir = getRootConfigDir();
  const owner = readJsonObject<{ pid?: number; executablePath?: string }>(
    path.join(configDir, "tray-lifecycle-owner.json"),
  );
  const releaseState = readJsonObject<{ activeDigest?: string }>(
    path.join(configDir, "tray-release-state.json"),
  );
  let installedReleases = 0;
  try {
    installedReleases = fs
      .readdirSync(path.join(configDir, "bin", "tray-releases"))
      .filter((name) => name.toLowerCase().endsWith(".exe")).length;
  } catch {}
  const blockedBy = autostartBlockedBy(configDir);
  return {
    platform: process.platform,
    supported: process.platform === "win32",
    executable: resolveTrayExecutable(),
    installedReleases,
    activeDigest: typeof releaseState?.activeDigest === "string" ? releaseState.activeDigest : null,
    owner: owner && typeof owner.pid === "number"
      ? {
          pid: owner.pid,
          alive: isProcessAlive(owner.pid),
          executablePath: typeof owner.executablePath === "string" ? owner.executablePath : "",
        }
      : null,
    autostart: { allowed: blockedBy === null, blockedBy },
  };
}

export function autoLaunchSuperAgentTray(): boolean {
  return launchSuperAgentTray().launched;
}
