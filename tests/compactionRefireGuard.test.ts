import { describe, it, expect, vi } from "vitest";

vi.mock("ai", () => ({
  generateText: vi.fn(async () => ({ text: "LLM summary of earlier conversation." })),
}));

const STUB_LLM_MODEL = { modelId: "stub-summary-model" };
import { ContextManager } from "../src/core/context/ContextManager.js";
import { Message } from "../src/core/conversation.js";

function buildMessages(count = 100): Message[] {
  const messages: Message[] = [];
  for (let i = 0; i < count; i++) {
    messages.push({
      role: i % 2 === 0 ? "user" : "assistant",
      content: "A".repeat(1000),
      timestamp: 1000 + i,
    });
  }
  return messages;
}

describe("ContextManager post-compaction re-fire guard", () => {
  it("reports post-compaction-unchanged immediately after a compaction", async () => {
    const manager = new ContextManager({ model: "test-model", llmModel: STUB_LLM_MODEL, contextWindowLimit: 20_000 });
    const messages = buildMessages();
    expect(manager.shouldCompact(messages).shouldCompact).toBe(true);

    const result = await manager.compact(messages);

    const decision = manager.shouldCompact(result.messages);
    expect(decision.shouldCompact).toBe(false);
    expect(decision.reason).toBe("post-compaction-unchanged");
  });

  it("fires again once the conversation materially grows in message count", async () => {
    const manager = new ContextManager({ model: "test-model", llmModel: STUB_LLM_MODEL, contextWindowLimit: 20_000 });
    const result = await manager.compact(buildMessages());

    const grown: Message[] = [...result.messages];
    for (let i = 0; i < 20; i++) {
      grown.push({ role: "user", content: "B".repeat(4000), timestamp: 9000 + i });
    }

    expect(manager.shouldCompact(grown).shouldCompact).toBe(true);
  });

  it("releases the guard when raw size grows past the fingerprint despite few new messages", async () => {
    const manager = new ContextManager({ model: "test-model", llmModel: STUB_LLM_MODEL, contextWindowLimit: 20_000 });
    const result = await manager.compact(buildMessages());

    const grown: Message[] = [
      ...result.messages,
      {
        role: "tool",
        content: "",
        timestamp: 9999,
        toolResults: [{
          toolCallId: "big",
          name: "read",
          result: `${"preview ".repeat(20)}\n[truncated \u2014 structured tool result: 200000 characters; original may be unavailable]`,
        }],
      },
    ];

    expect(manager.shouldCompact(grown).shouldCompact).toBe(true);
  });
});
