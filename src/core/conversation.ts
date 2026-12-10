import fs from "fs/promises";
import fsSync from "fs";
import path from "path";
import {
  subagentInstances,
  notifySubagentsChanged,
  historicalSuperagentTokens,
  setHistoricalSuperagentTokens,
  masterPromptTokens,
  masterCompletionTokens,
  lastMasterPromptTokens,
  setMasterTokens,
  setLastMasterPromptTokens
} from "./tools/state.js";
import type { ContextManager, ContextManagerConfig, PinnedMessage } from "./context/index.js";
import { getActivePreset, saveSessionPreset } from "./config/jsonConfig.js";
import { cleanAssistantResponse } from "../utils/text.js";
import { saveSessionToDb, loadSessionFromDb } from "./storage/historyDb.js";
import { compactToolResult, transcriptDigest } from "./context/ContextContinuity.js";
import { archiveToolOutput } from "./context/ToolEvidence.js";
import { resolveDuplicateNarrationForHistory } from "./agent/ChecklistContinuationGuard.js";

/**
 * Prefix for the rolling eviction summary produced when `maxHistory` is
 * exceeded. Matches the `[System Conversation Summary]` convention already
 * used by replaceOldMessagesWithSummary() and the pruneToTokenLimit() guard,
 * and is stripped from session display names by formatSnippet().
 */
const EVICTION_SUMMARY_PREFIX = "[System Conversation Summary]:";

export type TextPart = { type: "text"; text: string };
export type ImagePart = { type: "image"; image: string; mimeType: string }; // image is base64 string
export type MessageContent = string | Array<TextPart | ImagePart>;

/**
 * Convert MessageContent to a plain string.
 * Used by legacy code paths that work only with strings (display, summarization, token counting).
 * Image parts are represented as "[image]" placeholders.
 */
export function contentToString(content: MessageContent): string {
  if (!content) return "";
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((p) => (p && p.type === "text" ? p.text : "[image]"))
    .join(" ");
}

export interface Message {
  role: "user" | "assistant" | "system" | "tool";
  content: MessageContent;
  toolCalls?: ToolCall[];
  toolResults?: ToolResult[];
  timestamp: number;
  reasoning?: string;
}

export interface ToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

export interface ToolResult {
  toolCallId: string;
  name: string;
  result: string;
  isError?: boolean;
}

export class Conversation {
  private messages: Message[] = [];
  /** Turn currently being executed; stamped onto persisted rows. */
  public currentTurnId?: string;
  /**
   * Hard safety cap on retained messages. Token-budget compaction
   * (HistoryCompactor / ContextManager) is the primary mechanism and runs
   * well before this; eviction here is only a last-resort fallback so the
   * array can never grow unbounded if token compaction is unavailable.
   */
  private maxHistory = 1000;
  private contextManager: ContextManager | null = null;
  private contextConfig: ContextManagerConfig | null = null;
  private compactLocked = false;
  private sessionHistoryFilePath: string | null = null;
  public lastCapturedTimestamp = 0;
  /** Pinned messages loaded from file, waiting for ContextManager to be initialized */
  private pendingPinnedMessages: PinnedMessage[] | null = null;
  /**
   * P2: index of the single rolling eviction-summary message inside `messages`,
   * or -1 when none exists. Tracked so repeated evictions merge into that one
   * message instead of appending a fresh summary every time.
   */
  private evictionSummaryIndex = -1;
  /**
   * Twin-narration dedup state: normalized texts of recent assistant
   * preambles that carried tool calls, plus the current run of consecutive
   * duplicates of the same text. History-strip only — display dedup lives in
   * LoopIterationProcessor. See ChecklistContinuationGuard.
   */
  private recentToolCallNarrations: string[] = [];
  private consecutiveDuplicateNarrations = 0;

  async initContextManager(config: ContextManagerConfig): Promise<void> {
    const { ContextManager: CM } = await import("./context/index.js");
    this.contextManager?.dispose();
    this.contextConfig = { ...config };
    this.contextManager = new CM(config);

    // Restore any pinned messages that were loaded from file before ContextManager existed
    if (this.pendingPinnedMessages && this.pendingPinnedMessages.length > 0) {
      this.contextManager.restorePinnedMessages(this.pendingPinnedMessages);
      this.pendingPinnedMessages = null;
    }
  }

  /** Reconnect snapshots and pin state to the resumed session, never the prior one. */
  async rebindContextManagerForSession(filePath: string): Promise<void> {
    if (this.contextConfig) {
      await this.initContextManager({ ...this.contextConfig, historyFilePath: filePath });
    }
  }

  tryAcquireCompactionLock(): (() => void) | null {
    if (this.compactLocked) return null;
    this.compactLocked = true;
    let released = false;
    return () => { if (!released) { this.compactLocked = false; released = true; } };
  }
  isCompactionLocked(): boolean { return this.compactLocked; }
  getTranscriptDigest(): string { return transcriptDigest(this.messages); }

  async updateContextManagerLLM(model: any, abortSignal?: AbortSignal): Promise<void> {
    if (!this.contextManager) return;
    this.contextManager.setLLMModel(model, abortSignal);
  }

  getContextManager(): ContextManager | null {
    return this.contextManager;
  }

  hasContextManager(): boolean {
    return this.contextManager !== null;
  }

  replaceMessages(newMessages: Message[]): void {
    this.messages = [...newMessages];
    // The array was rebuilt (compaction / restore / rollback), so the summary
    // pointer must be re-derived.
    this.evictionSummaryIndex = -1;
    if (this.messages.length > this.maxHistory) {
      this.evictOldestMessages(this.messages.length - this.maxHistory);
    }
  }

  /**
   * Save session to SQLite (single source of truth).
   * NOTE: JSON file is NOT used for data storage. filePath is only used as session key/identifier.
   * SQLite is the sole transcript storage.
   */
  async saveToFile(filePath: string, workingDirectory?: string): Promise<void> {
    this.sessionHistoryFilePath = filePath;
    try {
      await fs.mkdir(path.dirname(filePath), { recursive: true });
      await fs.writeFile(filePath, "", "utf-8");
    } catch {}
    const sid = path.basename(filePath, ".json");
    const userMessages = this.messages.filter((m) => {
      if (m.role !== "user") return false;
      const text = contentToString(m.content);
      // The rolling eviction summary is bookkeeping, not a user request: keep it
      // out of preview/display-name derivation.
      return !text.startsWith("[RMemory Agent Memory Context]:") &&
        !text.startsWith(EVICTION_SUMMARY_PREFIX);
    });
    const firstUser = userMessages[0];
    const lastUser = userMessages[userMessages.length - 1];
    const firstUserText = firstUser ? contentToString(firstUser.content).trim() : "";
    const lastUserText = lastUser ? contentToString(lastUser.content).trim() : "";
    const preview = lastUser
      ? lastUserText.slice(0, 60).replace(/\n/g, " ") + (lastUserText.length > 60 ? "â€¦" : "")
      : "(no user messages)";

    let folderPathName = sid;
    if (!sid.startsWith("sess_") && !sid.startsWith("session_")) {
      const cleanName = sid.replace(/_\d+$/, "");
      folderPathName = cleanName
        .replace(/^([a-zA-Z])__/, "$1:\\")
        .replace(/^_+/, "/")
        .replace(/_/g, "/");
    }

    const formatSnippet = (text: string, maxLen = 45) => {
      let clean = text.replace(/\[(RMemory|TencentDB|Emergency|Context|SYS|System)[^\]]*\]/gi, '')
        .replace(/<\/?user_request>/gi, '')
        .replace(/<[^>]+>/g, '')
        .replace(/^(\/[a-zA-Z0-9_-]+\s*)+/g, '')
        .replace(/\n/g, " ")
        .trim();
      return clean.length > maxLen ? clean.slice(0, maxLen).trim() + "â€¦" : clean;
    };

    let displayName: string;
    const cleanFirstSnippet = formatSnippet(firstUserText, 25);
    const cleanLastSnippet = formatSnippet(lastUserText, 25);
    if (cleanFirstSnippet && cleanLastSnippet && cleanFirstSnippet.toLowerCase() !== cleanLastSnippet.toLowerCase()) {
      displayName = `${cleanFirstSnippet} â†’ ${cleanLastSnippet}`;
    } else if (cleanFirstSnippet) {
      displayName = formatSnippet(firstUserText, 45);
    } else if (cleanLastSnippet) {
      displayName = formatSnippet(lastUserText, 45);
    } else {
      displayName = folderPathName;
    }

    const serializedSubagents = Array.from(subagentInstances.values()).map(inst => {
      // `agent` is a live runtime object graph. Persisting it duplicated the
      // entire parent agent state inside every subagent record, which accounted
      // for ~251 MB of history.db. Only small serializable fields are stored;
      // `agent` is rehydrated as a stub on load. `parentAgent` is never assigned
      // onto an instance (it is only ever a function parameter), so it is dropped
      // defensively and nothing needs to restore it.
      const { agent, parentAgent, ...rest } = inst;
      return {
        ...rest,
        historyFilePath: inst.historyFilePath || (agent && typeof agent.getCurrentHistoryFilePath === "function" ? agent.getCurrentHistoryFilePath() : undefined)
      };
    });

    const pinnedMessages = this.contextManager
      ? this.contextManager.serializePinnedMessages()
      : (this.pendingPinnedMessages || []);

    let activePreset: any = undefined;
    try {
      activePreset = getActivePreset("single");
    } catch {}

    const extraData = {
      subagents: serializedSubagents,
      historicalSuperagentTokens,
      masterPromptTokens,
      masterCompletionTokens,
      lastMasterPromptTokens,
      lastCapturedTimestamp: this.lastCapturedTimestamp,
    };

    saveSessionToDb(
      {
        id: sid,
        filePath,
        displayName,
        messageCount: this.messages.length,
        lastModified: Date.now(),
        preview,
        workingDirectory,
        activePreset: activePreset ? JSON.stringify(activePreset) : undefined,
        extraData: JSON.stringify(extraData),
      },
      this.messages.map((m, idx) => ({
        sessionId: sid,
        role: m.role,
        content: typeof m.content === "string" ? m.content : JSON.stringify(m.content),
        toolCalls: m.toolCalls ? JSON.stringify(m.toolCalls) : undefined,
        toolResults: m.toolResults ? JSON.stringify(m.toolResults) : undefined,
        reasoning: m.reasoning,
        timestamp: m.timestamp || Date.now(),
        sequenceOrder: idx,
        turnId: this.currentTurnId,
      })),
      pinnedMessages ? JSON.stringify(pinnedMessages) : undefined
    );
  }

  /**
   * Save session to SQLite (single source of truth).
   * NOTE: JSON file is NOT used for data storage. filePath is only used as session key/identifier.
   * SQLite is the sole transcript storage.
   */
  saveToFileSync(filePath: string, workingDirectory?: string): void {
    this.sessionHistoryFilePath = filePath;
    try {
      fsSync.mkdirSync(path.dirname(filePath), { recursive: true });
      fsSync.writeFileSync(filePath, "", "utf-8");
    } catch {}
    const sid = path.basename(filePath, ".json");
    const userMessages = this.messages.filter((m) => {
      if (m.role !== "user") return false;
      const text = contentToString(m.content);
      return (
        !text.startsWith("[RMemory Agent Memory Context]:") &&
        !text.startsWith(EVICTION_SUMMARY_PREFIX) &&
        !text.startsWith("[SYS]") &&
        !text.startsWith("ADVISOR") &&
        !text.startsWith("âš ï¸ [Advisor")
      );
    });
    const firstUser = userMessages[0];
    const lastUser = userMessages[userMessages.length - 1];
    const firstUserText = firstUser ? contentToString(firstUser.content).trim() : "";
    const lastUserText = lastUser ? contentToString(lastUser.content).trim() : "";
    const preview = lastUser
      ? lastUserText.slice(0, 60).replace(/\n/g, " ") + (lastUserText.length > 60 ? "â€¦" : "")
      : "(no user messages)";

    let folderPathName = sid;
    if (!sid.startsWith("sess_") && !sid.startsWith("session_")) {
      const cleanName = sid.replace(/_\d+$/, "");
      folderPathName = cleanName
        .replace(/^([a-zA-Z])__/, "$1:\\")
        .replace(/^_+/, "/")
        .replace(/_/g, "/");
    }

    const formatSnippet = (text: string, maxLen = 45) => {
      let clean = text.replace(/\[(RMemory|TencentDB|Emergency|Context|SYS|System)[^\]]*\]/gi, '')
        .replace(/<\/?user_request>/gi, '')
        .replace(/<[^>]+>/g, '')
        .replace(/^(\/[a-zA-Z0-9_-]+\s*)+/g, '')
        .replace(/\n/g, " ")
        .trim();
      return clean.length > maxLen ? clean.slice(0, maxLen).trim() + "â€¦" : clean;
    };

    let displayName: string;
    const cleanFirstSnippet = formatSnippet(firstUserText, 25);
    const cleanLastSnippet = formatSnippet(lastUserText, 25);
    if (cleanFirstSnippet && cleanLastSnippet && cleanFirstSnippet.toLowerCase() !== cleanLastSnippet.toLowerCase()) {
      displayName = `${cleanFirstSnippet} â†’ ${cleanLastSnippet}`;
    } else if (cleanFirstSnippet) {
      displayName = formatSnippet(firstUserText, 45);
    } else if (cleanLastSnippet) {
      displayName = formatSnippet(lastUserText, 45);
    } else {
      displayName = folderPathName;
    }

    const serializedSubagents = Array.from(subagentInstances.values()).map(inst => {
      // `agent` is a live runtime object graph. Persisting it duplicated the
      // entire parent agent state inside every subagent record, which accounted
      // for ~251 MB of history.db. Only small serializable fields are stored;
      // `agent` is rehydrated as a stub on load. `parentAgent` is never assigned
      // onto an instance (it is only ever a function parameter), so it is dropped
      // defensively and nothing needs to restore it.
      const { agent, parentAgent, ...rest } = inst;
      return {
        ...rest,
        historyFilePath: inst.historyFilePath || (agent && typeof agent.getCurrentHistoryFilePath === "function" ? agent.getCurrentHistoryFilePath() : undefined)
      };
    });

    const pinnedMessages = this.contextManager
      ? this.contextManager.serializePinnedMessages()
      : (this.pendingPinnedMessages || []);

    let activePreset: any = undefined;
    try {
      activePreset = getActivePreset("single");
    } catch {}

    const extraData = {
      subagents: serializedSubagents,
      historicalSuperagentTokens,
      masterPromptTokens,
      masterCompletionTokens,
      lastMasterPromptTokens,
      lastCapturedTimestamp: this.lastCapturedTimestamp,
    };

    saveSessionToDb(
      {
        id: sid,
        filePath,
        displayName,
        messageCount: this.messages.length,
        lastModified: Date.now(),
        preview,
        workingDirectory,
        activePreset: activePreset ? JSON.stringify(activePreset) : undefined,
        extraData: JSON.stringify(extraData),
      },
      this.messages.map((m, idx) => ({
        sessionId: sid,
        role: m.role,
        content: typeof m.content === "string" ? m.content : JSON.stringify(m.content),
        toolCalls: m.toolCalls ? JSON.stringify(m.toolCalls) : undefined,
        toolResults: m.toolResults ? JSON.stringify(m.toolResults) : undefined,
        reasoning: m.reasoning,
        timestamp: m.timestamp || Date.now(),
        sequenceOrder: idx,
        turnId: this.currentTurnId,
      })),
      pinnedMessages ? JSON.stringify(pinnedMessages) : undefined
    );
  }

  async loadFromFile(filePath: string): Promise<void> {
    if (this.compactLocked) throw new Error("Cannot change sessions during compaction");
    this.sessionHistoryFilePath = filePath;
    this.pendingPinnedMessages = null;
    try {
      const sid = path.basename(filePath, ".json");
      const dbResult = loadSessionFromDb(sid);
      if (dbResult.session) {
        this.messages = dbResult.messages.map((m) => {
          let content: MessageContent = m.content;
          if (m.content.startsWith("[") || m.content.startsWith("{")) {
            try { content = JSON.parse(m.content); } catch {}
          }
          let toolCalls = undefined;
          if (m.toolCalls) {
            try { toolCalls = JSON.parse(m.toolCalls); } catch {}
          }
          let toolResults = undefined;
          if (m.toolResults) {
            try { toolResults = JSON.parse(m.toolResults); } catch {}
          }
          return {
            role: m.role as any,
            content,
            toolCalls,
            toolResults,
            reasoning: m.reasoning,
            timestamp: m.timestamp,
          };
        });
        // A freshly loaded transcript has brand-new indices: never inherit the
        // previous session's summary pointer.
        this.evictionSummaryIndex = -1;
        if (dbResult.pinnedMessagesJson) {
          try {
            const pinned = JSON.parse(dbResult.pinnedMessagesJson);
            if (Array.isArray(pinned)) this.pendingPinnedMessages = pinned;
          } catch {}
        }
        if (dbResult.session.activePreset) {
          try {
            const preset = JSON.parse(dbResult.session.activePreset);
            saveSessionPreset("single", preset);
          } catch {}
        }
        if (dbResult.session.extraData) {
          try {
            const extra = JSON.parse(dbResult.session.extraData);
            this.lastCapturedTimestamp = extra.lastCapturedTimestamp || 0;
            setHistoricalSuperagentTokens(extra.historicalSuperagentTokens || 0);
            setMasterTokens(extra.masterPromptTokens || 0, extra.masterCompletionTokens || 0);
            setLastMasterPromptTokens(extra.lastMasterPromptTokens || 0);
            // Legacy `extra.superagents` entries are ignored: the 3-tier
            // multi-agent orchestration was retired. Old sessions still load
            // (their transcript is intact), they simply carry no restorable
            // superagent state.
            if (Array.isArray(extra.subagents)) {
              subagentInstances.clear();
              for (const s of extra.subagents) {
                let status = s.status;
                let result = s.result;
                const logs = [...(s.logs || [])];
                if (status === "running" || status === "idle") {
                  status = "paused";
                  result = "[Paused by session exit]";
                  logs.push("\n[SYSTEM: Resumed session, marked as paused]\n");
                }
                subagentInstances.set(s.id, {
                  ...s,
                  status,
                  result,
                  logs,
                  agent: {
                    abort: () => {},
                    getCurrentHistoryFilePath: () => s.historyFilePath || "",
                  }
                });
              }
              notifySubagentsChanged();
            }
          } catch {}
        }
        this.stripOldToolResults(2);
      }
    } catch (err) {
      console.error("Failed to load history from SQLite:", err);
    }
  }

  /**
   * Truncate old tool results to save tokens while preserving enough context
   * for the AI to understand what was previously found.
   *
   * Strategy:
   * - Keep the most recent `keepCycles` tool round-trips in full.
   * - For older results: keep a meaningful preview (first PREVIEW_LINES lines,
   *   capped at PREVIEW_CHARS chars) so the AI is NOT left completely blind.
   * - Errors always keep at least 300 chars so failure reasons remain visible.
   * - Routine read/list/grep tools age out one cycle sooner (keepCycles - 1)
   *   because their outputs are usually large and transient.
   *
   * VISION MODE (setVisionMode(true)):
   * When the active model supports vision and autoVisionTokenSaving is on,
   * agent.ts buildMessages() converts large tool results to PNG images
   * on-the-fly before sending to the API. In this mode we keep results
   * intact for VISION_KEEP_CYCLES rounds so the AI can always read full
   * outputs through vision â€” no preview truncation until results are truly
   * ancient. The storage overhead is acceptable because images are generated
   * dynamically (never stored in history), and ContextManager handles
   * compaction for very long sessions.
   */
  stripOldToolResults(keepCycles = 2): void {
    /** Max chars to keep from error results */
    const ERROR_CHARS = 300;

    const truncateResult = (tr: ToolResult): ToolResult => {
      if (tr.result.includes("[truncated —") || tr.result.includes("[Error truncated]")) {
        return tr;
      }
      if (tr.result.length <= (tr.isError ? ERROR_CHARS : 1200)) return tr;
      const archiveId = this.sessionHistoryFilePath
        ? archiveToolOutput(this.sessionHistoryFilePath, tr.result, tr.name, !!tr.isError)
        : undefined;
      return { ...tr, result: compactToolResult(tr.result, tr.name, !!tr.isError,
        tr.isError ? 900 : 1200, archiveId) };
    };

    // Full rescan from the tail on every pass. `keepCycles` is measured from the
    // END of the array, and that end keeps moving as messages are appended, so a
    // message that was "recent" on an earlier pass becomes "old" later. An
    // incremental watermark would skip those and leave them permanently
    // untruncated, so the scan must always cover the whole history.
    let toolMessagesSeen = 0;
    for (let i = this.messages.length - 1; i >= 0; i--) {
      const msg = this.messages[i];
      if (msg.role === "tool") {
        toolMessagesSeen++;
        const isRoutine = msg.toolResults?.some(tr =>
          ["read_file", "read", "list_directory", "list_dir", "grep", "grep_search", "glob", "view_file", "view"].includes(tr.name)
        ) || false;

        const currentKeepCycles = isRoutine ? Math.max(1, keepCycles - 1) : keepCycles;

        if (toolMessagesSeen > currentKeepCycles && msg.toolResults) {
          msg.toolResults = msg.toolResults.map(truncateResult);
        }
      } else if (msg.role === "assistant") {
        const isRoutine = msg.toolCalls?.some(tc =>
          ["read_file", "read", "list_directory", "list_dir", "grep", "grep_search", "glob", "view_file", "view"].includes(tc.name)
        ) || false;
        const currentKeepCycles = isRoutine ? Math.max(1, keepCycles - 1) : keepCycles;

        if (msg.toolResults && toolMessagesSeen > currentKeepCycles) {
          msg.toolResults = msg.toolResults.map(truncateResult);
        }
      }
    }

  }

  /** True when `m` is the rolling eviction summary produced by this class. */
  private isEvictionSummary(m: Message): boolean {
    return m.role === "user" && contentToString(m.content).startsWith(EVICTION_SUMMARY_PREFIX);
  }

  /**
   * P2: enforce `maxHistory` without silently losing early context.
   *
   * The oldest messages are folded into ONE rolling summary message (role
   * "user" with the `[System Conversation Summary]:` prefix, matching
   * replaceOldMessagesWithSummary() and the pruneToTokenLimit() guard) kept at
   * the head of the array. Repeated evictions merge into that same message, so
   * the array never accumulates summaries and the cap still holds exactly.
   *
   * Deterministic and synchronous by design: this runs on the addMessage hot
   * path, so there is no LLM call and no I/O here.
   */
  private evictOldestMessages(count: number): void {
    if (count <= 0) return;

    const summaryIdx = this.evictionSummaryIndex;
    const candidate = summaryIdx >= 0 && summaryIdx < this.messages.length
      ? this.messages[summaryIdx]
      : undefined;
    let existingSummary = candidate && this.isEvictionSummary(candidate) ? candidate : undefined;
    // A compaction summary (replaceOldMessagesWithSummary) may already sit at the
    // head. Merge into it rather than leaving two summary messages behind.
    if (!existingSummary) {
      const head = this.messages[0];
      if (head && head.role === "user" &&
          contentToString(head.content).startsWith("[System Conversation Summary")) {
        existingSummary = head;
      }
    }
    const hasSummary = existingSummary !== undefined;

    // The summary is the only surviving record of already-dropped turns, so it
    // is never itself evicted. When present it sits at index 0 and the eviction
    // window starts after it.
    const windowStart = hasSummary ? 1 : 0;
    const available = this.messages.length - windowStart;
    // Without a summary yet, one extra message must go to make room for it so
    // the array still ends up at exactly maxHistory.
    const needed = hasSummary ? count : count + 1;
    const toEvict = Math.min(needed, Math.max(0, available));
    if (toEvict <= 0) return;

    const evicted = this.messages.slice(windowStart, windowStart + toEvict);
    const previousSummary = existingSummary ? contentToString(existingSummary.content) : "";
    const summaryMsg: Message = {
      role: "user",
      content: this.buildEvictionSummary(previousSummary, evicted),
      timestamp: existingSummary ? existingSummary.timestamp : Date.now(),
    };

    this.messages = [summaryMsg, ...this.messages.slice(windowStart + toEvict)];
    this.evictionSummaryIndex = 0;
    this.writeWorkLedger(contentToString(summaryMsg.content));
  }

  /**
   * Persist a compact work ledger next to the session history file so work
   * state survives even if the in-context summary is later compacted away.
   * Best-effort and synchronous; failures are swallowed (hot path).
   */
  private writeWorkLedger(summary: string): void {
    if (!this.sessionHistoryFilePath) return;
    try {
      const ledgerPath = `${this.sessionHistoryFilePath}.ledger.md`;
      const body = `# Work ledger\n\nUpdated: ${new Date().toISOString()}\n\n${summary}\n`;
      fsSync.writeFileSync(ledgerPath, body, "utf-8");
    } catch {
      // Ledger is best-effort continuity; never break eviction.
    }
  }

  /**
   * Local, deterministic heuristic summarizer for evicted messages.
   * Preserves the original user request(s), assistant decisions, file paths
   * touched and failed tools, and folds in the previous summary so context is
   * never lost across repeated evictions. No LLM, no network, no I/O.
   */
  private buildEvictionSummary(previousSummary: string, evicted: Message[]): string {
    const MAX_CHARS = 2000;
    const MAX_ITEMS = 8;
    const clip = (s: string, n: number): string => {
      const flat = s.replace(/\s+/g, " ").trim();
      return flat.length > n ? `${flat.slice(0, n).trimEnd()}â€¦` : flat;
    };

    const requests: string[] = [];
    const decisions: string[] = [];
    const files = new Set<string>();
    const failures: string[] = [];
    // Richer continuity signals (step 2): last error body, files currently
    // being edited (last write tool per file), and the latest user instruction.
    let lastError = "";
    let lastUserInstruction = "";
    const WRITE_TOOLS = new Set(["write_to_file", "replace_file_content", "multi_replace_file_content", "apply_patch"]);
    const lastWriteByFile = new Map<string, string>();

    for (const m of evicted) {
      const text = contentToString(m.content);
      if (m.role === "user") {
        if (this.isEvictionSummary(m)) continue;
        if (text.startsWith("[RMemory Agent Memory Context]:")) continue;
        if (text.trim()) {
          requests.push(clip(text, 160));
          lastUserInstruction = clip(text, 200);
        }
      } else if (m.role === "assistant") {
        if (text.trim()) decisions.push(clip(text, 160));
        for (const tc of m.toolCalls || []) {
          const args = tc.args as Record<string, unknown> | undefined;
          const p = args?.path ?? args?.file_path ?? args?.filePath;
          if (typeof p === "string" && p.trim()) {
            files.add(p.trim());
            if (WRITE_TOOLS.has(tc.name)) lastWriteByFile.set(p.trim(), tc.name);
          }
        }
        for (const tr of m.toolResults || []) {
          if (tr.isError) {
            failures.push(tr.name);
            if (tr.result?.trim()) lastError = `${tr.name}: ${clip(tr.result, 200)}`;
          }
        }
      } else if (m.role === "tool") {
        for (const tr of m.toolResults || []) {
          if (tr.isError) {
            failures.push(tr.name);
            if (tr.result?.trim()) lastError = `${tr.name}: ${clip(tr.result, 200)}`;
          }
        }
      }
    }

    const lines: string[] = [EVICTION_SUMMARY_PREFIX];
    if (previousSummary) {
      // Strip the header, the "Earlier context:" label AND the trailing footer
      // before folding the previous summary in. Without this, every eviction
      // re-wrapped the prior summary's own bookkeeping into the new body, so the
      // text grew without bound ("Earlier context: Earlier context: ...").
      const body = previousSummary
        .replace(/^\[System Conversation Summary[^\]]*\]:\s*/, "")
        .replace(/^Earlier context:\s*/, "")
        .replace(/\(\d+ older message\(s\) folded into this summary[^)]*\)\s*$/, "")
        .trim();
      if (body) lines.push(`Earlier context: ${clip(body, 400)}`);
    }
    if (requests.length) {
      lines.push(`Original requests: ${requests.slice(0, MAX_ITEMS).map(r => `"${r}"`).join("; ")}`);
    }
    if (decisions.length) {
      lines.push(`Decisions/notes: ${decisions.slice(0, MAX_ITEMS).join("; ")}`);
    }
    if (files.size) {
      lines.push(`Files touched: ${[...files].slice(0, MAX_ITEMS).join(", ")}`);
    }
    if (failures.length) {
      lines.push(`Failed tools: ${[...new Set(failures)].slice(0, MAX_ITEMS).join(", ")}`);
    }
    if (lastError) {
      lines.push(`Last error: ${lastError}`);
    }
    if (lastWriteByFile.size) {
      const editing = [...lastWriteByFile.entries()].slice(-MAX_ITEMS).map(([f, t]) => `${f} (${t})`);
      lines.push(`Files being edited: ${editing.join(", ")}`);
    }
    if (lastUserInstruction) {
      lines.push(`Latest user instruction: "${lastUserInstruction}"`);
    }
    lines.push(`(${evicted.length} older message(s) folded into this summary to stay within the ${this.maxHistory}-message history cap.)`);

    const out = lines.join("\n");
    return out.length > MAX_CHARS ? `${out.slice(0, MAX_CHARS).trimEnd()}â€¦` : out;
  }

  addMessage(msg: Message): void {
    this.messages.push(msg);
    this.autoPinCriticalContext(msg);
    if (this.messages.length > this.maxHistory) {
      this.evictOldestMessages(this.messages.length - this.maxHistory);
    }
    this.stripOldToolResults(2);
  }

  /**
   * Auto-pin critical continuity context so it survives compaction/eviction:
   * - the first user instruction (original task + constraints), pinned once;
   * - the most recent tool error body, refreshed on each new failure.
   * No-op when ContextManager is not initialized. Never throws.
   */
  private autoPinCriticalContext(msg: Message): void {
    if (!this.contextManager) return;
    try {
      if (msg.role === "user") {
        const text = contentToString(msg.content).trim();
        if (text && !this.isEvictionSummary(msg) && !text.startsWith("[RMemory Agent Memory Context]:")) {
          if (!this.contextManager.getPinnedMessagesFull().has("auto:first-instruction")) {
            this.contextManager.addPinnedMessage("auto:first-instruction", {
              role: "user",
              content: text.slice(0, 2000),
              tag: "auto-pin",
            });
          }
        }
      }
      const results = msg.toolResults || [];
      for (const tr of results) {
        if (tr.isError && tr.result?.trim()) {
          this.contextManager.addPinnedMessage("auto:last-error", {
            role: "user",
            content: `[Last tool error] ${tr.name}: ${tr.result.slice(0, 1000)}`,
            tag: "auto-pin",
          });
        }
      }
    } catch {
      // Pinning is best-effort continuity; never break the addMessage hot path.
    }
  }

  addUserMessage(content: MessageContent): void {
    this.addMessage({
      role: "user",
      content,
      timestamp: Date.now(),
    });
  }

  addAssistantMessage(
    content: string,
    toolCalls?: ToolCall[],
    toolResults?: ToolResult[],
    reasoning?: string
  ): void {
    let cleanedContent = cleanAssistantResponse(content);
    // Twin-narration history-strip: a preamble repeated verbatim before a
    // tool call is stored as a short placeholder so the model stops copying
    // it from history. Only applies when tool calls are present — final
    // answers without tool calls are never rewritten.
    if (toolCalls && toolCalls.length > 0 && cleanedContent.trim()) {
      const resolved = resolveDuplicateNarrationForHistory(
        cleanedContent,
        this.recentToolCallNarrations,
        this.consecutiveDuplicateNarrations,
      );
      this.consecutiveDuplicateNarrations = resolved.nextConsecutiveDuplicates;
      if (resolved.isDuplicate) {
        cleanedContent = resolved.storedText;
      } else {
        this.recentToolCallNarrations.push(cleanedContent);
        if (this.recentToolCallNarrations.length > 8) this.recentToolCallNarrations.shift();
      }
    }
    this.addMessage({
      role: "assistant",
      content: cleanedContent,
      toolCalls,
      toolResults,
      timestamp: Date.now(),
      reasoning,
    });
  }

  getMessages(): Message[] {
    return [...this.messages];
  }

  getApiMessages(): Array<{
    role: "user" | "assistant";
    content: string;
  }> {
    return this.messages
      .filter((m) => m.role !== "system")
      .map((m) => ({
        role: m.role as "user" | "assistant",
        content: typeof m.content === "string"
          ? m.content
          : m.content.map(p => p.type === "text" ? p.text : "[image]").join(" "),
      }));
  }

  clear(): void {
    this.messages = [];
    this.evictionSummaryIndex = -1;
    this.pendingPinnedMessages = null;
    if (this.contextManager) {
      this.contextManager.restorePinnedMessages([]);
    }
    setHistoricalSuperagentTokens(0);
    setMasterTokens(0, 0);
    setLastMasterPromptTokens(0);
  }

  getMessageTokenEstimate(m: Message): number {
    if (this.contextManager) {
      return this.contextManager.estimateTokens(m);
    }
    const text = typeof m.content === "string"
      ? m.content
      : m.content.map(p => p.type === "text" ? p.text : "").join("");
    return Math.ceil(text.length / 4);
  }

  pruneToTokenLimit(maxTokens: number): void {
    if (this.getTokenEstimate() <= maxTokens) return;

    // Protect the latest genuine user request during emergency truncation.
    // The previous FIFO implementation could delete it after many subsequent
    // assistant/tool messages, leaving the agent with no current objective.
    const activeRequest = [...this.messages].reverse().find((m) =>
      m.role === "user" &&
      !/\[(?:System Conversation Summary|Emergency Summary - Context Pruned)/.test(contentToString(m.content)) &&
      !contentToString(m.content).startsWith("[RMemory Agent Memory Context]")
    );

    // Capture any existing rolling summary before splicing shifts indexes,
    // so the ledger write below can fold it forward like eviction does.
    let previousSummary = "";
    const summaryCandidate = this.evictionSummaryIndex >= 0 && this.evictionSummaryIndex < this.messages.length
      ? this.messages[this.evictionSummaryIndex]
      : undefined;
    if (summaryCandidate && this.isEvictionSummary(summaryCandidate)) {
      previousSummary = contentToString(summaryCandidate.content);
    } else {
      const head = this.messages[0];
      if (head && head.role === "user" && contentToString(head.content).startsWith("[System Conversation Summary")) {
        previousSummary = contentToString(head.content);
      }
    }

    const evicted: Message[] = [];
    while (this.messages.length > 2 && this.getTokenEstimate() > maxTokens) {
      // Keep the final two messages and the active request. Drop the oldest
      // unprotected turn, including its immediately-following tool result.
      const index = this.messages.findIndex((m, i) =>
        i < this.messages.length - 2 && m !== activeRequest
      );
      if (index < 0) break;
      const removed = this.messages.splice(index, 1)[0];
      if (removed) evicted.push(removed);
      if (removed.role === "assistant" && removed.toolCalls?.length &&
          this.messages[index]?.role === "tool" && this.messages[index] !== activeRequest) {
        const removedTool = this.messages.splice(index, 1)[0];
        if (removedTool) evicted.push(removedTool);
      }
      // Recalculate the full token estimate: getMessageTokenEstimate excludes
      // tool arguments/results in the legacy path, so delta subtraction could
      // incorrectly report that we were under budget.
    }

    // Field-level truncation: splicing cannot shrink a surviving huge
    // tool result (protected tail, or short transcripts where nothing is
    // spliceable). Preview-shrink the largest results until under budget.
    while (this.getTokenEstimate() > maxTokens) {
      let worst: { msg: Message; resultIndex: number; len: number } | null = null;
      for (const msg of this.messages) {
        if (msg.role !== "tool" || !msg.toolResults) continue;
        for (let j = 0; j < msg.toolResults.length; j++) {
          const result = msg.toolResults[j].result;
          if (typeof result === "string" && result.length > 1200 && (!worst || result.length > worst.len)) {
            worst = { msg, resultIndex: j, len: result.length };
          }
        }
      }
      if (!worst) break;
      const tr = worst.msg.toolResults![worst.resultIndex];
      const original = tr.result as string;
      const archiveId = this.sessionHistoryFilePath
        ? archiveToolOutput(this.sessionHistoryFilePath, original, tr.name, !!tr.isError)
        : undefined;
      tr.result = compactToolResult(original, tr.name, !!tr.isError, 1200, archiveId);
    }

    // Splicing shifted every index: re-derive the summary pointer.
    this.evictionSummaryIndex = -1;

    // Hard pruning injects no summary message (by design, last resort), but
    // what was dropped must not vanish silently: persist it to the work
    // ledger so the next prompt still carries the state.
    if (evicted.length > 0) {
      this.writeWorkLedger(this.buildEvictionSummary(previousSummary, evicted));
    }
  }

  replaceOldMessagesWithSummary(count: number, summaryText: string): void {
    let keptIndex = count;
    while (keptIndex < this.messages.length && this.messages[keptIndex]?.role === "tool") {
      keptIndex++;
    }
    const kept = this.messages.slice(keptIndex);
    const summaryMsg: Message = {
      role: "user",
      content: `[System Conversation Summary of older turns]:\n${summaryText}`,
      timestamp: Date.now(),
    };
    this.messages = [summaryMsg, ...kept];
    // The array was rebuilt: re-derive the summary pointer.
    this.evictionSummaryIndex = -1;
  }

  getCompactSummary(limit?: number): string {
    if (this.messages.length === 0) return "No messages yet.";
    const userMsgs = this.messages.filter((m) => m.role === "user").length;
    const assistantMsgs = this.messages.filter(
      (m) => m.role === "assistant"
    ).length;
    const tokens = this.getTokenEstimate();
    let summary = `${this.messages.length} messages (${userMsgs} user, ${assistantMsgs} assistant)\n`;
    summary += `Estimated Token Usage: ${tokens.toLocaleString()} tokens`;
    if (limit) {
      const pct = Math.min(100, (tokens / limit) * 100);
      const barLength = 20;
      const filled = Math.round((pct / 100) * barLength);
      const bar = "#".repeat(filled) + "-".repeat(barLength - filled);
      summary += `\nContext Window Limit : ${limit.toLocaleString()} tokens\n`;
      summary += `Usage: [${bar}] ${pct.toFixed(1)}%`;
    }
    return summary;
  }

  getTokenEstimate(): number {
    if (this.contextManager) {
      const breakdown = this.contextManager.estimateTokensForAll(this.messages);
      return breakdown.total;
    }

    return this.messages.reduce(
      (sum, m) => {
        const text = typeof m.content === "string"
          ? m.content
          : m.content.map(p => p.type === "text" ? p.text : "").join("");
        let total = Math.ceil(text.length / 4);
        // Include tool call arguments in the estimate (legacy path)
        if (m.toolCalls) {
          for (const tc of m.toolCalls) {
            total += Math.ceil(JSON.stringify(tc.args).length / 4);
          }
        }
        // Include tool results in the estimate (legacy path)
        if (m.toolResults) {
          for (const tr of m.toolResults) {
            total += Math.ceil(tr.result.length / 4);
          }
        }
        return sum + total;
      },
      0
    );
  }
}
