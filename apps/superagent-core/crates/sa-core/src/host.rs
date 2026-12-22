//! Host natives exposed to the Core Rune script (`core.rn`).
//!
//! The script owns all routing/application logic; Rust provides only what
//! Rune cannot do itself: SQLite access (`db_query`), filesystem reads, path
//! resolution, the clock, and small string/JSON helpers. This mirrors the
//! host split proven by the Rune attach client (`apps/superagent-attach`).

use rune::{Context, Source, Sources, Vm};
use crate::time_context::TimeSnapshot;
pub(crate) use crate::service_tools::{svc_int_of, svc_now_ms};
pub(crate) use crate::browser_tools::{vis_home_dir};
pub(crate) use crate::browser_tools::{
    cdp_coord_sha_hex, ms_to_iso8601, run_hidden_full, run_ps_encoded,
};
pub(crate) use crate::plugin_tools::{pl_as_string, pl_content_matches};
pub(crate) use crate::shared_tools::{acquire_write_lock, redact_memory_secrets_cap, release_write_lock, slash_norm_path};
pub(crate) use crate::bg_tools::{bg_poll_all, BgProc, BgSnapshot, hidden_command, run_hidden};
pub(crate) use crate::mcp_tools::{McpMetricEntry, McpSession};
pub(crate) use crate::lifecycle_tools::{
    core_control_lifecycle, core_http_read_response, core_prepare_lifecycle,
    core_supervisor_request, core_validate_operation_id,
};
pub(crate) use crate::provider::{run_provider_turn_inner, ToolCallAccum};
pub(crate) use crate::http_schedule::{
    http_get_full, http_get_full_with_timeout, http_get_text, schedule_num_fmt,
};
pub(crate) use crate::turn_journal::*;
pub use crate::turn_journal::{broadcast_event_json, replay_frames, subscribe_events, unsubscribe_events};
pub(crate) use crate::rune_natives::*;
pub(crate) use crate::misc_tools::{load_model_config_json, normalized_project_path, path_last_segment, path_parent_segment, session_team_binding, sha256_hex, team_actor_session_team, iso_from_ms, PLUGIN_DEFAULT_TIMEOUT_MS, PLUGIN_KINDS, PLUGIN_KNOWN_EVENTS, PLUGIN_KNOWN_PROMPT_SLOTS, PLUGIN_SCHEMA_V2};
pub(crate) use crate::exec_helpers::{
    resolve_against_workspace, run_argv,
};
pub(crate) use crate::dispatch::execute_tool;
pub(crate) use crate::proc_helpers::{get_process_details, is_protected_process, kill_process_tree, kill_specific_process, remove_background_record, taskkill_sync};
pub(crate) use crate::policy::*;
pub(crate) use crate::compaction::{content_text_of, load_history_messages, maybe_compact, read_archived_tool_output, session_file_path, strip_old_tool_results};
#[cfg(test)]
pub(crate) use crate::compaction::*;
use crate::bg_tools::{bg_snapshot_of};
use crate::browser_tools::{CdpDialogEntry};
pub(crate) use crate::team_tools::{team_arg_string};
use serde_json::{Value};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::AtomicBool;
use std::sync::{mpsc, Arc, Mutex, OnceLock};
#[cfg(test)]
use crate::cli_bridge_tools::{cli_jobs_store, cli_sessions_store};
#[cfg(test)]
#[cfg(test)]
use crate::selfdev_tools::SELFDEV_EVENTS_SCHEMA;
#[cfg(test)]
use crate::shared_tools::{save_shared_entry, SharedEntry};
#[cfg(test)]
use crate::desktop_tools::{
    desk_list_windows_raw, desk_requests, desk_role_of, desk_sessions, desk_uia_elements,
};
#[cfg(test)]
use crate::media_tools::media_probe;
#[cfg(test)]
use crate::pdf_tools::{pdf_doc_load, pdf_page_text};
#[cfg(test)]
use rusqlite::Connection;
#[cfg(test)]
use std::io::BufReader;
#[cfg(test)]
use std::time::{SystemTime, UNIX_EPOCH};

#[derive(Clone)]
pub struct CoreConfig {
    pub config_dir: String,
    pub db_path: String,
    pub port: i64,
    pub version: String,
    pub default_client_mode: String,
    pub supervised: bool,
}

#[derive(Clone)]
pub(crate) struct LiveSession {
    pub(crate) session_id: String,
    pub(crate) workspace: String,
    pub(crate) client_mode: String,
    pub(crate) mode: String,
    pub(crate) agent_profile: Option<String>,
    pub(crate) last_active_ms: i64,
}

pub(crate) struct Subscriber {
    pub(crate) id: u64,
    pub(crate) session_id: Option<String>,
    pub(crate) workspace: Option<String>,
    pub(crate) tx: mpsc::Sender<String>,
}

pub(crate) struct PendingPermission {
    pub(crate) id: String,
    pub(crate) session_id: String,
    pub(crate) workspace: String,
    pub(crate) tx: mpsc::Sender<String>,
}

#[derive(Clone)]
pub(crate) struct SubTypeDef {
    pub(crate) name: String,
    pub(crate) description: String,
    pub(crate) system_prompt: String,
    pub(crate) role: String,
}

#[derive(Clone)]
#[allow(dead_code)]
pub(crate) struct SubRecord {
    pub(crate) id: String,
    pub(crate) parent_session: String,
    pub(crate) type_name: String,
    pub(crate) role: String,
    pub(crate) status: String,
    pub(crate) result: Option<String>,
    pub(crate) inbox: Vec<String>,
    pub(crate) file_scope: Vec<String>,
    pub(crate) parent_subagent_id: Option<String>,
    pub(crate) abort_flag: Arc<AtomicBool>,
    pub(crate) last_activity_ms: Arc<std::sync::atomic::AtomicI64>,
}

#[derive(Clone)]
pub(crate) struct SubContext {
    pub(crate) name: String,
    pub(crate) role: String,
    pub(crate) allowed_tools: Vec<String>,
    pub(crate) file_scope: Vec<String>,
    pub(crate) instance_id: String,
    pub(crate) team_id: Option<String>,
    pub(crate) abort_flag: Option<Arc<AtomicBool>>,
    pub(crate) last_activity_ms: Option<Arc<std::sync::atomic::AtomicI64>>,
}

pub(crate) struct PendingQuestion {
    pub(crate) id: String,
    pub(crate) session_id: String,
    pub(crate) workspace: String,
    pub(crate) tx: mpsc::Sender<String>,
}

pub(crate) struct PendingPlan {
    pub(crate) id: String,
    pub(crate) session_id: String,
    pub(crate) workspace: String,
    pub(crate) tx: mpsc::Sender<String>,
}

pub(crate) struct HostState {
    config: Option<CoreConfig>,
    pub(crate) args: Vec<String>,
    pub(crate) sessions: Vec<LiveSession>,
    pub(crate) subscribers: Vec<Subscriber>,
    pub(crate) permissions: Vec<PendingPermission>,
    pub(crate) questions: Vec<PendingQuestion>,
    pub(crate) plans: Vec<PendingPlan>,
    pub(crate) sub_types: Vec<SubTypeDef>,
    pub(crate) sub_records: Vec<SubRecord>,
    pub(crate) background: Vec<BgProc>,
    pub(crate) mcp_sessions: Vec<Arc<Mutex<McpSession>>>,
    pub(crate) mcp_metrics: Vec<McpMetricEntry>,
    pub(crate) mcp_errors: Vec<(String, String)>,
    pub(crate) session_grants: Vec<String>,
    pub(crate) session_env_grants: Vec<String>,
    pub(crate) session_file_write_grants: Vec<String>,
    pub(crate) session_out_of_bounds_grants: Vec<String>,
    pub(crate) session_dangerous_grants: Vec<String>,
    pub(crate) event_replay: Vec<(String, Vec<(i64, String)>)>,
    pub(crate) event_replay_next_id: i64,
    pub(crate) running_sessions: Vec<String>,
    pub(crate) cancelled_sessions: Vec<String>,
    pub(crate) sub_counter: u64,
    stale_cleaned: i64,
    pub(crate) session_teams: Vec<(String, String)>,
    pub(crate) lead_agent_ids: Vec<(String, String)>,
    pub(crate) session_modes: Vec<(String, String)>,
    pub(crate) cursor_positions: Vec<(String, (f64, f64))>,
    pub(crate) cursor_scripts: Vec<(String, String)>,
    pub(crate) dialog_store: Vec<(String, Vec<CdpDialogEntry>)>,
    pub(crate) dialog_policies: Vec<(String, (bool, Option<String>))>,
    pub(crate) cdp_snapshots: Vec<(String, Vec<Value>, Vec<Value>)>,
    session_time_zones: Vec<(String, String)>,
    time_snapshots: Vec<(String, TimeSnapshot)>,
    pub(crate) active_dev_hook: Option<String>,
}

static STATE: OnceLock<Mutex<HostState>> = OnceLock::new();

/// Cooperative turn-abort flags (slice 162): set by /api/abort (or ACP
/// cancel), polled by the provider loop between rounds/tool calls.
pub(crate) fn request_session_abort(session_id: &str) {
    let mut guard = state().lock().unwrap();
    if !guard.cancelled_sessions.iter().any(|s| s == session_id) {
        guard.cancelled_sessions.push(session_id.to_string());
    }
}

pub(crate) fn session_abort_requested(session_id: &str) -> bool {
    state()
        .lock()
        .unwrap()
        .cancelled_sessions
        .iter()
        .any(|s| s == session_id)
}

pub(crate) fn clear_session_abort(session_id: &str) {
    state()
        .lock()
        .unwrap()
        .cancelled_sessions
        .retain(|s| s != session_id);
}

/// Flag every currently running session for cooperative abort.
/// Returns (sessionId, workspace) pairs for route broadcasts.
pub(crate) fn abort_all_running_sessions() -> Vec<(String, String)> {
    let mut guard = state().lock().unwrap();
    let running: Vec<String> = guard.running_sessions.clone();
    let mut out = Vec::new();
    for sid in &running {
        if !guard.cancelled_sessions.iter().any(|s| s == sid) {
            guard.cancelled_sessions.push(sid.clone());
        }
        let workspace = guard
            .sessions
            .iter()
            .find(|s| &s.session_id == sid)
            .map(|s| s.workspace.clone())
            .unwrap_or_default();
        out.push((sid.clone(), workspace));
    }
    out
}

pub(crate) fn session_mode_set(session_id: &str, mode: &str) -> String {
    let mut guard = state().lock().unwrap();
    let previous = guard
        .session_modes
        .iter()
        .find(|(sid, _)| sid == session_id)
        .map(|(_, m)| m.clone())
        .unwrap_or_else(|| "ask".to_string());
    if let Some(entry) = guard
        .session_modes
        .iter_mut()
        .find(|(sid, _)| sid == session_id)
    {
        entry.1 = mode.to_string();
    } else {
        guard
            .session_modes
            .push((session_id.to_string(), mode.to_string()));
    }
    previous
}

pub(crate) fn background_snapshots() -> Vec<BgSnapshot> {
    let guard = state().lock().unwrap();
    guard.background.iter().map(bg_snapshot_of).collect()
}

pub(crate) fn stale_cleaned_add(n: i64) {
    state().lock().unwrap().stale_cleaned += n;
}

pub(crate) fn stale_cleaned_get() -> i64 {
    state().lock().unwrap().stale_cleaned
}

pub(crate) fn lead_agent_id_for_session(session_id: &str) -> String {
    let mut guard = state().lock().unwrap();
    if let Some((_, aid)) = guard.lead_agent_ids.iter().find(|(s, _)| s == session_id) {
        return aid.clone();
    }
    let aid = format!("agent_{}", crate::rune_natives::rand_hex(8));
    guard
        .lead_agent_ids
        .push((session_id.to_string(), aid.clone()));
    aid
}

pub(crate) fn bind_session_team(session_id: &str, team_id: &str) {
    let mut guard = state().lock().unwrap();
    if let Some(entry) = guard
        .session_teams
        .iter_mut()
        .find(|(s, _)| s == session_id)
    {
        entry.1 = team_id.to_string();
    } else {
        guard
            .session_teams
            .push((session_id.to_string(), team_id.to_string()));
    }
}

pub(crate) fn mcp_session_count() -> usize {
    state()
        .lock()
        .map(|g| g.mcp_sessions.len())
        .unwrap_or(0)
}

pub(crate) fn background_task_matches(needle: &str) -> Vec<(String, u32)> {
    let guard = state().lock().unwrap();
    guard
        .background
        .iter()
        .filter(|b| b.id.to_lowercase().contains(needle))
        .map(|b| (b.id.clone(), b.pid))
        .collect()
}

pub(crate) fn time_zone_for_session(session_id: &str) -> Option<String> {
    let guard = state().lock().unwrap();
    guard
        .session_time_zones
        .iter()
        .find(|(sid, _)| sid == session_id)
        .map(|(_, zone)| zone.clone())
}

pub(crate) fn set_session_time_zone_value(session_id: &str, zone: String) {
    let mut guard = state().lock().unwrap();
    if let Some(entry) = guard
        .session_time_zones
        .iter_mut()
        .find(|(sid, _)| sid == session_id)
    {
        entry.1 = zone;
    } else {
        guard
            .session_time_zones
            .push((session_id.to_string(), zone));
    }
}

pub(crate) fn time_snapshot_for_session(session_id: &str) -> Option<TimeSnapshot> {
    let guard = state().lock().unwrap();
    guard
        .time_snapshots
        .iter()
        .find(|(sid, _)| sid == session_id)
        .map(|(_, snap)| snap.clone())
}

pub(crate) fn store_time_snapshot(session_id: &str, snapshot: TimeSnapshot) {
    let mut guard = state().lock().unwrap();
    if let Some(entry) = guard
        .time_snapshots
        .iter_mut()
        .find(|(sid, _)| sid == session_id)
    {
        entry.1 = snapshot;
    } else {
        guard
            .time_snapshots
            .push((session_id.to_string(), snapshot));
    }
}

pub(crate) fn session_user_messages(session_id: &str) -> Vec<String> {
    let Ok(conn) = open_rw() else {
        return Vec::new();
    };
    let Ok(mut stmt) = conn.prepare(
        "SELECT content FROM messages WHERE session_id = ?1 AND role = 'user' ORDER BY sequence_order ASC",
    ) else {
        return Vec::new();
    };
    let rows = stmt.query_map([session_id], |row| row.get::<_, String>(0));
    rows.map(|r| r.filter_map(|x| x.ok()).collect())
        .unwrap_or_default()
}

pub(crate) fn time_context_enabled_setting() -> bool {
    load_model_config_json()
        .get("settings")
        .and_then(|s| s.get("timeContextEnabled"))
        .map(|v| v != &Value::Bool(false))
        .unwrap_or(true)
}

pub(crate) fn state() -> &'static Mutex<HostState> {
    STATE.get_or_init(|| {
        Mutex::new(HostState {
            config: None,
            args: Vec::new(),
            sessions: Vec::new(),
            subscribers: Vec::new(),
            permissions: Vec::new(),
            questions: Vec::new(),
            plans: Vec::new(),
            sub_types: Vec::new(),
            sub_records: Vec::new(),
            background: Vec::new(),
            mcp_sessions: Vec::new(),
            mcp_metrics: Vec::new(),
            mcp_errors: Vec::new(),
            session_grants: Vec::new(),
            session_env_grants: Vec::new(),
            session_file_write_grants: Vec::new(),
            session_out_of_bounds_grants: Vec::new(),
            session_dangerous_grants: Vec::new(),
            event_replay: Vec::new(),
            event_replay_next_id: 0,
            running_sessions: Vec::new(),
            cancelled_sessions: Vec::new(),
            sub_counter: 0,
            stale_cleaned: 0,
            session_teams: Vec::new(),
            lead_agent_ids: Vec::new(),
            session_modes: Vec::new(),
            cursor_positions: Vec::new(),
            cursor_scripts: Vec::new(),
            dialog_store: Vec::new(),
            dialog_policies: Vec::new(),
            cdp_snapshots: Vec::new(),
            session_time_zones: Vec::new(),
            time_snapshots: Vec::new(),
            active_dev_hook: None,
        })
    })
}

pub fn configure(config: CoreConfig, argv: Vec<String>) {
    let mut guard = state().lock().unwrap();
    guard.config = Some(config);
    guard.args = argv;
    // A fresh configure is a fresh server: drop live bindings/subscribers.
    guard.sessions.clear();
    guard.subscribers.clear();
    guard.permissions.clear();
    guard.questions.clear();
    guard.plans.clear();
    guard.sub_types.clear();
    guard.sub_records.clear();
    guard.background.clear();
    guard.mcp_sessions.clear();
    guard.mcp_metrics.clear();
    guard.mcp_errors.clear();
    guard.active_dev_hook = None;
    guard.session_grants.clear();
    guard.session_env_grants.clear();
    guard.session_file_write_grants.clear();
    guard.session_out_of_bounds_grants.clear();
    guard.session_dangerous_grants.clear();
    guard.event_replay.clear();
    guard.event_replay_next_id = 0;
    guard.running_sessions.clear();
    guard.stale_cleaned = 0;
    guard.session_teams.clear();
    guard.lead_agent_ids.clear();
    guard.cdp_snapshots.clear();
    guard.session_time_zones.clear();
    guard.time_snapshots.clear();
    guard.cursor_positions.clear();
    guard.cursor_scripts.clear();
    guard.dialog_store.clear();
    guard.dialog_policies.clear();
}

pub(crate) fn current_config() -> CoreConfig {
    state()
        .lock()
        .unwrap()
        .config
        .clone()
        .unwrap_or(CoreConfig {
            config_dir: String::new(),
            db_path: String::new(),
            port: 0,
            version: String::new(),
            default_client_mode: "tline".to_string(),
            supervised: false,
        })
}

pub fn home_dir() -> PathBuf {
    if let Ok(home) = std::env::var("HOME") {
        if !home.is_empty() {
            return PathBuf::from(home);
        }
    }
    if let Ok(profile) = std::env::var("USERPROFILE") {
        if !profile.is_empty() {
            return PathBuf::from(profile);
        }
    }
    PathBuf::new()
}

/// Lexically resolve a possibly-relative path against the process CWD and
/// normalize `.`/`..` segments. Returned with `/` separators.
pub fn resolve_path(input: &str) -> String {
    let trimmed = input.trim();
    let candidate = if trimmed.is_empty() {
        std::env::current_dir().unwrap_or_default()
    } else {
        let p = Path::new(trimmed);
        if p.is_absolute() {
            p.to_path_buf()
        } else {
            std::env::current_dir().unwrap_or_default().join(p)
        }
    };
    let mut out = PathBuf::new();
    for component in candidate.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other.as_os_str()),
        }
    }
    out.to_string_lossy().replace('\\', "/")
}

// ---------------------------------------------------------------------------
// Natives callable from Rune.
// ---------------------------------------------------------------------------

/// A compiled Rune script ready to dispatch requests.
pub struct Engine {
    vm: Vm,
}

pub fn build_engine(source_text: &str) -> Result<Engine, String> {
    let mut context = Context::with_default_modules().map_err(|e| e.to_string())?;
    context
        .install(crate::rune_natives::module().map_err(|e| e.to_string())?)
        .map_err(|e| e.to_string())?;
    let runtime = Arc::new(context.runtime().map_err(|e| e.to_string())?);

    let mut sources = Sources::new();
    sources
        .insert(Source::memory(source_text).map_err(|e| e.to_string())?)
        .map_err(|e| e.to_string())?;

    let mut diagnostics = rune::Diagnostics::new();
    let result = rune::prepare(&mut sources)
        .with_context(&context)
        .with_diagnostics(&mut diagnostics)
        .build();
    let unit = match result {
        Ok(unit) => unit,
        Err(error) => {
            if !diagnostics.is_empty() {
                use rune::termcolor::{ColorChoice, StandardStream};
                let mut writer = StandardStream::stderr(ColorChoice::Never);
                let _ = diagnostics.emit(&mut writer, &sources);
            }
            return Err(error.to_string());
        }
    };
    Ok(Engine { vm: Vm::new(runtime, Arc::new(unit)) })
}

#[cfg(test)]
pub(crate) fn eval_core_bool(engine: &mut Engine, function: &str, a: &str, b: &str) -> bool {
    engine
        .vm
        .call([function], (a, b))
        .ok()
        .and_then(|value| rune::from_value::<bool>(value).ok())
        .unwrap_or(false)
}

#[cfg(test)]
pub(crate) fn eval_core_string(engine: &mut Engine, function: &str, a: &str) -> String {
    engine
        .vm
        .call([function], (a,))
        .ok()
        .and_then(|value| rune::from_value::<String>(value).ok())
        .unwrap_or_default()
}

/// Dispatch one HTTP request (as JSON text) through the Rune `handle_request`.
pub fn handle_request(engine: &mut Engine, req_json: &str) -> Result<String, String> {
    if let Some(report) = drain_report_for(req_json) {
        return Ok(report);
    }
    let output = engine
        .vm
        .call(["handle_request"], (req_json,))
        .map_err(|e| e.to_string())?;
    rune::from_value::<String>(output).map_err(|e| e.to_string())
}

fn envelope(status: u32, body: &str) -> String {
    serde_json::json!({"status": status, "body": body}).to_string()
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for i in 0..a.len() {
        diff |= a[i] ^ b[i];
    }
    diff == 0
}

/// `GET /_core/internal/drain`: the supervised-worker's authenticated
/// identity + drain report the core supervisor requires before adopting a
/// worker after a supervisor crash (and before retiring one). Served here
/// rather than in Rune because it must read live host state and the
/// supervisor-provided worker env. Fails closed (401) unless the inspect
/// token env is set and the caller presents it.
fn drain_report_for(req_json: &str) -> Option<String> {
    let req: Value = serde_json::from_str(req_json).ok()?;
    if req.get("method").and_then(|v| v.as_str()) != Some("GET") {
        return None;
    }
    if req.get("path").and_then(|v| v.as_str()) != Some("/_core/internal/drain") {
        return None;
    }
    let expected = std::env::var("SUPERAGENT_CORE_INSPECT_TOKEN").unwrap_or_default();
    let provided = req
        .pointer("/headers/x-superagent-internal-token")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    if expected.is_empty() || !constant_time_eq(expected.as_bytes(), provided.as_bytes()) {
        return Some(envelope(401, "{\"error\":\"Unauthorized\"}"));
    }

    let (sessions, sse_clients, browser_clients, pending_prompts, background_tasks, agents) = {
        let guard = state().lock().unwrap();
        (
            guard.sessions.len(),
            guard.subscribers.len(),
            guard.dialog_store.len(),
            guard.permissions.len() + guard.questions.len() + guard.plans.len(),
            guard.background.len(),
            guard
                .sub_records
                .iter()
                .filter(|r| {
                    !matches!(
                        r.status.as_str(),
                        "completed" | "failed" | "cancelled" | "canceled" | "error" | "done"
                    )
                })
                .count(),
        )
    };
    let metrics = serde_json::json!({
        "sessions": sessions,
        "sseClients": sse_clients,
        "browserClients": browser_clients,
        "pendingPrompts": pending_prompts,
        "backgroundTasks": background_tasks,
        "agents": agents,
        "cliBridgeSessions": 0,
        "detachedCliBridgeSessions": 0,
        "scheduledJobs": crate::daemon_exec::scheduler_active_jobs_count(),
        "remoteTasks": 0,
        "daemonRunning": if crate::daemon_exec::scheduler_is_running() { 1 } else { 0 },
        "museWatcher": 0,
    });

    let transport_isolated =
        std::env::var("SUPERAGENT_CORE_TRANSPORT_ISOLATED").as_deref() == Ok("1");
    let vision_owner = std::env::var("SUPERAGENT_CORE_VISION_OWNER").as_deref() == Ok("1");
    // Mirror evaluateCoreDrain (coreDrainInspection.ts) blocker semantics.
    let mut blockers: Vec<String> = Vec::new();
    if !transport_isolated {
        blockers.push("transport isolation not verified".to_string());
    }
    if vision_owner {
        blockers.push("owns fixed-port vision helper".to_string());
    }
    if let Value::Object(map) = &metrics {
        for (name, count) in map {
            let n = count.as_u64().unwrap_or(0);
            if n > 0 {
                blockers.push(format!("{name}: {n}"));
            }
        }
    }
    let pid = std::env::var("SUPERAGENT_CORE_WORKER_PID")
        .ok()
        .and_then(|v| v.parse::<i64>().ok())
        .filter(|p| *p > 0)
        .unwrap_or_else(|| i64::from(std::process::id()));
    let report = serde_json::json!({
        "pid": pid,
        "workerGenerationId": std::env::var("SUPERAGENT_CORE_GENERATION_ID").unwrap_or_default(),
        "transportIsolated": transport_isolated,
        "visionOwner": vision_owner,
        "safe": blockers.is_empty(),
        "blockers": blockers,
        "metrics": metrics,
    });
    Some(envelope(200, &report.to_string()))
}

const LEDGER_SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS chat_turns (
  turn_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  workspace TEXT NOT NULL,
  client_mode TEXT NOT NULL,
  digest TEXT NOT NULL,
  message_json TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('accepted','queued','recoverable','running','completed','failed','cancelled','interrupted')),
  error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  started_at INTEGER,
  finished_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_chat_turns_session ON chat_turns(session_id, created_at);
CREATE INDEX IF NOT EXISTS idx_chat_turns_status ON chat_turns(state, updated_at);
CREATE TABLE IF NOT EXISTS chat_event_journal (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  event_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_chat_journal_session ON chat_event_journal(session_id, id);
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
  reason TEXT NOT NULL
);
";

/// Create the chat runtime ledger tables if absent (chatRuntimeLedger.db()).
pub fn ensure_runtime_tables() {
    if let Ok(conn) = open_rw() {
        let _ = conn.execute_batch(
            "PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; \
             PRAGMA foreign_keys=ON; PRAGMA auto_vacuum=INCREMENTAL; \
             PRAGMA temp_store=MEMORY; PRAGMA cache_size=-16000;",
        );
        let _ = conn.execute_batch(LEDGER_SCHEMA);
        let _ = conn.execute_batch(HISTORY_SCHEMA);
        let _ = conn.execute_batch(MEMORY_SCHEMA);
        let _ = conn.execute_batch(LOCK_SCHEMA);
    }
}

/// History schema bootstrap for fresh config dirs (mirrors the live
/// history.db tables the TS storage layer creates; IF NOT EXISTS keeps
/// existing databases untouched).
pub(crate) const MEMORY_SCHEMA: &str = "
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
";

// `idx_teams_workspace` is created by `team_tools::open_team_db` after the
// legacy column/status migrations: a teams table created before boards carried
// a workspace has no `workspace` column until those migrations run, and SQLite
// rejects an index over a missing column (same split as the TS schema comment).
pub(crate) const TEAM_SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS teams (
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
CREATE TABLE IF NOT EXISTS team_members (
  team_id         TEXT NOT NULL,
  agent_id        TEXT NOT NULL,
  type_name       TEXT NOT NULL,
  role            TEXT NOT NULL,
  status          TEXT NOT NULL CHECK (status IN ('active','idle','left','failed')),
  current_task_id TEXT,
  last_seen_seq   INTEGER NOT NULL DEFAULT 0,
  joined_at       INTEGER NOT NULL,
  PRIMARY KEY (team_id, agent_id)
);
CREATE TABLE IF NOT EXISTS team_tasks (
  team_id          TEXT NOT NULL,
  id               TEXT NOT NULL,
  title            TEXT NOT NULL,
  description      TEXT NOT NULL DEFAULT '',
  status           TEXT NOT NULL CHECK (status IN
                     ('pending','claimed','in_progress','blocked','review','done','cancelled')),
  assignee         TEXT,
  claimed_at       INTEGER,
  lease_expires_at INTEGER,
  depends_on       TEXT NOT NULL DEFAULT '[]',
  file_scope       TEXT NOT NULL DEFAULT '[]',
  acceptance       TEXT NOT NULL DEFAULT '[]',
  evidence         TEXT NOT NULL DEFAULT '[]',
  blockers         TEXT NOT NULL DEFAULT '[]',
  revision         INTEGER NOT NULL DEFAULT 1,
  attempts         INTEGER NOT NULL DEFAULT 0,
  max_attempts     INTEGER NOT NULL DEFAULT 3,
  last_error       TEXT,
  verified_by      TEXT,
  verified_at      INTEGER,
  created_at       INTEGER NOT NULL,
  updated_at       INTEGER NOT NULL,
  PRIMARY KEY (team_id, id)
);
CREATE TABLE IF NOT EXISTS team_events (
  seq      INTEGER PRIMARY KEY AUTOINCREMENT,
  team_id  TEXT NOT NULL,
  at       INTEGER NOT NULL,
  kind     TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  payload  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_team_tasks_board  ON team_tasks(team_id, status);
CREATE INDEX IF NOT EXISTS idx_team_events_team  ON team_events(team_id, seq);
CREATE INDEX IF NOT EXISTS idx_team_members_live ON team_members(team_id, status);
";

pub(crate) const LOCK_SCHEMA: &str = "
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
  terminal_type TEXT,
  heartbeat_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_file_locks_session ON file_locks_current(session_id);
CREATE INDEX IF NOT EXISTS idx_file_locks_expires ON file_locks_current(expires_at);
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
";

const HISTORY_SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  file_path TEXT NOT NULL,
  display_name TEXT NOT NULL,
  message_count INTEGER NOT NULL DEFAULT 0,
  last_modified INTEGER NOT NULL,
  preview TEXT NOT NULL DEFAULT '',
  working_directory TEXT,
  plan_state TEXT,
  active_preset TEXT,
  extra_data TEXT,
  tags TEXT,
  workspace_id TEXT,
  created_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now') * 1000),
  updated_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now') * 1000),
  first_chat TEXT,
  last_chat TEXT,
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
CREATE TABLE IF NOT EXISTS workspaces (
  id TEXT PRIMARY KEY,
  path TEXT NOT NULL UNIQUE,
  is_trusted INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now') * 1000),
  updated_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now') * 1000),
  name TEXT
);
CREATE INDEX IF NOT EXISTS idx_sessions_last_modified ON sessions(last_modified DESC);
CREATE INDEX IF NOT EXISTS idx_messages_session_seq ON messages(session_id, sequence_order);
CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
  session_id UNINDEXED,
  role UNINDEXED,
  content,
  display_name
);
";

#[allow(dead_code)]
#[derive(Clone)]
pub struct TurnRequest {
    pub(crate) session_id: String,
    pub(crate) workspace: String,
    pub(crate) client_mode: String,
    pub(crate) agent_profile: String,
    pub(crate) provider_base_url: String,
    pub(crate) provider_api_key: String,
    pub(crate) provider_model: String,
    pub(crate) provider_type: String,
    pub(crate) provider_error: String,
    /// Ready-to-send header lines (`Name: value`) from a plugin provider recipe.
    pub(crate) provider_headers: Vec<String>,
    pub(crate) system_prompt: String,
    pub(crate) model_limit: i64,
    pub(crate) working_limit: i64,
    pub(crate) subagent: Option<SubContext>,
}

pub(crate) fn is_readonly_command(command: &str) -> bool {
    // Slice policy (U31): a small read-only allowlist runs without prompting;
    // everything else goes through the permission flow.
    let mut text = command.trim().to_lowercase();
    for prefix in ["cmd /c ", "powershell -command ", "powershell -c "] {
        if let Some(rest) = text.strip_prefix(prefix) {
            text = rest.trim().to_string();
        }
    }
    let first = text.split_whitespace().next().unwrap_or("");
    matches!(
        first,
        "echo" | "pwd" | "ls" | "dir" | "cat" | "type" | "head" | "tail" | "whoami" | "hostname"
    ) || (first == "git"
        && matches!(
            text.split_whitespace().nth(1),
            Some("status" | "log" | "diff" | "show" | "branch")
        ))
}

#[cfg(test)]
#[path = "host_tests.rs"]
mod tests;
