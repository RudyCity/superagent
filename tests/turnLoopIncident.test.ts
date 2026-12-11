import "./mocks/optionalEsmSpies.js";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import os from "os";
import path from "path";
import fs from "fs";

const tempHome = path.join(process.cwd(), "tests", "temp-home-turnloop-incident");
vi.spyOn(os, "homedir").mockReturnValue(tempHome);

import { Agent } from "../src/core/agent.js";
import { TurnLoop } from "../src/core/agent/loop/TurnLoop.js";
import { MAX_TEXT_ONLY_CONTINUATIONS } from "../src/core/agent/loop/EndClassifier.js";
import { replayChatEvents } from "../src/core/utils/chatRuntimeLedger.js";
import * as aiModule from "ai";
import * as configModule from "../src/core/config.js";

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
});
