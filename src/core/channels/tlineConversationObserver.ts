/**
 * T-Line projection of conversation-kernel lifetimes (P1).
 *
 * The kernel is the authority: it owns the pending prompt, its TTL and its
 * single resolution. This module only mirrors those lifetimes into T-Line's
 * read-only approval registry and its sanitized timeline, so Core routes never
 * import a channel module and T-Line never polls for state the events carry.
 */
import { PROMPT_TTL_MS } from "../conversation/promptRegistry.js";
import type { ConversationObserver } from "../conversation/observers.js";
import { recordAgentTimeline } from "./tlineAgentTimeline.js";
import {
  cancelTlineApproval,
  decideTlineApproval,
  registerTlineApproval,
} from "./tlineApprovalRegistry.js";

type ApprovalProjection = "approved" | "approved_session" | "denied" | "expired" | "cancelled";

function permissionStatus(
  outcome: "decided" | "expired" | "cancelled",
  decision: boolean | "session" | undefined,
): ApprovalProjection {
  if (outcome === "expired") return "expired";
  if (outcome === "cancelled") return "cancelled";
  return decision === "session" ? "approved_session" : decision === true ? "approved" : "denied";
}

export const tlineConversationObserver: ConversationObserver = {
  onPromptOpened(ref) {
    if (ref.kind !== "permission" || !ref.sessionId) return;
    // The kernel's TTL is the only lifetime; this record only feeds UI display.
    registerTlineApproval(
      ref.promptId, ref.sessionId, ref.workspace, () => {}, Date.now(), PROMPT_TTL_MS.permission,
    );
  },

  onPromptResolved(ref, outcome, detail) {
    if (!ref.sessionId) return;
    const scope = { workspace: ref.workspace, sessionId: ref.sessionId };
    if (ref.kind === "permission") {
      const status = permissionStatus(outcome, detail?.permissionDecision);
      if (status === "cancelled") {
        cancelTlineApproval(ref.promptId, ref.sessionId, ref.workspace);
      } else if (status !== "expired") {
        // A decided record is already terminal; the registry rejects replays.
        decideTlineApproval(ref.promptId, ref.sessionId, ref.workspace, status);
      }
      recordAgentTimeline(scope, { kind: "permission_decided", actor: "main", status });
      return;
    }
    if (ref.kind === "plan" && outcome === "decided") {
      recordAgentTimeline(scope, {
        kind: "plan_decided", actor: "main",
        status: detail?.planApproved ? "approved" : "rejected",
      });
    }
  },
};
