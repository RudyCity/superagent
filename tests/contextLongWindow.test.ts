import { describe, expect, it } from "vitest";
import { ContextManager } from "../src/core/context/ContextManager.js";
import { computeCompactionThreshold } from "../src/core/context/compactionThreshold.js";
import { planSummaryChunks, formatSummaryInput } from "../src/core/context/strategies/summarizeChunked.js";
import { selectRecentKeepCount } from "../src/core/context/messageRetention.js";
import type { Message } from "../src/core/conversation.js";

const ONE_MILLION = 1_048_576;

describe("compaction threshold for large windows", () => {
  it("caps a 1M window at the 300k working set instead of a fixed 128k", () => {
    expect(computeCompactionThreshold({ modelLimit: ONE_MILLION })).toBe(300_000);
  });

  it("keeps the historical 80% point for 128k windows", () => {
    expect(computeCompactionThreshold({ modelLimit: 128_000 })).toBe(102_400);
  });

  it("keeps the 80% point for 200k windows", () => {
    expect(computeCompactionThreshold({ modelLimit: 200_000 })).toBe(160_000);
  });

  it("honours an explicit working limit", () => {
    expect(
      computeCompactionThreshold({ modelLimit: ONE_MILLION, workingLimit: 500_000 })
    ).toBe(500_000);
  });

  it("does not wait for 80% of a 1M window", () => {
    const threshold = computeCompactionThreshold({ modelLimit: ONE_MILLION });
    expect(threshold).toBeLessThan(Math.floor(ONE_MILLION * 0.8));
    expect(threshold / ONE_MILLION).toBeLessThan(0.35);
  });

  it("applies the post-fallback reserve", () => {
    expect(computeCompactionThreshold({ modelLimit: ONE_MILLION, reserve: 0.9 })).toBe(270_000);
  });
});

describe("ContextManager large-window integration", () => {
  it("exposes the working-set threshold for a 1M model", () => {
    const cm = new ContextManager({
      model: "deepseek-v4.1-flash",
      contextWindowLimit: ONE_MILLION,
    });
    expect(cm.getAdaptiveThreshold()).toBe(300_000);
  });

  it("no longer swallows a 1M provider-reported limit", () => {
    const cm = new ContextManager({
      model: "deepseek-v4.1-flash",
      contextWindowLimit: 128_000,
    });
    cm.setThreshold(ONE_MILLION);
    expect(cm.getAdaptiveThreshold()).toBe(300_000);
  });

  it("calibrates the transcript estimate from provider usage", () => {
    const cm = new ContextManager({
      model: "deepseek-v4.1-flash",
      contextWindowLimit: ONE_MILLION,
    });
    expect(cm.getCalibrationRatio()).toBe(1);
    cm.recordPromptEstimate(100_000);
    cm.recordActualPromptUsage(1_000_000); // clamped to 2x
    expect(cm.getCalibrationRatio()).toBeGreaterThan(1);
    expect(cm.getCalibrationRatio()).toBeLessThanOrEqual(2);
  });

  it("ignores usage samples without a recorded estimate", () => {
    const cm = new ContextManager({
      model: "deepseek-v4.1-flash",
      contextWindowLimit: ONE_MILLION,
    });
    cm.recordActualPromptUsage(500_000);
    expect(cm.getCalibrationRatio()).toBe(1);
  });

  it("lets the live working-limit override win over the auto cap", () => {
    const cm = new ContextManager({
      model: "deepseek-v4.1-flash",
      contextWindowLimit: ONE_MILLION,
    });
    cm.setWorkingLimit(500_000);
    expect(cm.getAdaptiveThreshold()).toBe(500_000);
    cm.setWorkingLimit(0);
    expect(cm.getAdaptiveThreshold()).toBe(300_000);
  });
});

describe("chunked summary planning", () => {
  const makeMessages = (count: number, cost: number): Message[] =>
    Array.from({ length: count }, (_, i) => ({
      role: i % 2 === 0 ? "user" : "assistant",
      content: `message ${i}`,
      timestamp: i,
    }));

  it("covers every message exactly once", () => {
    const messages = makeMessages(9, 1_000);
    const chunks = planSummaryChunks(messages, () => 1_000, 3_000);
    expect(chunks.map((chunk) => chunk.length)).toEqual([3, 3, 3]);
    expect(chunks.flat()).toEqual(messages);
  });

  it("keeps an oversized single message in its own chunk", () => {
    const messages = makeMessages(3, 1_000);
    const chunks = planSummaryChunks(
      messages,
      (message) => (message.timestamp === 1 ? 50_000 : 1_000),
      10_000
    );
    expect(chunks.flat()).toEqual(messages);
    expect(chunks.some((chunk) => chunk.length === 1 && chunk[0].timestamp === 1)).toBe(true);
  });

  it("returns no chunks for no messages", () => {
    expect(planSummaryChunks([], () => 1, 1_000)).toEqual([]);
  });

  it("formats tool calls and truncates oversized input with a marker", () => {
    const message: Message = {
      role: "assistant",
      content: "read the file",
      toolCalls: [{ id: "1", name: "read_file", args: { path: "/a.txt" } }],
      timestamp: 1,
    };
    expect(formatSummaryInput([message])).toContain("[Tool Calls]: read_file");

    const oversized = formatSummaryInput([message], 10);
    expect(oversized.length).toBeLessThan(120);
    expect(oversized).toContain("omitted for summary input");
  });
});

describe("recent-message retention", () => {
  const messages: Message[] = Array.from({ length: 10 }, (_, i) => ({
    role: "user",
    content: `m${i}`,
    timestamp: i,
  }));

  it("keeps at least the minimum", () => {
    expect(selectRecentKeepCount(messages, () => 100, 3, 10)).toBe(3);
  });

  it("uses the whole budget for recent raw history", () => {
    expect(selectRecentKeepCount(messages, () => 100, 3, 500)).toBe(5);
    expect(selectRecentKeepCount(messages, () => 100, 3, 1_000)).toBe(10);
  });

  it("falls back to the minimum when no budget is available", () => {
    expect(selectRecentKeepCount(messages, () => 100, 4, 0)).toBe(4);
    expect(selectRecentKeepCount([], () => 100, 4, 1_000)).toBe(0);
  });
});
