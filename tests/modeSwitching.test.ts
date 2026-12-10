import { describe, it, expect, vi, beforeEach } from "vitest";
import { switchModeTool } from "../src/core/tools/modeTools.js";
import { Agent, agentLocalStorage } from "../src/core/agent.js";
import { getToolsetForCategory } from "../src/core/requestClassifier.js";
import { modeCommand } from "../src/core/commands/modeCommand.js";
import { RequestProcessor } from "../src/core/agent/RequestProcessor.js";

describe("Operational Mode Switching Feature", () => {
  let mockAgent: Agent;

  beforeEach(() => {
    process.env.SUPERAGENT_TEST_SIMPLE_TASK = "true";
    mockAgent = new Agent({
      workingDirectory: process.cwd(),
      sessionId: "test-mode-session",
    } as any);
  });

  describe("Agent.setMode", () => {
    it("should switch to implement mode and set category to complex_task", () => {
      const res = mockAgent.setMode("implement", "Need file editing tools");
      expect(res.success).toBe(true);
      expect(res.newMode).toBe("implement");
      expect(mockAgent.activeModeOverride).toBe("implement");
      expect(mockAgent.currentClassification?.category).toBe("complex_task");
      expect(mockAgent.isSimpleTask).toBe(true);
      expect(mockAgent.simpleTaskApproved).toBe(true);
    });

    it("should switch to debug mode and set category to debug", () => {
      const res = mockAgent.setMode("debug", "Fixing error");
      expect(res.success).toBe(true);
      expect(res.newMode).toBe("debug");
      expect(mockAgent.activeModeOverride).toBe("debug");
      expect(mockAgent.currentClassification?.category).toBe("debug");
      expect(mockAgent.isSimpleTask).toBe(true);
      expect(mockAgent.simpleTaskApproved).toBe(true);
    });

    it("should switch to plan mode and set category to complex_task with simpleTask=false", () => {
      const res = mockAgent.setMode("plan", "Creating architectural design");
      expect(res.success).toBe(true);
      expect(res.newMode).toBe("plan");
      expect(mockAgent.activeModeOverride).toBe("plan");
      expect(mockAgent.currentClassification?.category).toBe("complex_task");
      expect(mockAgent.isSimpleTask).toBe(false);
      expect(mockAgent.simpleTaskApproved).toBe(false);
    });

    it("should switch to ask mode and set category to question", () => {
      const res = mockAgent.setMode("ask", "User has a question");
      expect(res.success).toBe(true);
      expect(res.newMode).toBe("ask");
      expect(mockAgent.activeModeOverride).toBe("ask");
      expect(mockAgent.currentClassification?.category).toBe("question");
    });

  });

  describe("switchModeTool", () => {
    it("should validate allowed modes and reject invalid modes", async () => {
      const res = await switchModeTool.execute({ mode: "invalid_mode" as any });
      expect(res).toContain("Error: Invalid mode 'invalid_mode'");
    });

    it("should switch mode when agent is in AsyncLocalStorage", async () => {
      mockAgent.activeModeOverride = "ask";
      let result = "";

      await agentLocalStorage.run(mockAgent, async () => {
        result = await switchModeTool.execute({
          mode: "implement",
          reason: "Classifier mistakenly classified as question",
        });
      });

      expect(result).toContain("Successfully switched mode from 'ask' to 'implement'");
      expect(result).toContain("Full toolset unlocked");
      expect(mockAgent.activeModeOverride).toBe("implement");
      expect(mockAgent.currentClassification?.category).toBe("complex_task");
    });
  });

  describe("getToolsetForCategory allows switch_mode", () => {
    const mockTools: any[] = [
      switchModeTool,
      { name: "read", description: "read" },
      { name: "write_to_file", description: "write" },
      { name: "run_command", description: "cmd" },
    ];

    it("should include switch_mode in question category toolset", () => {
      const filtered = getToolsetForCategory("question", mockTools);
      const names = filtered.map((t) => t.name);
      expect(names).toContain("switch_mode");
      expect(names).toContain("read");
      expect(names).not.toContain("write_to_file");
    });

    it("should include switch_mode in conversation category toolset", () => {
      const filtered = getToolsetForCategory("conversation", mockTools);
      const names = filtered.map((t) => t.name);
      expect(names).toContain("switch_mode");
      expect(names).not.toContain("write_to_file");
    });

    it("should include switch_mode in research category toolset", () => {
      const filtered = getToolsetForCategory("research", mockTools);
      const names = filtered.map((t) => t.name);
      expect(names).toContain("switch_mode");
      expect(names).not.toContain("write_to_file");
    });
  });

  describe("RequestProcessor mode switch & confirmation parsing", () => {
    it("should parse 'ganti mode' and switch to implement mode", async () => {
      mockAgent.currentClassification = {
        category: "question",
        confidence: "high",
        reason: "Initial question",
        heuristicOnly: true,
        classificationTokens: 0,
      };

      await RequestProcessor.processRequest(mockAgent, "ganti mode");
      expect(mockAgent.activeModeOverride).toBe("implement");
      expect(mockAgent.currentClassification?.category).toBe("command");
    });

    it("should parse 'switch mode to debug' and switch to debug mode", async () => {
      await RequestProcessor.processRequest(mockAgent, "switch mode to debug");
      expect(mockAgent.activeModeOverride).toBe("debug");
    });

  });

  describe("Slash Command /mode", () => {
    it("should display operational mode status when called with no arguments", () => {
      const lines: any[] = [];
      const ctx: any = {
        agent: mockAgent,
        addLine: (l: any) => lines.push(l),
      };

      modeCommand.execute("", ctx);
      expect(lines.length).toBe(1);
      expect(lines[0].content).toContain("Operational Mode Status");
      expect(lines[0].content).toContain("Available Modes");
      expect(lines[0].content).toContain("implement");
      expect(lines[0].content).toContain("ask");
    });

    it("should switch mode when called with a valid mode name", () => {
      const lines: any[] = [];
      const ctx: any = {
        agent: mockAgent,
        addLine: (l: any) => lines.push(l),
      };

      modeCommand.execute("implement", ctx);
      expect(lines.length).toBe(1);
      expect(lines[0].content).toContain("Active mode successfully switched to 'implement'");
      expect(mockAgent.activeModeOverride).toBe("implement");
    });

    it("should reject invalid modes", () => {
      const lines: any[] = [];
      const ctx: any = {
        agent: mockAgent,
        addLine: (l: any) => lines.push(l),
      };

      modeCommand.execute("superpower", ctx);
      expect(lines.length).toBe(1);
      expect(lines[0].type).toBe("error");
      expect(lines[0].content).toContain("Invalid mode 'superpower'");
    });
  });

  describe("ContextBuilder integration with operational modes", () => {
    it("attaches PDF guidance only for PDF work in a real agent context", async () => {
      const { ContextBuilder } = await import("../src/core/agent/ContextBuilder.js");
      mockAgent.getHistory().addUserMessage("Tolong edit PDF ruang sidang");
      const context = await ContextBuilder.buildContext(mockAgent);
      expect(context.finalSystemPrompt).toContain("PDF DOCUMENT WORKFLOW");
      expect(context.finalSystemPrompt).toContain("PDF_MUTATIONS");
    });

    it("selects Delegate browser guidance for browser work in a real agent context", async () => {
      const { ContextBuilder } = await import("../src/core/agent/ContextBuilder.js");
      mockAgent.getHistory().addUserMessage("Buka halaman Chrome via Delegate CDP");
      const context = await ContextBuilder.buildContext(mockAgent);
      expect(context.finalSystemPrompt).toContain("# BROWSER EXECUTION");
      expect(context.finalSystemPrompt).toContain("transport:'delegate'");
      expect(context.finalSystemPrompt).not.toContain("# PDF DOCUMENT WORKFLOW");
    });
    it("should inject ask mode guidance with switch_mode recommendation when in ask mode", async () => {
      const { ContextBuilder } = await import("../src/core/agent/ContextBuilder.js");
      mockAgent.currentClassification = {
        category: "question",
        confidence: "high",
        reason: "General question",
        heuristicOnly: true,
        classificationTokens: 0,
      };
      // Initial mode is determined by the main agent in RequestProcessor
      // (ModeRouter); ContextBuilder no longer maps category -> mode.
      mockAgent.initialMode = "ask";

      const ctx = await ContextBuilder.buildContext(mockAgent);
      expect(ctx.finalSystemPrompt).toContain("# ACTIVE MODE: ask");
      expect(ctx.finalSystemPrompt).toContain("switch_mode");
      expect(ctx.finalSystemPrompt).toContain("Do not edit or execute mutating commands.");
    });

    it("should respect activeModeOverride in ContextBuilder", async () => {
      const { ContextBuilder } = await import("../src/core/agent/ContextBuilder.js");
      mockAgent.currentClassification = {
        category: "question",
        confidence: "high",
        reason: "General question",
        heuristicOnly: true,
        classificationTokens: 0,
      };
      mockAgent.activeModeOverride = "implement";

      const ctx = await ContextBuilder.buildContext(mockAgent);
      expect(ctx.finalSystemPrompt).toContain("# ACTIVE MODE: implement");
      // Pre-exposed core tools (write_to_file) are visible by default; other
      // tools stay hidden until described.
      expect(ctx.filteredToolDefs.some((t: any) => t.name === "write_to_file")).toBe(true);
      expect(ctx.filteredToolDefs.some((t: any) => t.name === "web_search")).toBe(false);
      const discoveryTools = await mockAgent.getActiveTools();
      const describeTool = discoveryTools.find((t: any) => t.name === "describe_tool");
      expect(describeTool).toBeDefined();
      await describeTool!.execute({ tool: "web_search" }, mockAgent.workingDirectory);
      const afterDiscovery = await ContextBuilder.buildContext(mockAgent);
      expect(afterDiscovery.filteredToolDefs.some((t: any) => t.name === "web_search")).toBe(true);
    });

    it("resets discovered schemas on mode changes and allows rediscovery without looping", async () => {
      const { ContextBuilder } = await import("../src/core/agent/ContextBuilder.js");
      mockAgent.currentClassification = {
        category: "question",
        confidence: "high",
        reason: "Discovery regression",
        heuristicOnly: true,
        classificationTokens: 0,
      };
      mockAgent.setMode("implement", "test dynamic discovery");
      let context = await ContextBuilder.buildContext(mockAgent);
      // web_search is not pre-exposed, so it stays hidden until described.
      expect(context.filteredToolDefs.some((tool: any) => tool.name === "web_search")).toBe(false);

      const discover = async () => {
        const active = await mockAgent.getActiveTools();
        const describe = active.find((tool: any) => tool.name === "describe_tool");
        expect(describe).toBeDefined();
        const response = await describe!.execute({ tool: "web_search" }, mockAgent.workingDirectory);
        expect(String(response)).toContain("web_search");
      };
      await discover();
      context = await ContextBuilder.buildContext(mockAgent);
      expect(context.filteredToolDefs.some((tool: any) => tool.name === "web_search")).toBe(true);

      mockAgent.setMode("ask", "verify discovery reset");
      context = await ContextBuilder.buildContext(mockAgent);
      expect(context.filteredToolDefs.some((tool: any) => tool.name === "web_search")).toBe(false);
      await discover();
      context = await ContextBuilder.buildContext(mockAgent);
      expect(context.filteredToolDefs.some((tool: any) => tool.name === "web_search")).toBe(true);
    });
  });

  describe("preferParallel toggle and status", () => {
    const makeCtx = () => {
      const lines: any[] = [];
      return { lines, ctx: { agent: mockAgent, addLine: (l: any) => lines.push(l) } };
    };

    it("/mode parallel enables preferParallel with user-toggle reason without changing active mode", () => {
      mockAgent.setMode("implement", "setup");
      const { lines, ctx } = makeCtx();
      modeCommand.execute("parallel", ctx);
      expect(mockAgent.initialPreferParallel).toBe(true);
      expect(mockAgent.initialPreferParallelReason).toBe("user-toggle");
      expect(mockAgent.activeModeOverride).toBe("implement");
      expect(lines[0].content).toContain("Prefer parallel enabled");
    });

    it("/mode solo disables preferParallel with user-toggle reason without changing active mode", () => {
      mockAgent.setMode("debug", "setup");
      mockAgent.initialPreferParallel = true;
      const { lines, ctx } = makeCtx();
      modeCommand.execute("solo", ctx);
      expect(mockAgent.initialPreferParallel).toBe(false);
      expect(mockAgent.initialPreferParallelReason).toBe("user-toggle");
      expect(mockAgent.activeModeOverride).toBe("debug");
      expect(lines[0].content).toContain("Prefer parallel disabled");
    });

    it("/mode status shows preferParallel reason and counters", () => {
      mockAgent.initialPreferParallel = true;
      mockAgent.initialPreferParallelReason = "complex-task";
      mockAgent.preferParallelTurns = 3;
      mockAgent.parallelDelegatedTurns = 2;
      const { lines, ctx } = makeCtx();
      modeCommand.execute("", ctx);
      expect(lines[0].content).toContain("Prefer Parallel: yes (reason: complex-task)");
      expect(lines[0].content).toContain("preferParallelTurns=3");
      expect(lines[0].content).toContain("parallelDelegatedTurns=2");
    });

    it("setMode resets preferParallel reason to none", () => {
      mockAgent.initialPreferParallel = true;
      mockAgent.initialPreferParallelReason = "user-toggle";
      mockAgent.setMode("implement", "reset check");
      expect(mockAgent.initialPreferParallel).toBe(false);
      expect(mockAgent.initialPreferParallelReason).toBe("none");
    });
  });
});
