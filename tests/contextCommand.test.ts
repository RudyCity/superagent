import { describe, expect, it, vi } from "vitest";

vi.mock("ai", () => ({
  generateText: vi.fn(async () => ({ text: "LLM summary of earlier conversation." })),
}));
import { ContextManager } from "../src/core/context/ContextManager.js";
import { contextCommand } from "../src/core/commands/contextCommand.js";
import type { Message } from "../src/core/conversation.js";

function fakeContext(agent: unknown): { lines: string[]; ctx: any } {
  const lines: string[] = [];
  return {
    lines,
    ctx: {
      agent,
      addLine: (line: { content: string }) => lines.push(line.content),
      exit: () => {},
    },
  };
}

describe("/context telemetry", () => {
  it("reports window, working set, calibration and the last compaction", () => {
    const cm = new ContextManager({ model: "gpt-4o", contextWindowLimit: 128_000 });
    const messages: Message[] = [
      { role: "user", content: "hello", timestamp: 1 },
    ];
    const agent = {
      getModel: () => ({ modelId: "gpt-4o" }),
      getContextManager: () => cm,
      getHistory: () => ({ getMessages: () => messages }),
    };
    const { lines, ctx } = fakeContext(agent);

    contextCommand.execute("", ctx);
    const output = lines.join("\n");

    expect(output).toContain("CONTEXT TELEMETRY");
    expect(output).toContain("Window            : 128,000 tokens");
    expect(output).toContain("Compaction at");
    expect(output).toContain("Token calibration : ×1.00");
    expect(output).toContain("Last compaction   : none this session");
  });

  it("refuses cleanly before the ContextManager exists", () => {
    const { lines, ctx } = fakeContext(null);
    contextCommand.execute("", ctx);
    expect(lines.join("\n")).toContain("ContextManager not initialized");
  });
});

describe("compaction telemetry recording", () => {
  it("records duration and token movement for the last compaction", async () => {
    const cm = new ContextManager({ model: "gpt-4o", llmModel: { modelId: "stub-summary-model" }, contextWindowLimit: 10_000 });
    const messages: Message[] = [];
    for (let i = 0; i < 50; i++) {
      messages.push({
        role: i % 2 === 0 ? "user" : "assistant",
        content: `Message ${i}: ` + "T".repeat(300),
        timestamp: 1_000 + i,
      });
    }

    await cm.compact(messages);
    const telemetry = cm.getLastCompactionTelemetry();

    expect(telemetry).not.toBeNull();
    expect(telemetry!.tokensBefore).toBeGreaterThan(telemetry!.tokensAfter);
    expect(telemetry!.messagesBefore).toBe(messages.length);
    expect(telemetry!.durationMs).toBeGreaterThanOrEqual(0);
  });

  it("resets calibration when the model (and tokenizer) changes", () => {
    const cm = new ContextManager({ model: "gpt-4o", contextWindowLimit: 1_048_576 });
    cm.recordPromptEstimate(100_000);
    cm.recordActualPromptUsage(150_000);
    expect(cm.getCalibrationRatio()).toBeGreaterThan(1);

    cm.setModel("deepseek-v4.1-flash");
    expect(cm.getCalibrationRatio()).toBe(1);
  });
});
