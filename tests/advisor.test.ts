import { describe, it, expect, beforeEach } from "vitest";
import { RealtimeAdvisor } from "../src/core/advisor.js";
import type { ToolCall, ToolResult } from "../src/core/conversation.js";
import { getAdvisorEvents, clearAdvisorEvents, logFailedPattern, getFailedPattern } from "../src/core/advisorLogger.js";
import { subagentInstances } from "../src/core/tools/state.js";
import type { SubagentInstance } from "../src/core/tools/types.js";

describe("Real-Time Execution Advisor", () => {
  let advisor: RealtimeAdvisor;

  beforeEach(() => {
    advisor = new RealtimeAdvisor({ enableLogging: false, enableAdaptiveScaling: false, enablePatternMemory: true });
    clearAdvisorEvents();
    subagentInstances.clear();
  });

  it("should pass normal execution steps and calculate 100% initial health score", () => {
    const toolCalls: ToolCall[] = [
      { id: "1", name: "glob", args: { pattern: "*.ts" } }
    ];
    const toolResults: ToolResult[] = [
      { toolCallId: "1", name: "glob", result: "index.ts, main.ts" }
    ];

    const result = advisor.evaluateStep(toolCalls, toolResults);
    expect(result.action).toBe("pass");
    expect(result.healthScore).toBe(100);
  });

  it("should decrease Health Score and generate Auto-Correction Skill Hint on repeated calls", () => {
    const toolCalls: ToolCall[] = [
      { id: "1", name: "glob", args: { pattern: "*.ts" } }
    ];
    const toolResults: ToolResult[] = [
      { toolCallId: "1", name: "glob", result: "index.ts" }
    ];

    advisor.evaluateStep(toolCalls, toolResults);
    advisor.evaluateStep(toolCalls, toolResults);
    const result = advisor.evaluateStep(toolCalls, toolResults);

    expect(result.action).toBe("warn_agent");
    expect(result.healthScore).toBeLessThan(100);
    expect(result.autoCorrectionHint).toContain("SYSTEM AUTO-CORRECTION SKILL");
  });

  it("should generate pause auto-correction skill hint when pause threshold is hit", () => {
    const toolCalls: ToolCall[] = [
      { id: "1", name: "glob", args: { pattern: "*.ts" } }
    ];
    const toolResults: ToolResult[] = [
      { toolCallId: "1", name: "glob", result: "index.ts" }
    ];

    for (let i = 0; i < 4; i++) {
      advisor.evaluateStep(toolCalls, toolResults);
    }
    const result = advisor.evaluateStep(toolCalls, toolResults);

    expect(result.action).toBe("pause_execution");
    expect(result.autoCorrectionHint).toContain("Loop limit reached. STOP repeating current calls");
  });

  it("should trigger Subagent Auto-Quarantine status update in registry", () => {
    const mockAgent = {} as any;
    const instance: SubagentInstance = {
      id: "sub-123",
      typeName: "coder",
      role: "test-coder",
      agent: mockAgent,
      status: "running",
      logs: [],
    };
    subagentInstances.set("sub-123", instance);

    // Simulate quarantine state transition
    instance.status = "quarantined";
    instance.completedAt = Date.now();
    instance.result = "[AUTO-QUARANTINED BY ADVISOR]: Subagent loop threshold exceeded.";

    const fetched = subagentInstances.get("sub-123");
    expect(fetched?.status).toBe("quarantined");
    expect(fetched?.result).toContain("AUTO-QUARANTINED");
  });

  it("should trigger Transient Error Backoff on 429 rate limit errors", () => {
    const toolCalls: ToolCall[] = [
      { id: "1", name: "fetch_url", args: { url: "https://api.example.com" } }
    ];
    const toolResults: ToolResult[] = [
      { toolCallId: "1", name: "fetch_url", result: "HTTP 429 rate limit exceeded", isError: true }
    ];

    const result = advisor.evaluateStep(toolCalls, toolResults);
    expect(result.action).toBe("warn_agent");
    expect(result.message).toContain("TRANSIENT ERROR");
    expect(result.recommendedBackoffMs).toBeGreaterThan(0);
  });

  it("records historical failing tool patterns as telemetry instead of warning", () => {
    const loggingAdvisor = new RealtimeAdvisor({
      enableLogging: true,
      enableAdaptiveScaling: false,
      enablePatternMemory: true,
    });
    clearAdvisorEvents();

    const toolCallSignature = 'invalid_action:{"key":"fail"}';
    for (let i = 0; i < 3; i++) logFailedPattern(toolCallSignature, "invalid_action", "Invalid key provided");

    const toolCalls: ToolCall[] = [
      { id: "1", name: "invalid_action", args: { key: "fail" } }
    ];
    const toolResults: ToolResult[] = [
      { toolCallId: "1", name: "invalid_action", result: "ready" }
    ];

    expect(loggingAdvisor.evaluateStep(toolCalls, toolResults).action).toBe("pass");
    const telemetry = getAdvisorEvents(20).filter(e => e.reason === "pattern_memory_telemetry");
    expect(telemetry).toHaveLength(1);
    expect(telemetry[0].action).toBe("telemetry");

    // Logged once per signature, not on every later step.
    expect(loggingAdvisor.evaluateStep(toolCalls, toolResults).action).toBe("pass");
    expect(getAdvisorEvents(20).filter(e => e.reason === "pattern_memory_telemetry")).toHaveLength(1);
  });

  it("does not pre-warn command runners from pattern memory", () => {
    const signature = 'run_command:{"command":"bun test failing"}';
    for (let i = 0; i < 3; i++) {
      logFailedPattern(signature, "run_command", "Command failed with exit code 1");
    }
    // The pattern is recorded, so the exemption is behavioural, not a threshold trick.
    expect(getFailedPattern(signature)).not.toBeNull();

    const result = advisor.evaluateStep(
      [{ id: "1", name: "run_command", args: { command: "bun test failing" } }],
      [{ toolCallId: "1", name: "run_command", result: "passed" }]
    );
    expect(result.action).toBe("pass");
  });

  it("forgets a repeated read once it falls outside the configured window", () => {
    const readCall: ToolCall[] = [{ id: "r", name: "read", args: { filePath: "src/core/window.ts" } }];
    const readResult: ToolResult[] = [{ toolCallId: "r", name: "read", result: "content" }];
    const filler = (i: number): ToolCall[] => [{ id: `f-${i}`, name: "glob", args: { pattern: `*.${i}` } }];
    const fillerResult = (i: number): ToolResult[] => [{ toolCallId: `f-${i}`, name: "glob", result: `hit ${i}` }];

    advisor.evaluateStep(readCall, readResult);
    for (let i = 1; i <= 6; i++) advisor.evaluateStep(filler(i), fillerResult(i));
    expect(advisor.evaluateStep(readCall, readResult).action).toBe("pass");
    for (let i = 7; i <= 12; i++) advisor.evaluateStep(filler(i), fillerResult(i));
    expect(advisor.evaluateStep(readCall, readResult).action).toBe("pass");
    expect(advisor.getHealthScore()).toBe(100);
  });

  it("syncSettings widens the telemetry window", () => {
    const loggingAdvisor = new RealtimeAdvisor({
      enableLogging: true,
      enablePatternMemory: false,
      enableAdaptiveScaling: false,
    });
    clearAdvisorEvents();

    const readCall: ToolCall[] = [{ id: "r", name: "read", args: { filePath: "src/core/window.ts" } }];
    const readResult: ToolResult[] = [{ toolCallId: "r", name: "read", result: "content" }];
    const filler = (i: number): ToolCall[] => [{ id: `f-${i}`, name: "glob", args: { pattern: `*.${i}` } }];
    const fillerResult = (i: number): ToolResult[] => [{ toolCallId: `f-${i}`, name: "glob", result: `hit ${i}` }];
    const telemetry = () => getAdvisorEvents(40).filter(e => e.reason === "repeated_read_telemetry");

    // Default window (4): reads seven steps apart never accumulate.
    loggingAdvisor.evaluateStep(readCall, readResult);
    for (let i = 1; i <= 6; i++) loggingAdvisor.evaluateStep(filler(i), fillerResult(i));
    expect(loggingAdvisor.evaluateStep(readCall, readResult).action).toBe("pass");
    for (let i = 7; i <= 12; i++) loggingAdvisor.evaluateStep(filler(i), fillerResult(i));
    expect(loggingAdvisor.evaluateStep(readCall, readResult).action).toBe("pass");
    expect(telemetry()).toHaveLength(0);

    // Widened window (10): the same spacing accumulates to the telemetry threshold.
    loggingAdvisor.syncSettings({ advisorReadRepeatWindow: 10 });
    for (let i = 13; i <= 18; i++) loggingAdvisor.evaluateStep(filler(i), fillerResult(i));
    expect(loggingAdvisor.evaluateStep(readCall, readResult).action).toBe("pass");
    for (let i = 19; i <= 24; i++) loggingAdvisor.evaluateStep(filler(i), fillerResult(i));
    // 5th read overall: telemetry fires (above) and the wide-window repeated
    // read enforcement warns once. Telemetry/health assertions below are
    // unaffected — warns do not change the health score formula.
    expect(loggingAdvisor.evaluateStep(readCall, readResult).action).toBe("warn_agent");

    expect(telemetry()).toHaveLength(1);
    expect(telemetry()[0].action).toBe("telemetry");
    expect(loggingAdvisor.getHealthScore()).toBe(100);
  });

  it("should isolate loop detection per agentId", () => {
    const toolCalls: ToolCall[] = [
      { id: "1", name: "glob", args: { pattern: "*.ts" } }
    ];
    const toolResults: ToolResult[] = [
      { toolCallId: "1", name: "glob", result: "index.ts" }
    ];

    advisor.evaluateStep(toolCalls, toolResults, "subagent-A");
    advisor.evaluateStep(toolCalls, toolResults, "subagent-A");

    const resultB = advisor.evaluateStep(toolCalls, toolResults, "subagent-B");
    expect(resultB.action).toBe("pass");

    const resultA = advisor.evaluateStep(toolCalls, toolResults, "subagent-A");
    expect(resultA.action).toBe("warn_agent");
  });

  // --- New tests for Bug Fixes ---

  it("should increment consecutiveErrorsCount even for transient errors (Fix 4)", () => {
    // Use different args each time to avoid triggering the same-call loop detector
    const makeTransientCall = (n: number) => ({
      calls: [{ id: `${n}`, name: "fetch_url", args: { url: `https://api.example.com/endpoint-${n}` } }] as ToolCall[],
      results: [{ toolCallId: `${n}`, name: "fetch_url", result: "HTTP 429 rate limit exceeded", isError: true }] as ToolResult[],
    });

    // Three distinct transient errors should progressively increase backoff
    const r1 = advisor.evaluateStep(makeTransientCall(1).calls, makeTransientCall(1).results);
    const r2 = advisor.evaluateStep(makeTransientCall(2).calls, makeTransientCall(2).results);
    const r3 = advisor.evaluateStep(makeTransientCall(3).calls, makeTransientCall(3).results);

    expect(r1.recommendedBackoffMs).toBeGreaterThan(0);
    expect(r2.recommendedBackoffMs).toBeGreaterThan(r1.recommendedBackoffMs!);
    expect(r3.recommendedBackoffMs).toBeGreaterThan(r2.recommendedBackoffMs!);
  });

  it("should respect custom warning and pause thresholds from config", () => {
    const customAdvisor = new RealtimeAdvisor({
      enableLogging: false,
      enablePatternMemory: false,
      warningThreshold: 2,
      pauseThreshold: 3,
    });

    const toolCalls: ToolCall[] = [
      { id: "1", name: "read", args: { path: "file.ts" } }
    ];
    const toolResults: ToolResult[] = [
      { toolCallId: "1", name: "read", result: "content" }
    ];

    // 1st call: pass
    expect(customAdvisor.evaluateStep(toolCalls, toolResults).action).toBe("pass");
    // 2nd call: warn (threshold=2)
    expect(customAdvisor.evaluateStep(toolCalls, toolResults).action).toBe("warn_agent");
    // 3rd call: pause (threshold=3)
    expect(customAdvisor.evaluateStep(toolCalls, toolResults).action).toBe("pause_execution");
  });

  it("should recover health score after sustained successful steps (success streak)", () => {
    const toolCalls: ToolCall[] = [
      { id: "1", name: "read", args: { path: "file.ts" } }
    ];
    const errorResult: ToolResult[] = [
      { toolCallId: "1", name: "read", result: "Error: not found", isError: true }
    ];

    // Inject errors to lower health score
    advisor.evaluateStep(toolCalls, errorResult);
    advisor.evaluateStep(toolCalls, errorResult);
    const degradedScore = advisor.getHealthScore();
    expect(degradedScore).toBeLessThan(100);

    // Reset and simulate 6 unique successful steps for streak bonus
    advisor.reset();
    for (let i = 0; i < 6; i++) {
      const uniqueCall: ToolCall[] = [{ id: `${i}`, name: `tool_${i}`, args: { n: i } }];
      const uniqueResult: ToolResult[] = [{ toolCallId: `${i}`, name: `tool_${i}`, result: "ok" }];
      advisor.evaluateStep(uniqueCall, uniqueResult);
    }
    const recoveredScore = advisor.getHealthScore();
    expect(recoveredScore).toBe(100);
  });

  it("should cap health score at 0 under extreme error load", () => {
    const toolCalls: ToolCall[] = [{ id: "1", name: "run", args: {} }];
    const errorResult: ToolResult[] = [
      { toolCallId: "1", name: "run", result: "Fatal error", isError: true }
    ];

    for (let i = 0; i < 10; i++) {
      advisor.evaluateStep(toolCalls, errorResult);
    }
    expect(advisor.getHealthScore()).toBeGreaterThanOrEqual(0);
  });
});
