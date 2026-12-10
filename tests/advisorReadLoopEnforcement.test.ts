import { describe, it, expect, beforeEach } from "vitest";
import { RealtimeAdvisor } from "../src/core/advisor.js";
import { clearAdvisorEvents } from "../src/core/advisorLogger.js";
import type { ToolCall, ToolResult } from "../src/core/conversation.js";

type Step = [ToolCall[], ToolResult[]];

const readStep = (id: string, filePath: string, marker: string): Step => [
  [{ id, name: "read", args: { filePaths: [filePath] } }],
  [{ toolCallId: id, name: "read", result: `content ${marker}` }],
];

const bashStep = (id: string, command: string, output: string): Step => [
  [{ id, name: "bash", args: { command } }],
  [{ toolCallId: id, name: "bash", result: output }],
];

describe("advisor read-loop enforcement (replay: sess_1796877108058_btqhay)", () => {
  let advisor: RealtimeAdvisor;

  beforeEach(() => {
    clearAdvisorEvents();
    advisor = new RealtimeAdvisor({
      enableLogging: true,
      enableAdaptiveScaling: false,
      enablePatternMemory: false,
    });
  });

  it("warns then pauses on spaced re-reads of the same file with other work between", () => {
    const actions: string[] = [];
    for (let i = 0; i < 8; i++) {
      actions.push(advisor.evaluateStep(...readStep(`t${i}`, "src/core/agent/RequestProcessor.ts", `v${i}`)).action);
      // Interleave a distinct read so no two consecutive batches are identical
      // and no period-2 cycle forms.
      if (i < 7) {
        actions.push(advisor.evaluateStep(...readStep(`x${i}`, `src/other${i}.ts`, `x${i}`)).action);
      }
    }
    const targetActions = actions.filter((_, idx) => idx % 2 === 0);
    expect(targetActions.slice(0, 4)).toEqual(["pass", "pass", "pass", "pass"]);
    expect(targetActions[4]).toBe("warn_agent");
    expect(targetActions[7]).toBe("pause_execution");
  });

  it("does not warn at the old telemetry-only volume (3 spaced reads stay silent)", () => {
    for (let i = 0; i < 3; i++) {
      expect(advisor.evaluateStep(...readStep(`t${i}`, "src/a.ts", `v${i}`)).action).toBe("pass");
      expect(advisor.evaluateStep(...readStep(`x${i}`, `src/b${i}.ts`, `x${i}`)).action).toBe("pass");
    }
  });

  it("counts sed re-reads through bash as reads of the same slice", () => {
    const actions: string[] = [];
    for (let i = 0; i < 5; i++) {
      actions.push(
        advisor.evaluateStep(...bashStep(`s${i}`, "sed -n '10,20p' src/core/agent.ts", `slice v${i}`)).action
      );
      if (i < 4) {
        actions.push(advisor.evaluateStep(...readStep(`x${i}`, `src/other${i}.ts`, `x${i}`)).action);
      }
    }
    const sedActions = actions.filter((_, idx) => idx % 2 === 0);
    expect(sedActions.slice(0, 4)).toEqual(["pass", "pass", "pass", "pass"]);
    expect(sedActions[4]).toBe("warn_agent");
  });

  it("warns on repeated git status even though the output changes every run", () => {
    const actions: string[] = [];
    for (let i = 0; i < 6; i++) {
      actions.push(
        advisor.evaluateStep(...bashStep(`g${i}`, "git status --short", ` M file${i}.ts\n?? new${i}.ts`)).action
      );
      if (i < 5) {
        actions.push(advisor.evaluateStep(...readStep(`x${i}`, `src/other${i}.ts`, `x${i}`)).action);
      }
    }
    const statusActions = actions.filter((_, idx) => idx % 2 === 0);
    expect(statusActions.slice(0, 5)).toEqual(["pass", "pass", "pass", "pass", "pass"]);
    expect(statusActions[5]).toBe("warn_agent");
  });

  it("resets status-poll counting after a file write", () => {
    for (let i = 0; i < 6; i++) {
      expect(
        advisor.evaluateStep(...bashStep(`g${i}`, "git status --short", `output ${i}`)).action
      ).toBe("pass");
      const write: Step = [
        [{ id: `w${i}`, name: "write_to_file", args: { filePath: `src/f${i}.ts`, content: "x" } }],
        [{ toolCallId: `w${i}`, name: "write_to_file", result: "ok" }],
      ];
      expect(advisor.evaluateStep(...write).action).toBe("pass");
    }
  });
});
