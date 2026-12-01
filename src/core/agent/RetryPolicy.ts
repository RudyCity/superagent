import { extractRetryAfterMs } from "./AgentUtils.js";

/** Attempts allowed for overloaded/rate-limited providers before failing the turn. */
export const MAX_OVERLOADED_RETRIES = 5;

const BACKOFF_LADDER_MS = [5000, 10000, 20000, 50000, 100000];
const MIN_RETRY_DELAY_MS = 1000;
const MAX_RETRY_DELAY_MS = 120000;

/** Fraction of a ladder delay that may be shaved off or added as jitter. */
export const DEFAULT_JITTER_RATIO = 0.2;

export type OverloadedRetrySource = "retry-after" | "backoff";

export interface OverloadedRetryPlan {
  delayMs: number;
  source: OverloadedRetrySource;
}

export interface RetryJitterOptions {
  /** Source of randomness in [0, 1). Defaults to `Math.random`. */
  random?: () => number;
  /** Jitter spread, e.g. `0.2` for ±20%. `0` disables jitter. */
  ratio?: number;
}

/**
 * Spreads a ladder delay over `base * (1 ± ratio)` so that several sessions
 * waking to the same provider do not retry in lockstep. Provider hints are
 * never jittered: their pace is the server's own instruction.
 */
function jitterLadderDelay(baseMs: number, options?: RetryJitterOptions): number {
  const ratio = options?.ratio ?? DEFAULT_JITTER_RATIO;
  if (ratio <= 0) return baseMs;
  const random = options?.random ?? Math.random;
  const spread = (Math.min(Math.max(random(), 0), 0.9999) * 2 - 1) * ratio;
  return Math.round(baseMs * (1 + spread));
}

/**
 * Decides how long to wait before retrying a 429/503. A provider-provided
 * `Retry-After` wins over the local backoff ladder so retries follow the
 * server's own pace; the ladder is only the fallback and the sleep is clamped
 * so a hostile or misconfigured header cannot stall the turn for hours.
 */
export function planOverloadedRetry(
  err: unknown,
  attempt: number,
  options?: RetryJitterOptions
): OverloadedRetryPlan {
  const hintedMs = extractRetryAfterMs(err);
  if (hintedMs !== undefined) {
    return {
      delayMs: Math.min(MAX_RETRY_DELAY_MS, Math.max(MIN_RETRY_DELAY_MS, hintedMs)),
      source: "retry-after",
    };
  }

  const ladderIndex = Math.max(0, attempt - 1);
  const baseMs = BACKOFF_LADDER_MS[ladderIndex] ?? BACKOFF_LADDER_MS[BACKOFF_LADDER_MS.length - 1];
  const delayMs = Math.min(MAX_RETRY_DELAY_MS, Math.max(MIN_RETRY_DELAY_MS, jitterLadderDelay(baseMs, options)));
  return { delayMs, source: "backoff" };
}

/**
 * Single-line retry status shared by every loop variant. The message starts
 * and ends with a newline and carries the attempt counter so the renderer can
 * collapse repeated attempts into one updating line.
 */
export function describeOverloadedRetry(
  label: string,
  plan: OverloadedRetryPlan,
  attempt: number,
  maxRetries: number
): string {
  const seconds = Math.max(1, Math.round(plan.delayMs / 1000));
  const sourceHint = plan.source === "retry-after" ? ", retry-after" : "";
  return `\n[SYS] ${label}. Retrying in ${seconds}s (attempt ${attempt}/${maxRetries}${sourceHint})...\n`;
}
