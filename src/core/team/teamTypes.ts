/**
 * teamTypes.ts — Shared goal, shared task board, and membership records for the
 * Team Coordination Layer (TCL).
 *
 * TCL is a coordination layer on top of the single-agent runtime: one primary
 * agent (lead) and its ephemeral subagents (workers) share a durable board.
 * It keeps the star topology; it is NOT the retired 3-tier orchestration.
 */

export type TeamStatus = "open" | "closed";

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
  | "goal.updated"
  | "task.added"
  | "task.claimed"
  | "task.updated"
  | "task.released"
  | "task.removed"
  | "task.reclaimed"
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
  /** Globs the assignee is allowed to touch. */
  fileScope: string[];
  acceptance: string[];
  evidence: string[];
  blockers: string[];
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
