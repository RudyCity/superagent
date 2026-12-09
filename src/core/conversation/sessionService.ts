/**
 * Kernel session service (P1).
 *
 * One place decides how a session binding looks on the event stream, so every
 * host learns about `bound`/`resumed`/`released`/`closed` from the same
 * envelope instead of inferring it from missing HTTP responses.
 */
import { sessionLifecycleEvent } from "./events.js";
import { safelyNotify, type ConversationObserver, type SessionLifecycleAction } from "./observers.js";

export interface SessionLifecycleMeta {
  sessionId: string;
  workspace: string;
  clientMode?: string;
  mode?: string;
}

export class SessionService {
  constructor(
    private readonly emit: (event: Record<string, unknown>) => void,
    private readonly observer?: ConversationObserver,
  ) {}

  publish(action: SessionLifecycleAction, meta: SessionLifecycleMeta): void {
    this.emit(sessionLifecycleEvent(action, meta));
    safelyNotify(this.observer, "onSessionLifecycle", action, {
      sessionId: meta.sessionId,
      workspace: meta.workspace,
    });
  }
}
