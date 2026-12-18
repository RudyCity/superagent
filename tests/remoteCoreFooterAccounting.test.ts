import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { RemoteCoreAgent } from "../src/core/remoteCoreAgent.js";
import {
  getPromptCacheSnapshot,
  resetPromptCacheTelemetry,
} from "../src/core/telemetry/promptCacheTelemetry.js";

const noopEvent = () => {};

let tempHome = "";
let previousConfigDir: string | undefined;

beforeEach(() => {
  tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "sa-remote-footer-"));
  previousConfigDir = process.env.SUPERAGENT_CONFIG_DIR;
  process.env.SUPERAGENT_CONFIG_DIR = tempHome;
  resetPromptCacheTelemetry();
});

afterEach(() => {
  resetPromptCacheTelemetry();
  if (previousConfigDir === undefined) {
    delete process.env.SUPERAGENT_CONFIG_DIR;
  } else {
    process.env.SUPERAGENT_CONFIG_DIR = previousConfigDir;
  }
  // Recursive deletes stay inside the OS temp root.
  if (tempHome && tempHome.startsWith(os.tmpdir()) && fs.existsSync(tempHome)) {
    try {
      fs.rmSync(tempHome, { recursive: true, force: true });
    } catch {
      // Windows may briefly lock the config file; temp cleanup is best-effort.
    }
  }
});

function makeAgent(): RemoteCoreAgent {
  return new RemoteCoreAgent(noopEvent, async () => true, async () => "");
}

describe("Remote Core footer accounting", () => {
  it("computes the same compaction threshold as the in-process context manager", () => {
    const cm = makeAgent().getContextManager() as any;

    cm.setModel("gpt-4o");
    cm.setThreshold(200_000);
    expect(cm.getAdaptiveThreshold()).toBe(160_000);

    // Windows at or above 500k compact against a bounded 300k working set, not
    // the advertised window; the footer's denominator must match the engine.
    cm.setThreshold(1_000_000);
    expect(cm.getAdaptiveThreshold()).toBe(300_000);
  });

  it("treats the reported prompt total as a floor for the transcript estimate", () => {
    const cm = makeAgent().getContextManager() as any;

    // A replica that has not caught up must not report an empty window.
    expect(cm.estimateTokensForAll([]).total).toBe(0);
    cm.recordActualPromptUsage(42_000);
    expect(cm.getLastReportedPromptTokens()).toBe(42_000);
    expect(cm.estimateTokensForAll([]).total).toBe(42_000);
  });

  it("feeds Core token_usage into the footer cache telemetry", () => {
    const agent = makeAgent();
    (agent as any).handleCoreEvent({
      type: "agent_event",
      event: {
        type: "token_usage",
        promptTokens: 5_000,
        completionTokens: 20,
        cachedPromptTokens: 4_000,
        durationMs: 1_000,
      },
    });

    expect(getPromptCacheSnapshot()).toEqual({
      cachedPromptTokens: 4_000,
      cacheReported: true,
    });
    expect((agent.getContextManager() as any).getLastReportedPromptTokens()).toBe(5_000);
  });

  it("keeps subagent usage out of the footer cache ratio", () => {
    const agent = makeAgent();
    agent.tier = "subagent";
    (agent as any).handleCoreEvent({
      type: "agent_event",
      event: {
        type: "token_usage",
        promptTokens: 9_000,
        completionTokens: 30,
        cachedPromptTokens: 8_000,
      },
    });

    expect(getPromptCacheSnapshot()).toEqual({
      cachedPromptTokens: 0,
      cacheReported: false,
    });
  });

  it("counts model rounds as steps instead of tool calls", () => {
    const agent = makeAgent();
    const send = (event: Record<string, unknown>) =>
      (agent as any).handleCoreEvent({ type: "agent_event", event });

    send({ type: "token_usage", promptTokens: 1_000, completionTokens: 10 });
    send({ type: "tool_start", toolCall: { id: "t1", name: "read_file", args: {} } });
    send({ type: "tool_start", toolCall: { id: "t2", name: "grep", args: {} } });
    // The second round reports usage but calls no tool: it is still a step.
    send({ type: "token_usage", promptTokens: 1_400, completionTokens: 8 });

    expect(agent.stepCount).toBe(2);
  });
});
