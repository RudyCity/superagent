import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import "./mocks/optionalEsmSpies.js";
import fs from "fs";
import os from "os";
import path from "path";
import { saveSharedMemoryTool } from "../src/core/tools/sharedMemoryTools.js";
import * as configModule from "../src/core/config.js";
import * as execaModule from "execa";

const isolatedConfigDir = path.join(os.tmpdir(), `superagent-dag-test-${process.pid}`);
let originalConfigDir: string | undefined;

beforeEach(() => {
  vi.restoreAllMocks();

  vi.spyOn(execaModule, "execa").mockResolvedValue({ stdout: "" } as any);

  // Isolate the worktree registry journal so tests never touch the real config dir
  originalConfigDir = process.env.SUPERAGENT_CONFIG_DIR;
  process.env.SUPERAGENT_CONFIG_DIR = isolatedConfigDir;
  try {
    fs.rmSync(isolatedConfigDir, { recursive: true, force: true });
  } catch {}

  vi.spyOn(configModule, "getSettings").mockReturnValue({} as any);
  vi.spyOn(configModule, "updateSettings" as any).mockImplementation(() => {});
  vi.spyOn(configModule, "getRootConfigDir").mockReturnValue("/dummy/config/dir");
  vi.spyOn(configModule, "ensureGlobalConfigDir").mockReturnValue("/dummy/config/dir");
  vi.spyOn(configModule, "getGlobalConfigDir").mockReturnValue("/dummy/config/dir");

});

afterEach(() => {
  if (originalConfigDir !== undefined) {
    process.env.SUPERAGENT_CONFIG_DIR = originalConfigDir;
  } else {
    delete process.env.SUPERAGENT_CONFIG_DIR;
  }
  try {
    fs.rmSync(isolatedConfigDir, { recursive: true, force: true });
  } catch {}
});

describe("Shared Memory Compaction (MemoryRepo, D-3)", () => {
  beforeEach(async () => {
    // The outer beforeEach rmSyncs the config dir, but an open bun:sqlite
    // WAL handle makes rmSync EBUSY on Windows (silently caught there), so
    // the DB file survives across tests. Clear rows instead of the dir.
    const { getHistoryDb } = await import("../src/core/storage/historyCore.js");
    getHistoryDb().prepare("DELETE FROM memory_records WHERE kind = 'shared'").run();
  });

  it("should prune memories older than 7 days and keep at most 30 entries", async () => {
    const { saveSharedEntry, listSharedEntries } = await import("../src/core/storage/memoryRepo.js");
    const now = Date.now();
    const oneDay = 24 * 60 * 60 * 1000;

    // 5 memories older than 7 days (should be pruned), 35 fresh ones.
    for (let i = 0; i < 5; i++) {
      saveSharedEntry({ key: `old-${i}`, value: `val-${i}`, source: "system", timestamp: now - 8 * oneDay, scope: "project", projectPath: process.cwd() });
    }
    for (let i = 0; i < 35; i++) {
      saveSharedEntry({ key: `fresh-${i}`, value: `val-${i}`, source: "system", timestamp: now - i * 1000, scope: "project", projectPath: process.cwd() });
    }

    // Save a new memory through the tool (repo persistence + prune).
    const res = await saveSharedMemoryTool.execute({
      key: "new-key",
      value: "new-val",
      scope: "project",
    }, process.cwd());

    expect(res).toContain("Successfully saved memory");
    expect(res).toContain("project scope");

    // The old-x memories should be pruned by TTL.
    // The oldest fresh memories should be pruned by count, leaving exactly 30 entries (including the new-key).
    const entries = listSharedEntries();
    expect(entries.length).toBe(30);
    const keys = entries.map((m) => m.key);
    expect(keys).toContain("new-key");
    expect(keys.some((k) => k.startsWith("old-"))).toBe(false);

    const savedEntry = entries.find((m) => m.key === "new-key");
    expect(savedEntry?.scope).toBe("project");
    expect(savedEntry?.projectPath).toBeTruthy();
  });

  it("should support saving global scope memories", async () => {
    const { listSharedEntries } = await import("../src/core/storage/memoryRepo.js");
    const res = await saveSharedMemoryTool.execute({
      key: "user-pref-theme",
      value: "dark-mode",
      scope: "global",
    }, process.cwd());

    expect(res).toContain("global scope");
    const entries = listSharedEntries();
    expect(entries.length).toBe(1);
    expect(entries[0].scope).toBe("global");
    expect(entries[0].projectPath).toBeUndefined();
  });

});
