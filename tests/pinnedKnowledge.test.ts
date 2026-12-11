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
  searchKnowledge,
  syncAllPinnedToRMemory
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

  describe("rmemory sync operations", () => {
    it("should trigger rmemory sync if enabled", async () => {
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

      // Wait a moment for fire-and-forget Promise to resolve
      await new Promise((resolve) => setTimeout(resolve, 50));

      expect(mockClient.updateAtomic).toHaveBeenCalled();

      // Update tag
      updateKnowledgeTag("/path/to/session.json", pin.content, "tag-test");
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(mockClient.updateAtomic).toHaveBeenCalledTimes(2);

      // Remove pin
      removeKnowledgeByPin("/path/to/session.json", pin.content);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(mockClient.deleteAtomic).toHaveBeenCalled();
    });

    it("should perform search using RMemory when enabled", async () => {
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

      mockClient.searchAtomic.mockResolvedValueOnce({
        items: [
          {
            id: `pinned-knowledge-${id}`,
            content: "Search Semantic Test",
            type: "memory",
            score: 0.9,
          },
        ],
      });

      const results = await searchKnowledge("Semantic");
      // Project scope is mandatory for search isolation.
      expect(mockClient.searchAtomic).toHaveBeenCalledWith({
        query: "Semantic", limit: 40, projectId: expect.stringMatching(/^p_[a-f0-9]+$/),
      });
      expect(results.length).toBe(1);
      expect(results[0].content).toBe(pin.content);

      // Clean up for test isolation
      removeFromKnowledge(id);
    });

    it("should sync all existing pinned entries to RMemory", async () => {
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
      mockClient.updateAtomic.mockClear();

      await syncAllPinnedToRMemory();
      // Fire-and-forget updates may finish after the mock is cleared; verify
      // both entries were synced, not a race-sensitive exact call count.
      const updates=mockClient.updateAtomic.mock.calls.map(([data])=>String(data.content));
      expect(updates).toEqual(expect.arrayContaining([
        expect.stringContaining("Entry 1"),expect.stringContaining("Entry 2")
      ]));
    });
  });

  afterAll(() => {});
});
