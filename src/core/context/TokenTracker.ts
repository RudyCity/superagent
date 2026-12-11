import { Message, MessageContent, contentToString } from "../conversation.js";
import { getSettings } from "../config/jsonConfig.js";

export interface TokenBreakdown {
  systemPrompt: number;
  messages: number;
  toolCalls: number;
  toolResults: number;
  total: number;
  /**
   * Tokens removed from tool-role results by Conversation.stripOldToolResults,
   * recovered from the "[truncated — structured tool result: N characters]"
   * marker embedded in each preview. `total` deliberately excludes these (it
   * measures what will actually be sent), but compaction decisions must use
   * total + strippedTokens: otherwise the stripper keeps the live estimate
   * permanently below the compaction threshold and summarization never runs.
   */
  strippedTokens: number;
}

const STRIPPED_RESULT_MARKER = /\[truncated \u2014 structured tool result: (\d+) characters/;
const STRIPPED_CHARS_PER_TOKEN = 4;

const MAX_CACHE_SIZE = 500;

/** Simple LRU eviction: when Map exceeds MAX_CACHE_SIZE, drop the oldest entry. */
function lruSet<K, V>(map: Map<K, V>, key: K, value: V): void {
  if (map.size >= MAX_CACHE_SIZE) {
    const oldest = map.keys().next().value;
    map.delete(oldest!);
  }
  map.set(key, value);
}

let sharedEncoder: any = null;
let sharedEncoderReady: Promise<void> | null = null;

async function getSharedEncoder(): Promise<any> {
  if (sharedEncoder) return sharedEncoder;
  if (!sharedEncoderReady) {
    sharedEncoderReady = (async () => {
      try {
        const { get_encoding } = await import("tiktoken");
        sharedEncoder = get_encoding("cl100k_base");
      } catch {
        sharedEncoder = null;
      }
    })();
  }
  await sharedEncoderReady;
  return sharedEncoder;
}

export class TokenTracker {
  private model: string;
  private cache: Map<string, number> = new Map();
  private breakdownCache: Map<string, { content: number; toolCalls: number; toolResults: number }> = new Map();
  /** Resolved once tiktoken is ready (or failed). Created on first use. */
  private encoderReady: Promise<void> | null = null;

  constructor(model: string) {
    this.model = model;
  }

  /**
   * Start loading the tiktoken encoder on first use instead of in the
   * constructor. Every session used to pay the WASM import and the cl100k rank
   * tables (~30 MB RSS) before counting a single token.
   */
  private ensureEncoderStarted(): Promise<void> {
    if (!this.encoderReady) this.encoderReady = this.initEncoder();
    return this.encoderReady;
  }

  private async initEncoder(): Promise<void> {
    await getSharedEncoder();
  }

  /** Await this before the first token estimate to ensure encoder is loaded. */
  async ensureEncoder(): Promise<void> {
    return this.ensureEncoderStarted();
  }

  setModel(model: string): void {
    if (this.model !== model) {
      this.model = model;
      this.cache.clear();
      this.breakdownCache.clear();
    }
  }

  getModel(): string {
    return this.model;
  }

  static modelSupportsVision(modelName: string): boolean {
    if (!modelName) return false;
    const name = modelName.toLowerCase();
    if (
      name.includes("liquid") ||
      name.includes("lfm-") ||
      name.includes("deepseek-chat") ||
      name.includes("deepseek-coder") ||
      name.includes("deepseek-r1") ||
      name.includes("mistral-7b") ||
      name.includes("llama-3-8b") ||
      name.includes("llama-3-70b") ||
      name.includes("llama-3.1-8b") ||
      name.includes("llama-3.1-70b") ||
      name.includes("llama-3.2-1b") ||
      name.includes("llama-3.2-3b") ||
      name.includes("gemma-2-")
    ) {
      return false;
    }
    if (
      name.includes("claude-3") ||
      name.includes("claude") ||
      name.includes("gpt-4o") ||
      name.includes("gpt-4.5") ||
      name.includes("gpt-4-vision") ||
      name.includes("o1") ||
      name.includes("o3") ||
      name.includes("gemini") ||
      name.includes("gemma-3") ||
      name.includes("vision") ||
      name.includes("-vl") ||
      name.includes("vl-") ||
      name.includes("qwen") ||
      name.includes("pixtral") ||
      name.includes("llava") ||
      name.includes("llama-3.2")
    ) {
      return true;
    }
    return false;
  }

  /**
   * Public helper to estimate tokens for a free-form string using the same
   * tiktoken encoder as the rest of the tracker. Useful for streaming
   * text where we don't yet have a full Message object.
   */
  estimateText(text: string): number {
    if (!text) return 0;
    return this.countText(text);
  }

  estimateTokens(message: Message): number {
    const hash = this.hashMessage(message);

    if (this.cache.has(hash)) {
      return this.cache.get(hash)!;
    }

    let tokens = this.countContent(message.content);

    if (message.toolCalls) {
      for (const call of message.toolCalls) {
        tokens += this.countText(JSON.stringify(call.args));
      }
    }

    // P0-2: tool results belong to the role:"tool" message that carries them.
    // Counting them on every role double-counted each result (the assistant
    // message used to hold a copy too), inflating the estimate and triggering
    // premature compaction.
    if (message.role === "tool" && message.toolResults) {
      for (const result of message.toolResults) {
        const resultStr = typeof result.result === "string" ? result.result : JSON.stringify(result.result);
        tokens += this.countText(resultStr);
      }
    }

    lruSet(this.cache, hash, tokens);
    return tokens;
  }

  estimateTokensForAll(messages: Message[]): TokenBreakdown {
    let systemPrompt = 0;
    let messagesTokens = 0;
    let toolCalls = 0;
    let toolResults = 0;
    let strippedChars = 0;

    for (const msg of messages) {
      const hash = this.hashMessage(msg);
      let cached = this.breakdownCache.get(hash);

      if (!cached) {
        let content = this.countContent(msg.content);
        let tcTokens = 0;
        if (msg.toolCalls) {
          for (const call of msg.toolCalls) {
            tcTokens += this.countText(JSON.stringify(call.args));
          }
        }
        let trTokens = 0;
        // P0-2: only the role:"tool" message owns its results. Counting them on
        // any other role double-counted every result in the transcript.
        if (msg.role === "tool" && msg.toolResults) {
          for (const result of msg.toolResults) {
            const resultStr = typeof result.result === "string" ? result.result : JSON.stringify(result.result);
            trTokens += this.countText(resultStr);
          }
        }
        cached = { content, toolCalls: tcTokens, toolResults: trTokens };
        lruSet(this.breakdownCache, hash, cached);
      }

      if (msg.role === "system") {
        systemPrompt += cached.content;
      } else {
        messagesTokens += cached.content;
      }
      toolCalls += cached.toolCalls;
      toolResults += cached.toolResults;

      // Stripped-token accounting is intentionally NOT cached with the
      // breakdown: it is derived from the preview marker on the live string,
      // so it stays correct after truncation, pruning, or message replacement.
      if (msg.role === "tool" && msg.toolResults) {
        for (const result of msg.toolResults) {
          if (typeof result.result !== "string") continue;
          const marker = STRIPPED_RESULT_MARKER.exec(result.result);
          if (marker) {
            strippedChars += Math.max(0, Number(marker[1]) - result.result.length);
          }
        }
      }
    }

    return {
      systemPrompt,
      messages: messagesTokens,
      toolCalls,
      toolResults,
      total: systemPrompt + messagesTokens + toolCalls + toolResults,
      strippedTokens: Math.ceil(strippedChars / STRIPPED_CHARS_PER_TOKEN),
    };
  }

  /**
   * Stripped-token equivalent for a single message: tokens removed from its
   * tool results by stripOldToolResults, recovered from the preview marker.
   * Retention budgeting uses live + stripped so a kept window full of
   * previews cannot look artificially small to compaction strategies.
   */
  estimateStrippedTokens(message: Message): number {
    if (message.role !== "tool" || !message.toolResults) return 0;
    let strippedChars = 0;
    for (const result of message.toolResults) {
      if (typeof result.result !== "string") continue;
      const marker = STRIPPED_RESULT_MARKER.exec(result.result);
      if (marker) {
        strippedChars += Math.max(0, Number(marker[1]) - result.result.length);
      }
    }
    return Math.ceil(strippedChars / STRIPPED_CHARS_PER_TOKEN);
  }

  getBreakdown(messages: Message[], systemPrompt?: string): TokenBreakdown {
    const breakdown = this.estimateTokensForAll(messages);

    if (systemPrompt) {
      const sysTokens = this.countText(systemPrompt);
      breakdown.systemPrompt += sysTokens;
      breakdown.total += sysTokens;
    }

    return breakdown;
  }

  private countContent(content: MessageContent): number {
    if (!content) return 0;

    if (typeof content === "string") {
      return this.countText(content);
    }

    let tokens = 0;
    for (const part of content) {
      if (part.type === "text") {
        tokens += this.countText(part.text);
      } else if (part.type === "image") {
        // Multi-modal image token overhead (Anthropic is ~1600 tokens)
        tokens += 1600;
      }
    }
    return tokens;
  }

  private countText(text: string): number {
    if (!text) return 0;

    // Kick off the encoder on the first count; synchronous callers keep the
    // heuristic fallback until it resolves.
    void this.ensureEncoderStarted();

    const encoder = sharedEncoder;
    if (encoder) {
      try {
        return encoder.encode(text).length;
      } catch {
        // Fall through to heuristic
      }
    }

    // Fallback: improved heuristic
    const hasCode = /[{}\[\]()=<>]/.test(text);
    const hasCJK = /[\u4e00-\u9fff\u3040-\u309f\u30a0-\u30ff]/.test(text);

    let ratio = 4;
    if (hasCode) ratio = 3;
    if (hasCJK) ratio = 2;

    return Math.ceil(text.length / ratio);
  }

  /**
   * Stable hash computed WITHOUT materializing the full joined content string.
   * Walks content parts accumulating total length plus 64-char head/tail slices,
   * mirroring contentToString's join(" ") semantics for identity purposes.
   */
  private hashMessage(message: Message): string {
    const segments =
      typeof message.content === "string"
        ? [message.content]
        : Array.isArray(message.content)
          ? message.content.map((p) => (p && p.type === "text" ? p.text : "[image]"))
          : [];

    let contentLen = 0;
    let head = "";
    let tail = "";
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i];
      if (i > 0) {
        contentLen += 1;
        if (head.length < 64) head += " ";
      }
      contentLen += seg.length;
      if (head.length < 64) head += seg.slice(0, 64 - head.length);
    }
    // Middle slice: head/tail alone miss same-length edits in the center.
    let mid = "";
    {
      let offset = 0;
      const midStart = Math.floor(contentLen / 2);
      let foundMid = false;
      for (let i = 0; i < segments.length && !foundMid; i++) {
        const segWithSep = i > 0 ? " " + segments[i] : segments[i];
        if (midStart >= offset && midStart < offset + segWithSep.length) {
          mid = segWithSep.slice(midStart - offset, midStart - offset + 64);
          for (let j = i + 1; j < segments.length && mid.length < 64; j++) {
            mid += " " + segments[j].slice(0, 64 - mid.length - 1);
          }
          foundMid = true;
        }
        offset += segWithSep.length;
      }
    }
    let remaining = 64;
    for (let i = segments.length - 1; i >= 0 && remaining > 0; i--) {
      const seg = segments[i];
      const take = Math.min(remaining, seg.length);
      tail = seg.slice(seg.length - take) + tail;
      remaining -= take;
      if (remaining > 0 && i > 0) {
        tail = " " + tail;
        remaining -= 1;
      }
    }

    const normalizedHead = head.replace(/\s+/g, " ");
    const normalizedMid = mid.replace(/\s+/g, " ");
    const normalizedTail = tail.replace(/\s+/g, " ");
    return `${message.role}:${contentLen}:${message.timestamp || 0}:${message.toolCalls?.length || 0}:${message.toolResults?.length || 0}:${normalizedHead}:${normalizedMid}:${normalizedTail}`;
  }
}

