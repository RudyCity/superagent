/**
 * Local history resume rules for the CLI and TUI.
 *
 * Core's HTTP layer already refuses to bind one chat ID to two workspaces, but
 * the CLI loads history directly (no /api/init), and a session ID is globally
 * unique. Without this guard `superagent -r <id>` from another folder would
 * open — and then keep writing — a chat that belongs to a different workspace,
 * while T-Line still owns that same chat. That is the collision this module
 * prevents.
 *
 * The workspace is read from the same SQLite row Core uses, so both clients
 * agree on one source of truth. An explicit `--allow-workspace-move` (or the
 * matching Core init flag) is the only way to override it.
 */

import path from "path";
import { getSessionWorkingDirectoryFromDb } from "../storage/historySessions.js";
import { sameChatWorkspace } from "../runtime/sessionBinding.js";

export interface HistoryResumeDecision {
  allow: boolean;
  sessionId: string;
  boundWorkspace?: string;
  reason?: string;
}

/** Session IDs are the history file's basename; written by Core and the CLI. */
export function sessionIdFromHistoryPath(historyFilePath: string): string {
  return path.basename(historyFilePath, ".json");
}

/**
 * Pure decision over a known stored workspace. Kept separate from the SQLite
 * lookup so the matrix is testable without a database.
 */
export function decideHistoryResumeForWorkspace(input: {
  sessionId: string;
  storedWorkspace?: string | null;
  targetWorkspace: string;
  allowWorkspaceMove?: boolean;
}): HistoryResumeDecision {
  const { sessionId, storedWorkspace, targetWorkspace, allowWorkspaceMove } = input;
  if (allowWorkspaceMove === true) return { allow: true, sessionId };
  if (!storedWorkspace || !targetWorkspace) return { allow: true, sessionId };
  if (sameChatWorkspace(storedWorkspace, targetWorkspace)) return { allow: true, sessionId };
  return {
    allow: false,
    sessionId,
    boundWorkspace: storedWorkspace,
    reason: `This chat belongs to another workspace (${storedWorkspace}). `
      + `Open it there, or start a new chat here. Pass --allow-workspace-move only if the project was moved on disk.`,
  };
}

export function decideHistoryResume(input: {
  historyFilePath: string;
  targetWorkspace: string;
  allowWorkspaceMove?: boolean;
}): HistoryResumeDecision {
  const sessionId = sessionIdFromHistoryPath(input.historyFilePath);
  let storedWorkspace: string | null = null;
  try {
    storedWorkspace = getSessionWorkingDirectoryFromDb(sessionId);
  } catch {
    // A closed or unavailable history DB must not block a local resume; the
    // HTTP binding guard still protects Core-owned chats.
    return { allow: true, sessionId };
  }
  return decideHistoryResumeForWorkspace({
    sessionId,
    storedWorkspace,
    targetWorkspace: input.targetWorkspace,
    allowWorkspaceMove: input.allowWorkspaceMove,
  });
}
