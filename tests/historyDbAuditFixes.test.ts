import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "fs";
import path from "path";
import os from "os";

describe("history DB audit fixes", () => {
  let tempDir: string;
  let historyDb: typeof import("../src/core/storage/historyCore.js") & typeof import("../src/core/storage/historySchema.js") & typeof import("../src/core/storage/historySessions.js") & typeof import("../src/core/storage/historyLegacy.js") & typeof import("../src/core/storage/historyCheckpoints.js") & typeof import("../src/core/storage/historyWorkspaces.js") & typeof import("../src/core/storage/historyCaches.js") & typeof import("../src/core/storage/historyPinnedKnowledge.js") & typeof import("../src/core/storage/historyLockEvents.js") & typeof import("../src/core/storage/daemonRunLedger.js");

  beforeEach(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "superagent-db-audit-"));
    process.env.SUPERAGENT_CONFIG_DIR = tempDir;
    historyDb = Object.assign({}, await import("../src/core/storage/historyCore.js"), await import("../src/core/storage/historySchema.js"), await import("../src/core/storage/historySessions.js"), await import("../src/core/storage/historyLegacy.js"), await import("../src/core/storage/historyCheckpoints.js"), await import("../src/core/storage/historyWorkspaces.js"), await import("../src/core/storage/historyCaches.js"), await import("../src/core/storage/historyPinnedKnowledge.js"), await import("../src/core/storage/historyLockEvents.js"), await import("../src/core/storage/daemonRunLedger.js"));
    historyDb.closeHistoryDb();
  });

  afterEach(() => {
    try {
      historyDb.closeHistoryDb();
    } catch {}
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {}
  });

  function saveEmptySession(id: string, lastModified: number) {
    historyDb.saveSessionToDb(
      {
        id,
        filePath: path.join(tempDir, "history", `${id}.json`),
        displayName: id,
        messageCount: 0,
        lastModified,
        preview: "",
        workingDirectory: tempDir,
      },
      []
    );
  }

  it("keeps a fresh empty session and purges only one older than the cutoff", () => {
    const now = Date.now();
    saveEmptySession("fresh-empty", now);
    saveEmptySession("stale-empty", now - 48 * 3600 * 1000);

    const result = historyDb.purgeEmptySessionsFromDb(24 * 3600 * 1000);

    expect(result.purgedFilePaths).toContain(path.join(tempDir, "history", "stale-empty.json"));
    expect(result.purgedFilePaths).not.toContain(path.join(tempDir, "history", "fresh-empty.json"));
    expect(historyDb.loadSessionFromDb("fresh-empty").session).toBeTruthy();
    expect(historyDb.loadSessionFromDb("stale-empty").session).toBeNull();
  });

  it("checkpoints the WAL so a rolling backup contains the newest write", () => {
    const marker = "wal-checkpoint-marker-6f3a1c";
    historyDb.saveSessionToDb(
      {
        id: "backup-session",
        filePath: path.join(tempDir, "history", "backup-session.json"),
        displayName: marker,
        messageCount: 1,
        lastModified: Date.now(),
        preview: marker,
        workingDirectory: tempDir,
      },
      [{ sessionId: "backup-session", role: "user", content: marker, timestamp: Date.now(), sequenceOrder: 0 }]
    );

    const backupPath = historyDb.performRollingBackup(7);

    expect(backupPath).toBeTruthy();
    const bytes = fs.readFileSync(backupPath!);
    expect(bytes.includes(Buffer.from(marker))).toBe(true);
  });
});
