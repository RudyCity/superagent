/**
 * Safe login-time Core bootstrap. Never replays accepted work or deletes
 * recovery evidence. After verified total runtime loss, stale owner/routing
 * files are archived before a fresh guardian is started.
 */
import fs from "node:fs";
import path from "node:path";
import { getRootConfigDir } from "../config/paths.js";
import { coreCheckpointPath, readCoreCheckpoint } from "./coreSupervisorCheckpoint.js";
import { requestCoreSupervisor, runCoreSupervisor } from "./coreSupervisor.js";
import { coreGuardianFile, runCoreGuardian } from "./coreGuardian.js";
import { auditCoreColdStart } from "./coreColdStartAudit.js";
import { archiveVerifiedColdRuntimeState } from "./coreColdReset.js";
import { autoReconcileColdBootTurns } from "./coreTurnReview.js";
import { findAuthenticatedProfileCores, resolveNativeCoreBinary, startNativeCoreServer } from "./nativeCoreSpawn.js";
import { serverRuntimeLog } from "../utils/runtimeLog.js";

async function launchFreshCore(
  port: number,
  mode: "tline" | "chrome-extension",
): Promise<void> {
  if (shouldUseNativeCoreBoot(Boolean(resolveNativeCoreBinary()))) {
    const child = await startNativeCoreServer(port, mode, { silent: true, detached: true });
    if (!child) {
      throw new Error(`Native Core failed to reach authenticated readiness on port ${port}.`);
    }
    serverRuntimeLog("info", `Core boot: native SuperAgent Core started on port ${port}.`);
    return;
  }
  const result = await runCoreGuardian({ port, clientMode: mode });
  if (result.reason !== "stopped") throw new Error("Core guardian exited: " + result.reason);
}

export function shouldUseNativeCoreBoot(
  hasNativeBinary: boolean,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return hasNativeBinary && env.SUPERAGENT_CORE_SUPERVISED !== "1";
}

export type CoreBootDecision = "already_running" | "fresh_guard" | "recover_survivors" | "cold_reset" | "refuse";
export interface CoreBootSnapshot {
  checkpointPresent: boolean; discoveryPresent: boolean; guardianLeasePresent: boolean;
  verifiedRunningOwner: boolean; checkpointValid: boolean; checkpointModeMatches: boolean;
  coldResetAllowed?: boolean;
}
export function decideCoreBoot(snapshot: CoreBootSnapshot): CoreBootDecision {
  if (snapshot.verifiedRunningOwner) return "already_running";
  if (snapshot.coldResetAllowed) return "cold_reset";
  if (snapshot.guardianLeasePresent) return "refuse";
  if (snapshot.checkpointPresent) {
    if (!snapshot.checkpointValid || !snapshot.checkpointModeMatches) return "refuse";
    return "recover_survivors";
  }
  return snapshot.discoveryPresent ? "refuse" : "fresh_guard";
}
export async function runCoreBoot(options: {
  port: number; clientMode?: "tline" | "chrome-extension";
}): Promise<"already_running" | "started" | "recovered" | "cold_started"> {
  const port = options.port;
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid Core boot port");
  let running = false;
  try {
    const state = await requestCoreSupervisor("status", port, 1600);
    running = state.publicPort === port && state.supervisorPid > 0 && state.active.pid > 0;
  } catch {}
  // A registered Core on another port already serves this profile. Starting a
  // fresh one here would create a second runtime for the same data profile.
  const authenticated = await findAuthenticatedProfileCores(getRootConfigDir(), port);
  if (!running && authenticated.includes(port) && authenticated.length === 1) {
    serverRuntimeLog("info", `Core boot: authenticated Core already active on port ${port}; no takeover or restart.`);
    return "already_running";
  }
  if (!running && authenticated.length > 0) {
    throw new Error(
      `Core is already running for this profile on port ${authenticated.join(", ")}; ` +
      `refusing to start a second Core on port ${port}. Operate the existing Core or set SUPERAGENT_CORE_PORT explicitly.`,
    );
  }
  const home = getRootConfigDir();
  const cpFile = coreCheckpointPath(port);
  const checkpointPresent = fs.existsSync(cpFile);
  let checkpointValid = false, checkpointModeMatches = false;
  let storedMode: "tline" | "chrome-extension" | undefined;
  if (checkpointPresent) try {
    const checkpoint = readCoreCheckpoint(port);
    checkpointValid = true; storedMode = checkpoint.clientMode;
    checkpointModeMatches = !options.clientMode || options.clientMode === storedMode;
  } catch {}
  if (!running) {
    try {
      const cured = await autoReconcileColdBootTurns(port);
      if (cured.resolved.length > 0)
        serverRuntimeLog("info", "Core boot: auto-reconciled " + cured.resolved.length +
          " orphaned chat turn(s) with recovery-evidence backups; no work was replayed.");
      else if (cured.skippedReason)
        serverRuntimeLog("info", "Core boot: auto-reconcile skipped (" + cured.skippedReason + "); ownership not proven dead.");
      for (const failure of cured.failures)
        serverRuntimeLog("warn", "Core boot: auto-reconcile left turn " + failure.turnId + " unresolved: " + failure.error);
    } catch (error) {
      serverRuntimeLog("warn", "Core boot: auto-reconcile unavailable: " + (error as Error).message);
    }
  }
  const cold = running ? null : await auditCoreColdStart(port);
  const snapshot: CoreBootSnapshot = {
    checkpointPresent,
    discoveryPresent: fs.existsSync(path.join(home, "core-supervisor-" + port + ".json")),
    guardianLeasePresent: fs.existsSync(coreGuardianFile(port)),
    verifiedRunningOwner: running, checkpointValid, checkpointModeMatches,
    coldResetAllowed: cold?.assessment.decision === "cold_reset_allowed" &&
      cold.assessment.mayArchiveStaleRuntime === true,
  };
  const decision = decideCoreBoot(snapshot);
  if (decision === "already_running") {
    serverRuntimeLog("info", "Core boot: verified owner already active; no takeover or restart.");
    return "already_running";
  }
  const mode = options.clientMode || storedMode || "tline";
  if (decision === "recover_survivors") {
    await runCoreSupervisor(port, mode, true);
    serverRuntimeLog("info", "Core boot: existing worker(s) verified; checkpoint routing restored.");
    return "recovered";
  }
  if (decision === "cold_reset") {
    const archive = await archiveVerifiedColdRuntimeState(port);
    serverRuntimeLog("info", "Core boot: verified total runtime loss; stale state archived at " + archive.archiveDir +
      ". No previous session or tool effect was replayed.");
    await launchFreshCore(port, mode);
    return "cold_started";
  }
  if (decision === "refuse")
    throw new Error("Core boot refused: runtime evidence requires operator ownership review. No files were reset and no processes were stopped.");
  await launchFreshCore(port, mode);
  return "started";
}
