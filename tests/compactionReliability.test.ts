import { describe, expect, it, vi } from "vitest";
import type { Message } from "../src/core/conversation.js";
import { ContextManager } from "../src/core/context/ContextManager.js";
import { SummarizationStrategy } from "../src/core/context/strategies/SummarizationStrategy.js";
import { HistoryCompactor } from "../src/core/agent/HistoryCompactor.js";

vi.mock("ai", () => ({
  // Echo the legacy decision back when present in the material, mimicking a
  // real summarizer rolling previous summaries forward.
  generateText: vi.fn(async (opts: any) => {
    const material = JSON.stringify(opts?.messages ?? opts?.prompt ?? "");
    return {
      text: material.includes("use Bun only")
        ? "Legacy decision: use Bun only; API endpoints must be tenant scoped."
        : "LLM summary of earlier conversation.",
    };
  }),
}));

const STUB_LLM_MODEL = { modelId: "stub-summary-model" };

const user = (content: string, timestamp: number): Message => ({ role: "user", content, timestamp });
const assistant = (content: string, timestamp: number): Message => ({ role: "assistant", content, timestamp });
const summaryCount = (messages: Message[]) => messages.filter((m) => String(m.content).startsWith("[System Conversation Summary]")).length;

describe("compaction reliability regressions", () => {
  it("retains old decisions after two summarization rounds without stacking summaries", async () => {
    const strategy = new SummarizationStrategy({ model: STUB_LLM_MODEL });
    const history: Message[] = [
      user("[System Conversation Summary]: Legacy decision: use Bun only; API endpoints must be tenant scoped.", 1),
      ...Array.from({ length: 12 }, (_, i) => assistant("Earlier tool output " + i, i + 2)),
      user("Complete tenant-safe billing migrations", 14),
    ];
    const first = await strategy.execute(history, { preserveRecent: 4, tokenBudget: 2000 });
    expect(summaryCount(first.messages)).toBe(1);
    expect(String(first.messages[0].content)).toContain("use Bun only");
    expect(first.messages.some((m) => m.role === "user" && String(m.content).includes("billing migrations"))).toBe(true);

    const second = await strategy.execute([
      ...first.messages,
      ...Array.from({ length: 10 }, (_, i) => assistant("Another status " + i, 20 + i)),
      user("Continue verification", 40),
    ], { preserveRecent: 4, tokenBudget: 2000 });
    expect(summaryCount(second.messages)).toBe(1);
    expect(String(second.messages[0].content)).toContain("use Bun only");
    expect(second.messages.at(-1)?.content).toBe("Continue verification");
  });

  it("does not swallow AbortError and replace history using emergency recovery", async () => {
    const manager = new ContextManager({ model: "test", llmModel: STUB_LLM_MODEL, contextWindowLimit: 1200 });
    const controller = new AbortController();
    const interrupted = new Error("Compaction cancelled");
    interrupted.name = "AbortError";
    const strategy = {
      name: "abort-test",
      canHandle: () => true,
      execute: vi.fn(async () => { controller.abort(); throw interrupted; }),
      estimateCost: () => ({ tokens: 0, time: 0, apiCalls: 0 }),
    };
    const original = [user("Critical task still running", 1), assistant("In progress", 2)];
    await expect(manager.compact(original, strategy, controller.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(original[0].content).toBe("Critical task still running");
    expect(manager.getState()).toBe("IDLE");
  });

  it("does not resolve an LLM or persist anything for below-threshold requests", async () => {
    const manager = new ContextManager({ model: "test", llmModel: STUB_LLM_MODEL, contextWindowLimit: 100000 });
    const getModel = vi.fn(() => { throw new Error("must not resolve model"); });
    const saveHistory = vi.fn();
    const conversation = {
      getContextManager: () => manager,
      getMessages: () => [user("Hello", 1)],
      updateContextManagerLLM: vi.fn(),
      replaceMessages: vi.fn(),
    };
    const agent = { conversation, getModel, saveHistory, writeToLogFile: vi.fn() } as any;
    await HistoryCompactor.contextManagerCompact(agent);
    expect(getModel).not.toHaveBeenCalled();
    expect(saveHistory).not.toHaveBeenCalled();
    manager.dispose();
  });

  it("keeps the latest user instruction across emergency pruning after many tool results", async () => {
    const { Conversation } = await import("../src/core/conversation.js");
    const conversation = new Conversation();
    const messages: Message[] = [user("[System Conversation Summary]: Previous work", 1),
      user("Important current request: fix subscription renewal", 2)];
    for (let i = 0; i < 10; i++) {
      const id = "call-" + i;
      messages.push({
        role: "assistant", content: "Calling tool", timestamp: 10 + i * 2,
        toolCalls: [{ id, name: "run_command", args: { command: "status" } }],
      });
      messages.push({
        role: "tool", content: "", timestamp: 11 + i * 2,
        toolResults: [{ toolCallId: id, name: "run_command", result: "x".repeat(500) }],
      });
    }
    messages.push(assistant("Verification response", 60), assistant("Final status", 61));
    conversation.replaceMessages(messages);
    conversation.pruneToTokenLimit(120);
    const remaining = conversation.getMessages();
    expect(remaining.some((m) => m.role === "user" &&
      String(m.content).includes("subscription renewal"))).toBe(true);
    expect(conversation.getTokenEstimate()).toBeLessThanOrEqual(120);
    expect(remaining.at(-1)?.content).toBe("Final status");
  });

  it("does not start compaction when the request was already cancelled", async () => {
    const manager = new ContextManager({ model: "test", llmModel: STUB_LLM_MODEL, contextWindowLimit: 1200 });
    const controller = new AbortController();
    controller.abort();
    const execute = vi.fn();
    await expect(manager.compact([user("Preserve this request", 1)], {
      name: "should-not-run",
      canHandle: () => true,
      execute,
      estimateCost: () => ({ tokens: 0, time: 0, apiCalls: 0 }),
    }, controller.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(execute).not.toHaveBeenCalled();
    manager.dispose();
  });

  it("recognizes normal, legacy and emergency summary labels", async () => {
    const { isCompactionSummaryText } = await import("../src/core/context/CompactionStrategy.js");
    expect(isCompactionSummaryText("[System Conversation Summary]: decisions")).toBe(true);
    expect(isCompactionSummaryText("[System Conversation Summary of older turns]: note")).toBe(true);
    expect(isCompactionSummaryText("[Emergency Summary - Context Pruned]: note")).toBe(true);
    expect(isCompactionSummaryText("Normal user request")).toBe(false);
  });
});
