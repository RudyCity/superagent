import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * Coverage for the /memory slash-command dispatcher (src/core/commands/memoryCommand.ts).
 *
 * tests/memoryCommand.test.ts exercises the slash-command *router*; it never imports
 * this module, so the dispatcher itself was untested. These tests pin the safety
 * contract of each subcommand:
 *  - a disabled RMemory must short-circuit before any client call
 *  - quality subcommands are delegated and must not fall through
 *  - destructive subcommands (delete) must refuse without interactive confirmation
 *  - a declined confirmation must leave the client untouched
 *  - usage errors are reported through the context, never thrown at the caller
 */

interface Line {
  type: string;
  content: string;
  timestamp: number;
}

type OnQuestion = (message: string, choices: string[]) => Promise<unknown>;

const mocks = vi.hoisted(() => ({
  isRmemoryActiveSync: vi.fn(() => true),
  getRMemoryClient: vi.fn(),
  getRMemorySessionKey: vi.fn(() => "sess-1"),
  getActiveRMemoryEmbeddingInfo: vi.fn(() => ({
    provider: "local",
    modelName: "onnx-community/embeddinggemma-300m-ONNX",
    dimensions: 768,
  })),
  getRMemoryProjectId: vi.fn(() => "p_0123456789abcdef"),
  executeMemoryQualityCommand: vi.fn(async () => false),
  filterEligibleMemoryRecords: vi.fn((items: any[]) => ({
    items,
    withheldCount: 0,
    crossScopeRejectedCount: 0,
    conflictPairCount: 0,
  })),
  createMemoryRecordMetadata: vi.fn((input: any) => input),
}));

vi.mock("../src/core/rmemoryUtil.js", () => ({
  isRmemoryActiveSync: mocks.isRmemoryActiveSync,
  getRMemoryClient: mocks.getRMemoryClient,
  getRMemorySessionKey: mocks.getRMemorySessionKey,
  getActiveRMemoryEmbeddingInfo: mocks.getActiveRMemoryEmbeddingInfo,
  getRMemoryProjectId: mocks.getRMemoryProjectId,
}));

vi.mock("../src/core/commands/memoryQualityCommands.js", () => ({
  executeMemoryQualityCommand: mocks.executeMemoryQualityCommand,
}));

vi.mock("../src/core/memoryLifecycle.js", () => ({
  filterEligibleMemoryRecords: mocks.filterEligibleMemoryRecords,
  previewMemoryRetention: vi.fn(),
  detectScopedMemoryConflicts: vi.fn(),
}));

vi.mock("../src/core/memoryRecord.js", () => ({
  createMemoryRecordMetadata: mocks.createMemoryRecordMetadata,
}));

vi.mock("../src/core/config.js", () => ({ getSettings: vi.fn(() => ({})) }));

const { memoryCommand } = await import("../src/core/commands/memoryCommand.js");

function makeCtx(onQuestion?: OnQuestion) {
  const lines: Line[] = [];
  return {
    lines,
    ctx: {
      agent: {
        workingDirectory: process.cwd(),
        tier: "single",
        onQuestion,
        getCurrentHistoryFilePath: () => "/tmp/history.json",
        getHistory: () => ({ lastCapturedTimestamp: undefined }),
        saveHistory: vi.fn(async () => undefined),
      },
      addLine: (line: Line) => lines.push(line),
    },
  };
}

function makeClient(overrides: Record<string, any> = {}) {
  return {
    readCore: vi.fn(async () => ({ content: "persona body" })),
    searchAtomic: vi.fn(async () => ({ items: [] })),
    updateAtomic: vi.fn(async () => ({ id: "mem-1", updated_at: "2026-01-02T00:00:00.000Z" })),
    deleteAtomicScoped: vi.fn(async () => true),
    listScenarios: vi.fn(async () => ({ entries: [] })),
    readScenario: vi.fn(async () => ({ content: "scene body" })),
    ...overrides,
  };
}

const lastLine = (lines: Line[]) => lines[lines.length - 1];
const allText = (lines: Line[]) => lines.map((line) => line.content).join("\n");

describe("/memory command dispatcher", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.isRmemoryActiveSync.mockReturnValue(true);
    mocks.executeMemoryQualityCommand.mockResolvedValue(false);
    mocks.getRMemoryClient.mockReturnValue(makeClient());
  });

  describe("disabled RMemory", () => {
    it("short-circuits with an error before constructing a client", async () => {
      mocks.isRmemoryActiveSync.mockReturnValue(false);
      const { ctx, lines } = makeCtx();

      await memoryCommand.execute("status", ctx as any);

      expect(mocks.getRMemoryClient).not.toHaveBeenCalled();
      expect(lastLine(lines).type).toBe("error");
      expect(lastLine(lines).content).toContain("disabled or failed to initialize");
    });
  });

  describe("quality subcommand delegation", () => {
    it("returns early when the quality handler claims the subcommand", async () => {
      mocks.executeMemoryQualityCommand.mockResolvedValue(true);
      const { ctx, lines } = makeCtx();

      await memoryCommand.execute("revise preview mem-1", ctx as any);

      expect(mocks.executeMemoryQualityCommand).toHaveBeenCalledWith(
        "revise",
        ["revise", "preview", "mem-1"],
        expect.anything(),
        expect.anything(),
      );
      // No fall-through into the help text.
      expect(allText(lines)).not.toContain("RMEMORY COMMAND USAGE");
    });

    it("falls through to the built-in handler when the quality handler declines", async () => {
      const { ctx, lines } = makeCtx();

      await memoryCommand.execute("help", ctx as any);

      expect(allText(lines)).toContain("RMEMORY COMMAND USAGE");
    });
  });

  describe("status", () => {
    it("reports active status with session and embedding details", async () => {
      const { ctx, lines } = makeCtx();

      await memoryCommand.execute("status", ctx as any);

      const text = allText(lines);
      expect(text).toContain("RMemory Memory Status: Active");
      expect(text).toContain("Session ID: sess-1");
      expect(text).toContain("onnx-community/embeddinggemma-300m-ONNX");
      expect(text).toContain("768 dims");
    });

    it("surfaces a connection failure as an error line instead of throwing", async () => {
      mocks.getRMemoryClient.mockReturnValue(
        makeClient({ readCore: vi.fn(async () => { throw new Error("gateway down"); }) }),
      );
      const { ctx, lines } = makeCtx();

      await memoryCommand.execute("status", ctx as any);

      expect(lastLine(lines).type).toBe("error");
      expect(lastLine(lines).content).toContain("gateway down");
    });
  });

  describe("search", () => {
    it("requires a query", async () => {
      const { ctx, lines } = makeCtx();

      await memoryCommand.execute("search", ctx as any);

      expect(lastLine(lines).type).toBe("error");
      expect(lastLine(lines).content).toContain("Usage: /memory search");
    });

    it("reports an empty result set without claiming an error", async () => {
      const { ctx, lines } = makeCtx();

      await memoryCommand.execute("search coding style", ctx as any);

      expect(lastLine(lines).type).toBe("system");
      expect(lastLine(lines).content).toContain("No matching memories found");
    });

    it("renders eligible hits with their metadata", async () => {
      mocks.getRMemoryClient.mockReturnValue(
        makeClient({
          searchAtomic: vi.fn(async () => ({
            items: [
              {
                id: "mem-1",
                content: "prefers tabs",
                score: 0.9123,
                type: "preference",
                metadata: { scope: "project", validationStatus: "verified" },
              },
            ],
          })),
        }),
      );
      const { ctx, lines } = makeCtx();

      await memoryCommand.execute("search tabs", ctx as any);

      const text = allText(lines);
      expect(text).toContain("MEMORY SEARCH RESULTS FOR: \"tabs\"");
      expect(text).toContain("ID: mem-1");
      expect(text).toContain("prefers tabs");
      expect(text).toContain("0.9123");
      expect(text).toContain("Validation: verified");
    });

    it("explains withheld records when everything was filtered out", async () => {
      mocks.getRMemoryClient.mockReturnValue(
        makeClient({ searchAtomic: vi.fn(async () => ({ items: [{ id: "x", content: "y" }] })) }),
      );
      mocks.filterEligibleMemoryRecords.mockReturnValue({
        items: [],
        withheldCount: 2,
        crossScopeRejectedCount: 1,
        conflictPairCount: 1,
      });
      const { ctx, lines } = makeCtx();

      await memoryCommand.execute("search anything", ctx as any);

      const text = allText(lines);
      expect(text).toContain("2 scoped record(s) were withheld");
      expect(text).toContain("1 explicit conflict pair(s) need review");
    });
  });

  describe("add", () => {
    it("requires both a key and a value", async () => {
      const { ctx, lines } = makeCtx();

      await memoryCommand.execute("add only-key", ctx as any);

      expect(lastLine(lines).type).toBe("error");
      expect(lastLine(lines).content).toContain("Usage: /memory add");
    });

    it("persists a project-scoped record and reports the id", async () => {
      const client = makeClient();
      mocks.getRMemoryClient.mockReturnValue(client);
      const { ctx, lines } = makeCtx();

      await memoryCommand.execute('add user-name "John Doe" preference', ctx as any);

      expect(client.updateAtomic).toHaveBeenCalledTimes(1);
      const payload = client.updateAtomic.mock.calls[0][0];
      expect(payload.id).toBe("user-name");
      expect(payload.content).toContain("John Doe");
      expect(payload.metadata.scope).toBe("project");
      expect(allText(lines)).toContain("Memory saved successfully");
    });

    it("reports a write failure without throwing", async () => {
      mocks.getRMemoryClient.mockReturnValue(
        makeClient({ updateAtomic: vi.fn(async () => { throw new Error("write refused"); }) }),
      );
      const { ctx, lines } = makeCtx();

      await memoryCommand.execute('add k "v"', ctx as any);

      expect(lastLine(lines).type).toBe("error");
      expect(lastLine(lines).content).toContain("write refused");
    });
  });

  describe("delete owner-confirmation gate", () => {
    it("requires a key", async () => {
      const { ctx, lines } = makeCtx();

      await memoryCommand.execute("delete", ctx as any);

      expect(lastLine(lines).type).toBe("error");
      expect(lastLine(lines).content).toContain("Usage: /memory delete");
    });

    it("refuses to delete when no interactive channel exists", async () => {
      const client = makeClient();
      mocks.getRMemoryClient.mockReturnValue(client);
      const { ctx, lines } = makeCtx(undefined);

      await memoryCommand.execute("delete mem-1", ctx as any);

      expect(client.deleteAtomicScoped).not.toHaveBeenCalled();
      expect(lastLine(lines).type).toBe("error");
      expect(lastLine(lines).content).toContain("requires interactive owner confirmation");
    });

    it("leaves the record untouched when the owner declines", async () => {
      const client = makeClient();
      mocks.getRMemoryClient.mockReturnValue(client);
      const { ctx, lines } = makeCtx(async () => "No");

      await memoryCommand.execute("delete mem-1", ctx as any);

      expect(client.deleteAtomicScoped).not.toHaveBeenCalled();
      expect(lastLine(lines).content).toContain("cancelled");
    });

    it("treats a thrown confirmation as a decline", async () => {
      const client = makeClient();
      mocks.getRMemoryClient.mockReturnValue(client);
      const { ctx, lines } = makeCtx(async () => { throw new Error("prompt aborted"); });

      await memoryCommand.execute("delete mem-1", ctx as any);

      expect(client.deleteAtomicScoped).not.toHaveBeenCalled();
      expect(lastLine(lines).content).toContain("cancelled");
    });

    it("deletes the requested scope after explicit confirmation", async () => {
      const client = makeClient();
      mocks.getRMemoryClient.mockReturnValue(client);
      const { ctx, lines } = makeCtx(async () => "Yes");

      await memoryCommand.execute("delete mem-1 global", ctx as any);

      expect(client.deleteAtomicScoped).toHaveBeenCalledWith(
        expect.objectContaining({ id: "mem-1", scope: "global" }),
      );
      expect(lastLine(lines).content).toContain("deleted successfully");
    });

    it("reports a no-op delete honestly", async () => {
      mocks.getRMemoryClient.mockReturnValue(
        makeClient({ deleteAtomicScoped: vi.fn(async () => false) }),
      );
      const { ctx, lines } = makeCtx(async () => "Yes");

      await memoryCommand.execute("delete mem-1", ctx as any);

      expect(lastLine(lines).type).toBe("error");
      expect(lastLine(lines).content).toContain("nothing was deleted");
    });
  });

  describe("sync", () => {
    it("refuses when there is no active agent session", async () => {
      const { lines } = makeCtx();
      const ctx = { addLine: (line: Line) => lines.push(line) };

      await memoryCommand.execute("sync", ctx as any);

      expect(lastLine(lines).type).toBe("error");
      expect(lastLine(lines).content).toContain("No active agent session");
    });

    it("saves history and confirms completion", async () => {
      const { ctx, lines } = makeCtx();

      await memoryCommand.execute("sync", ctx as any);

      expect(ctx.agent.saveHistory).toHaveBeenCalledTimes(1);
      expect(lastLine(lines).content).toContain("Synchronization complete");
    });
  });

  describe("scenario blocks", () => {
    it("reports an empty scenario index", async () => {
      const { ctx, lines } = makeCtx();

      await memoryCommand.execute("list-scenes", ctx as any);

      expect(lastLine(lines).content).toContain("No scenario blocks found");
    });

    it("lists scenario paths when present", async () => {
      mocks.getRMemoryClient.mockReturnValue(
        makeClient({ listScenarios: vi.fn(async () => ({ entries: [{ path: "scene_blocks/a.md" }] })) }),
      );
      const { ctx, lines } = makeCtx();

      await memoryCommand.execute("list-scenes", ctx as any);

      expect(allText(lines)).toContain("scene_blocks/a.md");
    });

    it("requires a path for read-scene", async () => {
      const { ctx, lines } = makeCtx();

      await memoryCommand.execute("read-scene", ctx as any);

      expect(lastLine(lines).type).toBe("error");
      expect(lastLine(lines).content).toContain("Usage: /memory read-scene");
    });

    it("reports a missing scenario file", async () => {
      mocks.getRMemoryClient.mockReturnValue(
        makeClient({ readScenario: vi.fn(async () => ({ content: null })) }),
      );
      const { ctx, lines } = makeCtx();

      await memoryCommand.execute("read-scene scene_blocks/missing.md", ctx as any);

      expect(lastLine(lines).type).toBe("error");
      expect(lastLine(lines).content).toContain("File not found");
    });

    it("renders scenario content when found", async () => {
      const { ctx, lines } = makeCtx();

      await memoryCommand.execute("read-scene scene_blocks/a.md", ctx as any);

      expect(allText(lines)).toContain("SCENARIO BLOCK FILE: scene_blocks/a.md");
      expect(allText(lines)).toContain("scene body");
    });
  });

  describe("read-persona", () => {
    it("renders the persona when present", async () => {
      const { ctx, lines } = makeCtx();

      await memoryCommand.execute("read-persona", ctx as any);

      expect(allText(lines)).toContain("USER PERSONA");
      expect(allText(lines)).toContain("persona body");
    });

    it("reports a missing persona without an error", async () => {
      mocks.getRMemoryClient.mockReturnValue(
        makeClient({ readCore: vi.fn(async () => ({ content: null })) }),
      );
      const { ctx, lines } = makeCtx();

      await memoryCommand.execute("read-persona", ctx as any);

      expect(lastLine(lines).type).toBe("system");
      expect(lastLine(lines).content).toContain("No user persona profile");
    });
  });

  describe("help", () => {
    it("defaults to help for an unknown subcommand", async () => {
      const { ctx, lines } = makeCtx();

      await memoryCommand.execute("totally-unknown", ctx as any);

      const text = allText(lines);
      expect(text).toContain("RMEMORY COMMAND USAGE");
      expect(text).toContain("sweep [--apply]");
    });

    it("defaults to help when no arguments are supplied", async () => {
      const { ctx, lines } = makeCtx();

      await memoryCommand.execute("", ctx as any);

      expect(allText(lines)).toContain("RMEMORY COMMAND USAGE");
    });
  });
});
