import { EventEmitter } from "events";
import { Message, contentToString } from "../conversation.js";
import { TokenTracker, TokenBreakdown } from "./TokenTracker.js";
import {
  CompactionStrategy,
  CompactionResult,
  CompactionContext,
  CompactionOptions,
} from "./CompactionStrategy.js";
import { SummarizationStrategy } from "./strategies/SummarizationStrategy.js";
import { SemanticAnalyzer } from "./SemanticAnalyzer.js";
import { CompactionHistory } from "./CompactionHistory.js";
import { getSettings } from "../config/jsonConfig.js";
import { computeCompactionThreshold } from "./compactionThreshold.js";
import { isCompactionSummaryText } from "./CompactionStrategy.js";
import { ContextContinuityStore, validateCompaction, preserveContextFacts } from "./ContextContinuity.js";

export type ContextState =
  | "IDLE"
  | "CHECKING"
  | "COMPACTING"
  | "VALIDATING"
  | "FAILED"
  | "RECOVERING";

export interface ContextManagerConfig {
  model: string;
  contextWindowLimit: number;
  /** Working-set cap for compaction; 0/undefined derives it from the window. */
  contextWorkingLimit?: number;
  historyFilePath?: string;
  llmModel?: any;
  abortSignal?: AbortSignal;
}

export interface CompactionDecision {
  shouldCompact: boolean;
  reason: string;
  urgency?: "normal" | "critical";
  recommendedStrategy?: CompactionStrategy;
}

/** Latency and shape of the most recent compaction, for /context telemetry. */
export interface CompactionTelemetry {
  strategy: string;
  at: number;
  durationMs: number;
  tokensBefore: number;
  tokensAfter: number;
  messagesBefore: number;
  messagesAfter: number;
  summaryChunks?: number;
  summaryMs?: number;
  usedFallback?: boolean;
  emergency?: boolean;
}

export class ContextManager {
  private state: ContextState = "IDLE";
  private tokenTracker: TokenTracker;
  private strategies: CompactionStrategy[];
  private semanticAnalyzer: SemanticAnalyzer;
  private history: CompactionHistory;
  private eventEmitter: EventEmitter;
  private config: ContextManagerConfig;
  private readonly continuity: ContextContinuityStore;
  private lastQualityScore = 100;
  /** Provider-usage / estimate ratio learned from real prompt token counts. */
  private calibrationRatio = 1;
  /** Estimated prompt size recorded before the last request. */
  private lastPromptEstimateTokens = 0;
  /** Live override set by /setting-context-working; 0 falls back to config. */
  private workingLimitOverride = 0;
  private lastCompactionInfo: CompactionTelemetry | null = null;
  private llmModel?: any;
  /**
   * Raw-size fingerprint (live + stripped, calibrated) of the transcript
   * right after the last successful compaction. Prevents re-fire loops when
   * stripped previews kept in the window keep the raw decision size above
   * the fire point although the live prompt is already small.
   */
  private lastCompactionFingerprint: { rawTotal: number; messageCount: number } | null = null;

  constructor(config: ContextManagerConfig) {
    this.config = config;
    this.continuity = new ContextContinuityStore(config.historyFilePath);
    this.tokenTracker = new TokenTracker(config.model);
    this.semanticAnalyzer = new SemanticAnalyzer();
    this.history = new CompactionHistory();
    this.eventEmitter = new EventEmitter();

    this.llmModel = config.llmModel;
    const summarizationStrategy = new SummarizationStrategy({
      model: config.llmModel,
      abortSignal: config.abortSignal,
    });

    this.strategies = [summarizationStrategy];
  }

  getContinuity(): ContextContinuityStore { return this.continuity; }
  getQualityScore(): number { return this.lastQualityScore; }
  getAdaptiveThreshold(): number { return this.calculateThreshold(); }

  /**
   * Record the prompt size estimated before a request. The next provider usage
   * sample is compared against it to calibrate the tokenizer.
   */
  recordPromptEstimate(tokens: number): void {
    if (tokens > 0) this.lastPromptEstimateTokens = tokens;
  }

  /**
   * Learn the ratio between the provider's real prompt tokens and the local
   * estimate. An EMA keeps one noisy sample from moving the threshold.
   */
  recordActualPromptUsage(actualPromptTokens: number): void {
    if (!(actualPromptTokens > 0) || this.lastPromptEstimateTokens <= 0) return;
    const observed = actualPromptTokens / this.lastPromptEstimateTokens;
    if (!Number.isFinite(observed) || observed <= 0) return;
    const clamped = Math.min(2, Math.max(0.5, observed));
    this.calibrationRatio = this.calibrationRatio * 0.7 + clamped * 0.3;
  }

  /** Applied to transcript estimates before the compaction decision. */
  getCalibrationRatio(): number { return this.calibrationRatio; }

  /** Shape and latency of the most recent compaction, or null before the first one. */
  getLastCompactionTelemetry(): CompactionTelemetry | null {
    return this.lastCompactionInfo ? { ...this.lastCompactionInfo } : null;
  }

  /** Live working-set override; 0 restores config/settings/auto behaviour. */
  setWorkingLimit(tokens: number): void {
    this.workingLimitOverride = tokens > 0 ? Math.floor(tokens) : 0;
    this.lastCompactionFingerprint = null;
  }

  setLLMModel(model: any, abortSignal?: AbortSignal): void {
    this.llmModel = model;
    const strategy = this.strategies.find((item) => item.name === "summarization");
    if (strategy && typeof (strategy as any).setConfig === "function") {
      (strategy as SummarizationStrategy).setConfig({ model, abortSignal });
    }
  }

  /** Current LLM model handed to the summarization strategy (if any). */
  getLLMModel(): any {
    return this.llmModel;
  }

  shouldCompact(messages: Message[]): CompactionDecision {
    const breakdown = this.tokenTracker.estimateTokensForAll(messages);
    // Estimator drift is applied here so a model whose tokenizer differs from
    // cl100k_base compacts on the calibrated size, not the optimistic one.
    // Stripped tokens count toward the decision size: Conversation truncates
    // aging tool results to previews, which would otherwise pin the live
    // estimate below every threshold and disable compaction for the whole
    // session (the prompt sent stays stripped — only the decision uses raw).
    const totalTokens = Math.round((breakdown.total + breakdown.strippedTokens) * this.calibrationRatio);
    // Only role:"tool" messages own their results (TokenTracker dedups the
    // legacy assistant-role copies); counting those here fired the 0.85x
    // cut on content the token accounting ignores.
    const toolHeavy = messages.some((m) => m.role === "tool" && m.toolResults?.some((t) => t.result.length > 16000));
    const threshold = Math.floor(this.calculateThreshold() * (toolHeavy ? 0.85 : 1));

    // Re-fire guard: strategies size their keep-window on live tokens, so
    // stripped previews retained after a compaction can keep the raw
    // decision size pinned above the fire point and re-trigger compaction
    // on every iteration. If barely anything was added since the last
    // successful compaction and the raw size did not materially grow past
    // it, treat the transcript as already compacted. Explicit
    // force/tokenBudget callers (overflow retries, pre-flights) bypass
    // this decision entirely, so provider-overflow recovery is unaffected.
    if (this.lastCompactionFingerprint) {
      const fp = this.lastCompactionFingerprint;
      const barelyGrown = messages.length <= fp.messageCount + 2;
      if (barelyGrown && totalTokens <= Math.round(fp.rawTotal * 1.02)) {
        return { shouldCompact: false, reason: "post-compaction-unchanged" };
      }
    }

    if (totalTokens < threshold * 0.8) {
      return { shouldCompact: false, reason: "below-threshold" };
    }

    if (totalTokens >= threshold) {
      const urgency: "normal" | "critical" =
        totalTokens > threshold * 1.2 ? "critical" : "normal";

      return {
        shouldCompact: true,
        reason: `threshold-exceeded (${totalTokens} >= ${threshold})`,
        urgency,
        recommendedStrategy: this.selectStrategy(messages),
      };
    }

    // Pre-emptive band (80–100% of threshold): a single tool-heavy turn can
    // add hundreds of thousands of tokens between checks, so compacting at
    // 85% keeps the summarizer fed with a bounded, recent history instead
    // of an overshot one. The 80% floor above still avoids churn.
    if (totalTokens >= threshold * 0.85) {
      return {
        shouldCompact: true,
        reason: `approaching-threshold (${totalTokens} >= ${Math.floor(threshold * 0.85)})`,
        urgency: "normal",
        recommendedStrategy: this.selectStrategy(messages),
      };
    }

    return { shouldCompact: false, reason: "approaching-threshold" };
  }

  async compact(
    messages: Message[],
    strategy?: CompactionStrategy,
    abortSignal?: AbortSignal,
    options?: Partial<CompactionOptions>
  ): Promise<CompactionResult> {
    if (abortSignal?.aborted) {
      const error = new Error("Compaction cancelled");
      error.name = "AbortError";
      throw error;
    }
    if (this.state !== "IDLE") {
      const error = new Error("Compaction already in progress");
      error.name = "CompactionBusyError";
      throw error;
    }
    const startedAt = Date.now();
    this.setState("CHECKING");

    try {
      const selectedStrategy = strategy || this.selectStrategy(messages);

      const context = this.buildCompactionContext(messages);
      if (!selectedStrategy.canHandle(context)) {
        throw new Error(
          `Strategy ${selectedStrategy.name} cannot handle current context`
        );
      }

      this.setState("COMPACTING");
      this.emit("compaction:start", { strategy: selectedStrategy.name });

      const defaultBudget = this.calculateThreshold();

      const result = await selectedStrategy.execute(messages, {
        tokenBudget: options?.tokenBudget ?? defaultBudget,
        byteBudget: options?.byteBudget,
        preserveRecent: options?.preserveRecent,
        abortSignal: options?.abortSignal ?? abortSignal,
        modelName: options?.modelName ?? this.config.model,
      });
      if (abortSignal?.aborted) {
        const error = new Error("Compaction cancelled");
        error.name = "AbortError";
        throw error;
      }

      this.setState("VALIDATING");
      this.validateResult(result);
      result.messages = preserveContextFacts(messages, result.messages);
      // Feed the same verified context forward to workspace/session summarization.
      const annotated = result.messages.find((m) => isCompactionSummaryText(contentToString(m.content)));
      if (annotated) result.metadata.summary = contentToString(annotated.content).slice(0, 8000);
      const quality = validateCompaction(messages, result.messages);
      this.lastQualityScore = quality.score;
      if (!quality.passed) throw new Error("Compaction quality gate failed: " + quality.missing.join(", "));
      result.metadata.quality = quality;
      result.metadata.checkpoint = this.continuity.preview(messages).checkpoint;

      const tokensBefore = this.tokenTracker.estimateTokensForAll(messages).total;
      const breakdownAfter = this.tokenTracker.estimateTokensForAll(result.messages);
      const tokensAfter = breakdownAfter.total;

      const snapshot = this.continuity.capture(messages, tokensBefore);
      result.metadata.snapshotId = snapshot.messages.length ? snapshot.id : undefined;
      this.lastCompactionInfo = {
        strategy: selectedStrategy.name,
        at: Date.now(),
        durationMs: Date.now() - startedAt,
        tokensBefore,
        tokensAfter,
        messagesBefore: messages.length,
        messagesAfter: result.messages.length,
        summaryChunks:
          typeof result.metadata.summaryChunks === "number" ? result.metadata.summaryChunks : undefined,
        summaryMs:
          typeof result.metadata.summaryMs === "number" ? result.metadata.summaryMs : undefined,
        usedFallback: !!result.metadata.usedFallback,
      };
      this.lastCompactionFingerprint = {
        rawTotal: Math.round((breakdownAfter.total + breakdownAfter.strippedTokens) * this.calibrationRatio),
        messageCount: result.messages.length,
      };
      // Post-condition: keep-math targets ~75% of budget, but summary
      // overshoot or fact appends can still leave the raw decision size
      // above threshold. Surface it instead of silently re-firing.
      if (this.lastCompactionFingerprint.rawTotal > this.calculateThreshold()) {
        result.metadata.postCompactionRawOverThreshold = true;
        this.emit("compaction:oversized", {
          strategy: selectedStrategy.name,
          rawTotal: this.lastCompactionFingerprint.rawTotal,
          threshold: this.calculateThreshold(),
        });
      }
      result.metadata.pendingPersistence = {
        event: {
          id: this.generateId(),
          timestamp: Date.now(),
          strategy: selectedStrategy.name,
          messagesBefore: messages.length,
          messagesAfter: result.messages.length,
          tokensBefore,
          tokensAfter,
          summary: result.metadata.summary,
          reason: "threshold",
        },
        durationMs: Date.now() - startedAt,
        quality: quality.score,
        fallback: !!result.metadata.usedFallback,
      };
      // The caller must persist the new transcript before confirming this event.
      this.setState("IDLE");
      return result;
    } catch (error) {
      this.setState("FAILED");
      this.continuity.failure();
      this.emit("compaction:fail", error);
      throw error;
    } finally {
      this.setState("IDLE");
    }
  }

  /** A result is only successful after the caller has durably saved the session. */
  async confirmPersistedCompaction(result: CompactionResult): Promise<void> {
    const pending = result.metadata.pendingPersistence;
    if (!pending) return;
    delete result.metadata.pendingPersistence;
    await this.history.record(pending.event);
    const { event } = pending;
    this.continuity.record(event.strategy, pending.durationMs,
      event.tokensBefore, event.tokensAfter, pending.quality, pending.fallback);
    if (result.metadata.checkpoint) {
      this.continuity.commitCheckpoint(result.metadata.checkpoint);
    }
    this.emit("compaction:complete", {
      strategy: event.strategy, tokensBefore: event.tokensBefore,
      tokensAfter: event.tokensAfter, messagesBefore: event.messagesBefore,
      messagesAfter: event.messagesAfter, metadata: result.metadata,
    });
    if (event.summary) {
      import("../workspaceSummary.js")
        .then(({ saveWorkspaceSummary }) => saveWorkspaceSummary({ summary: event.summary }))
        .catch(() => {});
    }
  }

  getState(): ContextState {
    return this.state;
  }

  on(
    event: "compaction:start" | "compaction:complete" | "compaction:fail",
    handler: (...args: any[]) => void
  ): void {
    this.eventEmitter.on(event, handler);
  }

  off(
    event: "compaction:start" | "compaction:complete" | "compaction:fail",
    handler: (...args: any[]) => void
  ): void {
    this.eventEmitter.off(event, handler);
  }

  setThreshold(threshold: number | "auto"): void {
    if (threshold !== "auto") {
      this.config.contextWindowLimit = threshold;
    }
  }

  setModel(model: string): void {
    if (model !== this.config.model) {
      // A different tokenizer invalidates the learned ratio.
      this.calibrationRatio = 1;
      this.lastPromptEstimateTokens = 0;
      this.lastCompactionFingerprint = null;
    }
    this.config.model = model;
    this.tokenTracker.setModel(model);
  }

  getHistory() {
    return this.history.getHistory();
  }

  getTokenTracker(): TokenTracker {
    return this.tokenTracker;
  }

  getSemanticAnalyzer(): SemanticAnalyzer {
    return this.semanticAnalyzer;
  }

  estimateTokensForAll(messages: Message[]): TokenBreakdown {
    return this.tokenTracker.estimateTokensForAll(messages);
  }

  estimateTokens(message: Message): number {
    return this.tokenTracker.estimateTokens(message);
  }

  private calculateThreshold(): number {
    const modelLimit = this.config.contextWindowLimit || 128000;
    const isAnthropic = this.config.model.includes("claude");
    const reserve = this.continuity.getMetrics().latest?.fallback ? 0.9 : 1;

    let settingsWorkingLimit = 0;
    try {
      settingsWorkingLimit = getSettings().contextWorkingLimit ?? 0;
    } catch {}

    return computeCompactionThreshold({
      modelLimit,
      isAnthropic,
      // Live override > explicit config > persisted setting > auto.
      workingLimit:
        this.workingLimitOverride ||
        this.config.contextWorkingLimit ||
        settingsWorkingLimit,
      reserve,
    });
  }

  private selectStrategy(messages: Message[]): CompactionStrategy {
    const context = this.buildCompactionContext(messages);

    // Automatic path uses AI summarization.
    for (const strategy of this.strategies) {
      if (strategy.canHandle(context)) {
        return strategy;
      }
    }

    return this.strategies[this.strategies.length - 1];
  }

  private buildCompactionContext(messages: Message[]): CompactionContext {
    return {
      messages,
      tokenBudget: this.calculateThreshold(),
    };
  }

  private validateResult(result: CompactionResult): void {
    if (!result.messages || result.messages.length === 0) {
      throw new Error("Compaction result has no messages");
    }

    if (!result.metadata || !result.metadata.strategy) {
      throw new Error("Compaction result missing metadata");
    }
  }

  private setState(state: ContextState): void {
    const prevState = this.state;
    this.state = state;
    this.emit("state:change", { from: prevState, to: state });
  }

  private emit(event: string, ...args: any[]): void {
    this.eventEmitter.emit(event, ...args);
  }

  private generateId(): string {
    return `compact-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
  }

  public dispose(): void {
    this.eventEmitter.removeAllListeners();
  }
}
