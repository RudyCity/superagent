/**
 * teamTypes.ts — Shared goal, shared task board, and membership records for the
 * Team Coordination Layer (TCL).
 *
 * TCL is a coordination layer on top of the single-agent runtime: one primary
 * agent (lead) and its ephemeral subagents (workers) share a durable board.
 * It keeps the star topology; it is NOT the retired 3-tier orchestration.
 */

export type TeamStatus = "open" | "paused" | "closed";

export type TeamMemberStatus = "active" | "idle" | "left" | "failed";

export type TeamTaskStatus =
  | "pending"
  | "claimed"
  | "in_progress"
  | "blocked"
  | "review"
  | "done"
  | "cancelled";

export type TeamEventKind =
  | "team.created"
  | "team.closed"
  | "team.paused"
  | "team.resumed"
  | "goal.updated"
  | "task.added"
  | "task.claimed"
  | "task.updated"
  | "task.released"
  | "task.removed"
  | "task.reclaimed"
  | "task.failed"
  | "task.unblocked"
  | "task.verified"
  | "member.joined"
  | "member.left"
  | "message";

export type TeamMessageKind = "note" | "blocker" | "handoff" | "question";

/** The single shared objective. Only the lead may amend it. */
export interface TeamGoal {
  objective: string;
  acceptance: string[];
  nonGoals: string[];
  constraints: string[];
  /** Incremented on every successful amend; writers pass the expected value. */
  revision: number;
  updatedAt: number;
  updatedBy: string;
}

export interface TeamMember {
  agentId: string;
  typeName: string;
  role: string;
  status: TeamMemberStatus;
  currentTaskId?: string;
  /** Highest team event sequence this member has already read. */
  lastSeenSeq: number;
  joinedAt: number;
}

export interface TeamTask {
  id: string;
  teamId: string;
  title: string;
  description: string;
  status: TeamTaskStatus;
  assignee?: string;
  claimedAt?: number;
  /** Lease expiry; an expired claim returns the task to `pending`. */
  leaseExpiresAt?: number;
  /** Task ids that must be `done` before this one may be claimed. */
  dependsOn: string[];
  /** Globs the assignee is allowed to touch. Enforced by the tool executor. */
  fileScope: string[];
  acceptance: string[];
  evidence: string[];
  blockers: string[];
  /** How many times this task has been claimed; incremented on every claim. */
  attempts: number;
  /** Retry ceiling before the task is parked as `blocked` for the lead. */
  maxAttempts: number;
  /** Last failure reason recorded by a settlement or timeout. */
  lastError?: string;
  /** Lead (or a different agent) that accepted a `review` task as `done`. */
  verifiedBy?: string;
  verifiedAt?: number;
  revision: number;
  createdAt: number;
  updatedAt: number;
}

export interface TeamEvent {
  seq: number;
  teamId: string;
  at: number;
  kind: TeamEventKind;
  agentId: string;
  payload: Record<string, unknown>;
}

export interface TeamState {
  id: string;
  /** Owning workspace path; undefined for legacy, profile-wide boards. */
  workspace?: string;
  /**
   * Chat session that created the board; undefined for legacy boards and for
   * boards created over MCP (whose actor is the transport, not a chat).
   * Chat auto-resolution is scoped to it so two terminals on the same
   * workspace but different chats never share an active board by accident.
   */
  sessionId?: string;
  goal: TeamGoal;
  status: TeamStatus;
  createdBy: string;
  createdAt: number;
  updatedAt: number;
  members: TeamMember[];
  tasks: TeamTask[];
}

/** Compact row used by listings; avoids loading every task for a summary. */
export interface TeamSummary {
  id: string;
  objective: string;
  status: TeamStatus;
  /** Owning workspace path; undefined for legacy, profile-wide boards. */
  workspace?: string;
  /** Owning chat session; undefined for legacy/MCP-created boards. */
  sessionId?: string;
  createdAt: number;
  updatedAt: number;
  members: number;
  tasksTotal: number;
  tasksDone: number;
  tasksPending: number;
  tasksClaimed: number;
}

export const TERMINAL_TASK_STATUSES: ReadonlySet<TeamTaskStatus> = new Set([
  "done",
  "cancelled",
]);

export const CLAIMABLE_TASK_STATUSES: ReadonlySet<TeamTaskStatus> = new Set([
  "pending",
  "claimed",
  "in_progress",
  "blocked",
  "review",
]);

export const DEFAULT_LEASE_MS = 10 * 60 * 1000;
export const MAX_LEASE_MS = 60 * 60 * 1000;
export const MAX_MESSAGE_CHARS = 500;
export const MAX_MEMBERS_DEFAULT = 6;
/** Retry ceiling per task before it is parked as `blocked` for the lead. */
export const DEFAULT_MAX_ATTEMPTS = 3;
/** Cap on simultaneously claimed tasks per board (write contention guard). */
export const DEFAULT_MAX_ACTIVE_CLAIMS = 4;
/** A board whose lead has been silent this long and has no live worker is stale. */
export const DEFAULT_STALE_TEAM_MS = 60 * 60 * 1000;
/** Closed boards are pruned after this retention window. */
export const DEFAULT_CLOSED_TEAM_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
