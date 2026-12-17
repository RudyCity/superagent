import "./mocks/optionalEsmSpies.js";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "fs";
import path from "path";
import os from "os";

// Mock os.homedir() di paling atas untuk isolasi penuh
const tempHome = path.join(process.cwd(), "tests", "temp-home-slash-commands");
vi.spyOn(os, "homedir").mockReturnValue(tempHome);

import { handleSlashCommand, type ChatLine } from "../src/core/slash-commands.js";
import { Agent } from "../src/core/agent.js";
import * as configModule from "../src/core/config.js";
import { getDashboardSuggestions } from "../src/utils/dashboardSuggestions.js";
import { getModelConfigPath, ensureGlobalConfigDir } from "../src/core/config/paths.js";
import { clearModelConfigCache, getActivePreset, getSettings } from "../src/core/config/jsonConfig.js";
import { DEFAULT_CONFIG } from "../src/core/config/defaultConfig.js";
import * as execaModule from "execa";
import { execa } from "execa";

const configPath = getModelConfigPath();



let execaSpy: any;

beforeEach(() => {
  vi.restoreAllMocks();
  // Re-establish homedir mock after restoreAllMocks() clears it.
  // Without this, tests that run after the first one read the real ~/.superagent-r config.
  vi.spyOn(os, "homedir").mockReturnValue(tempHome);
  execaSpy = vi.spyOn(execaModule, "execa").mockResolvedValue({ stdout: "" } as any);

  // Bersihkan folder temp
  if (fs.existsSync(tempHome)) {
    fs.rmSync(tempHome, { recursive: true, force: true });
  }
  ensureGlobalConfigDir();
  clearModelConfigCache();

  // Spy on config methods
  vi.spyOn(configModule, "getInstalledSkills" as any).mockReturnValue([
    { name: "Test Skill", description: "A test skill description", path: "/path/to/test-skill/SKILL.md" }
  ]);
});

afterEach(() => {
  // Bersihkan folder temp
  if (fs.existsSync(tempHome)) {
    fs.rmSync(tempHome, { recursive: true, force: true });
  }
  clearModelConfigCache();
});

describe("Slash Command: /model", () => {
  let originalEnv: NodeJS.ProcessEnv;
  let addedLines: ChatLine[] = [];
  let currentContextLimit = 0;

  let activeWizard: any = null;
  let wizardOptions: string[] = [];
  let wizardSelectedIndex = 0;

  const mockCtx = {
    addLine: (line: ChatLine) => {
      addedLines.push(line);
    },
    exit: () => {},
    agent: null as Agent | null,
    setContextLimit: (limit: number) => {
      currentContextLimit = limit;
    },
    setActiveWizard: (w: any) => {
      activeWizard = w;
    },
    setWizardOptions: (opts: string[]) => {
      wizardOptions = opts;
    },
    setWizardSelectedIndex: (idx: number) => {
      wizardSelectedIndex = idx;
    },
  };

  beforeEach(() => {
    originalEnv = { ...process.env };
    addedLines = [];
    currentContextLimit = 0;
    activeWizard = null;
    wizardOptions = [];
    wizardSelectedIndex = 0;
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it("should show current configurations when run without arguments", () => {
    mockCtx.agent = {} as any;

    // Write test config with models
    const testConfig = {
      settings: { concurrencyLimit: 0, rateLimitRpm: 60, rateLimitCapacity: 60 },
      providers: [
        { id: "openai", name: "OpenAI", provider: "openai", apiKey: "sk-test", baseUrl: "" },
        { id: "anthropic", name: "Anthropic", provider: "anthropic", apiKey: "sk-ant-test", baseUrl: "" },
        { id: "custom", name: "Custom", provider: "custom", apiKey: "custom-key", baseUrl: "http://localhost:8080/v1" }
      ],
      presets: {
        single: [{
          id: "test-single",
          name: "Test Single",
          description: "Test",
          models: {
            superagent: { providerProfileId: "openai", model: "gpt-4o-mini" },
            subagentDefault: { providerProfileId: "custom", model: "local-llama" },
            subagentDetails: {
              researcher: { providerProfileId: "openai", model: "gpt-researcher" }
            }
          }
        }]
      },
      activePresetId: { single: "test-single" }
    };
    fs.writeFileSync(configPath, JSON.stringify(testConfig, null, 2), "utf-8");
    clearModelConfigCache();

    handleSlashCommand("/model", mockCtx);

    expect(addedLines.length).toBe(1);
    const content = addedLines[0].content;
    expect(content).toContain("Current Models:");
    expect(content).toContain("Single Agent: openai@gpt-4o-mini");
    expect(content).toContain("Subagent Default: custom@local-llama");
    expect(content).toContain('Subagent "researcher": openai@gpt-researcher');

    expect(activeWizard).toEqual({
      type: "model",
      step: 1,
      data: {},
    });
    expect(wizardOptions).toContain("1. Load/Apply Model Preset [Single-Agent]");
    expect(wizardOptions).toContain("2. List Model Presets [Single-Agent]");
    expect(wizardOptions).toContain("3. Create Model Preset [Single-Agent]");
    expect(wizardOptions).toContain("4. Edit Model Preset [Single-Agent]");
    expect(wizardOptions).toContain("5. Delete Model Preset [Single-Agent]");
    expect(wizardOptions).toContain("< Back");
  });

  it("should update model config when no tier prefix is supplied in single-agent mode", () => {
    mockCtx.agent = {} as any;

    // Write test config
    const testConfig = {
      settings: { concurrencyLimit: 0, rateLimitRpm: 60, rateLimitCapacity: 60 },
      providers: [
        { id: "anthropic", name: "Anthropic", provider: "anthropic", apiKey: "sk-ant-test", baseUrl: "" }
      ],
      presets: {
        multi: [],
        single: [{
          id: "test-single",
          name: "Test Single",
          description: "Test",
          models: {
            superagent: { providerProfileId: "anthropic", model: "claude-3-5-sonnet" },
            subagentDefault: { providerProfileId: "anthropic", model: "claude-3-5-sonnet" },
            subagentDetails: {}
          }
        }]
      },
      activePresetId: { multi: "", single: "test-single" }
    };
    fs.writeFileSync(configPath, JSON.stringify(testConfig, null, 2), "utf-8");
    clearModelConfigCache();

    handleSlashCommand("/model anthropic:claude-3-5-haiku", mockCtx);

    expect(addedLines.length).toBe(1);
    expect(addedLines[0].content).toContain("Single Agent Model changed to: anthropic:claude-3-5-haiku");
  });

  it("resolves a legacy master/depth0/dept0 tier prefix to the single-agent model", () => {
    mockCtx.agent = {} as any;

    // Write test config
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
            subagentDefault: { providerProfileId: "openai", model: "gpt-4o" },
            subagentDetails: {}
          }
        }]
      },
      activePresetId: { single: "test-single" }
    };
    fs.writeFileSync(configPath, JSON.stringify(testConfig, null, 2), "utf-8");
    clearModelConfigCache();

    handleSlashCommand("/model master openai:gpt-4", mockCtx);
    expect(addedLines[0].content).toContain("Single Agent Model changed to: openai:gpt-4");

    // Reset for next command
    addedLines = [];
    fs.writeFileSync(configPath, JSON.stringify(testConfig, null, 2), "utf-8");
    clearModelConfigCache();

    handleSlashCommand("/model dept0 anthropic:claude-3", mockCtx);
    expect(addedLines[0].content).toContain("Single Agent Model changed to: anthropic:claude-3");
  });

  it("resolves a legacy superagent tier prefix to the single-agent model", () => {
    mockCtx.agent = {} as any;

    // Write test config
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

    handleSlashCommand("/model superagent openai:gpt-4", mockCtx);
    expect(addedLines[0].content).toContain("Single Agent Model changed to: openai:gpt-4");
  });

  it("should update subagent model when subagent prefix is supplied", () => {
    mockCtx.agent = {};

    // Write test config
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

    handleSlashCommand("/model subagent openai:gpt-4", mockCtx);
    expect(addedLines[0].content).toContain("Subagent Default Model changed to: openai:gpt-4");
  });

  it("should update specific subagent model when subagent type is supplied", () => {
    mockCtx.agent = {};

    // Write test config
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

    handleSlashCommand("/model researcher openai:gpt-researcher", mockCtx);
    expect(addedLines[0].content).toContain('Subagent "researcher" Model changed to: openai:gpt-researcher');
  });
});

describe("Slash Command: /skills and /skill", () => {
  let addedLines: ChatLine[] = [];
  let activeWizard: any = null;
  let wizardOptions: string[] = [];
  let wizardSelectedIndex = -1;

  const mockCtx = {
    addLine: (line: ChatLine) => {
      addedLines.push(line);
    },
    exit: () => {},
    agent: null as Agent | null,
    setActiveWizard: (val: any) => {
      activeWizard = val;
    },
    setWizardOptions: (options: string[]) => {
      wizardOptions = options;
    },
    setWizardSelectedIndex: (index: number) => {
      wizardSelectedIndex = index;
    },
  };

  beforeEach(() => {
    addedLines = [];
    activeWizard = null;
    wizardOptions = [];
    wizardSelectedIndex = -1;
  });

  it("should open wizard on /skills (plural)", () => {
    handleSlashCommand("/skills", mockCtx);

    expect(activeWizard).not.toBeNull();
    expect(activeWizard.type).toBe("skills");
    expect(activeWizard.step).toBe(1);
    expect(wizardOptions.length).toBe(1);
    expect(wizardOptions[0]).toContain("Test Skill");
  });

  it("should open wizard on /skill (singular without args)", () => {
    handleSlashCommand("/skill", mockCtx);

    expect(activeWizard).not.toBeNull();
    expect(activeWizard.type).toBe("skills");
    expect(activeWizard.step).toBe(1);
    expect(wizardOptions.length).toBe(1);
  });

  it("should activate direct skill on /skill <slug> (space separated)", () => {
    const mockSendMessage = vi.fn().mockResolvedValue({});
    const mockAgent = {
      sendMessage: mockSendMessage,
    } as any;

    const ctxWithAgent = {
      ...mockCtx,
      agent: mockAgent,
    };

    handleSlashCommand("/skill test-skill", ctxWithAgent);

    expect(addedLines.length).toBe(2);
    expect(addedLines[0].content).toBe("❯ /skill test-skill");
    expect(addedLines[1].content).toContain("Activating skill \"Test Skill\"");
    expect(mockSendMessage).toHaveBeenCalled();
    expect(mockSendMessage.mock.calls[0][0]).toContain("I would like you to use the following skill: \"Test Skill\"");
  });

  it("should activate direct skill on /skill-<slug> (hyphenated)", () => {
    const mockSendMessage = vi.fn().mockResolvedValue({});
    const mockAgent = {
      sendMessage: mockSendMessage,
    } as any;

    const ctxWithAgent = {
      ...mockCtx,
      agent: mockAgent,
    };

    handleSlashCommand("/skill-test-skill", ctxWithAgent);

    expect(addedLines.length).toBe(2);
    expect(addedLines[0].content).toBe("❯ /skill-test-skill");
    expect(addedLines[1].content).toContain("Activating skill \"Test Skill\"");
    expect(mockSendMessage).toHaveBeenCalled();
  });

  it("should activate skill directly on /<slug> (e.g. /test-skill)", () => {
    const mockSendMessage = vi.fn().mockResolvedValue({});
    const mockAgent = {
      sendMessage: mockSendMessage,
    } as any;

    const ctxWithAgent = {
      ...mockCtx,
      agent: mockAgent,
    };

    handleSlashCommand("/test-skill", ctxWithAgent);

    expect(addedLines.length).toBe(2);
    expect(addedLines[0].content).toBe("❯ /test-skill");
    expect(addedLines[1].content).toContain("Activating skill \"Test Skill\"");
    expect(mockSendMessage).toHaveBeenCalled();
  });

  it("should report error if direct skill not found", () => {
    handleSlashCommand("/skill non-existent-skill", mockCtx);

    expect(addedLines.length).toBe(1);
    expect(addedLines[0].type).toBe("error");
    expect(addedLines[0].content).toContain("Skill \"non-existent-skill\" not found");
  });
});

describe("Slash Commands: /settings & /setting-*", () => {
  let originalEnv: NodeJS.ProcessEnv;
  let addedLines: ChatLine[] = [];

  const mockCtx = {
    addLine: (line: ChatLine) => {
      addedLines.push(line);
    },
    exit: () => {},
    agent: null,
  };

  beforeEach(() => {
    originalEnv = { ...process.env };
    addedLines = [];
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it("should show settings when running /settings", async () => {
    configModule.updateSettings({ concurrencyLimit: 1, rateLimitRpm: 30, rateLimitCapacity: 5 });

    await handleSlashCommand("/settings", mockCtx as any);

    expect(addedLines.length).toBe(1);
    const content = addedLines[0].content;
    expect(content).toContain("Concurrency Limit  : 1 (active)");
    expect(content).toContain("Rate Limit (RPM)   : 30 RPM");
    expect(content).toContain("Limit Capacity     : 5");
    expect(content).toContain("SuperAgent Server  :");
    expect(content).toContain("Chrome Remote WSS  :");
    expect(content).toContain("ACTIVE SERVER SESSIONS:");
  });

  it("should trigger model download via /setting-classifier download", async () => {
    await handleSlashCommand("/setting-classifier download", mockCtx as any);
    expect(addedLines.some((l) => l.content.includes("Senopati System-1 ONNX classifier"))).toBe(true);
  });

  it("should configure concurrency limit when running /setting-concurrency", () => {
    // Show usage when empty
    handleSlashCommand("/setting-concurrency", mockCtx as any);
    expect(addedLines[addedLines.length - 1].content).toContain("Usage: /setting-concurrency");

    // Invalid value
    handleSlashCommand("/setting-concurrency invalid", mockCtx as any);
    expect(addedLines[addedLines.length - 1].type).toBe("error");

    // Valid value
    handleSlashCommand("/setting-concurrency 1", mockCtx as any);
    expect(getSettings().concurrencyLimit).toBe(1);
    expect(addedLines[addedLines.length - 1].content).toContain("Concurrency limit set to: 1");

    handleSlashCommand("/setting-concurrency 0", mockCtx as any);
    expect(getSettings().concurrencyLimit).toBe(0);
    expect(addedLines[addedLines.length - 1].content).toContain("Concurrency limit set to: 0");
  });

  it("should configure rate limit when running /setting-rpm", () => {
    // Show usage when empty
    handleSlashCommand("/setting-rpm", mockCtx as any);
    expect(addedLines[addedLines.length - 1].content).toContain("Usage: /setting-rpm");

    // Invalid value
    handleSlashCommand("/setting-rpm invalid", mockCtx as any);
    expect(addedLines[addedLines.length - 1].type).toBe("error");

    // Valid value
    handleSlashCommand("/setting-rpm 45", mockCtx as any);
    expect(getSettings().rateLimitRpm).toBe(45);
    expect(addedLines[addedLines.length - 1].content).toContain("Rate limit set to: 45 RPM");
  });

  it("should configure rate limit capacity when running /setting-capacity", () => {
    // Show usage when empty
    handleSlashCommand("/setting-capacity", mockCtx as any);
    expect(addedLines[addedLines.length - 1].content).toContain("Usage: /setting-capacity");

    // Invalid value
    handleSlashCommand("/setting-capacity invalid", mockCtx as any);
    expect(addedLines[addedLines.length - 1].type).toBe("error");

    // Valid value
    handleSlashCommand("/setting-capacity 15", mockCtx as any);
    expect(getSettings().rateLimitCapacity).toBe(15);
    expect(addedLines[addedLines.length - 1].content).toContain("Rate limit capacity set to: 15");
  });

  it("should configure max agent loop iterations when running /setting-max-iterations", () => {
    // Show usage when empty
    handleSlashCommand("/setting-max-iterations", mockCtx as any);
    expect(addedLines[addedLines.length - 1].content).toContain("Usage: /setting-max-iterations");

    // Invalid value (negative)
    handleSlashCommand("/setting-max-iterations -5", mockCtx as any);
    expect(addedLines[addedLines.length - 1].type).toBe("error");

    // Invalid value (non-number)
    handleSlashCommand("/setting-max-iterations abc", mockCtx as any);
    expect(addedLines[addedLines.length - 1].type).toBe("error");

    // Valid value (0 for unlimited)
    handleSlashCommand("/setting-max-iterations 0", mockCtx as any);
    expect(getSettings().maxIterations).toBe(0);
    expect(addedLines[addedLines.length - 1].content).toContain("Max iterations set to: unlimited");

    // Valid positive value
    handleSlashCommand("/setting-max-iterations 120", mockCtx as any);
    expect(getSettings().maxIterations).toBe(120);
    expect(addedLines[addedLines.length - 1].content).toContain("Max iterations set to: 120");
  });


  it("defaults conversation timeline lines to hidden", () => {
    expect(DEFAULT_CONFIG.settings?.hideTimeline).toBe(true);
  });

  it("should configure hide timeline when running /setting-hide-timeline", () => {
    handleSlashCommand("/setting-hide-timeline", mockCtx as any);
    expect(addedLines[addedLines.length - 1].content).toContain("Usage: /setting-hide-timeline");

    handleSlashCommand("/setting-hide-timeline invalid", mockCtx as any);
    expect(addedLines[addedLines.length - 1].type).toBe("error");

    handleSlashCommand("/setting-hide-timeline on", mockCtx as any);
    expect(getSettings().hideTimeline).toBe(true);
    expect(addedLines[addedLines.length - 1].content).toContain("Hide timeline set to: ENABLED");

    handleSlashCommand("/setting-hide-timeline off", mockCtx as any);
    expect(getSettings().hideTimeline).toBe(false);
    expect(addedLines[addedLines.length - 1].content).toContain("Hide timeline set to: DISABLED");
  });

  it("should configure enable advisor when running /setting-advisor", () => {
    handleSlashCommand("/setting-advisor", mockCtx as any);
    expect(addedLines[addedLines.length - 1].content).toContain("Usage: /setting-advisor");

    handleSlashCommand("/setting-advisor invalid", mockCtx as any);
    expect(addedLines[addedLines.length - 1].type).toBe("error");

    handleSlashCommand("/setting-advisor off", mockCtx as any);
    expect(getSettings().enableAdvisor).toBe(false);
    expect(addedLines[addedLines.length - 1].content).toContain("Advisor set to: DISABLED");

    handleSlashCommand("/setting-advisor on", mockCtx as any);
    expect(getSettings().enableAdvisor).toBe(true);
    expect(addedLines[addedLines.length - 1].content).toContain("Advisor set to: ENABLED");
  });

  it("should return autocomplete suggestions for setting-hide-timeline", () => {
    const s5 = getDashboardSuggestions("/setting-hide");
    expect(s5).toContain("/setting-hide-timeline");

    const s6 = getDashboardSuggestions("/setting-hide-timeline ");
    expect(s6).toContain("/setting-hide-timeline on");
    expect(s6).toContain("/setting-hide-timeline off");
  });

  it("defaults MCP tool-call activity to hidden from the chat", () => {
    expect(DEFAULT_CONFIG.settings?.hideMcpActivity).toBe(true);
    expect(getSettings().hideMcpActivity).toBe(true);
  });

  it("should configure MCP activity visibility when running /setting-hide-mcp-activity", () => {
    handleSlashCommand("/setting-hide-mcp-activity", mockCtx as any);
    expect(addedLines[addedLines.length - 1].content).toContain("Usage: /setting-hide-mcp-activity");

    handleSlashCommand("/setting-hide-mcp-activity invalid", mockCtx as any);
    expect(addedLines[addedLines.length - 1].content).toContain("Usage: /setting-hide-mcp-activity");

    handleSlashCommand("/setting-hide-mcp-activity off", mockCtx as any);
    expect(getSettings().hideMcpActivity).toBe(false);
    expect(addedLines[addedLines.length - 1].content).toContain("shown in the chat");

    handleSlashCommand("/setting-hide-mcp-activity on", mockCtx as any);
    expect(getSettings().hideMcpActivity).toBe(true);
    expect(addedLines[addedLines.length - 1].content).toContain("MCP activity hidden from chat");
  });

  it("should configure the per-step time-context block when running /setting-time-context", () => {
    handleSlashCommand("/setting-time-context", mockCtx as any);
    expect(addedLines[addedLines.length - 1].content).toContain("Usage: /setting-time-context");

    handleSlashCommand("/setting-time-context invalid", mockCtx as any);
    expect(addedLines[addedLines.length - 1].content).toContain("Usage: /setting-time-context");

    handleSlashCommand("/setting-time-context off", mockCtx as any);
    expect(getSettings().timeContextEnabled).toBe(false);
    expect(addedLines[addedLines.length - 1].content).toContain("time context disabled");

    handleSlashCommand("/setting-time-context on", mockCtx as any);
    expect(getSettings().timeContextEnabled).toBe(true);
    expect(addedLines[addedLines.length - 1].content).toContain("time context enabled");
  });

  it("defaults the time-context block to enabled", () => {
    expect(DEFAULT_CONFIG.settings?.timeContextEnabled).toBe(true);
  });

  it("should configure remember auto toggles via slash commands", () => {
    handleSlashCommand("/setting-remember-auto-recall", mockCtx as any);
    expect(addedLines[addedLines.length - 1].content).toContain("Usage: /setting-remember-auto-recall");

    handleSlashCommand("/setting-remember-auto-recall invalid", mockCtx as any);
    expect(addedLines[addedLines.length - 1].content).toContain("Usage: /setting-remember-auto-recall");

    handleSlashCommand("/setting-remember-auto-recall off", mockCtx as any);
    expect(getSettings().rememberAutoRecall).toBe(false);
    expect(addedLines[addedLines.length - 1].content).toContain("recall disabled");

    handleSlashCommand("/setting-remember-auto-recall on", mockCtx as any);
    expect(getSettings().rememberAutoRecall).toBe(true);
    expect(addedLines[addedLines.length - 1].content).toContain("recall enabled");

    handleSlashCommand("/setting-remember-auto-summarize", mockCtx as any);
    expect(addedLines[addedLines.length - 1].content).toContain("Usage: /setting-remember-auto-summarize");

    handleSlashCommand("/setting-remember-auto-summarize off", mockCtx as any);
    expect(getSettings().rememberAutoSummarize).toBe(false);
    expect(addedLines[addedLines.length - 1].content).toContain("summarization disabled");

    handleSlashCommand("/setting-remember-auto-summarize on", mockCtx as any);
    expect(getSettings().rememberAutoSummarize).toBe(true);
    expect(addedLines[addedLines.length - 1].content).toContain("summarization enabled");
  });

  it("defaults remember auto toggles to enabled", () => {
    expect(DEFAULT_CONFIG.settings?.rememberAutoRecall).toBe(true);
    expect(DEFAULT_CONFIG.settings?.rememberAutoSummarize).toBe(true);
    expect(DEFAULT_CONFIG.settings?.rememberAutoRecallMaxEntries).toBe(4);
    expect(DEFAULT_CONFIG.settings?.rememberAutoRecallMaxChars).toBe(2400);
  });

  it("should configure auto-recall limits via /setting-remember-recall-limits", () => {
    handleSlashCommand("/setting-remember-recall-limits", mockCtx as any);
    expect(addedLines[addedLines.length - 1].content).toContain("Usage: /setting-remember-recall-limits");

    handleSlashCommand("/setting-remember-recall-limits 99 99999", mockCtx as any);
    expect(addedLines[addedLines.length - 1].type).toBe("error");
    expect(addedLines[addedLines.length - 1].content).toContain("Usage: /setting-remember-recall-limits");

    handleSlashCommand("/setting-remember-recall-limits 6 3600", mockCtx as any);
    expect(getSettings().rememberAutoRecallMaxEntries).toBe(6);
    expect(getSettings().rememberAutoRecallMaxChars).toBe(3600);
    expect(addedLines[addedLines.length - 1].content).toContain("6 entries / 3600 chars");
  });

  it("should configure remember LLM consolidation on the active model preset", () => {
    expect(DEFAULT_CONFIG.presets.single[0]?.rememberLLMConsolidation).toBe(true);
    expect(getActivePreset<any>("single").rememberLLMConsolidation).not.toBe(false);

    handleSlashCommand("/setting-remember-llm-consolidation", mockCtx as any);
    expect(addedLines[addedLines.length - 1].content).toContain("Usage: /setting-remember-llm-consolidation");

    handleSlashCommand("/setting-remember-llm-consolidation off", mockCtx as any);
    expect(getActivePreset<any>("single").rememberLLMConsolidation).toBe(false);
    expect(addedLines[addedLines.length - 1].content).toContain("LLM consolidation disabled");

    handleSlashCommand("/setting-remember-llm-consolidation on", mockCtx as any);
    expect(getActivePreset<any>("single").rememberLLMConsolidation).toBe(true);
    expect(addedLines[addedLines.length - 1].content).toContain("LLM consolidation enabled");
  });

  it("suggests remember auto toggle commands and values", () => {
    const commands = getDashboardSuggestions("/setting-remember-auto");
    expect(commands).toContain("/setting-remember-auto-recall");
    expect(commands).toContain("/setting-remember-auto-summarize");
    expect(getDashboardSuggestions("/setting-remember-auto-recall ")).toContain("/setting-remember-auto-recall off");
    expect(getDashboardSuggestions("/setting-remember-auto-summarize ")).toContain("/setting-remember-auto-summarize on");
    expect(getDashboardSuggestions("/setting-remember-llm")).toContain("/setting-remember-llm-consolidation");
    expect(getDashboardSuggestions("/setting-remember-llm-consolidation ")).toContain("/setting-remember-llm-consolidation off");
  });

  it("should return autocomplete suggestions for setting-hide-mcp-activity", () => {
    const s1 = getDashboardSuggestions("/setting-hide");
    expect(s1).toContain("/setting-hide-mcp-activity");

    const s2 = getDashboardSuggestions("/setting-hide-mcp-activity ");
    expect(s2).toContain("/setting-hide-mcp-activity on");
    expect(s2).toContain("/setting-hide-mcp-activity off");
  });

  it("should configure startup setup prompt when running /setting-startup-prompt", () => {
    handleSlashCommand("/setting-startup-prompt", mockCtx as any);
    expect(addedLines[addedLines.length - 1].content).toContain("Usage: /setting-startup-prompt");

    handleSlashCommand("/setting-startup-prompt invalid", mockCtx as any);
    expect(addedLines[addedLines.length - 1].type).toBe("error");

    handleSlashCommand("/setting-startup-prompt off", mockCtx as any);
    expect(getSettings().skipStartupPrompt).toBe(true);
    expect(addedLines[addedLines.length - 1].content).toContain("Startup setup prompt set to: OFF (skipped/suppressed)");

    handleSlashCommand("/setting-startup-prompt on", mockCtx as any);
    expect(getSettings().skipStartupPrompt).toBe(false);
    expect(addedLines[addedLines.length - 1].content).toContain("Startup setup prompt set to: ON (enabled)");
  });

  it("should return autocomplete suggestions for setting-startup-prompt", () => {
    const s1 = getDashboardSuggestions("/setting-startup");
    expect(s1).toContain("/setting-startup-prompt");

    const s2 = getDashboardSuggestions("/setting-startup-prompt ");
    expect(s2).toContain("/setting-startup-prompt on");
    expect(s2).toContain("/setting-startup-prompt off");
  });
});

describe("Slash Command: /worktree", () => {
  let addedLines: ChatLine[] = [];
  const mockCtx = {
    addLine: (line: ChatLine) => {
      addedLines.push(line);
    },
    exit: () => {},
    agent: null,
    setIsProcessing: () => {},
  };

  beforeEach(() => {
    addedLines = [];
    vi.mocked(execa).mockReset();
    vi.mocked(execa).mockResolvedValue({ stdout: "" } as any);
  });

  it("should execute list action by default", async () => {
    vi.mocked(execa).mockResolvedValueOnce({ stdout: "/path/to/wt feat/branch" } as any);
    await handleSlashCommand("/worktree", mockCtx as any);
    expect(execa).toHaveBeenCalledWith("git", ["worktree", "list"], { windowsHide: true });
    expect(addedLines[addedLines.length - 2].content).toContain("Retrieving git worktrees...");
    expect(addedLines[addedLines.length - 1].content).toContain("feat/branch");
  });

  it("should execute prune action", async () => {
    await handleSlashCommand("/worktree prune", mockCtx as any);
    expect(execa).toHaveBeenCalledWith("git", ["worktree", "prune"], { windowsHide: true });
    expect(addedLines[addedLines.length - 1].content).toContain("Stale git worktrees pruned");
  });

  it("should execute remove action", async () => {
    await handleSlashCommand("/worktree remove my-wt-path", mockCtx as any);
    expect(execa).toHaveBeenCalledWith("git", ["worktree", "remove", "my-wt-path"], { windowsHide: true });
    expect(execa).toHaveBeenCalledWith("git", ["worktree", "prune"], { windowsHide: true });
    expect(addedLines[addedLines.length - 1].content).toContain("removed successfully");
  });

  it("should execute remove action with force flag", async () => {
    await handleSlashCommand("/worktree remove my-wt-path --force", mockCtx as any);
    expect(execa).toHaveBeenCalledWith("git", ["worktree", "remove", "--force", "my-wt-path"], { windowsHide: true });
    expect(addedLines[addedLines.length - 1].content).toContain("removed successfully");
  });
});

describe("Slash Command: /login", () => {
  let addedLines: ChatLine[] = [];
  let activeWizard: any = null;
  let wizardOptions: string[] = [];

  const mockCtx = {
    addLine: (line: ChatLine) => {
      addedLines.push(line);
    },
    exit: () => {},
    agent: null,
    setActiveWizard: (w: any) => {
      activeWizard = w;
    },
    setWizardOptions: (opts: string[]) => {
      wizardOptions = opts;
    },
    setWizardSelectedIndex: () => {},
  };

  beforeEach(() => {
    process.env.MODEL = "openai:gpt-4o";
    addedLines = [];
    activeWizard = null;
    wizardOptions = [];
    vi.restoreAllMocks();
  });

  it("should show usage instructions if run without arguments and setActiveWizard is not present", async () => {
    const ctxNoWizard = {
      addLine: (line: ChatLine) => {
        addedLines.push(line);
      },
      exit: () => {},
      agent: null,
    };
    await handleSlashCommand("/login", ctxNoWizard as any);
    expect(addedLines.length).toBe(1);
    expect(addedLines[0].content).toContain("Usage:");
    expect(addedLines[0].content).toContain("/login add");
    expect(addedLines[0].content).toContain("/login list");
    expect(addedLines[0].content).toContain("/login remove");
  });

  it("should launch wizard if run without arguments and setActiveWizard is present", async () => {
    vi.spyOn(configModule, "getConfiguredProviders").mockReturnValue([]);
    await handleSlashCommand("/login", mockCtx as any);
    expect(activeWizard).toEqual({
      type: "login",
      step: 1,
      data: {},
    });
    expect(wizardOptions[0]).toContain("List Configured Providers");
    expect(wizardOptions[1]).toContain("Create / Log in to a Provider");
  });

  it("should launch wizard at step 1 regardless of configured providers", async () => {
    vi.spyOn(configModule, "getConfiguredProviders").mockReturnValue([
      { id: "openrouter", name: "openrouter", type: "openrouter", apiKey: "sk-or-test" },
    ]);
    await handleSlashCommand("/login", mockCtx as any);
    expect(activeWizard).toEqual({
      type: "login",
      step: 1,
      data: {},
    });
    expect(wizardOptions[0]).toContain("List Configured Providers");
    expect(wizardOptions[1]).toContain("Create / Log in to a Provider");
  });

  it("should list configured providers on /login list", async () => {
    vi.spyOn(configModule, "getConfiguredProviders").mockReturnValue([
      {
        id: "openrouter",
        name: "openrouter",
        type: "openrouter",
        apiKey: "sk-or-test-key-1234",
        baseUrl: "https://openrouter.ai/api/v1",
        isActive: true,
      },
      {
        id: "custom-p",
        name: "custom-p",
        type: "custom",
        apiKey: "custom-key",
        baseUrl: "https://custom.api/v1",
        isActive: false,
      }
    ]);

    await handleSlashCommand("/login list", mockCtx as any);
    expect(addedLines.length).toBe(1);
    expect(addedLines[0].content).toContain("Configured Providers:");
    expect(addedLines[0].content).toContain("- openrouter [openrouter] (API Key: sk-o...1234)");
    expect(addedLines[0].content).toContain("- custom-p [custom] (API Key: cust...-key) (Base URL: https://custom.api/v1)");
  });

  it("should output message if no providers configured on /login list", async () => {
    vi.spyOn(configModule, "getConfiguredProviders").mockReturnValue([]);
    await handleSlashCommand("/login list", mockCtx as any);
    expect(addedLines.length).toBe(1);
    expect(addedLines[0].content).toContain("No providers configured yet.");
  });

  it("should remove provider on /login remove <id>", async () => {
    vi.spyOn(configModule, "getProviders").mockReturnValue([
      {
        id: "openrouter",
        name: "openrouter",
        provider: "openrouter",
        apiKey: "sk-or-test-key-1234",
      }
    ]);
    const removeProviderSpy = vi.spyOn(configModule, "removeProvider").mockImplementation(() => {});

    await handleSlashCommand("/login remove openrouter", mockCtx as any);

    expect(removeProviderSpy).toHaveBeenCalledWith("openrouter");
    expect(addedLines[0].content).toContain("Successfully removed provider: openrouter");
  });

  it("should fail to remove non-existent provider on /login remove <id>", async () => {
    vi.spyOn(configModule, "getProviders").mockReturnValue([]);
    await handleSlashCommand("/login remove non-existent", mockCtx as any);
    expect(addedLines.length).toBe(1);
    expect(addedLines[0].type).toBe("error");
    expect(addedLines[0].content).toContain('Provider with ID "non-existent" not found');
  });

  it("should add provider on /login add <provider> <api_key>", async () => {
    const addProviderSpy = vi.spyOn(configModule, "addProvider").mockImplementation(() => {});
    const switchActiveProviderSpy = vi.spyOn(configModule, "switchActiveProvider").mockImplementation(() => {});
    vi.spyOn(configModule, "fetchAndCacheModels").mockResolvedValue(undefined as any);

    await handleSlashCommand("/login add openrouter sk-or-test-key-5678", mockCtx as any);

    expect(addProviderSpy).toHaveBeenCalledWith({
      id: "openrouter",
      name: "openrouter",
      provider: "openrouter",
      apiKey: "sk-or-test-key-5678",
      baseUrl: "https://openrouter.ai/api/v1",
    });
    expect(switchActiveProviderSpy).toHaveBeenCalledWith("openrouter");
    expect(addedLines[0].content).toContain("Successfully configured provider profile: openrouter (openrouter)");
  });

  it("should add custom provider on /login add custom <base_url> <api_key>", async () => {
    const addProviderSpy = vi.spyOn(configModule, "addProvider").mockImplementation(() => {});
    const switchActiveProviderSpy = vi.spyOn(configModule, "switchActiveProvider").mockImplementation(() => {});
    vi.spyOn(configModule, "fetchAndCacheModels").mockResolvedValue(undefined as any);

    await handleSlashCommand("/login add custom https://custom.api/v1 custom-key-123", mockCtx as any);

    expect(addProviderSpy).toHaveBeenCalledWith({
      id: "custom",
      name: "custom",
      provider: "custom",
      apiKey: "custom-key-123",
      baseUrl: "https://custom.api/v1",
    });
    expect(switchActiveProviderSpy).toHaveBeenCalledWith("custom");
    expect(addedLines[0].content).toContain("Successfully configured provider profile: custom (custom)");
  });

  it("should support auto-detection on /login add <api_key>", async () => {
    const addProviderSpy = vi.spyOn(configModule, "addProvider").mockImplementation(() => {});
    const switchActiveProviderSpy = vi.spyOn(configModule, "switchActiveProvider").mockImplementation(() => {});
    vi.spyOn(configModule, "fetchAndCacheModels").mockResolvedValue(undefined as any);

    await handleSlashCommand("/login add sk-ant-test-key-777", mockCtx as any);

    expect(addProviderSpy).toHaveBeenCalledWith({
      id: "anthropic",
      name: "anthropic",
      provider: "anthropic",
      apiKey: "sk-ant-test-key-777",
      baseUrl: undefined,
    });
    expect(switchActiveProviderSpy).toHaveBeenCalledWith("anthropic");
  });

  it("should fallback to legacy usage with warning", async () => {
    const addProviderSpy = vi.spyOn(configModule, "addProvider").mockImplementation(() => {});
    const switchActiveProviderSpy = vi.spyOn(configModule, "switchActiveProvider").mockImplementation(() => {});
    vi.spyOn(configModule, "fetchAndCacheModels").mockResolvedValue(undefined as any);

    await handleSlashCommand("/login openrouter sk-or-legacy", mockCtx as any);

    expect(addedLines[0].content).toContain("Warning: Direct use of /login is deprecated. Please use: /login add");
    expect(addProviderSpy).toHaveBeenCalledWith({
      id: "openrouter",
      name: "openrouter",
      provider: "openrouter",
      apiKey: "sk-or-legacy",
      baseUrl: "https://openrouter.ai/api/v1",
    });
  });

  it("should edit provider on /login edit <provider_id> <new_api_key>", async () => {
    vi.spyOn(configModule, "getProviders").mockReturnValue([
      {
        id: "openrouter",
        name: "openrouter",
        provider: "openrouter",
        apiKey: "sk-or-old-key",
        baseUrl: "https://openrouter.ai/api/v1",
      }
    ]);
    const addProviderSpy = vi.spyOn(configModule, "addProvider").mockImplementation(() => {});
    const switchActiveProviderSpy = vi.spyOn(configModule, "switchActiveProvider").mockImplementation(() => {});
    vi.spyOn(configModule, "fetchAndCacheModels").mockResolvedValue(undefined as any);

    await handleSlashCommand("/login edit openrouter sk-or-new-key", mockCtx as any);

    expect(addProviderSpy).toHaveBeenCalledWith({
      id: "openrouter",
      name: "openrouter",
      provider: "openrouter",
      apiKey: "sk-or-new-key",
      baseUrl: "https://openrouter.ai/api/v1",
    });
    expect(switchActiveProviderSpy).toHaveBeenCalledWith("openrouter");
    expect(addedLines[0].content).toContain("Successfully updated provider profile: openrouter (openrouter)");
  });

  it("should edit provider with custom options on /login edit <provider_id> custom <new_base_url> <new_api_key>", async () => {
    vi.spyOn(configModule, "getProviders").mockReturnValue([
      {
        id: "custom-p",
        name: "custom-p",
        provider: "custom",
        apiKey: "old-key",
        baseUrl: "https://old.api/v1",
      }
    ]);
    const addProviderSpy = vi.spyOn(configModule, "addProvider").mockImplementation(() => {});
    const switchActiveProviderSpy = vi.spyOn(configModule, "switchActiveProvider").mockImplementation(() => {});
    vi.spyOn(configModule, "fetchAndCacheModels").mockResolvedValue(undefined as any);

    await handleSlashCommand("/login edit custom-p custom https://new.api/v1 new-key", mockCtx as any);

    expect(addProviderSpy).toHaveBeenCalledWith({
      id: "custom-p",
      name: "custom-p",
      provider: "custom",
      apiKey: "new-key",
      baseUrl: "https://new.api/v1",
    });
    expect(switchActiveProviderSpy).toHaveBeenCalledWith("custom-p");
    expect(addedLines[0].content).toContain("Successfully updated provider profile: custom-p (custom)");
  });
});
