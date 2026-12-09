import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "fs";
import path from "path";
import os from "os";

// Keep agent logging away from the real global config dir.
const tempHome = path.join(process.cwd(), "tests", "temp-home-footer-wiring");
vi.spyOn(os, "homedir").mockReturnValue(tempHome);

import { Agent } from "../src/core/agent.js";
import type { AgentEvent } from "../src/core/agent.js";
import {
  getPromptCacheSnapshot,
  resetPromptCacheTelemetry,
} from "../src/core/telemetry/promptCacheTelemetry.js";

afterEach(() => {
  resetPromptCacheTelemetry();
  if (fs.existsSync(tempHome)) {
    fs.rmSync(tempHome, { recursive: true, force: true });
  }
});

function makeAgent() {
  const events: AgentEvent[] = [];
  const agent = new Agent(
    (event) => events.push(event),
    async () => true,
    async () => "No, stop here",
  );
  return { agent, events };
}

/**
 * The four `token_usage` emitters (fast path, loop processor, streaming and
 * non-streaming) all reach the footer through `agent.onEvent`, so this is the
 * seam that decides whether the ratio is measured against the right prompt.
 */
describe("footer prompt-cache wiring", () => {
  it("records the cached count reported by the root agent", () => {
    const { agent, events } = makeAgent();

    agent.onEvent({
      type: "token_usage",
      promptTokens: 1_000,
      completionTokens: 20,
      cachedPromptTokens: 900,
    });

    expect(getPromptCacheSnapshot()).toEqual({
      cachedPromptTokens: 900,
      cacheReported: true,
    });
    // The UI still receives the event; the footer only gains an extra fact.
    expect(events).toHaveLength(1);
  });

  it("ignores subagent usage so the denominator stays the footer's prompt total", () => {
    const { agent } = makeAgent();
    agent.tier = "subagent";

    agent.onEvent({
      type: "token_usage",
      promptTokens: 5_000,
      completionTokens: 100,
      cachedPromptTokens: 4_000,
    });

    expect(getPromptCacheSnapshot()).toEqual({
      cachedPromptTokens: 0,
      cacheReported: false,
    });
  });

  it("leaves the ratio unreported when the provider omits cache accounting", () => {
    const { agent } = makeAgent();

    agent.onEvent({ type: "token_usage", promptTokens: 800, completionTokens: 40 });

    expect(getPromptCacheSnapshot()).toEqual({
      cachedPromptTokens: 0,
      cacheReported: false,
    });
  });

  it("keeps a real zero as a reported total miss", () => {
    const { agent } = makeAgent();

    agent.onEvent({
      type: "token_usage",
      promptTokens: 800,
      completionTokens: 40,
      cachedPromptTokens: 0,
    });

    expect(getPromptCacheSnapshot()).toEqual({
      cachedPromptTokens: 0,
      cacheReported: true,
    });
  });
});
