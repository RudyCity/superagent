import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createOpenAI } from "@ai-sdk/openai";
import { createAnthropic } from "@ai-sdk/anthropic";
import {
  createRetryingFetch,
  getProviderTransportMetrics,
  resetProviderTransportMetrics,
  setProviderTransportLogSink,
} from "../src/core/net/retryingFetch.js";

/**
 * Integration proof for the wiring in `src/core/config/models.ts`: a real SDK
 * provider instance must send its request through the retrying transport, so a
 * dropped pre-response socket is replayed inside the provider call instead of
 * failing the agent turn. No network is touched; the transport is stubbed.
 */

function socketClosedError(): Error {
  return new Error("The socket connection was closed unexpectedly");
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

const openAiChatCompletion = {
  id: "chatcmpl-test",
  object: "chat.completion",
  created: 1_700_000_000,
  model: "gpt-test",
  choices: [{ index: 0, message: { role: "assistant", content: "pong" }, finish_reason: "stop" }],
  usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
};

const anthropicMessage = {
  id: "msg_test",
  type: "message",
  role: "assistant",
  model: "claude-test",
  content: [{ type: "text", text: "pong" }],
  stop_reason: "end_turn",
  stop_sequence: null,
  usage: { input_tokens: 5, output_tokens: 2 },
};

const callOptions = {
  inputFormat: "messages",
  mode: { type: "regular" },
  prompt: [{ role: "user", content: [{ type: "text", text: "ping" }] }],
};

describe("provider transport wiring", () => {
  beforeEach(() => resetProviderTransportMetrics());
  afterEach(() => setProviderTransportLogSink(null));

  it("replays an OpenAI-compatible provider call after a dropped socket", async () => {
    const calls: string[] = [];
    const transport = createRetryingFetch(
      async (input) => {
        calls.push(String(input));
        if (calls.length === 1) throw socketClosedError();
        return jsonResponse(openAiChatCompletion);
      },
      { sleep: async () => {} },
    );

    const provider = createOpenAI({ apiKey: "test-key", baseURL: "http://127.0.0.1:9/v1", fetch: transport });
    const model = provider("gpt-test") as unknown as { doGenerate: (options: unknown) => Promise<{ text?: string }> };

    const result = await model.doGenerate(callOptions);

    expect(calls).toHaveLength(2);
    expect(calls[0]).toContain("/chat/completions");
    expect(result.text).toBe("pong");

    const metrics = getProviderTransportMetrics();
    expect(metrics.retries).toBe(1);
    expect(metrics.recovered).toBe(1);
    expect(metrics.exhausted).toBe(0);
  });

  it("replays an Anthropic provider call after a dropped socket", async () => {
    const calls: string[] = [];
    const transport = createRetryingFetch(
      async (input) => {
        calls.push(String(input));
        if (calls.length === 1) throw socketClosedError();
        return jsonResponse(anthropicMessage);
      },
      { sleep: async () => {} },
    );

    const provider = createAnthropic({ apiKey: "test-key", baseURL: "http://127.0.0.1:9/v1", fetch: transport });
    const model = provider("claude-test") as unknown as { doGenerate: (options: unknown) => Promise<{ text?: string }> };

    const result = await model.doGenerate(callOptions);

    expect(calls).toHaveLength(2);
    expect(result.text).toBe("pong");
    expect(getProviderTransportMetrics().recovered).toBe(1);
  });

  it("reports a recovered drop to the installed log sink", async () => {
    const lines: string[] = [];
    setProviderTransportLogSink((line) => lines.push(line));

    let attempt = 0;
    const transport = createRetryingFetch(
      async () => {
        attempt++;
        if (attempt === 1) throw socketClosedError();
        return jsonResponse(openAiChatCompletion);
      },
      { sleep: async () => {} },
    );

    await transport("http://127.0.0.1:9/v1/chat/completions", { method: "POST", body: "{}" });

    expect(lines.some((line) => line.includes("[provider-transport] retrying after socket drop"))).toBe(true);
    expect(lines.some((line) => line.includes("recovered on attempt 2"))).toBe(true);
  });
});
