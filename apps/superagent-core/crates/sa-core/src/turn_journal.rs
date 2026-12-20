// Journal/turn processing family: chat-event journal inserts and
// replay, turn-state transitions, per-session turn queues, durable
// user/assistant message persistence and session-row bookkeeping.
use std::sync::mpsc;
use rusqlite::{Connection, OpenFlags};
use serde_json::Value;

use crate::host::{
    current_config, now_ms_i64, open_rw, rand_bytes, resolve_path, state, Subscriber,
    TurnRequest,
};
use crate::provider::run_provider_turn;

pub(crate) fn trim_end_slashes_all(text: &str) -> String {
    let mut out = text.to_string();
    while out.ends_with('/') {
        out.pop();
    }
    out
}

pub(crate) fn normalize_ws_target(value: &str) -> String {
    let lower = value.replace('\\', "/").to_lowercase();
    if lower.starts_with("ssh:") || lower.starts_with("ssh://") || lower.starts_with("chain:") {
        return trim_end_slashes_all(&lower);
    }
    trim_end_slashes_all(&resolve_path(value).to_lowercase())
}

pub(crate) fn should_deliver(
    event_session: Option<&str>,
    event_workspace: Option<&str>,
    ctx_session: Option<&str>,
    ctx_workspace: Option<&str>,
) -> bool {
    if let Some(event_sid) = event_session {
        if ctx_session != Some(event_sid) {
            return false;
        }
        return match (event_workspace, ctx_workspace) {
            (Some(ew), Some(cw)) => normalize_ws_target(cw) == normalize_ws_target(ew),
            _ => true,
        };
    }
    if let Some(event_ws) = event_workspace {
        return match ctx_workspace {
            Some(cw) => normalize_ws_target(cw) == normalize_ws_target(event_ws),
            None => false,
        };
    }
    true
}

const SENSITIVE_TYPES: &[&str] = &[
    "agent_event",
    "permission_required",
    "question_required",
    "tool_progress",
    "browser_control_required",
    "tline_bridge_sync",
    "error",
    "subagents_update",
    "superagents_update",
    "chat_turn_status",
    "chat_replay_gap",
];

const REPLAY_MAX_EVENTS: usize = 128;
const REPLAY_MAX_SESSIONS: usize = 64;
const REPLAY_MAX_FRAME_BYTES: usize = 16 * 1024;

/// Bounded in-memory replay used only when a DB journal write fails, matching
/// TS SessionEventReplay: newest 128 frames per session, 64 sessions, 16 KiB
/// frame cap, and a process-wide monotonically increasing id.
pub(crate) fn memory_replay_publish(session_id: &str, event_json: &str) -> String {
    let mut guard = state().lock().unwrap();
    guard.event_replay_next_id += 1;
    let id = guard.event_replay_next_id;
    let frame = format!("id: {id}\ndata: {event_json}\n\n");
    if session_id.is_empty() || frame.len() > REPLAY_MAX_FRAME_BYTES {
        return frame;
    }
    if let Some(pos) = guard
        .event_replay
        .iter()
        .position(|(sid, _)| sid == session_id)
    {
        let entry = guard.event_replay.remove(pos);
        guard.event_replay.push(entry);
    } else {
        guard.event_replay.push((session_id.to_string(), Vec::new()));
    }
    if let Some((_, events)) = guard
        .event_replay
        .iter_mut()
        .find(|(sid, _)| sid == session_id)
    {
        events.push((id, frame.clone()));
        if events.len() > REPLAY_MAX_EVENTS {
            events.remove(0);
        }
    }
    while guard.event_replay.len() > REPLAY_MAX_SESSIONS {
        guard.event_replay.remove(0);
    }
    frame
}

pub(crate) fn memory_replay_since(session_id: &str, cursor_text: &str) -> Vec<String> {
    if session_id.is_empty() {
        return Vec::new();
    }
    let Some(cursor) = parse_replay_cursor(cursor_text) else {
        return Vec::new();
    };
    let guard = state().lock().unwrap();
    guard
        .event_replay
        .iter()
        .find(|(sid, _)| sid == session_id)
        .map(|(_, events)| {
            events
                .iter()
                .filter(|(id, _)| *id > cursor)
                .map(|(_, frame)| frame.clone())
                .collect()
        })
        .unwrap_or_default()
}

pub(crate) fn journal_insert(conn: &Connection, session_id: &str, event_json: &str, created_ms: i64) -> Option<i64> {
    if event_json.len() > 16 * 1024 {
        return None;
    }
    let id: i64 = conn
        .query_row(
            "INSERT INTO chat_event_journal (session_id,event_json,created_at) VALUES (?1,?2,?3) RETURNING id",
            rusqlite::params![session_id, event_json, created_ms],
            |row| row.get(0),
        )
        .ok()?;
    if id % 32 == 0 {
        let _ = conn.execute(
            "DELETE FROM chat_event_journal WHERE session_id = ?1 AND id NOT IN (SELECT id FROM chat_event_journal WHERE session_id = ?2 ORDER BY id DESC LIMIT 256)",
            rusqlite::params![session_id, session_id],
        );
        let _ = conn.execute(
            "DELETE FROM chat_event_journal WHERE created_at < ?1",
            rusqlite::params![created_ms - 24 * 60 * 60 * 1000],
        );
    }
    Some(id)
}

/// Journal (when session-scoped) + fan out one SSE event, mirroring
/// server.ts `broadcastEvent` delivery/journal rules for slice events.
pub fn broadcast_event_json(event_json: &str) {
    let value: Value = serde_json::from_str(event_json).unwrap_or(Value::Null);
    let Some(obj) = value.as_object() else {
        return;
    };
    let typ = obj.get("type").and_then(|v| v.as_str()).unwrap_or("");
    let sid = obj.get("sessionId").and_then(|v| v.as_str());
    let ws = obj.get("workspace").and_then(|v| v.as_str());
    if SENSITIVE_TYPES.contains(&typ) && sid.is_none() && ws.is_none() {
        return;
    }
    let frame = if let Some(sid) = sid {
        let created = now_ms_i64();
        let journaled = open_rw()
            .ok()
            .and_then(|conn| journal_insert(&conn, sid, event_json, created));
        match journaled {
            Some(id) => format!("id: {id}\ndata: {event_json}\n\n"),
            None => memory_replay_publish(sid, event_json),
        }
    } else {
        format!("data: {event_json}\n\n")
    };
    let targets: Vec<mpsc::Sender<String>> = {
        let guard = state().lock().unwrap();
        guard
            .subscribers
            .iter()
            .filter(|s| should_deliver(sid, ws, s.session_id.as_deref(), s.workspace.as_deref()))
            .map(|s| s.tx.clone())
            .collect()
    };
    for tx in targets {
        let _ = tx.send(frame.clone());
    }
}

pub fn subscribe_events(
    session_id: Option<String>,
    workspace: Option<String>,
) -> (u64, mpsc::Receiver<String>) {
    let (tx, rx) = mpsc::channel::<String>();
    let mut guard = state().lock().unwrap();
    guard.sub_counter += 1;
    let id = guard.sub_counter;
    guard.subscribers.push(Subscriber {
        id,
        session_id,
        workspace,
        tx,
    });
    (id, rx)
}

pub fn unsubscribe_events(id: u64) {
    state().lock().unwrap().subscribers.retain(|s| s.id != id);
}

pub(crate) fn parse_replay_cursor(text: &str) -> Option<i64> {
    const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return Some(0);
    }
    for (prefix, radix) in [("0x", 16u32), ("0X", 16), ("0b", 2), ("0B", 2), ("0o", 8), ("0O", 8)] {
        if let Some(digits) = trimmed.strip_prefix(prefix) {
            let parsed = u128::from_str_radix(digits, radix).ok()?;
            if parsed > 9_007_199_254_740_991 {
                return None;
            }
            return Some(parsed as i64);
        }
    }
    let number: f64 = trimmed.parse().ok()?;
    if !number.is_finite() || number.fract() != 0.0 {
        return None;
    }
    if !(0.0..=MAX_SAFE_INTEGER).contains(&number) {
        return None;
    }
    Some(number as i64)
}

/// Port of replayChatEvents: frames after cursor (limit 256) + gap flag.
pub fn replay_frames(session_id: &str, cursor_text: &str) -> (Vec<String>, bool) {
    let Some(cursor) = parse_replay_cursor(cursor_text) else {
        return (Vec::new(), true);
    };
    let conn = match Connection::open_with_flags(
        &current_config().db_path,
        OpenFlags::SQLITE_OPEN_READ_ONLY,
    ) {
        Ok(conn) => conn,
        Err(_) => return (memory_replay_since(session_id, cursor_text), false),
    };
    let oldest: Option<i64> = match conn
        .query_row(
            "SELECT MIN(id) FROM chat_event_journal WHERE session_id = ?1",
            rusqlite::params![session_id],
            |row| row.get(0),
        )
    {
        Ok(oldest) => oldest,
        Err(_) => return (memory_replay_since(session_id, cursor_text), false),
    };
    let mut frames = Vec::new();
    let mut stmt = match conn.prepare(
        "SELECT id,event_json FROM chat_event_journal WHERE session_id = ?1 AND id > ?2 ORDER BY id LIMIT 256",
    ) {
        Ok(stmt) => stmt,
        Err(_) => return (memory_replay_since(session_id, cursor_text), false),
    };
    if let Ok(mut rows) = stmt.query(rusqlite::params![session_id, cursor]) {
        while let Ok(Some(row)) = rows.next() {
            let id: i64 = row.get(0).unwrap_or(0);
            let json: String = row.get(1).unwrap_or_default();
            frames.push(format!("id: {id}\ndata: {json}\n\n"));
        }
    }
    let gap = oldest.is_some() && cursor > 0 && cursor < oldest.unwrap() - 1;
    (frames, gap)
}

pub(crate) fn change_turn_state(conn: &Connection, turn_id: &str, state: &str, error: Option<&str>) -> bool {
    let now = now_ms_i64();
    let terminal = matches!(state, "completed" | "failed" | "cancelled" | "interrupted");
    let err_value: Option<String> = error.map(|e| e.chars().take(500).collect());
    conn.execute(
        "UPDATE chat_turns SET state = ?1, error = ?2, updated_at = ?3, \
         started_at = CASE WHEN ?4 = 'running' THEN COALESCE(started_at, ?5) ELSE started_at END, \
         finished_at = CASE WHEN ?6 THEN ?7 ELSE finished_at END \
         WHERE turn_id = ?8 AND state IN ('accepted','queued','running')",
        rusqlite::params![
            state,
            err_value,
            now,
            state,
            now,
            if terminal { 1 } else { 0 },
            now,
            turn_id
        ],
    )
    .map(|changes| changes > 0)
    .unwrap_or(false)
}

pub(crate) fn status_event_json(session_id: &str, workspace: &str, turn_id: &str, state: &str) -> String {
    serde_json::json!({
        "type": "chat_turn_status",
        "sessionId": session_id,
        "workspace": workspace,
        "turnId": turn_id,
        "state": state,
    })
    .to_string()
}

pub(crate) fn queue_has_pending(session_id: &str) -> bool {
    let Ok(conn) = Connection::open_with_flags(
        &current_config().db_path,
        OpenFlags::SQLITE_OPEN_READ_ONLY,
    ) else {
        return false;
    };
    let count: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM chat_turns WHERE session_id = ?1 AND state IN ('accepted','queued')",
            rusqlite::params![session_id],
            |row| row.get(0),
        )
        .unwrap_or(0);
    count > 0
}

fn pending_turn_requests() -> &'static std::sync::Mutex<std::collections::HashMap<String, TurnRequest>> {
    static MAP: std::sync::OnceLock<std::sync::Mutex<std::collections::HashMap<String, TurnRequest>>> =
        std::sync::OnceLock::new();
    MAP.get_or_init(|| std::sync::Mutex::new(std::collections::HashMap::new()))
}

fn staged_turn_requests() -> &'static std::sync::Mutex<std::collections::HashMap<String, TurnRequest>> {
    static MAP: std::sync::OnceLock<std::sync::Mutex<std::collections::HashMap<String, TurnRequest>>> =
        std::sync::OnceLock::new();
    MAP.get_or_init(|| std::sync::Mutex::new(std::collections::HashMap::new()))
}

pub(crate) fn stage_turn_request(turn_id: &str, req: TurnRequest) {
    if !turn_id.is_empty() {
        staged_turn_requests()
            .lock()
            .unwrap()
            .insert(turn_id.to_string(), req);
    }
}

pub(crate) fn drop_staged_turn_request(turn_id: &str) {
    if !turn_id.is_empty() {
        staged_turn_requests().lock().unwrap().remove(turn_id);
    }
}

fn take_turn_request(turn_id: &str, current: &mut TurnRequest) {
    if let Some(staged) = staged_turn_requests().lock().unwrap().remove(turn_id) {
        *current = staged;
        return;
    }
    if let Some(updated) = pending_turn_requests()
        .lock()
        .unwrap()
        .remove(&current.session_id)
    {
        *current = updated;
    }
}

pub(crate) fn start_turn(req: TurnRequest) {
    {
        let mut guard = state().lock().unwrap();
        if guard.running_sessions.iter().any(|s| s == &req.session_id) {
            pending_turn_requests()
                .lock()
                .unwrap()
                .insert(req.session_id.clone(), req);
            return;
        }
        guard.running_sessions.push(req.session_id.clone());
    }
    let mut current_req = req;
    std::thread::spawn(move || loop {
        process_session_turns(&mut current_req);
        {
            let mut guard = state().lock().unwrap();
            guard.running_sessions.retain(|s| s != &current_req.session_id);
        }
        if !queue_has_pending(&current_req.session_id) {
            pending_turn_requests()
                .lock()
                .unwrap()
                .remove(&current_req.session_id);
            break;
        }
        let mut guard = state().lock().unwrap();
        if guard.running_sessions.iter().any(|s| s == &current_req.session_id) {
            break;
        }
        guard.running_sessions.push(current_req.session_id.clone());
    });
}

pub(crate) fn process_session_turns(req: &mut TurnRequest) {
    loop {
        let turn_id = {
            let conn = match open_rw() {
                Ok(conn) => conn,
                Err(_) => return,
            };
            let next: Option<String> = conn
                .query_row(
                    "SELECT turn_id FROM chat_turns WHERE session_id = ?1 AND state IN ('accepted','queued') ORDER BY created_at ASC, rowid ASC LIMIT 1",
                    rusqlite::params![req.session_id],
                    |row| row.get(0),
                )
                .ok();
            match next {
                Some(id) => id,
                None => return,
            }
        };
        take_turn_request(&turn_id, req);
        {
            let conn = match open_rw() {
                Ok(conn) => conn,
                Err(_) => return,
            };
            if !change_turn_state(&conn, &turn_id, "running", None) {
                continue;
            }
        }
        broadcast_event_json(&status_event_json(
            &req.session_id,
            &req.workspace,
            &turn_id,
            "running",
        ));
        persist_user_message(req, &turn_id);
        // Plugin slash-command router: a message whose command name is claimed
        // by an armed plugin runs the contribution instead of reaching the
        // model. Unknown names stay ordinary messages.
        if let Some((name, args)) = plugin_command_from_turn(&turn_id) {
            if let Some((output, _is_error)) =
                crate::plugin_host::run_command(&req.workspace, &name, &args)
            {
                let text = if output.is_empty() {
                    format!("/{name} completed.")
                } else {
                    output.clone()
                };
                persist_assistant_message(req, &turn_id, &text, "", "");
                broadcast_event_json(
                    &serde_json::json!({
                        "type": "agent_event",
                        "event": {"type": "text", "content": text},
                        "sessionId": req.session_id,
                        "workspace": req.workspace,
                    })
                    .to_string(),
                );
                broadcast_event_json(
                    &serde_json::json!({
                        "type": "agent_event",
                        "event": {"type": "done"},
                        "sessionId": req.session_id,
                        "workspace": req.workspace,
                    })
                    .to_string(),
                );
                if let Ok(conn) = open_rw() {
                    if change_turn_state(&conn, &turn_id, "completed", None) {
                        broadcast_event_json(&status_event_json(
                            &req.session_id,
                            &req.workspace,
                            &turn_id,
                            "completed",
                        ));
                    }
                }
                continue;
            }
        }
        // Fresh turn: drop any stale abort flag from a previous turn.
        crate::host::clear_session_abort(&req.session_id);
        match run_provider_turn(req) {
            Ok((text, tool_calls_json, tool_results_json)) => {
                persist_assistant_message(req, &turn_id, &text, &tool_calls_json, &tool_results_json);
                broadcast_event_json(
                    &serde_json::json!({
                        "type": "agent_event",
                        "event": {"type": "done"},
                        "sessionId": req.session_id,
                        "workspace": req.workspace,
                    })
                    .to_string(),
                );
                if let Ok(conn) = open_rw() {
                    if change_turn_state(&conn, &turn_id, "completed", None) {
                        broadcast_event_json(&status_event_json(
                            &req.session_id,
                            &req.workspace,
                            &turn_id,
                            "completed",
                        ));
                    }
                }
            }
            Err(message) if message == "__ABORTED__" => {
                crate::host::clear_session_abort(&req.session_id);
                if let Ok(conn) = open_rw() {
                    if change_turn_state(&conn, &turn_id, "cancelled", None) {
                        broadcast_event_json(&status_event_json(
                            &req.session_id,
                            &req.workspace,
                            &turn_id,
                            "cancelled",
                        ));
                    }
                }
            }
            Err(message) => {
                if let Ok(conn) = open_rw() {
                    if change_turn_state(&conn, &turn_id, "failed", Some(&message)) {
                        broadcast_event_json(
                            &serde_json::json!({
                                "type": "error",
                                "sessionId": req.session_id,
                                "workspace": req.workspace,
                                "turnId": turn_id,
                                "message": format!("Chat turn failed: {message}"),
                            })
                            .to_string(),
                        );
                        broadcast_event_json(&status_event_json(
                            &req.session_id,
                            &req.workspace,
                            &turn_id,
                            "failed",
                        ));
                    }
                }
            }
        }
    }
}

/// `/name args` from a queued turn's stored user message, when it is a plain
/// string. The Rune layer has already rewritten built-in `/goal` and `/loop`.
fn plugin_command_from_turn(turn_id: &str) -> Option<(String, String)> {
    let conn = open_rw().ok()?;
    let raw: String = conn
        .query_row(
            "SELECT message_json FROM chat_turns WHERE turn_id = ?1",
            rusqlite::params![turn_id],
            |row| row.get(0),
        )
        .ok()?;
    parse_plugin_command(&raw)
}

fn parse_plugin_command(message_json: &str) -> Option<(String, String)> {
    let text = match serde_json::from_str::<Value>(message_json) {
        Ok(Value::String(text)) => text,
        _ => return None,
    };
    let rest = text.trim().strip_prefix('/')?;
    let mut parts = rest.trim().splitn(2, char::is_whitespace);
    let name = parts.next().unwrap_or("").trim();
    if name.is_empty() {
        return None;
    }
    Some((
        name.to_string(),
        parts.next().unwrap_or("").trim().to_string(),
    ))
}

pub(crate) fn text_of_stored(stored: &str) -> String {
    match serde_json::from_str::<Value>(stored) {
        Ok(Value::String(s)) => s,
        Ok(Value::Array(parts)) => parts
            .iter()
            .map(|part| match part {
                Value::String(s) => s.clone(),
                Value::Object(_) => part
                    .get("text")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string(),
                _ => String::new(),
            })
            .collect::<Vec<_>>()
            .join(""),
        Ok(Value::Object(_)) => {
            let value: Value = serde_json::from_str(stored).unwrap_or(Value::Null);
            value
                .get("text")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string()
        }
        _ => stored.to_string(),
    }
}

pub(crate) fn display_name_of(text: &str) -> String {
    let collapsed = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.chars().count() > 50 {
        let head: String = collapsed.chars().take(50).collect();
        format!("{head}…")
    } else {
        collapsed
    }
}

pub(crate) fn ensure_session_row(conn: &Connection, req: &TurnRequest, first_text: &str) {
    let exists: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM sessions WHERE id = ?1",
            rusqlite::params![req.session_id],
            |row| row.get(0),
        )
        .unwrap_or(0);
    if exists > 0 {
        return;
    }
    let now = now_ms_i64();
    let file_path = format!(
        "{}/history/single/{}/{}",
        current_config().config_dir.trim_end_matches('/'),
        req.session_id,
        format!("{}.json", req.session_id)
    );
    let _ = conn.execute(
        "INSERT INTO sessions (id,file_path,display_name,message_count,last_modified,preview,working_directory,created_at,updated_at) VALUES (?1,?2,?3,0,?4,'',?5,?4,?4)",
        rusqlite::params![
            req.session_id,
            file_path,
            display_name_of(first_text),
            now,
            req.workspace
        ],
    );
}

pub(crate) fn session_display_name(conn: &Connection, session_id: &str) -> String {
    conn.query_row(
        "SELECT display_name FROM sessions WHERE id = ?1",
        rusqlite::params![session_id],
        |row| row.get::<_, String>(0),
    )
    .unwrap_or_default()
}

pub(crate) fn persist_user_message(req: &TurnRequest, turn_id: &str) {
    let Ok(conn) = open_rw() else {
        return;
    };
    let msg_json: String = conn
        .query_row(
            "SELECT message_json FROM chat_turns WHERE turn_id = ?1",
            rusqlite::params![turn_id],
            |row| row.get(0),
        )
        .unwrap_or_default();
    let (content_db, fts_text) = match serde_json::from_str::<Value>(&msg_json) {
        Ok(Value::String(s)) => (s.clone(), s),
        _ => (msg_json.clone(), text_of_stored(&msg_json)),
    };
    ensure_session_row(&conn, req, &fts_text);
    let already: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM messages WHERE turn_id = ?1 AND session_id = ?2",
            rusqlite::params![turn_id, req.session_id],
            |row| row.get(0),
        )
        .unwrap_or(0);
    if already > 0 {
        return;
    }
    let now = now_ms_i64();
    let seq: i64 = conn
        .query_row(
            "SELECT COALESCE(MAX(sequence_order),-1)+1 FROM messages WHERE session_id = ?1",
            rusqlite::params![req.session_id],
            |row| row.get(0),
        )
        .unwrap_or(0);
    if conn
        .execute(
            "INSERT INTO messages (session_id, role, content, timestamp, sequence_order, turn_id) VALUES (?1,'user',?2,?3,?4,?5)",
            rusqlite::params![req.session_id, content_db, now, seq, turn_id],
        )
        .is_err()
    {
        return;
    }
    let rid = conn.last_insert_rowid();
    let display = session_display_name(&conn, &req.session_id);
    let _ = conn.execute(
        "INSERT INTO messages_fts (rowid, session_id, role, content, display_name) VALUES (?1,?2,'user',?3,?4)",
        rusqlite::params![rid, req.session_id, fts_text, display],
    );
    let _ = conn.execute(
        "UPDATE sessions SET message_count = message_count + 1, last_modified = ?1, updated_at = ?1 WHERE id = ?2",
        rusqlite::params![now, req.session_id],
    );
}

pub(crate) fn persist_assistant_message(
    req: &TurnRequest,
    turn_id: &str,
    text: &str,
    tool_calls_json: &str,
    tool_results_json: &str,
) {
    let Ok(conn) = open_rw() else {
        return;
    };
    let now = now_ms_i64();
    let display = session_display_name(&conn, &req.session_id);
    let insert_row = |role: &str,
                          content: &str,
                          tc_opt: Option<&str>,
                          tr_opt: Option<&str>|
     -> bool {
        let seq: i64 = conn
            .query_row(
                "SELECT COALESCE(MAX(sequence_order),-1)+1 FROM messages WHERE session_id = ?1",
                rusqlite::params![req.session_id],
                |row| row.get(0),
            )
            .unwrap_or(0);
        if conn
            .execute(
                "INSERT INTO messages (session_id, role, content, timestamp, sequence_order, turn_id, tool_calls, tool_results) VALUES (?1,?2,?3,?4,?5,?6,?7,?8)",
                rusqlite::params![req.session_id, role, content, now, seq, turn_id, tc_opt, tr_opt],
            )
            .is_err()
        {
            return false;
        }
        let rid = conn.last_insert_rowid();
        let _ = conn.execute(
            "INSERT INTO messages_fts (rowid, session_id, role, content, display_name) VALUES (?1,?2,?3,?4,?5)",
            rusqlite::params![rid, req.session_id, role, content, display],
        );
        true
    };
    let mut inserted = 0i64;
    if !tool_calls_json.is_empty() && !tool_results_json.is_empty() {
        // Match TS ToolPhase/historySessions shape: separate assistant(tool_calls),
        // tool(content='', tool_results), and trailing assistant(text) rows.
        if insert_row("assistant", "", Some(tool_calls_json), None) {
            inserted += 1;
        }
        if insert_row("tool", "", None, Some(tool_results_json)) {
            inserted += 1;
        }
        if !text.is_empty() && insert_row("assistant", text, None, None) {
            inserted += 1;
        }
    } else if insert_row(
        "assistant",
        text,
        if tool_calls_json.is_empty() {
            None
        } else {
            Some(tool_calls_json)
        },
        if tool_results_json.is_empty() {
            None
        } else {
            Some(tool_results_json)
        },
    ) {
        inserted += 1;
    }
    if inserted > 0 {
        let _ = conn.execute(
            "UPDATE sessions SET message_count = message_count + ?1, last_modified = ?2, updated_at = ?2 WHERE id = ?3",
            rusqlite::params![inserted, now, req.session_id],
        );
    }
}

pub(crate) fn new_uuid() -> String {
    let mut b = rand_bytes(16);
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    let hex: Vec<String> = b.iter().map(|x| format!("{x:02x}")).collect();
    format!(
        "{}-{}-{}-{}-{}",
        hex[0..4].join(""),
        hex[4..6].join(""),
        hex[6..8].join(""),
        hex[8..10].join(""),
        hex[10..16].join("")
    )
}

#[cfg(test)]
mod replay_cursor_tests {
    use super::parse_replay_cursor;

    #[test]
    fn cursor_follows_js_number_and_safe_integer_semantics() {
        assert_eq!(parse_replay_cursor(""), Some(0));
        assert_eq!(parse_replay_cursor("  42  "), Some(42));
        assert_eq!(parse_replay_cursor("1e3"), Some(1000));
        assert_eq!(parse_replay_cursor("1.0"), Some(1));
        assert_eq!(parse_replay_cursor("0x10"), Some(16));
        assert_eq!(parse_replay_cursor("0b10"), Some(2));
        assert_eq!(parse_replay_cursor("0o10"), Some(8));
        assert_eq!(parse_replay_cursor("-0"), Some(0));
        assert_eq!(parse_replay_cursor("9007199254740991"), Some(9007199254740991));
        assert_eq!(parse_replay_cursor("0x1fffffffffffff"), Some(9007199254740991));

        for invalid in [
            "1.5",
            "-1",
            "9007199254740992",
            "0x20000000000000",
            "1e400",
            "Infinity",
            "abc",
            "-0x10",
        ] {
            assert_eq!(parse_replay_cursor(invalid), None, "{invalid}");
        }
    }
}
