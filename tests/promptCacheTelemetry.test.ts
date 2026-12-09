import { afterEach, describe, expect, it, vi } from "vitest";

import {
  computeCacheHitRate,
  getPromptCacheSnapshot,
  recordPromptCacheUsage,
  resetPromptCacheTelemetry,
  subscribePromptCache,
} from "../src/core/telemetry/promptCacheTelemetry.js";

afterEach(() => {
  resetPromptCacheTelemetry();
});

describe("prompt cache telemetry", () => {
  it("starts empty and unreported", () => {
    expect(getPromptCacheSnapshot()).toEqual({
      cachedPromptTokens: 0,
      cacheReported: false,
    });
    expect(computeCacheHitRate(0, 0, false)).toBeNull();
  });

  it("accumulates cache reads across model calls", () => {
    recordPromptCacheUsage(400);
    recordPromptCacheUsage(600);

    expect(getPromptCacheSnapshot()).toEqual({
      cachedPromptTokens: 1000,
      cacheReported: true,
    });
  });

  it("ignores providers that report nothing", () => {
    recordPromptCacheUsage(undefined);

    expect(getPromptCacheSnapshot()).toEqual({
      cachedPromptTokens: 0,
      cacheReported: false,
    });
  });

  it("records a total miss as a real zero", () => {
    recordPromptCacheUsage(0);

    expect(getPromptCacheSnapshot()).toEqual({
      cachedPromptTokens: 0,
      cacheReported: true,
    });
    expect(computeCacheHitRate(1500, 0, true)).toBe(0);
  });

  it("notifies subscribers and keeps snapshots stable between writes", () => {
    const listener = vi.fn();
    const unsubscribe = subscribePromptCache(listener);
    const before = getPromptCacheSnapshot();

    recordPromptCacheUsage(25);

    expect(listener).toHaveBeenCalledTimes(1);
    expect(getPromptCacheSnapshot()).not.toBe(before);
    const after = getPromptCacheSnapshot();
    expect(getPromptCacheSnapshot()).toBe(after);

    unsubscribe();
    recordPromptCacheUsage(25);
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("resets back to the empty snapshot", () => {
    recordPromptCacheUsage(900);
    resetPromptCacheTelemetry();

    expect(getPromptCacheSnapshot().cacheReported).toBe(false);
    expect(getPromptCacheSnapshot().cachedPromptTokens).toBe(0);
  });
});

describe("computeCacheHitRate", () => {
  it("reports the cached share of the prompt", () => {
    expect(computeCacheHitRate(1_000_000, 970_000, true)).toBeCloseTo(0.97, 5);
  });

  it("adds Anthropic cache reads that sit outside input_tokens", () => {
    // input_tokens 1000 + cache reads 3000 => 75% of a 4000-token prompt.
    expect(computeCacheHitRate(1000, 3000, true)).toBeCloseTo(0.75, 5);
  });

  it("reaches 100% when the whole prompt was cached", () => {
    expect(computeCacheHitRate(500, 500, true)).toBe(1);
  });

  it("stays null until a provider reports cache accounting", () => {
    expect(computeCacheHitRate(5000, 0, false)).toBeNull();
  });

  it("uses the cached count as the prompt when no prompt total is known", () => {
    // Nothing was reported for promptTokens, so cache reads are the whole input.
    expect(computeCacheHitRate(0, 500, true)).toBe(1);
    expect(computeCacheHitRate(0, 0, true)).toBe(0);
  });
});
