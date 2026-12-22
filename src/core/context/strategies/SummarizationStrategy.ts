import {
  CompactionStrategy,
  CompactionContext,
  CompactionResult,
  CompactionOptions,
  CompactionCost,
  estimateTokensCached,
  isCompactionSummaryText,
} from "../CompactionStrategy.js";
import { Message, contentToString } from "../../conversation.js";
import { TokenTracker } from "../TokenTracker.js";
import { selectRecentKeepCount } from "../messageRetention.js";
import { summarizeMessagesChunked, type ChunkedSummaryResult } from "./summarizeChunked.js";

export interface SummarizationConfig {
  model?: any;
  abortSignal?: AbortSignal;
}

export class SummarizationStrategy implements CompactionStrategy {
  name = "summarization";
  private config?: SummarizationConfig;

  constructor(config?: SummarizationConfig) {
    this.config = config;
  }

  setConfig(config: SummarizationConfig): void {
    this.config = config;
  }

  canHandle(context: CompactionContext): boolean {
    return true;
  }

  async execute(
    messages: Message[],
    options: CompactionOptions
  ): Promise<CompactionResult> {
    const preserveRecent = options.preserveRecent || 20;
    const tokenBudget = options.tokenBudget || 0;
    const abortSignal = options.abortSignal ?? this.config?.abortSignal;
    const tracker = tokenBudget > 0 ? new TokenTracker(options.modelName || "") : null;
    if (tracker) await tracker.ensureEncoder();

    // Roll old summaries into the next summary exactly once (even if they
    // occurred within the "recent" window). Never lose or stack them.
    const previousSummaries = messages.filter((m) =>
      isCompactionSummaryText(contentToString(m.content))
    );
    const filteredMessages = messages.filter((m) =>
      !isCompactionSummaryText(contentToString(m.content))
    );

    // Retention budgets count stripped (previewed-away) tokens too, so a
    // kept window of tool previews cannot look artificially small next to
    // the raw decision size shouldCompact uses.
    const estRaw = (m: Message) => tracker ? tracker.estimateTokens(m) + tracker.estimateStrippedTokens(m) : 0;

    let keepIndex: number;
    if (tracker) {
      // Keep as much recent raw history as the budget affords instead of a
      // fixed 20 messages, so a large window is not compacted down to a stub.
      const totalTokens = messages.reduce((sum, m) => sum + estRaw(m), 0);
      const summaryOverhead = 4000;
      const keepBudget = Math.max(0, Math.floor(tokenBudget * 0.75) - summaryOverhead);
      const keepCount =
        totalTokens > tokenBudget
          ? selectRecentKeepCount(
              filteredMessages,
              estRaw,
              preserveRecent,
              keepBudget
            )
          : Math.min(preserveRecent, filteredMessages.length);
      keepIndex = Math.max(0, filteredMessages.length - keepCount);
    } else {
      keepIndex = Math.max(0, filteredMessages.length - preserveRecent);
    }
    while (keepIndex < filteredMessages.length && filteredMessages[keepIndex]?.role === "tool") {
      keepIndex++;
    }
    let toSummarize = [...previousSummaries, ...filteredMessages.slice(0, keepIndex)];
    let toKeep = filteredMessages.slice(keepIndex);

    // Enforce token budget: reduce preserved messages if they exceed budget
    if (tracker) {
      const summaryOverhead = 4000; // estimated token budget for the summary message
      const keepBudget = Math.floor(tokenBudget * 0.75) - summaryOverhead;
      let keepTokens = 0;
      for (const m of toKeep) keepTokens += estRaw(m);
      while (keepTokens > keepBudget && toKeep.length > 0) {
        // Move oldest kept message back to summarize pile (incremental delta)
        const moved = toKeep.shift()!;
        toSummarize.push(moved);
        keepTokens -= estRaw(moved);
      }
    }

    // Ensure that after pruning, the kept messages slice does not start with a tool message
    while (toKeep.length > 0 && toKeep[0].role === "tool") {
      const moved = toKeep.shift()!;
      toSummarize.push(moved);
    }

    // Under emergency budgets the recent active question can be moved to the
    // summarization pile. Keep a bounded copy so execution can still resume.
    const latestUser = [...messages].reverse().find((m) =>
      m.role === "user" && !isCompactionSummaryText(contentToString(m.content))
    );
    if (latestUser && !toKeep.some((m) => m === latestUser)) {
      toKeep.push({ role: "user", content: contentToString(latestUser.content).slice(0, 1200), timestamp: latestUser.timestamp });
    }

    let summary: string;
    let summaryChunks = 0;
    let summaryMs = 0;
    if (toSummarize.length === 0) {
      summary = "No earlier messages needed summarization.";
    } else if (this.config?.model) {
      const generated = await this.generateLLMSummary(toSummarize, abortSignal);
      summary = generated.summary;
      summaryChunks = generated.chunkCount;
      summaryMs = generated.durationMs;
    } else {
      throw new Error("LLM model is required for context compaction summarization.");
    }

    const summaryMessage: Message = {
      role: "user",
      content: `[System Conversation Summary]:\n${summary}`,
      timestamp: Date.now(),
    };

    const result = [summaryMessage, ...toKeep];

    return {
      messages: result,
      metadata: {
        strategy: "summarization",
        messagesBefore: messages.length,
        messagesAfter: result.length,
        summary,
        summaryTokens: Math.ceil(summary.length / 4),
        usedFallback: false,
        usedLLM: true,
        summaryChunks,
        summaryMs,
      },
    };
  }

  estimateCost(messages: Message[]): CompactionCost {
    const inputTokens = messages.reduce(
      (sum, m) => sum + Math.ceil(contentToString(m.content).length / 4),
      0
    );
    const outputTokens = 500;
    // Chunked map-reduce (40k-token chunks): N map calls + 1 reduce call.
    const chunks = inputTokens > 0 ? Math.ceil(inputTokens / 40_000) : 0;
    const apiCalls = this.config?.model ? (chunks <= 1 ? chunks : chunks + 1) : 0;

    return {
      tokens: inputTokens + outputTokens,
      time: 2000 * Math.max(1, apiCalls),
      apiCalls,
    };
  }

  private async generateLLMSummary(
    messages: Message[],
    abortSignal?: AbortSignal
  ): Promise<ChunkedSummaryResult> {
    if (messages.length === 0) {
      return {
        summary: "No earlier messages needed summarization.",
        chunkCount: 0,
        parallel: 1,
        durationMs: 0,
      };
    }
    return summarizeMessagesChunked({
      messages,
      model: this.config!.model,
      abortSignal: abortSignal ?? this.config!.abortSignal,
      modelName:
        this.config?.model?.modelId ||
        (typeof this.config?.model === "string" ? this.config?.model : undefined),
      label: "SummarizationStrategy:summarizeMessages",
    });
  }
}
