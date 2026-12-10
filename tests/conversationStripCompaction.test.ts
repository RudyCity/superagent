import { describe, it, expect } from "vitest";
import { Conversation, type Message } from "../src/core/conversation.js";
import { TokenTracker } from "../src/core/context/TokenTracker.js";
import { ContextManager } from "../src/core/context/ContextManager.js";

const MARKER = (originalChars: number) =>
  `\n[truncated \u2014 structured tool result: ${originalChars} characters; original may be unavailable]`;

function toolMessage(result: string, index: number): Message {
  return {
    role: "tool",
    content: "",
    timestamp: index + 1,
    toolResults: [{ toolCallId: `c${index}`, name: "read", result }],
  };
}

describe("stripped tool-result accounting", () => {
  it("recovers removed tokens from the preview marker without inflating total", () => {
    const preview = "x".repeat(500) + MARKER(20_000);
    const tracker = new TokenTracker("test-model");
    const breakdown = tracker.estimateTokensForAll([toolMessage(preview, 0)]);

    expect(breakdown.strippedTokens).toBe(Math.ceil((20_000 - preview.length) / 4));
    // total measures what will be sent: only the preview itself, not the original.
    expect(breakdown.total).toBeLessThan(1_000);
    expect(breakdown.toolResults).toBe(breakdown.total);
  });

  it("counts nothing for untruncated results", () => {
    const tracker = new TokenTracker("test-model");
    const breakdown = tracker.estimateTokensForAll([toolMessage("short result", 0)]);
    expect(breakdown.strippedTokens).toBe(0);
  });

  it("makes shouldCompact fire on raw size even when the live estimate is tiny", () => {
    const cm = new ContextManager({ model: "test-model", contextWindowLimit: 20_000 });
    // Threshold for a 20k window is 16,000 (pre-emptive band starts at 12,800).
    // Ten previews of 600 chars look like ~2k tokens live, but each stands for
    // a 20,000-char original: raw-equivalent size is ~50k tokens.
    const strippedMessages: Message[] = Array.from({ length: 10 }, (_, i) =>
      toolMessage("y".repeat(520) + MARKER(20_000), i)
    );
    const decision = cm.shouldCompact(strippedMessages);
    expect(decision.shouldCompact).toBe(true);
    expect(decision.reason).toContain("threshold-exceeded");

    // Control: identical previews without the marker carry no stripped tokens.
    const control = strippedMessages.map((m, i) => toolMessage("y".repeat(520), i));
    const controlDecision = cm.shouldCompact(control);
    expect(controlDecision.shouldCompact).toBe(false);
    expect(controlDecision.reason).toBe("below-threshold");
  });

  it("Conversation stripping ages read results into previews that the tracker can account", () => {
    const conv = new Conversation();
    conv.addUserMessage("investigate the bug");
    const bigResult = (n: number) =>
      Array.from({ length: 300 }, (_, i) => `line ${i} of file ${n} with some content`).join("\n");

    for (let cycle = 0; cycle < 5; cycle++) {
      const result = bigResult(cycle);
      conv.addAssistantMessage("reading", [{ id: `c${cycle}`, name: "read", args: { filePath: `src/f${cycle}.ts` } }]);
      conv.addMessage({
        role: "tool",
        content: "",
        timestamp: Date.now() + cycle,
        toolResults: [{ toolCallId: `c${cycle}`, name: "read", result }],
      });
    }

    const messages = conv.getMessages();
    const toolMsgs = messages.filter((m) => m.role === "tool");
    expect(toolMsgs.length).toBe(5);
    // Oldest results have been aged into previews by stripOldToolResults.
    expect(toolMsgs[0].toolResults![0].result).toContain("[truncated");
    expect(toolMsgs[0].toolResults![0].result.length).toBeLessThan(bigResult(0).length);

    const tracker = new TokenTracker("test-model");
    const breakdown = tracker.estimateTokensForAll(messages);
    expect(breakdown.strippedTokens).toBeGreaterThan(1_000);
    // Raw-equivalent size must exceed the live (stripped) estimate materially.
    expect(breakdown.total + breakdown.strippedTokens).toBeGreaterThan(breakdown.total * 1.5);
  });
});
