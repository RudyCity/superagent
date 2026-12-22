import { describe, it, expect, afterEach, vi } from "vitest";

vi.mock("ai", () => ({
  generateText: vi.fn(async () => ({ text: "LLM summary of earlier conversation." })),
}));
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Conversation, type Message } from "../src/core/conversation.js";
import { SummarizationStrategy } from "../src/core/context/strategies/SummarizationStrategy.js";

const MARKER = (originalChars: number) =>
  `\n[truncated \u2014 structured tool result: ${originalChars} characters; original may be unavailable]`;

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

function toolMessage(result: string, index: number): Message {
  return {
    role: "tool",
    content: "",
    timestamp: index + 1,
    toolResults: [{ toolCallId: `c${index}`, name: "read", result }],
  };
}

describe("pruneToTokenLimit field truncation + ledger", () => {
  it("shrinks a single huge tool result that splicing cannot remove", () => {
    const conv = new Conversation();
    conv.addUserMessage("investigate the bug");
    conv.addAssistantMessage("reading", [{ id: "c0", name: "read", args: { filePath: "src/a.ts" } }]);
    conv.addMessage({
      role: "tool",
      content: "",
      timestamp: Date.now(),
      toolResults: [{ toolCallId: "c0", name: "read", result: "Z".repeat(100_000) }],
    });

    conv.pruneToTokenLimit(1000);

    const toolMsg = conv.getMessages().find((m) => m.role === "tool");
    const result = toolMsg!.toolResults![0].result as string;
    expect(result.length).toBeLessThan(5_000);
    expect(result).toContain("100000 characters");
    expect(conv.getTokenEstimate()).toBeLessThanOrEqual(1000);
  });

  it("persists evicted work state to the work ledger", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "prune-ledger-"));
    roots.push(root);
    const historyPath = path.join(root, "sess-test.json");
    fs.writeFileSync(historyPath, "", "utf-8");

    const conv = new Conversation();
    (conv as any).sessionHistoryFilePath = historyPath;
    conv.addUserMessage("fix the login bug in src/auth.ts");
    for (let i = 0; i < 6; i++) {
      conv.addAssistantMessage(`step ${i}`, [{ id: `c${i}`, name: "read", args: { filePath: `src/f${i}.ts` } }]);
      conv.addMessage({
        role: "tool",
        content: "",
        timestamp: Date.now() + i,
        toolResults: [{ toolCallId: `c${i}`, name: "read", result: "y".repeat(8000) }],
      });
    }

    conv.pruneToTokenLimit(500);

    const ledgerPath = `${historyPath}.ledger.md`;
    expect(fs.existsSync(ledgerPath)).toBe(true);
    const ledger = fs.readFileSync(ledgerPath, "utf-8");
    expect(ledger).toContain("Work ledger");
  });
});

describe("SummarizationStrategy raw-aware retention", () => {
  it("evicts stripped-preview tool results that live-only budgeting would keep", async () => {
    const messages: Message[] = [
      { role: "user", content: "investigate the bug", timestamp: 1000 },
    ];
    for (let i = 0; i < 12; i++) {
      messages.push(toolMessage("p".repeat(200) + MARKER(50_000), i));
      messages.push({ role: "assistant", content: `step ${i} done`, timestamp: 2000 + i });
    }

    const strategy = new SummarizationStrategy({ model: { modelId: "stub-summary-model" } });
    const result = await strategy.execute(messages, {
      tokenBudget: 14_000,
      preserveRecent: 20,
    } as any);

    const keptToolResults = result.messages.flatMap((m) => m.toolResults ?? []);
    const keptMarkers = keptToolResults.filter((tr) =>
      typeof tr.result === "string" && tr.result.includes("[truncated")
    );
    expect(keptMarkers.length).toBeLessThanOrEqual(2);
  });
});
