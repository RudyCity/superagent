import { Tool } from "./types.js";
import { loadSessionFromDb, SessionRecord, MessageRecord } from "../storage/historySessions.js";
import { getHistoryDb } from "../storage/historyCore.js";

export interface SessionInspectionResult {
  found: boolean;
  sessionId: string;
  sessionRecord: SessionRecord | null;
  recentMessages: Array<{
    role: string;
    content: string;
    timestamp: number;
    toolCalls?: string;
  }>;
  firstChat?: string;
  lastChat?: string;
  formattedReport: string;
  suggestedAction: string;
  cached?: boolean;
}

// In-memory cache for full session inspection results (keyed by session query string)
interface CachedSessionInspection {
  result: SessionInspectionResult;
  cachedAt: number;
  cacheKey: string;
}
const sessionInspectionCache = new Map<string, CachedSessionInspection>();
const INSPECTION_CACHE_TTL_MS = 5000; // 5-second TTL cache for rapid polling or re-inspection

/**
 * Clear the session inspection cache (useful for testing or manual refresh).
 */
export function clearSessionInspectionCache(): void {
  sessionInspectionCache.clear();
}

/**
 * Extract clean session ID from raw input string.
 * Supports patterns like:
 * - "Session: sess_1788744193171_qdfllz"
 * - "`sess_1788744193171_qdfllz`"
 * - "[sess_1788744193171_qdfllz](...)"
 * - "path/to/sess_1788744193171_qdfllz.json"
 */
export function extractSessionId(raw: string): string {
  if (!raw) return "";
  const trimmed = raw.trim();

  // Pattern: (Session:\s*[`"']?)?(sess_\d+_[a-zA-Z0-9]+)
  const match = trimmed.match(/(?:Session:\s*[`"']?)?(sess_\d+_[a-zA-Z0-9]+)/i);
  if (match) {
    return match[1];
  }

  // Pattern from json file path
  const jsonMatch = trimmed.match(/(sess_\d+_[a-zA-Z0-9]+)\.json/i);
  if (jsonMatch) {
    return jsonMatch[1];
  }

  return trimmed.replace(/^[`"']+|[`"']+$/g, "");
}

/**
 * Inspect a session by ID or search term with high-speed caching and fast-path resolution.
 */
export async function inspectSession(
  rawQuery: string,
  options: { messageLimit?: number; includeMessages?: boolean; forceFresh?: boolean; cwd?: string } = {}
): Promise<SessionInspectionResult> {
  const messageLimit = Number.isFinite(options.messageLimit)
    ? Math.min(50, Math.max(1, Math.trunc(options.messageLimit!)))
    : 8;
  const includeMessages = options.includeMessages ?? true;
  const forceFresh = options.forceFresh ?? false;
  const scopeCwd = options.cwd;

  const cacheKey = `${rawQuery.trim()}|${messageLimit}|${includeMessages}|${scopeCwd || ""}`;
  const now = Date.now();

  // Return cached result if fresh and within TTL
  if (!forceFresh) {
    const cachedEntry = sessionInspectionCache.get(cacheKey);
    if (cachedEntry && now - cachedEntry.cachedAt < INSPECTION_CACHE_TTL_MS) {
      return { ...cachedEntry.result, cached: true };
    }
  }

  let targetId = extractSessionId(rawQuery);
  let sessionRecord: SessionRecord | null = null;
  let messages: MessageRecord[] = [];

  const isGenericRecent =
    !targetId ||
    /^(recent|latest|cek\s+sesi|check\s+session|inspect\s+session|lihat\s+sesi)$/i.test(targetId.trim());

  // 1. If generic recent query, fetch the latest session from SQLite
  if (isGenericRecent) {
    try {
      const db = getHistoryDb();
      const latest = (scopeCwd
        ? db.prepare(`
            SELECT id, file_path as filePath, display_name as displayName, message_count as messageCount,
                   last_modified as lastModified, preview, working_directory as workingDirectory,
                   active_preset as activePreset
            FROM sessions
            WHERE working_directory = ?
            ORDER BY last_modified DESC LIMIT 1
          `).get(scopeCwd)
        : db.prepare(`
            SELECT id, file_path as filePath, display_name as displayName, message_count as messageCount,
                   last_modified as lastModified, preview, working_directory as workingDirectory,
                   active_preset as activePreset
            FROM sessions
            ORDER BY last_modified DESC LIMIT 1
          `).get()) as SessionRecord | undefined;
      if (latest) {
        targetId = latest.id;
        const loaded = loadSessionFromDb(targetId);
        sessionRecord = loaded.session || latest;
        messages = loaded.messages;
      }
    } catch {}
  }

  // 2. Try exact load from SQLite
  if (!sessionRecord && targetId) {
    const loaded = loadSessionFromDb(targetId);
    if (loaded.session) {
      sessionRecord = loaded.session;
      messages = loaded.messages;
    }
  }

  // 3. If not found, fuzzy search SQLite sessions table
  if (!sessionRecord) {
    try {
      const db = getHistoryDb();
      const query = targetId || rawQuery.trim();
      const stmt = db.prepare(scopeCwd ? `
        SELECT id, file_path as filePath, display_name as displayName, message_count as messageCount,
               last_modified as lastModified, preview, working_directory as workingDirectory,
               active_preset as activePreset
        FROM sessions
        WHERE working_directory = ? AND (id = ? OR id LIKE ? OR display_name LIKE ? OR file_path LIKE ?)
        ORDER BY last_modified DESC LIMIT 1
      ` : `
        SELECT id, file_path as filePath, display_name as displayName, message_count as messageCount,
               last_modified as lastModified, preview, working_directory as workingDirectory,
               active_preset as activePreset
        FROM sessions
        WHERE id = ? OR id LIKE ? OR display_name LIKE ? OR file_path LIKE ?
        ORDER BY last_modified DESC LIMIT 1
      `);
      const matched = (scopeCwd
        ? stmt.get(scopeCwd, query, `%${query}%`, `%${query}%`, `%${query}%`)
        : stmt.get(query, `%${query}%`, `%${query}%`, `%${query}%`)) as SessionRecord | undefined;
      if (matched) {
        targetId = matched.id;
        const loaded = loadSessionFromDb(targetId);
        sessionRecord = loaded.session || matched;
        messages = loaded.messages;
      }
    } catch {}
  }

  // 3. If the session record is still unknown, list recent sessions for the caller.
  if (!sessionRecord) {
    let recentListStr = "";
    try {
      const db = getHistoryDb();
      const recents = (scopeCwd
        ? db.prepare("SELECT id, display_name as displayName, last_modified as lastModified, working_directory as workingDirectory FROM sessions WHERE working_directory = ? ORDER BY last_modified DESC LIMIT 5").all(scopeCwd)
        : db.prepare("SELECT id, display_name as displayName, last_modified as lastModified, working_directory as workingDirectory FROM sessions ORDER BY last_modified DESC LIMIT 5").all()) as any[];
      if (recents.length > 0) {
        recentListStr = "\n\nRecent active sessions available:\n" + recents.map((r) => `- ${r.id} (${r.displayName || "Untitled"} | ${r.workingDirectory || "N/A"})`).join("\n");
      }
    } catch {}

    const notFoundMsg = `Session "${rawQuery}" could not be found in history database or local storage.${recentListStr}`;
    const unfoundResult: SessionInspectionResult = {
      found: false,
      sessionId: targetId || rawQuery,
      sessionRecord: null,
      recentMessages: [],
      formattedReport: notFoundMsg,
      suggestedAction: "Verify the session ID or select one from the recent sessions list.",
    };
    return unfoundResult;
  }

  // Extract recent messages
  const recentSlice = includeMessages ? messages.slice(-messageLimit) : [];
  const recentMessagesFormatted = recentSlice.map((m) => {
    let toolSummary = "";
    if (m.toolCalls) {
      try {
        const parsed = JSON.parse(m.toolCalls);
        if (Array.isArray(parsed)) {
          toolSummary = parsed.map((tc: any) => tc.function?.name || tc.name || "tool").join(", ");
        }
      } catch {}
    }
    return {
      role: m.role,
      content: m.content || "",
      timestamp: m.timestamp,
      toolCalls: toolSummary || undefined,
    };
  });

  // Build human-readable formatted report
  const reportLines: string[] = [];
  reportLines.push("=== Peer Terminal Session Inspection ===");
  reportLines.push(`Session ID: ${targetId}`);
  if (sessionRecord) {
    reportLines.push(`Display Name: ${sessionRecord.displayName || "Untitled"}`);
    reportLines.push(`Working Directory: ${sessionRecord.workingDirectory || "(root workspace)"}`);
    reportLines.push(`Last Modified: ${new Date(sessionRecord.lastModified).toLocaleString()}`);
    reportLines.push(`Total Messages in Session: ${sessionRecord.messageCount || messages.length}`);
  }

  if (recentMessagesFormatted.length > 0) {
    reportLines.push("");
    reportLines.push("=== Recent Activity in Terminal 1 ===");
    for (const rm of recentMessagesFormatted) {
      const timeStr = rm.timestamp ? new Date(rm.timestamp).toLocaleTimeString() : "";
      const prefix = `[${rm.role.toUpperCase()}${timeStr ? ` @ ${timeStr}` : ""}]`;
      const toolText = rm.toolCalls ? ` [Called tools: ${rm.toolCalls}]` : "";
      const textPreview = rm.content ? rm.content.replace(/\r?\n/g, " ").slice(0, 140) : "(no text)";
      reportLines.push(`${prefix}${toolText} ${textPreview}`);
    }
  }

  reportLines.push("");
  reportLines.push("=== Suggested Collaboration Next Steps ===");
  reportLines.push("- Coordinate with the peer terminal before touching files it is actively editing.");
  reportLines.push("- Recommendation: Work in an isolated git branch or git worktree to avoid file lock collisions.");

  const formattedReport = reportLines.join("\n");

  const suggestedAction = "Review the peer session activity above and coordinate before taking over work.";

  const finalResult: SessionInspectionResult = {
    found: true,
    sessionId: targetId,
    sessionRecord,
    recentMessages: recentMessagesFormatted,
    firstChat: sessionRecord?.firstChat,
    lastChat: sessionRecord?.lastChat,
    formattedReport,
    suggestedAction,
  };

  // Cache final result
  if (sessionInspectionCache.size >= 100) {
    const oldestKey = sessionInspectionCache.keys().next().value;
    if (oldestKey) sessionInspectionCache.delete(oldestKey);
  }
  sessionInspectionCache.set(cacheKey, { result: finalResult, cachedAt: now, cacheKey });

  return finalResult;
}

/**
 * Tool: inspect_session
 * Allows any agent tier (Master, Superagent, Subagent) to inspect a peer terminal session.
 */
export const inspectSessionTool: Tool = {
  name: "inspect_session",
  description:
    "Inspect, read, and track another terminal session's progress given a session identifier (e.g., 'Session: sess_...' or 'sess_...'). Retrieves its working directory, metadata, and recent activity so this terminal can assist or take over pending work.",
  parameters: {
    type: "object",
    properties: {
      session: {
        type: "string",
        description:
          "The session ID or prompt string (e.g. 'Session: sess_1788744193171_qdfllz', 'sess_1788744193171_qdfllz', a JSON file path, or search query for the session).",
      },
      include_messages: {
        type: "boolean",
        description: "Whether to include recent chat history and tool actions from the target session. Default: true.",
      },
      message_limit: {
        type: "number",
        description: "Number of recent messages to inspect from the session transcript. Default: 8.",
      },
    },
    required: ["session"],
  },
  async execute(args, cwd, signal) {
    const rawSession = (args.session as string) || "";
    if (!rawSession) {
      return "Error: The 'session' parameter is required.";
    }

    const includeMessages = args.include_messages !== false;
    const messageLimit = typeof args.message_limit === "number" && Number.isFinite(args.message_limit)
      ? Math.min(50, Math.max(1, Math.trunc(args.message_limit)))
      : 8;

    try {
      const result = await inspectSession(rawSession, {
        includeMessages,
        messageLimit,
        cwd,
      });
      return result.formattedReport;
    } catch (err: any) {
      return `Error inspecting session "${rawSession}": ${err?.message || String(err)}`;
    }
  },
};

/**
 * Read back a full tool output that was archived when its in-context result
 * was truncated (see stripOldToolResults / compactToolResult). The truncated
 * result carries a `/compact tool <id> [offset] to inspect original` marker;
 * pass that id here to page through the original output.
 */
export const readToolArchiveTool: Tool = {
  name: "read_tool_archive",
  description: "Read the full original output of a truncated tool result. Use the archive id shown in the truncated result marker ('/compact tool <id> [offset] to inspect original'). Pages through the archived output with offset/pageSize.",
  parameters: {
    type: "object",
    properties: {
      id: {
        type: "string",
        description: "24-char hex archive id from the truncated result marker",
      },
      offset: {
        type: "number",
        description: "Character offset into the archived output (default 0)",
      },
      pageSize: {
        type: "number",
        description: "Max characters to return (default 3000)",
      },
    },
    required: ["id"],
  },
  async execute(args, cwd, signal) {
    const id = (args.id as string) || "";
    if (!id) return "Error: The 'id' parameter is required.";
    const offset = typeof args.offset === "number" ? args.offset : 0;
    const pageSize = typeof args.pageSize === "number" ? args.pageSize : 3000;
    try {
      const { agentLocalStorage } = await import("../agent.js");
      const activeAgent = agentLocalStorage.getStore();
      const sessionPath = activeAgent?.getCurrentHistoryFilePath?.() || "";
      if (!sessionPath) return "Error: No active session history path available.";
      const { readArchivedToolOutput } = await import("../context/ToolEvidence.js");
      const page = readArchivedToolOutput(sessionPath, id, offset, pageSize);
      if (!page) return `Error: Archived tool output "${id}" not found for this session.`;
      const header = `[tool archive ${id} | ${page.name} | chars ${offset}-${offset + page.text.length} of ${page.totalChars}${page.nextOffset !== null ? ` | more available, next offset ${page.nextOffset}` : ""}]`;
      return `${header}\n${page.text}`;
    } catch (err: any) {
      return `Error reading tool archive "${id}": ${err?.message || String(err)}`;
    }
  },
};
