/**
 * Host-bootstrap edge for conversation observers (P1).
 *
 * `serverRoutes.ts` must stay pure transport: it imports the kernel only. The
 * one place allowed to know which channels are mounted is this module, so a
 * new channel is added here instead of growing a client branch inside a route.
 */
import type { ConversationObserver } from "../conversation/observers.js";
import { tlineConversationObserver } from "./tlineConversationObserver.js";

let mounted: ConversationObserver | undefined;

/** Resolve the observer bundle for the channels this Core serves. */
export function resolveConversationObserver(): ConversationObserver {
  mounted ??= tlineConversationObserver;
  return mounted;
}
