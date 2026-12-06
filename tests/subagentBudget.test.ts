import { describe, expect, it } from "vitest";
import {
  SUBAGENT_CONTEXT_SNIPPET_CHARS,
  SUBAGENT_DEADLINE_NUDGE_RATIO,
  buildDeadlineNudge,
  buildStallNudge,
  buildSubagentStallMessage,
  buildSubagentTaskBrief,
  buildSubagentTimeoutMessage,
  canSpawnSubagent,
  clipPartialReport,
  evaluateSubagentStall,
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

describe("subagent progress watchdog", () => {
  const minute = 60_000;

  it("stays quiet while the worker is active", () => {
    const now = 10_000_000;
    expect(evaluateSubagentStall({ now, lastActivityAt: now - minute }).state).toBe("ok");
  });

  it("warns after the warn threshold and aborts after the abort threshold", () => {
    const now = 10_000_000;
    expect(evaluateSubagentStall({ now, lastActivityAt: now - 11 * minute }).state).toBe("warn");
    const abort = evaluateSubagentStall({ now, lastActivityAt: now - 21 * minute });
    expect(abort.state).toBe("abort");
    expect(abort.reason).toContain("no agent activity");
  });

  it("treats a running tool as legitimate work until the tool grace expires", () => {
    const now = 10_000_000;
    expect(
      evaluateSubagentStall({ now, lastActivityAt: now - 30 * minute, pendingToolStartedAt: now - 5 * minute }).state
    ).toBe("ok");
    const stalled = evaluateSubagentStall({
      now,
      lastActivityAt: now - 30 * minute,
      pendingToolStartedAt: now - 46 * minute,
    });
    expect(stalled.state).toBe("abort");
    expect(stalled.reason).toContain("tool call has been in flight");
  });

  it("renders a nudge and a stall failure that keep the partial report", () => {
    const nudge = buildStallNudge({ typeName: "researcher", role: "Mapper", idleMs: 12 * minute });
    expect(nudge).toContain("[SUBAGENT_STALL]");
    expect(nudge).toContain("12 minutes");
    expect(nudge).toContain('"researcher"');

    const message = buildSubagentStallMessage({
      typeName: "researcher",
      role: "Mapper",
      subagentId: "abc1234",
      idleMs: 21 * minute,
      partialReport: "src/core/team/teamStore.ts:120 claim race found",
    });
    expect(message).toContain("progress watchdog");
    expect(message).toContain("21 minutes");
    expect(message).toContain("Partial findings captured before abort (UNVERIFIED):");
    expect(message).toContain("teamStore.ts:120");
  });
});

describe("subagent spawn capacity and handoff", () => {
  it("allows spawning below the cap and refuses at the cap", () => {
    expect(canSpawnSubagent(0)).toEqual({ ok: true, activeCount: 0, max: 6 });
    expect(canSpawnSubagent(5).ok).toBe(true);
    expect(canSpawnSubagent(6)).toEqual({ ok: false, activeCount: 6, max: 6 });
    expect(canSpawnSubagent(9, 3)).toEqual({ ok: false, activeCount: 9, max: 3 });
  });

  it("renders acceptance criteria and parent context as a task brief", () => {
    const brief = buildSubagentTaskBrief({
      acceptance: ["every finding cites file:line", "no source edits"],
      context: "Audit the memory subsystem; reviewer found a TTL bug earlier.",
    });
    expect(brief).toContain("## TASK BRIEF");
    expect(brief).toContain("Acceptance criteria");
    expect(brief).toContain("- every finding cites file:line");
    expect(brief).toContain("reviewer found a TTL bug");
    expect(buildSubagentTaskBrief({})).toBe("");
  });

  it("raises the inherited-context budget to 6000 characters", () => {
    expect(SUBAGENT_CONTEXT_SNIPPET_CHARS).toBe(6_000);
  });
});
