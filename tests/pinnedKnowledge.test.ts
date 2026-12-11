import { describe, it, expect, vi, beforeEach, afterEach, afterAll, mock } from "vitest";
import fs from "fs";
import path from "path";
import os from "os";

vi.mock("../src/core/config.js", async (importOriginal) => {
  const original = await importOriginal<any>();
  return {
    ...original,
    getSettings: vi.fn().mockReturnValue({ enableRmemory: false }),
    getRootConfigDir: vi.fn(),
    getGlobalConfigDir: vi.fn(),
    ensureGlobalConfigDir: vi.fn(),
    closeHistoryDb: vi.fn(),
  };
});

import {
  addToKnowledge,
  removeFromKnowledge,
  removeKnowledgeByPin,
  updateKnowledgeTag,
  searchKnowledge
} from "../src/core/pinnedKnowledge.js";
import * as configModule from "../src/core/config.js";
import { clearModelConfigCache } from "../src/core/config/jsonConfig.js";
import { closeHistoryDb } from "../src/core/storage/historyCore.js";
import { getAllPinnedKnowledgeFromDb } from "../src/core/storage/historyPinnedKnowledge.js";
import * as rmemoryUtilModule from "../src/core/rmemoryUtil.js";

const mockClient = {
  updateAtomic: vi.fn(),
  deleteAtomic: vi.fn(),
  searchAtomic: vi.fn(),
};

describe("pinnedKnowledge", () => {
  const originalEnv = process.env;
  const testConfigDir = path.join(os.tmpdir(), `superagent-pinned-knowledge-test-${Math.random().toString(36).substring(2, 15)}`);

  beforeEach(() => {
    vi.restoreAllMocks();

    mockClient.updateAtomic = vi.fn().mockResolvedValue({ id: "test", updated_at: "now" });
    mockClient.deleteAtomic = vi.fn().mockResolvedValue(undefined);
    mockClient.searchAtomic = vi.fn().mockResolvedValue({ items: [] });

    vi.spyOn(rmemoryUtilModule, "getRMemoryClient").mockReturnValue(mockClient as any);

    // Close history db to release locks before cleanup
    closeHistoryDb();

    process.env = { ...originalEnv, SUPERAGENT_CONFIG_DIR: testConfigDir };
    clearModelConfigCache();
    try {
      fs.rmSync(testConfigDir, { recursive: true, force: true });
    } catch {}
    fs.mkdirSync(testConfigDir, { recursive: true });

    // Setup mocks
    vi.spyOn(configModule, "getRootConfigDir").mockReturnValue(testConfigDir);
    vi.spyOn(configModule, "getGlobalConfigDir").mockReturnValue(testConfigDir);
    vi.spyOn(configModule, "getSettings").mockReturnValue({ enableRmemory: false } as any);
  });

  afterEach(() => {
    clearModelConfigCache();
    
    closeHistoryDb();

    try {
      fs.rmSync(testConfigDir, { recursive: true, force: true });
    } catch {}
    process.env = originalEnv;
  });

  describe("local CRUD operations", () => {
    it("should add, update tag, and remove pinned knowledge locally", async () => {
      const pin = {
        id: "msg1",
        role: "user",
        content: "Important code architecture decision",
        timestamp: Date.now(),
        pinnedAt: Date.now(),
        originalIndex: 0,
      };

      const id = addToKnowledge(pin, "/path/to/session.json", "/path/to/project");
      expect(id).toBeDefined();

      // Check SQLite database directly instead of JSON file
      const entries = getAllPinnedKnowledgeFromDb();
      expect(entries.length).toBe(1);
      expect(entries[0].content).toBe(pin.content);

      // Search it
      const results = await searchKnowledge("architecture");
      expect(results.length).toBe(1);
      expect(results[0].id).toBe(id);

      // Update tag
      updateKnowledgeTag("/path/to/session.json", pin.content, "auth");
      const updatedResults = await searchKnowledge("architecture");
      expect(updatedResults[0].tag).toBe("auth");

      // Remove it
      const removed = removeFromKnowledge(id);
      expect(removed).toBe(true);
      const postRemoveResults = await searchKnowledge("architecture");
      expect(postRemoveResults.length).toBe(0);
    });
  });

  describe("local-only store (no RMemory shadow, D-3)", () => {
    it("does not shadow-sync writes to RMemory when enabled", async () => {
      vi.spyOn(configModule, "getSettings").mockReturnValue({ enableRmemory: true } as any);
      const { getRMemoryClient } = await import("../src/core/rmemoryUtil.js");
      const mockClient = getRMemoryClient();

      const pin = {
        id: "msg_rmemory",
        role: "user",
        content: "RMemory Sync Test Content",
        timestamp: Date.now(),
        pinnedAt: Date.now(),
        originalIndex: 1,
      };

      const id = addToKnowledge(pin, "/path/to/session.json", "/path/to/project");
      expect(id).toBeDefined();

      // Wait a moment in case any fire-and-forget shadow write existed.
      await new Promise((resolve) => setTimeout(resolve, 50));

      // D-3: pinned store is local-only (MemoryRepo); no RMemory shadow.
      expect(mockClient.updateAtomic).not.toHaveBeenCalled();
      const found = await searchKnowledge("RMemory Sync", { workingDirectory: "/path/to/project" });
      expect(found.length).toBe(1);

      // Update tag
      updateKnowledgeTag("/path/to/session.json", pin.content, "tag-test");
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(mockClient.updateAtomic).not.toHaveBeenCalled();

      // Remove pin
      removeKnowledgeByPin("/path/to/session.json", pin.content);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(mockClient.deleteAtomic).not.toHaveBeenCalled();
    });

    it("searches locally even when RMemory is enabled", async () => {
      vi.spyOn(configModule, "getSettings").mockReturnValue({ enableRmemory: true } as any);
      const { getRMemoryClient } = await import("../src/core/rmemoryUtil.js");
      const mockClient = getRMemoryClient();

      const pin = {
        id: "msg_search",
        role: "user",
        content: "Search Semantic Test",
        timestamp: Date.now(),
        pinnedAt: Date.now(),
        originalIndex: 2,
      };

      const id = addToKnowledge(pin, "/path/to/session.json", "/path/to/project");

      const results = await searchKnowledge("Semantic");
      // D-3: pinned search is local BM25 only — no RMemory shadow search.
      expect(mockClient.searchAtomic).not.toHaveBeenCalled();
      expect(results.length).toBe(1);
      expect(results[0].content).toBe(pin.content);

      // Clean up for test isolation
      removeFromKnowledge(id);
    });

    it("stores all pinned entries locally without any sync step", async () => {
      vi.spyOn(configModule, "getSettings").mockReturnValue({ enableRmemory: true } as any);
      const { getRMemoryClient } = await import("../src/core/rmemoryUtil.js");
      const client = getRMemoryClient();

      // Seed local storage with two entries directly (rmemory disabled)
      vi.spyOn(configModule, "getSettings").mockReturnValue({ enableRmemory: false } as any);
      addToKnowledge(
        { id: "e1", role: "user", content: "Entry 1", timestamp: Date.now(), pinnedAt: Date.now(), originalIndex: 0 },
        "/session",
        "/project"
      );
      addToKnowledge(
        { id: "e2", role: "user", content: "Entry 2", timestamp: Date.now(), pinnedAt: Date.now(), originalIndex: 1 },
        "/session",
        "/project"
      );

      vi.spyOn(configModule, "getSettings").mockReturnValue({ enableRmemory: true } as any);
      await new Promise((resolve) => setTimeout(resolve, 50));

      // D-3: no sync step exists or is needed — both entries are simply in
      // the local MemoryRepo store and nothing is shadow-written.
      expect(mockClient.updateAtomic).not.toHaveBeenCalled();
      const all = getAllPinnedKnowledgeFromDb();
      expect(all.map((e: any) => e.content)).toEqual(expect.arrayContaining(["Entry 1", "Entry 2"]));
    });
  });

  afterAll(() => {});
});
