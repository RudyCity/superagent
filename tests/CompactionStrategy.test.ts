import { describe, it, expect, vi } from "vitest";

vi.mock("ai", () => ({
  generateText: vi.fn(async () => ({ text: "LLM summary of earlier conversation." })),
}));

const STUB_LLM_MODEL = { modelId: "stub-summary-model" };
import {
  CompactionStrategy,
  CompactionContext,
} from "../src/core/context/CompactionStrategy.js";
import { SummarizationStrategy } from "../src/core/context/strategies/SummarizationStrategy.js";
import { Message } from "../src/core/conversation.js";

function contextWith(messages: Message[], tokenBudget = 1000): CompactionContext {
  return { messages, tokenBudget };
}

describe("CompactionStrategy", () => {
  it("should define strategy interface", () => {
    const strategy: CompactionStrategy = {
      name: "test",
      canHandle: () => true,
      execute: async () => ({ messages: [], metadata: {} }),
      estimateCost: () => ({ tokens: 0, time: 0, apiCalls: 0 }),
    };

    expect(strategy.name).toBe("test");
  });

  it("should execute summarization strategy", async () => {
    const strategy = new SummarizationStrategy({ model: STUB_LLM_MODEL });
    const messages: Message[] = [];
    for (let i = 0; i < 30; i++) {
      messages.push({
        role: i % 2 === 0 ? "user" : "assistant",
        content: `Message ${i}`,
        timestamp: Date.now() + i,
      });
    }

    expect(strategy.canHandle(contextWith(messages))).toBe(true);

    const result = await strategy.execute(messages, { preserveRecent: 10 });
    expect(result.messages.length).toBeLessThan(messages.length);
    expect(result.metadata.strategy).toBe("summarization");
    expect(result.metadata.summary).toBeDefined();
  });

  it("summarization should handle small contexts", () => {
    const strategy = new SummarizationStrategy({ model: STUB_LLM_MODEL });
    const smallContext = contextWith([{ role: "user", content: "Hi", timestamp: 1 }]);
    expect(strategy.canHandle(smallContext)).toBe(true);
  });

  it("should prevent starting kept slice with tool message after token budget pruning", async () => {
    const strategy = new SummarizationStrategy({ model: STUB_LLM_MODEL });
    const messages: Message[] = [
      { role: "user", content: "User 1", timestamp: 1 },
      { role: "assistant", content: "a".repeat(800), timestamp: 2 },
      {
        role: "tool",
        content: "",
        toolResults: [{ toolCallId: "c1", name: "t1", result: "t1 result" }],
        timestamp: 3,
      },
      { role: "user", content: "User 2", timestamp: 4 },
    ];

    const result = await strategy.execute(messages, {
      preserveRecent: 3,
      tokenBudget: 900,
    });

    const kept = result.messages.slice(1);
    expect(kept[0].role).not.toBe("tool");
    expect(kept[0].content).toBe("User 2");
  });
});
