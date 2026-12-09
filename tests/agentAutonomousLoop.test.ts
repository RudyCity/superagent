import "./mocks/optionalEsmSpies.js";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import os from "os";
import path from "path";
import fs from "fs";

const tempHome = path.join(process.cwd(), "tests", "temp-home-autonomous");
vi.spyOn(os, "homedir").mockReturnValue(tempHome);

import { Agent } from "../src/core/agent.js";
import { LoopIterationProcessor } from "../src/core/agent/LoopIterationProcessor.js";
import { MAX_AUTONOMOUS_CONTINUATIONS, MAX_TEXT_ONLY_CONTINUATIONS } from "../src/core/agent/ChecklistContinuationGuard.js";
import { ToolExecutor } from "../src/core/agent/ToolExecutor.js";
import * as aiModule from "ai";
import * as configModule from "../src/core/config.js";

function mockTextStream(text: string) {
  return {
    fullStream: (async function* () {
      yield { type: "text-delta", textDelta: text };
    })(),
    usage: Promise.resolve({ promptTokens: 10, completionTokens: 10 }),
  } as any;
}

function mockToolCallStream(toolName: string, args: Record<string, unknown>) {
  return {
    fullStream: (async function* () {
      yield { type: "tool-call", toolCallId: "call-advisor-1", toolName, args };
    })(),
    usage: Promise.resolve({ promptTokens: 10, completionTokens: 10 }),
  } as any;
}

describe("Autonomous Loop Execution Engine", () => {
  let streamTextSpy: any;
  let getConfigSpy: any;

  beforeEach(() => {
    vi.clearAllMocks();
    if (fs.existsSync(tempHome)) {
      fs.rmSync(tempHome, { recursive: true, force: true });
    }

    getConfigSpy = vi.spyOn(configModule, "getConfig").mockReturnValue({
      provider: "openai",
      model: "gpt-4",
      apiKey: "fake-key",
      disableStreaming: false,
      workingDirectory: process.cwd(),
      systemPrompt: "Base Master Agent Prompt Content",
    } as any);

    streamTextSpy = vi.spyOn(aiModule, "streamText");
  });

  afterEach(() => {
    if (fs.existsSync(tempHome)) {
      fs.rmSync(tempHome, { recursive: true, force: true });
    }
    vi.restoreAllMocks();
  });

  it("Agent.isAutonomous defaults to false and can be set", () => {
    const agent = new Agent(vi.fn(), vi.fn(), vi.fn());
    expect(agent.isAutonomous).toBe(false);
    agent.isAutonomous = true;
    expect(agent.isAutonomous).toBe(true);
  });

  it("does not break on intermediate text-only response during autonomous execution", async () => {
    const agent = new Agent(vi.fn(), vi.fn(), vi.fn());
    agent.isAutonomous = true;
    agent.conversation.addUserMessage("Refactor the payment module autonomously");

    streamTextSpy.mockReturnValue(mockTextStream("I have inspected the files and will now update the configuration."));

    const result = await LoopIterationProcessor.processIteration(agent, 0, 50);
    expect(result.shouldBreak).toBe(false);
    expect(agent.textOnlyContinuationNudges).toBe(1);

    const messages = agent.conversation.getMessages();
    const lastMessage = messages[messages.length - 1];
    expect(lastMessage.role).toBe("system");
    expect(lastMessage.content).toContain("[SYS] Autonomous execution is in progress.");
  });

  it("breaks when model outputs TASK_COMPLETE in autonomous execution", async () => {
    const agent = new Agent(vi.fn(), vi.fn(), vi.fn());
    agent.isAutonomous = true;
    agent.conversation.addUserMessage("Refactor the payment module autonomously");

    streamTextSpy.mockReturnValue(mockTextStream("All tasks completed.\nTASK_COMPLETE: Successfully refactored payment module."));

    const result = await LoopIterationProcessor.processIteration(agent, 1, 50);
    expect(result.shouldBreak).toBe(true);
    expect(result.goalStatus).toBe("complete");
  });

  it("breaks when model requests user input or reports a blocker", async () => {
    const agent = new Agent(vi.fn(), vi.fn(), vi.fn());
    agent.isAutonomous = true;
    agent.conversation.addUserMessage("Update payment credentials");

    streamTextSpy.mockReturnValue(mockTextStream("Please provide your Stripe API key to proceed."));

    const result = await LoopIterationProcessor.processIteration(agent, 1, 50);
    expect(result.shouldBreak).toBe(true);
  });

  it("respects MAX_AUTONOMOUS_CONTINUATIONS limit to prevent runaway loops", async () => {
    const agent = new Agent(vi.fn(), vi.fn(), vi.fn());
    agent.isAutonomous = true;
    agent.conversation.addUserMessage("Do long running task");
    agent.textOnlyContinuationNudges = MAX_AUTONOMOUS_CONTINUATIONS;

    streamTextSpy.mockReturnValue(mockTextStream("Still thinking about how to proceed..."));

    const result = await LoopIterationProcessor.processIteration(agent, 5, 50);
    expect(result.shouldBreak).toBe(true);
  });

  it("non-autonomous agent stops after MAX_TEXT_ONLY_CONTINUATIONS nudges", async () => {
    const agent = new Agent(vi.fn(), vi.fn(), vi.fn());
    agent.isAutonomous = false;
    agent.goalMode = null;
    agent.conversation.addUserMessage("What is the capital of France?");
    agent.textOnlyContinuationNudges = MAX_TEXT_ONLY_CONTINUATIONS;

    streamTextSpy.mockReturnValue(mockTextStream("The capital of France is Paris."));

    const result = await LoopIterationProcessor.processIteration(agent, 0, 50);
    expect(result.shouldBreak).toBe(true);
  });

  it("sends the advisor notice to the model on the next iteration", async () => {
    const agent = new Agent(vi.fn(), vi.fn(), vi.fn());
    agent.isAutonomous = true;
    agent.conversation.addUserMessage("Inspect src/core/agent.ts and keep going");
    // Any repeated call is warned immediately, so one tool step is enough to
    // produce a real advisor notice (never a pause).
    agent.advisor.updateOptions({
      warningThreshold: 1,
      pauseThreshold: 99,
      errorThreshold: 99,
      enablePatternMemory: false,
    });

    streamTextSpy.mockReturnValueOnce(mockToolCallStream("read", { filePath: "src/core/agent.ts" }));
    const executeSpy = vi.spyOn(ToolExecutor, "executeTools").mockResolvedValue([
      { toolCallId: "call-advisor-1", name: "read", result: "agent content", isError: false } as any,
    ]);

    await LoopIterationProcessor.processIteration(agent, 0, 50);
    expect(executeSpy).toHaveBeenCalled();

    const storedNotice = agent.conversation
      .getMessages()
      .find(m => m.role === "system" && String(m.content).includes("ADVISOR WARNING"));
    expect(storedNotice).toBeDefined();

    // Second turn: this is exactly what the model stub receives.
    streamTextSpy.mockReturnValueOnce(mockTextStream("Inspection complete."));
    await LoopIterationProcessor.processIteration(agent, 1, 50);

    const lastRequest = streamTextSpy.mock.calls[streamTextSpy.mock.calls.length - 1][0];
    const sentToModel = JSON.stringify(lastRequest.messages);
    expect(sentToModel).toContain("[SYSTEM NOTICE]");
    expect(sentToModel).toContain("ADVISOR WARNING");
  });

  it("does not reset text-only nudges when a read-only batch repeats identical results", async () => {
    const agent = new Agent(vi.fn(), vi.fn(), vi.fn());
    agent.isAutonomous = true;
    agent.conversation.addUserMessage("Inspect the same file repeatedly");
    agent.textOnlyContinuationNudges = 3;
    // Signature of the previous identical read batch (toolName:result).
    agent.lastToolProgressSignature = "read:agent content";

    streamTextSpy.mockReturnValueOnce(mockToolCallStream("read", { filePath: "src/core/agent.ts" }));
    vi.spyOn(ToolExecutor, "executeTools").mockResolvedValue([
      { toolCallId: "call-1", name: "read", result: "agent content", isError: false } as any,
    ]);

    await LoopIterationProcessor.processIteration(agent, 0, 50);
    expect(agent.textOnlyContinuationNudges).toBe(3);
  });

  it("resets text-only nudges when a tool batch returns new information", async () => {
    const agent = new Agent(vi.fn(), vi.fn(), vi.fn());
    agent.isAutonomous = true;
    agent.conversation.addUserMessage("Inspect a file");
    agent.textOnlyContinuationNudges = 3;
    agent.lastToolProgressSignature = "read:some earlier content";

    streamTextSpy.mockReturnValueOnce(mockToolCallStream("read", { filePath: "src/core/agent.ts" }));
    vi.spyOn(ToolExecutor, "executeTools").mockResolvedValue([
      { toolCallId: "call-1", name: "read", result: "brand new content", isError: false } as any,
    ]);

    await LoopIterationProcessor.processIteration(agent, 0, 50);
    expect(agent.textOnlyContinuationNudges).toBe(0);
    expect(agent.lastToolProgressSignature).toBe("read:brand new content");
  });
});
