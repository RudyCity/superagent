import "./mocks/optionalEsmSpies.js";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import os from "os";
import path from "path";
import fs from "fs";

const tempHome = path.join(process.cwd(), "tests", "temp-home-retry-payload");
vi.spyOn(os, "homedir").mockReturnValue(tempHome);

import { Agent } from "../src/core/agent.js";
import { LoopIterationProcessor } from "../src/core/agent/LoopIterationProcessor.js";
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

describe("429 retry status payload", () => {
  let streamTextSpy: any;

  beforeEach(() => {
    vi.clearAllMocks();
    fs.rmSync(tempHome, { recursive: true, force: true });

    vi.spyOn(configModule, "getConfig").mockReturnValue({
      provider: "openai",
      model: "gpt-4",
      apiKey: "fake-key",
      disableStreaming: false,
      workingDirectory: process.cwd(),
      systemPrompt: "Base Agent Prompt Content",
    } as any);
    vi.spyOn(configModule, "getActiveProviderName").mockReturnValue("test-provider");

    streamTextSpy = vi.spyOn(aiModule, "streamText");
  });

  afterEach(() => {
    fs.rmSync(tempHome, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it("emits one structured retry payload and logs the provider-attributed wait", async () => {
    const onEvent = vi.fn();
    const agent = new Agent(onEvent as any, vi.fn(async () => true) as any, vi.fn(async () => "continue") as any);
    agent.conversation.addUserMessage("Summarize the workspace layout.");

    const writeSpy = vi.spyOn(agent, "writeToLogFile").mockImplementation(() => {});
    vi.spyOn(agent, "delayWithCountdown").mockResolvedValue(undefined);

    streamTextSpy
      .mockImplementationOnce(() => {
        throw Object.assign(new Error("429 Too Many Requests"), { statusCode: 429 });
      })
      .mockReturnValueOnce(mockTextStream("Recovered after the backoff."));

    const result = await LoopIterationProcessor.processIteration(agent, 0, 50);
    expect(result).toBeDefined();

    const events = onEvent.mock.calls.map((call) => call[0] as any);
    const retryEvents = events.filter((event) => event?.type === "text" && event.retry);
    expect(retryEvents).toHaveLength(1);

    const retry = retryEvents[0].retry;
    expect(retry).toMatchObject({
      label: "Rate limit (429)",
      attempt: 1,
      maxRetries: 5,
      source: "backoff",
      provider: "test-provider",
    });
    // Ladder base is 5s, spread by the ±20% jitter and clamped.
    expect(retry.delayMs).toBeGreaterThanOrEqual(4000);
    expect(retry.delayMs).toBeLessThanOrEqual(6000);
    expect(retry.waitMs).toBe(retry.delayMs);
    expect(retryEvents[0].content).toContain("Rate limit (429)");
    expect(retryEvents[0].content).toContain("(attempt 1/5)");

    const logs = writeSpy.mock.calls.map((call) => String(call[1] ?? call[0]));
    expect(
      logs.some(
        (line) =>
          line.includes("[rate-limit] provider=test-provider") &&
          line.includes("attempt=1/5") &&
          line.includes("source=backoff"),
      ),
    ).toBe(true);
    expect(
      logs.some(
        (line) => line.includes("[rate-limit] summary") && line.includes("attempts=1"),
      ),
    ).toBe(true);
  });
});
