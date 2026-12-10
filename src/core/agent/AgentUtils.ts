import { generateText, InvalidToolArgumentsError, type ToolCallRepairFunction } from "ai";
import fs from "fs";
import { rateLimiter } from "../rateLimiter.js";
import { getModelInstanceForTier, getModelConnectionDetailsForTier, getConfig } from "../config.js";
import type { Agent } from "../agent.js";

export function isContextLengthExceeded(err: unknown): boolean {
  if (!err) return false;
  let rawStr = "";
  if (err instanceof Error) {
    rawStr = err.message;
  } else if (typeof err === "object") {
    try {
      rawStr = JSON.stringify(err);
    } catch {
      rawStr = String(err);
    }
  } else {
    rawStr = String(err);
  }
  const lower = rawStr.toLowerCase();
  return (
    lower.includes("context_length_exceeded") ||
    lower.includes("exceed_context_size_error") ||
    (lower.includes("context length") && lower.includes("exceed")) ||
    (lower.includes("context size") && lower.includes("exceed")) ||
    (lower.includes("context window") && lower.includes("exceed")) ||
    lower.includes("maximum context length") ||
    lower.includes("token limit exceeded") ||
    lower.includes("too many tokens") ||
    lower.includes("prompt is too long") ||
    lower.includes("reduce the length of the messages") ||
    lower.includes("exceeds this model") ||
    (lower.includes("tokens long and exceeds") && lower.includes("context")) ||
    (lower.includes("tokens) exceeds") && lower.includes("context")) ||
    lower.includes("exceeds the available context") ||
    lower.includes("n_ctx")
  );
}

export function parseContextLimitTokens(err: unknown): { requestedTokens?: number; maxTokens?: number } | null {
  if (!err) return null;
  let rawStr = "";
  if (err instanceof Error) {
    rawStr = err.message;
  } else if (typeof err === "object") {
    try {
      rawStr = JSON.stringify(err);
    } catch {
      rawStr = String(err);
    }
  } else {
    rawStr = String(err);
  }

  let requestedTokens: number | undefined;
  let maxTokens: number | undefined;

  // Pattern 1: e.g. "request (34312 tokens) exceeds the available context size (4096 tokens)"
  const exceedSizeMatch = /request\s*\((\d+)\s*tokens\)\s*exceeds(?:\s*the)?\s*(?:available)?\s*context\s*(?:size|length|window)\s*\((\d+)\s*tokens\)/i.exec(rawStr);
  if (exceedSizeMatch) {
    requestedTokens = parseInt(exceedSizeMatch[1], 10);
    maxTokens = parseInt(exceedSizeMatch[2], 10);
  }

  // Pattern 2: JSON fields "n_ctx": 4096, "n_prompt_tokens": 34312
  if (!maxTokens) {
    const nCtxMatch = /"n_ctx"\s*:\s*(\d+)/i.exec(rawStr);
    if (nCtxMatch) {
      maxTokens = parseInt(nCtxMatch[1], 10);
    }
  }
  if (!requestedTokens) {
    const nPromptMatch = /"n_prompt_tokens"\s*:\s*(\d+)/i.exec(rawStr);
    if (nPromptMatch) {
      requestedTokens = parseInt(nPromptMatch[1], 10);
    }
  }

  if (!requestedTokens) {
    const reqMatch = /request is (\d+) tokens long/i.exec(rawStr);
    if (reqMatch) {
      requestedTokens = parseInt(reqMatch[1], 10);
    }
  }

  if (!maxTokens) {
    const limitMatch1 = /(?:context length|context window|context size|limit)\s*(?:of|is|:)?\s*(\d+)\s*tokens/i.exec(rawStr);
    if (limitMatch1) {
      maxTokens = parseInt(limitMatch1[1], 10);
    }
  }

  if (!maxTokens) {
    const limitMatch2 = /(?:context length|context window|context size|limit)\s*(?:of|is|:)?\s*(\d{4,12})\b/i.exec(rawStr);
    if (limitMatch2) {
      maxTokens = parseInt(limitMatch2[1], 10);
    }
  }

  if (!requestedTokens) {
    const resMatch = /(?:resulted in|prompt has|total of|tokens long:?)\s*(\d+)\s*tokens/i.exec(rawStr);
    if (resMatch) {
      requestedTokens = parseInt(resMatch[1], 10);
    }
  }

  if (requestedTokens !== undefined || maxTokens !== undefined) {
    return { requestedTokens, maxTokens };
  }

  return null;
}

export function getAgentActiveModelName(agent: Agent): string {
  try {
    const modelInstance = agent.getModel?.();
    if (modelInstance?.modelId) {
      return modelInstance.modelId;
    }
    const details = getModelConnectionDetailsForTier(
      agent.tier,
      agent.delegationDepth,
      agent.subagentType,
      true
    );
    if (details?.modelName) {
      return details.modelName;
    }
  } catch {}
  return (agent as any)?.config?.model || getConfig().model;
}

export function isImageUnsupportedError(err: unknown): boolean {
  if (!err) return false;
  let msg = "";
  if (err instanceof Error) {
    msg = err.message;
  } else if (typeof err === "object") {
    const obj = err as any;
    msg = obj.message || (obj.error && obj.error.message) || "";
    if (!msg) {
      try {
        msg = JSON.stringify(obj);
      } catch {
        msg = String(err);
      }
    }
  } else {
    msg = String(err);
  }
  msg = msg.toLowerCase();
  return (
    msg.includes("no endpoints found that support image") ||
    msg.includes("filter by image support") ||
    msg.includes("does not support image") ||
    msg.includes("does not support vision") ||
    msg.includes("image input is not supported") ||
    msg.includes("unsupported content: image") ||
    msg.includes("expected a string, got image_url")
  );
}

export function stripImagesFromCoreMessages(messages: any[]): any[] {
  return messages.map((msg) => {
    if (!Array.isArray(msg.content)) return msg;
    const newContent = msg.content.map((part: any) => {
      if (part.type === "image") {
        return {
          type: "text",
          text: "[Image attachment omitted: endpoint does not support image input]",
        };
      }
      return part;
    });
    return { ...msg, content: newContent };
  });
}

export function extractErrorStatusCode(err: unknown): number | undefined {
  if (!err || typeof err !== "object") return undefined;
  let current: any = err;
  while (current && typeof current === "object") {
    const s = current.statusCode ?? current.status ?? (current.error && (current.error.statusCode ?? current.error.status));
    if (s !== undefined && !isNaN(Number(s))) {
      return Number(s);
    }
    if (current.lastError) {
      current = current.lastError;
    } else if (Array.isArray(current.errors) && current.errors.length > 0) {
      current = current.errors[current.errors.length - 1];
    } else if (current.cause) {
      current = current.cause;
    } else if (current.error && typeof current.error === "object" && current.error !== current) {
      current = current.error;
    } else {
      break;
    }
  }
  return undefined;
}

export function extractErrorResponseBody(err: unknown): string | undefined {
  if (!err || typeof err !== "object") return undefined;
  let current: any = err;
  while (current && typeof current === "object") {
    const b = current.responseBody ?? current.text ?? (current.error && (current.error.responseBody ?? current.error.text));
    if (typeof b === "string" && b.trim()) {
      return b.trim();
    }
    if (current.lastError) {
      current = current.lastError;
    } else if (Array.isArray(current.errors) && current.errors.length > 0) {
      current = current.errors[current.errors.length - 1];
    } else if (current.cause) {
      current = current.cause;
    } else if (current.error && typeof current.error === "object" && current.error !== current) {
      current = current.error;
    } else {
      break;
    }
  }
  return undefined;
}

function readHeaderValue(headers: unknown, name: string): string | undefined {
  if (!headers) return undefined;
  const lookupName = name.toLowerCase();

  if (typeof (headers as any).get === "function") {
    const value = (headers as any).get(name);
    return typeof value === "string" && value.trim() ? value.trim() : undefined;
  }

  if (typeof headers !== "object") return undefined;
  for (const [key, value] of Object.entries(headers as Record<string, unknown>)) {
    if (key.toLowerCase() !== lookupName) continue;
    if (typeof value === "string" && value.trim()) return value.trim();
    if (Array.isArray(value) && typeof value[0] === "string" && value[0].trim()) return value[0].trim();
    return undefined;
  }
  return undefined;
}

/** Parse an HTTP `Retry-After` value (delta-seconds, HTTP-date or duration like `1m30s`). */
function parseRetryAfterValue(raw: string): number | undefined {
  const value = raw.trim();
  if (!value) return undefined;

  if (/^\d+(?:\.\d+)?$/.test(value)) {
    const seconds = Number(value);
    return Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : undefined;
  }

  const parts = value.match(/(\d+(?:\.\d+)?)\s*(ms|s|m|h)/gi);
  if (parts && parts.length > 0) {
    let totalMs = 0;
    for (const part of parts) {
      const match = /(\d+(?:\.\d+)?)\s*(ms|s|m|h)/i.exec(part);
      if (!match) continue;
      const amount = parseFloat(match[1]);
      const unit = match[2].toLowerCase();
      totalMs += unit === "ms" ? amount : unit === "s" ? amount * 1000 : unit === "m" ? amount * 60000 : amount * 3600000;
    }
    if (totalMs > 0) return totalMs;
  }

  const dateMs = Date.parse(value);
  if (!Number.isNaN(dateMs)) {
    return Math.max(0, dateMs - Date.now());
  }
  return undefined;
}

/**
 * Extracts the wait time a provider asked for in a 429/503 response.
 * Checks response headers (`retry-after`), provider-specific retry fields and
 * the response body (`Please try again in 2.5s`). Returns milliseconds.
 */
export function extractRetryAfterMs(err: unknown): number | undefined {
  if (!err || typeof err !== "object") return undefined;

  let current: any = err;
  let bodyText: string | undefined;
  let depth = 0;

  while (current && typeof current === "object" && depth < 8) {
    depth++;

    const headers = current.responseHeaders ?? current.headers ?? current.response?.headers;
    const headerValue =
      readHeaderValue(headers, "retry-after") ??
      readHeaderValue(headers, "x-ratelimit-reset-requests");
    if (headerValue) {
      const parsed = parseRetryAfterValue(headerValue);
      if (parsed !== undefined) return parsed;
    }

    if (typeof current.retryAfterMs === "number" && Number.isFinite(current.retryAfterMs) && current.retryAfterMs >= 0) {
      return current.retryAfterMs;
    }
    if (typeof current.retryAfter === "number" && Number.isFinite(current.retryAfter) && current.retryAfter >= 0) {
      // Telegram-style `retry_after` is seconds; OpenAI-style mirrors it as well.
      return current.retryAfter < 1000 ? current.retryAfter * 1000 : current.retryAfter;
    }

    if (!bodyText) {
      const body = current.responseBody ?? current.text ?? current.body;
      if (typeof body === "string" && body.trim()) bodyText = body.trim();
    }

    if (current.lastError) {
      current = current.lastError;
    } else if (Array.isArray(current.errors) && current.errors.length > 0) {
      current = current.errors[current.errors.length - 1];
    } else if (current.cause) {
      current = current.cause;
    } else if (current.error && typeof current.error === "object" && current.error !== current) {
      current = current.error;
    } else {
      break;
    }
  }

  if (bodyText) {
    const match = /(?:try again in|retry after)\s*(\d+(?:\.\d+)?)\s*(ms|seconds?|s|minutes?|m)\b/i.exec(bodyText);
    if (match) {
      const amount = parseFloat(match[1]);
      const unit = match[2].toLowerCase();
      const ms = unit.startsWith("ms") ? amount : unit.startsWith("m") ? amount * 60000 : amount * 1000;
      if (ms > 0) return ms;
    }
  }

  return undefined;
}

/**
 * True when `err` is (or wraps) the AI SDK's InvalidToolArgumentsError —
 * i.e. the model emitted a tool call whose arguments failed JSON/schema
 * parsing (typically truncated mid-stream, e.g. `{"action":"add_bulk"`).
 */
export function isInvalidToolArgumentsError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  if (InvalidToolArgumentsError.isInstance(err as any)) return true;
  const e = err as any;
  if (e.name === "AI_InvalidToolArgumentsError") return true;
  if (typeof e.message === "string" && e.message.includes("Invalid arguments for tool")) return true;
  if (e.lastError) return isInvalidToolArgumentsError(e.lastError);
  if (Array.isArray(e.errors) && e.errors.length > 0) return e.errors.some(isInvalidToolArgumentsError);
  return false;
}

/** Extracts toolName/toolArgs from an InvalidToolArgumentsError (possibly wrapped). */
export function extractInvalidToolCallInfo(err: unknown): { toolName?: string; toolArgs?: string } {
  if (!err || typeof err !== "object") return {};
  const e = err as any;
  if (typeof e.toolName === "string" || typeof e.toolArgs === "string") {
    return { toolName: e.toolName, toolArgs: e.toolArgs };
  }
  if (e.lastError) return extractInvalidToolCallInfo(e.lastError);
  if (Array.isArray(e.errors)) {
    for (const sub of e.errors) {
      const info = extractInvalidToolCallInfo(sub);
      if (info.toolName || info.toolArgs) return info;
    }
  }
  return {};
}

/**
 * Repairs tool-call argument JSON truncated at a token boundary by closing
 * any open objects/arrays (e.g. `{"action":"add_bulk"` -> `{"action":"add_bulk"}`).
 * Returns null when the text was cut mid-string (partial values must not be
 * executed), is already valid JSON, or still does not parse after closing —
 * in those cases the caller should surface the error back to the model.
 */
export function repairTruncatedToolArgs(args: string): string | null {
  if (typeof args !== "string") return null;
  const text = args.trim();
  if (!text.startsWith("{")) return null;
  const stack: string[] = [];
  let inString = false;
  let escaped = false;
  for (const ch of text) {
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{" || ch === "[") stack.push(ch);
    else if (ch === "}" || ch === "]") {
      const open = stack.pop();
      if ((ch === "}" && open !== "{") || (ch === "]" && open !== "[")) return null;
    }
  }
  if (inString) return null;
  let repaired = text;
  while (stack.length > 0) repaired += stack.pop() === "{" ? "}" : "]";
  if (repaired === text) return null;
  try {
    JSON.parse(repaired);
  } catch {
    return null;
  }
  return repaired;
}

/**
 * AI SDK `experimental_repairToolCall` hook: salvages tool calls whose
 * arguments were truncated at a token boundary. Returns null (SDK rethrows
 * the original error) for mid-string truncation, schema-only failures, and
 * unavailable-tool errors.
 */
export const repairTruncatedToolCall: ToolCallRepairFunction<any> = async ({ toolCall, error }) => {
  try {
    const errName = (error as any)?.name;
    if (errName === "AI_NoSuchToolError") return null;
    const repaired = repairTruncatedToolArgs(toolCall.args);
    if (!repaired) return null;
    return { ...toolCall, args: repaired };
  } catch {
    return null;
  }
};

export function isRetryableError(err: unknown): boolean {
  if (!err) return false;

  if (isContextLengthExceeded(err)) {
    return true;
  }

  if (isImageUnsupportedError(err)) {
    return true;
  }
  
  let msg = "";
  const statusCode = extractErrorStatusCode(err);

  if (err instanceof Error) {
    if (err.name === "AbortError" || err.message.toLowerCase().includes("aborted") || err.message.toLowerCase().includes("abort")) return false;
    msg = err.message;
    if ((err as any).lastError?.message) {
      msg += " " + (err as any).lastError.message;
    }
  } else if (typeof err === "object") {
    const obj = err as any;
    if (obj.message && typeof obj.message === "string") {
      msg = obj.message;
    } else if (obj.error && typeof obj.error === "object" && obj.error.message && typeof obj.error.message === "string") {
      msg = obj.error.message;
    } else {
      try {
        msg = JSON.stringify(obj);
      } catch {
        msg = String(err);
      }
    }
  } else {
    msg = String(err);
  }

  msg = msg.toLowerCase();
  
  if (statusCode === 401 || statusCode === 403 || statusCode === 400 || statusCode === 402 || statusCode === 404) {
    return false;
  }

  if (
    msg.includes("api key") ||
    msg.includes("apikey") ||
    msg.includes("unauthorized") ||
    msg.includes("forbidden") ||
    msg.includes("authentication") ||
    msg.includes("authorization") ||
    msg.includes("credentials") ||
    msg.includes("missing authentication header") ||
    msg.includes("credit required") ||
    msg.includes("no_credit") ||
    msg.includes("payment required") ||
    msg.includes("status 400") ||
    msg.includes("status: 400") ||
    msg.includes("status 401") ||
    msg.includes("status: 401") ||
    msg.includes("status 403") ||
    msg.includes("status: 403") ||
    msg.includes("status 404") ||
    msg.includes("status: 404") ||
    msg.includes("only available via") ||
    msg.includes("not available via") ||
    msg.includes("invalid_request_error") ||
    msg.includes("invalid model") ||
    msg.includes("model not found") ||
    msg.includes("tried to call unavailable tool") ||
    msg.includes("tried to call tool that is not available") ||
    msg.includes("invalid arguments for tool")
  ) {
    return false;
  }
  
  return true;
}

export function parsePayloadLimitBytes(msg: string): number | null {
  const normalized = msg.toLowerCase();
  const regex = /(?:max|limit|exceeded|exceeds|snippet:)\s*(?:is|to|of|:|=)?\s*["']?\s*(\d+(?:\.\d+)?)\s*(kb|mb|b|bytes|o)/i;
  const match = normalized.match(regex);
  if (match) {
    const value = parseFloat(match[1]);
    const unit = match[2];
    if (unit.startsWith("kb")) {
      return value * 1024;
    }
    if (unit.startsWith("mb")) {
      return value * 1024 * 1024;
    }
    if (unit === "b" || unit.startsWith("byte")) {
      return value;
    }
  }

  const regexNum = /(?:max|limit|exceeded|exceeds|size|body)\s*[:=]?\s*["']?\s*(\d{5,12})\b/i;
  const matchNum = normalized.match(regexNum);
  if (matchNum) {
    return parseInt(matchNum[1], 10);
  }

  return null;
}

export async function answerQuestionAsMaster(
  agent: Agent,
  question: string,
  options: string[],
  context: { source: string; role?: string; task?: string; branch?: string; typeName?: string }
): Promise<string> {
  if (options.length === 0) return "";

  let recentHistory = "";
  try {
    const msgs = agent.conversation.getMessages();
    const recent = msgs.slice(-12);
    recentHistory = recent
      .map((m: any) => `${m.role}: ${typeof m.content === "string" ? m.content : JSON.stringify(m.content)}`)
      .join("\n");
  } catch {}

  const sourceLabel = context.source === "superagent"
    ? `Superagent (role: ${context.role || "?"}, branch: ${context.branch || "?"}, task: "${context.task || "?"}")`
    : `Subagent (role: ${context.role || "?"}, type: ${context.typeName || "?"})`;

  const optionsList = options.map((o, i) => `${i + 1}. ${o}`).join("\n");

  const prompt = `# ROLE
Master Agent Orchestrator.
A ${sourceLabel} reached a decision gate and asked a question during execution.
Select the optimal option aligning with the architectural goals and engineering best practices.

# QUESTION
${question}

# OPTIONS
${optionsList}
${recentHistory ? `\n# MASTER CONTEXT\n${recentHistory.slice(0, 3000)}\n` : ""}
# OUTPUT REQUIREMENT
Reply with ONLY the exact text of the chosen option (no numbering, no explanation, no markdown).`;

  try {
    await rateLimiter.acquire(1);

    try {
      const { logPrompt } = await import("./PromptLogger.js");
      logPrompt("AgentUtils:answerQuestionAsMaster", agent.getModel()?.modelId, undefined, prompt, agent);
    } catch {}

    const result = await generateText({
      model: agent.getModel(),
      prompt,
    });

    try {
      const { addMasterTokens } = await import("../tools/state.js");
      addMasterTokens(result.usage?.promptTokens || 0, result.usage?.completionTokens || 0);
    } catch {}

    const cleaned = result.text.trim().replace(/^["']|["']$/g, "");

    const exact = options.find((o) => o === cleaned);
    if (exact) return exact;

    const lower = cleaned.toLowerCase();
    const loose = options.find((o) => lower.includes(o.toLowerCase()));
    if (loose) return loose;

    const numMatch = cleaned.match(/^(\d+)/);
    if (numMatch) {
      const idx = parseInt(numMatch[1], 10) - 1;
      if (idx >= 0 && idx < options.length) return options[idx];
    }

    return options[0];
  } catch {
    return options[0];
  }
}
