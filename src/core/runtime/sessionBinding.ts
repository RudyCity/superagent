/**
 * Session ownership rules for the Core.
 *
 * A chat session ID belongs to exactly one workspace and one client mode. The
 * HTTP layer, the idle harvester and the explicit release endpoint all read the
 * same rules from here instead of re-implementing them, because a drift between
 * those three paths is what let T-Line and CLI clients hold a session hostage
 * after a workspace switch.
 *
 * The rules are pure: no sockets, no database, no process state. Callers pass
 * the in-memory binding and the durable history workspace they already read.
 */

import path from "path";

export const SESSION_BOUND_ELSEWHERE = "SESSION_BOUND_ELSEWHERE" as const;
export const SESSION_BUSY = "SESSION_BUSY" as const;

/** Idle windows. A CLI a human is paused at gets the longer grace period. */
export const DEFAULT_IDLE_MS = 30 * 60 * 1000;
export const DEFAULT_CLI_IDLE_MS = 2 * 60 * 60 * 1000;

export interface SessionBindingInput {
  workspace: string;
  mode: string;
  clientMode: string;
}

export interface SessionBindingDecisionAllowed {
  allow: true;
}

export interface SessionBindingDecisionRejected {
  allow: false;
  statusCode: 409;
  code: typeof SESSION_BOUND_ELSEWHERE;
  reason: string;
  /** The workspace the ID is already committed to, when Core knows it. */
  boundWorkspace?: string;
  boundMode?: string;
  boundClientMode?: string;
}

export type SessionBindingDecision =
  | SessionBindingDecisionAllowed
  | SessionBindingDecisionRejected;

/**
 * One canonical comparison for local, SSH and chain workspaces. Windows paths
 * are case-insensitive and may arrive with either separator.
 */
export function normalizeChatWorkspace(value: string): string {
  if (/^(?:ssh:|ssh:\/\/|chain:)/i.test(value)) {
    return value.replace(/\\/g, "/").toLowerCase();
  }
  // Windows-absolute paths keep Windows semantics even on a POSIX host
  // (history written by a Windows client must compare equal after a move).
  const isWindowsAbsolute = /^[A-Za-z]:[\\/]/.test(value) || /^\\\\/.test(value);
  const resolved = isWindowsAbsolute ? path.win32.resolve(value) : path.resolve(value);
  return resolved.replace(/\\/g, "/").toLowerCase();
}

export function sameChatWorkspace(a: string, b: string): boolean {
  if (!a || !b) return false;
  return normalizeChatWorkspace(a) === normalizeChatWorkspace(b);
}

/**
 * Decide whether a caller may bind `target` to this session ID.
 *
 * `existing` is the live in-memory binding. `storedHistoryWorkspace` is the
 * workspace recorded in durable history and is only consulted when no live
 * binding exists, so a Core restart cannot silently re-home an existing chat
 * into whichever workspace happens to init first.
 *
 * `allowWorkspaceMove` is an explicit, user-initiated opt-in for a project
 * that was renamed or moved on disk. It is never inferred.
 */
export function decideSessionBinding(input: {
  existing?: SessionBindingInput | null;
  storedHistoryWorkspace?: string | null;
  target: SessionBindingInput;
  allowWorkspaceMove?: boolean;
}): SessionBindingDecision {
  const { existing, storedHistoryWorkspace, target, allowWorkspaceMove } = input;
  if (allowWorkspaceMove === true) return { allow: true };

  if (existing) {
    if (!sameChatWorkspace(existing.workspace, target.workspace)) {
      return {
        allow: false,
        statusCode: 409,
        code: SESSION_BOUND_ELSEWHERE,
        reason: "Session ID is already bound to a different workspace or mode.",
        boundWorkspace: existing.workspace,
        boundMode: existing.mode,
        boundClientMode: existing.clientMode,
      };
    }
    if (existing.mode !== target.mode || existing.clientMode !== target.clientMode) {
      return {
        allow: false,
        statusCode: 409,
        code: SESSION_BOUND_ELSEWHERE,
        reason: "Session ID is already bound to a different workspace or mode.",
        boundWorkspace: existing.workspace,
        boundMode: existing.mode,
        boundClientMode: existing.clientMode,
      };
    }
    return { allow: true };
  }

  if (storedHistoryWorkspace && !sameChatWorkspace(storedHistoryWorkspace, target.workspace)) {
    return {
      allow: false,
      statusCode: 409,
      code: SESSION_BOUND_ELSEWHERE,
      reason: "Chat history belongs to a different workspace.",
      boundWorkspace: storedHistoryWorkspace,
    };
  }

  return { allow: true };
}

export interface IdleSessionLike {
  sessionId: string;
  isCliSession?: boolean;
  lastActiveTime?: number;
  agent: { isAgentRunning(): boolean };
}

/**
 * True when nothing is executing and nothing is waiting for the user. An agent
 * paused at an approval prompt looks idle to `isAgentRunning()` in some paths,
 * so the caller supplies that fact explicitly.
 */
export function isSessionHarvestable(
  session: IdleSessionLike,
  options: {
    now: number;
    hasPendingWork: boolean;
    idleMs?: number;
    cliIdleMs?: number;
  }
): boolean {
  if (options.hasPendingWork) return false;
  if (session.agent.isAgentRunning()) return false;
  const lastActive = session.lastActiveTime || options.now;
  const timeout = session.isCliSession
    ? (options.cliIdleMs ?? DEFAULT_CLI_IDLE_MS)
    : (options.idleMs ?? DEFAULT_IDLE_MS);
  return options.now - lastActive > timeout;
}

export type SessionReleaseDecision =
  | { allow: true }
  | { allow: false; statusCode: 409; code: typeof SESSION_BUSY; reason: string };

/**
 * Releasing a session drops the live binding but keeps durable history. It is
 * only safe when the agent is idle and no approval or question is pending:
 * dropping those would lose a prompt the user has not answered yet.
 */
export function decideSessionRelease(input: {
  running: boolean;
  hasPendingWork: boolean;
}): SessionReleaseDecision {
  if (input.running) {
    return {
      allow: false,
      statusCode: 409,
      code: SESSION_BUSY,
      reason: "The session is still running. Wait for the current turn to finish before releasing it.",
    };
  }
  if (input.hasPendingWork) {
    return {
      allow: false,
      statusCode: 409,
      code: SESSION_BUSY,
      reason: "The session is waiting for an approval or an answer. Resolve it before releasing the session.",
    };
  }
  return { allow: true };
}
