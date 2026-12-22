import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "fs";
import path from "path";
import os from "os";

// Mock os.homedir() di paling atas untuk isolasi penuh
const tempHome = path.join(process.cwd(), "tests", "temp-home-model-presets");
vi.spyOn(os, "homedir").mockReturnValue(tempHome);

import { 
  getModelPresets, 
  saveModelPreset, 
  applyModelPreset, 
  deleteModelPreset,
  updateModelPreset,
  getCustomPresetsPath,
  getRootConfigDir,
  ensureGlobalConfigDir,
  getActivePresetId,
  switchActiveProvider,
  setTierModel,
  setAllTierModels
} from "../src/core/config.js";
import { handleSlashCommand, getDefaultModel } from "../src/core/slash-commands.js";
import { getModelConfigPath } from "../src/core/config/paths.js";
import { clearModelConfigCache, clearSessionActivePreset, getActivePreset, getSessionPresetRevision } from "../src/core/config/jsonConfig.js";

const configPath = getModelConfigPath();

describe("Model Presets", () => {
  let originalEnv: NodeJS.ProcessEnv;
  const customPresetsPath = getCustomPresetsPath();
  const envPath = path.join(getRootConfigDir(), ".env");

  beforeEach(() => {
    originalEnv = { ...process.env };
    
    // Pastikan folder temp bersih total sebelum mulai
    if (fs.existsSync(tempHome)) {
      fs.rmSync(tempHome, { recursive: true, force: true });
    }
    ensureGlobalConfigDir();
    clearSessionActivePreset();
  });

  afterEach(() => {
    process.env = originalEnv;
    // Bersihkan folder temp setelah tes selesai
    if (fs.existsSync(tempHome)) {
      fs.rmSync(tempHome, { recursive: true, force: true });
    }
  });

  it("should retrieve model presets", () => {
    const presets = getModelPresets();
    expect(Array.isArray(presets)).toBe(true);
  });

  it("should save a custom model preset to model-presets.json", () => {
    // Write test config with models
    const testConfig = {
      settings: { concurrencyLimit: 0, rateLimitRpm: 60, rateLimitCapacity: 60 },
      providers: [
        { id: "openai", name: "OpenAI", provider: "openai", apiKey: "sk-test", baseUrl: "" }
      ],
      presets: {
        single: [{
          id: "test-single",
          name: "Test Single",
          description: "Test",
          models: {
            superagent: { providerProfileId: "openai", model: "gpt-4-test-super" },
            subagentDefault: { providerProfileId: "openai", model: "gpt-4-test-sub" },
            subagentDetails: {}
          }
        }]
      },
      activePresetId: { single: "test-single" }
    };
    fs.writeFileSync(configPath, JSON.stringify(testConfig, null, 2), "utf-8");
    clearModelConfigCache();

    const savedPath = saveModelPreset("my-cool-preset", "A custom testing preset");
    expect(savedPath).toBe(customPresetsPath);
    expect(fs.existsSync(customPresetsPath)).toBe(true);

    const presets = getModelPresets();
    const myPreset = presets.find(p => p.name === "my-cool-preset");
    expect(myPreset).toBeDefined();
    expect(myPreset?.description).toBe("A custom testing preset");
    expect(myPreset?.models.MODEL_SINGLE_SUPERAGENT).toContain("gpt-4-test-super");
    expect(myPreset?.models.MODEL_SINGLE_SUBAGENT).toContain("gpt-4-test-sub");
  });

  it("should apply a model preset to JSON config", () => {
    // Write test config with providers
    const testConfig = {
      settings: { concurrencyLimit: 0, rateLimitRpm: 60, rateLimitCapacity: 60 },
      providers: [
        { id: "openai", name: "OpenAI", provider: "openai", apiKey: "sk-test", baseUrl: "" }
      ],
      presets: {
        single: [{
          id: "test-single",
          name: "Test Single",
          description: "Test",
          models: {
            superagent: { providerProfileId: "openai", model: "gpt-4o" },
            subagentDefault: { providerProfileId: "openai", model: "gpt-4o" },
            subagentDetails: {}
          }
        }]
      },
      activePresetId: { single: "test-single" }
    };
    fs.writeFileSync(configPath, JSON.stringify(testConfig, null, 2), "utf-8");
    clearModelConfigCache();

    saveModelPreset("openai-full", "OpenAI stack", {
      MODEL_SINGLE_SUPERAGENT: "openai:gpt-4o",
      MODEL_SINGLE_SUBAGENT: "openai:gpt-4o-mini",
    });
    applyModelPreset("openai-full");

    // Verify preset was saved
    const presets = getModelPresets();
    const appliedPreset = presets.find(p => p.name === "openai-full");
    expect(appliedPreset).toBeDefined();
    expect(appliedPreset?.models.MODEL_SINGLE_SUPERAGENT).toBe("openai:gpt-4o");
    expect(appliedPreset?.models.MODEL_SINGLE_SUBAGENT).toBe("openai:gpt-4o-mini");
    expect(getActivePresetId("single")).toBe("openai-full");
  });

  it("should apply a model preset in-memory by default and to disk only when persist is true", () => {
    const testConfig = {
      settings: { concurrencyLimit: 0, rateLimitRpm: 60, rateLimitCapacity: 60 },
      providers: [
        { id: "openai", name: "OpenAI", provider: "openai", apiKey: "sk-test", baseUrl: "" }
      ],
      presets: {
        single: [{
          id: "test-single",
          name: "Test Single",
          description: "Test",
          models: {
            superagent: { providerProfileId: "openai", model: "gpt-4o" },
            subagentDefault: { providerProfileId: "openai", model: "gpt-4o" },
            subagentDetails: {}
          }
        }]
      },
      activePresetId: { single: "test-single" }
    };
    fs.writeFileSync(configPath, JSON.stringify(testConfig, null, 2), "utf-8");
    clearModelConfigCache();

    saveModelPreset("openai-session", "OpenAI session stack", {
      MODEL_SINGLE_SUPERAGENT: "openai:gpt-4-session",
      MODEL_SINGLE_SUBAGENT: "openai:gpt-4o-mini",
    });

    // 1. Apply without persisting (persist = false)
    applyModelPreset("openai-session", "single", false);

    // Verify it is active in session memory
    expect(getActivePresetId("single")).toBe("openai-session");
    expect(getActivePreset<any>("single")?.models.superagent.model).toBe("gpt-4-session");

    // But verify it is NOT written to activePresetId on disk
    const diskConfig = JSON.parse(fs.readFileSync(configPath, "utf-8"));
    expect(diskConfig.activePresetId.single).toBe("test-single");

    // 2. Apply with persisting (persist = true)
    applyModelPreset("openai-session", "single", true);

    // Verify it is now updated on disk
    const updatedDiskConfig = JSON.parse(fs.readFileSync(configPath, "utf-8"));
    expect(updatedDiskConfig.activePresetId.single).toBe("openai-session");
  });

  it("should not leak cross-provider preset to disk when persist is false", () => {
    const testConfig = {
      settings: { concurrencyLimit: 0, rateLimitRpm: 60, rateLimitCapacity: 60 },
      providers: [
        { id: "openai", name: "OpenAI", provider: "openai", apiKey: "sk-test", baseUrl: "" },
        { id: "anthropic", name: "Anthropic", provider: "anthropic", apiKey: "sk-ant-test", baseUrl: "" }
      ],
      presets: {
        single: [{
          id: "test-single",
          name: "Test Single",
          description: "Test",
          models: {
            superagent: { providerProfileId: "openai", model: "gpt-4o" },
            subagentDefault: { providerProfileId: "openai", model: "gpt-4o-mini" },
            subagentDetails: {}
          }
        }]
      },
      activePresetId: { single: "test-single" }
    };
    fs.writeFileSync(configPath, JSON.stringify(testConfig, null, 2), "utf-8");
    clearModelConfigCache();
    clearSessionActivePreset();

    saveModelPreset("openai-preset", "OpenAI stack", {
      MODEL_SINGLE_SUPERAGENT: "openai:gpt-4o",
      MODEL_SINGLE_SUBAGENT: "openai:gpt-4o-mini",
    });
    saveModelPreset("anthropic-preset", "Anthropic stack", {
      MODEL_SINGLE_SUPERAGENT: "anthropic:claude-sonnet-4",
      MODEL_SINGLE_SUBAGENT: "anthropic:claude-haiku-4",
    });

    // Session-only apply of the other-provider preset
    applyModelPreset("anthropic-preset", "single", false);

    // (a) Session reflects the new preset, including per-tier providerProfileId
    expect(getActivePresetId("single")).toBe("anthropic-preset");
    const sessionPreset = getActivePreset<any>("single");
    expect(sessionPreset.models.superagent.providerProfileId).toBe("anthropic");
    expect(sessionPreset.models.superagent.model).toBe("claude-sonnet-4");
    expect(sessionPreset.models.subagentDefault.providerProfileId).toBe("anthropic");

    // (b) Disk is unchanged: still old active preset with old providerProfileId
    const diskAfterSessionApply = JSON.parse(fs.readFileSync(configPath, "utf-8"));
    expect(diskAfterSessionApply.activePresetId.single).toBe("test-single");
    const diskActivePreset = diskAfterSessionApply.presets.single.find((p: any) => p.id === diskAfterSessionApply.activePresetId.single);
    expect(diskActivePreset.models.superagent.providerProfileId).toBe("openai");
    expect(diskActivePreset.models.superagent.model).toBe("gpt-4o");

    // (c) Fresh reload (simulating another terminal) still sees the old disk preset
    clearSessionActivePreset();
    clearModelConfigCache();
    expect(getActivePresetId("single")).toBe("test-single");
    expect(getActivePreset<any>("single")?.models.superagent.providerProfileId).toBe("openai");

    // persist=true DOES update disk (explicit save path preserved)
    applyModelPreset("anthropic-preset", "single", true);
    const diskAfterPersist = JSON.parse(fs.readFileSync(configPath, "utf-8"));
    expect(diskAfterPersist.activePresetId.single).toBe("anthropic-preset");
    const persistedActivePreset = diskAfterPersist.presets.single.find((p: any) => p.id === diskAfterPersist.activePresetId.single);
    expect(persistedActivePreset.models.superagent.providerProfileId).toBe("anthropic");
    expect(persistedActivePreset.models.superagent.model).toBe("claude-sonnet-4");
  });

  it("should bump the session preset revision on every session apply so the footer can refresh", () => {
    const testConfig = {
      settings: { concurrencyLimit: 0, rateLimitRpm: 60, rateLimitCapacity: 60 },
      providers: [],
      presets: {
        single: [{
          id: "test-single",
          name: "Test Single",
          models: {
            superagent: { providerProfileId: "openai", model: "gpt-4o" },
            subagentDefault: { providerProfileId: "openai", model: "gpt-4o-mini" },
            subagentDetails: {}
          }
        }]
      },
      activePresetId: { single: "test-single" }
    };
    fs.writeFileSync(configPath, JSON.stringify(testConfig, null, 2), "utf-8");
    clearModelConfigCache();
    clearSessionActivePreset();

    // Two presets that share the SAME master model: switching between them does not
    // change activeModel, so the footer needs an independent change signal.
    saveModelPreset("rev-a", "Rev A", {
      MODEL_SINGLE_SUPERAGENT: "openai:gpt-4o",
      MODEL_SINGLE_SUBAGENT: "openai:gpt-4o-mini",
    });
    saveModelPreset("rev-b", "Rev B", {
      MODEL_SINGLE_SUPERAGENT: "openai:gpt-4o",
      MODEL_SINGLE_SUBAGENT: "openai:gpt-4o-mini",
    });

    const before = getSessionPresetRevision();
    applyModelPreset("rev-b", "single", false);
    const afterFirst = getSessionPresetRevision();
    expect(afterFirst).toBeGreaterThan(before);
    // saveModelPreset normalizes preset names to lowercase.
    expect(getActivePreset<any>("single")?.name).toBe("rev-b");

    applyModelPreset("rev-a", "single", false);
    expect(getSessionPresetRevision()).toBeGreaterThan(afterFirst);
    expect(getActivePreset<any>("single")?.name).toBe("rev-a");

    // Session-only applies must never rewrite the shared on-disk active preset.
    const disk = JSON.parse(fs.readFileSync(configPath, "utf-8"));
    expect(disk.activePresetId.single).toBe("test-single");
  });

  it("should not write cross-provider switchActiveProvider to disk when persist is false", () => {
    const testConfig = {
      settings: { concurrencyLimit: 0, rateLimitRpm: 60, rateLimitCapacity: 60 },
      providers: [
        { id: "openai", name: "OpenAI", provider: "openai", apiKey: "sk-test", baseUrl: "" },
        { id: "anthropic", name: "Anthropic", provider: "anthropic", apiKey: "sk-ant-test", baseUrl: "" }
      ],
      presets: {
        single: [{
          id: "test-single",
          name: "Test Single",
          description: "Test",
          models: {
            superagent: { providerProfileId: "openai", model: "gpt-4o" },
            subagentDefault: { providerProfileId: "openai", model: "gpt-4o-mini" },
            subagentDetails: {}
          }
        }]
      },
      activePresetId: { single: "test-single" }
    };
    fs.writeFileSync(configPath, JSON.stringify(testConfig, null, 2), "utf-8");
    clearModelConfigCache();
    clearSessionActivePreset();

    saveModelPreset("openai-preset", "OpenAI stack", {
      MODEL_SINGLE_SUPERAGENT: "openai:gpt-4o",
      MODEL_SINGLE_SUBAGENT: "openai:gpt-4o-mini",
    });
    applyModelPreset("openai-preset", "single", false);

    const rawBefore = fs.readFileSync(configPath, "utf-8");

    expect(switchActiveProvider("anthropic", { persist: false })).toBe(true);

    // Disk raw + parsed unchanged (cross-provider leak regression)
    const rawAfter = fs.readFileSync(configPath, "utf-8");
    expect(rawAfter).toBe(rawBefore);
    expect(JSON.parse(rawAfter)).toEqual(JSON.parse(rawBefore));

    // Session reflects new provider; models untouched
    const sessionPreset = getActivePreset<any>("single");
    expect(sessionPreset.models.superagent.providerProfileId).toBe("anthropic");
    expect(sessionPreset.models.superagent.model).toBe("gpt-4o");
    expect(sessionPreset.models.subagentDefault.providerProfileId).toBe("anthropic");
    expect(sessionPreset.models.subagentDefault.model).toBe("gpt-4o-mini");
  });

  it("should not write cross-provider setTierModel to disk when persist is false", () => {
    const testConfig = {
      settings: { concurrencyLimit: 0, rateLimitRpm: 60, rateLimitCapacity: 60 },
      providers: [
        { id: "openai", name: "OpenAI", provider: "openai", apiKey: "sk-test", baseUrl: "" },
        { id: "anthropic", name: "Anthropic", provider: "anthropic", apiKey: "sk-ant-test", baseUrl: "" }
      ],
      presets: {
        single: [{
          id: "test-single",
          name: "Test Single",
          description: "Test",
          models: {
            superagent: { providerProfileId: "openai", model: "gpt-4o" },
            subagentDefault: { providerProfileId: "openai", model: "gpt-4o-mini" },
            subagentDetails: {}
          }
        }]
      },
      activePresetId: { single: "test-single" }
    };
    fs.writeFileSync(configPath, JSON.stringify(testConfig, null, 2), "utf-8");
    clearModelConfigCache();
    clearSessionActivePreset();

    saveModelPreset("openai-preset", "OpenAI stack", {
      MODEL_SINGLE_SUPERAGENT: "openai:gpt-4o",
      MODEL_SINGLE_SUBAGENT: "openai:gpt-4o-mini",
    });
    applyModelPreset("openai-preset", "single", false);

    const rawBefore = fs.readFileSync(configPath, "utf-8");

    setTierModel("single", "superagent", "claude-sonnet-4", "anthropic", undefined, { persist: false });

    // Disk raw + parsed unchanged (cross-provider leak regression)
    const rawAfter = fs.readFileSync(configPath, "utf-8");
    expect(rawAfter).toBe(rawBefore);
    expect(JSON.parse(rawAfter)).toEqual(JSON.parse(rawBefore));

    // Session reflects new model + provider for the targeted tier only
    const sessionPreset = getActivePreset<any>("single");
    expect(sessionPreset.models.superagent.providerProfileId).toBe("anthropic");
    expect(sessionPreset.models.superagent.model).toBe("claude-sonnet-4");
    expect(sessionPreset.models.subagentDefault.providerProfileId).toBe("openai");
    expect(sessionPreset.models.subagentDefault.model).toBe("gpt-4o-mini");
  });

  it("should not write cross-provider setAllTierModels to disk when persist is false", () => {
    const testConfig = {
      settings: { concurrencyLimit: 0, rateLimitRpm: 60, rateLimitCapacity: 60 },
      providers: [
        { id: "openai", name: "OpenAI", provider: "openai", apiKey: "sk-test", baseUrl: "" },
        { id: "anthropic", name: "Anthropic", provider: "anthropic", apiKey: "sk-ant-test", baseUrl: "" }
      ],
      presets: {
        single: [{
          id: "test-single",
          name: "Test Single",
          description: "Test",
          models: {
            superagent: { providerProfileId: "openai", model: "gpt-4o" },
            subagentDefault: { providerProfileId: "openai", model: "gpt-4o-mini" },
            subagentDetails: {}
          }
        }]
      },
      activePresetId: { single: "test-single" }
    };
    fs.writeFileSync(configPath, JSON.stringify(testConfig, null, 2), "utf-8");
    clearModelConfigCache();
    clearSessionActivePreset();

    saveModelPreset("openai-preset", "OpenAI stack", {
      MODEL_SINGLE_SUPERAGENT: "openai:gpt-4o",
      MODEL_SINGLE_SUBAGENT: "openai:gpt-4o-mini",
    });
    applyModelPreset("openai-preset", "single", false);

    const rawBefore = fs.readFileSync(configPath, "utf-8");

    setAllTierModels("single", "claude-sonnet-4", "anthropic", undefined, { persist: false });

    // Disk raw + parsed unchanged (cross-provider leak regression)
    const rawAfter = fs.readFileSync(configPath, "utf-8");
    expect(rawAfter).toBe(rawBefore);
    expect(JSON.parse(rawAfter)).toEqual(JSON.parse(rawBefore));

    // Session reflects new model + provider on all tiers
    const sessionPreset = getActivePreset<any>("single");
    expect(sessionPreset.models.superagent.providerProfileId).toBe("anthropic");
    expect(sessionPreset.models.superagent.model).toBe("claude-sonnet-4");
    expect(sessionPreset.models.subagentDefault.providerProfileId).toBe("anthropic");
    expect(sessionPreset.models.subagentDefault.model).toBe("claude-sonnet-4");
  });

  it("should write cross-provider setTierModel to disk by default (persist detection sanity)", () => {
    const testConfig = {
      settings: { concurrencyLimit: 0, rateLimitRpm: 60, rateLimitCapacity: 60 },
      providers: [
        { id: "openai", name: "OpenAI", provider: "openai", apiKey: "sk-test", baseUrl: "" },
        { id: "anthropic", name: "Anthropic", provider: "anthropic", apiKey: "sk-ant-test", baseUrl: "" }
      ],
      presets: {
        single: [{
          id: "test-single",
          name: "Test Single",
          description: "Test",
          models: {
            superagent: { providerProfileId: "openai", model: "gpt-4o" },
            subagentDefault: { providerProfileId: "openai", model: "gpt-4o-mini" },
            subagentDetails: {}
          }
        }]
      },
      activePresetId: { single: "test-single" }
    };
    fs.writeFileSync(configPath, JSON.stringify(testConfig, null, 2), "utf-8");
    clearModelConfigCache();
    clearSessionActivePreset();

    saveModelPreset("openai-preset", "OpenAI stack", {
      MODEL_SINGLE_SUPERAGENT: "openai:gpt-4o",
      MODEL_SINGLE_SUBAGENT: "openai:gpt-4o-mini",
    });
    applyModelPreset("openai-preset", "single", false);

    const rawBefore = fs.readFileSync(configPath, "utf-8");

    // No options => default persist: disk MUST change (proves detection works)
    setTierModel("single", "superagent", "claude-sonnet-4", "anthropic");

    const rawAfter = fs.readFileSync(configPath, "utf-8");
    expect(rawAfter).not.toBe(rawBefore);
    const diskConfig = JSON.parse(rawAfter);
    const diskActivePreset = diskConfig.presets.single.find((p: any) => p.id === diskConfig.activePresetId.single);
    expect(diskActivePreset.models.superagent.providerProfileId).toBe("anthropic");
    expect(diskActivePreset.models.superagent.model).toBe("claude-sonnet-4");

    // Session also reflects the change
    const sessionPreset = getActivePreset<any>("single");
    expect(sessionPreset.models.superagent.providerProfileId).toBe("anthropic");
    expect(sessionPreset.models.superagent.model).toBe("claude-sonnet-4");
  });

  it("should execute slash commands for listing, saving and loading presets", () => {
    // Tulis config tiruan dengan provider 'openai' dan active preset
    const testConfig = {
      settings: { concurrencyLimit: 0, rateLimitRpm: 60, rateLimitCapacity: 60 },
      providers: [
        { id: "openai", name: "OpenAI", provider: "openai", apiKey: "sk-test", baseUrl: "" }
      ],
      presets: {
        multi: [{
          id: "test-multi",
          name: "Test Multi",
          description: "Test",
          models: {
            master: { providerProfileId: "openai", model: "test-slash-model" },
            superagent: { providerProfileId: "openai", model: "gpt-4o" },
            subagentDefault: { providerProfileId: "openai", model: "gpt-4o" },
            subagentDetails: {}
          }
        }],
        single: [{
          id: "test-single",
          name: "Test Single",
          description: "Test single preset",
          models: {
            superagent: { providerProfileId: "openai", model: "test-slash-model" },
            subagentDefault: { providerProfileId: "openai", model: "gpt-4o" },
            subagentDetails: {}
          }
        }]
      },
      activePresetId: { multi: "test-multi", single: "test-single" }
    };
    fs.writeFileSync(configPath, JSON.stringify(testConfig, null, 2), "utf-8");
    clearModelConfigCache();

    const addedLines: any[] = [];
    let currentLimit = 0;
    let activeModel = "";

    const mockCtx = {
      addLine: (line: any) => {
        addedLines.push(line);
      },
      exit: () => {},
      agent: null,
      setContextLimit: (limit: number) => {
        currentLimit = limit;
      },
      setActiveModel: (model: string) => {
        activeModel = model;
      }
    };

    // 1. List presets
    handleSlashCommand("/model preset list", mockCtx);
    expect(addedLines.length).toBe(1);
    expect(addedLines[0].content).toContain("Available Model Presets");

    // 2. Save custom preset (now also auto-applies)
    process.env.MODEL = "openai:test-slash-model";
    process.env.MODEL_MULTI_MASTER = "openai:test-slash-model";
    handleSlashCommand("/model preset save test-slash A preset from slash command", mockCtx);
    expect(addedLines.length).toBe(2);
    expect(addedLines[1].content).toContain('saved & applied successfully');

    // 3. Load/apply custom preset
    handleSlashCommand("/model preset test-slash", mockCtx);
    expect(addedLines.length).toBe(3);
    expect(addedLines[2].content).toContain('Model preset "test-slash" applied successfully');
    expect(process.env.MODEL).toBe("openai:test-slash-model");
  });

  it("should update a custom model preset", () => {
    saveModelPreset("my-update-preset", "Original description", { MODEL: "openai:gpt-4-test", MODEL_MULTI_MASTER: "openai:gpt-4-test" });

    const path = updateModelPreset("my-update-preset", "Updated description", { MODEL: "openai:gpt-4-updated" });
    expect(fs.existsSync(path)).toBe(true);

    const presets = getModelPresets();
    const myPreset = presets.find(p => p.name === "my-update-preset");
    expect(myPreset).toBeDefined();
    expect(myPreset?.description).toBe("Updated description");
    expect(myPreset?.models.MODEL).toBe("openai:gpt-4-updated");
  });

  it("should delete a custom model preset", () => {
    saveModelPreset("my-delete-preset", "Delete me", { MODEL: "openai:gpt-4-test", MODEL_MULTI_MASTER: "openai:gpt-4-test" });

    const presetsBefore = getModelPresets();
    expect(presetsBefore.some(p => p.name === "my-delete-preset")).toBe(true);

    const path = deleteModelPreset("my-delete-preset");
    expect(fs.existsSync(path)).toBe(true);

    const presetsAfter = getModelPresets();
    expect(presetsAfter.some(p => p.name === "my-delete-preset")).toBe(false);
  });

  it("should save a custom model preset with explicit models argument", () => {
    const customModels = {
      MODEL: "openai:gpt-4-explicit",
      MODEL_MULTI_MASTER: "openai:gpt-4-explicit-master",
    };
    saveModelPreset("explicit-preset", "Explicit description", customModels);
    
    const presets = getModelPresets();
    const myPreset = presets.find(p => p.name === "explicit-preset");
    expect(myPreset).toBeDefined();
    expect(myPreset?.description).toBe("Explicit description");
    expect(myPreset?.models.MODEL).toBe("openai:gpt-4-explicit");
    expect(myPreset?.models.MODEL_MULTI_MASTER).toBe("openai:gpt-4-explicit-master");
  });

  it("should retrieve custom provider profile credentials from model-config.json when resolving model instance", async () => {
    const { loadModelConfig, saveModelConfig } = await import("../src/core/config/jsonConfig.js");
    const { getModelInstanceForString } = await import("../src/core/config/models.js");
    const originalConfig = loadModelConfig();

    const testConfig = {
      ...originalConfig,
      providers: [
        ...originalConfig.providers,
        {
          id: "uuuu",
          name: "uuuu",
          provider: "openrouter",
          apiKey: "test-api-key-value-from-json",
          baseUrl: "https://openrouter.ai/api/v1",
        }
      ]
    };

    saveModelConfig(testConfig);

    // Call getModelInstanceForString with a model that uses the "uuuu" prefix
    // In a test environment, vitest mock/CI might run check. So we set process.env.VITEST to override checking or use SUPERAGENT_FORCE_VAL_CHECK
    // Let's call getModelInstanceForString directly and mock createOpenAI/createAnthropic if needed, or check if it throws/returns.
    // Actually, getModelInstanceForString parses/creates a provider client. If we pass "uuuu:google/gemini-2.5-flash", it will create the OpenAI/OpenRouter client.
    // Let's spy on or verify it configures the right key. Since createOpenAI is imported, we can just verify that it doesn't throw "API key is missing".
    // Wait, the API key verification checks if apiKey is missing or "dummy". If it finds "test-api-key-value-from-json", it will proceed to createOpenAI.
    // Let's call it and verify it doesn't throw API key missing. (It might throw a fetch/network error or succeed, but not throw API key missing).
    
    let error: any = null;
    try {
      getModelInstanceForString("uuuu:google/gemini-2.5-flash");
    } catch (e: any) {
      error = e;
    }

    // It should NOT throw "API key is missing or not configured."
    if (error) {
      expect(error.message).not.toContain("API key is missing or not configured");
    }

    // Clean up
    saveModelConfig(originalConfig);
  });

  it("should correctly update active preset even if getActivePreset was previously cached", () => {
    const testConfig = {
      settings: { concurrencyLimit: 0, rateLimitRpm: 60, rateLimitCapacity: 60 },
      providers: [
        { id: "openai", name: "OpenAI", provider: "openai", apiKey: "sk-test", baseUrl: "" }
      ],
      presets: {
        single: [{
          id: "test-single",
          name: "Test Single",
          description: "Test",
          models: {
            superagent: { providerProfileId: "openai", model: "gpt-4o" },
            subagentDefault: { providerProfileId: "openai", model: "gpt-4o" },
            subagentDetails: {}
          }
        }]
      },
      activePresetId: { single: "test-single" }
    };
    fs.writeFileSync(configPath, JSON.stringify(testConfig, null, 2), "utf-8");
    clearModelConfigCache();

    // 1. Simulate startup by calling getActivePreset (populates cache)
    const initialPreset = getActivePreset<any>("single");
    expect(initialPreset.id).toBe("test-single");

    // 2. Save and apply a new preset with persist = true
    saveModelPreset("new-preset-on-disk", "New preset on disk", {
      MODEL_SINGLE_SUPERAGENT: "openai:gpt-4o-new",
      MODEL_SINGLE_SUBAGENT: "openai:gpt-4o-mini-new",
    });
    applyModelPreset("new-preset-on-disk", "single", true);

    // 3. Verify getActivePresetId and getActivePreset return the new preset
    expect(getActivePresetId("single")).toBe("new-preset-on-disk");
    const activePreset = getActivePreset<any>("single");
    expect(activePreset.id).toBe("new-preset-on-disk");
    expect(activePreset.models.superagent.model).toBe("gpt-4o-new");
  });

  it("should isolate active preset per agent when per-agent presets are enabled", async () => {
    const { agentLocalStorage } = await import("../src/core/agentLocalStorage.js");
    const { enablePerAgentPresets, setActivePreset } = await import("../src/core/config/jsonConfig.js");
    enablePerAgentPresets();
    const presetA: any = { id: "agent-a-iso", name: "Agent A", description: "", models: { superagent: { providerProfileId: "openai", model: "gpt-4o" } } };
    const presetB: any = { id: "agent-b-iso", name: "Agent B", description: "", models: { superagent: { providerProfileId: "openai", model: "gpt-4o-mini" } } };
    const agentA: any = {};
    const agentB: any = {};
    agentLocalStorage.run(agentA, () => setActivePreset("single", presetA));
    agentLocalStorage.run(agentB, () => setActivePreset("single", presetB));
    const idA = agentLocalStorage.run(agentA, () => getActivePresetId("single"));
    const idB = agentLocalStorage.run(agentB, () => getActivePresetId("single"));
    expect(idA).toBe("agent-a-iso");
    expect(idB).toBe("agent-b-iso");
    expect(idA).not.toBe(idB);
    const outsideId = getActivePresetId("single");
    expect(outsideId).not.toBe("agent-a-iso");
    expect(outsideId).not.toBe("agent-b-iso");
  });

  it("persists the remember LLM consolidation switch into the preset and JSON config", () => {
    const testConfig = {
      settings: { concurrencyLimit: 0, rateLimitRpm: 60, rateLimitCapacity: 60 },
      providers: [
        { id: "openai", name: "OpenAI", provider: "openai", apiKey: "sk-test", baseUrl: "" }
      ],
      presets: {
        single: [{
          id: "test-single",
          name: "Test Single",
          description: "Test",
          models: {
            superagent: { providerProfileId: "openai", model: "gpt-4o" },
            subagentDefault: { providerProfileId: "openai", model: "gpt-4o" },
            subagentDetails: {}
          }
        }]
      },
      activePresetId: { single: "test-single" }
    };
    fs.writeFileSync(configPath, JSON.stringify(testConfig, null, 2), "utf-8");
    clearModelConfigCache();
    clearSessionActivePreset();

    saveModelPreset(
      "extractive-preset",
      "Extractive consolidation preset",
      {
        MODEL_SINGLE_SUPERAGENT: "openai:gpt-4o",
        MODEL_SINGLE_SUBAGENT: "openai:gpt-4o",
      },
      "single",
      false,
    );
    applyModelPreset("extractive-preset", "single", true);

    const stored = getModelPresets().find(p => p.name === "extractive-preset");
    expect(stored?.rememberLLMConsolidation).toBe(false);
    const active = getActivePreset<any>("single");
    expect(active.id).toBe("extractive-preset");
    expect(active.rememberLLMConsolidation).toBe(false);

    // Re-saving without an explicit flag keeps the stored choice.
    saveModelPreset("extractive-preset", "Updated description", {
      MODEL_SINGLE_SUPERAGENT: "openai:gpt-4o",
    });
    expect(getModelPresets().find(p => p.name === "extractive-preset")?.rememberLLMConsolidation).toBe(false);

    saveModelPreset(
      "extractive-preset",
      "LLM preset",
      { MODEL_SINGLE_SUPERAGENT: "openai:gpt-4o" },
      "single",
      true,
    );
    expect(getModelPresets().find(p => p.name === "extractive-preset")?.rememberLLMConsolidation).toBe(true);

    // A brand-new preset that copies the active model config inherits the flag.
    saveModelPreset("copied-from-active", "Copied from active preset");
    expect(getModelPresets().find(p => p.name === "copied-from-active")?.rememberLLMConsolidation).toBe(true);

    saveModelPreset(
      "extractive-active",
      "Extractive active preset",
      { MODEL_SINGLE_SUPERAGENT: "openai:gpt-4o" },
      "single",
      false,
    );
    applyModelPreset("extractive-active", "single", true);
    saveModelPreset("copied-from-extractive", "Copied from extractive preset");
    expect(getModelPresets().find(p => p.name === "copied-from-extractive")?.rememberLLMConsolidation).toBe(false);
  });

  it("persists, preserves, inherits, and clears rememberLLMConsolidationModel", async () => {
    const { getActivePreset } = await import("../src/core/config/jsonConfig.js");

    saveModelPreset(
      "dedicated-consol",
      "Dedicated consolidation model preset",
      { MODEL_SINGLE_SUPERAGENT: "openai@gpt-4o" },
      "single",
      true,
      "mini@gpt-4o-mini",
    );
    applyModelPreset("dedicated-consol", "single", true);

    expect(getModelPresets().find(p => p.name === "dedicated-consol")?.rememberLLMConsolidationModel).toBe("mini@gpt-4o-mini");
    const active = getActivePreset<any>("single");
    expect(active.rememberLLMConsolidationModel).toEqual({
      providerProfileId: "mini",
      model: "gpt-4o-mini",
    });

    // Re-saving without specifying the override keeps it.
    saveModelPreset("dedicated-consol", "Updated desc", { MODEL_SINGLE_SUPERAGENT: "openai@gpt-4o" });
    expect(getModelPresets().find(p => p.name === "dedicated-consol")?.rememberLLMConsolidationModel).toBe("mini@gpt-4o-mini");

    // Copying from the active preset inherits the override.
    saveModelPreset("copied-dedicated", "Copied");
    expect(getModelPresets().find(p => p.name === "copied-dedicated")?.rememberLLMConsolidationModel).toBe("mini@gpt-4o-mini");

    // Passing empty string clears it back to active Superagent model.
    saveModelPreset(
      "dedicated-consol",
      "Cleared override",
      { MODEL_SINGLE_SUPERAGENT: "openai@gpt-4o" },
      "single",
      true,
      "",
    );
    applyModelPreset("dedicated-consol", "single", true);
    expect(getModelPresets().find(p => p.name === "dedicated-consol")?.rememberLLMConsolidationModel).toBeUndefined();
    expect(getActivePreset<any>("single").rememberLLMConsolidationModel).toBeUndefined();
  });
});
