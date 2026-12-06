/**
 * teamSettlement.ts — what a finished worker's report means for its board task.
 *
 * A worker that reports "completed" must also close its task; otherwise the
 * board keeps saying `pending` for work that actually landed and the lead has to
 * reconcile two sources. Any other outcome leaves the claim for `leaveTeam` to
 * release, with the reason recorded as a blocker so the next claimant inherits
 * the context instead of rediscovering it.
 */
export interface SettlementTask {
  id: string;
  status: string;
  assignee?: string;
  /** Acceptance criteria; a non-empty list forces a lead review before `done`. */
  acceptance?: string[];
}

export interface SettlementStore {
  getTask(teamId: string, taskId: string): SettlementTask | undefined;
  updateTask(
    teamId: string,
    taskId: string,
    patch: { status?: string; addEvidence?: string[]; addBlockers?: string[] },
    agentId: string,
    opts: { leaseMs: number }
  ): unknown;
  /**
   * Preferred failure path: records the reason, retries under the attempt
   * ceiling, and parks the task for the lead at the ceiling. Optional so older
   * fakes keep working through the `updateTask` fallback.
   */
  recordTaskFailure?(
    teamId: string,
    taskId: string,
    agentId: string,
    input: { reason: string; addEvidence?: string[]; addBlockers?: string[] }
  ): { parked?: boolean; status?: string } | unknown;
}

export type SettlementResult =
  | { ok: true; status: "done" | "review" | "blocked" | "pending" }
  | { ok: false; reason: "no_task" | "not_owner" | "terminal" | "no_report" };

const MAX_EXCERPT = 400;

/** Collapse the report into one evidence-sized line. */
export function settlementExcerpt(report: string | undefined): string {
  return (report ?? "").replace(/\s+/g, " ").trim().slice(0, MAX_EXCERPT);
}

export function settleTeamTask(
  store: SettlementStore,
  teamId: string,
  taskId: string,
  agentId: string,
  report: string | undefined,
  outcome: string | undefined,
  leaseMs: number
): SettlementResult {
  const task = store.getTask(teamId, taskId);
  if (!task) return { ok: false, reason: "no_task" };
  if (task.assignee !== agentId) return { ok: false, reason: "not_owner" };
  if (task.status === "done" || task.status === "cancelled") return { ok: false, reason: "terminal" };

  const excerpt = settlementExcerpt(report);
  if (!excerpt) return { ok: false, reason: "no_report" };

  if (outcome === "completed") {
    // A task with acceptance criteria cannot be closed by the worker that wrote
    // it: it enters `review`, and only the lead may accept it as `done`.
    const requiresReview = (task.acceptance?.length ?? 0) > 0;
    store.updateTask(
      teamId,
      taskId,
      { status: requiresReview ? "review" : "done", addEvidence: [excerpt] },
      agentId,
      { leaseMs }
    );
    return { ok: true, status: requiresReview ? "review" : "done" };
  }

  const failureReason = `${outcome ?? "unverified"}: ${excerpt}`;
  if (typeof store.recordTaskFailure === "function") {
    const failure = store.recordTaskFailure(teamId, taskId, agentId, {
      reason: failureReason,
      addEvidence: [excerpt],
    }) as { status?: string } | undefined;
    return { ok: true, status: failure?.status === "pending" ? "pending" : "blocked" };
  }

  store.updateTask(
    teamId,
    taskId,
    { addBlockers: [failureReason] },
    agentId,
    { leaseMs }
  );
  return { ok: true, status: "blocked" };
}
