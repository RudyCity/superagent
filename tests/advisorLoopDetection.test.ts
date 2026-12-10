import { describe, it, expect, beforeEach } from "vitest";
import { RealtimeAdvisor } from "../src/core/advisor.js";
import { clearAdvisorEvents, getAdvisorEvents } from "../src/core/advisorLogger.js";
import type { ToolCall, ToolResult } from "../src/core/conversation.js";

describe("RealtimeAdvisor - Loop Detection & Read Telemetry", () => {
  let advisor: RealtimeAdvisor;

  beforeEach(() => {
    advisor = new RealtimeAdvisor({
      enableLogging: false,
      enableAdaptiveScaling: false,
      enablePatternMemory: false,
      warningThreshold: 3,
      pauseThreshold: 5,
    });
  });

  it("records repeated reads as telemetry without warning or pausing", () => {
    const loggingAdvisor = new RealtimeAdvisor({
      enableLogging: true,
      enableAdaptiveScaling: false,
      enablePatternMemory: false,
      warningThreshold: 3,
      pauseThreshold: 5,
    });
    clearAdvisorEvents();

    const chunkCall: ToolCall[] = [
      { id: "1", name: "read", args: { filePath: "src/core/agent.ts", offset: 1, limit: 100 } },
    ];
    const chunkResult: ToolResult[] = [
      { toolCallId: "1", name: "read", result: "file content 1" },
    ];
    const filler = (i: number): [ToolCall[], ToolResult[]] => [
      [{ id: `f-${i}`, name: "glob", args: { pattern: `*.${i}` } }],
      [{ toolCallId: `f-${i}`, name: "glob", result: `hit ${i}` }],
    ];

    expect(loggingAdvisor.evaluateStep(chunkCall, chunkResult).action).toBe("pass");
    loggingAdvisor.evaluateStep(...filler(1));
    expect(loggingAdvisor.evaluateStep(chunkCall, chunkResult).action).toBe("pass");
    loggingAdvisor.evaluateStep(...filler(2));
    expect(loggingAdvisor.evaluateStep(chunkCall, chunkResult).action).toBe("pass");

    const telemetry = getAdvisorEvents(20).filter(e => e.reason === "repeated_read_telemetry");
    expect(telemetry).toHaveLength(1);
    expect(telemetry[0].action).toBe("telemetry");
    expect(telemetry[0].consecutiveCount).toBe(3);
    expect(loggingAdvisor.getHealthScore()).toBe(100);
  });

  it("warns (once) on spaced repeated chunk reads past the warning threshold", () => {
    // Policy changed after sess_1796877108058_btqhay: spaced re-reads of the
    // same range used to be telemetry-only forever. They now warn at the 5th
    // wide-window read and pause at the 8th (pause covered in
    // advisorReadLoopEnforcement.test.ts); telemetry firing stays unchanged.
    const loggingAdvisor = new RealtimeAdvisor({
      enableLogging: true,
      enableAdaptiveScaling: false,
      enablePatternMemory: false,
      warningThreshold: 3,
      pauseThreshold: 5,
    });
    clearAdvisorEvents();

    const chunkCall: ToolCall[] = [
      { id: "read", name: "read", args: { filePath: "src/core/agent.ts", offset: 1, limit: 100 } },
    ];
    const chunkResult: ToolResult[] = [
      { toolCallId: "read", name: "read", result: "content" },
    ];

    const actions: string[] = [];
    for (let i = 1; i <= 6; i++) {
      // Vary the filler so the hard alternating-cycle guard cannot fire: this
      // test isolates read behaviour, not a genuine cycle.
      const filler: ToolCall[] = [{ id: `f-${i}`, name: "glob", args: { pattern: `*.${i}` } }];
      const fillerResult: ToolResult[] = [{ toolCallId: `f-${i}`, name: "glob", result: `hit ${i}` }];

      actions.push(loggingAdvisor.evaluateStep(chunkCall, chunkResult).action);
      loggingAdvisor.evaluateStep(filler, fillerResult);
    }

    // Telemetry at the 3rd read stays silent; enforcement warns once at the
    // 5th wide-window read and does not re-warn on the 6th (pause is at 8).
    expect(actions).toEqual(["pass", "pass", "pass", "pass", "warn_agent", "pass"]);

    expect(loggingAdvisor.getHealthScore()).toBe(100);
    expect(getAdvisorEvents(20).filter(e => e.reason === "repeated_read_telemetry")).toHaveLength(1);
  });

  it("does not flag re-reads separated by unrelated work beyond the repeat window", () => {
    const auditRead: ToolCall[] = [
      { id: "audit", name: "read", args: { filePaths: [".audit_diff_a.txt"] } },
    ];
    const auditResult: ToolResult[] = [
      { toolCallId: "audit", name: "read", result: "diff --git a/src/utils/text.ts b/src/utils/text.ts" },
    ];
    const work = (i: number): ToolCall[] => [
      { id: `work-${i}`, name: "run_command", args: { command: `git log -n ${i}` } },
    ];
    const workResult = (i: number): ToolResult[] => [
      { toolCallId: `work-${i}`, name: "run_command", result: `commit ${i}` },
    ];

    expect(advisor.evaluateStep(auditRead, auditResult).action).toBe("pass");
    for (let i = 0; i < 5; i++) advisor.evaluateStep(work(i), workResult(i));
    expect(advisor.evaluateStep(auditRead, auditResult).action).toBe("pass");
    for (let i = 5; i < 10; i++) advisor.evaluateStep(work(i), workResult(i));
    expect(advisor.evaluateStep(auditRead, auditResult).action).toBe("pass");
    expect(advisor.getHealthScore()).toBe(100);
  });

  it("releases the read telemetry record once the repeat window has passed", () => {
    const readCall: ToolCall[] = [{ id: "r", name: "read", args: { filePath: "src/core/advisor.ts" } }];
    const readResult: ToolResult[] = [{ toolCallId: "r", name: "read", result: "content" }];
    const listing = (i: number): [ToolCall[], ToolResult[]] => [
      [{ id: `list-${i}`, name: "list_dir", args: { path: `src/dir_${i}` } }],
      [{ toolCallId: `list-${i}`, name: "list_dir", result: `files ${i}` }],
    ];

    // Dense re-reads stay silent and keep the score at 100; the telemetry record
    // is emitted once, and the window forgets it instead of penalising forever.
    const read = () => advisor.evaluateStep(readCall, readResult);
    expect(read().action).toBe("pass");
    advisor.evaluateStep(...listing(1));
    expect(read().action).toBe("pass");
    advisor.evaluateStep(...listing(2));
    expect(read().action).toBe("pass");
    expect(advisor.getHealthScore()).toBe(100);

    for (let i = 3; i <= 9; i++) advisor.evaluateStep(...listing(i));
    expect(advisor.getHealthScore()).toBe(100);
  });

  it("allows reading different chunks/ranges of the same file more than 3 times without warning or pausing (sepotong-sepotong)", () => {
    for (let i = 1; i <= 6; i++) {
      const call: ToolCall[] = [
        { id: `${i}`, name: "read", args: { filePath: "src/core/agent.ts", offset: i * 100, limit: 100 } },
      ];
      const result: ToolResult[] = [
        { toolCallId: `${i}`, name: "read", result: `chunk ${i} content` },
      ];
      const stepRes = advisor.evaluateStep(call, result);
      expect(stepRes.action).toBe("pass");
    }
    expect(advisor.getHealthScore()).toBe(100);
  });

  it("allows reading file in chunks using view_file with StartLine/EndLine ranges without false loop detection", () => {
    const ranges = [
      { start: 1, end: 250 },
      { start: 251, end: 500 },
      { start: 501, end: 750 },
      { start: 751, end: 1000 },
    ];

    for (let i = 0; i < ranges.length; i++) {
      const r = ranges[i];
      const call: ToolCall[] = [
        { id: `vf-${i}`, name: "view_file", args: { AbsolutePath: "d:/superagent/src/core/agent.ts", StartLine: r.start, EndLine: r.end } },
      ];
      const result: ToolResult[] = [
        { toolCallId: `vf-${i}`, name: "view_file", result: `lines ${r.start}-${r.end}` },
      ];
      const stepRes = advisor.evaluateStep(call, result);
      expect(stepRes.action).toBe("pass");
    }
    expect(advisor.getHealthScore()).toBe(100);
  });

  it("resets repeated read counter when an edit/write tool is executed", () => {
    for (let i = 1; i <= 2; i++) {
      advisor.evaluateStep(
        [{ id: `${i}`, name: "read", args: { filePath: "src/core/agent.ts", offset: i } }],
        [{ toolCallId: `${i}`, name: "read", result: "content" }]
      );
    }

    advisor.evaluateStep(
      [{ id: "edit1", name: "replace_file_content", args: { TargetFile: "src/core/agent.ts" } }],
      [{ toolCallId: "edit1", name: "replace_file_content", result: "Successfully replaced" }]
    );

    const afterEdit1 = advisor.evaluateStep(
      [{ id: "r1", name: "read", args: { filePath: "src/core/agent.ts", offset: 10 } }],
      [{ toolCallId: "r1", name: "read", result: "content" }]
    );
    expect(afterEdit1.action).toBe("pass");

    const afterEdit2 = advisor.evaluateStep(
      [{ id: "r2", name: "read", args: { filePath: "src/core/agent.ts", offset: 20 } }],
      [{ toolCallId: "r2", name: "read", result: "content" }]
    );
    expect(afterEdit2.action).toBe("pass");
  });

  it("treats read-only research cycles as telemetry, not warnings", () => {
    const callA: ToolCall[] = [{ id: "a", name: "list_dir", args: { path: "src" } }];
    const resA: ToolResult[] = [{ toolCallId: "a", name: "list_dir", result: "files" }];

    const callB: ToolCall[] = [{ id: "b", name: "grep_search", args: { query: "foo" } }];
    const resB: ToolResult[] = [{ toolCallId: "b", name: "grep_search", result: "matches" }];

    advisor.evaluateStep(callA, resA);
    advisor.evaluateStep(callB, resB);
    advisor.evaluateStep(callA, resA);
    advisor.evaluateStep(callB, resB);

    // Identical read-only research calls alternating is re-inspection, not
    // stagnation: no model-facing warning and no health penalty. The hard
    // stop for true loops lives in LoopProgressGuard.
    const resA3 = advisor.evaluateStep(callA, resA);
    expect(resA3.action).toBe("pass");
    expect(resA3.healthScore).toBe(100);
  });

  it("still warns on alternating cycles involving mutating tools", () => {
    const writeCall: ToolCall[] = [{ id: "w", name: "write_to_file", args: { filePath: "src/x.ts", content: "a" } }];
    const writeRes: ToolResult[] = [{ toolCallId: "w", name: "write_to_file", result: "ok" }];

    const readCall: ToolCall[] = [{ id: "r", name: "read", args: { filePath: "src/x.ts" } }];
    const readRes: ToolResult[] = [{ toolCallId: "r", name: "read", result: "content" }];

    advisor.evaluateStep(writeCall, writeRes);
    advisor.evaluateStep(readCall, readRes);
    advisor.evaluateStep(writeCall, writeRes);
    advisor.evaluateStep(readCall, readRes);

    const res = advisor.evaluateStep(writeCall, writeRes);
    expect(res.action).toBe("warn_agent");
    expect(res.message).toContain("cycling between repeated tool actions");
  });

  it("does not falsely trigger cycling warning during sequential Chrome page audits", () => {
    const pages = ["posts", "pages", "categories", "orders", "tickets", "settings"];

    for (const page of pages) {
      // Step 1: navigate to page
      const navCall: ToolCall[] = [
        { id: `nav-${page}`, name: "control_chrome_cdp", args: { command: "navigate", url: `http://localhost:7002/admin/cms/${page}` } },
      ];
      const navRes: ToolResult[] = [
        { toolCallId: `nav-${page}`, name: "control_chrome_cdp", result: `navigated tab to http://localhost:7002/admin/cms/${page}` },
      ];
      const navEval = advisor.evaluateStep(navCall, navRes);
      expect(navEval.action).toBe("pass");

      // Step 2: read_page on the newly navigated page
      const readCall: ToolCall[] = [
        { id: `read-${page}`, name: "control_chrome_cdp", args: { command: "read_page" } },
      ];
      const readRes: ToolResult[] = [
        { toolCallId: `read-${page}`, name: "control_chrome_cdp", result: `page content for '${page.toUpperCase()}' (http://localhost:7002/admin/cms/${page})` },
      ];
      const readEval = advisor.evaluateStep(readCall, readRes);
      expect(readEval.action).toBe("pass");
    }

    expect(advisor.getHealthScore()).toBe(100);
  });

  it("detects genuine browser loop when navigating to the exact same page repeatedly with identical content", () => {
    for (let i = 0; i < 2; i++) {
      advisor.evaluateStep(
        [{ id: `nav-${i}`, name: "control_chrome_cdp", args: { command: "navigate", url: "http://localhost:7002/admin/stuck" } }],
        [{ toolCallId: `nav-${i}`, name: "control_chrome_cdp", result: "navigated tab to http://localhost:7002/admin/stuck" }]
      );
      advisor.evaluateStep(
        [{ id: `read-${i}`, name: "control_chrome_cdp", args: { command: "read_page" } }],
        [{ toolCallId: `read-${i}`, name: "control_chrome_cdp", result: "stuck page content" }]
      );
    }

    const thirdNav = advisor.evaluateStep(
      [{ id: "nav-2", name: "control_chrome_cdp", args: { command: "navigate", url: "http://localhost:7002/admin/stuck" } }],
      [{ toolCallId: "nav-2", name: "control_chrome_cdp", result: "navigated tab to http://localhost:7002/admin/stuck" }]
    );

    expect(thirdNav.action).toBe("warn_agent");
    expect(thirdNav.message).toContain("cycling between repeated tool actions");
    expect(thirdNav.suggestion).toContain("browser actions");
    expect(thirdNav.healthScore).toBeLessThan(100);
  });

  it("does not falsely warn when consecutive read_page calls return changing dynamic content", () => {
    const outputs = [
      "Page state: Loading 10%",
      "Page state: Loading 50%",
      "Page state: Loading 90%",
      "Page state: Completed table with 20 items",
    ];

    for (let i = 0; i < outputs.length; i++) {
      const step = advisor.evaluateStep(
        [{ id: `read-${i}`, name: "control_chrome_cdp", args: { command: "read_page" } }],
        [{ toolCallId: `read-${i}`, name: "control_chrome_cdp", result: outputs[i] }]
      );
      expect(step.action).toBe("pass");
    }
  });

  it("provides browser-specific recovery suggestion and auto-correction hint when browser tool repeated without change", () => {
    for (let i = 0; i < 2; i++) {
      advisor.evaluateStep(
        [{ id: `read-${i}`, name: "control_chrome_cdp", args: { command: "read_page" } }],
        [{ toolCallId: `read-${i}`, name: "control_chrome_cdp", result: "identical content" }]
      );
    }

    const third = advisor.evaluateStep(
      [{ id: "read-2", name: "control_chrome_cdp", args: { command: "read_page" } }],
      [{ toolCallId: "read-2", name: "control_chrome_cdp", result: "identical content" }]
    );

    expect(third.action).toBe("warn_agent");
    expect(third.suggestion).toContain("Page content or state has not changed");
    expect(third.autoCorrectionHint).toContain("Browser action warning");
  });

  it("extracts specific element index and injects targeted negative constraint when cycling on browser element", () => {
    const clickCall: ToolCall[] = [
      { id: "click", name: "control_chrome_cdp", args: { command: "click", payload: '{"index": 31}' } },
    ];
    const clickRes: ToolResult[] = [
      { toolCallId: "click", name: "control_chrome_cdp", result: 'clicked <button> "Tidak ada upsell"' },
    ];
    const snapCall: ToolCall[] = [
      { id: "snap", name: "control_chrome_cdp", args: { command: "snapshot", payload: '{"compact": true}' } },
    ];
    const snapRes: ToolResult[] = [
      { toolCallId: "snap", name: "control_chrome_cdp", result: "snapshot unchanged" },
    ];

    advisor.evaluateStep(clickCall, clickRes);
    advisor.evaluateStep(snapCall, snapRes);
    advisor.evaluateStep(clickCall, clickRes);
    advisor.evaluateStep(snapCall, snapRes);

    const warnStep = advisor.evaluateStep(clickCall, clickRes);
    expect(warnStep.action).toBe("warn_agent");
    expect(warnStep.suggestion).toContain("element [31]");
    expect(warnStep.suggestion).toContain("Target state is unchanged");
    expect(warnStep.autoCorrectionHint).toContain("element [31]");
    expect(warnStep.autoCorrectionHint).toContain("Do NOT interact with element [31] again");
  });

  it("extracts specific element index in consecutive identical click calls", () => {
    const clickCall: ToolCall[] = [
      { id: "click", name: "control_chrome_cdp", args: { command: "click", payload: '{"index": 31}' } },
    ];
    const clickRes: ToolResult[] = [
      { toolCallId: "click", name: "control_chrome_cdp", result: 'clicked <button> "Tidak ada upsell"' },
    ];

    advisor.evaluateStep(clickCall, clickRes);
    advisor.evaluateStep(clickCall, clickRes);
    const warnStep = advisor.evaluateStep(clickCall, clickRes);

    expect(warnStep.action).toBe("warn_agent");
    expect(warnStep.suggestion).toContain("element [31]");
    expect(warnStep.autoCorrectionHint).toContain("element [31]");
  });
});
