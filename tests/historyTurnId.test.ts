import { afterAll, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const configDir = fs.mkdtempSync(path.join(os.tmpdir(), "superagent-history-turnid-"));
process.env.SUPERAGENT_CONFIG_DIR = configDir;

const history = Object.assign({}, await import("../src/core/storage/historyCore.js"), await import("../src/core/storage/historySchema.js"), await import("../src/core/storage/historySessions.js"), await import("../src/core/storage/historyLegacy.js"), await import("../src/core/storage/historyCheckpoints.js"), await import("../src/core/storage/historyWorkspaces.js"), await import("../src/core/storage/historyCaches.js"), await import("../src/core/storage/historyPinnedKnowledge.js"), await import("../src/core/storage/historyLockEvents.js"), await import("../src/core/storage/daemonRunLedger.js"));

afterAll(() => {
  try { history.closeHistoryDb(); } catch {}
  try { fs.rmSync(configDir, { recursive: true, force: true }); } catch {}
});

describe("transcript turn correlation", () => {
  it("persists and returns the turn id that produced each message", () => {
    const now = Date.now();
    history.saveSessionToDb(
      {
        id: "turn-correlation-session",
        filePath: "",
        displayName: "Turn correlation",
        messageCount: 2,
        lastModified: now,
        preview: "hello",
        workingDirectory: "D:/workspace",
      } as any,
      [
        { sessionId: "turn-correlation-session", role: "user", content: "hello", timestamp: now, sequenceOrder: 0, turnId: "turn-abc" },
        { sessionId: "turn-correlation-session", role: "assistant", content: "hi", timestamp: now + 1, sequenceOrder: 1, turnId: "turn-abc" },
      ],
    );

    const loaded = history.loadSessionFromDb("turn-correlation-session");
    expect(loaded.messages).toHaveLength(2);
    expect(loaded.messages[0].turnId).toBe("turn-abc");
    expect(loaded.messages[1].turnId).toBe("turn-abc");
  });
});
