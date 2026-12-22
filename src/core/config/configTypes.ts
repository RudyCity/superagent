import type { SelfDevConfig } from "../selfdev/types.js";

export interface ProviderProfile {
  id: string;
  name: string;
  provider: string; // e.g. 'openai', 'anthropic', 'openrouter', 'custom'
  apiKey: string;
  baseUrl?: string;
}

export interface TierModelConfig {
  providerProfileId: string;
  model: string;
  supportsVision?: boolean;
}

export interface PresetModelsSingle {
  superagent: TierModelConfig;
  subagentDefault: TierModelConfig;
  subagentDetails: Record<string, TierModelConfig>;
}

export interface JSONModelPreset<T> {
  id: string;
  name: string;
  description: string;
  /**
   * Use the active Superagent provider/model for LLM-assisted
   * `remember_consolidate` in this preset (default: true). Set false to use
   * remember's extractive consolidation for this preset.
   */
  rememberLLMConsolidation?: boolean;
  /**
   * Optional dedicated provider/model override for LLM-assisted
   * `remember_consolidate` when `rememberLLMConsolidation` is not false.
   * When omitted or missing `model`, the active Superagent model is used.
   */
  rememberLLMConsolidationModel?: TierModelConfig;
  models: T;
}

export interface SystemSettings {
  /** Self-development controls; absent settings inherit the default-ON configuration. */
  selfdev?: SelfDevConfig;
  concurrencyLimit: number;
  rateLimitRpm: number;
  rateLimitCapacity: number;
  disableStreaming: boolean;
  contextWindowLimit: number;
  /**
   * Longest live transcript before compaction, in tokens. 0 = derive from the
   * model window (80% below 500k windows, 300k working set above).
   */
  contextWorkingLimit: number;
  /** Estimated token budget reserved for optional skills, memories, and runtime context. */
  promptContextBudget?: number;
  /**
   * Inject the per-step `time-context` block (default: true). Disabling it saves
   * tokens per step but leaves the model without an authoritative clock.
   */
  timeContextEnabled?: boolean;
  /**
   * Inject relevant project/global `remember` memories into the primary
   * agent's system prompt on each turn (default: true).
   */
  rememberAutoRecall?: boolean;
  /** Maximum recalled memory entries injected per turn (default 4, clamped 1-8). */
  rememberAutoRecallMaxEntries?: number;
  /** Maximum characters of recalled memory context per turn (default 2400, clamped 200-4200). */
  rememberAutoRecallMaxChars?: number;
  /**
   * Persist non-fallback LLM compaction summaries as episodic `remember`
   * memories for later recall (default: true).
   */
  rememberAutoSummarize?: boolean;
  maxIterations: number;
  /** TurnLoop ProgressLedger: non-mutating steps before the one-time stagnation hint (default 8). */
  loopStagnationHintAt?: number;
  /** TurnLoop ProgressLedger: non-mutating steps before the stagnation hard stop (default 16). */
  loopStagnationStopAt?: number;
  /** TurnLoop ProgressLedger: identical tool outcomes before the result-class stop (default 6). */
  loopResultClassLimit?: number;
  simpleTaskFileThreshold?: number;
  simpleTaskKeywords?: string[];
  /** Enable multi-category request classifier for token optimization (default: true) */
  classifierEnabled?: boolean;
  /** Minimum heuristic confidence to skip LLM classification phase (default: "high") */
  classifierConfidenceThreshold?: "high" | "medium" | "low";
  /** Enable the ModeRouter model call for initial mode selection (default: true). */
  modeRouterEnabled?: boolean;
  /** Model tier used by the ModeRouter model call; undefined = default tier. */
  modeRouterModelTier?: string;
  /** Custom keyword overrides per request category */
  classifierKeywords?: Record<string, string[]>;
  maxProcsVisible?: number;
  /** Subagent rows shown above the input at once (default 3, clamped 1-10). */
  maxSubagentsVisible?: number;
  forcePromptBasedToolCalling?: boolean;
  hideTimeline?: boolean;
  /**
   * Keep MCP tool-call activity out of the chat transcript (default: hidden).
   * The append-only journal (~/.superagent-r/mcp-activity.jsonl) is always written,
   * so hiding the chat lines never loses audit evidence.
   */
  hideMcpActivity?: boolean;
  enableAdvisor?: boolean;
  advisorWarningThreshold?: number;
  advisorPauseThreshold?: number;
  advisorErrorThreshold?: number;
  advisorAdaptiveScaling?: boolean;
  advisorPatternMemory?: boolean;
  /** Log level for prompt logging: off | metadata (no messages) | full (all content) */
  promptLogLevel?: "off" | "metadata" | "full";
  /**
   * Generate the detached post-turn execution-summary LLM call for the log
   * (default: false — it costs one extra model call per tool-using turn and
   * only writes to the log file).
   */
  enablePostTurnSummary?: boolean;
  /**
   * Legacy single-agent suppression flag. Retiring the multi-agent mode made
   * this setting meaningless: single-agent is now the only execution mode.
   * It is still declared so existing `~/.superagent-r/model-config.json`
   * files that contain the key keep loading without schema warnings.
   * @deprecated no longer read; single-agent is always active.
   */
  singleAgentMode?: boolean;
  /**
   * Agent steps a repeated read of the same path+range stays relevant before the
   * read-loop guard forgets it (default 4). Work in between resets the counter,
   * and the effective window never drops below the warning threshold.
   */
  advisorReadRepeatWindow?: number;
  /** Offline Piper TTS binary path for Superagent Studio voiceover */
  motionPiperBin?: string;
  /** Offline Piper TTS ONNX model path for Superagent Studio voiceover */
  motionPiperModel?: string;
  /** Max concurrent renderers for Superagent Studio queue (default: 2, max: 4) */
  motionMaxRenderers?: number;
  /** Suppress initial provider and API key setup prompt on startup */
  skipStartupPrompt?: boolean;
  /**
   * Team Coordination Layer: expose the shared `team_*` goal/task board to the
   * primary agent and its subagents (default: true). Turning it off filters the
   * team tools out of every toolset and stops team context injection.
   */
  teamCoordination?: boolean;
  /** Claim lease for a shared board task (default 600000 ms = 10 min). */
  teamLeaseMs?: number;
  /** Maximum concurrent team members (default 6). */
  teamMaxMembers?: number;
  /**
   * Project-guideline injection controls.
   * `fastPathRulesLines` caps the condensed AGENTS.md digest injected on the
   * conversational fast path (0 disables it; default 40).
   */
  guidelines?: { fastPathRulesLines?: number };
}

export interface McpServerConfigBase {
  /** Optional legacy fields used by array-shaped configurations. */
  id?: string;
  name?: string;
  disabled?: boolean;
  /** Reconnect unexpectedly lost servers (default: enabled, except OAuth unless explicitly true). */
  autoReconnect?: boolean;
}

export interface StdioMcpServerConfig extends McpServerConfigBase {
  /** Canonical stdio discriminator. Legacy configs are normalized by configSchema. */
  transport: "stdio";
  command: string;
  args?: string[];
  env?: Record<string, string>;
}

export interface HttpMcpServerConfig extends McpServerConfigBase {
  transport: "http" | "streamable-http";
  /** Streamable HTTP endpoint, e.g. https://mcp.example.com/mcp */
  url: string;
  /** Header name -> environment variable name. Raw secret values should not be stored in config. */
  headersFromEnv?: Record<string, string>;
  /** Enables OAuth 2.1 browser authorization through a loopback callback. */
  oauth?: boolean | {
    enabled?: boolean;
    scopes?: string[];
    clientName?: string;
  };
}

export type McpServerConfig = StdioMcpServerConfig | HttpMcpServerConfig;

/**
 * Root model-config.json document.
 *
 * BACKWARD COMPATIBILITY: the multi-agent execution mode was retired, so the
 * in-memory shape only carries the `single` preset section and a single active
 * preset id. Existing config files still contain legacy `presets.multi` and
 * `activePresetId.multi` keys (and possibly a string-shaped `activePresetId`).
 * Those legacy keys are accepted-but-ignored by configSchema.loadModelConfig,
 * so old configs keep loading without throwing; new writes only emit the
 * `single` section.
 */
export interface GlobalModelConfig {
  providers: ProviderProfile[];
  presets: {
    single: JSONModelPreset<PresetModelsSingle>[];
  };
  activePresetId: {
    single: string;
  };
  settings?: SystemSettings;
  trustedDirectories?: string[];
  activeHooks?: Record<string, string[]>;
  mcpServers?: Record<string, McpServerConfig>;
}
