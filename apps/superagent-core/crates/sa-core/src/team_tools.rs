// Team coordination family: teams.db store, goals/tasks/messages and
// the team_* executors (TS slice 57 port).
use std::path::Path;

use rusqlite::Connection;
use serde_json::Value;

use crate::host::{
    current_config, glob_match, load_model_config_json, now_ms_i64, rand_hex, resolve_path,
    session_team_binding, slash_norm_path, TurnRequest, TEAM_SCHEMA,
};

#[derive(Clone)]
struct TeamGoal {
    objective: String,
    acceptance: Vec<String>,
    non_goals: Vec<String>,
    constraints: Vec<String>,
    revision: i64,
    updated_at: i64,
    updated_by: String,
}

#[derive(Clone)]
#[allow(dead_code)]
struct TeamMember {
    agent_id: String,
    type_name: String,
    role: String,
    status: String,
    current_task_id: Option<String>,
    last_seen_seq: i64,
    joined_at: i64,
}

#[derive(Clone)]
#[allow(dead_code)]
struct TeamTask {
    id: String,
    team_id: String,
    title: String,
    description: String,
    status: String,
    assignee: Option<String>,
    claimed_at: Option<i64>,
    lease_expires_at: Option<i64>,
    depends_on: Vec<String>,
    file_scope: Vec<String>,
    acceptance: Vec<String>,
    evidence: Vec<String>,
    blockers: Vec<String>,
    attempts: i64,
    max_attempts: i64,
    last_error: Option<String>,
    verified_by: Option<String>,
    verified_at: Option<i64>,
    revision: i64,
    created_at: i64,
    updated_at: i64,
}

#[derive(Clone)]
#[allow(dead_code)]
pub(crate) struct TeamState {
    id: String,
    workspace: Option<String>,
    session_id: Option<String>,
    goal: TeamGoal,
    status: String,
    created_by: String,
    created_at: i64,
    updated_at: i64,
    members: Vec<TeamMember>,
    tasks: Vec<TeamTask>,
}

#[allow(dead_code)]
struct TeamSummary {
    id: String,
    objective: String,
    status: String,
    created_at: i64,
    updated_at: i64,
    members: i64,
    tasks_total: i64,
    tasks_done: i64,
}

#[derive(Clone)]
#[allow(dead_code)]
struct TeamEvent {
    seq: i64,
    team_id: String,
    at: i64,
    iso: String,
    kind: String,
    agent_id: String,
    payload: Value,
}

const TEAM_TASK_COLS: &str = "id, team_id, title, description, status, assignee, claimed_at, lease_expires_at, depends_on, file_scope, acceptance, evidence, blockers, revision, attempts, max_attempts, last_error, verified_by, verified_at, created_at, updated_at";
const TEAM_MEMBER_COLS: &str = "agent_id, type_name, role, status, current_task_id, last_seen_seq, joined_at";
const TEAM_EVENT_COLS: &str = "seq, team_id, at, kind, agent_id, payload, strftime('%Y-%m-%dT%H:%M:%fZ', at / 1000.0, 'unixepoch')";

fn team_ensure_column(conn: &Connection, table: &str, column: &str, ddl: &str) {
    let sql = format!("PRAGMA table_info({table})");
    let found = conn
        .prepare(&sql)
        .and_then(|mut stmt| {
            let rows = stmt.query_map([], |row| row.get::<_, String>(1))?;
            let mut names: Vec<String> = Vec::new();
            for r in rows {
                if let Ok(n) = r {
                    names.push(n);
                }
            }
            Ok(names.iter().any(|n| n == column))
        })
        .unwrap_or(false);
    if !found {
        let _ = conn.execute_batch(&format!("ALTER TABLE {table} ADD COLUMN {ddl};"));
    }
}

fn team_table_sql(conn: &Connection, table: &str) -> String {
    conn.query_row(
        "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?1",
        rusqlite::params![table],
        |row| row.get::<_, Option<String>>(0),
    )
    .ok()
    .flatten()
    .unwrap_or_default()
}

/// Rebuild `teams` when its CHECK constraint predates the `paused` status.
///
/// SQLite cannot alter a CHECK in place, so the table is recreated with the
/// current columns — `workspace`/`session_id`/`last_lead_seen_at` are added by
/// `team_ensure_column` before this runs — and every row is copied. Idempotent:
/// once the stored SQL mentions 'paused' this is a no-op. Port of the TS
/// `migrateTeamsStatusCheck` forward migration.
fn team_migrate_status_check(conn: &Connection) -> Result<(), String> {
    let stored = team_table_sql(conn, "teams");
    if stored.is_empty() || stored.contains("'paused'") {
        return Ok(());
    }
    conn.execute_batch("PRAGMA foreign_keys=OFF;")
        .map_err(|e| e.to_string())?;
    let rebuilt = (|| -> Result<(), String> {
        conn.execute_batch("BEGIN IMMEDIATE;")
            .map_err(|e| e.to_string())?;
        // Re-check under the write lock: a concurrent opener may have rebuilt it.
        let current = team_table_sql(conn, "teams");
        if !current.is_empty() && current.contains("'paused'") {
            return conn.execute_batch("COMMIT;").map_err(|e| e.to_string());
        }
        conn.execute_batch(
            "DROP TABLE IF EXISTS teams_new;
             CREATE TABLE teams_new (
  id         TEXT PRIMARY KEY,
  goal_json  TEXT NOT NULL,
  revision   INTEGER NOT NULL DEFAULT 1,
  status     TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','paused','closed')),
  created_by TEXT NOT NULL,
  workspace  TEXT,
  session_id TEXT,
  last_lead_seen_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
             INSERT INTO teams_new (id, goal_json, revision, status, created_by, workspace, session_id, last_lead_seen_at, created_at, updated_at)
               SELECT id, goal_json, revision, status, created_by, workspace, session_id, last_lead_seen_at, created_at, updated_at FROM teams;
             DROP TABLE teams;
             ALTER TABLE teams_new RENAME TO teams;
             COMMIT;",
        )
        .map_err(|e| e.to_string())
    })();
    if rebuilt.is_err() {
        let _ = conn.execute_batch("ROLLBACK;");
    }
    let _ = conn.execute_batch("PRAGMA foreign_keys=ON;");
    rebuilt?;
    let _ = conn.execute_batch(
        "CREATE INDEX IF NOT EXISTS idx_teams_workspace ON teams(workspace COLLATE NOCASE);",
    );
    Ok(())
}

fn team_schema_ready_set() -> &'static std::sync::Mutex<std::collections::HashSet<String>> {
    static SET: std::sync::OnceLock<std::sync::Mutex<std::collections::HashSet<String>>> =
        std::sync::OnceLock::new();
    SET.get_or_init(|| std::sync::Mutex::new(std::collections::HashSet::new()))
}

pub(crate) fn open_team_db() -> Result<Connection, String> {
    let path = Path::new(&current_config().config_dir).join("teams.db");
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let conn = Connection::open(&path).map_err(|e| e.to_string())?;
    conn.execute_batch(
        "PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;",
    )
    .map_err(|e| e.to_string())?;
    let key = path.to_string_lossy().into_owned();
    let cached = team_schema_ready_set()
        .lock()
        .unwrap()
        .contains(&key);
    if cached && conn.execute("SELECT 1 FROM teams LIMIT 0", []).is_ok() {
        return Ok(conn);
    }
    conn.execute_batch(TEAM_SCHEMA).map_err(|e| e.to_string())?;
    team_ensure_column(&conn, "teams", "workspace", "workspace TEXT");
    team_ensure_column(&conn, "teams", "last_lead_seen_at", "last_lead_seen_at INTEGER");
    team_ensure_column(&conn, "teams", "session_id", "session_id TEXT");
    team_ensure_column(&conn, "team_tasks", "attempts", "attempts INTEGER NOT NULL DEFAULT 0");
    team_ensure_column(&conn, "team_tasks", "max_attempts", "max_attempts INTEGER NOT NULL DEFAULT 3");
    team_ensure_column(&conn, "team_tasks", "last_error", "last_error TEXT");
    team_ensure_column(&conn, "team_tasks", "verified_by", "verified_by TEXT");
    team_ensure_column(&conn, "team_tasks", "verified_at", "verified_at INTEGER");
    team_migrate_status_check(&conn)?;
    let _ = conn.execute_batch(
        "CREATE INDEX IF NOT EXISTS idx_teams_workspace ON teams(workspace COLLATE NOCASE);",
    );
    team_schema_ready_set().lock().unwrap().insert(key);
    Ok(conn)
}

fn team_parse_str_array(raw: &str) -> Vec<String> {
    if raw.trim().is_empty() {
        return Vec::new();
    }
    match serde_json::from_str::<Value>(raw) {
        Ok(Value::Array(items)) => items
            .into_iter()
            .filter_map(|v| v.as_str().map(|s| s.to_string()))
            .collect(),
        _ => Vec::new(),
    }
}

fn team_normalize_workspace(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let resolved = resolve_path(trimmed);
    let root_len = if resolved.len() >= 2 && resolved.as_bytes()[1] == b':' {
        2
    } else if resolved.starts_with('/') {
        1
    } else {
        0
    };
    let mut out = resolved;
    while out.len() > root_len && out.ends_with('/') {
        out.pop();
    }
    #[cfg(windows)]
    {
        Some(out.replace('/', "\\"))
    }
    #[cfg(not(windows))]
    {
        Some(out)
    }
}

fn team_stored_workspace(raw: Option<&str>) -> Option<String> {
    match raw {
        Some(s) if !s.trim().is_empty() => Some(s.trim().to_string()),
        _ => None,
    }
}

fn team_ws_match(stored: &str, query_norm: &str) -> bool {
    let a = slash_norm_path(stored);
    let b = slash_norm_path(query_norm);
    if cfg!(windows) {
        a.eq_ignore_ascii_case(&b)
    } else {
        a == b
    }
}

fn team_goal_from_json(raw: &str, now: i64, by: &str) -> TeamGoal {
    let fallback = TeamGoal {
        objective: String::new(),
        acceptance: Vec::new(),
        non_goals: Vec::new(),
        constraints: Vec::new(),
        revision: 1,
        updated_at: now,
        updated_by: by.to_string(),
    };
    if raw.trim().is_empty() {
        return fallback;
    }
    let Ok(v) = serde_json::from_str::<Value>(raw) else {
        return fallback;
    };
    let arr = |key: &str, cur: &[String]| -> Vec<String> {
        match v.get(key) {
            Some(Value::Array(items)) => items
                .iter()
                .filter_map(|x| x.as_str().map(|s| s.to_string()))
                .collect(),
            _ => cur.to_vec(),
        }
    };
    TeamGoal {
        objective: v
            .get("objective")
            .and_then(|x| x.as_str())
            .unwrap_or("")
            .to_string(),
        acceptance: arr("acceptance", &[]),
        non_goals: arr("nonGoals", &[]),
        constraints: arr("constraints", &[]),
        revision: v.get("revision").and_then(|x| x.as_i64()).unwrap_or(1),
        updated_at: v
            .get("updatedAt")
            .and_then(|x| x.as_i64())
            .unwrap_or(now),
        updated_by: v
            .get("updatedBy")
            .and_then(|x| x.as_str())
            .unwrap_or(by)
            .to_string(),
    }
}

fn team_task_from_row(row: &rusqlite::Row) -> rusqlite::Result<TeamTask> {
    Ok(TeamTask {
        id: row.get::<_, String>(0)?,
        team_id: row.get::<_, String>(1)?,
        title: row.get::<_, String>(2)?,
        description: row.get::<_, String>(3).unwrap_or_default(),
        status: row.get::<_, String>(4)?,
        assignee: row.get::<_, Option<String>>(5).ok().flatten(),
        claimed_at: row.get::<_, Option<i64>>(6).ok().flatten(),
        lease_expires_at: row.get::<_, Option<i64>>(7).ok().flatten(),
        depends_on: team_parse_str_array(&row.get::<_, String>(8).unwrap_or_default()),
        file_scope: team_parse_str_array(&row.get::<_, String>(9).unwrap_or_default()),
        acceptance: team_parse_str_array(&row.get::<_, String>(10).unwrap_or_default()),
        evidence: team_parse_str_array(&row.get::<_, String>(11).unwrap_or_default()),
        blockers: team_parse_str_array(&row.get::<_, String>(12).unwrap_or_default()),
        revision: row.get::<_, i64>(13).unwrap_or(1),
        attempts: row.get::<_, i64>(14).unwrap_or(0),
        max_attempts: row.get::<_, i64>(15).unwrap_or(3),
        last_error: row.get::<_, Option<String>>(16).ok().flatten(),
        verified_by: row.get::<_, Option<String>>(17).ok().flatten(),
        verified_at: row.get::<_, Option<i64>>(18).ok().flatten(),
        created_at: row.get::<_, i64>(19).unwrap_or(0),
        updated_at: row.get::<_, i64>(20).unwrap_or(0),
    })
}

fn team_member_from_row(row: &rusqlite::Row) -> rusqlite::Result<TeamMember> {
    Ok(TeamMember {
        agent_id: row.get::<_, String>(0)?,
        type_name: row.get::<_, String>(1).unwrap_or_default(),
        role: row.get::<_, String>(2).unwrap_or_default(),
        status: row.get::<_, String>(3).unwrap_or_default(),
        current_task_id: row.get::<_, Option<String>>(4).ok().flatten(),
        last_seen_seq: row.get::<_, i64>(5).unwrap_or(0),
        joined_at: row.get::<_, i64>(6).unwrap_or(0),
    })
}

fn team_event_from_row(row: &rusqlite::Row) -> rusqlite::Result<TeamEvent> {
    let payload_raw = row.get::<_, String>(5).unwrap_or_default();
    let payload = serde_json::from_str::<Value>(&payload_raw)
        .ok()
        .filter(|v| v.is_object())
        .unwrap_or_else(|| serde_json::json!({}));
    Ok(TeamEvent {
        seq: row.get::<_, i64>(0).unwrap_or(0),
        team_id: row.get::<_, String>(1).unwrap_or_default(),
        at: row.get::<_, i64>(2).unwrap_or(0),
        kind: row.get::<_, String>(3).unwrap_or_default(),
        agent_id: row.get::<_, String>(4).unwrap_or_default(),
        payload,
        iso: row.get::<_, Option<String>>(6).ok().flatten().unwrap_or_default(),
    })
}

fn team_append_event(
    conn: &Connection,
    team_id: &str,
    kind: &str,
    agent_id: &str,
    payload: &Value,
    now: i64,
) {
    let _ = conn.execute(
        "INSERT INTO team_events (team_id, at, kind, agent_id, payload) VALUES (?1, ?2, ?3, ?4, ?5)",
        rusqlite::params![team_id, now, kind, agent_id, payload.to_string()],
    );
    let cutoff: Option<i64> = conn
        .query_row(
            "SELECT seq FROM team_events WHERE team_id = ?1 ORDER BY seq DESC LIMIT 1 OFFSET 2000",
            rusqlite::params![team_id],
            |r| r.get::<_, i64>(0),
        )
        .ok();
    if let Some(seq) = cutoff {
        let _ = conn.execute(
            "DELETE FROM team_events WHERE team_id = ?1 AND seq <= ?2",
            rusqlite::params![team_id, seq],
        );
    }
}

fn team_get_task(conn: &Connection, team_id: &str, task_id: &str) -> Option<TeamTask> {
    conn.query_row(
        &format!("SELECT {TEAM_TASK_COLS} FROM team_tasks WHERE team_id = ?1 AND id = ?2"),
        rusqlite::params![team_id, task_id],
        team_task_from_row,
    )
    .ok()
}

fn team_load_state(conn: &Connection, team_id: &str) -> Option<TeamState> {
    let row = conn
        .query_row(
            "SELECT id, workspace, session_id, goal_json, status, created_by, created_at, updated_at FROM teams WHERE id = ?1",
            rusqlite::params![team_id],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, Option<String>>(1).ok().flatten(),
                    r.get::<_, Option<String>>(2).ok().flatten(),
                    r.get::<_, String>(3).unwrap_or_default(),
                    r.get::<_, String>(4).unwrap_or_default(),
                    r.get::<_, String>(5).unwrap_or_default(),
                    r.get::<_, i64>(6).unwrap_or(0),
                    r.get::<_, i64>(7).unwrap_or(0),
                ))
            },
        )
        .ok()?;
    let (id, workspace, session_id, goal_json, status, created_by, created_at, updated_at) = row;
    let goal = team_goal_from_json(&goal_json, created_at, &created_by);
    let mut members: Vec<TeamMember> = Vec::new();
    if let Ok(mut stmt) = conn.prepare(&format!(
        "SELECT {TEAM_MEMBER_COLS} FROM team_members WHERE team_id = ?1 ORDER BY joined_at ASC"
    )) {
        if let Ok(mut rows) = stmt.query(rusqlite::params![team_id]) {
            while let Ok(Some(r)) = rows.next() {
                if let Ok(m) = team_member_from_row(r) {
                    members.push(m);
                }
            }
        }
    }
    let mut tasks: Vec<TeamTask> = Vec::new();
    if let Ok(mut stmt) = conn.prepare(&format!(
        "SELECT {TEAM_TASK_COLS} FROM team_tasks WHERE team_id = ?1 ORDER BY created_at ASC, id ASC"
    )) {
        if let Ok(mut rows) = stmt.query(rusqlite::params![team_id]) {
            while let Ok(Some(r)) = rows.next() {
                if let Ok(t) = team_task_from_row(r) {
                    tasks.push(t);
                }
            }
        }
    }
    Some(TeamState {
        id,
        workspace: team_stored_workspace(workspace.as_deref()),
        session_id: team_stored_workspace(session_id.as_deref()),
        goal,
        status,
        created_by,
        created_at,
        updated_at,
        members,
        tasks,
    })
}

fn team_sweep_leases_locked(
    conn: &Connection,
    team_id: &str,
    now: i64,
    actor: &str,
) -> Vec<String> {
    let status: Option<String> = conn
        .query_row(
            "SELECT status FROM teams WHERE id = ?1",
            rusqlite::params![team_id],
            |r| r.get::<_, String>(0),
        )
        .ok();
    if status.as_deref() == Some("paused") {
        return Vec::new();
    }
    let mut expired: Vec<(String, Option<String>)> = Vec::new();
    if let Ok(mut stmt) = conn.prepare(
        "SELECT id, assignee FROM team_tasks WHERE team_id = ?1 AND status IN ('claimed','in_progress') AND lease_expires_at IS NOT NULL AND lease_expires_at < ?2",
    ) {
        if let Ok(mut rows) = stmt.query(rusqlite::params![team_id, now]) {
            while let Ok(Some(r)) = rows.next() {
                expired.push((
                    r.get::<_, String>(0).unwrap_or_default(),
                    r.get::<_, Option<String>>(1).ok().flatten(),
                ));
            }
        }
    }
    let mut reclaimed: Vec<String> = Vec::new();
    for (task_id, assignee) in &expired {
        let _ = conn.execute(
            "UPDATE team_tasks SET status = 'pending', assignee = NULL, claimed_at = NULL, lease_expires_at = NULL, revision = revision + 1, updated_at = ?1 WHERE team_id = ?2 AND id = ?3",
            rusqlite::params![now, team_id, task_id],
        );
        if let Some(who) = assignee {
            let _ = conn.execute(
                "UPDATE team_members SET current_task_id = NULL, status = 'idle' WHERE team_id = ?1 AND agent_id = ?2",
                rusqlite::params![team_id, who],
            );
        }
        team_append_event(
            conn,
            team_id,
            "task.reclaimed",
            actor,
            &serde_json::json!({"taskId": task_id, "previousAssignee": assignee}),
            now,
        );
        reclaimed.push(task_id.clone());
    }
    reclaimed
}

pub(crate) fn team_get_swept(conn: &Connection, team_id: &str, now: i64) -> Option<TeamState> {
    let _ = conn.execute_batch("BEGIN IMMEDIATE;");
    let _ = team_sweep_leases_locked(conn, team_id, now, "system");
    let _ = conn.execute_batch("COMMIT;");
    team_load_state(conn, team_id)
}

fn team_get_for_workspace(
    conn: &Connection,
    team_id: &str,
    workspace_raw: Option<&str>,
    now: i64,
) -> Option<TeamState> {
    let scope = workspace_raw.and_then(team_normalize_workspace);
    match scope {
        None => team_get_swept(conn, team_id, now),
        Some(q) => {
            let stored: Option<Option<String>> = conn
                .query_row(
                    "SELECT workspace FROM teams WHERE id = ?1",
                    rusqlite::params![team_id],
                    |r| r.get::<_, Option<String>>(0),
                )
                .ok();
            let stored = stored?;
            let allowed = match &stored {
                None => true,
                Some(w) => team_ws_match(w, &q),
            };
            if !allowed {
                return None;
            }
            team_get_swept(conn, team_id, now)
        }
    }
}

fn team_list_summaries(
    conn: &Connection,
    workspace_raw: Option<&str>,
    session_raw: Option<&str>,
) -> Vec<TeamSummary> {
    let scope = workspace_raw.and_then(team_normalize_workspace);
    let session_scope = session_raw
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string());
    let mut out: Vec<TeamSummary> = Vec::new();
    let Ok(mut stmt) = conn.prepare(
        "SELECT id, goal_json, status, created_by, workspace, session_id, created_at, updated_at FROM teams ORDER BY created_at DESC",
    ) else {
        return out;
    };
    let Ok(mut rows) = stmt.query([]) else {
        return out;
    };
    let mut raw_rows: Vec<(String, String, String, String, Option<String>, Option<String>, i64, i64)> =
        Vec::new();
    while let Ok(Some(r)) = rows.next() {
        raw_rows.push((
            r.get::<_, String>(0).unwrap_or_default(),
            r.get::<_, String>(1).unwrap_or_default(),
            r.get::<_, String>(2).unwrap_or_default(),
            r.get::<_, String>(3).unwrap_or_default(),
            r.get::<_, Option<String>>(4).ok().flatten(),
            r.get::<_, Option<String>>(5).ok().flatten(),
            r.get::<_, i64>(6).unwrap_or(0),
            r.get::<_, i64>(7).unwrap_or(0),
        ));
    }
    drop(rows);
    drop(stmt);
    for (id, goal_json, status, created_by, ws, sess, created_at, updated_at) in raw_rows {
        if let Some(q) = &scope {
            let keep = match &ws {
                None => true,
                Some(w) => team_ws_match(w, q),
            };
            if !keep {
                continue;
            }
        }
        if let Some(s) = &session_scope {
            if team_stored_workspace(sess.as_deref()).as_deref() != Some(s.as_str()) {
                continue;
            }
        }
        let objective = team_goal_from_json(&goal_json, created_at, &created_by).objective;
        let mut total: i64 = 0;
        let mut done: i64 = 0;
        if let Ok(mut cstmt) = conn.prepare(
            "SELECT status, COUNT(*) FROM team_tasks WHERE team_id = ?1 GROUP BY status",
        ) {
            if let Ok(mut crows) = cstmt.query(rusqlite::params![id]) {
                while let Ok(Some(r)) = crows.next() {
                    let st: String = r.get(0).unwrap_or_default();
                    let n: i64 = r.get(1).unwrap_or(0);
                    total += n;
                    if st == "done" {
                        done = n;
                    }
                }
            }
        }
        let member_count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM team_members WHERE team_id = ?1 AND status IN ('active','idle')",
                rusqlite::params![id],
                |r| r.get::<_, i64>(0),
            )
            .unwrap_or(0);
        out.push(TeamSummary {
            id,
            objective,
            status,
            created_at,
            updated_at,
            members: member_count,
            tasks_total: total,
            tasks_done: done,
        });
    }
    out
}

fn team_to_base36(mut n: u64) -> String {
    if n == 0 {
        return "0".to_string();
    }
    let digits = b"0123456789abcdefghijklmnopqrstuvwxyz";
    let mut buf: Vec<u8> = Vec::new();
    while n > 0 {
        buf.push(digits[(n % 36) as usize]);
        n /= 36;
    }
    buf.reverse();
    String::from_utf8_lossy(&buf).into_owned()
}

struct TeamCreateInput {
    objective: String,
    acceptance: Vec<String>,
    non_goals: Vec<String>,
    constraints: Vec<String>,
    created_by: String,
    team_id: Option<String>,
    workspace: Option<String>,
    session_id: Option<String>,
}

fn team_create_state(conn: &Connection, input: &TeamCreateInput, now: i64) -> Result<TeamState, String> {
    let id = input
        .team_id
        .as_deref()
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string())
        .unwrap_or_else(|| format!("team-{}-{}", team_to_base36(now as u64), rand_hex(4)));
    let clean = |items: &[String]| -> Vec<String> {
        items.iter().map(|s| s.clone()).filter(|s| !s.is_empty()).collect()
    };
    let goal = TeamGoal {
        objective: input.objective.trim().to_string(),
        acceptance: clean(&input.acceptance),
        non_goals: clean(&input.non_goals),
        constraints: clean(&input.constraints),
        revision: 1,
        updated_at: now,
        updated_by: input.created_by.clone(),
    };
    let goal_json = serde_json::to_string(&serde_json::json!({
        "objective": goal.objective,
        "acceptance": goal.acceptance,
        "nonGoals": goal.non_goals,
        "constraints": goal.constraints,
        "revision": goal.revision,
        "updatedAt": goal.updated_at,
        "updatedBy": goal.updated_by,
    }))
    .map_err(|e| e.to_string())?;
    conn.execute(
        "INSERT INTO teams (id, goal_json, revision, status, created_by, workspace, session_id, last_lead_seen_at, created_at, updated_at) VALUES (?1, ?2, 1, 'open', ?3, ?4, ?5, ?6, ?6, ?6)",
        rusqlite::params![
            id,
            goal_json,
            input.created_by,
            input.workspace.as_deref().and_then(team_normalize_workspace),
            input.session_id.as_deref().map(|s| s.trim()).filter(|s| !s.is_empty()),
            now,
        ],
    )
    .map_err(|e| e.to_string())?;
    team_append_event(
        conn,
        &id,
        "team.created",
        &input.created_by,
        &serde_json::json!({"objective": goal.objective}),
        now,
    );
    team_load_state(conn, &id).ok_or_else(|| "team created but unreadable".to_string())
}

fn team_join(
    conn: &Connection,
    team_id: &str,
    agent_id: &str,
    type_name: &str,
    role: &str,
    now: i64,
    max_members: Option<i64>,
) -> Option<TeamMember> {
    let status: Option<String> = conn
        .query_row(
            "SELECT status FROM teams WHERE id = ?1",
            rusqlite::params![team_id],
            |r| r.get::<_, String>(0),
        )
        .ok();
    if status.as_deref() != Some("open") {
        return None;
    }
    if let Some(max) = max_members {
        let existing_status: Option<String> = conn
            .query_row(
                "SELECT status FROM team_members WHERE team_id = ?1 AND agent_id = ?2",
                rusqlite::params![team_id, agent_id],
                |r| r.get::<_, String>(0),
            )
            .ok();
        let already_active = existing_status.as_deref().map(|s| s != "left").unwrap_or(false);
        if !already_active {
            let n: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM team_members WHERE team_id = ?1 AND status IN ('active','idle')",
                    rusqlite::params![team_id],
                    |r| r.get::<_, i64>(0),
                )
                .unwrap_or(0);
            if n >= max {
                return None;
            }
        }
    }
    let _ = conn.execute(
        "INSERT INTO team_members (team_id, agent_id, type_name, role, status, last_seen_seq, joined_at) VALUES (?1, ?2, ?3, ?4, 'active', 0, ?5) ON CONFLICT(team_id, agent_id) DO UPDATE SET status = 'active', type_name = excluded.type_name, role = excluded.role",
        rusqlite::params![team_id, agent_id, type_name, role, now],
    );
    team_append_event(
        conn,
        team_id,
        "member.joined",
        agent_id,
        &serde_json::json!({"role": role}),
        now,
    );
    conn.query_row(
        &format!("SELECT {TEAM_MEMBER_COLS} FROM team_members WHERE team_id = ?1 AND agent_id = ?2"),
        rusqlite::params![team_id, agent_id],
        team_member_from_row,
    )
    .ok()
}

fn team_leave(conn: &Connection, team_id: &str, agent_id: &str, now: i64) -> Vec<String> {
    let mut held: Vec<String> = Vec::new();
    if let Ok(mut stmt) = conn.prepare(
        "SELECT id FROM team_tasks WHERE team_id = ?1 AND assignee = ?2 AND status IN ('claimed','in_progress','blocked','review')",
    ) {
        if let Ok(mut rows) = stmt.query(rusqlite::params![team_id, agent_id]) {
            while let Ok(Some(r)) = rows.next() {
                held.push(r.get::<_, String>(0).unwrap_or_default());
            }
        }
    }
    let mut released: Vec<String> = Vec::new();
    for task_id in &held {
        let _ = conn.execute(
            "UPDATE team_tasks SET status = 'pending', assignee = NULL, claimed_at = NULL, lease_expires_at = NULL, revision = revision + 1, updated_at = ?1 WHERE team_id = ?2 AND id = ?3",
            rusqlite::params![now, team_id, task_id],
        );
        team_append_event(
            conn,
            team_id,
            "task.released",
            agent_id,
            &serde_json::json!({"taskId": task_id, "reason": "member_left"}),
            now,
        );
        released.push(task_id.clone());
    }
    let changes = conn
        .execute(
            "UPDATE team_members SET status = 'left', current_task_id = NULL WHERE team_id = ?1 AND agent_id = ?2",
            rusqlite::params![team_id, agent_id],
        )
        .unwrap_or(0);
    if changes > 0 {
        team_append_event(
            conn,
            team_id,
            "member.left",
            agent_id,
            &serde_json::json!({"releasedTasks": released}),
            now,
        );
    }
    released
}

fn team_set_status(
    conn: &Connection,
    team_id: &str,
    agent_id: &str,
    from_clause: &str,
    to: &str,
    kind: &str,
    payload: &Value,
    now: i64,
) -> bool {
    let sql = format!("UPDATE teams SET status = '{to}', updated_at = ?1 WHERE id = ?2 AND status IN ({from_clause})");
    let changes = conn
        .execute(&sql, rusqlite::params![now, team_id])
        .unwrap_or(0);
    if changes == 0 {
        return false;
    }
    team_append_event(conn, team_id, kind, agent_id, payload, now);
    true
}

fn team_next_task_id(conn: &Connection, team_id: &str) -> String {
    let mut max: i64 = 0;
    if let Ok(mut stmt) = conn.prepare("SELECT id FROM team_tasks WHERE team_id = ?1") {
        if let Ok(mut rows) = stmt.query(rusqlite::params![team_id]) {
            while let Ok(Some(r)) = rows.next() {
                let id: String = r.get(0).unwrap_or_default();
                if let Some(num) = id.strip_prefix('t') {
                    if let Ok(n) = num.parse::<i64>() {
                        if n > max {
                            max = n;
                        }
                    }
                }
            }
        }
    }
    format!("t{}", max + 1)
}

fn team_find_cycle(graph: &[(String, Vec<String>)]) -> Option<Vec<String>> {
    fn visit(
        graph: &[(String, Vec<String>)],
        state: &mut Vec<(String, u8)>,
        stack: &mut Vec<String>,
        node: &str,
    ) -> Option<Vec<String>> {
        let cur = state.iter().find(|(n, _)| n == node).map(|(_, s)| *s);
        match cur {
            Some(2) => return None,
            Some(1) => {
                let start = stack.iter().position(|n| n == node).unwrap_or(0);
                let mut cyc: Vec<String> = stack[start..].to_vec();
                cyc.push(node.to_string());
                return Some(cyc);
            }
            _ => {}
        }
        if let Some(entry) = state.iter_mut().find(|(n, _)| n == node) {
            entry.1 = 1;
        } else {
            state.push((node.to_string(), 1));
        }
        stack.push(node.to_string());
        let deps: Vec<String> = graph
            .iter()
            .find(|(n, _)| n == node)
            .map(|(_, d)| d.clone())
            .unwrap_or_default();
        for dep in &deps {
            if let Some(cyc) = visit(graph, state, stack, dep) {
                return Some(cyc);
            }
        }
        stack.pop();
        if let Some(entry) = state.iter_mut().find(|(n, _)| n == node) {
            entry.1 = 2;
        }
        None
    }
    let mut state: Vec<(String, u8)> = Vec::new();
    let mut stack: Vec<String> = Vec::new();
    for (node, _) in graph {
        let node = node.clone();
        if let Some(cyc) = visit(graph, &mut state, &mut stack, &node) {
            return Some(cyc);
        }
    }
    None
}

struct TeamTaskInput {
    title: String,
    description: Option<String>,
    depends_on: Option<Vec<String>>,
    file_scope: Option<Vec<String>>,
    acceptance: Option<Vec<String>>,
}

fn team_add_tasks(
    conn: &Connection,
    team_id: &str,
    inputs: &[TeamTaskInput],
    agent_id: &str,
    now: i64,
) -> Result<Vec<TeamTask>, String> {
    let status: Option<String> = conn
        .query_row(
            "SELECT status FROM teams WHERE id = ?1",
            rusqlite::params![team_id],
            |r| r.get::<_, String>(0),
        )
        .ok();
    match status.as_deref() {
        None => return Err(format!("Team \"{team_id}\" not found.")),
        Some("paused") => return Err(format!("Team \"{team_id}\" is paused.")),
        Some(s) if s != "open" => return Err(format!("Team \"{team_id}\" is closed.")),
        _ => {}
    }
    conn.execute_batch("BEGIN IMMEDIATE;")
        .map_err(|e| e.to_string())?;
    let run = (|| -> Result<Vec<TeamTask>, String> {
        let mut created: Vec<TeamTask> = Vec::new();
        let mut created_ids: Vec<String> = Vec::new();
        for input in inputs {
            let id = team_next_task_id(conn, team_id);
            let existed: bool = conn
                .query_row(
                    "SELECT 1 FROM team_tasks WHERE team_id = ?1 AND id = ?2",
                    rusqlite::params![team_id, id],
                    |_| Ok(()),
                )
                .is_ok();
            if existed {
                continue;
            }
            conn.execute(
                "INSERT INTO team_tasks (team_id, id, title, description, status, depends_on, file_scope, acceptance, max_attempts, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, 'pending', ?5, ?6, ?7, 3, ?8, ?8)",
                rusqlite::params![
                    team_id,
                    id,
                    input.title.trim(),
                    input.description.as_deref().map(|s| s.trim()).unwrap_or(""),
                    serde_json::to_string(&input.depends_on.clone().unwrap_or_default())
                        .unwrap_or_else(|_| "[]".to_string()),
                    serde_json::to_string(&input.file_scope.clone().unwrap_or_default())
                        .unwrap_or_else(|_| "[]".to_string()),
                    serde_json::to_string(&input.acceptance.clone().unwrap_or_default())
                        .unwrap_or_else(|_| "[]".to_string()),
                    now,
                ],
            )
            .map_err(|e| e.to_string())?;
            team_append_event(
                conn,
                team_id,
                "task.added",
                agent_id,
                &serde_json::json!({"taskId": id, "title": input.title}),
                now,
            );
            created_ids.push(id.clone());
            if let Some(t) = team_get_task(conn, team_id, &id) {
                created.push(t);
            }
        }
        let mut graph: Vec<(String, Vec<String>)> = Vec::new();
        if let Ok(mut stmt) = conn.prepare("SELECT id, depends_on FROM team_tasks WHERE team_id = ?1") {
            if let Ok(mut rows) = stmt.query(rusqlite::params![team_id]) {
                while let Ok(Some(r)) = rows.next() {
                    graph.push((
                        r.get::<_, String>(0).unwrap_or_default(),
                        team_parse_str_array(&r.get::<_, String>(1).unwrap_or_default()),
                    ));
                }
            }
        }
        if let Some(cycle) = team_find_cycle(&graph) {
            if cycle.iter().any(|id| created_ids.contains(id)) {
                return Err(format!(
                    "Dependency cycle detected: {}. Remove one of those dependsOn edges; a cycle can never be claimed.",
                    cycle.join(" -> ")
                ));
            }
        }
        Ok(created)
    })();
    match run {
        Ok(created) => {
            conn.execute_batch("COMMIT;").map_err(|e| e.to_string())?;
            Ok(created)
        }
        Err(e) => {
            let _ = conn.execute_batch("ROLLBACK;");
            Err(e)
        }
    }
}

fn team_normalize_scope_entry(entry: &str) -> String {
    let mut s = entry.trim().replace('\\', "/");
    if let Some(rest) = s.strip_prefix("./") {
        s = rest.to_string();
    }
    while s.contains("//") {
        s = s.replace("//", "/");
    }
    while s.ends_with('/') {
        s.pop();
    }
    s.to_lowercase()
}

fn team_is_glob(entry: &str) -> bool {
    entry.contains('*') || entry.contains('?') || entry.contains('[')
}

fn team_literal_prefix(entry: &str) -> String {
    match entry.find(['*', '?', '[']) {
        Some(idx) => entry[..idx].to_string(),
        None => entry.to_string(),
    }
}

fn team_scope_overlap(left: &str, right: &str) -> bool {
    let a = team_normalize_scope_entry(left);
    let b = team_normalize_scope_entry(right);
    if a.is_empty() || b.is_empty() {
        return false;
    }
    if a == b {
        return true;
    }
    if !team_is_glob(&a) && !team_is_glob(&b) {
        return a.starts_with(&format!("{b}/")) || b.starts_with(&format!("{a}/"));
    }
    if !team_is_glob(&a) {
        return glob_match(&b, &a);
    }
    if !team_is_glob(&b) {
        return glob_match(&a, &b);
    }
    let pa = team_literal_prefix(&a);
    let pb = team_literal_prefix(&b);
    if !pa.is_empty()
        && !pb.is_empty()
        && (pa.starts_with(&pb) || pb.starts_with(&pa))
    {
        return true;
    }
    glob_match(&a, &format!("{pb}x")) || glob_match(&b, &format!("{pa}x"))
}

struct TeamClaimOutcome {
    ok: bool,
    reason: Option<String>,
    task: Option<TeamTask>,
    assignee: Option<String>,
    blocking_deps: Vec<String>,
    conflict_task_id: Option<String>,
    conflict_path: Option<String>,
    active_claims: Option<i64>,
}

impl TeamClaimOutcome {
    fn fail(reason: &str) -> Self {
        TeamClaimOutcome {
            ok: false,
            reason: Some(reason.to_string()),
            task: None,
            assignee: None,
            blocking_deps: Vec::new(),
            conflict_task_id: None,
            conflict_path: None,
            active_claims: None,
        }
    }
}

fn team_claim_task(
    conn: &Connection,
    team_id: &str,
    task_id: &str,
    agent_id: &str,
    lease_ms: i64,
    now: i64,
    max_active_claims: i64,
) -> TeamClaimOutcome {
    let lease = lease_ms.clamp(30_000, 3_600_000);
    if conn.execute_batch("BEGIN IMMEDIATE;").is_err() {
        return TeamClaimOutcome::fail("not_found");
    }
    let outcome = (|| -> TeamClaimOutcome {
        let status: Option<String> = conn
            .query_row(
                "SELECT status FROM teams WHERE id = ?1",
                rusqlite::params![team_id],
                |r| r.get::<_, String>(0),
            )
            .ok();
        match status.as_deref() {
            None => return TeamClaimOutcome::fail("not_found"),
            Some("paused") => return TeamClaimOutcome::fail("paused"),
            Some(s) if s != "open" => return TeamClaimOutcome::fail("closed"),
            _ => {}
        }
        let member_status: Option<String> = conn
            .query_row(
                "SELECT status FROM team_members WHERE team_id = ?1 AND agent_id = ?2",
                rusqlite::params![team_id, agent_id],
                |r| r.get::<_, String>(0),
            )
            .ok();
        match member_status.as_deref() {
            None | Some("left") => return TeamClaimOutcome::fail("not_member"),
            _ => {}
        }
        if max_active_claims > 0 {
            let active: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM team_tasks WHERE team_id = ?1 AND id != ?2 AND status IN ('claimed','in_progress','blocked','review')",
                    rusqlite::params![team_id, task_id],
                    |r| r.get::<_, i64>(0),
                )
                .unwrap_or(0);
            if active >= max_active_claims {
                let mut o = TeamClaimOutcome::fail("claim_cap");
                o.active_claims = Some(active);
                o.task = team_get_task(conn, team_id, task_id);
                return o;
            }
        }
        let _ = team_sweep_leases_locked(conn, team_id, now, agent_id);
        let Some(task) = team_get_task(conn, team_id, task_id) else {
            return TeamClaimOutcome::fail("not_found");
        };
        if task.status == "done" || task.status == "cancelled" {
            let mut o = TeamClaimOutcome::fail("terminal");
            o.task = Some(task);
            return o;
        }
        if let Some(assignee) = &task.assignee {
            if assignee != agent_id {
                let mut o = TeamClaimOutcome::fail("taken");
                o.assignee = Some(assignee.clone());
                o.task = Some(task);
                return o;
            }
        }
        if task.assignee.is_none() && task.attempts >= task.max_attempts {
            let mut o = TeamClaimOutcome::fail("exhausted");
            o.task = Some(task);
            return o;
        }
        let blocking: Vec<String> = task
            .depends_on
            .iter()
            .filter(|dep| match team_get_task(conn, team_id, dep) {
                Some(d) => d.status != "done",
                None => true,
            })
            .cloned()
            .collect();
        if !blocking.is_empty() {
            let mut o = TeamClaimOutcome::fail("dependency");
            o.blocking_deps = blocking;
            o.task = Some(task);
            return o;
        }
        if !task.file_scope.is_empty() {
            let mut occupied: Vec<(String, Vec<String>)> = Vec::new();
            if let Ok(mut stmt) = conn.prepare(
                "SELECT id, file_scope FROM team_tasks WHERE team_id = ?1 AND id != ?2 AND status IN ('claimed','in_progress','blocked','review')",
            ) {
                if let Ok(mut rows) = stmt.query(rusqlite::params![team_id, task_id]) {
                    while let Ok(Some(r)) = rows.next() {
                        let scope =
                            team_parse_str_array(&r.get::<_, String>(1).unwrap_or_default());
                        if !scope.is_empty() {
                            occupied.push((r.get::<_, String>(0).unwrap_or_default(), scope));
                        }
                    }
                }
            }
            for (held_task, held_scope) in &occupied {
                for held_entry in held_scope {
                    for cand in &task.file_scope {
                        if team_scope_overlap(cand, held_entry) {
                            let mut o = TeamClaimOutcome::fail("scope_conflict");
                            o.conflict_task_id = Some(held_task.clone());
                            o.conflict_path = Some(cand.clone());
                            o.task = Some(task.clone());
                            return o;
                        }
                    }
                }
            }
        }
        let changes = conn
            .execute(
                "UPDATE team_tasks SET status = 'claimed', assignee = ?1, claimed_at = ?2, lease_expires_at = ?3, attempts = attempts + 1, revision = revision + 1, updated_at = ?2 WHERE team_id = ?4 AND id = ?5 AND (assignee IS NULL OR assignee = ?1) AND status IN ('pending','blocked','review','in_progress','claimed')",
                rusqlite::params![agent_id, now, now + lease, team_id, task_id],
            )
            .unwrap_or(0);
        if changes == 0 {
            let latest = team_get_task(conn, team_id, task_id);
            let mut o = TeamClaimOutcome::fail("taken");
            o.assignee = latest.as_ref().and_then(|t| t.assignee.clone());
            o.task = latest;
            return o;
        }
        let _ = conn.execute(
            "UPDATE team_members SET current_task_id = ?1, status = 'active' WHERE team_id = ?2 AND agent_id = ?3",
            rusqlite::params![task_id, team_id, agent_id],
        );
        team_append_event(
            conn,
            team_id,
            "task.claimed",
            agent_id,
            &serde_json::json!({"taskId": task_id, "leaseExpiresAt": now + lease}),
            now,
        );
        TeamClaimOutcome {
            ok: true,
            reason: None,
            task: team_get_task(conn, team_id, task_id),
            assignee: None,
            blocking_deps: Vec::new(),
            conflict_task_id: None,
            conflict_path: None,
            active_claims: None,
        }
    })();
    if outcome.ok {
        let _ = conn.execute_batch("COMMIT;");
    } else {
        let _ = conn.execute_batch("ROLLBACK;");
    }
    outcome
}

fn team_unblock_dependents(
    conn: &Connection,
    team_id: &str,
    done_task_id: &str,
    now: i64,
    actor: &str,
) {
    let mut rows: Vec<(String, Vec<String>)> = Vec::new();
    if let Ok(mut stmt) = conn.prepare(
        "SELECT id, depends_on FROM team_tasks WHERE team_id = ?1 AND status = 'blocked'",
    ) {
        if let Ok(mut r) = stmt.query(rusqlite::params![team_id]) {
            while let Ok(Some(row)) = r.next() {
                rows.push((
                    row.get::<_, String>(0).unwrap_or_default(),
                    team_parse_str_array(&row.get::<_, String>(1).unwrap_or_default()),
                ));
            }
        }
    }
    for (task_id, deps) in &rows {
        if !deps.iter().any(|d| d == done_task_id) {
            continue;
        }
        let still_blocked = deps.iter().any(|dep| match team_get_task(conn, team_id, dep) {
            Some(d) => d.status != "done",
            None => true,
        });
        if still_blocked {
            continue;
        }
        let _ = conn.execute(
            "UPDATE team_tasks SET status = 'pending', assignee = NULL, claimed_at = NULL, lease_expires_at = NULL, revision = revision + 1, updated_at = ?1 WHERE team_id = ?2 AND id = ?3 AND status = 'blocked'",
            rusqlite::params![now, team_id, task_id],
        );
        team_append_event(
            conn,
            team_id,
            "task.unblocked",
            actor,
            &serde_json::json!({"taskId": task_id}),
            now,
        );
    }
}

struct TeamTaskPatch {
    status: Option<String>,
    title: Option<String>,
    description: Option<String>,
    evidence: Option<Vec<String>>,
    blockers: Option<Vec<String>>,
    add_evidence: Option<Vec<String>>,
    add_blockers: Option<Vec<String>>,
    acceptance: Option<Vec<String>>,
    file_scope: Option<Vec<String>>,
    expected_revision: Option<i64>,
}

struct TeamUpdateOutcome {
    ok: bool,
    reason: Option<String>,
    task: Option<TeamTask>,
    current_revision: Option<i64>,
}

fn team_update_task(
    conn: &Connection,
    team_id: &str,
    task_id: &str,
    patch: &TeamTaskPatch,
    agent_id: &str,
    is_lead: bool,
    lease_ms: i64,
    now: i64,
) -> TeamUpdateOutcome {
    let fail = |reason: &str, task: Option<TeamTask>, cur: Option<i64>| TeamUpdateOutcome {
        ok: false,
        reason: Some(reason.to_string()),
        task,
        current_revision: cur,
    };
    let Some(task) = team_get_task(conn, team_id, task_id) else {
        return fail("not_found", None, None);
    };
    if !is_lead && task.assignee.as_deref() != Some(agent_id) {
        return fail("forbidden", Some(task), None);
    }
    if !is_lead && (patch.file_scope.is_some() || patch.acceptance.is_some()) {
        return fail("forbidden", Some(task), None);
    }
    if let Some(expected) = patch.expected_revision {
        if expected != task.revision {
            return fail("conflict", Some(task.clone()), Some(task.revision));
        }
    }
    let next_status = patch.status.clone().unwrap_or_else(|| task.status.clone());
    let evidence: Vec<String> = match &patch.evidence {
        Some(e) => e.clone(),
        None => {
            let mut v = task.evidence.clone();
            if let Some(add) = &patch.add_evidence {
                v.extend(add.iter().cloned());
            }
            v
        }
    };
    let blockers: Vec<String> = match &patch.blockers {
        Some(b) => b.clone(),
        None => {
            let mut v = task.blockers.clone();
            if let Some(add) = &patch.add_blockers {
                v.extend(add.iter().cloned());
            }
            v
        }
    };
    let terminal = next_status == "done" || next_status == "cancelled";
    if next_status == "done" && evidence.is_empty() {
        return fail("invalid_status", Some(task), None);
    }
    if next_status == "done" && task.status == "review" && !is_lead {
        return fail("forbidden", Some(task), None);
    }
    let verified_by: Option<String> = if next_status == "done" {
        task.verified_by
            .clone()
            .or_else(|| if is_lead { Some(agent_id.to_string()) } else { None })
    } else {
        task.verified_by.clone()
    };
    let verified_at: Option<i64> = if next_status == "done" {
        Some(task.verified_at.unwrap_or(now))
    } else {
        task.verified_at
    };
    let lease = lease_ms.clamp(30_000, 3_600_000);
    let keep_claim = !terminal
        && matches!(
            next_status.as_str(),
            "claimed" | "in_progress" | "blocked" | "review"
        );
    let lease_expires: Option<i64> = if keep_claim {
        Some(now + lease)
    } else if terminal {
        None
    } else {
        task.lease_expires_at
    };
    let assignee_sql: Option<String> = task.assignee.clone();
    let changes = conn
        .execute(
            "UPDATE team_tasks SET title = ?1, description = ?2, status = ?3, evidence = ?4, blockers = ?5, acceptance = ?6, file_scope = ?7, lease_expires_at = ?8, assignee = ?9, verified_by = ?10, verified_at = ?11, revision = revision + 1, updated_at = ?12 WHERE team_id = ?13 AND id = ?14 AND revision = ?15",
            rusqlite::params![
                patch.title.clone().unwrap_or_else(|| task.title.clone()),
                patch.description.clone().unwrap_or_else(|| task.description.clone()),
                next_status,
                serde_json::to_string(&evidence).unwrap_or_else(|_| "[]".to_string()),
                serde_json::to_string(&blockers).unwrap_or_else(|_| "[]".to_string()),
                serde_json::to_string(&patch.acceptance.clone().unwrap_or_else(|| task.acceptance.clone()))
                    .unwrap_or_else(|_| "[]".to_string()),
                serde_json::to_string(&patch.file_scope.clone().unwrap_or_else(|| task.file_scope.clone()))
                    .unwrap_or_else(|_| "[]".to_string()),
                lease_expires,
                assignee_sql,
                verified_by,
                verified_at,
                now,
                team_id,
                task_id,
                task.revision,
            ],
        )
        .unwrap_or(0);
    if changes == 0 {
        let latest = team_get_task(conn, team_id, task_id);
        return fail(
            "conflict",
            latest.clone(),
            latest.map(|t| t.revision),
        );
    }
    team_append_event(
        conn,
        team_id,
        "task.updated",
        agent_id,
        &serde_json::json!({"taskId": task_id, "status": next_status}),
        now,
    );
    if next_status == "done" {
        team_append_event(
            conn,
            team_id,
            "task.verified",
            agent_id,
            &serde_json::json!({"taskId": task_id, "verifiedBy": verified_by.clone().unwrap_or_else(|| agent_id.to_string())}),
            now,
        );
        team_unblock_dependents(conn, team_id, task_id, now, agent_id);
    }
    TeamUpdateOutcome {
        ok: true,
        reason: None,
        task: team_get_task(conn, team_id, task_id),
        current_revision: None,
    }
}

fn team_release_task(conn: &Connection, team_id: &str, task_id: &str, agent_id: &str, now: i64) -> bool {
    let changes = conn
        .execute(
            "UPDATE team_tasks SET status = 'pending', assignee = NULL, claimed_at = NULL, lease_expires_at = NULL, revision = revision + 1, updated_at = ?1 WHERE team_id = ?2 AND id = ?3 AND assignee = ?4 AND status IN ('claimed','in_progress','blocked','review')",
            rusqlite::params![now, team_id, task_id, agent_id],
        )
        .unwrap_or(0);
    if changes == 0 {
        return false;
    }
    let _ = conn.execute(
        "UPDATE team_members SET current_task_id = NULL, status = 'idle' WHERE team_id = ?1 AND agent_id = ?2",
        rusqlite::params![team_id, agent_id],
    );
    team_append_event(
        conn,
        team_id,
        "task.released",
        agent_id,
        &serde_json::json!({"taskId": task_id}),
        now,
    );
    true
}

fn team_amend_goal(
    conn: &Connection,
    team_id: &str,
    objective: Option<String>,
    acceptance: Option<Vec<String>>,
    non_goals: Option<Vec<String>>,
    constraints: Option<Vec<String>>,
    expected_revision: Option<i64>,
    agent_id: &str,
    now: i64,
) -> (bool, Option<String>, Option<i64>, Option<i64>) {
    let row = conn
        .query_row(
            "SELECT goal_json, status, created_at, created_by, revision FROM teams WHERE id = ?1",
            rusqlite::params![team_id],
            |r| {
                Ok((
                    r.get::<_, String>(0).unwrap_or_default(),
                    r.get::<_, String>(1).unwrap_or_default(),
                    r.get::<_, i64>(2).unwrap_or(0),
                    r.get::<_, String>(3).unwrap_or_default(),
                    r.get::<_, i64>(4).unwrap_or(1),
                ))
            },
        )
        .ok();
    let Some((goal_json, status, created_at, created_by, _row_rev)) = row else {
        return (false, Some("not_found".to_string()), None, None);
    };
    if status == "paused" {
        return (false, Some("paused".to_string()), None, None);
    }
    if status != "open" {
        return (false, Some("closed".to_string()), None, None);
    }
    let current = team_goal_from_json(&goal_json, created_at, &created_by);
    if let Some(expected) = expected_revision {
        if expected != current.revision {
            return (false, Some("conflict".to_string()), None, Some(current.revision));
        }
    }
    let next_objective = match &objective {
        Some(o) => o.trim().to_string(),
        None => current.objective.clone(),
    };
    if next_objective.is_empty() {
        return (false, Some("empty".to_string()), None, None);
    }
    let next = TeamGoal {
        objective: next_objective,
        acceptance: acceptance.unwrap_or_else(|| current.acceptance.clone()),
        non_goals: non_goals.unwrap_or_else(|| current.non_goals.clone()),
        constraints: constraints.unwrap_or_else(|| current.constraints.clone()),
        revision: current.revision + 1,
        updated_at: now,
        updated_by: agent_id.to_string(),
    };
    let goal_json_next = serde_json::to_string(&serde_json::json!({
        "objective": next.objective,
        "acceptance": next.acceptance,
        "nonGoals": next.non_goals,
        "constraints": next.constraints,
        "revision": next.revision,
        "updatedAt": next.updated_at,
        "updatedBy": next.updated_by,
    }))
    .unwrap_or_default();
    let changes = conn
        .execute(
            "UPDATE teams SET goal_json = ?1, revision = ?2, updated_at = ?3 WHERE id = ?4 AND revision = ?5",
            rusqlite::params![goal_json_next, next.revision, now, team_id, current.revision],
        )
        .unwrap_or(0);
    if changes == 0 {
        let latest: i64 = conn
            .query_row(
                "SELECT revision FROM teams WHERE id = ?1",
                rusqlite::params![team_id],
                |r| r.get::<_, i64>(0),
            )
            .unwrap_or(0);
        return (false, Some("conflict".to_string()), None, Some(latest));
    }
    team_append_event(
        conn,
        team_id,
        "goal.updated",
        agent_id,
        &serde_json::json!({"revision": next.revision}),
        now,
    );
    (true, None, Some(next.revision), None)
}

fn team_touch_lead(conn: &Connection, team_id: &str, now: i64) -> bool {
    conn.execute(
        "UPDATE teams SET last_lead_seen_at = ?1, updated_at = ?1 WHERE id = ?2 AND status = 'open'",
        rusqlite::params![now, team_id],
    )
    .map(|c| c > 0)
    .unwrap_or(false)
}

fn team_sweep_stale_teams(conn: &Connection, now: i64, stale_ms: i64) -> Vec<String> {
    let mut boards: Vec<(String, String, i64, i64)> = Vec::new();
    if let Ok(mut stmt) = conn
        .prepare("SELECT id, created_by, last_lead_seen_at, updated_at FROM teams WHERE status = 'open'")
    {
        if let Ok(mut rows) = stmt.query([]) {
            while let Ok(Some(r)) = rows.next() {
                boards.push((
                    r.get::<_, String>(0).unwrap_or_default(),
                    r.get::<_, String>(1).unwrap_or_default(),
                    r.get::<_, Option<i64>>(2).ok().flatten().unwrap_or(0),
                    r.get::<_, i64>(3).unwrap_or(0),
                ));
            }
        }
    }
    let mut closed: Vec<String> = Vec::new();
    for (id, created_by, last_seen, updated_at) in &boards {
        let seen = if *last_seen != 0 { *last_seen } else { *updated_at };
        if now - seen < stale_ms {
            continue;
        }
        let live: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM team_members WHERE team_id = ?1 AND status IN ('active','idle') AND agent_id != ?2",
                rusqlite::params![id, created_by],
                |r| r.get::<_, i64>(0),
            )
            .unwrap_or(0);
        if live > 0 {
            continue;
        }
        if team_set_status(conn, id, "system:stale-lead", "'open', 'paused'", "closed", "team.closed", &serde_json::json!({"outcome": "aborted"}), now) {
            closed.push(id.clone());
        }
    }
    closed
}

fn team_setting(key: &str) -> Option<Value> {
    load_model_config_json()
        .get("settings")
        .and_then(|s| s.get(key))
        .cloned()
}

pub(crate) fn team_coordination_enabled() -> bool {
    // TS getSettings defaults teamCoordination to true; only an explicit
    // false disables the layer (jsonConfig.ts:854).
    team_setting("teamCoordination")
        .and_then(|v| v.as_bool())
        .map(|b| b)
        .unwrap_or(true)
}

fn team_lease_ms() -> i64 {
    let configured = team_setting("teamLeaseMs").and_then(|v| {
        v.as_i64()
            .filter(|_| v.is_number())
            .or_else(|| v.as_f64().map(|f| f as i64))
    });
    configured.unwrap_or(600_000).clamp(30_000, 3_600_000)
}

fn team_max_members() -> i64 {
    let configured = team_setting("teamMaxMembers").and_then(|v| {
        v.as_i64()
            .filter(|_| v.is_number())
            .or_else(|| v.as_f64().map(|f| f as i64))
    });
    match configured {
        Some(n) if n > 0 => n,
        _ => 6,
    }
}

#[allow(dead_code)]
struct TeamActor {
    agent_id: String,
    type_name: String,
    role: String,
    is_lead: bool,
    workspace: String,
    session_id: String,
    sticky: Option<String>,
}

fn team_actor(req: &TurnRequest) -> TeamActor {
    match &req.subagent {
        Some(sub) => TeamActor {
            agent_id: sub.instance_id.clone(),
            type_name: sub.name.clone(),
            role: sub.role.clone(),
            is_lead: false,
            workspace: req.workspace.clone(),
            session_id: req.session_id.clone(),
            sticky: sub.team_id.clone(),
        },
        None => TeamActor {
            agent_id: crate::host::lead_agent_id_for_session(&req.session_id),
            type_name: "single".to_string(),
            role: "lead".to_string(),
            is_lead: true,
            workspace: req.workspace.clone(),
            session_id: req.session_id.clone(),
            sticky: session_team_binding(&req.session_id),
        },
    }
}

fn team_bind_session(session_id: &str, team_id: &str) {
    crate::host::bind_session_team(session_id, team_id);
}

fn team_resolve_id(
    conn: &Connection,
    explicit: Option<&str>,
    workspace: &str,
    session_id: &str,
    sticky: Option<&str>,
    want_status: &str,
) -> Option<String> {
    let now = now_ms_i64();
    if let Some(e) = explicit {
        let t = e.trim();
        if !t.is_empty() {
            return Some(t.to_string());
        }
    }
    if let Some(st) = sticky {
        let t = st.trim();
        if !t.is_empty() {
            if let Some(team) = team_get_for_workspace(conn, t, Some(workspace), now) {
                if team.status == want_status {
                    return Some(t.to_string());
                }
            }
        }
    }
    let summaries = team_list_summaries(conn, Some(workspace), Some(session_id));
    summaries
        .into_iter()
        .find(|s| s.status == want_status)
        .map(|s| s.id)
}

fn team_resolve_or_error(
    conn: &Connection,
    actor: &TeamActor,
    explicit: Option<&str>,
) -> Result<(TeamState, String), String> {
    let team_id = team_resolve_id(
        conn,
        explicit,
        &actor.workspace,
        &actor.session_id,
        actor.sticky.as_deref(),
        "open",
    )
    .ok_or_else(|| {
        "No open team. Create one with team_create(objective:'...') first.".to_string()
    })?;
    let team = team_get_for_workspace(conn, &team_id, Some(&actor.workspace), now_ms_i64())
        .ok_or_else(|| format!("Team \"{team_id}\" not found for this workspace."))?;
    Ok((team, team_id))
}

fn team_ensure_member(conn: &Connection, actor: &TeamActor, team: &TeamState) -> bool {
    let now = now_ms_i64();
    let max = team_max_members();
    if team
        .members
        .iter()
        .any(|m| m.agent_id == actor.agent_id && m.status != "left")
    {
        return true;
    }
    if actor.is_lead
        && team
            .members
            .iter()
            .any(|m| m.role == "lead" && m.status != "left")
    {
        let _ = team_join(conn, &team.id, &actor.agent_id, "single", "lead", now, Some(max));
        return true;
    }
    if !actor.is_lead {
        let _ = team_join(
            conn,
            &team.id,
            &actor.agent_id,
            &actor.type_name,
            &actor.type_name,
            now,
            Some(max),
        );
        return true;
    }
    let _ = team_join(conn, &team.id, &actor.agent_id, "single", "lead", now, Some(max));
    true
}

pub(crate) fn team_build_snapshot(state: &TeamState, agent_id: Option<&str>, task_id: Option<&str>) -> String {
    let total = state.tasks.len();
    let done = state.tasks.iter().filter(|t| t.status == "done").count();
    let pending = state.tasks.iter().filter(|t| t.status == "pending").count();
    let claimed = state
        .tasks
        .iter()
        .filter(|t| t.status == "claimed" || t.status == "in_progress")
        .count();
    let mut lines: Vec<String> = vec![
        "# TEAM CONTEXT".to_string(),
        format!(
            "Team: {}  Goal(rev {}): {}",
            state.id, state.goal.revision, state.goal.objective
        ),
    ];
    if !state.goal.acceptance.is_empty() {
        lines.push(format!(
            "Acceptance: {}",
            state
                .goal
                .acceptance
                .iter()
                .map(|a| format!("- {a}"))
                .collect::<Vec<_>>()
                .join(" ")
        ));
    }
    let own = task_id.and_then(|tid| state.tasks.iter().find(|t| t.id == tid));
    if let Some(own) = own {
        let mut line = format!("Your task: {} | {} | status {}", own.id, own.title, own.status);
        if !own.file_scope.is_empty() {
            line.push_str(&format!(" | scope {}", own.file_scope.join(", ")));
        }
        lines.push(line);
    } else if let Some(me) = agent_id {
        if let Some(cur) = state
            .tasks
            .iter()
            .find(|t| t.assignee.as_deref() == Some(me) && t.status != "done")
        {
            lines.push(format!(
                "Your task: {} | {} | status {}",
                cur.id, cur.title, cur.status
            ));
        }
    }
    let board_status = match state.status.as_str() {
        "paused" => "PAUSED — resume with team_resume. ",
        "closed" => "CLOSED. ",
        _ => "",
    };
    lines.push(format!(
        "{}Board: {} pending, {} claimed, {}/{} done",
        board_status, pending, claimed, done, total
    ));
    let blocker_count: usize = state.tasks.iter().map(|t| t.blockers.len()).sum();
    if blocker_count > 0 {
        lines.push(format!("Blockers on board: {}", blocker_count));
    }
    let text = lines.join("\n");
    if text.chars().count() > 1500 {
        let cut: String = text.chars().take(1497).collect();
        format!("{cut}...")
    } else {
        text
    }
}

fn team_fmt_task(task: &TeamTask) -> String {
    let mut parts: Vec<String> = vec![format!("{} [{}] {}", task.id, task.status, task.title)];
    if let Some(a) = &task.assignee {
        parts.push(format!("assignee={a}"));
    }
    if !task.depends_on.is_empty() {
        parts.push(format!("dependsOn={}", task.depends_on.join(",")));
    }
    if !task.file_scope.is_empty() {
        parts.push(format!("scope={}", task.file_scope.join(",")));
    }
    if !task.blockers.is_empty() {
        parts.push(format!("blockers={}", task.blockers.len()));
    }
    if !task.evidence.is_empty() {
        parts.push(format!("evidence={}", task.evidence.len()));
    }
    format!("- {}", parts.join(" | "))
}

fn team_fmt_board(state: &TeamState, me: &str, worker_view: bool) -> String {
    let tasks: Vec<&TeamTask> = if worker_view {
        state
            .tasks
            .iter()
            .filter(|t| {
                t.assignee.as_deref() == Some(me)
                    || t.depends_on.is_empty()
                    || state
                        .tasks
                        .iter()
                        .any(|dep| dep.assignee.as_deref() == Some(me) && t.depends_on.iter().any(|d| d == &dep.id))
            })
            .collect()
    } else {
        state.tasks.iter().collect()
    };
    let mut lines: Vec<String> = vec![
        format!("Team {} ({}) — goal rev {}", state.id, state.status, state.goal.revision),
        format!("Goal: {}", state.goal.objective),
    ];
    if !state.goal.acceptance.is_empty() {
        lines.push(format!(
            "Acceptance: {}",
            state.goal.acceptance.join("; ")
        ));
    }
    let done = state.tasks.iter().filter(|t| t.status == "done").count();
    lines.push(format!("Progress: {}/{} done", done, state.tasks.len()));
    if state.members.is_empty() {
        lines.push("Members: (none)".to_string());
    } else {
        lines.push(format!(
            "Members: {}",
            state
                .members
                .iter()
                .map(|m| format!("{}:{}:{}", m.agent_id, m.role, m.status))
                .collect::<Vec<_>>()
                .join(", ")
        ));
    }
    lines.push("Tasks:".to_string());
    if tasks.is_empty() {
        lines.push("  (none)".to_string());
    } else {
        lines.push(tasks.iter().map(|t| team_fmt_task(t)).collect::<Vec<_>>().join("\n"));
    }
    lines.join("\n")
}

fn team_suggest_closest(value: &str, options: &[&str]) -> Option<String> {
    if value.is_empty() {
        return None;
    }
    let dist = |a: &str, b: &str| -> usize {
        let av: Vec<char> = a.chars().collect();
        let bv: Vec<char> = b.chars().collect();
        let mut dp: Vec<Vec<usize>> = (0..=av.len())
            .map(|i| {
                let mut row = vec![0usize; bv.len() + 1];
                row[0] = i;
                row
            })
            .collect();
        for j in 1..=bv.len() {
            dp[0][j] = j;
        }
        for i in 1..=av.len() {
            for j in 1..=bv.len() {
                dp[i][j] = if av[i - 1] == bv[j - 1] {
                    dp[i - 1][j - 1]
                } else {
                    (dp[i - 1][j]).min(dp[i][j - 1]).min(dp[i - 1][j - 1]) + 1
                };
            }
        }
        dp[av.len()][bv.len()]
    };
    let mut best: Option<(&str, usize)> = None;
    for opt in options {
        let score = dist(value, opt);
        match best {
            None => best = Some((opt, score)),
            Some((_, bs)) if score < bs => best = Some((opt, score)),
            _ => {}
        }
    }
    let (word, score) = best?;
    let threshold = 2.max(word.chars().count() / 3);
    if score <= threshold {
        Some(word.to_string())
    } else {
        None
    }
}

fn team_format_unknown_action(action: &str, valid: &[&str]) -> String {
    let joined = valid.join(", ");
    if action.is_empty() {
        return format!(
            "Error: Action parameter is required.\nFix: Use one of: {}",
            joined
        );
    }
    match team_suggest_closest(action, valid) {
        Some(s) => format!(
            "Error: Unknown action \"{}\".\nFix: Use action \"{}\". Valid actions: {}",
            action, s, joined
        ),
        None => format!(
            "Error: Unknown action \"{}\".\nFix: Use one of: {}",
            action, joined
        ),
    }
}

pub(crate) fn team_arg_string(args: &Value, key: &str) -> String {
    match args.get(key) {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Number(n)) => n.to_string(),
        Some(Value::Bool(b)) => b.to_string(),
        _ => String::new(),
    }
}

pub(crate) fn team_arg_string_array(args: &Value, key: &str) -> Option<Vec<String>> {
    args.get(key).and_then(|v| v.as_array()).map(|items| {
        items
            .iter()
            .filter_map(|x| match x {
                Value::String(s) => Some(s.clone()),
                Value::Number(n) => Some(n.to_string()),
                Value::Bool(b) => Some(b.to_string()),
                _ => None,
            })
            .collect()
    })
}

pub(crate) fn team_arg_i64(args: &Value, key: &str) -> Option<i64> {
    args.get(key).and_then(|v| {
        v.as_i64()
            .or_else(|| v.as_f64().map(|f| f.trunc() as i64))
    })
}

const TEAM_TASK_STATUSES: &[&str] = &[
    "pending",
    "claimed",
    "in_progress",
    "blocked",
    "review",
    "done",
    "cancelled",
];
const TEAM_MESSAGE_KINDS: &[&str] = &["note", "blocker", "handoff", "question"];

pub(crate) fn execute_team_create(req: &TurnRequest, args: &Value) -> (String, bool) {
    let actor = team_actor(req);
    if !actor.is_lead {
        return (
            "Error: team_create is restricted to the primary agent (lead).".to_string(),
            false,
        );
    }
    let objective = team_arg_string(args, "objective");
    let objective = objective.trim().to_string();
    if objective.is_empty() {
        return ("Error: objective is required.".to_string(), false);
    }
    let conn = match open_team_db() {
        Ok(c) => c,
        Err(e) => return (format!("Error creating team: {e}"), false),
    };
    let now = now_ms_i64();
    let input = TeamCreateInput {
        objective,
        acceptance: team_arg_string_array(args, "acceptance").unwrap_or_default(),
        non_goals: team_arg_string_array(args, "nonGoals").unwrap_or_default(),
        constraints: team_arg_string_array(args, "constraints").unwrap_or_default(),
        created_by: actor.agent_id.clone(),
        team_id: {
            let t = team_arg_string(args, "teamId");
            if t.is_empty() { None } else { Some(t) }
        },
        workspace: Some(actor.workspace.clone()),
        session_id: Some(actor.session_id.clone()),
    };
    match team_create_state(&conn, &input, now) {
        Err(e) => (format!("Error creating team: {e}"), false),
        Ok(state) => {
            let _ = team_join(
                &conn,
                &state.id,
                &actor.agent_id,
                "single",
                "lead",
                now,
                None,
            );
            team_bind_session(&actor.session_id, &state.id);
            let fresh = team_load_state(&conn, &state.id).unwrap_or(state.clone());
            let snapshot = team_build_snapshot(&fresh, Some(&actor.agent_id), None);
            (format!("Team \"{}\" created.\n{}", state.id, snapshot), false)
        }
    }
}

pub(crate) fn execute_team_goal(req: &TurnRequest, args: &Value) -> (String, bool) {
    let actor = team_actor(req);
    let action_raw = args.get("action");
    let action = match action_raw {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Number(n)) => n.to_string(),
        Some(Value::Bool(b)) => b.to_string(),
        _ => "get".to_string(),
    };
    let conn = match open_team_db() {
        Ok(c) => c,
        Err(e) => return (format!("Error: {e}"), false),
    };
    let explicit = {
        let t = team_arg_string(args, "teamId");
        if t.is_empty() { None } else { Some(t) }
    };
    let (team, team_id) = match team_resolve_or_error(&conn, &actor, explicit.as_deref()) {
        Ok(v) => v,
        Err(e) => return (format!("Error: {e}"), false),
    };
    if action == "get" {
        let goal = &team.goal;
        return (
            [
                format!(
                    "Team {} goal (revision {}, updated by {})",
                    team_id, goal.revision, goal.updated_by
                ),
                format!("Objective: {}", goal.objective),
                format!(
                    "Acceptance: {}",
                    if goal.acceptance.is_empty() {
                        "(none)".to_string()
                    } else {
                        goal.acceptance.join("; ")
                    }
                ),
                format!(
                    "Non-goals: {}",
                    if goal.non_goals.is_empty() {
                        "(none)".to_string()
                    } else {
                        goal.non_goals.join("; ")
                    }
                ),
                format!(
                    "Constraints: {}",
                    if goal.constraints.is_empty() {
                        "(none)".to_string()
                    } else {
                        goal.constraints.join("; ")
                    }
                ),
            ]
            .join("\n"),
            false,
        );
    }
    if action != "amend" {
        return (team_format_unknown_action(&action, &["get", "amend"]), false);
    }
    if !actor.is_lead {
        return (
            "Error: only the lead amends the shared goal. Report a blocker with team_message(kind:'blocker') instead."
                .to_string(),
            false,
        );
    }
    let Some(expected) = team_arg_i64(args, "expectedRevision") else {
        return (
            "Error: expectedRevision is required for amend. Read the goal first to avoid overwriting another writer."
                .to_string(),
            false,
        );
    };
    let now = now_ms_i64();
    let _ = team_touch_lead(&conn, &team_id, now);
    let objective = match args.get("objective") {
        Some(Value::String(s)) => Some(s.clone()),
        _ => None,
    };
    let (ok, reason, revision, current) = team_amend_goal(
        &conn,
        &team_id,
        objective,
        team_arg_string_array(args, "acceptance"),
        team_arg_string_array(args, "nonGoals"),
        team_arg_string_array(args, "constraints"),
        Some(expected),
        &actor.agent_id,
        now,
    );
    if !ok {
        return (
            match reason.as_deref() {
                Some("conflict") => format!(
                    "Error: goal revision conflict (expected {}, current {}). Re-read with team_goal(action:'get') and retry.",
                    expected,
                    current.unwrap_or(0)
                ),
                Some("paused") => {
                    "Error: team is paused. Resume it with team_resume first.".to_string()
                }
                Some("closed") => "Error: team is closed.".to_string(),
                Some("empty") => "Error: objective cannot be empty.".to_string(),
                other => format!("Error: cannot amend goal ({}).", other.unwrap_or("unknown")),
            },
            false,
        );
    }
    (
        format!("Goal amended to revision {}.", revision.unwrap_or(0)),
        false,
    )
}

pub(crate) fn execute_team_task(req: &TurnRequest, args: &Value) -> (String, bool) {
    let actor = team_actor(req);
    let action = match args.get("action") {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Number(n)) => n.to_string(),
        Some(Value::Bool(b)) => b.to_string(),
        _ => "list".to_string(),
    };
    let conn = match open_team_db() {
        Ok(c) => c,
        Err(e) => return (format!("Error: {e}"), false),
    };
    let explicit = {
        let t = team_arg_string(args, "teamId");
        if t.is_empty() { None } else { Some(t) }
    };
    let (team, team_id) = match team_resolve_or_error(&conn, &actor, explicit.as_deref()) {
        Ok(v) => v,
        Err(e) => return (format!("Error: {e}"), false),
    };
    let lead = actor.is_lead;
    let now = now_ms_i64();
    let result: Result<String, String> = (|| {
        if action == "list" {
            return Ok(team_fmt_board(&team, &actor.agent_id, !lead));
        }
        if action == "add" || action == "add_bulk" {
            if !lead {
                return Ok("Error: only the lead adds tasks to the shared board.".to_string());
            }
            let mut batch: Vec<TeamTaskInput> = Vec::new();
            if let Some(items) = args.get("tasks").and_then(|v| v.as_array()) {
                for t in items {
                    batch.push(TeamTaskInput {
                        title: t
                            .get("title")
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                            .to_string(),
                        description: t
                            .get("description")
                            .and_then(|v| v.as_str())
                            .map(|s| s.to_string()),
                        depends_on: t.get("dependsOn").and_then(|v| v.as_array()).map(|a| {
                            a.iter()
                                .filter_map(|x| x.as_str().map(|s| s.to_string()))
                                .collect()
                        }),
                        file_scope: t.get("fileScope").and_then(|v| v.as_array()).map(|a| {
                            a.iter()
                                .filter_map(|x| x.as_str().map(|s| s.to_string()))
                                .collect()
                        }),
                        acceptance: t.get("acceptance").and_then(|v| v.as_array()).map(|a| {
                            a.iter()
                                .filter_map(|x| x.as_str().map(|s| s.to_string()))
                                .collect()
                        }),
                    });
                }
            } else {
                batch.push(TeamTaskInput {
                    title: team_arg_string(args, "title"),
                    description: {
                        let d = team_arg_string(args, "description");
                        if d.is_empty() { None } else { Some(d) }
                    },
                    depends_on: team_arg_string_array(args, "dependsOn"),
                    file_scope: team_arg_string_array(args, "fileScope"),
                    acceptance: team_arg_string_array(args, "acceptance"),
                });
            }
            let valid: Vec<TeamTaskInput> = batch
                .into_iter()
                .filter(|t| !t.title.trim().is_empty())
                .collect();
            if valid.is_empty() {
                return Ok("Error: title is required for add.".to_string());
            }
            let _ = team_touch_lead(&conn, &team_id, now);
            let created = team_add_tasks(&conn, &team_id, &valid, &actor.agent_id, now)?;
            let lines: Vec<String> = created.iter().map(team_fmt_task).collect();
            return Ok(format!("Added {} task(s):\n{}", created.len(), lines.join("\n")));
        }
        if action == "remove" {
            if !lead {
                return Ok("Error: only the lead removes tasks.".to_string());
            }
            let ids: Vec<String> = match team_arg_string_array(args, "taskIds") {
                Some(v) => v,
                None => {
                    let one = team_arg_string(args, "taskId");
                    if one.is_empty() { Vec::new() } else { vec![one] }
                }
            };
            if ids.is_empty() {
                return Ok("Error: taskId or taskIds is required for remove.".to_string());
            }
            let removed: Vec<String> = ids
                .iter()
                .filter(|id| {
                    let ch = conn
                        .execute(
                            "DELETE FROM team_tasks WHERE team_id = ?1 AND id = ?2",
                            rusqlite::params![team_id, id.as_str()],
                        )
                        .unwrap_or(0);
                    if ch > 0 {
                        team_append_event(
                            &conn,
                            &team_id,
                            "task.removed",
                            &actor.agent_id,
                            &serde_json::json!({"taskId": id.as_str()}),
                            now,
                        );
                    }
                    ch > 0
                })
                .cloned()
                .collect();
            if removed.is_empty() {
                return Ok("Error: no matching task removed.".to_string());
            }
            return Ok(format!("Removed: {}", removed.join(", ")));
        }
        let task_id = team_arg_string(args, "taskId");
        if task_id.is_empty() {
            return Ok("Error: taskId is required for claim, update and release.".to_string());
        }
        if action == "claim" {
            let _ = team_ensure_member(&conn, &actor, &team);
            if lead {
                let _ = team_touch_lead(&conn, &team_id, now);
            }
            let max_members = team_max_members();
            let active_members: Vec<TeamMember> = {
                let mut v: Vec<TeamMember> = Vec::new();
                if let Ok(mut stmt) = conn.prepare(&format!(
                    "SELECT {TEAM_MEMBER_COLS} FROM team_members WHERE team_id = ?1 ORDER BY joined_at ASC"
                )) {
                    if let Ok(mut rows) = stmt.query(rusqlite::params![team_id]) {
                        while let Ok(Some(r)) = rows.next() {
                            if let Ok(m) = team_member_from_row(r) {
                                v.push(m);
                            }
                        }
                    }
                }
                v
            };
            let active_count = active_members
                .iter()
                .filter(|m| m.status == "active" || m.status == "idle")
                .count() as i64;
            let is_member = active_members
                .iter()
                .any(|m| m.agent_id == actor.agent_id && m.status != "left");
            if active_count >= max_members && !is_member {
                return Ok(format!(
                    "Error: team member limit reached ({}).",
                    max_members
                ));
            }
            let outcome = team_claim_task(
                &conn,
                &team_id,
                &task_id,
                &actor.agent_id,
                team_lease_ms(),
                now,
                4,
            );
            if outcome.ok {
                let task = outcome.task.clone().unwrap();
                return Ok(format!("Claimed {}:\n{}", task_id, team_fmt_task(&task)));
            }
            return Ok(match outcome.reason.as_deref() {
                Some("taken") => format!(
                    "Error: task {} is already claimed by {}. Re-read the board; do not retry blindly.",
                    task_id,
                    outcome.assignee.as_deref().unwrap_or("another member")
                ),
                Some("claim_cap") => format!(
                    "Error: {} tasks are already claimed on this board (concurrency cap 4). Finish or release one before claiming another.",
                    outcome.active_claims.unwrap_or(4)
                ),
                Some("exhausted") => format!(
                    "Error: task {} hit its attempt limit and is parked for the lead. Do not retry it; the lead must reset maxAttempts/status or replace the task.",
                    task_id
                ),
                Some("dependency") => format!(
                    "Error: blocked by unfinished dependencies: {}.",
                    outcome.blocking_deps.join(", ")
                ),
                Some("terminal") => format!(
                    "Error: task {} is already {}.",
                    task_id,
                    outcome
                        .task
                        .as_ref()
                        .map(|t| t.status.clone())
                        .unwrap_or_default()
                ),
                Some("scope_conflict") => format!(
                    "Error: task {} writes {} that task {} is already working in. Pick a task with a disjoint fileScope or wait for that one to finish.",
                    task_id,
                    outcome.conflict_path.as_deref().unwrap_or("a path"),
                    outcome.conflict_task_id.as_deref().unwrap_or("(in progress)")
                ),
                Some("not_member") => "Error: you are not a member of this team.".to_string(),
                Some("paused") => {
                    "Error: team is paused. Resume it with team_resume first.".to_string()
                }
                Some("closed") => "Error: team is closed.".to_string(),
                _ => format!("Error: task {} not found.", task_id),
            });
        }
        if action == "release" {
            let ok = team_release_task(&conn, &team_id, &task_id, &actor.agent_id, now);
            return Ok(if ok {
                format!("Released {} back to pending.", task_id)
            } else {
                format!(
                    "Error: {} is not claimed by you (or is already terminal).",
                    task_id
                )
            });
        }
        if action == "update" {
            let status_opt: Option<String> = args
                .get("status")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string());
            if let Some(st) = &status_opt {
                if !TEAM_TASK_STATUSES.contains(&st.as_str()) {
                    return Ok(team_format_unknown_action(st, TEAM_TASK_STATUSES));
                }
            }
            if matches!(status_opt.as_deref(), Some("claimed") | Some("in_progress")) {
                let _ = team_ensure_member(&conn, &actor, &team);
            }
            let Some(existing) = team_get_task(&conn, &team_id, &task_id) else {
                return Ok(format!("Error: task {} not found.", task_id));
            };
            let patch = TeamTaskPatch {
                status: status_opt.clone(),
                title: match args.get("title") {
                    Some(Value::String(s)) => Some(s.clone()),
                    _ => None,
                },
                description: match args.get("description") {
                    Some(Value::String(s)) => Some(s.clone()),
                    _ => None,
                },
                evidence: team_arg_string_array(args, "evidence"),
                blockers: team_arg_string_array(args, "blockers"),
                add_evidence: team_arg_string_array(args, "addEvidence"),
                add_blockers: team_arg_string_array(args, "addBlockers"),
                acceptance: team_arg_string_array(args, "acceptance"),
                file_scope: team_arg_string_array(args, "fileScope"),
                expected_revision: team_arg_i64(args, "expectedRevision"),
            };
            let outcome = team_update_task(
                &conn,
                &team_id,
                &task_id,
                &patch,
                &actor.agent_id,
                lead,
                team_lease_ms(),
                now,
            );
            if outcome.ok {
                let task = outcome.task.clone().unwrap();
                return Ok(format!("Updated {}:\n{}", task_id, team_fmt_task(&task)));
            }
            return Ok(match outcome.reason.as_deref() {
                Some("forbidden") => {
                    if existing.status == "review" && status_opt.as_deref() == Some("done") {
                        format!(
                            "Error: task {} is in review and only the lead may accept it as done.",
                            task_id
                        )
                    } else {
                        format!(
                            "Error: task {} is not assigned to you; ask the lead or claim a pending task.",
                            task_id
                        )
                    }
                }
                Some("conflict") => format!(
                    "Error: task revision conflict (current {}). Re-read the board and retry.",
                    outcome.current_revision.unwrap_or(0)
                ),
                Some("invalid_status") => {
                    "Error: status 'done' requires at least one evidence entry (file:line or command output)."
                        .to_string()
                }
                _ => format!("Error: task {} not found.", task_id),
            });
        }
        Ok(team_format_unknown_action(
            &action,
            &["add", "add_bulk", "list", "claim", "update", "release", "remove"],
        ))
    })();
    match result {
        Ok(text) => (text, false),
        Err(e) => (format!("Error: {e}"), false),
    }
}

pub(crate) fn execute_team_status(req: &TurnRequest, args: &Value) -> (String, bool) {
    let actor = team_actor(req);
    let conn = match open_team_db() {
        Ok(c) => c,
        Err(e) => return (format!("Error: {e}"), false),
    };
    let now = now_ms_i64();
    let _ = team_sweep_stale_teams(&conn, now, 3_600_000);
    if args.get("allTeams").and_then(|v| v.as_bool()).unwrap_or(false) {
        let teams = team_list_summaries(&conn, Some(&actor.workspace), None);
        if teams.is_empty() {
            return ("No teams.".to_string(), false);
        }
        let lines: Vec<String> = teams
            .iter()
            .map(|t| {
                format!(
                    "- {} ({}) {}/{} done, {} member(s): {}",
                    t.id, t.status, t.tasks_done, t.tasks_total, t.members, t.objective
                )
            })
            .collect();
        return (lines.join("\n"), false);
    }
    let explicit = {
        let t = team_arg_string(args, "teamId");
        if t.is_empty() { None } else { Some(t) }
    };
    let (team, team_id) = match team_resolve_or_error(&conn, &actor, explicit.as_deref()) {
        Ok(v) => v,
        Err(e) => return (format!("Error: {e}"), false),
    };
    if actor.is_lead {
        let _ = team_touch_lead(&conn, &team_id, now);
    }
    let detail = {
        let d = team_arg_string(args, "detail");
        if d.is_empty() { "board".to_string() } else { d }
    };
    let stall_block = {
        let mut stalled: Vec<(String, String, Option<String>, i64)> = Vec::new();
        if let Ok(mut stmt) = conn.prepare(
            "SELECT id, status, assignee, updated_at FROM team_tasks WHERE team_id = ?1 AND status NOT IN ('done','cancelled') ORDER BY updated_at ASC",
        ) {
            if let Ok(mut rows) = stmt.query(rusqlite::params![team_id]) {
                while let Ok(Some(r)) = rows.next() {
                    let updated: i64 = r.get(3).unwrap_or(0);
                    if now - updated >= 600_000 {
                        stalled.push((
                            r.get::<_, String>(0).unwrap_or_default(),
                            r.get::<_, String>(1).unwrap_or_default(),
                            r.get::<_, Option<String>>(2).ok().flatten(),
                            now - updated,
                        ));
                    }
                }
            }
        }
        if stalled.is_empty() {
            String::new()
        } else {
            let lines: Vec<String> = stalled
                .iter()
                .map(|(tid, st, who, idle)| {
                    let mins = (idle_ms_round(*idle) as f64 / 60_000.0).round() as i64;
                    match who {
                        Some(w) => format!("- {} {} ({}) idle {}m", tid, st, w, mins),
                        None => format!("- {} {} idle {}m", tid, st, mins),
                    }
                })
                .collect();
            format!("\nStalled tasks (no board change recently):\n{}", lines.join("\n"))
        }
    };
    if detail == "summary" {
        let done = team.tasks.iter().filter(|t| t.status == "done").count();
        let members = team.members.iter().filter(|m| m.status != "left").count();
        return (
            format!(
                "Team {} ({}) goal rev {}: {}\nTasks {}/{} done; members {}{}",
                team.id,
                team.status,
                team.goal.revision,
                team.goal.objective,
                done,
                team.tasks.len(),
                members,
                stall_block
            ),
            false,
        );
    }
    if detail == "timeline" {
        let events = team_list_events(&conn, &team_id, 0, 60);
        let rendered: Vec<String> = events
            .iter()
            .map(|e| {
                let mut fields: Vec<String> = Vec::new();
                for key in ["taskId", "status", "reason", "parked", "outcome"] {
                    if let Some(v) = e.payload.get(key) {
                        if !v.is_null() {
                            fields.push(format!("{}={}", key, team_loose_value(v)));
                        }
                    }
                }
                let f = fields.join(" ");
                if f.is_empty() {
                    format!("- #{} {} {} by {}", e.seq, e.iso, e.kind, e.agent_id)
                } else {
                    format!("- #{} {} {} by {} | {}", e.seq, e.iso, e.kind, e.agent_id, f)
                }
            })
            .collect();
        return (
            format!(
                "Team {} timeline ({} events):\n{}{}",
                team_id,
                events.len(),
                rendered.join("\n"),
                stall_block
            ),
            false,
        );
    }
    let board = format!("{}{}", team_fmt_board(&team, &actor.agent_id, false), stall_block);
    if detail != "full" {
        return (board, false);
    }
    let events = team_list_events(&conn, &team_id, 0, 40);
    let ev_lines: Vec<String> = events
        .iter()
        .map(|e| format!("- #{} {} by {}", e.seq, e.kind, e.agent_id))
        .collect();
    (
        format!("{}\nRecent events:\n{}", board, ev_lines.join("\n")),
        false,
    )
}

fn idle_ms_round(v: i64) -> i64 {
    v
}

pub(crate) fn team_loose_value(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => n.to_string(),
        other => other.to_string(),
    }
}

fn team_list_events(conn: &Connection, team_id: &str, since: i64, max: i64) -> Vec<TeamEvent> {
    let capped = max.clamp(1, 200);
    let mut out: Vec<TeamEvent> = Vec::new();
    if let Ok(mut stmt) = conn.prepare(&format!(
        "SELECT {TEAM_EVENT_COLS} FROM team_events WHERE team_id = ?1 AND seq > ?2 ORDER BY seq ASC LIMIT ?3"
    )) {
        if let Ok(mut rows) = stmt.query(rusqlite::params![team_id, since, capped]) {
            while let Ok(Some(r)) = rows.next() {
                if let Ok(e) = team_event_from_row(r) {
                    out.push(e);
                }
            }
        }
    }
    out
}

pub(crate) fn execute_team_message(req: &TurnRequest, args: &Value) -> (String, bool) {
    let actor = team_actor(req);
    let conn = match open_team_db() {
        Ok(c) => c,
        Err(e) => return (format!("Error: {e}"), false),
    };
    let explicit = {
        let t = team_arg_string(args, "teamId");
        if t.is_empty() { None } else { Some(t) }
    };
    let (team, team_id) = match team_resolve_or_error(&conn, &actor, explicit.as_deref()) {
        Ok(v) => v,
        Err(e) => return (format!("Error: {e}"), false),
    };
    let kind = match args.get("kind") {
        Some(Value::String(s)) => s.clone(),
        _ => "note".to_string(),
    };
    if !TEAM_MESSAGE_KINDS.contains(&kind.as_str()) {
        return (team_format_unknown_action(&kind, TEAM_MESSAGE_KINDS), false);
    }
    let _ = team_ensure_member(&conn, &actor, &team);
    let now = now_ms_i64();
    let body_raw = team_arg_string(args, "message");
    let body: String = body_raw.trim().chars().take(500).collect();
    if body.is_empty() {
        return ("Error: message is empty.".to_string(), false);
    }
    let to_raw = team_arg_string(args, "to");
    let to = if to_raw.trim().is_empty() {
        "broadcast".to_string()
    } else {
        to_raw.trim().to_string()
    };
    team_append_event(
        &conn,
        &team_id,
        "message",
        &actor.agent_id,
        &serde_json::json!({"to": to, "kind": kind, "message": body}),
        now,
    );
    let seq: i64 = conn
        .query_row(
            "SELECT seq FROM team_events WHERE team_id = ?1 ORDER BY seq DESC LIMIT 1",
            rusqlite::params![team_id],
            |r| r.get::<_, i64>(0),
        )
        .unwrap_or(0);
    (
        format!(
            "Posted #{} ({}). Non-blocking; peers read it with team_inbox.",
            seq, kind
        ),
        false,
    )
}

pub(crate) fn execute_team_inbox(req: &TurnRequest, args: &Value) -> (String, bool) {
    let actor = team_actor(req);
    let conn = match open_team_db() {
        Ok(c) => c,
        Err(e) => return (format!("Error: {e}"), false),
    };
    let explicit = {
        let t = team_arg_string(args, "teamId");
        if t.is_empty() { None } else { Some(t) }
    };
    let (_team, team_id) = match team_resolve_or_error(&conn, &actor, explicit.as_deref()) {
        Ok(v) => v,
        Err(e) => return (format!("Error: {e}"), false),
    };
    let cursor = match team_arg_i64(args, "since") {
        Some(n) => n,
        None => conn
            .query_row(
                "SELECT last_seen_seq FROM team_members WHERE team_id = ?1 AND agent_id = ?2",
                rusqlite::params![team_id, actor.agent_id],
                |r| r.get::<_, i64>(0),
            )
            .unwrap_or(0),
    };
    let max = team_arg_i64(args, "max").unwrap_or(50);
    let events = team_list_events(&conn, &team_id, cursor, max);
    let include_all = args.get("all").and_then(|v| v.as_bool()).unwrap_or(false);
    let relevant: Vec<&TeamEvent> = events
        .iter()
        .filter(|e| {
            include_all
                || matches!(
                    e.kind.as_str(),
                    "message" | "goal.updated" | "task.reclaimed" | "team.closed"
                )
        })
        .collect();
    if relevant.is_empty() {
        return ("No new team events.".to_string(), false);
    }
    let last = relevant[relevant.len() - 1].seq;
    let _ = conn.execute(
        "UPDATE team_members SET last_seen_seq = ?1 WHERE team_id = ?2 AND agent_id = ?3 AND last_seen_seq < ?1",
        rusqlite::params![last, team_id, actor.agent_id],
    );
    let lines: Vec<String> = relevant
        .iter()
        .map(|e| {
            let body = match e.payload.get("message") {
                Some(Value::String(s)) => format!(" {}", s),
                _ => match e.payload.get("taskId") {
                    Some(v) if !v.is_null() => format!(" {}", team_loose_value(v)),
                    _ => String::new(),
                },
            };
            format!("#{} {} {}{}", e.seq, e.kind, e.agent_id, body)
        })
        .collect();
    (lines.join("\n"), false)
}

pub(crate) fn execute_team_leave(req: &TurnRequest, args: &Value) -> (String, bool) {
    let actor = team_actor(req);
    let conn = match open_team_db() {
        Ok(c) => c,
        Err(e) => return (format!("Error: {e}"), false),
    };
    let explicit = {
        let t = team_arg_string(args, "teamId");
        if t.is_empty() { None } else { Some(t) }
    };
    let (_team, team_id) = match team_resolve_or_error(&conn, &actor, explicit.as_deref()) {
        Ok(v) => v,
        Err(e) => return (format!("Error: {e}"), false),
    };
    let released = team_leave(&conn, &team_id, &actor.agent_id, now_ms_i64());
    if released.is_empty() {
        (format!("Left team {}. No held tasks.", team_id), false)
    } else {
        (
            format!("Left team {}. Released: {}.", team_id, released.join(", ")),
            false,
        )
    }
}

pub(crate) fn execute_team_close(req: &TurnRequest, args: &Value) -> (String, bool) {
    let actor = team_actor(req);
    if !actor.is_lead {
        return ("Error: only the lead closes the team.".to_string(), false);
    }
    let conn = match open_team_db() {
        Ok(c) => c,
        Err(e) => return (format!("Error: {e}"), false),
    };
    let explicit = {
        let t = team_arg_string(args, "teamId");
        if t.is_empty() { None } else { Some(t) }
    };
    let (team, team_id) = match team_resolve_or_error(&conn, &actor, explicit.as_deref()) {
        Ok(v) => v,
        Err(e) => return (format!("Error: {e}"), false),
    };
    let open: Vec<&TeamTask> = team
        .tasks
        .iter()
        .filter(|t| t.status != "done" && t.status != "cancelled")
        .collect();
    let outcome = if team_arg_string(args, "outcome") == "aborted" {
        "aborted"
    } else {
        "completed"
    };
    if outcome == "completed" && !open.is_empty() {
        let listing: Vec<String> = open
            .iter()
            .map(|t| format!("{}:{}", t.id, t.status))
            .collect();
        return (
            format!(
                "Error: {} task(s) are still open ({}). Finish or cancel them, or close with outcome:'aborted'.",
                open.len(),
                listing.join(", ")
            ),
            false,
        );
    }
    let ok = team_set_status(
        &conn,
        &team_id,
        &actor.agent_id,
        "'open', 'paused'",
        "closed",
        "team.closed",
        &serde_json::json!({"outcome": outcome}),
        now_ms_i64(),
    );
    if !ok {
        return ("Error: team not found or already closed.".to_string(), false);
    }
    let unclaimed = team
        .tasks
        .iter()
        .filter(|t| {
            matches!(
                t.status.as_str(),
                "pending" | "claimed" | "in_progress" | "blocked" | "review"
            )
        })
        .count();
    (
        format!(
            "Team {} closed ({}). Unfinished non-terminal tasks: {}.",
            team_id, outcome, unclaimed
        ),
        false,
    )
}

pub(crate) fn execute_team_pause(req: &TurnRequest, args: &Value) -> (String, bool) {
    let actor = team_actor(req);
    if !actor.is_lead {
        return ("Error: only the lead pauses the team.".to_string(), false);
    }
    let conn = match open_team_db() {
        Ok(c) => c,
        Err(e) => return (format!("Error: {e}"), false),
    };
    let explicit_trim = team_arg_string(args, "teamId");
    let explicit = if explicit_trim.trim().is_empty() {
        None
    } else {
        Some(explicit_trim.trim().to_string())
    };
    let Some(team_id) = team_resolve_id(
        &conn,
        explicit.as_deref(),
        &actor.workspace,
        &actor.session_id,
        actor.sticky.as_deref(),
        "open",
    ) else {
        return (
            "Error: No open team to pause. Create one with team_create(objective:'...') first."
                .to_string(),
            false,
        );
    };
    // Paused boards are not "open" resolvable, but an explicit/sticky id may
    // name one; reproduce the already-paused branch via direct lookup.
    let team = match team_get_for_workspace(&conn, &team_id, Some(&actor.workspace), now_ms_i64()) {
        Some(t) => t,
        None => {
            return (
                format!("Error: Team \"{}\" not found for this workspace.", team_id),
                false,
            )
        }
    };
    if team.status == "paused" {
        return (format!("Team {} is already paused.", team_id), false);
    }
    if team.status != "open" {
        return (format!("Error: Team \"{}\" is closed.", team_id), false);
    }
    let ok = team_set_status(
        &conn,
        &team_id,
        &actor.agent_id,
        "'open'",
        "paused",
        "team.paused",
        &serde_json::json!({}),
        now_ms_i64(),
    );
    if !ok {
        return ("Error: team not found or not open.".to_string(), false);
    }
    (
        format!(
            "Team {} paused. Workers keep their claims; resume with team_resume.",
            team_id
        ),
        false,
    )
}

pub(crate) fn execute_team_resume(req: &TurnRequest, args: &Value) -> (String, bool) {
    let actor = team_actor(req);
    if !actor.is_lead {
        return ("Error: only the lead resumes the team.".to_string(), false);
    }
    let conn = match open_team_db() {
        Ok(c) => c,
        Err(e) => return (format!("Error: {e}"), false),
    };
    let explicit_trim = team_arg_string(args, "teamId");
    let explicit = if explicit_trim.trim().is_empty() {
        None
    } else {
        Some(explicit_trim.trim().to_string())
    };
    let Some(team_id) = team_resolve_id(
        &conn,
        explicit.as_deref(),
        &actor.workspace,
        &actor.session_id,
        actor.sticky.as_deref(),
        "paused",
    ) else {
        return ("Error: No paused team to resume.".to_string(), false);
    };
    let team = match team_get_for_workspace(&conn, &team_id, Some(&actor.workspace), now_ms_i64()) {
        Some(t) => t,
        None => {
            return (
                format!("Error: Team \"{}\" not found for this workspace.", team_id),
                false,
            )
        }
    };
    if team.status == "open" {
        return (format!("Team {} is not paused (already open).", team_id), false);
    }
    if team.status != "paused" {
        return (format!("Error: Team \"{}\" is closed.", team_id), false);
    }
    let ok = team_set_status(
        &conn,
        &team_id,
        &actor.agent_id,
        "'paused'",
        "open",
        "team.resumed",
        &serde_json::json!({}),
        now_ms_i64(),
    );
    if !ok {
        return ("Error: team not found or not paused.".to_string(), false);
    }
    (format!("Team {} resumed.", team_id), false)
}

// ─── Subagent team lifecycle (U91/U94) ───────────────────────────────────────
// Ports the push half of `src/core/team/` into the Core: a team-bound subagent
// claims one board task at spawn (teamAssignment.ts), executes only that task's
// write scope (teamFileScope.ts), settles the task when it reports
// (teamSettlement.ts), receives unread board traffic while it runs
// (teamInboxPump.ts) and leaves the board on finish.

/// TS `DEFAULT_MAX_ACTIVE_CLAIMS`: safety ceiling, not a tuning knob.
const TEAM_MAX_ACTIVE_CLAIMS: i64 = 4;
const TEAM_SETTLEMENT_MAX_EXCERPT: usize = 400;
const TEAM_MAX_INBOX_NUDGE_CHARS: usize = 1_500;
const TEAM_MAX_MESSAGE_CHARS: usize = 500;
const TEAM_INBOX_DEFAULT_MAX_MESSAGES: i64 = 5;

/// What a spawned worker owns; the caller keeps it for settlement at finish.
#[derive(Clone, Debug)]
pub(crate) struct TeamSpawnBinding {
    pub(crate) team_id: String,
    pub(crate) task_id: String,
    /// Write scope declared by the claimed board task (authoritative contract).
    pub(crate) task_scope: Vec<String>,
    pub(crate) lease_ms: i64,
    /// Rendered `# TEAM CONTEXT` snapshot for the worker prompt.
    pub(crate) snapshot: String,
}

/// One unread board message in the shape the inbox nudge renders.
pub(crate) struct TeamInboxMessage {
    pub(crate) agent_id: String,
    pub(crate) kind: String,
    pub(crate) body: String,
}

/// Result of intersecting the spawn scope with the claimed task's scope.
#[allow(dead_code)] // `narrowed`/`dropped` are diagnostic; tests assert on them.
pub(crate) struct NarrowedFileScope {
    pub(crate) scope: Vec<String>,
    pub(crate) narrowed: bool,
    pub(crate) dropped: Vec<String>,
}

fn team_chars_take(text: &str, max: usize) -> String {
    if text.chars().count() <= max {
        text.to_string()
    } else {
        text.chars().take(max).collect()
    }
}

/// Collapses every whitespace run to one space and trims the ends.
fn team_collapse_ws(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut pending_space = false;
    for ch in text.chars() {
        if ch.is_whitespace() {
            pending_space = !out.is_empty();
            continue;
        }
        if pending_space {
            out.push(' ');
            pending_space = false;
        }
        out.push(ch);
    }
    out
}

/// TS `settlementExcerpt`: the report as one evidence-sized line.
fn team_settlement_excerpt(report: Option<&str>) -> String {
    team_chars_take(&team_collapse_ws(report.unwrap_or("")), TEAM_SETTLEMENT_MAX_EXCERPT)
}

/// Splits one report line into `(label, value)` the way the TS status/evidence
/// matchers do: optional list bullet, optional bold markers, `:` or `=`.
fn team_labeled_line(raw: &str) -> Option<(String, String)> {
    let mut line = raw.trim();
    if line.is_empty() {
        return None;
    }
    if let Some(rest) = line.strip_prefix("- ").or_else(|| line.strip_prefix("* ")) {
        line = rest.trim();
    }
    if let Some(rest) = line.strip_prefix("**") {
        line = rest;
    }
    let (label_raw, rest) = line
        .split_once(':')
        .or_else(|| line.split_once('='))?;
    let label = label_raw.trim().trim_matches('*').trim().to_lowercase();
    if label.is_empty() {
        return None;
    }
    let value = rest.trim_start();
    let value = value.strip_prefix("**").unwrap_or(value).trim_start();
    Some((label, value.to_string()))
}

fn team_report_status_value(report: &str) -> Option<String> {
    for raw in report.lines() {
        if let Some((label, value)) = team_labeled_line(raw) {
            if label != "status" {
                continue;
            }
            let picked: String = value
                .chars()
                .take_while(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
                .collect();
            if !picked.is_empty() {
                return Some(picked.to_lowercase());
            }
        }
    }
    None
}

fn team_report_failed_verification(report: &str) -> bool {
    report.lines().any(|raw| {
        let Some((label, value)) = team_labeled_line(raw) else {
            return false;
        };
        let v = value.to_lowercase();
        match label.as_str() {
            "verification" => v.starts_with("false") || v.starts_with("failed") || v.starts_with('❌'),
            "tests" => v.starts_with("failed") || v.starts_with("failing"),
            _ => false,
        }
    })
}

/// TS `classifyDelegationReport`: what a worker's report actually claims.
/// A report without a recognised `Status:` line is unverified, never success.
pub(crate) fn team_classify_report_outcome(report: &str) -> &'static str {
    if report.trim().is_empty() {
        return "unverified";
    }
    match team_report_status_value(report).as_deref() {
        Some("cancelled") | Some("canceled") => return "cancelled",
        Some("blocked") => return "blocked",
        Some("partial") | Some("incomplete") => return "partial",
        Some("failed") | Some("error") => return "failed",
        _ => {}
    }
    if team_report_failed_verification(report) {
        return "failed";
    }
    match team_report_status_value(report).as_deref() {
        Some("completed") | Some("complete") | Some("success") | Some("succeeded") => "completed",
        _ => "unverified",
    }
}

fn team_trim_evidence_value(value: &str) -> String {
    value
        .trim_start_matches('*')
        .trim_end_matches('*')
        .trim()
        .to_string()
}

fn team_has_usable_evidence_line(report: &str) -> bool {
    report.lines().any(|line| {
        let mut s = line.trim_start();
        if let Some(rest) = s.strip_prefix("- ").or_else(|| s.strip_prefix("* ")) {
            s = rest.trim_start();
        }
        if let Some(rest) = s.strip_prefix("**") {
            s = rest;
        }
        let lower = s.to_ascii_lowercase();
        let rest = ["verification", "evidence", "tests"]
            .iter()
            .find_map(|key| {
                if !lower.starts_with(key) {
                    return None;
                }
                let mut after = s[key.len()..].trim_start();
                if let Some(r) = after.strip_prefix("**") {
                    after = r.trim_start();
                }
                after.strip_prefix(':').or_else(|| after.strip_prefix('='))
            });
        let Some(raw) = rest else {
            return false;
        };
        let value = team_trim_evidence_value(raw);
        !value.is_empty()
            && !matches!(value.to_ascii_lowercase().as_str(), "n/a" | "na" | "none")
    })
}

fn team_has_explicit_build_or_test_result(report: &str) -> bool {
    report.lines().any(|line| {
        let mut s = line.trim_start();
        if let Some(rest) = s.strip_prefix("- ").or_else(|| s.strip_prefix("* ")) {
            s = rest.trim_start();
        }
        if let Some(rest) = s.strip_prefix("**") {
            s = rest;
        }
        let lower = s.to_ascii_lowercase();
        let rest = ["build", "tests"].iter().find_map(|key| {
            if !lower.starts_with(key) {
                return None;
            }
            let mut after = s[key.len()..].trim_start();
            if let Some(r) = after.strip_prefix("**") {
                after = r.trim_start();
            }
            after.strip_prefix(':').or_else(|| after.strip_prefix('='))
        });
        let Some(raw) = rest else {
            return false;
        };
        let value = raw
            .trim_start()
            .trim_start_matches('*')
            .to_ascii_lowercase();
        ["passed", "failed", "pass", "fail", "passing", "failing"]
            .iter()
            .any(|word| {
                value.starts_with(word)
                    && value[word.len()..]
                        .chars()
                        .next()
                        .is_none_or(|c| !c.is_ascii_alphanumeric() && c != '_')
            })
    })
}

fn team_has_path_line_reference(report: &str) -> bool {
    let bytes = report.as_bytes();
    for (idx, &b) in bytes.iter().enumerate() {
        if b != b':' {
            continue;
        }
        if idx + 1 >= bytes.len() || !bytes[idx + 1].is_ascii_digit() {
            continue;
        }
        let mut start = idx;
        while start > 0 {
            let c = bytes[start - 1];
            if c.is_ascii_alphanumeric() || matches!(c, b'_' | b'.' | b'/' | b'\\' | b'-') {
                start -= 1;
            } else {
                break;
            }
        }
        let token = &report[start..idx];
        if let Some(dot) = token.rfind('.') {
            let before = &token[..dot];
            let ext = &token[dot + 1..];
            if !before.is_empty()
                && !ext.is_empty()
                && ext.bytes().all(|c| c.is_ascii_alphanumeric())
            {
                return true;
            }
        }
    }
    false
}

fn team_has_fenced_command_output(report: &str) -> bool {
    let mut rest = report;
    while let Some(open) = rest.find("```") {
        let after_open = &rest[open + 3..];
        let Some(nl) = after_open.find('\n') else {
            return false;
        };
        let body_start = &after_open[nl + 1..];
        let Some(close) = body_start.find("```") else {
            return false;
        };
        if body_start[..close].lines().any(|l| !l.trim().is_empty()) {
            return true;
        }
        rest = &body_start[close + 3..];
    }
    false
}

/// TS `verifyDelegationCompletion`: a "completed" report must carry
/// re-checkable evidence (evidence line, path:line, build/test result, or
/// non-empty fenced output).
pub(crate) fn team_verify_delegation_completion(report: &str) -> &'static str {
    if report.trim().is_empty() {
        return "unverified";
    }
    if team_classify_report_outcome(report) != "completed" {
        return "not_completed";
    }
    if team_has_usable_evidence_line(report)
        || team_has_path_line_reference(report)
        || team_has_explicit_build_or_test_result(report)
        || team_has_fenced_command_output(report)
    {
        "verified"
    } else {
        "unverified"
    }
}

/// Classify a delegation report and downgrade bare `"completed"` claims lacking
/// re-checkable evidence to `"unverified"` (matching TS `finalizeSuccess`).
pub(crate) fn team_verified_report_outcome(report: &str) -> &'static str {
    let outcome = team_classify_report_outcome(report);
    if outcome == "completed" && team_verify_delegation_completion(report) != "verified" {
        "unverified"
    } else {
        outcome
    }
}

/// TS `normalizeScopeEntries`: slashes, trailing separators, duplicates.
pub(crate) fn team_normalize_scope_entries(entries: &[String]) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for raw in entries {
        let mut value = raw.trim().replace('\\', "/");
        while value.ends_with('/') {
            value.pop();
        }
        if value.is_empty() {
            continue;
        }
        if !out.iter().any(|e| e == &value) {
            out.push(value);
        }
    }
    out
}

/// The literal prefix of a glob: `src/core/**` → `src/core`.
fn team_scope_root(pattern: &str) -> String {
    match pattern.find(['*', '?']) {
        Some(idx) => {
            let mut root = pattern[..idx].to_string();
            while root.ends_with('/') {
                root.pop();
            }
            root
        }
        None => pattern.to_string(),
    }
}

/// TS `covers`: true when every path matched by `inner` also matches `outer`.
fn team_scope_covers(outer: &str, inner: &str) -> bool {
    if inner == outer {
        return true;
    }
    let root = team_scope_root(outer);
    if !root.is_empty() && (inner == root || inner.starts_with(&format!("{root}/"))) {
        return true;
    }
    inner.starts_with(&format!("{outer}/"))
}

/// TS `narrowFileScope`: neither scope may widen the other. A disjoint pair
/// keeps the explicit spawn scope (never widen the parent grant).
pub(crate) fn narrow_file_scope(
    explicit: &[String],
    task_scope: &[String],
) -> NarrowedFileScope {
    let explicit_list = team_normalize_scope_entries(explicit);
    let task_list = team_normalize_scope_entries(task_scope);
    if task_list.is_empty() {
        return NarrowedFileScope {
            scope: explicit_list,
            narrowed: false,
            dropped: Vec::new(),
        };
    }
    if explicit_list.is_empty() {
        return NarrowedFileScope {
            scope: task_list,
            narrowed: false,
            dropped: Vec::new(),
        };
    }
    let mut picked: Vec<String> = Vec::new();
    for entry in &explicit_list {
        if task_list.iter().any(|task| team_scope_covers(task, entry)) {
            picked.push(entry.clone());
            continue;
        }
        // The explicit entry is broader than the task scope: narrow it to task.
        let narrowed_to: Vec<String> = task_list
            .iter()
            .filter(|task| team_scope_covers(entry, task))
            .cloned()
            .collect();
        if !narrowed_to.is_empty() {
            picked.extend(narrowed_to);
        }
    }
    let scope = team_normalize_scope_entries(&picked);
    if scope.is_empty() {
        return NarrowedFileScope {
            scope: explicit_list,
            narrowed: false,
            dropped: Vec::new(),
        };
    }
    let dropped: Vec<String> = explicit_list
        .iter()
        .filter(|entry| !scope.iter().any(|s| s == *entry))
        .cloned()
        .collect();
    NarrowedFileScope {
        narrowed: !dropped.is_empty(),
        scope,
        dropped,
    }
}

/// TS `renderFileScopeBlock`: the enforced-scope block of a worker prompt.
pub(crate) fn render_file_scope_block(scope: &[String], task_scoped: bool) -> String {
    if scope.is_empty() {
        return String::new();
    }
    let origin = if task_scoped {
        "This scope comes from the board task you claimed; it is enforced by the tool executor."
    } else {
        "This scope comes from the delegation request; it is enforced by the tool executor."
    };
    let mut out = String::from("## FILE SCOPE (Enforced)\nYou may ONLY read/modify files matching these paths:\n");
    for entry in scope {
        out.push_str(&format!("  - {entry}\n"));
    }
    out.push_str(origin);
    out.push('\n');
    out.push_str("If a file outside this scope needs modification: STOP and report to parent. Do NOT edit it.\n\n---\n\n");
    out
}

fn team_renew_lease_on(
    conn: &Connection,
    team_id: &str,
    agent_id: &str,
    lease_ms: i64,
    now: i64,
) -> Vec<String> {
    let lease = lease_ms.clamp(30_000, 3_600_000);
    let mut ids: Vec<String> = Vec::new();
    if let Ok(mut stmt) = conn.prepare(
        "SELECT id FROM team_tasks WHERE team_id = ?1 AND assignee = ?2 AND status IN ('claimed','in_progress','blocked','review')",
    ) {
        if let Ok(mut rows) = stmt.query(rusqlite::params![team_id, agent_id]) {
            while let Ok(Some(r)) = rows.next() {
                ids.push(r.get::<_, String>(0).unwrap_or_default());
            }
        }
    }
    let mut renewed: Vec<String> = Vec::new();
    for id in &ids {
        let changes = conn
            .execute(
                "UPDATE team_tasks SET lease_expires_at = ?1 WHERE team_id = ?2 AND id = ?3 AND assignee = ?4",
                rusqlite::params![now + lease, team_id, id, agent_id],
            )
            .unwrap_or(0);
        if changes > 0 {
            renewed.push(id.clone());
        }
    }
    renewed
}

/// Wall-clock lease renewal for a running worker (heartbeat tick).
pub(crate) fn team_renew_lease(team_id: &str, agent_id: &str, lease_ms: i64) -> Vec<String> {
    let Ok(conn) = open_team_db() else {
        return Vec::new();
    };
    team_renew_lease_on(&conn, team_id, agent_id, lease_ms, now_ms_i64())
}

pub(crate) fn team_count_active_claims(conn: &Connection, team_id: &str) -> i64 {
    conn.query_row(
        "SELECT COUNT(*) FROM team_tasks WHERE team_id = ?1 AND status IN ('claimed','in_progress','blocked','review')",
        rusqlite::params![team_id],
        |r| r.get::<_, i64>(0),
    )
    .unwrap_or(0)
}

fn team_claim_failure_message(requested_task_id: &str, claim: &TeamClaimOutcome) -> String {
    let held = match &claim.assignee {
        Some(a) => format!(", held by {a}"),
        None => String::new(),
    };
    let reason = claim
        .reason
        .clone()
        .unwrap_or_else(|| "rejected".to_string());
    format!(
        "cannot claim task \"{requested_task_id}\" for this subagent ({reason}{held})."
    )
}

/// TS `assignTeamWorkerTask`: claim the task the lead named, otherwise the
/// oldest pending task that is claimable right now. Never starts a worker that
/// has no job.
fn team_assign_worker_task(
    conn: &Connection,
    team_id: &str,
    agent_id: &str,
    lease_ms: i64,
    now: i64,
    requested_task_id: Option<&str>,
) -> Result<String, String> {
    if let Some(requested) = requested_task_id.map(str::trim).filter(|s| !s.is_empty()) {
        let claim = team_claim_task(
            conn,
            team_id,
            requested,
            agent_id,
            lease_ms,
            now,
            TEAM_MAX_ACTIVE_CLAIMS,
        );
        return if claim.ok {
            Ok(requested.to_string())
        } else {
            Err(team_claim_failure_message(requested, &claim))
        };
    }
    let mut pending: Vec<String> = Vec::new();
    if let Ok(mut stmt) = conn.prepare(
        "SELECT id FROM team_tasks WHERE team_id = ?1 AND status = 'pending' AND assignee IS NULL ORDER BY created_at ASC, id ASC",
    ) {
        if let Ok(mut rows) = stmt.query(rusqlite::params![team_id]) {
            while let Ok(Some(r)) = rows.next() {
                pending.push(r.get::<_, String>(0).unwrap_or_default());
            }
        }
    }
    if pending.is_empty() {
        return Err(format!(
            "team \"{team_id}\" has no pending task for {agent_id}; add one with team_task action:\"add\" before spawning a worker."
        ));
    }
    let mut blocked: Vec<String> = Vec::new();
    let mut scope_busy: Vec<String> = Vec::new();
    let mut taken = 0usize;
    for task_id in &pending {
        let claim = team_claim_task(
            conn,
            team_id,
            task_id,
            agent_id,
            lease_ms,
            now,
            TEAM_MAX_ACTIVE_CLAIMS,
        );
        if claim.ok {
            return Ok(task_id.clone());
        }
        match claim.reason.as_deref() {
            // Losing a race is not the worker's fault: try the next one.
            Some("taken") => taken += 1,
            // Another worker is writing those paths right now: try a disjoint task.
            Some("scope_conflict") => scope_busy.push(format!(
                "{} held by {}",
                claim
                    .conflict_path
                    .clone()
                    .unwrap_or_else(|| "write scope".to_string()),
                claim
                    .conflict_task_id
                    .clone()
                    .unwrap_or_else(|| "an in-progress task".to_string())
            )),
            _ => {
                for dep in &claim.blocking_deps {
                    if !blocked.iter().any(|d| d == dep) {
                        blocked.push(dep.clone());
                    }
                }
            }
        }
    }
    if !scope_busy.is_empty() && blocked.is_empty() && taken == 0 {
        return Err(format!(
            "team \"{team_id}\" has no ready task for {agent_id}: write scope is busy ({}). Wait for that worker or give this one a disjoint fileScope.",
            scope_busy.join("; ")
        ));
    }
    if blocked.is_empty() && taken > 0 {
        return Err(format!(
            "team \"{team_id}\" has no ready task for {agent_id}: every pending task is already claimed by another member."
        ));
    }
    let blocked_note = if blocked.is_empty() {
        String::new()
    } else {
        format!(" (blocked by {})", blocked.join(", "))
    };
    Err(format!(
        "team \"{team_id}\" has no ready task for {agent_id}{blocked_note}; finish a dependency or add a dependency-free task first."
    ))
}

/// Spawn-time join + claim for a team-bound subagent. `Ok(None)` means the
/// caller is not inside a board, so the spawn stays a plain delegation.
pub(crate) fn team_prepare_worker_spawn(
    req: &TurnRequest,
    requested_team: Option<&str>,
    requested_task: Option<&str>,
    agent_id: &str,
    type_name: &str,
    role: &str,
) -> Result<Option<TeamSpawnBinding>, String> {
    if !team_coordination_enabled() {
        return Ok(None);
    }
    let conn = open_team_db().map_err(|e| format!("team setup failed: {e}"))?;
    let now = now_ms_i64();
    let actor = team_actor(req);
    let team_id = match requested_team.map(str::trim).filter(|s| !s.is_empty()) {
        Some(explicit) => explicit.to_string(),
        None => match team_resolve_id(
            &conn,
            None,
            &actor.workspace,
            &actor.session_id,
            actor.sticky.as_deref(),
            "open",
        ) {
            Some(id) => id,
            None => return Ok(None),
        },
    };
    // Workspace-bound lookup: an explicit teamId from another workspace must
    // fail here, before any join or claim touches that board.
    let team = team_get_for_workspace(&conn, &team_id, Some(&actor.workspace), now)
        .ok_or_else(|| format!("team \"{team_id}\" not found for this workspace."))?;
    if team.status == "paused" {
        return Err(format!(
            "team \"{team_id}\" is paused. Resume it with team_resume before spawning."
        ));
    }
    if team.status != "open" {
        return Err(format!("team \"{team_id}\" is closed."));
    }
    let max_members = team_max_members();
    if team_join(&conn, &team_id, agent_id, type_name, role, now, Some(max_members)).is_none() {
        return Err(format!(
            "team \"{team_id}\" already has {max_members} active members; finish or leave a worker before spawning another."
        ));
    }
    let lease_ms = team_lease_ms();
    let refuse = |message: String| -> Result<Option<TeamSpawnBinding>, String> {
        // Do not leave a member row behind for a spawn that never starts.
        let _ = team_leave(&conn, &team_id, agent_id, now_ms_i64());
        Err(message)
    };
    if team_count_active_claims(&conn, &team_id) >= TEAM_MAX_ACTIVE_CLAIMS {
        return refuse(format!(
            "team \"{team_id}\" already has {TEAM_MAX_ACTIVE_CLAIMS} claimed tasks in flight. Wait for one to finish before spawning another worker."
        ));
    }
    let task_id = match team_assign_worker_task(&conn, &team_id, agent_id, lease_ms, now, requested_task)
    {
        Ok(id) => id,
        Err(message) => return refuse(message),
    };
    let task_scope = team_get_task(&conn, &team_id, &task_id)
        .map(|t| t.file_scope)
        .unwrap_or_default();
    let snapshot = team_load_state(&conn, &team_id)
        .map(|state| team_build_snapshot(&state, Some(agent_id), Some(&task_id)))
        .unwrap_or_default();
    Ok(Some(TeamSpawnBinding {
        team_id,
        task_id,
        task_scope,
        lease_ms,
        snapshot,
    }))
}

/// TS `recordTaskFailure`: retry under the attempt ceiling, then park the task
/// as `blocked` for the lead instead of retrying forever.
fn team_record_task_failure(
    conn: &Connection,
    team_id: &str,
    task_id: &str,
    agent_id: &str,
    reason: &str,
    add_evidence: &[String],
    now: i64,
) -> Result<String, String> {
    let Some(task) = team_get_task(conn, team_id, task_id) else {
        return Err("not_found".to_string());
    };
    if let Some(assignee) = &task.assignee {
        if assignee != agent_id {
            return Err("not_owner".to_string());
        }
    }
    if task.status == "done" || task.status == "cancelled" {
        return Err("terminal".to_string());
    }
    let parked = task.attempts >= task.max_attempts;
    let clean_reason = {
        let trimmed = reason.trim();
        if trimmed.is_empty() {
            "failed".to_string()
        } else {
            team_chars_take(trimmed, 500)
        }
    };
    let mut blockers = task.blockers.clone();
    blockers.push(format!(
        "{}{}",
        if parked {
            "attempt limit reached: "
        } else {
            ""
        },
        clean_reason
    ));
    if blockers.len() > 20 {
        let drop = blockers.len() - 20;
        blockers.drain(0..drop);
    }
    let mut evidence = task.evidence.clone();
    evidence.extend(add_evidence.iter().cloned());
    if evidence.len() > 50 {
        let drop = evidence.len() - 50;
        evidence.drain(0..drop);
    }
    let next_status = if parked { "blocked" } else { "pending" };
    let changes = conn
        .execute(
            "UPDATE team_tasks SET status = ?1, assignee = NULL, claimed_at = NULL, lease_expires_at = NULL, blockers = ?2, evidence = ?3, last_error = ?4, revision = revision + 1, updated_at = ?5 WHERE team_id = ?6 AND id = ?7",
            rusqlite::params![
                next_status,
                serde_json::to_string(&blockers).unwrap_or_else(|_| "[]".to_string()),
                serde_json::to_string(&evidence).unwrap_or_else(|_| "[]".to_string()),
                clean_reason,
                now,
                team_id,
                task_id,
            ],
        )
        .unwrap_or(0);
    if changes == 0 {
        return Err("not_found".to_string());
    }
    team_append_event(
        conn,
        team_id,
        "task.failed",
        agent_id,
        &serde_json::json!({
            "taskId": task_id,
            "reason": clean_reason,
            "attempts": task.attempts,
            "parked": parked,
        }),
        now,
    );
    let _ = conn.execute(
        "UPDATE team_members SET current_task_id = NULL, status = 'idle' WHERE team_id = ?1 AND agent_id = ?2",
        rusqlite::params![team_id, agent_id],
    );
    Ok(next_status.to_string())
}

/// TS `settleTeamTask`: what a finished worker's report means for its task.
pub(crate) fn team_settle_task(
    conn: &Connection,
    team_id: &str,
    task_id: &str,
    agent_id: &str,
    report: Option<&str>,
    outcome: Option<&str>,
    lease_ms: i64,
    now: i64,
) -> Result<String, String> {
    let Some(task) = team_get_task(conn, team_id, task_id) else {
        return Err("no_task".to_string());
    };
    if task.assignee.as_deref() != Some(agent_id) {
        return Err("not_owner".to_string());
    }
    if task.status == "done" || task.status == "cancelled" {
        return Err("terminal".to_string());
    }
    let excerpt = team_settlement_excerpt(report);
    if excerpt.is_empty() {
        return Err("no_report".to_string());
    }
    if outcome == Some("completed") {
        // A task with acceptance criteria cannot be closed by the worker that
        // wrote it: it enters `review`, and only the lead may accept it.
        let requires_review = !task.acceptance.is_empty();
        let next_status = if requires_review { "review" } else { "done" };
        let patch = TeamTaskPatch {
            status: Some(next_status.to_string()),
            title: None,
            description: None,
            evidence: None,
            blockers: None,
            add_evidence: Some(vec![excerpt.clone()]),
            add_blockers: None,
            acceptance: None,
            file_scope: None,
            expected_revision: None,
        };
        let result = team_update_task(
            conn,
            team_id,
            task_id,
            &patch,
            agent_id,
            false,
            lease_ms,
            now,
        );
        if !result.ok {
            return Err(result.reason.unwrap_or_else(|| "rejected".to_string()));
        }
        return Ok(next_status.to_string());
    }
    let reason = format!("{}: {}", outcome.unwrap_or("unverified"), excerpt);
    let status = team_record_task_failure(
        conn,
        team_id,
        task_id,
        agent_id,
        &reason,
        std::slice::from_ref(&excerpt),
        now,
    )?;
    Ok(if status == "pending" {
        "pending".to_string()
    } else {
        "blocked".to_string()
    })
}

/// Finish membership: settle the board task, post the report to the board when
/// the caller asked for it, and release every claim this worker holds. All
/// best-effort — cleanup must never mask the real result.
pub(crate) fn team_finish_worker(
    team_id: &str,
    task_id: Option<&str>,
    agent_id: &str,
    report: Option<&str>,
    outcome: &str,
    report_to_team: bool,
    lease_ms: i64,
) {
    let Ok(conn) = open_team_db() else {
        return;
    };
    let now = now_ms_i64();
    if let Some(task_id) = task_id {
        let _ = team_settle_task(
            &conn,
            team_id,
            task_id,
            agent_id,
            report,
            Some(outcome),
            lease_ms,
            now,
        );
    }
    if report_to_team {
        let body = team_chars_take(report.unwrap_or("").trim(), TEAM_MAX_MESSAGE_CHARS);
        if !body.is_empty() {
            team_append_event(
                &conn,
                team_id,
                "message",
                agent_id,
                &serde_json::json!({"to": "broadcast", "kind": "handoff", "message": body}),
                now,
            );
        }
    }
    let _ = team_leave(&conn, team_id, agent_id, now);
}

/// TS `formatInboxNudge`: renders unread board messages as one system message.
pub(crate) fn team_format_inbox_nudge(messages: &[TeamInboxMessage]) -> String {
    if messages.is_empty() {
        return String::new();
    }
    let mut lines: Vec<String> = vec![
        "[TEAM_INBOX] New board messages since you last read the board:".to_string(),
    ];
    for message in messages {
        let body = team_collapse_ws(&message.body);
        if body.is_empty() {
            continue;
        }
        let kind = if message.kind.trim().is_empty() {
            "note"
        } else {
            message.kind.trim()
        };
        lines.push(format!("- {} ({}): {}", message.agent_id, kind, body));
    }
    if lines.len() == 1 {
        return String::new();
    }
    lines.push(
        "Act on blockers/handoffs before continuing; do not reply here — use team_message or your final report."
            .to_string(),
    );
    let text = lines.join("\n");
    if text.chars().count() > TEAM_MAX_INBOX_NUDGE_CHARS {
        let mut head: String = text
            .chars()
            .take(TEAM_MAX_INBOX_NUDGE_CHARS.saturating_sub(3))
            .collect();
        head.push_str("...");
        head
    } else {
        text
    }
}

/// TS `listUnreadMessages` + `advanceInboxCursor`: one pump tick. Returns the
/// nudge text worth injecting, or `None` when no unread message is addressed
/// to this member.
pub(crate) fn team_pump_inbox_once(team_id: &str, agent_id: &str, max: i64) -> Option<String> {
    let conn = open_team_db().ok()?;
    let cursor: i64 = conn
        .query_row(
            "SELECT last_seen_seq FROM team_members WHERE team_id = ?1 AND agent_id = ?2",
            rusqlite::params![team_id, agent_id],
            |r| r.get::<_, i64>(0),
        )
        .unwrap_or(0);
    let limit = max.clamp(1, 200);
    let mut rows: Vec<(i64, String, Value)> = Vec::new();
    if let Ok(mut stmt) = conn.prepare(
        "SELECT seq, agent_id, payload FROM team_events WHERE team_id = ?1 AND seq > ?2 AND kind = 'message' ORDER BY seq ASC LIMIT ?3",
    ) {
        if let Ok(mut q) = stmt.query(rusqlite::params![team_id, cursor, limit]) {
            while let Ok(Some(r)) = q.next() {
                let payload = serde_json::from_str::<Value>(
                    &r.get::<_, String>(2).unwrap_or_default(),
                )
                .unwrap_or_else(|_| serde_json::json!({}));
                rows.push((
                    r.get::<_, i64>(0).unwrap_or(0),
                    r.get::<_, String>(1).unwrap_or_default(),
                    payload,
                ));
            }
        }
    }
    let mut delivered: Vec<TeamInboxMessage> = Vec::new();
    let mut last_seq = cursor;
    for (seq, author, payload) in rows {
        let to = payload
            .get("to")
            .and_then(|v| v.as_str())
            .unwrap_or("broadcast");
        if to != "broadcast" && to != "all" && to != agent_id {
            continue;
        }
        delivered.push(TeamInboxMessage {
            agent_id: author,
            kind: payload
                .get("kind")
                .and_then(|v| v.as_str())
                .unwrap_or("note")
                .to_string(),
            body: payload
                .get("message")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string(),
        });
        if seq > last_seq {
            last_seq = seq;
        }
    }
    let text = team_format_inbox_nudge(&delivered);
    if text.is_empty() {
        return None;
    }
    let _ = conn.execute(
        "UPDATE team_members SET last_seen_seq = ?1 WHERE team_id = ?2 AND agent_id = ?3 AND last_seen_seq < ?1",
        rusqlite::params![last_seq, team_id, agent_id],
    );
    Some(text)
}

pub(crate) fn team_inbox_default_max_messages() -> i64 {
    TEAM_INBOX_DEFAULT_MAX_MESSAGES
}

#[cfg(test)]
mod team_workspace_tests {
    use super::{team_normalize_workspace, team_ws_match};

    #[test]
    fn team_workspace_uses_native_separators_and_matches_both_forms() {
        let raw = std::env::temp_dir().join("team-ws-space");
        let normalized = team_normalize_workspace(&raw.to_string_lossy()).unwrap();
        #[cfg(windows)]
        {
            assert!(!normalized.contains('/'), "{normalized}");
            assert!(normalized.contains('\\'), "{normalized}");
            assert!(team_ws_match("C:/work/project", r"C:\work\project"));
        }
        #[cfg(not(windows))]
        {
            assert!(normalized.starts_with('/'));
        }
        let _ = team_ws_match("C:/work/project", r"C:\work\project");
    }
}

#[cfg(test)]
mod team_schema_migration_tests {
    use super::{team_ensure_column, team_migrate_status_check};
    use rusqlite::Connection;

    const LEGACY_GOAL: &str =
        r#"{"objective":"legacy board","acceptance":[],"nonGoals":[],"constraints":[]}"#;

    fn legacy_db(with_workspace_columns: bool) -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        if with_workspace_columns {
            conn.execute_batch(
                r#"CREATE TABLE teams (
  id         TEXT PRIMARY KEY,
  goal_json  TEXT NOT NULL,
  revision   INTEGER NOT NULL DEFAULT 1,
  status     TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed')),
  created_by TEXT NOT NULL,
  workspace  TEXT,
  session_id TEXT,
  last_lead_seen_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);"#,
            )
            .unwrap();
        } else {
            conn.execute_batch(
                r#"CREATE TABLE teams (
  id         TEXT PRIMARY KEY,
  goal_json  TEXT NOT NULL,
  revision   INTEGER NOT NULL DEFAULT 1,
  status     TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed')),
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);"#,
            )
            .unwrap();
        }
        conn.execute(
            "INSERT INTO teams (id, goal_json, revision, status, created_by, created_at, updated_at) \
             VALUES ('team-legacy', ?1, 3, 'open', 'sess_legacy', 111, 222)",
            rusqlite::params![LEGACY_GOAL],
        )
        .unwrap();
        conn
    }

    fn table_sql(conn: &Connection) -> String {
        conn.query_row(
            "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'teams'",
            [],
            |r| r.get::<_, String>(0),
        )
        .unwrap_or_default()
    }

    fn columns(conn: &Connection) -> Vec<String> {
        let mut stmt = conn.prepare("PRAGMA table_info(teams)").unwrap();
        let rows = stmt.query_map([], |r| r.get::<_, String>(1)).unwrap();
        rows.filter_map(|r| r.ok()).collect()
    }

    #[test]
    fn rebuilds_legacy_status_check_and_preserves_rows() {
        let conn = legacy_db(false);
        team_ensure_column(&conn, "teams", "workspace", "workspace TEXT");
        team_ensure_column(&conn, "teams", "last_lead_seen_at", "last_lead_seen_at INTEGER");
        team_ensure_column(&conn, "teams", "session_id", "session_id TEXT");
        // Documents the pre-fix failure the migration removes: the old CHECK
        // rejected the paused transition outright.
        assert!(
            conn.execute("UPDATE teams SET status='paused' WHERE id='team-legacy'", [])
                .is_err(),
            "legacy CHECK must reject paused before migration"
        );
        team_migrate_status_check(&conn).unwrap();

        let sql = table_sql(&conn);
        assert!(
            sql.contains("'paused'"),
            "migrated teams schema must allow paused: {sql}"
        );
        let cols = columns(&conn);
        for expected in ["workspace", "session_id", "last_lead_seen_at"] {
            assert!(
                cols.iter().any(|c| c == expected),
                "missing {expected}: {cols:?}"
            );
        }
        let (id, goal, revision, status, created_at): (String, String, i64, String, i64) = conn
            .query_row(
                "SELECT id, goal_json, revision, status, created_at FROM teams",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
            )
            .unwrap();
        assert_eq!(id, "team-legacy");
        assert_eq!(goal, LEGACY_GOAL);
        assert_eq!(revision, 3);
        assert_eq!(status, "open");
        assert_eq!(created_at, 111);

        // The actual U93 bug: this transition used to violate the old CHECK.
        conn.execute("UPDATE teams SET status='paused' WHERE id='team-legacy'", [])
            .unwrap();

        // Idempotent: the second open is a no-op and leaves no scratch table.
        team_migrate_status_check(&conn).unwrap();
        assert_eq!(table_sql(&conn), sql);
        let teams: i64 = conn
            .query_row("SELECT COUNT(*) FROM teams", [], |r| r.get(0))
            .unwrap();
        let scratch: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'teams_new'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(teams, 1);
        assert_eq!(scratch, 0);
    }

    #[test]
    fn mid_era_schema_keeps_workspace_and_session_values() {
        let conn = legacy_db(true);
        conn.execute(
            "UPDATE teams SET workspace = 'C:/work/legacy', session_id = 'sess_mid', last_lead_seen_at = 99",
            [],
        )
        .unwrap();
        team_migrate_status_check(&conn).unwrap();

        let (workspace, session_id, last_lead_seen_at): (
            Option<String>,
            Option<String>,
            Option<i64>,
        ) = conn
            .query_row(
                "SELECT workspace, session_id, last_lead_seen_at FROM teams",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap();
        assert_eq!(workspace.as_deref(), Some("C:/work/legacy"));
        assert_eq!(session_id.as_deref(), Some("sess_mid"));
        assert_eq!(last_lead_seen_at, Some(99));
        assert!(table_sql(&conn).contains("'paused'"));
    }
}

#[cfg(test)]
mod verify_delegation_completion_tests {
    use super::{team_verified_report_outcome, team_verify_delegation_completion};

    #[test]
    fn downgrades_bare_completed_and_accepts_recheckable_evidence() {
        assert_eq!(
            team_verify_delegation_completion("Status: completed\nDone."),
            "unverified"
        );
        assert_eq!(
            team_verified_report_outcome("Status: completed\nVerification: n/a"),
            "unverified"
        );
        assert_eq!(
            team_verified_report_outcome("Status: completed\nEvidence: checked src/a.rs:12"),
            "completed"
        );
        assert_eq!(
            team_verified_report_outcome("Status: completed\nSee src/core/team.rs:42"),
            "completed"
        );
        assert_eq!(
            team_verified_report_outcome("Status: completed\nTests: passed (12/12)"),
            "completed"
        );
        assert_eq!(
            team_verified_report_outcome("Status: completed\n```\nok\n```"),
            "completed"
        );
        assert_eq!(
            team_verify_delegation_completion("Status: blocked\nNeed token"),
            "not_completed"
        );
        assert_eq!(
            team_verified_report_outcome("Status: failed\nTests: failed"),
            "failed"
        );
    }
}

// ─── Memory slice store (lexical; TS native engine not ported) ────────────
