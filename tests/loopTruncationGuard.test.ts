import { describe, expect, it } from "vitest";
import { ProgressLedger, READ_STAGNATION_HINT } from "../src/core/agent/loop/ProgressLedger.js";
import {
  isTruncatedOutput,
  shouldRetryTruncatedOutput,
  MAX_TRUNCATED_OUTPUT_RETRIES,
} from "../src/core/agent/loop/EndClassifier.js";

/** Progressive read: a brand-new file each step, so every outcome is new information. */
function readStep(i: number) {
  return {
    calls: [{ id: `call-${i}`, name: "read", args: { path: `src/file-${i}.ts` } }],
    results: [{ toolCallId: `call-${i}`, name: "read", result: `content chunk ${i}` }],
  };
}

/** Repeatable read: arguments differ every step, but the outcome cycles through `outcomes`. */
function cycleStep(i: number, outcomes: string[]) {
  return {
    calls: [{ id: `call-${i}`, name: "read", args: { path: `src/file-${i}.ts`, offset: i } }],
    results: [{ toolCallId: `call-${i}`, name: "read", result: outcomes[i % outcomes.length] }],
  };
}

function hintOf(decision: ReturnType<ProgressLedger["recordToolStep"]>): string | undefined {
  return decision.action === "continue" ? decision.hint : undefined;
}

describe("output-truncation guard helpers", () => {
  it("treats finishReason=length with no tool call as truncated, not final", () => {
    expect(isTruncatedOutput("length", 0)).toBe(true);
  });

  it("does not flag truncated-looking text that produced a complete tool call", () => {
    expect(isTruncatedOutput("length", 2)).toBe(false);
  });

  it("does not flag normal finishes", () => {
    expect(isTruncatedOutput("stop", 0)).toBe(false);
    expect(isTruncatedOutput("tool-calls", 0)).toBe(false);
    expect(isTruncatedOutput(undefined, 0)).toBe(false);
    expect(isTruncatedOutput(null, 0)).toBe(false);
  });

  it("bounds truncated-output retries", () => {
    expect(MAX_TRUNCATED_OUTPUT_RETRIES).toBe(2);
    expect(shouldRetryTruncatedOutput(0)).toBe(true);
    expect(shouldRetryTruncatedOutput(1)).toBe(true);
    expect(shouldRetryTruncatedOutput(2)).toBe(false);
    expect(shouldRetryTruncatedOutput(3)).toBe(false);
  });
});

describe("ProgressLedger read-stagnation", () => {
  it("never flags progressive reads that keep returning new information (sess_1797067603085_lyikz0)", () => {
    // That session walked a 1013-line file chunk by chunk. Eight distinct
    // reads produced the read-stagnation nudge, which told the agent to stop
    // reading and mutate before it had the whole picture.
    const guard = new ProgressLedger();
    for (let i = 0; i < 24; i++) {
      const { calls, results } = readStep(i);
      const decision = guard.recordToolStep(calls, results);
      expect(decision.action).toBe("continue");
      expect(hintOf(decision)).toBeUndefined();
    }
  });

  it("issues a one-time hint once the window collapses onto repeatable outcomes", () => {
    const guard = new ProgressLedger();
    const outcomes = ["chunk A", "chunk B", "chunk C"];
    for (let i = 0; i < 7; i++) {
      const { calls, results } = cycleStep(i, outcomes);
      const decision = guard.recordToolStep(calls, results);
      expect(decision.action).toBe("continue");
      expect(hintOf(decision)).toBeUndefined();
    }
    const eighth = cycleStep(7, outcomes);
    expect(hintOf(guard.recordToolStep(eighth.calls, eighth.results))).toBe(READ_STAGNATION_HINT);

    const ninth = cycleStep(8, outcomes);
    expect(hintOf(guard.recordToolStep(ninth.calls, ninth.results))).toBeUndefined();
  });

  it("stops after 16 non-mutating steps that keep returning the same four outcomes", () => {
    const guard = new ProgressLedger();
    const outcomes = ["chunk A", "chunk B", "chunk C", "chunk D"];
    for (let i = 0; i < 15; i++) {
      const { calls, results } = cycleStep(i, outcomes);
      expect(guard.recordToolStep(calls, results).action).toBe("continue");
    }
    const sixteenth = cycleStep(15, outcomes);
    expect(guard.recordToolStep(sixteenth.calls, sixteenth.results)).toMatchObject({
      action: "stop", reason: "read_stagnation", repeated: 16,
    });
  });

  it("resets the stagnation streak on a mutating step", () => {
    const guard = new ProgressLedger();
    const outcomes = ["chunk A", "chunk B", "chunk C"];
    for (let i = 0; i < 8; i++) {
      const { calls, results } = cycleStep(i, outcomes);
      guard.recordToolStep(calls, results);
    }
    const write = {
      calls: [{ id: "call-w", name: "write_to_file", args: { path: "src/x.ts", content: "v1" } }],
      results: [{ toolCallId: "call-w", name: "write_to_file", result: "written" }],
    };
    expect(guard.recordToolStep(write.calls, write.results).action).toBe("continue");

    // Fresh streak: no hint until the 8th new non-mutating step.
    for (let i = 0; i < 7; i++) {
      const { calls, results } = cycleStep(100 + i, outcomes);
      expect(hintOf(guard.recordToolStep(calls, results))).toBeUndefined();
    }
    const eighth = cycleStep(108, outcomes);
    expect(hintOf(guard.recordToolStep(eighth.calls, eighth.results))).toBe(READ_STAGNATION_HINT);
  });

  it("stops repeated identical outcomes under varying calls (result-class repeat)", () => {
    // A B B repeating: only 2 distinct outcomes. Neither the identical-repeat
    // stop (max 2 consecutive) nor the alternating stop (not a pure ABAB
    // cycle) can fire, but outcome B repeats 6 times with no new information,
    // so the result-class stop fires long before the stagnation boundary.
    const guard = new ProgressLedger();
    const step = (variant: "a" | "b") =>
      variant === "a"
        ? {
            calls: [{ id: "call-a", name: "read", args: { path: "src/a.ts" } }],
            results: [{ toolCallId: "call-a", name: "read", result: "alpha chunk" }],
          }
        : {
            calls: [{ id: "call-b", name: "read", args: { path: "src/b.ts" } }],
            results: [{ toolCallId: "call-b", name: "read", result: "beta chunk" }],
          };
    let decision: ReturnType<ProgressLedger["recordToolStep"]> | undefined;
    let stoppedAt = -1;
    for (let i = 0; i < 16; i++) {
      const variant = i % 3 === 0 ? "a" : "b";
      const s = step(variant);
      decision = guard.recordToolStep(s.calls, s.results);
      if (decision.action === "stop") { stoppedAt = i; break; }
    }
    expect(stoppedAt).toBeLessThan(15);
    expect(decision).toMatchObject({ action: "stop", reason: "result_class_repeat", repeated: 6 });
  });

  it("clears stagnation state on reset", () => {
    const guard = new ProgressLedger();
    const outcomes = ["chunk A", "chunk B", "chunk C"];
    for (let i = 0; i < 8; i++) {
      const { calls, results } = cycleStep(i, outcomes);
      guard.recordToolStep(calls, results);
    }
    guard.reset();
    const first = cycleStep(50, outcomes);
    const decision = guard.recordToolStep(first.calls, first.results);
    expect(decision.action).toBe("continue");
    expect(hintOf(decision)).toBeUndefined();
  });
});
