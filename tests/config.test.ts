import { describe, it, expect, beforeEach, afterEach, beforeAll, afterAll, vi } from "vitest";
import fs from "fs";
import path from "path";
import os from "os";

// Mock os.homedir() di paling atas untuk isolasi penuh
const tempHome = path.join(process.cwd(), "tests", "temp-home-config");
vi.spyOn(os, "homedir").mockReturnValue(tempHome);

import { getGlobalConfigDir, getContextWindowLimit, getConfig, fetchAndCacheModels, listHistorySessions, clearHistoryCache, getModelInstanceForTier, getModelInstanceForString, isAnthropicCompatible, switchActiveProvider, savePreset, setActivePresetId, ensureGlobalConfigDir, deletePreset, getModelConnectionDetailsForTier, closeHistoryDb } from "../src/core/config.js";
import { getModelConfigPath } from "../src/core/config/paths.js";
import { clearModelConfigCache, loadModelConfig, addProvider, saveModelConfig, getProviders, removeProvider, clearSessionActivePreset } from "../src/core/config/jsonConfig.js";
import { saveModelCachesToDb, getModelCachesFromDb, deleteModelCachesFromDb } from "../src/core/storage/historyCaches.js";
import { saveSessionToDb, deleteSessionFromDb } from "../src/core/storage/historySessions.js";


describe("config", () => {
  let originalEnv: NodeJS.ProcessEnv;
  const configPath = getModelConfigPath();

  beforeEach(() => {
    // Back up process.env to avoid side effects
    originalEnv = { ...process.env };
    
    // Close history database to release file lock on Windows
    closeHistoryDb();

    // Bersihkan folder config dir aktif (misal workerConfigDir atau tempHome)
    const activeDir = getGlobalConfigDir();
    if (fs.existsSync(activeDir)) {
      try {
        fs.rmSync(activeDir, { recursive: true, force: true });
      } catch {}
    }
    if (fs.existsSync(tempHome)) {
      try {
        fs.rmSync(tempHome, { recursive: true, force: true });
      } catch {}
    }
    ensureGlobalConfigDir();
    clearModelConfigCache();
    clearSessionActivePreset();
  });

  afterEach(() => {
    // Restore process.env
    process.env = originalEnv;
    
    // Close history database to release file lock on Windows
    closeHistoryDb();

    // Bersihkan folder config dir aktif
    const activeDir = getGlobalConfigDir();
    if (fs.existsSync(activeDir)) {
      try {
        fs.rmSync(activeDir, { recursive: true, force: true });
      } catch {}
    }
    if (fs.existsSync(tempHome)) {
      try {
        fs.rmSync(tempHome, { recursive: true, force: true });
      } catch {}
    }
    clearModelConfigCache();
    clearSessionActivePreset();
  });


  it("should get global config directory containing expected name", () => {
    const dir = getGlobalConfigDir();
    expect(dir).toContain(".superagent-r");
  });

  describe("provider persistence (no silent loss)", () => {
    it("does not delete providers added by another process when saving a stale snapshot", () => {
      // Process A loads config and adds a custom provider with an API key.
      addProvider({ id: "tss", name: "tss", provider: "custom", apiKey: "sk-secret", baseUrl: "http://localhost/v1" });

      // Process B started earlier and holds a stale snapshot WITHOUT "tss".
      const staleSnapshot = JSON.parse(JSON.stringify(loadModelConfig()));
      staleSnapshot.providers = staleSnapshot.providers.filter((p: any) => p.id !== "tss");
      // Simulate B changing an unrelated setting and writing the whole object back.
      staleSnapshot.settings = { ...(staleSnapshot.settings || {}), rateLimitRpm: 45 };

      // Force a true cross-process read on next load.
      clearModelConfigCache();
      saveModelConfig(staleSnapshot);

      // The "tss" provider (and its API key) must survive the stale write.
      clearModelConfigCache();
      const providers = getProviders();
      const tss = providers.find((p) => p.id === "tss");
      expect(tss).toBeDefined();
      expect(tss?.apiKey).toBe("sk-secret");
      // The unrelated setting from process B is still applied.
      expect(loadModelConfig().settings?.rateLimitRpm).toBe(45);
    });

    it("still honors explicit provider removal (merge guard is bypassed)", () => {
      addProvider({ id: "tss", name: "tss", provider: "custom", apiKey: "sk-secret" });
      expect(getProviders().some((p) => p.id === "tss")).toBe(true);

      removeProvider("tss");

      clearModelConfigCache();
      expect(getProviders().some((p) => p.id === "tss")).toBe(false);
    });

    it("reloads when the on-disk file changes out of band", () => {
      addProvider({ id: "tss", name: "tss", provider: "custom", apiKey: "sk-secret" });
      // Prime the cache.
      expect(getProviders().some((p) => p.id === "tss")).toBe(true);

      // Another process appends a provider directly to disk.
      const onDisk = JSON.parse(fs.readFileSync(configPath, "utf-8"));
      onDisk.providers.push({ id: "other", name: "other", provider: "openai", apiKey: "sk-other" });
      // Bump mtime to a clearly later time so the change is detected.
      fs.writeFileSync(configPath, JSON.stringify(onDisk, null, 2), "utf-8");
      const future = new Date(Date.now() + 5000);
      fs.utimesSync(configPath, future, future);

      // Without clearing the cache, loadModelConfig should still pick up "other".
      const providers = getProviders();
      expect(providers.some((p) => p.id === "other")).toBe(true);
      expect(providers.some((p) => p.id === "tss")).toBe(true);
    });
  });

  describe("preset persistence (no silent loss)", () => {
    it("does not delete presets added by another process when saving a stale snapshot", () => {
      savePreset("single", {
        id: "home",
        name: "home",
        description: "Custom preset",
        models: {
          superagent: { providerProfileId: "default-openai", model: "gpt-4o" },
          subagentDefault: { providerProfileId: "default-openai", model: "gpt-4o-mini" },
          subagentDetails: {},
        },
      });

      const staleSnapshot = JSON.parse(JSON.stringify(loadModelConfig()));
      staleSnapshot.presets.single = staleSnapshot.presets.single.filter((p: any) => p.id !== "home");
      staleSnapshot.settings = { ...(staleSnapshot.settings || {}), rateLimitCapacity: 77 };

      clearModelConfigCache();
      saveModelConfig(staleSnapshot);

      clearModelConfigCache();
      const config = loadModelConfig();
      expect(config.presets.single.some((p: any) => p.id === "home")).toBe(true);
      expect(config.settings?.rateLimitCapacity).toBe(77);
    });

    it("still honors explicit preset deletion (merge guard is bypassed)", () => {
      savePreset("single", {
        id: "home",
        name: "home",
        description: "Custom preset",
        models: {
          superagent: { providerProfileId: "default-openai", model: "gpt-4o" },
          subagentDefault: { providerProfileId: "default-openai", model: "gpt-4o-mini" },
          subagentDetails: {},
        },
      });
      expect(loadModelConfig().presets.single.some((p: any) => p.id === "home")).toBe(true);

      deletePreset("single", "home");

      clearModelConfigCache();
      expect(loadModelConfig().presets.single.some((p: any) => p.id === "home")).toBe(false);
    });
  });

  it("should return correct context window limits based on model name", () => {
    expect(getContextWindowLimit("claude-3-5-sonnet")).toBe(200000);
    expect(getContextWindowLimit("gpt-4o")).toBe(128000);
    expect(getContextWindowLimit("o1-preview")).toBe(200000);
    expect(getContextWindowLimit("unknown-model")).toBe(256000);
  });

  it("should read context window limits from SQLite model_caches if present", () => {
    // Save existing cache
    const existingCache = getModelCachesFromDb();

    try {
      saveModelCachesToDb({ "my-special-cached-model": 999999 });
      
      expect(getContextWindowLimit("my-special-cached-model")).toBe(999999);
    } finally {
      // Clean up: restore original cache state
      deleteModelCachesFromDb(["my-special-cached-model"]);
      saveModelCachesToDb(existingCache);
    }
  });

  it("should prioritize static limits over cache for known models", () => {
    const existingCache = getModelCachesFromDb();

    try {
      saveModelCachesToDb({ 
        "server_zenmuxglmn_preset_zenmux/x-ai/grok-4.5-free": 128000,
        "zenmux-anthropic/claude-fable-5-free": 200000,
        "claude-sonnet-5": 5000 
      });
      
      expect(getContextWindowLimit("server_zenmuxglmn_preset_zenmux/x-ai/grok-4.5-free")).toBe(500000);
      expect(getContextWindowLimit("zenmux-anthropic/claude-fable-5-free")).toBe(1000000);
      // Cached values below the trusted threshold (16384) are treated as
      // provider misreports and fall back to the static limit.
      expect(getContextWindowLimit("claude-sonnet-5")).toBe(1000000);
    } finally {
      deleteModelCachesFromDb([
        "server_zenmuxglmn_preset_zenmux/x-ai/grok-4.5-free",
        "zenmux-anthropic/claude-fable-5-free",
        "claude-sonnet-5"
      ]);
      saveModelCachesToDb(existingCache);
    }
  });

  it("should guard against suspiciously small cached context limits", () => {
    const existingCache = getModelCachesFromDb();

    try {
      // Simulate a provider /models endpoint misreporting 8192 for an
      // unknown model — must fall back to the 256K default, not 8.2K.
      saveModelCachesToDb({ "x-preview-f-free": 8192 });
      expect(getContextWindowLimit("x-preview-f-free")).toBe(256000);

      // Known model with a small misreport falls back to its static limit.
      saveModelCachesToDb({ "gpt-4o": 4096 });
      expect(getContextWindowLimit("gpt-4o")).toBe(128000);
    } finally {
      deleteModelCachesFromDb(["x-preview-f-free", "gpt-4o"]);
      saveModelCachesToDb(existingCache);
    }
  });

  it("should fallback to rich static lookups if not cached", () => {
    expect(getContextWindowLimit("google/gemini-2.5-flash")).toBe(1048576);
    expect(getContextWindowLimit("deepseek-chat")).toBe(163840);
    expect(getContextWindowLimit("deepseek-v4-flash-0731")).toBe(1048576);
    expect(getContextWindowLimit("deepseek/deepseek-v4-flash-0731")).toBe(1048576);
    expect(getContextWindowLimit("deepseek/deepseek-v4.1-flash-1214")).toBe(1048576);
    expect(getContextWindowLimit("deepseek/deepseek-v4.1-flash-1214-free")).toBe(200000);
    expect(getContextWindowLimit("deepseek-v4.1-flash-1214-free")).toBe(200000);
    expect(getContextWindowLimit("meta-llama/llama-3.3-70b-instruct")).toBe(131072);
    
    // Claude Sonnet 4.5 1M tests
    expect(getContextWindowLimit("anthropic/claude-sonnet-4.5-1m")).toBe(1000000);
    expect(getContextWindowLimit("claude-sonnet-4.5-1m")).toBe(1000000);
    expect(getContextWindowLimit("openrouter/anthropic/claude-sonnet-4.5-1m")).toBe(1000000);

    // Claude 5 models and Grok 4.5
    expect(getContextWindowLimit("anthropic/claude-sonnet-5")).toBe(1000000);
    expect(getContextWindowLimit("claude-sonnet-5")).toBe(1000000);
    expect(getContextWindowLimit("anthropic/claude-fable-5")).toBe(1000000);
    expect(getContextWindowLimit("claude-fable-5")).toBe(1000000);
    expect(getContextWindowLimit("anthropic/claude-opus-5")).toBe(1000000);
    expect(getContextWindowLimit("claude-opus-5")).toBe(1000000);
    expect(getContextWindowLimit("x-ai/grok-4.5")).toBe(500000);
    expect(getContextWindowLimit("grok-4.5")).toBe(500000);
    expect(getContextWindowLimit("server_zenmuxglmn_preset_zenmux/x-ai/grok-4.5-free")).toBe(500000);

    // Explicit and dynamic free models
    expect(getContextWindowLimit("google/gemma-4-26b-a4b-it:free")).toBe(262144);
    expect(getContextWindowLimit("meta-llama/llama-3.3-70b-instruct:free")).toBe(131072);
    expect(getContextWindowLimit("qwen/qwen3-coder:free")).toBe(1048576);
    expect(getContextWindowLimit("qwen3.8-max")).toBe(1000000);
    expect(getContextWindowLimit("qwen/qwen3.8-max")).toBe(1000000);

    // Z-ai GLM 5.3 1M context tests
    expect(getContextWindowLimit("z-ai/glm-5.3-flash-free")).toBe(1048576);
    expect(getContextWindowLimit("z-ai/glm-5.3-flash:free")).toBe(1048576);
    expect(getContextWindowLimit("z-ai/glm-5.3-flash")).toBe(1048576);
    expect(getContextWindowLimit("glm-5.3-flash-free")).toBe(1048576);
    expect(getContextWindowLimit("glm-5.3-flash")).toBe(1048576);
    expect(getContextWindowLimit("custom-prefix/z-ai/glm-5.3-flash-free")).toBe(1048576);
  });

  it("should fetch and cache models from provider correctly", async () => {
    // Mock global fetch
    const mockResponseData = {
      data: [
        { id: "fetched-model-1", context_length: 50000 },
        { id: "fetched-model-2", metadata: { max_model_len: 60000 } }
      ]
    };

    const originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn().mockImplementation(() => 
      Promise.resolve({
        ok: true,
        json: () => Promise.resolve(mockResponseData)
      } as Response)
    );

    // Tulis provider 'custom' ke JSON config
    addProvider({
      id: "custom",
      name: "Custom Provider",
      provider: "openai",
      apiKey: "test-key",
      baseUrl: "http://localhost:8080/v1"
    });
    switchActiveProvider("custom");

    // Mock active provider env override to test OpenAI/custom provider path
    process.env.ACTIVE_PROVIDER = "custom";
    process.env.CUSTOM_BASE_URL = "http://localhost:8080/v1";
    process.env.CUSTOM_API_KEY = "test-key";

    const existingCache = getModelCachesFromDb();

    try {
      await fetchAndCacheModels();
      
      expect(getContextWindowLimit("fetched-model-1")).toBe(50000);
      expect(getContextWindowLimit("fetched-model-2")).toBe(60000);
    } finally {
      // Restore
      globalThis.fetch = originalFetch;
      saveModelCachesToDb(existingCache);
    }
  });

  it("should resolve config using JSON preset", () => {
    // Write a test config with anthropic provider
    const testConfig = {
      settings: { concurrencyLimit: 0, rateLimitRpm: 60, rateLimitCapacity: 60 },
      providers: [
        { id: "test-anthropic", name: "Test Anthropic", provider: "anthropic", apiKey: "sk-ant-test", baseUrl: "" }
      ],
      presets: {
        multi: [{ id: "test-multi", name: "Test Multi", description: "", models: { master: { providerProfileId: "test-anthropic", model: "claude-3-5-sonnet" }, superagent: { providerProfileId: "test-anthropic", model: "claude-3-5-sonnet" }, subagentDefault: { providerProfileId: "test-anthropic", model: "claude-3-5-sonnet" }, subagentDetails: {} } }],
        single: [{ id: "test-single", name: "Test Single", description: "", models: { superagent: { providerProfileId: "test-anthropic", model: "claude-3-5-sonnet" }, subagentDefault: { providerProfileId: "test-anthropic", model: "claude-3-5-sonnet" }, subagentDetails: {} } }]
      },
      activePresetId: { multi: "test-multi", single: "test-single" }
    };
    fs.writeFileSync(configPath, JSON.stringify(testConfig, null, 2), "utf-8");
    clearModelConfigCache();

    const config = getConfig();
    expect(config.provider).toBe("anthropic");
    expect(config.apiKey).toBe("sk-ant-test");
  });

  it("should fallback config provider appropriately", () => {
    // Write a test config with anthropic provider and custom model
    const testConfig = {
      settings: { concurrencyLimit: 0, rateLimitRpm: 60, rateLimitCapacity: 60 },
      providers: [
        { id: "test-anthropic", name: "Test Anthropic", provider: "anthropic", apiKey: "sk-ant-test", baseUrl: "" }
      ],
      presets: {
        multi: [{ id: "test-multi", name: "Test Multi", description: "", models: { master: { providerProfileId: "test-anthropic", model: "my-custom-model" }, superagent: { providerProfileId: "test-anthropic", model: "my-custom-model" }, subagentDefault: { providerProfileId: "test-anthropic", model: "my-custom-model" }, subagentDetails: {} } }],
        single: [{ id: "test-single", name: "Test Single", description: "", models: { superagent: { providerProfileId: "test-anthropic", model: "my-custom-model" }, subagentDefault: { providerProfileId: "test-anthropic", model: "my-custom-model" }, subagentDetails: {} } }]
      },
      activePresetId: { multi: "test-multi", single: "test-single" }
    };
    fs.writeFileSync(configPath, JSON.stringify(testConfig, null, 2), "utf-8");
    clearModelConfigCache();

    const config = getConfig();
    expect(config.provider).toBe("anthropic");
    expect(config.apiKey).toBe("sk-ant-test");
    expect(config.model).toBe("my-custom-model");
  });

  describe("listHistorySessions", () => {
    beforeEach(() => {
      // Clear sessions before each test
      try {
        deleteSessionFromDb("sess-1");
        deleteSessionFromDb("sess-2");
        deleteSessionFromDb("sess-3");
        deleteSessionFromDb("sess-4");
      } catch {}
    });

    it("should only return history sessions matching the current active project path or its subdirectories, and exclude empty working directories", () => {
      const mockCwd = "D:\\projects\\my-awesome-project";
      const spyCwd = vi.spyOn(process, "cwd").mockReturnValue(mockCwd);

      // Seed database
      // 1. Matches active project path exactly
      saveSessionToDb(
        {
          id: "sess-1",
          filePath: path.join(getGlobalConfigDir(), "history", "single", "sess-1.json"),
          displayName: "Exact Match",
          messageCount: 2,
          lastModified: Date.now(),
          preview: "hello exact",
          workingDirectory: "D:\\projects\\my-awesome-project"
        },
        []
      );

      // 2. Matches subdirectory of active project path
      saveSessionToDb(
        {
          id: "sess-2",
          filePath: path.join(getGlobalConfigDir(), "history", "single", "sess-2.json"),
          displayName: "Subdir Match",
          messageCount: 2,
          lastModified: Date.now() + 100,
          preview: "hello sub",
          workingDirectory: "D:\\projects\\my-awesome-project\\src"
        },
        []
      );

      // 3. Different project directory
      saveSessionToDb(
        {
          id: "sess-3",
          filePath: path.join(getGlobalConfigDir(), "history", "single", "sess-3.json"),
          displayName: "No Match",
          messageCount: 2,
          lastModified: Date.now() + 200,
          preview: "hello other",
          workingDirectory: "D:\\projects\\another-project"
        },
        []
      );

      // 4. Missing/empty working directory
      saveSessionToDb(
        {
          id: "sess-4",
          filePath: path.join(getGlobalConfigDir(), "history", "single", "sess-4.json"),
          displayName: "No Working Directory",
          messageCount: 2,
          lastModified: Date.now() + 300,
          preview: "hello no-wd",
          workingDirectory: ""
        },
        []
      );

      try {
        const sessions = listHistorySessions(false, false);
        expect(sessions.length).toBe(2);
        const displays = sessions.map(s => s.displayName);
        expect(displays).toContain("Exact Match");
        expect(displays).toContain("Subdir Match");
        expect(displays).not.toContain("No Match");
        expect(displays).not.toContain("No Working Directory");
      } finally {
        spyCwd.mockRestore();
      }
    });

    it("should NOT return sibling sessions with similar prefix but different directory (e.g., pomodoro-app vs pomodoro)", () => {
      const mockCwd = "D:\\projects\\my-awesome-project";
      const spyCwd = vi.spyOn(process, "cwd").mockReturnValue(mockCwd);

      saveSessionToDb(
        {
          id: "sess-1",
          filePath: path.join(getGlobalConfigDir(), "history", "single", "sess-1.json"),
          displayName: "Exact Match",
          messageCount: 1,
          lastModified: Date.now(),
          preview: "hello exact",
          workingDirectory: "D:\\projects\\my-awesome-project"
        },
        []
      );

      saveSessionToDb(
        {
          id: "sess-2",
          filePath: path.join(getGlobalConfigDir(), "history", "single", "sess-2.json"),
          displayName: "Sibling Match",
          messageCount: 1,
          lastModified: Date.now() + 100,
          preview: "hello sibling",
          workingDirectory: "D:\\projects\\my-awesome-project-app"
        },
        []
      );

      try {
        const sessions = listHistorySessions(false, false);
        expect(sessions.length).toBe(1);
        expect(sessions[0].displayName).toBe("Exact Match");
      } finally {
        spyCwd.mockRestore();
      }
    });

    it("should list legacy multi-agent sessions by default and filter them out with the single mode filter", () => {
      const mockCwd = "D:\\projects\\my-awesome-project";
      const spyCwd = vi.spyOn(process, "cwd").mockReturnValue(mockCwd);

      saveSessionToDb(
        {
          id: "sess-1",
          filePath: path.join(getGlobalConfigDir(), "history", "single", "sess-1.json"),
          displayName: "Single Match",
          messageCount: 1,
          lastModified: Date.now(),
          preview: "hello single",
          workingDirectory: "D:\\projects\\my-awesome-project"
        },
        []
      );

      saveSessionToDb(
        {
          id: "sess-2",
          filePath: path.join(getGlobalConfigDir(), "history", "multi", "sess-2.json"),
          displayName: "Multi Match",
          messageCount: 1,
          lastModified: Date.now() + 100,
          preview: "hello multi",
          workingDirectory: "D:\\projects\\my-awesome-project"
        },
        []
      );

      try {
        // Multi-agent mode is retired: legacy history/multi sessions stay
        // listable by default so old chats remain resumable.
        const defaultSessions = listHistorySessions(false);
        expect(defaultSessions.length).toBe(2);
        expect(defaultSessions.map((s) => s.displayName).sort()).toEqual(["Multi Match", "Single Match"]);

        // The explicit single filter excludes the legacy multi path.
        const singleOnly = listHistorySessions(false, false, undefined, undefined, undefined, "single");
        expect(singleOnly.length).toBe(1);
        expect(singleOnly[0].displayName).toBe("Single Match");
      } finally {
        spyCwd.mockRestore();
      }
    });

    it("should ignore superagents and subagents directories from history session listing", () => {
      const mockCwd = "D:\\projects\\my-awesome-project";
      const spyCwd = vi.spyOn(process, "cwd").mockReturnValue(mockCwd);

      // Superagents and subagents sessions are stored inside specific subdirectories of history/multi
      saveSessionToDb(
        {
          id: "sess-1",
          filePath: path.join(getGlobalConfigDir(), "history", "multi", "sess-1.json"),
          displayName: "Normal Multi",
          messageCount: 1,
          lastModified: Date.now(),
          preview: "hello multi",
          workingDirectory: "D:\\projects\\my-awesome-project"
        },
        []
      );

      saveSessionToDb(
        {
          id: "sess-2",
          filePath: path.join(getGlobalConfigDir(), "history", "multi", "superagents", "sess-2.json"),
          displayName: "Superagent Session",
          messageCount: 1,
          lastModified: Date.now() + 100,
          preview: "hello superagent",
          workingDirectory: "D:\\projects\\my-awesome-project"
        },
        []
      );

      saveSessionToDb(
        {
          id: "sess-3",
          filePath: path.join(getGlobalConfigDir(), "history", "multi", "subagents", "sess-3.json"),
          displayName: "Subagent Session",
          messageCount: 1,
          lastModified: Date.now() + 200,
          preview: "hello subagent",
          workingDirectory: "D:\\projects\\my-awesome-project"
        },
        []
      );

      try {
        const multiSessions = listHistorySessions(true);
        expect(multiSessions.length).toBe(1);
        expect(multiSessions[0].displayName).toBe("Normal Multi");
      } finally {
        spyCwd.mockRestore();
      }
    });
  });

  it("should namespace getGlobalConfigDir if process.env.SUPERAGENT_SESSION_ID is set", () => {
    const originalSessionId = process.env.SUPERAGENT_SESSION_ID;
    try {
      process.env.SUPERAGENT_SESSION_ID = "session-123456";
      const dir = getGlobalConfigDir();
      expect(dir).toContain(path.join("sessions", "session-123456"));
    } finally {
      process.env.SUPERAGENT_SESSION_ID = originalSessionId;
    }
  });

  describe("getModelInstanceForTier", () => {
    beforeEach(() => {
      process.env.OPENAI_API_KEY = "dummy-openai-key";
      process.env.ANTHROPIC_API_KEY = "dummy-anthropic-key";
      process.env.CUSTOM_API_KEY = "dummy-custom-key";
      process.env.CUSTOM_BASE_URL = "http://localhost:11434/v1";
    });

    it("should resolve the single-agent and subagent models from the active preset", () => {
      const testPreset = {
        id: "test-tier-preset",
        name: "Test Tier Preset",
        description: "Test",
        models: {
          superagent: { providerProfileId: "default-anthropic", model: "claude-3-5-sonnet" },
          subagentDefault: { providerProfileId: "default-openai", model: "local-llama" },
          subagentDetails: {}
        }
      };
      savePreset("single", testPreset);
      setActivePresetId("single", "test-tier-preset");

      const singleAgentModel: any = getModelInstanceForTier("single", 0);
      expect(singleAgentModel.modelId).toBe("claude-3-5-sonnet");

      const superagentModel: any = getModelInstanceForTier("superagent", 1);
      expect(superagentModel.modelId).toBe("claude-3-5-sonnet");

      const subagentModel: any = getModelInstanceForTier("subagent", 2);
      expect(subagentModel.modelId).toBe("local-llama");
    });

    it("should resolve subagent-specific model overrides from active preset", () => {
      // Write config with required provider profiles
      const testConfig = {
        settings: { concurrencyLimit: 0, rateLimitRpm: 60, rateLimitCapacity: 60 },
        providers: [
          { id: "default-openai", name: "OpenAI", provider: "openai", apiKey: "sk-test", baseUrl: "" },
          { id: "default-anthropic", name: "Anthropic", provider: "anthropic", apiKey: "sk-ant-test", baseUrl: "" }
        ],
        presets: {
          single: [{
            id: "test-subagent-preset",
            name: "Test Subagent Preset",
            description: "Test",
            models: {
              superagent: { providerProfileId: "default-openai", model: "gpt-4" },
              subagentDefault: { providerProfileId: "default-openai", model: "general-subagent-model" },
              subagentDetails: {
                researcher: { providerProfileId: "default-openai", model: "gpt-4-turbo" },
                coder: { providerProfileId: "default-anthropic", model: "claude-3-5-haiku" }
              }
            }
          }]
        },
        activePresetId: { single: "test-subagent-preset" }
      };
      fs.writeFileSync(configPath, JSON.stringify(testConfig, null, 2), "utf-8");
      clearModelConfigCache();

      const researcherModel: any = getModelInstanceForTier("subagent", 2, "researcher");
      expect(researcherModel.modelId).toBe("gpt-4-turbo");

      const coderModel: any = getModelInstanceForTier("subagent", 2, "coder");
      expect(coderModel.modelId).toBe("claude-3-5-haiku");

      const reviewerModel: any = getModelInstanceForTier("subagent", 2, "reviewer");
      expect(reviewerModel.modelId).toBe("general-subagent-model");
    });

    it("should prioritize tier parameter over depth parameter in getModelInstanceForTier", () => {
      const testPreset = {
        id: "test-priority-preset",
        name: "Test Priority Preset",
        description: "Test",
        models: {
          superagent: { providerProfileId: "default-openai", model: "gpt-superagent" },
          subagentDefault: { providerProfileId: "default-openai", model: "local-llama" },
          subagentDetails: {}
        }
      };
      savePreset("single", testPreset);
      setActivePresetId("single", "test-priority-preset");

      // Even if depth is 1 (which matches the agent tier), if tier is subagent, it must resolve using subagent model
      const subagentModel: any = getModelInstanceForTier("subagent", 1);
      expect(subagentModel.modelId).toBe("local-llama");
    });

    it("should update active provider without overwriting existing tier models", () => {
      // Write test config with providers
      const testConfig = {
        settings: { concurrencyLimit: 0, rateLimitRpm: 60, rateLimitCapacity: 60 },
        providers: [
          { id: "anthropic", name: "Anthropic", provider: "anthropic", apiKey: "sk-ant-test", baseUrl: "" }
        ],
        presets: {
          single: [{
            id: "test-multi",
            name: "Test Multi",
            description: "Test",
            models: {
              superagent: { providerProfileId: "openai", model: "gpt-4o" },
              subagentDefault: { providerProfileId: "openai", model: "gpt-4o" },
              subagentDetails: {
                researcher: { providerProfileId: "openai", model: "gpt-4-turbo" }
              }
            }
          }]
        },
        activePresetId: { single: "test-multi" }
      };
      fs.writeFileSync(configPath, JSON.stringify(testConfig, null, 2), "utf-8");
      clearModelConfigCache();

      switchActiveProvider("anthropic");

      // Verify preset was updated
      const config = loadModelConfig();
      const preset = config.presets.single[0];
      expect(preset.models.superagent.providerProfileId).toBe("anthropic");
      expect(preset.models.superagent.model).toBe("gpt-4o");
      expect(preset.models.subagentDefault.providerProfileId).toBe("anthropic");
      expect(preset.models.subagentDetails.researcher.providerProfileId).toBe("anthropic");
      expect(preset.models.subagentDetails.researcher.model).toBe("gpt-4-turbo");
    });
  });

  describe("getModelConnectionDetailsForTier", () => {
    it("should extract connection details correctly", () => {
      const testPreset = {
        id: "test-details-preset",
        name: "Test Details Preset",
        description: "Test",
        models: {
          superagent: { providerProfileId: "default-anthropic", model: "claude-3-5-sonnet" },
          subagentDefault: { providerProfileId: "default-openai", model: "local-llama" },
          subagentDetails: {}
        }
      };
      savePreset("single", testPreset);
      setActivePresetId("single", "test-details-preset");

      const details = getModelConnectionDetailsForTier("superagent", 1);
      expect(details.modelName).toBe("claude-3-5-sonnet");
      expect(details.provider).toBe("anthropic");
    });
  });

  describe("getModelInstanceForString", () => {
    it("should dynamically resolve custom provider prefix from JSON config", () => {
      // Write config with custom provider
      const testConfig = {
        settings: { concurrencyLimit: 0, rateLimitRpm: 60, rateLimitCapacity: 60 },
        providers: [
          { id: "myprovider", name: "MyProvider", provider: "openai", apiKey: "my-api-key", baseUrl: "https://api.myprovider.com/v1" }
        ],
        presets: {
          single: []
        },
        activePresetId: { single: "" }
      };
      fs.writeFileSync(configPath, JSON.stringify(testConfig, null, 2), "utf-8");
      clearModelConfigCache();

      const model: any = getModelInstanceForString("myprovider:some-cool-model");
      expect(model.modelId).toBe("some-cool-model");
    });

    it("should fallback resolve custom provider prefixes starting with openrouter/anthropic/openai", () => {
      // Write config with openrouter provider
      const testConfig = {
        settings: { concurrencyLimit: 0, rateLimitRpm: 60, rateLimitCapacity: 60 },
        providers: [
          { id: "openrouter", name: "openrouter", provider: "openrouter", apiKey: "fallback-key", baseUrl: "https://openrouter.ai/api/v1" }
        ],
        presets: {
          multi: [],
          single: []
        },
        activePresetId: { multi: "", single: "" }
      };
      fs.writeFileSync(configPath, JSON.stringify(testConfig, null, 2), "utf-8");
      clearModelConfigCache();

      const model: any = getModelInstanceForString("openrouter:nex-agi/nex-n2-pro:free");
      expect(model.modelId).toBe("nex-agi/nex-n2-pro:free");
    });

    it("should throw a descriptive error when API key is missing for a cloud provider", () => {
      process.env.SUPERAGENT_FORCE_VAL_CHECK = "true";

      // Write config with provider that has empty API key
      const testConfig = {
        settings: { concurrencyLimit: 0, rateLimitRpm: 60, rateLimitCapacity: 60 },
        providers: [
          { id: "openrouter", name: "openrouter", provider: "openrouter", apiKey: "", baseUrl: "https://openrouter.ai/api/v1" }
        ],
        presets: {
          multi: [],
          single: []
        },
        activePresetId: { multi: "", single: "" }
      };
      fs.writeFileSync(configPath, JSON.stringify(testConfig, null, 2), "utf-8");
      clearModelConfigCache();

      try {
        expect(() => {
          // Use a paid model ID so the free-model key exemption does not apply.
          getModelInstanceForString("openrouter:nex-agi/nex-n2-pro");
        }).toThrow(/API key is missing or not configured/);
      } finally {
        delete process.env.SUPERAGENT_FORCE_VAL_CHECK;
      }
    });

    it("should correctly identify Anthropic-compatible endpoints using isAnthropicCompatible", () => {
      expect(isAnthropicCompatible("https://api.anthropic.com", "claude-3-5-sonnet")).toBe(true);
      expect(isAnthropicCompatible("https://anthropic-proxy.corp.internal/v1", "claude-3-5-sonnet")).toBe(true);
      expect(isAnthropicCompatible("https://openrouter.ai/api/v1", "anthropic/claude-3.5-sonnet")).toBe(false);
      expect(isAnthropicCompatible("http://localhost:11434/v1", "llama3")).toBe(false);
      expect(isAnthropicCompatible("https://api.litellm.ai", "claude-3-haiku")).toBe(false);
      expect(isAnthropicCompatible("http://localhost:9000", "server_antigravity_preset_antigravity/gemini-3.6-flash-high")).toBe(true);
    });

    it("should resolve ChatGPT OAuth without an API key (chatgpt.com baseUrl and chatgpt@ prefix)", () => {
      const testConfig = {
        settings: { concurrencyLimit: 0, rateLimitRpm: 60, rateLimitCapacity: 60 },
        providers: [
          { id: "mycodex", name: "MyCodex", provider: "openai", apiKey: "", baseUrl: "https://chatgpt.com/backend-api/codex" }
        ],
        presets: {
          single: []
        },
        activePresetId: { single: "" }
      };
      fs.writeFileSync(configPath, JSON.stringify(testConfig, null, 2), "utf-8");
      clearModelConfigCache();

      // Force the production missing-key guard on (bypass the test exemption)
      // to prove ChatGPT OAuth never trips it.
      process.env.SUPERAGENT_FORCE_VAL_CHECK = "1";
      try {
        // Profile saved as provider "openai" but pointing at chatgpt.com:
        // must resolve as ChatGPT OAuth with no static API key.
        const byProfile: any = getModelInstanceForString("mycodex:gpt-5-codex");
        expect(byProfile.modelId).toBe("gpt-5-codex");

        // Bare chatgpt@ prefix with no matching profile id/name:
        // must also resolve as ChatGPT OAuth without asking for a key.
        const byPrefix: any = getModelInstanceForString("chatgpt@gpt-5-codex");
        expect(byPrefix.modelId).toBe("gpt-5-codex");
      } finally {
        delete process.env.SUPERAGENT_FORCE_VAL_CHECK;
      }
    });
  });
});
