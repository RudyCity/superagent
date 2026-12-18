// Remote Core agent adapter for the Ink TUI.
//
// The Ink React interface stays the primary client; this adapter replaces the
// in-process TypeScript Agent with HTTP + SSE calls to the Rust Core
// (apps/superagent-core). It implements the subset of the Agent surface Ink
// and the slash-command layer use, bridging Core events into AgentEvent and
// resolving Ink's permission/question wizards through /api/approve and
// /api/answer.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  Conversation,
  contentToString,
  type Message,
  type MessageContent,
  type ToolCall,
  type ToolResult,
} from "./conversation.js";
import type { AgentEvent, PermissionHandler, QuestionHandler } from "./agent/AgentEvents.js";
import { getEffectiveMasterModel, getGlobalConfigDir, getSettings } from "./config.js";
import { getContextWindowLimit } from "./config/contextWindowLimit.js";
import { computeCompactionThreshold } from "./context/compactionThreshold.js";
import { recordPromptCacheUsage } from "./telemetry/promptCacheTelemetry.js";

export interface CoreTarget {
  baseUrl: string;
  port: number;
  configDir: string;
}

function normalizeWorkspace(value: string): string {
  const trimmed = value.replace(/\\/g, "/");
  return process.platform === "win32" ? trimmed.toLowerCase() : trimmed;
}

export function resolveCoreTarget(): CoreTarget {
  const port = Number(process.env.SUPERAGENT_CORE_PORT || 7888) || 7888;
  const envDir = process.env.SUPERAGENT_CONFIG_DIR?.trim();
  const configDir = envDir
    ? path.resolve(envDir)
    : path.join(process.env.USERPROFILE || process.env.HOME || os.homedir(), ".superagent-r");
  return { baseUrl: `http://127.0.0.1:${port}`, port, configDir };
}

function readCoreToken(target: CoreTarget): string {
  const direct = process.env.SUPERAGENT_CORE_TOKEN?.trim();
  if (direct) return direct;
  for (const name of [`server-info-${target.port}.json`, "server-info.json"]) {
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(target.configDir, name), "utf8"));
      const token = typeof raw?.authToken === "string" ? raw.authToken : "";
      if (!token) continue;
      if (name === "server-info.json") {
        const p = raw?.port;
        if (p !== undefined && p !== null && p !== "" && Number(p) !== target.port) continue;
      }
      return token;
    } catch {}
  }
  return "";
}

export async function waitForCoreReady(timeoutMs = 15000, port?: number): Promise<boolean> {
  const target = resolveCoreTarget();
  const base = `http://127.0.0.1:${port ?? target.port}`;
  const deadline = Date.now() + Math.max(0, timeoutMs);
  do {
    try {
      const res = await fetch(`${base}/api/ping`, { method: "GET" });
      if (res.ok) return true;
    } catch {}
    if (Date.now() >= deadline) break;
    await new Promise((resolve) => setTimeout(resolve, 150));
  } while (Date.now() < deadline);
  return false;
}

function normalizeToolCall(raw: unknown, description: string): ToolCall {
  const obj = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const name = typeof obj.name === "string" && obj.name ? obj.name : "tool";
  const args = obj.args && typeof obj.args === "object" && !Array.isArray(obj.args)
    ? (obj.args as Record<string, unknown>)
    : {};
  const id = typeof obj.id === "string" && obj.id ? obj.id : `tool_${Date.now()}`;
  return { id, name, args: description && Object.keys(args).length === 0 ? {} : args };
}

function normalizeToolResult(raw: unknown, event: Record<string, unknown>): ToolResult {
  const obj = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const name = typeof obj.name === "string" && obj.name
    ? obj.name
    : typeof event.description === "string"
      ? event.description.replace(/^(Running|Completing|Completed|Failed)\s*(command)?:?\s*/i, "") || "tool"
      : "tool";
  const result = typeof obj.result === "string"
    ? obj.result
    : typeof event.result === "string"
      ? event.result
      : typeof event.content === "string"
        ? event.content
        : "";
  return {
    toolCallId: typeof obj.toolCallId === "string" ? obj.toolCallId : "",
    name,
    result,
    isError: Boolean(obj.isError),
  };
}

class RemoteCompatContextManager {
  private windowLimit: number;
  private workingOverride: number;
  private modelName: string;
  private lastReportedPromptTokens = 0;

  constructor() {
    let settings: ReturnType<typeof getSettings> | null = null;
    try { settings = getSettings(); } catch {}
    this.workingOverride = Math.max(0, Number(settings?.contextWorkingLimit || 0));
    try { this.modelName = getEffectiveMasterModel("auto") || ""; } catch { this.modelName = ""; }
    this.windowLimit = this.resolveWindowLimit();
  }

  /**
   * The Core receives `modelLimit` from the persisted `contextWindowLimit`
   * override; a zero override means it falls back to a 128k model window. Mirror
   * the CLI's own configured/static window so the footer's denominator matches
   * the engine that actually compacts.
   */
  private resolveWindowLimit(): number {
    try {
      const configured = Number(getSettings().contextWindowLimit || 0);
      if (configured > 0) return Math.floor(configured);
    } catch {}
    try {
      const resolved = getContextWindowLimit(this.modelName);
      if (resolved > 0) return Math.floor(resolved);
    } catch {}
    return 128000;
  }

  setModel(model: string): void { this.modelName = model; }
  setThreshold(limit: number): void {
    if (Number.isFinite(limit) && limit > 0) {
      this.windowLimit = Math.floor(limit);
    }
  }
  setWorkingLimit(limit: number): void {
    this.workingOverride = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 0;
  }
  getAdaptiveThreshold(): number {
    return computeCompactionThreshold({
      modelLimit: this.windowLimit,
      isAnthropic: this.modelName.toLowerCase().includes("claude"),
      workingLimit: this.workingOverride,
    });
  }
  /** Latest prompt total the Core reported; the footer's authoritative context. */
  recordActualPromptUsage(promptTokens: number): void {
    if (Number.isFinite(promptTokens) && promptTokens > 0) {
      this.lastReportedPromptTokens = Math.floor(promptTokens);
    }
  }
  getLastReportedPromptTokens(): number {
    return this.lastReportedPromptTokens;
  }
  getCalibrationRatio(): number { return 1; }
  getLastCompactionTelemetry(): null { return null; }
  getState(): string { return "IDLE"; }
  getQualityScore(): number { return 100; }
  getHistory(): unknown[] { return []; }
  estimateTokensForAll(messages: Message[]): { total: number; byMessage: number[] } {
    const per: number[] = [];
    let total = 0;
    for (const message of messages) {
      const text = contentToString(message.content);
      const extra = message.toolCalls ? JSON.stringify(message.toolCalls).length : 0;
      const tokens = Math.ceil(text.length / 4) + Math.ceil(extra / 4);
      per.push(tokens);
      total += tokens;
    }
    // The replica can lag the Core, so a reported prompt total is a floor, not
    // a replacement: /context and the footer must never read below what the
    // provider already billed.
    return { total: Math.max(total, this.lastReportedPromptTokens), byMessage: per };
  }
  getPinnedMessages(): Map<string, string> { return new Map(); }
  getPinnedMessagesFull(): Map<string, { content: Message; tag?: string }> { return new Map(); }
  getPinnedMessage(_id: string): undefined { return undefined; }
  addPinnedMessage(_id: string, _data: unknown): void {}
  removePinnedMessage(_id: string): void {}
  setPinnedMessageTag(_id: string, _label: string): boolean { return false; }
  on(_event: string, _handler: (...args: unknown[]) => void): void {}
  off(_event: string, _handler: (...args: unknown[]) => void): void {}
  dispose(): void {}
  getContinuity(): Record<string, unknown> {
    return {
      getMetrics: () => ({ latest: null, count: 0, tokensSaved: 0, failures: 0, totalDurationMs: 0 }),
      preview: () => ({ checkpoint: { goal: "", pending: [], blockers: [], decisions: [], files: [], verification: [] } }),
      getCommittedCheckpoint: () => null,
      listSnapshots: () => [],
      restore: () => null,
      canUndo: () => false,
      markCommitted: () => {},
    };
  }
  async compact(_messages: Message[]): Promise<never> {
    throw new Error("Manual compaction is handled by the Rust Core automatically; use /compact status for telemetry.");
  }
  async confirmPersistedCompaction(_result: unknown): Promise<void> {}
}

export class RemoteCoreAgent {
  public sessionId = "";
  public currentHistoryFilePath?: string;
  public tier = "single";
  public delegationDepth = 0;
  public subagentType?: string;
  public worktreePath: string | null = null;
  public workingDirectory: string;
  public visualContentSurface?: string;
  public preferParallelOverride?: boolean;
  public initialPreferParallel?: boolean;
  public initialPreferParallelReason?: string;
  public preferParallelTurns = 0;
  public parallelDelegatedTurns = 0;
  public stepCount = 0;
  public goalMode: string | null = null;
  public wasRunningBeforeAbort = false;
  public activeModeOverride?: string;
  public initialMode?: string;
  public initialModeSource?: string;
  public initialModeReason?: string;
  public lastSpeed: number | null = null;
  public onEvent: (event: AgentEvent) => void;
  public onQuestion: QuestionHandler;
  public onPermission: PermissionHandler;
  public advisor = { reset: () => {} };
  public conversation: Conversation;

  private target: CoreTarget;
  private contextManager: RemoteCompatContextManager;
  private sessionWorkspace = "";
  private isRunningTurn = false;
  private preparingTurn = false;
  private pendingQueue: MessageContent[] = [];
  private activeTurnResolve: (() => void) | null = null;
  private turnDoneEmitted = false;
  private turnErrorEmitted = false;
  private pumpAbort: AbortController | null = null;
  private pumpSession = "";
  private pumpReady: Promise<void> | null = null;
  private pumpGen = 0;

  constructor(
    onEvent: (event: AgentEvent) => void,
    onPermission: PermissionHandler,
    onQuestion: QuestionHandler,
  ) {
    this.onEvent = onEvent;
    this.onPermission = onPermission;
    this.onQuestion = onQuestion;
    this.workingDirectory = process.cwd();
    this.target = resolveCoreTarget();
    this.contextManager = new RemoteCompatContextManager();
    this.conversation = new Conversation();
    (this.conversation as unknown as { getContextManager: () => unknown }).getContextManager = () => this.contextManager;
  }

  private coreWorkspace(): string {
    return process.env.SUPERAGENT_TUI_WORKSPACE?.trim() || this.workingDirectory || process.cwd();
  }

  private sessionPathFor(sessionId: string): string {
    return path.join(getGlobalConfigDir(), "history", "single", sessionId, `${sessionId}.json`);
  }

  private headers(): Record<string, string> {
    const headers: Record<string, string> = {
      "content-type": "application/json",
      "x-client-mode": "tline",
      "x-workspace-path": this.coreWorkspace().replace(/\\/g, "/"),
    };
    const token = readCoreToken(this.target);
    if (token) headers.Authorization = `Bearer ${token}`;
    return headers;
  }

  private async postJson(apiPath: string, body: unknown, timeoutMs = 30000): Promise<{ ok: boolean; status: number; body: any }> {
    const res = await fetch(`${this.target.baseUrl}${apiPath}`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify(body ?? {}),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    let parsed: any = {};
    try { parsed = text ? JSON.parse(text) : {}; } catch { parsed = { raw: text }; }
    return { ok: res.ok, status: res.status, body: parsed };
  }

  private async getJson(apiPath: string): Promise<{ ok: boolean; status: number; body: any }> {
    const res = await fetch(`${this.target.baseUrl}${apiPath}`, { headers: this.headers() });
    const text = await res.text();
    let parsed: any = {};
    try { parsed = text ? JSON.parse(text) : {}; } catch { parsed = { raw: text }; }
    return { ok: res.ok, status: res.status, body: parsed };
  }

  private emit(event: AgentEvent): void {
    try { this.onEvent(event); } catch {}
  }

  private async initSession(resume = ""): Promise<void> {
    const body: Record<string, unknown> = { workspace: this.coreWorkspace() };
    if (resume) body.resume = resume;
    const res = await this.postJson("/api/init", body);
    if (!res.ok) {
      throw new Error(String(res.body?.error || `Core session init failed (${res.status})`));
    }
    const sid = String(res.body?.sessionId || resume || "");
    if (!sid) throw new Error("Core session init returned no sessionId");
    this.stopPump();
    this.sessionId = sid;
    this.sessionWorkspace = normalizeWorkspace(this.coreWorkspace());
    this.currentHistoryFilePath = this.sessionPathFor(sid);
    process.env.SUPERAGENT_SESSION_PATH = this.currentHistoryFilePath;
    this.startPump();
  }

  private async resolveResumeId(raw: string): Promise<string> {
    const trimmed = raw.trim();
    if (!trimmed) return "";
    let id = trimmed;
    if (id.endsWith(".json")) id = path.basename(id, ".json");
    if (id.includes("/") || id.includes("\\")) id = path.basename(id.replace(/[\\/]+$/, ""), ".json");
    try {
      const res = await this.getJson("/api/history/sessions?limit=100");
      const rows: any[] = Array.isArray(res.body?.sessions) ? res.body.sessions : [];
      const exact = rows.find((row) => String(row?.id || "") === id);
      if (exact?.id) return String(exact.id);
      const suffix = rows.find((row) => {
        const rowId = String(row?.id || "");
        return rowId.endsWith(`_${id}`) || rowId.endsWith(id);
      });
      if (suffix?.id) return String(suffix.id);
    } catch {}
    return id;
  }

  private async refreshHistory(): Promise<void> {
    const sid = this.sessionId;
    if (!sid) return;
    const res = await this.getJson(`/api/history?sessionId=${encodeURIComponent(sid)}&limit=500`);
    // A new session may have started while the request was in flight.
    if (!res.ok || sid !== this.sessionId) return;
    const rawMessages: any[] = Array.isArray(res.body?.messages) ? res.body.messages : [];
    const messages: Message[] = [];
    for (const raw of rawMessages) {
      if (!raw || typeof raw !== "object") continue;
      const role = raw.role;
      if (role !== "user" && role !== "assistant" && role !== "system" && role !== "tool") continue;
      let content: MessageContent = "";
      if (typeof raw.content === "string") content = raw.content;
      else if (Array.isArray(raw.content)) content = raw.content as MessageContent;
      else if (raw.content !== undefined && raw.content !== null) content = String(raw.content);
      const message: Message = {
        role,
        content,
        timestamp: typeof raw.timestamp === "number" ? raw.timestamp : Date.now(),
      };
      if (Array.isArray(raw.toolCalls)) message.toolCalls = raw.toolCalls as ToolCall[];
      if (Array.isArray(raw.toolResults)) message.toolResults = raw.toolResults as ToolResult[];
      if (typeof raw.reasoning === "string") message.reasoning = raw.reasoning;
      messages.push(message);
    }
    this.conversation.replaceMessages(messages);
  }

  private startPump(): void {
    const sid = this.sessionId;
    if (!sid) return;
    if (this.pumpAbort && this.pumpSession === sid) return;
    this.stopPump();
    const controller = new AbortController();
    this.pumpAbort = controller;
    this.pumpSession = sid;
    const gen = ++this.pumpGen;
    this.pumpReady = (async () => {
      try {
        const res = await fetch(`${this.target.baseUrl}/api/events?sessionId=${encodeURIComponent(sid)}`, {
          headers: this.headers(),
          signal: controller.signal,
        });
        if (!res.ok || !res.body) {
          throw new Error(`Core event stream failed (${res.status})`);
        }
        void this.readPump(res.body, controller, gen);
      } catch (error) {
        if (controller.signal.aborted) return;
        this.handlePumpFailure(error, gen);
      }
    })();
  }

  private stopPump(): void {
    this.pumpGen++;
    try { this.pumpAbort?.abort(); } catch {}
    this.pumpAbort = null;
    this.pumpSession = "";
    this.pumpReady = null;
  }

  private async readPump(body: ReadableStream<Uint8Array>, controller: AbortController, gen: number): Promise<void> {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (gen !== this.pumpGen) return;
        buffer += decoder.decode(value, { stream: true });
        let idx: number;
        while ((idx = buffer.indexOf("\n\n")) >= 0) {
          const frame = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          this.consumeFrame(frame);
        }
      }
    } catch (error) {
      if (!controller.signal.aborted && gen === this.pumpGen) this.handlePumpFailure(error, gen);
      return;
    }
    if (!controller.signal.aborted && gen === this.pumpGen) {
      this.handlePumpFailure(new Error("Core event stream ended before turn completion"), gen);
    }
  }

  private consumeFrame(frame: string): void {
    for (const rawLine of frame.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line.startsWith("data:")) continue;
      const payload = line.slice(5).trim();
      if (!payload) continue;
      try {
        this.handleCoreEvent(JSON.parse(payload));
      } catch {}
    }
  }

  private handlePumpFailure(error: unknown, gen: number): void {
    if (gen !== this.pumpGen) return;
    this.pumpAbort = null;
    this.pumpReady = null;
    this.pumpSession = "";
    const message = error instanceof Error ? error.message : String(error);
    if (this.activeTurnResolve) {
      if (!this.turnErrorEmitted) {
        this.turnErrorEmitted = true;
        this.emit({ type: "error", message });
      }
      this.finishTurn();
    }
  }

  private resolveActiveTurn(): void {
    const resolve = this.activeTurnResolve;
    this.activeTurnResolve = null;
    if (resolve) resolve();
  }

  private finishTurn(): void {
    const firstFinish = !this.turnDoneEmitted;
    if (firstFinish) {
      this.turnDoneEmitted = true;
      this.emit({ type: "done" });
    }
    this.resolveActiveTurn();
    // The replica drives /context and the local transcript estimate; converge it
    // after every turn so a long session never reports an empty history.
    if (firstFinish) void this.refreshHistory().catch(() => {});
  }

  private async ensurePumpReady(): Promise<void> {
    if (!this.sessionId) return;
    if (!this.pumpReady || this.pumpSession !== this.sessionId) this.startPump();
    if (this.pumpReady) await this.pumpReady;
  }

  private handleCoreEvent(raw: any): void {
    if (!raw || typeof raw !== "object") return;
    const eventSession = typeof raw.sessionId === "string" ? raw.sessionId : "";
    if (eventSession && this.sessionId && eventSession !== this.sessionId) return;

    switch (raw.type) {
      case "agent_event": {
        const inner = raw.event && typeof raw.event === "object" ? raw.event : raw;
        const innerType = String(inner.type || "");
        if (innerType === "text") {
          const content = String(inner.content ?? inner.message ?? "");
          if (content) this.emit({ type: "text", content });
        } else if (innerType === "reasoning") {
          const content = String(inner.content ?? inner.message ?? "");
          if (content) this.emit({ type: "reasoning", content });
        } else if (innerType === "tool_start") {
          const description = String(inner.description || "");
          const toolCall = normalizeToolCall(inner.toolCall, description);
          this.emit({ type: "tool_start", toolCall, description: description || toolCall.name });
        } else if (innerType === "tool_end") {
          const description = String(inner.description || "");
          const toolResult = normalizeToolResult(inner.toolResult, { ...inner, description });
          const toolCall = inner.toolCall ? normalizeToolCall(inner.toolCall, description) : undefined;
          this.emit({
            type: "tool_end",
            toolResult,
            description: description || toolResult.name,
            ...(toolCall ? { toolCall } : {}),
          });
        } else if (innerType === "token_usage") {
          const promptTokens = Number(inner.promptTokens || 0);
          const completionTokens = Number(inner.completionTokens || 0);
          const cachedPromptTokens = inner.cachedPromptTokens !== undefined
            ? Number(inner.cachedPromptTokens)
            : undefined;
          // One usage report per model round, which is exactly what the footer
          // calls a step. Counting tool calls instead left a tool-less turn at
          // Step: 0 and over-counted turns that called several tools at once.
          this.stepCount++;
          this.contextManager.recordActualPromptUsage(promptTokens);
          // Same single-writer contract as the in-process Agent: only the root
          // agent feeds the footer cache ratio, so subagent usage cannot skew it.
          if (this.tier === "single") {
            recordPromptCacheUsage(cachedPromptTokens);
          }
          this.emit({
            type: "token_usage",
            promptTokens,
            completionTokens,
            ...(cachedPromptTokens !== undefined ? { cachedPromptTokens } : {}),
            ...(inner.durationMs !== undefined ? { durationMs: Number(inner.durationMs) } : {}),
          });
          if (typeof inner.durationMs === "number" && inner.durationMs > 0 && completionTokens > 0) {
            this.lastSpeed = completionTokens / (inner.durationMs / 1000);
          }
        } else if (innerType === "done") {
          if (!this.turnDoneEmitted) {
            this.turnDoneEmitted = true;
            this.emit({ type: "done" });
          }
        } else if (innerType === "error") {
          const message = String(inner.message ?? inner.error ?? inner.content ?? "Agent error");
          this.turnErrorEmitted = true;
          this.emit({ type: "error", message });
        }
        return;
      }
      case "chat_turn_status": {
        const state = String(raw.state || "");
        if (state === "completed") {
          this.finishTurn();
        } else if (state === "failed") {
          if (!this.turnErrorEmitted) {
            this.turnErrorEmitted = true;
            this.emit({ type: "error", message: "Chat turn failed" });
          }
          this.finishTurn();
        } else if (state === "cancelled" || state === "interrupted") {
          this.finishTurn();
        }
        return;
      }
      case "permission_required": {
        void this.handlePermissionRequest(raw);
        return;
      }
      case "question_required": {
        void this.handleQuestionRequest(raw);
        return;
      }
      case "plan_required": {
        void this.postJson("/api/plan/respond", {
          sessionId: this.sessionId,
          planId: String(raw.planId || ""),
          decision: "reject",
          feedback: "Plan approval is not available in the Ink terminal view.",
        }).catch(() => {});
        return;
      }
      case "error": {
        const message = String(raw.message ?? raw.error ?? "Unknown error");
        this.turnErrorEmitted = true;
        this.emit({ type: "error", message });
        return;
      }
      default:
        return;
    }
  }

  private async handlePermissionRequest(event: any): Promise<void> {
    const permissionId = String(event.permissionId || "");
    const sessionId = String(event.sessionId || this.sessionId);
    const description = String(event.description || "");
    const toolCall = normalizeToolCall(event.toolCall, description);
    let approval: boolean | "session" = false;
    try {
      const decision = await this.onPermission(toolCall, description);
      approval = decision === "session" ? "session" : Boolean(decision);
    } catch {
      approval = false;
    }
    if (!permissionId) return;
    try {
      await this.postJson("/api/approve", { permissionId, approval, sessionId });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.emit({ type: "error", message: `Core permission response failed: ${message}` });
    }
  }

  private async handleQuestionRequest(event: any): Promise<void> {
    const questionId = String(event.questionId || "");
    const sessionId = String(event.sessionId || this.sessionId);
    const question = String(event.question ?? "");
    const options = Array.isArray(event.options)
      ? event.options.map((opt: unknown) => (typeof opt === "string" ? opt : JSON.stringify(opt)))
      : undefined;
    const isMultiSelect = Boolean(event.isMultiSelect);
    const initialCheckedIndices = Array.isArray(event.initialCheckedIndices)
      ? event.initialCheckedIndices.filter((n: unknown) => typeof n === "number")
      : undefined;
    const inputType = event.inputType === "text" || event.inputType === "password" ? event.inputType : undefined;
    let answer: string | string[] = "";
    try {
      answer = await this.onQuestion(question, options, isMultiSelect, initialCheckedIndices, inputType);
    } catch {
      answer = options?.[0] ?? "";
    }
    if (!questionId) return;
    try {
      await this.postJson("/api/answer", { questionId, answer, sessionId });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.emit({ type: "error", message: `Core question response failed: ${message}` });
    }
  }

  async loadHistory(autoResume: boolean | string = false): Promise<void> {
    this.stopPump();
    this.conversation.clear();
    this.sessionId = "";
    this.currentHistoryFilePath = undefined;
    let resumeId = "";
    if (typeof autoResume === "string") {
      resumeId = await this.resolveResumeId(autoResume);
    } else if (autoResume === true) {
      try {
        const res = await this.getJson("/api/history/sessions?limit=10");
        const rows: any[] = Array.isArray(res.body?.sessions) ? res.body.sessions : [];
        const pick = rows.find((row) => Number(row?.messageCount || 0) > 0) || rows[0];
        if (pick?.id) resumeId = String(pick.id);
      } catch {}
    }
    if (resumeId) {
      await this.initSession(resumeId);
      await this.refreshHistory();
      await this.ensurePumpReady();
    } else {
      await this.initSession();
    }
  }

  async loadHistoryFromPath(filePath: string): Promise<void> {
    const id = await this.resolveResumeId(path.basename(filePath, ".json"));
    this.stopPump();
    this.conversation.clear();
    await this.initSession(id);
    this.currentHistoryFilePath = filePath;
    process.env.SUPERAGENT_SESSION_PATH = filePath;
    await this.refreshHistory();
    await this.ensurePumpReady();
  }

  getCurrentHistoryFilePath(): string {
    if (!this.currentHistoryFilePath && this.sessionId) {
      this.currentHistoryFilePath = this.sessionPathFor(this.sessionId);
    }
    if (this.currentHistoryFilePath) {
      process.env.SUPERAGENT_SESSION_PATH = this.currentHistoryFilePath;
    }
    return this.currentHistoryFilePath || "";
  }

  getHistory(): Conversation {
    return this.conversation;
  }

  getContextManager(): unknown {
    return this.contextManager;
  }

  getSessionId(): string {
    return this.sessionId;
  }

  getModel(): { modelId: string } {
    let modelId = "";
    try { modelId = getEffectiveMasterModel("auto") || ""; } catch {}
    return { modelId };
  }

  async saveHistory(): Promise<void> {}
  saveHistorySync(): void {}

  resetInternalState(): void {
    this.pendingQueue = [];
    this.wasRunningBeforeAbort = false;
    this.stepCount = 0;
    this.goalMode = null;
    this.lastSpeed = null;
  }

  async clearHistory(): Promise<void> {
    this.stopPump();
    this.pendingQueue = [];
    this.conversation.clear();
    this.sessionId = "";
    this.currentHistoryFilePath = undefined;
    this.wasRunningBeforeAbort = false;
    this.stepCount = 0;
    await this.initSession();
  }

  setMode(mode: string, reason?: string): boolean {
    this.activeModeOverride = mode;
    this.initialMode = mode;
    this.initialModeSource = "override";
    this.initialModeReason = reason;
    return true;
  }

  isAgentRunning(): boolean {
    return this.isRunningTurn || this.preparingTurn;
  }

  abort(_reason?: string): void {
    this.wasRunningBeforeAbort = this.isRunningTurn || this.preparingTurn;
    if (!this.sessionId) {
      if (this.activeTurnResolve) this.finishTurn();
      return;
    }
    void this.postJson("/api/abort", { sessionId: this.sessionId }).then((res) => {
      if (!res.ok && this.activeTurnResolve) {
        if (!this.turnErrorEmitted) {
          this.turnErrorEmitted = true;
          this.emit({ type: "error", message: String(res.body?.error || `Core abort failed (${res.status})`) });
        }
        this.finishTurn();
      }
    }).catch((error) => {
      if (this.activeTurnResolve) {
        if (!this.turnErrorEmitted) {
          this.turnErrorEmitted = true;
          this.emit({ type: "error", message: error instanceof Error ? error.message : String(error) });
        }
        this.finishTurn();
      }
    });
  }

  queueMessage(message: MessageContent): void {
    this.pendingQueue.push(message);
    if (!this.isRunningTurn && !this.preparingTurn) {
      const next = this.pendingQueue.shift();
      if (next !== undefined) void this.sendMessage(next);
    }
  }

  async sendMessage(userInput: MessageContent, externalSignal?: AbortSignal): Promise<void> {
    if (this.isRunningTurn || this.preparingTurn) {
      this.queueMessage(userInput);
      return;
    }
    this.isRunningTurn = true;
    this.preparingTurn = true;
    try {
      if (externalSignal?.aborted) throw new Error("Agent operation aborted by caller.");
      if (!this.sessionId || this.sessionWorkspace !== normalizeWorkspace(this.coreWorkspace())) {
        this.conversation.clear();
        await this.initSession();
      }
      await this.ensurePumpReady();
      // Give the SSE subscription a moment to settle before the turn starts.
      await new Promise((resolve) => setTimeout(resolve, 20));
      const text = contentToString(userInput);
      this.stepCount = 0;
      this.turnDoneEmitted = false;
      this.turnErrorEmitted = false;
      const turnPromise = new Promise<void>((resolve) => { this.activeTurnResolve = resolve; });
      const res = await this.postJson("/api/chat", {
        message: text,
        sessionId: this.sessionId,
        clientMessageId: `ink_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`,
      });
      if (!res.ok) {
        this.activeTurnResolve = null;
        this.turnErrorEmitted = true;
        this.emit({ type: "error", message: String(res.body?.error || `Core chat request failed (${res.status})`) });
        if (!this.turnDoneEmitted) {
          this.turnDoneEmitted = true;
          this.emit({ type: "done" });
        }
        return;
      }
      if (res.body?.sessionId && res.body.sessionId !== this.sessionId) {
        this.sessionId = String(res.body.sessionId);
        this.currentHistoryFilePath = this.sessionPathFor(this.sessionId);
        this.startPump();
      }
      await turnPromise;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!this.turnErrorEmitted) {
        this.turnErrorEmitted = true;
        this.emit({ type: "error", message });
      }
      this.finishTurn();
    } finally {
      this.isRunningTurn = false;
      this.preparingTurn = false;
      this.activeTurnResolve = null;
      this.wasRunningBeforeAbort = false;
      try { await this.refreshHistory(); } catch {}
      const next = this.pendingQueue.shift();
      if (next !== undefined) {
        void this.sendMessage(next);
      }
    }
  }
}
