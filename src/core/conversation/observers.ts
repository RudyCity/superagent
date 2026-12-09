/**
 * Kernel observer seam (P1).
 *
 * The kernel owns prompt and turn lifetimes; host channels (T-Line, ACP, a
 * future editor) subscribe here to project those lifetimes into their own UI
 * metadata. Core routes never import a channel module, and an observer failure
 * can never block or re-open a prompt: every callback is isolated.
 */

export type PromptKind = "permission" | "question" | "plan";

/** Terminal reasons a prompt can settle. `decided` is a real client answer. */
export type PromptOutcome = "decided" | "expired" | "cancelled";

export interface PromptRef {
  kind: PromptKind;
  promptId: string;
  sessionId?: string;
  workspace: string;
  ownerAgent?: unknown;
}

export interface PromptResolution {
  /** Permission answers only: approve, deny, or approve-for-session. */
  permissionDecision?: boolean | "session";
  /** Plan answers only. */
  planApproved?: boolean;
  /** Free-form operator/debug note; never persisted verbatim. */
  reason?: string;
}

export interface TurnStateRef {
  sessionId: string;
  workspace: string;
  turnId: string;
  state: string;
}

export type SessionLifecycleAction = "bound" | "resumed" | "released" | "closed";

export interface ConversationObserver {
  /** A prompt became visible to clients and is waiting for a decision. */
  onPromptOpened?(ref: PromptRef): void;
  /** A prompt settled exactly once: client decision, TTL expiry, or cancel. */
  onPromptResolved?(ref: PromptRef, outcome: PromptOutcome, detail?: PromptResolution): void;
  /** A durable turn changed state (including `queued` and `cancelled`). */
  onTurnState?(ref: TurnStateRef): void;
  /** A chat session binding was created, resumed, released, or closed. */
  onSessionLifecycle?(action: SessionLifecycleAction, meta: { sessionId: string; workspace: string }): void;
}

/** Observers are optional and must never be able to break the kernel. */
export function safelyNotify<T extends unknown[]>(
  observer: ConversationObserver | undefined,
  hook: keyof ConversationObserver,
  ...args: T
): void {
  const fn = observer?.[hook] as ((...inner: T) => void) | undefined;
  if (!fn) return;
  try {
    fn(...args);
  } catch {
    // A projection/UI failure is never prompt authority.
  }
}
