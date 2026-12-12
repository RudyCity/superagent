import { createHash } from "node:crypto";
import type { ToolCall, ToolResult } from "../../conversation.js";
import { buildCallKey, hasStateMutatingAction, isPollingOrStatusCall } from "../../advisorHelpers.js";

export type ProgressDecision =
  | { action: "continue"; repeated: number; backoffMs: number; hint?: string }
  | { action: "stop"; repeated: number; reason: "identical_tools" | "alternating_tools" | "read_stagnation" | "result_class_repeat"; backoffMs: 0 };

const REPEATED_TOOL_LIMIT = 6;
const REPEATED_POLL_LIMIT = 10;
const REPEATED_RESULT_CLASS_LIMIT = 6;
const ALTERNATING_CYCLE_LENGTH = 8;
const HISTORY_LIMIT = 10;

// Read-stagnation boundary: consecutive non-mutating steps that keep
// returning the *same* information. Reading a different chunk or file each
// time evades the identical/alternating checks above, so stagnation is
// measured on outcome diversity instead of on mutation absence: the last
// `hintAt` steps may contain at most half as many distinct outcome classes.
// A legitimate investigation that walks a 1000-line file chunk by chunk sees
// 8 distinct outcomes in 8 steps and is never hinted or stopped, while a loop
// that re-reads the same two or three chunks (with paraphrased narration)
// stays under the diversity ceiling and is nudged, then stopped.
const READ_STAGNATION_HINT_AT = 8;
const READ_STAGNATION_STOP_AT = 16;
/** A window is stagnant when at most this share of its steps are distinct outcomes. */
const READ_STAGNATION_DISTINCT_RATIO = 0.5;
/** Max outcome classes remembered per streak for repeat counting (oldest evicted). */
const RESULT_CLASS_TRACK_LIMIT = 512;

/**
 * Tunable stagnation thresholds. Defaults preserve the historical constants
 * exactly; TurnLoop refreshes them per turn from JSON settings
 * (`loopStagnationHintAt`, `loopStagnationStopAt`, `loopResultClassLimit`)
 * via setThresholds(). Non-positive or non-finite values fall back to the
 * defaults so a bad config can never disable the hard stop accidentally
 * with a huge number — values are also clamped to sane upper bounds.
 */
export interface ProgressLedgerOptions {
  stagnationHintAt?: number;
  stagnationStopAt?: number;
  resultClassLimit?: number;
}

function saneThreshold(value: number | undefined, fallback: number, max: number): number {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return fallback;
  return Math.min(Math.floor(value), max);
}

export const READ_STAGNATION_HINT =
  "[SYS] Read-stagnation guard: many consecutive steps only read/searched without any mutation. Stop re-reading chunks of the same files. Synthesize what you have already seen and take the next mutating action now, or write the final answer if the task is read-only.";

/**
 * Safety boundary independent of the optional advisor.
 * A repeated call alone is not stagnation; BOTH the call and its tool output
 * must remain unchanged before stopping. Changed status/output means progress.
 *
 * Two signature granularities are tracked:
 *  - full signature (calls with full args + full results): identical and
 *    alternating repetition must be byte-identical to stop, so legitimate
 *    variation is never punished.
 *  - outcome class (tool names + full results, args ignored): repeated
 *    identical *outcomes* under slightly reworded queries (e.g. a memory
 *    lookup that keeps answering "no entries") are the same non-progress
 *    even though every full signature differs. Non-polling batches whose
 *    outcome class repeats REPEATED_RESULT_CLASS_LIMIT times within one
 *    non-mutating streak stop as result_class_repeat.
 *  - outcome diversity (rolling window of the last `hintAt` steps): the
 *    read-stagnation boundary counts steps, but two or three repeatable
 *    outcomes cannot fill a window with new information. Only a window where
 *    at most READ_STAGNATION_DISTINCT_RATIO of the steps are distinct
 *    outcomes is stagnant; walking new files, chunks, ranges or queries keeps
 *    the window diverse and therefore keeps the agent running.
 */
export class ProgressLedger {
  private hintAt = READ_STAGNATION_HINT_AT;
  private stopAt = READ_STAGNATION_STOP_AT;
  private resultClassLimit = REPEATED_RESULT_CLASS_LIMIT;

  constructor(options: ProgressLedgerOptions = {}) {
    this.setThresholds(options);
  }

  setThresholds(options: ProgressLedgerOptions): void {
    this.hintAt = saneThreshold(options.stagnationHintAt, READ_STAGNATION_HINT_AT, 200);
    this.stopAt = saneThreshold(options.stagnationStopAt, READ_STAGNATION_STOP_AT, 500);
    if (this.stopAt <= this.hintAt) this.stopAt = this.hintAt + 1;
    this.resultClassLimit = saneThreshold(options.resultClassLimit, REPEATED_RESULT_CLASS_LIMIT, 200);
  }

  private readonly history: string[] = [];
  private previous = "";
  private repeated = 0;
  private readStagnation = 0;
  private stagnationHintIssued = false;
  /**
   * Rolling window of outcome classes for the current non-mutating streak.
   * Bounded by the configured hint threshold so a long read-only turn holds
   * at most `hintAt` short hashes instead of every outcome it has ever seen.
   */
  private recentOutcomes: string[] = [];
  private readonly resultClassCounts = new Map<string, number>();

  reset(): void {
    this.history.length = 0;
    this.previous = "";
    this.repeated = 0;
    this.readStagnation = 0;
    this.stagnationHintIssued = false;
    this.recentOutcomes = [];
    this.resultClassCounts.clear();
  }

  /** Distinct outcome classes among the last `windowSize` non-mutating steps. */
  private distinctRecent(windowSize: number): number {
    if (windowSize <= 0) return 0;
    return new Set(this.recentOutcomes.slice(-windowSize)).size;
  }

  recordToolStep(
    calls: ToolCall[],
    results: ToolResult[],
  ): ProgressDecision {
    if (calls.length === 0) {
      return { action: "continue", repeated: 0, backoffMs: 0 };
    }

    // Hash the entire tool result, not the first N chars: status changes often
    // occur beyond the common prefix of JSON tool outputs.
    const digest = createHash("sha256");
    digest.update(buildCallKey(calls));
    // buildCallKey truncates large arguments for the advisor's lightweight
    // fingerprint. Include full argument bytes so different edits with the
    // same prefix and length never collide in this hard stop guard.
    for (const call of calls) {
      digest.update("\u0000").update(call.name);
      digest.update(JSON.stringify(call.args ?? {}));
    }
    const outcomeDigest = createHash("sha256");
    for (const call of calls) {
      outcomeDigest.update("\u0000").update(call.name);
    }
    for (const result of results) {
      digest.update("\u0000").update(result.name);
      digest.update(result.isError ? "\u0001" : "\u0002");
      digest.update(typeof result.result === "string" ? result.result : String(result.result ?? ""));
      outcomeDigest.update("\u0000").update(result.name);
      outcomeDigest.update(result.isError ? "\u0001" : "\u0002");
      outcomeDigest.update(typeof result.result === "string" ? result.result : String(result.result ?? ""));
    }
    const signature = digest.digest("hex");
    const outcomeClass = outcomeDigest.digest("hex");

    this.repeated = signature === this.previous ? this.repeated + 1 : 1;
    this.previous = signature;
    this.history.push(signature);
    if (this.history.length > HISTORY_LIMIT) this.history.shift();

    const polling = results.every((result) => !result.isError) && calls.every((call) =>
      isPollingOrStatusCall(call.name, call.args) ||
      /(?:^|_)(?:status|poll|progress)$/.test(call.name)
    );
    if (this.repeated >= (polling ? REPEATED_POLL_LIMIT : REPEATED_TOOL_LIMIT)) {
      return { action: "stop", reason: "identical_tools", repeated: this.repeated, backoffMs: 0 };
    }

    if (this.history.length >= ALTERNATING_CYCLE_LENGTH) {
      const last = this.history.slice(-ALTERNATING_CYCLE_LENGTH);
      if (last[0] !== last[1] && last.every((entry, index) => entry === last[index % 2])) {
        return { action: "stop", reason: "alternating_tools", repeated: ALTERNATING_CYCLE_LENGTH, backoffMs: 0 };
      }
    }

    // Stagnation tracking (checked after the identical/alternating stops,
    // which remain the harder boundary). Any mutating tool resets the streak
    // and every outcome-class counter with it.
    const mutating = hasStateMutatingAction(calls, results);
    let hint: string | undefined;
    if (mutating) {
      this.readStagnation = 0;
      this.stagnationHintIssued = false;
      this.recentOutcomes = [];
      this.resultClassCounts.clear();
    } else {
      this.readStagnation++;
      this.recentOutcomes.push(outcomeClass);
      const windowSize = Math.min(this.readStagnation, this.hintAt);
      if (this.recentOutcomes.length > windowSize) {
        this.recentOutcomes.splice(0, this.recentOutcomes.length - windowSize);
      }
      const outcomeCount = (this.resultClassCounts.get(outcomeClass) ?? 0) + 1;
      // Refresh recency, then evict the oldest class past the cap so a long
      // progressive streak cannot grow this map without bound.
      this.resultClassCounts.delete(outcomeClass);
      this.resultClassCounts.set(outcomeClass, outcomeCount);
      while (this.resultClassCounts.size > RESULT_CLASS_TRACK_LIMIT) {
        const oldest = this.resultClassCounts.keys().next().value;
        if (oldest === undefined) break;
        this.resultClassCounts.delete(oldest);
      }
      if (!polling && outcomeCount >= this.resultClassLimit) {
        return { action: "stop", reason: "result_class_repeat", repeated: outcomeCount, backoffMs: 0 };
      }
      // Stagnant = the window collapsed onto a handful of repeatable
      // outcomes. A window of distinct reads (new files, new chunks, new
      // queries) is progress even though nothing has been mutated yet.
      const distinct = this.distinctRecent(windowSize);
      const stagnantWindow =
        distinct <= Math.max(2, Math.ceil(windowSize * READ_STAGNATION_DISTINCT_RATIO));
      if (this.readStagnation >= this.stopAt && this.stagnationHintIssued && stagnantWindow) {
        return { action: "stop", reason: "read_stagnation", repeated: this.readStagnation, backoffMs: 0 };
      }
      if (!this.stagnationHintIssued && this.readStagnation >= this.hintAt && stagnantWindow) {
        this.stagnationHintIssued = true;
        hint = READ_STAGNATION_HINT;
      }
    }

    // Static status polling does not need a new LLM turn every few milliseconds.
    // The delay remains abort-aware in the caller. Changing status resets it.
    const backoffMs = polling && this.repeated >= 3
      ? Math.min(500 * 2 ** (this.repeated - 3), 4000)
      : 0;
    return { action: "continue", repeated: this.repeated, backoffMs, ...(hint ? { hint } : {}) };
  }
}
