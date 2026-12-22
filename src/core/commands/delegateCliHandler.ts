import { spawnSync } from "node:child_process";
import { getServerAuthToken } from "../utils/serverSecurity.js";

/**
 * `superagent delegate ...` — inspect/control the Delegate CDP listener
 * through the already-running Core HTTP API (same endpoints the Tray UI
 * uses). This handler never starts a second Core and never touches the
 * listener in-process; it only talks to the authenticated local Core.
 *
 *   superagent delegate status [--port 7888] [--json] [--watch] [--copy]
 *   superagent delegate pair-code [--port 7888] [--json] [--copy]  # rotate code
 *   superagent delegate start|stop [--port 7888]
 *   superagent delegate clients [--json] [--watch]
 *   superagent delegate disconnect <clientId> [--yes]
 *   superagent delegate tabs [--json] [--watch]
 *   superagent delegate diagnostics [--json] [--watch]
 *   superagent delegate new-tab --client <id>
 *   superagent delegate claim|release --client <id> --tab <id> --worker <id>
 *   superagent delegate set-concurrency <1-8>
 *   superagent delegate enqueue --client <id> --tab <id> --worker <id> --message <text> [--title <t>] [--priority <n>] [--request-id <id>] [--chat-id <id>]
 *   superagent delegate parallel --client <id> --tabs <id1,id2,...> --goal <text> [--yes]
 *   superagent delegate aggregate <taskId1,taskId2,...>
 *   superagent delegate cancel|reconcile <taskId>
 *   superagent delegate stop-generation <taskId> --yes
 *   superagent delegate forward --client <id> --tab <id> --worker <id> --source-task <taskId> [--yes]
 */

export type DelegateCliAction =
  | "status"
  | "pair-code"
  | "start"
  | "stop"
  | "clients"
  | "disconnect"
  | "tabs"
  | "diagnostics"
  | "new-tab"
  | "claim"
  | "release"
  | "set-concurrency"
  | "enqueue"
  | "parallel"
  | "aggregate"
  | "cancel"
  | "stop-generation"
  | "reconcile"
  | "forward"
  | "help";

export interface DelegateCliOptions {
  action: DelegateCliAction;
  port: number;
  json: boolean;
  watch: boolean;
  intervalMs: number;
  copy: boolean;
  yes: boolean;
  clientId?: string;
  tabId?: string;
  workerId?: string;
  message?: string;
  title?: string;
  goal?: string;
  priority?: number;
  requestId?: string;
  chatId?: string;
  sourceTaskId?: string;
  taskId?: string;
  taskIds?: string[];
  tabIds?: string[];
  maxConcurrent?: number;
}

export interface DelegateStatusView {
  running?: boolean;
  port?: number;
  endpoint?: string;
  pairingCode?: string | null;
  pairingExpiresAt?: number | null;
  pairingTtlMs?: number | null;
  authMode?: string;
  openSockets?: number;
  pendingRequests?: number;
  activeProfiles?: unknown;
  desiredEnabled?: boolean;
  healthy?: boolean;
  portOwnerUnknown?: boolean;
  tabTelemetry?: unknown;
  [key: string]: unknown;
}

const DEFAULT_PORT = 7888;
const DEFAULT_INTERVAL_MS = 5000;

const ACTIONS = new Set<string>([
  "status", "pair-code", "start", "stop", "clients", "disconnect", "tabs",
  "diagnostics", "new-tab", "claim", "release", "set-concurrency", "enqueue",
  "parallel", "aggregate", "cancel", "stop-generation", "reconcile", "forward",
]);

const CONFIRM_ACTIONS = new Set<string>(["stop-generation", "forward", "parallel"]);

function printDelegateHelp(): void {
  console.log("superagent delegate — Delegate CDP listener (via running Core)");
  console.log("");
  console.log("Usage:");
  console.log("  superagent delegate status [--port 7888] [--json] [--watch] [--copy]  Show listener status + active pairing code");
  console.log("  superagent delegate pair-code [--port 7888] [--json] [--copy]       Generate a NEW pairing code (old code invalidated)");
  console.log("  superagent delegate start [--port 7888]                            Start the Delegate listener");
  console.log("  superagent delegate stop [--port 7888]                             Stop the Delegate listener");
  console.log("  superagent delegate clients [--json] [--watch]                     List connected Delegate profiles");
  console.log("  superagent delegate disconnect <clientId> [--yes]                  Disconnect a Delegate client");
  console.log("  superagent delegate tabs [--json] [--watch]                        List tabs per profile (orchestrator snapshot)");
  console.log("  superagent delegate diagnostics [--json] [--watch]                 Show orchestrator action diagnostics");
  console.log("  superagent delegate new-tab --client <id>                          Open a new tab in a profile");
  console.log("  superagent delegate claim|release --client <id> --tab <id> --worker <id>");
  console.log("  superagent delegate set-concurrency <1-8>                           Set orchestrator max concurrent tasks");
  console.log("  superagent delegate enqueue --client <id> --tab <id> --worker <id> --message <text> [--title <t>] [--priority <n>] [--request-id <id>] [--chat-id <id>]");
  console.log("  superagent delegate parallel --client <id> --tabs <id1,id2> --goal <text> --yes");
  console.log("  superagent delegate aggregate <taskId1,taskId2>                    Aggregate completed task results");
  console.log("  superagent delegate cancel|reconcile <taskId>                      Cancel / reconcile a task");
  console.log("  superagent delegate stop-generation <taskId> --yes                 Stop generation for a monitoring task");
  console.log("  superagent delegate forward --client <id> --tab <id> --worker <id> --source-task <taskId> --yes");
  console.log("");
  console.log("Common flags: --port <n>, --json, --watch, --interval <seconds>, --copy, --yes");
  console.log("");
  console.log("Notes:");
  console.log("  - Requires a running Core:  superagent core start");
  console.log("  - Pairing codes are 8 chars (XXXX-XXXX), valid 10 minutes, single-use.");
  console.log("  - `status` never rotates the code; `pair-code` always generates a new one.");
  console.log("  - Destructive/confirmed actions (parallel, forward, stop-generation) require --yes.");
}

function parsePortValue(raw: string | undefined): number {
  const parsed = raw ? Number(raw) : NaN;
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    throw new Error(`Invalid --port value: ${raw ?? "(missing)"}`);
  }
  return parsed;
}

function parseIntervalMs(raw: string | undefined): number {
  const seconds = raw ? Number(raw) : NaN;
  if (!Number.isFinite(seconds) || seconds <= 0) {
    throw new Error(`Invalid --interval value: ${raw ?? "(missing)"}`);
  }
  return Math.round(seconds * 1000);
}

function parsePriorityValue(raw: string | undefined): number {
  const parsed = raw ? Number(raw) : NaN;
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new Error(`Invalid --priority value: ${raw ?? "(missing)"}`);
  }
  return parsed;
}

function parseMaxConcurrentValue(raw: string | undefined): number {
  const parsed = raw ? Number(raw) : NaN;
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 8) {
    throw new Error(`Invalid --max-concurrent value: ${raw ?? "(missing)"}`);
  }
  return parsed;
}

function splitList(raw: string): string[] {
  return raw.split(",").map((part) => part.trim()).filter((part) => part.length > 0);
}

export function parseDelegateCliArgs(args: string[]): DelegateCliOptions {
  const options: DelegateCliOptions = {
    action: "help",
    port: DEFAULT_PORT,
    json: false,
    watch: false,
    intervalMs: DEFAULT_INTERVAL_MS,
    copy: false,
    yes: false,
  };

  const valueFor = (flag: string, arg: string, index: number): { value: string; consumed: number } => {
    if (arg.includes("=")) {
      const value = arg.slice(arg.indexOf("=") + 1);
      if (!value) throw new Error(`Invalid ${flag} value: (missing)`);
      return { value, consumed: 0 };
    }
    const next = args[index + 1];
    if (next === undefined) throw new Error(`Invalid ${flag} value: (missing)`);
    return { value: next, consumed: 1 };
  };

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (ACTIONS.has(arg)) {
      options.action = arg as DelegateCliAction;
      continue;
    }
    if (arg === "help" || arg === "--help" || arg === "-h") {
      options.action = "help";
      continue;
    }
    if (arg === "--json") { options.json = true; continue; }
    if (arg === "--watch") { options.watch = true; continue; }
    if (arg === "--copy") { options.copy = true; continue; }
    if (arg === "--yes") { options.yes = true; continue; }

    const flagName = arg.startsWith("--") ? arg.split("=")[0] : null;
    if (flagName) {
      let consumed = 0;
      const take = (): string => {
        const result = valueFor(flagName, arg, i);
        consumed = result.consumed;
        return result.value;
      };
      switch (flagName) {
        case "--port": options.port = parsePortValue(take()); break;
        case "--interval": options.intervalMs = parseIntervalMs(take()); break;
        case "--client": options.clientId = take(); break;
        case "--tab": options.tabId = take(); break;
        case "--worker": options.workerId = take(); break;
        case "--message": options.message = take(); break;
        case "--title": options.title = take(); break;
        case "--goal": options.goal = take(); break;
        case "--priority": options.priority = parsePriorityValue(take()); break;
        case "--request-id": options.requestId = take(); break;
        case "--chat-id": options.chatId = take(); break;
        case "--source-task": options.sourceTaskId = take(); break;
        case "--task": options.taskId = take(); break;
        case "--tasks": options.taskIds = splitList(take()); break;
        case "--tabs": options.tabIds = splitList(take()); break;
        case "--max-concurrent": options.maxConcurrent = parseMaxConcurrentValue(take()); break;
        default: throw new Error(`Unknown delegate argument: ${arg} (try: superagent delegate help)`);
      }
      i += consumed;
      continue;
    }

    // Positional values, interpreted by the current action.
    switch (options.action) {
      case "disconnect":
        options.clientId = arg;
        break;
      case "cancel":
      case "stop-generation":
      case "reconcile":
        options.taskId = arg;
        break;
      case "set-concurrency":
        options.maxConcurrent = parseMaxConcurrentValue(arg);
        break;
      case "aggregate":
        options.taskIds = splitList(arg);
        break;
      case "enqueue":
        if (!options.message) options.message = arg;
        else throw new Error(`Unknown delegate argument: ${arg} (try: superagent delegate help)`);
        break;
      case "parallel":
        if (!options.goal) options.goal = arg;
        else throw new Error(`Unknown delegate argument: ${arg} (try: superagent delegate help)`);
        break;
      default:
        throw new Error(`Unknown delegate argument: ${arg} (try: superagent delegate help)`);
    }
  }
  return options;
}

function formatTtl(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return "-";
  const totalSeconds = Math.max(0, Math.round(ms / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return minutes > 0 ? `${minutes}m ${seconds}s` : `${seconds}s`;
}

export function formatDelegateStatus(status: DelegateStatusView): string {
  const lines: string[] = [];
  lines.push(`Delegate listener : ${status.running ? "RUNNING" : "STOPPED"}`);
  if (status.endpoint) lines.push(`Endpoint          : ${status.endpoint}`);
  else if (status.port) lines.push(`Port              : ${status.port}`);
  if (status.authMode) lines.push(`Auth mode         : ${status.authMode}`);
  if (typeof status.openSockets === "number") lines.push(`Open sockets      : ${status.openSockets}`);
  if (typeof status.pendingRequests === "number") lines.push(`Pending requests  : ${status.pendingRequests}`);
  if (Array.isArray(status.activeProfiles)) {
    lines.push(`Active profiles   : ${status.activeProfiles.length}`);
  } else if (typeof status.activeProfiles === "number") {
    lines.push(`Active profiles   : ${status.activeProfiles}`);
  }
  if (typeof status.desiredEnabled === "boolean") {
    lines.push(`Desired enabled   : ${status.desiredEnabled}`);
  }
  if (typeof status.healthy === "boolean") {
    lines.push(`Healthy           : ${status.healthy}`);
  }
  if (status.desiredEnabled && !status.running) {
    lines.push("Warning: desiredEnabled=true but listener is not running (desiredEnabled mismatch — run: superagent delegate start)");
  }
  if (status.portOwnerUnknown) {
    lines.push("Warning: portOwnerUnknown — Delegate port owner could not be verified (portOwnerUnknown)");
  }
  lines.push("");
  if (status.pairingCode) {
    lines.push(`Pairing code      : ${status.pairingCode}`);
    lines.push(`Expires in        : ${formatTtl(status.pairingTtlMs)} (single-use, 10 min max)`);
  } else if (status.running) {
    lines.push("Pairing code      : (none active — run: superagent delegate pair-code)");
  } else {
    lines.push("Pairing code      : (listener stopped — run: superagent delegate start)");
  }
  return lines.join("\n");
}

export function formatPairCodeResult(result: { code?: string; expiresAt?: number; ttlRemainingMs?: number }): string {
  const lines: string[] = [];
  lines.push(`New pairing code  : ${result.code ?? "(none)"}`);
  lines.push(`Expires in        : ${formatTtl(result.ttlRemainingMs)} (single-use, 10 min max)`);
  lines.push("Enter this code in the Delegate extension popup. The previous code is now invalid.");
  return lines.join("\n");
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

function formatConnectedAt(value: unknown): string | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? String(value) : date.toISOString();
  }
  if (typeof value === "string" && value) return value;
  return null;
}

export function formatClients(profiles: unknown): string {
  if (!Array.isArray(profiles) || profiles.length === 0) {
    return "No Delegate clients connected.";
  }
  const lines: string[] = [`Connected Delegate clients: ${profiles.length}`];
  profiles.forEach((entry, index) => {
    if (typeof entry === "string") {
      lines.push(`  ${index + 1}. ${entry}`);
      return;
    }
    const profile = asRecord(entry);
    const label = typeof profile.label === "string" ? profile.label : null;
    const clientId = typeof profile.clientId === "string" ? profile.clientId : null;
    const extensionId = typeof profile.extensionId === "string" ? profile.extensionId : null;
    const connectedAt = formatConnectedAt(profile.connectedAt);
    const tabs = Array.isArray(profile.tabs) ? profile.tabs.length : null;
    const title = label ?? clientId ?? "(unknown client)";
    const parts: string[] = [`  ${index + 1}. ${title}`];
    if (clientId && clientId !== title) parts.push(`clientId=${clientId}`);
    if (extensionId) parts.push(`extensionId=${extensionId}`);
    if (connectedAt) parts.push(`connectedAt=${connectedAt}`);
    if (tabs !== null) parts.push(`tabs=${tabs}`);
    lines.push(parts.join(" | "));
  });
  return lines.join("\n");
}

export function formatOrchestratorStatus(snapshot: unknown): string {
  const data = asRecord(snapshot);
  const lines: string[] = [];
  if (typeof data.maxConcurrent === "number") {
    lines.push(`Max concurrent    : ${data.maxConcurrent}`);
  }
  if (Array.isArray(data.profiles)) {
    lines.push(`Profiles          : ${data.profiles.length}`);
    data.profiles.forEach((entry, index) => {
      const profile = asRecord(entry);
      const label = typeof profile.label === "string" ? profile.label : null;
      const clientId = typeof profile.clientId === "string" ? profile.clientId : null;
      const tabs = Array.isArray(profile.tabs) ? profile.tabs.length : null;
      const parts = [`  ${index + 1}. ${label ?? clientId ?? "(unknown profile)"}`];
      if (clientId && clientId !== label) parts.push(`clientId=${clientId}`);
      if (tabs !== null) parts.push(`tabs=${tabs}`);
      lines.push(parts.join(" | "));
    });
  }
  const counts = asRecord(data.counts);
  const countEntries = Object.entries(counts).filter(([, v]) => typeof v === "number");
  if (countEntries.length > 0) {
    lines.push(`Task counts       : ${countEntries.map(([k, v]) => `${k}=${v}`).join(", ")}`);
  }
  if (Array.isArray(data.tasks)) {
    lines.push(`Tasks             : ${data.tasks.length}`);
  }
  if (typeof data.sessionsStatus === "string") {
    lines.push(`Sessions status   : ${data.sessionsStatus}`);
  }
  if (typeof data.observedAt === "number") {
    lines.push(`Observed at       : ${new Date(data.observedAt).toISOString()}`);
  }
  if (lines.length === 0) lines.push("Orchestrator: (no data)");
  return lines.join("\n");
}

export function formatDiagnostics(diagnostics: unknown): string {
  if (!Array.isArray(diagnostics) || diagnostics.length === 0) {
    return "No action diagnostics.";
  }
  const lines: string[] = [`Action diagnostics: ${diagnostics.length}`];
  diagnostics.forEach((entry, index) => {
    const item = asRecord(entry);
    const action = typeof item.action === "string" ? item.action : null;
    const status = typeof item.status === "string" ? item.status : null;
    const message = typeof item.message === "string" ? item.message : typeof item.error === "string" ? item.error : null;
    const at = formatConnectedAt(item.at ?? item.timestamp ?? item.observedAt);
    const parts: string[] = [`  ${index + 1}. ${action ?? "(unknown action)"}`];
    if (status) parts.push(`status=${status}`);
    if (message) parts.push(message);
    if (at) parts.push(at);
    lines.push(parts.join(" | "));
  });
  return lines.join("\n");
}

function formatTabs(profiles: unknown): string {
  if (!Array.isArray(profiles) || profiles.length === 0) {
    return "No Delegate tabs.";
  }
  const lines: string[] = [];
  profiles.forEach((entry, index) => {
    const profile = asRecord(entry);
    const label = typeof profile.label === "string" ? profile.label : null;
    const clientId = typeof profile.clientId === "string" ? profile.clientId : null;
    lines.push(`${index + 1}. ${label ?? clientId ?? "(unknown profile)"}${clientId && clientId !== label ? ` (${clientId})` : ""}`);
    const tabs = Array.isArray(profile.tabs) ? profile.tabs : [];
    if (tabs.length === 0) {
      lines.push("   (no tabs)");
      return;
    }
    tabs.forEach((tabEntry, tabIndex) => {
      const tab = asRecord(tabEntry);
      const tabId = tab.tabId ?? tab.id ?? "?";
      const title = typeof tab.title === "string" ? tab.title : "";
      const url = typeof tab.url === "string" ? tab.url : "";
      const ready = typeof tab.ready === "boolean" ? ` ready=${tab.ready}` : "";
      lines.push(`   ${tabIndex + 1}. [${String(tabId)}]${title ? ` ${title}` : ""}${url ? ` — ${url}` : ""}${ready}`);
    });
  });
  return lines.join("\n");
}

export function formatTaskResult(action: string, body: unknown): string {
  const envelope = asRecord(body);
  const result: unknown = envelope.result ?? body ?? {};
  const record = asRecord(result);
  const lines: string[] = [];
  switch (action) {
    case "enqueue":
      lines.push(`Task queued: ${typeof record.taskId === "string" ? record.taskId : "(unknown)"}`);
      if (typeof record.state === "string") lines.push(`State: ${record.state}`);
      break;
    case "parallel": {
      const tasks = Array.isArray(result) ? result : Array.isArray(record.tasks) ? record.tasks : [];
      if (tasks.length > 0) {
        lines.push(`Parallel tasks: ${tasks.length}`);
        tasks.forEach((entry, index) => {
          const task = asRecord(entry);
          const taskId = typeof task.taskId === "string" ? task.taskId : typeof task.id === "string" ? task.id : "(unknown)";
          lines.push(`  ${index + 1}. ${taskId}${typeof task.state === "string" ? ` (${task.state})` : ""}`);
        });
      } else if (typeof record.taskId === "string") {
        lines.push(`Parallel task: ${record.taskId}`);
      } else {
        lines.push("Parallel request accepted.");
      }
      break;
    }
    case "aggregate":
      lines.push(typeof record.text === "string" && record.text ? record.text : "(no aggregated text)");
      break;
    case "new-tab":
      lines.push(`New tab: ${String(record.tabId ?? "(unknown)")}`);
      if (typeof record.clientId === "string") lines.push(`Client: ${record.clientId}`);
      break;
    case "set-concurrency":
      lines.push(`Max concurrent: ${String(record.maxConcurrent ?? "(unknown)")}`);
      break;
    case "cancel":
    case "stop-generation":
    case "reconcile":
      lines.push(`${action} OK: ${typeof record.taskId === "string" ? record.taskId : "(unknown)"}`);
      if (typeof record.state === "string") lines.push(`State: ${record.state}`);
      break;
    case "forward":
      lines.push(`Forward queued: ${typeof record.taskId === "string" ? record.taskId : "(unknown)"}`);
      if (typeof record.state === "string") lines.push(`State: ${record.state}`);
      break;
    case "claim":
    case "release":
      lines.push(`${action} OK`);
      if (typeof record.clientId === "string") lines.push(`Client: ${record.clientId}`);
      if (record.tabId !== undefined) lines.push(`Tab: ${String(record.tabId)}`);
      break;
    default:
      lines.push(`${action} OK`);
      break;
  }
  return lines.join("\n");
}

function toNumericId(value: string): string | number {
  return /^\d+$/.test(value) ? Number(value) : value;
}

function generateRequestId(): string {
  const cryptoObj = (globalThis as { crypto?: Crypto }).crypto;
  if (cryptoObj && typeof cryptoObj.randomUUID === "function") return cryptoObj.randomUUID();
  return `req-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function requireField(value: string | undefined, flag: string, action: string): string {
  if (!value) throw new Error(`Missing ${flag} for delegate ${action}`);
  return value;
}

function validateWorkerId(workerId: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9_.:@-]{0,63}$/.test(workerId)) {
    throw new Error(`Invalid --worker value: ${workerId}`);
  }
}

export function buildOrchestratorPayload(options: DelegateCliOptions): Record<string, unknown> {
  const action = options.action;
  switch (action) {
    case "new-tab": {
      const clientId = requireField(options.clientId, "--client", action);
      return { action, clientId };
    }
    case "claim":
    case "release": {
      const clientId = requireField(options.clientId, "--client", action);
      const tabId = requireField(options.tabId, "--tab", action);
      const workerId = requireField(options.workerId, "--worker", action);
      validateWorkerId(workerId);
      return { action, clientId, tabId: toNumericId(tabId), workerId };
    }
    case "set-concurrency": {
      if (options.maxConcurrent === undefined) {
        throw new Error("Missing --max-concurrent for delegate set-concurrency");
      }
      return { action, maxConcurrent: options.maxConcurrent };
    }
    case "enqueue": {
      const clientId = requireField(options.clientId, "--client", action);
      const tabId = requireField(options.tabId, "--tab", action);
      const workerId = requireField(options.workerId, "--worker", action);
      const message = requireField(options.message, "--message", action);
      validateWorkerId(workerId);
      return {
        action,
        clientId,
        tabId: toNumericId(tabId),
        workerId,
        message,
        title: options.title ?? message.slice(0, 90),
        priority: options.priority ?? 5,
        requestId: options.requestId ?? generateRequestId(),
        ...(options.chatId ? { chatId: options.chatId } : {}),
      };
    }
    case "parallel": {
      const clientId = requireField(options.clientId, "--client", action);
      const goal = requireField(options.goal, "--goal", action);
      if (!options.tabIds || options.tabIds.length < 2) {
        throw new Error("Missing --tabs for delegate parallel (need at least 2 tab ids)");
      }
      return {
        action,
        requestId: options.requestId ?? generateRequestId(),
        clientId,
        tabIds: options.tabIds.map(toNumericId),
        goal,
      };
    }
    case "aggregate": {
      if (!options.taskIds || options.taskIds.length === 0) {
        throw new Error("Missing task ids for delegate aggregate");
      }
      return { action, taskIds: options.taskIds };
    }
    case "cancel":
    case "stop-generation":
    case "reconcile": {
      const taskId = requireField(options.taskId, "--task", action);
      return { action, taskId };
    }
    case "forward": {
      const clientId = requireField(options.clientId, "--client", action);
      const tabId = requireField(options.tabId, "--tab", action);
      const workerId = requireField(options.workerId, "--worker", action);
      const sourceTaskId = requireField(options.sourceTaskId, "--source-task", action);
      validateWorkerId(workerId);
      return {
        action,
        clientId,
        tabId: toNumericId(tabId),
        workerId,
        requestId: options.requestId ?? generateRequestId(),
        sourceTaskId,
      };
    }
    default:
      throw new Error(`Action ${action} does not use the orchestrator endpoint`);
  }
}

async function coreRequest(
  port: number,
  method: "GET" | "POST",
  pathname: string,
  body?: unknown,
): Promise<{ status: number; body: any }> {
  const token = getServerAuthToken(port);
  let response: Response;
  try {
    response = await fetch(`http://127.0.0.1:${port}${pathname}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(10_000),
    });
  } catch (error) {
    throw new Error(
      `Core unreachable at 127.0.0.1:${port}. Start it first: superagent core start` +
        ` (${error instanceof Error ? error.message : String(error)})`,
    );
  }
  const text = await response.text();
  let parsed: any = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = { raw: text };
  }
  return { status: response.status, body: parsed };
}

function unwrapStatus(body: any): DelegateStatusView {
  if (body && typeof body === "object") {
    if (body.status && typeof body.status === "object") return body.status as DelegateStatusView;
    return body as DelegateStatusView;
  }
  return {};
}

function assertOk(status: number, body: any, fallback: string): void {
  if (status >= 200 && status < 300 && body?.success !== false) return;
  const detail = typeof body?.error === "string" ? body.error : fallback;
  if (detail === "DELEGATE_LISTENER_NOT_RUNNING") {
    throw new Error("Delegate listener is not running. Start it: superagent delegate start");
  }
  throw new Error(`${detail} (HTTP ${status})`);
}

function copyToClipboard(text: string): boolean {
  try {
    if (process.platform === "win32") {
      const clip = spawnSync("clip", [], { input: text, encoding: "utf8", timeout: 5000, windowsHide: true });
      if (clip.status === 0) return true;
      const ps = spawnSync("powershell", ["-NoProfile", "-Command", "$input | Set-Clipboard"], {
        input: text,
        encoding: "utf8",
        timeout: 5000,
        windowsHide: true,
      });
      return ps.status === 0;
    }
    if (process.platform === "darwin") {
      const result = spawnSync("pbcopy", [], { input: text, encoding: "utf8", timeout: 5000 });
      return result.status === 0;
    }
    const result = spawnSync("xclip", ["-selection", "clipboard"], { input: text, encoding: "utf8", timeout: 5000 });
    return result.status === 0;
  } catch {
    return false;
  }
}

function maybeCopy(text: string | null | undefined, enabled: boolean): void {
  if (!enabled || !text) return;
  console.log(copyToClipboard(text) ? "Copied to clipboard." : "(clipboard copy failed — copy manually)");
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const ORCHESTRATOR_ACTIONS = new Set<string>([
  "new-tab", "claim", "release", "set-concurrency", "enqueue", "parallel",
  "aggregate", "cancel", "stop-generation", "reconcile", "forward",
]);

export async function handleDelegateCliCommand(args: string[]): Promise<void> {
  const options = parseDelegateCliArgs(args);
  if (options.action === "help") {
    printDelegateHelp();
    return;
  }

  const printJson = (body: unknown): void => console.log(JSON.stringify(body, null, 2));

  if (options.action === "status") {
    do {
      const { status, body } = await coreRequest(options.port, "GET", "/api/desktop/delegate/status");
      assertOk(status, body, "Failed to inspect delegate status");
      if (options.json) {
        printJson(body);
      } else {
        const view = unwrapStatus(body);
        console.log(formatDelegateStatus(view));
        maybeCopy(view.pairingCode ?? null, options.copy);
      }
      if (options.watch) await sleep(options.intervalMs);
    } while (options.watch);
    return;
  }

  if (options.action === "pair-code") {
    const { status, body } = await coreRequest(options.port, "POST", "/api/desktop/delegate/renew-pair-code", {});
    assertOk(status, body, "Failed to renew pairing code");
    const result = (body?.status ?? body ?? {}) as { code?: string; expiresAt?: number; ttlRemainingMs?: number };
    if (options.json) {
      printJson(body);
    } else {
      console.log(formatPairCodeResult(result));
      maybeCopy(result.code ?? null, options.copy);
    }
    return;
  }

  if (options.action === "start" || options.action === "stop") {
    const { status, body } = await coreRequest(options.port, "POST", "/api/desktop/delegate/lifecycle", {
      action: options.action,
    });
    assertOk(status, body, `Failed to ${options.action} delegate listener`);
    if (options.json) {
      printJson(body);
    } else {
      console.log(`Delegate listener ${options.action === "start" ? "started" : "stopped"}.`);
      const after = await coreRequest(options.port, "GET", "/api/desktop/delegate/status").catch(() => null);
      if (after && after.status >= 200 && after.status < 300) {
        console.log("");
        console.log(formatDelegateStatus(unwrapStatus(after.body)));
      }
    }
    return;
  }

  if (options.action === "clients") {
    do {
      const { status, body } = await coreRequest(options.port, "GET", "/api/desktop/delegate/status");
      assertOk(status, body, "Failed to inspect delegate status");
      if (options.json) {
        printJson(body);
      } else {
        const view = unwrapStatus(body);
        let profiles: unknown = view.activeProfiles;
        if (!Array.isArray(profiles) || profiles.length === 0) {
          const orch = await coreRequest(options.port, "GET", "/api/desktop/delegate/orchestrator").catch(() => null);
          if (orch && orch.status >= 200 && orch.status < 300 && Array.isArray(orch.body?.profiles)) {
            profiles = orch.body.profiles;
          }
        }
        console.log(formatClients(profiles));
      }
      if (options.watch) await sleep(options.intervalMs);
    } while (options.watch);
    return;
  }

  if (options.action === "disconnect") {
    const clientId = requireField(options.clientId, "--client", "disconnect");
    if (!options.yes) {
      throw new Error("delegate disconnect requires --yes to confirm");
    }
    const { status, body } = await coreRequest(options.port, "POST", "/api/desktop/delegate/disconnect", { clientId });
    assertOk(status, body, "Failed to disconnect delegate client");
    if (options.json) {
      printJson(body);
    } else {
      console.log(`Disconnected client: ${clientId} (disconnected=${String(body?.disconnected ?? "unknown")})`);
    }
    return;
  }

  if (options.action === "tabs" || options.action === "diagnostics") {
    do {
      const { status, body } = await coreRequest(options.port, "GET", "/api/desktop/delegate/orchestrator");
      assertOk(status, body, "Failed to inspect delegate orchestrator");
      if (options.json) {
        printJson(body);
      } else if (options.action === "tabs") {
        console.log(formatTabs(body?.profiles));
      } else {
        if (typeof body?.actionDiagnosticsStatus === "string") {
          console.log(`Diagnostics status: ${body.actionDiagnosticsStatus}`);
        }
        console.log(formatDiagnostics(body?.actionDiagnostics));
      }
      if (options.watch) await sleep(options.intervalMs);
    } while (options.watch);
    return;
  }

  if (ORCHESTRATOR_ACTIONS.has(options.action)) {
    const payload = buildOrchestratorPayload(options);
    if (CONFIRM_ACTIONS.has(options.action) && !options.yes) {
      throw new Error(`delegate ${options.action} requires --yes to confirm`);
    }
    const { status, body } = await coreRequest(options.port, "POST", "/api/desktop/delegate/orchestrator", payload);
    assertOk(status, body, `Failed to ${options.action}`);
    if (options.json) {
      printJson(body);
    } else {
      console.log(formatTaskResult(options.action, body));
    }
    return;
  }
}
