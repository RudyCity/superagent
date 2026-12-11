import { describe, it, expect, vi, afterEach } from "vitest";
import {
  handleGenerationError,
  type GenerationRetryState,
} from "../src/core/agent/loop/Generation.js";
import { MAX_OVERLOADED_RETRIES } from "../src/core/agent/RetryPolicy.js";
import { HistoryCompactor } from "../src/core/agent/HistoryCompactor.js";

function stubAgent() {
  return {
    onEvent: vi.fn(),
    writeToLogFile: vi.fn(),
    delayWithCountdown: vi.fn().mockResolvedValue(undefined),
    conversation: {
      addAssistantMessage: vi.fn(),
      addMessage: vi.fn(),
      getMessages: vi.fn().mockReturnValue([]),
    },
    saveHistory: vi.fn().mockResolvedValue(undefined),
  } as any;
}

function makeState(overrides: Partial<GenerationRetryState> = {}): GenerationRetryState {
  return {
    attempt: 0,
    payload413Count: 0,
    contextOverflowCount: 0,
    currentByteBudget: 3 * 1024 * 1024,
    messages: [{ role: "user", content: "hi" }] as any,
    ...overrides,
  };
}

function makeCtx(overrides: Record<string, any> = {}) {
  const agent = stubAgent();
  const emitRateLimitRetry = vi.fn();
  const ctx: any = {
    mode: "stream",
    agent,
    signal: undefined,
    state: makeState(),
    maxRetries: 3,
    baseDelay: 5000,
    activeTools: [{ name: "read" }],
    modelTools: {},
    toolDefs: [],
    finalSystemPrompt: "sys",
    supportsNativeTools: true,
    injectDynamicContext: vi.fn(),
    emitRateLimitRetry,
    textContent: "",
    reasoningContent: undefined,
    toolCalls: [],
    ...overrides,
  };
  return { ctx, agent, emitRateLimitRetry };
}

const err413 = () => Object.assign(new Error("413 Payload Too Large"), { status: 413 });
const err429 = () => Object.assign(new Error("rate limit exceeded"), { status: 429 });

afterEach(() => {
  vi.restoreAllMocks();
});

describe("handleGenerationError — provider error matrix", () => {
  it("stream 413 throws the detailed payload-limit message once retries are exhausted", async () => {
    const { ctx } = makeCtx({ err: err413(), mode: "stream", state: makeState({ attempt: 3 }) });
    await expect(handleGenerationError(ctx)).rejects.toThrow(/Payload size limit exceeded \(413\)\. System prompt/);
  });

  it("non-stream 413 throws the short payload-limit message once retries are exhausted", async () => {
    const { ctx } = makeCtx({ err: err413(), mode: "non-stream", state: makeState({ attempt: 3 }) });
    await expect(handleGenerationError(ctx)).rejects.toThrow(/^Payload size limit exceeded \(413\)\.$/);
  });

  it("xml 413 goes through payload recovery instead of throwing", async () => {
    const spy = vi.spyOn(HistoryCompactor, "handlePayload413").mockResolvedValue({
      messages: [{ role: "user", content: "compacted" }] as any,
      newByteBudget: 999,
    } as any);
    const { ctx } = makeCtx({ err: err413(), mode: "xml-fallback", maxRetries: 10 });
    const outcome: any = await handleGenerationError(ctx);
    expect(outcome.handled).toBe(false);
    expect(ctx.state.payload413Count).toBe(1);
    expect(ctx.state.currentByteBudget).toBe(999);
    expect(outcome.messages[0].content).toBe("compacted");
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("429 retries with an overloaded-retry event inside the budget", async () => {
    const { ctx, agent, emitRateLimitRetry } = makeCtx({ err: err429(), mode: "stream" });
    const outcome: any = await handleGenerationError(ctx);
    expect(outcome.handled).toBe(false);
    expect(ctx.state.attempt).toBe(1);
    expect(emitRateLimitRetry).toHaveBeenCalledTimes(1);
    expect(agent.delayWithCountdown).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["stream", /Stream error after/],
    ["non-stream", /Generate text failed after/],
    ["xml-fallback", /preset stream failed after/],
  ] as const)("429 exhausted throws the %s generic message", async (mode, pattern) => {
    const { ctx } = makeCtx({
      err: err429(),
      mode,
      maxRetries: mode === "xml-fallback" ? 10 : 3,
      state: makeState({ attempt: MAX_OVERLOADED_RETRIES }),
    });
    await expect(handleGenerationError(ctx)).rejects.toThrow(pattern);
  });

  it("context overflow recovers through HistoryCompactor and returns the compacted messages", async () => {
    const spy = vi.spyOn(HistoryCompactor, "handleContextOverflow").mockResolvedValue({
      messages: [{ role: "user", content: "compacted ctx" }] as any,
    } as any);
    const { ctx } = makeCtx({
      err: new Error("context length exceeded: prompt is too long"),
      mode: "stream",
    });
    const outcome: any = await handleGenerationError(ctx);
    expect(outcome.handled).toBe(false);
    expect(ctx.state.contextOverflowCount).toBe(1);
    expect(outcome.messages[0].content).toBe("compacted ctx");
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("empty response throws the empty-response error once retries are exhausted (stream and non-stream)", async () => {
    for (const mode of ["stream", "non-stream"] as const) {
      const { ctx } = makeCtx({
        err: new Error("Empty response from model. Check your endpoint/model config."),
        mode,
        state: makeState({ attempt: 3 }),
      });
      await expect(handleGenerationError(ctx)).rejects.toThrow(/Empty response from model/);
    }
  });

  it("image-unsupported errors strip images and retry (stream mode)", async () => {
    const { ctx, agent } = makeCtx({
      err: new Error("This model does not support image input"),
      mode: "stream",
      state: makeState({
        messages: [{
          role: "user",
          content: [
            { type: "image", image: "data:image/png;base64,xxx" },
            { type: "text", text: "hi" },
          ],
        }] as any,
      }),
    });
    const outcome: any = await handleGenerationError(ctx);
    expect(outcome.handled).toBe(false);
    const contents = JSON.stringify(outcome.messages);
    expect(contents).not.toContain('"image"');
    expect(agent.onEvent).toHaveBeenCalledWith(
      expect.objectContaining({ content: expect.stringContaining("does not support image input") }),
    );
  });

  it("unavailable-tool errors are handled by recording the failed call", async () => {
    const { ctx, agent } = makeCtx({
      err: new Error(`tried to call unavailable tool "nope_tool"`),
      mode: "stream",
    });
    const outcome: any = await handleGenerationError(ctx);
    expect(outcome.handled).toBe(true);
    expect(agent.conversation.addAssistantMessage).toHaveBeenCalledTimes(1);
    expect(agent.saveHistory).toHaveBeenCalledTimes(1);
  });

  it("invalid tool arguments are handled in stream mode but not in xml mode", async () => {
    const err = Object.assign(new Error("Invalid arguments for tool read: bad json"), {
      name: "AI_InvalidToolArgumentsError",
    });
    const stream = makeCtx({ err, mode: "stream" });
    const streamOutcome: any = await handleGenerationError(stream.ctx);
    expect(streamOutcome.handled).toBe(true);

    const xml = makeCtx({ err, mode: "xml-fallback", maxRetries: 10 });
    // XML mode has no invalid-arguments handler; the error is non-retryable
    // ("invalid arguments for tool" is excluded), so it propagates as-is.
    await expect(handleGenerationError(xml.ctx)).rejects.toThrow("Invalid arguments for tool read");
  });
});
