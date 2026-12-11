import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "fs";
import path from "path";
import os from "os";

/**
 * Phase 2 characterization lock for the history/memory rewrite (r-rewrite).
 * These tests pin observable behavior of the CURRENT implementation so the
 * strangler migration can prove parity. Tests tagged [CONTRACT-CHANGE] pin
 * behavior the rewrite intentionally changes (known defects C-07a/C-07b from
 * docs/audits/2026-12-03-superagent-feature-audit.md) and are expected to fail
 * against the old code and pass after the fix lands.
 */
describe("historyDb characterization (rewrite lock)", () => {
  let tempDir: string;
  let db: typeof import("../src/core/storage/historyCore.js") & typeof import("../src/core/storage/historySchema.js") & typeof import("../src/core/storage/historySessions.js") & typeof import("../src/core/storage/historyLegacy.js") & typeof import("../src/core/storage/historyCheckpoints.js") & typeof import("../src/core/storage/historyWorkspaces.js") & typeof import("../src/core/storage/historyCaches.js") & typeof import("../src/core/storage/historyPinnedKnowledge.js") & typeof import("../src/core/storage/historyLockEvents.js") & typeof import("../src/core/storage/daemonRunLedger.js");

  beforeEach(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "superagent-rewrite-char-"));
    process.env.SUPERAGENT_CONFIG_DIR = tempDir;
    db = Object.assign({}, await import("../src/core/storage/historyCore.js"), await import("../src/core/storage/historySchema.js"), await import("../src/core/storage/historySessions.js"), await import("../src/core/storage/historyLegacy.js"), await import("../src/core/storage/historyCheckpoints.js"), await import("../src/core/storage/historyWorkspaces.js"), await import("../src/core/storage/historyCaches.js"), await import("../src/core/storage/historyPinnedKnowledge.js"), await import("../src/core/storage/historyLockEvents.js"), await import("../src/core/storage/daemonRunLedger.js"));
    db.closeHistoryDb();
    // Touch the DB so schema exists before raw-SQL assertions.
    db.getHistoryDb();
  });

  afterEach(() => {
    try { db.closeHistoryDb(); } catch {}
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
  });

  const baseSession = (id: string, displayName: string) => ({
    id,
    filePath: path.join(tempDir, `${id}.json`),
    displayName,
    messageCount: 2,
    lastModified: Date.now(),
    preview: "preview",
    workingDirectory: "/char/workspace",
  });

  it("round-trips session, messages, tool fields, turnId and pinned json", () => {
    const messages = [
      { sessionId: "s1", role: "user", content: "hello char", timestamp: 1000, sequenceOrder: 0, turnId: "t-1" },
      {
        sessionId: "s1", role: "assistant", content: "answer", timestamp: 1001, sequenceOrder: 1, turnId: "t-1",
        toolCalls: JSON.stringify([{ id: "c1", name: "read" }]),
        toolResults: JSON.stringify([{ id: "c1", output: "ok" }]),
        reasoning: "think",
      },
    ];
    db.saveSessionToDb(baseSession("s1", "Char Session"), messages as any, JSON.stringify([{ role: "user", content: "pin" }]));

    const loaded = db.loadSessionFromDb("s1");
    expect(loaded.session?.displayName).toBe("Char Session");
    expect(loaded.messages).toHaveLength(2);
    expect(loaded.messages[1].toolCalls).toContain('"name":"read"');
    expect(loaded.messages[1].reasoning).toBe("think");
    expect(loaded.messages[0].turnId).toBe("t-1");
    expect(loaded.pinnedMessagesJson).toContain("pin");
    expect(db.getSessionWorkingDirectoryFromDb("s1")).toBe("/char/workspace");
    expect(db.loadSessionFromDb("missing-id").session).toBeNull();
  });

  it("populates messages_fts on save and falls back to LIKE when FTS rows are gone", () => {
    db.saveSessionToDb(baseSession("s2", "Searchable"), [
      { sessionId: "s2", role: "user", content: "the xylophone token", timestamp: 2000, sequenceOrder: 0 },
    ] as any);
    const raw = db.getHistoryDb();
    const ftsCount = Number((raw.prepare("SELECT COUNT(*) AS c FROM messages_fts").get() as any)?.c || 0);
    expect(ftsCount).toBeGreaterThan(0);
    expect(db.searchMessagesInDb("xylophone").length).toBeGreaterThan(0);

    raw.exec("DELETE FROM messages_fts");
    // FTS now returns nothing; LIKE fallback on content must still find it.
    const fallback = db.searchMessagesInDb("xylophone");
    expect(fallback.length).toBeGreaterThan(0);
    expect(fallback[0].content).toContain("xylophone");
  });

  it("[CONTRACT-CHANGE C-07a] session rename is searchable by the new display name", () => {
    db.saveSessionToDb(baseSession("s3", "quokkaAlphaTitle"), [
      { sessionId: "s3", role: "user", content: "plain body text", timestamp: 3000, sequenceOrder: 0 },
    ] as any);
    db.saveSessionToDb(baseSession("s3", "zebraBetaTitle"), [
      { sessionId: "s3", role: "user", content: "plain body text", timestamp: 3000, sequenceOrder: 0 },
    ] as any);

    // The token exists only in the (new) display_name, never in content.
    expect(db.searchMessagesInDb("zebraBetaTitle").length).toBeGreaterThan(0);
  });

  it("[CONTRACT-CHANGE C-07b] reopening the DB backfills FTS for rows written without triggers", () => {
    db.saveSessionToDb(baseSession("s4", "backfillTitleToken"), [
      { sessionId: "s4", role: "user", content: "first body", timestamp: 4000, sequenceOrder: 0 },
    ] as any);
    const raw = db.getHistoryDb();
    // Simulate a pre-FTS legacy database: triggers gone, FTS empty, row written raw.
    raw.exec("DROP TRIGGER IF EXISTS messages_ai;");
    raw.exec("DROP TRIGGER IF EXISTS messages_ad;");
    raw.exec("DROP TRIGGER IF EXISTS messages_au;");
    raw.exec("DELETE FROM messages_fts;");
    raw.prepare(
      "INSERT INTO messages (session_id, role, content, timestamp, sequence_order) VALUES (?, ?, ?, ?, ?)"
    ).run("s4", "user", "second body", 4001, 1);

    db.closeHistoryDb();
    db.getHistoryDb(); // schema init runs again on reopen

    expect(db.searchMessagesInDb("backfillTitleToken").length).toBeGreaterThan(0);
  });

  it("pruneExpiredSessions honors dryRun and only deletes after it", () => {
    const old = { ...baseSession("s5", "Old Session"), lastModified: Date.now() - 100 * 24 * 60 * 60 * 1000 };
    db.saveSessionToDb(old, [
      { sessionId: "s5", role: "user", content: "old", timestamp: 5000, sequenceOrder: 0 },
    ] as any);

    const dry = db.pruneExpiredSessions(90, true);
    expect(dry.sessions).toBe(1);
    expect(db.loadSessionFromDb("s5").session).not.toBeNull();

    const real = db.pruneExpiredSessions(90, false);
    expect(real.sessions).toBe(1);
    expect(db.loadSessionFromDb("s5").session).toBeNull();
  });

  it("deleteSessionFromDb cascades and leaves the DB usable", () => {
    db.saveSessionToDb(baseSession("s6", "Delete Me"), [
      { sessionId: "s6", role: "user", content: "bye", timestamp: 6000, sequenceOrder: 0 },
    ] as any);
    db.saveCheckpointToDb({
      id: "chk-s6", name: "cp", sessionId: "s6", sessionFilePath: "/x/s6.json",
      timestamp: 6000, messagesJson: "[]",
    } as any);

    db.deleteSessionFromDb("s6");
    expect(db.loadSessionFromDb("s6").session).toBeNull();
    expect(db.listCheckpointsFromDb("s6")).toHaveLength(0);

    db.saveSessionToDb(baseSession("s7", "Still Works"), [
      { sessionId: "s7", role: "user", content: "alive", timestamp: 6001, sequenceOrder: 0 },
    ] as any);
    expect(db.loadSessionFromDb("s7").messages).toHaveLength(1);
  });

  it("exportSessionToJson parses bracketed content back to values (round-trip convention)", () => {
    db.saveSessionToDb(baseSession("s8", "Exportable"), [
      { sessionId: "s8", role: "assistant", content: "[1,2,3]", timestamp: 7000, sequenceOrder: 0 },
    ] as any);
    const exported = db.exportSessionToJson("s8");
    expect(exported).not.toBeNull();
    const parsed = JSON.parse(exported!);
    expect(parsed.messages[0].content).toEqual([1, 2, 3]);
    expect(db.exportSessionToJson("nope")).toBeNull();
  });
});
