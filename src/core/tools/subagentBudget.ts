/**
 * Subagent execution-budget messaging.
 *
 * Subagents are aborted hard when their wait budget expires. Before this module
 * existed the parent only received `Subagent timed out after Nms`, so every
 * finding produced during the run was lost and the parent could not tell whether
 * the worker had finished or had never started. These pure helpers make the
 * deadline visible to the worker (nudge) and salvage its partial report for the
 * parent (timeout message).
 */

/** Fraction of the budget after which the worker is told to wrap up. */
export const SUBAGENT_DEADLINE_NUDGE_RATIO = 0.75;

/** Upper bound for the partial report echoed back to the parent. */
export const SUBAGENT_PARTIAL_REPORT_LIMIT = 4_000;

export interface DeadlineNudgeInput {
  typeName: string;
  role: string;
  budgetMs: number;
  usedRatio?: number;
}

/**
 * Message injected into a running subagent's history once it has consumed most
 * of its budget. It must be actionable and explicit: stop exploring, report.
 */
export function buildDeadlineNudge(input: DeadlineNudgeInput): string {
  const ratio = Number.isFinite(input.usedRatio) ? Math.min(0.99, Math.max(0.01, input.usedRatio as number)) : SUBAGENT_DEADLINE_NUDGE_RATIO;
  const usedPercent = Math.round(ratio * 100);
  return (
    `[SUBAGENT_DEADLINE] ${usedPercent}% of the ${Math.trunc(input.budgetMs)}ms budget for "${input.typeName}" ` +
    `(Role: ${input.role}) is already spent. STOP exploring now. Emit the final SUBAGENT TASK REPORT with the ` +
    `verified findings you already have, list unread areas as Gaps, and do not re-read any range you already read. ` +
    `A partial verified report is required; timing out with no report is a task failure.`
  );
}

export interface SubagentTimeoutMessageInput {
  typeName: string;
  role: string;
  subagentId: string;
  budgetMs: number;
  /** Report salvaged from the child history before/after the abort. */
  partialReport?: string;
  /** Budget suggested for the retry; computed by the caller (already clamped). */
  retryTimeoutMs?: number;
}

/** Clips the salvaged report so a huge transcript cannot flood the parent turn. */
export function clipPartialReport(report: string | undefined, limit = SUBAGENT_PARTIAL_REPORT_LIMIT): string {
  const text = (report ?? "").trim();
  if (!text) return "";
  return text.length > limit ? `${text.slice(0, limit)}\n...[partial report truncated]` : text;
}

/**
 * Replaces the bare timeout error with a failure that preserves the worker's
 * partial evidence and states the concrete recovery step.
 */
export function buildSubagentTimeoutMessage(input: SubagentTimeoutMessageInput): string {
  const partial = clipPartialReport(input.partialReport);
  const retryHint = input.retryTimeoutMs !== undefined
    ? `timeoutMs ${Math.trunc(input.retryTimeoutMs)}`
    : "a larger timeoutMs";
  const lines = [
    `Subagent "${input.typeName}" (Role: ${input.role}, ID: ${input.subagentId}) timed out after ${Math.trunc(input.budgetMs)}ms ` +
      `(hard wait budget exhausted; the worker was aborted mid-step).`,
  ];
  if (partial) {
    lines.push("Partial findings captured before abort (UNVERIFIED):");
    lines.push(partial);
  } else {
    lines.push("Partial findings: none — the worker never produced a report before the abort.");
  }
  lines.push(
    `Next: re-invoke "${input.typeName}" with ${retryHint} or a narrower fileScope; require ` +
      `read({ filePaths: [{ path, offset, limit }] }) per file and a written finding after each read.`
  );
  return lines.join("\n");
}

// ─── Progress watchdog ──────────────────────────────────────────────────────
// A wall-clock deadline is the wrong tool for long work: a productive worker can
// run for hours, while a stuck one produces nothing. These thresholds judge
// progress instead — no text, reasoning or tool boundary for a long time means
// the worker is stalled, and the parent is aborted with its partial report.

/** No activity for this long prompts the worker to wrap up. */
export const SUBAGENT_STALL_WARN_MS = 10 * 60 * 1000;
/** No activity for this long aborts the worker with its partial report. */
export const SUBAGENT_STALL_ABORT_MS = 20 * 60 * 1000;
/** A single in-flight tool call gets this long before it counts as stalled. */
export const SUBAGENT_STALL_TOOL_GRACE_MS = 45 * 60 * 1000;
/** How often the watchdog samples activity. */
export const SUBAGENT_STALL_POLL_MS = 30 * 1000;

export interface SubagentStallInput {
  now?: number;
  lastActivityAt: number;
  /** Timestamp when the currently running tool call started, if any. */
  pendingToolStartedAt?: number;
  warnMs?: number;
  abortMs?: number;
  toolGraceMs?: number;
}

export interface SubagentStallVerdict {
  state: "ok" | "warn" | "abort";
  idleMs: number;
  toolBusyMs?: number;
  reason: string;
}

/**
 * Judges one watchdog tick. A running tool is legitimate work (a build can take
 * minutes), so it is only stalled past the tool grace; otherwise a quiet worker
 * is judged on time since the last text/reasoning/tool boundary.
 */
export function evaluateSubagentStall(input: SubagentStallInput): SubagentStallVerdict {
  const now = input.now ?? Date.now();
  const warnMs = input.warnMs ?? SUBAGENT_STALL_WARN_MS;
  const abortMs = input.abortMs ?? SUBAGENT_STALL_ABORT_MS;
  const toolGraceMs = input.toolGraceMs ?? SUBAGENT_STALL_TOOL_GRACE_MS;
  const idleMs = Math.max(0, now - input.lastActivityAt);
  const toolBusyMs = input.pendingToolStartedAt !== undefined
    ? Math.max(0, now - input.pendingToolStartedAt)
    : undefined;

  if (toolBusyMs !== undefined) {
    if (toolBusyMs >= toolGraceMs) {
      return {
        state: "abort",
        idleMs,
        toolBusyMs,
        reason: `a single tool call has been in flight for ${Math.round(toolBusyMs / 60_000)} minutes`,
      };
    }
    return { state: "ok", idleMs, toolBusyMs, reason: "tool call in flight" };
  }
  if (idleMs >= abortMs) {
    return {
      state: "abort",
      idleMs,
      reason: `no agent activity for ${Math.round(idleMs / 60_000)} minutes`,
    };
  }
  if (idleMs >= warnMs) {
    return {
      state: "warn",
      idleMs,
      reason: `no agent activity for ${Math.round(idleMs / 60_000)} minutes`,
    };
  }
  return { state: "ok", idleMs, reason: "active" };
}

export interface StallNudgeInput {
  typeName: string;
  role: string;
  idleMs: number;
}

/** Injected once when the watchdog first sees a quiet worker. */
export function buildStallNudge(input: StallNudgeInput): string {
  return (
    `[SUBAGENT_STALL] No progress for ${Math.round(input.idleMs / 60_000)} minutes for "${input.typeName}" ` +
    `(Role: ${input.role}). Stop any unproductive exploration: report the verified findings you have, list ` +
    `unread areas as Gaps, and state the blocker. The watchdog aborts stalled workers and keeps their partial report.`
  );
}

export interface SubagentStallMessageInput {
  typeName: string;
  role: string;
  subagentId: string;
  idleMs: number;
  partialReport?: string;
  /** Budget/context hint for the retry, already computed by the caller. */
  retryHint?: string;
}

/** Failure message for a worker the watchdog aborted, keeping its report. */
export function buildSubagentStallMessage(input: SubagentStallMessageInput): string {
  const partial = clipPartialReport(input.partialReport);
  const lines = [
    `Subagent "${input.typeName}" (Role: ${input.role}, ID: ${input.subagentId}) was stopped by the progress ` +
      `watchdog after ${Math.round(input.idleMs / 60_000)} minutes without activity.`,
  ];
  if (partial) {
    lines.push("Partial findings captured before abort (UNVERIFIED):");
    lines.push(partial);
  } else {
    lines.push("Partial findings: none — the worker produced no report before the abort.");
  }
  lines.push(
    `Next: ${input.retryHint ?? `re-invoke "${input.typeName}"`} with a narrower scope or a smaller task; require a ` +
      `${"written finding after every read and a status line in the final report."}`
  );
  return lines.join("\n");
}

// ─── Concurrency and context handoff ────────────────────────────────────────

/** Hard ceiling on simultaneously running workers per session. */
export const MAX_ACTIVE_SUBAGENTS = 6;

export interface SpawnCapacityVerdict {
  ok: boolean;
  activeCount: number;
  max: number;
}

/** Decides whether another worker may start without starving the session. */
export function canSpawnSubagent(activeCount: number, max: number = MAX_ACTIVE_SUBAGENTS): SpawnCapacityVerdict {
  const active = Math.max(0, Math.trunc(Number.isFinite(activeCount) ? activeCount : 0));
  const limit = Math.max(1, Math.trunc(Number.isFinite(max) ? max : MAX_ACTIVE_SUBAGENTS));
  return { ok: active < limit, activeCount: active, max: limit };
}

/** Inherited-workspace snippet budget for a worker prompt. */
export const SUBAGENT_CONTEXT_SNIPPET_CHARS = 6_000;

export interface TaskBriefInput {
  acceptance?: readonly string[] | null;
  context?: string | null;
}

/**
 * Optional structured brief rendered above the worker prompt. It makes the
 * parent state the acceptance criteria and background explicitly instead of
 * hoping the worker infers them from a one-line task.
 */
export function buildSubagentTaskBrief(input: TaskBriefInput): string {
  const acceptance = (input.acceptance ?? []).map((item) => String(item ?? "").trim()).filter(Boolean);
  const context = String(input.context ?? "").trim();
  if (acceptance.length === 0 && !context) return "";
  const lines = ["## TASK BRIEF"];
  if (acceptance.length > 0) {
    lines.push("Acceptance criteria (report against each):");
    for (const item of acceptance) lines.push(`- ${item}`);
  }
  if (context) {
    lines.push("Background from the parent:");
    lines.push(context);
  }
  return `${lines.join("\n")}\n\n---\n\n`;
}
