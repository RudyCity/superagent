/**
 * Raw-ANSI thin terminal for `--attach`.
 *
 * The attach client must stay as small as possible: this module deliberately
 * imports no React/Ink (which cost ~22MB RSS) and no local agent graph. It
 * appends chat lines to the terminal instead of repainting a frame, so
 * scrollback is preserved and idle CPU is zero.
 *
 * Streams are injected so the behaviour is testable without a TTY.
 */
import {
  ThinCoreClient,
  formatSessionRow,
  reduceThinEvent,
  resolveAttachConfig,
  type ThinLine,
  type ThinSessionSummary,
} from "./thinClientCore.js";

export interface ThinInputStream {
  on(event: "data", listener: (chunk: string | Buffer) => void): unknown;
  off?(event: "data", listener: (chunk: string | Buffer) => void): unknown;
  removeListener?(event: "data", listener: (chunk: string | Buffer) => void): unknown;
  setRawMode?(mode: boolean): unknown;
  resume?(): unknown;
  pause?(): unknown;
  isTTY?: boolean;
}

export interface ThinOutputStream {
  write(chunk: string): unknown;
  columns?: number;
  isTTY?: boolean;
}

export interface ThinTerminalOptions {
  client: ThinCoreClient;
  input: ThinInputStream;
  output: ThinOutputStream;
  color?: boolean;
  /** Session to resume before the first prompt (`--session <id>`). */
  resume?: string;
  /** Resume the newest stored session for this workspace (`--continue`). */
  continueLatest?: boolean;
  /** Called when the terminal stops (Ctrl+C or remote error); defaults to process exit. */
  onExit?: (code: number) => void;
}

interface PendingPermission {
  permissionId: string;
  toolName: string;
  description: string;
  sessionId?: string;
}

interface PendingQuestion {
  questionId: string;
  question: string;
  options?: string[];
  sessionId?: string;
}

const ESC = "\x1b";
const CLEAR_ROW = `${ESC}[2K`;
const CLEAR_SCREEN = `${ESC}[2J${ESC}[3J${ESC}[H`;
const HISTORY_REPLAY_LIMIT = 40;
const SESSION_LIST_LIMIT = 10;

function asRecord(value: unknown): Record<string, any> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, any>) : null;
}

export class ThinTerminal {
  private readonly client: ThinCoreClient;
  private readonly input: ThinInputStream;
  private readonly output: ThinOutputStream;
  private readonly color: boolean;
  private readonly onExit: (code: number) => void;
  private readonly initialResume: string;
  private readonly continueLatest: boolean;

  private buffer = "";
  private chat: ThinLine[] = [];
  private streaming = false;
  private lineOpen = false;
  private lastCharNewline = false;
  private pendingPermission: PendingPermission | null = null;
  private pendingQuestion: PendingQuestion | null = null;
  private sessionId = "";
  private sessionCache: ThinSessionSummary[] = [];
  private bootstrap: Promise<void> | null = null;
  private subscription: { close: () => void } | null = null;
  private stopped = false;
  private started = false;
  private readonly dataHandler = (chunk: string | Buffer) => this.onData(chunk.toString());

  constructor(options: ThinTerminalOptions) {
    this.client = options.client;
    this.input = options.input;
    this.output = options.output;
    this.color = options.color ?? Boolean(options.output.isTTY);
    this.initialResume = options.resume || "";
    this.continueLatest = Boolean(options.continueLatest);
    this.onExit = options.onExit ?? ((code) => process.exit(code));
  }

  getSessionId(): string {
    return this.sessionId;
  }

  getChat(): ThinLine[] {
    return [...this.chat];
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    try { this.input.setRawMode?.(true); } catch {}
    this.input.resume?.();
    this.input.on("data", this.dataHandler);
    this.write(`superagent attach · ${this.client.config.baseUrl} · Ctrl+C detaches · /help\n`);
    this.subscribe();
    this.prompt();
    if (this.initialResume || this.continueLatest) {
      this.bootstrap = this.resumeInto(this.initialResume, { latest: this.continueLatest });
    }
  }

  stop(code = 0): void {
    if (this.stopped) return;
    this.stopped = true;
    this.subscription?.close();
    this.subscription = null;
    try { this.input.off?.("data", this.dataHandler) ?? this.input.removeListener?.("data", this.dataHandler); } catch {}
    try { this.input.setRawMode?.(false); } catch {}
    this.input.pause?.();
    this.endOpenLine();
    this.onExit(code);
  }

  private write(text: string): void {
    this.output.write(text);
  }

  private dim(text: string): string {
    return this.color ? `${ESC}[2m${text}${ESC}[22m` : text;
  }

  private colored(text: string, code: number): string {
    return this.color ? `${ESC}[${code}m${text}${ESC}[0m` : text;
  }

  private prompt(): void {
    if (this.stopped || this.pendingPermission) return;
    if (this.pendingQuestion && !this.pendingQuestion.options?.length) {
      this.write(`${this.colored("?", 36)} ${this.pendingQuestion.question} `);
      return;
    }
    this.write(this.colored("❯ ", 36));
    if (this.buffer) this.write(this.buffer);
  }

  /** Clear the input row and reprint it (single-line editing only). */
  private repaintInput(): void {
    this.write(`\r${CLEAR_ROW}`);
    const prompt = this.pendingQuestion && !this.pendingQuestion.options?.length
      ? this.colored("? ", 36) + this.pendingQuestion.question + " "
      : this.colored("❯ ", 36);
    this.write(prompt + this.buffer);
  }

  private endOpenLine(): void {
    if (!this.lineOpen) return;
    if (!this.lastCharNewline) this.write("\n");
    this.lineOpen = false;
    this.lastCharNewline = false;
  }

  /** Append a streamed assistant chunk. Text is written as-is so the terminal
   *  handles wrapping; only the first chunk of a line clears the input row. */
  private appendStream(text: string): void {
    if (!text) return;
    const normalized = text.replace(/\r\n/g, "\n").replace(/\r/g, "");
    if (!this.lineOpen) {
      this.write(`\r${CLEAR_ROW}${this.dim("  ")}`);
      this.lineOpen = true;
    }
    this.write(normalized);
    this.lastCharNewline = normalized.endsWith("\n");
  }

  /** Print a chat line above the input, then restore the input row. */
  private printLine(line: ThinLine): void {
    this.endOpenLine();
    this.write(`\r${CLEAR_ROW}`);
    const text = linePrefix(line) + line.text;
    const code = line.kind === "user" ? 36 : line.kind === "error" ? 31 : line.kind === "system" ? 33 : line.kind === "tool" ? 90 : 0;
    this.write(code ? this.colored(text, code) : text);
    this.write("\n");
    this.repaintInput();
  }

  private subscribe(): void {
    this.subscription?.close();
    this.subscription = this.client.subscribe(this.sessionId || undefined, (event) => this.applyEvent(event));
  }

  private applyEvent(raw: unknown): void {
    if (this.stopped) return;
    const data = asRecord(raw);

    if (data?.type === "permission_required") {
      this.pendingPermission = {
        permissionId: String(data.permissionId || ""),
        toolName: String(data.toolCall?.name || data.toolName || "tool"),
        description: String(data.description || "The agent needs permission to continue."),
        sessionId: typeof data.sessionId === "string" ? data.sessionId : undefined,
      };
      this.printLine({
        kind: "system",
        text: `PERMISSION ${this.pendingPermission.toolName}: ${this.pendingPermission.description} [y]es [n]o [s]ession`,
      });
      return;
    }

    if (data?.type === "question_required") {
      const options = Array.isArray(data.options) && data.options.length ? data.options.map(String) : undefined;
      this.pendingQuestion = {
        questionId: String(data.questionId || ""),
        question: String(data.question || "Question"),
        options,
        sessionId: typeof data.sessionId === "string" ? data.sessionId : undefined,
      };
      this.printLine({ kind: "system", text: options ? `${this.pendingQuestion.question} (pick a number)` : this.pendingQuestion.question });
      for (const [index, option] of (options || []).entries()) {
        this.printLine({ kind: "system", text: `  [${index + 1}] ${option}` });
      }
      return;
    }

    if (data?.type === "chat_turn_status") {
      if (data.state === "completed" || data.state === "failed" || data.state === "cancelled" || data.state === "interrupted") {
        this.streaming = false;
        this.endOpenLine();
        if (!this.pendingPermission) this.repaintInput();
      }
      return;
    }

    const next = reduceThinEvent({ lines: this.chat, streaming: this.streaming }, raw);
    const appended = next.lines.slice(this.chat.length);
    this.chat = next.lines;
    this.streaming = next.streaming;

    const event = data?.type === "agent_event" ? asRecord(data.event) : null;
    if (event?.type === "text") {
      const chunk = typeof event.content === "string" ? event.content
        : typeof event.message === "string" ? event.message : "";
      if (chunk) {
        this.appendStream(chunk);
        return;
      }
    }
    for (const line of appended) this.printLine(line);
  }

  private onData(chunk: string): void {
    if (this.stopped) return;
    for (let i = 0; i < chunk.length; i++) {
      const ch = chunk[i];

      if (ch === "\x03") { this.stop(0); return; }

      if (this.pendingPermission) {
        const key = ch.toLowerCase();
        if (key === "y") { void this.respondPermission(true); continue; }
        if (key === "n") { void this.respondPermission(false); continue; }
        if (key === "s") { void this.respondPermission("session"); continue; }
        continue;
      }

      if (this.pendingQuestion) {
        if (this.pendingQuestion.options?.length) {
          if (/^[1-9]$/.test(ch)) {
            const option = this.pendingQuestion.options[Number(ch) - 1];
            if (option !== undefined) { void this.respondQuestion(option); continue; }
          }
          continue;
        }
        // Free-text answer shares the normal line editor below.
      }

      if (ch === "\r" || ch === "\n") {
        const value = this.buffer;
        this.buffer = "";
        this.endOpenLine();
        this.write(`\r${CLEAR_ROW}`);
        if (value.trim()) void this.submit(value);
        else this.prompt();
        continue;
      }

      if (ch === "\x7f" || ch === "\b") {
        if (this.buffer.length) {
          this.buffer = this.buffer.slice(0, -1);
          this.repaintInput();
        }
        continue;
      }

      if (ch === "\x15") { // Ctrl+U
        this.buffer = "";
        this.repaintInput();
        continue;
      }

      if (ch === ESC) {
        // Swallow CSI/SS3 sequences (arrows, function keys) instead of echoing them.
        const next = chunk[i + 1];
        if (next === "[") {
          i += 2;
          while (i < chunk.length && !/[A-Za-z~]/.test(chunk[i])) i++;
        } else if (next) {
          i += 1;
        }
        continue;
      }

      if (ch < " ") continue;
      this.buffer += ch;
      this.endOpenLine();
      this.repaintInput();
    }
  }

  private async submit(raw: string): Promise<void> {
    const value = raw.trim();
    if (this.pendingQuestion) {
      await this.respondQuestion(value);
      return;
    }
    if (value.startsWith("/")) {
      await this.runLocalCommand(value);
      return;
    }
    await this.sendToCore(value);
  }

  private async sendToCore(value: string): Promise<void> {
    if (this.bootstrap) await this.bootstrap.catch(() => {});
    if (this.stopped) return;
    const line: ThinLine = { kind: "user", text: value };
    this.chat = [...this.chat, line];
    this.printLine(line);
    try {
      const result = await this.client.sendChat(value, this.sessionId || undefined);
      if (this.stopped) return;
      if (result.sessionId && result.sessionId !== this.sessionId) {
        this.sessionId = result.sessionId;
        this.subscribe();
      }
    } catch (error: any) {
      this.printLine({ kind: "error", text: error?.message || String(error) });
    }
  }

  private async runLocalCommand(input: string): Promise<void> {
    const [rawName, ...rest] = input.slice(1).split(/\s+/);
    const command = (rawName || "").toLowerCase();
    const arg = rest.join(" ").trim();

    switch (command) {
      case "help":
        this.printHelp();
        return;
      case "sessions":
        await this.showSessions();
        return;
      case "resume":
        await this.resumeFromCommand(arg);
        return;
      case "new":
        this.startNewSession();
        return;
      case "clear":
        this.write(CLEAR_SCREEN);
        this.printLine({ kind: "system", text: "screen cleared" });
        return;
      case "quit":
      case "exit":
      case "detach":
        this.stop(0);
        return;
      default:
        this.printLine({
          kind: "system",
          text: `/${command} runs in the Core, not this thin terminal — forwarding it as a message`,
        });
        await this.sendToCore(input);
    }
  }

  private printHelp(): void {
    this.printLine({ kind: "system", text: "thin terminal commands:" });
    this.printLine({ kind: "tool", text: "  /sessions              list stored sessions for this workspace" });
    this.printLine({ kind: "tool", text: "  /resume <n|id>         switch this terminal to a stored session" });
    this.printLine({ kind: "tool", text: "  /new                   start a fresh session" });
    this.printLine({ kind: "tool", text: "  /clear                 clear the screen (transcript kept in memory)" });
    this.printLine({ kind: "tool", text: "  /quit                  detach (same as Ctrl+C)" });
    this.printLine({ kind: "system", text: "any other /command is forwarded to the Core agent, which owns models, tools and MCP." });
  }

  private async showSessions(): Promise<void> {
    try {
      this.sessionCache = await this.client.listSessions(SESSION_LIST_LIMIT);
    } catch (error: any) {
      this.printLine({ kind: "error", text: `Could not list sessions: ${error?.message || String(error)}` });
      return;
    }
    if (!this.sessionCache.length) {
      this.printLine({ kind: "system", text: "no stored sessions for this workspace yet" });
      return;
    }
    this.printLine({ kind: "system", text: "sessions (newest first):" });
    this.sessionCache.forEach((session, index) => {
      this.printLine({ kind: "tool", text: `  ${formatSessionRow(session, index)}` });
    });
    this.printLine({ kind: "system", text: "/resume <number|id> to switch, /new for a fresh session" });
  }

  private async resumeFromCommand(arg: string): Promise<void> {
    if (!arg) {
      this.printLine({ kind: "system", text: "usage: /resume <number|id> — /sessions lists them" });
      return;
    }
    let target = arg;
    if (/^\d+$/.test(arg)) {
      const sessions = this.sessionCache.length
        ? this.sessionCache
        : await this.client.listSessions(SESSION_LIST_LIMIT).catch(() => [] as ThinSessionSummary[]);
      this.sessionCache = sessions;
      target = sessions[Number(arg) - 1]?.id || "";
      if (!target) {
        this.printLine({ kind: "error", text: `no session at index ${arg}; run /sessions` });
        return;
      }
    }
    this.bootstrap = this.resumeInto(target);
    await this.bootstrap;
  }

  private async resumeInto(target: string, options: { latest?: boolean } = {}): Promise<void> {
    try {
      let sessionId = target;
      if (!sessionId && options.latest) {
        const sessions = await this.client.listSessions(1);
        sessionId = sessions[0]?.id || "";
      }
      if (!sessionId) {
        this.printLine({ kind: "system", text: "no stored session to resume; starting a new one" });
        return;
      }
      const bound = (await this.client.initSession(sessionId)) || sessionId;
      const history = await this.client.loadHistory(bound, HISTORY_REPLAY_LIMIT);
      if (this.stopped) return;
      this.sessionId = bound;
      this.chat = [...history];
      this.streaming = false;
      this.pendingPermission = null;
      this.pendingQuestion = null;
      this.printLine({ kind: "system", text: `resumed ${bound} · ${history.length} history line(s)` });
      if (!history.length) this.printLine({ kind: "system", text: "(stored session has no messages yet)" });
      for (const line of history) this.printLine(line);
      this.subscribe();
    } catch (error: any) {
      this.printLine({ kind: "error", text: `Resume failed: ${error?.message || String(error)}` });
    }
  }

  private startNewSession(): void {
    this.sessionId = "";
    this.chat = [];
    this.streaming = false;
    this.pendingPermission = null;
    this.pendingQuestion = null;
    this.printLine({ kind: "system", text: "new session (created on the first message)" });
    this.subscribe();
  }

  private async respondPermission(approval: boolean | "session"): Promise<void> {
    const pending = this.pendingPermission;
    this.pendingPermission = null;
    if (!pending?.permissionId) return;
    try {
      await this.client.approve(pending.permissionId, approval, pending.sessionId || this.sessionId || undefined);
      if (!this.stopped) this.printLine({ kind: "system", text: approval === "session" ? "approved for session" : approval ? "approved" : "denied" });
    } catch (error: any) {
      this.printLine({ kind: "error", text: `Permission response failed: ${error?.message || String(error)}` });
    }
  }

  private async respondQuestion(answer: unknown): Promise<void> {
    const pending = this.pendingQuestion;
    this.pendingQuestion = null;
    if (!pending?.questionId) return;
    try {
      await this.client.answer(pending.questionId, answer, pending.sessionId || this.sessionId || undefined);
    } catch (error: any) {
      this.printLine({ kind: "error", text: `Answer failed: ${error?.message || String(error)}` });
    }
  }
}

function linePrefix(line: ThinLine): string {
  switch (line.kind) {
    case "user": return "❯ ";
    case "tool": return "  ";
    case "system": return "• ";
    case "error": return "⚠ ";
    default: return "  ";
  }
}

/** Entry point for `superagent --attach`: resolve Core config, then run until detach. */
export async function runThinTerminal(argv: string[]): Promise<number> {
  const config = resolveAttachConfig(argv);

  if (config.listSessions) {
    const client = new ThinCoreClient(config);
    try {
      const sessions = await client.listSessions(20);
      if (!sessions.length) {
        process.stdout.write(`No stored sessions for ${process.cwd()} on ${config.baseUrl}.\n`);
        return 0;
      }
      process.stdout.write(`Sessions on ${config.baseUrl} for ${process.cwd()}:\n`);
      sessions.forEach((session, index) => process.stdout.write(`${formatSessionRow(session, index)}\n`));
      process.stdout.write(`\nResume: superagent --attach ${config.port} --session <id>  (or --continue for the newest)\n`);
      return 0;
    } catch (error: any) {
      process.stderr.write(`Could not list sessions: ${error?.message || String(error)}\n`);
      return 1;
    }
  }

  if (!process.stdin.isTTY) {
    process.stderr.write("--attach needs an interactive terminal (TTY stdin); piped stdin is not supported.\n");
    return 1;
  }
  if (!config.token) {
    process.stderr.write(
      `No Core auth token found for port ${config.port}.\n` +
        `Start the Core once (superagent --server ${config.port}) or pass --attach-token <token>.\n`,
    );
    return 1;
  }
  const client = new ThinCoreClient(config);
  return await new Promise<number>((resolve) => {
    const terminal = new ThinTerminal({
      client,
      input: process.stdin as unknown as ThinInputStream,
      output: process.stdout,
      resume: config.session,
      continueLatest: config.continueLatest,
      onExit: (code) => resolve(code),
    });
    terminal.start();
  });
}
