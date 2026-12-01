/**
 * teamAssignment.ts — which board task a spawned worker owns.
 *
 * A team worker exists to finish one board task, so the spawn either claims the
 * task the lead named or the first ready one. Aiming at a board with nothing
 * claimable fails loudly instead of starting a worker that has no job and would
 * race another member for one.
 */

export interface TeamAssignmentTask {
  id: string;
  status: string;
  assignee?: string;
}

export interface TeamAssignmentClaim {
  ok: boolean;
  reason?: string;
  assignee?: string;
  blockingDeps?: string[];
  /** Set when `reason` is `scope_conflict`. */
  conflictTaskId?: string;
  conflictPath?: string;
}

/** The slice of the team store this decision needs; the real store satisfies it. */
export interface TeamAssignmentStore {
  listTasks(teamId: string): TeamAssignmentTask[];
  claimTask(teamId: string, taskId: string, agentId: string, leaseMs: number): TeamAssignmentClaim;
}

export type TeamWorkerAssignment =
  | { ok: true; taskId: string; autoClaimed: boolean }
  | { ok: false; message: string };

function claimFailure(requestedTaskId: string, claim: TeamAssignmentClaim): TeamWorkerAssignment {
  const held = claim.assignee ? `, held by ${claim.assignee}` : "";
  return { ok: false, message: `cannot claim task "${requestedTaskId}" for this subagent (${claim.reason ?? "rejected"}${held}).` };
}

/**
 * Claim `requestedTaskId` when the lead named one; otherwise take the oldest
 * pending task that is claimable right now. `listTasks` is ordered by creation,
 * so two workers spawned from one turn split the board deterministically.
 */
export function assignTeamWorkerTask(
  store: TeamAssignmentStore,
  teamId: string,
  agentId: string,
  leaseMs: number,
  requestedTaskId?: string
): TeamWorkerAssignment {
  if (requestedTaskId) {
    const claim = store.claimTask(teamId, requestedTaskId, agentId, leaseMs);
    return claim.ok
      ? { ok: true, taskId: requestedTaskId, autoClaimed: false }
      : claimFailure(requestedTaskId, claim);
  }

  const pending = store.listTasks(teamId).filter((task) => task.status === "pending" && !task.assignee);
  const blocked = new Set<string>();
  const scopeBusy: string[] = [];
  let taken = 0;
  for (const task of pending) {
    const claim = store.claimTask(teamId, task.id, agentId, leaseMs);
    if (claim.ok) return { ok: true, taskId: task.id, autoClaimed: true };
    // Losing a race is not the worker's fault: try the next pending task.
    if (claim.reason === "taken") {
      taken++;
      continue;
    }
    // Another worker is writing those paths right now; try a disjoint task.
    if (claim.reason === "scope_conflict") {
      scopeBusy.push(`${claim.conflictPath ?? "write scope"} held by ${claim.conflictTaskId ?? "an in-progress task"}`);
      continue;
    }
    for (const dep of claim.blockingDeps ?? []) blocked.add(dep);
  }

  if (pending.length === 0) {
    return {
      ok: false,
      message: `team "${teamId}" has no pending task for ${agentId}; add one with team_task action:"add" before spawning a worker.`,
    };
  }
  if (scopeBusy.length > 0 && blocked.size === 0 && taken === 0) {
    return {
      ok: false,
      message: `team "${teamId}" has no ready task for ${agentId}: write scope is busy (${scopeBusy.join("; ")}). Wait for that worker or give this one a disjoint fileScope.`,
    };
  }
  if (blocked.size === 0 && taken > 0) {
    return {
      ok: false,
      message: `team "${teamId}" has no ready task for ${agentId}: every pending task is already claimed by another member.`,
    };
  }
  const blockedNote = blocked.size > 0 ? ` (blocked by ${[...blocked].join(", ")})` : "";
  return {
    ok: false,
    message: `team "${teamId}" has no ready task for ${agentId}${blockedNote}; finish a dependency or add a dependency-free task first.`,
  };
}
