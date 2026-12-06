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
