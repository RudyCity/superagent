import { describe, it, expect } from "vitest";
import {
  PARALLEL_NUDGE_STEP_THRESHOLD,
  CIRCUIT_BREAKER_FAILURE_THRESHOLD,
  PARALLEL_NUDGE_MESSAGE,
  CIRCUIT_BREAKER_NUDGE_MESSAGE,
  shouldInjectParallelNudge,
  isSoloWorkStepTool,
  shouldInjectCircuitBreakerNudge,
  failureSignature,
  isParallelNudgeMessage,
} from "../src/core/agent/loop/nudgePolicy.js";

describe("nudgePolicy (parallel/circuit-breaker)", () => {
  describe("shouldInjectParallelNudge", () => {
    const base = {
      preferParallel: true,
      stepsThisTurn: PARALLEL_NUDGE_STEP_THRESHOLD,
      hasDelegatedThisTurn: false,
      alreadyNudged: false,
    };

    it("injects at threshold on a prefer-parallel turn with no delegation yet", () => {
      expect(shouldInjectParallelNudge(base)).toBe(true);
      expect(shouldInjectParallelNudge({ ...base, stepsThisTurn: 10 })).toBe(true);
    });

    it("does not inject below the step threshold", () => {
      expect(shouldInjectParallelNudge({ ...base, stepsThisTurn: PARALLEL_NUDGE_STEP_THRESHOLD - 1 })).toBe(false);
      expect(shouldInjectParallelNudge({ ...base, stepsThisTurn: 0 })).toBe(false);
    });

    it("does not inject when preferParallel is false (solo turn)", () => {
      expect(shouldInjectParallelNudge({ ...base, preferParallel: false })).toBe(false);
    });

    it("does not inject after delegation happened this turn", () => {
      expect(shouldInjectParallelNudge({ ...base, hasDelegatedThisTurn: true })).toBe(false);
    });

    it("does not inject twice in the same turn", () => {
      expect(shouldInjectParallelNudge({ ...base, alreadyNudged: true })).toBe(false);
    });
  });

  describe("isSoloWorkStepTool", () => {
    it("counts work tools as solo steps", () => {
      expect(isSoloWorkStepTool("read")).toBe(true);
      expect(isSoloWorkStepTool("bash")).toBe(true);
      expect(isSoloWorkStepTool("invoke_subagent")).toBe(true);
    });

    it("excludes discovery and subagent-management bookkeeping", () => {
      expect(isSoloWorkStepTool("describe_tool")).toBe(false);
      expect(isSoloWorkStepTool("list_tools")).toBe(false);
      expect(isSoloWorkStepTool("manage_subagents")).toBe(false);
      expect(isSoloWorkStepTool("manage_superagents")).toBe(false);
      expect(isSoloWorkStepTool("default_api:manage_subagents")).toBe(false);
    });
  });

  describe("shouldInjectCircuitBreakerNudge", () => {
    it("injects at the consecutive-failure threshold", () => {
      expect(shouldInjectCircuitBreakerNudge({ consecutiveSameFailureCount: CIRCUIT_BREAKER_FAILURE_THRESHOLD, alreadyNudgedForSignature: false })).toBe(true);
      expect(shouldInjectCircuitBreakerNudge({ consecutiveSameFailureCount: 5, alreadyNudgedForSignature: false })).toBe(true);
    });

    it("does not inject below the threshold", () => {
      expect(shouldInjectCircuitBreakerNudge({ consecutiveSameFailureCount: CIRCUIT_BREAKER_FAILURE_THRESHOLD - 1, alreadyNudgedForSignature: false })).toBe(false);
      expect(shouldInjectCircuitBreakerNudge({ consecutiveSameFailureCount: 0, alreadyNudgedForSignature: false })).toBe(false);
    });

    it("does not inject twice for the same failure signature", () => {
      expect(shouldInjectCircuitBreakerNudge({ consecutiveSameFailureCount: 3, alreadyNudgedForSignature: true })).toBe(false);
    });
  });

  describe("failureSignature", () => {
    it("is deterministic for identical tool + first line", () => {
      expect(failureSignature("run_command", "Error: boom\ndetails")).toBe(failureSignature("run_command", "Error: boom\nother details"));
    });

    it("differs across tools and first lines", () => {
      expect(failureSignature("run_command", "Error: boom")).not.toBe(failureSignature("read", "Error: boom"));
      expect(failureSignature("run_command", "Error: boom")).not.toBe(failureSignature("run_command", "Error: other"));
    });

    it("skips leading blank lines and handles empty results", () => {
      expect(failureSignature("read", "\n\n  Error: missing")).toBe("read:Error: missing");
      expect(failureSignature("read", "")).toBe("read:");
    });
  });

  describe("isParallelNudgeMessage", () => {
    it("recognizes both nudge messages as transient system messages", () => {
      expect(isParallelNudgeMessage("system", PARALLEL_NUDGE_MESSAGE)).toBe(true);
      expect(isParallelNudgeMessage("system", CIRCUIT_BREAKER_NUDGE_MESSAGE)).toBe(true);
    });

    it("ignores non-system roles and unrelated system content", () => {
      expect(isParallelNudgeMessage("user", PARALLEL_NUDGE_MESSAGE)).toBe(false);
      expect(isParallelNudgeMessage("system", "[SYS] Continue immediately. Use the available tools")).toBe(false);
      expect(isParallelNudgeMessage("system", "ordinary system note")).toBe(false);
    });
  });
});
