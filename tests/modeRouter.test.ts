import { describe, expect, it, vi } from "vitest";
import {
  categoryForMode,
  determineInitialMode,
  heuristicMode,
  parseModeDecision,
  parseModeResponse,
} from "../src/core/agent/ModeRouter.js";
import type { ClassificationResult, RequestCategory } from "../src/core/requestClassifier.js";

function heuristic(category: RequestCategory, extra: Partial<ClassificationResult> = {}): ClassificationResult {
  return {
    category,
    confidence: "medium",
    reason: "test heuristic",
    heuristicOnly: true,
    classificationTokens: 0,
    ...extra,
  };
}

describe("ModeRouter", () => {
  it("manual override wins without calling the model", async () => {
    const generate = vi.fn(async () => ({ text: "implement" }));
    const decision = await determineInitialMode(
      { activeModeOverride: "research" },
      "fix the login bug",
      heuristic("debug"),
      { generate }
    );
    expect(decision.mode).toBe("research");
    expect(decision.source).toBe("override");
    expect(decision.category).toBe("research");
    expect(generate).not.toHaveBeenCalled();
  });

  it("main-agent model decision is used when it returns a valid mode", async () => {
    const generate = vi.fn(async () => ({ text: "debug", promptTokens: 10, completionTokens: 2 }));
    const decision = await determineInitialMode(
      {},
      "fix the login bug",
      heuristic("complex_task"),
      { generate }
    );
    expect(decision.mode).toBe("debug");
    expect(decision.source).toBe("model");
    expect(decision.category).toBe("debug");
    expect(decision.classificationTokens).toBe(12);
    expect(generate).toHaveBeenCalledTimes(1);
  });

  it("unparseable model output falls back to the heuristic mode", async () => {
    const decision = await determineInitialMode(
      {},
      "halo, apa kabar?",
      heuristic("conversation"),
      { generate: async () => ({ text: "banana" }) }
    );
    expect(decision.mode).toBe("ask");
    expect(decision.source).toBe("heuristic");
    // Conversation category is preserved so the fast-path can still trigger.
    expect(decision.category).toBe("conversation");
  });

  it("model failure falls back to the heuristic mode", async () => {
    const decision = await determineInitialMode(
      {},
      "cari tahu kenapa test gagal",
      heuristic("research"),
      {
        generate: async () => {
          throw new Error("network down");
        },
      }
    );
    expect(decision.mode).toBe("research");
    expect(decision.source).toBe("heuristic");
  });

  it("skipModel uses the heuristic mode without touching the model", async () => {
    const decision = await determineInitialMode(
      {
        getModel: () => {
          throw new Error("model must not be called");
        },
      },
      "fix the typo",
      heuristic("simple_edit"),
      { skipModel: true }
    );
    expect(decision.mode).toBe("implement");
    expect(decision.source).toBe("heuristic");
  });

  it("heuristicMode keeps the legacy plan/review/assist mapping as fallback", () => {
    expect(heuristicMode("plan the architecture", heuristic("complex_task"))).toBe("plan");
    expect(heuristicMode("review this diff", heuristic("simple_edit"))).toBe("review");
    expect(heuristicMode("write a poem", heuristic("question", { domain: "writing" }))).toBe("assist");
    expect(heuristicMode("halo", heuristic("conversation"))).toBe("ask");
  });

  it("parseModeResponse extracts the first valid mode word", () => {
    expect(parseModeResponse("  Debug\n")).toBe("debug");
    expect(parseModeResponse("IMPLEMENT")).toBe("implement");
    expect(parseModeResponse("banana")).toBeNull();
  });

  it("categoryForMode preserves conversation for the fast-path", () => {
    expect(categoryForMode("ask", heuristic("conversation"))).toBe("conversation");
    expect(categoryForMode("ask", heuristic("question"))).toBe("question");
    expect(categoryForMode("plan", heuristic("complex_task"))).toBe("complex_task");
    expect(categoryForMode("review", heuristic("simple_edit"))).toBe("complex_task");
  });

  it("parseModeDecision parses JSON output and code fences", () => {
    expect(parseModeDecision('{"mode":"debug","reason":"fix bug"}')).toEqual({ mode: "debug", reason: "fix bug" });
    expect(parseModeDecision('```json {"mode":"plan","reason":"big change"} ```')).toEqual({ mode: "plan", reason: "big change" });
    expect(parseModeDecision('{"mode":"banana"}')).toBeNull();
    expect(parseModeDecision("debug")).toEqual({ mode: "debug", reason: "" });
  });

  it("skips the model call for high-confidence conversation/question", async () => {
    const generate = vi.fn(async () => ({ text: "implement" }));
    const decision = await determineInitialMode({}, "halo", heuristic("conversation", { confidence: "high" }), { generate });
    expect(decision.source).toBe("heuristic");
    expect(decision.mode).toBe("ask");
    expect(decision.reason).toContain("Skipped model call");
    expect(generate).not.toHaveBeenCalled();
  });

  it("uses the model-provided reason from JSON output", async () => {
    const decision = await determineInitialMode({}, "fix the login bug", heuristic("complex_task"), {
      generate: async () => ({ text: '{"mode":"debug","reason":"login bug"}' }),
    });
    expect(decision.mode).toBe("debug");
    expect(decision.source).toBe("model");
    expect(decision.reason).toContain("login bug");
  });
});
