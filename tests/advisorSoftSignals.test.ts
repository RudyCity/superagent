import { describe, it, expect, beforeEach } from "vitest";
import { RealtimeAdvisor } from "../src/core/advisor.js";
import { clearAdvisorEvents, getAdvisorEvents, logFailedPattern } from "../src/core/advisorLogger.js";
import type { ToolCall, ToolResult } from "../src/core/conversation.js";

type Step = [ToolCall[], ToolResult[]];

const read = (id: string, filePaths: string[]): Step => [
  [{ id, name: "read", args: { filePaths } }],
  filePaths.map((filePath, index) => ({ toolCallId: id, name: "read", result: `content ${index}` })),
];

const command = (id: string, cmd: string): Step => [
  [{ id, name: "run_command", args: { command: cmd } }],
  [{ toolCallId: id, name: "run_command", result: "match" }],
];

describe("advisor soft signals never interrupt research", () => {
  let advisor: RealtimeAdvisor;

  beforeEach(() => {
    clearAdvisorEvents();
    advisor = new RealtimeAdvisor({
      enableLogging: true,
      enableAdaptiveScaling: false,
      enablePatternMemory: true,
    });
  });

  it("keeps the recorded research pattern silent and counts a duplicated path once", () => {
    // Replays sess_1796101927118_t9h5e8: grep/sed interleaved with re-reads, and
    // the batch that listed toolsets.ts twice (the old false positive).
    const steps: Step[] = [
      command("c1", "grep -rhoE 'name: \"[a-z_0-9]+\"' src/core/tools/*.ts"),
      read("r1", ["src/core/tools/subagentTools.ts"]),
      read("r2", ["src/core/tools/toolsets.ts"]),
      command("c2", "sed -n '800,828p' src/core/tools/toolsets.ts"),
      read("r3", ["src/core/prompts.ts"]),
      read("r4", ["src/core/tools/toolsets.ts"]),
      command("c3", "sed -n '/define_subagent/,+12p' src/core/tools/toolsets.ts"),
      read("r5", ["src/core/tools/toolsets.ts", "src/core/tools/toolsets.ts"]),
      read("r6", ["src/core/prompts.ts"]),
    ];

    for (const [calls, results] of steps) {
      expect(advisor.evaluateStep(calls, results).action).toBe("pass");
    }

    // The duplicated path in one batch is counted once, so the third read is the
    // one that produces the single telemetry record (4 would mean double count).
    const telemetry = getAdvisorEvents(50).filter(e => e.reason === "repeated_read_telemetry");
    expect(telemetry).toHaveLength(1);
    expect(telemetry[0].consecutiveCount).toBe(3);
    expect(telemetry[0].action).toBe("telemetry");
    expect(advisor.getHealthScore()).toBe(100);
  });

  it("still warns on a real identical read loop with no other work between calls", () => {
    const call: ToolCall[] = [{ id: "x", name: "read", args: { filePaths: ["src/core/prompts.ts"] } }];
    const result: ToolResult[] = [{ toolCallId: "x", name: "read", result: "same content" }];

    const actions = [1, 2, 3, 4].map(() => advisor.evaluateStep(call, result).action);
    expect(actions.slice(0, 2)).toEqual(["pass", "pass"]);
    expect(actions[2]).toBe("warn_agent");
  });

  it("records pattern memory once per signature without warning", () => {
    const signature = 'manage_background_process:{"action":"list"}';
    for (let i = 0; i < 3; i++) logFailedPattern(signature, "manage_background_process", "background process missing");

    const call: ToolCall[] = [{ id: "p", name: "manage_background_process", args: { action: "list" } }];
    const result: ToolResult[] = [{ toolCallId: "p", name: "manage_background_process", result: "ok" }];

    expect(advisor.evaluateStep(call, result).action).toBe("pass");
    const telemetry = getAdvisorEvents(20).filter(e => e.reason === "pattern_memory_telemetry");
    expect(telemetry).toHaveLength(1);
    expect(telemetry[0].action).toBe("telemetry");
  });
});
