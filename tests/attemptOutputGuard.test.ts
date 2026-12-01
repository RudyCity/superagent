import { describe, expect, it } from "vitest";
import {
  snapshotAttemptOutput,
  discardInterruptedAttemptOutput,
  describeDiscardedOutput,
} from "../src/core/agent/attemptOutputGuard.js";

type FakeToolCall = { id: string };

describe("discardInterruptedAttemptOutput", () => {
  it("rolls back text and reasoning emitted by the interrupted attempt", () => {
    const snapshot = snapshotAttemptOutput("Committed answer.", undefined, 0);

    const discarded = discardInterruptedAttemptOutput(
      "Committed answer.The half-written retry text",
      "thinking...",
      [] as FakeToolCall[],
      snapshot,
    );

    expect(discarded).not.toBeNull();
    expect(discarded!.text).toBe("Committed answer.");
    expect(discarded!.reasoning).toBeUndefined();
    expect(discarded!.discardedChars).toBe("The half-written retry text".length + "thinking...".length);
    expect(discarded!.discardedToolCalls).toBe(0);
  });

  it("keeps the tool calls that existed before the attempt", () => {
    const earlier: FakeToolCall = { id: "call-1" };
    const snapshot = snapshotAttemptOutput("", undefined, 1);

    const discarded = discardInterruptedAttemptOutput("", undefined, [earlier, { id: "call-2" }, { id: "call-3" }], snapshot);

    expect(discarded!.toolCalls).toEqual([earlier]);
    expect(discarded!.discardedToolCalls).toBe(2);
    expect(discarded!.discardedChars).toBe(0);
  });

  it("returns null when the attempt emitted nothing, so a bare socket drop stays quiet", () => {
    const snapshot = snapshotAttemptOutput("Committed answer.", "prior thoughts", 2);
    expect(discardInterruptedAttemptOutput("Committed answer.", "prior thoughts", [{ id: "a" }, { id: "b" }], snapshot)).toBeNull();
  });

  it("stays a no-op when an attempt produced less than the snapshot", () => {
    const snapshot = snapshotAttemptOutput("a longer committed answer", "longer thoughts", 3);
    // Clamped counts mean nothing was appended, so there is nothing to roll back.
    expect(discardInterruptedAttemptOutput("short", "t", [], snapshot)).toBeNull();
  });
});

describe("describeDiscardedOutput", () => {
  it("names only what was actually discarded", () => {
    expect(describeDiscardedOutput(512, 0)).toBe("512 chars");
    expect(describeDiscardedOutput(0, 1)).toBe("1 tool call");
    expect(describeDiscardedOutput(0, 3)).toBe("3 tool calls");
    expect(describeDiscardedOutput(64, 2)).toBe("64 chars and 2 tool calls");
  });
});
