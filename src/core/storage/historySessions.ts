import { createRequire } from "module";
import fs from "fs";
import path from "path";
import { getGlobalConfigDir, getWorkspaceId } from "../config/paths.js";
import { logE2E } from "../utils/unifiedLogger.js";
import { checkpointWalForBackup, getHistoryDb, getHistoryDbPath, vacuumDatabase } from "./historyCore.js";

const require = createRequire(import.meta.url);

export interface SessionRecord {
  id: string;
  filePath: string;
  displayName: string;
  messageCount: number;
  lastModified: number;
  preview: string;
  workingDirectory?: string;
  activePreset?: string;
  extraData?: string;
  tags?: string;
  workspaceId?: string;
  firstChat?: string;
  lastChat?: string;
}

export interface MessageRecord {
  id?: number;
  sessionId: string;
  role: string;
  content: string;
  toolCalls?: string;
  toolResults?: string;
  reasoning?: string;
  timestamp: number;
  sequenceOrder: number;
  /** Chat turn that produced this message, when known. */
  turnId?: string;
}

export interface CompactionRecord {
  id: string;
  sessionId?: string;
  timestamp: number;
  strategy: string;
  messagesBefore: number;
  messagesAfter: number;
  tokensBefore: number;
  tokensAfter: number;
  summary?: string;
  summaryTokens?: number;
  pinnedMessages?: string;
  reason: string;
}

export function saveSessionToDb(session: SessionRecord, messages: MessageRecord[] = [], pinnedMessagesJson?: string): void {
  const db = getHistoryDb();

  db.exec("BEGIN TRANSACTION;");
  try {
    const workspaceId = session.workingDirectory ? getWorkspaceId(session.workingDirectory) : null;
    if (workspaceId && session.workingDirectory) {
      try {
        const resolvedPath = (session.workingDirectory.startsWith("ssh:") || session.workingDirectory.startsWith("ssh://") || session.workingDirectory.startsWith("chain:"))
          ? session.workingDirectory
          : path.resolve(session.workingDirectory);
        db.prepare(`
          INSERT INTO workspaces (id, path, name, is_trusted)
          VALUES (?, ?, ?, 0)
          ON CONFLICT(id) DO NOTHING
        `).run(workspaceId, resolvedPath, path.basename(resolvedPath));
      } catch {}
    }

    const upsertSessionStmt = db.prepare(`
      INSERT INTO sessions (
        id, file_path, display_name, message_count, last_modified, preview, working_directory, active_preset, extra_data, workspace_id, first_chat, last_chat, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        file_path = excluded.file_path,
        display_name = excluded.display_name,
        message_count = excluded.message_count,
        last_modified = excluded.last_modified,
        preview = excluded.preview,
        working_directory = excluded.working_directory,
        active_preset = excluded.active_preset,
        extra_data = excluded.extra_data,
        workspace_id = excluded.workspace_id,
        first_chat = excluded.first_chat,
        last_chat = excluded.last_chat,
        updated_at = excluded.updated_at
    `);

    const userMsgs = (messages || []).filter(m => m && m.role === 'user' && m.content);
    const firstUserContent = userMsgs[0]?.content || null;
    const lastUserContent = userMsgs[userMsgs.length - 1]?.content || null;

    const now = Date.now();
    upsertSessionStmt.run(
      session.id,
      session.filePath || "",
      session.displayName,
      session.messageCount,
      session.lastModified,
      session.preview,
      session.workingDirectory || null,
      session.activePreset || null,
      session.extraData || null,
      workspaceId,
      session.firstChat || firstUserContent,
      session.lastChat || lastUserContent,
      now
    );

    // Incremental append fast path: only rewrite rows when history actually changed.
    // Falls back to a full DELETE + re-INSERT on truncation/compaction or any ambiguity.
    const existingCountRow = db.prepare(
      "SELECT COUNT(*) as count FROM messages WHERE session_id = ?"
    ).get(session.id) as any;
    const existingCount = Number(existingCountRow?.count || 0);

    let appendFrom = 0;
    if (existingCount > 0 && messages.length >= existingCount) {
      const lastExisting = db.prepare(
        "SELECT role, content FROM messages WHERE session_id = ? ORDER BY sequence_order DESC, id DESC LIMIT 1"
      ).get(session.id) as any;
      const anchor = messages[existingCount - 1];
      if (lastExisting && anchor && lastExisting.role === anchor.role && lastExisting.content === anchor.content) {
        appendFrom = existingCount;
      }
    }

    if (appendFrom === 0) {
      db.prepare("DELETE FROM messages WHERE session_id = ?").run(session.id);
    }

    const insertMessageStmt = db.prepare(`
      INSERT INTO messages (
        session_id, role, content, tool_calls, tool_results, reasoning, timestamp, sequence_order, turn_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    for (let i = appendFrom; i < messages.length; i++) {
      const msg = messages[i];
      insertMessageStmt.run(
        session.id,
        msg.role,
        msg.content,
        msg.toolCalls || null,
        msg.toolResults || null,
        msg.reasoning || null,
        msg.timestamp,
        i,
        msg.turnId || null
      );
    }

    if (pinnedMessagesJson) {
      const deletePinnedStmt = db.prepare("DELETE FROM pinned_messages WHERE session_id = ?");
      deletePinnedStmt.run(session.id);

      const insertPinnedStmt = db.prepare(`
        INSERT INTO pinned_messages (session_id, message_data, created_at) VALUES (?, ?, ?)
      `);
      insertPinnedStmt.run(session.id, pinnedMessagesJson, now);
    }

    db.exec("COMMIT;");
  } catch (err) {
    try {
      db.exec("ROLLBACK;");
    } catch {}
    logE2E("SQL", `saveSessionToDb ERROR: ${session.id}`, { error: String(err) });
    throw err;
  }

  try {
    const { clearHistoryCache } = require("../config/history.js");
    clearHistoryCache();
  } catch {}
  logE2E("SQL", `saveSessionToDb: ${session.id}`, { messageCount: messages?.length || 0, workingDirectory: session.workingDirectory });
}

export function loadSessionFromDb(sessionId: string): {
  session: SessionRecord | null;
  messages: MessageRecord[];
  pinnedMessagesJson?: string;
} {
  const db = getHistoryDb();

   const getSessionStmt = db.prepare(`
    SELECT id, file_path as filePath, display_name as displayName, message_count as messageCount,
           last_modified as lastModified, preview, working_directory as workingDirectory,
           active_preset as activePreset, extra_data as extraData,
           workspace_id as workspaceId,
           COALESCE(
             NULLIF(NULLIF(first_chat, ''), 'New Chat'),
             (SELECT m.content FROM messages m WHERE m.session_id = sessions.id AND m.role = 'user' AND m.content != '' ORDER BY m.sequence_order ASC LIMIT 1)
           ) as firstChat,
           COALESCE(
             NULLIF(NULLIF(last_chat, ''), 'New Chat'),
             (SELECT m.content FROM messages m WHERE m.session_id = sessions.id AND m.role = 'user' AND m.content != '' ORDER BY m.sequence_order DESC LIMIT 1)
           ) as lastChat
    FROM sessions WHERE id = ?
  `);
  const sessionRow = getSessionStmt.get(sessionId) as SessionRecord | undefined;

  if (!sessionRow) {
    return { session: null, messages: [] };
  }

  const getMessagesStmt = db.prepare(`
    SELECT session_id as sessionId, role, content, tool_calls as toolCalls,
           tool_results as toolResults, reasoning, timestamp, sequence_order as sequenceOrder,
           turn_id as turnId
    FROM messages WHERE session_id = ? ORDER BY sequence_order ASC
  `);
  const messages = (getMessagesStmt.all(sessionId) || []) as MessageRecord[];

  const getPinnedStmt = db.prepare("SELECT message_data as messageData FROM pinned_messages WHERE session_id = ? ORDER BY id DESC LIMIT 1");
  const pinnedRow = getPinnedStmt.get(sessionId) as { messageData: string } | undefined;

  logE2E("SQL", `loadSessionFromDb: ${sessionId}`, {
    found: !!sessionRow,
    messageCount: messages.length,
    workingDirectory: sessionRow?.workingDirectory
  });

  return {
    session: sessionRow,
    messages,
    pinnedMessagesJson: pinnedRow?.messageData,
  };
}

/**
 * Workspace-only lookup used by session binding. The full loader also reads
 * every message, which is too much work on a reconnect path that only needs to
 * know which workspace a chat ID already belongs to.
 */
export function getSessionWorkingDirectoryFromDb(sessionId: string): string | null {
  const db = getHistoryDb();
  const row = db.prepare(
    "SELECT working_directory as workingDirectory FROM sessions WHERE id = ?"
  ).get(sessionId) as { workingDirectory?: string | null } | undefined;
  return row?.workingDirectory || null;
}

export function listSessionsFromDb(limit: number = 100): SessionRecord[] {
  const db = getHistoryDb();
  const stmt = db.prepare(`
    SELECT s.id, s.file_path as filePath, s.display_name as displayName, s.message_count as messageCount,
           s.last_modified as lastModified, s.preview, s.working_directory as workingDirectory,
           s.active_preset as activePreset, s.workspace_id as workspaceId,
           COALESCE(
             NULLIF(NULLIF(s.first_chat, ''), 'New Chat'),
             (SELECT m.content FROM messages m WHERE m.session_id = s.id AND m.role = 'user' AND m.content != '' ORDER BY m.sequence_order ASC LIMIT 1)
           ) as firstChat,
           COALESCE(
             NULLIF(NULLIF(s.last_chat, ''), 'New Chat'),
             (SELECT m.content FROM messages m WHERE m.session_id = s.id AND m.role = 'user' AND m.content != '' ORDER BY m.sequence_order DESC LIMIT 1)
           ) as lastChat
    FROM sessions s ORDER BY s.last_modified DESC LIMIT ?
  `);
  return (stmt.all(limit) || []) as SessionRecord[];
}

export function deleteSessionFromDb(sessionId: string): void {
  const db = getHistoryDb();
  const stmt = db.prepare("SELECT file_path as filePath FROM sessions WHERE id = ?");
  const rec = stmt.get(sessionId) as { filePath?: string } | undefined;

  db.exec("BEGIN TRANSACTION;");
  try {
    db.prepare("DELETE FROM messages WHERE session_id = ?").run(sessionId);
    db.prepare("DELETE FROM pinned_messages WHERE session_id = ?").run(sessionId);
    db.prepare("DELETE FROM checkpoints WHERE session_id = ?").run(sessionId);
    db.prepare("DELETE FROM sessions WHERE id = ?").run(sessionId);
    db.exec("COMMIT;");
  } catch (err) {
    try {
      db.exec("ROLLBACK;");
    } catch {}
    throw err;
  }

  try {
    const { clearHistoryCache } = require("../config/history.js");
    clearHistoryCache();
  } catch {}
  vacuumDatabase();

  if (rec && rec.filePath) {
    try {
      if (fs.existsSync(rec.filePath)) {
        fs.unlinkSync(rec.filePath);
      }
      const dir = path.dirname(rec.filePath);
      if (fs.existsSync(dir) && fs.readdirSync(dir).length === 0) {
        fs.rmdirSync(dir);
      }
    } catch {}
  }
}

export function purgeEmptySessionsFromDb(maxAgeMs: number = 24 * 3600 * 1000): { purgedCount: number; purgedFilePaths: string[] } {
  const db = getHistoryDb();
  const cutoffTime = Date.now() - maxAgeMs;
  const stmt = db.prepare(`
    SELECT id, file_path as filePath FROM sessions
    WHERE message_count = 0 AND last_modified <= ?
  `);
  const candidates = (stmt.all(cutoffTime) || []) as { id: string; filePath: string }[];
  const purgedFilePaths: string[] = [];

  if (candidates.length === 0) {
    return { purgedCount: 0, purgedFilePaths: [] };
  }

  db.exec("BEGIN TRANSACTION;");
  try {
    const deleteSessionStmt = db.prepare("DELETE FROM sessions WHERE id = ?");
    const deleteMessagesStmt = db.prepare("DELETE FROM messages WHERE session_id = ?");
    const deletePinnedStmt = db.prepare("DELETE FROM pinned_messages WHERE session_id = ?");
    const deleteCheckpointsStmt = db.prepare("DELETE FROM checkpoints WHERE session_id = ?");

    for (const c of candidates) {
      deleteMessagesStmt.run(c.id);
      deletePinnedStmt.run(c.id);
      deleteCheckpointsStmt.run(c.id);
      deleteSessionStmt.run(c.id);
      if (c.filePath) {
        purgedFilePaths.push(c.filePath);
      }
    }
    db.exec("COMMIT;");
  } catch (err) {
    try {
      db.exec("ROLLBACK;");
    } catch {}
    throw err;
  }

  return { purgedCount: candidates.length, purgedFilePaths };
}


export function recordCompactionToDb(record: CompactionRecord): void {
  const db = getHistoryDb();
  const stmt = db.prepare(`
    INSERT INTO compaction_events (
      id, session_id, timestamp, strategy, messages_before, messages_after,
      tokens_before, tokens_after, summary, summary_tokens, pinned_messages, reason
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      messages_before = excluded.messages_before,
      messages_after = excluded.messages_after,
      tokens_before = excluded.tokens_before,
      tokens_after = excluded.tokens_after,
      summary = excluded.summary,
      summary_tokens = excluded.summary_tokens,
      pinned_messages = excluded.pinned_messages,
      reason = excluded.reason
  `);
  stmt.run(
    record.id,
    record.sessionId || null,
    record.timestamp,
    record.strategy,
    record.messagesBefore,
    record.messagesAfter,
    record.tokensBefore,
    record.tokensAfter,
    record.summary || null,
    record.summaryTokens || null,
    record.pinnedMessages || null,
    record.reason
  );
}

export function getCompactionHistoryFromDb(limit: number = 50): CompactionRecord[] {
  const db = getHistoryDb();
  const stmt = db.prepare(`
    SELECT id, session_id as sessionId, timestamp, strategy, messages_before as messagesBefore,
           messages_after as messagesAfter, tokens_before as tokensBefore, tokens_after as tokensAfter,
           summary, summary_tokens as summaryTokens, pinned_messages as pinnedMessages, reason
    FROM compaction_events ORDER BY timestamp DESC LIMIT ?
  `);
  return (stmt.all(limit) || []) as CompactionRecord[];
}

export function clearCompactionHistoryInDb(): void {
  const db = getHistoryDb();
  db.prepare("DELETE FROM compaction_events").run();
}

export function searchMessagesInDb(query: string, limit: number = 50): Array<{
  sessionId: string;
  role: string;
  content: string;
  timestamp: number;
  displayName: string;
}> {
  const db = getHistoryDb();

  try {
    const ftsStmt = db.prepare(`
      SELECT f.session_id as sessionId, f.role, f.content, m.timestamp, s.display_name as displayName
      FROM messages_fts f
      JOIN messages m ON f.rowid = m.id
      JOIN sessions s ON f.session_id = s.id
      WHERE messages_fts MATCH ?
      ORDER BY m.timestamp DESC LIMIT ?
    `);
    const cleanQuery = query.replace(/[^a-zA-Z0-9\s]/g, " ").trim();
    if (cleanQuery.length > 0) {
      // FTS5 prefix syntax is `token*`. The previous `*token*` wrap is an
      // "unknown special query" error, so every search silently degraded to
      // the content-only LIKE fallback and display-name matches never hit.
      const ftsQuery = cleanQuery.split(/\s+/).filter(Boolean).map((t) => `${t}*`).join(" ");
      const ftsResults = ftsStmt.all(ftsQuery, limit) as Array<any>;
      if (ftsResults && ftsResults.length > 0) {
        return ftsResults;
      }
    }
  } catch {
    // Fallback to SQL LIKE search if FTS syntax error or missing virtual table
  }

  const stmt = db.prepare(`
    SELECT m.session_id as sessionId, m.role, m.content, m.timestamp, s.display_name as displayName
    FROM messages m
    JOIN sessions s ON m.session_id = s.id
    WHERE m.content LIKE ?
    ORDER BY m.timestamp DESC LIMIT ?
  `);
  const pattern = `%${query}%`;
  return (stmt.all(pattern, limit) || []) as Array<{
    sessionId: string;
    role: string;
    content: string;
    timestamp: number;
    displayName: string;
  }>;
}

export function exportSessionToJson(sessionId: string): string | null {
  const loaded = loadSessionFromDb(sessionId);
  if (!loaded.session) return null;

  let extraDataObj: any = {};
  if (loaded.session.extraData) {
    try { extraDataObj = JSON.parse(loaded.session.extraData); } catch {}
  }

  let pinnedMessagesObj: any[] = [];
  if (loaded.pinnedMessagesJson) {
    try { pinnedMessagesObj = JSON.parse(loaded.pinnedMessagesJson); } catch {}
  }

  let activePresetObj: any = undefined;
  if (loaded.session.activePreset) {
    try { activePresetObj = JSON.parse(loaded.session.activePreset); } catch {}
  }

  const exportData = {
    id: loaded.session.id,
    workingDirectory: loaded.session.workingDirectory,
    displayName: loaded.session.displayName,
    activePreset: activePresetObj,
    messages: loaded.messages.map(m => ({
      role: m.role,
      content: m.content.startsWith("[") || m.content.startsWith("{") ? (()=>{try{return JSON.parse(m.content);}catch{return m.content;}})() : m.content,
      toolCalls: m.toolCalls ? JSON.parse(m.toolCalls) : undefined,
      toolResults: m.toolResults ? JSON.parse(m.toolResults) : undefined,
      reasoning: m.reasoning,
      timestamp: m.timestamp,
    })),
    pinnedMessages: pinnedMessagesObj,
    ...extraDataObj,
  };

  return JSON.stringify(exportData, null, 2);
}

/**
 * Committed pages can live in the -wal file until a checkpoint. Copying only the
 * main .db therefore yields a backup that can lag by arbitrary transactions, so
 * flush the WAL into the main file before any raw copy.
 */

export function backupDatabase(targetPath?: string): string {
  const dbPath = getHistoryDbPath();
  if (!fs.existsSync(dbPath)) {
    throw new Error("No SQLite history database exists yet to backup.");
  }

  checkpointWalForBackup();
  const backupPath = targetPath || path.join(path.dirname(dbPath), `history_backup_${Date.now()}.db`);
  fs.copyFileSync(dbPath, backupPath);
  return backupPath;
}

export function pruneExpiredSessions(retentionDays: number = 90, dryRun: boolean = false): {
  sessions: number;
  checkpoints: number;
  messages: number;
  bytesBefore: number;
  bytesAfter: number;
} {
  const db = getHistoryDb();
  const dbPath = getHistoryDbPath();
  const bytesBefore = fs.existsSync(dbPath) ? fs.statSync(dbPath).size : 0;
  const cutoff = Date.now() - retentionDays * 24 * 60 * 60 * 1000;

  const expired = db.prepare(
    "SELECT id FROM sessions WHERE last_modified < ?"
  ).all(cutoff) as Array<{ id: string }>;
  const ids = expired.map((r) => r.id);

  let checkpoints = 0;
  let messages = 0;
  if (ids.length > 0) {
    const placeholders = ids.map(() => "?").join(",");
    const cpCount = db.prepare(`SELECT COUNT(*) c FROM checkpoints WHERE session_id IN (${placeholders})`).get(...ids) as any;
    const msgCount = db.prepare(`SELECT COUNT(*) c FROM messages WHERE session_id IN (${placeholders})`).get(...ids) as any;
    checkpoints = Number(cpCount?.c ?? 0);
    messages = Number(msgCount?.c ?? 0);

    if (!dryRun) {
      db.exec("BEGIN;");
      try {
        db.prepare(`DELETE FROM checkpoints WHERE session_id IN (${placeholders})`).run(...ids);
        db.prepare(`DELETE FROM messages WHERE session_id IN (${placeholders})`).run(...ids);
        db.prepare(`DELETE FROM sessions WHERE id IN (${placeholders})`).run(...ids);
        db.exec("COMMIT;");
      } catch (err) {
        try { db.exec("ROLLBACK;"); } catch {}
        throw err;
      }
    }
  }

  if (!dryRun && ids.length > 0) {
    vacuumDatabase();
  }

  const bytesAfter = fs.existsSync(dbPath) ? fs.statSync(dbPath).size : 0;
  logE2E("SQL", "pruneExpiredSessions", {
    retentionDays, dryRun, sessions: ids.length, checkpoints, messages, bytesBefore, bytesAfter,
  });

  return { sessions: ids.length, checkpoints, messages, bytesBefore, bytesAfter };
}

export function performRollingBackup(maxBackups: number = 2, minIntervalMs: number = 6 * 60 * 60 * 1000): string | null {
  const dbPath = getHistoryDbPath();
  if (!fs.existsSync(dbPath)) return null;

  const configDir = getGlobalConfigDir();
  const backupDir = path.join(configDir, "backups");
  if (!fs.existsSync(backupDir)) {
    fs.mkdirSync(backupDir, { recursive: true });
  }

  // Avoid churning a full DB copy on every process start. Each backup is a
  // complete copy of history.db, so an unthrottled rotation can consume
  // multiple GB. Skip when the newest backup is still fresh.
  try {
    const existing = fs.readdirSync(backupDir).filter(f => f.startsWith("history_backup_") && f.endsWith(".db"));
    if (existing.length > 0) {
      const newest = Math.max(...existing.map(f => fs.statSync(path.join(backupDir, f)).mtimeMs));
      if (Date.now() - newest < minIntervalMs) {
        return null;
      }
    }
  } catch {}

  const d = new Date();
  const pad = (n: number) => n.toString().padStart(2, "0");
  const timestamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  const backupPath = path.join(backupDir, `history_backup_${timestamp}.db`);

  try {
    checkpointWalForBackup();
    fs.copyFileSync(dbPath, backupPath);

    // Prune old backups keeping maxBackups newest
    const files = fs.readdirSync(backupDir).filter(f => f.startsWith("history_backup_") && f.endsWith(".db"));
    if (files.length > maxBackups) {
      const sorted = files.sort((a, b) => {
        const timeA = fs.statSync(path.join(backupDir, a)).mtimeMs;
        const timeB = fs.statSync(path.join(backupDir, b)).mtimeMs;
        return timeA - timeB; // oldest first
      });
      const toDelete = sorted.length - maxBackups;
      for (let i = 0; i < toDelete; i++) {
        try { fs.unlinkSync(path.join(backupDir, sorted[i])); } catch {}
      }
    }
    return backupPath;
  } catch {
    return null;
  }
}

export function getDatabaseStats(): {
  dbPath: string;
  dbSizeMb: number;
  sessionCount: number;
  messageCount: number;
  compactionCount: number;
  checkpointCount: number;
  journalMode: string;
  backupCount: number;
} {
  const dbPath = getHistoryDbPath();
  const db = getHistoryDb();

  let dbSizeMb = 0;
  try {
    if (fs.existsSync(dbPath)) {
      dbSizeMb = Number((fs.statSync(dbPath).size / (1024 * 1024)).toFixed(2));
    }
  } catch {}

  let sessionCount = 0;
  try { sessionCount = Number((db.prepare("SELECT COUNT(*) as count FROM sessions").get() as any)?.count || 0); } catch {}

  let messageCount = 0;
  try { messageCount = Number((db.prepare("SELECT COUNT(*) as count FROM messages").get() as any)?.count || 0); } catch {}

  let compactionCount = 0;
  try { compactionCount = Number((db.prepare("SELECT COUNT(*) as count FROM compaction_events").get() as any)?.count || 0); } catch {}

  let checkpointCount = 0;
  try { checkpointCount = Number((db.prepare("SELECT COUNT(*) as count FROM checkpoints").get() as any)?.count || 0); } catch {}

  let journalMode = "unknown";
  try { journalMode = String((db.prepare("PRAGMA journal_mode;").get() as any)?.journal_mode || "unknown"); } catch {}

  let backupCount = 0;
  try {
    const backupDir = path.join(getGlobalConfigDir(), "backups");
    if (fs.existsSync(backupDir)) {
      backupCount = fs.readdirSync(backupDir).filter(f => f.startsWith("history_backup_")).length;
    }
  } catch {}

  return {
    dbPath,
    dbSizeMb,
    sessionCount,
    messageCount,
    compactionCount,
    checkpointCount,
    journalMode,
    backupCount,
  };
}

export function tagSessionInDb(sessionId: string, tags: string): boolean {
  const db = getHistoryDb();
  try {
    const res = db.prepare("UPDATE sessions SET tags = ?, updated_at = ? WHERE id = ?").run(tags, Date.now(), sessionId);
    return res && res.changes > 0;
  } catch {
    return false;
  }
}

export function getSessionsByTagFromDb(tag: string): SessionRecord[] {
  const db = getHistoryDb();
  try {
    const stmt = db.prepare(`
      SELECT id, file_path as filePath, display_name as displayName, message_count as messageCount,
             last_modified as lastModified, preview, working_directory as workingDirectory,
             active_preset as activePreset, tags, workspace_id as workspaceId
      FROM sessions WHERE tags LIKE ? ORDER BY last_modified DESC
    `);
    return (stmt.all(`%${tag}%`) || []) as SessionRecord[];
  } catch {
    return [];
  }
}
