/**
 * Pure compaction-threshold math.
 *
 * Kept separate from ContextManager so the large-window behaviour is testable
 * without loading the persisted user configuration or a tokenizer.
 */

/** Windows at or above this size use a bounded working set instead of the 80% ratio. */
export const LARGE_WINDOW_THRESHOLD = 500_000;

/** Default working set for very large windows (tokens). */
export const DEFAULT_LARGE_WINDOW_WORKING_CAP = 300_000;

const DEFAULT_MODEL_LIMIT = 128_000;

export interface CompactionThresholdInput {
  /** Window advertised by the model (or the explicit override). */
  modelLimit: number;
  isAnthropic?: boolean;
  /** Resolved working-set cap; 0/undefined derives it from the window size. */
  workingLimit?: number;
  /** 0.9 after a heuristic-fallback compaction, 1 otherwise. */
  reserve?: number;
}

/**
 * The largest transcript the runtime is willing to keep live.
 * Windows below the large threshold keep their full window, preserving the
 * historical 80% behaviour for 128k/200k models.
 */
export function resolveWorkingLimit(modelLimit: number, override?: number): number {
  if (override && override > 0) return override;
  return modelLimit >= LARGE_WINDOW_THRESHOLD ? DEFAULT_LARGE_WINDOW_WORKING_CAP : modelLimit;
}

export function computeCompactionThreshold(input: CompactionThresholdInput): number {
  const modelLimit = Math.max(1000, Math.floor(input.modelLimit || DEFAULT_MODEL_LIMIT));
  const isAnthropic = input.isAnthropic ?? false;

  // Dynamic buffer: allocate at most 35% of modelLimit so the threshold stays positive.
  const maxBufferTotal = Math.floor(modelLimit * 0.35);
  const desiredResponseBuffer = Math.min(8000, Math.max(1000, Math.floor(modelLimit * 0.05)));
  const desiredToolCallBuffer = Math.min(10000, Math.max(1500, Math.floor(modelLimit * 0.05)));

  let responseBuffer = desiredResponseBuffer;
  let toolCallBuffer = desiredToolCallBuffer;
  if (responseBuffer + toolCallBuffer > maxBufferTotal) {
    const scale = maxBufferTotal / (responseBuffer + toolCallBuffer);
    responseBuffer = Math.floor(responseBuffer * scale);
    toolCallBuffer = Math.floor(toolCallBuffer * scale);
  }

  const threshold = modelLimit - responseBuffer - toolCallBuffer;
  const capRatio = isAnthropic || modelLimit >= 100_000 ? 0.80 : 0.70;
  const safeMin = Math.max(1000, Math.floor(modelLimit * 0.50));
  const calculated = Math.max(safeMin, Math.min(threshold, Math.floor(modelLimit * capRatio)));

  const workingLimit = resolveWorkingLimit(modelLimit, input.workingLimit);
  const reserve = input.reserve && input.reserve > 0 ? input.reserve : 1;

  return Math.max(1000, Math.floor(Math.min(calculated, workingLimit) * reserve));
}
