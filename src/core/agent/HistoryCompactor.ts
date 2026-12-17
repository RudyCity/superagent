import { generateText } from "ai";
import { getContextWindowLimit, updateCachedModelLimit } from "../config/contextWindowLimit.js";
import { getSettings } from "../config/jsonConfig.js";
import { rateLimiter, concurrencyLimiter } from "../rateLimiter.js";
import { getAgentActiveModelName, parseContextLimitTokens, parsePayloadLimitBytes } from "./AgentUtils.js";
import type { Agent } from "../agent.js";

export class HistoryCompactor {
  public static async handleContextOverflow(params: {
    agent: Agent;
    signal?: AbortSignal;
    rawMsg: string;
    contextOverflowCount: number;
    supportsNativeTools: boolean;
    injectDynamicContext: (msgs: any[]) => void;
  }): Promise<{ messages: any[] }> {
    const { agent, signal, rawMsg, contextOverflowCount, supportsNativeTools, injectDynamicContext } = params;
    if (contextOverflowCount > 3) {
      throw new Error("Context length limit exceeded repeatedly. Prompt and history exceed model context limit.");
    }

    const parsed = parseContextLimitTokens(rawMsg);
    const activeModelName = getAgentActiveModelName(agent);
    let knownLimit = parsed?.maxTokens || getContextWindowLimit(activeModelName) || 262144;
    if (parsed?.maxTokens) {
      try {
        updateCachedModelLimit(activeModelName, parsed.maxTokens);
        agent.conversation.getContextManager()?.setThreshold(parsed.maxTokens);
      } catch {}
    }

    const reductionFactor = Math.pow(0.5, contextOverflowCount);
    // Target the working set, not the advertised window: on a 1M model the old
    // 50%-of-window target (500k) sat far above the 300k compaction threshold,
    // so the retry handed back a prompt that immediately re-triggered compaction.
    const workingLimit = agent.conversation.getContextManager()?.getAdaptiveThreshold() ?? 0;
    const targetCeiling = workingLimit > 0 ? Math.min(knownLimit, workingLimit) : knownLimit;
    const targetBudget = Math.max(1000, Math.floor(targetCeiling * reductionFactor));

    agent.writeToLogFile(
      "INFO",
      `Context overflow compaction: attempt ${contextOverflowCount}. Known limit: ${knownLimit}, Target budget: ${targetBudget}`
    );
    await agent.compactHistoryIfNeeded(signal, true, targetBudget);

    if (agent.conversation.getTokenEstimate() > targetBudget) {
      await this.legacyCompactHistory(agent, signal, true, targetBudget);
      if (agent.conversation.getTokenEstimate() > targetBudget) {
        throw new Error("Context remains above token limit after validated compaction");
      }
    }

    const messages = (agent as any).buildMessages(supportsNativeTools);
    injectDynamicContext(messages);
    agent.onEvent({
      type: "text",
      content: `\n[SYS] Context length exceeded (${knownLimit.toLocaleString()} tokens). Retrying compaction... (attempt ${contextOverflowCount}/3)\n`,
    });
    await (agent as any).delayWithCountdown(1, 1000, signal);
    return { messages };
  }

  public static async handlePayload413(params: {
    agent: Agent;
    signal?: AbortSignal;
    rawMsg: string;
    payload413Count: number;
    finalSystemPrompt: string;
    modelTools: Record<string, any>;
    supportsNativeTools: boolean;
    injectDynamicContext: (msgs: any[]) => void;
    mode: "stream" | "non-stream" | "xml-fallback";
    /** Precomputed schema bytes for branches without a modelTools map (XML). */
    toolsSizeOverride?: number;
  }): Promise<{ messages: any[]; newByteBudget: number }> {
    const { agent, signal, rawMsg, payload413Count, finalSystemPrompt, modelTools, supportsNativeTools, injectDynamicContext, mode } = params;
    if (payload413Count > 3) {
      throw new Error(`Payload size limit exceeded repeatedly. System prompt and tool schemas exceed payload limit.`);
    }

    const parsedLimit = parsePayloadLimitBytes(rawMsg);
    if (parsedLimit) {
      agent.detectedPayloadLimitBytes = parsedLimit;
    }
    const limitToUse = agent.detectedPayloadLimitBytes || parsedLimit || 4 * 1024 * 1024;
    const maxPayloadBytes = Math.floor(limitToUse * 0.9);
    const systemSize = finalSystemPrompt ? Buffer.byteLength(finalSystemPrompt, "utf-8") : 0;
    const toolsSize = params.toolsSizeOverride ?? (Object.keys(modelTools).length > 0 ? Buffer.byteLength(JSON.stringify(modelTools), "utf-8") : 0);

    const reductionFactor = Math.pow(0.5, payload413Count - 1);
    const allowedHeadroom = maxPayloadBytes - systemSize - toolsSize - 5000;
    const newByteBudget = Math.max(1024 * 20, Math.floor(allowedHeadroom * reductionFactor));

    agent.writeToLogFile(
      "INFO",
      `413 Compaction (${mode}): attempt ${payload413Count}. Target budget: ${(newByteBudget / 1024).toFixed(1)} KB`
    );
    await agent.compactHistoryIfNeeded(signal, true, undefined, newByteBudget);

    const messages = (agent as any).buildMessages(supportsNativeTools);
    injectDynamicContext(messages);
    agent.onEvent({
      type: "text",
      content: `\n[SYS] Payload limit exceeded (413). Retrying compaction... (attempt ${payload413Count}/3)\n`,
    });
    await (agent as any).delayWithCountdown(1, 1000, signal);
    return { messages, newByteBudget };
  }

  public static async contextManagerCompact(
    agent: Agent,
    signal?: AbortSignal,
    force: boolean = false,
    tokenBudget?: number,
    byteBudget?: number
  ): Promise<void> {
    const contextManager = agent.conversation.getContextManager()!;
    // Always inject the current LLM model so summarization uses AI instead of
    // the heuristic fallback.
    const messages = agent.conversation.getMessages();
    const decision = contextManager.shouldCompact(messages);
    // Hot path: do not resolve models or reset strategy state when there is
    // nothing to compact. Byte limits are handled by forced compaction.
    if (!decision.shouldCompact && !force && !tokenBudget && !byteBudget) return;
    if (signal?.aborted) {
      const error = new Error("Compaction aborted");
      error.name = "AbortError";
      throw error;
    }
    const releaseLock = agent.conversation.tryAcquireCompactionLock();
    if (!releaseLock) return;
    const originalDigest = agent.conversation.getTranscriptDigest();

    try {
      await agent.conversation.updateContextManagerLLM(agent.getModel(), signal);
      agent.writeToLogFile(
        "INFO",
        `Context compaction triggered: ${force && !tokenBudget ? "forced-413" : (tokenBudget ? "forced-token-limit" : decision.reason)} (strategy: ${decision.recommendedStrategy?.name || "summarization"})`
      );

      const activeModelName = getAgentActiveModelName(agent);
      const compactionOptions: Partial<import("../context/CompactionStrategy.js").CompactionOptions> = {
        modelName: activeModelName,
        ...(tokenBudget ? { tokenBudget } : {}),
      };

      const result = await contextManager.compact(messages, undefined, signal, compactionOptions);

      if (signal?.aborted) {
        const error = new Error("Compaction aborted");
        error.name = "AbortError";
        throw error;
      }
      if (agent.conversation.getTranscriptDigest() !== originalDigest) {
        const stale = new Error("Conversation changed during compaction; refusing stale result");
        stale.name = "CompactionStaleError";
        throw stale;
      }
      const before = agent.conversation.getMessages();
      agent.conversation.replaceMessages(result.messages);
      try {
        await agent.saveHistory();
      } catch (saveError) {
        if (agent.conversation.getTranscriptDigest() ===
            (await import("../context/ContextContinuity.js")).transcriptDigest(result.messages)) {
          agent.conversation.replaceMessages(before);
        }
        throw saveError;
      }
      if (result.metadata.snapshotId) {
        agent.conversation.getContextManager()?.getContinuity()
          .markCommitted(result.metadata.snapshotId, result.messages);
      }
      await contextManager.confirmPersistedCompaction(result);

      const compactionTelemetry = contextManager.getLastCompactionTelemetry();
      const compactionTiming = compactionTelemetry
        ? `; summary ${compactionTelemetry.summaryChunks ?? 0} chunk(s) ${(compactionTelemetry.summaryMs ?? 0).toLocaleString()}ms, total ${compactionTelemetry.durationMs.toLocaleString()}ms`
        : "";
      agent.writeToLogFile(
        "INFO",
        `Compaction completed: ${result.metadata.strategy} strategy, ${result.metadata.messagesBefore || 0} -> ${result.metadata.messagesAfter || 0} messages${compactionTiming}`
      );
    } catch (error) {
      if (signal?.aborted || (error instanceof Error && error.name === "AbortError")) throw error;
      console.error("ContextManager compaction rejected:", error);
      agent.writeToLogFile("ERROR", "ContextManager compaction rejected: " + (error as Error).message);
      throw error;
    } finally {
      releaseLock();
    }
  }

  public static async legacyCompactHistory(
    agent: Agent,
    signal?: AbortSignal,
    force: boolean = false,
    tokenBudget?: number,
    byteBudget?: number
  ): Promise<void> {
    const { SummarizationStrategy } = await import("../context/strategies/SummarizationStrategy.js");
    const { preserveContextFacts, validateCompaction, transcriptDigest } =
      await import("../context/ContextContinuity.js");
    const model = getAgentActiveModelName(agent);
    const budget = tokenBudget ?? Math.floor(getContextWindowLimit(model) * (force ? 0.3 : 0.5));
    if (!force && !tokenBudget && !byteBudget && agent.conversation.getTokenEstimate() <= budget) return;
    const releaseLock = agent.conversation.tryAcquireCompactionLock();
    if (!releaseLock) return;
    try {
      if (signal?.aborted) throw Object.assign(new Error("Compaction cancelled"), { name: "AbortError" });
      const before = agent.conversation.getMessages();
      const digest = transcriptDigest(before);
      const compacted = await new SummarizationStrategy({
        model: agent.getModel(),
        abortSignal: signal,
      }).execute(before, {
        tokenBudget: budget, preserveRecent: 12, abortSignal: signal, modelName: model,
      });
      const retained = preserveContextFacts(before, compacted.messages);
      const quality = validateCompaction(before, retained);
      if (!quality.passed) throw new Error("Legacy compaction quality failed: " + quality.missing.join(", "));
      if (signal?.aborted) throw Object.assign(new Error("Compaction cancelled"), { name: "AbortError" });
      if (agent.conversation.getTranscriptDigest() !== digest) {
        throw Object.assign(new Error("Conversation changed during compaction"), { name: "CompactionStaleError" });
      }
      agent.conversation.replaceMessages(retained);
      try {
        await agent.saveHistory();
      } catch (error) {
        if (agent.conversation.getTranscriptDigest() === transcriptDigest(retained)) {
          agent.conversation.replaceMessages(before);
        }
        throw error;
      }
    } finally {
      releaseLock();
    }
  }

  public static async summarizeMessages(agent: Agent, messages: any[], signal?: AbortSignal): Promise<string> {
    const formatted = messages
      .map((m) => {
        const role = m.role.toUpperCase();
        let details = typeof m.content === "string" ? m.content.trim() : "";
        if (m.toolCalls && m.toolCalls.length > 0) {
          const tcNames = m.toolCalls.map((tc: any) => tc.name).join(", ");
          details += details ? `\n[Tool Calls]: ${tcNames}` : `[Tool Calls]: ${tcNames}`;
        }
        if (!details) return null;
        return `[${role}]: ${details}`;
      })
      .filter(Boolean)
      .join("\n\n");

    const prompt = `You are a helper system node. Summarize the assistant conversation history into a clear, human-readable summary.

Structure:
### 🎯 User Goal
- What the user requested.

### 🛠️ Key Actions Taken
- Significant actions, research, writing, artifacts, tool use, and decisions where relevant.

### 🔍 Current State
- Current state, unresolved questions, and test/build status where relevant.

Keep the summary natural, clear, direct, and formatted with clean Markdown bullet points. Preserve key file paths, function names, and technical decisions.

---
PAST CHAT HISTORY:
${formatted}`;

    let attempt = 0;
    const maxRetries = 10;
    const baseDelay = 5000;
    let result;

    while (true) {
      let concurrencyLease: any = null;
      try {
        const concurrencyLimit = getSettings().concurrencyLimit ?? 0;
        if (concurrencyLimit > 0) {
          concurrencyLease = await concurrencyLimiter.acquire(concurrencyLimit);
        }
        await rateLimiter.acquire(1);

        try {
          const { logPrompt } = await import("./PromptLogger.js");
          logPrompt(
            "HistoryCompactor:summarizeMessages",
            agent.getModel()?.modelId,
            "You are a helpful system agent that summarizes conversation history logs to save token context window space.",
            prompt,
            agent
          );
        } catch {}

        result = await generateText({
          model: agent.getModel(),
          system: "You are a helpful system agent that summarizes conversation history logs to save token context window space.",
          prompt,
          abortSignal: signal,
        });
        break;
      } catch (err: unknown) {
        if (err instanceof Error && err.name === "AbortError") {
          throw err;
        }
        attempt++;
        if (attempt > maxRetries) {
          throw err;
        }
        const summarySignal = signal;
        await new Promise<void>((resolve, reject) => {
          if (summarySignal?.aborted) {
            const err = new Error("The operation was aborted.");
            err.name = "AbortError";
            reject(err);
            return;
          }
          const timeout = setTimeout(() => {
            if (summarySignal) summarySignal.removeEventListener("abort", onAbort);
            resolve();
          }, baseDelay * Math.pow(2, attempt - 1));
          const onAbort = () => {
            clearTimeout(timeout);
            const err = new Error("The operation was aborted.");
            err.name = "AbortError";
            reject(err);
          };
          if (summarySignal) {
            summarySignal.addEventListener("abort", onAbort);
          }
        });
      } finally {
        if (concurrencyLease) {
          concurrencyLimiter.release(concurrencyLease);
          concurrencyLease = null;
        }
      }
    }

    // Track token usage so Master's token counter stays accurate
    try {
      const { addMasterTokens } = await import("../tools/state.js");
      addMasterTokens(result.usage?.promptTokens || 0, result.usage?.completionTokens || 0);
    } catch {}

    return result.text.trim();
  }

}
