import { describe, it, expect, vi, afterEach } from "vitest";
import { Agent } from "../src/core/agent.js";
import { defineSubagentTool, invokeSubagentTool } from "../src/core/tools/subagentTools.js";

/**
 * Agent work has no known duration, so a subagent must never be killed by an
 * implicit wall-clock ceiling. Only a caller-supplied `timeoutMs` may impose
 * one; the parent abort signal and explicit cancellation remain the ways to
 * stop a worker early.
 */
describe("subagent wall-clock policy", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("documents timeoutMs as opt-in with no default ceiling", () => {
    const properties = invokeSubagentTool.parameters.properties as Record<string, any>;
    expect(properties.timeoutMs.description).toMatch(/OPTIONAL/);
    expect(properties.timeoutMs.description).toMatch(/no default/);
  });

  it("keeps waiting for a worker that outlives the retired 20-minute default", async () => {
    await defineSubagentTool.execute(
      { name: "researcher-no-deadline", description: "desc", systemPrompt: "system" },
      process.cwd()
    );
    // A worker that never reports: only a deadline could settle this wait.
    vi.spyOn(Agent.prototype, "sendMessage").mockImplementation(() => new Promise<any>(() => {}));

    vi.useFakeTimers();
    let settled = false;
    const pending = (invokeSubagentTool.execute(
      {
        typeName: "researcher-no-deadline",
        role: "researcher",
        prompt: "long audit",
        mode: "inline",
      },
      process.cwd()
    ) as Promise<string>).then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      }
    );

    // Advance well past the old implicit ceiling (20 minutes).
    await vi.advanceTimersByTimeAsync(21 * 60 * 1000);
    await Promise.resolve();

    expect(settled).toBe(false);
    // The wait stays pending forever on purpose; never await it.
    void pending;
  });
});
