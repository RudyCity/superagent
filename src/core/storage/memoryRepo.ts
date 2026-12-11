import fs from "fs";
import path from "path";
import { getHistoryDb } from "./historyCore.js";
import { getRootConfigDir, getWorkspaceId } from "../config/paths.js";
import { getNormalizedProjectPath } from "../tools/helpers.js";
import type { SharedMemoryEntry } from "../tools/sharedMemoryTools.js";

/**
 * MemoryRepo — unified memory store (r-rewrite Phase D-3).
 *
 * One table (`memory_records` in history.db) with two kinds:
 *  - `shared`: former shared-memory.json entries (key/value/scope/project/
 *    team/source/timestamp), same-key upsert by deterministic record id,
 *    same 7-day TTL + 30-entry prune as the JSON store had.
 *  - `pinned`: former pinned_knowledge rows (full KnowledgeEntry shape).
 *
 * Legacy sources are imported idempotently on first use
 * (ensureMemoryRepoMigrated): `shared-memory.json` rows are copied in and
 * the file renamed to `.migrated`; `pinned_knowledge` rows are copied when
 * the repo has no pinned kind yet. The legacy stores are left intact as
 * the rollback path. There is NO shadow-sync to RMemory anymore: writes
 * go to this table only (the former best-effort dual-writes could diverge
 * silently; RMemory conversation sync is a separate ingestion path).
 */

const SHARED_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const SHARED_MAX_ENTRIES = 30;

type Db = any;

function effectiveScope(entry: Pick<SharedMemoryEntry, "scope">): "global" | "project" | "team" {
  return entry.scope === "global" ? "global" : entry.scope === "team" ? "team" : "project";
}

/** Deterministic identity of one logical shared-memory entry. */
export function sharedRecordId(
  entry: Pick<SharedMemoryEntry, "key" | "scope" | "projectPath" | "teamId">,
): string {
  const scope = effectiveScope(entry);
  let scopeKey = "";
  if (scope === "team") {
    scopeKey = entry.teamId || "";
  } else if (scope === "project") {
    try {
      scopeKey = entry.projectPath ? getNormalizedProjectPath(entry.projectPath) : "";
    } catch {
      scopeKey = entry.projectPath || "";
    }
  }
  return `shared:${scope}:${scopeKey}:${String(entry.key || "").toLowerCase()}`;
}

function nextSeq(db: Db, kind: string): number {
  const row = db.prepare("SELECT COALESCE(MAX(seq), 0) AS m FROM memory_records WHERE kind = ?").get(kind) as any;
  return Number(row?.m || 0) + 1;
}

function insertSharedRow(db: Db, entry: SharedMemoryEntry, ignoreExisting: boolean): void {
  const id = sharedRecordId(entry);
  const scope = effectiveScope(entry);
  const existing = db.prepare("SELECT seq FROM memory_records WHERE id = ?").get(id) as any;
  if (existing && ignoreExisting) return;
  const seq = existing ? Number(existing.seq || 0) : nextSeq(db, "shared");
  db.prepare(`
    INSERT INTO memory_records (
      id, kind, key, content, scope, project_path, team_id, source,
      entry_timestamp, seq, updated_at
    ) VALUES (?, 'shared', ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      key = excluded.key,
      content = excluded.content,
      scope = excluded.scope,
      project_path = excluded.project_path,
      team_id = excluded.team_id,
      source = excluded.source,
      entry_timestamp = excluded.entry_timestamp,
      updated_at = excluded.updated_at
  `).run(
    id,
    entry.key,
    entry.value,
    scope,
    scope === "project" ? (entry.projectPath ?? null) : null,
    scope === "team" ? (entry.teamId ?? null) : null,
    entry.source,
    entry.timestamp,
    seq,
    Date.now(),
  );
}

function pruneShared(db: Db): void {
  const now = Date.now();
  db.prepare("DELETE FROM memory_records WHERE kind = 'shared' AND entry_timestamp < ?").run(now - SHARED_TTL_MS);
  const countRow = db.prepare("SELECT COUNT(*) AS c FROM memory_records WHERE kind = 'shared'").get() as any;
  const count = Number(countRow?.c || 0);
  if (count > SHARED_MAX_ENTRIES) {
    db.prepare(`
      DELETE FROM memory_records WHERE id IN (
        SELECT id FROM memory_records WHERE kind = 'shared' ORDER BY seq ASC LIMIT ?
      )
    `).run(count - SHARED_MAX_ENTRIES);
  }
}

/**
 * Idempotent legacy import. Safe to call on every repo operation: cheap
 * COUNT checks when already migrated, file import only while the legacy
 * JSON file is still present.
 */
export function ensureMemoryRepoMigrated(): void {
  try {
    const db = getHistoryDb();
    const pinnedCount = Number(
      (db.prepare("SELECT COUNT(*) AS c FROM memory_records WHERE kind = 'pinned'").get() as any)?.c || 0,
    );
    if (pinnedCount === 0) {
      db.exec(`
        INSERT OR IGNORE INTO memory_records (
          id, kind, content, source_session_path, working_directory, role,
          agent_tag, tag, preview, tool_calls, tool_results, workspace_id,
          entry_timestamp, pinned_at, seq
        )
        SELECT id, 'pinned', content, source_session_path, working_directory, role,
          agent_tag, tag, preview, tool_calls, tool_results, workspace_id,
          timestamp, pinned_at, 0
        FROM pinned_knowledge;
      `);
    }

    const sharedPath = path.join(getRootConfigDir(), "shared-memory.json");
    if (fs.existsSync(sharedPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(sharedPath, "utf-8"));
        if (Array.isArray(parsed)) {
          db.exec("BEGIN IMMEDIATE;");
          try {
            for (const entry of parsed as SharedMemoryEntry[]) {
              if (entry && typeof entry.key === "string") insertSharedRow(db, entry, true);
            }
            db.exec("COMMIT;");
          } catch {
            try { db.exec("ROLLBACK;"); } catch {}
          }
        }
        fs.renameSync(sharedPath, sharedPath + ".migrated");
      } catch {}
    }
  } catch {}
}

export function listSharedEntries(): SharedMemoryEntry[] {
  ensureMemoryRepoMigrated();
  const db = getHistoryDb();
  const rows = db.prepare(
    "SELECT key, content, scope, project_path, team_id, source, entry_timestamp FROM memory_records WHERE kind = 'shared' ORDER BY seq ASC",
  ).all() || [];
  return rows.map((row: any) => {
    const entry: SharedMemoryEntry = {
      key: row.key,
      value: row.content,
      source: row.source,
      timestamp: Number(row.entry_timestamp || 0),
      scope: row.scope === "global" || row.scope === "team" ? row.scope : "project",
    };
    if (row.project_path) entry.projectPath = row.project_path;
    if (row.team_id) entry.teamId = row.team_id;
    return entry;
  });
}

/**
 * Upsert one shared entry (same logical key/scope/binding overwrites, as
 * the JSON store did) and apply the 7-day TTL + 30-entry prune. Throws on
 * DB failure so callers can surface the error (former file-write errors
 * were returned as tool errors too).
 */
export function saveSharedEntry(entry: SharedMemoryEntry): void {
  ensureMemoryRepoMigrated();
  const db = getHistoryDb();
  db.exec("BEGIN IMMEDIATE;");
  try {
    insertSharedRow(db, entry, false);
    pruneShared(db);
    db.exec("COMMIT;");
  } catch (err) {
    try { db.exec("ROLLBACK;"); } catch {}
    throw err;
  }
}

// ─── Pinned kind ─────────────────────────────────────────────────────────────

export function savePinnedKnowledgeRecord(entry: any): void {
  try {
    ensureMemoryRepoMigrated();
    const db = getHistoryDb();
    const workspaceId = entry.workingDirectory ? getWorkspaceId(entry.workingDirectory) : null;
    if (workspaceId && entry.workingDirectory) {
      try {
        const resolvedPath = (entry.workingDirectory.startsWith("ssh:") || entry.workingDirectory.startsWith("ssh://") || entry.workingDirectory.startsWith("chain:"))
          ? entry.workingDirectory
          : path.resolve(entry.workingDirectory);
        db.prepare(`
          INSERT INTO workspaces (id, path, name, is_trusted)
          VALUES (?, ?, ?, 0)
          ON CONFLICT(id) DO NOTHING
        `).run(workspaceId, resolvedPath, path.basename(resolvedPath));
      } catch {}
    }

    const existing = db.prepare("SELECT seq FROM memory_records WHERE id = ?").get(entry.id) as any;
    const seq = existing ? Number(existing.seq || 0) : nextSeq(db, "pinned");
    db.prepare(`
      INSERT INTO memory_records (
        id, kind, content, role, agent_tag, tag, source_session_path, working_directory,
        pinned_at, entry_timestamp, preview, tool_calls, tool_results, workspace_id, seq, updated_at
      ) VALUES (?, 'pinned', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        content = excluded.content,
        role = excluded.role,
        agent_tag = excluded.agent_tag,
        tag = excluded.tag,
        source_session_path = excluded.source_session_path,
        working_directory = excluded.working_directory,
        pinned_at = excluded.pinned_at,
        entry_timestamp = excluded.entry_timestamp,
        preview = excluded.preview,
        tool_calls = excluded.tool_calls,
        tool_results = excluded.tool_results,
        workspace_id = excluded.workspace_id,
        updated_at = excluded.updated_at
    `).run(
      entry.id,
      entry.content,
      entry.role,
      entry.agentTag ? JSON.stringify(entry.agentTag) : null,
      entry.tag || null,
      entry.sourceSessionPath,
      entry.workingDirectory,
      entry.pinnedAt,
      entry.timestamp,
      entry.preview,
      entry.toolCalls ? JSON.stringify(entry.toolCalls) : null,
      entry.toolResults ? JSON.stringify(entry.toolResults) : null,
      workspaceId,
      seq,
      Date.now(),
    );
  } catch {}
}

export function deletePinnedKnowledgeRecord(id: string): void {
  try {
    ensureMemoryRepoMigrated();
    getHistoryDb().prepare("DELETE FROM memory_records WHERE kind = 'pinned' AND id = ?").run(id);
  } catch {}
}

export function deletePinnedKnowledgeByPinRecord(sourceSessionPath: string, contentPreview: string): void {
  try {
    ensureMemoryRepoMigrated();
    const preview = contentPreview.substring(0, 200);
    getHistoryDb().prepare("DELETE FROM memory_records WHERE kind = 'pinned' AND source_session_path = ? AND preview = ?").run(sourceSessionPath, preview);
  } catch {}
}

export function updatePinnedKnowledgeTagRecord(sourceSessionPath: string, contentPreview: string, tag: string): void {
  try {
    ensureMemoryRepoMigrated();
    const preview = contentPreview.substring(0, 200);
    getHistoryDb().prepare("UPDATE memory_records SET tag = ?, updated_at = ? WHERE kind = 'pinned' AND source_session_path = ? AND preview = ?").run(tag || null, Date.now(), sourceSessionPath, preview);
  } catch {}
}

export function deletePinnedKnowledgeBySessionRecord(sourceSessionPath: string): number {
  try {
    ensureMemoryRepoMigrated();
    const info = getHistoryDb().prepare("DELETE FROM memory_records WHERE kind = 'pinned' AND source_session_path = ?").run(sourceSessionPath);
    return info.changes || 0;
  } catch {
    return 0;
  }
}

export function getAllPinnedKnowledgeRecords(): any[] {
  try {
    ensureMemoryRepoMigrated();
    const rows = getHistoryDb().prepare("SELECT * FROM memory_records WHERE kind = 'pinned' ORDER BY seq ASC").all() || [];
    return rows.map((row: any) => ({
      id: row.id,
      content: row.content,
      role: row.role,
      agentTag: row.agent_tag ? JSON.parse(row.agent_tag) : undefined,
      tag: row.tag || undefined,
      sourceSessionPath: row.source_session_path,
      workingDirectory: row.working_directory,
      pinnedAt: row.pinned_at,
      timestamp: row.entry_timestamp,
      preview: row.preview,
      toolCalls: row.tool_calls ? JSON.parse(row.tool_calls) : undefined,
      toolResults: row.tool_results ? JSON.parse(row.tool_results) : undefined,
      workspaceId: row.workspace_id || undefined,
    }));
  } catch {
    return [];
  }
}

export function countPinnedEntries(): number {
  try {
    ensureMemoryRepoMigrated();
    const row = getHistoryDb().prepare("SELECT COUNT(*) AS c FROM memory_records WHERE kind = 'pinned'").get() as any;
    return Number(row?.c || 0);
  } catch {
    return 0;
  }
}

export function listOldestPinnedEntryIds(limit: number): string[] {
  try {
    ensureMemoryRepoMigrated();
    const rows = getHistoryDb().prepare(
      "SELECT id FROM memory_records WHERE kind = 'pinned' ORDER BY pinned_at ASC LIMIT ?",
    ).all(limit) || [];
    return rows.map((r: any) => String(r.id));
  } catch {
    return [];
  }
}
