import { describe, expect, it } from "vitest";
import { resolveContextUsage } from "../src/core/context/footerContextUsage.js";

describe("footer context usage", () => {
  it("keeps the provider-reported prompt total when the local replica is empty", () => {
    // Regression: with the Rust Core the Ink replica holds no messages, so the
    // estimate read 0 and the footer dropped to 0% after every turn.
    expect(resolveContextUsage(0, 42_000, 0)).toBe(42_000);
    expect(resolveContextUsage(null, 42_000, 0)).toBe(42_000);
  });

  it("prefers the larger local estimate so tool growth is not hidden", () => {
    expect(resolveContextUsage(12_500, 10_000, 0)).toBe(12_500);
  });

  it("adds live streaming output on top of the larger base", () => {
    expect(resolveContextUsage(0, 42_000, 250)).toBe(42_250);
    expect(resolveContextUsage(50_000, 42_000, 250)).toBe(50_250);
  });

  it("ignores non-finite and negative counters instead of poisoning the footer", () => {
    expect(resolveContextUsage(Number.NaN, 1_000, Number.POSITIVE_INFINITY)).toBe(1_000);
    expect(resolveContextUsage(-50, -1, -7)).toBe(0);
    expect(resolveContextUsage(Number.NaN, Number.NaN, Number.NaN)).toBe(0);
  });

  it("floors fractional token counts", () => {
    expect(resolveContextUsage(1_000.9, 900.4, 10.8)).toBe(1_010);
  });
});
