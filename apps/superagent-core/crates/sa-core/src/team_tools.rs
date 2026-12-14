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
    conn.execute_batch(TEAM_SCHEMA).map_err(|e| e.to_string())?;
    team_ensure_column(&conn, "teams", "workspace", "workspace TEXT");
    team_ensure_column(&conn, "teams", "last_lead_seen_at", "last_lead_seen_at INTEGER");
    team_ensure_column(&conn, "teams", "session_id", "session_id TEXT");
    team_ensure_column(&conn, "team_tasks", "attempts", "attempts INTEGER NOT NULL DEFAULT 0");
    team_ensure_column(&conn, "team_tasks", "max_attempts", "max_attempts INTEGER NOT NULL DEFAULT 3");
    team_ensure_column(&conn, "team_tasks", "last_error", "last_error TEXT");
    team_ensure_column(&conn, "team_tasks", "verified_by", "verified_by TEXT");
    team_ensure_column(&conn, "team_tasks", "verified_at", "verified_at INTEGER");
    let _ = conn.execute_batch(
        "CREATE INDEX IF NOT EXISTS idx_teams_workspace ON teams(workspace COLLATE NOCASE);",
    );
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
    Some(out)
}

fn team_stored_workspace(raw: Option<&str>) -> Option<String> {
    match raw {
        Some(s) if !s.trim().is_empty() => Some(s.trim().to_string()),
        _ => None,
    }
}

fn team_ws_match(stored: &str, query_norm: &str) -> bool {
    let a = slash_norm_path(stored);
    if cfg!(windows) {
        a.eq_ignore_ascii_case(query_norm)
    } else {
        a == query_norm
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
            agent_id: req.session_id.clone(),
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

// ─── RMemory slice store (lexical; TS native engine not ported) ────────────

