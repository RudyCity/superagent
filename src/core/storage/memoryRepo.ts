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
 *  - `memory`: MCP memory snippets (`superagent_memory_save` / `superagent_memory_search`).
 *
 * Legacy `shared-memory.json` rows are imported idempotently on first use
 * (ensureMemoryRepoMigrated) and renamed to `.migrated`. Writes go to this table only.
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

// ─── Memory snippets (MCP superagent_memory_save / search) ──────────────────

export interface MemorySnippet {
  id: string;
  content: string;
  preview: string;
  tag: string;
  timestamp: number;
  workingDirectory?: string;
}

export function saveMemorySnippet(entry: MemorySnippet): void {
  ensureMemoryRepoMigrated();
  const db = getHistoryDb();
  const workspaceId = entry.workingDirectory ? getWorkspaceId(entry.workingDirectory) : null;
  db.prepare(`
    INSERT INTO memory_snippets (
      id, content, preview, tag, working_directory, workspace_id, entry_timestamp, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      content = excluded.content,
      preview = excluded.preview,
      tag = excluded.tag,
      working_directory = excluded.working_directory,
      workspace_id = excluded.workspace_id,
      entry_timestamp = excluded.entry_timestamp,
      updated_at = excluded.updated_at
  `).run(
    entry.id,
    entry.content,
    entry.preview,
    entry.tag || "general",
    entry.workingDirectory || null,
    workspaceId,
    entry.timestamp,
    Date.now(),
  );
}

export function listMemorySnippets(): MemorySnippet[] {
  try {
    ensureMemoryRepoMigrated();
    const rows = getHistoryDb().prepare(
      "SELECT id, content, tag, preview, working_directory, entry_timestamp FROM memory_snippets ORDER BY entry_timestamp DESC, rowid DESC",
    ).all() || [];
    return rows.map((row: any) => ({
      id: row.id,
      content: row.content,
      preview: row.preview || "",
      tag: row.tag || "general",
      timestamp: Number(row.entry_timestamp || 0),
      workingDirectory: row.working_directory || undefined,
    }));
  } catch {
    return [];
  }
}
