/**
 * Session-scoped prompt-cache accounting behind the CLI footer.
 *
 * The root agent's `token_usage` event is the single writer: the Agent event
 * wrapper records the cached-prompt count before handing the event to the UI.
 * Subagent usage is excluded on purpose, so the footer cache ratio is measured
 * against the same prompt total the footer already shows.
 *
 * Prompt totals stay owned by the UI event counters; this store only adds the
 * fact they cannot derive: how much of that prompt the provider served from
 * cache.
 */

export interface PromptCacheSnapshot {
  /** Prompt tokens served from cache this session. */
  cachedPromptTokens: number;
  /** True once a provider actually reported cache accounting. */
  cacheReported: boolean;
}

const EMPTY_SNAPSHOT: PromptCacheSnapshot = Object.freeze({
  cachedPromptTokens: 0,
  cacheReported: false,
});

let snapshot: PromptCacheSnapshot = EMPTY_SNAPSHOT;
const listeners = new Set<() => void>();

/**
 * Records one model call's cached-prompt count.
 *
 * `undefined` means "provider did not report cache accounting" and changes
 * nothing; `0` is a real total cache miss and is recorded as such.
 */
export function recordPromptCacheUsage(cachedPromptTokens: number | undefined): void {
  if (cachedPromptTokens === undefined || !Number.isFinite(cachedPromptTokens)) {
    return;
  }
  const delta = Math.max(0, Math.trunc(cachedPromptTokens));
  snapshot = {
    cachedPromptTokens: snapshot.cachedPromptTokens + delta,
    cacheReported: true,
  };
  notify();
}

/** Stable snapshot for `useSyncExternalStore`. */
export function getPromptCacheSnapshot(): PromptCacheSnapshot {
  return snapshot;
}

export function subscribePromptCache(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function resetPromptCacheTelemetry(): void {
  if (snapshot === EMPTY_SNAPSHOT) {
    return;
  }
  snapshot = EMPTY_SNAPSHOT;
  notify();
}

/**
 * Share of prompt tokens served from cache, in `0..1`, or `null` when the
 * provider never reported cache accounting.
 *
 * Anthropic reports `input_tokens` without the cache reads, while OpenAI and
 * DeepSeek already include them in the prompt total; when the reported prompt
 * is smaller than the cached count the two are added so the ratio stays a
 * fraction of the whole prompt.
 */
export function computeCacheHitRate(
  promptTokens: number,
  cachedPromptTokens: number,
  cacheReported: boolean,
): number | null {
  if (!cacheReported) {
    return null;
  }
  if (cachedPromptTokens <= 0) {
    return 0;
  }
  const prompt = Number.isFinite(promptTokens) ? Math.max(0, promptTokens) : 0;
  const effectivePrompt = prompt >= cachedPromptTokens ? prompt : prompt + cachedPromptTokens;
  if (effectivePrompt <= 0) {
    return null;
  }
  return Math.min(1, cachedPromptTokens / effectivePrompt);
}

function notify(): void {
  for (const listener of listeners) {
    listener();
  }
}
