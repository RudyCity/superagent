import { describe, it, expect, vi, beforeEach } from "vitest";
import { newCommand } from "../src/core/commands/coreCommands.js";
import {
  recordPromptCacheUsage,
  getPromptCacheSnapshot,
  resetPromptCacheTelemetry,
} from "../src/core/telemetry/promptCacheTelemetry.js";

function makeCtx() {
  const agent = {
    stepCount: 7,
    goalMode: { goal: "test", startedAt: Date.now() } as any,
    sessionId: undefined as string | undefined,
    getCurrentHistoryFilePath: vi.fn(() => ""),
    resetInternalState: vi.fn(),
    clearHistory: vi.fn(async () => {}),
  };
  const ctx: any = {
    agent,
    addLine: vi.fn(),
    clearLines: vi.fn(),
    resetFooterStats: vi.fn(),
    setGoalMode: vi.fn(),
    setInputHistory: vi.fn(),
    setSessionId: vi.fn(),
    onSessionPath: vi.fn(),
  };
  return { agent, ctx };
}

describe("/new footer reset", () => {
  beforeEach(() => {
    resetPromptCacheTelemetry();
  });

  it("resets stepCount, footer token stats, and prompt-cache telemetry", async () => {
    recordPromptCacheUsage(120);
    expect(getPromptCacheSnapshot().cachedPromptTokens).toBe(120);
    expect(getPromptCacheSnapshot().cacheReported).toBe(true);

    const { agent, ctx } = makeCtx();
    await newCommand.execute("", ctx);

    expect(agent.stepCount).toBe(0);
    expect(agent.resetInternalState).toHaveBeenCalledTimes(1);
    expect(agent.clearHistory).toHaveBeenCalledTimes(1);
    expect(ctx.resetFooterStats).toHaveBeenCalledTimes(1);
    expect(ctx.clearLines).toHaveBeenCalledTimes(1);
    expect(getPromptCacheSnapshot().cachedPromptTokens).toBe(0);
    expect(getPromptCacheSnapshot().cacheReported).toBe(false);
  });

  it("still resets telemetry/step when no UI reset callback is wired", async () => {
    recordPromptCacheUsage(50);
    const { agent, ctx } = makeCtx();
    delete ctx.resetFooterStats;
    await newCommand.execute("", ctx);
    expect(agent.stepCount).toBe(0);
    expect(getPromptCacheSnapshot().cachedPromptTokens).toBe(0);
    expect(getPromptCacheSnapshot().cacheReported).toBe(false);
  });
});
