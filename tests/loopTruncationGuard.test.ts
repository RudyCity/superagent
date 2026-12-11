import { describe, expect, it } from "vitest";
import { ProgressLedger, READ_STAGNATION_HINT } from "../src/core/agent/loop/ProgressLedger.js";
import {
  isTruncatedOutput,
  shouldRetryTruncatedOutput,
  MAX_TRUNCATED_OUTPUT_RETRIES,
} from "../src/core/agent/loop/EndClassifier.js";

/** Distinct read step each time so identical/alternating guards never fire. */
function readStep(i: number) {
  return {
    calls: [{ id: `call-${i}`, name: "read", args: { path: `src/file-${i}.ts` } }],
    results: [{ toolCallId: `call-${i}`, name: "read", result: `content chunk ${i}` }],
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
  it("issues a one-time hint after 8 consecutive non-mutating steps", () => {
    const guard = new ProgressLedger();
    for (let i = 0; i < 7; i++) {
      const { calls, results } = readStep(i);
      const decision = guard.recordToolStep(calls, results);
      expect(decision.action).toBe("continue");
      expect(hintOf(decision)).toBeUndefined();
    }
    const eighth = readStep(7);
    const decision = guard.recordToolStep(eighth.calls, eighth.results);
    expect(decision.action).toBe("continue");
    expect(hintOf(decision)).toBe(READ_STAGNATION_HINT);

    const ninth = readStep(8);
    expect(hintOf(guard.recordToolStep(ninth.calls, ninth.results))).toBeUndefined();
  });

  it("stops at 16 read-only steps when the hint was issued and narration repeats", () => {
    const guard = new ProgressLedger();
    for (let i = 0; i < 15; i++) {
      const { calls, results } = readStep(i);
      expect(guard.recordToolStep(calls, results, { narrationRepeated: true }).action).toBe("continue");
    }
    const sixteenth = readStep(15);
    expect(guard.recordToolStep(sixteenth.calls, sixteenth.results, { narrationRepeated: true })).toMatchObject({
      action: "stop", reason: "read_stagnation", repeated: 16,
    });
  });

  it("never stops pure read-only work whose narration keeps changing", () => {
    const guard = new ProgressLedger();
    for (let i = 0; i < 24; i++) {
      const { calls, results } = readStep(i);
      expect(guard.recordToolStep(calls, results).action).toBe("continue");
    }
  });

  it("resets the stagnation streak on a mutating step", () => {
    const guard = new ProgressLedger();
    for (let i = 0; i < 8; i++) {
      const { calls, results } = readStep(i);
      guard.recordToolStep(calls, results);
    }
    const write = {
      calls: [{ id: "call-w", name: "write_to_file", args: { path: "src/x.ts", content: "v1" } }],
      results: [{ toolCallId: "call-w", name: "write_to_file", result: "written" }],
    };
    expect(guard.recordToolStep(write.calls, write.results).action).toBe("continue");

    // Fresh streak: no hint until the 8th new read-only step.
    for (let i = 0; i < 7; i++) {
      const { calls, results } = readStep(100 + i);
      expect(hintOf(guard.recordToolStep(calls, results))).toBeUndefined();
    }
    const eighth = readStep(108);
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
    for (let i = 0; i < 8; i++) {
      const { calls, results } = readStep(i);
      guard.recordToolStep(calls, results);
    }
    guard.reset();
    const first = readStep(50);
    const decision = guard.recordToolStep(first.calls, first.results);
    expect(decision.action).toBe("continue");
    expect(hintOf(decision)).toBeUndefined();
  });
});
