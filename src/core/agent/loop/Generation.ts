import { streamText, generateText, jsonSchema, type CoreMessage } from "ai";
import { getConfig, getSettings, getActiveProviderName } from "../../config.js";
import { rateLimiter, concurrencyLimiter } from "../../rateLimiter.js";
import type { ToolCall } from "../../conversation.js";
import { HistoryCompactor } from "../HistoryCompactor.js";
import { formatError } from "../AgentEvents.js";
import type { Agent } from "../../agent.js";
import {
  isRetryableError,
  isContextLengthExceeded,
  isImageUnsupportedError,
  stripImagesFromCoreMessages,
  extractErrorStatusCode,
  isInvalidToolArgumentsError,
  extractInvalidToolCallInfo,
  repairTruncatedToolCall,
} from "../AgentUtils.js";
import { cleanThinkingTags } from "../FastPath.js";
import { readCachedPromptTokens, resolveCachedPromptTokens } from "../promptCacheUsage.js";
import {
  snapshotAttemptOutput,
  discardInterruptedAttemptOutput,
  describeDiscardedOutput,
} from "../attemptOutputGuard.js";
import { MAX_OVERLOADED_RETRIES, describeOverloadedRetry, planOverloadedRetry, type OverloadedRetryPlan } from "../RetryPolicy.js";
import { isDuplicateNarration, couldStillBeDuplicateNarration } from "./narrationDedup.js";

export interface GenerationContext {
  finalSystemPrompt: string;
  messages: CoreMessage[];
  toolDefs: any[];
  supportsNativeTools: boolean;
  injectDynamicContext: (msgs: CoreMessage[]) => void;
}

export interface GenerationResult {
  textContent: string;
  toolCalls: ToolCall[];
  reasoningContent?: string;
  finishReason?: string;
}

/**
 * `handled: true` means the generation layer already recorded the failed
 * attempt (unavailable tool / invalid arguments) into the conversation and
 * saved history — the turn loop simply continues to the next iteration.
 */
export type GenerationOutcome =
  | { handled: true }
  | { handled: false; result: GenerationResult };

export async function runGeneration(
  agent: Agent,
  ctx: GenerationContext,
  signal?: AbortSignal,
): Promise<GenerationOutcome> {
  const { finalSystemPrompt, toolDefs, supportsNativeTools, injectDynamicContext } = ctx;
  let messages = ctx.messages;
    const modelInstance = agent.getModel();
    const modelName = modelInstance ? modelInstance.modelId : "";

    const isTest = !!process.env.VITEST;
    const isAnthropic = !isTest && modelInstance && (modelInstance.provider === "anthropic" || (typeof modelInstance.provider === "string" && modelInstance.provider.includes("anthropic")));

    let concurrencyLease: any = null;
    const concurrencyLimit = getSettings().concurrencyLimit ?? 0;
    if (concurrencyLimit > 0) {
      concurrencyLease = await concurrencyLimiter.acquire(concurrencyLimit);
    }
    await rateLimiter.acquire(1);

    const startTime = Date.now();
    let textContent = "";
    let toolCalls: ToolCall[] = [];
    let reasoningContent: string | undefined;
    // Captured from whichever generation path ran so a token-cap cutoff
    // ("length") is distinguishable from a genuine final text answer below.
    let finishReason: string | undefined;

    // Twin-narration display dedup: when the model repeats the exact same
    // preamble before a tool call, streaming text is held back until the
    // first tool-call delta (or stream end) reveals whether this step carries
    // tool calls. Duplicates are shown as a one-line marker instead of the
    // full text. History-strip lives in Conversation.addAssistantMessage.
    const previousNarrations: string[] = (agent.conversation.getMessages() || [])
      .filter((m: any) => m.role === "assistant" && Array.isArray(m.toolCalls) && m.toolCalls.length > 0)
      .map((m: any) => (typeof m.content === "string" ? m.content : ""))
      .filter((t: string) => t.trim().length > 0)
      .slice(-8);
    let heldText = "";
    let heldTextFlushed = false;
    const flushHeldText = () => {
      if (heldTextFlushed) return;
      heldTextFlushed = true;
      if (!heldText) return;
      // Duplicate preamble: emit nothing. The tool call that follows renders
      // directly under the previous assistant block, so the repeated text
      // neither re-renders nor spawns a new numbered step header in the TUI.
      // History-strip in Conversation.addAssistantMessage still applies.
      if (!isDuplicateNarration(heldText, previousNarrations)) {
        agent.onEvent({ type: "text", content: heldText });
      }
      heldText = "";
    };
    const emitTextDelta = (text: string) => {
      if (!text) return;
      if (heldTextFlushed) {
        agent.onEvent({ type: "text", content: text });
        return;
      }
      heldText += text;
      // Early release: once the held text can no longer grow into an exact
      // duplicate of a previous narration, flush now and stream normally.
      // This keeps long text-only answers flowing per-chunk instead of
      // appearing all at once at stream end.
      if (!couldStillBeDuplicateNarration(heldText, previousNarrations)) {
        flushHeldText();
      }
    };

    const rateLimitStats = { attempts: 0, waitMs: 0 };

    const emitRateLimitRetry = (
      label: string,
      plan: OverloadedRetryPlan,
      attempt: number,
      maxRetries: number,
    ) => {
      rateLimitStats.attempts += 1;
      rateLimitStats.waitMs += plan.delayMs;
      const provider = getActiveProviderName() ?? "unknown";
      const model = modelName || "unknown";
      agent.writeToLogFile(
        "WARN",
        `[rate-limit] provider=${provider} model=${model} label="${label}" attempt=${attempt}/${maxRetries} delayMs=${plan.delayMs} source=${plan.source} cumulativeWaitMs=${rateLimitStats.waitMs}`,
      );
      agent.onEvent({
        type: "text",
        content: describeOverloadedRetry(label, plan, attempt, maxRetries),
        retry: {
          label,
          attempt,
          maxRetries,
          delayMs: plan.delayMs,
          waitMs: rateLimitStats.waitMs,
          source: plan.source,
          provider,
          model,
        },
      });
    };

    try {
      const activeTools = await agent.getModelVisibleTools();

      let result;
      if (supportsNativeTools) {
        const system = finalSystemPrompt;
        const modelTools: Record<string, any> = {};
        // Compute the category-visible name set ONCE per iteration. The
        // previous code re-imported requestClassifier and re-evaluated the
        // full filter for every tool (~150x per iteration) with an identical
        // result every time.
        const category = agent.currentClassification?.category;
        const isUnlockedMode = agent.activeModeOverride === "implement" || agent.activeModeOverride === "debug";
        const shouldBypassFilter = isUnlockedMode || agent.tier === "subagent";
        let categoryVisibleNames: Set<string> | null = null;
        if (category && !shouldBypassFilter) {
          const { getToolsetForCategory } = await import("../../requestClassifier.js");
          categoryVisibleNames = new Set(
            getToolsetForCategory(category, activeTools).map((ft: any) => ft.name)
          );
        }
        // Deterministic insertion order: Object.keys order is sent to the
        // provider, so sort by tool name to keep the tools prefix byte-stable
        // across steps and tool-discovery changes.
        for (const t of [...activeTools].sort((a, b) => String(a.name).localeCompare(String(b.name)))) {
          // Discovery entry points must remain callable even when the request
          // classifier narrows the ordinary tool schemas for this category.
          if (categoryVisibleNames && !categoryVisibleNames.has(t.name) &&
              t.name !== "list_tools" && t.name !== "describe_tool" &&
              !(typeof agent.isToolDiscovered === "function" && agent.isToolDiscovered(t.name))) {
            continue;
          }
          modelTools[t.name] = {
            description: t.description,
            parameters: jsonSchema(t.parameters),
          };
        }

        if (!getConfig().disableStreaming) {
          let attempt = 0;
          const maxRetries = 3;
          const baseDelay = 5000;
          let currentByteBudget = 3 * 1024 * 1024; // 3.0 MB initial safety threshold
          let payload413Count = 0;
          let contextOverflowCount = 0;

          while (true) {
            // A retry regenerates the whole turn, so remember what the committed
            // transcript held before this attempt touched it.
            const attemptStart = snapshotAttemptOutput(textContent, reasoningContent, toolCalls.length);
            try {
              const callMessages = [...messages];
              try {
                const { logPrompt } = await import("../PromptLogger.js");
                logPrompt("TurnLoop:streamText", modelName, system, callMessages, agent);
              } catch {}
              const resultStream = await streamText({
                model: modelInstance,
                system,
                messages: callMessages,
                ...(Object.keys(modelTools).length > 0 && { tools: modelTools }),
                abortSignal: signal,
                // The outer manual loop drives multi-step tool use; pin the
                // SDK to a single step instead of relying on its default.
                maxSteps: 1,
                maxRetries: 0,
                experimental_repairToolCall: repairTruncatedToolCall,
                ...(isAnthropic && {
                  experimental_providerMetadata: {
                    anthropic: { cacheControl: { type: "ephemeral" } },
                  },
                }),
              });

              let xmlFilter: any = null;
              try {
                const { StreamXmlFilter } = await import("../../../utils/xmlToolParser.js");
                xmlFilter = new StreamXmlFilter((text) => {
                  emitTextDelta(text);
                }, toolDefs);
              } catch (err: any) {
                agent.writeToLogFile("WARN", `Failed to initialize StreamXmlFilter: ${err.message}`);
              }

              let inThinkTagState = false;
              let currentThinkTagType = "";
              let streamBuffer = "";

              for await (const delta of resultStream.fullStream) {
                if (signal?.aborted) {
                  const err = new Error("AbortError");
                  err.name = "AbortError";
                  throw err;
                }
                if (delta.type === "text-delta") {
                  streamBuffer += delta.textDelta;
                  
                  while (streamBuffer.length > 0) {
                    if (!inThinkTagState) {
                      const openMatch = /^(<(think|thought|reasoning|thinking)(?:\s+[^>]*)?>)/i.exec(streamBuffer);
                      if (openMatch) {
                        inThinkTagState = true;
                        currentThinkTagType = openMatch[2];
                        streamBuffer = streamBuffer.substring(openMatch[1].length);
                        continue;
                      }
                      
                      const ltIdx = streamBuffer.indexOf("<");
                      if (ltIdx === -1) {
                        const textToEmit = streamBuffer;
                        textContent += textToEmit;
                        if (xmlFilter) {
                          xmlFilter.push(textToEmit);
                        } else {
                          emitTextDelta(textToEmit);
                        }
                        streamBuffer = "";
                        break;
                      } else if (ltIdx > 0) {
                        const textToEmit = streamBuffer.substring(0, ltIdx);
                        textContent += textToEmit;
                        if (xmlFilter) {
                          xmlFilter.push(textToEmit);
                        } else {
                          emitTextDelta(textToEmit);
                        }
                        streamBuffer = streamBuffer.substring(ltIdx);
                        continue;
                      }
                      
                      let isPrefix = false;
                      const tags = ["<think>", "<thought>", "<reasoning>", "<thinking>"];
                      for (const t of tags) {
                        if (t.startsWith(streamBuffer)) {
                          isPrefix = true;
                          break;
                        }
                      }
                      if (isPrefix && streamBuffer.length < "<reasoning>".length) {
                        break;
                      }
                      
                      const char = streamBuffer[0];
                      textContent += char;
                      if (xmlFilter) {
                        xmlFilter.push(char);
                      } else {
                        emitTextDelta(char);
                      }
                      streamBuffer = streamBuffer.substring(1);
                    } else {
                      const closeMatch = new RegExp(`^((?:<\\/(?:${currentThinkTagType || "think|thought|reasoning|thinking"})\\s*>))`, "i").exec(streamBuffer);
                      if (closeMatch) {
                        inThinkTagState = false;
                        currentThinkTagType = "";
                        streamBuffer = streamBuffer.substring(closeMatch[1].length);
                        continue;
                      }
                      
                      const ltIdx = streamBuffer.indexOf("<");
                      if (ltIdx === -1) {
                        const textToEmit = streamBuffer;
                        if (reasoningContent === undefined) reasoningContent = "";
                        reasoningContent += textToEmit;
                        agent.onEvent({ type: "reasoning", content: textToEmit });
                        streamBuffer = "";
                        break;
                      } else if (ltIdx > 0) {
                        const textToEmit = streamBuffer.substring(0, ltIdx);
                        if (reasoningContent === undefined) reasoningContent = "";
                        reasoningContent += textToEmit;
                        agent.onEvent({ type: "reasoning", content: textToEmit });
                        streamBuffer = streamBuffer.substring(ltIdx);
                        continue;
                      }
                      
                      let isPrefix = false;
                      const closeTag = `</${currentThinkTagType}>`;
                      if (closeTag.startsWith(streamBuffer)) {
                        isPrefix = true;
                      }
                      if (isPrefix && streamBuffer.length < closeTag.length) {
                        break;
                      }
                      
                      const char = streamBuffer[0];
                      if (reasoningContent === undefined) reasoningContent = "";
                      reasoningContent += char;
                      agent.onEvent({ type: "reasoning", content: char });
                      streamBuffer = streamBuffer.substring(1);
                    }
                  }
                } else if ((delta.type as string) === "reasoning" || (delta.type as string) === "reasoning-delta") {
                  const reasoningText = (delta as any).textDelta || (delta as any).text || (delta as any).reasoning || (delta as any).reasoningDelta || (delta as any).delta || "";
                  if (reasoningText) {
                    if (reasoningContent === undefined) reasoningContent = "";
                    reasoningContent += reasoningText;
                    agent.onEvent({ type: "reasoning", content: reasoningText });
                  }
                } else if (delta.type === "tool-call") {
                  flushHeldText();
                  const tc: ToolCall = {
                    id: delta.toolCallId,
                    name: delta.toolName,
                    args: delta.args as Record<string, unknown>,
                  };
                  toolCalls.push(tc);
                } else if (delta.type === "error") {
                  throw delta.error instanceof Error ? delta.error : new Error(formatError(delta.error));
                }
              }

              if (streamBuffer.length > 0) {
                if (inThinkTagState) {
                  if (reasoningContent === undefined) reasoningContent = "";
                  reasoningContent += streamBuffer;
                  agent.onEvent({ type: "reasoning", content: streamBuffer });
                } else {
                  textContent += streamBuffer;
                  if (xmlFilter) {
                    xmlFilter.push(streamBuffer);
                  } else {
                    emitTextDelta(streamBuffer);
                  }
                }
              }

              if (xmlFilter) {
                xmlFilter.flush();
              }
              flushHeldText();

              try {
                const usage = await resultStream.usage;
                if (usage) {
                  const durationMs = Date.now() - startTime;
                  if (durationMs > 0 && usage.completionTokens > 0) {
                    agent.lastSpeed = usage.completionTokens / (durationMs / 1000);
                  }
                  agent.onEvent({
                    type: "token_usage",
                    promptTokens: usage.promptTokens || 0,
                    completionTokens: usage.completionTokens || 0,
                    cachedPromptTokens: await resolveCachedPromptTokens(resultStream.providerMetadata),
                    durationMs,
                  });
                }
              } catch {}

              try {
                finishReason = await resultStream.finishReason;
              } catch {}

              if (!textContent.trim() && toolCalls.length === 0) {
                if (reasoningContent && reasoningContent.trim()) {
                  textContent = reasoningContent.trim();
                  agent.onEvent({ type: "text", content: textContent });
                } else {
                  throw new Error("Empty response from model. Check your endpoint/model config.");
                }
              }

              break; // Success
            } catch (err: any) {
              const statusCode = extractErrorStatusCode(err);
              let rawMsg = formatError(err);
              if (!rawMsg || rawMsg.trim() === "" || rawMsg.trim() === "Cannot connect to API:") {
                rawMsg = `Cannot connect to API (${err.name || "ConnectionFailed"})`;
              }
              if (await handleUnavailableTool(rawMsg, activeTools, agent, textContent, reasoningContent)) {
                return { handled: true };
              }
              if (await handleInvalidToolArguments(err, rawMsg, activeTools, agent, textContent, reasoningContent)) {
                return { handled: true };
              }
              const isRetryable = isRetryableError(err);
              const isPayloadTooLarge = statusCode === 413 || err.status === 413 || /payload too large/i.test(rawMsg) || /request entity too large/i.test(rawMsg);
              const isContextOverflow = isContextLengthExceeded(err);
              const isOverloaded = statusCode === 429 || statusCode === 503 || err.status === 429 || err.status === 503 || /overloaded/i.test(rawMsg) || /rate limit/i.test(rawMsg);

              attempt++;
              const currentMaxRetries = isOverloaded ? MAX_OVERLOADED_RETRIES : maxRetries;
              if (attempt > currentMaxRetries || (!isRetryable && !isContextOverflow)) {
                if (isPayloadTooLarge) throw new Error(`Payload size limit exceeded (413). System prompt (${(Buffer.byteLength(system, "utf-8") / 1024).toFixed(1)} KB) and tool schemas exceed model payload limit. Try reducing history length.`);
                if (isContextOverflow) throw new Error(`Context length limit exceeded (${rawMsg}). Prompt and history exceed model context limit.`);
                if (rawMsg.toLowerCase().includes("empty response")) throw new Error("Empty response from model. Check your endpoint/model config.");
                if (!isRetryable) throw err;
                throw new Error(`Stream error after ${attempt - 1} retries: ${rawMsg}`);
              }

              // Every branch below retries with a fresh generation. Drop what the
              // interrupted attempt already emitted, otherwise its partial text and
              // tool calls are appended twice to the same assistant message.
              const discarded = discardInterruptedAttemptOutput(
                textContent,
                reasoningContent,
                toolCalls,
                attemptStart,
              );
              if (discarded) {
                const discardedLabel = describeDiscardedOutput(discarded.discardedChars, discarded.discardedToolCalls);
                textContent = discarded.text;
                reasoningContent = discarded.reasoning;
                toolCalls = discarded.toolCalls;
                agent.writeToLogFile(
                  "WARN",
                  `Discarded partial output from the interrupted attempt (${discardedLabel}) before retry ${attempt}/${currentMaxRetries}: ${rawMsg}`,
                );
                agent.onEvent({
                  type: "text",
                  content: `\n[SYS] Discarded ${discardedLabel} from the interrupted attempt; regenerating.\n`,
                });
              }

              if (isImageUnsupportedError(err)) {
                agent.onEvent({
                  type: "text",
                  content: `\n[SYS] Model endpoint does not support image input. Stripping visual attachments and retrying in text-only mode...\n`,
                });
                messages = stripImagesFromCoreMessages(messages);
                continue;
              }

              if (isContextOverflow) {
                contextOverflowCount++;
                const res = await HistoryCompactor.handleContextOverflow({
                  agent,
                  signal,
                  rawMsg,
                  contextOverflowCount,
                  supportsNativeTools,
                  injectDynamicContext,
                });
                messages = res.messages;
                continue;
              }

              if (isPayloadTooLarge) {
                payload413Count++;
                const res = await HistoryCompactor.handlePayload413({
                  agent,
                  signal,
                  rawMsg,
                  payload413Count,
                  finalSystemPrompt,
                  modelTools,
                  supportsNativeTools,
                  injectDynamicContext,
                  mode: "stream",
                });
                messages = res.messages;
                currentByteBudget = res.newByteBudget;
                continue;
              }

              const isRateLimit = statusCode === 429 || err.status === 429 || /rate limit/i.test(rawMsg);
              const is503 = statusCode === 503 || err.status === 503 || /overloaded/i.test(rawMsg);

              if (isRateLimit || is503) {
                const retryLabel = isRateLimit ? "Rate limit (429)" : "Server overloaded (503)";
                const plan = planOverloadedRetry(err, attempt);
                agent.writeToLogFile(
                  "WARN",
                  `[stream] ${retryLabel}: ${rawMsg}. ${plan.delayMs}ms backoff (attempt ${attempt}/${currentMaxRetries}, ${plan.source})`,
                );
                emitRateLimitRetry(retryLabel, plan, attempt, currentMaxRetries);
                await agent.delayWithCountdown(attempt, plan.delayMs, signal);
                continue;
              }

              agent.onEvent({ type: "text", content: `\n[SYS] Communication error: ${rawMsg}. Retrying in ${Math.round(baseDelay * Math.pow(2, attempt - 1) / 1000)}s (attempt ${attempt}/${currentMaxRetries})...\n` });
              let delayMs = baseDelay * Math.pow(2, attempt - 1);
              if (rawMsg.toLowerCase().includes("empty response")) {
                if (attempt === 1) delayMs = 10000;
                else if (attempt === 2) delayMs = 20000;
                else if (attempt === 3) delayMs = 50000;
              }
              await agent.delayWithCountdown(attempt, delayMs, signal);
            }
          }
        } else {
          // Non-streaming Mode
          let attempt = 0;
          const maxRetries = 3;
          const baseDelay = 5000;
          let currentByteBudget = 3 * 1024 * 1024;
          let payload413Count = 0;
          let contextOverflowCount = 0;

          while (true) {
            try {
              const callMessages = [...messages];
              try {
                const { logPrompt } = await import("../PromptLogger.js");
                logPrompt("TurnLoop:generateText", modelName, finalSystemPrompt, callMessages, agent);
              } catch {}
              result = await generateText({
                model: modelInstance,
                system: finalSystemPrompt,
                messages: callMessages,
                ...(Object.keys(modelTools).length > 0 && { tools: modelTools }),
                maxSteps: 1,
                abortSignal: signal,
                maxRetries: 0,
                experimental_repairToolCall: repairTruncatedToolCall,
                ...(isAnthropic && {
                  experimental_providerMetadata: {
                    anthropic: { cacheControl: { type: "ephemeral" } },
                  },
                }),
              });

               const cleaned = cleanThinkingTags(result.text || "", (result as any).reasoning || "");
              textContent = cleaned.cleanText;
              reasoningContent = cleaned.reasoning;

              let displayCleanText = textContent;
              if (displayCleanText && (displayCleanText.includes("<tool_call") || displayCleanText.includes("<tool_calls") || displayCleanText.includes("<invoke") || displayCleanText.includes("<function_calls"))) {
                try {
                  const { parseXmlToolCalls } = await import("../../../utils/xmlToolParser.js");
                  const parsed = parseXmlToolCalls(displayCleanText, toolDefs);
                  displayCleanText = parsed.cleanText;
                } catch {}
              }

              if (displayCleanText) {
                const hasToolCalls = !!(result.toolCalls && result.toolCalls.length > 0);
                if (hasToolCalls && isDuplicateNarration(displayCleanText, previousNarrations)) {
                  // Duplicate preamble: emit nothing — the tool call renders
                  // directly under the previous assistant block.
                } else {
                  agent.onEvent({ type: "text", content: displayCleanText });
                }
              }
              if (reasoningContent) {
                agent.onEvent({ type: "reasoning", content: reasoningContent });
              }

              if (result.toolCalls && result.toolCalls.length > 0) {
                for (const tc of result.toolCalls) {
                  toolCalls.push({
                    id: tc.toolCallId || Math.random().toString(),
                    name: tc.toolName,
                    args: tc.args as Record<string, unknown>,
                  });
                }
              }

              if (result.usage) {
                const durationMs = Date.now() - startTime;
                if (durationMs > 0 && result.usage.completionTokens > 0) {
                  agent.lastSpeed = result.usage.completionTokens / (durationMs / 1000);
                }
                agent.onEvent({
                  type: "token_usage",
                  promptTokens: result.usage.promptTokens || 0,
                  completionTokens: result.usage.completionTokens || 0,
                  cachedPromptTokens: readCachedPromptTokens(result.providerMetadata),
                  durationMs,
                });
              }

              finishReason = result.finishReason;

              if (!textContent.trim() && toolCalls.length === 0) {
                if (reasoningContent && reasoningContent.trim()) {
                  textContent = reasoningContent.trim();
                  agent.onEvent({ type: "text", content: textContent });
                } else {
                  throw new Error("Empty response from model. Check your endpoint/model config.");
                }
              }

              break;
            } catch (err: any) {
              const statusCode = extractErrorStatusCode(err);
              let rawMsg = formatError(err);
              if (!rawMsg || rawMsg.trim() === "" || rawMsg.trim() === "Cannot connect to API:") {
                rawMsg = `Cannot connect to API (${err.name || "ConnectionFailed"})`;
              }
              if (await handleUnavailableTool(rawMsg, activeTools, agent, textContent, reasoningContent)) {
                return { handled: true };
              }
              if (await handleInvalidToolArguments(err, rawMsg, activeTools, agent, textContent, reasoningContent)) {
                return { handled: true };
              }
              const isRetryable = isRetryableError(err) || rawMsg.toLowerCase().includes("empty response");
              const isPayloadTooLarge = statusCode === 413 || err.status === 413 || /payload too large/i.test(rawMsg) || /request entity too large/i.test(rawMsg);
              const isContextOverflow = isContextLengthExceeded(err);
              const isOverloaded = statusCode === 429 || statusCode === 503 || err.status === 429 || err.status === 503 || /overloaded/i.test(rawMsg) || /rate limit/i.test(rawMsg);

              attempt++;
              const currentMaxRetries = isOverloaded ? MAX_OVERLOADED_RETRIES : maxRetries;
              if (attempt > currentMaxRetries || (!isRetryable && !isContextOverflow)) {
                if (isPayloadTooLarge) throw new Error(`Payload size limit exceeded (413).`);
                if (isContextOverflow) throw new Error(`Context length limit exceeded (${rawMsg}). Prompt and history exceed model context limit.`);
                if (rawMsg.toLowerCase().includes("empty response")) throw new Error("Empty response from model. Check your endpoint/model config.");
                if (!isRetryable) throw err;
                throw new Error(`Generate text failed after ${attempt - 1} retries: ${rawMsg}`);
              }

              if (isImageUnsupportedError(err)) {
                agent.onEvent({
                  type: "text",
                  content: `\n[SYS] Model endpoint does not support image input. Stripping visual attachments and retrying in text-only mode...\n`,
                });
                messages = stripImagesFromCoreMessages(messages);
                continue;
              }

              if (isContextOverflow) {
                contextOverflowCount++;
                const res = await HistoryCompactor.handleContextOverflow({
                  agent,
                  signal,
                  rawMsg,
                  contextOverflowCount,
                  supportsNativeTools,
                  injectDynamicContext,
                });
                messages = res.messages;
                continue;
              }

              if (isPayloadTooLarge) {
                payload413Count++;
                const res = await HistoryCompactor.handlePayload413({
                  agent,
                  signal,
                  rawMsg,
                  payload413Count,
                  finalSystemPrompt,
                  modelTools,
                  supportsNativeTools,
                  injectDynamicContext,
                  mode: "non-stream",
                });
                messages = res.messages;
                currentByteBudget = res.newByteBudget;
                continue;
              }

              const isRateLimit = statusCode === 429 || err.status === 429 || /rate limit/i.test(rawMsg);
              const is503 = statusCode === 503 || err.status === 503 || /overloaded/i.test(rawMsg);

              if (isRateLimit || is503) {
                const label = isRateLimit ? "Rate limit (429)" : "Server overloaded (503)";
                const plan = planOverloadedRetry(err, attempt);
                agent.writeToLogFile(
                  "WARN",
                  `${label}: ${rawMsg}. ${plan.delayMs}ms backoff (attempt ${attempt}/${currentMaxRetries}, ${plan.source})`,
                );
                emitRateLimitRetry(label, plan, attempt, currentMaxRetries);
                await agent.delayWithCountdown(attempt, plan.delayMs, signal);
                continue;
              }

              const delayMs = rawMsg.toLowerCase().includes("empty response")
                ? ([10000, 20000, 50000][attempt - 1] ?? 50000)
                : baseDelay * Math.pow(2, attempt - 1);
              agent.writeToLogFile("WARN", `Communication error: ${rawMsg}. Retrying in ${Math.round(delayMs / 1000)}s (attempt ${attempt}/${currentMaxRetries})`);
              agent.onEvent({ type: "text", content: `\n[SYS] Communication error: ${rawMsg}. Retrying in ${Math.round(delayMs / 1000)}s...\n` });
              await agent.delayWithCountdown(attempt, delayMs, signal);
            }
          }
        }
      } else {
        // Fallback or XML-based prompt tools
        let attempt = 0;
        const maxRetries = 10;
        const baseDelay = 5000;
        let currentByteBudget = 3 * 1024 * 1024;
        let payload413Count = 0;
        let contextOverflowCount = 0;

        while (true) {
          try {
            const callMessages = [...messages];
            try {
              const { logPrompt } = await import("../PromptLogger.js");
              logPrompt("TurnLoop:xmlFallback", modelName, finalSystemPrompt, callMessages, agent);
            } catch {}
            result = await generateText({
              model: modelInstance,
              system: finalSystemPrompt,
              messages: callMessages,
              maxSteps: 1,
              abortSignal: signal,
              maxRetries: 0,
              ...(isAnthropic && {
                experimental_providerMetadata: {
                  anthropic: { cacheControl: { type: "ephemeral" } },
                },
              }),
            });

             const cleaned = cleanThinkingTags(result.text || "", (result as any).reasoning || "");
            textContent = cleaned.cleanText;
            reasoningContent = cleaned.reasoning;
            finishReason = result.finishReason;

            if (reasoningContent) {
              agent.onEvent({ type: "reasoning", content: reasoningContent });
            }

            let cleanText = textContent;
            try {
              const { parseXmlToolCalls } = await import("../../../utils/xmlToolParser.js");
              const parsed = parseXmlToolCalls(textContent, toolDefs);
              if (parsed.toolCalls && parsed.toolCalls.length > 0) {
                for (const p of parsed.toolCalls) {
                  toolCalls.push({
                    id: p.id || Math.random().toString(),
                    name: p.name,
                    args: p.args,
                  });
                }
              }
              cleanText = parsed.cleanText;
            } catch {}

            if (cleanText) {
              if (toolCalls.length > 0 && isDuplicateNarration(cleanText, previousNarrations)) {
                // Duplicate preamble: emit nothing — the tool call renders
                // directly under the previous assistant block.
              } else {
                agent.onEvent({ type: "text", content: cleanText });
              }
            }

            if (!textContent.trim() && toolCalls.length === 0) {
              if (reasoningContent && reasoningContent.trim()) {
                textContent = reasoningContent.trim();
                agent.onEvent({ type: "text", content: textContent });
              } else {
                throw new Error("Empty response from model. Check your endpoint/model config.");
              }
            }

            break;
          } catch (err: any) {
            const statusCode = extractErrorStatusCode(err);
            const rawMsg = formatError(err);
            if (await handleUnavailableTool(rawMsg, activeTools, agent, textContent, reasoningContent)) {
              return { handled: true };
            }
            const isRetryable = isRetryableError(err) || rawMsg.toLowerCase().includes("empty response");
            const isPayloadTooLarge = statusCode === 413 || err.status === 413 || /payload too large/i.test(rawMsg) || /request entity too large/i.test(rawMsg);
            const isContextOverflow = isContextLengthExceeded(err);
            const isOverloaded = statusCode === 429 || statusCode === 503 || err.status === 429 || err.status === 503 || /overloaded/i.test(rawMsg) || /rate limit/i.test(rawMsg);

            attempt++;
            const currentMaxRetries = isOverloaded ? MAX_OVERLOADED_RETRIES : maxRetries;
            if (attempt > currentMaxRetries || (!isRetryable && !isContextOverflow)) {
              if (rawMsg.toLowerCase().includes("empty response")) {
                throw new Error("Empty response from model. Check your endpoint/model config.");
              }
              if (isContextOverflow) {
                throw new Error(`Context length limit exceeded (${rawMsg}). Prompt and history exceed model context limit.`);
              }
              if (!isRetryable) {
                throw err;
              }
              throw new Error(`preset stream failed after ${attempt} attempts: ${rawMsg}`);
            }

            if (isContextOverflow) {
              contextOverflowCount++;
              const res = await HistoryCompactor.handleContextOverflow({
                agent,
                signal,
                rawMsg,
                contextOverflowCount,
                supportsNativeTools,
                injectDynamicContext,
              });
              messages = res.messages;
              continue;
            }

            if (isPayloadTooLarge) {
              payload413Count++;
              const res = await HistoryCompactor.handlePayload413({
                agent,
                signal,
                rawMsg,
                payload413Count,
                finalSystemPrompt,
                modelTools: {},
                supportsNativeTools,
                injectDynamicContext,
                mode: "xml-fallback",
                toolsSizeOverride: Buffer.byteLength(JSON.stringify(toolDefs), "utf-8"),
              });
              messages = res.messages;
              currentByteBudget = res.newByteBudget;
              continue;
            }

            const isRateLimit = statusCode === 429 || err.status === 429 || /rate limit/i.test(rawMsg);
            const is503 = statusCode === 503 || err.status === 503 || /overloaded/i.test(rawMsg);

            if (isRateLimit || is503) {
              const retryLabel = isRateLimit ? "Rate limit (429)" : "Server overloaded (503)";
              const plan = planOverloadedRetry(err, attempt);
              agent.writeToLogFile(
                "WARN",
                `[xml-fallback] ${retryLabel}: ${rawMsg}. ${plan.delayMs}ms backoff (attempt ${attempt}/${currentMaxRetries}, ${plan.source})`,
              );
              emitRateLimitRetry(retryLabel, plan, attempt, currentMaxRetries);
              await agent.delayWithCountdown(attempt, plan.delayMs, signal);
              continue;
            }

            let delayMs = baseDelay * Math.pow(2, attempt - 1);
            if (rawMsg.toLowerCase().includes("empty response")) {
              if (attempt === 1) delayMs = 10000;
              else if (attempt === 2) delayMs = 20000;
              else if (attempt === 3) delayMs = 50000;
            }
            await agent.delayWithCountdown(attempt, delayMs, signal);
          }
        }
      }
    } finally {
      if (rateLimitStats.attempts > 0) {
        agent.writeToLogFile(
          "INFO",
          `[rate-limit] summary provider=${getActiveProviderName() ?? "unknown"} model=${modelName || "unknown"} attempts=${rateLimitStats.attempts} totalWaitMs=${rateLimitStats.waitMs} totalWaitSec=${Math.round(rateLimitStats.waitMs / 1000)}`,
        );
      }
      if (concurrencyLease) {
        concurrencyLimiter.release(concurrencyLease);
        concurrencyLease = null;
      }
    }

    if (textContent.trim()) {
      try {
        const { parseXmlToolCalls } = await import("../../../utils/xmlToolParser.js");
        const parsed = parseXmlToolCalls(textContent, toolDefs);
        if (parsed.toolCalls && parsed.toolCalls.length > 0) {
          for (const tc of parsed.toolCalls) {
            const isDuplicate = toolCalls.some(
              (existing) =>
                existing.name === tc.name &&
                JSON.stringify(existing.args) === JSON.stringify(tc.args)
            );
            if (!isDuplicate) {
              toolCalls.push(tc);
            }
          }
        }
        textContent = parsed.cleanText;
      } catch (err: any) {
        agent.writeToLogFile("WARN", `Failed to parse XML tool calls: ${err.message}`);
      }
    }
  return { handled: false, result: { textContent, toolCalls, reasoningContent, finishReason } };
}

async function handleUnavailableTool(
  rawMsg: string,
  activeTools: any[],
  agent: Agent,
  textContent: string,
  reasoningContent?: string
): Promise<boolean> {
  const isUnavailable =
    rawMsg.toLowerCase().includes("tried to call unavailable tool") ||
    rawMsg.toLowerCase().includes("tried to call tool that is not available");
  if (!isUnavailable) return false;

  const match = rawMsg.match(/(?:tried to call unavailable tool|tool that is not available|tool) ['"]([^'"]+)['"]/i);
  const toolName = match ? match[1] : "bash";
  const toolCallId = "call_unavail_" + Math.random().toString(36).substring(2, 11);
  const mockToolCall = { id: toolCallId, name: toolName, args: {} };
  const mockToolResult = {
    toolCallId,
    name: toolName,
    result: `Error: Tool "${toolName}" is not available. Available tools: ${activeTools.map((t: any) => t.name).join(", ")}. Please use only the available tools.`,
    isError: true,
  };
  agent.conversation.addAssistantMessage(
    textContent || `Attempted to call tool "${toolName}"`,
    [mockToolCall],
    // P0-1: tool results are stored ONCE, on the role:"tool" message below.
    // Passing them here too duplicated every result in the transcript (and in
    // history.db) while MessageBuilder only ever reads the role:"tool" copy.
    undefined,
    reasoningContent
  );
  agent.conversation.addMessage({
    role: "tool",
    content: "",
    toolResults: [mockToolResult],
    timestamp: Date.now(),
  });
  await agent.saveHistory();
  return true;
}

async function handleInvalidToolArguments(
  err: unknown,
  rawMsg: string,
  activeTools: any[],
  agent: Agent,
  textContent: string,
  reasoningContent?: string
): Promise<boolean> {
  if (!isInvalidToolArgumentsError(err) && !rawMsg.toLowerCase().includes("invalid arguments for tool")) return false;

  let toolName = extractInvalidToolCallInfo(err).toolName;
  if (!toolName) {
    const match = rawMsg.match(/Invalid arguments for tool ([^:]+):/i);
    toolName = match ? match[1].trim() : "unknown";
  }
  const toolCallId = "call_invalid_" + Math.random().toString(36).substring(2, 11);
  const mockToolCall = { id: toolCallId, name: toolName, args: {} };
  const mockToolResult = {
    toolCallId,
    name: toolName,
    result: `Error: Invalid arguments for tool "${toolName}". The arguments were truncated or malformed and could not be parsed. Please re-issue the tool call with complete, valid JSON arguments. Available tools: ${activeTools.map((t: any) => t.name).join(", ")}.`,
    isError: true,
  };
  agent.conversation.addAssistantMessage(
    textContent || `Attempted to call tool "${toolName}" with invalid arguments`,
    [mockToolCall],
    undefined,
    reasoningContent
  );
  agent.conversation.addMessage({
    role: "tool",
    content: "",
    toolResults: [mockToolResult],
    timestamp: Date.now(),
  });
  await agent.saveHistory();
  return true;
}
