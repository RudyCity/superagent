//! Gateway routing for inbound plugin-channel messages (design note items 2–3).
//!
//! A normalized inbound message becomes a real chat turn in a stable
//! per-channel session (`gateway-<channel>-<workspace hash>`), so the agent
//! answers it with the same pipeline as `/api/chat` (provider, compaction,
//! plugin prompt slots, tool executor) and clients subscribed to that session
//! see the reply through the event stream.
//!
//! `poll_enabled_channels` is the native poller entry point: it drains every
//! channel enabled in `gateway-config.json`. `ensure_poller` installs one
//! background loop per process for owners that do not drive it themselves.

use std::path::Path;
use std::time::Duration;

use serde_json::Value;

use crate::host::{current_config, TurnRequest};

const DEFAULT_POLL_INTERVAL_MS: u64 = 15_000;
const MIN_POLL_INTERVAL_MS: u64 = 1_000;

/// Stable session id for one channel, sender and workspace.
///
/// `plugins.channels.sessionPerSender` (default on) keeps one transcript per
/// remote sender; when it is off, every sender on the channel shares one
/// session, which matches the older adapter-level model.
pub(crate) fn gateway_session_id(channel_id: &str, workspace: &str, sender: &str) -> String {
    let per_sender = session_per_sender();
    let scope = if per_sender {
        format!("{channel_id}|{sender}|{}", workspace.replace('\\', "/"))
    } else {
        format!("{channel_id}|{}", workspace.replace('\\', "/"))
    };
    let digest = crate::misc_tools::sha256_hex(&scope);
    let short: String = digest.chars().take(12).collect();
    if per_sender {
        let sender_digest: String = crate::misc_tools::sha256_hex(sender).chars().take(6).collect();
        format!("gateway-{channel_id}-{sender_digest}-{short}")
    } else {
        format!("gateway-{channel_id}-{short}")
    }
}

fn session_per_sender() -> bool {
    crate::misc_tools::load_model_config_json()
        .pointer("/plugins/channels/sessionPerSender")
        .and_then(|v| v.as_bool())
        .unwrap_or(true)
}

/// Remote sender identity from a normalized message.
fn sender_of(message: &Value) -> String {
    for key in ["senderId", "from", "user", "author"] {
        if let Some(value) = message.get(key) {
            if let Some(text) = value.as_str() {
                if !text.trim().is_empty() {
                    return text.trim().to_string();
                }
            } else if let Some(number) = value.as_i64() {
                return number.to_string();
            }
        }
    }
    "default".to_string()
}

fn cursor_path(workspace: &str) -> std::path::PathBuf {
    Path::new(workspace).join("plugins").join("gateway-cursors.json")
}

fn load_cursor(workspace: &str) -> Value {
    std::fs::read_to_string(cursor_path(workspace))
        .ok()
        .and_then(|text| serde_json::from_str::<Value>(&text).ok())
        .unwrap_or_else(|| serde_json::json!({}))
}

fn save_cursor(workspace: &str, cursor: &Value) {
    let path = cursor_path(workspace);
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    if let Ok(text) = serde_json::to_string_pretty(cursor) {
        let _ = std::fs::write(path, text);
    }
}

/// Replay-safe message identity: the adapter's own id when present, otherwise a
/// digest of the whole payload.
fn message_key(message: &Value) -> String {
    for key in ["id", "messageId", "eventId", "ts"] {
        if let Some(value) = message.get(key) {
            if let Some(text) = value.as_str() {
                if !text.trim().is_empty() {
                    return format!("{}:{text}", key);
                }
            } else if let Some(number) = value.as_i64() {
                return format!("{key}:{number}");
            }
        }
    }
    format!("sha:{}", crate::misc_tools::sha256_hex(&message.to_string()))
}

/// True when this message was already routed for that channel.
fn already_seen(cursor: &Value, channel_id: &str, key: &str) -> bool {
    cursor
        .get(channel_id)
        .and_then(|v| v.as_array())
        .map(|ids| ids.iter().any(|v| v.as_str() == Some(key)))
        .unwrap_or(false)
}

fn remember(cursor: &mut Value, channel_id: &str, key: &str) {
    if !cursor.is_object() {
        *cursor = serde_json::json!({});
    }
    let entry = cursor
        .as_object_mut()
        .unwrap()
        .entry(channel_id.to_string())
        .or_insert_with(|| serde_json::json!([]));
    if !entry.is_array() {
        *entry = serde_json::json!([]);
    }
    let list = entry.as_array_mut().unwrap();
    list.push(Value::String(key.to_string()));
    // Bounded history: only recent ids need replay protection.
    while list.len() > 256 {
        list.remove(0);
    }
}

/// Drop one channel's replay cursor (used by tests and `/plugin reload` owners).
#[allow(dead_code)]
pub(crate) fn reset_cursor(workspace: &str, channel_id: &str) {
    let mut cursor = load_cursor(workspace);
    if let Some(map) = cursor.as_object_mut() {
        map.remove(channel_id);
    }
    save_cursor(workspace, &cursor);
}

fn inbound_text(message: &Value) -> String {
    message
        .get("text")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string())
        .or_else(|| {
            message
                .get("message")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string())
        })
        .unwrap_or_else(|| message.to_string())
}

/// Queue one inbound message as a chat turn and return the session it landed in.
pub(crate) fn deliver(
    workspace: &str,
    channel_id: &str,
    message: &Value,
) -> Result<String, String> {
    let text = inbound_text(message);
    if text.trim().is_empty() {
        return Err("inbound message has no text".to_string());
    }
    // Replay protection: an adapter that re-delivers the same message must not
    // create a second turn.
    let key = message_key(message);
    let mut cursor = load_cursor(workspace);
    if already_seen(&cursor, channel_id, &key) {
        return Ok(String::new());
    }
    let config = crate::misc_tools::load_model_config_json();
    let (base_url, api_key, model, ptype, provider_error) =
        crate::mcp_server::resolve_provider_rs(&config);
    let settings = config
        .get("settings")
        .cloned()
        .unwrap_or_else(|| serde_json::json!({}));
    let sender = sender_of(message);
    let session_id = gateway_session_id(channel_id, workspace, &sender);
    let turn_id = crate::turn_journal::new_uuid();
    let req = TurnRequest {
        session_id: session_id.clone(),
        workspace: workspace.to_string(),
        client_mode: "gateway".to_string(),
        agent_profile: "single".to_string(),
        provider_base_url: base_url,
        provider_api_key: api_key,
        provider_model: model,
        provider_type: ptype,
        provider_error,
        provider_headers: Vec::new(),
        system_prompt: String::new(),
        model_limit: settings
            .get("contextWindowLimit")
            .and_then(|v| v.as_i64())
            .unwrap_or(0),
        working_limit: settings
            .get("contextWorkingLimit")
            .and_then(|v| v.as_i64())
            .unwrap_or(0),
        subagent: None,
    };

    let conn = rusqlite::Connection::open(&current_config().db_path)
        .map_err(|e| format!("gateway db: {e}"))?;
    crate::turn_journal::ensure_session_row(&conn, &req, &text);
    let msg_json =
        serde_json::to_string(&text).map_err(|e| format!("gateway message json: {e}"))?;
    let digest = crate::misc_tools::sha256_hex(&msg_json);
    let now = crate::host::now_ms_i64();
    conn.execute(
        "INSERT INTO chat_turns (turn_id,session_id,workspace,client_mode,digest,message_json,state,created_at,updated_at) VALUES (?1,?2,?3,?4,?5,?6,'accepted',?7,?7)",
        rusqlite::params![
            turn_id,
            session_id,
            workspace,
            "gateway",
            digest,
            msg_json,
            now
        ],
    )
    .map_err(|e| format!("gateway turn insert: {e}"))?;
    drop(conn);
    crate::turn_journal::start_turn(req);
    remember(&mut cursor, channel_id, &key);
    save_cursor(workspace, &cursor);
    Ok(session_id)
}

/// `plugins.channels.routeInbound` (default `true`): inbound messages become
/// turns instead of only being queued.
#[allow(dead_code)]
fn route_inbound_enabled() -> bool {
    crate::misc_tools::load_model_config_json()
        .pointer("/plugins/channels/routeInbound")
        .and_then(|v| v.as_bool())
        .unwrap_or(true)
}

fn poll_interval_ms() -> u64 {
    crate::misc_tools::load_model_config_json()
        .pointer("/plugins/channels/pollIntervalMs")
        .and_then(|v| v.as_u64())
        .unwrap_or(DEFAULT_POLL_INTERVAL_MS)
        .max(MIN_POLL_INTERVAL_MS)
}

fn channel_enabled(channel_id: &str) -> bool {
    let path = std::path::Path::new(&current_config().config_dir).join("gateway-config.json");
    let Ok(text) = std::fs::read_to_string(path) else {
        return false;
    };
    let Ok(config) = serde_json::from_str::<Value>(&text) else {
        return false;
    };
    config
        .get("channels")
        .and_then(|c| c.get(channel_id))
        .and_then(|c| c.get("enabled"))
        .and_then(|v| v.as_bool())
        .unwrap_or(false)
}

/// Drain every channel enabled in `gateway-config.json`. Returns how many
/// channels produced at least one message.
pub(crate) fn poll_enabled_channels(workspace: &str) -> usize {
    let mut delivered = 0usize;
    for channel in crate::plugin_host::surfaces_for(workspace).channels {
        if !channel_enabled(&channel.id) {
            continue;
        }
        if crate::plugin_surfaces::poll_channel(workspace, &channel.id) > 0 {
            delivered += 1;
        }
    }
    delivered
}

/// One background poller for the whole process. Idempotent; the loop exits when
/// the process does.
pub(crate) fn ensure_poller() {
    use std::sync::OnceLock;
    static POLLER: OnceLock<()> = OnceLock::new();
    if POLLER.set(()).is_err() {
        return;
    }
    std::thread::spawn(|| loop {
        std::thread::sleep(Duration::from_millis(poll_interval_ms()));
        let workspace = crate::plugin_host::process_workspace();
        let _ = poll_enabled_channels(&workspace);
    });
}
