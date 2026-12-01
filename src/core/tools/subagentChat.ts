/**
 * subagentChat.ts — interactive chat with an existing ephemeral subagent.
 *
 * The TUI can open a worker's transcript with Ctrl+G + Enter. That surface used
 * to be read-only. This module answers "can this worker still take a message?"
 * and delivers it through the exact contract the primary agent's `send_message`
 * tool already implements: a paused/finished worker is revived from its own
 * history file, permissions and questions still route to the parent's handlers,
 * and the report classification stays in one place.
 *
 * Nothing here changes worker policy: the toolset, file scope and tier of the
 * revived agent come from the worker's registered type, never from the caller.
 */

import { appendCapped, notifySubagentsChanged, subagentInstances } from "./state.js";
import { persistSubagentTranscript } from "../../utils/subagentTranscriptFile.js";
import type { SubagentInstance } from "./types.js";

/** Statuses whose worker can be revived from `historyFilePath` by `send_message`. */
const RESUMABLE_STATUSES = new Set(["completed", "error", "terminated"]);

/**
 * A second Enter must never start a parallel turn on the same worker: the
 * instance only flips to `running` inside the tool, so the guard has to live
 * here, outside React state.
 */
const inFlight = new Set<string>();

export type SubagentChatMode = "chat" | "busy" | "readonly";

export interface SubagentChatAvailability {
  ok: boolean;
  instance?: SubagentInstance;
  /** How the TUI must present the pane: interactive, wait, or transcript only. */
  mode: SubagentChatMode;
  /** True when the worker has finished and the next message revives it from disk. */
  resumable?: boolean;
  reason?: string;
}

export interface SendSubagentChatOptions {
  /** Working directory for the revived worker; defaults to the process cwd. */
  cwd?: string;
  /** Injection seam for tests. Defaults to the real `send_message` tool. */
  send?: (args: Record<string, unknown>, cwd: string) => Promise<string>;
  /** Tests pass false to keep the throwaway profile clean. */
  persist?: boolean;
}

export interface SendSubagentChatResult {
  ok: boolean;
  detail?: string;
  resumable?: boolean;
}

/**
 * Whether a worker row can receive a chat message from the TUI.
 *
 * A worker that only exists as a `<id>.log` on disk cannot be revived: the
 * parent agent, toolset and scope that shaped it are gone with the process that
 * owned them, so its transcript stays read-only.
 */
export function resolveSubagentChat(id: string | null | undefined): SubagentChatAvailability {
  const key = typeof id === "string" ? id.trim() : "";
  if (!key) return { ok: false, mode: "readonly", reason: "No subagent selected." };

  const instance = subagentInstances.get(key);
  if (!instance) {
    return {
      ok: false,
      mode: "readonly",
      reason:
        `Worker ${key} was created by a previous Superagent process. Only its saved transcript ` +
        `is available here, so the chat is read-only.`,
    };
  }

  switch (instance.status) {
    case "running":
      return { ok: false, mode: "busy", instance, reason: `Worker ${key} is still running; wait for this turn to finish.` };
    case "waiting":
      return { ok: false, mode: "busy", instance, reason: `Worker ${key} is waiting for an answer to its own question.` };
    case "quarantined":
      return { ok: false, mode: "readonly", instance, reason: `Worker ${key} is quarantined; review its violation report first.` };
    default:
      return { ok: true, mode: "chat", instance, resumable: RESUMABLE_STATUSES.has(instance.status) };
  }
}

function appendUserTurn(instance: SubagentInstance, text: string): void {
  if (!Array.isArray(instance.logs)) instance.logs = [];
  appendCapped(instance.logs, "├───[ 💬 YOU ]\n");
  for (const line of text.split(/\r?\n/)) {
    appendCapped(instance.logs, `│   ${line}\n`);
  }
  appendCapped(instance.logs, "│\n");
}

function appendSendFailure(instance: SubagentInstance, message: string): void {
  if (!Array.isArray(instance.logs)) instance.logs = [];
  appendCapped(instance.logs, "├───[ 🚨 SEND FAILED ]\n");
  for (const line of String(message).split(/\r?\n/)) {
    appendCapped(instance.logs, `│   ${line}\n`);
  }
  appendCapped(instance.logs, "│\n");
}

/** Tools report failures as text, not exceptions; treat both as a failed send. */
function toolReportedFailure(reply: string): boolean {
  return /^(?:Error:|Subagent failed:)/.test(reply.trim());
}

async function defaultSend(args: Record<string, unknown>, cwd: string): Promise<string> {
  const { sendMessageTool } = await import("./subagentTools.js");
  return sendMessageTool.execute(args, cwd);
}

/**
 * Send one user turn to a worker and wait for it to finish, so the transcript
 * pane shows the reply before the input is handed back.
 */
export async function sendSubagentChatMessage(
  id: string | null | undefined,
  message: string,
  opts: SendSubagentChatOptions = {}
): Promise<SendSubagentChatResult> {
  const availability = resolveSubagentChat(id);
  if (!availability.ok || !availability.instance) {
    return { ok: false, detail: availability.reason ?? "This worker cannot accept a message." };
  }

  const instance = availability.instance;
  const text = String(message ?? "").trim();
  if (!text) return { ok: false, detail: "Empty message." };
  if (inFlight.has(instance.id)) {
    return { ok: false, detail: `Worker ${instance.id} is already handling a message.` };
  }

  const send = opts.send ?? defaultSend;
  const resumable = availability.resumable === true;
  const previousStatus = instance.status;

  appendUserTurn(instance, text);
  notifySubagentsChanged();

  // `send_message` revives only a "paused" worker; a finished worker is revived
  // through the same branch and reports its outcome again when it ends.
  if (resumable) instance.status = "paused";
  inFlight.add(instance.id);

  try {
    const reply = await send({ recipientId: instance.id, message: text, wait: true }, opts.cwd || process.cwd());
    if (opts.persist !== false) persistSubagentTranscript(instance);
    notifySubagentsChanged();

    if (toolReportedFailure(reply)) {
      instance.status = previousStatus;
      appendSendFailure(instance, reply);
      notifySubagentsChanged();
      return { ok: false, detail: reply.trim(), resumable };
    }
    return { ok: true, detail: reply.trim(), resumable };
  } catch (err: any) {
    instance.status = previousStatus;
    appendSendFailure(instance, err?.message ?? String(err));
    if (opts.persist !== false) persistSubagentTranscript(instance);
    notifySubagentsChanged();
    return { ok: false, detail: err?.message ?? String(err), resumable };
  } finally {
    inFlight.delete(instance.id);
  }
}
