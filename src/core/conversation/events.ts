/**
 * Conversation event envelope (P1).
 *
 * Every host consumes the same shapes: a turn always publishes a terminal
 * status (including `cancelled`), a prompt publishes `*_required` once and a
 * terminal `*_expired`/decision event once, and a session binding publishes
 * `session_lifecycle`. There is no `text_delta`: incremental assistant text
 * travels inside `agent_event`, and clients must not wait for a second stream.
 */
import type { SessionLifecycleAction } from "./observers.js";

export const CHAT_TURN_STATES = [
  "accepted", "queued", "recoverable", "running",
  "completed", "failed", "cancelled", "interrupted",
] as const;
export type ChatTurnStateName = (typeof CHAT_TURN_STATES)[number];

/** Terminal states end the turn; nothing may move a turn out of them. */
export const TERMINAL_CHAT_TURN_STATES: ReadonlySet<ChatTurnStateName> = new Set([
  "completed", "failed", "cancelled", "interrupted",
]);

export const CONVERSATION_EVENT_TYPES = [
  "agent_event",
  "chat_turn_status",
  "permission_required", "permission_expired",
  "question_required", "question_expired",
  "plan_required", "plan_expired", "plan_decided",
  "session_lifecycle",
] as const;
export type ConversationEventType = (typeof CONVERSATION_EVENT_TYPES)[number];

export interface SessionMeta {
  sessionId?: string;
  workspace?: string;
}

export function chatTurnStatusEvent(input: SessionMeta & {
  turnId: string;
  state: ChatTurnStateName;
  reason?: string;
}): Record<string, unknown> {
  return {
    type: "chat_turn_status",
    sessionId: input.sessionId,
    workspace: input.workspace,
    turnId: input.turnId,
    state: input.state,
    ...(input.reason ? { reason: input.reason } : {}),
  };
}

export function sessionLifecycleEvent(
  action: SessionLifecycleAction,
  meta: { sessionId: string; workspace: string; clientMode?: string; mode?: string },
): Record<string, unknown> {
  return {
    type: "session_lifecycle",
    action,
    sessionId: meta.sessionId,
    workspace: meta.workspace,
    ...(meta.clientMode ? { clientMode: meta.clientMode } : {}),
    ...(meta.mode ? { mode: meta.mode } : {}),
  };
}
