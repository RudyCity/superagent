import { describe, expect, it } from "vitest";
import {
  SUBAGENT_DEADLINE_NUDGE_RATIO,
  buildDeadlineNudge,
  buildSubagentTimeoutMessage,
  clipPartialReport,
} from "../src/core/tools/subagentBudget.js";

describe("subagent budget messaging", () => {
  it("nudges a worker with the remaining budget, its identity, and a stop instruction", () => {
    const nudge = buildDeadlineNudge({ typeName: "reviewer", role: "Memory Correctness Auditor", budgetMs: 1_500_000 });

    expect(nudge).toContain("[SUBAGENT_DEADLINE]");
    expect(nudge).toContain(`${Math.round(SUBAGENT_DEADLINE_NUDGE_RATIO * 100)}%`);
    expect(nudge).toContain("1500000ms");
    expect(nudge).toContain('"reviewer"');
    expect(nudge).toContain("Memory Correctness Auditor");
    expect(nudge).toContain("STOP exploring");
    expect(nudge).toContain("partial verified report");
  });

  it("keeps the timeout failure but salvages the partial report and names the recovery step", () => {
    const message = buildSubagentTimeoutMessage({
      typeName: "reviewer",
      role: "Memory Correctness Auditor",
      subagentId: "62kis88",
      budgetMs: 1_500_000,
      partialReport: "src/core/memoryLifecycle.ts:180 retention TTL compares ISO strings to Date.now",
      retryTimeoutMs: 3_000_000,
    });

    expect(message).toContain("timed out after 1500000ms");
    expect(message).toContain("62kis88");
    expect(message).toContain("Partial findings captured before abort (UNVERIFIED):");
    expect(message).toContain("retention TTL compares ISO strings");
    expect(message).toContain("timeoutMs 3000000");
    expect(message).toContain("read({ filePaths: [{ path, offset, limit }] })");
  });

  it("says explicitly when nothing was salvaged", () => {
    const message = buildSubagentTimeoutMessage({
      typeName: "reviewer",
      role: "Auditor",
      subagentId: "abc1234",
      budgetMs: 600_000,
    });

    expect(message).toContain("Partial findings: none");
    expect(message).toContain("a larger timeoutMs");
  });

  it("bounds the salvaged report so a huge transcript cannot flood the parent", () => {
    const huge = "x".repeat(10_000);
    const clipped = clipPartialReport(huge);

    expect(clipped.length).toBeLessThan(5_000);
    expect(clipped).toContain("[partial report truncated]");
  });
});
