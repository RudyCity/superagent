import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "fs";
import path from "path";
import os from "os";

/**
 * Phase D-3 characterization: MemoryRepo stores shared-memory entries and MCP
 * memory snippets in memory_records, importing legacy shared-memory.json
 * idempotently on first use.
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

  it("round-trips MCP memory snippets in memory_records", async () => {
    const { saveMemorySnippet, listMemorySnippets } = await import("../src/core/storage/memoryRepo.js");
    saveMemorySnippet({
      id: "mem-1", content: "snippet content", preview: "snippet content",
      tag: "arch", timestamp: 222, workingDirectory: "/proj",
    });
    const all = listMemorySnippets();
    expect(all).toHaveLength(1);
    expect(all[0].id).toBe("mem-1");
    expect(all[0].content).toBe("snippet content");
    expect(all[0].tag).toBe("arch");
  });
});
