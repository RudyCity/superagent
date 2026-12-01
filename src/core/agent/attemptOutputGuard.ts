/**
 * Partial-output guard for a retried generation.
 *
 * A streaming attempt commits text, reasoning and tool calls to the caller's
 * accumulators as tokens arrive. When the transport fails mid-stream the turn is
 * retried from scratch, so that committed output must be rolled back first —
 * otherwise the same sentence and the same tool call land twice in the single
 * assistant message that finally succeeds.
 *
 * The visible terminal lines already printed for the failed attempt cannot be
 * retracted here; the caller announces the discard instead of silently
 * appending a regenerated answer to a half answer.
 */

export interface AttemptOutputSnapshot {
  text: string;
  reasoning: string | undefined;
  toolCallCount: number;
}

export interface DiscardedAttemptOutput<T> {
  text: string;
  reasoning: string | undefined;
  toolCalls: T[];
  discardedChars: number;
  discardedToolCalls: number;
}

export function snapshotAttemptOutput(
  text: string,
  reasoning: string | undefined,
  toolCallCount: number,
): AttemptOutputSnapshot {
  return { text, reasoning, toolCallCount };
}

/**
 * Roll the accumulators back to the snapshot. Returns `null` when the attempt
 * emitted nothing, so a pure transport failure stays quiet.
 */
export function discardInterruptedAttemptOutput<T>(
  text: string,
  reasoning: string | undefined,
  toolCalls: readonly T[],
  snapshot: AttemptOutputSnapshot,
): DiscardedAttemptOutput<T> | null {
  const discardedChars =
    Math.max(0, text.length - snapshot.text.length) +
    Math.max(0, (reasoning?.length ?? 0) - (snapshot.reasoning?.length ?? 0));
  const discardedToolCalls = Math.max(0, toolCalls.length - snapshot.toolCallCount);

  if (discardedChars === 0 && discardedToolCalls === 0) return null;

  return {
    text: snapshot.text,
    reasoning: snapshot.reasoning,
    toolCalls: toolCalls.slice(0, snapshot.toolCallCount),
    discardedChars,
    discardedToolCalls,
  };
}

/** Human-readable size of a discard, e.g. `412 chars and 1 tool call`. */
export function describeDiscardedOutput(discardedChars: number, discardedToolCalls: number): string {
  const parts: string[] = [];
  if (discardedChars > 0) parts.push(`${discardedChars} chars`);
  if (discardedToolCalls > 0) parts.push(discardedToolCalls === 1 ? "1 tool call" : `${discardedToolCalls} tool calls`);
  return parts.join(" and ");
}
