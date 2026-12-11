import fs from "fs";
import path from "path";
import { getModelConfigPath, getWorkspaceId } from "../config/paths.js";

export function initDatabaseSchema(db: any): void {
  try {
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec("PRAGMA synchronous = NORMAL;");
    db.exec("PRAGMA foreign_keys = ON;");
    db.exec("PRAGMA auto_vacuum = INCREMENTAL;");
    db.exec("PRAGMA busy_timeout = 5000;");
    db.exec("PRAGMA temp_store = MEMORY;");
    db.exec("PRAGMA cache_size = -16000;"); // 16MB cache
  } catch {}

  // FTS5 table created below with full schema (incl display_name)

  db.exec(`
    CREATE TABLE IF NOT EXISTS workspaces (
      id TEXT PRIMARY KEY,
      path TEXT NOT NULL UNIQUE,
      name TEXT,
      is_trusted INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now') * 1000),
      updated_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now') * 1000)
    );

    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      file_path TEXT NOT NULL DEFAULT '',
      display_name TEXT NOT NULL,
      message_count INTEGER NOT NULL DEFAULT 0,
      last_modified INTEGER NOT NULL,
      preview TEXT NOT NULL DEFAULT '',
      working_directory TEXT,
      active_preset TEXT,
      extra_data TEXT,
      tags TEXT,
      workspace_id TEXT,
      created_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now') * 1000),
      updated_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now') * 1000),
      FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE SET NULL
    );

    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      tool_calls TEXT,
      tool_results TEXT,
      reasoning TEXT,
      timestamp INTEGER NOT NULL,
      sequence_order INTEGER NOT NULL,
      turn_id TEXT,
      FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_messages_session_seq ON messages(session_id, sequence_order);
    CREATE INDEX IF NOT EXISTS idx_messages_session_time ON messages(session_id, timestamp DESC);
    CREATE INDEX IF NOT EXISTS idx_sessions_last_modified ON sessions(last_modified DESC);
    CREATE INDEX IF NOT EXISTS idx_sessions_workspace ON sessions(workspace_id, last_modified DESC);
    CREATE INDEX IF NOT EXISTS idx_sessions_wd ON sessions(working_directory);

    CREATE TABLE IF NOT EXISTS compaction_events (
      id TEXT PRIMARY KEY,
      session_id TEXT,
      timestamp INTEGER NOT NULL,
      strategy TEXT NOT NULL,
      messages_before INTEGER NOT NULL,
      messages_after INTEGER NOT NULL,
      tokens_before INTEGER NOT NULL,
      tokens_after INTEGER NOT NULL,
      summary TEXT,
      summary_tokens INTEGER,
      pinned_messages TEXT,
      reason TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_compaction_timestamp ON compaction_events(timestamp DESC);

    CREATE TABLE IF NOT EXISTS pinned_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      message_data TEXT NOT NULL,
      created_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now') * 1000),
      FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS checkpoints (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      session_id TEXT NOT NULL,
      session_file_path TEXT NOT NULL,
      timestamp INTEGER NOT NULL,
      messages_json TEXT NOT NULL,
      git_sha TEXT,
      created_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now') * 1000),
      FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_checkpoints_session ON checkpoints(session_id, timestamp DESC);

    CREATE TABLE IF NOT EXISTS input_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      workspace_id TEXT NOT NULL,
      command TEXT NOT NULL,
      timestamp INTEGER NOT NULL DEFAULT (strftime('%s', 'now') * 1000),
      FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_input_history_ws ON input_history(workspace_id, id ASC);

    CREATE TABLE IF NOT EXISTS model_caches (
      id TEXT PRIMARY KEY,
      context_limit INTEGER NOT NULL,
      updated_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now') * 1000)
    );

    CREATE TABLE IF NOT EXISTS file_locks_current (
      file_path TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      owner_pid INTEGER NOT NULL,
      owner_ppid INTEGER,
      acquired_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      project_path TEXT,
      line_range TEXT,
      is_intent_soft_lock INTEGER NOT NULL DEFAULT 0,
      remote_node_id TEXT,
      terminal_type TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_file_locks_session
      ON file_locks_current(session_id);
    CREATE INDEX IF NOT EXISTS idx_file_locks_expires
      ON file_locks_current(expires_at);

    CREATE TABLE IF NOT EXISTS tool_support_cache (
      model_id TEXT PRIMARY KEY,
      supported INTEGER NOT NULL,
      updated_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now') * 1000)
    );

    CREATE TABLE IF NOT EXISTS rate_limit_state (
      key TEXT PRIMARY KEY,
      tokens_remaining INTEGER NOT NULL,
      last_updated INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS pinned_knowledge (
      id TEXT PRIMARY KEY,
      content TEXT NOT NULL,
      role TEXT NOT NULL,
      agent_tag TEXT,
      tag TEXT,
      source_session_path TEXT NOT NULL,
      working_directory TEXT NOT NULL,
      pinned_at INTEGER NOT NULL,
      timestamp INTEGER NOT NULL,
      preview TEXT NOT NULL,
      tool_calls TEXT,
      tool_results TEXT,
      workspace_id TEXT,
      FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE SET NULL
    );

    CREATE INDEX IF NOT EXISTS idx_pinned_knowledge_wd ON pinned_knowledge(working_directory);
    CREATE INDEX IF NOT EXISTS idx_pinned_knowledge_tag ON pinned_knowledge(tag);

    CREATE TABLE IF NOT EXISTS file_lock_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      file_path TEXT NOT NULL,
      session_id TEXT NOT NULL,
      terminal_type TEXT,
      event_type TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      project_path TEXT,
      line_range TEXT,
      ttl_ms INTEGER,
      is_intent_soft_lock INTEGER NOT NULL DEFAULT 0,
      remote_node_id TEXT,
      locked_at INTEGER,
      released_at INTEGER,
      force_unlock INTEGER NOT NULL DEFAULT 0,
      details TEXT
    );

    CREATE TABLE IF NOT EXISTS workspace_tasks (
      workspace_id TEXT NOT NULL,
      task_id TEXT NOT NULL,
      command TEXT NOT NULL,
      pid INTEGER NOT NULL,
      log_path TEXT,
      is_detached_window INTEGER NOT NULL DEFAULT 0,
      window_label TEXT,
      auto_retry INTEGER NOT NULL DEFAULT 0,
      on_exit TEXT,
      has_exited INTEGER NOT NULL DEFAULT 0,
      exit_code INTEGER,
      completed_at INTEGER,
      is_hidden INTEGER NOT NULL DEFAULT 0,
      cwd TEXT,
      PRIMARY KEY (workspace_id, task_id),
      FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS daemon_runs (
      run_id TEXT PRIMARY KEY,
      job_id TEXT NOT NULL,
      attempt_number INTEGER NOT NULL DEFAULT 1 CHECK (attempt_number >= 1),
      workspace_path TEXT NOT NULL,
      project_id TEXT NOT NULL,
      -- Legacy rows may still carry mode 'multi' from the retired multi-agent
      -- mode; they are read back as 'single' so old run history stays loadable.
      mode TEXT NOT NULL CHECK (mode IN ('single', 'multi')),
      status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'success', 'error', 'interrupted', 'timed_out', 'cancelled')),
      execution_policy_json TEXT NOT NULL,
      pinned_skill_version TEXT,
      started_at INTEGER NOT NULL,
      completed_at INTEGER,
      duration_ms INTEGER,
      output_summary TEXT,
      error_message TEXT,
      interruption_reason TEXT,
      notification_status TEXT NOT NULL DEFAULT 'not_configured' CHECK (notification_status IN ('not_configured', 'pending', 'delivered', 'failed')),
      notification_error TEXT,
      recovery_action TEXT NOT NULL DEFAULT 'none',
      created_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now') * 1000)
    );

    CREATE INDEX IF NOT EXISTS idx_daemon_runs_job ON daemon_runs(job_id, started_at DESC);
    CREATE INDEX IF NOT EXISTS idx_daemon_runs_status ON daemon_runs(status, started_at DESC);
    CREATE INDEX IF NOT EXISTS idx_daemon_runs_project ON daemon_runs(project_id, started_at DESC);

    -- Unified memory store (r-rewrite Phase D-3): shared-memory entries and
    -- pinned knowledge as kinds in one table. Legacy sources
    -- (shared-memory.json, pinned_knowledge) are imported idempotently by
    -- memoryRepo.ensureMemoryRepoMigrated() on first use.
    CREATE TABLE IF NOT EXISTS memory_records (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL CHECK (kind IN ('shared', 'pinned')),
      key TEXT,
      content TEXT NOT NULL DEFAULT '',
      scope TEXT,
      project_path TEXT,
      team_id TEXT,
      source TEXT,
      source_session_path TEXT,
      working_directory TEXT,
      role TEXT,
      agent_tag TEXT,
      tag TEXT,
      preview TEXT,
      tool_calls TEXT,
      tool_results TEXT,
      workspace_id TEXT,
      entry_timestamp INTEGER NOT NULL DEFAULT 0,
      pinned_at INTEGER,
      seq INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now') * 1000),
      updated_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now') * 1000)
    );
    CREATE INDEX IF NOT EXISTS idx_memory_kind_seq ON memory_records(kind, seq);
    CREATE INDEX IF NOT EXISTS idx_memory_kind_ts ON memory_records(kind, entry_timestamp DESC);
  `);

  // Schema migrations for missing columns in existing databases
  try {
    const sessionCols = [
      { name: "working_directory", type: "TEXT" },
      { name: "active_preset", type: "TEXT" },
      { name: "extra_data", type: "TEXT" },
      { name: "tags", type: "TEXT" },
      { name: "workspace_id", type: "TEXT" },
      { name: "first_chat", type: "TEXT" },
      { name: "last_chat", type: "TEXT" },
    ];
    for (const col of sessionCols) {
      try {
        db.exec(`ALTER TABLE sessions ADD COLUMN ${col.name} ${col.type};`);
      } catch {}
    }
  } catch {}

  try {
    const checkpointCols = [
      { name: "git_sha", type: "TEXT" },
    ];
    for (const col of checkpointCols) {
      try {
        db.exec(`ALTER TABLE checkpoints ADD COLUMN ${col.name} ${col.type};`);
      } catch {}
    }
  } catch {}

  try {
    const pinnedCols = [
      { name: "workspace_id", type: "TEXT" },
    ];
    for (const col of pinnedCols) {
      try {
        db.exec(`ALTER TABLE pinned_knowledge ADD COLUMN ${col.name} ${col.type};`);
      } catch {}
    }
  } catch {}

  try {
    const messageCols = [
      { name: "turn_id", type: "TEXT" },
    ];
    for (const col of messageCols) {
      try {
        db.exec(`ALTER TABLE messages ADD COLUMN ${col.name} ${col.type};`);
      } catch {}
    }
  } catch {}

  try {
    const workspacesCols = [
      { name: "name", type: "TEXT" },
    ];
    for (const col of workspacesCols) {
      try {
        db.exec(`ALTER TABLE workspaces ADD COLUMN ${col.name} ${col.type};`);
      } catch {}
    }
  } catch {}

  // Schema migrations for file_lock_events table (comprehensive lock audit fields)
  try {
    const lockEventCols = [
      { name: "project_path", type: "TEXT" },
      { name: "line_range", type: "TEXT" },
      { name: "ttl_ms", type: "INTEGER" },
      { name: "is_intent_soft_lock", type: "INTEGER NOT NULL DEFAULT 0" },
      { name: "remote_node_id", type: "TEXT" },
      { name: "locked_at", type: "INTEGER" },
      { name: "released_at", type: "INTEGER" },
      { name: "force_unlock", type: "INTEGER NOT NULL DEFAULT 0" },
      { name: "details", type: "TEXT" },
    ];
    for (const col of lockEventCols) {
      try {
        db.exec(`ALTER TABLE file_lock_events ADD COLUMN ${col.name} ${col.type};`);
      } catch {}
    }
  } catch {}

  try {
    db.exec(`
      CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
        session_id UNINDEXED,
        role UNINDEXED,
        content,
        display_name
      );

      CREATE TRIGGER IF NOT EXISTS messages_ai AFTER INSERT ON messages BEGIN
        INSERT INTO messages_fts(rowid, session_id, role, content, display_name)
        SELECT new.id, new.session_id, new.role, new.content, s.display_name
        FROM sessions s WHERE s.id = new.session_id;
      END;

      CREATE TRIGGER IF NOT EXISTS messages_ad AFTER DELETE ON messages BEGIN
        DELETE FROM messages_fts WHERE rowid = old.id;
      END;

      CREATE TRIGGER IF NOT EXISTS messages_au AFTER UPDATE ON messages BEGIN
        DELETE FROM messages_fts WHERE rowid = old.id;
        INSERT INTO messages_fts(rowid, session_id, role, content, display_name)
        SELECT new.id, new.session_id, new.role, new.content, s.display_name
        FROM sessions s WHERE s.id = new.session_id;
      END;

      CREATE TRIGGER IF NOT EXISTS sessions_display_name_au AFTER UPDATE OF display_name ON sessions BEGIN
        DELETE FROM messages_fts WHERE session_id = new.id;
        INSERT INTO messages_fts(rowid, session_id, role, content, display_name)
        SELECT m.id, m.session_id, m.role, m.content, new.display_name
        FROM messages m WHERE m.session_id = new.id;
      END;
    `);
  } catch {
    // FTS5 might not be enabled in all environments; fallback gracefully
  }

  // Backfill FTS rows for databases created before FTS5 existed (or written
  // while triggers were absent). Without this, search silently degrades to
  // content-only LIKE and misses display-name matches (audit C-07).
  try {
    const ftsCount = Number((db.prepare("SELECT COUNT(*) AS c FROM messages_fts").get() as any)?.c || 0);
    const msgCount = Number((db.prepare("SELECT COUNT(*) AS c FROM messages").get() as any)?.c || 0);
    if (msgCount > 0 && ftsCount < msgCount) {
      db.exec(`
        INSERT INTO messages_fts(rowid, session_id, role, content, display_name)
        SELECT m.id, m.session_id, m.role, m.content, s.display_name
        FROM messages m JOIN sessions s ON s.id = m.session_id
        WHERE m.id NOT IN (SELECT rowid FROM messages_fts);
      `);
    }
  } catch {}

  // Run legacy migration to import existing trusted directories
  migrateLegacyTrustedDirs(db);
}

export function migrateLegacyTrustedDirs(db: any): void {
  try {
    const configPath = getModelConfigPath();
    if (!fs.existsSync(configPath)) return;
    const content = fs.readFileSync(configPath, "utf-8");
    const parsed = JSON.parse(content);
    if (parsed && Array.isArray(parsed.trustedDirectories)) {
      for (const dir of parsed.trustedDirectories) {
        if (typeof dir === "string" && dir.trim()) {
          const resolved = path.resolve(dir);
          const id = getWorkspaceId(resolved);
          try {
            db.prepare(`
              INSERT INTO workspaces (id, path, name, is_trusted, created_at, updated_at)
              VALUES (?, ?, ?, 1, ?, ?)
              ON CONFLICT(id) DO NOTHING
            `).run(id, resolved, path.basename(resolved), Date.now(), Date.now());
          } catch {}
        }
      }
      // Remove trustedDirectories from configuration once migrated to SQLite
      try {
        import("../config/jsonConfig.js").then(({ mutateModelConfig }) => {
          mutateModelConfig((cfg: any) => {
            delete cfg.trustedDirectories;
          });
        }).catch(() => {});
      } catch {}
    }
  } catch {}
}
