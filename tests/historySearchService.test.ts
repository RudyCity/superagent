import "./mocks/optionalEsmSpies.js";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "fs";
import path from "path";
import os from "os";
import * as configModule from "../src/core/config.js";
import { clearModelConfigCache } from "../src/core/config/jsonConfig.js";

/**
 * Phase D-2 characterization: HistorySearchService is the single
 * caller-facing entry over the FTS, hybrid (semantic/fuzzy), and delegate
 * backends. These tests pin delegation parity (service == former direct
 * implementations) rather than re-testing each backend's internals
 * (covered by historySearch.test.ts / historyDb.test.ts / delegate suites).
 */
describe("HistorySearchService (D-2 unification)", () => {
  const originalEnv = process.env;
  const testConfigDir = path.join(os.tmpdir(), `superagent-search-service-${process.pid}`);
  const workspaceDir = path.join(testConfigDir, "workspace");

  beforeEach(async () => {
    vi.restoreAllMocks();
    process.env = { ...originalEnv, SUPERAGENT_CONFIG_DIR: testConfigDir };
    clearModelConfigCache();
    const { clearSemanticSearchCache } = await import("../src/core/historySearchService.js");
    clearSemanticSearchCache();
    const { closeHistoryDb } = await import("../src/core/storage/historyCore.js");
    closeHistoryDb();
    try { fs.rmSync(testConfigDir, { recursive: true, force: true }); } catch {}
    fs.mkdirSync(workspaceDir, { recursive: true });
    // Local hybrid path only: no RMemory semantic attempt in tests.
    vi.spyOn(configModule, "getSettings").mockReturnValue({ enableRmemory: false } as any);
    vi.spyOn(configModule, "getConfig").mockReturnValue({ model: "m", provider: "p" } as any);
  });

  afterEach(async () => {
    const { closeHistoryDb } = await import("../src/core/storage/historyCore.js");
    closeHistoryDb();
    clearModelConfigCache();
    try { fs.rmSync(testConfigDir, { recursive: true, force: true }); } catch {}
    process.env = originalEnv;
    vi.restoreAllMocks();
  });

  it("searchFts delegates to the FTS backend with identical results", async () => {
    const { saveSessionToDb } = await import("../src/core/storage/historySessions.js");
    const { historySearchService } = await import("../src/core/historySearchService.js");
    saveSessionToDb(
      {
        id: "svc-fts", filePath: path.join(testConfigDir, "svc-fts.json"),
        displayName: "Service FTS", messageCount: 1, lastModified: Date.now(),
        preview: "", workingDirectory: workspaceDir,
      } as any,
      [{ sessionId: "svc-fts", role: "user", content: "the perpendicular token", timestamp: 1, sequenceOrder: 0 }] as any,
    );
    const viaService = historySearchService.searchFts("perpendicular", 10);
    const { searchMessagesInDb } = await import("../src/core/storage/historySessions.js");
    const viaBackend = searchMessagesInDb("perpendicular", 10);
    expect(viaService).toHaveLength(1);
    expect(viaService).toEqual(viaBackend);
  });

  it("searchHybrid delegates to the former searchHistory implementation verbatim", async () => {
    const fixturePath = path.join(testConfigDir, "fixture-session.json");
    fs.writeFileSync(fixturePath, JSON.stringify({
      messages: [
        { role: "user", content: "deploy the perpendicular widget please" },
        { role: "assistant", content: "widget deployed perpendicularly" },
      ],
    }), "utf-8");
    vi.spyOn(configModule, "listHistorySessions" as any).mockReturnValue([{
      id: "fixture-1",
      filePath: fixturePath,
      displayName: "Fixture Session",
      lastModified: new Date(),
    }]);

    const { historySearchService } = await import("../src/core/historySearchService.js");
    const { searchHistory } = await import("../src/core/historySearch.js");

    const viaService = await historySearchService.searchHybrid("perpendicular", { workspaceDir });
    expect(viaService).toContain("HYBRID SEMANTIC SEARCH");
    expect(viaService).toContain("perpendicular widget");

    const viaShim = await searchHistory("perpendicular", false, false, undefined, workspaceDir);
    expect(viaShim).toBe(viaService);
  });

  it("searchDelegate delegates to the delegate history index backend", async () => {
    const { DelegateHistoryIndex } = await import("../src/core/delegate/historyIndex.js");
    const index = new DelegateHistoryIndex();
    try {
      index.upsertChat("profile-1", {
        chat_id: "chat-12345",
        title: "Widget planning",
        url: "https://example.test/chat-1",
        availability: "ok",
        messages: [
          { index: 0, role: "user", text: "plans for the perpendicular widget", text_truncated: false },
        ],
      } as any);
    } finally {
      index.close();
    }

    const { historySearchService } = await import("../src/core/historySearchService.js");
    const result = await historySearchService.searchDelegate("profile-1", "perpendicular", 10);
    expect(result.profile_id).toBe("profile-1");
    expect(result.results).toHaveLength(1);
    expect(result.results[0].chat_id).toBe("chat-12345");
  });
});
