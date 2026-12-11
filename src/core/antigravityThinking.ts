/**
 * Antigravity thinking-signature recovery: persistent signature cache (memory +
 * disk, TTL 1h), conversation-stable session keys, Claude thinking
 * sanitization (cached-real restore / sentinel bypass), tool-loop recovery,
 * and response signature capture. Split from antigravityAuth.ts; the
 * fetch transform lives there and re-exports this API.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { getRootConfigDir } from "./config/paths.js";
import { recordPromptCacheUsage } from "./telemetry/promptCacheTelemetry.js";

// ---------------------------------------------------------------------------
// Thinking-signature recovery (Claude models via v1internal)
//
// Claude thinking blocks round-trip with thought signatures the backend
// validates. Signatures captured from responses are cached (memory + disk,
// TTL 1h) keyed by session+model+project+conversation+text hash so they
// survive process restarts. On requests, Claude thinking parts are
// sanitized: cached real signatures are restored, missing/foreign ones are
// replaced with the official `skip_thought_signature_validator` sentinel
// (the same bypass the reference plugin and Google's own clients use),
// tool calls get a signed thinking block injected from cache when history
// lost it, the first functionCall of each block always carries a signature
// (later parallel calls never do), and a corrupted tool loop (turn started
// without thinking) is closed with synthetic messages so Claude can start
// a fresh thinking turn instead of failing permanently.
// ---------------------------------------------------------------------------

/** Official bypass sentinel the backend accepts in place of a real signature. */
export const ANTIGRAVITY_SKIP_SIGNATURE = "skip_thought_signature_validator";

const MIN_SIGNATURE_LENGTH = 50;
const SIGNATURE_CACHE_TTL_MS = 60 * 60 * 1000;
const SIGNATURE_CACHE_MAX_ENTRIES = 500;
const SIGNATURE_LAST_MAX_SESSIONS = 100;
const SIGNATURE_LAST_TEXT_MAX_CHARS = 4000;

interface SignatureStoreFile {
  entries: Record<string, { signature: string; ts: number }>;
  lastBySession: Record<string, { text: string; ts: number }>;
}

let signatureStoreMemory: SignatureStoreFile | null = null;

export function getAntigravitySignatureCachePath(): string {
  return path.join(getRootConfigDir(), "antigravity-thought-signatures.json");
}

function loadSignatureStore(): SignatureStoreFile {
  if (signatureStoreMemory) return signatureStoreMemory;
  try {
    const raw = fs.readFileSync(getAntigravitySignatureCachePath(), "utf-8");
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object") {
      signatureStoreMemory = {
        entries: parsed.entries && typeof parsed.entries === "object" ? parsed.entries : {},
        lastBySession: parsed.lastBySession && typeof parsed.lastBySession === "object" ? parsed.lastBySession : {},
      };
      return signatureStoreMemory;
    }
  } catch {}
  signatureStoreMemory = { entries: {}, lastBySession: {} };
  return signatureStoreMemory;
}

function persistSignatureStore(): void {
  const store = loadSignatureStore();
  const now = Date.now();
  for (const [key, entry] of Object.entries(store.entries)) {
    if (now - entry.ts > SIGNATURE_CACHE_TTL_MS) delete store.entries[key];
  }
  const entryKeys = Object.keys(store.entries);
  if (entryKeys.length > SIGNATURE_CACHE_MAX_ENTRIES) {
    const oldest = entryKeys
      .map((k) => ({ k, ts: store.entries[k].ts }))
      .sort((a, b) => a.ts - b.ts)
      .slice(0, entryKeys.length - SIGNATURE_CACHE_MAX_ENTRIES);
    for (const { k } of oldest) delete store.entries[k];
  }
  for (const [key, entry] of Object.entries(store.lastBySession)) {
    if (now - entry.ts > SIGNATURE_CACHE_TTL_MS) delete store.lastBySession[key];
  }
  const sessionKeys = Object.keys(store.lastBySession);
  if (sessionKeys.length > SIGNATURE_LAST_MAX_SESSIONS) {
    const oldest = sessionKeys
      .map((k) => ({ k, ts: store.lastBySession[k].ts }))
      .sort((a, b) => a.ts - b.ts)
      .slice(0, sessionKeys.length - SIGNATURE_LAST_MAX_SESSIONS);
    for (const { k } of oldest) delete store.lastBySession[k];
  }
  try {
    const filePath = getAntigravitySignatureCachePath();
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify(store, null, 2), { mode: 0o600 });
  } catch {
    // Cache persistence is best-effort; the in-memory store still applies.
  }
}

function signatureCacheKey(sessionKey: string, text: string): string {
  const hash = createHash("sha256").update(text, "utf8").digest("hex").slice(0, 16);
  return `${sessionKey}:${hash}`;
}

/** Cached real signature for a thinking text in this session, if fresh. */
export function getCachedAntigravitySignature(sessionKey: string, text: string): string | undefined {
  if (!sessionKey || !text) return undefined;
  const entry = loadSignatureStore().entries[signatureCacheKey(sessionKey, text)];
  if (!entry) return undefined;
  if (Date.now() - entry.ts > SIGNATURE_CACHE_TTL_MS) return undefined;
  return entry.signature;
}

/** Store a signature captured from a response (also remembers it as the session's last thinking). */
export function cacheAntigravitySignature(sessionKey: string, text: string, signature: string): void {
  if (!sessionKey || !text || !signature) return;
  const store = loadSignatureStore();
  store.entries[signatureCacheKey(sessionKey, text)] = { signature, ts: Date.now() };
  store.lastBySession[sessionKey] = {
    text: text.slice(0, SIGNATURE_LAST_TEXT_MAX_CHARS),
    ts: Date.now(),
  };
  persistSignatureStore();
}

/** Most recent thinking text captured for this session (for tool-use injection). */
export function getLastAntigravityThinking(sessionKey: string): string | undefined {
  const entry = loadSignatureStore().lastBySession[sessionKey];
  if (!entry || Date.now() - entry.ts > SIGNATURE_CACHE_TTL_MS) return undefined;
  return entry.text;
}

export function setLastAntigravityThinking(sessionKey: string, text: string): void {
  if (!sessionKey || !text) return;
  loadSignatureStore().lastBySession[sessionKey] = {
    text: text.slice(0, SIGNATURE_LAST_TEXT_MAX_CHARS),
    ts: Date.now(),
  };
  persistSignatureStore();
}

/** Clear the signature cache (one session, or entirely when omitted). */
export function clearAntigravitySignatureCache(sessionKey?: string): void {
  const store = loadSignatureStore();
  if (sessionKey) {
    for (const key of Object.keys(store.entries)) {
      if (key.startsWith(`${sessionKey}:`)) delete store.entries[key];
    }
    delete store.lastBySession[sessionKey];
    persistSignatureStore();
    return;
  }
  signatureStoreMemory = { entries: {}, lastBySession: {} };
  try {
    fs.unlinkSync(getAntigravitySignatureCachePath());
  } catch {}
}

// ---------------------------------------------------------------------------
// Conversation identity (stable across restarts for the same thread)
// ---------------------------------------------------------------------------

function extractPartsText(parts: unknown): string {
  if (typeof parts === "string") return parts;
  if (!Array.isArray(parts)) return "";
  return parts
    .map((p: any) => (p && typeof p === "object" && typeof p.text === "string" ? p.text : ""))
    .filter(Boolean)
    .join("\n");
}

/**
 * Stable conversation key: explicit ids win, otherwise a hash of the
 * system instruction + first user message (mirrors the reference plugin).
 */
export function resolveAntigravityConversationKey(payload: Record<string, any>): string {
  const candidates = [
    payload.conversationId,
    payload.conversation_id,
    payload.thread_id,
    payload.threadId,
    payload.chat_id,
    payload.chatId,
    payload.sessionId,
    payload.session_id,
    payload.metadata?.conversation_id,
    payload.metadata?.conversationId,
    payload.metadata?.thread_id,
    payload.metadata?.threadId,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim()) return candidate.trim();
  }
  const systemSeed = extractPartsText(payload.systemInstruction?.parts ?? payload.systemInstruction ?? payload.system ?? payload.system_instruction);
  let messageSeed = "";
  if (Array.isArray(payload.contents)) {
    const users = payload.contents.filter((c: any) => c?.role === "user");
    const first = users[0] && Array.isArray(users[0].parts) ? extractPartsText(users[0].parts) : "";
    const last = users.length > 0 && Array.isArray(users[users.length - 1].parts)
      ? extractPartsText(users[users.length - 1].parts)
      : "";
    messageSeed = first || last;
  }
  const seed = [systemSeed, messageSeed].filter(Boolean).join("|");
  if (!seed) return "default";
  return `seed-${createHash("sha256").update(seed, "utf8").digest("hex").slice(0, 16)}`;
}

/** Signature-cache/session key tying a conversation to model+project. */
export function antigravitySignatureSessionKey(model: string, projectId: string, conversationKey: string): string {
  return `${model}:${projectId}:${conversationKey}`;
}

// ---------------------------------------------------------------------------
// Thinking-part sanitization + tool-loop recovery (contents-format payloads)
// ---------------------------------------------------------------------------

function isClaudeModelName(model: string): boolean {
  return model.toLowerCase().includes("claude");
}

function isGeminiModelName(model: string): boolean {
  return model.toLowerCase().includes("gemini");
}

function isClaudeThinkingModel(model: string, payload: Record<string, any>): boolean {
  if (!isClaudeModelName(model)) return false;
  if (model.toLowerCase().includes("thinking")) return true;
  const gc = payload.generationConfig ?? payload.generation_config;
  return !!gc && typeof gc === "object" && (gc.thinkingConfig != null || gc.thinking_config != null);
}

function isThinkingPart(part: any): boolean {
  return !!(
    part &&
    typeof part === "object" &&
    (part.thought === true || part.type === "thinking" || part.type === "redacted_thinking" || part.type === "reasoning")
  );
}

function isToolPart(part: any): boolean {
  return !!(part && typeof part === "object" && (part.functionCall || part.functionResponse));
}

function getThinkingText(part: any): string {
  if (!part || typeof part !== "object") return "";
  if (typeof part.text === "string") return part.text;
  if (typeof part.thinking === "string") return part.thinking;
  return "";
}

function hasSignatureField(part: any): boolean {
  return !!(
    part &&
    typeof part === "object" &&
    ("thoughtSignature" in part || "thought_signature" in part || "signature" in part)
  );
}

function eachContentParts(payload: Record<string, any>, fn: (parts: any[]) => any[]): void {
  if (Array.isArray(payload.contents)) {
    payload.contents = payload.contents.map((content: any) => {
      if (!content || typeof content !== "object" || !Array.isArray(content.parts)) return content;
      return { ...content, parts: fn(content.parts) };
    });
  }
  if (Array.isArray(payload.messages)) {
    payload.messages = payload.messages.map((message: any) => {
      if (!message || typeof message !== "object" || !Array.isArray(message.content)) return message;
      return { ...message, content: fn(message.content) };
    });
  }
}

/** Strip foreign-model signature fields (Gemini sigs off Claude parts and vice versa). */
function sanitizeCrossModel(payload: Record<string, any>, model: string): void {
  const target = isClaudeModelName(model) ? "claude" : isGeminiModelName(model) ? "gemini" : "unknown";
  if (target === "unknown") return;
  eachContentParts(payload, (parts) =>
    parts.map((part: any) => {
      if (!part || typeof part !== "object") return part;
      const copy = { ...part };
      if (target === "claude") {
        delete copy.thoughtSignature;
        delete copy.thinkingMetadata;
        if (copy.metadata && typeof copy.metadata === "object" && !Array.isArray(copy.metadata)) {
          const metadata = { ...copy.metadata };
          if (metadata.google && typeof metadata.google === "object") {
            const google = { ...metadata.google };
            delete google.thoughtSignature;
            delete google.thinkingMetadata;
            if (Object.keys(google).length === 0) delete metadata.google;
            else metadata.google = google;
          }
          if (Object.keys(metadata).length === 0) delete copy.metadata;
          else copy.metadata = metadata;
        }
      } else {
        if (copy.type === "thinking" || copy.type === "redacted_thinking") {
          delete copy.signature;
        } else if (typeof copy.signature === "string" && copy.signature.length >= MIN_SIGNATURE_LENGTH) {
          delete copy.signature;
        }
      }
      return copy;
    }),
  );
}

/** Claude: restore cached real signatures, sentinelize everything else unsigned/foreign. */
function deepFilterClaudeThinking(payload: Record<string, any>, sessionKey: string): void {
  eachContentParts(payload, (parts) =>
    parts.flatMap((part: any) => {
      if (!part || typeof part !== "object") return [part];
      if (isToolPart(part)) {
        const clean = { ...part };
        delete clean.signature;
        delete clean.thoughtSignature;
        delete clean.thought_signature;
        delete clean.thought;
        return [clean];
      }
      if (isThinkingPart(part) || hasSignatureField(part)) {
        const text = getThinkingText(part);
        if (!text && !isThinkingPart(part)) {
          const clean = { ...part };
          delete clean.signature;
          delete clean.thoughtSignature;
          delete clean.thought_signature;
          return [clean];
        }
        const cached = text ? getCachedAntigravitySignature(sessionKey, text) : undefined;
        const sig = cached && cached.length >= MIN_SIGNATURE_LENGTH ? cached : ANTIGRAVITY_SKIP_SIGNATURE;
        if (part.type === "thinking" || part.type === "redacted_thinking" || part.type === "reasoning") {
          return [{ type: part.type === "reasoning" ? "thinking" : part.type, thinking: text, signature: sig }];
        }
        const restored = { ...part, thoughtSignature: sig };
        delete restored.signature;
        return [restored];
      }
      return [part];
    }),
  );
}

/** Claude thinking: guarantee a signed thinking block before tool calls. */
function ensureThinkingBeforeToolUse(payload: Record<string, any>, sessionKey: string): void {
  if (!Array.isArray(payload.contents)) return;
  payload.contents = payload.contents.map((content: any) => {
    if (!content || typeof content !== "object" || !Array.isArray(content.parts)) return content;
    if (content.role !== "model" && content.role !== "assistant") return content;
    const parts = content.parts as any[];
    if (!parts.some((p) => p && typeof p === "object" && p.functionCall)) return content;
    const thinking = parts.filter(isThinkingPart);
    const others = parts.filter((p) => !isThinkingPart(p));
    if (thinking.length > 0) {
      return { ...content, parts: [...thinking, ...others] };
    }
    const last = getLastAntigravityThinking(sessionKey);
    if (last) {
      return {
        ...content,
        parts: [{ thought: true, text: last, thoughtSignature: ANTIGRAVITY_SKIP_SIGNATURE }, ...others],
      };
    }
    return { ...content, parts: others };
  });
}

export interface AntigravityConversationState {
  inToolLoop: boolean;
  turnStartIdx: number;
  turnHasThinking: boolean;
  lastModelIdx: number;
  lastModelHasThinking: boolean;
  lastModelHasToolCalls: boolean;
}

function contentHasThinking(content: any): boolean {
  return Array.isArray(content?.parts) && content.parts.some(isThinkingPart);
}

function contentHasToolCalls(content: any): boolean {
  return (
    Array.isArray(content?.parts) &&
    content.parts.some((p: any) => p && typeof p === "object" && p.functionCall)
  );
}

function isToolResultContent(content: any): boolean {
  return (
    !!content &&
    content.role === "user" &&
    Array.isArray(content.parts) &&
    content.parts.some((p: any) => p && typeof p === "object" && "functionResponse" in p)
  );
}

/** Analyze whether the current turn is a corrupted tool loop (no thinking at turn start). */
export function analyzeAntigravityConversationState(contents: any[]): AntigravityConversationState {
  const state: AntigravityConversationState = {
    inToolLoop: false,
    turnStartIdx: -1,
    turnHasThinking: false,
    lastModelIdx: -1,
    lastModelHasThinking: false,
    lastModelHasToolCalls: false,
  };
  if (!Array.isArray(contents) || contents.length === 0) return state;
  let lastRealUserIdx = -1;
  for (let i = 0; i < contents.length; i++) {
    if (contents[i]?.role === "user" && !isToolResultContent(contents[i])) lastRealUserIdx = i;
  }
  for (let i = 0; i < contents.length; i++) {
    const msg = contents[i];
    if (msg?.role === "model" || msg?.role === "assistant") {
      if (i > lastRealUserIdx && state.turnStartIdx === -1) {
        state.turnStartIdx = i;
        state.turnHasThinking = contentHasThinking(msg);
      }
      state.lastModelIdx = i;
      state.lastModelHasToolCalls = contentHasToolCalls(msg);
      state.lastModelHasThinking = contentHasThinking(msg);
    }
  }
  state.inToolLoop = isToolResultContent(contents[contents.length - 1]);
  return state;
}

function countTrailingToolResults(contents: any[]): number {
  let count = 0;
  for (let i = contents.length - 1; i >= 0; i--) {
    const msg = contents[i];
    if (msg?.role === "user") {
      const responses = (Array.isArray(msg.parts) ? msg.parts : []).filter(
        (p: any) => p && typeof p === "object" && "functionResponse" in p,
      );
      if (responses.length > 0) count += responses.length;
      else break;
    } else if (msg?.role === "model" || msg?.role === "assistant") {
      break;
    }
  }
  return count;
}

/**
 * Last-resort recovery: strip thinking and close the corrupted tool loop
 * with synthetic model+user messages so a fresh thinking turn can start.
 */
export function closeToolLoopForThinking(contents: any[]): any[] {
  const stripped = contents.map((content: any) => {
    if (!content || typeof content !== "object" || !Array.isArray(content.parts)) return content;
    const filtered = content.parts.filter((p: any) => !isThinkingPart(p));
    if (filtered.length === 0 && content.parts.length > 0) return content;
    return { ...content, parts: filtered };
  });
  const toolResultCount = countTrailingToolResults(stripped);
  const syntheticText =
    toolResultCount === 0
      ? "[Processing previous context.]"
      : toolResultCount === 1
        ? "[Tool execution completed.]"
        : `[${toolResultCount} tool executions completed.]`;
  return [
    ...stripped,
    { role: "model", parts: [{ text: syntheticText }] },
    { role: "user", parts: [{ text: "[Continue]" }] },
  ];
}

/**
 * First functionCall in each block must carry a thought signature
 * (sentinel when missing/short); parallel calls must carry none.
 * Applies to every model family.
 */
function applyFunctionCallSignatures(payload: Record<string, any>): void {
  eachContentParts(payload, (parts) => {
    let foundFirst = false;
    return parts.map((part: any) => {
      if (!part || typeof part !== "object" || !part.functionCall) return part;
      let sig: unknown = part.thoughtSignature ?? part.thought_signature;
      if (!foundFirst) {
        foundFirst = true;
        if (typeof sig !== "string" || sig.length < MIN_SIGNATURE_LENGTH) {
          sig = ANTIGRAVITY_SKIP_SIGNATURE;
        }
        return { ...part, thoughtSignature: sig, thought_signature: sig };
      }
      const clean = { ...part };
      delete clean.thoughtSignature;
      delete clean.thought_signature;
      return clean;
    });
  });
}

// ---------------------------------------------------------------------------
// Tool schema normalization (array form + VALIDATED-mode schema cleaning)
// ---------------------------------------------------------------------------

const SCHEMA_CONSTRAINT_KEYS = [
  "minLength", "maxLength", "exclusiveMinimum", "exclusiveMaximum",
  "pattern", "minItems", "maxItems", "format", "default", "examples",
] as const;

const SCHEMA_DROP_KEYS = new Set<string>([
  ...SCHEMA_CONSTRAINT_KEYS,
  "$schema", "$defs", "definitions", "additionalProperties",
  "propertyNames", "title", "$id", "$comment",
]);

/**
 * Clean one JSON schema for the v1internal backend (port of the reference
 * plugin's cleanJSONSchemaForAntigravity essentials): $ref → description
 * hint, const → enum, unsupported constraints → description hints, drop
 * unsupported keywords, prune dangling `required` entries, and give empty
 * object schemas a placeholder property (VALIDATED mode requires ≥1).
 */
function cleanAntigravitySchema(node: any): any {
  if (Array.isArray(node)) return node.map((item) => cleanAntigravitySchema(item));
  if (!node || typeof node !== "object") return node;
  if (typeof node.$ref === "string") {
    const defName = node.$ref.includes("/") ? node.$ref.split("/").pop() : node.$ref;
    const existing = typeof node.description === "string" ? node.description : "";
    const hint = defName ? `See: ${defName}` : "";
    const description = [existing, hint].filter(Boolean).join(" ");
    return { type: "object", ...(description ? { description } : {}) };
  }
  const out: Record<string, any> = {};
  const hints: string[] = [];
  for (const [key, value] of Object.entries(node)) {
    if (key === "const" && !("enum" in (node as any))) {
      out.enum = [value];
      continue;
    }
    if ((SCHEMA_CONSTRAINT_KEYS as readonly string[]).includes(key)) {
      hints.push(`${key}: ${typeof value === "string" ? value : JSON.stringify(value)?.slice(0, 80)}`);
      continue;
    }
    if (SCHEMA_DROP_KEYS.has(key)) continue;
    if (key === "properties" && value && typeof value === "object" && !Array.isArray(value)) {
      const props: Record<string, any> = {};
      for (const [propName, propSchema] of Object.entries(value as Record<string, any>)) {
        props[propName] = cleanAntigravitySchema(propSchema);
      }
      out[key] = props;
      continue;
    }
    out[key] = cleanAntigravitySchema(value);
  }
  if (hints.length > 0) {
    const existing = typeof out.description === "string" ? out.description : "";
    const hintText = hints.map((h) => `(${h})`).join(" ");
    out.description = existing ? `${existing} ${hintText}` : hintText;
  }
  // Backend VALIDATED mode rejects array schemas without an items field
  // ("parameters.properties[X].items: missing field"). Default to an
  // object item schema (placeholder-filled by the cleanup below).
  if (out.type === "array" && !out.items) {
    out.items = cleanAntigravitySchema({ type: "object" });
  }
  if (Array.isArray(out.required) && out.properties && typeof out.properties === "object") {
    const valid = out.required.filter((r: string) => Object.prototype.hasOwnProperty.call(out.properties, r));
    if (valid.length > 0) out.required = valid;
    else delete out.required;
  }
  if (out.type === "object" && (!out.properties || Object.keys(out.properties).length === 0)) {
    out.properties = {
      _placeholder: { type: "boolean", description: "Placeholder. Always pass true." },
    };
    const req = Array.isArray(out.required) ? out.required : [];
    out.required = Array.from(new Set([...req, "_placeholder"]));
  }
  return out;
}

/**
 * Normalize `tools` to the canonical Gemini array form
 * `[{functionDeclarations:[...]}]` (the AI SDK Google provider sends an
 * object form the backend strict-validates differently), cleaning every
 * declaration's parameters schema. Non-function entries pass through.
 */
function normalizeAntigravityTools(payload: Record<string, any>): void {
  const declarations: Array<Record<string, any>> = [];
  const passthrough: any[] = [];
  const pushDeclaration = (decl: any) => {
    const schema =
      decl?.parameters ?? decl?.parametersJsonSchema ?? decl?.input_schema ?? decl?.inputSchema ?? { type: "object" };
    const name = String(decl?.name || `tool-${declarations.length}`)
      .replace(/[^a-zA-Z0-9_-]/g, "_")
      .slice(0, 64);
    declarations.push({
      name,
      description: String(decl?.description || ""),
      parameters: cleanAntigravitySchema(schema && typeof schema === "object" ? schema : { type: "object" }),
    });
  };
  const collect = (tool: any) => {
    if (!tool || typeof tool !== "object") {
      passthrough.push(tool);
      return;
    }
    if (Array.isArray(tool.functionDeclarations)) {
      tool.functionDeclarations.forEach(pushDeclaration);
      return;
    }
    if (tool.functionDeclarations && typeof tool.functionDeclarations === "object") {
      Object.values(tool.functionDeclarations).forEach((d: any) => pushDeclaration(d));
      return;
    }
    const fn = tool.function ?? tool.custom ?? (tool.parameters || tool.input_schema || tool.inputSchema || tool.name ? tool : null);
    if (fn) {
      pushDeclaration(fn);
      return;
    }
    passthrough.push(tool);
  };
  if (Array.isArray(payload.tools)) {
    payload.tools.forEach(collect);
  } else if (payload.tools && typeof payload.tools === "object") {
    collect(payload.tools);
  } else {
    return;
  }
  const normalized: any[] = [
    ...(declarations.length > 0 ? [{ functionDeclarations: declarations }] : []),
    ...passthrough,
  ];
  if (normalized.length > 0) payload.tools = normalized;
  else delete payload.tools;
}

/**
 * Sanitize a Gemini-format request payload (the unwrapped `request` body)
 * for the v1internal backend: tool array-form normalization + schema
 * cleaning, cross-model signature strip, Claude thinking
 * restore/sentinelize + tool-use injection + tool-loop recovery, and
 * first-functionCall signature rules for all models. Mutates and
 * returns the payload.
 */
export function sanitizeAntigravityThinking(
  payload: Record<string, any>,
  model: string,
  sessionKey: string,
): Record<string, any> {
  // Thinking-capable backends consume output budget for thought tokens;
  // tiny caller budgets (e.g. a 10-token smoke test) come back empty
  // instead of answering. Clamp to a sane floor like the ChatGPT path.
  const gc = payload.generationConfig ?? payload.generation_config;
  if (gc && typeof gc === "object" && typeof gc.maxOutputTokens === "number" && gc.maxOutputTokens < 64) {
    gc.maxOutputTokens = 64;
  }
  normalizeAntigravityTools(payload);
  sanitizeCrossModel(payload, model);
  if (isClaudeModelName(model)) {
    deepFilterClaudeThinking(payload, sessionKey);
    if (isClaudeThinkingModel(model, payload)) {
      ensureThinkingBeforeToolUse(payload, sessionKey);
      if (Array.isArray(payload.contents)) {
        const state = analyzeAntigravityConversationState(payload.contents);
        if (state.inToolLoop && !state.turnHasThinking) {
          payload.contents = closeToolLoopForThinking(payload.contents);
          clearAntigravitySignatureCache(sessionKey);
        }
      }
    }
  }
  applyFunctionCallSignatures(payload);
  return payload;
}

// ---------------------------------------------------------------------------
// Response signature capture (tee streams, parse JSON clones)
// ---------------------------------------------------------------------------

function collectThinkingSignaturesFromJson(json: any, sessionKey: string): void {
  const walkParts = (parts: any) => {
    if (!Array.isArray(parts)) return;
    for (const part of parts) {
      if (!isThinkingPart(part)) continue;
      const text = getThinkingText(part);
      const sig =
        typeof part.thoughtSignature === "string"
          ? part.thoughtSignature
          : typeof part.signature === "string"
            ? part.signature
            : undefined;
      if (text && sig && sig !== ANTIGRAVITY_SKIP_SIGNATURE && sig.length >= MIN_SIGNATURE_LENGTH) {
        cacheAntigravitySignature(sessionKey, text, sig);
      }
    }
  };
  const root = json?.response && typeof json.response === "object" ? json.response : json;
  const candidates = Array.isArray(root?.candidates) ? root.candidates : [];
  for (const candidate of candidates) walkParts(candidate?.content?.parts);
  if (Array.isArray(root?.content)) walkParts(root.content);
  if (Array.isArray(root?.parts)) walkParts(root.parts);
}

/**
 * The v1internal backend wraps every GenerateContentResponse in a
 * `{response: {...}}` envelope (JSON and per-chunk SSE alike). The AI SDK
 * Google provider expects the bare shape, so unwrap it here.
 */
function unwrapV1InternalEnvelope(json: any): any {
  if (!json || typeof json !== "object" || Array.isArray(json)) return json;
  const inner = (json as any).response;
  if (
    inner &&
    typeof inner === "object" &&
    !Array.isArray(inner) &&
    !("candidates" in json) &&
    ("candidates" in inner || "usageMetadata" in inner || "modelVersion" in inner)
  ) {
    return inner;
  }
  return json;
}

/**
 * The backend reports implicit-cache hits as
 * `usageMetadata.cachedContentTokenCount`, but @ai-sdk/google's response
 * schema keeps only prompt/completion/total counts, so the footer cache
 * ratio can only be fed from this capture layer. An absent field stays
 * undefined (not reported), distinct from an explicit 0 (total miss).
 */
function readAntigravityCachedPromptTokens(json: any): number | undefined {
  const root = unwrapV1InternalEnvelope(json);
  const value = root?.usageMetadata?.cachedContentTokenCount;
  return typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : undefined;
}

function rewriteSseLine(
  line: string,
  sessionKey: string,
  onCachedPromptTokens?: (tokens: number) => void,
): string {
  if (!line.startsWith("data:")) return line;
  const data = line.slice(5).trim();
  if (!data || data === "[DONE]") return line;
  try {
    const parsed = JSON.parse(data);
    collectThinkingSignaturesFromJson(parsed, sessionKey);
    const cachedPromptTokens = readAntigravityCachedPromptTokens(parsed);
    if (cachedPromptTokens !== undefined) onCachedPromptTokens?.(cachedPromptTokens);
    const unwrapped = unwrapV1InternalEnvelope(parsed);
    if (unwrapped === parsed) return line;
    return `data: ${JSON.stringify(unwrapped)}${line.endsWith("\n") ? "\n" : ""}`;
  } catch {
    return line;
  }
}

export async function captureAntigravitySignatures(
  response: Response,
  sessionKey: string,
  streaming: boolean,
): Promise<Response> {
  try {
    if (!response || !response.ok) return response;
    if (streaming && response.body) {
      const decoder = new TextDecoder();
      const encoder = new TextEncoder();
      let buffer = "";
      // Keep only the latest usage report per stream and record it once at
      // flush: chunks may repeat cumulative usageMetadata.
      let pendingCachedPromptTokens: number | undefined;
      const onCachedPromptTokens = (tokens: number) => {
        pendingCachedPromptTokens = tokens;
      };
      const tap = new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          buffer += decoder.decode(chunk, { stream: true });
          let idx: number;
          while ((idx = buffer.indexOf("\n")) >= 0) {
            const line = buffer.slice(0, idx + 1);
            buffer = buffer.slice(idx + 1);
            controller.enqueue(encoder.encode(rewriteSseLine(line, sessionKey, onCachedPromptTokens)));
          }
        },
        flush(controller) {
          if (buffer) {
            controller.enqueue(encoder.encode(rewriteSseLine(buffer, sessionKey, onCachedPromptTokens)));
            buffer = "";
          }
          if (pendingCachedPromptTokens !== undefined) recordPromptCacheUsage(pendingCachedPromptTokens);
        },
      });
      return new Response(response.body.pipeThrough(tap), {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      });
    }
    // Non-streaming: parse a clone without consuming the caller's body,
    // capture signatures, and unwrap the v1internal envelope for the SDK.
    if (typeof response.clone === "function") {
      try {
        const text = await response.clone().text();
        const parsed = JSON.parse(text);
        collectThinkingSignaturesFromJson(parsed, sessionKey);
        const cachedPromptTokens = readAntigravityCachedPromptTokens(parsed);
        if (cachedPromptTokens !== undefined) recordPromptCacheUsage(cachedPromptTokens);
        const unwrapped = unwrapV1InternalEnvelope(parsed);
        if (unwrapped !== parsed) {
          return new Response(JSON.stringify(unwrapped), {
            status: response.status,
            statusText: response.statusText,
            headers: response.headers,
          });
        }
      } catch {}
    }
    return response;
  } catch {
    return response;
  }
}
