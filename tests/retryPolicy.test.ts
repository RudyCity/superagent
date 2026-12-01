import { describe, expect, it } from "vitest";
import { extractRetryAfterMs } from "../src/core/agent/AgentUtils.js";
import {
  MAX_OVERLOADED_RETRIES,
  describeOverloadedRetry,
  planOverloadedRetry,
} from "../src/core/agent/RetryPolicy.js";

describe("extractRetryAfterMs", () => {
  it("reads a delta-seconds Retry-After header", () => {
    expect(extractRetryAfterMs({ statusCode: 429, responseHeaders: { "retry-after": "7" } })).toBe(7000);
    expect(extractRetryAfterMs({ statusCode: 429, responseHeaders: { "Retry-After": "12" } })).toBe(12000);
  });

  it("reads duration-style headers used by some gateways", () => {
    expect(extractRetryAfterMs({ responseHeaders: { "retry-after": "1m30s" } })).toBe(90000);
    expect(extractRetryAfterMs({ responseHeaders: { "retry-after": "500ms" } })).toBe(500);
  });

  it("reads a Fetch Headers instance and nested error causes", () => {
    expect(extractRetryAfterMs({ responseHeaders: new Headers({ "retry-after": "3" }) })).toBe(3000);
    expect(extractRetryAfterMs({ cause: { responseHeaders: { "retry-after": "4" } } })).toBe(4000);
  });

  it("falls back to the response body wording", () => {
    expect(extractRetryAfterMs({ responseBody: "Rate limit reached. Please try again in 2.5s." })).toBe(2500);
    expect(extractRetryAfterMs({ responseBody: "Too many requests, retry after 8 seconds" })).toBe(8000);
  });

  it("returns undefined when the provider gives no hint", () => {
    expect(extractRetryAfterMs({ statusCode: 429, message: "429 Too Many Requests" })).toBeUndefined();
    expect(extractRetryAfterMs(undefined)).toBeUndefined();
    expect(extractRetryAfterMs("429")).toBeUndefined();
  });
});

describe("planOverloadedRetry", () => {
  it("honors the provider Retry-After over the local ladder", () => {
    const plan = planOverloadedRetry({ responseHeaders: { "retry-after": "7" } }, 1);
    expect(plan).toEqual({ delayMs: 7000, source: "retry-after" });
  });

  it("clamps hostile or missing hints", () => {
    expect(planOverloadedRetry({ responseHeaders: { "retry-after": "999999" } }, 1).delayMs).toBe(120000);
    expect(planOverloadedRetry({ responseHeaders: { "retry-after": "0" } }, 1).delayMs).toBe(1000);
    const expiredDate = new Date(Date.now() - 60_000).toUTCString();
    expect(planOverloadedRetry({ responseHeaders: { "retry-after": expiredDate } }, 1).delayMs).toBe(1000);
  });

  it("uses the backoff ladder when there is no hint", () => {
    expect(planOverloadedRetry({ statusCode: 429 }, 1, { ratio: 0 })).toEqual({ delayMs: 5000, source: "backoff" });
    expect(planOverloadedRetry({ statusCode: 429 }, 3, { ratio: 0 })).toEqual({ delayMs: 20000, source: "backoff" });
    expect(planOverloadedRetry({ statusCode: 429 }, 9, { ratio: 0 })).toEqual({ delayMs: 100000, source: "backoff" });
  });

  it("spreads ladder delays by the jitter ratio", () => {
    // random() = 0 → base * (1 - ratio); 0.75 → base * (1 + ratio / 2).
    expect(planOverloadedRetry({ statusCode: 429 }, 3, { random: () => 0 }).delayMs).toBe(16000);
    expect(planOverloadedRetry({ statusCode: 429 }, 3, { random: () => 0.75 }).delayMs).toBe(22000);
    expect(planOverloadedRetry({ statusCode: 429 }, 3, { random: () => 0.5 }).delayMs).toBe(20000);
    // Defaults to ±20% and keeps the delay inside the safety clamp.
    expect(planOverloadedRetry({ statusCode: 429 }, 1, { random: () => 0 }).delayMs).toBe(4000);
    expect(planOverloadedRetry({ statusCode: 429 }, 5, { random: () => 0.9999, ratio: 0.5 }).delayMs).toBe(120000);
  });

  it("never jitters a provider-supplied Retry-After", () => {
    const plan = planOverloadedRetry({ responseHeaders: { "retry-after": "7" } }, 1, { random: () => 0 });
    expect(plan).toEqual({ delayMs: 7000, source: "retry-after" });
  });

  it("formats one status line carrying the attempt and hint source", () => {
    const line = describeOverloadedRetry("Rate limit (429)", { delayMs: 7000, source: "retry-after" }, 2, 5);
    expect(line.startsWith("\n[SYS] ")).toBe(true);
    expect(line).toContain("Rate limit (429)");
    expect(line).toContain("Retrying in 7s");
    expect(line).toContain("(attempt 2/5, retry-after)");
    expect(line.endsWith("\n")).toBe(true);
    expect(MAX_OVERLOADED_RETRIES).toBe(5);
  });
});
