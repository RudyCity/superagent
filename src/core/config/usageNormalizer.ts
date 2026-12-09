/**
 * Usage normalization for OpenAI-compatible endpoints.
 *
 * DeepSeek reports prompt-cache accounting as `usage.prompt_cache_hit_tokens`
 * and `usage.prompt_cache_miss_tokens`. An OpenAI-compatible gateway that
 * proxies DeepSeek keeps those native names, but `@ai-sdk/openai` only reads
 * `usage.prompt_tokens_details.cached_tokens` when it maps provider metadata.
 * Bridging the field here keeps the CLI cache ratio alive for gateways that
 * have no reason to rename it upstream.
 *
 * The rewrite is additive and one-way: an existing `cached_tokens` always wins,
 * and a payload without DeepSeek's counter is returned untouched.
 */

/** Returns true when the usage object was rewritten. */
export function applyCachedPromptUsage(usage: unknown): boolean {
  if (!usage || typeof usage !== "object") {
    return false;
  }
  const record = usage as Record<string, unknown>;
  const cached = readTokenCount(record.prompt_cache_hit_tokens);
  if (cached === undefined) {
    return false;
  }

  const details = record.prompt_tokens_details;
  const detailsRecord = details && typeof details === "object" ? (details as Record<string, unknown>) : undefined;
  if (detailsRecord && readTokenCount(detailsRecord.cached_tokens) !== undefined) {
    return false;
  }

  record.prompt_tokens_details = {
    ...(detailsRecord ?? {}),
    cached_tokens: cached,
  };
  return true;
}

function readTokenCount(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return undefined;
  }
  return Math.max(0, Math.trunc(value));
}
