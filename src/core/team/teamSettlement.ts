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
}

export type SettlementResult =
  | { ok: true; status: "done" | "blocked" }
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
    // `updateTask` refuses `done` without evidence, so the excerpt is mandatory.
    store.updateTask(teamId, taskId, { status: "done", addEvidence: [excerpt] }, agentId, { leaseMs });
    return { ok: true, status: "done" };
  }

  store.updateTask(
    teamId,
    taskId,
    { addBlockers: [`${outcome ?? "unverified"}: ${excerpt}`] },
    agentId,
    { leaseMs }
  );
  return { ok: true, status: "blocked" };
}
