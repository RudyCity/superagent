/**
 * subagentCancel.ts — human cancellation of running workers.
 *
 * Cancelling must not depend on the worker's own promise chain settling: the
 * report path runs a microtask later, or never when the process dies. The board
 * claim and the member row are therefore released synchronously here, and the
 * worker is marked `terminated` so a late report cannot pass as a completed
 * result or re-join the board.
 */
import { leaveTeam } from "../team/teamStore.js";
import { stopTeamHeartbeat } from "../team/teamHeartbeat.js";
import { persistSubagentTranscript } from "../../utils/subagentTranscriptFile.js";
import { notifySubagentsChanged, subagentInstances } from "./state.js";
import type { SubagentInstance } from "./types.js";

/** Statuses that still own work a human can cancel. */
const CANCELLABLE: ReadonlyArray<SubagentInstance["status"]> = ["running", "waiting"];

/**
 * Cancel one worker. Returns false when it is unknown or already cancelled, so
 * pressing Esc twice cannot leave a second `member.left` event on the board.
 */
export function cancelSubagent(id: string, reason: string, now: number = Date.now()): boolean {
  const inst = subagentInstances.get(id);
  if (!inst || inst.cancelledAt) return false;

  inst.cancelledAt = now;
  // Stop the lease beat first: the board release below is the last word on the
  // claim, and a tick that lands after it must not resurrect a dead worker's lease.
  stopTeamHeartbeat(id);
  try {
    inst.agent?.abort?.();
  } catch {
    /* abort is best-effort: the board release below is the part that matters */
  }
  try {
    inst.agent?.saveHistorySync?.();
  } catch {
    /* history is already saved by the abort path when it gets there */
  }

  // Release the board first, while the agent still carries its team identity.
  const teamId = inst.agent?.teamId as string | undefined;
  const agentId = (inst.agent?.agentId as string | undefined) ?? inst.id;
  if (teamId) {
    try {
      leaveTeam(teamId, agentId, now);
    } catch {
      /* a missing or locked board must not keep the worker alive */
    }
  }

  inst.status = "terminated";
  inst.result = `[Cancelled by user (${reason})]`;
  inst.completedAt = now;
  try {
    persistSubagentTranscript(inst);
  } catch {
    /* transcript persistence is best-effort */
  }
  inst.agent = undefined;
  subagentInstances.delete(id);
  notifySubagentsChanged();
  return true;
}

/** Cancel every worker that can still be cancelled; returns how many were. */
export function cancelAllSubagents(
  reason: string,
  statuses: ReadonlyArray<SubagentInstance["status"]> = CANCELLABLE
): number {
  let cancelled = 0;
  for (const inst of [...subagentInstances.values()]) {
    if (!statuses.includes(inst.status)) continue;
    if (cancelSubagent(inst.id, reason)) cancelled++;
  }
  return cancelled;
}
