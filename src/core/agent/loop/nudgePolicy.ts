/**
 * Pure runtime nudge policy for preferParallel turns.
 *
 * These helpers decide WHEN a transient mid-turn system nudge should be
 * injected into the conversation. They never mutate the stable system-prompt
 * prefix: nudges are appended as turn-scoped system messages and discarded by
 * RequestProcessor at the start of the next user turn (see
 * isParallelNudgeMessage), mirroring the existing transient continuation
 * nudge mechanism.
 */

export const PARALLEL_NUDGE_STEP_THRESHOLD = 4;
export const CIRCUIT_BREAKER_FAILURE_THRESHOLD = 2;

export const PARALLEL_NUDGE_PREFIX = "[SYS] Parallel execution preferred:";
export const CIRCUIT_BREAKER_NUDGE_PREFIX = "[SYS] Circuit breaker:";

export const PARALLEL_NUDGE_MESSAGE =
  `${PARALLEL_NUDGE_PREFIX} this turn was classified as prefer-parallel, but no subagent/team delegation has happened after several solo steps. ` +
  `Split decomposable work into parallel subagents with disjoint fileScope now instead of continuing solo sequential work.`;

export const CIRCUIT_BREAKER_NUDGE_MESSAGE =
  `${CIRCUIT_BREAKER_NUDGE_PREFIX} the same tool failure repeated consecutively. ` +
  `Stop retrying the identical call; diagnose the root cause, change approach, or delegate the investigation before retrying.`;

export interface ParallelNudgeInput {
  preferParallel: boolean;
  /** Solo *work* steps this turn (discovery/management iterations excluded). */
  stepsThisTurn: number;
  hasDelegatedThisTurn: boolean;
  alreadyNudged: boolean;
}

const NON_WORK_STEP_TOOL_NAMES = new Set([
  "describe_tool",
  "list_tools",
  "manage_subagents",
  "manage_superagents",
]);

/**
 * True when a tool call counts as a solo work step for the delegation nudge.
 * Discovery (describe/list) and subagent-management (status/logs/report)
 * iterations are bookkeeping, not solo work: counting them made a trivial
 * "check subagent status" turn trip the parallel-delegation nudge.
 */
export function isSoloWorkStepTool(name: string): boolean {
  const normalizedName = name.startsWith("default_api:") ? name.slice(12) : name;
  return !NON_WORK_STEP_TOOL_NAMES.has(normalizedName);
}

/**
 * Inject at most once per turn: only on prefer-parallel turns that have run
 * several solo steps without any delegation yet.
 */
export function shouldInjectParallelNudge(input: ParallelNudgeInput): boolean {
  return (
    input.preferParallel &&
    !input.hasDelegatedThisTurn &&
    !input.alreadyNudged &&
    input.stepsThisTurn >= PARALLEL_NUDGE_STEP_THRESHOLD
  );
}

export interface CircuitBreakerNudgeInput {
  consecutiveSameFailureCount: number;
  alreadyNudgedForSignature: boolean;
}

/**
 * Inject at most once per failure signature per turn: only after the same
 * failure repeats consecutively at/above the threshold.
 */
export function shouldInjectCircuitBreakerNudge(input: CircuitBreakerNudgeInput): boolean {
  return (
    !input.alreadyNudgedForSignature &&
    input.consecutiveSameFailureCount >= CIRCUIT_BREAKER_FAILURE_THRESHOLD
  );
}

/**
 * Deterministic signature for a failed tool result: tool name plus the first
 * non-empty line of the result (truncated). Two failures with the same
 * signature are treated as the same repeated failure by the circuit breaker.
 */
export function failureSignature(toolName: string, resultText: string): string {
  const firstLine =
    (resultText || "").split(/\r?\n/).find((line) => line.trim().length > 0) ?? "";
  return `${toolName}:${firstLine.trim().slice(0, 120)}`;
}

/**
 * True for turn-scoped system nudges produced by this policy. RequestProcessor
 * uses this to discard them before the next user turn so they never leak into
 * later prompts or the stable system-prompt prefix.
 */
export function isParallelNudgeMessage(role: string, content: string): boolean {
  if (role !== "system") return false;
  return (
    content.startsWith(PARALLEL_NUDGE_PREFIX) ||
    content.startsWith(CIRCUIT_BREAKER_NUDGE_PREFIX)
  );
}
