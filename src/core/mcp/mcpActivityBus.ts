/**
 * mcpActivityBus.ts — Real-time event bus for Model Context Protocol (MCP) activity.
 *
 * Broadcasts MCP tool calls, results, client connections, and discovery events
 * to active Superagent UI sessions (conversation log / chat sheet) both in-process
 * and cross-process via an append-only JSONL journal (~/.superagent-r/mcp-activity.jsonl).
 *
 * All payloads are strictly bounded before in-memory dispatch and journal persistence
 * to prevent multi-megabyte memory spikes and unbounded journal growth.
 */

import path from "path";
import { EventEmitter } from "events";
import { delegateMcpObservation } from "./tools/delegateMcpTools.js";
import {
  summarizeArgs,
  sanitizeActivityOutput,
  sanitizeActivityError,
  sanitizeActivityArgs,
  type BoundedActivityOutput,
} from "./mcpLogSanitizer.js";
import { getMcpWorkspacePath } from "./tools/workspaceContext.js";
import {
  getActivityJournal,
  BoundedChunkedJournalReader,
  type McpJournalEntry,
} from "./mcpActivityJournal.js";
import { shouldThrottleLargeObservability } from "../runtime/runtimeMemoryDiagnostics.js";

export type McpActivityType = "tool_call" | "client_connect" | "client_disconnect" | "tool_list" | "auth";

export interface McpActivityEvent {
  type: McpActivityType;
  tool?: string;
  args?: unknown;
  ok?: boolean;
  error?: string;
  durationMs?: number;
  output?: string;
  outputMeta?: BoundedActivityOutput;
  sessionId?: string;
  clientId?: string;
  timestamp: number;
  workspace?: string;
}

class McpActivityEmitter extends EventEmitter {}

const emitter = new McpActivityEmitter();
emitter.setMaxListeners(100);

/**
 * Check if an event's workspace matches the subscriber's workspace.
 * Case-insensitive on Windows, supports exact match or subdirectories (e.g. worktrees).
 */
export function isWorkspaceMatch(eventWs: string | undefined, clientWs: string | undefined): boolean {
  if (!eventWs || !clientWs) return true;
  try {
    let a = path.resolve(eventWs);
    let b = path.resolve(clientWs);
    if (process.platform === "win32") {
      a = a.toLowerCase();
      b = b.toLowerCase();
    }
    if (a === b) return true;
    const relA = path.relative(b, a);
    if (relA === "" || (!relA.startsWith("..") && !path.isAbsolute(relA))) return true;
    const relB = path.relative(a, b);
    if (relB === "" || (!relB.startsWith("..") && !path.isAbsolute(relB))) return true;
    return false;
  } catch {
    return false;
  }
}

function resolveWorkspaceByPid(pid: number): string | undefined {
  try {
    const { loadActiveProcesses } = require("./processJournal.js");
    const processes = loadActiveProcesses();
    const p = processes.find((proc: any) => proc.pid === pid);
    return p?.workingDirectory;
  } catch {
    return undefined;
  }
}

/**
 * Format a millisecond timestamp to local HH:mm:ss string.
 */
export function formatMcpTimestamp(timestamp?: number): string {
  if (!timestamp || typeof timestamp !== "number" || isNaN(timestamp) || timestamp <= 0) {
    return "";
  }
  const d = new Date(timestamp);
  const pad = (n: number) => n.toString().padStart(2, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/**
 * Format an MCP activity event into a clear, structured chat sheet string.
 */
export function formatMcpActivityForChat(event: McpActivityEvent): string {
  const timeStr = formatMcpTimestamp(event.timestamp);
  const timePrefix = timeStr ? `[${timeStr}] ` : "";

  switch (event.type) {
    case "tool_call": {
      const tool = event.tool || "unknown_tool";
      const statusIcon = event.ok ? "✓" : "✗";
      const statusText = event.ok ? "Success" : "Failed";
      const durationStr = event.durationMs !== undefined ? ` (${event.durationMs}ms)` : "";
      const argsStr = event.args ? summarizeArgs(event.args, 250) : "{}";
      const projectStr = event.workspace ? ` [${path.basename(event.workspace)}]` : "";
      const lines = [
        `${timePrefix}[MCP] ${event.ok ? "⚡" : "❌"} Tool Call: ${tool}${projectStr} [${statusIcon} ${statusText}${durationStr}]`,
        `Arguments: ${argsStr}`,
      ];
      if (!event.ok && event.error) {
        const errPreview = event.error.length > 300 ? event.error.slice(0, 297) + "..." : event.error;
        lines.push(`Error: ${errPreview}`);
      } else if (event.output) {
        const preview = event.output.length > 350 ? event.output.slice(0, 347) + "..." : event.output;
        lines.push(`Output: ${preview}`);
      }
      return lines.join("\n");
    }
    case "client_connect": {
      const sessionPart = event.sessionId ? ` (Session: ${event.sessionId.slice(0, 8)}...)` : "";
      const clientPart = event.clientId ? `\nIdentity: ${event.clientId}` : "";
      return `${timePrefix}[MCP] 🔗 Client Connected${sessionPart}${clientPart}`;
    }
    case "client_disconnect": {
      const sessionPart = event.sessionId ? ` (Session: ${event.sessionId.slice(0, 8)}...)` : "";
      return `${timePrefix}[MCP] 🔌 Client Disconnected${sessionPart}`;
    }
    case "tool_list": {
      return `${timePrefix}[MCP] 📋 Tools Discovery: ${event.output || "Available tools advertised to client"}`;
    }
    case "auth": {
      return `${timePrefix}[MCP] 🛡️ OAuth Authorized: ${event.output || `Client ${event.clientId || "unknown"}`}`;
    }
    default:
      return `${timePrefix}[MCP] Activity: ${event.output || event.type}`;
  }
}

/**
 * Emit an MCP activity event.
 * Dispatches to all in-memory subscribers and persists to the activity journal for cross-process visibility.
 * Payloads (output, error, args) are strictly sanitized and bounded before dispatch and storage.
 */
export function emitMcpActivity(event: McpActivityEvent): void {
  const privateDelegate = delegateMcpObservation(event.tool || "", event.args);
  // No chat text or outgoing message text in JSONL, activity stream or UI.
  // This also protects nested gateway invocations (superagent_tool_execute).
  if (privateDelegate) {
    event = {
      ...event,
      args: privateDelegate.args,
      output: undefined,
      outputMeta: undefined,
      ...(event.error ? { error: privateDelegate.error(event.error) } : {}),
    };
  }
  const ws = event.workspace || getMcpWorkspacePath() || process.cwd();

  // M8 guardrail: throttle optional observability enrichment under critical memory pressure
  let throttled = false;
  try {
    throttled = shouldThrottleLargeObservability();
  } catch {}

  // Bound output, error, and args before event dispatch or persistence
  let boundedOutput: string | undefined = undefined;
  let outputMeta: BoundedActivityOutput | undefined = undefined;
  if (event.output !== undefined) {
    const sanitized = sanitizeActivityOutput(event.output, (event as any).artifactRef, { throttled });
    boundedOutput = sanitized.preview;
    outputMeta = sanitized.meta;
  }

  const boundedError = event.error !== undefined ? sanitizeActivityError(event.error) : undefined;
  const boundedArgs = event.args !== undefined ? sanitizeActivityArgs(event.args) : undefined;

  const eventWithWs: McpActivityEvent = {
    ...event,
    workspace: ws,
    output: boundedOutput,
    outputMeta: outputMeta ?? event.outputMeta,
    error: boundedError,
    args: boundedArgs,
    timestamp: event.timestamp || Date.now(),
  };
  const chatLine = formatMcpActivityForChat(eventWithWs);

  // In-memory dispatch with bounded payloads
  emitter.emit("activity", eventWithWs);
  emitter.emit("chat_line", chatLine, eventWithWs);

  // Cross-process dispatch via append-only journal with size-based rotation & hard entry caps
  try {
    const entry: McpJournalEntry = {
      ts: event.timestamp || Date.now(),
      pid: process.pid,
      workspace: ws,
      event: eventWithWs,
      chatLine,
    };
    getActivityJournal().appendEntry(entry);
  } catch {
    // Journal write failure must never disrupt tool execution
  }
}

export interface McpSubscriptionOptions {
  workspace?: string;
  /**
   * Surface activity in the UI (default: true).
   * `false` attaches no listener and starts no journal polling, so nothing is
   * printed into the chat while the journal still records every event.
   */
  enabled?: boolean;
}

/**
 * Subscribe to formatted chat lines from MCP activity.
 * Handles both in-process events immediately and cross-process events via chunked journal tailing.
 * Optionally filters events by target workspace so activity only appears in the relevant terminal.
 * Returns an unsubscribe cleanup function.
 */
export function subscribeToMcpActivity(
  onLine: (line: string, event?: McpActivityEvent) => void,
  options?: McpSubscriptionOptions
): () => void {
  // Chat output is opt-in: the journal write in emitMcpActivity() stays
  // unconditional, so hiding the UI never drops an audit record.
  if (options?.enabled === false) return () => {};

  const targetWs = options?.workspace;
  const handler = (line: string, evt: McpActivityEvent) => {
    try {
      if (targetWs && evt?.workspace && !isWorkspaceMatch(evt.workspace, targetWs)) {
        return;
      }
      onLine(line, evt);
    } catch {}
  };
  emitter.on("chat_line", handler);

  // Cross-process file polling for entries written by other PIDs via bounded chunked reader
  const journal = getActivityJournal();
  const reader = new BoundedChunkedJournalReader({
    journalPath: journal.journalPath,
    startAtEnd: true,
  });

  const pollInterval = setInterval(() => {
    try {
      reader.poll((entry) => {
        // Only process foreign process events to avoid duplicate local dispatches
        if (entry && entry.pid !== process.pid && entry.chatLine) {
          if (targetWs) {
            const entryWs = entry.workspace || entry.event?.workspace || resolveWorkspaceByPid(entry.pid);
            if (entryWs && !isWorkspaceMatch(entryWs, targetWs)) {
              return;
            }
          }
          onLine(entry.chatLine, entry.event);
        }
      });
    } catch {}
  }, 1000);

  return () => {
    emitter.off("chat_line", handler);
    clearInterval(pollInterval);
  };
}

/**
 * Direct listener for raw McpActivityEvent objects.
 */
export function onMcpActivity(listener: (event: McpActivityEvent) => void): () => void {
  emitter.on("activity", listener);
  return () => {
    emitter.off("activity", listener);
  };
}
