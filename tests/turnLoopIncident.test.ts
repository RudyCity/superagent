import "./mocks/optionalEsmSpies.js";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import os from "os";
import path from "path";
import fs from "fs";

const tempHome = path.join(process.cwd(), "tests", "temp-home-turnloop-incident");
vi.spyOn(os, "homedir").mockReturnValue(tempHome);

import { Agent } from "../src/core/agent.js";
import { TurnLoop } from "../src/core/agent/loop/TurnLoop.js";
import { ToolExecutor } from "../src/core/agent/ToolExecutor.js";
import { MAX_TEXT_ONLY_CONTINUATIONS } from "../src/core/agent/loop/EndClassifier.js";
import { replayChatEvents } from "../src/core/utils/chatRuntimeLedger.js";
import * as aiModule from "ai";
import * as configModule from "../src/core/config.js";
import * as jsonConfigModule from "../src/core/config/jsonConfig.js";

function mockTextStream(text: string) {
  return {
    fullStream: (async function* () {
      yield { type: "text-delta", textDelta: text };
    })(),
    usage: Promise.resolve({ promptTokens: 10, completionTokens: 10 }),
    finishReason: Promise.resolve("stop"),
  } as any;
}

const INCIDENT_PREAMBLE =
  "Lanjut ke perbaikan — `listHistorySessions` ternyata sudah DB-backed, tapi loop hybrid masih membaca file JSON 0-byte dan membuang sesi saat parse gagal. Saya ambil potongan presisi loop tersebut untuk patch fallback ke DB.";

describe("TurnLoop incident pattern (sess_1796936899044_n0ecrv)", () => {
  let streamTextSpy: any;

  beforeEach(() => {
    vi.clearAllMocks();
    if (fs.existsSync(tempHome)) {
      fs.rmSync(tempHome, { recursive: true, force: true });
    }
    vi.spyOn(configModule, "getConfig").mockReturnValue({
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

  it("continues a late-iteration action preamble instead of silently ending the turn", async () => {
    const onEvent = vi.fn();
    const agent = new Agent(onEvent, vi.fn(), vi.fn());
    agent.conversation.addUserMessage("lanjutkan perbaikan search_history");
    streamTextSpy.mockReturnValue(mockTextStream(INCIDENT_PREAMBLE));

    const result = await TurnLoop.processIteration(agent, 60, 100);

    expect(result.shouldBreak).toBe(false);
    expect(agent.textOnlyContinuationNudges).toBe(1);
    const messages = agent.conversation.getMessages();
    const lastMessage = messages[messages.length - 1];
    expect(lastMessage.role).toBe("system");
    expect(String(lastMessage.content)).toContain("[SYS] Continue immediately.");
    agent.dispose?.();
  });

  it("fails incomplete explicitly when the preamble budget is exhausted", async () => {
    const onEvent = vi.fn();
    const agent = new Agent(onEvent, vi.fn(), vi.fn());
    agent.conversation.addUserMessage("lanjutkan perbaikan search_history");
    agent.textOnlyContinuationNudges = MAX_TEXT_ONLY_CONTINUATIONS;
    streamTextSpy.mockReturnValue(mockTextStream(INCIDENT_PREAMBLE));

    const result = await TurnLoop.processIteration(agent, 60, 100);

    expect(result.shouldBreak).toBe(true);
    expect(result.taskIncomplete).toBe(true);
    expect(result.goalStatus).toBe("incomplete");
    const emitted = onEvent.mock.calls.map((c: any[]) => String(c?.[0]?.content ?? "")).join("\n");
    expect(emitted).toContain("continuation budget is exhausted");
    agent.dispose?.();
  });

  it("persists the TURN_END journal event to chat_event_journal", async () => {
    const agent = new Agent(vi.fn(), vi.fn(), vi.fn());
    agent.sessionId = "sess-journal-incident-test";
    agent.conversation.addUserMessage("lanjutkan perbaikan search_history");
    streamTextSpy.mockReturnValue(mockTextStream(INCIDENT_PREAMBLE));

    await TurnLoop.processIteration(agent, 60, 100);

    const { events } = replayChatEvents("sess-journal-incident-test", "0");
    expect(events.some((e) => e.includes('"turn_end"') && e.includes("continue:preamble"))).toBe(true);
    agent.dispose?.();
  });

  it("holds a duplicate streamed preamble and drops it when the tool call arrives (U2)", async () => {
    const onEvent = vi.fn();
    const agent = new Agent(onEvent, vi.fn(), vi.fn());
    agent.conversation.addUserMessage("lanjutkan perbaikan search_history");
    const PRE = "Lanjut ke perbaikan — saya ambil potongan presisi loop tersebut untuk patch fallback ke DB.";
    agent.conversation.addAssistantMessage(PRE, [{ id: "prev-1", name: "read", args: {} }] as any, undefined, undefined);
    const executeSpy = vi.spyOn(ToolExecutor, "executeTools").mockResolvedValue([
      { toolCallId: "call-u2", name: "read", result: "ok" },
    ] as any);
    streamTextSpy.mockReturnValue({
      fullStream: (async function* () {
        yield { type: "text-delta", textDelta: PRE.slice(0, 40) };
        yield { type: "text-delta", textDelta: PRE.slice(40) };
        yield { type: "tool-call", toolCallId: "call-u2", toolName: "read", args: { filePath: "src/core/agent/loop/TurnLoop.ts" } };
      })(),
      usage: Promise.resolve({ promptTokens: 10, completionTokens: 10 }),
      finishReason: Promise.resolve("tool-calls"),
    } as any);

    const result = await TurnLoop.processIteration(agent, 0, 50);

    expect(result.shouldBreak).toBe(false);
    expect(executeSpy).toHaveBeenCalled();
    const emittedPreamble = onEvent.mock.calls
      .map((c: any[]) => String(c?.[0]?.content ?? ""))
      .filter((t: string) => t.includes("Lanjut ke perbaikan"))
      .join("");
    expect(emittedPreamble).toBe("");
    agent.dispose?.();
  });

  it("releases unique streamed text early, before the stream ends (U2)", async () => {
    const onEvent = vi.fn();
    const agent = new Agent(onEvent, vi.fn(), vi.fn());
    agent.conversation.addUserMessage("inspect loop files");
    const UNIQUE = "Unique narration chunk that cannot be a duplicate of anything before it.";
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    vi.spyOn(ToolExecutor, "executeTools").mockResolvedValue([
      { toolCallId: "call-u2b", name: "read", result: "ok" },
    ] as any);
    streamTextSpy.mockReturnValue({
      fullStream: (async function* () {
        yield { type: "text-delta", textDelta: UNIQUE };
        await gate;
        yield { type: "tool-call", toolCallId: "call-u2b", toolName: "read", args: { filePath: "src/core/agent/loop/TurnLoop.ts" } };
      })(),
      usage: Promise.resolve({ promptTokens: 10, completionTokens: 10 }),
      finishReason: Promise.resolve("tool-calls"),
    } as any);

    const pending = TurnLoop.processIteration(agent, 0, 50);
    let emittedEarly = false;
    for (let k = 0; k < 200 && !emittedEarly; k++) {
      await new Promise((r) => setTimeout(r, 10));
      emittedEarly = onEvent.mock.calls.some((c: any[]) =>
        String(c?.[0]?.content ?? "").includes("Unique narration chunk"));
    }
    release();
    const result = await pending;

    expect(emittedEarly).toBe(true);
    expect(result.shouldBreak).toBe(false);
    agent.dispose?.();
  });

  it("asks via onQuestion when the non-goal iteration budget is exhausted (U3)", async () => {
    const onQuestion = vi.fn().mockResolvedValue("No, stop here");
    const agent = new Agent(vi.fn(), vi.fn(), onQuestion);
    vi.spyOn(configModule, "getSettings").mockReturnValue({ maxIterations: 1, enableAdvisor: false } as any);
    // TurnLoop imports getSettings from jsonConfig directly; without this
    // spy the real (unlimited) setting makes the mocked never-breaking
    // iteration loop spin until OOM.
    vi.spyOn(jsonConfigModule, "getSettings").mockReturnValue({ maxIterations: 1, enableAdvisor: false } as any);
    vi.spyOn(TurnLoop, "processIteration").mockResolvedValue({ shouldBreak: false } as any);

    const result = await (agent as any).runAgentLoop();

    expect(onQuestion).toHaveBeenCalledTimes(1);
    expect(String(onQuestion.mock.calls[0][0])).toContain("Reached maximum iteration limit of 1 steps");
    expect(result).toBe("incomplete");
    agent.dispose?.();
  });

  it("auto-continues goal mode past one iteration block without asking (U3)", async () => {
    const onQuestion = vi.fn().mockResolvedValue("No, stop here");
    const agent = new Agent(vi.fn(), vi.fn(), onQuestion);
    agent.goalMode = "finish the loop work";
    agent.goalMaxIterations = 1;
    vi.spyOn(configModule, "getSettings").mockReturnValue({ maxIterations: 0, enableAdvisor: false } as any);
    vi.spyOn(jsonConfigModule, "getSettings").mockReturnValue({ maxIterations: 0, enableAdvisor: false } as any);
    vi.spyOn(TurnLoop, "processIteration")
      .mockResolvedValueOnce({ shouldBreak: false } as any)
      .mockResolvedValue({ shouldBreak: true, goalStatus: "complete" } as any);

    const result = await (agent as any).runAgentLoop();

    expect(onQuestion).not.toHaveBeenCalled();
    expect(result).toBe("completed");
    agent.dispose?.();
  });
});
