import { createAnthropic } from "@ai-sdk/anthropic";
import { createOpenAI } from "@ai-sdk/openai";
import { streamText, generateText, jsonSchema, type CoreMessage } from "ai";
import path from "path";
import { execa } from "execa";
import { captureGitSnapshot, getGitDiffSummary, type GitSnapshot } from "./agent/GitUtils.js";
import fs from "fs";
import crypto from "crypto";
import { getConfig, getContextWindowLimit, getGlobalConfigDir, ensureGlobalConfigDir, getModelInstanceForTier, getModelInstanceForString, loadAgentSkills, getSettings, getTierModel, getTierModelConfig, getPackageRootDir, getModelConnectionDetailsForTier, clearHistoryCache } from "./config.js";
import { GuidelineLoader } from "./agent/GuidelineLoader.js";
import { Conversation } from "./conversation.js";
import type { Tool, AgentTier, ViolationRecord } from "./tools/types.js";
import { ToolDiscoveryState } from "./tools/toolDiscoveryState.js";
import { getToolRegistryVersion } from "./tools/toolRegistryVersion.js";
import { rateLimiter, concurrencyLimiter } from "./rateLimiter.js";
import {
  executeToolCall,
  getToolDescription,
  isDangerousCommand,
  MODIFYING_TOOLS,
  isToolCallOutOfBounds,
  isModelConfigAccess,
  isSensitiveEnvFileAccess,
  normalizeAndCheckSubpath,
} from "./permissions.js";
import type { ToolCall, ToolResult } from "./conversation.js";
import { contentToString, Message } from "./conversation.js";
import { getRMemoryClient, getRMemoryProjectId, getRMemorySessionKey, isRmemoryActive } from "./rmemoryUtil.js";
import { agentLocalStorage } from "./agentLocalStorage.js";
export { agentLocalStorage } from "./agentLocalStorage.js";
import { beginAgentTaskEvidence, finishAgentTaskEvidence } from "./selfdev/taskEvidence.js";
import { createCheckpoint } from "./checkpoints.js";
import { RealtimeAdvisor } from "./advisor.js";
import { updateProcessActivity, appendProcessLog, runWithProgressCallback } from "./tools/state.js";

import { PathResolver } from "./agent/PathResolver.js";
import { HistoryManager } from "./agent/HistoryManager.js";
import { RequestProcessor } from "./agent/RequestProcessor.js";
import { ContextBuilder } from "./agent/ContextBuilder.js";
import { isRetryableError as isRetryableErrorHelper, parsePayloadLimitBytes as parsePayloadLimitBytesHelper, answerQuestionAsMaster as answerQuestionAsMasterHelper, getAgentActiveModelName } from "./agent/AgentUtils.js";
import { LoopIterationProcessor } from "./agent/LoopIterationProcessor.js";
import { LoopProgressGuard } from "./agent/LoopProgressGuard.js";
import { MessageBuilder } from "./agent/MessageBuilder.js";
import { HistoryCompactor } from "./agent/HistoryCompactor.js";
import {
  shouldInjectParallelNudge,
  shouldInjectCircuitBreakerNudge,
  PARALLEL_NUDGE_MESSAGE,
  CIRCUIT_BREAKER_NUDGE_MESSAGE,
} from "./agent/ParallelNudgePolicy.js";
import { recordPromptCacheUsage } from "./telemetry/promptCacheTelemetry.js";
import {
  AgentEvent,
  PermissionHandler,
  QuestionItem,
  QuestionHandler,
  formatError
} from "./agent/AgentEvents.js";

export { captureGitSnapshot, getGitDiffSummary, type GitSnapshot } from "./agent/GitUtils.js";
export {
  type AgentEvent,
  type PermissionHandler,
  type QuestionItem,
  type QuestionHandler,
  formatError
};



function createAbortError(message: string): Error {
  const error = new Error(message);
  error.name = "AbortError";
  return error;
}

function isRetryableError(err: unknown): boolean {
  return isRetryableErrorHelper(err);
}

export function parsePayloadLimitBytes(msg: string): number | null {
  return parsePayloadLimitBytesHelper(msg);
}


// Unlimited goal-mode iterations; goals end on GOAL_COMPLETE/GOAL_PARTIAL or abort.
// Loop safety comes from the text-only nudge budget and advisor quarantine,
// not from an iteration cap. Callers may still set a finite per-agent cap
// via goalMaxIterations when they want one.
export const DEFAULT_GOAL_MAX_ITERATIONS = Number.POSITIVE_INFINITY;

export class Agent {
  public sessionId: string = "";
  public detectedPayloadLimitBytes?: number;
  public delegationDepth = 0;
  /** Rendering surface that decides the visual-content prompt policy. */
  public visualContentSurface?: import("./content/visualContentPolicy.js").VisualSurface;
  /** Agent tier: the single top-level agent, or an ephemeral subagent it spawns. */
  public tier: AgentTier = "single";
  /** Immutable allowed path patterns for delegated subagents (fileScope) */
  public fileScope?: readonly string[];
  /**
   * Parent-approved grants for THIS subagent session, kept separate from the
   * immutable spawn fileScope above (which is never mutated). Enforcement in
   * ToolExecutor/fileScopeGuard checks original scope ∪ these grants.
   */
  public grantedFileScope: readonly string[] = [];
  public grantedTools: string[] = [];
  public grantedShellPatterns: string[] = [];
  /**
   * Subagent -> parent approval channel, injected by the spawner when a real
   * parent agent exists. Undefined = no channel: `request_parent_approval`
   * is not exposed and blocked calls stay blocked (fail-closed).
   */
  public onParentApprovalRequest?: import("./agent/parentApproval.js").ParentApprovalHandler;
  /** Per-agent override for the parent-approval wait (default 120s). */
  public parentApprovalTimeoutMs?: number;
  public parentApprovalRequestCount = 0;
  /** Set on a fresh parent approval; consumed by the loop's continuation guard. */
  public pendingParentApprovalContinuation: import("./agent/parentApproval.js").PendingParentApprovalContinuation | null = null;
  public parentApprovalDecisionCache = new Map<string, import("./agent/parentApproval.js").ParentApprovalToolResult>();
  /** Absolute path to an isolated git worktree (set by callers that run in one). */
  public worktreePath: string | null = null;
  /** For subagents: subagent type name (e.g. researcher, coder, reviewer) */
  public subagentType?: string;
  /** Stable identity used by the Team Coordination Layer board (members, claims, messages). */
  public agentId: string = `agent-${Math.random().toString(36).slice(2, 10)}`;
  /** Active team id when this agent participates in a shared goal/task board. */
  public teamId?: string;
  public workingDirectory: string;
  /**
   * Explicit opt-in for resuming a chat whose history belongs to another
   * workspace (a project renamed or moved on disk). Never inferred.
   */
  public allowWorkspaceMove: boolean = false;
  public isSimpleTask: boolean = false;
  public simpleTaskApproved: boolean = false;
  /** Multi-category classification result from the request classifier */
  public currentClassification: import("./requestClassifier.js").ClassificationResult | null = null;
  /** Manual operational mode override (any AgentMode, incl. assist/plan). */
  public activeModeOverride?: import("./agent/ModeRouter.js").AgentMode;
  /** Initial mode for the current turn, determined by the main agent in RequestProcessor (ModeRouter). */
  public initialMode?: import("./agent/ModeRouter.js").AgentMode;
  /** How initialMode was chosen: model router, heuristic fallback, or manual override. */
  public initialModeSource?: "model" | "heuristic" | "override";
  /** Human-readable reason behind initialMode (shown in /mode and the system prompt). */
  public initialModeReason?: string;
  /** Classifier signal: prefer parallel subagent/team execution over solo sequential work this turn. */
  public initialPreferParallel?: boolean;
  /** Deterministic reason behind initialPreferParallel (shown in /mode and the system prompt). */
  public initialPreferParallelReason?: string;
  /** Persistent user toggle from /mode parallel|solo; wins over the classifier until changed. */
  public preferParallelOverride?: boolean;
  /** Lifetime counter: turns classified prefer-parallel. */
  public preferParallelTurns = 0;
  /** Lifetime counter: prefer-parallel turns that delegated at least once. */
  public parallelDelegatedTurns = 0;
  /** Per-turn runtime nudge tracking (reset in sendMessage). */
  public hasDelegatedThisTurn = false;
  public parallelNudgeInjectedThisTurn = false;
  /** Solo work steps this turn (discovery/management excluded); drives the parallel nudge. */
  public soloWorkStepsThisTurn = 0;
  public lastFailureSignature = "";
  public consecutiveSameFailureCount = 0;
  public circuitBreakerNudgedSignatures = new Set<string>();
  public lastSpeed: number | null = null;
  /** Model steps (agent-loop iterations) within the current turn; CLI footer count. */
  public stepCount: number = 0;
  /**
   * IANA time zone reported by the requesting client (desktop/browser). Set from
   * the chat request; the per-step time context renders "now" in this zone when
   * present, so the model never reads a host clock the user cannot see.
   */
  public browserTimeZone?: string;
  public goalMode: string | null = null;
  public goalMaxIterations: number = DEFAULT_GOAL_MAX_ITERATIONS;
  public isAutonomous: boolean = false;
  /** Bounds automatic text-only loop continuations per user turn. */
  public textOnlyContinuationNudges = 0;
  /** Signature of the last successful tool batch (tool names + truncated
   * results). Used to tell real progress from repeated identical reads:
   * the nudge counter only resets when a batch actually changes state or
   * returns new information. */
  public lastToolProgressSignature = "";
  /** Prevent runaway duplicate tool calls, even when RealtimeAdvisor is disabled. */
  public readonly loopProgressGuard = new LoopProgressGuard();
  public wasRunningBeforeAbort = false;
  public isPaused = false;
  public allowSessionOutOfBounds = false;
  /** Separate flag — file write tools (write_to_file, replace_file_content, etc.) are NEVER granted session-wide bypass. */
  public allowSessionFileWriteOutOfBounds = false;
  public allowSessionEnvAccess = false;
  public allowSessionDangerous = false;
  public disableAmbientYoloMode = false;
  public restrictHeadlessTools = false;
  public headlessAllowedTools = new Set<string>();
  public workspaceCache: any = null;
  private workspaceCacheNeedsUpdate: boolean = true;
  public disableWorkspaceDiscovery: boolean = !!process.env.VITEST;
  public activeEngine: string = "superagent";

  public setExecutionEngine(engine: string): void {
    if (typeof engine === "string" && engine.trim()) {
      this.activeEngine = engine.trim();
    }
  }

  public conversation: Conversation;
  private customSystemPrompt?: string;
  /** Custom tool list for this agent (tier-specific). Undefined = use allTools. */
  private customTools?: Tool[];
  private get config() {
    return getConfig();
  }
  public onEvent: (event: AgentEvent) => void;
  private onPermission: PermissionHandler;
  private onQuestion: QuestionHandler;
  private abortController: AbortController | null = null;
  private isRunning = false;
  public lastTaskOutcome: "task_completed" | "task_incomplete" | "task_failed" | "task_aborted" | null = null;
  private preparingMessage = false;
  private abortGeneration = 0;
  /** Why the current/last turn was aborted (Esc, insert, watchdog, ...); null outside an aborted turn. */
  public lastAbortReason: string | null = null;
  private readonly maxPendingMessages = 32;
  private pendingMessagesQueue: (string | import("./conversation.js").MessageContent)[] = [];
  private textLogBuffer = "";
  /** Timestamp of last auto-checkpoint (for cooldown) */
  private lastAutoCheckpointAt: number = 0;
  /** Minimum interval between auto-checkpoints in ms */
  private static readonly AUTO_CHECKPOINT_COOLDOWN_MS = 10_000;
  /** Cached active tools to avoid repeated dynamic imports */
  private _activeToolsCache: { tools: Tool[]; cachedAt: number; registryVersion: number; turnKey: string } | null = null;
  /** Per-agent progressive schema exposure; execution authorization remains in getActiveTools(). */
  private readonly toolDiscoveryState = new ToolDiscoveryState();
  private skillContentCache: Map<string, string> = new Map();
  /** Keys of skills that were successfully preloaded into guidelinesText */
  private preloadedSkillKeys: Set<string> = new Set();
  public gitStartSnapshot: Record<string, { added: number; deleted: number }> | null = null;
  public advisor = new RealtimeAdvisor({
    warningThreshold: getSettings().advisorWarningThreshold ?? 3,
    pauseThreshold: getSettings().advisorPauseThreshold ?? 5,
    errorThreshold: getSettings().advisorErrorThreshold ?? 5,
    readRepeatWindow: getSettings().advisorReadRepeatWindow ?? 4,
    enableAdaptiveScaling: getSettings().advisorAdaptiveScaling ?? true,
    enablePatternMemory: getSettings().advisorPatternMemory ?? true,
  });

  /** Drop the per-turn active-tools cache so parent-approved tool grants take effect mid-turn. */
  public invalidateActiveToolsCache(): void {
    this._activeToolsCache = null;
  }

  public dispose(): void {
    if (this.abortController) {
      this.abortController.abort();
    }
    this.skillContentCache.clear();
    this.preloadedSkillKeys.clear();
    this.toolDiscoveryState.reset();
  }

  private updateRootProcessActivity(updates: Partial<import("./tools/state.js").ProcessActivity>): void {
    if (this.tier === "single") {
      updateProcessActivity(updates);
    }
  }

  public buildGuidelinesText(userQuery?: string): string {
    return GuidelineLoader.buildGuidelines({
      workingDirectory: this.workingDirectory,
      workspaceCacheAgentsMd: this.workspaceCache?.agentsMd,
      isSimpleTask: this.isSimpleTask,
      userQuery,
      tier: this.tier,
      skillContentCache: this.skillContentCache,
      preloadedSkillKeys: this.preloadedSkillKeys
    });
  }

  public markPreloadedSkillsInList(skillsPrompt: string): string {
    return GuidelineLoader.markPreloadedSkills(skillsPrompt, this.preloadedSkillKeys);
  }

  /**
   * Answer a question on behalf of a Subagent/Superagent using the Master's
   * LLM and context (recent conversation). Does NOT
   * pollute Master's conversation history — uses a standalone generateText call.
   *
   * Returns the selected option string.
   */
  public async answerQuestionAsMaster(
    question: string,
    options: string[],
    context: any
  ): Promise<string> {
    return answerQuestionAsMasterHelper(this, question, options, context);
  }


  private flushTextLogBuffer(): void {
    if (this.textLogBuffer) {
      this.writeToLogFile("TEXT", this.textLogBuffer.trim());
      this.textLogBuffer = "";
    }
  }

  constructor(
    onEvent: (event: AgentEvent) => void,
    onPermission: PermissionHandler,
    onQuestion: QuestionHandler,
    customSystemPrompt?: string,
    customTools?: Tool[],
    workingDirectory?: string
  ) {
    this.customSystemPrompt = customSystemPrompt;
    this.customTools = customTools;
    this.workingDirectory = workingDirectory || getConfig()?.workingDirectory || process.cwd();
    this.conversation = new Conversation();
    // ContextManager initializes async via ensureContextManager() on first use
    this.onEvent = (event: AgentEvent) => {
      if (event.type !== "text") {
        this.flushTextLogBuffer();
      }

      if (event.type === "text") {
        this.textLogBuffer += event.content;
      } else if (event.type === "tool_start") {
        const argsStr = JSON.stringify(event.toolCall.args);
        const desc = event.description || event.toolCall.name;
        this.writeToLogFile("TOOL_START", `Tool: ${event.toolCall.name}, Description: ${event.description}, Args: ${argsStr}`);
        this.updateRootProcessActivity({
          isAgentRunning: true,
          currentTool: `${event.toolCall.name}: ${desc}`,
          currentStatus: `Executing tool: ${event.toolCall.name}`,
        });
      } else if (event.type === "tool_end") {
        const success = !event.toolResult.isError;
        const resultStr = typeof event.toolResult.result === "string"
          ? event.toolResult.result
          : JSON.stringify(event.toolResult.result);
        const truncatedResult = resultStr.length > 500 ? resultStr.substring(0, 500) + "... (truncated)" : resultStr;
        this.writeToLogFile("TOOL_END", `Tool: ${event.toolResult.name}, Success: ${success}, Result: ${truncatedResult}`);
        this.updateRootProcessActivity({
          currentTool: undefined,
          currentStatus: "Thinking / Generating response...",
        });
      } else if (event.type === "error") {
        this.writeToLogFile("ERROR", event.message);
        this.updateRootProcessActivity({
          currentStatus: `Error: ${event.message}`,
        });
      } else if (event.type === "permission_required") {
        this.writeToLogFile("PERMISSION_REQUIRED", `Tool: ${event.toolCall.name}, Description: ${event.description}`);
        this.updateRootProcessActivity({
          currentStatus: `Waiting for permission: ${event.description}`,
        });
      } else if (event.type === "illegal_operation") {
        const v = event.violation;
        this.writeToLogFile("ILLEGAL_OPERATION", `[${v.severity}] ${v.reason} | tool:${v.toolName} | ${v.description}`);
      } else if (event.type === "token_usage") {
        this.conversation.getContextManager()?.recordActualPromptUsage(event.promptTokens);
        // Single writer for the footer cache ratio: the root agent only, so the
        // ratio is measured against the prompt total the footer already shows.
        if (this.tier === "single") {
          recordPromptCacheUsage(event.cachedPromptTokens);
        }
        let logMsg = `Prompt Tokens: ${event.promptTokens}, Completion Tokens: ${event.completionTokens}`;
        if (event.durationMs !== undefined) {
          logMsg += `, Duration: ${event.durationMs}ms`;
        }
        this.writeToLogFile("TOKEN_USAGE", logMsg);
        this.updateRootProcessActivity({
          promptTokens: event.promptTokens,
          completionTokens: event.completionTokens,
        });
      } else if (event.type === "goal_done") {
        this.writeToLogFile("GOAL_DONE", `Goal: ${event.goal}\nSummary: ${event.summary}`);
      } else if (event.type === "done") {
        this.writeToLogFile("DONE", "Agent execution iteration/loop done");
        this.updateRootProcessActivity({
          isAgentRunning: false,
          currentTool: undefined,
          currentStatus: "Idle",
        });
      } else if (event.type === "checkpoint_auto") {
        this.writeToLogFile("CHECKPOINT_AUTO", `ID: ${event.id}, Name: ${event.name}`);
      } else if (event.type === "advisor_warning") {
        this.writeToLogFile("ADVISOR_WARNING", `[Health: ${event.healthScore}%] ${event.action}: ${event.message}`);
      }
      onEvent(event);
    };
    this.onPermission = onPermission;
    this.onQuestion = onQuestion;

    // Agent progress is routed via execution-scoped context (DEEP-04)

    // Asynchronously pre-load/warm up the local 51M classifier model in the background
    if (process.env.NODE_ENV !== "test") {
      import("./requestClassifier.js")
        .then(({ warmUpClassifier }) => warmUpClassifier((event) => this.onEvent(event)))
        .catch(() => {});
    }
  }

  private async initContextManager(): Promise<void> {
    const activeModelName = getAgentActiveModelName(this);
    const modelLimit = getContextWindowLimit(activeModelName);
    await this.conversation.initContextManager({
      model: activeModelName,
      contextWindowLimit: modelLimit,
      historyFilePath: this.getCurrentHistoryFilePath() || undefined,
      projectId: getRMemoryProjectId(this.worktreePath || this.workingDirectory || process.cwd()),
      llmModel: this.getModel(),
      abortSignal: this.abortController?.signal,
    });
  }

  /**
   * Emit a text event into the live UI stream.
   * Used by tools that need to show progress/output while executing.
   */
  public emitToolLog(msg: string): void {
    this.onEvent({ type: "text", content: msg });
  }

  public writeToLogFile(level: string, message: string): void {
    try {
      ensureGlobalConfigDir();
      const logPath = path.join(getGlobalConfigDir(), "superagent.log");

      // Automatic log rotation at 10 MB to prevent unbounded disk growth
      try {
        if (fs.existsSync(logPath)) {
          const stat = fs.statSync(logPath);
          if (stat.size > 10 * 1024 * 1024) {
            const oldPath = path.join(getGlobalConfigDir(), "superagent.1.log");
            try {
              if (fs.existsSync(oldPath)) fs.unlinkSync(oldPath);
              fs.renameSync(logPath, oldPath);
            } catch {}
          }
        }
      } catch {}

      const timestamp = new Date().toISOString();
      const tier = this.tier;
      const depth = this.delegationDepth;
      const worktree = this.worktreePath || "-";
      const subagentType = this.subagentType || "-";
      const prefix = `[${timestamp}] [tier:${tier}] [depth:${depth}] [worktree:${worktree}] [subagentType:${subagentType}] [${level}]`;
      const lines = message.split("\n");
      const formattedLines = lines.length === 1
        ? `${prefix} ${lines[0]}\n`
        : `${prefix} ${lines[0]}\n${lines.slice(1).map(l => `  ${l}`).join("\n")}\n`;
      fs.appendFileSync(logPath, formattedLines, "utf-8");
      appendProcessLog(`[${level}] ${message}`);
    } catch (err) {
      // Ignore log writing errors to prevent crashing the agent
    }
  }

  /**
   * Emit a structured illegal_operation event when a child agent's operation
   * is blocked. This propagates to the parent agent's event handler so the
   * parent can track violations and take action.
   */
  private emitViolation(
    reason: string,
    toolName: string,
    description: string,
    severity: "warning" | "critical" = "warning",
    meta?: Record<string, unknown>
  ): void {
    const violation: ViolationRecord = {
      timestamp: Date.now(),
      reason,
      toolName,
      description,
      severity,
      meta,
    };
    this.onEvent({ type: "illegal_operation", violation });
  }

  private currentHistoryFilePath: string | null = null;
  private contextManagerInitFailed = false;

  /** Identity of the current user turn, for turn-scoped catalog caching. */
  private currentTurnKey(): string {
    const msgs = this.conversation.getMessages();
    for (let idx = msgs.length - 1; idx >= 0; idx--) {
      if (msgs[idx].role === "user") {
        return `${this.sessionId || ""}|${msgs[idx].timestamp || 0}`;
      }
    }
    return `${this.sessionId || ""}|none`;
  }

  public async getActiveTools(): Promise<Tool[]> {
    // A dynamic-hook refresh invalidates active catalogs immediately.
    // Otherwise the authorized catalog is cached for the whole user turn:
    // eligibility inputs (settings toggles, workspace-chain activation) are
    // re-evaluated on the next turn, while the previous 5s TTL expired
    // between almost every pair of loop iterations (one model call alone
    // takes longer), forcing a full catalog rebuild per iteration.
    const registryVersion = getToolRegistryVersion();
    if (this._activeToolsCache && this._activeToolsCache.registryVersion !== registryVersion) {
      // Dynamic hooks may replace a tool without changing its name. Discovery is
      // reset on the registry generation, while schema exposure always uses the
      // current authorized tool definition below.
      this.toolDiscoveryState.reset();
    }
    const turnKey = this.currentTurnKey();
    if (this._activeToolsCache
      && this._activeToolsCache.registryVersion === registryVersion
      && this._activeToolsCache.turnKey === turnKey) {
      return [...this._activeToolsCache.tools];
    }

    let tools: Tool[] = [];
    if (this.customTools) {
      tools = [...this.customTools];
    } else {
      const { superagentToolset, resolveSubagentToolset } = await import("./tools/toolsets.js");
      if (this.tier === "single") {
        // The single top-level agent uses the (historically named) superagent
        // toolset: it can spawn ephemeral subagents but has no orchestration tier.
        tools = [...superagentToolset];
      } else if (this.tier === "subagent") {
        const { subagentTypes } = await import("./tools/state.js");
        const subType = this.subagentType ? subagentTypes.get(this.subagentType) : undefined;
        tools = [
          ...resolveSubagentToolset(this.subagentType, {
            toolset: subType?.toolset,
            baseType: subType?.baseType,
            enableWriteTools: subType?.enableWriteTools,
          }),
        ];
      }
    }

    // Team Coordination Layer: the declared toolsets carry the team tools, so
    // gating happens here instead of injecting a second, undeclared source.
    const { filterTeamTools } = await import("./team/teamContext.js");
    tools = filterTeamTools(tools);

    if (!(await isRmemoryActive())) {
      tools = tools.filter((t) => !t.name.startsWith("rmemory_") || t.name === "rmemory_status");
    }

    const { workspaceChainManager } = await import("./workspace/WorkspaceChainManager.js");
    const workspaceDir = this.worktreePath || this.workingDirectory;
    if (!workspaceChainManager.isChainActive(workspaceDir)) {
      tools = tools.filter((t) => t.name !== "manage_workspace_chain" && t.name !== "cross_workspace_exec");
    }

    // Parent-approval tool: only delegated subagents with a live parent
    // channel may see it. The main agent never does, and a subagent spawned
    // without a parent callback keeps the old blocked-and-report behavior.
    const requestToolName = "request_parent_approval";
    const isDelegatedSubagent = this.tier === "subagent" || this.delegationDepth > 0;
    if (!isDelegatedSubagent || typeof this.onParentApprovalRequest !== "function") {
      tools = tools.filter((t) => t.name !== requestToolName);
    } else if (!tools.some((t) => t.name === requestToolName)) {
      try {
        const { requestParentApprovalTool: approvalToolDef } = await import("./tools/parentApprovalTool.js");
        tools.push(approvalToolDef);
      } catch {}
    }

    // Parent-granted tools (e.g. run_command for a researcher) join the
    // authorized catalog for the rest of this session. Definitions resolve
    // from the primary/subagent toolsets, then the global registry.
    if (isDelegatedSubagent && this.grantedTools.length > 0) {
      const pools: Tool[][] = [];
      try {
        const m = await import("./tools/toolsets.js");
        pools.push(m.superagentToolset, ...Object.values(m.subagentToolsets), m.defaultSubagentToolset);
      } catch {}
      for (const grantedName of this.grantedTools) {
        if (tools.some((t) => t.name === grantedName)) continue;
        let def = pools.flat().find((t) => t.name === grantedName);
        if (!def) {
          try {
            const { getToolByName } = await import("./tools/index.js");
            def = getToolByName(grantedName);
          } catch {}
        }
        if (def) tools.push(def);
      }
    }

    const { browserControlHandler } = await import("./tools/browserMacroTools.js");
    // Removed isServerMode check so normal CLI can use control_browser_ tools.

    // Discovery tools are bound to the authorized catalog for this Agent. The catalog
    // remains complete for execution checks; only model-visible schemas are staged.
    if (this.tier === "single") {
      const { EXTENSION_CHAT_HIDDEN_TOOL_NAMES } = await import("./tools/toolsets.js");
      const catalogNames = new Set(tools.map((tool) => tool.name));
      tools = this.toolDiscoveryState.wrapTools(tools, (name) =>
        !catalogNames.has(name) && EXTENSION_CHAT_HIDDEN_TOOL_NAMES.has(name)
          ? `"${name}" is not available in this mode. It requires the Superagent Chrome Extension and is only active in chrome-extension chat mode. For extension-free Chrome automation, use control_chrome_cdp.`
          : undefined,
      );
    }

    // Rebuild if a hook refresh happened while async eligibility checks were running.
    if (getToolRegistryVersion() !== registryVersion) {
      this._activeToolsCache = null;
      return this.getActiveTools();
    }

    // Cache the complete authorized tool catalog, including agent-scoped discovery wrappers.
    this._activeToolsCache = { tools: [...tools], cachedAt: Date.now(), registryVersion, turnKey };
    return tools;
  }

  /**
   * Tools exposed to the model on this iteration. Execution authorization must
   * continue to use getActiveTools(), which returns the full authorized catalog.
   */
  public async getModelVisibleTools(authorizedTools?: Tool[]): Promise<Tool[]> {
    const tools = authorizedTools ?? await this.getActiveTools();
    if (this.tier === "single") {
      return this.toolDiscoveryState.getModelVisibleTools(tools);
    }
    return tools;
  }

  public isToolDiscovered(name: string): boolean {
    return this.toolDiscoveryState.hasDiscovered(name);
  }

  /** Names of tools successfully described in this session (still authorized). */
  public getDiscoveredToolNames(): string[] {
    return this.toolDiscoveryState.getDiscoveredNames();
  }

  public setMode(
    mode: import("./agent/ModeRouter.js").AgentMode,
    reason?: string
  ): { success: boolean; message: string; previousMode: string; newMode: string } {
    const previousMode = this.activeModeOverride || (
      this.currentClassification?.category === "conversation" || this.currentClassification?.category === "question"
        ? "ask"
        : "implement"
    );
    this.activeModeOverride = mode;
    this.initialMode = mode;
    this.initialModeSource = "override";
    this.initialModeReason = reason ?? "Manual mode override";
    this.initialPreferParallel = this.preferParallelOverride ?? false;
    this.initialPreferParallelReason = this.preferParallelOverride !== undefined ? "user-toggle" : "none";
    this._activeToolsCache = null;
    this.toolDiscoveryState.reset();

    let category: import("./requestClassifier.js").RequestCategory = "complex_task";
    if (mode === "ask") {
      category = "question";
    } else if (mode === "research") {
      category = "research";
    } else if (mode === "debug") {
      category = "debug";
    } else if (mode === "implement" || mode === "review") {
      category = "complex_task";
    }

    this.currentClassification = {
      category,
      confidence: "high",
      reason: reason || `Mode transitioned to '${mode}'`,
      heuristicOnly: true,
      classificationTokens: 0,
    };

    if (mode === "implement" || mode === "debug") {
      this.isSimpleTask = true;
      this.simpleTaskApproved = true;
    }

    this.writeToLogFile("INFO", `Active mode switched from '${previousMode}' to '${mode}'. Category set to '${category}'. Reason: ${reason || "none"}`);
    return {
      success: true,
      message: `Mode successfully switched to '${mode}'.`,
      previousMode,
      newMode: mode,
    };
  }

  public resolveHistoryFilePath(autoResume: boolean | string): string { return PathResolver.resolveHistoryFilePath(this, autoResume); }
  public getCurrentHistoryFilePath(): string { return PathResolver.getCurrentHistoryFilePath(this); }

  public getSessionId(): string {
    if (this.sessionId) return this.sessionId;
    const current = this.getCurrentHistoryFilePath();
    if (current) {
      this.sessionId = path.basename(current, ".json");
      return this.sessionId;
    }
    return "";
  }

  getConversationMessages(): Message[] { return this.conversation.getMessages(); }

  /** True when a surface-specific system prompt replaced the config prompt. */
  usesCustomSystemPrompt(): boolean { return Boolean(this.customSystemPrompt); }  async loadHistory(autoResume: boolean | string = false): Promise<void> { await HistoryManager.loadHistory(this, autoResume); }
  async loadHistoryFromPath(filePath: string): Promise<void> { await HistoryManager.loadHistoryFromPath(this, filePath); }
  async saveHistory(): Promise<void> { await HistoryManager.saveHistory(this); }
  saveHistorySync(): void { HistoryManager.saveHistorySync(this); }


  public getModel() {
    return getModelInstanceForTier(this.tier, this.delegationDepth, this.subagentType, true);
  }

  async sendMessage(userInput: string | import("./conversation.js").MessageContent, externalSignal?: AbortSignal): Promise<void> {
    if (this.isRunning || this.preparingMessage) {
      if (this.pendingMessagesQueue.length >= this.maxPendingMessages) {
        throw new Error("Chat queue is full (32 messages). Wait for processing or stop this session.");
      }
      this.pendingMessagesQueue.push(userInput);
      this.writeToLogFile("INFO", "Chat message queued in active session.");
      return;
    }
    if (externalSignal?.aborted) throw createAbortError("Agent operation aborted by caller.");
    // A new user turn starts here; steps are counted inside the turn (loop
    // iterations or the single fast-path model call).
    this.stepCount = 0;
    this.hasDelegatedThisTurn = false;
    this.parallelNudgeInjectedThisTurn = false;
    this.soloWorkStepsThisTurn = 0;
    this.lastFailureSignature = "";
    this.consecutiveSameFailureCount = 0;
    this.circuitBreakerNudgedSignatures.clear();
    this.preparingMessage = true;
    const generation = this.abortGeneration;
    let proceed: boolean;
    try {
      proceed = await agentLocalStorage.run(this, () =>
        runWithProgressCallback((ev: any) => this.onEvent(ev), () =>
          RequestProcessor.processRequest(this, userInput)
        )
      );
    } catch (error) {
      // A classifier/preprocessing exception must not strand subsequent input.
      if (generation === this.abortGeneration && this.pendingMessagesQueue.length) {
        const next = this.pendingMessagesQueue.shift()!;
        queueMicrotask(() => { void this.sendMessage(next).catch(() => {}); });
      }
      throw error;
    } finally {
      this.preparingMessage = false;
    }
    if (generation !== this.abortGeneration) {
      // Stop may arrive during classifier/preprocessing, before the model loop
      // exists. The UI still requires an explicit terminal lifecycle event.
      this.lastTaskOutcome = "task_aborted";
      this.writeToLogFile("INFO", `Turn aborted during preprocessing (${this.lastAbortReason ?? "unspecified"}).`);
      this.onEvent({ type: "text", content: "\n\n[Interrupted]" });
      this.onEvent({ type: "done" });
      return;
    }
    if (externalSignal?.aborted) throw createAbortError("Agent operation aborted by caller.");
    if (!proceed) {
      const next = this.pendingMessagesQueue.shift();
      if (next) queueMicrotask(() => { void this.sendMessage(next).catch(() => {}); });
      return;
    }

    // Keep described schemas for a continuation, but start independent tasks with
    // discovery-only visibility. RequestProcessor is the source of truth for its
    // existing continuation classification.
    // Discovered tool schemas persist for the lifetime of this Agent session.
    // Resetting per turn forced the model to re-describe tools it already had
    // visible. State is still cleared on dispose, registry change, and mode
    // change (see setMode), and pruned automatically when a tool leaves the
    // authorized catalog or its schema changes.

    this.isRunning = true;
    this.lastTaskOutcome = null;
    this.lastAbortReason = null;
    const messageAbortController = new AbortController();
    this.abortController = messageAbortController;
    const forwardExternalAbort = () => {
      this.lastAbortReason ??= "external abort signal";
      messageAbortController.abort();
    };
    if (externalSignal) {
      if (externalSignal.aborted) forwardExternalAbort();
      else externalSignal.addEventListener("abort", forwardExternalAbort, { once: true });
    }

    const taskSummary = typeof userInput === "string" ? userInput : "[multimodal message]";
    const taskStartedAt = Date.now();
    const taskEvidenceContext = {
      taskId: crypto.randomUUID(),
      sessionId: this.sessionId || `session-${taskStartedAt}`,
      workspace: this.workingDirectory || process.cwd(),
    };
    beginAgentTaskEvidence(this, taskEvidenceContext);
    const currentModelName = getTierModel("single", this.tier);

    // Capture the start event asynchronously, then await it before persisting the
    // terminal outcome. Selfdev remains non-blocking for the main task.
    const selfDevStartPromise = import("./selfdev/selfdevAgent.js").then(({ recordSelfDevEvent }) =>
      recordSelfDevEvent({
        ts: taskStartedAt,
        sessionId: taskEvidenceContext.sessionId,
        workspace: taskEvidenceContext.workspace,
        kind: "task_started",
        summary: `Task started: ${taskSummary.slice(0, 200)}`,
        tags: [this.tier, "single"],
        payload: { taskId: taskEvidenceContext.taskId },
      })
    ).catch(() => false);

    this.updateRootProcessActivity({
      isAgentRunning: true,
      currentStatus: "Thinking / Planning...",
      sessionId: this.sessionId,
      workingDirectory: this.workingDirectory || process.cwd(),
      model: currentModelName,
    });

    const signal = this.abortController?.signal;
    let taskOutcome: "task_completed" | "task_incomplete" | "task_failed" | "task_aborted" = "task_incomplete";
    let onAbort: (() => void) | undefined;
    const abortPromise = new Promise<never>((_, reject) => {
      onAbort = () => {
        const err = new Error("AbortError");
        err.name = "AbortError";
        reject(err);
      };
      if (signal?.aborted) {
        onAbort();
      } else {
        signal?.addEventListener("abort", onAbort);
      }
    });

    try {
      const loopOutcome = await Promise.race([
        agentLocalStorage.run(this, () => this.runAgentLoop()),
        abortPromise
      ]);
      taskOutcome = loopOutcome === "completed" ? "task_completed" : "task_incomplete";
    } catch (err: unknown) {
      if (err instanceof Error && err.name === "AbortError") {
        taskOutcome = "task_aborted";
        this.onEvent({ type: "text", content: "\n\n[Interrupted]" });
        await this.saveHistory();
      } else {
        taskOutcome = "task_failed";
        const message = `Fatal error: ${formatError(err)}`;
        this.writeToLogFile("AGENT_ERROR", message);
        this.onEvent({ type: "text", content: `\n\n❌ [ERROR] ${message}\n` });
        this.onEvent({ type: "error", message });
        this.conversation.addMessage({
          role: "system",
          content: `[ERROR] ${message}`,
          timestamp: Date.now(),
        });
        await this.saveHistory();

      }
    } finally {
      this.lastTaskOutcome = taskOutcome;
      if (signal && onAbort) {
        signal.removeEventListener("abort", onAbort);
      }
      if (externalSignal) externalSignal.removeEventListener("abort", forwardExternalAbort);
      this.flushTextLogBuffer();
      this.isRunning = false;
      this.abortController = null;

      // Selfdev is a detached sidecar: its storage latency must not delay the
      // user's task. Within the sidecar, wait for task_started before terminal
      // persistence, then distill only if the terminal event was recorded.
      void import("./selfdev/selfdevAgent.js").then(async ({ recordSelfDevEvent, maybeAutoDistill }) => {
        const ws = taskEvidenceContext.workspace;
        await selfDevStartPromise;
        const evidenceIds = await finishAgentTaskEvidence(this);
        const terminalRecorded = await recordSelfDevEvent({
          // Keep task history deterministically ordered even when a task finishes
          // within the same wall-clock millisecond as it started.
          ts: Math.max(Date.now(), taskStartedAt + 1),
          sessionId: taskEvidenceContext.sessionId,
          workspace: ws,
          kind: taskOutcome,
          summary: taskOutcome === "task_completed"
            ? `Task completed: ${taskSummary.slice(0, 200)}`
            : taskOutcome === "task_incomplete"
              ? `Task incomplete: ${taskSummary.slice(0, 200)}`
              : taskOutcome === "task_failed"
                ? `Task failed: ${taskSummary.slice(0, 200)}`
                : `Task interrupted: ${taskSummary.slice(0, 200)}`,
          tags: [this.tier, "single", taskOutcome],
          evidence: evidenceIds,
          payload: { taskId: taskEvidenceContext.taskId, outcome: taskOutcome, ...(taskOutcome === "task_aborted" ? { abortReason: this.lastAbortReason ?? "unspecified" } : {}) },
        });
        if (terminalRecorded && taskOutcome === "task_completed") {
          void maybeAutoDistill(ws).catch(() => {});
        }
      }).catch(() => {
        // Selfdev is an optional learning sidecar; it cannot fail the main task.
      });

      this.updateRootProcessActivity({
        isAgentRunning: false,
        currentTool: undefined,
        currentStatus: "Idle",
      });

      if (this.pendingMessagesQueue.length > 0) {
        const queued = this.pendingMessagesQueue.shift()!;
        const logText = typeof queued === "string" ? queued : "[multimodal message]";
        this.writeToLogFile("INFO", `Auto-sending queued message: "${logText.substring(0, 80)}..."`);
        this.onEvent({ type: "text", content: "\n[SYS] Resuming with queued approval message...\n" });
        await this.sendMessage(queued);
      } else {
        this.onEvent({ type: "done" });
      }
    }
  }


  private async runAgentLoop(): Promise<"completed" | "incomplete"> {
    this.textOnlyContinuationNudges = 0;
    this.pendingParentApprovalContinuation = null;
    this.lastToolProgressSignature = "";
    this.loopProgressGuard.reset();
    this.advisor.reset();
    // Sync advisor thresholds/flags from live config so runtime changes take effect
    this.advisor.syncSettings(getSettings());
    const signal = this.abortController?.signal;
    const activeGoal = this.goalMode;
    const activeAutonomous = this.isAutonomous;
    const isGoalMode = Boolean(activeGoal || activeAutonomous);
    let goalStatus: Extract<AgentEvent, { type: "goal_done" }>["status"] = "maxed";
    // Fail closed: hitting a limit or stopping without
    // an explicit terminal iteration is not a verified task completion.
    let completion: "completed" | "incomplete" = "incomplete";
    const configuredMax = getSettings().maxIterations;
    // 0 or unset = unlimited; only an explicit positive value caps the loop.
    const defaultMax = configuredMax && configuredMax > 0 ? configuredMax : Infinity;
    const maxIterations = isGoalMode ? this.goalMaxIterations : defaultMax;
    const maxIterationsStr = maxIterations === Infinity ? "unlimited" : maxIterations.toString();
    let continueCount = 0;
    const maxContinues = isGoalMode ? 10 : 3;
    try {
      for (let i = 0; i < maxIterations; i++) {
        if (signal?.aborted) {
          const err = new Error("AbortError");
          err.name = "AbortError";
          throw err;
        }

        while (this.isPaused && !signal?.aborted) {
          await new Promise((resolve) => setTimeout(resolve, 300));
        }
        if (signal?.aborted) {
          const err = new Error("AbortError");
          err.name = "AbortError";
          throw err;
        }

        this.stepCount++;
        // Runtime preferParallel nudges: transient system messages appended to
        // the conversation (never the stable system-prompt prefix), discarded
        // by RequestProcessor at the next user turn. At most once per turn each.
        if (
          shouldInjectParallelNudge({
            preferParallel: this.initialPreferParallel ?? false,
            stepsThisTurn: this.soloWorkStepsThisTurn,
            hasDelegatedThisTurn: this.hasDelegatedThisTurn,
            alreadyNudged: this.parallelNudgeInjectedThisTurn,
          })
        ) {
          this.parallelNudgeInjectedThisTurn = true;
          this.conversation.addMessage({ role: "system", content: PARALLEL_NUDGE_MESSAGE, timestamp: Date.now() });
          this.writeToLogFile("INFO", "Injected parallel-execution nudge (preferParallel turn, no delegation yet).");
        }
        if (
          shouldInjectCircuitBreakerNudge({
            consecutiveSameFailureCount: this.consecutiveSameFailureCount,
            alreadyNudgedForSignature: this.circuitBreakerNudgedSignatures.has(this.lastFailureSignature),
          })
        ) {
          this.circuitBreakerNudgedSignatures.add(this.lastFailureSignature);
          this.conversation.addMessage({ role: "system", content: CIRCUIT_BREAKER_NUDGE_MESSAGE, timestamp: Date.now() });
          this.writeToLogFile("INFO", `Injected circuit-breaker nudge (repeated failure: ${this.lastFailureSignature}).`);
        }
        const iteration = await LoopIterationProcessor.processIteration(this, i, maxIterations, signal);
        if (iteration.shouldBreak) {
          goalStatus = iteration.goalStatus ?? "incomplete";
          const terminalError = goalStatus === "error" || goalStatus === "aborted";
          completion = !terminalError && !iteration.taskIncomplete && !signal?.aborted
            && (!isGoalMode || goalStatus === "complete")
            ? "completed"
            : "incomplete";
          break;
        }
        if (i === maxIterations - 1) {
          if (continueCount >= maxContinues) {
            const stopMsg = isGoalMode
              ? `\n\n⚠️ [GOAL MODE: Reached maximum auto-continue limit (${maxContinues}x). Stopping to prevent infinite loop. Your goal was: "${this.goalMode || "autonomous execution"}". You can continue with '/resume'.]\n`
              : `\n\n⚠️ [System Warning: Reached maximum iteration limit and maximum auto-continues (${maxContinues}). Stopping to prevent infinite loop. You can continue the session by sending a message or running '/resume'.]\n`;
            this.onEvent({ type: "text", content: stopMsg });
          } else if (isGoalMode) {
            continueCount++;
            this.onEvent({
              type: "text",
              content: `\n\n🎯 [GOAL MODE: Auto-continuing iteration block ${continueCount}/${maxContinues} to achieve goal: "${this.goalMode || "autonomous execution"}"]\n`,
            });
            i = -1;
            continue;
          } else {
            try {
              const selected = await this.onQuestion(
                `Reached maximum iteration limit of ${maxIterations} steps. The task may be incomplete. Would you like to continue for another ${maxIterations} steps?`,
                ["Yes, continue", "No, stop here"]
              );
              if (selected === "Yes, continue") {
                continueCount++;
                i = -1;
                continue;
              }
            } catch (err) {
              this.onEvent({
                type: "text",
                content: `\n\n⚠️ [System Warning: Reached maximum iteration limit of ${maxIterations} steps. The task may be incomplete. You can continue the session by sending a message or running '/resume'.]\n`
              });
            }
          }
        }
      }
    } catch (error) {
      goalStatus = signal?.aborted || (error instanceof Error && error.name === "AbortError")
        ? "aborted" : "error";
      throw error;
    } finally {
      if (signal?.aborted) {
        goalStatus = "aborted";
        completion = "incomplete";
      }
      if (isGoalMode) {
        this.goalMode = null;
        this.isAutonomous = false;
        this.goalMaxIterations = DEFAULT_GOAL_MAX_ITERATIONS;
      }
      let finalSummary = "Agent has finished executing. Check the output above for GOAL_COMPLETE or GOAL_PARTIAL status.";
      if (!process.env.VITEST && getSettings().enablePostTurnSummary === true && !signal?.aborted && goalStatus !== "aborted" && goalStatus !== "error") {
        try {
          const messages = this.conversation.getMessages();
          if (messages.length > 0) {
            const lastUserIdx = messages.map(m => m.role).lastIndexOf("user");
            const sessionMsgs = lastUserIdx >= 0 ? messages.slice(lastUserIdx) : messages;
            const toolWork = sessionMsgs.some(message => message.role === "tool" || !!message.toolCalls?.length);
            const multipleAnswers = sessionMsgs.filter(message => message.role === "assistant").length > 1;
            // Skip the redundant LLM summary for a short text-only answer.
            if (toolWork || multipleAnswers) {
              this.writeToLogFile("INFO", "Generating execution summary for log...");
              const sumSignal = AbortSignal.timeout(5000);
              HistoryCompactor.summarizeMessages(this, sessionMsgs, sumSignal)
                .then(summary => {
                  this.writeToLogFile("SUMMARY", summary);
                })
                .catch(sumErr => {
                  this.writeToLogFile("WARN", `Failed to generate execution summary for log: ${sumErr.message}`);
                });
            }
          }
        } catch (sumErr: any) {
          this.writeToLogFile("WARN", `Failed to generate execution summary for log: ${sumErr.message}`);
        }
      }

      if (activeGoal || activeAutonomous) {
        this.onEvent({
          type: "goal_done",
          goal: activeGoal || "autonomous execution",
          status: goalStatus,
          summary: finalSummary,
        });
      }
    }
    return completion;
  }

  /**
   * Lightweight response path for high-confidence conversational messages.
   *
   * Bypasses the full agent loop (workspace discovery, tool loading, plan injection,
   * rate limiter acquire, concurrency limiter acquire) and calls streamText directly
   * with a minimal system prompt and current conversation history.
   *
   * Activated only when: category=conversation AND confidence=high AND tier=single.
   */
  private async runConversationFastPath(
    userInput: string | import("./conversation.js").MessageContent
  ): Promise<void> {
    const { FastPath } = await import("./agent/FastPath.js");
    await FastPath.runConversationFastPath(this, userInput);
  }

  public modelSupportsVision(modelName: string): boolean {
    return new MessageBuilder().modelSupportsVision(modelName, this);
  }

  public buildMessages(supportsNativeTools = true): CoreMessage[] {
    return new MessageBuilder().buildMessages(this, supportsNativeTools);
  }



  async compactHistoryIfNeeded(signal?: AbortSignal, force: boolean = false, tokenBudget?: number, byteBudget?: number): Promise<void> {
    await this.ensureContextManager();
    const contextManager = this.conversation.getContextManager();

    if (contextManager) {
      await HistoryCompactor.contextManagerCompact(this, signal, force, tokenBudget, byteBudget);
      return;
    }

    await HistoryCompactor.legacyCompactHistory(this, signal, force, tokenBudget, byteBudget);
  }

  private async ensureContextManager(): Promise<void> {
    if (this.conversation.hasContextManager()) return;
    if (this.contextManagerInitFailed) return;

    try {
      await this.initContextManager();
    } catch (err) {
      this.contextManagerInitFailed = true;
      this.writeToLogFile("WARN", `ContextManager init failed permanently: ${(err as Error).message}`);
    }
  }

  public async delayWithCountdown(attempt: number, delayMs: number, signal?: AbortSignal): Promise<void> {
    const delaySec = Math.ceil(delayMs / 1000);
    for (let sec = delaySec; sec > 0; sec--) {
      if (signal?.aborted) {
        const err = new Error("The operation was aborted.");
        err.name = "AbortError";
        throw err;
      }
      this.onEvent({ type: "text", content: `\rRetrying in ${sec}s... ` });
      
      await new Promise<void>((resolve, reject) => {
        if (signal?.aborted) {
          const err = new Error("The operation was aborted.");
          err.name = "AbortError";
          reject(err);
          return;
        }
        
        const timeout = setTimeout(() => {
          if (signal) {
            signal.removeEventListener("abort", onAbort);
          }
          resolve();
        }, 1000);
        
        const onAbort = () => {
          clearTimeout(timeout);
          const err = new Error("The operation was aborted.");
          err.name = "AbortError";
          reject(err);
        };
        
        if (signal) {
          signal.addEventListener("abort", onAbort);
        }
      });
    }
    this.onEvent({ type: "text", content: `\r\n` });
  }

  pause(): void {
    this.isPaused = true;
    this.onEvent({ type: "text", content: "\n[SYS] Process execution paused.\n" });
    this.updateRootProcessActivity({ currentStatus: "Paused" });
  }

  resume(): void {
    this.isPaused = false;
    this.onEvent({ type: "text", content: "\n[SYS] Process execution resumed.\n" });
    this.updateRootProcessActivity({ currentStatus: "Active" });
  }

  abort(reason?: string): void {
    this.isPaused = false;
    this.lastAbortReason = reason ?? "unspecified";
    if (this.isRunning || this.preparingMessage) {
      this.writeToLogFile("INFO", `Turn aborted (${this.lastAbortReason}).`);
    }
    this.abortGeneration++;
    if (this.isRunning) {
      this.wasRunningBeforeAbort = true;
      setTimeout(() => {
        this.wasRunningBeforeAbort = false;
      }, 200);
    }
    // Preserve the busy flag until this turn's finally block finishes.
    // NOTE: do NOT clear pendingMessagesQueue here. The insert flow queues the
    // new message first and then aborts the current run so it can be picked up
    // by the finally-block drain; clearing the queue would silently drop it.
    this.abortController?.abort();
    // Global remote-task and Muse cancellation belong to their own owner-aware
    // controllers; aborting one chat must not terminate another chat's tasks.
  }

  public getAbortSignal(): AbortSignal | undefined {
    return this.abortController?.signal;
  }

  queueMessage(message: string | import("./conversation.js").MessageContent): void {
    if (this.pendingMessagesQueue.length >= this.maxPendingMessages) {
      throw new Error("Chat queue is full (32 messages).");
    }
    this.pendingMessagesQueue.push(message);
  }

  async clearHistory(): Promise<void> {
    await HistoryManager.clearHistory(this);
  }


  public autoCheckpoint(label: string): void {
    const now = Date.now();
    if (now - this.lastAutoCheckpointAt < Agent.AUTO_CHECKPOINT_COOLDOWN_MS) return;
    this.lastAutoCheckpointAt = now;

    const sessionFilePath = this.getCurrentHistoryFilePath();
    const messages = this.conversation.getMessages();
    const name = `Auto: ${label} at ${new Date(now).toLocaleTimeString()}`;

    createCheckpoint(sessionFilePath, name, messages, this.workingDirectory)
      .then((checkpoint) => {
        this.writeToLogFile("INFO", `Auto-checkpoint created: "${name}"`);
        this.onEvent({ type: "checkpoint_auto", name: checkpoint.name, id: checkpoint.id });
      })
      .catch((err: any) => {
        this.writeToLogFile("WARN", `Auto-checkpoint failed: ${err.message}`);
      });
  }

  public resetInternalState(): void {
    this.textLogBuffer = "";
    this.pendingMessagesQueue = [];
    this.lastSpeed = null;
    this.wasRunningBeforeAbort = false;
    this.isRunning = false;
    this.abortController = null;
    this.lastAutoCheckpointAt = 0;
    this._activeToolsCache = null;
  }

  public async prepopulateRmemoryContext(): Promise<void> {
    await HistoryCompactor.prepopulateRmemoryContext(this);
  }


  getHistory(): Conversation {
    return this.conversation;
  }

  getContextManager() {
    return this.conversation.getContextManager();
  }

  isAgentRunning(): boolean {
    return this.isRunning || this.preparingMessage;
  }
}
