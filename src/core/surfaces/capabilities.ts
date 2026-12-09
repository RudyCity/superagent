/**
 * One conversation capability descriptor for every host (P3).
 *
 * T-Line, Chrome/CLI `/api/init` and the MCP `initialize` handshake advertise
 * this same object. It is append-only: a client that does not know a value
 * ignores it and keeps working, so no schema bump is needed to add a kind.
 */
import { describeVisualContentCapabilities } from "../content/visualBlocks.js";
import { CHAT_TURN_STATES, CONVERSATION_EVENT_TYPES } from "../conversation/events.js";

export const CONVERSATION_CAPABILITY_VERSION = 1 as const;

export interface ConversationCapabilities {
  version: typeof CONVERSATION_CAPABILITY_VERSION;
  /** Clients may resume a known id; they never mint a new session id. */
  sessionIdOwnership: "server";
  /** Turn states a client must render, including `queued` and `cancelled`. */
  turnStates: readonly string[];
  /** Prompt channels delivered on the event stream with one fail-closed TTL. */
  prompts: readonly ["permission", "question", "plan"];
  /** Append-only event vocabulary; unknown types must be ignored, not fatal. */
  events: readonly string[];
  /** Core delivers chat events over SSE; a host may re-wrap it. */
  delivery: "sse";
  render: ReturnType<typeof describeVisualContentCapabilities>;
}

/** Canonical conversation descriptor, identical for every host. */
export function describeConversationCapabilities(): ConversationCapabilities {
  return {
    version: CONVERSATION_CAPABILITY_VERSION,
    sessionIdOwnership: "server",
    turnStates: [...CHAT_TURN_STATES],
    prompts: ["permission", "question", "plan"],
    events: [...CONVERSATION_EVENT_TYPES],
    delivery: "sse",
    render: describeVisualContentCapabilities(),
  };
}
