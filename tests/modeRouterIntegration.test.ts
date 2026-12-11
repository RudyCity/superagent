import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";

vi.mock("ai", () => ({
  generateText: vi.fn(),
  streamText: vi.fn(),
  embedMany: vi.fn(),
  generateObject: vi.fn(),
}));

import { generateText } from "ai";
import { RequestProcessor } from "../src/core/agent/RequestProcessor.js";

const generateTextMock = vi.mocked(generateText);

function createMockAgent() {
  return {
    getModel: () => ({}),
    getModelForTier: () => ({}),
    writeToLogFile: vi.fn(),
    onEvent: vi.fn(),
    setMode: vi.fn(),
    tier: "single",
    delegationDepth: 0,
    subagentType: undefined,
    activeModeOverride: undefined,
    initialMode: undefined,
    currentClassification: null,
    isSimpleTask: false,
    simpleTaskApproved: false,
    workingDirectory: process.cwd(),
    worktreePath: undefined,
    conversation: {
      getMessages: () => [],
      addUserMessage: vi.fn(),
    },
    compactHistoryIfNeeded: vi.fn(async () => {}),
    saveHistory: vi.fn(async () => {}),
    autoCheckpoint: vi.fn(),
  };
}

describe("RequestProcessor -> ModeRouter integration", () => {
  beforeAll(() => {
    process.env.MODE_ROUTER_FORCE_MODEL = "1";
  });

  afterAll(() => {
    delete process.env.MODE_ROUTER_FORCE_MODEL;
  });

  beforeEach(() => {
    generateTextMock.mockReset();
  });

  it("main agent model determines initial mode", async () => {
    const agent = createMockAgent();
    generateTextMock.mockResolvedValueOnce({
      text: '{"mode":"debug","reason":"fix bug"}',
      usage: { promptTokens: 9, completionTokens: 3 },
    } as never);

    await RequestProcessor.processRequest(agent as never, "fix the login bug");

    expect(agent.initialMode).toBe("debug");
    expect(generateTextMock).toHaveBeenCalledTimes(1);
  });

  it("manual override wins without model call", async () => {
    const agent = createMockAgent();
    agent.activeModeOverride = "research";
    generateTextMock.mockClear();

    await RequestProcessor.processRequest(agent as never, "fix the login bug");

    expect(agent.initialMode).toBe("research");
    expect(generateTextMock).not.toHaveBeenCalled();
  });

  it("initialMode does not leak across turns", async () => {
    const agent = createMockAgent();
    generateTextMock.mockResolvedValueOnce({
      text: '{"mode":"debug","reason":"fix bug"}',
      usage: { promptTokens: 9, completionTokens: 3 },
    } as never);
    await RequestProcessor.processRequest(agent as never, "fix the login bug");
    expect(agent.initialMode).toBe("debug");

    generateTextMock.mockRejectedValueOnce(new Error("down"));
    await RequestProcessor.processRequest(agent as never, "halo, apa kabar?");

    expect(agent.initialMode).not.toBe("debug");
  });

  it("user solo toggle wins over model preferParallel=true", async () => {
    const agent = createMockAgent() as any;
    agent.preferParallelOverride = false;
    agent.preferParallelTurns = 0;
    generateTextMock.mockResolvedValueOnce({
      text: '{"mode":"implement","preferParallel":true,"reason":"complex multi-file task"}',
      usage: { promptTokens: 9, completionTokens: 3 },
    } as never);

    await RequestProcessor.processRequest(agent as never, "refactor the whole auth system across many files please");

    expect(agent.initialPreferParallel).toBe(false);
    expect(agent.initialPreferParallelReason).toBe("user-toggle");
    expect(agent.preferParallelTurns).toBe(0);
  });

  it("user parallel toggle wins over model preferParallel=false", async () => {
    const agent = createMockAgent() as any;
    agent.preferParallelOverride = true;
    agent.preferParallelTurns = 0;
    generateTextMock.mockResolvedValueOnce({
      text: '{"mode":"implement","preferParallel":false,"reason":"single file fix"}',
      usage: { promptTokens: 9, completionTokens: 3 },
    } as never);

    await RequestProcessor.processRequest(agent as never, "fix the typo in one file");

    expect(agent.initialPreferParallel).toBe(true);
    expect(agent.initialPreferParallelReason).toBe("user-toggle");
    expect(agent.preferParallelTurns).toBe(1);
  });
});
