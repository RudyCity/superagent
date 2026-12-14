//! Host natives exposed to the Core Rune script (`core.rn`).
//!
//! The script owns all routing/application logic; Rust provides only what
//! Rune cannot do itself: SQLite access (`db_query`), filesystem reads, path
//! resolution, the clock, and small string/JSON helpers. This mirrors the
//! host split proven by the Rune attach client (`apps/superagent-attach`).

use rune::{Context, Module, Source, Sources, Vm};
use crate::background_logs::{perform_list_logs, perform_log_grep, perform_log_slice, ResolvedLog};
use crate::time_context::TimeSnapshot;
use crate::action_errors::{format_unknown_action_error, format_unknown_action_error_note};
use crate::git_tools::{execute_git_action, execute_git_worktree};
use crate::web_tools::{execute_fetch_url, execute_search_journal, execute_web_search};
use crate::studio_tools::{
    execute_motion_generate, execute_motion_revise, execute_motion_status,
    execute_motion_upscale, execute_studio_clip_edit, execute_studio_desktop_focus,
    execute_studio_edit_project, execute_studio_inspect_project, execute_studio_list_projects,
    stu_normalize_path,
};
pub(crate) use crate::service_tools::{svc_int_of, svc_now_ms};
pub(crate) use crate::rmemory_tools::{rm_arg_string, RMEMORY_SCHEMA};
pub(crate) use crate::selfdev_tools::{
    selfdev_config, selfdev_event_get, skill_to_kebab, SelfDevCfg, SELFDEV_EVENTS_SCHEMA,
};
use crate::selfdev_tools::{execute_selfdev_review, execute_synthesize_skill, selfdev_injection_block};
use crate::cli_bridge_tools::{cli_jobs_store, cli_sessions_store, execute_cli_bridge};
pub(crate) use crate::browser_tools::{
    vis_eval, vis_home_dir, NO_BROWSER_CONTROL_CONNECTION_MSG, NO_BROWSER_CONNECTION_MSG,
};
pub(crate) use crate::browser_tools::{
    cdp_coord_sha_hex, cdp_listening_pid, ms_to_iso8601, run_hidden_full, run_ps_encoded,
};
use crate::browser_tools::{
    execute_capture_tab_fullpage_pdf, execute_chrome_extension_status, execute_close_chrome_profile,
    execute_close_chrome_window, execute_control_browser_macro_run, execute_control_browser_macro_save,
    execute_control_browser_tab, execute_control_chrome_vision, execute_extract_page_content_markdown,
    execute_get_active_browser_tabs, execute_get_browser_console_logs, execute_get_browser_network_logs,
    execute_launch_chrome_profile, execute_list_chrome_extensions, execute_list_chrome_profiles,
    execute_list_running_chrome, execute_manage_browser_cookies_storage, execute_manage_chrome_bookmarks,
    execute_manage_chrome_downloads, execute_manage_chrome_history, execute_playwright_screenshot,
    execute_screenshot, execute_set_browser_emulation, execute_set_network_conditions,
    execute_stop_browser_runtime, execute_vision_to_code,
};
pub(crate) use crate::plugin_tools::{pl_as_string, pl_content_matches, pl_split_shell_words};
use crate::skill_tools::{execute_get_skills, execute_switch_mode, execute_use_skill};
pub(crate) use crate::shared_tools::{
    acquire_write_lock, import_legacy_pinned, redact_memory_secrets, redact_memory_secrets_cap,
    release_write_lock, save_shared_entry, slash_norm_path, SharedEntry,
};
pub(crate) use crate::bg_tools::{
    bg_poll_all, BgProc, BgSnapshot, hidden_command, run_hidden, PROTECTED_PROCESS_NAMES,
};
pub(crate) use crate::mcp_tools::{
    mcp_disconnect, mcp_disconnect_all, mcp_metric_percentile, mcp_metrics_record,
    mcp_metrics_snapshot, mcp_session_status, McpMetricEntry, McpSession,
};
pub(crate) use crate::lifecycle_tools::{
    core_control_lifecycle, core_http_read_response, core_prepare_lifecycle,
    core_supervisor_request, core_validate_operation_id,
};
use crate::lifecycle_tools::{execute_control_superagent_tray, execute_manage_core};
pub(crate) use crate::provider::{run_provider_turn_inner, ToolCallAccum};
use crate::provider::{connect_provider_io, parse_provider_url, provider_http, ChunkedReaderG};
pub(crate) use crate::http_schedule::{http_get_full, http_get_text, schedule_num_fmt};
pub(crate) use crate::turn_journal::*;
pub use crate::turn_journal::{broadcast_event_json, replay_frames, subscribe_events, unsubscribe_events};
pub(crate) use crate::rune_natives::*;
pub(crate) use crate::misc_tools::{
    execute_get_muse_direct_chat_readiness, execute_get_remote_service_status,
    execute_no_browser_control, load_model_config_json, normalized_project_path,
    path_last_segment, path_parent_segment, session_team_binding, sha256_hex,
    team_actor_session_team, iso_canonical, iso_from_ms, iso_parse_ms,
    PLUGIN_DEFAULT_TIMEOUT_MS, PLUGIN_KINDS, PLUGIN_KNOWN_EVENTS, PLUGIN_KNOWN_PROMPT_SLOTS,
    PLUGIN_SCHEMA_V2,
};
pub(crate) use crate::exec_helpers::{
    resolve_against_workspace, run_argv, run_shell_command, search_workspace,
};
pub(crate) use crate::proc_helpers::{
    execute_free_port, get_process_details, is_protected_process, kill_process_tree,
    kill_specific_process, remove_background_record, taskkill_sync, ProcDetails,
};
pub(crate) use crate::http_schedule::execute_schedule;
pub(crate) use crate::policy::*;
pub(crate) use crate::compaction::{
    archive_tool_output, content_text_of, format_tool_evidence, load_history_messages,
    maybe_compact, read_archived_tool_output, session_file_path, strip_old_tool_results,
};
#[cfg(test)]
pub(crate) use crate::compaction::*;
use crate::provider::run_provider_turn;
use crate::history_tools::{
    execute_inspect_session, execute_load_pinned_session, execute_search_history,
    execute_search_pinned_knowledge,
};
use crate::subagent_tools::{
    execute_define_subagent, execute_invoke_subagent, execute_manage_subagents, execute_send_message,
};
use crate::lan_tools::{
    execute_android_cli, execute_lan_support, execute_request_parent_approval, execute_transfer_ssh_file,
};
use crate::mcp_tools::{execute_call_mcp_tool, execute_list_mcp_tools, execute_manage_mcp};
use crate::bg_tools::{
    execute_inspect_background_log, execute_kill_background_process,
    execute_kill_process, execute_manage_background, execute_read_tool_archive,
    bg_snapshot_of, execute_run_background, execute_view_background_processes,
    session_working_dir_public,
};
use crate::shared_tools::{
    execute_generate_lock_report, execute_get_lock_stats, execute_present_plan,
    execute_read_shared_memory, execute_resolve_lock_conflict, execute_save_shared_memory,
    execute_unlock_file,
};
use crate::plugin_tools::{
    execute_plugin_diff, execute_plugin_enable, execute_plugin_scaffold, execute_plugin_test,
    execute_plugin_validate,
};
use crate::tool_schemas::{
    describe_tools_text, normalize_sub_role, resolve_sub_role, role_allowed_tools,
    tool_catalog_text, tool_description, tool_schemas,
};
use crate::file_tools::{
    execute_apply_patch, execute_glob, execute_grep, execute_list_directory, execute_multi_replace_file_content,
    execute_read_file, execute_replace_file_content, execute_ripgrep_search, execute_run_command,
    execute_write_file,
};
use crate::browser_tools::{
    cdp_list_targets, cdp_loose_bool, cdp_num_fmt, cdp_page_client, cdp_port,
    execute_browser_runtime_status, execute_control_chrome_cdp, execute_request_human_takeover,
    execute_return_to_agent, execute_takeover_status, CdpClient, CdpDialogEntry,
};
use crate::pdf_tools::{
    execute_pdf_edit, execute_pdf_edit_vector_exact, execute_pdf_extract, execute_pdf_inspect,
    execute_pdf_ocr, execute_pdf_ocr_searchable, execute_pdf_redact_raster, execute_pdf_render,
    execute_pdf_sign, execute_pdf_split, execute_pdf_verify, execute_pdf_verify_signature,
    pdf_doc_load, pdf_fmt_num, pdf_page_text, pdf_root_dir, pdf_sha_bytes, pdf_within,
    resolve_bundled_script,
    resolve_bundled_script_dir, strip_extended_prefix, PdfFail,
};
use crate::rmemory_tools::{
    execute_rmemory_archive_recovery, execute_rmemory_consolidate,
    execute_rmemory_conversation_add, execute_rmemory_conversation_search,
    execute_rmemory_delete, execute_rmemory_doctor, execute_rmemory_export,
    execute_rmemory_inspect, execute_rmemory_migrate_legacy, execute_rmemory_native,
    execute_rmemory_read_cos, execute_rmemory_retention_review, execute_rmemory_retry,
    execute_rmemory_review, execute_rmemory_revise, execute_rmemory_save,
    execute_rmemory_search, execute_rmemory_stats, execute_rmemory_status,
    rmemory_project_id,
    execute_rmemory_suggest, execute_rmemory_task_summary, rm_scan_archive,
};
pub(crate) use crate::team_tools::{
    team_arg_i64, team_arg_string, team_arg_string_array, team_coordination_enabled, team_loose_value,
};
use crate::team_tools::{
    execute_team_close, execute_team_create, execute_team_goal, execute_team_inbox,
    execute_team_leave, execute_team_message, execute_team_pause, execute_team_resume,
    execute_team_status, execute_team_task, open_team_db, team_build_snapshot, team_get_swept,
};
use crate::service_tools::{execute_manage_services, svc_http_get};
use crate::desktop_tools::{
    desk_list_windows_raw, desk_requests, desk_role_of, desk_sessions, desk_uia_elements,
    execute_desktop_ui,
};
use crate::media_tools::{
    execute_media_batch, execute_media_capabilities, execute_media_convert,
    execute_media_inspect, execute_media_plan, execute_media_transform, media_probe,
};
use crate::document_tools::{
    csv_escape, execute_office_cli, execute_read_document, find_subsequence, xlsx_shared_strings,
    xlsx_sheet_rows, xlsx_to_sheets, zip_entry,
    zip_read_entries,
};
use crate::process_tools::{
    execute_find_process, execute_inspect_port, free_port_impl, inspect_port_impl, port_arg,
};
use crate::prompt_capability::{
    capability_line_for_tools, replace_capability_line, STUDIO_TOOLSET_NAMES,
};
use rusqlite::{params_from_iter, types::Value as SqlValue, Connection, OpenFlags};
use serde_json::{Map, Value};
use std::io::{self, BufRead, BufReader, Read, Write};
use std::net::TcpStream;
use std::path::{Component, Path, PathBuf};
use std::sync::{mpsc, Arc, Mutex, OnceLock};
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
pub(crate) struct SubRecord {
    pub(crate) id: String,
    pub(crate) parent_session: String,
    pub(crate) type_name: String,
    pub(crate) role: String,
    pub(crate) status: String,
    pub(crate) result: Option<String>,
    pub(crate) inbox: Vec<String>,
    pub(crate) file_scope: Vec<String>,
}

#[derive(Clone)]
pub(crate) struct SubContext {
    pub(crate) name: String,
    pub(crate) role: String,
    pub(crate) allowed_tools: Vec<String>,
    pub(crate) file_scope: Vec<String>,
    pub(crate) instance_id: String,
    pub(crate) team_id: Option<String>,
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
    pub(crate) session_grants: Vec<String>,
    pub(crate) running_sessions: Vec<String>,
    pub(crate) sub_counter: u64,
    stale_cleaned: i64,
    pub(crate) session_teams: Vec<(String, String)>,
    pub(crate) session_modes: Vec<(String, String)>,
    pub(crate) cursor_positions: Vec<(String, (f64, f64))>,
    pub(crate) cursor_scripts: Vec<(String, String)>,
    pub(crate) dialog_store: Vec<(String, Vec<CdpDialogEntry>)>,
    pub(crate) dialog_policies: Vec<(String, (bool, Option<String>))>,
    pub(crate) cdp_snapshots: Vec<(String, Vec<Value>, Vec<Value>)>,
    session_time_zones: Vec<(String, String)>,
    time_snapshots: Vec<(String, TimeSnapshot)>,
}

static STATE: OnceLock<Mutex<HostState>> = OnceLock::new();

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
            session_grants: Vec::new(),
            running_sessions: Vec::new(),
            sub_counter: 0,
            stale_cleaned: 0,
            session_teams: Vec::new(),
            session_modes: Vec::new(),
            cursor_positions: Vec::new(),
            cursor_scripts: Vec::new(),
            dialog_store: Vec::new(),
            dialog_policies: Vec::new(),
            cdp_snapshots: Vec::new(),
            session_time_zones: Vec::new(),
            time_snapshots: Vec::new(),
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
    guard.session_grants.clear();
    guard.running_sessions.clear();
    guard.stale_cleaned = 0;
    guard.session_teams.clear();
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

/// Dispatch one HTTP request (as JSON text) through the Rune `handle_request`.
pub fn handle_request(engine: &mut Engine, req_json: &str) -> Result<String, String> {
    let output = engine
        .vm
        .call(["handle_request"], (req_json,))
        .map_err(|e| e.to_string())?;
    rune::from_value::<String>(output).map_err(|e| e.to_string())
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
  pinned_messages TEXT,
  reason TEXT NOT NULL
);
";

/// Create the chat runtime ledger tables if absent (chatRuntimeLedger.db()).
pub fn ensure_runtime_tables() {
    if let Ok(conn) = open_rw() {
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
CREATE INDEX IF NOT EXISTS idx_teams_workspace ON teams(workspace COLLATE NOCASE);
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
  terminal_type TEXT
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

pub(crate) fn execute_tool(req: &TurnRequest, tc: &ToolCallAccum, args: &Value, description: &str) -> (String, bool) {
    // Short-name aliases registered by TS systemTools/fileEditTools/
    // shellTools delegate to the canonical slice tools.
    let effective_name: &str = match tc.name.as_str() {
        "read" => "read_file",
        "write" | "write_to_file" => "write_file",
        "edit" => "replace_file_content",
        "bash" => "run_command",
        other => other,
    };
    let mut args_owned: Value = args.clone();
    if tc.name == "write_to_file" {
        let files_present = args
            .get("files")
            .and_then(|v| v.as_array())
            .map(|a| !a.is_empty())
            .unwrap_or(false);
        let singular = args.get("filePath").and_then(|v| v.as_str()).is_some()
            && args.get("content").and_then(|v| v.as_str()).is_some();
        if !files_present && !singular {
            return (
                "Error: Single-file write is disabled in both single and multi modes. Always pass files as an array, including for one file: { files: [{ filePath, content, overwrite? }] }."
                    .to_string(),
                true,
            );
        }
        if let Some(files) = args.get("files").and_then(|v| v.as_array()) {
            if files.len() > 50 {
                return (
                    "Error: write_to_file accepts at most 50 files per batch.".to_string(),
                    true,
                );
            }
        }
    }
    if tc.name == "edit" {
        fn rename_edit_keys(obj: &mut serde_json::Map<String, Value>) {
            if let Some(v) = obj.remove("oldString") {
                obj.entry("targetContent".to_string()).or_insert(v);
            }
            if let Some(v) = obj.remove("newString") {
                obj.entry("replacementContent".to_string()).or_insert(v);
            }
        }
        if let Some(obj) = args_owned.as_object_mut() {
            rename_edit_keys(obj);
        }
        if let Some(edits) = args_owned.get_mut("edits").and_then(|v| v.as_array_mut()) {
            for item in edits.iter_mut() {
                if let Some(obj) = item.as_object_mut() {
                    rename_edit_keys(obj);
                }
            }
        }
    }
    let args = &args_owned;
    let get_str = |key: &str| {
        args.get(key)
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string()
    };
    if let Some(sub) = &req.subagent {
        if !sub
            .allowed_tools
            .iter()
            .any(|t| t == &tc.name || t == effective_name)
        {
            return (
                format!(
                    "Error: Tool '{}' is not available to subagent role '{}'",
                    tc.name, sub.role
                ),
                true,
            );
        }
    }
    if req.agent_profile == "studio" {
        if !STUDIO_TOOLSET_NAMES.contains(&effective_name)
            && !STUDIO_TOOLSET_NAMES.contains(&tc.name.as_str())
        {
            return (
                format!(
                    "Error: Tool '{}' is not available to the Studio agent profile",
                    tc.name
                ),
                true,
            );
        }
    }
    // TS enforceModeToolPolicy (permissions.ts): only 'ask' restricts, and
    // only the READ_ONLY_MODE_TOOLS set may run. Slice equivalents:
    // read_file == TS read; git_action read-only subactions; switch_mode
    // stays callable so the model can leave ask mode (switchNotice).
    {
        let ask_mode = state()
            .lock()
            .map(|g| {
                g.session_modes
                    .iter()
                    .find(|(sid, _)| sid == &req.session_id)
                    .map(|(_, m)| m.clone())
            })
            .unwrap_or(None)
            == Some("ask".to_string());
        if ask_mode && req.agent_profile != "studio" {
            const READ_ONLY_MODE_TOOLS: &[&str] = &[
                "read",
                "ripgrep_search",
                "glob",
                "grep",
                "list_tools",
                "describe_tool",
                "get_skills",
                "use_skill",
                "ask_question",
                "inspect_port",
                "find_process",
                "inspect_session",
                "search_history",
                "search_pinned_knowledge",
                "load_pinned_session",
                "rmemory_search",
                "git_status",
                "git_diff",
                "git_log",
                "git_show",
                "git_worktree",
            ];
            let git_readonly = effective_name == "git_action"
                && ["status", "diff", "log", "show"].contains(
                    &args.get("action").and_then(|v| v.as_str()).unwrap_or(""),
                );
            let allowed = READ_ONLY_MODE_TOOLS.contains(&tc.name.as_str())
                || effective_name == "read_file"
                || tc.name == "switch_mode"
                || git_readonly;
            if !allowed {
                return (
                    format!(
                        "Error: Tool \"{}\" is blocked because the agent is in 'ask' mode (read-only). Switch mode first with switch_mode, or ask the user to approve the change.",
                        tc.name
                    ),
                    true,
                );
            }
        }
    }
    match effective_name {
        "run_command" => execute_run_command(req, tc, args, description),
        "read_file" => execute_read_file(req, tc, args, description),
        "write_file" => execute_write_file(req, tc, args, description),
        "ripgrep_search" => execute_ripgrep_search(req, tc, args, description),
        "grep" => execute_grep(req, tc, args, description),
        "list_directory" => execute_list_directory(req, tc, args, description),
        "git_action" => execute_git_action(req, tc, args, description),
        "git_worktree" => execute_git_worktree(req, tc, args, description),
        "schedule" => execute_schedule(args),
        "replace_file_content" => execute_replace_file_content(req, tc, args, description),
        "multi_replace_file_content" => execute_multi_replace_file_content(req, tc, args, description),
        "apply_patch" => execute_apply_patch(req, tc, args, description),
        "list_tools" => {
            let mut query = get_str("query");
            if query.is_empty() {
                query = get_str("intent");
            }
            (tool_catalog_text(&query), false)
        }
        "describe_tool" => {
            let names: Vec<String> = args
                .get("names")
                .and_then(|v| v.as_array())
                .map(|items| {
                    items
                        .iter()
                        .filter_map(|v| v.as_str().map(|s| s.to_string()))
                        .collect()
                })
                .unwrap_or_default();
            if names.is_empty() {
                return ("Error: describe_tool requires names:[...]".to_string(), true);
            }
            (describe_tools_text(&names), false)
        }
        "glob" => execute_glob(req, tc, args, description),
        "define_subagent" => execute_define_subagent(args),
        "invoke_subagent" => execute_invoke_subagent(req, args),
        "manage_subagents" => execute_manage_subagents(req, args),
        "send_message" => execute_send_message(req, args),
        "inspect_session" => execute_inspect_session(args),
        "list_mcp_tools" => execute_list_mcp_tools(args),
        "call_mcp_tool" => execute_call_mcp_tool(req, tc, args, description),
        "search_history" => execute_search_history(req, args),
        "search_pinned_knowledge" => execute_search_pinned_knowledge(req, args),
        "load_pinned_session" => execute_load_pinned_session(args),
        "get_skills" => execute_get_skills(req, args),
        "use_skill" => execute_use_skill(req, args),
        "switch_mode" => execute_switch_mode(req, args),
        "web_search" => execute_web_search(args),
        "search_journal" => execute_search_journal(args),
        "manage_mcp" => execute_manage_mcp(req, args),
        "control_superagent_tray" => execute_control_superagent_tray(args),
        "playwright_screenshot" => execute_playwright_screenshot(req, tc, args, description),
        "list_running_chrome" => execute_list_running_chrome(),
        "close_chrome_profile" => execute_close_chrome_profile(req, tc, args, description),
        "close_chrome_window" => execute_close_chrome_window(args),
        "list_chrome_profiles" => execute_list_chrome_profiles(args),
        "launch_chrome_profile" => execute_launch_chrome_profile(req, tc, args, description),
        "fetch_url" => execute_fetch_url(args),
        "run_background_process" => execute_run_background(req, tc, args, description),
        "inspect_background_log" => execute_inspect_background_log(req, args),
        "kill_process" => execute_kill_process(req, tc, args, description),
        "inspect_port" => execute_inspect_port(args),
        "free_port" => execute_free_port(req, tc, args, description),
        "find_process" => execute_find_process(args),
        "manage_background_process" => execute_manage_background(req, args),
        "read_tool_archive" => execute_read_tool_archive(req, args),
        "present_plan" => execute_present_plan(req, args),
        "save_shared_memory" => execute_save_shared_memory(req, args),
        "read_shared_memory" => execute_read_shared_memory(req, args),
        "unlock_file" => execute_unlock_file(req, args),
        "get_lock_stats" => execute_get_lock_stats(req),
        "resolve_lock_conflict" => execute_resolve_lock_conflict(req, args),
        "generate_lock_report" => execute_generate_lock_report(req, args),
        "team_create" => execute_team_create(req, args),
        "team_goal" => execute_team_goal(req, args),
        "team_task" => execute_team_task(req, args),
        "team_status" => execute_team_status(req, args),
        "team_message" => execute_team_message(req, args),
        "team_inbox" => execute_team_inbox(req, args),
        "team_leave" => execute_team_leave(req, args),
        "team_close" => execute_team_close(req, args),
        "team_pause" => execute_team_pause(req, args),
        "team_resume" => execute_team_resume(req, args),
        "team_start" => execute_team_resume(req, args),
        "rmemory_status" => execute_rmemory_status(),
        "rmemory_retry" => execute_rmemory_retry(req),
        "rmemory_search" => execute_rmemory_search(req, args),
        "rmemory_inspect" => execute_rmemory_inspect(req, args),
        "rmemory_export" => execute_rmemory_export(req, args),
        "rmemory_delete" => execute_rmemory_delete(req, args),
        "rmemory_save" => execute_rmemory_save(req, args),
        "rmemory_conversation_add" => execute_rmemory_conversation_add(req, args),
        "rmemory_conversation_search" => execute_rmemory_conversation_search(req, args),
        "rmemory_revise" => execute_rmemory_revise(req, args),
        "rmemory_review" => execute_rmemory_review(req, args),
        "rmemory_retention_review" => execute_rmemory_retention_review(req, args),
        "rmemory_suggest" => execute_rmemory_suggest(args),
        "rmemory_stats" => execute_rmemory_stats(),
        "rmemory_doctor" => execute_rmemory_doctor(),
        "rmemory_read_cos" => execute_rmemory_read_cos(args),
        "rmemory_migrate_legacy" => execute_rmemory_migrate_legacy(req, tc, args, description),
        "rmemory_task_summary" => execute_rmemory_task_summary(req, tc, args, description),
        "rmemory_archive_recovery" => execute_rmemory_archive_recovery(req, tc, args, description),
        "rmemory_native" => execute_rmemory_native(req, args),
        "rmemory_consolidate" => execute_rmemory_consolidate(req),
        "kill_background_process" => execute_kill_background_process(args),
        "view_background_processes" => execute_view_background_processes(args),
        "get_remote_service_status" => execute_get_remote_service_status(args),
        "get_muse_direct_chat_readiness" => execute_get_muse_direct_chat_readiness(args),
        "plugin_scaffold" => execute_plugin_scaffold(req, tc, args, description),
        "plugin_validate" => execute_plugin_validate(req, args),
        "plugin_test" => execute_plugin_test(req, tc, args, description),
        "plugin_diff" => execute_plugin_diff(req, args),
        "plugin_enable" => execute_plugin_enable(req, tc, args, description),
        "request_human_takeover" => execute_request_human_takeover(args),
        "takeover_status" => execute_takeover_status(args),
        "return_to_agent" => execute_return_to_agent(args),
        "list_chrome_extensions" => execute_list_chrome_extensions(args),
        "manage_chrome_downloads" => execute_manage_chrome_downloads(),
        "manage_chrome_history" => execute_manage_chrome_history(args),
        "run_headless_browser" => execute_no_browser_control(),
        "simulate_virtual_cursor" => execute_no_browser_control(),
        "control_isolated_cdp" => execute_no_browser_control(),
        "control_browser_tab" => execute_control_browser_tab(),
        "control_browser_macro_save" => execute_control_browser_macro_save(args),
        "control_browser_macro_run" => execute_control_browser_macro_run(args),
        "lan_support" => execute_lan_support(args),
        "request_parent_approval" => execute_request_parent_approval(),
        "transfer_ssh_file" => execute_transfer_ssh_file(),
        "manage_core" => execute_manage_core(args),
        "android_cli" => execute_android_cli(req, args),
        "manage_services" => execute_manage_services(args),
        "control_chrome_vision" => execute_control_chrome_vision(args),
        "vision_to_code" => execute_vision_to_code(req, args),
        "screenshot" => execute_screenshot(req),
        "motion_generate" => execute_motion_generate(req, args),
        "studio_generate" => execute_motion_generate(req, args),
        "motion_revise" => execute_motion_revise(req, args),
        "studio_revise" => execute_motion_revise(req, args),
        "motion_status" => execute_motion_status(req, args, false),
        "studio_status" => execute_motion_status(req, args, true),
        "motion_upscale" => execute_motion_upscale(req, args, false),
        "studio_upscale" => execute_motion_upscale(req, args, true),
        "studio_list_projects" => execute_studio_list_projects(req),
        "studio_inspect_project" => execute_studio_inspect_project(req, args),
        "studio_edit_project" => execute_studio_edit_project(req, args),
        "studio_clip_edit" => execute_studio_clip_edit(req, args),
        "studio_desktop_focus" => execute_studio_desktop_focus(req, args),
        "cli_bridge" => execute_cli_bridge(req, args),
        "desktop_ui" => execute_desktop_ui(req, args),
        "browser_runtime_status" => execute_browser_runtime_status(args),
        "control_chrome_cdp" => execute_control_chrome_cdp(req, tc, args, description),
        "read_document" => execute_read_document(req, tc, args, description),
        "office_cli" => execute_office_cli(req, tc, args, description),
        "pdf_inspect" => execute_pdf_inspect(req, args),
        "pdf_extract" => execute_pdf_extract(req, args),
        "pdf_verify" => execute_pdf_verify(req, args),
        "pdf_render" => execute_pdf_render(req, tc, args, description),
        "pdf_ocr" => execute_pdf_ocr(req, tc, args, description),
        "pdf_redact_raster" => execute_pdf_redact_raster(req, tc, args, description),
        "pdf_sign" => execute_pdf_sign(req, tc, args, description),
        "pdf_verify_signature" => execute_pdf_verify_signature(req, args),
        "pdf_edit_vector_exact" => execute_pdf_edit_vector_exact(req, tc, args, description),
        "pdf_ocr_searchable" => execute_pdf_ocr_searchable(req, tc, args, description),
        "get_active_browser_tabs" => execute_get_active_browser_tabs(),
        "chrome_extension_status" => execute_chrome_extension_status(),
        "manage_chrome_bookmarks" => execute_manage_chrome_bookmarks(args),
        "stop_browser_runtime" => execute_stop_browser_runtime(req, tc, args, description),
        "extract_page_content_markdown" => execute_extract_page_content_markdown(),
        "capture_tab_fullpage_pdf" => execute_capture_tab_fullpage_pdf(),
        "manage_browser_cookies_storage" => execute_manage_browser_cookies_storage(),
        "set_browser_emulation" => execute_set_browser_emulation(),
        "set_network_conditions" => execute_set_network_conditions(),
        "get_browser_console_logs" => execute_get_browser_console_logs(),
        "get_browser_network_logs" => execute_get_browser_network_logs(),
        "pdf_edit" => execute_pdf_edit(req, tc, args, description),
        "pdf_split" => execute_pdf_split(req, tc, args, description),
        "media_inspect" => execute_media_inspect(req, args),
        "media_capabilities" => execute_media_capabilities(),
        "media_plan" => execute_media_plan(req, args),
        "media_transform" => execute_media_transform(req, tc, args, description),
        "media_convert" => execute_media_convert(req, tc, args, description),
        "media_batch" => execute_media_batch(req, tc, args, description),
        "selfdev_review" => execute_selfdev_review(req, args),
        "synthesize_skill" => execute_synthesize_skill(req, args),
        "ask_question" => {
            let question = get_str("question");
            let options: Vec<String> = args
                .get("options")
                .and_then(|v| v.as_array())
                .map(|items| {
                    items
                        .iter()
                        .filter_map(|v| v.as_str().map(|s| s.to_string()))
                        .collect()
                })
                .unwrap_or_default();
            match request_question(&req.session_id, &req.workspace, &question, &options) {
                Some(answer) => (answer, false),
                None => ("Question expired or was dismissed".to_string(), true),
            }
        }
        other => (format!("Unknown tool '{other}' in Rune slice"), true),
    }
}

#[cfg(test)]
#[path = "host_tests.rs"]
mod tests;
