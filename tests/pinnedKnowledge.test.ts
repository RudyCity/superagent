import { describe, it, expect, vi, beforeEach, afterEach, afterAll, mock } from "vitest";
import fs from "fs";
import path from "path";
import os from "os";

vi.mock("../src/core/config.js", async (importOriginal) => {
  const original = await importOriginal<any>();
  return {
    ...original,
    getSettings: vi.fn().mockReturnValue({}),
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


describe("pinnedKnowledge", () => {
  const originalEnv = process.env;
  const testConfigDir = path.join(os.tmpdir(), `superagent-pinned-knowledge-test-${Math.random().toString(36).substring(2, 15)}`);

  beforeEach(() => {
    vi.restoreAllMocks();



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

  afterAll(() => {});
});
