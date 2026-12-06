/**
 * teamStoreOps.ts — board operations that sit on top of the core store:
 * attempt accounting, lead liveness, retention, stall detection and the
 * push-inbox query. Kept out of `teamStore.ts` so the store stays focused on
 * the durable row model while these policy-ish operations evolve.
 *
 * One-way dependency: this module imports the store; the store never imports it.
 */

import { appendEvent, closeTeam, getInboxCursor, getTaskRow, getTeamDb, rowToEvent } from "./teamStore.js";
import {
  DEFAULT_CLOSED_TEAM_RETENTION_MS,
  DEFAULT_LEASE_MS,
  DEFAULT_STALE_TEAM_MS,
  type TeamEvent,
  type TeamTaskStatus,
} from "./teamTypes.js";

/**
 * Messages a member has not read yet, oldest first. The inbox pump uses this to
 * push blocker/handoff traffic into a running worker instead of waiting for it
 * to call `team_inbox` itself.
 */
export function listUnreadMessages(teamId: string, agentId: string, max = 5): TeamEvent[] {
  const since = getInboxCursor(teamId, agentId);
  const rows = getTeamDb()
    .prepare("SELECT * FROM team_events WHERE team_id = ? AND seq > ? AND kind = 'message' ORDER BY seq ASC LIMIT ?")
    .all(teamId, since, Math.max(1, max)) as any[];
  return rows
    .map(rowToEvent)
    .filter((event) => {
      const to = String(event.payload?.to ?? "broadcast");
      return to === "broadcast" || to === agentId || to === "all";
    });
}

/** Mark the board's lead as alive; called by every lead-scoped board action. */
export function touchLead(teamId: string, now: number = Date.now()): boolean {
  const res = getTeamDb()
    .prepare("UPDATE teams SET last_lead_seen_at = ?, updated_at = ? WHERE id = ? AND status = 'open'")
    .run(now, now, teamId);
  return Number(res.changes) > 0;
}

/** How many tasks on the board currently hold a claim (any live status). */
export function countActiveClaims(teamId: string): number {
  const row = getTeamDb()
    .prepare(
      "SELECT COUNT(*) AS n FROM team_tasks WHERE team_id = ? AND status IN ('claimed','in_progress','blocked','review')"
    )
    .get(teamId);
  return Number(row?.n ?? 0);
}

export interface TaskFailureInput {
  /** Human-readable reason recorded as `last_error` and appended as a blocker. */
  reason: string;
  addEvidence?: string[];
  addBlockers?: string[];
  now?: number;
}

export interface TaskFailureResult {
  ok: boolean;
  /** True when the attempt ceiling was reached and the task was parked. */
  parked: boolean;
  attempts: number;
  status?: TeamTaskStatus;
  reason?: "not_found" | "not_owner" | "terminal";
}

/**
 * Records a failed run. Under the attempt ceiling the task returns to `pending`
 * so another worker can retry with the blocker as context; at the ceiling it is
 * parked as `blocked` for the lead instead of being retried forever.
 */
export function recordTaskFailure(
  teamId: string,
  taskId: string,
  agentId: string,
  input: TaskFailureInput
): TaskFailureResult {
  const now = input.now ?? Date.now();
  const db = getTeamDb();
  const task = getTaskRow(db, teamId, taskId);
  if (!task) return { ok: false, parked: false, attempts: 0, reason: "not_found" };
  if (task.assignee && task.assignee !== agentId) {
    return { ok: false, parked: false, attempts: task.attempts, reason: "not_owner" };
  }
  if (task.status === "done" || task.status === "cancelled") {
    return { ok: false, parked: false, attempts: task.attempts, reason: "terminal" };
  }
  const parked = task.attempts >= task.maxAttempts;
  const reason = input.reason.trim().slice(0, 500) || "failed";
  const blockers = [
    ...task.blockers,
    ...(input.addBlockers ?? []),
    `${parked ? "attempt limit reached: " : ""}${reason}`,
  ].slice(-20);
  const evidence = [...task.evidence, ...(input.addEvidence ?? [])].slice(-50);
  db.prepare(
    "UPDATE team_tasks SET status = ?, assignee = NULL, claimed_at = NULL, lease_expires_at = NULL, " +
      "blockers = ?, evidence = ?, last_error = ?, revision = revision + 1, updated_at = ? " +
      "WHERE team_id = ? AND id = ?"
  ).run(parked ? "blocked" : "pending", JSON.stringify(blockers), JSON.stringify(evidence), reason, now, teamId, taskId);
  appendEvent(db, teamId, "task.failed", agentId, { taskId, reason, attempts: task.attempts, parked }, now);
  db.prepare(
    "UPDATE team_members SET current_task_id = NULL, status = 'idle' WHERE team_id = ? AND agent_id = ?"
  ).run(teamId, agentId);
  const latest = getTaskRow(db, teamId, taskId);
  return { ok: true, parked, attempts: task.attempts, status: latest?.status };
}

/**
 * Closes boards whose lead has gone silent while no worker is alive. A dead
 * lead otherwise leaves a board `open` forever and future sessions keep
 * resolving it as "the active team".
 */
export function sweepStaleTeams(options: { now?: number; staleMs?: number } = {}): string[] {
  const now = options.now ?? Date.now();
  const staleMs = options.staleMs ?? DEFAULT_STALE_TEAM_MS;
  const db = getTeamDb();
  const teams = db
    .prepare("SELECT id, created_by, last_lead_seen_at, updated_at FROM teams WHERE status = 'open'")
    .all() as any[];
  const closed: string[] = [];
  for (const team of teams) {
    const lastSeen = Number(team.last_lead_seen_at ?? team.updated_at ?? 0);
    if (now - lastSeen < staleMs) continue;
    // The lead's own member row stays 'active' for the life of the board, so it
    // must not count as a live worker when judging whether the board is orphaned.
    const live = db
      .prepare(
        "SELECT COUNT(*) AS n FROM team_members WHERE team_id = ? AND status IN ('active','idle') AND agent_id != ?"
      )
      .get(team.id, String(team.created_by ?? ""));
    if (Number(live?.n ?? 0) > 0) continue;
    if (closeTeam(String(team.id), "system:stale-lead", "aborted", now)) closed.push(String(team.id));
  }
  return closed;
}

/** Deletes closed boards (and their rows) older than the retention window. */
export function pruneClosedTeams(options: { now?: number; retentionMs?: number } = {}): string[] {
  const now = options.now ?? Date.now();
  const retentionMs = options.retentionMs ?? DEFAULT_CLOSED_TEAM_RETENTION_MS;
  const cutoff = now - retentionMs;
  const db = getTeamDb();
  const rows = db
    .prepare("SELECT id FROM teams WHERE status = 'closed' AND updated_at < ?")
    .all(cutoff) as any[];
  const pruned: string[] = [];
  for (const row of rows) {
    const id = String(row.id);
    db.prepare("DELETE FROM team_events WHERE team_id = ?").run(id);
    db.prepare("DELETE FROM team_tasks WHERE team_id = ?").run(id);
    db.prepare("DELETE FROM team_members WHERE team_id = ?").run(id);
    db.prepare("DELETE FROM teams WHERE id = ?").run(id);
    pruned.push(id);
  }
  return pruned;
}

export interface TeamStall {
  taskId: string;
  status: TeamTaskStatus;
  assignee?: string;
  idleMs: number;
}

/**
 * Non-terminal tasks that have not changed for `staleMs`. Used by the board
 * summary so a lead sees a silently stuck worker instead of a green board.
 */
export function detectStalledTasks(teamId: string, options: { now?: number; staleMs?: number } = {}): TeamStall[] {
  const now = options.now ?? Date.now();
  const staleMs = options.staleMs ?? DEFAULT_LEASE_MS;
  const rows = getTeamDb()
    .prepare(
      "SELECT id, status, assignee, updated_at FROM team_tasks WHERE team_id = ? " +
        "AND status NOT IN ('done','cancelled') ORDER BY updated_at ASC"
    )
    .all(teamId) as any[];
  return rows
    .filter((row) => now - Number(row.updated_at) >= staleMs)
    .map((row) => ({
      taskId: String(row.id),
      status: String(row.status) as TeamTaskStatus,
      assignee: row.assignee ? String(row.assignee) : undefined,
      idleMs: now - Number(row.updated_at),
    }));
}
