import { describe, expect, it } from "vitest";

import {
  readCachedPromptTokens,
  resolveCachedPromptTokens,
} from "../src/core/agent/promptCacheUsage.js";

describe("readCachedPromptTokens", () => {
  it("reads the DeepSeek cache-hit counter", () => {
    expect(
      readCachedPromptTokens({
        deepseek: { promptCacheHitTokens: 800, promptCacheMissTokens: 200 },
      }),
    ).toBe(800);
  });

  it("reads the OpenAI cached prompt subset", () => {
    expect(readCachedPromptTokens({ openai: { cachedPromptTokens: 512 } })).toBe(512);
  });

  it("reads Anthropic cache reads instead of cache writes", () => {
    expect(
      readCachedPromptTokens({
        anthropic: { cacheCreationInputTokens: 40, cacheReadInputTokens: 900 },
      }),
    ).toBe(900);
  });

  it("reads Google cached content tokens", () => {
    expect(readCachedPromptTokens({ google: { cachedContentTokenCount: 77 } })).toBe(77);
  });

  it("finds the counter under a gateway-specific provider object", () => {
    expect(readCachedPromptTokens({ openaiCompatible: { cachedPromptTokens: 42 } })).toBe(42);
  });

  it("ignores providers that never report cache accounting", () => {
    expect(readCachedPromptTokens(undefined)).toBeUndefined();
    expect(readCachedPromptTokens(null)).toBeUndefined();
    expect(readCachedPromptTokens({ deepseek: {} })).toBeUndefined();
    expect(readCachedPromptTokens("nope")).toBeUndefined();
  });

  it("treats the DeepSeek NaN placeholder as unreported", () => {
    // @ai-sdk/deepseek emits NaN when the response omits the field.
    expect(
      readCachedPromptTokens({
        deepseek: { promptCacheHitTokens: Number.NaN, promptCacheMissTokens: Number.NaN },
      }),
    ).toBeUndefined();
  });

  it("keeps a real zero-miss reading distinguishable from unreported", () => {
    expect(readCachedPromptTokens({ openai: { cachedPromptTokens: 0 } })).toBe(0);
  });

  it("clamps negative and fractional counters to whole tokens", () => {
    expect(readCachedPromptTokens({ openai: { cachedPromptTokens: -5 } })).toBe(0);
    expect(readCachedPromptTokens({ openai: { cachedPromptTokens: 10.9 } })).toBe(10);
  });
});

describe("resolveCachedPromptTokens", () => {
  it("awaits streaming provider metadata", async () => {
    const metadata = Promise.resolve({ anthropic: { cacheReadInputTokens: 31 } });
    await expect(resolveCachedPromptTokens(metadata)).resolves.toBe(31);
  });

  it("accepts already-resolved metadata", async () => {
    await expect(
      resolveCachedPromptTokens({ openai: { cachedPromptTokens: 12 } }),
    ).resolves.toBe(12);
  });

  it("never fails a model call when metadata rejects", async () => {
    await expect(
      resolveCachedPromptTokens(Promise.reject(new Error("stream ended"))),
    ).resolves.toBeUndefined();
  });
});
