/**
 * Prompt-cache accounting for provider usage metadata.
 *
 * Every provider spells "tokens served from cache" differently: DeepSeek
 * reports hit/miss counts, OpenAI reports the cached subset of the prompt,
 * Anthropic reports cache reads separately from `input_tokens`, and
 * OpenAI-compatible gateways use their own key name. The footer only needs one
 * number, so this module owns the translation and nothing else.
 */

/** Metadata keys that carry the cached prompt-token count. */
const CACHE_READ_KEYS = [
  "promptCacheHitTokens", // deepseek
  "cachedPromptTokens", // openai, openai-compatible gateways
  "cacheReadInputTokens", // anthropic
  "cachedContentTokenCount", // google generative ai
] as const;

/** Provider metadata nests one provider object deep; keep a small safety margin. */
const MAX_DEPTH = 3;

/**
 * Returns the prompt tokens served from cache, or `undefined` when the provider
 * reported no cache accounting for this call.
 *
 * Providers that omit the field must stay distinguishable from providers that
 * report a real `0` (a total cache miss), because only the latter is a valid
 * "Cache hit 0%" reading.
 */
export function readCachedPromptTokens(providerMetadata: unknown): number | undefined {
  return searchMetadata(providerMetadata, 0);
}

/**
 * Promise-tolerant variant for streaming results, where the AI SDK resolves
 * provider metadata after the stream ends. Never throws: cache accounting is
 * diagnostic and must not fail a model call.
 */
export async function resolveCachedPromptTokens(
  providerMetadata: Promise<unknown> | unknown,
): Promise<number | undefined> {
  try {
    return readCachedPromptTokens(await providerMetadata);
  } catch {
    return undefined;
  }
}

function searchMetadata(value: unknown, depth: number): number | undefined {
  if (depth > MAX_DEPTH || value === null || typeof value !== "object") {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  for (const key of CACHE_READ_KEYS) {
    const found = readTokenCount(record[key]);
    if (found !== undefined) {
      return found;
    }
  }
  for (const nested of Object.values(record)) {
    const found = searchMetadata(nested, depth + 1);
    if (found !== undefined) {
      return found;
    }
  }
  return undefined;
}

function readTokenCount(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return undefined;
  }
  return Math.max(0, Math.trunc(value));
}
