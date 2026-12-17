import { generateText } from "ai";
import { Message, contentToString } from "../../conversation.js";
import { getSettings } from "../../config/jsonConfig.js";
import { TokenTracker } from "../TokenTracker.js";
import { formatToolEvidence } from "../ToolEvidence.js";

/**
 * Summarization must survive long transcripts.
 *
 * The previous implementation formatted the whole pruned pile and then sliced
 * it to the first 80k characters, which kept the *oldest* messages and dropped
 * the newest ones silently. Here the pile is split into token-bounded parts,
 * every part is summarized, and the partial summaries are reduced into the
 * final structured summary. Outstanding content is never dropped without being
 * represented in a summary.
 */

/** Tokens per map chunk. Fits comfortably inside 128k windows. */
export const CHUNK_TOKEN_BUDGET = 40_000;

const MAX_PARTIAL_CHARS = 8_000;
const SUMMARY_SYSTEM_PROMPT =
  "You are a helpful system agent that summarizes conversation history logs to save token context window space.";

export function formatSummaryInput(messages: Message[], maxChars = CHUNK_TOKEN_BUDGET * 4): string {
  const formatted = messages
    .map((m) => {
      const role = m.role.toUpperCase();
      let details = contentToString(m.content) || "";
      if (m.toolCalls && m.toolCalls.length > 0) {
        // Tool arguments carry the file paths, commands and parameters the
        // agent actually acted on; names alone lose that evidence.
        details += `\n[Tool Calls]: ${m.toolCalls
          .map((tc) => `${tc.name}(${summarizeToolArgs(tc.args)})`)
          .join(", ")}`;
      }
      if (m.toolResults && m.toolResults.length > 0) {
        // Tool results hold errors, test outcomes and file evidence. Without
        // them the summarizer invents status from the assistant's prose.
        details += `\n[Tool Results]: ${m.toolResults
          .map((tr) => `${tr.name}: ${formatToolEvidence(tr.result, tr.name, !!tr.isError, 900)}`)
          .join(" | ")}`;
      }
      return `[${role}]: ${details}`;
    })
    .join("\n\n");

  if (formatted.length <= maxChars) return formatted;
  // Only a single oversized message can reach this branch: chunk planning
  // never puts more than one such message in a chunk. Keep head AND tail:
  // conclusions and final errors usually live at the end of long outputs.
  const headChars = Math.floor(maxChars * 0.7);
  const tailChars = maxChars - headChars;
  return (
    formatted.slice(0, headChars) +
    "\n[... middle omitted for summary input ...]\n" +
    formatted.slice(-tailChars)
  );
}

/** Compact one tool-call argument bag for the summarizer: paths and commands
 * survive verbatim, large payloads are clipped with an explicit marker. */
function summarizeToolArgs(args: Record<string, unknown> | undefined): string {
  if (!args || typeof args !== "object") return "";
  const parts: string[] = [];
  for (const [key, value] of Object.entries(args).slice(0, 8)) {
    if (typeof value === "string") {
      parts.push(`${key}=${value.length > 200 ? value.slice(0, 200) + "…" : value}`);
    } else if (typeof value === "number" || typeof value === "boolean") {
      parts.push(`${key}=${value}`);
    } else if (Array.isArray(value)) {
      parts.push(`${key}=[${value.slice(0, 4).map((v) => String(v).slice(0, 80)).join(", ")}]`);
    }
  }
  return parts.join(", ");
}

/**
 * Split messages into chronological chunks whose estimated size stays within
 * `tokenBudget`. Every message lands in exactly one chunk. A message larger
 * than the budget becomes its own chunk (formatting then truncates it with an
 * explicit marker).
 */
export function planSummaryChunks(
  messages: Message[],
  estimate: (message: Message) => number,
  tokenBudget = CHUNK_TOKEN_BUDGET
): Message[][] {
  if (messages.length === 0) return [];
  const budget = Math.max(1000, tokenBudget);
  const chunks: Message[][] = [];
  let current: Message[] = [];
  let currentTokens = 0;

  for (const message of messages) {
    const rawCost = estimate(message);
    const cost = Number.isFinite(rawCost) && rawCost > 0 ? rawCost : 0;
    if (current.length > 0 && currentTokens + cost > budget) {
      chunks.push(current);
      current = [];
      currentTokens = 0;
    }
    current.push(message);
    currentTokens += cost;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

function buildPartPrompt(content: string, index: number, total: number): string {
  return `You are a helper system node. Summarize PART ${index + 1} of ${total} of a coding-assistant conversation history. The parts will be merged into one summary later, so keep this part self-contained and dense.

Preserve, when present:
- user goals and explicit constraints
- decisions and their reasons
- file paths, function names, commands, tool names
- errors, failed attempts and their cause
- verification/test/build status
- unfinished work and next steps

Output short Markdown bullets. No filler, no repetition.

---
CONVERSATION PART ${index + 1}/${total}:
${content}`;
}

function buildFinalPrompt(material: string): string {
  return `You are a helper system node. Summarize the assistant conversation history into a clear, human-readable summary.

Structure:
### 🎯 User Goal
- What the user requested.

### 🛠️ Key Actions Taken
- Key actions, research, writing, artifacts, commands, and decisions where relevant.

### 🔍 Current State
- Current state, open questions, and test/build status where relevant.

### 📌 Decisions, Pending Work & Blockers
- Explicit decisions and their reasons.
- Unfinished tasks, pending checklist items, and next steps.
- Blockers, errors, and failed attempts with their cause.

Keep the summary natural, clear, direct, and formatted with clean Markdown bullet points. Preserve key file paths, function names, and technical decisions. Do not invent details that are absent below.

---
CONVERSATION MATERIAL:
${material}`;
}

async function requestSummary(
  prompt: string,
  opts: { model: any; abortSignal?: AbortSignal; label: string; modelName?: string }
): Promise<string> {
  const maxRetries = 3;
  const baseDelay = 2000;
  let attempt = 0;

  while (true) {
    try {
      try {
        const { logPrompt } = await import("../../agent/PromptLogger.js");
        logPrompt(opts.label, opts.modelName, SUMMARY_SYSTEM_PROMPT, prompt);
      } catch {
        // Prompt logging is best-effort.
      }
      // Per-attempt timeout so one hung chunk cannot stall compaction
      // indefinitely; the caller's signal still wins via AbortSignal.any.
      const timeoutSignal = AbortSignal.timeout(120_000);
      const anyFn = (AbortSignal as any).any?.bind(AbortSignal);
      const attemptSignal = opts.abortSignal && anyFn ? anyFn([opts.abortSignal, timeoutSignal]) : (opts.abortSignal ?? timeoutSignal);
      const result = await generateText({
        model: opts.model,
        system: SUMMARY_SYSTEM_PROMPT,
        prompt,
        // Summaries are budget-assumed at ~4k tokens of overhead downstream;
        // cap generation so an unbounded reply cannot blow the keep-math.
        maxTokens: 4096,
        abortSignal: attemptSignal,
      });
      return result.text;
    } catch (err: unknown) {
      // Caller aborts and per-attempt timeouts fail fast to the heuristic
      // fallback instead of burning all retries on a hung endpoint.
      if (err instanceof Error && (err.name === "AbortError" || err.name === "TimeoutError")) throw err;
      attempt++;
      if (attempt > maxRetries) throw err;
      if (opts.abortSignal?.aborted) throw err as Error;
      await new Promise((resolve) => setTimeout(resolve, baseDelay * Math.pow(2, attempt - 1)));
    }
  }
}

export interface ChunkedSummaryOptions {
  messages: Message[];
  model: any;
  abortSignal?: AbortSignal;
/** Prompt-log label, e.g. "SummarizationStrategy:summarizeMessages". */
  label: string;
  modelName?: string;
  tokenBudget?: number;
}

export interface ChunkedSummaryResult {
  summary: string;
  /** Number of map chunks summarized (0 when nothing needed summarization). */
  chunkCount: number;
  /** Map calls executed concurrently; 1 means sequential. */
  parallel: number;
  durationMs: number;
}

/**
 * Map-reduce summarization that covers the whole pruned pile.
 * One message in, one structured summary out plus latency telemetry.
 */
export async function summarizeMessagesChunked(
  options: ChunkedSummaryOptions
): Promise<ChunkedSummaryResult> {
  const startedAt = Date.now();
  const { messages, model, abortSignal, label, modelName } = options;
  if (messages.length === 0) {
    return { summary: "No messages pruned.", chunkCount: 0, parallel: 1, durationMs: 0 };
  }

  const tracker = new TokenTracker(modelName || "");
  await tracker.ensureEncoder();
  const estimate = (message: Message) => tracker.estimateTokens(message);

  const chunks = planSummaryChunks(messages, estimate, options.tokenBudget ?? CHUNK_TOKEN_BUDGET);
  if (chunks.length <= 1) {
    const summary = await requestSummary(buildFinalPrompt(formatSummaryInput(messages)), {
      model,
      abortSignal,
      label,
      modelName,
    });
    return {
      summary,
      chunkCount: chunks.length,
      parallel: 1,
      durationMs: Date.now() - startedAt,
    };
  }

  const summarizeChunk = async (index: number): Promise<string> => {
    const content = formatSummaryInput(chunks[index]);
    const partial = await requestSummary(buildPartPrompt(content, index, chunks.length), {
      model,
      abortSignal,
      label: `${label}:chunk${index + 1}`,
      modelName,
    });
    return partial.trim().length > MAX_PARTIAL_CHARS
      ? partial.trim().slice(0, Math.floor(MAX_PARTIAL_CHARS * 0.7)) +
        "\n[... middle omitted ...]\n" +
        partial.trim().slice(-Math.ceil(MAX_PARTIAL_CHARS * 0.3))
      : partial.trim();
  };

  let concurrencyLimit = 0;
  try {
    concurrencyLimit = getSettings().concurrencyLimit ?? 0;
  } catch {
    // Settings unavailable: stay sequential.
  }
  const parallel = concurrencyLimit > 1 ? Math.min(concurrencyLimit, chunks.length) : 1;

  const partials = new Array<string>(chunks.length);
  if (parallel <= 1) {
    for (let index = 0; index < chunks.length; index++) {
      if (abortSignal?.aborted) throw Object.assign(new Error("Summary aborted"), { name: "AbortError" });
      partials[index] = await summarizeChunk(index);
    }
  } else {
    // Bounded pool: the operator allowed parallel requests, so map chunks run
    // concurrently while still respecting that exact ceiling.
    let cursor = 0;
    const workers = Array.from({ length: parallel }, async () => {
      while (true) {
        const index = cursor++;
        if (index >= chunks.length) return;
        if (abortSignal?.aborted) throw Object.assign(new Error("Summary aborted"), { name: "AbortError" });
        partials[index] = await summarizeChunk(index);
      }
    });
    await Promise.all(workers);
  }

  const summary = await requestSummary(buildFinalPrompt(partials.join("\n\n")), {
    model,
    abortSignal,
    label: `${label}:reduce`,
    modelName,
  });

  return {
    summary,
    chunkCount: chunks.length,
    parallel,
    durationMs: Date.now() - startedAt,
  };
}
