import { describe, it, expect } from "vitest";
import { executeToolCall } from "../src/core/permissions.js";
import { agentLocalStorage } from "../src/core/agentLocalStorage.js";

/**
 * The 'ask' mode is documented as read-only. These tests pin that the promise is
 * enforced at execution time, not merely described in the system prompt.
 */
function withAgent<T>(agent: { activeModeOverride?: string }, fn: () => Promise<T>): Promise<T> {
  return agentLocalStorage.run(agent as any, fn);
}

describe("ask mode tool enforcement", () => {
  it("blocks a mutating tool while in ask mode", async () => {
    const res = await withAgent({ activeModeOverride: "ask" }, () =>
      executeToolCall({ id: "c1", name: "write_to_file", args: {} } as any, process.cwd()),
    );
    expect(res.isError).toBe(true);
    expect(res.result).toContain("blocked");
    expect(res.result).toContain("ask");
  });

  it("blocks run_command while in ask mode", async () => {
    const res = await withAgent({ activeModeOverride: "ask" }, () =>
      executeToolCall({ id: "c2", name: "run_command", args: { command: "echo hi" } } as any, process.cwd()),
    );
    expect(res.isError).toBe(true);
    expect(res.result).toContain("blocked");
  });

  it("allows a read-only tool while in ask mode", async () => {
    const res = await withAgent({ activeModeOverride: "ask" }, () =>
      executeToolCall({ id: "c3", name: "list_tools", args: {} } as any, process.cwd()),
    );
    // Must not be the mode refusal; the tool itself may still error for other reasons.
    expect(res.result).not.toContain("blocked because the agent is in 'ask' mode");
  });

  it("does not block mutating tools outside ask mode", async () => {
    const res = await withAgent({ activeModeOverride: "implement" }, () =>
      executeToolCall({ id: "c4", name: "write_to_file", args: {} } as any, process.cwd()),
    );
    expect(res.result).not.toContain("blocked because the agent is in 'ask' mode");
  });

  it("does not block when no agent context is present", async () => {
    const res = await executeToolCall(
      { id: "c5", name: "write_to_file", args: {} } as any,
      process.cwd(),
    );
    expect(res.result).not.toContain("blocked because the agent is in 'ask' mode");
  });
});
