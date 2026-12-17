import type { GlobalModelConfig } from "./configTypes.js";

export const DEFAULT_CONFIG: GlobalModelConfig = {
  settings: {
    concurrencyLimit: 0,
    rateLimitRpm: 60,
    rateLimitCapacity: 60,
    disableStreaming: false,
    contextWindowLimit: 0,
    contextWorkingLimit: 0,
    promptContextBudget: 8000,
    // The per-step time-context block is ON unless the user turns it off.
    timeContextEnabled: true,
    // Automatic remember recall and LLM-summary persistence are ON unless
    // explicitly disabled in settings.
    rememberAutoRecall: true,
    rememberAutoRecallMaxEntries: 4,
    rememberAutoRecallMaxChars: 2400,
    rememberAutoSummarize: true,
    // 0 = unlimited: the loop runs until the model stops or the task ends.
    maxIterations: 0,
    simpleTaskFileThreshold: 3,
    simpleTaskKeywords: ['lanjut', 'coba', 'go ahead', 'proceed', 'try', 'run', 'execute', 'ok', 'yes', 'y'],
    maxProcsVisible: 3,
    maxSubagentsVisible: 3,
    forcePromptBasedToolCalling: false,
    // Conversation timeline/tree guides are hidden by default. Users can
    // re-enable them with /setting-hide-timeline off.
    hideTimeline: true,
    // MCP tool-call activity is journaled but never printed into the chat.
    // Users can re-enable the chat lines with /setting-hide-mcp-activity off.
    hideMcpActivity: true,
    teamCoordination: true,
    teamLeaseMs: 600000,
    teamMaxMembers: 6,
    enableAdvisor: true,
    advisorWarningThreshold: 3,
    advisorPauseThreshold: 5,
    advisorErrorThreshold: 5,
    advisorAdaptiveScaling: true,
    advisorPatternMemory: true,
    advisorReadRepeatWindow: 4,
    skipStartupPrompt: false,
  },
  trustedDirectories: [],
  providers: [
    {
      id: "default-anthropic",
      name: "Default Anthropic",
      provider: "anthropic",
      apiKey: "",
      baseUrl: "",
    },
    {
      id: "default-openai",
      name: "Default OpenAI",
      provider: "openai",
      apiKey: "",
      baseUrl: "",
    }
  ],
  presets: {
    single: [
      {
        id: "default-single",
        name: "Default Single-Agent Setup",
        description: "Standard single-agent setup using Claude Sonnet and GPT-4o-mini",
        rememberLLMConsolidation: true,
        models: {
          superagent: {
            providerProfileId: "default-anthropic",
            model: "claude-3-5-sonnet-20241022",
          },
          subagentDefault: {
            providerProfileId: "default-openai",
            model: "gpt-4o-mini",
          },
          subagentDetails: {},
        },
      },
    ],
  },
  activePresetId: {
    single: "default-single",
  },
};
