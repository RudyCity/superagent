import { describe, it, expect, vi, beforeEach } from "vitest";
import { executeMemoryQualityCommand } from "../src/core/commands/memoryQualityCommands.js";

/**
 * Coverage for the /memory quality subcommands (revise / review / sweep / retention-review).
 *
 * These paths mutate or expire persisted memory, so the tests focus on the safety
 * contract rather than output formatting:
 *  - a mutating action must refuse to run without interactive owner confirmation
 *  - a declined confirmation must leave the client untouched
 *  - a preview must never mutate
 *  - usage errors are reported through the context, not thrown at the caller
 */

interface Line {
  type: string;
  content: string;
  timestamp: number;
}

type OnQuestion = (message: string, choices: string[]) => Promise<unknown>;

function makeCtx(onQuestion?: OnQuestion) {
  const lines: Line[] = [];
  return {
    lines,
    ctx: {
      agent: { workingDirectory: process.cwd(), tier: "single", onQuestion },
      addLine: (line: Line) => lines.push(line),
    },
  };
}

function makeClient(overrides: Record<string, any> = {}) {
  return {
    exportAtomic: vi.fn(async () => ({ items: [], truncated: false })),
    previewAtomicRevision: vi.fn(async () => ({
      id: "mem-1",
      scope: "project",
      currentContent: "old content",
      proposedContent: "new content",
      expectedUpdatedAt: "2026-01-01T00:00:00.000Z",
    })),
    reviseAtomic: vi.fn(async () => ({ id: "mem-1", updatedAt: "2026-01-02T00:00:00.000Z" })),
    inspectAtomic: vi.fn(async () => null),
    listAtomicRevisions: vi.fn(async () => []),
    restoreAtomicRevision: vi.fn(async () => ({ id: "mem-1" })),
    markAtomicStale: vi.fn(async () => ({ status: "marked_stale", id: "mem-1" })),
    markAtomicExpired: vi.fn(async () => ({ status: "marked_expired", id: "mem-1" })),
    reviewAtomic: vi.fn(async () => ({ id: "mem-1" })),
    ...overrides,
  };
}

const lastLine = (lines: Line[]) => lines[lines.length - 1];
const EXPECTED_AT = "2026-01-01T00:00:00.000Z";

describe("/memory quality subcommands", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe("owner confirmation gate", () => {
    it("refuses a mutating revise apply when no interactive channel exists", async () => {
      const { ctx, lines } = makeCtx(undefined);
      const client = makeClient();

      const handled = await executeMemoryQualityCommand(
        "revise",
        ["revise", "apply", "mem-1", EXPECTED_AT, "new", "content"],
        ctx,
        client,
      );

      expect(handled).toBe(true);
      expect(lastLine(lines).type).toBe("error");
      expect(lastLine(lines).content).toContain("requires interactive owner confirmation");
      // The mutation must not happen without owner consent.
      expect(client.reviseAtomic).not.toHaveBeenCalled();
    });

    it("does not mutate when the owner declines", async () => {
      const { ctx, lines } = makeCtx(async () => "No");
      const client = makeClient();

      const handled = await executeMemoryQualityCommand(
        "revise",
        ["revise", "apply", "mem-1", EXPECTED_AT, "new", "content"],
        ctx,
        client,
      );

      expect(handled).toBe(true);
      expect(client.reviseAtomic).not.toHaveBeenCalled();
      expect(lines.some((line) => line.content.includes("Operation cancelled"))).toBe(true);
    });

    it("applies the revision once the owner confirms", async () => {
      const { ctx } = makeCtx(async () => "Yes");
      const client = makeClient();

      const handled = await executeMemoryQualityCommand(
        "revise",
        ["revise", "apply", "mem-1", EXPECTED_AT, "new", "content"],
        ctx,
        client,
      );

      expect(handled).toBe(true);
      expect(client.reviseAtomic).toHaveBeenCalledWith(
        expect.objectContaining({
          id: "mem-1",
          content: "new content",
          scope: "project",
          expectedUpdatedAt: EXPECTED_AT,
        }),
      );
    });

    it("rejects apply when the record changed since preview", async () => {
      const { ctx, lines } = makeCtx(async () => "Yes");
      const client = makeClient({
        previewAtomicRevision: vi.fn(async () => ({
          id: "mem-1",
          scope: "project",
          currentContent: "old",
          proposedContent: "new",
          expectedUpdatedAt: "2026-05-05T00:00:00.000Z",
        })),
      });

      await executeMemoryQualityCommand(
        "revise",
        ["revise", "apply", "mem-1", EXPECTED_AT, "new", "content"],
        ctx,
        client,
      );

      expect(client.reviseAtomic).not.toHaveBeenCalled();
      expect(lastLine(lines).content).toContain("Memory changed since preview");
    });
  });

  describe("preview paths never mutate", () => {
    it("revise preview returns a preview payload only", async () => {
      const { ctx, lines } = makeCtx(async () => "Yes");
      const client = makeClient();

      const handled = await executeMemoryQualityCommand(
        "revise",
        ["revise", "preview", "mem-1", "new", "content"],
        ctx,
        client,
      );

      expect(handled).toBe(true);
      expect(client.reviseAtomic).not.toHaveBeenCalled();
      expect(client.previewAtomicRevision).toHaveBeenCalledWith({
        id: "mem-1",
        content: "new content",
        scope: "project",
        projectId: expect.any(String),
      });
      const payload = JSON.parse(lastLine(lines).content);
      expect(payload.mode).toBe("preview_only");
      expect(payload.proposedContent).toBe("new content");
    });

    it("sweep without --apply never expires anything", async () => {
      const { ctx, lines } = makeCtx(async () => "Yes");
      const client = makeClient();

      const handled = await executeMemoryQualityCommand("sweep", ["sweep"], ctx, client);

      expect(handled).toBe(true);
      expect(client.markAtomicExpired).not.toHaveBeenCalled();
      expect(client.markAtomicStale).not.toHaveBeenCalled();
      const payload = JSON.parse(lastLine(lines).content);
      expect(payload.eligibleToExpire).toBe(0);
    });

    it("retention-review defaults to a preview and does not mark anything stale", async () => {
      const { ctx, lines } = makeCtx(async () => "Yes");
      const client = makeClient();

      const handled = await executeMemoryQualityCommand("retention-review", ["retention-review"], ctx, client);

      expect(handled).toBe(true);
      expect(client.markAtomicStale).not.toHaveBeenCalled();
      const payload = JSON.parse(lastLine(lines).content);
      expect(payload.mode).toBe("preview_only");
    });
  });

  describe("usage validation", () => {
    it("reports an unknown revise action instead of throwing", async () => {
      const { ctx, lines } = makeCtx(async () => "Yes");
      const client = makeClient();

      const handled = await executeMemoryQualityCommand("revise", ["revise", "bogus"], ctx, client);

      expect(handled).toBe(true);
      expect(lastLine(lines).type).toBe("error");
      expect(lastLine(lines).content).toContain("Usage: /memory revise preview|apply|history|restore");
      expect(client.reviseAtomic).not.toHaveBeenCalled();
    });

    it("rejects revise apply without an expectedUpdatedAt token", async () => {
      const { ctx, lines } = makeCtx(async () => "Yes");
      const client = makeClient();

      const handled = await executeMemoryQualityCommand("revise", ["revise", "apply", "mem-1"], ctx, client);

      expect(handled).toBe(true);
      expect(lastLine(lines).type).toBe("error");
      expect(lastLine(lines).content).toContain("Usage: /memory revise apply");
      expect(client.previewAtomicRevision).not.toHaveBeenCalled();
      expect(client.reviseAtomic).not.toHaveBeenCalled();
    });

    it("rejects a review mutation without an expectedUpdatedAt token", async () => {
      const { ctx, lines } = makeCtx(async () => "Yes");
      const client = makeClient();

      const handled = await executeMemoryQualityCommand("review", ["review", "verify", "mem-1"], ctx, client);

      expect(handled).toBe(true);
      expect(lastLine(lines).type).toBe("error");
      expect(lastLine(lines).content).toContain("Memory review failed:");
      expect(lastLine(lines).content).toContain("Usage: /memory review conflicts");
      expect(client.reviewAtomic).not.toHaveBeenCalled();
    });

    it("rejects retention-review mark-stale without an explicit scope", async () => {
      const { ctx, lines } = makeCtx(async () => "Yes");
      const client = makeClient();

      const handled = await executeMemoryQualityCommand(
        "retention-review",
        ["retention-review", "mark-stale", "mem-1", EXPECTED_AT],
        ctx,
        client,
      );

      expect(handled).toBe(true);
      expect(lastLine(lines).type).toBe("error");
      expect(lastLine(lines).content).toContain("Explicit id, expectedUpdatedAt and project/global scope are required");
      expect(client.markAtomicStale).not.toHaveBeenCalled();
    });

    it("returns false for an unrecognised subcommand", async () => {
      const { ctx } = makeCtx(async () => "Yes");
      const client = makeClient();

      const handled = await executeMemoryQualityCommand("nonsense", ["nonsense"], ctx, client);

      expect(handled).toBe(false);
    });
  });
});
