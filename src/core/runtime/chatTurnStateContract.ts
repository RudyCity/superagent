/**
 * Durable chat-turn states shared by the cold-boot audit and operator review.
 * A turn is resolved only when it reached a terminal state that proves it will
 * not run again. Everything else, `interrupted` included, stays ambiguous so a
 * fail-closed boot never replays or silently discards uncertain work.
 */
export const RESOLVED_CHAT_TURN_STATES = ["completed", "failed", "cancelled"] as const;
export type ResolvedChatTurnState = (typeof RESOLVED_CHAT_TURN_STATES)[number];

/** SQL predicate over `chat_turns.state`; unknown future states stay ambiguous. */
export const RESOLVED_CHAT_TURN_SQL = "state IN ('completed','failed','cancelled')";

export function isResolvedChatTurnState(state: string): state is ResolvedChatTurnState {
  return (RESOLVED_CHAT_TURN_STATES as readonly string[]).includes(state);
}
