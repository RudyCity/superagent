import type { Message } from "../conversation.js";

/**
 * Choose how many of the newest messages to preserve verbatim during compaction.
 *
 * Compaction used to keep a fixed count (20) regardless of the budget, which
 * discarded recent raw history that the budget could still afford. Walking
 * backwards from the newest message keeps at least `minKeep` and extends the
 * window while the remaining budget allows.
 */
export function selectRecentKeepCount(
  messages: Message[],
  estimate: (message: Message) => number,
  minKeep: number,
  keepBudget: number
): number {
  const total = messages.length;
  const floor = Math.min(Math.max(0, minKeep), total);
  if (total === 0) return 0;
  if (keepBudget <= 0) return floor;

  let count = 0;
  let tokens = 0;
  for (let i = total - 1; i >= 0; i--) {
    const rawCost = estimate(messages[i]);
    const cost = Number.isFinite(rawCost) && rawCost > 0 ? rawCost : 0;
    if (count >= floor && tokens + cost > keepBudget) break;
    count++;
    tokens += cost;
  }
  return Math.min(total, Math.max(floor, count));
}
