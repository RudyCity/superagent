import { describe, expect, it } from "vitest";
import {
  classifyEnd,
  hasActionNarration,
  TRUNCATED_OUTPUT_EXHAUSTED_TEXT,
  PREAMBLE_EXHAUSTED_TEXT,
  type EndClassificationInput,
} from "../src/core/agent/loop/EndClassifier.js";

function input(overrides: Partial<EndClassificationInput> = {}): EndClassificationInput {
  return {
    textContent: "Some final text.",
    toolCallCount: 0,
    finishReason: "stop",
    iteration: 10,
    maxIterations: 50,
    isAutonomous: false,
    isInformational: false,
    goalComplete: false,
    goalPartial: false,
    needsInputOrBlocked: false,
    hasActionNarration: false,
    isRepetitive: false,
    textOnlyNudgesUsed: 0,
    truncatedRetriesUsed: 0,
    pendingApprovalNudgesLeft: 0,
    ...overrides,
  };
}

describe("classifyEnd — termination table", () => {
  it("executes tools whenever a complete tool call exists, even at the token cap", () => {
    expect(classifyEnd(input({ toolCallCount: 2, finishReason: "length" }))).toEqual({ kind: "executeTools" });
  });

  it("retries a truncated generation within budget, then fails incomplete explicitly", () => {
    expect(classifyEnd(input({ finishReason: "length", truncatedRetriesUsed: 0 })))
      .toEqual({ kind: "continue", reason: "truncated" });
    expect(classifyEnd(input({ finishReason: "length", truncatedRetriesUsed: 1 })))
      .toEqual({ kind: "continue", reason: "truncated" });
    expect(classifyEnd(input({ finishReason: "length", truncatedRetriesUsed: 2 })))
      .toEqual({ kind: "failIncomplete", reason: "truncatedExhausted", message: TRUNCATED_OUTPUT_EXHAUSTED_TEXT });
  });

  it("never nudges an informational answer that merely hit the token cap", () => {
    expect(classifyEnd(input({ finishReason: "length", isInformational: true })).kind).toBe("finish");
  });

  it("continues a parent-approval text-only stop while approval nudges remain", () => {
    expect(classifyEnd(input({ pendingApprovalNudgesLeft: 2 })))
      .toEqual({ kind: "continue", reason: "parentApproval" });
    expect(classifyEnd(input({ pendingApprovalNudgesLeft: 0 })).kind).toBe("finish");
  });

  it("continues an action-announcing preamble at any iteration — the incident fixture", () => {
    // Session sess_1796936899044_n0ecrv, final turn: a preamble promising the
    // next action with no tool call, deep into the turn. The old planning
    // branch required iteration < 3 and non-repetitive narration, so this
    // turn silently ended the loop. The classifier must continue it.
    const decision = classifyEnd(input({
      textContent: "Lanjut ke perbaikan — `listHistorySessions` ternyata sudah DB-backed, tapi loop hybrid masih membaca file JSON 0-byte. Saya ambil potongan presisi loop tersebut untuk patch fallback ke DB.",
      iteration: 60,
      hasActionNarration: true,
      isRepetitive: true,
      textOnlyNudgesUsed: 0,
    }));
    expect(decision).toEqual({ kind: "continue", reason: "preamble" });
  });

  it("fails incomplete explicitly when the preamble continuation budget is exhausted", () => {
    const decision = classifyEnd(input({
      textContent: "Lanjut ke perbaikan — saya ambil potongan presisi loop tersebut untuk patch fallback ke DB.",
      iteration: 60,
      hasActionNarration: true,
      textOnlyNudgesUsed: 2,
    }));
    expect(decision).toEqual({ kind: "failIncomplete", reason: "preambleExhausted", message: PREAMBLE_EXHAUSTED_TEXT });
  });

  it("does not continue preamble-like text that needs user input or ends in a question", () => {
    expect(classifyEnd(input({ hasActionNarration: true, needsInputOrBlocked: true })).kind).toBe("finish");
    expect(classifyEnd(input({
      textContent: "Let me check which option you prefer?",
      hasActionNarration: true,
    })).kind).toBe("finish");
  });

  it("finishes complete on a goal-complete marker even in autonomous mode", () => {
    expect(classifyEnd(input({
      isAutonomous: true,
      goalComplete: true,
      hasActionNarration: true,
      textContent: "TASK_COMPLETE: done",
    }))).toEqual({ kind: "finish", goalStatus: "complete", emitGitSummary: true });
  });

  it("continues autonomous non-action narration only while not repetitive and in budget", () => {
    expect(classifyEnd(input({ isAutonomous: true, textContent: "Still working through the module." })))
      .toEqual({ kind: "continue", reason: "autonomous" });
    expect(classifyEnd(input({ isAutonomous: true, isRepetitive: true, textContent: "Still working through the module." })).kind)
      .toBe("finish");
    expect(classifyEnd(input({ isAutonomous: true, textOnlyNudgesUsed: 10, textContent: "Still working through the module." })).kind)
      .toBe("finish");
  });

  it("continues an empty autonomous turn within budget and finishes otherwise", () => {
    expect(classifyEnd(input({ isAutonomous: true, textContent: "" })))
      .toEqual({ kind: "continue", reason: "emptyAutonomous" });
    expect(classifyEnd(input({ textContent: "" })))
      .toEqual({ kind: "finish", goalStatus: "incomplete", emitGitSummary: false });
  });

  it("finishes an ordinary final answer as incomplete without git summary suppression", () => {
    expect(classifyEnd(input())).toEqual({ kind: "finish", goalStatus: "incomplete", emitGitSummary: true });
  });
});

describe("hasActionNarration", () => {
  it.each([
    "Let me check the implementation now.",
    "I will search the repository for FastPath.",
    "Lanjut ke perbaikan — saya ambil potongan presisi loop tersebut untuk patch fallback ke DB.",
    "Saya ambil potongan kode presisi untuk patch berikutnya.",
    "Sedang memeriksa file terkait.",
  ])("detects action narration: %j", (text) => {
    expect(hasActionNarration(text)).toBe(true);
  });

  it.each([
    "The capital of France is Paris.",
    "All tasks completed successfully.",
    "Inspection complete.",
  ])("does not flag plain results: %j", (text) => {
    expect(hasActionNarration(text)).toBe(false);
  });
});
