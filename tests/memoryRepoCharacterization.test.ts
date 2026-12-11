import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "fs";
import path from "path";
import os from "os";

/**
 * Phase D-3 characterization: MemoryRepo unifies shared-memory JSON and the
 * pinned_knowledge table into memory_records (kinds), importing both legacy
 * sources idempotently on first use. Pins migration + kind round-trips.
 */
describe("MemoryRepo characterization (D-3)", () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "superagent-memory-repo-"));
    process.env.SUPERAGENT_CONFIG_DIR = tempDir;
    const { closeHistoryDb } = await import("../src/core/storage/historyCore.js");
    closeHistoryDb();
  });

  afterEach(async () => {
    try {
      const { closeHistoryDb } = await import("../src/core/storage/historyCore.js");
      closeHistoryDb();
    } catch {}
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
  });

  it("imports legacy shared-memory.json once, renames it, and does not duplicate", async () => {
    const file = path.join(tempDir, "shared-memory.json");
    const now = Date.now();
    fs.writeFileSync(file, JSON.stringify([
      { key: "g1", value: "global one", source: "single", timestamp: now - 3000, scope: "global" },
      { key: "p1", value: "project one", source: "single", timestamp: now - 2000, scope: "project", projectPath: "/some/proj" },
      { key: "legacy", value: "no path", source: "old", timestamp: now - 1000, scope: "project" },
    ]), "utf-8");

    const { listSharedEntries, saveSharedEntry } = await import("../src/core/storage/memoryRepo.js");
    const first = listSharedEntries();
    expect(first.map((e) => e.key)).toEqual(["g1", "p1", "legacy"]);
    expect(fs.existsSync(file)).toBe(false);
    expect(fs.existsSync(file + ".migrated")).toBe(true);

    // Idempotent: second list (and later saves) do not re-import or duplicate.
    saveSharedEntry({ key: "g1", value: "global updated", source: "single", timestamp: Date.now(), scope: "global" });
    const second = listSharedEntries();
    expect(second.filter((e) => e.key === "g1")).toHaveLength(1);
    expect(second.find((e) => e.key === "g1")?.value).toBe("global updated");
    // Position preserved on update (seq kept), like the JSON replace-in-place.
    expect(second.map((e) => e.key)).toEqual(["g1", "p1", "legacy"]);
  });

  it("imports legacy pinned_knowledge rows and writes new pins to the repo", async () => {
    const { getHistoryDb } = await import("../src/core/storage/historyCore.js");
    const db = getHistoryDb();
    db.prepare(`
      INSERT INTO pinned_knowledge (
        id, content, role, source_session_path, working_directory,
        pinned_at, timestamp, preview
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run("pk-legacy-1", "legacy pinned content", "user", "/sess.json", "/proj", 111, 111, "legacy pinned content");

    const { getAllPinnedKnowledgeFromDb, savePinnedKnowledgeToDb } = await import("../src/core/storage/historyPinnedKnowledge.js");
    const imported = getAllPinnedKnowledgeFromDb();
    expect(imported).toHaveLength(1);
    expect(imported[0].id).toBe("pk-legacy-1");
    expect(imported[0].content).toBe("legacy pinned content");

    savePinnedKnowledgeToDb({
      id: "pk-new-1", content: "fresh pin", role: "assistant",
      sourceSessionPath: "/sess2.json", workingDirectory: "/proj",
      pinnedAt: 222, timestamp: 222, preview: "fresh pin",
    });
    const all = getAllPinnedKnowledgeFromDb();
    expect(all.map((e: any) => e.id)).toEqual(expect.arrayContaining(["pk-legacy-1", "pk-new-1"]));

    // New writes land in memory_records; the legacy table is untouched after import.
    const repoCount = Number((db.prepare("SELECT COUNT(*) AS c FROM memory_records WHERE kind = 'pinned'").get() as any)?.c || 0);
    const legacyCount = Number((db.prepare("SELECT COUNT(*) AS c FROM pinned_knowledge").get() as any)?.c || 0);
    expect(repoCount).toBe(2);
    expect(legacyCount).toBe(1);
  });
});
