/**
 * Thin attach client core: talks to an already-running SuperAgent Core
 * (HTTP REST + SSE) without evaluating the local agent/tool graph, so each
 * additional terminal costs a small UI process instead of a full runtime.
 * Everything here is pure/protocol-level (no Ink/React/agent imports) so it
 * stays cheap to load and unit-testable.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface ThinAttachConfig {
  baseUrl: string;
  port: number;
  token: string;
  /** Session to resume on start (`--session <id>`). */
  session?: string;
  /** Resume the most recent session for this workspace (`--continue`). */
  continueLatest?: boolean;
  /** Print the session list and exit (`--list-sessions`). */
  listSessions?: boolean;
}

export interface ThinLine {
  kind: "user" | "assistant" | "system" | "error" | "tool";
  text: string;
}

export interface ThinSessionSummary {
  id: string;
  displayName: string;
  messageCount: number;
  lastModified: number;
  preview: string;
}

export interface ThinLinesState {
  lines: ThinLine[];
  streaming: boolean;
}

const DEFAULT_PORT = 7888;

export function parseAttachArgs(args: string[]): {
  baseUrl: string;
  port: number;
  tokenArg?: string;
  sessionArg?: string;
  continueLatest?: boolean;
  listSessions?: boolean;
} {
  let value: string | undefined;
  let tokenArg: string | undefined;
  let sessionArg: string | undefined;
  let continueLatest = false;
  let listSessions = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--attach") {
      const next = args[i + 1];
      if (next && !next.startsWith("-")) value = next;
    } else if (arg.startsWith("--attach=")) {
      value = arg.slice("--attach=".length);
    } else if (arg === "--attach-token") {
      tokenArg = args[i + 1];
    } else if (arg.startsWith("--attach-token=")) {
      tokenArg = arg.slice("--attach-token=".length);
    } else if (arg === "--session" || arg === "--attach-session") {
      sessionArg = args[i + 1];
    } else if (arg.startsWith("--session=") || arg.startsWith("--attach-session=")) {
      sessionArg = arg.slice(arg.indexOf("=") + 1);
    } else if (arg === "--continue") {
      continueLatest = true;
    } else if (arg === "--list-sessions" || arg === "--sessions") {
      listSessions = true;
    }
  }
  const extra = {
    ...(sessionArg ? { sessionArg } : {}),
    ...(continueLatest ? { continueLatest } : {}),
    ...(listSessions ? { listSessions } : {}),
  };
  if (value && /^https?:\/\//i.test(value)) {
    const url = new URL(value);
    return { baseUrl: value.replace(/\/$/, ""), port: Number(url.port) || DEFAULT_PORT, tokenArg, ...extra };
  }
  const port = value && /^\d+$/.test(value) ? Number(value) : DEFAULT_PORT;
  return { baseUrl: `http://127.0.0.1:${port}`, port, tokenArg, ...extra };
}

export function readServerToken(port: number, homeDir: string = os.homedir()): string {
  const dir = path.join(homeDir, ".superagent-r");
  try {
    const perPort = JSON.parse(fs.readFileSync(path.join(dir, `server-info-${port}.json`), "utf8"));
    if (typeof perPort?.authToken === "string" && perPort.authToken) return perPort.authToken;
  } catch {}
  try {
    const shared = JSON.parse(fs.readFileSync(path.join(dir, "server-info.json"), "utf8"));
    if (typeof shared?.authToken === "string" && shared.authToken && (!shared.port || shared.port === port)) {
      return shared.authToken;
    }
  } catch {}
  return "";
}

export function resolveAttachConfig(args: string[], homeDir?: string): ThinAttachConfig {
  const { baseUrl, port, tokenArg, sessionArg, continueLatest, listSessions } = parseAttachArgs(args);
  return {
    baseUrl,
    port,
    token: tokenArg || readServerToken(port, homeDir),
    ...(sessionArg ? { session: sessionArg } : {}),
    ...(continueLatest ? { continueLatest } : {}),
    ...(listSessions ? { listSessions } : {}),
  };
}

/** Compact age label for the session picker (`now`, `12m`, `3h`, `2d`). */
export function formatSessionAge(lastModified: number, now = Date.now()): string {
  const diff = Math.max(0, now - lastModified);
  const minutes = Math.floor(diff / 60000);
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

/** One-line picker row: `[1] Title · 42 msgs · 3h ago · sess_ab12`. */
export function formatSessionRow(session: ThinSessionSummary, index: number, now = Date.now()): string {
  const title = (session.displayName || session.preview || "Untitled").replace(/\s+/g, " ").trim();
  return `[${index + 1}] ${title} · ${session.messageCount} msgs · ${formatSessionAge(session.lastModified, now)} ago · ${session.id}`;
}

/** Flatten stored history content (string or multimodal parts) into one display line. */
export function historyMessageText(content: unknown): string {
  let text = "";
  if (typeof content === "string") {
    text = content;
  } else if (Array.isArray(content)) {
    text = content
      .map((part) => {
        if (typeof part === "string") return part;
        const record = asRecord(part);
        if (record && typeof record.text === "string") return record.text;
        return "";
      })
      .filter(Boolean)
      .join(" ");
  } else if (content && typeof content === "object") {
    const record = content as Record<string, unknown>;
    if (typeof record.text === "string") text = record.text;
  }
  // The thin renderer is single-row per line: collapse breaks and cap length so
  // a resumed transcript cannot blow past the scrollback budget.
  const collapsed = text.replace(/\r/g, "").replace(/\n+/g, " ⏎ ").replace(/\s{2,}/g, " ").trim();
  return collapsed.length > 400 ? `${collapsed.slice(0, 400)}…` : collapsed;
}

/** Split a raw SSE buffer into parsed `data:` payloads; keeps the partial tail. */
export function parseSseFrames(buffer: string): { events: unknown[]; rest: string } {
  const frames = buffer.split(/\r?\n\r?\n/);
  const rest = frames.pop() ?? "";
  const events: unknown[] = [];
  for (const frame of frames) {
    const dataLines: string[] = [];
    for (const line of frame.split(/\r?\n/)) {
      if (line.startsWith("data:")) dataLines.push(line.slice(5).replace(/^ /, ""));
      // `: comment` keepalives and typed fields (event:/id:/retry:) carry no payload here.
    }
    if (!dataLines.length) continue;
    try {
      events.push(JSON.parse(dataLines.join("\n")));
    } catch {}
  }
  return { events, rest };
}

function asRecord(value: unknown): Record<string, any> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, any>) : null;
}

function eventText(event: Record<string, any>): string {
  if (typeof event.content === "string") return event.content;
  if (typeof event.message === "string") return event.message;
  if (typeof event.error === "string") return event.error;
  return "";
}

function toolNameOf(event: Record<string, any>): string {
  return event.toolCall?.name || event.name || event.toolName || event.tool || "tool";
}

/** Map `GET /api/history` messages to transcript lines for a resumed session. */
export function mapHistoryMessages(messages: unknown): ThinLine[] {
  if (!Array.isArray(messages)) return [];
  const lines: ThinLine[] = [];
  for (const raw of messages) {
    const message = asRecord(raw);
    if (!message) continue;
    const role = typeof message.role === "string" ? message.role : "";
    if (role !== "user" && role !== "assistant") continue;
    const text = historyMessageText(message.content);
    if (!text) continue;
    lines.push({ kind: role === "user" ? "user" : "assistant", text });
  }
  return lines;
}

function toEpoch(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

/** Fold one raw Core SSE event into display lines. Pure; never mutates input. */
export function reduceThinEvent(state: ThinLinesState, raw: unknown): ThinLinesState {
  const data = asRecord(raw);
  if (!data) return state;
  const lines = [...state.lines];
  let streaming = state.streaming;
  const push = (kind: ThinLine["kind"], text: string) => {
    if (text) lines.push({ kind, text });
  };

  if (data.type === "error") {
    push("error", eventText(data) || "Unknown error");
    streaming = false;
  } else if (data.type === "status") {
    if (data.agentRunning === false || data.status === "aborted") streaming = false;
  } else if (data.type === "agent_event") {
    const event = asRecord(data.event) || data;
    switch (event.type) {
      case "text": {
        const text = eventText(event);
        const last = lines[lines.length - 1];
        if (text && streaming && last?.kind === "assistant") {
          lines[lines.length - 1] = { kind: "assistant", text: last.text + text };
        } else {
          push("assistant", text);
        }
        streaming = true;
        break;
      }
      case "tool_start":
        push("tool", `⚙ ${toolNameOf(event)}`);
        streaming = false;
        break;
      case "tool_end": {
        const detail = eventText(event) || (typeof event.result === "string" ? event.result : "");
        push("tool", detail ? detail.slice(0, 300) : "✓ done");
        break;
      }
      case "system":
        push("system", eventText(event));
        break;
      case "error":
        push("error", eventText(event) || "Agent error");
        streaming = false;
        break;
      case "done":
        streaming = false;
        break;
      default:
        break;
    }
  } else if (data.type === "chat_turn_status") {
    if (data.state === "completed" || data.state === "failed" || data.state === "cancelled" || data.state === "interrupted") {
      streaming = false;
    }
  }
  // permission_required / question_required / tool_progress / subagents_update are
  // handled by the UI layer from the raw event; they do not become lines here.
  return { lines: lines.slice(-1000), streaming };
}

type FetchFn = (input: string, init?: any) => Promise<any>;

export class ThinCoreClient {
  readonly config: ThinAttachConfig;
  private readonly fetchImpl: FetchFn;
  private readonly cwd: string;

  constructor(config: ThinAttachConfig, options: { fetchImpl?: FetchFn; cwd?: string } = {}) {
    this.config = config;
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
    this.cwd = options.cwd ?? process.cwd();
  }

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    return {
      ...(this.config.token ? { Authorization: `Bearer ${this.config.token}` } : {}),
      "x-client-mode": "tline",
      "x-workspace-path": this.cwd,
      ...extra,
    };
  }

  private async json(pathname: string, init?: any): Promise<any> {
    const res = await this.fetchImpl(`${this.config.baseUrl}${pathname}`, {
      ...init,
      headers: this.headers(init?.headers),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(body?.error || `Core request failed (${res.status})`);
    }
    return body;
  }

  async ping(): Promise<boolean> {
    try {
      const res = await this.fetchImpl(`${this.config.baseUrl}/api/ping`, { headers: this.headers() });
      return Boolean(res.ok);
    } catch {
      return false;
    }
  }

  async sendChat(message: string, sessionId?: string): Promise<{ sessionId: string; turnId: string; state: string }> {
    const body = await this.json("/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message, ...(sessionId ? { sessionId } : {}) }),
    });
    return {
      sessionId: String(body.sessionId || sessionId || ""),
      turnId: String(body.turnId || ""),
      state: String(body.state || ""),
    };
  }

  /** Recent sessions for this workspace, newest first (`GET /api/history/sessions`). */
  async listSessions(limit = 20): Promise<ThinSessionSummary[]> {
    const body = await this.json(`/api/history/sessions?limit=${limit}`);
    const rows = Array.isArray(body?.sessions) ? body.sessions : [];
    return rows.map((row: any) => ({
      id: String(row?.id || ""),
      displayName: String(row?.displayName || row?.preview || ""),
      messageCount: Number(row?.messageCount || 0),
      lastModified: toEpoch(row?.lastModified),
      preview: String(row?.preview || row?.lastChat || ""),
    })).filter((row: ThinSessionSummary) => Boolean(row.id));
  }

  /** Transcript lines for a stored session (`GET /api/history`). */
  async loadHistory(sessionId: string, limit = 40): Promise<ThinLine[]> {
    const body = await this.json(`/api/history?sessionId=${encodeURIComponent(sessionId)}&limit=${limit}`);
    const lines = mapHistoryMessages(body?.messages);
    // `limit` is applied tail-first: resuming shows the most recent context.
    return lines.slice(-limit);
  }

  /** Bind/restore a session on the Core (`POST /api/init`). Returns its id. */
  async initSession(resume?: string): Promise<string> {
    const body = await this.json("/api/init", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ workspace: this.cwd, ...(resume ? { resume } : {}) }),
    });
    return String(body?.sessionId || resume || "");
  }

  async approve(permissionId: string, approval: boolean | "session", sessionId?: string): Promise<void> {
    await this.json("/api/approve", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ permissionId, approval, ...(sessionId ? { sessionId } : {}) }),
    });
  }

  async answer(questionId: string, answer: unknown, sessionId?: string): Promise<void> {
    await this.json("/api/answer", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ questionId, answer, ...(sessionId ? { sessionId } : {}) }),
    });
  }

  /** Subscribe to the Core SSE bus. Returns a closer; reconnect is the caller's job. */
  subscribe(sessionId: string | undefined, onEvent: (event: unknown) => void): { close: () => void } {
    const controller = new AbortController();
    const params = sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : "";
    void (async () => {
      try {
        const res = await this.fetchImpl(`${this.config.baseUrl}/api/events${params}`, {
          headers: this.headers(),
          signal: controller.signal,
        });
        if (!res.ok || !res.body) return;
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          const parsed = parseSseFrames(buffer + decoder.decode(value, { stream: true }));
          buffer = parsed.rest;
          for (const event of parsed.events) onEvent(event);
        }
      } catch {}
    })();
    return { close: () => controller.abort() };
  }
}
