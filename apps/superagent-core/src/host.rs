//! Host natives exposed to the Core Rune script (`core.rn`).
//!
//! The script owns all routing/application logic; Rust provides only what
//! Rune cannot do itself: SQLite access (`db_query`), filesystem reads, path
//! resolution, the clock, and small string/JSON helpers. This mirrors the
//! host split proven by the Rune attach client (`apps/superagent-attach`).

use rune::{Context, Module, Source, Sources, Vm};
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
struct LiveSession {
    session_id: String,
    workspace: String,
    client_mode: String,
    mode: String,
    agent_profile: Option<String>,
    last_active_ms: i64,
}

struct Subscriber {
    id: u64,
    session_id: Option<String>,
    workspace: Option<String>,
    tx: mpsc::Sender<String>,
}

struct PendingPermission {
    id: String,
    session_id: String,
    workspace: String,
    tx: mpsc::Sender<String>,
}

#[derive(Clone)]
struct SubTypeDef {
    name: String,
    description: String,
    system_prompt: String,
    role: String,
}

#[derive(Clone)]
struct SubRecord {
    id: String,
    parent_session: String,
    type_name: String,
    role: String,
    status: String,
    result: Option<String>,
    inbox: Vec<String>,
    file_scope: Vec<String>,
}

#[derive(Clone)]
struct SubContext {
    name: String,
    role: String,
    allowed_tools: Vec<String>,
    file_scope: Vec<String>,
    instance_id: String,
    team_id: Option<String>,
}

struct BgProc {
    id: String,
    session_id: String,
    pid: u32,
    log_path: String,
    child: Option<std::process::Child>,
}

struct McpSession {
    name: String,
    child: std::process::Child,
    stdin: std::process::ChildStdin,
    rx: mpsc::Receiver<String>,
    next_id: i64,
    tools: Vec<Value>,
}

struct PendingQuestion {
    id: String,
    session_id: String,
    workspace: String,
    tx: mpsc::Sender<String>,
}

struct PendingPlan {
    id: String,
    session_id: String,
    workspace: String,
    tx: mpsc::Sender<String>,
}

struct HostState {
    config: Option<CoreConfig>,
    args: Vec<String>,
    sessions: Vec<LiveSession>,
    subscribers: Vec<Subscriber>,
    permissions: Vec<PendingPermission>,
    questions: Vec<PendingQuestion>,
    plans: Vec<PendingPlan>,
    sub_types: Vec<SubTypeDef>,
    sub_records: Vec<SubRecord>,
    background: Vec<BgProc>,
    mcp_sessions: Vec<Arc<Mutex<McpSession>>>,
    session_grants: Vec<String>,
    running_sessions: Vec<String>,
    sub_counter: u64,
    stale_cleaned: i64,
    session_teams: Vec<(String, String)>,
}

static STATE: OnceLock<Mutex<HostState>> = OnceLock::new();

fn state() -> &'static Mutex<HostState> {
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
            session_grants: Vec::new(),
            running_sessions: Vec::new(),
            sub_counter: 0,
            stale_cleaned: 0,
            session_teams: Vec::new(),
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
    guard.session_grants.clear();
    guard.running_sessions.clear();
    guard.stale_cleaned = 0;
    guard.session_teams.clear();
}

fn current_config() -> CoreConfig {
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

#[rune::function(keep)]
fn sa_print(text: &str) {
    let mut stdout = io::stdout().lock();
    let _ = stdout.write_all(text.as_bytes());
    let _ = stdout.flush();
}

#[rune::function(keep)]
fn sa_eprint(text: &str) {
    let mut stderr = io::stderr().lock();
    let _ = stderr.write_all(text.as_bytes());
    let _ = stderr.flush();
}

#[rune::function(keep)]
fn sa_args() -> Vec<String> {
    state().lock().unwrap().args.clone()
}

#[rune::function(keep)]
fn sa_now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

#[rune::function(keep)]
fn sa_version() -> String {
    current_config().version
}

#[rune::function(keep)]
fn sa_port() -> i64 {
    current_config().port
}

#[rune::function(keep)]
fn sa_config_dir() -> String {
    current_config().config_dir
}

#[rune::function(keep)]
fn sa_db_path() -> String {
    current_config().db_path
}

#[rune::function(keep)]
fn sa_home_dir() -> String {
    home_dir().to_string_lossy().replace('\\', "/")
}

#[rune::function(keep)]
fn sa_cwd() -> String {
    std::env::current_dir()
        .map(|p| p.to_string_lossy().replace('\\', "/"))
        .unwrap_or_default()
}

#[rune::function(keep)]
fn sa_read_file(path: &str) -> String {
    std::fs::read_to_string(path).unwrap_or_default()
}

#[rune::function(keep)]
fn sa_resolve_path(path: &str) -> String {
    resolve_path(path)
}

/// Run a read query against the history database.
/// `params_json` is a JSON array text. Returns an envelope:
/// `{"ok":bool,"rows":[...]|null,"error":"..."}` where each row is an
/// object keyed by column name.
#[rune::function(keep)]
fn db_query(sql: &str, params_json: &str) -> String {
    let envelope = run_db_query(sql, params_json);
    envelope.to_string()
}

fn open_rw() -> Result<Connection, String> {
    Connection::open(&current_config().db_path).map_err(|e| e.to_string())
}

/// Execute a write statement. Returns `{"ok":bool,"error":"","changes":n,
/// "last_insert_rowid":n}`.
#[rune::function(keep)]
fn db_exec(sql: &str, params_json: &str) -> String {
    let fail = |message: String| {
        serde_json::json!({"ok": false, "error": message, "changes": 0, "last_insert_rowid": 0})
            .to_string()
    };
    let conn = match open_rw() {
        Ok(conn) => conn,
        Err(e) => return fail(e),
    };
    let params_value: Value = serde_json::from_str(params_json).unwrap_or(Value::Array(Vec::new()));
    let params: Vec<SqlValue> = match &params_value {
        Value::Array(items) => items.iter().map(json_to_sql).collect(),
        _ => Vec::new(),
    };
    match conn.execute(sql, params_from_iter(params.iter())) {
        Ok(changes) => serde_json::json!({
            "ok": true,
            "error": "",
            "changes": changes,
            "last_insert_rowid": conn.last_insert_rowid(),
        })
        .to_string(),
        Err(e) => fail(e.to_string()),
    }
}

fn run_db_query(sql: &str, params_json: &str) -> Value {
    let config = current_config();
    let fail = |message: String| serde_json::json!({"ok": false, "rows": Value::Null, "error": message});
    let conn = match Connection::open_with_flags(&config.db_path, OpenFlags::SQLITE_OPEN_READ_ONLY) {
        Ok(conn) => conn,
        Err(e) => return fail(e.to_string()),
    };
    let params_value: Value = serde_json::from_str(params_json).unwrap_or(Value::Array(Vec::new()));
    let params: Vec<SqlValue> = match &params_value {
        Value::Array(items) => items.iter().map(json_to_sql).collect(),
        _ => Vec::new(),
    };
    let mut stmt = match conn.prepare(sql) {
        Ok(stmt) => stmt,
        Err(e) => return fail(e.to_string()),
    };
    let column_names: Vec<String> = stmt.column_names().into_iter().map(|s| s.to_string()).collect();
    let rows = match stmt.query(params_from_iter(params.iter())) {
        Ok(mut rows) => {
            let mut out = Vec::new();
            while let Ok(Some(row)) = rows.next() {
                let mut obj = Map::new();
                for (idx, name) in column_names.iter().enumerate() {
                    let value: SqlValue = row.get(idx).unwrap_or(SqlValue::Null);
                    obj.insert(name.clone(), sql_to_json(value));
                }
                out.push(Value::Object(obj));
            }
            out
        }
        Err(e) => return fail(e.to_string()),
    };
    serde_json::json!({"ok": true, "rows": rows, "error": ""})
}

fn json_to_sql(value: &Value) -> SqlValue {
    match value {
        Value::Null => SqlValue::Null,
        Value::Bool(b) => SqlValue::Integer(if *b { 1 } else { 0 }),
        Value::Number(n) => {
            if let Some(i) = n.as_i64() {
                SqlValue::Integer(i)
            } else if let Some(f) = n.as_f64() {
                SqlValue::Real(f)
            } else {
                SqlValue::Null
            }
        }
        Value::String(s) => SqlValue::Text(s.clone()),
        _ => SqlValue::Text(value.to_string()),
    }
}

fn sql_to_json(value: SqlValue) -> Value {
    match value {
        SqlValue::Null => Value::Null,
        SqlValue::Integer(i) => Value::Number(i.into()),
        SqlValue::Real(f) => serde_json::Number::from_f64(f).map(Value::Number).unwrap_or(Value::Null),
        SqlValue::Text(s) => Value::String(s),
        SqlValue::Blob(bytes) => Value::String(String::from_utf8_lossy(&bytes).into_owned()),
    }
}

// --- JSON helpers (operate on JSON text) ------------------------------------

fn parse_json(text: &str) -> Value {
    serde_json::from_str(text).unwrap_or(Value::Null)
}

#[rune::function(keep)]
fn jget(json: &str, key: &str) -> String {
    match parse_json(json).get(key) {
        Some(v) => v.to_string(),
        None => "null".to_string(),
    }
}

#[rune::function(keep)]
fn js(json: &str) -> String {
    match parse_json(json) {
        Value::String(s) => s,
        Value::Number(n) => n.to_string(),
        Value::Bool(b) => b.to_string(),
        _ => String::new(),
    }
}

#[rune::function(keep)]
fn ji(json: &str) -> i64 {
    match parse_json(json) {
        Value::Number(n) => n.as_f64().map(|f| f as i64).unwrap_or(0),
        Value::String(s) => s.parse::<i64>().unwrap_or(0),
        _ => 0,
    }
}

#[rune::function(keep)]
fn jlen(json: &str) -> i64 {
    match parse_json(json) {
        Value::Array(rows) => rows.len() as i64,
        _ => 0,
    }
}

#[rune::function(keep)]
fn jat(json: &str, index: i64) -> String {
    let value = parse_json(json);
    if index < 0 {
        return "null".to_string();
    }
    match value.get(index as usize) {
        Some(v) => v.to_string(),
        None => "null".to_string(),
    }
}

#[rune::function(keep)]
fn jtype(json: &str) -> String {
    match parse_json(json) {
        Value::Object(_) => "object",
        Value::Array(_) => "array",
        Value::String(_) => "string",
        Value::Number(_) => "number",
        Value::Bool(_) => "bool",
        Value::Null => "null",
    }
        .to_string()
}

#[rune::function(keep)]
fn jkeys(json: &str) -> Vec<String> {
    match parse_json(json) {
        Value::Object(map) => map.keys().cloned().collect(),
        _ => Vec::new(),
    }
}

/// JSON-quoted string literal for building response bodies safely.
#[rune::function(keep)]
fn jstr(text: &str) -> String {
    serde_json::to_string(text).unwrap_or_else(|_| "\"\"".to_string())
}

/// Decrypt a stored secret mirroring TS `decryptSecret` (secretStore.ts):
/// `enc:v1:<base64(iv|tag|ciphertext)>` AES-256-GCM under the 32-byte master
/// key in `<config-dir>/.secret-key` (base64). Plain values pass through;
/// any failure yields "" (never throws, never creates key material).
#[rune::function(keep)]
fn sa_decrypt_secret(stored: &str) -> String {
    use aes_gcm::{aead::{Aead, Payload}, Aes256Gcm, KeyInit, Nonce};
    use base64::{engine::general_purpose::STANDARD, Engine as _};

    if stored.is_empty() {
        return String::new();
    }
    let Some(b64) = stored.strip_prefix("enc:v1:") else {
        return stored.to_string();
    };
    let key_text = std::fs::read_to_string(
        Path::new(&current_config().config_dir).join(".secret-key"),
    )
    .unwrap_or_default();
    let Ok(key) = STANDARD.decode(key_text.trim()) else {
        return String::new();
    };
    if key.len() != 32 {
        return String::new();
    }
    let Ok(blob) = STANDARD.decode(b64) else {
        return String::new();
    };
    if blob.len() < 12 + 16 + 1 {
        return String::new();
    }
    let (iv, rest) = blob.split_at(12);
    let (tag, ciphertext) = rest.split_at(16);
    let mut payload = ciphertext.to_vec();
    payload.extend_from_slice(tag);
    let cipher = match Aes256Gcm::new_from_slice(&key) {
        Ok(cipher) => cipher,
        Err(_) => return String::new(),
    };
    match cipher.decrypt(Nonce::from_slice(iv), Payload { msg: &payload, aad: &[] }) {
        Ok(bytes) => String::from_utf8_lossy(&bytes).into_owned(),
        Err(_) => String::new(),
    }
}

/// JSON number as f64 (0 when not a number).
#[rune::function(keep)]
fn jf(json: &str) -> f64 {
    match parse_json(json) {
        Value::Number(n) => n.as_f64().unwrap_or(0.0),
        Value::String(s) => s.parse::<f64>().unwrap_or(0.0),
        _ => 0.0,
    }
}

fn parse_envelope(ok: bool, json: &str) -> String {
    serde_json::json!({"ok": ok, "json": json}).to_string()
}

/// Plain JSON.parse attempt. Envelope: `{"ok":bool,"json":"<decoded>"}`.
#[rune::function(keep)]
fn jparse_any(text: &str) -> String {
    match serde_json::from_str::<Value>(text) {
        Ok(v) => parse_envelope(true, &v.to_string()),
        Err(_) => parse_envelope(false, "null"),
    }
}

/// Mirror of TS `parseStoredHistoryContent`: decode only when the trimmed
/// text looks like a JSON object/array and actually parses to one.
#[rune::function(keep)]
fn jparse_obj(text: &str) -> String {
    let leading = text.trim_start();
    let looks_like_object = leading
        .strip_prefix('{')
        .map(|rest| {
            let rest = rest.trim_start();
            rest.starts_with('"') || rest.starts_with('}')
        })
        .unwrap_or(false);
    let looks_like_array = leading
        .strip_prefix('[')
        .map(|rest| {
            let rest = rest.trim_start();
            rest.starts_with('{')
                || rest.starts_with('[')
                || rest.starts_with('"')
                || rest.starts_with('-')
                || rest.chars().next().is_some_and(|c| c.is_ascii_digit())
                || rest.starts_with("true")
                || rest.starts_with("false")
                || rest.starts_with("null")
                || rest.starts_with(']')
        })
        .unwrap_or(false);
    if !looks_like_object && !looks_like_array {
        return parse_envelope(false, "null");
    }
    match serde_json::from_str::<Value>(leading) {
        Ok(v) if v.is_object() || v.is_array() => parse_envelope(true, &v.to_string()),
        _ => parse_envelope(false, "null"),
    }
}

// --- String helpers ----------------------------------------------------------

#[rune::function(keep)]
fn s_len(text: &str) -> i64 {
    text.chars().count() as i64
}

#[rune::function(keep)]
fn s_slice(text: &str, start: i64, len: i64) -> String {
    if start < 0 || len <= 0 {
        return String::new();
    }
    text.chars().skip(start as usize).take(len as usize).collect()
}

#[rune::function(keep)]
fn s_byte(text: &str, index: i64) -> i64 {
    if index < 0 {
        return -1;
    }
    text.as_bytes().get(index as usize).copied().map(|b| b as i64).unwrap_or(-1)
}

#[rune::function(keep)]
fn s_find(text: &str, needle: &str) -> i64 {
    // Byte index of the first match (callers search ASCII prefixes), -1 if absent.
    text.find(needle).map(|i| i as i64).unwrap_or(-1)
}

#[rune::function(keep)]
fn s_push(text: &str, ch: &str) -> String {
    format!("{text}{ch}")
}

#[rune::function(keep)]
fn s_pop(text: &str) -> String {
    let mut chars = text.chars();
    chars.next_back();
    chars.collect()
}

#[rune::function(keep)]
fn s_contains(text: &str, needle: &str) -> bool {
    text.contains(needle)
}

#[rune::function(keep)]
fn s_starts_with(text: &str, prefix: &str) -> bool {
    text.starts_with(prefix)
}

#[rune::function(keep)]
fn s_ends_with(text: &str, suffix: &str) -> bool {
    text.ends_with(suffix)
}

#[rune::function(keep)]
fn s_replace_all(text: &str, from: &str, to: &str) -> String {
    if from.is_empty() {
        return text.to_string();
    }
    text.replace(from, to)
}

#[rune::function(keep)]
fn s_trim(text: &str) -> String {
    text.trim().to_string()
}

#[rune::function(keep)]
fn s_lower(text: &str) -> String {
    text.to_lowercase()
}

#[rune::function(keep)]
fn s_split(text: &str, sep: &str) -> Vec<String> {
    if sep.is_empty() {
        return vec![text.to_string()];
    }
    text.split(sep).map(|s| s.to_string()).collect()
}

#[rune::function(keep)]
fn s_join(parts: Vec<String>, sep: &str) -> String {
    parts.join(sep)
}

#[rune::function(keep)]
fn s_parse_i64(text: &str) -> i64 {
    text.trim().parse::<i64>().unwrap_or(0)
}

#[rune::function(keep)]
fn s_is_digits(text: &str) -> bool {
    !text.is_empty() && text.chars().all(|c| c.is_ascii_digit())
}

#[rune::function(keep)]
fn s_words(text: &str) -> Vec<String> {
    text.split_whitespace().map(|s| s.to_string()).collect()
}

fn now_ms_i64() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn rand_bytes(n: usize) -> Vec<u8> {
    use std::sync::atomic::{AtomicU64, Ordering};
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let mut state = (now_ms_i64() as u64)
        ^ ((std::process::id() as u64) << 32)
        ^ COUNTER.fetch_add(0x9e3779b97f4a7c15, Ordering::SeqCst);
    let mut out = Vec::with_capacity(n);
    while out.len() < n {
        state ^= state << 13;
        state ^= state >> 7;
        state ^= state << 17;
        out.extend_from_slice(&state.wrapping_mul(0x2545f4914f6cdd1d).to_le_bytes());
    }
    out.truncate(n);
    out
}

#[rune::function(keep)]
fn sa_random_session_id() -> String {
    // Mirrors TS generateSessionId: sess_<epochMs>_<6 base36 chars>.
    let chars: &[u8] = b"0123456789abcdefghijklmnopqrstuvwxyz";
    let suffix: String = rand_bytes(6)
        .iter()
        .map(|b| chars[(*b as usize) % chars.len()] as char)
        .collect();
    let now = now_ms_i64();
    format!("sess_{now}_{suffix}")
}

#[rune::function(keep)]
fn sa_uuid() -> String {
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

#[rune::function(keep)]
fn sa_sha256_hex(text: &str) -> String {
    use sha2::{Digest, Sha256};
    let digest = Sha256::digest(text.as_bytes());
    digest.iter().map(|b| format!("{b:02x}")).collect()
}

#[rune::function(keep)]
fn sa_default_client_mode() -> String {
    current_config().default_client_mode
}

fn session_envelope(found: Option<&LiveSession>) -> String {
    match found {
        Some(s) => serde_json::json!({
            "found": true,
            "session": {
                "sessionId": s.session_id,
                "workspace": s.workspace,
                "clientMode": s.client_mode,
                "mode": s.mode,
                "agentProfile": s.agent_profile.clone().map(Value::String).unwrap_or(Value::Null),
            }
        })
        .to_string(),
        None => serde_json::json!({"found": false, "session": Value::Null}).to_string(),
    }
}

/// resolveSession target-id branch: id + clientMode must match, and the
/// workspace must match when a non-empty one is supplied (case-insensitive).
#[rune::function(keep)]
fn sa_session_lookup(session_id: &str, client_mode: &str, workspace: &str) -> String {
    let guard = state().lock().unwrap();
    let found = guard.sessions.iter().find(|s| {
        s.session_id == session_id
            && s.client_mode == client_mode
            && (workspace.is_empty() || s.workspace.to_lowercase() == workspace.to_lowercase())
    });
    session_envelope(found)
}

/// resolveSession no-id branch: first live session for (clientMode, workspace).
#[rune::function(keep)]
fn sa_session_by_workspace(client_mode: &str, workspace: &str) -> String {
    let guard = state().lock().unwrap();
    let found = guard.sessions.iter().find(|s| {
        s.client_mode == client_mode && s.workspace.to_lowercase() == workspace.to_lowercase()
    });
    session_envelope(found)
}

/// Bind (create or touch) a live session. Returns the bound session envelope.
#[rune::function(keep)]
fn sa_session_bind(
    session_id: &str,
    workspace: &str,
    client_mode: &str,
    mode: &str,
    agent_profile: &str,
) -> String {
    let mut guard = state().lock().unwrap();
    let now = now_ms_i64();
    if let Some(existing) = guard
        .sessions
        .iter_mut()
        .find(|s| s.session_id == session_id && s.client_mode == client_mode)
    {
        existing.last_active_ms = now;
        let found = existing.clone();
        return session_envelope(Some(&found));
    }
    let session = LiveSession {
        session_id: session_id.to_string(),
        workspace: workspace.to_string(),
        client_mode: client_mode.to_string(),
        mode: mode.to_string(),
        agent_profile: if agent_profile.is_empty() {
            None
        } else {
            Some(agent_profile.to_string())
        },
        last_active_ms: now,
    };
    guard.sessions.push(session.clone());
    session_envelope(Some(&session))
}

#[rune::function(keep)]
fn sa_session_running(session_id: &str) -> bool {
    state()
        .lock()
        .unwrap()
        .running_sessions
        .iter()
        .any(|s| s == session_id)
}

/// Publish an event JSON text through the host journal + SSE fan-out.
#[rune::function(keep)]
fn sa_broadcast(event_json: &str) {
    broadcast_event_json(event_json);
}

/// Queue-driven turn processing for one session (spawned thread).
/// `req_json`: {sessionId, workspace, clientMode, provider:{baseUrl, apiKey,
/// model, type, error}}.
#[rune::function(keep)]
fn sa_start_turn(req_json: &str) -> String {
    let parsed: Value = serde_json::from_str(req_json).unwrap_or(Value::Null);
    let get = |key: &str| {
        parsed
            .get(key)
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string()
    };
    let provider = parsed.get("provider").cloned().unwrap_or(Value::Null);
    let pget = |key: &str| {
        provider
            .get(key)
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string()
    };
    let req = TurnRequest {
        session_id: get("sessionId"),
        workspace: get("workspace"),
        client_mode: get("clientMode"),
        provider_base_url: pget("baseUrl"),
        provider_api_key: pget("apiKey"),
        provider_model: pget("model"),
        provider_type: pget("type"),
        provider_error: pget("error"),
        system_prompt: get("systemPrompt"),
        model_limit: parsed.get("modelLimit").and_then(|v| v.as_i64()).unwrap_or(0),
        working_limit: parsed.get("workingLimit").and_then(|v| v.as_i64()).unwrap_or(0),
        subagent: None,
    };
    if req.session_id.is_empty() {
        return serde_json::json!({"ok": false, "error": "missing sessionId"}).to_string();
    }
    start_turn(req);
    serde_json::json!({"ok": true, "error": ""}).to_string()
}

fn rand_hex(chars: usize) -> String {
    rand_bytes((chars + 1) / 2)
        .iter()
        .map(|b| format!("{b:02x}"))
        .take(chars)
        .collect::<Vec<_>>()
        .join("")
        .chars()
        .take(chars)
        .collect()
}

fn session_granted(session_id: &str) -> bool {
    state()
        .lock()
        .unwrap()
        .session_grants
        .iter()
        .any(|s| s == session_id)
}

fn grant_session(session_id: &str) {
    let mut guard = state().lock().unwrap();
    if !guard.session_grants.iter().any(|s| s == session_id) {
        guard.session_grants.push(session_id.to_string());
    }
}

/// Broadcast permission_required and wait for the owning session's decision.
/// Mirrors PromptRegistry.requestPermission: 5-minute TTL, fail-closed.
fn request_permission(
    session_id: &str,
    workspace: &str,
    tool_call: &Value,
    description: &str,
) -> String {
    let permission_id = format!("perm_{}", rand_hex(16));
    let (tx, rx) = mpsc::channel::<String>();
    {
        let mut guard = state().lock().unwrap();
        guard.permissions.push(PendingPermission {
            id: permission_id.clone(),
            session_id: session_id.to_string(),
            workspace: workspace.to_string(),
            tx,
        });
    }
    broadcast_event_json(
        &serde_json::json!({
            "type": "permission_required",
            "permissionId": permission_id,
            "toolCall": tool_call,
            "description": description,
            "sessionId": session_id,
            "workspace": workspace,
        })
        .to_string(),
    );
    match rx.recv_timeout(std::time::Duration::from_secs(300)) {
        Ok(decision) => {
            state()
                .lock()
                .unwrap()
                .permissions
                .retain(|p| p.id != permission_id);
            decision
        }
        Err(_) => {
            state()
                .lock()
                .unwrap()
                .permissions
                .retain(|p| p.id != permission_id);
            broadcast_event_json(
                &serde_json::json!({
                    "type": "permission_expired",
                    "permissionId": permission_id,
                    "sessionId": session_id,
                    "workspace": workspace,
                })
                .to_string(),
            );
            "expired".to_string()
        }
    }
}

/// Broadcast question_required and wait for the owning session's answer.
/// 5-minute TTL, fail-closed to None (mirrors the question broker default).
fn request_question(
    session_id: &str,
    workspace: &str,
    question: &str,
    options: &[String],
) -> Option<String> {
    let question_id = format!("q_{}", rand_hex(16));
    let (tx, rx) = mpsc::channel::<String>();
    {
        let mut guard = state().lock().unwrap();
        guard.questions.push(PendingQuestion {
            id: question_id.clone(),
            session_id: session_id.to_string(),
            workspace: workspace.to_string(),
            tx,
        });
    }
    let mut event = serde_json::json!({
        "type": "question_required",
        "questionId": question_id,
        "question": question,
        "isMultiSelect": false,
        "initialCheckedIndices": [],
        "inputType": if options.is_empty() { "text" } else { "select" },
        "sessionId": session_id,
        "workspace": workspace,
    });
    if !options.is_empty() {
        event["options"] = Value::Array(
            options
                .iter()
                .map(|o| Value::String(o.clone()))
                .collect(),
        );
    }
    broadcast_event_json(&event.to_string());
    let remove = |guard: &mut HostState| {
        guard.questions.retain(|q| q.id != question_id);
    };
    match rx.recv_timeout(std::time::Duration::from_secs(300)) {
        Ok(answer_json) => {
            remove(&mut state().lock().unwrap());
            match serde_json::from_str::<Value>(&answer_json) {
                Ok(Value::String(s)) => Some(s),
                Ok(Value::Array(items)) => Some(
                    items
                        .iter()
                        .filter_map(|v| v.as_str())
                        .collect::<Vec<_>>()
                        .join(", "),
                ),
                _ => None,
            }
        }
        Err(_) => {
            remove(&mut state().lock().unwrap());
            broadcast_event_json(
                &serde_json::json!({
                    "type": "question_expired",
                    "questionId": question_id,
                    "sessionId": session_id,
                    "workspace": workspace,
                })
                .to_string(),
            );
            None
        }
    }
}

/// Broadcast plan_required and wait for the owning session's decision.
/// Mirrors PromptRegistry.requestPlan: 10-minute TTL, expiry resolves to
/// PLAN_EXPIRED {approved:false, feedback:"The plan request expired..."}.
fn request_plan(
    session_id: &str,
    workspace: &str,
    plan: &str,
    title: Option<&str>,
) -> (bool, Option<String>) {
    let plan_id = new_uuid();
    let (tx, rx) = mpsc::channel::<String>();
    {
        let mut guard = state().lock().unwrap();
        guard.plans.push(PendingPlan {
            id: plan_id.clone(),
            session_id: session_id.to_string(),
            workspace: workspace.to_string(),
            tx,
        });
    }
    let mut event = serde_json::json!({
        "type": "plan_required",
        "planId": plan_id,
        "plan": plan,
        "planState": "PLANNING_PENDING",
        "sessionId": session_id,
        "workspace": workspace,
    });
    if let Some(t) = title {
        event["title"] = Value::String(t.to_string());
    }
    broadcast_event_json(&event.to_string());
    let remove = |guard: &mut HostState| {
        guard.plans.retain(|p| p.id != plan_id);
    };
    match rx.recv_timeout(std::time::Duration::from_secs(600)) {
        Ok(decision_json) => {
            remove(&mut state().lock().unwrap());
            let decision: Value =
                serde_json::from_str(&decision_json).unwrap_or(Value::Null);
            let approved = decision
                .get("approved")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let feedback = decision
                .get("feedback")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string());
            (approved, feedback)
        }
        Err(_) => {
            remove(&mut state().lock().unwrap());
            broadcast_event_json(
                &serde_json::json!({
                    "type": "plan_expired",
                    "planId": plan_id,
                    "sessionId": session_id,
                    "workspace": workspace,
                })
                .to_string(),
            );
            (
                false,
                Some("The plan request expired without a decision.".to_string()),
            )
        }
    }
}

fn pending_envelope(found: Option<(&str, &str, &str)>) -> String {
    match found {
        Some((session_id, workspace, _)) => serde_json::json!({
            "found": true,
            "sessionId": session_id,
            "workspace": workspace,
        })
        .to_string(),
        None => serde_json::json!({"found": false, "sessionId": "", "workspace": ""}).to_string(),
    }
}

#[rune::function(keep)]
fn sa_pending_permission(permission_id: &str) -> String {
    let guard = state().lock().unwrap();
    let found = guard
        .permissions
        .iter()
        .find(|p| p.id == permission_id)
        .map(|p| {
            (
                p.session_id.clone(),
                p.workspace.clone(),
                permission_id.to_string(),
            )
        });
    let triple = found.as_ref().map(|(a, b, c)| (a.as_str(), b.as_str(), c.as_str()));
    pending_envelope(triple)
}

#[rune::function(keep)]
fn sa_resolve_permission(permission_id: &str, decision: &str) -> bool {
    let tx = {
        let mut guard = state().lock().unwrap();
        let pos = guard.permissions.iter().position(|p| p.id == permission_id);
        match pos {
            Some(idx) => Some(guard.permissions.remove(idx).tx),
            None => None,
        }
    };
    match tx {
        Some(sender) => sender.send(decision.to_string()).is_ok(),
        None => false,
    }
}

#[rune::function(keep)]
fn sa_pending_question(question_id: &str) -> String {
    let guard = state().lock().unwrap();
    let found = guard
        .questions
        .iter()
        .find(|q| q.id == question_id)
        .map(|q| (q.session_id.clone(), q.workspace.clone(), question_id.to_string()));
    let triple = found.as_ref().map(|(a, b, c)| (a.as_str(), b.as_str(), c.as_str()));
    pending_envelope(triple)
}

#[rune::function(keep)]
fn sa_resolve_question(question_id: &str, answer_json: &str) -> bool {
    let tx = {
        let mut guard = state().lock().unwrap();
        let pos = guard.questions.iter().position(|q| q.id == question_id);
        match pos {
            Some(idx) => Some(guard.questions.remove(idx).tx),
            None => None,
        }
    };
    match tx {
        Some(sender) => sender.send(answer_json.to_string()).is_ok(),
        None => false,
    }
}

#[rune::function(keep)]
fn sa_pending_plan(plan_id: &str) -> String {
    let guard = state().lock().unwrap();
    let found = guard
        .plans
        .iter()
        .find(|p| p.id == plan_id)
        .map(|p| (p.session_id.clone(), p.workspace.clone(), plan_id.to_string()));
    let triple = found.as_ref().map(|(a, b, c)| (a.as_str(), b.as_str(), c.as_str()));
    pending_envelope(triple)
}

/// JSON array of pending plan ids owned by one session (route single-candidate
/// resolution mirrors PromptRegistry.pendingPlanIds).
#[rune::function(keep)]
fn sa_pending_plan_ids(session_id: &str) -> String {
    let guard = state().lock().unwrap();
    let ids: Vec<String> = guard
        .plans
        .iter()
        .filter(|p| p.session_id == session_id)
        .map(|p| p.id.clone())
        .collect();
    Value::Array(
        ids.into_iter()
            .map(Value::String)
            .collect::<Vec<Value>>(),
    )
    .to_string()
}

/// Resolve a pending plan with decision_json {approved, feedback?}; feedback
/// is truncated to 4000 chars (route parity) and plan_decided is broadcast
/// like the TS /api/plan/respond route does after resolvePlan.
#[rune::function(keep)]
fn sa_resolve_plan(plan_id: &str, decision_json: &str) -> bool {
    let decision: Value = serde_json::from_str(decision_json).unwrap_or(Value::Null);
    let approved = decision
        .get("approved")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let feedback = decision
        .get("feedback")
        .and_then(|v| v.as_str())
        .map(|s| s.chars().take(4000).collect::<String>());
    let mut payload = serde_json::json!({"approved": approved});
    if let Some(fb) = &feedback {
        payload["feedback"] = Value::String(fb.clone());
    }
    let (tx, session_id, workspace) = {
        let mut guard = state().lock().unwrap();
        let pos = guard.plans.iter().position(|p| p.id == plan_id);
        match pos {
            Some(idx) => {
                let entry = guard.plans.remove(idx);
                (
                    Some(entry.tx),
                    entry.session_id.clone(),
                    entry.workspace.clone(),
                )
            }
            None => (None, String::new(), String::new()),
        }
    };
    match tx {
        Some(sender) => {
            // Broadcast before waking the turn thread so plan_decided can
            // never be overtaken by tool_end/completed on subscriber queues
            // (mirrors the TS route's resolve-then-broadcast ordering).
            broadcast_event_json(
                &serde_json::json!({
                    "type": "plan_decided",
                    "planId": plan_id,
                    "decision": if approved { "approve" } else { "reject" },
                    "sessionId": session_id,
                    "workspace": workspace,
                })
                .to_string(),
            );
            sender.send(payload.to_string()).is_ok()
        }
        None => false,
    }
}

#[rune::function(keep)]
fn sa_session_approved(session_id: &str) -> bool {
    session_granted(session_id)
}

fn receipt_session_valid(v: &str) -> bool {
    !v.is_empty()
        && v.len() <= 128
        && v.chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
}

fn receipt_path_for(session_id: &str) -> Option<PathBuf> {
    if !receipt_session_valid(session_id) {
        return None;
    }
    use sha2::{Digest, Sha256};
    let hash: String = Sha256::digest(session_id.as_bytes())
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    Some(
        Path::new(&current_config().config_dir)
            .join("core-session-receipts")
            .join(&hash[..2])
            .join(format!("{hash}.json")),
    )
}

fn receipt_dirs_ok(file: &Path) -> bool {
    let config = current_config();
    let config_dir = Path::new(&config.config_dir);
    let receipts_root = config_dir.join("core-session-receipts");
    let shard = file.parent().unwrap_or(Path::new(""));
    for dir in [config_dir, &receipts_root, shard] {
        match std::fs::symlink_metadata(dir) {
            Ok(meta) => {
                if !meta.is_dir() || meta.file_type().is_symlink() {
                    return false;
                }
            }
            Err(_) => return false,
        }
    }
    true
}

fn validate_receipt(value: &Value) -> bool {
    let Some(o) = value.as_object() else {
        return false;
    };
    if o.get("version").and_then(|v| v.as_i64()) != Some(1) {
        return false;
    }
    let sid = o.get("sessionId").and_then(|v| v.as_str()).unwrap_or("");
    if !receipt_session_valid(sid) {
        return false;
    }
    let ws = o.get("workspace").and_then(|v| v.as_str()).unwrap_or("");
    if ws.is_empty()
        || ws.chars().count() > 4096
        || ws.chars().any(|c| (c as u32) < 0x20 || (c as u32) == 0x7f)
    {
        return false;
    }
    if !matches!(
        o.get("mode").and_then(|v| v.as_str()),
        Some("single") | Some("multi")
    ) {
        return false;
    }
    if !matches!(
        o.get("clientMode").and_then(|v| v.as_str()),
        Some("tline") | Some("chrome-extension")
    ) {
        return false;
    }
    let created = o.get("createdAt").and_then(|v| v.as_i64()).unwrap_or(0);
    if created <= 0 {
        return false;
    }
    if let Some(t) = o.get("lastAcceptedTurnId") {
        if t.is_null() {
            return false;
        }
        let s = t.as_str().unwrap_or("");
        if s.len() < 8
            || s.len() > 128
            || !s.chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
        {
            return false;
        }
    }
    if let Some(t) = o.get("lastAcceptedTurnAt") {
        if t.is_null() || t.as_i64().map(|n| n < created).unwrap_or(true) {
            return false;
        }
    }
    true
}

fn read_receipt_inner(session_id: &str) -> Result<Option<Value>, String> {
    let Some(file) = receipt_path_for(session_id) else {
        return Err("Invalid session ID".to_string());
    };
    let stat = match std::fs::symlink_metadata(&file) {
        Ok(s) => s,
        Err(e) => {
            if e.kind() == io::ErrorKind::NotFound {
                return Ok(None);
            }
            return Err("Unable to read session checkpoint".to_string());
        }
    };
    if !receipt_dirs_ok(&file) {
        return Err("Unsafe session checkpoint directory".to_string());
    }
    if !stat.is_file() || stat.file_type().is_symlink() || stat.len() < 2 || stat.len() > 8192 {
        return Err("Unsafe session checkpoint".to_string());
    }
    let text =
        std::fs::read_to_string(&file).map_err(|_| "Corrupt session checkpoint".to_string())?;
    let value: Value =
        serde_json::from_str(&text).map_err(|_| "Corrupt session checkpoint".to_string())?;
    if !validate_receipt(&value) {
        return Err("Corrupt session checkpoint".to_string());
    }
    if value.get("sessionId").and_then(|v| v.as_str()) != Some(session_id) {
        return Err("Session checkpoint identity mismatch".to_string());
    }
    Ok(Some(value))
}

fn receipt_same_workspace(a: &str, b: &str) -> bool {
    let norm = |v: &str| {
        v.replace('\\', "/")
            .trim_end_matches('/')
            .to_lowercase()
    };
    norm(a) == norm(b)
}

fn atomic_write_receipt(file: &Path, value: &Value, create_only: bool) -> Result<(), String> {
    let dir = file.parent().ok_or("Invalid receipt path")?;
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    if !receipt_dirs_ok(file) {
        return Err("Unsafe session checkpoint directory".to_string());
    }
    let tmp = PathBuf::from(format!(
        "{}.{}.{}.tmp",
        file.to_string_lossy(),
        std::process::id(),
        rand_hex(8)
    ));
    let write_result = (|| -> Result<(), String> {
        let mut handle = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp)
            .map_err(|e| e.to_string())?;
        handle
            .write_all(value.to_string().as_bytes())
            .map_err(|e| e.to_string())?;
        handle.sync_all().map_err(|e| e.to_string())?;
        drop(handle);
        if create_only {
            std::fs::hard_link(&tmp, file).map_err(|e| e.to_string())?;
            let _ = std::fs::remove_file(&tmp);
        } else {
            std::fs::rename(&tmp, file).map_err(|e| e.to_string())?;
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(file, std::fs::Permissions::from_mode(0o600));
        }
        Ok(())
    })();
    if tmp.exists() {
        let _ = std::fs::remove_file(&tmp);
    }
    write_result
}

fn write_receipt_inner(
    session_id: &str,
    workspace: &str,
    client_mode: &str,
    mode: &str,
) -> Result<Value, String> {
    if let Some(existing) = read_receipt_inner(session_id)? {
        let ew = existing.get("workspace").and_then(|v| v.as_str()).unwrap_or("");
        let em = existing.get("mode").and_then(|v| v.as_str()).unwrap_or("");
        let ec = existing
            .get("clientMode")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        if !receipt_same_workspace(ew, workspace) || em != mode || ec != client_mode {
            return Err("Session checkpoint belongs to different workspace or mode".to_string());
        }
        return Ok(existing);
    }
    let value = serde_json::json!({
        "version": 1,
        "sessionId": session_id,
        "workspace": workspace,
        "mode": mode,
        "clientMode": client_mode,
        "createdAt": now_ms_i64(),
    });
    if !validate_receipt(&value) {
        return Err("Invalid durable session metadata".to_string());
    }
    let file = receipt_path_for(session_id).ok_or("Invalid session ID")?;
    if file.exists() {
        return Err("Session checkpoint already exists".to_string());
    }
    atomic_write_receipt(&file, &value, true)?;
    Ok(value)
}

#[rune::function(keep)]
fn sa_supervised() -> bool {
    current_config().supervised
}

#[rune::function(keep)]
fn sa_receipt_read(session_id: &str) -> String {
    match read_receipt_inner(session_id) {
        Ok(Some(v)) => serde_json::json!({"status": "ok", "receipt": v}).to_string(),
        Ok(None) => serde_json::json!({"status": "missing", "receipt": Value::Null}).to_string(),
        Err(_) => serde_json::json!({"status": "corrupt", "receipt": Value::Null}).to_string(),
    }
}

#[rune::function(keep)]
fn sa_receipt_write(session_id: &str, workspace: &str, client_mode: &str, mode: &str) -> String {
    match write_receipt_inner(session_id, workspace, client_mode, mode) {
        Ok(_) => serde_json::json!({"ok": true, "error": ""}).to_string(),
        Err(e) => serde_json::json!({"ok": false, "error": e}).to_string(),
    }
}

#[rune::function(keep)]
fn sa_receipt_note_turn(session_id: &str, turn_id: &str) -> String {
    let fail = |m: &str| serde_json::json!({"ok": false, "error": m}).to_string();
    if turn_id.len() < 8
        || turn_id.len() > 128
        || !turn_id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
    {
        return fail("Invalid turn ID");
    }
    let saved = match read_receipt_inner(session_id) {
        Ok(Some(v)) => v,
        Ok(None) => return fail("Durable session receipt missing; refusing execution"),
        Err(e) => return fail(&e),
    };
    let created = saved.get("createdAt").and_then(|v| v.as_i64()).unwrap_or(0);
    let mut updated = saved.clone();
    if let Some(obj) = updated.as_object_mut() {
        obj.insert(
            "lastAcceptedTurnId".to_string(),
            Value::String(turn_id.to_string()),
        );
        obj.insert(
            "lastAcceptedTurnAt".to_string(),
            Value::Number(now_ms_i64().max(created).into()),
        );
    }
    if !validate_receipt(&updated) {
        return fail("Invalid durable session metadata");
    }
    let Some(file) = receipt_path_for(session_id) else {
        return fail("Invalid session ID");
    };
    match atomic_write_receipt(&file, &updated, false) {
        Ok(()) => serde_json::json!({"ok": true, "error": ""}).to_string(),
        Err(e) => fail(&e),
    }
}

#[rune::function(keep)]
fn sa_platform() -> String {
    if cfg!(windows) {
        "windows".to_string()
    } else if cfg!(target_os = "macos") {
        "macos".to_string()
    } else {
        "linux".to_string()
    }
}

/// Build the Rune `Module` holding every host native.
pub fn module() -> Result<Module, rune::ContextError> {
    let mut m = Module::new();
    m.function_meta(sa_print__meta)?;
    m.function_meta(sa_eprint__meta)?;
    m.function_meta(sa_args__meta)?;
    m.function_meta(sa_now_ms__meta)?;
    m.function_meta(sa_version__meta)?;
    m.function_meta(sa_port__meta)?;
    m.function_meta(sa_config_dir__meta)?;
    m.function_meta(sa_db_path__meta)?;
    m.function_meta(sa_home_dir__meta)?;
    m.function_meta(sa_cwd__meta)?;
    m.function_meta(sa_read_file__meta)?;
    m.function_meta(sa_resolve_path__meta)?;
    m.function_meta(db_query__meta)?;
    m.function_meta(db_exec__meta)?;
    m.function_meta(sa_random_session_id__meta)?;
    m.function_meta(sa_uuid__meta)?;
    m.function_meta(sa_sha256_hex__meta)?;
    m.function_meta(sa_default_client_mode__meta)?;
    m.function_meta(sa_session_lookup__meta)?;
    m.function_meta(sa_session_bind__meta)?;
    m.function_meta(sa_session_by_workspace__meta)?;
    m.function_meta(sa_session_running__meta)?;
    m.function_meta(sa_broadcast__meta)?;
    m.function_meta(sa_start_turn__meta)?;
    m.function_meta(sa_pending_permission__meta)?;
    m.function_meta(sa_resolve_permission__meta)?;
    m.function_meta(sa_pending_question__meta)?;
    m.function_meta(sa_resolve_question__meta)?;
    m.function_meta(sa_pending_plan__meta)?;
    m.function_meta(sa_pending_plan_ids__meta)?;
    m.function_meta(sa_resolve_plan__meta)?;
    m.function_meta(sa_shared_memory_notice__meta)?;
    m.function_meta(sa_session_approved__meta)?;
    m.function_meta(sa_supervised__meta)?;
    m.function_meta(sa_receipt_read__meta)?;
    m.function_meta(sa_receipt_write__meta)?;
    m.function_meta(sa_receipt_note_turn__meta)?;
    m.function_meta(sa_platform__meta)?;
    m.function_meta(sa_mcp_status__meta)?;
    m.function_meta(jget__meta)?;
    m.function_meta(js__meta)?;
    m.function_meta(ji__meta)?;
    m.function_meta(jlen__meta)?;
    m.function_meta(jat__meta)?;
    m.function_meta(jtype__meta)?;
    m.function_meta(jkeys__meta)?;
    m.function_meta(jstr__meta)?;
    m.function_meta(sa_decrypt_secret__meta)?;
    m.function_meta(jf__meta)?;
    m.function_meta(jparse_any__meta)?;
    m.function_meta(jparse_obj__meta)?;
    m.function_meta(s_len__meta)?;
    m.function_meta(s_slice__meta)?;
    m.function_meta(s_byte__meta)?;
    m.function_meta(s_find__meta)?;
    m.function_meta(s_push__meta)?;
    m.function_meta(s_pop__meta)?;
    m.function_meta(s_contains__meta)?;
    m.function_meta(s_starts_with__meta)?;
    m.function_meta(s_ends_with__meta)?;
    m.function_meta(s_replace_all__meta)?;
    m.function_meta(s_trim__meta)?;
    m.function_meta(s_lower__meta)?;
    m.function_meta(s_split__meta)?;
    m.function_meta(s_join__meta)?;
    m.function_meta(s_parse_i64__meta)?;
    m.function_meta(s_is_digits__meta)?;
    m.function_meta(s_words__meta)?;
    Ok(m)
}

/// A compiled Rune script ready to dispatch requests.
pub struct Engine {
    vm: Vm,
}

pub fn build_engine(source_text: &str) -> Result<Engine, String> {
    let mut context = Context::with_default_modules().map_err(|e| e.to_string())?;
    context
        .install(module().map_err(|e| e.to_string())?)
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
const MEMORY_SCHEMA: &str = "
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

const TEAM_SCHEMA: &str = "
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

const LOCK_SCHEMA: &str = "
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
    session_id: String,
    workspace: String,
    client_mode: String,
    provider_base_url: String,
    provider_api_key: String,
    provider_model: String,
    provider_type: String,
    provider_error: String,
    system_prompt: String,
    model_limit: i64,
    working_limit: i64,
    subagent: Option<SubContext>,
}

fn trim_end_slashes_all(text: &str) -> String {
    let mut out = text.to_string();
    while out.ends_with('/') {
        out.pop();
    }
    out
}

fn normalize_ws_target(value: &str) -> String {
    let lower = value.replace('\\', "/").to_lowercase();
    if lower.starts_with("ssh:") || lower.starts_with("ssh://") || lower.starts_with("chain:") {
        return trim_end_slashes_all(&lower);
    }
    trim_end_slashes_all(&resolve_path(value).to_lowercase())
}

fn should_deliver(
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

fn journal_insert(conn: &Connection, session_id: &str, event_json: &str, created_ms: i64) -> Option<i64> {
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
            None => format!("data: {event_json}\n\n"),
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

fn parse_replay_cursor(text: &str) -> Option<i64> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return Some(0);
    }
    trimmed.parse::<i64>().ok().filter(|n| *n >= 0)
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
        Err(_) => return (Vec::new(), true),
    };
    let oldest: Option<i64> = conn
        .query_row(
            "SELECT MIN(id) FROM chat_event_journal WHERE session_id = ?1",
            rusqlite::params![session_id],
            |row| row.get(0),
        )
        .unwrap_or(None);
    let mut frames = Vec::new();
    let mut stmt = match conn.prepare(
        "SELECT id,event_json FROM chat_event_journal WHERE session_id = ?1 AND id > ?2 ORDER BY id LIMIT 256",
    ) {
        Ok(stmt) => stmt,
        Err(_) => return (Vec::new(), oldest.is_some() && cursor > 0 && cursor < oldest.unwrap() - 1),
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

fn change_turn_state(conn: &Connection, turn_id: &str, state: &str, error: Option<&str>) -> bool {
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

fn status_event_json(session_id: &str, workspace: &str, turn_id: &str, state: &str) -> String {
    serde_json::json!({
        "type": "chat_turn_status",
        "sessionId": session_id,
        "workspace": workspace,
        "turnId": turn_id,
        "state": state,
    })
    .to_string()
}

fn queue_has_pending(session_id: &str) -> bool {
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

fn start_turn(req: TurnRequest) {
    {
        let mut guard = state().lock().unwrap();
        if guard.running_sessions.iter().any(|s| s == &req.session_id) {
            return;
        }
        guard.running_sessions.push(req.session_id.clone());
    }
    std::thread::spawn(move || loop {
        process_session_turns(&req);
        {
            let mut guard = state().lock().unwrap();
            guard.running_sessions.retain(|s| s != &req.session_id);
        }
        if !queue_has_pending(&req.session_id) {
            break;
        }
        let mut guard = state().lock().unwrap();
        if guard.running_sessions.iter().any(|s| s == &req.session_id) {
            break;
        }
        guard.running_sessions.push(req.session_id.clone());
    });
}

fn process_session_turns(req: &TurnRequest) {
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

fn text_of_stored(stored: &str) -> String {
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

fn display_name_of(text: &str) -> String {
    let collapsed = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.chars().count() > 50 {
        let head: String = collapsed.chars().take(50).collect();
        format!("{head}…")
    } else {
        collapsed
    }
}

fn ensure_session_row(conn: &Connection, req: &TurnRequest, first_text: &str) {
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

fn session_display_name(conn: &Connection, session_id: &str) -> String {
    conn.query_row(
        "SELECT display_name FROM sessions WHERE id = ?1",
        rusqlite::params![session_id],
        |row| row.get::<_, String>(0),
    )
    .unwrap_or_default()
}

fn persist_user_message(req: &TurnRequest, turn_id: &str) {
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

fn persist_assistant_message(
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
    let seq: i64 = conn
        .query_row(
            "SELECT COALESCE(MAX(sequence_order),-1)+1 FROM messages WHERE session_id = ?1",
            rusqlite::params![req.session_id],
            |row| row.get(0),
        )
        .unwrap_or(0);
    if conn
        .execute(
            "INSERT INTO messages (session_id, role, content, timestamp, sequence_order, turn_id, tool_calls, tool_results) VALUES (?1,'assistant',?2,?3,?4,?5,?6,?7)",
            rusqlite::params![
                req.session_id,
                text,
                now,
                seq,
                turn_id,
                if tool_calls_json.is_empty() {
                    Option::<String>::None
                } else {
                    Some(tool_calls_json.to_string())
                },
                if tool_results_json.is_empty() {
                    Option::<String>::None
                } else {
                    Some(tool_results_json.to_string())
                }
            ],
        )
        .is_err()
    {
        return;
    }
    let rid = conn.last_insert_rowid();
    let display = session_display_name(&conn, &req.session_id);
    let _ = conn.execute(
        "INSERT INTO messages_fts (rowid, session_id, role, content, display_name) VALUES (?1,?2,'assistant',?3,?4)",
        rusqlite::params![rid, req.session_id, text, display],
    );
    let _ = conn.execute(
        "UPDATE sessions SET message_count = message_count + 1, last_modified = ?1, updated_at = ?1 WHERE id = ?2",
        rusqlite::params![now, req.session_id],
    );
}

fn new_uuid() -> String {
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

fn est_tokens_text(text: &str) -> i64 {
    ((text.chars().count() as i64) + 3) / 4
}

fn content_text_of(m: &Value) -> String {
    m.get("content")
        .and_then(|c| c.as_str())
        .unwrap_or("")
        .to_string()
}

fn msg_est(m: &Value) -> i64 {
    est_tokens_text(&content_text_of(m))
}

/// Port of computeCompactionThreshold with reserve=1 (anthropic=false in slice).
fn compute_threshold(model_limit_in: i64, working_override: i64) -> i64 {
    let model_limit = if model_limit_in <= 0 {
        128_000
    } else {
        model_limit_in.max(1000)
    };
    let max_buffer_total = model_limit * 35 / 100;
    let mut response_buffer = (model_limit * 5 / 100).clamp(1000, 8000);
    let mut tool_buffer = (model_limit * 5 / 100).clamp(1500, 10000);
    if response_buffer + tool_buffer > max_buffer_total {
        let denom = response_buffer + tool_buffer;
        response_buffer = response_buffer * max_buffer_total / denom;
        tool_buffer = tool_buffer * max_buffer_total / denom;
    }
    let threshold = model_limit - response_buffer - tool_buffer;
    let cap_pct = if model_limit >= 100_000 { 80 } else { 70 };
    let safe_min = (model_limit * 50 / 100).max(1000);
    let calculated = safe_min.max((model_limit * cap_pct / 100).min(threshold));
    let working = if working_override > 0 {
        working_override
    } else if model_limit >= 500_000 {
        300_000
    } else {
        model_limit
    };
    calculated.min(working).max(1000)
}

fn is_summary_text_value(m: &Value) -> bool {
    let t = content_text_of(m);
    t.contains("[System Conversation Summary") || t.contains("[Emergency Summary - Context Pruned")
}

fn select_keep_count(ests: &[i64], min_keep: i64, keep_budget: i64) -> i64 {
    let total = ests.len() as i64;
    let floor = min_keep.clamp(0, total.max(0));
    if total == 0 || keep_budget <= 0 {
        return floor;
    }
    let mut count = 0i64;
    let mut tokens = 0i64;
    for i in (0..total).rev() {
        let cost = ests[i as usize].max(0);
        if count >= floor && tokens + cost > keep_budget {
            break;
        }
        count += 1;
        tokens += cost;
    }
    count.min(total).max(floor)
}

const SUMMARY_SYSTEM_PROMPT: &str =
    "You are a helpful system agent that summarizes conversation history logs to save token context window space.";

fn build_final_prompt(material: &str) -> String {
    format!(
        "You are a helper system node. Summarize the assistant conversation history into a clear, human-readable summary.\n\nStructure:\n### 🎯 User Goal\n- What the user requested.\n\n### 🛠️ Key Actions Taken\n- Key actions, research, writing, artifacts, commands, and decisions where relevant.\n\n### 🔍 Current State\n- Current state, open questions, and test/build status where relevant.\n\n### 📌 Decisions, Pending Work & Blockers\n- Explicit decisions and their reasons.\n- Unfinished tasks, pending checklist items, and next steps.\n- Blockers, errors, and failed attempts with their cause.\n\nKeep the summary natural, clear, direct, and formatted with clean Markdown bullet points. Preserve key file paths, function names, and technical decisions. Do not invent details that are absent below.\n\n---\nCONVERSATION MATERIAL:\n{material}"
    )
}

fn format_summary_input(msgs: &[Value]) -> String {
    let joined = msgs
        .iter()
        .map(|m| {
            let role = m
                .get("role")
                .and_then(|r| r.as_str())
                .unwrap_or("")
                .to_uppercase();
            format!("[{role}]: {}", content_text_of(m))
        })
        .collect::<Vec<_>>()
        .join("\n\n");
    let max_chars = 160_000usize;
    if joined.chars().count() <= max_chars {
        return joined;
    }
    let head_chars = max_chars * 70 / 100;
    let tail_chars = max_chars - head_chars;
    let head: String = joined.chars().take(head_chars).collect();
    let skip = joined.chars().count() - tail_chars;
    let tail: String = joined.chars().skip(skip).collect();
    format!("{head}\n[... middle omitted for summary input ...]\n{tail}")
}

fn heuristic_summary(msgs: &[Value]) -> String {
    let user_count = msgs
        .iter()
        .filter(|m| m.get("role").and_then(|r| r.as_str()) == Some("user"))
        .count();
    let assistant_count = msgs
        .iter()
        .filter(|m| m.get("role").and_then(|r| r.as_str()) == Some("assistant"))
        .count();
    let error_count = msgs
        .iter()
        .filter(|m| {
            let t = content_text_of(m).to_lowercase();
            t.contains("error") || t.contains("failed") || t.contains("exception")
        })
        .count();
    let mut parts: Vec<String> = vec![format!(
        "Conversation had {} messages ({} user, {} assistant).",
        msgs.len(),
        user_count,
        assistant_count
    )];
    let previous: Vec<&Value> = msgs.iter().filter(|m| is_summary_text_value(m)).collect();
    if !previous.is_empty() {
        let joined = previous
            .iter()
            .rev()
            .take(2)
            .rev()
            .map(|m| content_text_of(m).chars().take(1000).collect::<String>())
            .collect::<Vec<_>>()
            .join(" | ");
        parts.push(format!("Earlier compacted context: {joined}"));
    }
    let actual_users: Vec<&Value> = msgs
        .iter()
        .filter(|m| {
            m.get("role").and_then(|r| r.as_str()) == Some("user") && !is_summary_text_value(m)
        })
        .collect();
    if let Some(last) = actual_users.last() {
        let text: String = content_text_of(last).chars().take(600).collect();
        parts.push(format!("Last user request: {text}"));
    }
    if error_count > 0 {
        parts.push(format!("{error_count} error-related messages encountered."));
    }
    parts.join("\n")
}

fn summarize_messages(req: &TurnRequest, to_summarize: &[Value]) -> String {
    let material = format_summary_input(to_summarize);
    let body = serde_json::json!({
        "model": req.provider_model,
        "stream": false,
        "messages": [
            {"role": "system", "content": SUMMARY_SYSTEM_PROMPT},
            {"role": "user", "content": build_final_prompt(&material)},
        ],
    })
    .to_string();
    match provider_http(req, &body, false, &mut |_, _| {}) {
        Ok(outcome) if !outcome.text.trim().is_empty() => outcome.text,
        _ => heuristic_summary(to_summarize),
    }
}

/// SummarizationStrategy port (provider summary with heuristic fallback).
/// Rewrites the provider message list to [summary, ...kept] and records a
/// compaction_events row. DB history itself is left untouched (U37).
fn maybe_compact(req: &TurnRequest, messages: &mut Vec<Value>) {
    if messages.len() <= 10 {
        return;
    }
    let sys_est = est_tokens_text(&req.system_prompt);
    let total: i64 = sys_est + messages.iter().map(msg_est).sum::<i64>();
    let threshold = compute_threshold(req.model_limit, req.working_limit);
    if total <= threshold {
        return;
    }
    let previous: Vec<Value> = messages
        .iter()
        .filter(|m| is_summary_text_value(m))
        .cloned()
        .collect();
    let filtered: Vec<Value> = messages
        .iter()
        .filter(|m| !is_summary_text_value(m))
        .cloned()
        .collect();
    let keep_budget = (threshold * 75 / 100) - 4000;
    let ests: Vec<i64> = filtered.iter().map(msg_est).collect();
    let keep_count = if total > threshold {
        select_keep_count(&ests, 20, keep_budget)
    } else {
        20.min(filtered.len() as i64)
    };
    let mut keep_index = (filtered.len() as i64 - keep_count).max(0) as usize;
    while keep_index < filtered.len()
        && filtered[keep_index].get("role").and_then(|r| r.as_str()) == Some("tool")
    {
        keep_index += 1;
    }
    let mut to_summarize: Vec<Value> = previous;
    to_summarize.extend(filtered[..keep_index].iter().cloned());
    let mut to_keep: Vec<Value> = filtered[keep_index..].to_vec();
    let mut keep_tokens: i64 = to_keep.iter().map(msg_est).sum();
    while keep_tokens > keep_budget && !to_keep.is_empty() {
        let moved = to_keep.remove(0);
        keep_tokens -= msg_est(&moved);
        to_summarize.push(moved);
    }
    while !to_keep.is_empty()
        && to_keep[0].get("role").and_then(|r| r.as_str()) == Some("tool")
    {
        let moved = to_keep.remove(0);
        to_summarize.push(moved);
    }
    if let Some(latest_user) = messages.iter().rev().find(|m| {
        m.get("role").and_then(|r| r.as_str()) == Some("user") && !is_summary_text_value(m)
    }) {
        let lu_text = content_text_of(latest_user);
        let present = to_keep.iter().any(|m| {
            m.get("role").and_then(|r| r.as_str()) == Some("user")
                && content_text_of(m) == lu_text
        });
        if !present {
            to_keep.push(serde_json::json!({
                "role": "user",
                "content": lu_text.chars().take(1200).collect::<String>(),
            }));
        }
    }
    let summary = if to_summarize.is_empty() {
        "No earlier messages needed summarization.".to_string()
    } else {
        summarize_messages(req, &to_summarize)
    };
    let before_count = messages.len();
    let mut result: Vec<Value> = vec![serde_json::json!({
        "role": "user",
        "content": format!("[System Conversation Summary]:\n{summary}"),
    })];
    result.extend(to_keep.iter().cloned());
    let tokens_after: i64 = sys_est + result.iter().map(msg_est).sum::<i64>();
    if let Ok(conn) = open_rw() {
        let _ = conn.execute(
            "INSERT INTO compaction_events (id,session_id,timestamp,strategy,messages_before,messages_after,tokens_before,tokens_after,summary,summary_tokens,reason) VALUES (?1,?2,?3,'summarization',?4,?5,?6,?7,?8,?9,'token_threshold')",
            rusqlite::params![
                new_uuid(),
                req.session_id,
                now_ms_i64(),
                before_count as i64,
                result.len() as i64,
                total,
                tokens_after,
                summary,
                est_tokens_text(&summary),
            ],
        );
    }
    *messages = result;
}

fn load_history_messages(req: &TurnRequest) -> Result<Vec<Value>, String> {
    let conn = Connection::open_with_flags(
        &current_config().db_path,
        OpenFlags::SQLITE_OPEN_READ_ONLY,
    )
    .map_err(|e| e.to_string())?;
    let mut stmt = conn
        .prepare("SELECT role, content FROM messages WHERE session_id = ?1 ORDER BY sequence_order ASC")
        .map_err(|e| e.to_string())?;
    let mut rows = stmt
        .query(rusqlite::params![req.session_id])
        .map_err(|e| e.to_string())?;
    let mut out = Vec::new();
    while let Ok(Some(row)) = rows.next() {
        let role: String = row.get(0).unwrap_or_default();
        let content: String = row.get(1).unwrap_or_default();
        if matches!(role.as_str(), "user" | "assistant" | "system") {
            out.push(serde_json::json!({"role": role, "content": text_of_stored(&content)}));
        }
    }
    Ok(out)
}

fn run_provider_turn(req: &TurnRequest) -> Result<(String, String, String), String> {
    let messages = load_history_messages(req)?;
    let mut on_event = |kind: &str, chunk: &str| {
        let ev_type = if kind == "reasoning" { "reasoning" } else { "text" };
        broadcast_event_json(
            &serde_json::json!({
                "type": "agent_event",
                "event": {"type": ev_type, "content": chunk},
                "sessionId": req.session_id,
                "workspace": req.workspace,
            })
            .to_string(),
        );
    };
    run_provider_turn_inner(req, messages, true, &mut on_event)
}

fn run_provider_turn_inner(
    req: &TurnRequest,
    mut messages: Vec<Value>,
    compact: bool,
    on_event: &mut dyn FnMut(&str, &str),
) -> Result<(String, String, String), String> {
    if !req.provider_error.is_empty() {
        return Err(req.provider_error.clone());
    }
    let ptype = if req.provider_type.is_empty() {
        "custom"
    } else {
        req.provider_type.as_str()
    };
    if !matches!(ptype, "custom" | "openai" | "openrouter" | "opencode") {
        return Err(format!(
            "Unsupported provider type '{ptype}' in Rune slice (only OpenAI-compatible chat completions implemented)"
        ));
    }
    if req.provider_base_url.is_empty() {
        return Err("Provider baseUrl is empty".to_string());
    }
    if req.provider_model.is_empty() {
        return Err("Provider model is empty".to_string());
    }

    if compact {
        maybe_compact(req, &mut messages);
    }
    let live = req.subagent.is_none();

    let mut final_text = String::new();
    let mut all_calls: Vec<Value> = Vec::new();
    let mut all_results: Vec<Value> = Vec::new();
    for round in 0..25 {
        let mut req_messages: Vec<Value> = Vec::new();
        if !req.system_prompt.is_empty() {
            req_messages.push(serde_json::json!({
                "role": "system",
                "content": req.system_prompt,
            }));
        }
        req_messages.extend(messages.iter().cloned());
        let body = serde_json::json!({
            "model": req.provider_model,
            "stream": true,
            "stream_options": {"include_usage": true},
            "messages": req_messages,
            "tools": tool_schemas_filtered(req),
        })
        .to_string();
        let round_start = std::time::Instant::now();
        let outcome = provider_http(req, &body, true, &mut *on_event)?;
        if let Some((prompt_tokens, completion_tokens, cached)) = outcome.usage {
            let mut usage_event = serde_json::json!({
                "type": "agent_event",
                "event": {
                    "type": "token_usage",
                    "promptTokens": prompt_tokens,
                    "completionTokens": completion_tokens,
                    "durationMs": round_start.elapsed().as_millis() as i64,
                },
                "sessionId": req.session_id,
                "workspace": req.workspace,
            });
            if let Some(cached_tokens) = cached {
                usage_event["event"]["cachedPromptTokens"] = serde_json::json!(cached_tokens);
            }
            if live {
                broadcast_event_json(&usage_event.to_string());
            }
        }
        final_text.push_str(&outcome.text);
        if outcome.tool_calls.is_empty() {
            break;
        }
        if round == 24 {
            return Err("Tool loop exceeded 25 rounds".to_string());
        }
        let provider_tc: Vec<Value> = outcome
            .tool_calls
            .iter()
            .map(|tc| {
                serde_json::json!({
                    "id": tc.id,
                    "type": "function",
                    "function": {"name": tc.name, "arguments": tc.args_text},
                })
            })
            .collect();
        messages.push(serde_json::json!({
            "role": "assistant",
            "content": if outcome.text.is_empty() {
                Value::Null
            } else {
                Value::String(outcome.text.clone())
            },
            "tool_calls": provider_tc,
        }));
        for tc in &outcome.tool_calls {
            let args_value: Value =
                serde_json::from_str(&tc.args_text).unwrap_or(Value::Object(Default::default()));
            let description = tool_description(&tc.name, &args_value);
            let tool_call_value =
                serde_json::json!({"id": tc.id, "name": tc.name, "args": args_value});
            if live {
                broadcast_event_json(
                    &serde_json::json!({
                        "type": "agent_event",
                        "event": {"type": "tool_start", "toolCall": tool_call_value, "description": description},
                        "sessionId": req.session_id,
                        "workspace": req.workspace,
                    })
                    .to_string(),
                );
            }
            let (result_text, is_error) = execute_tool(req, tc, &args_value, &description);
            if live {
                broadcast_event_json(
                    &serde_json::json!({
                        "type": "agent_event",
                        "event": {
                            "type": "tool_end",
                            "toolResult": {"toolCallId": tc.id, "name": tc.name, "result": result_text, "isError": is_error},
                            "description": description,
                            "toolCall": tool_call_value,
                        },
                        "sessionId": req.session_id,
                        "workspace": req.workspace,
                    })
                    .to_string(),
                );
            }
            messages.push(serde_json::json!({
                "role": "tool",
                "tool_call_id": tc.id,
                "content": result_text,
            }));
            all_calls.push(tool_call_value);
            all_results.push(serde_json::json!({
                "toolCallId": tc.id,
                "name": tc.name,
                "result": result_text,
                "isError": is_error,
            }));
        }
    }
    let calls_json = if all_calls.is_empty() {
        String::new()
    } else {
        Value::Array(all_calls).to_string()
    };
    let results_json = if all_results.is_empty() {
        String::new()
    } else {
        Value::Array(all_results).to_string()
    };
    Ok((final_text, calls_json, results_json))
}

fn tool_schemas() -> Value {
    serde_json::json!([
        {
            "type": "function",
            "function": {
                "name": "run_command",
                "description": "Run a shell command in the session workspace and return its output.",
                "parameters": {
                    "type": "object",
                    "properties": {"command": {"type": "string"}},
                    "required": ["command"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "read_file",
                "description": "Read one or more text files (paths relative to the workspace or absolute).",
                "parameters": {
                    "type": "object",
                    "properties": {"filePaths": {"type": "array", "items": {"type": "string"}}},
                    "required": ["filePaths"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "write_file",
                "description": "Write text content to one or more files, creating parent directories.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "files": {
                            "type": "array",
                            "items": {
                                "type": "object",
                                "properties": {
                                    "path": {"type": "string"},
                                    "content": {"type": "string"}
                                },
                                "required": ["path", "content"]
                            }
                        }
                    },
                    "required": ["files"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "ask_question",
                "description": "Ask the user a question and wait for their answer.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "question": {"type": "string"},
                        "options": {"type": "array", "items": {"type": "string"}}
                    },
                    "required": ["question"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "ripgrep_search",
                "description": "Search file contents in the workspace (substring match per line). Extremely fast.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "pattern": {"type": "string", "description": "The pattern to search for"},
                        "path": {"type": "string", "description": "Optional subpath to search within"}
                    },
                    "required": ["pattern"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "list_directory",
                "description": "List entries of a workspace directory.",
                "parameters": {
                    "type": "object",
                    "properties": {"path": {"type": "string"}}
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "git_action",
                "description": "Execute a structured Git action (status, log, diff, commit, add, restore, clean).",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "action": {"type": "string", "enum": ["status", "diff", "commit", "log", "add", "restore", "clean"]},
                        "message": {"type": "string"},
                        "limit": {"type": "number"},
                        "files": {"type": "array", "items": {"type": "string"}}
                    },
                    "required": ["action"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "replace_file_content",
                "description": "Batch-edit contiguous file blocks. Use the 'edits' array even when modifying one file (singular {filePath,targetContent,replacementContent} shapes are auto-wrapped). startLine/endLine are optional: omit them to search the whole file.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "edits": {
                            "type": "array",
                            "minItems": 1,
                            "maxItems": 100,
                            "items": {
                                "type": "object",
                                "properties": {
                                    "filePath": {"type": "string"},
                                    "targetContent": {"type": "string"},
                                    "replacementContent": {"type": "string"},
                                    "startLine": {"type": "number"},
                                    "endLine": {"type": "number"},
                                    "allowMultiple": {"type": "boolean"}
                                },
                                "required": ["filePath", "targetContent", "replacementContent"]
                            }
                        }
                    },
                    "required": ["edits"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "multi_replace_file_content",
                "description": "Perform multiple non-contiguous edits in a file. PREFER 'files' array to batch multi-chunk edits across files in ONE call (singular {filePath,chunks} shapes are auto-wrapped). Chunk startLine/endLine are optional: omit them to search the whole file.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "files": {
                            "type": "array",
                            "minItems": 1,
                            "maxItems": 50,
                            "items": {
                                "type": "object",
                                "properties": {
                                    "filePath": {"type": "string"},
                                    "chunks": {
                                        "type": "array",
                                        "items": {
                                            "type": "object",
                                            "properties": {
                                                "targetContent": {"type": "string"},
                                                "replacementContent": {"type": "string"},
                                                "startLine": {"type": "number"},
                                                "endLine": {"type": "number"},
                                                "allowMultiple": {"type": "boolean"}
                                            },
                                            "required": ["targetContent", "replacementContent"]
                                        }
                                    }
                                },
                                "required": ["filePath", "chunks"]
                            }
                        }
                    },
                    "required": ["files"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "apply_patch",
                "description": "Apply patches to files concurrently. REQUIRED: use patches array even when patching only one file; single-file invocation is disabled in both single and multi modes.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "patches": {
                            "type": "array",
                            "minItems": 1,
                            "maxItems": 50,
                            "items": {
                                "type": "object",
                                "properties": {
                                    "filePath": {"type": "string"},
                                    "patchContent": {"type": "string"}
                                },
                                "required": ["filePath", "patchContent"]
                            }
                        }
                    },
                    "required": ["patches"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "list_tools",
                "description": "List available tools (optionally filtered by a short keyword in query, or a short natural-language task in intent for capability ranking). Omit both to list all tools.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "query": {"type": "string"},
                        "intent": {"type": "string"}
                    }
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "describe_tool",
                "description": "Describe one or more tools by name: returns their full parameter schemas. Call this in ONE turn to unlock schemas for tools that are not pre-exposed.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "names": {"type": "array", "items": {"type": "string"}}
                    },
                    "required": ["names"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "glob",
                "description": "Find files by glob pattern (** crosses directories, * within a segment, ? single char).",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "pattern": {"type": "string"},
                        "path": {"type": "string"}
                    },
                    "required": ["pattern"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "define_subagent",
                "description": "Define a new subagent type with a specialized role and system prompt.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "name": {"type": "string"},
                        "description": {"type": "string"},
                        "systemPrompt": {"type": "string"},
                        "toolset": {"type": "string", "enum": ["coder", "researcher", "reviewer", "software-tester", "security-engineer", "chrome-agent", "docs-writer", "data-analyst", "general", "full"]},
                        "baseType": {"type": "string"},
                        "enableWriteTools": {"type": "boolean"}
                    },
                    "required": ["name", "description", "systemPrompt"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "invoke_subagent",
                "description": "Invoke an instance of a defined subagent to run a background task.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "typeName": {"type": "string"},
                        "role": {"type": "string"},
                        "prompt": {"type": "string"},
                        "wait": {"type": "boolean"},
                        "mode": {"type": "string", "enum": ["inline", "background"]},
                        "timeoutMs": {"type": "integer"},
                        "inheritContext": {"type": "boolean"},
                        "acceptance": {"type": "array", "items": {"type": "string"}},
                        "context": {"type": "string"},
                        "fileScope": {"type": "array", "items": {"type": "string"}}
                    },
                    "required": ["typeName", "prompt"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "manage_subagents",
                "description": "Manage subagent instances: action 'list' or 'report'.",
                "parameters": {
                    "type": "object",
                    "properties": {"action": {"type": "string", "enum": ["list", "report"]}},
                    "required": ["action"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "send_message",
                "description": "Send a message to a running subagent instance.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "subagentId": {"type": "string"},
                        "message": {"type": "string"}
                    },
                    "required": ["message"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "inspect_session",
                "description": "Inspect, read, and track another terminal session's progress given a session identifier. Retrieves its working directory, metadata, and recent activity.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "session": {"type": "string"},
                        "include_messages": {"type": "boolean"},
                        "message_limit": {"type": "number"}
                    },
                    "required": ["session"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "search_history",
                "description": "Search conversation history for a query string. By default searches current workspace sessions; set cross_session=true to search ALL sessions across all projects.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "query": {"type": "string"},
                        "cross_session": {"type": "boolean"},
                        "debug": {"type": "boolean"}
                    },
                    "required": ["query"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "fetch_url",
                "description": "Fetch content from a URL and return a clean text representation.",
                "parameters": {
                    "type": "object",
                    "properties": {"url": {"type": "string"}},
                    "required": ["url"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "run_background_process",
                "description": "Run a shell command in the background. Returns a process ID.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "command": {"type": "string"},
                        "cwd": {"type": "string"}
                    },
                    "required": ["command"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "inspect_background_log",
                "description": "Inspect, slice, tail, head, grep, or search background process output logs. Specify processId or direct logPath.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "action": {"type": "string", "enum": ["grep", "search", "tail", "head", "read", "slice", "list_logs"]},
                        "processId": {"type": "string"},
                        "logPath": {"type": "string"},
                        "query": {"type": "string"},
                        "contextLines": {"type": "number"},
                        "offset": {"type": "number"},
                        "limit": {"type": "number"}
                    }
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "kill_process",
                "description": "Safely terminate a specific process by its PID and its child process tree, verifying against critical operating system processes.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "pid": {"type": "integer"},
                        "force": {"type": "boolean"}
                    },
                    "required": ["pid"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "list_mcp_tools",
                "description": "List tools exposed by a configured MCP server (connects on first use).",
                "parameters": {
                    "type": "object",
                    "properties": {"server": {"type": "string"}},
                    "required": ["server"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "call_mcp_tool",
                "description": "Call a tool on a configured MCP server and return its text output.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "server": {"type": "string"},
                        "tool": {"type": "string"},
                        "arguments": {"type": "object"}
                    },
                    "required": ["server", "tool"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "present_plan",
                "description": "Present an implementation plan and wait for explicit approval before editing files. Use this whenever the active mode is plan (design/architecture/refactor requests) or before a multi-file change the user has not yet authorised. The call blocks until the user approves or rejects.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "plan": {"type": "string"},
                        "title": {"type": "string"}
                    },
                    "required": ["plan"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "save_shared_memory",
                "description": "Save a key finding, API change, or crucial codebase fact to shared memory so other parallel Superagents/Subagents can see it. Specify scope as 'project' (default, workspace-specific) or 'global' (universal preference) to optimize token usage.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "key": {"type": "string"},
                        "value": {"type": "string"},
                        "scope": {"type": "string", "enum": ["project", "global", "team"]}
                    },
                    "required": ["key", "value"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "read_shared_memory",
                "description": "Read shared memory entries. Returns entries matching the current project scope or global scope.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "query": {"type": "string"},
                        "scope": {"type": "string", "enum": ["all", "project", "global", "team"]}
                    }
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "unlock_file",
                "description": "Manually unlock a locked file across terminal sessions. By default, the unlock only succeeds when the calling session owns the lock. To force-override a lock held by a different session, set `force: true` and provide a non-empty `reason`. Force-override is audit-logged and visible to the lock owner.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "filePath": {"type": "string"},
                        "force": {"type": "boolean"},
                        "reason": {"type": "string"}
                    },
                    "required": ["filePath"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "get_lock_stats",
                "description": "Get lock health dashboard statistics, active locks, and terminal breakdown.",
                "parameters": {"type": "object", "properties": {}}
            }
        },
        {
            "type": "function",
            "function": {
                "name": "resolve_lock_conflict",
                "description": "Interactive 3-way merge conflict resolver for blocked file edits across multi-terminal sessions.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "filePath": {"type": "string"},
                        "resolutionStrategy": {"type": "string", "enum": ["force_override", "take_ours", "take_theirs", "merge_adjacent"]},
                        "reason": {"type": "string"}
                    },
                    "required": ["filePath"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "generate_lock_report",
                "description": "Generate a markdown lock health and audit analytics report.",
                "parameters": {
                    "type": "object",
                    "properties": {"targetFile": {"type": "string"}}
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "team_create",
                "description": "Create a team with one shared goal and an empty shared task board. Lead only. Returns the team id.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "objective": {"type": "string"},
                        "acceptance": {"type": "array", "items": {"type": "string"}},
                        "nonGoals": {"type": "array", "items": {"type": "string"}},
                        "constraints": {"type": "array", "items": {"type": "string"}},
                        "teamId": {"type": "string"}
                    },
                    "required": ["objective"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "team_goal",
                "description": "Read the shared goal (all members) or amend it (lead only, with expectedRevision to avoid overwriting).",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "action": {"type": "string", "enum": ["get", "amend"]},
                        "teamId": {"type": "string"},
                        "expectedRevision": {"type": "integer"},
                        "objective": {"type": "string"},
                        "acceptance": {"type": "array", "items": {"type": "string"}},
                        "nonGoals": {"type": "array", "items": {"type": "string"}},
                        "constraints": {"type": "array", "items": {"type": "string"}}
                    },
                    "required": ["action"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "team_task",
                "description": "Shared task board. Lead: add, add_bulk, remove, list, update, release. Worker: list, claim, update (own task), release (own task).",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "action": {"type": "string", "enum": ["add", "add_bulk", "list", "claim", "update", "release", "remove"]},
                        "teamId": {"type": "string"},
                        "taskId": {"type": "string"},
                        "taskIds": {"type": "array", "items": {"type": "string"}},
                        "title": {"type": "string"},
                        "description": {"type": "string"},
                        "tasks": {"type": "array", "items": {"type": "object"}},
                        "status": {"type": "string", "enum": ["pending", "claimed", "in_progress", "blocked", "review", "done", "cancelled"]},
                        "dependsOn": {"type": "array", "items": {"type": "string"}},
                        "fileScope": {"type": "array", "items": {"type": "string"}},
                        "acceptance": {"type": "array", "items": {"type": "string"}},
                        "evidence": {"type": "array", "items": {"type": "string"}},
                        "addEvidence": {"type": "array", "items": {"type": "string"}},
                        "blockers": {"type": "array", "items": {"type": "string"}},
                        "addBlockers": {"type": "array", "items": {"type": "string"}},
                        "expectedRevision": {"type": "integer"}
                    },
                    "required": ["action"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "team_status",
                "description": "Read the shared board: goal, members, tasks, progress, and stale claims.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "teamId": {"type": "string"},
                        "detail": {"type": "string", "enum": ["summary", "board", "full", "timeline"]},
                        "allTeams": {"type": "boolean"}
                    }
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "team_message",
                "description": "Post a non-blocking note/blocker/handoff/question to the team log. Never waits for a reply.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "teamId": {"type": "string"},
                        "to": {"type": "string"},
                        "kind": {"type": "string", "enum": ["note", "blocker", "handoff", "question"]},
                        "message": {"type": "string"}
                    },
                    "required": ["message"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "team_inbox",
                "description": "Read team events newer than your cursor and advance it. Non-blocking.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "teamId": {"type": "string"},
                        "since": {"type": "integer"},
                        "max": {"type": "integer"},
                        "all": {"type": "boolean"}
                    }
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "team_leave",
                "description": "Leave the team and release every task you hold back to pending. Ephemeral workers must call this before finishing.",
                "parameters": {
                    "type": "object",
                    "properties": {"teamId": {"type": "string"}}
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "team_close",
                "description": "Close the team (lead only) after checking the shared goal's acceptance list. Board becomes read-only.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "teamId": {"type": "string"},
                        "outcome": {"type": "string", "enum": ["completed", "aborted"]}
                    }
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "team_pause",
                "description": "Pause the team board (lead only). Claims and leases are preserved; spawning, claiming and board mutations are rejected until team_resume.",
                "parameters": {
                    "type": "object",
                    "properties": {"teamId": {"type": "string"}}
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "team_resume",
                "description": "Resume a paused team board (lead only), returning it to open so spawning and claiming work again.",
                "parameters": {
                    "type": "object",
                    "properties": {"teamId": {"type": "string"}}
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "team_start",
                "description": "Start/resume a paused team board (lead only). Alias of team_resume: returns the board to open.",
                "parameters": {
                    "type": "object",
                    "properties": {"teamId": {"type": "string"}}
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "rmemory_status",
                "description": "Read-only diagnostic for the configured RMemory provider, embedding model/dimensions, local index readiness, migration state, and safe degraded-mode status. Never returns API keys or filesystem paths.",
                "parameters": {"type": "object", "properties": {}}
            }
        },
        {
            "type": "function",
            "function": {
                "name": "rmemory_retry",
                "description": "Retry RMemory initialization after a degraded failure (for example a corrupt local embedding model cache). Clears the failed-initialization latch, re-initializes once, and returns updated diagnostics. Restricted to the primary agent tier; subagents are read-only.",
                "parameters": {"type": "object", "properties": {}}
            }
        },
        {
            "type": "function",
            "function": {
                "name": "rmemory_search",
                "description": "Search through the user's long-term structured memories (L1). Use this to recall specific facts, user preferences, instructions, or context from previous conversations.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "query": {"type": "string"},
                        "limit": {"type": "number"},
                        "projectOnly": {"type": "boolean"}
                    },
                    "required": ["query"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "rmemory_inspect",
                "description": "Inspect one atomic memory by logical ID in the active project or explicit global scope. Defaults to active project and never returns another project's records.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "id": {"type": "string"},
                        "scope": {"type": "string", "enum": ["project", "global"]}
                    },
                    "required": ["id"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "rmemory_export",
                "description": "Export a bounded JSON snapshot of active-project atomic memories and explicitly global memories. Excludes other projects, raw conversations, skills and vector embeddings.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "limit": {"type": "number"},
                        "includeGlobal": {"type": "boolean"}
                    }
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "rmemory_delete",
                "description": "Delete one atomic memory in project or explicit global scope. Requires interactive owner confirmation; headless/non-interactive calls fail closed.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "id": {"type": "string"},
                        "scope": {"type": "string", "enum": ["project", "global"]}
                    },
                    "required": ["id"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "rmemory_save",
                "description": "Save a structured atomic memory (L1) to long-term storage. Specify scope as 'project' (default, workspace-specific) or 'global' (universal preference).",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "id": {"type": "string"},
                        "content": {"type": "string"},
                        "type": {"type": "string"},
                        "scope": {"type": "string", "enum": ["project", "global"]},
                        "assertionKey": {"type": "string"},
                        "retentionClass": {"type": "string", "enum": ["durable", "temporary", "environment", "decision", "task-summary"]},
                        "expiresAt": {"type": "string"}
                    },
                    "required": ["id", "content"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "rmemory_conversation_add",
                "description": "Record a conversation message (L0) into the conversation history store. Use to log exchanges for future context retrieval.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "session_id": {"type": "string"},
                        "role": {"type": "string", "enum": ["user", "assistant", "system"]},
                        "content": {"type": "string"}
                    },
                    "required": ["session_id", "role", "content"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "rmemory_conversation_search",
                "description": "Search raw past conversation history (L0). Use this to find specific messages, exact words, or dialogue details that the user said previously.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "query": {"type": "string"},
                        "limit": {"type": "number"},
                        "projectOnly": {"type": "boolean"}
                    },
                    "required": ["query"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "rmemory_revise",
                "description": "Owner-controlled, scope-checked revision workflow for atomic memory. Preview first; apply and restore use optimistic updatedAt tokens, interactive confirmation, preserved history, and verified rollback. Legacy/ambiguous records require migration before revision.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "action": {"type": "string", "enum": ["preview", "apply", "history", "restore"]},
                        "id": {"type": "string"},
                        "content": {"type": "string"},
                        "scope": {"type": "string", "enum": ["project", "global"]},
                        "expectedUpdatedAt": {"type": "string"},
                        "revisionId": {"type": "string"},
                        "reason": {"type": "string"},
                        "limit": {"type": "number"}
                    },
                    "required": ["action", "id"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "rmemory_review",
                "description": "Owner review for memory quality: preview only deterministic same-scope explicit-key conflicts, flag a confirmed conflict pair, verify a memory, quarantine/unquarantine ambiguous content, or resolve one reviewed conflict. Mutations require confirmation and updatedAt compare-and-swap.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "action": {"type": "string", "enum": ["conflicts", "mark_conflicted", "verify", "quarantine", "unquarantine", "resolve_conflict"]},
                        "id": {"type": "string"},
                        "withId": {"type": "string"},
                        "scope": {"type": "string", "enum": ["project", "global"]},
                        "expectedUpdatedAt": {"type": "string"},
                        "reason": {"type": "string"},
                        "limit": {"type": "number"}
                    },
                    "required": ["action"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "rmemory_retention_review",
                "description": "Preview type-aware memory retention candidates, or explicitly mark one scoped memory stale after owner confirmation. Never deletes memory. Durable and ambiguous records are not auto-expired; update tokens protect against concurrent changes.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "action": {"type": "string", "enum": ["preview", "mark_stale"]},
                        "id": {"type": "string"},
                        "scope": {"type": "string", "enum": ["project", "global"]},
                        "expectedUpdatedAt": {"type": "string"},
                        "reason": {"type": "string"},
                        "limit": {"type": "number"}
                    }
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "rmemory_suggest",
                "description": "Extract up to 8 conservative candidate facts, decisions and preferences from explicit text. Preview only; cannot save or verify memories automatically.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "text": {"type": "string"},
                        "limit": {"type": "number"}
                    },
                    "required": ["text"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "rmemory_stats",
                "description": "Return native r-memory v3 engine statistics and memory count for the local index. Read-only.",
                "parameters": {"type": "object", "properties": {}}
            }
        },
        {
            "type": "function",
            "function": {
                "name": "rmemory_doctor",
                "description": "Run native r-memory v3 doctor health checks on the local index (schema, vectors, orphans, integrity). Read-only diagnostic.",
                "parameters": {
                    "type": "object",
                    "properties": {"options": {"type": "object"}}
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "rmemory_read_cos",
                "description": "Read a scenario file details (L2 index) using a path from Scene Navigation (e.g. 'scene_blocks/xxx.md').",
                "parameters": {
                    "type": "object",
                    "properties": {"path": {"type": "string"}},
                    "required": ["path"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "browser_runtime_status",
                "description": "Inspect active Chromium/Chrome browser runtime health, listening CDP port, process ownership PID, and target count.",
                "parameters": {
                    "type": "object",
                    "properties": {"port": {"type": "integer"}}
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "control_chrome_cdp",
                "description": "Control the user's real Chrome via CDP (--remote-debugging-port, default 9222 or $SUPERAGENT_CDP_PORT); no extension required. Slice subset: list_targets, new_tab, close_tab, activate, navigate, evaluate, snapshot, read_page, screenshot, get_cookies. Arguments can be passed at top level or inside payload.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "command": {"type": "string", "enum": ["list_targets", "new_tab", "close_tab", "activate", "navigate", "evaluate", "snapshot", "read_page", "screenshot", "get_cookies"]},
                        "payload": {"type": ["object", "string"]},
                        "url": {"type": "string"},
                        "debug_port": {"type": "number"},
                        "targetId": {"type": "string"},
                        "outputPath": {"type": "string"},
                        "fullPage": {"type": "boolean"}
                    },
                    "required": ["command"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "read_document",
                "description": "Read and extract text from PDF, Excel (.xlsx, .xls), Word (.docx), and common text/document formats including Markdown, TXT, CSV, JSON, YAML, XML, HTML, logs, and source-code text files. Uses officecli when available for office/PDF formats, with local parser and OCR fallbacks.",
                "parameters": {
                    "type": "object",
                    "properties": {"filePath": {"type": "string"}},
                    "required": ["filePath"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "office_cli",
                "description": "Execute officecli commands to create, modify, inspect, or convert Word (.docx), Excel (.xlsx), and PowerPoint (.pptx) documents.",
                "parameters": {
                    "type": "object",
                    "properties": {"command": {"type": "string"}},
                    "required": ["command"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "pdf_inspect",
                "description": "Read PDF page dimensions/rotation, metadata, AcroForm field names/types/readonly/required flags and bounded allowed choices, plus conservative signature state. Read-only.",
                "parameters": {
                    "type": "object",
                    "properties": {"inputPath": {"type": "string"}},
                    "required": ["inputPath"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "pdf_extract",
                "description": "Extract selectable PDF text from selected 1-based pages. For scanned PDFs use read_document's conditional OCR fallback.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "inputPath": {"type": "string"},
                        "pages": {"type": "array", "items": {"type": "integer", "minimum": 1}, "minItems": 1},
                        "maxChars": {"type": "integer", "minimum": 1, "maximum": 200000}
                    },
                    "required": ["inputPath"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "pdf_verify",
                "description": "Reopen PDF, verify structural readability, optional SHA-256 and page count, report verification scope.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "inputPath": {"type": "string"},
                        "expectedSha256": {"type": "string"},
                        "expectedPageCount": {"type": "integer", "minimum": 1}
                    },
                    "required": ["inputPath"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "pdf_edit",
                "description": "Edit PDF pages, stamps/overlays/images, metadata and AcroForms. Creates a new verified PDF; never modifies input or overwrites output. 1-based page numbers. NOT secure redaction or original text replacement. Requires write permission.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "inputPath": {"type": "string"},
                        "outputPath": {"type": "string"},
                        "expectedInputSha256": {"type": "string"},
                        "dryRun": {"type": "boolean"},
                        "operations": {"type": "array", "minItems": 1, "maxItems": 100, "items": {"type": "object"}}
                    },
                    "required": ["inputPath", "outputPath", "operations"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "pdf_split",
                "description": "Create up to 20 separate PDFs from explicit groups of 1-based page numbers. Does not overwrite input.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "inputPath": {"type": "string"},
                        "outputPrefix": {"type": "string"},
                        "groups": {"type": "array", "minItems": 1, "maxItems": 20, "items": {"type": "array", "items": {"type": "integer", "minimum": 1}, "minItems": 1}}
                    },
                    "required": ["inputPath", "outputPrefix", "groups"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "media_inspect",
                "description": "Inspect a local raster image, PDF or Office document; verify file header, byte limit, hash and available geometry. Read-only.",
                "parameters": {
                    "type": "object",
                    "properties": {"inputPath": {"type": "string"}},
                    "required": ["inputPath"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "media_capabilities",
                "description": "Report installed local conversion engines, document backends, AI dependencies and truthful limitations.",
                "parameters": {"type": "object", "properties": {}}
            }
        },
        {
            "type": "function",
            "function": {
                "name": "media_plan",
                "description": "Read-only conversion route planner: inspect input signatures, determine backend availability, editable/visual fidelity, warnings and supported output format without creating an artifact.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "inputPath": {"type": "string"},
                        "inputPaths": {"type": "array", "items": {"type": "string"}},
                        "watermarkPath": {"type": "string"},
                        "outputPath": {"type": "string"},
                        "mode": {"type": "string", "enum": ["convert", "transform"]},
                        "operation": {"type": "string"},
                        "quality": {"type": "integer"},
                        "targetBytes": {"type": "integer"},
                        "targetKB": {"type": "integer"}
                    },
                    "required": ["outputPath"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "media_transform",
                "description": "Create a new raster image: resize, crop, bounded JPEG/WebP/AVIF quality compression or lossless PNG optimization (optional targetBytes/targetKB), rotate, flip, grayscale, image watermark, background removal with a local rembg model or Real-ESRGAN AI upscale. No overwrites or automatic cloud uploads.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "inputPath": {"type": "string"},
                        "outputPath": {"type": "string"},
                        "operation": {"type": "string", "enum": ["resize", "crop", "convert", "compress", "rotate", "flip_vertical", "flop_horizontal", "grayscale", "watermark", "remove_background", "upscale_ai"]},
                        "width": {"type": "integer"},
                        "height": {"type": "integer"},
                        "quality": {"type": "integer"},
                        "targetBytes": {"type": "integer"},
                        "targetKB": {"type": "integer"},
                        "page": {"type": "integer"},
                        "allPages": {"type": "boolean"},
                        "dpi": {"type": "integer"},
                        "frame": {"type": "integer"},
                        "left": {"type": "integer"},
                        "top": {"type": "integer"},
                        "fit": {"type": "string", "enum": ["inside", "cover"]},
                        "allowEnlarge": {"type": "boolean"},
                        "model": {"type": "string"},
                        "scale": {"type": "integer"},
                        "degrees": {"type": "number"},
                        "watermarkPath": {"type": "string"},
                        "watermarkWidth": {"type": "integer"}
                    },
                    "required": ["inputPath", "outputPath", "operation"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "media_convert",
                "description": "Convert images (PNG/JPEG/WebP/etc) to raster/PDF/DOCX/XLSX/PPTX; PDF to image or Office; DOCX/XLSX/PPTX to PDF/image when LibreOffice is provisioned; CSV and XLSX interchange. Editable reconstruction may lose original layout.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "inputPath": {"type": "string"},
                        "inputPaths": {"type": "array", "items": {"type": "string"}},
                        "outputPath": {"type": "string"},
                        "width": {"type": "integer"},
                        "height": {"type": "integer"},
                        "quality": {"type": "integer"},
                        "targetBytes": {"type": "integer"},
                        "targetKB": {"type": "integer"},
                        "page": {"type": "integer"},
                        "allPages": {"type": "boolean"},
                        "dpi": {"type": "integer"},
                        "frame": {"type": "integer"}
                    },
                    "required": ["outputPath"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "media_batch",
                "description": "Process 1-20 bounded media_transform/media_convert jobs with per-item successes/failures, cancellation, and optional stopOnError. Requires write permission.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "jobs": {"type": "array", "minItems": 1, "maxItems": 20, "items": {"type": "object"}},
                        "stopOnError": {"type": "boolean"}
                    },
                    "required": ["jobs"]
                }
            }
        }
    ])
}

fn tool_description(name: &str, args: &Value) -> String {
    let get = |key: &str| {
        args.get(key)
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string()
    };
    match name {
        "run_command" => format!("Run command: {}", get("command")),
        "read_file" => format!("Read file: {}", get("path")),
        "write_file" => format!("Write file: {}", get("path")),
        "ask_question" => format!("Ask question: {}", get("question")),
        "ripgrep_search" => {
            let pattern = args
                .get("pattern")
                .or_else(|| args.get("query"))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            format!("Search: {pattern}")
        }
        "list_directory" => format!("List directory: {}", get("path")),
        "git_action" => format!("Git {}", get("action")),
        "replace_file_content" => {
            let first = args
                .pointer("/edits/0/filePath")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            format!("Edit file: {first}")
        }
        "multi_replace_file_content" => {
            let first = args
                .pointer("/files/0/filePath")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            format!("Edit file: {first}")
        }
        "apply_patch" => {
            let first = args
                .pointer("/patches/0/filePath")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            format!("Patch file: {first}")
        }
        "glob" => format!("Glob: {}", get("pattern")),
        "list_mcp_tools" => format!("List MCP tools: {}", get("server")),
        "present_plan" => {
            let title = get("title");
            if title.is_empty() {
                "Present plan".to_string()
            } else {
                format!("Present plan: {title}")
            }
        }
        "save_shared_memory" => format!("Save shared memory: {}", get("key")),
        "read_shared_memory" => format!("Read shared memory: {}", get("query")),
        "unlock_file" => format!("Unlock file: {}", get("filePath")),
        "get_lock_stats" => "Get lock stats".to_string(),
        "resolve_lock_conflict" => format!("Resolve lock conflict: {}", get("filePath")),
        "generate_lock_report" => format!("Generate lock report: {}", get("targetFile")),
        "team_create" => format!("Create team: {}", get("objective")),
        "team_goal" => format!("Team goal ({})", get("action")),
        "team_task" => format!("Team task ({}): {}", get("action"), get("taskId")),
        "team_status" => "Team status".to_string(),
        "team_message" => "Team message".to_string(),
        "team_inbox" => "Team inbox".to_string(),
        "team_leave" => "Leave team".to_string(),
        "team_close" => "Close team".to_string(),
        "team_pause" => "Pause team".to_string(),
        "team_resume" => "Resume team".to_string(),
        "team_start" => "Start team".to_string(),
        "rmemory_status" => "RMemory status".to_string(),
        "rmemory_retry" => "Retry RMemory init".to_string(),
        "rmemory_search" => format!("Search memories: {}", get("query")),
        "rmemory_inspect" => format!("Inspect memory: {}", get("id")),
        "rmemory_export" => "Export memories".to_string(),
        "rmemory_delete" => format!("Delete memory: {}", get("id")),
        "rmemory_save" => format!("Save memory: {}", get("id")),
        "rmemory_conversation_add" => "Add conversation memory".to_string(),
        "rmemory_conversation_search" => format!("Search conversation memory: {}", get("query")),
        "rmemory_revise" => format!("Revise memory ({}): {}", get("action"), get("id")),
        "rmemory_review" => format!("Review memory ({}): {}", get("action"), get("id")),
        "rmemory_retention_review" => format!("Retention review ({})", get("action")),
        "rmemory_suggest" => "Suggest memories".to_string(),
        "rmemory_stats" => "RMemory stats".to_string(),
        "rmemory_doctor" => "RMemory doctor".to_string(),
        "rmemory_read_cos" => format!("Read scenario: {}", get("path")),
        "browser_runtime_status" => {
            let p = get("port");
            if p.is_empty() {
                "Browser runtime status".to_string()
            } else {
                format!("Browser runtime status: {}", p)
            }
        }
        "control_chrome_cdp" => format!("Chrome CDP: {}", get("command")),
        "read_document" => format!("Read document: {}", get("filePath")),
        "office_cli" => format!("OfficeCLI: {}", get("command")),
        "pdf_inspect" => format!("Inspect PDF: {}", get("inputPath")),
        "pdf_extract" => format!("Extract PDF: {}", get("inputPath")),
        "pdf_verify" => format!("Verify PDF: {}", get("inputPath")),
        "pdf_edit" => format!("Edit PDF: {}", get("inputPath")),
        "pdf_split" => format!("Split PDF: {}", get("inputPath")),
        "media_inspect" => format!("Inspect media: {}", get("inputPath")),
        "media_capabilities" => "Media capabilities".to_string(),
        "media_plan" => format!("Plan media: {}", get("outputPath")),
        "media_transform" => format!("Transform media ({}): {}", get("operation"), get("inputPath")),
        "media_convert" => format!("Convert media: {}", get("outputPath")),
        "media_batch" => "Batch media jobs".to_string(),
        "call_mcp_tool" => format!("Call MCP tool: {}/{}", get("server"), get("tool")),
        "list_tools" => "List tools".to_string(),
        "define_subagent" => format!("Define subagent: {}", get("name")),
        "invoke_subagent" => format!("Invoke subagent: {}", get("typeName")),
        "manage_subagents" => format!("Manage subagents: {}", get("action")),
        "send_message" => "Send message to subagent".to_string(),
        "describe_tool" => format!(
            "Describe tools: {}",
            args.get("names")
                .and_then(|v| v.as_array())
                .map(|items| items
                    .iter()
                    .filter_map(|v| v.as_str())
                    .collect::<Vec<_>>()
                    .join(", "))
                .unwrap_or_default()
        ),
        other => format!("Call tool {other}"),
    }
}

fn is_readonly_command(command: &str) -> bool {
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

fn resolve_against_workspace(workspace: &str, path: &str) -> String {
    let candidate = Path::new(path);
    if candidate.is_absolute() {
        resolve_path(path)
    } else {
        resolve_path(&format!("{}/{}", workspace.trim_end_matches('/'), path))
    }
}

fn run_argv(workspace: &str, program: &str, argv: &[String]) -> (String, bool) {
    use std::process::{Command, Stdio};
    let mut cmd = Command::new(program);
    cmd.args(argv)
        .current_dir(workspace)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = match cmd.spawn() {
        Ok(child) => child,
        Err(e) => return (format!("Failed to start shell: {e}"), true),
    };
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(120);
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                let output = child.wait_with_output();
                let mut text = String::new();
                let is_error = !status.success();
                if let Ok(output) = output {
                    text.push_str(&String::from_utf8_lossy(&output.stdout));
                    if !output.stderr.is_empty() {
                        if !text.is_empty() && !text.ends_with('\n') {
                            text.push('\n');
                        }
                        text.push_str(&String::from_utf8_lossy(&output.stderr));
                    }
                }
                let truncated: String = text.chars().take(100_000).collect();
                return (truncated, is_error);
            }
            Ok(None) => {
                if std::time::Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return ("Command timed out after 120s".to_string(), true);
                }
                std::thread::sleep(std::time::Duration::from_millis(25));
            }
            Err(e) => return (format!("Failed waiting for command: {e}"), true),
        }
    }
}

fn run_shell_command(workspace: &str, command: &str) -> (String, bool) {
    if cfg!(windows) {
        run_argv(workspace, "cmd", &["/C".to_string(), command.to_string()])
    } else {
        run_argv(workspace, "/bin/sh", &["-c".to_string(), command.to_string()])
    }
}

fn search_workspace(root: &str, pattern: &str) -> String {
    fn walk(dir: &str, pattern: &str, lines: &mut Vec<String>, budget: &mut usize) {
        if *budget > 100_000 || lines.len() >= 200 {
            return;
        }
        let Ok(entries) = std::fs::read_dir(dir) else {
            return;
        };
        let mut paths: Vec<PathBuf> = entries.filter_map(|e| e.ok().map(|e| e.path())).collect();
        paths.sort();
        for p in paths {
            if *budget > 100_000 || lines.len() >= 200 {
                return;
            }
            let name = p.file_name().unwrap_or_default().to_string_lossy().into_owned();
            if p.is_dir() {
                if matches!(name.as_str(), ".git" | "node_modules" | "target") {
                    continue;
                }
                walk(&p.to_string_lossy(), pattern, lines, budget);
            } else if p.is_file() {
                if let Ok(bytes) = std::fs::read(&p) {
                    if bytes.len() > 1_000_000 {
                        continue;
                    }
                    let text = String::from_utf8_lossy(&bytes);
                    for (i, line) in text.lines().enumerate() {
                        if line.contains(pattern) {
                            let shown: String = line.chars().take(250).collect();
                            *budget += shown.len();
                            lines.push(format!(
                                "{}:{}: {}",
                                p.to_string_lossy().replace('\\', "/"),
                                i + 1,
                                shown
                            ));
                            if lines.len() >= 200 {
                                break;
                            }
                        }
                    }
                }
            }
        }
    }
    let mut lines: Vec<String> = Vec::new();
    let mut budget = 0usize;
    if Path::new(root).is_file() {
        if let Ok(bytes) = std::fs::read(root) {
            if bytes.len() <= 1_000_000 {
                let text = String::from_utf8_lossy(&bytes);
                for (i, line) in text.lines().enumerate() {
                    if line.contains(pattern) {
                        let shown: String = line.chars().take(250).collect();
                        budget += shown.len();
                        lines.push(format!(
                            "{}:{}: {}",
                            root.replace('\\', "/"),
                            i + 1,
                            shown
                        ));
                        if lines.len() >= 200 {
                            break;
                        }
                    }
                }
            }
        }
    } else {
        walk(root, pattern, &mut lines, &mut budget);
    }
    if lines.is_empty() {
        "No matches found.".to_string()
    } else {
        lines.join("\n")
    }
}

fn execute_git_action(
    req: &TurnRequest,
    tc: &ToolCallAccum,
    args: &Value,
    description: &str,
) -> (String, bool) {
    let get_str = |key: &str| {
        args.get(key)
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string()
    };
    let action = get_str("action");
    let files: Vec<String> = args
        .get("files")
        .and_then(|v| v.as_array())
        .map(|items| {
            items
                .iter()
                .filter_map(|v| v.as_str().map(|s| s.to_string()))
                .collect()
        })
        .unwrap_or_default();
    if action == "log" {
        if let Some(limit) = args.get("limit").filter(|v| !v.is_null()) {
            let valid = limit
                .as_f64()
                .map(|f| f.fract() == 0.0 && (1..=50).contains(&(f as i64)))
                .unwrap_or(false);
            if !valid {
                return (
                    "Git action error: log limit must be an integer between 1 and 50.".to_string(),
                    true,
                );
            }
        }
    }
    let targeted = matches!(action.as_str(), "add" | "restore" | "clean");
    if targeted {
        let bad = files.is_empty()
            || files.len() > 50
            || files.iter().any(|f| {
                f.trim().is_empty()
                    || Path::new(f).is_absolute()
                    || f.contains(['*', '?', '[', ']', '!', ':'])
                    || f.split(['\\', '/'])
                        .any(|seg| matches!(seg.to_lowercase().as_str(), "." | ".." | ".git"))
            });
        if bad {
            return (
                "Git action error: explicit file paths are required for add/restore/clean."
                    .to_string(),
                true,
            );
        }
    }
    let message = get_str("message");
    if action == "commit" && message.trim().is_empty() {
        return ("Git action error: commit requires a message.".to_string(), true);
    }
    let readonly = matches!(action.as_str(), "status" | "diff" | "log");
    if !files.is_empty() {
        let resolved_files: Vec<String> = files
            .iter()
            .map(|f| resolve_against_workspace(&req.workspace, f))
            .collect();
        if !sub_scope_allows(req, &resolved_files) {
            return scope_denied();
        }
    }
    if !readonly && !matches!(action.as_str(), "commit" | "add" | "restore" | "clean") {
        return (format!("Git action error: unsupported action '{action}'."), true);
    }
    if !readonly {
        let mode = yolo_mode();
        let allowed = session_granted(&req.session_id) || mode == "full" || mode == "scoped";
        if !allowed && !ask_permission(req, tc, args, description, false) {
            return ("Permission denied by user".to_string(), true);
        }
    }
    let argv: Vec<String> = match action.as_str() {
        "status" => vec!["status".to_string(), "--short".to_string()],
        "diff" => vec!["diff".to_string()],
        "log" => {
            let n = args.get("limit").and_then(|v| v.as_i64()).unwrap_or(5);
            vec!["log".to_string(), "--oneline".to_string(), "-n".to_string(), n.to_string()]
        }
        "add" => {
            let mut a = vec!["add".to_string(), "--".to_string()];
            a.extend(files.iter().cloned());
            a
        }
        "restore" => {
            let mut a = vec!["restore".to_string(), "--".to_string()];
            a.extend(files.iter().cloned());
            a
        }
        "clean" => {
            let mut a = vec!["clean".to_string(), "-n".to_string(), "--".to_string()];
            a.extend(files.iter().cloned());
            a
        }
        "commit" => vec!["commit".to_string(), "-m".to_string(), message],
        _ => return (format!("Git action error: unsupported action '{action}'."), true),
    };
    run_argv(&req.workspace, "git", &argv)
}

#[derive(Clone, Copy, PartialEq)]
enum Policy {
    Allow,
    Prompt,
}

fn yolo_mode() -> String {
    // Mirrors getYoloModeState: persisted file is the authority, missing or
    // corrupt state fails closed to "off".
    let text = std::fs::read_to_string(
        Path::new(&current_config().config_dir).join("yolo-mode.json"),
    )
    .unwrap_or_default();
    let mode = serde_json::from_str::<Value>(&text)
        .ok()
        .and_then(|v| v.get("mode").and_then(|m| m.as_str()).map(|s| s.to_string()))
        .unwrap_or_default();
    match mode.as_str() {
        "scoped" | "full" => mode,
        _ => "off".to_string(),
    }
}

fn normalize_cmp_path(p: &str) -> String {
    resolve_path(p).to_lowercase().trim_end_matches('/').to_string()
}

fn is_protected_config_path(resolved: &str) -> bool {
    // TS isProtectedConfigStatePath: the two config-state files under the
    // root config dir always require a human prompt.
    let root = normalize_cmp_path(&current_config().config_dir);
    let target = normalize_cmp_path(resolved);
    target == format!("{root}/model-config.json") || target == format!("{root}/yolo-mode.json")
}

fn is_sensitive_env_segment(path: &str) -> bool {
    // ENV_FILE_PATTERN on the final segment: .env[.suffix]
    let normalized = path.replace('\\', "/");
    let last = normalized.rsplit('/').next().unwrap_or("");
    let lower = last.to_lowercase();
    if !lower.starts_with(".env") {
        return false;
    }
    lower.len() == 4 || matches!(lower.as_bytes().get(4), Some(b'.') | Some(b'_') | Some(b'-'))
}

fn command_sensitive(command: &str) -> bool {
    command.split([' ', '\t', '"', '\'', '`', '=', ';', '&', '|']).any(is_sensitive_env_segment)
}

fn command_refs_protected(command: &str) -> bool {
    let lower = command.to_lowercase();
    lower.contains("model-config.json") || lower.contains("yolo-mode.json")
}

fn is_system_destructive(command: &str) -> bool {
    // Port of SYSTEM_DESTRUCTIVE_PATTERNS (destructiveCommandPatterns.ts) as
    // substring/token checks; documented approximation (U44).
    let lower = command.to_lowercase();
    let tokens: Vec<&str> = lower.split_whitespace().collect();
    let first = tokens.first().copied().unwrap_or("");
    if matches!(first, "shutdown" | "reboot" | "halt" | "poweroff") {
        return true;
    }
    if lower.contains("rm -rf /") || lower.contains("rm -rf ~") {
        return true;
    }
    if first == "rmdir" && tokens.get(1).is_some_and(|t| t.starts_with('/') || t.starts_with('~')) {
        return true;
    }
    if lower.contains("mkfs") || lower.contains("dd if=") || lower.contains("::{") {
        return true;
    }
    if lower.contains("chmod") && lower.contains("-r") && lower.contains("777") {
        return true;
    }
    if (lower.contains("curl") || lower.contains("wget"))
        && (lower.contains("| sh") || lower.contains("|sh") || lower.contains("| bash") || lower.contains("|bash"))
    {
        return true;
    }
    if lower.contains("eval(") {
        return true;
    }
    if lower.contains("base64")
        && (lower.contains("-decode") || lower.contains(" -d"))
        && (lower.contains("| sh") || lower.contains("|sh") || lower.contains("| bash"))
    {
        return true;
    }
    if lower.contains("invoke-expression") || tokens.contains(&"iex") || first == "iex" {
        return true;
    }
    if lower.contains("format-volume") || lower.contains("initialize-disk") || lower.contains("stop-computer") {
        return true;
    }
    if lower.contains("remove-item") && (lower.contains("-recurse") || lower.contains("-force")) {
        return true;
    }
    if lower.contains("stop-process") && lower.contains("-force") {
        return true;
    }
    if lower.contains("rmdir /s") && lower.contains("c:\\") {
        return true;
    }
    if lower.contains("del /f") && lower.contains("c:\\") {
        return true;
    }
    let runtimes = ["bun", "node", "deno", "python", "java", "go", "cargo", "rustc"];
    if lower.contains("taskkill")
        && (lower.contains("/im") || lower.contains("-im"))
        && runtimes.iter().any(|r| lower.contains(r))
    {
        return true;
    }
    if (lower.contains("killall") || lower.contains("pkill"))
        && runtimes.iter().any(|r| lower.contains(r))
    {
        return true;
    }
    if lower.contains("stop-process")
        && (lower.contains("-name") || lower.contains("-processname"))
        && runtimes.iter().any(|r| lower.contains(r))
    {
        return true;
    }
    false
}

fn inside_root(root: &str, resolved: &str) -> bool {
    let r = normalize_cmp_path(resolved);
    let rootn = normalize_cmp_path(root);
    r == rootn || r.starts_with(&format!("{rootn}/"))
}

fn parent_of_workspace(workspace: &str) -> String {
    let resolved = resolve_path(workspace);
    match resolved.rfind('/') {
        Some(0) | None => resolved,
        Some(idx) => resolved[..idx].to_string(),
    }
}

fn shell_within_scope(command: &str, workspace: &str, parent_root: &str) -> bool {
    if is_system_destructive(command) || command_refs_protected(command) {
        return false;
    }
    let home = normalize_cmp_path(&home_dir().to_string_lossy());
    let home_in_roots = inside_root(parent_root, &home);
    let lower = command.to_lowercase();
    if !home_in_roots
        && (lower.contains("~/")
            || lower.contains("~\\")
            || lower.split_whitespace().any(|t| t == "~")
            || lower.contains("$home")
            || lower.contains("%userprofile%")
            || lower.contains("userprofile"))
    {
        return false;
    }
    for token in command.split(|c: char| c.is_whitespace() || c == '"' || c == '\'' || c == '`' || c == '=') {
        if token.is_empty() {
            continue;
        }
        let cleaned = token.trim_matches(['"', '\'', ';', '&', '|']);
        if cleaned == ".." || cleaned.starts_with("../") || cleaned.starts_with("..\\") || cleaned.contains("/../") {
            let resolved = resolve_against_workspace(workspace, cleaned);
            if !inside_root(parent_root, &resolved) {
                return false;
            }
        }
        let bytes = cleaned.as_bytes();
        if bytes.len() >= 3
            && bytes[0].is_ascii_alphabetic()
            && bytes[1] == b':'
            && (bytes[2] == b'\\' || bytes[2] == b'/')
        {
            if !inside_root(parent_root, cleaned) {
                return false;
            }
        }
        if cleaned.starts_with('/') && cleaned.len() > 1 && !cleaned.starts_with("//") {
            // Unix absolute path: on win32 single-segment tokens are flags.
            if cfg!(windows) && !cleaned[1..].contains('/') {
                continue;
            }
            let normalized = cleaned.replace('\\', "/").to_lowercase();
            let rootn = normalize_cmp_path(parent_root);
            if !(normalized == rootn || normalized.starts_with(&format!("{rootn}/"))) {
                return false;
            }
        }
    }
    true
}

fn file_policy(req: &TurnRequest, resolved_paths: &[String], is_write: bool) -> Policy {
    if resolved_paths.iter().any(|p| is_protected_config_path(p)) {
        return Policy::Prompt;
    }
    let sensitive = resolved_paths.iter().any(|p| is_sensitive_env_segment(p));
    let granted = session_granted(&req.session_id);
    if sensitive && !granted {
        return Policy::Prompt;
    }
    if granted {
        return Policy::Allow;
    }
    match yolo_mode().as_str() {
        "full" => Policy::Allow,
        "scoped" => {
            let parent = parent_of_workspace(&req.workspace);
            if resolved_paths.iter().all(|p| inside_root(&parent, p)) {
                Policy::Allow
            } else {
                Policy::Prompt
            }
        }
        _ => {
            if !is_write && resolved_paths.iter().all(|p| inside_root(&req.workspace, p)) {
                Policy::Allow
            } else {
                Policy::Prompt
            }
        }
    }
}

fn shell_policy(req: &TurnRequest, command: &str) -> Policy {
    if command_refs_protected(command) {
        return Policy::Prompt;
    }
    let sensitive = command_sensitive(command);
    let granted = session_granted(&req.session_id);
    if sensitive && !granted {
        return Policy::Prompt;
    }
    if granted {
        return Policy::Allow;
    }
    match yolo_mode().as_str() {
        "full" => Policy::Allow,
        "scoped" => {
            let parent = parent_of_workspace(&req.workspace);
            if shell_within_scope(command, &req.workspace, &parent) {
                Policy::Allow
            } else {
                Policy::Prompt
            }
        }
        _ => {
            if is_readonly_command(command) {
                Policy::Allow
            } else {
                Policy::Prompt
            }
        }
    }
}

#[derive(Clone)]
struct TextEdit {
    file_path: String,
    target: String,
    replacement: String,
    start_line: Option<i64>,
    end_line: Option<i64>,
    allow_multiple: bool,
}

fn apply_text_replacement(
    content: &str,
    target: &str,
    replacement: &str,
    allow_multiple: bool,
) -> Result<String, String> {
    if target.is_empty() {
        return Err("targetContent must be non-empty".to_string());
    }
    let count = content.matches(target).count();
    if count == 0 {
        return Err("target content not found".to_string());
    }
    if count > 1 && !allow_multiple {
        return Err(format!(
            "target content occurs {count} times; narrow it or set allowMultiple"
        ));
    }
    Ok(if allow_multiple {
        content.replace(target, replacement)
    } else {
        content.replacen(target, replacement, 1)
    })
}

fn apply_edit_to_content(content: &str, edit: &TextEdit) -> Result<String, String> {
    if let (Some(start), Some(end)) = (edit.start_line, edit.end_line) {
        let mut lines: Vec<String> = content.split('\n').map(|s| s.to_string()).collect();
        let total = lines.len() as i64;
        if start < 1 || end < start || end > total {
            return Err(format!(
                "line range {start}-{end} out of bounds (file has {total} lines)"
            ));
        }
        let replacement_lines: Vec<String> =
            edit.replacement.split('\n').map(|s| s.to_string()).collect();
        lines.splice((start - 1) as usize..end as usize, replacement_lines);
        return Ok(lines.join("\n"));
    }
    apply_text_replacement(content, &edit.target, &edit.replacement, edit.allow_multiple)
}

fn edit_item_from_value(v: &Value, fallback_path: &str) -> TextEdit {
    let get = |key: &str| {
        v.get(key)
            .and_then(|x| x.as_str())
            .unwrap_or("")
            .to_string()
    };
    let mut file_path = get("filePath");
    if file_path.is_empty() {
        file_path = get("path");
    }
    if file_path.is_empty() {
        file_path = fallback_path.to_string();
    }
    TextEdit {
        file_path,
        target: get("targetContent"),
        replacement: get("replacementContent"),
        start_line: v.get("startLine").and_then(|x| x.as_i64()),
        end_line: v.get("endLine").and_then(|x| x.as_i64()),
        allow_multiple: v
            .get("allowMultiple")
            .and_then(|x| x.as_bool())
            .unwrap_or(false),
    }
}

fn apply_edits_grouped(
    req: &TurnRequest,
    tc: &ToolCallAccum,
    args: &Value,
    description: &str,
    groups: Vec<(String, Vec<TextEdit>)>,
) -> (String, bool) {
    let resolved_paths: Vec<String> = groups
        .iter()
        .map(|(p, _)| resolve_against_workspace(&req.workspace, p))
        .collect();
    if !sub_scope_allows(req, &resolved_paths) {
        return scope_denied();
    }
    if file_policy(req, &resolved_paths, true) == Policy::Prompt
        && !ask_permission(
            req,
            tc,
            args,
            description,
            resolved_paths.iter().any(|p| is_protected_config_path(p)),
        )
    {
        return ("Permission denied by user".to_string(), true);
    }
    let mut lines: Vec<String> = Vec::new();
    let mut any_error = false;
    for (display, edits) in &groups {
        let resolved = resolve_against_workspace(&req.workspace, display);
        if let Err(msg) = acquire_write_lock(req, display) {
            any_error = true;
            lines.push(msg);
            continue;
        }
        let content = match std::fs::read_to_string(&resolved) {
            Ok(c) => c,
            Err(e) => {
                any_error = true;
                lines.push(format!("Error editing {display}: {e}"));
                release_write_lock(req, display);
                continue;
            }
        };
        let mut current = content;
        let mut failed: Option<String> = None;
        for edit in edits {
            match apply_edit_to_content(&current, edit) {
                Ok(next) => current = next,
                Err(e) => {
                    failed = Some(e);
                    break;
                }
            }
        }
        match failed {
            Some(e) => {
                any_error = true;
                lines.push(format!("Error editing {display}: {e}"));
            }
            None => match std::fs::write(&resolved, &current) {
                Ok(()) => lines.push(format!("Edited {display}")),
                Err(e) => {
                    any_error = true;
                    lines.push(format!("Error editing {display}: {e}"));
                }
            },
        }
        release_write_lock(req, display);
    }
    (lines.join("\n"), any_error)
}

fn trim_one_newline(s: &str) -> &str {
    let s = s.strip_prefix("\r\n").unwrap_or(s);
    let s = if s.starts_with('\n') { &s[1..] } else { s };
    let s = s.strip_suffix("\r\n").unwrap_or(s);
    s.strip_suffix('\n').unwrap_or(s)
}

fn apply_search_replace_blocks(content: &str, patch: &str) -> Result<String, String> {
    let mut result = content.to_string();
    let mut rest = patch;
    let mut applied = 0usize;
    loop {
        let Some(start) = rest.find("<<<<<<< SEARCH") else {
            break;
        };
        let after = &rest[start + "<<<<<<< SEARCH".len()..];
        let Some(mid) = after.find("=======") else {
            return Err("malformed search-replace block: missing =======".to_string());
        };
        let search = trim_one_newline(&after[..mid]);
        let after2 = &after[mid + "=======".len()..];
        let Some(end) = after2.find(">>>>>>> REPLACE") else {
            return Err("malformed search-replace block: missing >>>>>>> REPLACE".to_string());
        };
        let replace = trim_one_newline(&after2[..end]);
        result = apply_text_replacement(&result, search, replace, false)?;
        applied += 1;
        rest = &after2[end + ">>>>>>> REPLACE".len()..];
    }
    if applied == 0 {
        return Err("no search-replace blocks found".to_string());
    }
    Ok(result)
}

fn apply_unified_diff(content: &str, patch: &str) -> Result<String, String> {
    struct Hunk {
        old_start: i64,
        lines: Vec<(char, String)>,
    }
    let mut hunks: Vec<Hunk> = Vec::new();
    for line in patch.lines() {
        if let Some(rest) = line.strip_prefix("@@") {
            let old_start = rest
                .split('-')
                .nth(1)
                .and_then(|s| s.split(|c: char| c == ',' || c == ' ').next())
                .and_then(|s| s.parse::<i64>().ok())
                .unwrap_or(0);
            hunks.push(Hunk {
                old_start,
                lines: Vec::new(),
            });
            continue;
        }
        if let Some(hunk) = hunks.last_mut() {
            let mut chars = line.chars();
            if let Some(kind) = chars.next() {
                let text = chars.collect::<String>();
                hunk.lines.push((kind, text));
            }
        }
    }
    if hunks.is_empty() {
        return Err("no hunks found in patch".to_string());
    }
    let trailing_nl = content.ends_with('\n') || content.is_empty();
    let mut result: Vec<String> = content.lines().map(|s| s.to_string()).collect();
    let mut delta: i64 = 0;
    for hunk in &hunks {
        let expected_old: Vec<String> = hunk
            .lines
            .iter()
            .filter(|(k, _)| *k == ' ' || *k == '-')
            .map(|(_, t)| t.clone())
            .collect();
        let expected_new: Vec<String> = hunk
            .lines
            .iter()
            .filter(|(k, _)| *k == ' ' || *k == '+')
            .map(|(_, t)| t.clone())
            .collect();
        let matches_at = |start: usize, lines: &Vec<String>| -> bool {
            start + expected_old.len() <= lines.len()
                && lines[start..start + expected_old.len()] == expected_old[..]
        };
        let mut pos = if hunk.old_start <= 0 {
            0usize
        } else {
            (hunk.old_start - 1 + delta).max(0) as usize
        };
        if !matches_at(pos, &result) {
            let mut found = None;
            let mut i = pos;
            while i + expected_old.len() <= result.len() {
                if matches_at(i, &result) {
                    found = Some(i);
                    break;
                }
                i += 1;
            }
            match found {
                Some(i) => pos = i,
                None => {
                    return Err(format!(
                        "hunk context not found near line {}",
                        hunk.old_start
                    ))
                }
            }
        }
        let old_len = expected_old.len();
        let new_len = expected_new.len();
        result.splice(pos..pos + old_len, expected_new.iter().cloned());
        delta += new_len as i64 - old_len as i64;
    }
    let mut out = result.join("\n");
    if trailing_nl && !out.is_empty() {
        out.push('\n');
    }
    Ok(out)
}

fn execute_apply_patch(
    req: &TurnRequest,
    tc: &ToolCallAccum,
    args: &Value,
    description: &str,
) -> (String, bool) {
    let mut patches: Vec<(String, String)> = Vec::new();
    if let Some(items) = args.get("patches").and_then(|v| v.as_array()) {
        for item in items {
            let fp = item
                .get("filePath")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let pc = item
                .get("patchContent")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            patches.push((fp, pc));
        }
    }
    if patches.is_empty() {
        let fp = args
            .get("filePath")
            .or_else(|| args.get("path"))
            .or_else(|| args.get("file"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let pc = args
            .get("patchContent")
            .or_else(|| args.get("patch"))
            .or_else(|| args.get("content"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        if !fp.trim().is_empty() && !pc.is_empty() {
            patches.push((fp, pc));
        }
    }
    if patches.is_empty() {
        return (
            "Error: Single-file patch invocation is disabled in both single and multi modes. Always pass patches as an array, including for one file: { patches: [{ filePath, patchContent }] }."
                .to_string(),
            true,
        );
    }
    if patches.len() > 50 {
        return (
            "Error: apply_patch accepts at most 50 patches per batch.".to_string(),
            true,
        );
    }
    let mut seen: Vec<String> = Vec::new();
    for (fp, pc) in &patches {
        if fp.trim().is_empty() || pc.is_empty() {
            return (
                "Error: Every patches[] item must include filePath and string patchContent."
                    .to_string(),
                true,
            );
        }
        let resolved = resolve_against_workspace(&req.workspace, fp);
        let key = resolved.to_lowercase();
        if seen.contains(&key) {
            return (
                format!(
                    "Error: Duplicate file in patches[]: {fp}. Each file may appear once per batch."
                ),
                true,
            );
        }
        seen.push(key);
    }
    let resolved_paths: Vec<String> = patches
        .iter()
        .map(|(fp, _)| resolve_against_workspace(&req.workspace, fp))
        .collect();
    if !sub_scope_allows(req, &resolved_paths) {
        return scope_denied();
    }
    if file_policy(req, &resolved_paths, true) == Policy::Prompt
        && !ask_permission(
            req,
            tc,
            args,
            description,
            resolved_paths.iter().any(|p| is_protected_config_path(p)),
        )
    {
        return ("Permission denied by user".to_string(), true);
    }
    let mut lines: Vec<String> = Vec::new();
    let mut any_error = false;
    for ((fp, patch_content), resolved) in patches.iter().zip(resolved_paths.iter()) {
        if let Err(msg) = acquire_write_lock(req, fp) {
            any_error = true;
            lines.push(msg);
            continue;
        }
        let is_creation = patch_content.contains("--- /dev/null");
        let is_deletion = patch_content.contains("+++ /dev/null");
        let content = if is_creation {
            String::new()
        } else {
            match std::fs::read_to_string(resolved) {
                Ok(c) => c,
                Err(e) => {
                    any_error = true;
                    lines.push(format!("Error patching {fp}: {e}"));
                    release_write_lock(req, fp);
                    continue;
                }
            }
        };
        let applied = if patch_content.contains("<<<<<<< SEARCH") {
            apply_search_replace_blocks(&content, patch_content)
        } else {
            apply_unified_diff(&content, patch_content)
        };
        match applied {
            Ok(new_content) => {
                if is_deletion {
                    let _ = std::fs::remove_file(resolved);
                    lines.push(format!("Patched {fp} (deleted)"));
                } else {
                    if let Some(parent) = Path::new(resolved).parent() {
                        let _ = std::fs::create_dir_all(parent);
                    }
                    match std::fs::write(resolved, &new_content) {
                        Ok(()) => lines.push(format!("Patched {fp}")),
                        Err(e) => {
                            any_error = true;
                            lines.push(format!("Error patching {fp}: {e}"));
                        }
                    }
                }
            }
            Err(e) => {
                any_error = true;
                lines.push(format!("Error patching {fp}: {e}"));
            }
        }
        release_write_lock(req, fp);
    }
    (lines.join("\n"), any_error)
}

fn collect_read_paths(args: &Value) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    if let Some(items) = args.get("filePaths").and_then(|v| v.as_array()) {
        for item in items {
            if let Some(s) = item.as_str() {
                out.push(s.to_string());
            }
        }
    }
    if out.is_empty() {
        for key in ["path", "filePath"] {
            if let Some(s) = args.get(key).and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
                out.push(s.to_string());
            }
        }
    }
    out
}

fn collect_writes(args: &Value) -> Vec<(String, String)> {
    let mut out: Vec<(String, String)> = Vec::new();
    if let Some(items) = args.get("files").and_then(|v| v.as_array()) {
        for item in items {
            let path = item
                .get("path")
                .or_else(|| item.get("filePath"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let content = item
                .get("content")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            out.push((path, content));
        }
    }
    if out.is_empty() {
        let path = args
            .get("path")
            .or_else(|| args.get("filePath"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let content = args
            .get("content")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        if !path.is_empty() {
            out.push((path, content));
        }
    }
    out
}

fn ask_permission(
    req: &TurnRequest,
    tc: &ToolCallAccum,
    args: &Value,
    description: &str,
    force_prompt: bool,
) -> bool {
    if !force_prompt && session_granted(&req.session_id) {
        return true;
    }
    let call = serde_json::json!({"id": tc.id, "name": tc.name, "args": args});
    let decision = request_permission(&req.session_id, &req.workspace, &call, description);
    if decision == "session" {
        grant_session(&req.session_id);
        true
    } else {
        decision == "true"
    }
}

fn glob_segment_match(pattern: &str, text: &str) -> bool {
    // Wildcard match within one path segment: * = any run, ? = single char.
    let p: Vec<char> = pattern.chars().collect();
    let t: Vec<char> = text.chars().collect();
    fn inner(p: &[char], t: &[char]) -> bool {
        if p.is_empty() {
            return t.is_empty();
        }
        match p[0] {
            '*' => {
                for skip in 0..=t.len() {
                    if inner(&p[1..], &t[skip..]) {
                        return true;
                    }
                }
                false
            }
            '?' => !t.is_empty() && inner(&p[1..], &t[1..]),
            c => !t.is_empty() && t[0] == c && inner(&p[1..], &t[1..]),
        }
    }
    inner(&p, &t)
}

fn glob_match(pattern: &str, path: &str) -> bool {
    let pat_segs: Vec<&str> = pattern.split('/').collect();
    let path_segs: Vec<&str> = path.split('/').collect();
    fn inner(pat: &[&str], path: &[&str]) -> bool {
        if pat.is_empty() {
            return path.is_empty();
        }
        if pat[0] == "**" {
            for skip in 0..=path.len() {
                if inner(&pat[1..], &path[skip..]) {
                    return true;
                }
            }
            return false;
        }
        if path.is_empty() {
            return false;
        }
        glob_segment_match(pat[0], path[0]) && inner(&pat[1..], &path[1..])
    }
    inner(&pat_segs, &path_segs)
}

fn glob_workspace(root: &str, pattern: &str) -> String {
    fn walk(dir: &str, root: &str, pattern: &str, out: &mut Vec<String>) {
        if out.len() >= 500 {
            return;
        }
        let Ok(entries) = std::fs::read_dir(dir) else {
            return;
        };
        let mut paths: Vec<PathBuf> = entries.filter_map(|e| e.ok().map(|e| e.path())).collect();
        paths.sort();
        for p in paths {
            let name = p.file_name().unwrap_or_default().to_string_lossy().into_owned();
            if p.is_dir() {
                if matches!(name.as_str(), ".git" | "node_modules" | "target") {
                    continue;
                }
                walk(&p.to_string_lossy(), root, pattern, out);
            } else if p.is_file() {
                let full = p.to_string_lossy().replace('\\', "/");
                let rel = full
                    .strip_prefix(&format!("{}/", root.trim_end_matches('/')))
                    .unwrap_or(&full)
                    .to_string();
                if glob_match(pattern, &rel) {
                    out.push(rel);
                }
            }
            if out.len() >= 500 {
                return;
            }
        }
    }
    let mut out: Vec<String> = Vec::new();
    walk(root, root, pattern, &mut out);
    if out.is_empty() {
        "No files matched.".to_string()
    } else {
        out.join("\n")
    }
}

fn tool_catalog_text(query: &str) -> String {
    let needle = query.to_lowercase();
    let schemas = tool_schemas();
    let mut lines: Vec<String> = Vec::new();
    if let Some(items) = schemas.as_array() {
        for item in items {
            let name = item
                .pointer("/function/name")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let desc = item
                .pointer("/function/description")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            if needle.is_empty()
                || name.to_lowercase().contains(&needle)
                || desc.to_lowercase().contains(&needle)
            {
                lines.push(format!("- {name}: {desc}"));
            }
        }
    }
    if lines.is_empty() {
        "No tools matched.".to_string()
    } else {
        lines.join("\n")
    }
}

fn describe_tools_text(names: &[String]) -> String {
    let schemas = tool_schemas();
    let mut out: Vec<Value> = Vec::new();
    for name in names {
        let found = schemas
            .as_array()
            .and_then(|items| {
                items.iter().find(|item| {
                    item.pointer("/function/name")
                        .and_then(|v| v.as_str())
                        .map(|n| n == name.as_str())
                        .unwrap_or(false)
                })
            })
            .cloned();
        match found {
            Some(schema) => out.push(schema),
            None => out.push(serde_json::json!({"name": name, "error": "unknown tool"})),
        }
    }
    Value::Array(out).to_string()
}

fn normalize_sub_role(raw: &str) -> String {
    let lower = raw.to_lowercase();
    match lower.as_str() {
        "researcher" | "reviewer" | "software-tester" | "security-engineer" | "chrome-agent"
        | "docs-writer" | "data-analyst" | "coder" => return lower,
        "general" | "full" => return "coder".to_string(),
        _ => {}
    }
    if lower.contains("research") || lower.contains("architect") {
        "researcher".to_string()
    } else if lower.contains("review") {
        "reviewer".to_string()
    } else if lower.contains("test") {
        "software-tester".to_string()
    } else if lower.contains("security") {
        "security-engineer".to_string()
    } else if lower.contains("chrome") || lower.contains("browser") {
        "chrome-agent".to_string()
    } else if lower.contains("doc") || lower.contains("writ") {
        "docs-writer".to_string()
    } else if lower.contains("data") || lower.contains("analy") {
        "data-analyst".to_string()
    } else {
        "coder".to_string()
    }
}

fn resolve_sub_role(
    type_name: &str,
    toolset_arg: &str,
    base_type: &str,
    enable_write: bool,
) -> String {
    if !toolset_arg.is_empty() {
        return normalize_sub_role(toolset_arg);
    }
    if !base_type.is_empty() {
        return normalize_sub_role(base_type);
    }
    let _ = enable_write;
    normalize_sub_role(type_name)
}

fn role_allowed_tools(role: &str) -> Vec<String> {
    let read_only = [
        "read_file",
        "ripgrep_search",
        "glob",
        "list_directory",
        "list_tools",
        "describe_tool",
        "ask_question",
    ];
    match role {
        "researcher" | "reviewer" | "security-engineer" | "data-analyst" | "chrome-agent" => [
            "read_file",
            "ripgrep_search",
            "glob",
            "list_directory",
            "list_tools",
            "describe_tool",
            "ask_question",
            "inspect_session",
            "search_history",
            "fetch_url",
            "inspect_background_log",
            "list_mcp_tools",
            "read_shared_memory",
            "get_lock_stats",
            "generate_lock_report",
            "team_goal",
            "team_task",
            "team_status",
            "team_message",
            "team_inbox",
            "team_leave",
            "rmemory_status",
            "rmemory_search",
            "rmemory_inspect",
            "rmemory_conversation_search",
            "rmemory_suggest",
            "rmemory_stats",
            "rmemory_doctor",
            "rmemory_read_cos",
            "browser_runtime_status",
            "read_document",
            "pdf_inspect",
            "pdf_extract",
            "pdf_verify",
            "media_inspect",
            "media_capabilities",
            "media_plan",
        ]
        .iter()
        .map(|s| s.to_string())
        .collect(),
        _ => [
            "run_command",
            "read_file",
            "write_file",
            "replace_file_content",
            "multi_replace_file_content",
            "apply_patch",
            "ripgrep_search",
            "glob",
            "list_directory",
            "git_action",
            "list_tools",
            "describe_tool",
            "ask_question",
            "inspect_session",
            "search_history",
            "fetch_url",
            "run_background_process",
            "inspect_background_log",
            "kill_process",
            "list_mcp_tools",
            "call_mcp_tool",
            "present_plan",
            "save_shared_memory",
            "read_shared_memory",
            "unlock_file",
            "get_lock_stats",
            "resolve_lock_conflict",
            "generate_lock_report",
            "team_create",
            "team_goal",
            "team_task",
            "team_status",
            "team_message",
            "team_inbox",
            "team_leave",
            "team_close",
            "team_pause",
            "team_resume",
            "team_start",
            "rmemory_status",
            "rmemory_retry",
            "rmemory_search",
            "rmemory_inspect",
            "rmemory_export",
            "rmemory_delete",
            "rmemory_save",
            "rmemory_conversation_add",
            "rmemory_conversation_search",
            "rmemory_revise",
            "rmemory_review",
            "rmemory_retention_review",
            "rmemory_suggest",
            "rmemory_stats",
            "rmemory_doctor",
            "rmemory_read_cos",
            "browser_runtime_status",
            "control_chrome_cdp",
            "read_document",
            "office_cli",
            "pdf_inspect",
            "pdf_extract",
            "pdf_verify",
            "pdf_edit",
            "pdf_split",
            "media_inspect",
            "media_capabilities",
            "media_plan",
            "media_transform",
            "media_convert",
            "media_batch",
        ]
        .iter()
        .map(|s| s.to_string())
        .collect(),
    }
}

fn tool_schemas_filtered(req: &TurnRequest) -> Value {
    let all = tool_schemas();
    let team_enabled = team_coordination_enabled();
    let gate_team = |items: Vec<Value>| -> Vec<Value> {
        if team_enabled {
            items
        } else {
            items
                .into_iter()
                .filter(|item| {
                    let name = item
                        .pointer("/function/name")
                        .and_then(|v| v.as_str())
                        .unwrap_or("");
                    !name.starts_with("team_")
                })
                .collect()
        }
    };
    let Some(sub) = &req.subagent else {
        return match all.as_array() {
            Some(items) => Value::Array(gate_team(items.clone())),
            None => all,
        };
    };
    match all.as_array() {
        Some(items) => Value::Array(gate_team(
            items
                .iter()
                .filter(|item| {
                    let name = item
                        .pointer("/function/name")
                        .and_then(|v| v.as_str())
                        .unwrap_or("");
                    sub.allowed_tools.iter().any(|t| t == name)
                })
                .cloned()
                .collect(),
        )),
        None => all,
    }
}

fn sub_scope_allows(req: &TurnRequest, resolved_paths: &[String]) -> bool {
    let Some(sub) = &req.subagent else {
        return true;
    };
    if sub.file_scope.is_empty() {
        return true;
    }
    let ws_norm = normalize_cmp_path(&req.workspace);
    resolved_paths.iter().all(|p| {
        let normalized = normalize_cmp_path(p);
        let rel = normalized
            .strip_prefix(&format!("{ws_norm}/"))
            .unwrap_or(&normalized)
            .to_string();
        sub.file_scope.iter().any(|pat| {
            let patn = pat.replace('\\', "/");
            if patn.contains('*') {
                glob_match(&patn.to_lowercase(), &rel) || glob_match(&patn.to_lowercase(), &normalized)
            } else {
                let full = normalize_cmp_path(&resolve_against_workspace(&req.workspace, &patn));
                normalized == full || normalized.starts_with(&format!("{full}/"))
            }
        })
    })
}

fn scope_denied() -> (String, bool) {
    (
        "Error: Access denied by delegated fileScope. Operation touches files outside allowed scope."
            .to_string(),
        true,
    )
}

fn broadcast_subagents_for(parent_session: &str, workspace: &str) {
    let list: Vec<Value> = {
        let guard = state().lock().unwrap();
        guard
            .sub_records
            .iter()
            .filter(|r| r.parent_session == parent_session)
            .map(|r| {
                serde_json::json!({
                    "id": r.id,
                    "name": r.type_name,
                    "role": r.role,
                    "status": r.status,
                })
            })
            .collect()
    };
    broadcast_event_json(
        &serde_json::json!({
            "type": "subagents_update",
            "subagents": list,
            "sessionId": parent_session,
            "workspace": workspace,
        })
        .to_string(),
    );
}

fn finish_sub_record(parent_session: &str, workspace: &str, id: &str, status: &str, result: Option<String>) {
    {
        let mut guard = state().lock().unwrap();
        if let Some(rec) = guard
            .sub_records
            .iter_mut()
            .find(|r| r.id == id && r.parent_session == parent_session)
        {
            rec.status = status.to_string();
            rec.result = result;
        }
    }
    broadcast_subagents_for(parent_session, workspace);
}

fn execute_define_subagent(args: &Value) -> (String, bool) {
    let get = |key: &str| {
        args.get(key)
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string()
    };
    let name = get("name");
    let description = get("description");
    let system_prompt = get("systemPrompt");
    if name.is_empty() || description.is_empty() || system_prompt.is_empty() {
        return (
            "Error: define_subagent requires name, description, and systemPrompt".to_string(),
            true,
        );
    }
    let role = resolve_sub_role(
        &name,
        &get("toolset"),
        &get("baseType"),
        args.get("enableWriteTools").and_then(|v| v.as_bool()).unwrap_or(false),
    );
    let def = SubTypeDef {
        name: name.clone(),
        description,
        system_prompt,
        role,
    };
    let mut guard = state().lock().unwrap();
    if let Some(existing) = guard.sub_types.iter_mut().find(|d| d.name == name) {
        *existing = def;
    } else {
        guard.sub_types.push(def);
    }
    (format!("Subagent type \"{name}\" defined successfully."), false)
}

fn execute_invoke_subagent(
    req: &TurnRequest,
    args: &Value,
) -> (String, bool) {
    let get = |key: &str| {
        args.get(key)
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string()
    };
    let mut type_name = get("typeName");
    if type_name.is_empty() {
        type_name = get("name");
    }
    let prompt = get("prompt");
    if type_name.is_empty() || prompt.trim().is_empty() {
        return (
            "Error: invoke_subagent requires typeName and prompt".to_string(),
            true,
        );
    }
    let def: SubTypeDef = {
        let guard = state().lock().unwrap();
        match guard.sub_types.iter().find(|d| d.name == type_name).cloned() {
            Some(d) => d,
            None => {
                let known = [
                    "researcher",
                    "reviewer",
                    "software-tester",
                    "security-engineer",
                    "chrome-agent",
                    "docs-writer",
                    "data-analyst",
                    "coder",
                    "general",
                    "full",
                ];
                if known.contains(&type_name.as_str()) {
                    SubTypeDef {
                        name: type_name.clone(),
                        description: String::new(),
                        system_prompt: String::new(),
                        role: normalize_sub_role(&type_name),
                    }
                } else {
                    return (
                        format!(
                            "Unknown subagent type '{type_name}'. Define it first with define_subagent."
                        ),
                        true,
                    );
                }
            }
        }
    };
    let role = def.role.clone();
    let allowed = role_allowed_tools(&role);
    let file_scope: Vec<String> = args
        .get("fileScope")
        .and_then(|v| v.as_array())
        .map(|items| {
            items
                .iter()
                .filter_map(|v| v.as_str().map(|s| s.to_string()))
                .collect()
        })
        .unwrap_or_default();
    let running = {
        let guard = state().lock().unwrap();
        guard
            .sub_records
            .iter()
            .filter(|r| r.parent_session == req.session_id && r.status == "running")
            .count()
    };
    if running >= 4 {
        return ("Error: too many concurrent subagents (max 4)".to_string(), true);
    }
    let sub_id = format!("sub_{}", rand_hex(12));
    {
        let mut guard = state().lock().unwrap();
        guard.sub_records.push(SubRecord {
            id: sub_id.clone(),
            parent_session: req.session_id.clone(),
            type_name: type_name.clone(),
            role: role.clone(),
            status: "running".to_string(),
            result: None,
            inbox: Vec::new(),
            file_scope: file_scope.clone(),
        });
    }
    broadcast_subagents_for(&req.session_id, &req.workspace);

    let mut nested_system = req.system_prompt.clone();
    nested_system.push_str(&format!("\n\n# SUBAGENT ROLE: {role} ({type_name})"));
    if !def.system_prompt.is_empty() {
        nested_system.push_str(&format!("\n\n{}", def.system_prompt));
    }
    if args.get("inheritContext").and_then(|v| v.as_bool()).unwrap_or(false) {
        nested_system.push_str(&format!(
            "\n\nPARENT CONTEXT SNAPSHOT:\nParent workspace: {}\nParent session: {}",
            req.workspace, req.session_id
        ));
    }
    if let Some(ctx) = args.get("context").and_then(|v| v.as_str()).filter(|s| !s.trim().is_empty()) {
        nested_system.push_str(&format!("\n\n## Context\n{ctx}"));
    }
    if let Some(items) = args.get("acceptance").and_then(|v| v.as_array()) {
        if !items.is_empty() {
            nested_system.push_str("\n\n## Acceptance");
            for item in items {
                if let Some(s) = item.as_str() {
                    nested_system.push_str(&format!("\n- {s}"));
                }
            }
        }
    }
    if !file_scope.is_empty() {
        nested_system.push_str(&format!(
            "\n\nFILE SCOPE: You may only touch these paths: {}",
            file_scope.join(", ")
        ));
    }

    let parent_team = session_team_binding(&req.session_id);
    if let Some(tid) = &parent_team {
        if let Ok(conn) = open_team_db() {
            if let Some(state) = team_get_swept(&conn, tid, now_ms_i64()) {
                nested_system.push_str("\n\n");
                nested_system.push_str(&team_build_snapshot(&state, Some(&sub_id), None));
            }
        }
    }
    let nested_req = TurnRequest {
        session_id: req.session_id.clone(),
        workspace: req.workspace.clone(),
        client_mode: req.client_mode.clone(),
        provider_base_url: req.provider_base_url.clone(),
        provider_api_key: req.provider_api_key.clone(),
        provider_model: req.provider_model.clone(),
        provider_type: req.provider_type.clone(),
        provider_error: req.provider_error.clone(),
        system_prompt: nested_system,
        model_limit: req.model_limit,
        working_limit: req.working_limit,
        subagent: Some(SubContext {
            name: type_name.clone(),
            role: role.clone(),
            allowed_tools: allowed,
            file_scope,
            instance_id: sub_id.clone(),
            team_id: parent_team.clone(),
        }),
    };
    let progress = Arc::new(Mutex::new(String::new()));
    let (tx, rx) = mpsc::channel::<Result<(String, String, String), String>>();
    {
        let progress2 = progress.clone();
        std::thread::spawn(move || {
            let mut on_event = |kind: &str, chunk: &str| {
                if kind == "text" {
                    progress2.lock().unwrap().push_str(chunk);
                }
            };
            let initial = vec![serde_json::json!({"role": "user", "content": prompt})];
            let res = run_provider_turn_inner(&nested_req, initial, false, &mut on_event);
            let _ = tx.send(res);
        });
    }

    let wait = args.get("wait").and_then(|v| v.as_bool()).unwrap_or(false)
        || args.get("mode").and_then(|v| v.as_str()) == Some("inline");
    if !wait {
        let parent_session = req.session_id.clone();
        let parent_ws = req.workspace.clone();
        let rec_id = sub_id.clone();
        std::thread::spawn(move || match rx.recv() {
            Ok(Ok((text, _, _))) => {
                finish_sub_record(&parent_session, &parent_ws, &rec_id, "completed", Some(text))
            }
            Ok(Err(e)) => finish_sub_record(&parent_session, &parent_ws, &rec_id, "failed", Some(e)),
            Err(_) => finish_sub_record(&parent_session, &parent_ws, &rec_id, "failed", None),
        });
        return (format!("Subagent \"{type_name}\" spawned as {sub_id}."), false);
    }
    let timeout_ms: Option<u64> = args
        .get("timeoutMs")
        .and_then(|v| v.as_i64())
        .map(|v| v.clamp(30_000, 86_400_000) as u64);
    let recv_result = match timeout_ms {
        Some(ms) => rx.recv_timeout(std::time::Duration::from_millis(ms)),
        None => rx.recv().map_err(|_| mpsc::RecvTimeoutError::Disconnected),
    };
    match recv_result {
        Ok(Ok((text, _, _))) => {
            finish_sub_record(&req.session_id, &req.workspace, &sub_id, "completed", Some(text.clone()));
            if text.is_empty() {
                ("(subagent produced no output)".to_string(), true)
            } else {
                (text, false)
            }
        }
        Ok(Err(e)) => {
            finish_sub_record(&req.session_id, &req.workspace, &sub_id, "failed", Some(e.clone()));
            (format!("Subagent failed: {e}"), true)
        }
        Err(mpsc::RecvTimeoutError::Timeout) => {
            let partial = progress.lock().unwrap().clone();
            finish_sub_record(
                &req.session_id,
                &req.workspace,
                &sub_id,
                "failed",
                Some(partial.clone()),
            );
            (format!("Subagent timed out. Partial output:\n{partial}"), true)
        }
        Err(mpsc::RecvTimeoutError::Disconnected) => {
            finish_sub_record(&req.session_id, &req.workspace, &sub_id, "failed", None);
            ("Subagent thread disconnected".to_string(), true)
        }
    }
}

fn execute_manage_subagents(req: &TurnRequest, args: &Value) -> (String, bool) {
    let action = args
        .get("action")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let guard = state().lock().unwrap();
    let records: Vec<&SubRecord> = guard
        .sub_records
        .iter()
        .filter(|r| r.parent_session == req.session_id)
        .collect();
    match action.as_str() {
        "list" => {
            if records.is_empty() {
                ("(no subagents)".to_string(), false)
            } else {
                let lines: Vec<String> = records
                    .iter()
                    .map(|r| format!("- {} {} ({}) — {}", r.id, r.type_name, r.role, r.status))
                    .collect();
                (lines.join("\n"), false)
            }
        }
        "report" => {
            if records.is_empty() {
                ("(no subagents)".to_string(), false)
            } else {
                let lines: Vec<String> = records
                    .iter()
                    .map(|r| {
                        let snippet: String = r
                            .result
                            .clone()
                            .unwrap_or_default()
                            .chars()
                            .take(300)
                            .collect();
                        format!("- {} [{}]: {}", r.type_name, r.status, snippet)
                    })
                    .collect();
                (lines.join("\n"), false)
            }
        }
        _ => (format!("Error: unknown manage_subagents action '{action}'"), true),
    }
}

fn execute_send_message(req: &TurnRequest, args: &Value) -> (String, bool) {
    let get = |key: &str| {
        args.get(key)
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string()
    };
    let mut target = get("subagentId");
    if target.is_empty() {
        target = get("name");
    }
    if target.is_empty() {
        target = get("typeName");
    }
    let message = get("message");
    if message.is_empty() {
        return ("Error: send_message requires a message".to_string(), true);
    }
    let mut guard = state().lock().unwrap();
    if let Some(rec) = guard
        .sub_records
        .iter_mut()
        .find(|r| r.parent_session == req.session_id && (r.id == target || r.type_name == target))
    {
        rec.inbox.push(message);
        let name = rec.type_name.clone();
        return (format!("Message queued for {name}."), false);
    }
    (format!("Error: subagent '{target}' not found"), true)
}

fn resolve_redirect(base: &str, location: &str) -> String {
    if location.starts_with("http://") || location.starts_with("https://") {
        return location.to_string();
    }
    let (https, host, port, prefix) = match parse_provider_url(base) {
        Ok(v) => v,
        Err(_) => return location.to_string(),
    };
    let scheme = if https { "https" } else { "http" };
    let authority = if (https && port == 443) || (!https && port == 80) {
        host.clone()
    } else {
        format!("{host}:{port}")
    };
    if let Some(rest) = location.strip_prefix('/') {
        return format!("{scheme}://{authority}/{rest}");
    }
    let dir = match prefix.rfind('/') {
        Some(idx) => &prefix[..=idx],
        None => "/",
    };
    format!("{scheme}://{authority}{dir}{location}")
}

/// Plain HTTP(S) GET with redirect following (max 5). Returns
/// (status, body_text, content_type).
fn http_get_text(url: &str) -> Result<(u32, String, String), String> {
    let mut current = url.to_string();
    for _ in 0..=5 {
        let (https, host, port, prefix) = parse_provider_url(&current)?;
        let path = if prefix.is_empty() {
            "/".to_string()
        } else {
            prefix.clone()
        };
        let host_header = if (https && port == 443) || (!https && port == 80) {
            host.clone()
        } else {
            format!("{host}:{port}")
        };
        let mut io = connect_provider_io(https, &host, port)?;
        let head = format!(
            "GET {path} HTTP/1.1\r\nHost: {host_header}\r\nUser-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36\r\nAccept: */*\r\nConnection: close\r\n\r\n"
        );
        io.write_all(head.as_bytes()).map_err(|e| e.to_string())?;
        io.flush().map_err(|e| e.to_string())?;
        let mut reader = BufReader::with_capacity(8192, io);
        let mut status_line = String::new();
        if reader.read_line(&mut status_line).map_err(|e| e.to_string())? == 0 {
            return Err("Empty response".to_string());
        }
        let status: u32 = status_line
            .split_whitespace()
            .nth(1)
            .and_then(|s| s.parse().ok())
            .unwrap_or(0);
        let mut chunked = false;
        let mut content_length: Option<u64> = None;
        let mut content_type = String::new();
        let mut location = String::new();
        loop {
            let mut line = String::new();
            let n = reader.read_line(&mut line).map_err(|e| e.to_string())?;
            if n == 0 || line == "\r\n" || line == "\n" {
                break;
            }
            if let Some((name, value)) = line.trim_end_matches(['\r', '\n']).split_once(':') {
                let name_l = name.trim().to_ascii_lowercase();
                let value = value.trim().to_string();
                match name_l.as_str() {
                    "transfer-encoding" => {
                        if value.to_ascii_lowercase().contains("chunked") {
                            chunked = true;
                        }
                    }
                    "content-length" => content_length = value.parse().ok(),
                    "content-type" => content_type = value,
                    "location" => location = value,
                    _ => {}
                }
            }
        }
        if matches!(status, 301 | 302 | 303 | 307 | 308) && !location.is_empty() {
            current = resolve_redirect(&current, &location);
            continue;
        }
        let mut body_reader: Box<dyn Read + Send> = if chunked {
            Box::new(ChunkedReaderG::new(reader))
        } else {
            Box::new(reader)
        };
        let cap = content_length.map(|n| n.min(1_000_000)).unwrap_or(1_000_000);
        let mut bytes: Vec<u8> = Vec::new();
        let _ = body_reader.by_ref().take(cap).read_to_end(&mut bytes);
        return Ok((status, String::from_utf8_lossy(&bytes).into_owned(), content_type));
    }
    Err("Too many redirects".to_string())
}

fn html_to_text(html: &str) -> String {
    let lower = html.to_lowercase();
    let mut cleaned = String::with_capacity(html.len());
    let mut rest = html;
    let mut rest_lower = lower.as_str();
    loop {
        let script_at = rest_lower.find("<script");
        let style_at = rest_lower.find("<style");
        let cut = match (script_at, style_at) {
            (Some(a), Some(b)) => Some(a.min(b)),
            (Some(a), None) => Some(a),
            (None, Some(b)) => Some(b),
            (None, None) => None,
        };
        match cut {
            None => {
                cleaned.push_str(rest);
                break;
            }
            Some(idx) => {
                cleaned.push_str(&rest[..idx]);
                let close_tag = if rest_lower[idx..].starts_with("<script") {
                    "</script>"
                } else {
                    "</style>"
                };
                match rest_lower[idx..].find(close_tag) {
                    Some(end) => {
                        let advance = idx + end + close_tag.len();
                        rest = &rest[advance..];
                        rest_lower = &rest_lower[advance..];
                    }
                    None => break,
                }
            }
        }
    }
    let mut no_tags = String::with_capacity(cleaned.len());
    let mut in_tag = false;
    for ch in cleaned.chars() {
        match ch {
            '<' => in_tag = true,
            '>' => in_tag = false,
            _ => {
                if !in_tag {
                    no_tags.push(ch);
                }
            }
        }
    }
    let decoded = no_tags
        .replace("&nbsp;", " ")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&amp;", "&");
    let joined: String = decoded
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    joined.chars().take(256_000).collect()
}

fn execute_fetch_url(args: &Value) -> (String, bool) {
    let url = args
        .get("url")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    if url.trim().is_empty() {
        return ("Error: fetch_url requires a url".to_string(), true);
    }
    match http_get_text(&url) {
        Ok((status, body, content_type)) => {
            if status != 200 {
                return (format!("Failed to fetch URL. Status: {status}"), false);
            }
            if content_type.contains("application/json") {
                match serde_json::from_str::<Value>(&body) {
                    Ok(v) => (serde_json::to_string_pretty(&v).unwrap_or(body), false),
                    Err(_) => (body.chars().take(256_000).collect(), false),
                }
            } else if content_type.contains("html") {
                (html_to_text(&body), false)
            } else {
                (body.chars().take(256_000).collect(), false)
            }
        }
        Err(e) => (format!("Failed to fetch URL: {e}"), true),
    }
}

fn extract_session_token(raw: &str) -> String {
    if let Some(start) = raw.find("sess_") {
        let token: String = raw[start..]
            .chars()
            .take_while(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
            .collect();
        if !token.is_empty() {
            return token;
        }
    }
    raw.trim().to_string()
}

fn execute_inspect_session(args: &Value) -> (String, bool) {
    let raw = args
        .get("session")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    if raw.trim().is_empty() {
        return (
            "Error: The 'session' parameter is required.".to_string(),
            true,
        );
    }
    let session_id = extract_session_token(&raw);
    let include_messages = args
        .get("include_messages")
        .and_then(|v| v.as_bool())
        .unwrap_or(true);
    let limit = args
        .get("message_limit")
        .and_then(|v| v.as_i64())
        .unwrap_or(8)
        .clamp(1, 50);
    let conn = match Connection::open_with_flags(
        &current_config().db_path,
        OpenFlags::SQLITE_OPEN_READ_ONLY,
    ) {
        Ok(c) => c,
        Err(e) => return (format!("Error reading history database: {e}"), true),
    };
    let row = conn.query_row(
        "SELECT display_name, working_directory, message_count, strftime('%Y-%m-%dT%H:%M:%fZ', last_modified/1000.0, 'unixepoch') FROM sessions WHERE id = ?1",
        rusqlite::params![session_id],
        |row| {
            Ok((
                row.get::<_, String>(0).unwrap_or_default(),
                row.get::<_, Option<String>>(1)?.unwrap_or_default(),
                row.get::<_, i64>(2).unwrap_or(0),
                row.get::<_, String>(3).unwrap_or_default(),
            ))
        },
    );
    let (display_name, working_directory, message_count, last_modified_iso) = match row {
        Ok(r) => r,
        Err(_) => return (format!("Session not found: {session_id}"), true),
    };
    let mut lines: Vec<String> = vec![
        format!("Session: {session_id}"),
        format!("Working directory: {working_directory}"),
        format!("Display name: {display_name}"),
        format!("Messages: {message_count} (last modified {last_modified_iso})"),
    ];
    if include_messages {
        lines.push("--- recent messages ---".to_string());
        let mut stmt = match conn.prepare(
            "SELECT role, content FROM messages WHERE session_id = ?1 ORDER BY sequence_order DESC LIMIT ?2",
        ) {
            Ok(s) => s,
            Err(e) => return (format!("Error reading messages: {e}"), true),
        };
        let mut recent: Vec<String> = Vec::new();
        if let Ok(mut rows) = stmt.query(rusqlite::params![session_id, limit]) {
            while let Ok(Some(row)) = rows.next() {
                let role: String = row.get(0).unwrap_or_default();
                let content: String = row.get(1).unwrap_or_default();
                let shown: String = text_of_stored(&content).chars().take(300).collect();
                recent.push(format!("[{role}] {shown}"));
            }
        }
        recent.reverse();
        lines.extend(recent);
    }
    (lines.join("\n"), false)
}

fn history_search_rows(query: &str, limit: usize) -> Vec<(String, String, String, i64, String)> {
    let Ok(conn) = Connection::open_with_flags(
        &current_config().db_path,
        OpenFlags::SQLITE_OPEN_READ_ONLY,
    ) else {
        return Vec::new();
    };
    let clean: String = query
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c.is_whitespace() {
                c
            } else {
                ' '
            }
        })
        .collect();
    let tokens: Vec<&str> = clean.split_whitespace().collect();
    if !tokens.is_empty() {
        let fts_query = tokens
            .iter()
            .map(|t| format!("{t}*"))
            .collect::<Vec<_>>()
            .join(" ");
        if let Ok(mut stmt) = conn.prepare(
            "SELECT f.session_id, f.role, f.content, m.timestamp, s.display_name FROM messages_fts f JOIN messages m ON f.rowid = m.id JOIN sessions s ON f.session_id = s.id WHERE messages_fts MATCH ?1 ORDER BY m.timestamp DESC LIMIT ?2",
        ) {
            if let Ok(rows) = stmt.query(rusqlite::params![fts_query, limit as i64]) {
                let mut out: Vec<(String, String, String, i64, String)> = Vec::new();
                let mut rows = rows;
                while let Ok(Some(row)) = rows.next() {
                    out.push((
                        row.get(0).unwrap_or_default(),
                        row.get(1).unwrap_or_default(),
                        row.get(2).unwrap_or_default(),
                        row.get(3).unwrap_or(0),
                        row.get(4).unwrap_or_default(),
                    ));
                }
                if !out.is_empty() {
                    return out;
                }
            }
        }
    }
    let pattern = format!("%{query}%");
    let mut out: Vec<(String, String, String, i64, String)> = Vec::new();
    if let Ok(mut stmt) = conn.prepare(
        "SELECT m.session_id, m.role, m.content, m.timestamp, s.display_name FROM messages m JOIN sessions s ON m.session_id = s.id WHERE m.content LIKE ?1 ORDER BY m.timestamp DESC LIMIT ?2",
    ) {
        if let Ok(mut rows) = stmt.query(rusqlite::params![pattern, limit as i64]) {
            while let Ok(Some(row)) = rows.next() {
                out.push((
                    row.get(0).unwrap_or_default(),
                    row.get(1).unwrap_or_default(),
                    row.get(2).unwrap_or_default(),
                    row.get(3).unwrap_or(0),
                    row.get(4).unwrap_or_default(),
                ));
            }
        }
    }
    out
}

fn execute_search_history(req: &TurnRequest, args: &Value) -> (String, bool) {
    let query = args
        .get("query")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    if query.is_empty() {
        return ("Error: query parameter is required.".to_string(), true);
    }
    let cross = args
        .get("cross_session")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let rows = history_search_rows(&query, 150);
    let mut lines: Vec<String> = Vec::new();
    for (session_id, role, content, timestamp, _display) in &rows {
        if !cross {
            let wd = session_working_dir_public(session_id);
            if wd.is_empty() || !inside_root(&req.workspace, &wd) {
                continue;
            }
        }
        let shown: String = content.chars().take(150).collect();
        lines.push(format!("- [{role}] {session_id} @{timestamp}: {shown}"));
        if lines.len() >= 20 {
            break;
        }
    }
    if lines.is_empty() {
        ("No results found.".to_string(), false)
    } else {
        (lines.join("\n"), false)
    }
}

fn session_working_dir_public(session_id: &str) -> String {
    let Ok(conn) = Connection::open_with_flags(
        &current_config().db_path,
        OpenFlags::SQLITE_OPEN_READ_ONLY,
    ) else {
        return String::new();
    };
    conn.query_row(
        "SELECT working_directory FROM sessions WHERE id = ?1",
        rusqlite::params![session_id],
        |row| row.get::<_, Option<String>>(0),
    )
    .ok()
    .flatten()
    .unwrap_or_default()
}

fn execute_run_background(
    req: &TurnRequest,
    tc: &ToolCallAccum,
    args: &Value,
    description: &str,
) -> (String, bool) {
    let mut command = args
        .get("command")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    if command.trim().is_empty() {
        command = args
            .get("cmd")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
    }
    if command.trim().is_empty() {
        return (
            "Error: run_background_process requires a command".to_string(),
            true,
        );
    }
    if shell_policy(req, &command) == Policy::Prompt
        && !ask_permission(req, tc, args, description, command_refs_protected(&command))
    {
        return ("Permission denied by user".to_string(), true);
    }
    let cwd_arg = args
        .get("cwd")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let cwd = if cwd_arg.trim().is_empty() {
        req.workspace.clone()
    } else {
        resolve_against_workspace(&req.workspace, &cwd_arg)
    };
    let id = format!("bg_{}", rand_hex(12));
    let logs_dir = Path::new(&current_config().config_dir).join("logs");
    if std::fs::create_dir_all(&logs_dir).is_err() {
        return ("Error: could not create logs directory".to_string(), true);
    }
    let log_path = logs_dir.join(format!("{id}.log"));
    let log_file = match std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&log_path)
    {
        Ok(f) => f,
        Err(e) => return (format!("Error opening log file: {e}"), true),
    };
    let log_file2 = match log_file.try_clone() {
        Ok(f) => f,
        Err(e) => return (format!("Error opening log file: {e}"), true),
    };
    use std::process::{Command, Stdio};
    let mut cmd = if cfg!(windows) {
        let mut c = Command::new("cmd");
        c.arg("/C").arg(&command);
        c
    } else {
        let mut c = Command::new("/bin/sh");
        c.arg("-c").arg(&command);
        c
    };
    cmd.current_dir(&cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::from(log_file))
        .stderr(Stdio::from(log_file2));
    match cmd.spawn() {
        Ok(child) => {
            let pid = child.id();
            let log_display = log_path.to_string_lossy().replace('\\', "/");
            state().lock().unwrap().background.push(BgProc {
                id: id.clone(),
                session_id: req.session_id.clone(),
                pid,
                log_path: log_display.clone(),
                child: Some(child),
            });
            (
                format!("Background process started: {id} (pid {pid})\nLog: {log_display}"),
                false,
            )
        }
        Err(e) => (format!("Failed to start background process: {e}"), true),
    }
}

fn execute_inspect_background_log(req: &TurnRequest, args: &Value) -> (String, bool) {
    let get = |key: &str| {
        args.get(key)
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string()
    };
    let action = {
        let a = get("action");
        if a.is_empty() {
            "tail".to_string()
        } else {
            a
        }
    };
    if action == "list_logs" {
        let guard = state().lock().unwrap();
        let mine: Vec<String> = guard
            .background
            .iter()
            .filter(|b| b.session_id == req.session_id)
            .map(|b| format!("- {} {}", b.id, b.log_path))
            .collect();
        return (
            if mine.is_empty() {
                "(no background processes)".to_string()
            } else {
                mine.join("\n")
            },
            false,
        );
    }
    let log_path = {
        let direct = get("logPath");
        if !direct.is_empty() {
            resolve_against_workspace(&req.workspace, &direct)
        } else {
            let wanted = get("processId");
            let guard = state().lock().unwrap();
            let found = guard
                .background
                .iter()
                .filter(|b| b.session_id == req.session_id)
                .find(|b| {
                    wanted.is_empty() || b.id == wanted || b.pid.to_string() == wanted
                })
                .or_else(|| guard.background.iter().rev().find(|b| b.session_id == req.session_id));
            match found {
                Some(b) => b.log_path.clone(),
                None => {
                    return (
                        "Error: no background process found (specify processId or logPath)"
                            .to_string(),
                        true,
                    )
                }
            }
        }
    };
    let text = match std::fs::read(&log_path) {
        Ok(bytes) => String::from_utf8_lossy(&bytes).into_owned(),
        Err(e) => return (format!("Error reading log: {e}"), true),
    };
    let lines: Vec<&str> = text.lines().collect();
    let limit = args
        .get("limit")
        .and_then(|v| v.as_i64())
        .unwrap_or(50)
        .clamp(1, 500) as usize;
    let selected: Vec<String> = match action.as_str() {
        "head" => lines.iter().take(limit).map(|s| s.to_string()).collect(),
        "read" | "slice" => {
            let offset = args
                .get("offset")
                .and_then(|v| v.as_i64())
                .unwrap_or(1)
                .max(1) as usize;
            lines
                .iter()
                .skip(offset - 1)
                .take(limit)
                .map(|s| s.to_string())
                .collect()
        }
        "grep" | "search" => {
            let query = get("query");
            lines
                .iter()
                .filter(|l| query.is_empty() || l.contains(&query))
                .take(limit)
                .map(|s| s.to_string())
                .collect()
        }
        _ => {
            // tail (default)
            let start = lines.len().saturating_sub(limit);
            lines.iter().skip(start).map(|s| s.to_string()).collect()
        }
    };
    if selected.is_empty() {
        ("(log is empty)".to_string(), false)
    } else {
        (selected.join("\n"), false)
    }
}

fn execute_kill_process(req: &TurnRequest, args: &Value) -> (String, bool) {
    let pid_value = args.get("pid").cloned().unwrap_or(Value::Null);
    let process_id_arg = args
        .get("processId")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let mut guard = state().lock().unwrap();
    let idx = if pid_value.is_null() && process_id_arg.is_empty() {
        // Convenience fallback (U68): most recent own background process.
        guard
            .background
            .iter()
            .rposition(|b| b.session_id == req.session_id)
    } else {
        let pid_num = pid_value.as_i64().or_else(|| {
            pid_value
                .as_str()
                .and_then(|s| s.trim().parse::<i64>().ok())
        });
        match pid_num {
            Some(pid) if pid > 0 => guard
                .background
                .iter()
                .position(|b| b.pid as i64 == pid && b.session_id == req.session_id),
            _ => {
                if pid_num.is_none() && !pid_value.is_null() {
                    let raw = match &pid_value {
                        Value::String(s) => s.clone(),
                        other => other.to_string(),
                    };
                    return (
                        format!(
                            "Error: Invalid process ID \"{raw}\". Please provide a valid positive integer PID."
                        ),
                        true,
                    );
                }
                guard
                    .background
                    .iter()
                    .position(|b| b.id == process_id_arg && b.session_id == req.session_id)
            }
        }
    };
    let Some(idx) = idx else {
        let raw = if pid_value.is_null() {
            if process_id_arg.is_empty() {
                "0".to_string()
            } else {
                process_id_arg.clone()
            }
        } else {
            pid_value.to_string()
        };
        return (
            format!(
                "Error: process {raw} is not a managed background process; refusing to kill unmanaged PIDs."
            ),
            true,
        );
    };
    let mut proc_rec = guard.background.remove(idx);
    let pid = proc_rec.pid;
    let id = proc_rec.id.clone();
    if let Some(mut child) = proc_rec.child.take() {
        let _ = child.kill();
        let _ = child.wait();
    }
    (format!("Killed background process {id} (pid {pid})."), false)
}

fn load_model_config_json() -> Value {
    let text = std::fs::read_to_string(
        Path::new(&current_config().config_dir).join("model-config.json"),
    )
    .unwrap_or_default();
    serde_json::from_str(&text).unwrap_or(Value::Null)
}

fn mcp_server_config(name: &str) -> Option<Value> {
    let config = load_model_config_json();
    config
        .get("mcpServers")
        .and_then(|s| s.get(name))
        .cloned()
}

fn configured_mcp_names() -> Vec<String> {
    let config = load_model_config_json();
    match config.get("mcpServers") {
        Some(Value::Object(map)) => map.keys().cloned().collect(),
        _ => Vec::new(),
    }
}

fn mcp_request_locked(session: &mut McpSession, method: &str, params: Value) -> Result<Value, String> {
    session.next_id += 1;
    let id = session.next_id;
    let request = serde_json::json!({
        "jsonrpc": "2.0",
        "id": id,
        "method": method,
        "params": params,
    });
    use std::io::Write as _;
    let line = format!("{}\n", request.to_string());
    session
        .stdin
        .write_all(line.as_bytes())
        .map_err(|e| format!("MCP write failed: {e}"))?;
    session.stdin.flush().map_err(|e| e.to_string())?;
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(30);
    loop {
        let remaining = deadline.saturating_duration_since(std::time::Instant::now());
        if remaining.is_zero() {
            return Err(format!("MCP request timed out: {method}"));
        }
        let line = session
            .rx
            .recv_timeout(remaining)
            .map_err(|_| format!("MCP request timed out: {method}"))?;
        let Ok(value) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        if value.get("id").and_then(|v| v.as_i64()) != Some(id) {
            continue;
        }
        if let Some(error) = value.get("error") {
            let message = error
                .get("message")
                .and_then(|m| m.as_str())
                .unwrap_or("MCP error")
                .to_string();
            return Err(message);
        }
        return Ok(value.get("result").cloned().unwrap_or(Value::Null));
    }
}

fn mcp_ensure_session(
    name: &str,
    cfg: &Value,
    workspace: &str,
) -> Result<Arc<Mutex<McpSession>>, String> {
    {
        let guard = state().lock().unwrap();
        if let Some(existing) = guard
            .mcp_sessions
            .iter()
            .find(|s| s.lock().unwrap().name == name)
        {
            return Ok(existing.clone());
        }
    }
    if cfg.get("disabled").and_then(|v| v.as_bool()).unwrap_or(false) {
        return Err(format!("MCP server '{name}' is disabled"));
    }
    let transport = cfg.get("transport").and_then(|v| v.as_str()).unwrap_or("");
    if transport == "http" || transport == "streamable-http" {
        return Err("HTTP MCP transport is not supported by the slice host yet".to_string());
    }
    let command = cfg
        .get("command")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    if command.trim().is_empty() {
        return Err(format!("MCP server '{name}' has no command configured"));
    }
    let args: Vec<String> = cfg
        .get("args")
        .and_then(|v| v.as_array())
        .map(|items| {
            items
                .iter()
                .filter_map(|v| v.as_str().map(|s| s.to_string()))
                .collect()
        })
        .unwrap_or_default();
    let mut cmd = std::process::Command::new(&command);
    cmd.args(&args)
        .current_dir(workspace)
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null());
    if let Some(env_obj) = cfg.get("env").and_then(|v| v.as_object()) {
        for (key, value) in env_obj {
            if let Some(s) = value.as_str() {
                let expanded = if let Some(stripped) = s.strip_prefix("${") {
                    if let Some(var) = stripped.strip_suffix('}') {
                        std::env::var(var).unwrap_or_default()
                    } else {
                        s.to_string()
                    }
                } else {
                    s.to_string()
                };
                cmd.env(key, expanded);
            }
        }
    }
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Failed to spawn MCP server '{name}': {e}"))?;
    let stdin = child
        .stdin
        .take()
        .ok_or_else(|| "MCP child stdin unavailable".to_string())?;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| "MCP child stdout unavailable".to_string())?;
    let (tx, rx) = mpsc::channel::<String>();
    std::thread::spawn(move || {
        use std::io::BufRead as _;
        let mut reader = BufReader::new(stdout);
        loop {
            let mut line = String::new();
            match reader.read_line(&mut line) {
                Ok(0) | Err(_) => break,
                Ok(_) => {
                    if tx.send(line).is_err() {
                        break;
                    }
                }
            }
        }
    });
    let mut session = McpSession {
        name: name.to_string(),
        child,
        stdin,
        rx,
        next_id: 0,
        tools: Vec::new(),
    };
    let init_params = serde_json::json!({
        "protocolVersion": "2025-03-26",
        "capabilities": {},
        "clientInfo": {"name": "superagent-core-rune", "version": env!("CARGO_PKG_VERSION")},
    });
    mcp_request_locked(&mut session, "initialize", init_params)?;
    // Best-effort initialized notification (no response expected).
    let _ = writeln!(
        session.stdin,
        "{}",
        serde_json::json!({"jsonrpc": "2.0", "method": "notifications/initialized"})
    );
    let _ = session.stdin.flush();
    let tools_result = mcp_request_locked(&mut session, "tools/list", serde_json::json!({}))?;
    session.tools = tools_result
        .get("tools")
        .and_then(|t| t.as_array())
        .cloned()
        .unwrap_or_default();
    let arc = Arc::new(Mutex::new(session));
    state().lock().unwrap().mcp_sessions.push(arc.clone());
    Ok(arc)
}

fn execute_list_mcp_tools(args: &Value) -> (String, bool) {
    let server = args
        .get("server")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    if server.trim().is_empty() {
        return ("Error: list_mcp_tools requires a server name".to_string(), true);
    }
    let Some(cfg) = mcp_server_config(&server) else {
        let names = configured_mcp_names();
        return (
            format!(
                "Error: MCP server '{server}' is not configured. Configured servers: {}",
                names.join(", ")
            ),
            true,
        );
    };
    let workspace = std::env::current_dir()
        .map(|p| p.to_string_lossy().replace('\\', "/"))
        .unwrap_or_default();
    match mcp_ensure_session(&server, &cfg, &workspace) {
        Ok(session_arc) => {
            let tools = session_arc.lock().unwrap().tools.clone();
            if tools.is_empty() {
                return (format!("MCP server '{server}' exposes no tools."), false);
            }
            let lines: Vec<String> = tools
                .iter()
                .map(|t| {
                    let name = t.get("name").and_then(|v| v.as_str()).unwrap_or("?");
                    let desc = t
                        .get("description")
                        .and_then(|v| v.as_str())
                        .unwrap_or("");
                    if desc.is_empty() {
                        format!("- {name}")
                    } else {
                        format!("- {name}: {}", desc.lines().next().unwrap_or(""))
                    }
                })
                .collect();
            (lines.join("\n"), false)
        }
        Err(e) => (format!("Error: {e}"), true),
    }
}

fn execute_call_mcp_tool(req: &TurnRequest, tc: &ToolCallAccum, args: &Value, description: &str) -> (String, bool) {
    let server = args
        .get("server")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let tool = args
        .get("tool")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    if server.trim().is_empty() || tool.trim().is_empty() {
        return (
            "Error: call_mcp_tool requires server and tool".to_string(),
            true,
        );
    }
    let arguments = args
        .get("arguments")
        .cloned()
        .unwrap_or_else(|| serde_json::json!({}));
    let Some(cfg) = mcp_server_config(&server) else {
        let names = configured_mcp_names();
        return (
            format!(
                "Error: MCP server '{server}' is not configured. Configured servers: {}",
                names.join(", ")
            ),
            true,
        );
    };
    if !session_granted(&req.session_id) && yolo_mode() == "off" {
        if !ask_permission(req, tc, args, description, false) {
            return ("Permission denied by user".to_string(), true);
        }
    }
    let session_arc = match mcp_ensure_session(&server, &cfg, &req.workspace) {
        Ok(s) => s,
        Err(e) => return (format!("Error: {e}"), true),
    };
    let mut session = session_arc.lock().unwrap();
    let params = serde_json::json!({"name": tool, "arguments": arguments});
    match mcp_request_locked(&mut session, "tools/call", params) {
        Ok(result) => {
            let is_error = result
                .get("isError")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let text = match result.get("content").and_then(|c| c.as_array()) {
                Some(parts) => parts
                    .iter()
                    .filter_map(|p| {
                        if p.get("type").and_then(|v| v.as_str()) == Some("text") {
                            p.get("text").and_then(|v| v.as_str()).map(|s| s.to_string())
                        } else {
                            None
                        }
                    })
                    .collect::<Vec<_>>()
                    .join("\n"),
                None => result.to_string(),
            };
            let text = if text.is_empty() {
                result.to_string()
            } else {
                text
            };
            (text.chars().take(100_000).collect(), is_error)
        }
        Err(e) => (format!("Error: {e}"), true),
    }
}

#[rune::function(keep)]
fn sa_mcp_status(server: &str) -> String {
    let guard = state().lock().unwrap();
    let found = guard
        .mcp_sessions
        .iter()
        .find(|s| s.lock().unwrap().name == server)
        .map(|s| {
            let mut session = s.lock().unwrap();
            let names: Vec<String> = session
                .tools
                .iter()
                .filter_map(|t| t.get("name").and_then(|v| v.as_str()).map(|n| n.to_string()))
                .collect();
            (names, session.child.try_wait().ok().flatten().is_none())
        });
    match found {
        Some((names, alive)) => {
            if alive {
                serde_json::json!({"status": "connected", "tools": names}).to_string()
            } else {
                serde_json::json!({"status": "error", "tools": names, "error": "process exited"}).to_string()
            }
        }
        None => serde_json::json!({"status": "not-connected", "tools": []}).to_string(),
    }
}

fn path_parent_segment(path: &str) -> Option<String> {
    match path.rfind('/') {
        Some(idx) if idx > 0 => Some(path[..idx].to_string()),
        _ => None,
    }
}

fn path_last_segment(path: &str) -> String {
    path.rsplit('/')
        .next()
        .unwrap_or("")
        .to_string()
}

/// Port of getNormalizedProjectPath (helpers.ts): resolve git worktree paths
/// back to the main repository root; output is "/" separated.
fn normalized_project_path(cwd: &str) -> String {
    let target = resolve_path(cwd);
    let target = target.trim_end_matches('/').to_string();
    let target = if target.is_empty() { "/".to_string() } else { target };
    let mut current = target.clone();
    loop {
        let git_path = format!("{current}/.git");
        match std::fs::metadata(&git_path) {
            Ok(meta) if meta.is_dir() => {
                let segs: Vec<&str> = current.split('/').collect();
                if segs.len() >= 2 && segs[segs.len() - 2] == ".worktrees" {
                    return segs[..segs.len() - 2].join("/");
                }
                return current;
            }
            Ok(meta) if meta.is_file() => {
                if let Ok(content) = std::fs::read_to_string(&git_path) {
                    let lower = content.to_lowercase();
                    if let Some(pos) = lower.find("gitdir:") {
                        let raw = content[pos + "gitdir:".len()..]
                            .lines()
                            .next()
                            .unwrap_or("")
                            .trim()
                            .to_string();
                        let joined = if raw.starts_with('/')
                            || (raw.len() > 1 && raw.as_bytes()[1] == b':')
                        {
                            raw
                        } else {
                            format!("{current}/{raw}")
                        };
                        let git_dir = resolve_path(&joined);
                        if let Some(idx) = git_dir.find(".git/worktrees") {
                            let main_git = &git_dir[..idx + 5];
                            return path_parent_segment(main_git)
                                .unwrap_or_else(|| target.clone());
                        }
                    }
                }
                // File without a worktree link: keep walking up (TS semantics).
            }
            _ => {}
        }
        match path_parent_segment(&current) {
            Some(parent) if parent != current => current = parent,
            _ => return target,
        }
    }
}

struct SharedEntry {
    key: String,
    value: String,
    source: String,
    timestamp: i64,
    scope: String,
    project_path: Option<String>,
    team_id: Option<String>,
    iso: String,
}

fn shared_effective_scope(scope: &str) -> String {
    match scope {
        "global" | "team" => scope.to_string(),
        _ => "project".to_string(),
    }
}

fn shared_record_id(scope: &str, scope_key: &str, key: &str) -> String {
    format!("shared:{}:{}:{}", scope, scope_key, key.to_lowercase())
}

fn ensure_memory_conn() -> Result<Connection, String> {
    let conn = open_rw()?;
    conn.execute_batch(MEMORY_SCHEMA)
        .map_err(|e| e.to_string())?;
    Ok(conn)
}

fn insert_shared_row(
    conn: &Connection,
    entry: &SharedEntry,
    scope_key: &str,
    ignore_existing: bool,
    now: i64,
) -> Result<(), String> {
    let scope = shared_effective_scope(&entry.scope);
    let id = shared_record_id(&scope, scope_key, &entry.key);
    let existing: Option<i64> = conn
        .query_row(
            "SELECT seq FROM memory_records WHERE id = ?1",
            rusqlite::params![id],
            |row| row.get::<_, i64>(0),
        )
        .ok();
    if existing.is_some() && ignore_existing {
        return Ok(());
    }
    let seq = match existing {
        Some(s) => s,
        None => conn
            .query_row(
                "SELECT COALESCE(MAX(seq), 0) + 1 FROM memory_records WHERE kind = 'shared'",
                [],
                |row| row.get::<_, i64>(0),
            )
            .unwrap_or(1),
    };
    conn.execute(
        "INSERT INTO memory_records (id, kind, key, content, scope, project_path, team_id, source, entry_timestamp, seq, updated_at) \
         VALUES (?1, 'shared', ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10) \
         ON CONFLICT(id) DO UPDATE SET key = excluded.key, content = excluded.content, scope = excluded.scope, \
           project_path = excluded.project_path, team_id = excluded.team_id, source = excluded.source, \
           entry_timestamp = excluded.entry_timestamp, updated_at = excluded.updated_at",
        rusqlite::params![
            id,
            entry.key,
            entry.value,
            scope,
            if scope == "project" {
                entry.project_path.as_deref()
            } else {
                None
            },
            if scope == "team" {
                entry.team_id.as_deref()
            } else {
                None
            },
            entry.source,
            entry.timestamp,
            seq,
            now,
        ],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

fn prune_shared(conn: &Connection, now: i64) -> Result<(), String> {
    conn.execute(
        "DELETE FROM memory_records WHERE kind = 'shared' AND entry_timestamp < ?1",
        rusqlite::params![now - 604_800_000],
    )
    .map_err(|e| e.to_string())?;
    let count: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM memory_records WHERE kind = 'shared'",
            [],
            |row| row.get::<_, i64>(0),
        )
        .unwrap_or(0);
    if count > 30 {
        conn.execute(
            "DELETE FROM memory_records WHERE id IN (SELECT id FROM memory_records WHERE kind = 'shared' ORDER BY seq ASC LIMIT ?1)",
            rusqlite::params![count - 30],
        )
        .map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// Idempotent legacy import of shared-memory.json (memoryRepo parity for the
/// shared kind; pinned-kind import deferred — no pinned surface in slice).
fn import_legacy_shared(conn: &Connection) {
    let path = Path::new(&current_config().config_dir).join("shared-memory.json");
    if !path.exists() {
        return;
    }
    let Ok(text) = std::fs::read_to_string(&path) else {
        return;
    };
    let Ok(Value::Array(items)) = serde_json::from_str::<Value>(&text) else {
        return;
    };
    let now = now_ms_i64();
    for item in &items {
        let key = item.get("key").and_then(|v| v.as_str()).unwrap_or("");
        if key.is_empty() {
            continue;
        }
        let scope = shared_effective_scope(
            item.get("scope").and_then(|v| v.as_str()).unwrap_or(""),
        );
        let project_path = item
            .get("projectPath")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string());
        let team_id = item
            .get("teamId")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string());
        let scope_key = if scope == "team" {
            team_id.clone().unwrap_or_default()
        } else if scope == "project" {
            project_path
                .as_deref()
                .map(normalized_project_path)
                .unwrap_or_default()
        } else {
            String::new()
        };
        let entry = SharedEntry {
            key: key.to_string(),
            value: item
                .get("value")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string(),
            source: item
                .get("source")
                .and_then(|v| v.as_str())
                .unwrap_or("system")
                .to_string(),
            timestamp: item
                .get("timestamp")
                .and_then(|v| v.as_i64())
                .unwrap_or(0),
            scope,
            project_path,
            team_id,
            iso: String::new(),
        };
        let _ = insert_shared_row(conn, &entry, &scope_key, true, now);
    }
    let migrated = path.with_extension("json.migrated");
    let _ = std::fs::rename(&path, migrated);
}

fn save_shared_entry(entry: &SharedEntry, scope_key: &str) -> Result<(), String> {
    let conn = ensure_memory_conn()?;
    import_legacy_shared(&conn);
    let now = now_ms_i64();
    conn.execute_batch("BEGIN IMMEDIATE;")
        .map_err(|e| e.to_string())?;
    let inner = insert_shared_row(&conn, entry, scope_key, false, now)
        .and_then(|_| prune_shared(&conn, now));
    match inner {
        Ok(()) => {
            conn.execute_batch("COMMIT;")
                .map_err(|e| e.to_string())?;
            Ok(())
        }
        Err(err) => {
            let _ = conn.execute_batch("ROLLBACK;");
            Err(err)
        }
    }
}

fn list_shared_entries() -> Result<Vec<SharedEntry>, String> {
    let conn = ensure_memory_conn()?;
    import_legacy_shared(&conn);
    let mut stmt = conn
        .prepare(
            "SELECT key, content, scope, project_path, team_id, source, entry_timestamp, \
             strftime('%Y-%m-%dT%H:%M:%fZ', entry_timestamp / 1000.0, 'unixepoch') \
             FROM memory_records WHERE kind = 'shared' ORDER BY seq ASC",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |row| {
            Ok(SharedEntry {
                key: row.get::<_, String>(0).unwrap_or_default(),
                value: row.get::<_, String>(1).unwrap_or_default(),
                scope: shared_effective_scope(
                    &row.get::<_, Option<String>>(2)
                        .ok()
                        .flatten()
                        .unwrap_or_default(),
                ),
                project_path: row.get::<_, Option<String>>(3).ok().flatten(),
                team_id: row.get::<_, Option<String>>(4).ok().flatten(),
                source: row
                    .get::<_, Option<String>>(5)
                    .ok()
                    .flatten()
                    .unwrap_or_default(),
                timestamp: row.get::<_, i64>(6).unwrap_or(0),
                iso: row
                    .get::<_, Option<String>>(7)
                    .ok()
                    .flatten()
                    .unwrap_or_default(),
            })
        })
        .map_err(|e| e.to_string())?;
    let mut out: Vec<SharedEntry> = Vec::new();
    for row in rows {
        out.push(row.map_err(|e| e.to_string())?);
    }
    Ok(out)
}

/// Port of isSharedMemoryEntryVisible (sharedMemoryVisibility.ts). The slice
/// has no team binding yet, so team entries are invisible (documented U).
fn shared_visible(
    entry: &SharedEntry,
    filter: &str,
    active_project: &str,
    active_team: Option<&str>,
) -> bool {
    if entry.scope == "global" {
        return filter != "project" && filter != "team";
    }
    if entry.scope == "team" {
        return (filter == "all" || filter == "team")
            && active_team.is_some()
            && entry.team_id.as_deref() == active_team;
    }
    if filter == "global" || filter == "team" || entry.scope != "project" {
        return false;
    }
    match &entry.project_path {
        None => false,
        Some(p) if p.is_empty() => false,
        Some(p) => normalized_project_path(p) == normalized_project_path(active_project),
    }
}

/// Hand-rolled subset of TS redactMemorySecrets (memoryLifecycle.ts):
/// private-key blocks, Bearer/Basic pairs, cookie lines, --flag values,
/// connection strings, well-known token shapes, JWTs, and key=value
/// secrets. No regex dependency in the slice host by design.
fn redact_memory_secrets(input: &str) -> String {
    // 1) PEM private-key blocks.
    let mut text = String::with_capacity(input.len());
    let mut rest = input;
    loop {
        match rest.find("-----BEGIN") {
            Some(start) => {
                let after = &rest[start..];
                if let Some(key_end) = after.find("PRIVATE KEY-----") {
                    text.push_str(&rest[..start]);
                    text.push_str("[REDACTED_PRIVATE_KEY]");
                    let tail = &after[key_end + "PRIVATE KEY-----".len()..];
                    match tail.find("-----END") {
                        Some(end_rel) => {
                            let after_end = &tail[end_rel..];
                            match after_end.find("PRIVATE KEY-----") {
                                Some(k2) => {
                                    rest = &after_end[k2 + "PRIVATE KEY-----".len()..];
                                }
                                None => {
                                    rest = "";
                                    break;
                                }
                            }
                        }
                        None => {
                            rest = "";
                            break;
                        }
                    }
                } else {
                    text.push_str(rest);
                    rest = "";
                    break;
                }
            }
            None => {
                text.push_str(rest);
                break;
            }
        }
    }
    // 2) Cookie header lines: `cookie: ...` / `set-cookie: ...` to end of line.
    let mut text2 = String::with_capacity(text.len());
    for (idx, line) in text.split('\n').enumerate() {
        if idx > 0 {
            text2.push('\n');
        }
        let lower = line.to_lowercase();
        let mut replaced: Option<String> = None;
        for key in ["set-cookie", "cookie"] {
            if let Some(pos) = lower.find(key) {
                let after_key = &line[pos + key.len()..];
                let trimmed = after_key.trim_start_matches(['"', '\'', ' ', '\t']);
                if trimmed.starts_with('=') || trimmed.starts_with(':') {
                    replaced = Some(format!(
                        "{}{} [REDACTED_COOKIE]",
                        &line[..pos],
                        &line[pos..pos + key.len()]
                    ));
                    break;
                }
            }
        }
        match replaced {
            Some(r) => text2.push_str(&r),
            None => text2.push_str(line),
        }
    }
    // 3) Token scan.
    let bytes = text2.as_bytes();
    let mut out = String::with_capacity(text2.len());
    let mut i = 0usize;
    let mut prev_core_lower = String::new();
    while i < bytes.len() {
        if (bytes[i] as char).is_whitespace() {
            out.push(bytes[i] as char);
            i += 1;
            continue;
        }
        let start = i;
        while i < bytes.len() && !(bytes[i] as char).is_whitespace() {
            i += 1;
        }
        let token = &text2[start..i];
        out.push_str(&redact_token(token, &prev_core_lower));
        prev_core_lower = token_core(token).to_lowercase();
    }
    out.chars().take(4000).collect()
}

fn token_core_bounds(token: &str) -> (usize, usize) {
    let lead = |c: char| matches!(c, '"' | '\'' | '(' | '[' | '{' | '<');
    let trail = |c: char| matches!(c, '"' | '\'' | '.' | ',' | ';' | ')' | ']' | '}' | '>');
    let mut start = 0usize;
    let mut end = token.len();
    for (idx, ch) in token.char_indices() {
        if lead(ch) {
            start = idx + ch.len_utf8();
        } else {
            break;
        }
    }
    for (idx, ch) in token.char_indices().rev() {
        if idx < start {
            break;
        }
        if trail(ch) {
            end = idx;
        } else {
            break;
        }
    }
    (start, end)
}

fn token_core(token: &str) -> &str {
    let (s, e) = token_core_bounds(token);
    &token[s..e]
}

fn redact_token(token: &str, prev_core_lower: &str) -> String {
    let (cs, ce) = token_core_bounds(token);
    let core = &token[cs..ce];
    let prefix = &token[..cs];
    let suffix = &token[ce..];
    let replaced: Option<String> = token_replacement(core, prev_core_lower);
    match replaced {
        Some(r) => format!("{prefix}{r}{suffix}"),
        None => token.to_string(),
    }
}

fn token_replacement(core: &str, prev_core_lower: &str) -> Option<String> {
    if core.is_empty() {
        return None;
    }
    // Bearer/Basic credentials passed as the following token.
    if prev_core_lower == "bearer" || prev_core_lower == "basic" {
        return Some("[REDACTED_AUTH]".to_string());
    }
    // --flag value pairs.
    if matches!(
        prev_core_lower,
        "--api-key" | "--token" | "--password" | "--secret" | "--cookie" | "--authorization"
    ) {
        return Some("[REDACTED]".to_string());
    }
    // Connection strings with embedded credentials.
    if let Some(scheme_end) = core.find("://") {
        let scheme = core[..scheme_end].to_lowercase();
        if matches!(
            scheme.as_str(),
            "postgres" | "postgresql" | "mysql" | "mongodb" | "mongodb+srv" | "redis"
        ) {
            let rest = &core[scheme_end + 3..];
            if let Some(at) = rest.find('@') {
                if rest[..at].contains(':') {
                    return Some("[REDACTED_CONNECTION_STRING]".to_string());
                }
            }
        }
    }
    // JWTs.
    if core.starts_with("eyJ") {
        let segs: Vec<&str> = core.split('.').collect();
        let b64 = |s: &str| {
            !s.is_empty()
                && s.chars()
                    .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
        };
        if segs.len() == 3 && segs.iter().all(|s| b64(s)) {
            return Some("[REDACTED_JWT]".to_string());
        }
    }
    // Well-known token shapes.
    let alnum_us = |s: &str| s.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-');
    let is_token = |body: &str, min: usize| body.len() >= min && alnum_us(body);
    let sk_body = core
        .strip_prefix("sk-proj-")
        .or_else(|| core.strip_prefix("sk-ant-"))
        .or_else(|| core.strip_prefix("sk-"));
    if let Some(body) = sk_body {
        if is_token(body, 8) {
            return Some("[REDACTED]".to_string());
        }
    }
    if core.starts_with("github_pat_") && is_token(&core["github_pat_".len()..], 8) {
        return Some("[REDACTED]".to_string());
    }
    if core.len() > 4 && core.starts_with("gh") {
        let kind = core.as_bytes()[2] as char;
        if matches!(kind, 'p' | 'o' | 'u' | 's' | 'r') && core.as_bytes()[3] == b'_' {
            if is_token(&core[4..], 8) {
                return Some("[REDACTED]".to_string());
            }
        }
    }
    if core.len() == 20
        && core.starts_with("AKIA")
        && core[4..]
            .chars()
            .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit())
    {
        return Some("[REDACTED]".to_string());
    }
    if core.len() > 4 && core.starts_with("xox") {
        let kind = core.as_bytes()[3] as char;
        if matches!(kind, 'b' | 'a' | 'p' | 'r' | 's') && core.as_bytes()[4] == b'-' {
            if is_token(&core[5..], 8) {
                return Some("[REDACTED]".to_string());
            }
        }
    }
    // key=value / key: value secrets inside one token.
    if let Some(sep) = core.find(['=', ':']) {
        let raw_key = &core[..sep];
        let key_clean = raw_key
            .trim_start_matches('-')
            .trim_matches(['"', '\''])
            .to_lowercase();
        let key_norm: String = key_clean.chars().filter(|c| *c != '_' && *c != '-').collect();
        if matches!(
            key_norm.as_str(),
            "apikey"
                | "accesstoken"
                | "token"
                | "secret"
                | "password"
                | "passwd"
                | "authorization"
        ) {
            let value_part = &core[sep + 1..];
            if !value_part.is_empty() {
                let term = value_part
                    .find(['"', '\'', ',', ';', '&', '}'])
                    .map(|idx| idx)
                    .unwrap_or(value_part.len());
                let preserved_tail = &value_part[term..];
                return Some(format!(
                    "{}{}{}",
                    &core[..sep + 1],
                    "[REDACTED]",
                    preserved_tail
                ));
            }
        }
    }
    None
}

fn cap_memory_notice(text: String, limit: usize) -> String {
    let redacted = redact_memory_secrets(&text);
    let total = redacted.chars().count();
    if total <= limit {
        return redacted;
    }
    let marker = "… [truncated]";
    let marker_len = marker.chars().count();
    if limit > marker_len {
        let head: String = redacted.chars().take(limit - marker_len).collect();
        format!("{head}{marker}")
    } else {
        redacted.chars().take(limit).collect()
    }
}

/// Shared-memory prompt injection (ContextBuilder parity): discloses the
/// last visible global/project/team entries, capped at 800 chars after
/// secret redaction. Computed per turn by the Rune script.
#[rune::function(keep)]
fn sa_shared_memory_notice(workspace: &str, session_id: &str) -> String {
    let entries = match list_shared_entries() {
        Ok(v) => v,
        Err(_) => return String::new(),
    };
    if entries.is_empty() {
        return String::new();
    }
    let active_project = normalized_project_path(workspace);
    let active_team = session_team_binding(session_id);
    let pick = |filter: &str, cap: usize| -> Vec<&SharedEntry> {
        let visible: Vec<&SharedEntry> = entries
            .iter()
            .filter(|e| shared_visible(e, filter, &active_project, active_team.as_deref()))
            .collect();
        let skip = visible.len().saturating_sub(cap);
        visible.into_iter().skip(skip).collect()
    };
    let section = |header: &str, items: &[&SharedEntry]| -> String {
        let lines: Vec<String> = items
            .iter()
            .map(|e| format!("- [{}] {}: {}", e.source, e.key, e.value))
            .collect();
        format!("{}:\n{}", header, lines.join("\n"))
    };
    let mut sections: Vec<String> = Vec::new();
    let globals = pick("global", 10);
    if !globals.is_empty() {
        sections.push(section("### GLOBAL AGENT MEMORIES", &globals));
    }
    let projects = pick("project", 15);
    if !projects.is_empty() {
        sections.push(section(
            "### PROJECT AGENT MEMORIES (this workspace)",
            &projects,
        ));
    }
    let teams = pick("team", 10);
    if !teams.is_empty() {
        sections.push(section("### TEAM MEMORIES (this team)", &teams));
    }
    if sections.is_empty() {
        return String::new();
    }
    cap_memory_notice(format!("\n\n{}", sections.join("\n\n")), 800)
}

fn execute_present_plan(req: &TurnRequest, args: &Value) -> (String, bool) {
    let plan = args
        .get("plan")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    if plan.is_empty() {
        return ("Error: 'plan' is required.".to_string(), false);
    }
    if plan.chars().count() > 60_000 {
        return (
            "Error: plan is too long (limit 60,000 characters).".to_string(),
            false,
        );
    }
    if req.subagent.is_some() {
        return (
            "Error: only the primary agent can request plan approval.".to_string(),
            false,
        );
    }
    let title_raw = args
        .get("title")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    let title = if title_raw.is_empty() {
        None
    } else {
        Some(title_raw)
    };
    let (approved, feedback) = request_plan(
        &req.session_id,
        &req.workspace,
        &plan,
        title.as_deref(),
    );
    if approved {
        (
            "Plan approved by the user. Proceed with implementation.".to_string(),
            false,
        )
    } else {
        let fb = feedback.unwrap_or_default().trim().to_string();
        if !fb.is_empty() {
            (
                format!(
                    "Plan rejected by the user: {fb}\nDo not edit files. Revise the plan and present it again before editing."
                ),
                false,
            )
        } else {
            (
                "Plan rejected by the user. Do not edit files; revise the plan or ask what to change."
                    .to_string(),
                false,
            )
        }
    }
}

fn execute_save_shared_memory(req: &TurnRequest, args: &Value) -> (String, bool) {
    let key = args
        .get("key")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    let value = args
        .get("value")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    if key.is_empty() || value.is_empty() {
        return ("Error: key and value cannot be empty.".to_string(), false);
    }
    let scope_raw = args
        .get("scope")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let scope = if scope_raw == "global" {
        "global"
    } else if scope_raw == "team" {
        "team"
    } else {
        "project"
    };
    if req.subagent.is_some() && scope != "team" {
        return (
            "Error: save_shared_memory is restricted to the primary agent tier for project/global scope. Current tier: subagent. Subagents may save with scope \"team\" inside their active team; otherwise return findings to the parent agent and let it decide what to persist."
                .to_string(),
            false,
        );
    }
    let team_id_for_save: Option<String> = if scope == "team" {
        match team_actor_session_team(req) {
            Some(t) => Some(t),
            None => {
                return (
                    "Error: save_shared_memory with scope \"team\" requires an active team on the current agent. Join a team first, or have the primary agent persist the finding."
                        .to_string(),
                    false,
                );
            }
        }
    } else {
        None
    };
    let source = match &req.subagent {
        Some(sub) => sub.name.clone(),
        None => "single".to_string(),
    };
    let project_norm = normalized_project_path(&req.workspace);
    let scope_key = match scope {
        "project" => project_norm.clone(),
        "team" => team_id_for_save.clone().unwrap_or_default(),
        _ => String::new(),
    };
    let entry = SharedEntry {
        key: key.clone(),
        value,
        source,
        timestamp: now_ms_i64(),
        scope: scope.to_string(),
        project_path: if scope == "project" {
            Some(project_norm)
        } else {
            None
        },
        team_id: team_id_for_save.clone(),
        iso: String::new(),
    };
    match save_shared_entry(&entry, &scope_key) {
        Ok(()) => (
            format!(
                "Successfully saved memory \"{key}\" ({scope} scope) to shared memory cache."
            ),
            false,
        ),
        Err(e) => (format!("Error saving memory: {e}"), false),
    }
}

fn execute_read_shared_memory(req: &TurnRequest, args: &Value) -> (String, bool) {
    let scope_raw = args
        .get("scope")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let filter = match scope_raw {
        "project" | "global" | "team" => scope_raw,
        _ => "all",
    };
    let query = args
        .get("query")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_lowercase();
    let active_project = normalized_project_path(&req.workspace);
    let entries = match list_shared_entries() {
        Ok(v) => v,
        Err(e) => return (format!("Error reading shared memory: {e}"), false),
    };
    if entries.is_empty() {
        return ("No shared memories found.".to_string(), false);
    }
    let active_team = team_actor_session_team(req);
    let filtered: Vec<&SharedEntry> = entries
        .iter()
        .filter(|e| {
            shared_visible(e, filter, &active_project, active_team.as_deref())
                && (query.is_empty()
                    || e.key.to_lowercase().contains(&query)
                    || e.value.to_lowercase().contains(&query))
        })
        .collect();
    if filtered.is_empty() {
        return (
            "No shared memory entries matched your criteria.".to_string(),
            false,
        );
    }
    let lines: Vec<String> = filtered
        .iter()
        .map(|e| {
            let label = if e.scope == "global" {
                "[global]".to_string()
            } else if e.scope == "team" {
                format!("[team:{}]", e.team_id.as_deref().unwrap_or("unknown"))
            } else {
                let base = e
                    .project_path
                    .as_deref()
                    .map(|p| {
                        let b = path_last_segment(p.trim_end_matches('/'));
                        if b.is_empty() {
                            "local".to_string()
                        } else {
                            b
                        }
                    })
                    .unwrap_or_else(|| "local".to_string());
                format!("[project:{base}]")
            };
            format!(
                "- {} [{}] {}: {} ({})",
                label, e.source, e.key, e.value, e.iso
            )
        })
        .collect();
    (lines.join("\n"), false)
}

#[derive(Clone)]
struct LockRow {
    file_path: String,
    session_id: String,
    owner_pid: i64,
    acquired_at: i64,
    expires_at: i64,
    project_path: Option<String>,
    line_range: Option<String>,
    is_intent_soft_lock: bool,
    remote_node_id: Option<String>,
    terminal_type: Option<String>,
}

fn lock_terminal_for(req: &TurnRequest) -> String {
    match req.client_mode.as_str() {
        "tline" => "t-line".to_string(),
        "" => "cli".to_string(),
        other => other.to_string(),
    }
}

fn ensure_lock_conn() -> Result<Connection, String> {
    let conn = open_rw()?;
    conn.execute_batch(LOCK_SCHEMA)
        .map_err(|e| e.to_string())?;
    Ok(conn)
}

fn slash_norm_path(s: &str) -> String {
    s.replace('\\', "/")
}

fn pid_alive(pid: i64) -> bool {
    if pid <= 0 {
        return false;
    }
    if pid == std::process::id() as i64 {
        return true;
    }
    #[cfg(windows)]
    {
        if let Ok(out) = std::process::Command::new("tasklist")
            .args(["/FO", "CSV", "/FI", &format!("PID eq {pid}")])
            .output()
        {
            let text = String::from_utf8_lossy(&out.stdout);
            return text.contains(&format!("\"{pid}\""));
        }
        true // probe unavailable: trust TTL only
    }
    #[cfg(not(windows))]
    {
        true
    }
}

/// TS isStaleLock minus the heartbeat dimension (slice DB rows carry no
/// heartbeat fields): TTL expiry or dead owner PID (pid 0 = legacy, TTL only).
fn lock_is_stale(row: &LockRow, now: i64) -> bool {
    let ttl = row.expires_at - row.acquired_at;
    if now - row.acquired_at >= ttl {
        return true;
    }
    if row.owner_pid > 0 && !pid_alive(row.owner_pid) {
        return true;
    }
    false
}

fn lock_load_all(conn: &Connection) -> Vec<LockRow> {
    let mut out: Vec<LockRow> = Vec::new();
    let Ok(mut stmt) = conn.prepare(
        "SELECT file_path, session_id, owner_pid, acquired_at, expires_at, project_path, line_range, is_intent_soft_lock, remote_node_id, terminal_type FROM file_locks_current",
    ) else {
        return out;
    };
    let Ok(mut rows) = stmt.query([]) else {
        return out;
    };
    while let Ok(Some(row)) = rows.next() {
        out.push(LockRow {
            file_path: row.get::<_, String>(0).unwrap_or_default(),
            session_id: row.get::<_, String>(1).unwrap_or_default(),
            owner_pid: row.get::<_, i64>(2).unwrap_or(0),
            acquired_at: row.get::<_, i64>(3).unwrap_or(0),
            expires_at: row.get::<_, i64>(4).unwrap_or(0),
            project_path: row.get::<_, Option<String>>(5).ok().flatten(),
            line_range: row.get::<_, Option<String>>(6).ok().flatten(),
            is_intent_soft_lock: row.get::<_, i64>(7).unwrap_or(0) != 0,
            remote_node_id: row.get::<_, Option<String>>(8).ok().flatten(),
            terminal_type: row.get::<_, Option<String>>(9).ok().flatten(),
        });
    }
    out
}

fn lock_project_matches(row: &LockRow, project: &str) -> bool {
    slash_norm_path(row.project_path.as_deref().unwrap_or("")) == project
}

fn lock_find(rows: &[LockRow], abs_slash: &str, project: &str) -> Option<LockRow> {
    rows.iter()
        .find(|r| {
            slash_norm_path(&r.file_path) == abs_slash && lock_project_matches(r, project)
        })
        .cloned()
}

fn lock_prune_expired(conn: &Connection, now: i64) -> i64 {
    let deleted = conn
        .execute(
            "DELETE FROM file_locks_current WHERE expires_at <= ?1",
            rusqlite::params![now],
        )
        .unwrap_or(0);
    if deleted > 0 {
        state().lock().unwrap().stale_cleaned += deleted as i64;
    }
    deleted as i64
}

#[allow(clippy::too_many_arguments)]
fn record_lock_event(
    conn: &Connection,
    file_path: &str,
    session_id: &str,
    terminal_type: Option<&str>,
    event_type: &str,
    project_path: Option<&str>,
    ttl_ms: Option<i64>,
    locked_at: Option<i64>,
    released_at: Option<i64>,
    force_unlock: bool,
    details: Option<&str>,
) {
    let _ = conn.execute(
        "INSERT INTO file_lock_events (file_path, session_id, terminal_type, event_type, created_at, project_path, line_range, ttl_ms, is_intent_soft_lock, remote_node_id, locked_at, released_at, force_unlock, details) VALUES (?1, ?2, ?3, ?4, ?5, ?6, NULL, ?7, 0, NULL, ?8, ?9, ?10, ?11)",
        rusqlite::params![
            file_path,
            session_id,
            terminal_type,
            event_type,
            now_ms_i64(),
            project_path,
            ttl_ms,
            locked_at,
            released_at,
            if force_unlock { 1 } else { 0 },
            details,
        ],
    );
}

fn lock_acquire(
    abs_slash: &str,
    session_id: &str,
    terminal: &str,
    ttl_ms: i64,
    project: &str,
) -> Result<LockRow, String> {
    let conn = ensure_lock_conn()?;
    let now = now_ms_i64();
    lock_prune_expired(&conn, now);
    let rows = lock_load_all(&conn);
    let base = path_last_segment(abs_slash);
    if let Some(existing) = lock_find(&rows, abs_slash, project) {
        if !lock_is_stale(&existing, now) {
            if existing.session_id == session_id {
                let renewed = LockRow {
                    acquired_at: now,
                    expires_at: now + ttl_ms,
                    owner_pid: std::process::id() as i64,
                    terminal_type: Some(terminal.to_string()),
                    ..existing.clone()
                };
                let _ = conn.execute(
                    "INSERT INTO file_locks_current (file_path, session_id, owner_pid, owner_ppid, acquired_at, expires_at, project_path, line_range, is_intent_soft_lock, remote_node_id, terminal_type) VALUES (?1, ?2, ?3, NULL, ?4, ?5, ?6, NULL, 0, NULL, ?7) ON CONFLICT(file_path) DO UPDATE SET session_id = excluded.session_id, owner_pid = excluded.owner_pid, acquired_at = excluded.acquired_at, expires_at = excluded.expires_at, project_path = excluded.project_path, terminal_type = excluded.terminal_type",
                    rusqlite::params![abs_slash, session_id, renewed.owner_pid, now, now + ttl_ms, project, terminal],
                );
                record_lock_event(
                    &conn, abs_slash, session_id, Some(terminal), "lock_updated",
                    Some(project), Some(ttl_ms), Some(now), None, false,
                    Some(&format!("Lock renewed by same session {session_id} ({terminal}) on {base}")),
                );
                return Ok(renewed);
            }
            let term_label = existing
                .terminal_type
                .as_deref()
                .filter(|t| !t.is_empty())
                .unwrap_or("another");
            record_lock_event(
                &conn, abs_slash, session_id, Some(terminal), "conflict_blocked",
                Some(project), Some(ttl_ms), Some(now), None, false,
                Some(&format!("Lock conflict blocked: file locked by {term_label} session ({})", existing.session_id)),
            );
            return Err(format!(
                "File/range [full] is locked by {} session ({}).",
                term_label, existing.session_id
            ));
        }
    }
    let row = LockRow {
        file_path: abs_slash.to_string(),
        session_id: session_id.to_string(),
        owner_pid: std::process::id() as i64,
        acquired_at: now,
        expires_at: now + ttl_ms,
        project_path: Some(project.to_string()),
        line_range: None,
        is_intent_soft_lock: false,
        remote_node_id: None,
        terminal_type: Some(terminal.to_string()),
    };
    conn.execute(
        "INSERT INTO file_locks_current (file_path, session_id, owner_pid, owner_ppid, acquired_at, expires_at, project_path, line_range, is_intent_soft_lock, remote_node_id, terminal_type) VALUES (?1, ?2, ?3, NULL, ?4, ?5, ?6, NULL, 0, NULL, ?7) ON CONFLICT(file_path) DO UPDATE SET session_id = excluded.session_id, owner_pid = excluded.owner_pid, acquired_at = excluded.acquired_at, expires_at = excluded.expires_at, project_path = excluded.project_path, terminal_type = excluded.terminal_type",
        rusqlite::params![abs_slash, session_id, row.owner_pid, now, now + ttl_ms, project, terminal],
    )
    .map_err(|e| e.to_string())?;
    record_lock_event(
        &conn, abs_slash, session_id, Some(terminal), "acquired",
        Some(project), Some(ttl_ms), Some(now), None, false,
        Some(&format!("Lock acquired by session {session_id} ({terminal}) on {base}")),
    );
    Ok(row)
}

fn lock_conflict_other(
    abs_slash: &str,
    session_opt: Option<&str>,
    project: &str,
) -> Option<LockRow> {
    let conn = ensure_lock_conn().ok()?;
    let now = now_ms_i64();
    let rows = lock_load_all(&conn);
    let row = lock_find(&rows, abs_slash, project)?;
    if lock_is_stale(&row, now) {
        return None;
    }
    if let Some(sid) = session_opt {
        if row.session_id == sid {
            return None;
        }
    }
    Some(row)
}

fn lock_release(
    abs_slash: &str,
    session_opt: Option<&str>,
    project: &str,
    force: bool,
) -> (bool, Option<String>) {
    let conn = match ensure_lock_conn() {
        Ok(c) => c,
        Err(_) => return (false, Some("lock store unavailable".to_string())),
    };
    let now = now_ms_i64();
    lock_prune_expired(&conn, now);
    let rows = lock_load_all(&conn);
    let Some(target) = lock_find(&rows, abs_slash, project) else {
        return (true, None);
    };
    let stale = lock_is_stale(&target, now);
    if !force {
        if let Some(sid) = session_opt {
            if !stale && target.session_id != sid {
                return (
                    false,
                    Some(format!(
                        "Cannot unlock file locked by session {} without forceUnlock flag.",
                        target.session_id
                    )),
                );
            }
        }
    }
    let _ = conn.execute(
        "DELETE FROM file_locks_current WHERE file_path = ?1",
        rusqlite::params![target.file_path],
    );
    let base = path_last_segment(abs_slash);
    let caller = session_opt.unwrap_or(&target.session_id).to_string();
    let term = target
        .terminal_type
        .as_deref()
        .filter(|t| !t.is_empty())
        .unwrap_or("cli")
        .to_string();
    let force_tag = if force { " [FORCE UNLOCK]" } else { "" };
    record_lock_event(
        &conn, abs_slash, &caller, Some(&term), "released",
        Some(project),
        Some((target.expires_at - target.acquired_at).max(0)),
        Some(target.acquired_at), Some(now), force,
        Some(&format!("Lock released by session {caller} ({term}){force_tag} on {base}")),
    );
    (true, None)
}

/// Write-path guard mirroring fileEditTools write_to_file: poll up to 2.5s
/// for a conflicting other-session lock, then acquire (30s TTL).
fn acquire_write_lock(req: &TurnRequest, display: &str) -> Result<(), String> {
    let abs = slash_norm_path(&resolve_against_workspace(&req.workspace, display));
    let project = normalized_project_path(&req.workspace);
    let deadline = now_ms_i64() + 2500;
    loop {
        if lock_conflict_other(&abs, Some(&req.session_id), &project).is_none() {
            break;
        }
        if now_ms_i64() >= deadline {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(200));
    }
    if let Some(owner) = lock_conflict_other(&abs, Some(&req.session_id), &project) {
        return Err(format!(
            "Error: [LOCK_CONFLICT] File \"{}\" is locked by session {} ({}). Cannot modify.",
            display,
            owner.session_id,
            owner
                .terminal_type
                .as_deref()
                .filter(|t| !t.is_empty())
                .unwrap_or("another terminal")
        ));
    }
    let _ = lock_acquire(
        &abs,
        &req.session_id,
        &lock_terminal_for(req),
        30_000,
        &project,
    );
    Ok(())
}

fn release_write_lock(req: &TurnRequest, display: &str) {
    let abs = slash_norm_path(&resolve_against_workspace(&req.workspace, display));
    let project = normalized_project_path(&req.workspace);
    let _ = lock_release(&abs, Some(&req.session_id), &project, false);
}

struct LockStatsData {
    total: i64,
    by_terminal: Vec<(String, i64)>,
    stale_cleaned: i64,
    active: Vec<LockRow>,
}

fn lock_stats_data(project: &str) -> LockStatsData {
    let now = now_ms_i64();
    let mut active: Vec<LockRow> = Vec::new();
    if let Ok(conn) = ensure_lock_conn() {
        lock_prune_expired(&conn, now);
        let rows = lock_load_all(&conn);
        active = rows
            .into_iter()
            .filter(|r| lock_project_matches(r, project) && !lock_is_stale(r, now))
            .collect();
    }
    let mut by_terminal: std::collections::BTreeMap<String, i64> =
        std::collections::BTreeMap::new();
    for row in &active {
        let term = row
            .terminal_type
            .as_deref()
            .filter(|t| !t.is_empty())
            .unwrap_or("cli")
            .to_string();
        *by_terminal.entry(term).or_insert(0) += 1;
    }
    LockStatsData {
        total: active.len() as i64,
        by_terminal: by_terminal.into_iter().collect(),
        stale_cleaned: state().lock().unwrap().stale_cleaned,
        active,
    }
}

fn lock_row_to_entry_value(row: &LockRow) -> Value {
    let mut m = serde_json::Map::new();
    m.insert("filePath".to_string(), Value::String(row.file_path.clone()));
    m.insert(
        "sessionId".to_string(),
        Value::String(row.session_id.clone()),
    );
    if let Some(t) = &row.terminal_type {
        m.insert("terminalType".to_string(), Value::String(t.clone()));
    }
    m.insert(
        "lockedAt".to_string(),
        Value::Number(row.acquired_at.into()),
    );
    m.insert(
        "ttlMs".to_string(),
        Value::Number((row.expires_at - row.acquired_at).max(0).into()),
    );
    m.insert(
        "projectPath".to_string(),
        Value::String(row.project_path.clone().unwrap_or_default()),
    );
    m.insert(
        "isIntentSoftLock".to_string(),
        Value::Bool(row.is_intent_soft_lock),
    );
    if row.owner_pid > 0 {
        m.insert("pid".to_string(), Value::Number(row.owner_pid.into()));
    }
    if let Some(range) = &row.line_range {
        if !range.is_empty() {
            if let Ok(v) = serde_json::from_str::<Value>(range) {
                m.insert("lineRange".to_string(), v);
            }
        }
    }
    if let Some(remote) = &row.remote_node_id {
        m.insert("remoteNodeId".to_string(), Value::String(remote.clone()));
    }
    Value::Object(m)
}

fn execute_unlock_file(req: &TurnRequest, args: &Value) -> (String, bool) {
    let file_path = args
        .get("filePath")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let force = args.get("force").and_then(|v| v.as_bool()).unwrap_or(false);
    if force {
        let reason = args
            .get("reason")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim();
        if reason.is_empty() {
            return (
                "Failed to unlock file: `reason` is required when `force: true`."
                    .to_string(),
                false,
            );
        }
    }
    let abs = slash_norm_path(&resolve_against_workspace(&req.workspace, &file_path));
    let project = normalized_project_path(&req.workspace);
    let (ok, msg) = lock_release(&abs, Some(&req.session_id), &project, force);
    if ok {
        (format!("Successfully unlocked file \"{file_path}\"."), false)
    } else {
        (
            format!(
                "Failed to unlock file \"{}\": {}",
                file_path,
                msg.unwrap_or_else(|| "Unknown error".to_string())
            ),
            false,
        )
    }
}

fn execute_get_lock_stats(req: &TurnRequest) -> (String, bool) {
    let project = normalized_project_path(&req.workspace);
    let data = lock_stats_data(&project);
    let mut by_term = serde_json::Map::new();
    for (term, count) in &data.by_terminal {
        by_term.insert(term.clone(), Value::Number((*count).into()));
    }
    let stats = serde_json::json!({
        "totalActiveLocks": data.total,
        "locksByTerminal": Value::Object(by_term),
        "staleLocksCleaned": data.stale_cleaned,
        "activeLocks": data.active.iter().map(lock_row_to_entry_value).collect::<Vec<Value>>(),
    });
    (
        serde_json::to_string_pretty(&stats).unwrap_or_else(|_| "{}".to_string()),
        false,
    )
}

fn execute_resolve_lock_conflict(req: &TurnRequest, args: &Value) -> (String, bool) {
    let file_path = args
        .get("filePath")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let strategy = match args.get("resolutionStrategy") {
        Some(Value::String(s)) => s.clone(),
        Some(other) => other.to_string(),
        None => "undefined".to_string(),
    };
    let abs = slash_norm_path(&resolve_against_workspace(&req.workspace, &file_path));
    let project = normalized_project_path(&req.workspace);
    match strategy.as_str() {
        "force_override" | "take_ours" => {
            let _ = lock_release(&abs, None, &project, true);
            (
                format!(
                    "Conflict resolved on \"{file_path}\" using strategy \"{strategy}\". File lock released for new edits."
                ),
                false,
            )
        }
        "take_theirs" => {
            let _ = lock_release(&abs, None, &project, true);
            (
                format!(
                    "Conflict resolved on \"{file_path}\" using strategy \"take_theirs\". Lock released — the other session's version is preserved."
                ),
                false,
            )
        }
        "merge_adjacent" => {
            if lock_conflict_other(&abs, None, &project).is_some() {
                let _ = lock_release(&abs, None, &project, true);
            }
            (
                format!(
                    "Conflict resolved on \"{file_path}\" using strategy \"merge_adjacent\". Lock cleared — both sessions may now edit non-overlapping ranges."
                ),
                false,
            )
        }
        _ => (format!("Unknown resolution strategy: \"{strategy}\"."), false),
    }
}

struct LockEventRow {
    file_path: String,
    session_id: String,
    terminal_type: Option<String>,
    event_type: String,
    iso: String,
    line_range: Option<String>,
    force_unlock: bool,
}

fn lock_events_recent(limit: i64) -> Vec<LockEventRow> {
    let mut out: Vec<LockEventRow> = Vec::new();
    let Ok(conn) = ensure_lock_conn() else {
        return out;
    };
    let Ok(mut stmt) = conn.prepare(
        "SELECT file_path, session_id, terminal_type, event_type, line_range, force_unlock, strftime('%Y-%m-%dT%H:%M:%fZ', created_at / 1000.0, 'unixepoch') FROM file_lock_events ORDER BY id DESC LIMIT ?1",
    ) else {
        return out;
    };
    let Ok(mut rows) = stmt.query(rusqlite::params![limit]) else {
        return out;
    };
    while let Ok(Some(row)) = rows.next() {
        out.push(LockEventRow {
            file_path: row.get::<_, String>(0).unwrap_or_default(),
            session_id: row.get::<_, String>(1).unwrap_or_default(),
            terminal_type: row.get::<_, Option<String>>(2).ok().flatten(),
            event_type: row.get::<_, String>(3).unwrap_or_default(),
            line_range: row.get::<_, Option<String>>(4).ok().flatten(),
            force_unlock: row.get::<_, i64>(5).unwrap_or(0) != 0,
            iso: row.get::<_, Option<String>>(6).ok().flatten().unwrap_or_default(),
        });
    }
    out
}

fn scan_import_specs(content: &str) -> Vec<String> {
    let bytes = content.as_bytes();
    let mut specs: Vec<String> = Vec::new();
    let mut i = 0usize;
    while i + 6 < bytes.len() {
        let is_import = &bytes[i..i + 6] == b"import";
        let is_require = i + 7 <= bytes.len() && &bytes[i..i + 7] == b"require";
        if is_import || is_require {
            let mut j = i + if is_import { 6 } else { 7 };
            while j < bytes.len() && (bytes[j] as char).is_whitespace() {
                j += 1;
            }
            if j < bytes.len() && bytes[j] == b'(' {
                j += 1;
                while j < bytes.len() && (bytes[j] as char).is_whitespace() {
                    j += 1;
                }
            }
            if j < bytes.len() && (bytes[j] == b'"' || bytes[j] == b'\'') {
                let quote = bytes[j];
                let start = j + 1;
                let mut k = start;
                while k < bytes.len() && bytes[k] != quote {
                    k += 1;
                }
                if k < bytes.len() {
                    specs.push(
                        String::from_utf8_lossy(&bytes[start..k]).into_owned(),
                    );
                    i = k + 1;
                    continue;
                }
            }
        }
        i += 1;
    }
    specs
}

/// Port of predictSemanticConflict (direct check + relative-import scan).
/// Slice counts each locked import once (TS may count a candidate twice).
fn predict_semantic_conflict(
    req: &TurnRequest,
    target: &str,
) -> (bool, f64, Option<String>) {
    let abs = slash_norm_path(&resolve_against_workspace(&req.workspace, target));
    let project = normalized_project_path(&req.workspace);
    if let Some(owner) = lock_conflict_other(&abs, Some(&req.session_id), &project) {
        return (
            true,
            1.0,
            Some(format!("Direct lock active by session {}", owner.session_id)),
        );
    }
    let mut deps: i64 = 0;
    if let Ok(content) = std::fs::read_to_string(&abs) {
        let dir = path_parent_segment(&abs).unwrap_or_default();
        for imp in scan_import_specs(&content) {
            if !imp.starts_with('.') {
                continue;
            }
            let base = resolve_path(&format!("{dir}/{imp}"));
            let candidates = [
                base.clone(),
                format!("{base}.ts"),
                format!("{base}.tsx"),
                format!("{base}.js"),
                format!("{base}/index.ts"),
            ];
            for cand in &candidates {
                let cand_slash = slash_norm_path(&resolve_path(cand));
                if lock_conflict_other(&cand_slash, Some(&req.session_id), &project).is_some()
                {
                    deps += 1;
                    break;
                }
            }
        }
    }
    if deps > 0 {
        (
            true,
            0.7,
            Some(format!(
                "Target imports {deps} file(s) currently locked by another session."
            )),
        )
    } else {
        (false, 0.0, None)
    }
}

fn format_risk_score(score: f64) -> String {
    if score == score.trunc() {
        format!("{}", score as i64)
    } else {
        format!("{score}")
    }
}

fn execute_generate_lock_report(req: &TurnRequest, args: &Value) -> (String, bool) {
    let project = normalized_project_path(&req.workspace);
    let data = lock_stats_data(&project);
    let target_file = args
        .get("targetFile")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let mut md = String::new();
    md.push_str("# Multi-Terminal Lock Health & Audit Report\n\n");
    md.push_str(&format!("- **Active Locks**: {}\n", data.total));
    md.push_str(&format!(
        "- **Stale Locks Cleaned**: {}\n\n",
        data.stale_cleaned
    ));
    md.push_str("### Locks by Terminal\n");
    for (term, count) in &data.by_terminal {
        md.push_str(&format!("- **{term}**: {count}\n"));
    }
    if !target_file.is_empty() {
        let (has_risk, score, reason) = predict_semantic_conflict(req, &target_file);
        md.push_str(&format!(
            "\n### Semantic Conflict Risk for \"{target_file}\"\n"
        ));
        md.push_str(&format!(
            "- **Conflict Risk**: {}\n",
            if has_risk { "HIGH" } else { "LOW" }
        ));
        md.push_str(&format!(
            "- **Risk Score**: {}\n",
            format_risk_score(score)
        ));
        if let Some(r) = &reason {
            if !r.is_empty() {
                md.push_str(&format!("- **Reason**: {r}\n"));
            }
        }
    }
    let recent = lock_events_recent(20);
    if !recent.is_empty() {
        md.push_str(&format!(
            "\n### Recent Lock Event Audit Trail (last {})\n",
            recent.len()
        ));
        md.push_str("| Time | Event | File | Session | Terminal | Line Range | Force |\n");
        md.push_str("|------|-------|------|---------|----------|------------|-------|\n");
        for ev in &recent {
            let file = path_last_segment(&slash_norm_path(&ev.file_path));
            let range = ev
                .line_range
                .as_deref()
                .filter(|s| !s.is_empty())
                .unwrap_or("full");
            let term = ev
                .terminal_type
                .as_deref()
                .filter(|t| !t.is_empty())
                .unwrap_or("cli");
            md.push_str(&format!(
                "| {} | {} | {} | {} | {} | {} | {} |\n",
                ev.iso,
                ev.event_type,
                file,
                ev.session_id,
                term,
                range,
                if ev.force_unlock { "YES" } else { "no" }
            ));
        }
    }
    (md, false)
}

fn session_team_binding(session_id: &str) -> Option<String> {
    state()
        .lock()
        .unwrap()
        .session_teams
        .iter()
        .find(|(s, _)| s == session_id)
        .map(|(_, t)| t.clone())
}

fn team_actor_session_team(req: &TurnRequest) -> Option<String> {
    match &req.subagent {
        Some(sub) => sub.team_id.clone(),
        None => session_team_binding(&req.session_id),
    }
}

// ─── Team Coordination Layer (teams.db) ─────────────────────────────────────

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
struct TeamState {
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

fn open_team_db() -> Result<Connection, String> {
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

fn team_get_swept(conn: &Connection, team_id: &str, now: i64) -> Option<TeamState> {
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

fn team_coordination_enabled() -> bool {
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

fn team_build_snapshot(state: &TeamState, agent_id: Option<&str>, task_id: Option<&str>) -> String {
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

fn team_arg_string(args: &Value, key: &str) -> String {
    match args.get(key) {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Number(n)) => n.to_string(),
        Some(Value::Bool(b)) => b.to_string(),
        _ => String::new(),
    }
}

fn team_arg_string_array(args: &Value, key: &str) -> Option<Vec<String>> {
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

fn team_arg_i64(args: &Value, key: &str) -> Option<i64> {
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

fn execute_team_create(req: &TurnRequest, args: &Value) -> (String, bool) {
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

fn execute_team_goal(req: &TurnRequest, args: &Value) -> (String, bool) {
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

fn execute_team_task(req: &TurnRequest, args: &Value) -> (String, bool) {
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

fn execute_team_status(req: &TurnRequest, args: &Value) -> (String, bool) {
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

fn team_loose_value(v: &Value) -> String {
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

fn execute_team_message(req: &TurnRequest, args: &Value) -> (String, bool) {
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

fn execute_team_inbox(req: &TurnRequest, args: &Value) -> (String, bool) {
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

fn execute_team_leave(req: &TurnRequest, args: &Value) -> (String, bool) {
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

fn execute_team_close(req: &TurnRequest, args: &Value) -> (String, bool) {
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

fn execute_team_pause(req: &TurnRequest, args: &Value) -> (String, bool) {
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

fn execute_team_resume(req: &TurnRequest, args: &Value) -> (String, bool) {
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

fn iso_from_ms(ms: i64) -> String {
    let days = ms.div_euclid(86_400_000);
    let rem = ms.rem_euclid(86_400_000);
    let (hour, minute, second) = (rem / 3_600_000, (rem % 3_600_000) / 60_000, (rem % 60_000) / 1000);
    let millis = rem % 1000;
    // civil_from_days (Hinnant)
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if m <= 2 { y + 1 } else { y };
    format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z",
        year, m, d, hour, minute, second, millis
    )
}

fn iso_parse_ms(s: &str) -> Option<i64> {
    let s = s.trim();
    let (date_part, time_part) = match s.find(['T', ' ']) {
        Some(idx) => (&s[..idx], Some(&s[idx + 1..])),
        None => (s, None),
    };
    let mut dparts = date_part.split('-');
    let year: i64 = dparts.next()?.parse().ok()?;
    let month: i64 = dparts.next()?.parse().ok()?;
    let day: i64 = dparts.next()?.parse().ok()?;
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }
    // days_from_civil (Hinnant)
    let y_adj = if month <= 2 { year - 1 } else { year };
    let era = if y_adj >= 0 { y_adj } else { y_adj - 399 } / 400;
    let yoe = y_adj - era * 400;
    let mp = if month > 2 { month - 3 } else { month + 9 };
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    let mut ms = days * 86_400_000;
    let mut offset_ms: i64 = 0;
    if let Some(tp) = time_part {
        if tp.len() < 5 {
            return None;
        }
        let digits_end = tp
            .find(['Z', 'z', '+', '-'])
            .unwrap_or(tp.len());
        let clock = &tp[..digits_end];
        let zone = &tp[digits_end..];
        let mut cparts = clock.split(':');
        let hh: i64 = cparts.next()?.parse().ok()?;
        let mm: i64 = cparts.next().unwrap_or("0").parse().ok()?;
        let sec_raw = cparts.next().unwrap_or("0");
        let (sec_s, frac_s) = match sec_raw.split_once('.') {
            Some((a, b)) => (a, b),
            None => (sec_raw, ""),
        };
        let ss: i64 = if sec_s.is_empty() { 0 } else { sec_s.parse().ok()? };
        let frac_ms: i64 = if frac_s.is_empty() {
            0
        } else {
            let mut digits: String = frac_s.chars().take(3).collect();
            while digits.len() < 3 {
                digits.push('0');
            }
            digits.parse().unwrap_or(0)
        };
        ms += ((hh * 60 + mm) * 60 + ss) * 1000 + frac_ms;
        if zone.starts_with('+') || zone.starts_with('-') {
            let sign = if zone.starts_with('-') { -1 } else { 1 };
            let zbody = &zone[1..];
            let (zh_s, zm_s) = match zbody.split_once(':') {
                Some((a, b)) => (a, b),
                None => {
                    if zbody.len() >= 4 {
                        (&zbody[..zbody.len() - 2], &zbody[zbody.len() - 2..])
                    } else {
                        (zbody, "0")
                    }
                }
            };
            let zh: i64 = zh_s.parse().unwrap_or(0);
            let zm: i64 = zm_s.parse().unwrap_or(0);
            offset_ms = sign * (zh * 60 + zm) * 60_000;
        }
    }
    Some(ms - offset_ms)
}

fn iso_canonical(s: &str) -> Option<String> {
    iso_parse_ms(s).map(iso_from_ms)
}

fn sha256_hex(text: &str) -> String {
    use sha2::{Digest, Sha256};
    let digest = Sha256::digest(text.as_bytes());
    digest.iter().map(|b| format!("{b:02x}")).collect()
}

fn rmemory_project_id(workspace: &str) -> String {
    let normalized = normalized_project_path(workspace);
    let stable = if cfg!(windows) {
        normalized.to_lowercase()
    } else {
        normalized
    };
    format!("p_{}", &sha256_hex(&stable)[..16])
}

struct RmPerf {
    searches: i64,
    errors: i64,
    results: i64,
    cache_hits: i64,
    ingested: i64,
    skipped_duplicates: i64,
    durations: std::collections::VecDeque<i64>,
}

static RM_PERF: OnceLock<Mutex<RmPerf>> = OnceLock::new();

fn rm_perf() -> &'static Mutex<RmPerf> {
    RM_PERF.get_or_init(|| {
        Mutex::new(RmPerf {
            searches: 0,
            errors: 0,
            results: 0,
            cache_hits: 0,
            ingested: 0,
            skipped_duplicates: 0,
            durations: std::collections::VecDeque::new(),
        })
    })
}

fn rm_record_search(ms: i64, count: i64, failed: bool) {
    let mut g = rm_perf().lock().unwrap();
    g.searches += 1;
    if failed {
        g.errors += 1;
    }
    g.results += count.max(0);
    let clamped = ms.clamp(0, 60_000);
    g.durations.push_back(clamped);
    while g.durations.len() > 256 {
        g.durations.pop_front();
    }
}

fn rm_record_ingestion(inserted: i64, duplicates: i64) {
    let mut g = rm_perf().lock().unwrap();
    g.ingested += inserted.max(0);
    g.skipped_duplicates += duplicates.max(0);
}

fn rm_perf_snapshot() -> Value {
    let g = rm_perf().lock().unwrap();
    let mut sorted: Vec<i64> = g.durations.iter().cloned().collect();
    sorted.sort();
    let pct = |p: f64| -> Value {
        if sorted.is_empty() {
            Value::Null
        } else {
            let idx = ((sorted.len() as f64) * p).ceil() as usize;
            let idx = idx.min(sorted.len()).max(1) - 1;
            Value::Number(sorted[idx].into())
        }
    };
    serde_json::json!({
        "searches": g.searches,
        "errors": g.errors,
        "results": g.results,
        "cacheHits": g.cache_hits,
        "ingested": g.ingested,
        "skippedDuplicates": g.skipped_duplicates,
        "latencyMs": {"p50": pct(0.5), "p95": pct(0.95), "samples": sorted.len()}
    })
}

const RMEMORY_SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS rmemory_atomic (
  storage_id TEXT PRIMARY KEY,
  logical_id TEXT NOT NULL,
  scope TEXT NOT NULL,
  project_id TEXT,
  content TEXT NOT NULL,
  metadata_json TEXT NOT NULL,
  created_ms INTEGER NOT NULL,
  updated_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_rm_atomic_scope ON rmemory_atomic(scope, project_id);
CREATE TABLE IF NOT EXISTS rmemory_revisions (
  revision_storage_id TEXT PRIMARY KEY,
  logical_id TEXT NOT NULL,
  scope TEXT NOT NULL,
  project_id TEXT,
  revision_number INTEGER NOT NULL,
  content TEXT NOT NULL,
  metadata_json TEXT NOT NULL,
  created_ms INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS rmemory_conversations (
  id TEXT PRIMARY KEY,
  project_id TEXT,
  session_id TEXT NOT NULL,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  timestamp_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_rm_conv_session ON rmemory_conversations(session_id);
CREATE INDEX IF NOT EXISTS idx_rm_conv_project ON rmemory_conversations(project_id);
";

fn rmemory_db_path() -> std::path::PathBuf {
    Path::new(&current_config().config_dir)
        .join("rmemory")
        .join("slice-memories.db")
}

fn open_rmemory_db() -> Result<Connection, String> {
    let path = rmemory_db_path();
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let conn = Connection::open(&path).map_err(|e| e.to_string())?;
    let _ = conn.execute_batch(
        "PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=5000;",
    );
    conn.execute_batch(RMEMORY_SCHEMA)
        .map_err(|e| e.to_string())?;
    Ok(conn)
}

#[derive(Clone)]
struct RmAtomic {
    storage_id: String,
    logical_id: String,
    scope: String,
    project_id: Option<String>,
    content: String,
    metadata: Value,
    created_ms: i64,
    updated_ms: i64,
}

fn rm_atomic_from_row(row: &rusqlite::Row) -> rusqlite::Result<RmAtomic> {
    let meta_raw = row.get::<_, String>(5).unwrap_or_default();
    Ok(RmAtomic {
        storage_id: row.get::<_, String>(0)?,
        logical_id: row.get::<_, String>(1).unwrap_or_default(),
        scope: row.get::<_, String>(2).unwrap_or_default(),
        project_id: row.get::<_, Option<String>>(3).ok().flatten(),
        content: row.get::<_, String>(4).unwrap_or_default(),
        metadata: serde_json::from_str(&meta_raw).unwrap_or(Value::Null),
        created_ms: row.get::<_, i64>(6).unwrap_or(0),
        updated_ms: row.get::<_, i64>(7).unwrap_or(0),
    })
}

const RM_ATOMIC_COLS: &str =
    "storage_id, logical_id, scope, project_id, content, metadata_json, created_ms, updated_ms";

fn rm_storage_id(logical_id: &str, scope: &str, project_id: Option<&str>) -> String {
    match (scope, project_id) {
        ("project", Some(pid)) => format!("{pid}:{logical_id}"),
        _ => logical_id.to_string(),
    }
}

fn rm_find_atomic(
    conn: &Connection,
    logical_id: &str,
    scope: &str,
    project_id: &str,
) -> Option<RmAtomic> {
    let candidates: Vec<String> = if scope == "project" {
        vec![
            rm_storage_id(logical_id, "project", Some(project_id)),
            logical_id.to_string(),
        ]
    } else {
        vec![logical_id.to_string()]
    };
    let mut seen: Vec<String> = Vec::new();
    for storage_id in candidates {
        if seen.contains(&storage_id) {
            continue;
        }
        seen.push(storage_id.clone());
        let found = conn
            .query_row(
                &format!("SELECT {RM_ATOMIC_COLS} FROM rmemory_atomic WHERE storage_id = ?1"),
                rusqlite::params![storage_id],
                rm_atomic_from_row,
            )
            .ok();
        if let Some(row) = found {
            let meta_scope = row
                .metadata
                .get("scope")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let meta_pid = row
                .metadata
                .get("projectId")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let matches = if scope == "global" {
                meta_scope == "global"
            } else {
                meta_scope == "project" && meta_pid == project_id
            };
            if matches {
                return Some(row);
            }
        }
    }
    None
}

fn rm_upsert_atomic(
    conn: &Connection,
    storage_id: &str,
    logical_id: &str,
    scope: &str,
    project_id: Option<&str>,
    content: &str,
    metadata: &Value,
    now_ms: i64,
) -> Result<(), String> {
    let existing_created: Option<i64> = conn
        .query_row(
            "SELECT created_ms FROM rmemory_atomic WHERE storage_id = ?1",
            rusqlite::params![storage_id],
            |r| r.get::<_, i64>(0),
        )
        .ok();
    conn.execute(
        "INSERT INTO rmemory_atomic (storage_id, logical_id, scope, project_id, content, metadata_json, created_ms, updated_ms) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8) ON CONFLICT(storage_id) DO UPDATE SET logical_id = excluded.logical_id, scope = excluded.scope, project_id = excluded.project_id, content = excluded.content, metadata_json = excluded.metadata_json, updated_ms = excluded.updated_ms",
        rusqlite::params![
            storage_id,
            logical_id,
            scope,
            project_id,
            content,
            metadata.to_string(),
            existing_created.unwrap_or(now_ms),
            now_ms,
        ],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

fn rm_scoped_rows(conn: &Connection, project_id: &str) -> Vec<RmAtomic> {
    let mut out: Vec<RmAtomic> = Vec::new();
    if let Ok(mut stmt) = conn.prepare(&format!(
        "SELECT {RM_ATOMIC_COLS} FROM rmemory_atomic WHERE scope = 'global' OR (scope = 'project' AND project_id = ?1)"
    )) {
        if let Ok(mut rows) = stmt.query(rusqlite::params![project_id]) {
            while let Ok(Some(r)) = rows.next() {
                if let Ok(a) = rm_atomic_from_row(r) {
                    out.push(a);
                }
            }
        }
    }
    out
}

fn rm_clean_str(v: Option<&Value>, max: usize) -> Option<String> {
    let s = v.and_then(|x| x.as_str())?;
    let cleaned: String = s.trim().chars().take(max).collect();
    if cleaned.is_empty() {
        None
    } else {
        Some(cleaned)
    }
}

struct RmMetaInput {
    memory_id: String,
    memory_type: Option<String>,
    scope: String,
    project_id: Option<String>,
    session_id: Option<String>,
    task_id: Option<String>,
    source: String,
    agent_tier: Option<String>,
    created_at: Option<String>,
    validation_status: Option<String>,
    existing: Option<Value>,
}

/// Port of createMemoryRecordMetadata for the fields the slice writes.
fn rm_create_metadata(input: &RmMetaInput, now_iso: &str) -> Result<Value, String> {
    let memory_id_raw = input.memory_id.trim();
    if memory_id_raw.is_empty() {
        return Err("memoryId must be a non-empty identifier".to_string());
    }
    if memory_id_raw.chars().count() > 160 {
        return Err("memoryId must not exceed 160 characters".to_string());
    }
    let memory_id = memory_id_raw.to_string();
    if input.scope != "global" && input.scope != "project" {
        return Err("scope must be either global or project".to_string());
    }
    let project_id: Option<String> = match &input.project_id {
        None => None,
        Some(p) => {
            let t = p.trim();
            if t.is_empty() {
                return Err("projectId must be a non-empty identifier".to_string());
            }
            if t.chars().count() > 128 {
                return Err("projectId must not exceed 128 characters".to_string());
            }
            Some(t.to_string())
        }
    };
    if input.scope == "project" && project_id.is_none() {
        return Err("projectId is required for project-scoped memory".to_string());
    }
    let source_clean: String = input.source.trim().chars().take(80).collect();
    if source_clean.is_empty() {
        return Err("source must be a non-empty provenance label".to_string());
    }
    let existing = input.existing.clone().unwrap_or(Value::Null);
    let ex = |key: &str| existing.get(key);
    let created_at = input
        .created_at
        .as_deref()
        .and_then(iso_canonical)
        .or_else(|| ex("createdAt").and_then(|v| v.as_str()).and_then(iso_canonical))
        .unwrap_or_else(|| now_iso.to_string());
    let memory_type = input
        .memory_type
        .as_deref()
        .map(|s| s.trim().chars().take(64).collect::<String>())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "fact".to_string());
    let session_id = input
        .session_id
        .as_deref()
        .map(|s| s.trim().chars().take(128).collect::<String>())
        .filter(|s| !s.is_empty());
    let task_id = input
        .task_id
        .as_deref()
        .map(|s| s.trim().chars().take(128).collect::<String>())
        .filter(|s| !s.is_empty());
    let agent_tier = input
        .agent_tier
        .as_deref()
        .map(|s| s.trim().chars().take(40).collect::<String>())
        .filter(|s| !s.is_empty());
    let validation_status = match input.validation_status.as_deref() {
        Some(v @ ("unverified" | "candidate" | "verified" | "stale" | "rejected")) => v.to_string(),
        _ => "unverified".to_string(),
    };
    let retention_class = ex("retentionClass")
        .and_then(|v| v.as_str())
        .filter(|s| {
            matches!(
                *s,
                "durable" | "temporary" | "environment" | "decision" | "task-summary" | "superseded"
            )
        })
        .map(|s| s.to_string());
    let review_state = ex("reviewState")
        .and_then(|v| v.as_str())
        .filter(|s| matches!(*s, "unreviewed" | "reviewed" | "quarantined"))
        .unwrap_or("unreviewed")
        .to_string();
    let lifecycle_state = ex("lifecycleState")
        .and_then(|v| v.as_str())
        .filter(|s| matches!(*s, "active" | "conflicted" | "superseded" | "expired"))
        .unwrap_or("active")
        .to_string();
    let mut m = serde_json::Map::new();
    m.insert("schemaVersion".to_string(), Value::Number(1.into()));
    m.insert("memoryId".to_string(), Value::String(memory_id));
    m.insert("type".to_string(), Value::String("memory".to_string()));
    m.insert("memoryType".to_string(), Value::String(memory_type));
    m.insert("scope".to_string(), Value::String(input.scope.clone()));
    if input.scope == "project" {
        if let Some(pid) = project_id {
            m.insert("projectId".to_string(), Value::String(pid));
        }
    }
    if let Some(s) = &session_id {
        m.insert("sessionId".to_string(), Value::String(s.clone()));
    }
    if let Some(t) = &task_id {
        m.insert("taskId".to_string(), Value::String(t.clone()));
    }
    m.insert("createdAt".to_string(), Value::String(created_at));
    m.insert("updatedAt".to_string(), Value::String(now_iso.to_string()));
    m.insert(
        "validationStatus".to_string(),
        Value::String(validation_status),
    );
    m.insert("reviewState".to_string(), Value::String(review_state));
    m.insert(
        "lifecycleState".to_string(),
        Value::String(lifecycle_state),
    );
    if let Some(rc) = retention_class {
        m.insert("retentionClass".to_string(), Value::String(rc));
    }
    if let Some(ak) = rm_clean_str(ex("assertionKey"), 160) {
        m.insert("assertionKey".to_string(), Value::String(ak));
    }
    for key in ["lastVerifiedAt", "expiresAt", "reviewedAt"] {
        if let Some(ts) = ex(key)
            .and_then(|v| v.as_str())
            .and_then(iso_canonical)
        {
            m.insert(key.to_string(), Value::String(ts));
        }
    }
    if let Some(rb) = rm_clean_str(ex("reviewedBy"), 128) {
        m.insert("reviewedBy".to_string(), Value::String(rb));
    }
    if let Some(qr) = rm_clean_str(ex("quarantineReason"), 240) {
        m.insert("quarantineReason".to_string(), Value::String(qr));
    }
    if let Some(Value::Array(items)) = ex("conflictWithMemoryIds") {
        let mut ids: Vec<String> = Vec::new();
        for item in items {
            if let Some(s) = item.as_str() {
                let c: String = s.trim().chars().take(160).collect();
                if !c.is_empty() && !ids.contains(&c) {
                    ids.push(c);
                }
            }
        }
        ids.truncate(20);
        if !ids.is_empty() {
            m.insert(
                "conflictWithMemoryIds".to_string(),
                Value::Array(ids.into_iter().map(Value::String).collect()),
            );
        }
    }
    for key in ["conflictDetectedAt"] {
        if let Some(ts) = ex(key)
            .and_then(|v| v.as_str())
            .and_then(iso_canonical)
        {
            m.insert(key.to_string(), Value::String(ts));
        }
    }
    if let Some(v) = rm_clean_str(ex("conflictDetectedBy"), 128) {
        m.insert("conflictDetectedBy".to_string(), Value::String(v));
    }
    if let Some(v) = rm_clean_str(ex("conflictReason"), 240) {
        m.insert("conflictReason".to_string(), Value::String(v));
    }
    for key in ["supersedesMemoryId", "supersededByMemoryId"] {
        if let Some(v) = rm_clean_str(ex(key), 160) {
            m.insert(key.to_string(), Value::String(v));
        }
    }
    if let Some(ts) = ex("supersededAt")
        .and_then(|v| v.as_str())
        .and_then(iso_canonical)
    {
        m.insert("supersededAt".to_string(), Value::String(ts));
    }
    if let Some(n) = ex("revisionNumber").and_then(|v| v.as_i64()) {
        if (1..=100_000).contains(&n) {
            m.insert("revisionNumber".to_string(), Value::Number(n.into()));
        }
    }
    let mut prov = serde_json::Map::new();
    prov.insert("source".to_string(), Value::String(source_clean));
    if let Some(at) = agent_tier {
        prov.insert("agentTier".to_string(), Value::String(at));
    }
    let prov_session = session_id
        .clone()
        .or_else(|| rm_clean_str(ex("sessionId"), 128))
        .or_else(|| {
            ex("provenance")
                .and_then(|p| p.get("sessionId"))
                .and_then(|v| v.as_str())
                .map(|s| s.trim().chars().take(128).collect::<String>())
                .filter(|s| !s.is_empty())
        });
    if let Some(ps) = prov_session {
        prov.insert("sessionId".to_string(), Value::String(ps));
    }
    let prov_task = task_id
        .clone()
        .or_else(|| rm_clean_str(ex("taskId"), 128))
        .or_else(|| {
            ex("provenance")
                .and_then(|p| p.get("taskId"))
                .and_then(|v| v.as_str())
                .map(|s| s.trim().chars().take(128).collect::<String>())
                .filter(|s| !s.is_empty())
        });
    if let Some(pt) = prov_task {
        prov.insert("taskId".to_string(), Value::String(pt));
    }
    m.insert("provenance".to_string(), Value::Object(prov));
    Ok(Value::Object(m))
}

fn rm_safe_metadata(meta: &Value) -> Value {
    let get = |k: &str| meta.get(k);
    let mut out = serde_json::Map::new();
    let put_str = |out: &mut serde_json::Map<String, Value>, key: &str, v: Option<&Value>, cap: usize| {
        if let Some(Value::String(s)) = v {
            let cut: String = s.chars().take(cap).collect();
            out.insert(key.to_string(), Value::String(cut));
        }
    };
    if let Some(v) = get("schemaVersion") {
        out.insert("schemaVersion".to_string(), v.clone());
    }
    put_str(&mut out, "memoryId", get("memoryId"), 160);
    put_str(&mut out, "memoryType", get("memoryType"), usize::MAX);
    put_str(&mut out, "scope", get("scope"), usize::MAX);
    put_str(&mut out, "projectId", get("projectId"), usize::MAX);
    put_str(&mut out, "sessionId", get("sessionId"), 128);
    put_str(&mut out, "taskId", get("taskId"), 128);
    put_str(&mut out, "createdAt", get("createdAt"), usize::MAX);
    put_str(&mut out, "updatedAt", get("updatedAt"), usize::MAX);
    put_str(&mut out, "validationStatus", get("validationStatus"), usize::MAX);
    put_str(&mut out, "reviewState", get("reviewState"), usize::MAX);
    put_str(&mut out, "lifecycleState", get("lifecycleState"), usize::MAX);
    put_str(&mut out, "retentionClass", get("retentionClass"), usize::MAX);
    put_str(&mut out, "assertionKey", get("assertionKey"), 160);
    put_str(&mut out, "lastVerifiedAt", get("lastVerifiedAt"), usize::MAX);
    put_str(&mut out, "expiresAt", get("expiresAt"), usize::MAX);
    put_str(&mut out, "reviewedAt", get("reviewedAt"), usize::MAX);
    put_str(&mut out, "reviewedBy", get("reviewedBy"), 128);
    put_str(&mut out, "quarantineReason", get("quarantineReason"), 240);
    if let Some(Value::Array(items)) = get("conflictWithMemoryIds") {
        out.insert(
            "conflictWithMemoryIds".to_string(),
            Value::Array(items.iter().take(20).cloned().collect()),
        );
    }
    put_str(&mut out, "conflictDetectedAt", get("conflictDetectedAt"), usize::MAX);
    put_str(&mut out, "conflictDetectedBy", get("conflictDetectedBy"), 128);
    put_str(&mut out, "conflictReason", get("conflictReason"), 240);
    put_str(&mut out, "supersedesMemoryId", get("supersedesMemoryId"), 160);
    put_str(&mut out, "supersededByMemoryId", get("supersededByMemoryId"), 160);
    put_str(&mut out, "supersededAt", get("supersededAt"), usize::MAX);
    if let Some(v) = get("revisionNumber") {
        out.insert("revisionNumber".to_string(), v.clone());
    }
    put_str(&mut out, "mappedFromLegacyId", get("mappedFromLegacyId"), 160);
    put_str(&mut out, "mappedAt", get("mappedAt"), usize::MAX);
    put_str(&mut out, "mappingReason", get("mappingReason"), 200);
    if let Some(Value::Array(items)) = get("evidence") {
        let kept: Vec<Value> = items
            .iter()
            .take(10)
            .filter_map(|item| {
                let id = item.get("id")?.as_str()?;
                let kind = item.get("kind")?.as_str()?;
                let mut e = serde_json::Map::new();
                e.insert(
                    "id".to_string(),
                    Value::String(id.chars().take(160).collect()),
                );
                e.insert(
                    "kind".to_string(),
                    Value::String(kind.chars().take(24).collect()),
                );
                if let Some(Value::String(st)) = item.get("status") {
                    e.insert(
                        "status".to_string(),
                        Value::String(st.chars().take(32).collect()),
                    );
                }
                Some(Value::Object(e))
            })
            .collect();
        out.insert("evidence".to_string(), Value::Array(kept));
    }
    if let Some(prov) = get("provenance") {
        let src = prov.get("source").and_then(|v| v.as_str());
        let tier = prov.get("agentTier").and_then(|v| v.as_str());
        let sess = prov.get("sessionId").and_then(|v| v.as_str());
        let task = prov.get("taskId").and_then(|v| v.as_str());
        if src.is_some() || tier.is_some() || sess.is_some() || task.is_some() {
            let mut p = serde_json::Map::new();
            if let Some(s) = src {
                p.insert("source".to_string(), Value::String(s.to_string()));
            }
            if let Some(s) = tier {
                p.insert("agentTier".to_string(), Value::String(s.to_string()));
            }
            if let Some(s) = sess {
                p.insert("sessionId".to_string(), Value::String(s.to_string()));
            }
            if let Some(s) = task {
                p.insert("taskId".to_string(), Value::String(s.to_string()));
            }
            out.insert("provenance".to_string(), Value::Object(p));
        }
    }
    Value::Object(out)
}

fn rm_infer_retention(meta: &Value) -> Option<&'static str> {
    if let Some(rc) = meta.get("retentionClass").and_then(|v| v.as_str()) {
        return match rc {
            "durable" => Some("durable"),
            "temporary" => Some("temporary"),
            "environment" => Some("environment"),
            "decision" => Some("decision"),
            "task-summary" => Some("task-summary"),
            "superseded" => Some("superseded"),
            _ => None,
        };
    }
    let ty = meta
        .get("memoryType")
        .or_else(|| meta.get("type"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_lowercase();
    let has = |needles: &[&str]| needles.iter().any(|n| ty.contains(n));
    if has(&["preference", "convention", "persona", "stable", "durable"]) {
        return Some("durable");
    }
    if has(&["temporary", "incident", "deadline", "ephemeral", "short-lived", "shortlived", "short lived"]) {
        return Some("temporary");
    }
    if has(&["environment", "runtime", "deployment", "version", "host-state", "host state"]) {
        return Some("environment");
    }
    if has(&["decision", "architecture", "project-decision", "project decision"]) {
        return Some("decision");
    }
    if has(&["task-summary", "task summary"]) {
        return Some("task-summary");
    }
    None
}

/// Returns (should_inject, state, age_days).
fn rm_assess_freshness(meta: &Value, now_ms: i64) -> (bool, &'static str, Option<i64>) {
    let retention = rm_infer_retention(meta);
    let lifecycle = meta
        .get("lifecycleState")
        .and_then(|v| v.as_str())
        .unwrap_or("active");
    let validation = meta
        .get("validationStatus")
        .and_then(|v| v.as_str())
        .unwrap_or("unverified");
    let review = meta
        .get("reviewState")
        .and_then(|v| v.as_str())
        .unwrap_or("unreviewed");
    let expires_ms = meta
        .get("expiresAt")
        .and_then(|v| v.as_str())
        .and_then(iso_parse_ms);
    let has_conflicts = meta
        .get("conflictWithMemoryIds")
        .and_then(|v| v.as_array())
        .map(|a| !a.is_empty())
        .unwrap_or(false);
    if review == "quarantined" {
        return (false, "quarantined", None);
    }
    if lifecycle == "superseded"
        || meta.get("supersededByMemoryId").is_some()
        || retention == Some("superseded")
    {
        return (false, "superseded", None);
    }
    if lifecycle == "conflicted" || has_conflicts {
        return (false, "conflicted", None);
    }
    if lifecycle == "expired" || expires_ms.map(|e| e <= now_ms).unwrap_or(false) {
        return (false, "expired", None);
    }
    if validation == "rejected" {
        return (false, "rejected", None);
    }
    if validation == "stale" {
        return (false, "stale", None);
    }
    let max_age_days: Option<i64> = match retention {
        Some("temporary") => Some(7),
        Some("environment") => Some(30),
        Some("decision") => Some(180),
        Some("task-summary") => Some(30),
        _ => None,
    };
    let anchor = meta
        .get("lastVerifiedAt")
        .and_then(|v| v.as_str())
        .and_then(iso_parse_ms)
        .or_else(|| {
            meta.get("updatedAt")
                .and_then(|v| v.as_str())
                .and_then(iso_parse_ms)
        })
        .or_else(|| {
            meta.get("createdAt")
                .and_then(|v| v.as_str())
                .and_then(iso_parse_ms)
        });
    if let (Some(max_days), Some(anchor_ms)) = (max_age_days, anchor) {
        let age_ms = (now_ms - anchor_ms).max(0);
        let age_days = age_ms / 86_400_000;
        if age_ms > max_days * 86_400_000 {
            return (false, "stale", Some(age_days));
        }
        if validation == "unverified" || validation == "candidate" {
            return (true, "unverified", Some(age_days));
        }
        return (true, "fresh", Some(age_days));
    }
    if validation == "unverified" || validation == "candidate" {
        return (true, "unverified", None);
    }
    (true, "fresh", None)
}

fn rm_scoped_identity(meta: &Value) -> Option<String> {
    match meta.get("scope").and_then(|v| v.as_str()) {
        Some("global") => Some("global".to_string()),
        Some("project") => {
            let pid = meta.get("projectId").and_then(|v| v.as_str())?.trim();
            if pid.is_empty() {
                None
            } else {
                Some(format!("project:{pid}"))
            }
        }
        _ => None,
    }
}

fn rm_normalized_assertion(content: &str) -> String {
    let stripped = rm_strip_scope_prefix(content);
    let mut out = String::with_capacity(stripped.len());
    let mut last_ws = false;
    for ch in stripped.chars() {
        if ch.is_whitespace() {
            if !last_ws {
                out.push(' ');
            }
            last_ws = true;
        } else {
            out.extend(ch.to_lowercase());
            last_ws = false;
        }
    }
    out.trim().to_string()
}

fn rm_strip_scope_prefix(content: &str) -> &str {
    let lower_start: String = content.chars().take(9).collect::<String>().to_lowercase();
    if lower_start.starts_with("[global]") {
        return content[8..].trim_start();
    }
    if content.starts_with('[') {
        if let Some(end) = content.find(']') {
            let inside = &content[1..end];
            if inside.to_lowercase().starts_with("project") {
                return content[end + 1..].trim_start();
            }
        }
    }
    content
}

/// Returns conflict tuples (assertionKey, scopeKey, idA, idB).
fn rm_detect_conflicts(records: &[(String, String, Value)]) -> Vec<(String, String, String, String)> {
    let mut groups: Vec<(String, String, Vec<(String, String, Value)>)> = Vec::new();
    for (id, content, meta) in records {
        let assertion_key = meta
            .get("assertionKey")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string();
        let scope_key = rm_scoped_identity(meta);
        if assertion_key.is_empty() || scope_key.is_none() || id.is_empty() {
            continue;
        }
        if meta.get("reviewState").and_then(|v| v.as_str()) == Some("quarantined") {
            continue;
        }
        if meta.get("lifecycleState").and_then(|v| v.as_str()) == Some("superseded") {
            continue;
        }
        let scope_key = scope_key.unwrap();
        match groups
            .iter_mut()
            .find(|(sk, ak, _)| sk == &scope_key && ak == &assertion_key)
        {
            Some((_, _, items)) => items.push((id.clone(), content.clone(), meta.clone())),
            None => groups.push((
                scope_key.clone(),
                assertion_key.clone(),
                vec![(id.clone(), content.clone(), meta.clone())],
            )),
        }
    }
    let mut out: Vec<(String, String, String, String)> = Vec::new();
    for (scope_key, assertion_key, items) in &groups {
        let mut reps: Vec<(String, String)> = Vec::new();
        for (id, content, _) in items {
            let norm = rm_normalized_assertion(content);
            if !reps.iter().any(|(_, n)| n == &norm) {
                reps.push((id.clone(), norm));
            }
        }
        for i in 0..reps.len() {
            for j in (i + 1)..reps.len() {
                if reps[i].0 != reps[j].0 {
                    out.push((
                        assertion_key.clone(),
                        scope_key.clone(),
                        reps[i].0.clone(),
                        reps[j].0.clone(),
                    ));
                }
            }
        }
    }
    out
}

fn rm_arg_string(args: &Value, key: &str) -> String {
    team_arg_string(args, key)
}

fn rm_arg_i64(args: &Value, key: &str) -> Option<i64> {
    team_arg_i64(args, key)
}

fn rm_arg_f64(args: &Value, key: &str) -> Option<f64> {
    args.get(key).and_then(|v| v.as_f64())
}

fn rm_truncate8000(content: &str) -> String {
    let truncated: String = if content.chars().count() > 8000 {
        let head: String = content.chars().take(8000).collect();
        format!("{head}... [truncated]")
    } else {
        content.to_string()
    };
    redact_memory_secrets(&truncated)
}

fn rm_tier_name(req: &TurnRequest) -> &'static str {
    if req.subagent.is_some() {
        "subagent"
    } else {
        "single"
    }
}

fn rm_primary_gate(req: &TurnRequest, message: String) -> Option<(String, bool)> {
    if req.subagent.is_some() {
        Some((message, false))
    } else {
        None
    }
}

fn rm_ask(req: &TurnRequest, question: &str) -> Option<String> {
    let options = vec!["Yes".to_string(), "No".to_string()];
    request_question(&req.session_id, &req.workspace, question, &options)
}

fn rm_safe_error(message: &str) -> String {
    let lower = message.to_lowercase();
    let any = |needles: &[&str]| needles.iter().any(|n| lower.contains(n));
    if any(&["api key", "api-key", "apikey", "401", "403", "unauthorized", "unauthorised", "forbidden"]) {
        "Embedding provider authentication or authorization failed.".to_string()
    } else if any(&["embedding", "embed", "model", "dimension", "vector", "pipeline"]) {
        "Embedding model health check failed.".to_string()
    } else if any(&["database", "sqlite", "sql", "migration", "file", "index"]) {
        "Memory index initialization or migration failed.".to_string()
    } else {
        "RMemory initialization failed.".to_string()
    }
}

fn rm_derived_settings() -> (bool, String, String, i64) {
    let settings = load_model_config_json()
        .get("settings")
        .cloned()
        .unwrap_or(Value::Null);
    let enabled = match settings.get("enableRmemory") {
        Some(Value::Bool(b)) => *b,
        _ => true,
    };
    let provider_raw = settings
        .get("rmemoryEmbeddingProvider")
        .and_then(|v| v.as_str())
        .unwrap_or("local")
        .to_string();
    let mut model = settings
        .get("rmemoryEmbeddingModel")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());
    let mut dims = settings
        .get("rmemoryEmbeddingDimensions")
        .and_then(|v| {
            v.as_i64()
                .or_else(|| v.as_f64().map(|f| f.trunc() as i64))
        });
    if provider_raw == "local" {
        let bad = match &model {
            None => true,
            Some(m) => m.starts_with("text-embedding-"),
        };
        if bad {
            model = Some("onnx-community/embeddinggemma-300m-ONNX".to_string());
            dims = Some(768);
        }
    } else if provider_raw == "openai" {
        let bad = match &model {
            None => true,
            Some(m) => m.contains("Xenova"),
        };
        if bad {
            model = Some("text-embedding-3-small".to_string());
            dims = Some(1536);
        }
    }
    let provider = if provider_raw == "openai" {
        "openai".to_string()
    } else {
        "local".to_string()
    };
    let model_name = model.unwrap_or_else(|| {
        if provider == "openai" {
            "text-embedding-3-small".to_string()
        } else {
            "onnx-community/embeddinggemma-300m-ONNX".to_string()
        }
    });
    let dimensions = dims.unwrap_or(768);
    (enabled, provider, model_name, dimensions)
}

fn rm_diagnostics(index_ready: bool, degraded: bool, migration: &str, error: Option<String>) -> Value {
    let (enabled, provider, model_name, dimensions) = rm_derived_settings();
    serde_json::json!({
        "enabled": enabled,
        "provider": provider,
        "modelName": model_name,
        "dimensions": dimensions,
        "indexReady": index_ready && !degraded,
        "initializationState": if degraded { "degraded" } else if index_ready { "ready" } else { "not_initialized" },
        "migrationStatus": migration,
        "degraded": degraded,
        "retryAvailable": degraded,
        "error": error,
    })
}

fn rm_status_value() -> Value {
    let existed_before = rmemory_db_path().exists();
    match open_rmemory_db() {
        Ok(_) => {
            let migration = if existed_before { "current" } else { "not_checked" };
            let mut diag = rm_diagnostics(true, false, migration, None);
            if let Value::Object(map) = &mut diag {
                map.insert("performance".to_string(), rm_perf_snapshot());
            }
            diag
        }
        Err(_) => serde_json::json!({
            "initializationState": "degraded",
            "degraded": true,
            "retryAvailable": true,
            "error": "RMemory diagnostics could not be read safely.",
        }),
    }
}

fn execute_rmemory_status() -> (String, bool) {
    (
        serde_json::to_string_pretty(&rm_status_value()).unwrap_or_else(|_| "{}".to_string()),
        false,
    )
}

fn execute_rmemory_retry(req: &TurnRequest) -> (String, bool) {
    if let Some(msg) = rm_primary_gate(
        req,
        "Error: rmemory_retry is restricted to the primary agent tier; subagents are read-only."
            .to_string(),
    ) {
        return msg;
    }
    let existed_before = rmemory_db_path().exists();
    match open_rmemory_db() {
        Ok(_) => {
            let migration = if existed_before { "current" } else { "not_checked" };
            let diag = rm_diagnostics(true, false, migration, None);
            (
                serde_json::to_string_pretty(&diag).unwrap_or_else(|_| "{}".to_string()),
                false,
            )
        }
        Err(e) => (format!("Memory retry failed: {e}."), false),
    }
}

fn rm_strip_prefix_re(content: &str) -> &str {
    rm_strip_scope_prefix(content)
}

fn execute_rmemory_save(req: &TurnRequest, args: &Value) -> (String, bool) {
    if req.subagent.is_some() {
        return (
            "Error: rmemory_save is restricted to the primary agent tier; subagents are read-only. Current tier: subagent. Return findings to the parent agent and let it decide what to persist."
                .to_string(),
            false,
        );
    }
    let id = rm_arg_string(args, "id");
    let raw_content = rm_arg_string(args, "content");
    let memory_type = {
        let t = rm_arg_string(args, "type");
        if t.is_empty() { None } else { Some(t) }
    };
    let scope = if rm_arg_string(args, "scope") == "global" {
        "global"
    } else {
        "project"
    };
    let project_id = rmemory_project_id(&req.workspace);
    let prefix = if scope == "global" {
        "[global] ".to_string()
    } else {
        format!("[project:{project_id}] ")
    };
    let stripped = rm_strip_prefix_re(&raw_content);
    let content = format!("{prefix}{stripped}");
    let now_ms = now_ms_i64();
    let now_iso = iso_from_ms(now_ms);
    let mut existing = serde_json::Map::new();
    if let Some(Value::String(ak)) = args.get("assertionKey") {
        let trimmed: String = ak.trim().chars().take(160).collect();
        if !trimmed.is_empty() {
            existing.insert("assertionKey".to_string(), Value::String(trimmed));
        }
    }
    if let Some(Value::String(rc)) = args.get("retentionClass") {
        existing.insert("retentionClass".to_string(), Value::String(rc.clone()));
    }
    if let Some(Value::String(ea)) = args.get("expiresAt") {
        existing.insert("expiresAt".to_string(), Value::String(ea.clone()));
    }
    let meta_input = RmMetaInput {
        memory_id: id.clone(),
        memory_type,
        scope: scope.to_string(),
        project_id: if scope == "project" {
            Some(project_id.clone())
        } else {
            None
        },
        session_id: Some(req.session_id.clone()),
        task_id: None,
        source: "rmemory_save".to_string(),
        agent_tier: Some("single".to_string()),
        created_at: None,
        validation_status: None,
        existing: Some(Value::Object(existing)),
    };
    let run = (|| -> Result<String, String> {
        let meta = rm_create_metadata(&meta_input, &now_iso)?;
        let content_final = rm_truncate8000(&content);
        let conn = open_rmemory_db()?;
        let storage_id = rm_storage_id(
            &id,
            scope,
            if scope == "project" {
                Some(project_id.as_str())
            } else {
                None
            },
        );
        rm_upsert_atomic(
            &conn,
            &storage_id,
            &id,
            scope,
            if scope == "project" {
                Some(project_id.as_str())
            } else {
                None
            },
            &content_final,
            &meta,
            now_ms,
        )?;
        Ok(now_iso.clone())
    })();
    match run {
        Ok(updated) => (
            format!("Memory saved successfully ({scope} scope). ID: {id}, updated at: {updated}"),
            false,
        ),
        Err(e) => (
            format!("Failed to save memory: {e}. Make sure RMemory is initialized."),
            false,
        ),
    }
}

fn rm_query_terms(query: &str) -> Vec<String> {
    query
        .to_lowercase()
        .split_whitespace()
        .map(|t| t.trim_matches(|c: char| !c.is_alphanumeric()).to_string())
        .filter(|t| !t.is_empty())
        .collect()
}

fn rm_score_row(row: &RmAtomic, terms: &[String]) -> i64 {
    if terms.is_empty() {
        return 0;
    }
    let haystack = format!("{} {}", row.logical_id, row.content).to_lowercase();
    terms.iter().filter(|t| haystack.contains(t.as_str())).count() as i64
}

fn execute_rmemory_search(req: &TurnRequest, args: &Value) -> (String, bool) {
    let query = rm_arg_string(args, "query");
    let limit_tool: i64 = match rm_arg_f64(args, "limit") {
        Some(f) if f > 0.0 => f.trunc() as i64,
        _ => 5,
    };
    let project_id = rmemory_project_id(&req.workspace);
    let started = now_ms_i64();
    let conn = match open_rmemory_db() {
        Ok(c) => c,
        Err(e) => {
            return (
                format!("Memory search failed: {e}. Make sure the RMemory system is initialized."),
                false,
            )
        }
    };
    let pool_cap = (limit_tool * 2).clamp(1, 50) as usize;
    let terms = rm_query_terms(&query);
    let mut scored: Vec<(i64, RmAtomic)> = rm_scoped_rows(&conn, &project_id)
        .into_iter()
        .map(|r| (rm_score_row(&r, &terms), r))
        .filter(|(s, _)| *s > 0)
        .collect();
    scored.sort_by(|a, b| {
        b.0.cmp(&a.0)
            .then_with(|| b.1.updated_ms.cmp(&a.1.updated_ms))
    });
    scored.truncate(pool_cap);
    let pool: Vec<RmAtomic> = scored.into_iter().map(|(_, r)| r).collect();
    if pool.is_empty() {
        rm_record_search(now_ms_i64() - started, 0, false);
        return ("No memories found matching the query.".to_string(), false);
    }
    let conflict_records: Vec<(String, String, Value)> = pool
        .iter()
        .map(|r| (r.logical_id.clone(), r.content.clone(), r.metadata.clone()))
        .collect();
    let conflicts = rm_detect_conflicts(&conflict_records);
    let conflicting_ids: Vec<String> = conflicts
        .iter()
        .flat_map(|(_, _, a, b)| vec![a.clone(), b.clone()])
        .collect();
    let now = now_ms_i64();
    let eligible: Vec<&RmAtomic> = pool
        .iter()
        .filter(|r| {
            !conflicting_ids.contains(&r.logical_id)
                && rm_assess_freshness(&r.metadata, now).0
        })
        .collect();
    let withheld = pool.len() - eligible.len();
    let items: Vec<&&RmAtomic> = eligible
        .iter()
        .take(limit_tool.max(0) as usize)
        .collect();
    rm_record_search(now_ms_i64() - started, items.len() as i64, false);
    if items.is_empty() {
        if withheld > 0 {
            return (
                format!(
                    "No eligible current memories matched the query; {} scoped record(s) were withheld, including {} explicit same-key conflict pair(s). Inspect the records and use rmemory_review before relying on either assertion.",
                    withheld,
                    conflicts.len()
                ),
                false,
            );
        }
        return (
            "No workspace memories found matching the query.".to_string(),
            false,
        );
    }
    let rendered: Vec<String> = items
        .iter()
        .map(|item| {
            let meta = &item.metadata;
            let loose = |k: &str| -> Option<String> {
                meta.get(k).and_then(|v| match v {
                    Value::String(s) => Some(s.clone()),
                    Value::Number(n) => Some(n.to_string()),
                    Value::Bool(b) => Some(b.to_string()),
                    _ => None,
                })
            };
            let provenance_source = meta
                .get("provenance")
                .and_then(|p| p.get("source"))
                .and_then(|v| v.as_str())
                .map(|s| s.to_string());
            let details = [
                loose("scope").map(|v| format!("scope={v}")),
                loose("projectId").map(|v| format!("projectId={v}")),
                loose("schemaVersion").map(|v| format!("schemaVersion={v}")),
                loose("validationStatus").map(|v| format!("validation={v}")),
                loose("updatedAt").map(|v| format!("updatedAt={v}")),
                provenance_source.map(|v| format!("source={v}")),
            ]
            .into_iter()
            .flatten()
            .collect::<Vec<_>>()
            .join(", ");
            let typ = meta
                .get("memoryType")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .unwrap_or("memory");
            if details.is_empty() {
                format!("- [{typ}] {}", item.content)
            } else {
                format!("- [{typ}] {} (metadata: {})", item.content, details)
            }
        })
        .collect();
    let body = rendered.join("\n");
    if withheld > 0 {
        (
            format!(
                "{}\n\n[Recall quality] {} scoped record(s) were withheld due to stale/expired/rejected/superseded/quarantined state or {} explicit same-key conflict pair(s).",
                body,
                withheld,
                conflicts.len()
            ),
            false,
        )
    } else {
        (body, false)
    }
}

fn execute_rmemory_inspect(req: &TurnRequest, args: &Value) -> (String, bool) {
    let id = rm_arg_string(args, "id");
    let id = id.trim().to_string();
    if id.is_empty() {
        return ("Error: memory id is required.".to_string(), false);
    }
    let scope = if rm_arg_string(args, "scope") == "global" {
        "global"
    } else {
        "project"
    };
    let project_id = rmemory_project_id(&req.workspace);
    let conn = match open_rmemory_db() {
        Ok(c) => c,
        Err(e) => return (format!("Memory inspection failed: {e}."), false),
    };
    match rm_find_atomic(&conn, &id, scope, &project_id) {
        None => (
            format!("No {}-scope memory found for ID: {}", scope, id),
            false,
        ),
        Some(row) => (
            serde_json::to_string_pretty(&serde_json::json!({
                "id": row.logical_id,
                "content": row.content,
                "scope": row.scope,
                "metadata": rm_safe_metadata(&row.metadata),
            }))
            .unwrap_or_else(|_| "{}".to_string()),
            false,
        ),
    }
}

fn execute_rmemory_export(req: &TurnRequest, args: &Value) -> (String, bool) {
    if let Some(msg) = rm_primary_gate(
        req,
        "Error: rmemory_export is restricted to the primary agent tier; subagents are read-only."
            .to_string(),
    ) {
        return msg;
    }
    let project_id = rmemory_project_id(&req.workspace);
    let include_global = !matches!(args.get("includeGlobal"), Some(Value::Bool(false)));
    let limit_req = match rm_arg_f64(args, "limit") {
        Some(f) if f != 0.0 => f.trunc() as i64,
        _ => 100,
    };
    let limit_final = limit_req.clamp(1, 500) as usize;
    let conn = match open_rmemory_db() {
        Ok(c) => c,
        Err(e) => return (format!("Memory export failed: {e}."), false),
    };
    let mut rows: Vec<RmAtomic> = rm_scoped_rows(&conn, &project_id)
        .into_iter()
        .filter(|r| include_global || r.scope != "global")
        .collect();
    rows.sort_by(|a, b| {
        let ua = rm_row_sort_key(a);
        let ub = rm_row_sort_key(b);
        ub.cmp(&ua)
    });
    let total = rows.len();
    let items: Vec<Value> = rows
        .iter()
        .take(limit_final)
        .map(|r| {
            serde_json::json!({
                "id": r.logical_id,
                "content": r.content,
                "scope": r.scope,
                "metadata": rm_safe_metadata(&r.metadata),
            })
        })
        .collect();
    (
        serde_json::to_string_pretty(&serde_json::json!({
            "total": total,
            "truncated": total > limit_final,
            "items": items,
        }))
        .unwrap_or_else(|_| "{}".to_string()),
        false,
    )
}

fn rm_row_sort_key(row: &RmAtomic) -> i64 {
    row.metadata
        .get("updatedAt")
        .and_then(|v| v.as_str())
        .and_then(iso_parse_ms)
        .unwrap_or(row.created_ms)
}

fn execute_rmemory_delete(req: &TurnRequest, args: &Value) -> (String, bool) {
    let id = rm_arg_string(args, "id");
    let id = id.trim().to_string();
    if id.is_empty() {
        return ("Error: memory id is required.".to_string(), false);
    }
    if let Some(msg) = rm_primary_gate(
        req,
        "Error: rmemory_delete is restricted to the primary agent tier; subagents are read-only."
            .to_string(),
    ) {
        return msg;
    }
    let scope = if rm_arg_string(args, "scope") == "global" {
        "global"
    } else {
        "project"
    };
    let Some(answer) = rm_ask(
        req,
        &format!("Permanently delete {}-scope memory \"{}\"?", scope, id),
    ) else {
        return (
            "Error: deletion confirmation was unavailable; no record was changed.".to_string(),
            false,
        );
    };
    if answer != "Yes" {
        return (
            "Memory deletion cancelled; no record was changed.".to_string(),
            false,
        );
    }
    let project_id = rmemory_project_id(&req.workspace);
    let conn = match open_rmemory_db() {
        Ok(c) => c,
        Err(e) => return (format!("Memory deletion failed: {e}."), false),
    };
    match rm_find_atomic(&conn, &id, scope, &project_id) {
        None => (
            format!(
                "No {}-scope memory found for ID: {}; nothing was deleted.",
                scope, id
            ),
            false,
        ),
        Some(row) => {
            let _ = conn.execute(
                "DELETE FROM rmemory_atomic WHERE storage_id = ?1",
                rusqlite::params![row.storage_id],
            );
            (format!("Deleted {}-scope memory \"{}\".", scope, id), false)
        }
    }
}

fn execute_rmemory_conversation_add(req: &TurnRequest, args: &Value) -> (String, bool) {
    if req.subagent.is_some() {
        return (
            "Error: rmemory_conversation_add is restricted to the primary agent tier; subagents are read-only. Current tier: subagent."
                .to_string(),
            false,
        );
    }
    let session_id = rm_arg_string(args, "session_id");
    let role = rm_arg_string(args, "role");
    let raw = rm_arg_string(args, "content");
    let trimmed = raw.trim();
    let content_raw = if trimmed.is_empty() {
        "[empty message]".to_string()
    } else {
        trimmed.to_string()
    };
    let run = (|| -> Result<(Vec<String>, i64, i64, i64), String> {
        let conn = open_rmemory_db()?;
        let project_id = rmemory_project_id(&req.workspace);
        let now_ms = now_ms_i64();
        let timestamp_iso = iso_from_ms(now_ms);
        let text = rm_truncate8000(&content_raw);
        let identity = format!("{role}\u{0}{timestamp_iso}\u{0}{content_raw}");
        let id = format!(
            "conv_{}",
            sha256_hex(&format!(
                "{project_id}\u{0}{session_id}\u{0}{identity}"
            ))
        );
        let existing = conn
            .query_row(
                "SELECT session_id, role, content, project_id FROM rmemory_conversations WHERE id = ?1",
                rusqlite::params![id],
                |r| {
                    Ok((
                        r.get::<_, String>(0).unwrap_or_default(),
                        r.get::<_, String>(1).unwrap_or_default(),
                        r.get::<_, String>(2).unwrap_or_default(),
                        r.get::<_, Option<String>>(3).ok().flatten(),
                    ))
                },
            )
            .ok();
        let (inserted, duplicates) = if let Some((es, er, ec, ep)) = existing {
            if ec != text
                || es != session_id
                || ep.as_deref() != Some(project_id.as_str())
                || er != role
            {
                return Err(
                    "RMemory conversation ID collision or conflicting metadata; refusing overwrite."
                        .to_string(),
                );
            }
            (0i64, 1i64)
        } else {
            conn.execute(
                "INSERT INTO rmemory_conversations (id, project_id, session_id, role, content, timestamp_ms) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                rusqlite::params![id, project_id, session_id, role, text, now_ms],
            )
            .map_err(|e| e.to_string())?;
            (1i64, 0i64)
        };
        let total: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM rmemory_conversations WHERE session_id = ?1",
                rusqlite::params![session_id],
                |r| r.get::<_, i64>(0),
            )
            .unwrap_or(0);
        Ok((vec![id], total, inserted, duplicates))
    })();
    match run {
        Ok((ids, total, inserted, duplicates)) => {
            rm_record_ingestion(inserted, duplicates);
            (
                format!(
                    "Conversation message added. Accepted IDs: {}. Total messages in session: {}",
                    ids.join(", "),
                    total
                ),
                false,
            )
        }
        Err(e) => (
            format!("Failed to add conversation message: {e}. Make sure RMemory is initialized."),
            false,
        ),
    }
}

fn execute_rmemory_conversation_search(req: &TurnRequest, args: &Value) -> (String, bool) {
    if matches!(args.get("projectOnly"), Some(Value::Bool(false))) {
        return (
            "Cross-project conversation search is denied. Select an authorized workspace and search within that project."
                .to_string(),
            false,
        );
    }
    let query = rm_arg_string(args, "query");
    let limit_tool: i64 = match rm_arg_f64(args, "limit") {
        Some(f) if f > 0.0 => f.trunc() as i64,
        _ => 5,
    };
    let project_id = rmemory_project_id(&req.workspace);
    let conn = match open_rmemory_db() {
        Ok(c) => c,
        Err(e) => {
            return (
                format!(
                    "Conversation search failed: {e}. Make sure the RMemory system is initialized."
                ),
                false,
            )
        }
    };
    let pool_cap = (limit_tool * 2).clamp(1, 50) as usize;
    let terms = rm_query_terms(&query);
    let mut rows: Vec<(String, String, String, i64)> = Vec::new();
    if let Ok(mut stmt) = conn.prepare(
        "SELECT role, content, strftime('%Y-%m-%d %H:%M:%S', timestamp_ms / 1000.0, 'unixepoch'), timestamp_ms FROM rmemory_conversations WHERE project_id = ?1",
    ) {
        if let Ok(mut r) = stmt.query(rusqlite::params![project_id]) {
            while let Ok(Some(row)) = r.next() {
                rows.push((
                    row.get::<_, String>(0).unwrap_or_default(),
                    row.get::<_, String>(1).unwrap_or_default(),
                    row
                        .get::<_, Option<String>>(2)
                        .ok()
                        .flatten()
                        .unwrap_or_else(|| "unknown".to_string()),
                    row.get::<_, i64>(3).unwrap_or(0),
                ));
            }
        }
    }
    if rows.is_empty() {
        return ("No matching conversation history found.".to_string(), false);
    }
    let mut scored: Vec<(i64, usize)> = rows
        .iter()
        .enumerate()
        .map(|(idx, (_, content, _, _))| {
            let lower = content.to_lowercase();
            let score = terms
                .iter()
                .filter(|t| lower.contains(t.as_str()))
                .count() as i64;
            (score, idx)
        })
        .filter(|(s, _)| *s > 0)
        .collect();
    scored.sort_by(|a, b| {
        b.0.cmp(&a.0).then_with(|| {
            rows[b.1]
                .3
                .cmp(&rows[a.1].3)
        })
    });
    scored.truncate(pool_cap);
    let picked: Vec<&(String, String, String, i64)> =
        scored.iter().map(|(_, idx)| &rows[*idx]).collect();
    let taken: Vec<&&(String, String, String, i64)> =
        picked.iter().take(limit_tool.max(0) as usize).collect();
    if taken.is_empty() {
        return (
            "No matching workspace conversation history found.".to_string(),
            false,
        );
    }
    let sep = "-".repeat(70);
    let lines: Vec<String> = taken
        .iter()
        .map(|(role, content, date, _)| format!("[{}] {}: {}", date, role, content))
        .collect();
    (lines.join(&format!("\n{sep}\n")), false)
}

fn rm_meta_version(meta: &Value) -> String {
    meta.get("updatedAt")
        .and_then(|v| v.as_str())
        .and_then(iso_canonical)
        .unwrap_or_default()
}

fn rm_cas_matches(meta: &Value, expected_iso: &str) -> bool {
    let version = rm_meta_version(meta);
    if version.is_empty() {
        return false;
    }
    match iso_canonical(expected_iso) {
        Some(c) => c == version,
        None => false,
    }
}

struct RmPreview {
    current_content: String,
    proposed_content: String,
    expected_updated_at: String,
    revision_number: i64,
    metadata: Value,
}

fn rm_preview_revision(
    conn: &Connection,
    id: &str,
    scope: &str,
    project_id: &str,
    content_arg: &str,
) -> Result<Option<RmPreview>, String> {
    let Some(row) = rm_find_atomic(conn, id, scope, project_id) else {
        return Ok(None);
    };
    let meta_scope = row
        .metadata
        .get("scope")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let meta_pid = row
        .metadata
        .get("projectId")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    if meta_scope != scope || (scope == "project" && meta_pid != project_id) {
        return Err(
            "Legacy or ambiguous memory scope must be reviewed/migrated before a revision."
                .to_string(),
        );
    }
    let version = rm_meta_version(&row.metadata);
    if version.is_empty() {
        return Err(
            "Memory has no valid updatedAt version token; review/migrate before revising."
                .to_string(),
        );
    }
    let prefix = if scope == "global" {
        "[global] ".to_string()
    } else {
        format!("[project:{project_id}] ")
    };
    let stripped = rm_strip_scope_prefix(content_arg);
    let proposed: String = format!(
        "{}{}",
        prefix,
        stripped.chars().take(8000).collect::<String>()
    );
    let revision_number = row
        .metadata
        .get("revisionNumber")
        .and_then(|v| v.as_i64())
        .unwrap_or(1)
        .max(1);
    Ok(Some(RmPreview {
        current_content: row.content,
        proposed_content: proposed,
        expected_updated_at: version,
        revision_number,
        metadata: row.metadata,
    }))
}

struct RmRevisionRow {
    revision_id: String,
    logical_id: String,
    scope: String,
    revision_number: i64,
    content: String,
    metadata: Value,
    created_ms: i64,
}

fn rm_list_revisions(
    conn: &Connection,
    id: &str,
    scope: &str,
    project_id: &str,
    limit: i64,
) -> Vec<RmRevisionRow> {
    let capped = limit.clamp(1, 100) as usize;
    let mut out: Vec<RmRevisionRow> = Vec::new();
    if let Ok(mut stmt) = conn.prepare(
        "SELECT revision_storage_id, content, metadata_json, revision_number, created_ms FROM rmemory_revisions WHERE logical_id = ?1 AND scope = ?2 AND (project_id = ?3 OR ?2 = 'global')",
    ) {
        let pid_param: Option<&str> = if scope == "project" {
            Some(project_id)
        } else {
            None
        };
        if let Ok(mut rows) = stmt.query(rusqlite::params![id, scope, pid_param]) {
            while let Ok(Some(r)) = rows.next() {
                let meta: Value = serde_json::from_str(
                    &r.get::<_, String>(2).unwrap_or_default(),
                )
                .unwrap_or(Value::Null);
                out.push(RmRevisionRow {
                    revision_id: meta
                        .get("revisionId")
                        .and_then(|v| v.as_str())
                        .map(|s| s.to_string())
                        .unwrap_or_else(|| r.get::<_, String>(0).unwrap_or_default()),
                    logical_id: id.to_string(),
                    scope: scope.to_string(),
                    revision_number: r.get::<_, i64>(3).unwrap_or(0),
                    content: r.get::<_, String>(1).unwrap_or_default(),
                    metadata: meta,
                    created_ms: r.get::<_, i64>(4).unwrap_or(0),
                });
            }
        }
    }
    out.sort_by(|a, b| {
        let ka = a
            .metadata
            .get("revisionCreatedAt")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let kb = b
            .metadata
            .get("revisionCreatedAt")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        kb.cmp(ka)
    });
    out.truncate(capped);
    out
}

fn rm_revise_atomic(
    conn: &Connection,
    id: &str,
    scope: &str,
    project_id: &str,
    content_arg: &str,
    expected_iso: &str,
    reason: &str,
) -> Result<Value, String> {
    let Some(row) = rm_find_atomic(conn, id, scope, project_id) else {
        return Ok(serde_json::json!({"status": "not_found", "id": id}));
    };
    let meta = row.metadata.clone();
    let meta_scope = meta.get("scope").and_then(|v| v.as_str()).unwrap_or("");
    let meta_pid = meta
        .get("projectId")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    if meta_scope != scope || (scope == "project" && meta_pid != project_id) {
        return Ok(serde_json::json!({"status": "needs_migration", "id": id}));
    }
    let version = rm_meta_version(&meta);
    if version.is_empty() {
        return Ok(serde_json::json!({"status": "needs_migration", "id": id}));
    }
    if !rm_cas_matches(&meta, expected_iso) {
        return Ok(serde_json::json!({
            "status": "conflict",
            "id": id,
            "currentUpdatedAt": version,
        }));
    }
    let prefix = if scope == "global" {
        "[global] ".to_string()
    } else {
        format!("[project:{project_id}] ")
    };
    let stripped = rm_strip_scope_prefix(content_arg);
    let content: String = format!(
        "{}{}",
        prefix,
        stripped.chars().take(8000).collect::<String>()
    );
    if content == row.content {
        return Ok(serde_json::json!({
            "status": "unchanged",
            "id": id,
            "currentUpdatedAt": version,
        }));
    }
    let now_ms = now_ms_i64();
    let now_iso = iso_from_ms(now_ms);
    let current_revision = meta
        .get("revisionNumber")
        .and_then(|v| v.as_i64())
        .unwrap_or(1)
        .max(1);
    let next_revision = current_revision + 1;
    let logical_revision_id = format!(
        "{}::revision:{}:{}",
        id,
        current_revision,
        &sha256_hex(&format!("{version}:{now_iso}"))[..10]
    );
    let revision_storage_id = rm_storage_id(
        &logical_revision_id,
        scope,
        if scope == "project" {
            Some(project_id)
        } else {
            None
        },
    );
    let mut revision_meta = meta.clone();
    if let Value::Object(map) = &mut revision_meta {
        map.insert("type".to_string(), Value::String("memory_revision".to_string()));
        map.insert(
            "originalMemoryId".to_string(),
            Value::String(id.to_string()),
        );
        map.insert(
            "revisionId".to_string(),
            Value::String(revision_storage_id.clone()),
        );
        map.insert(
            "revisionNumber".to_string(),
            Value::Number(current_revision.into()),
        );
        map.insert(
            "revisionCreatedAt".to_string(),
            Value::String(now_iso.clone()),
        );
        map.insert(
            "sourceUpdatedAt".to_string(),
            Value::String(version.clone()),
        );
        map.insert(
            "archivedReason".to_string(),
            Value::String(
                reason.chars().take(160).collect(),
            ),
        );
    }
    conn.execute(
        "INSERT INTO rmemory_revisions (revision_storage_id, logical_id, scope, project_id, revision_number, content, metadata_json, created_ms) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8) ON CONFLICT(revision_storage_id) DO UPDATE SET content = excluded.content, metadata_json = excluded.metadata_json",
        rusqlite::params![
            revision_storage_id,
            id,
            scope,
            if scope == "project" { Some(project_id) } else { None },
            current_revision,
            row.content,
            revision_meta.to_string(),
            now_ms,
        ],
    )
    .map_err(|e| e.to_string())?;
    // Verify snapshot before touching the active row.
    let snap_ok: bool = conn
        .query_row(
            "SELECT content FROM rmemory_revisions WHERE revision_storage_id = ?1",
            rusqlite::params![revision_storage_id.clone()],
            |r| r.get::<_, String>(0),
        )
        .map(|c| c == row.content)
        .unwrap_or(false);
    if !snap_ok {
        return Err(
            "Revision backup could not be verified; current memory was not changed.".to_string(),
        );
    }
    let mut existing_for_env = meta.clone();
    if let Value::Object(map) = &mut existing_for_env {
        map.insert("type".to_string(), Value::String("memory".to_string()));
        map.insert(
            "reviewState".to_string(),
            Value::String("unreviewed".to_string()),
        );
        map.insert(
            "lifecycleState".to_string(),
            Value::String("active".to_string()),
        );
        map.insert(
            "validationStatus".to_string(),
            Value::String("unverified".to_string()),
        );
        map.insert(
            "revisionNumber".to_string(),
            Value::Number(next_revision.into()),
        );
        map.insert(
            "supersedesMemoryId".to_string(),
            Value::String(revision_storage_id.clone()),
        );
        for drop_key in [
            "supersededByMemoryId",
            "supersededAt",
            "reviewedAt",
            "reviewedBy",
            "quarantineReason",
            "conflictWithMemoryIds",
        ] {
            map.remove(drop_key);
        }
    }
    let agent_tier = meta
        .pointer("/provenance/agentTier")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());
    let active_meta = rm_create_metadata(
        &RmMetaInput {
            memory_id: id.to_string(),
            memory_type: meta
                .get("memoryType")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string()),
            scope: scope.to_string(),
            project_id: Some(project_id.to_string()),
            session_id: None,
            task_id: None,
            source: "rmemory_revise".to_string(),
            agent_tier,
            created_at: meta
                .get("createdAt")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string()),
            validation_status: Some("unverified".to_string()),
            existing: Some(existing_for_env),
        },
        &now_iso,
    )?;
    rm_upsert_atomic(
        conn,
        &row.storage_id,
        id,
        scope,
        if scope == "project" {
            Some(project_id)
        } else {
            None
        },
        &content,
        &active_meta,
        now_ms,
    )?;
    // Mark snapshot superseded (best-effort with warning, TS parity).
    let mut history_warning: Option<String> = None;
    {
        let mut hist_meta = revision_meta.clone();
        if let Value::Object(map) = &mut hist_meta {
            map.insert(
                "lifecycleState".to_string(),
                Value::String("superseded".to_string()),
            );
            map.insert(
                "supersededAt".to_string(),
                Value::String(now_iso.clone()),
            );
            map.insert(
                "supersededByMemoryId".to_string(),
                Value::String(id.to_string()),
            );
        }
        let upd = conn.execute(
            "UPDATE rmemory_revisions SET metadata_json = ?1 WHERE revision_storage_id = ?2",
            rusqlite::params![hist_meta.to_string(), revision_storage_id],
        );
        if upd.is_err() {
            history_warning = Some(
                "The new active version was verified, but its archived snapshot's supersession marker could not be verified. The preserved snapshot remains in revision history."
                    .to_string(),
            );
        }
    }
    let mut result = serde_json::Map::new();
    result.insert("status".to_string(), Value::String("revised".to_string()));
    result.insert("id".to_string(), Value::String(id.to_string()));
    result.insert(
        "currentUpdatedAt".to_string(),
        Value::String(version),
    );
    result.insert("updatedAt".to_string(), Value::String(now_iso));
    result.insert(
        "revisionId".to_string(),
        Value::String(revision_storage_id),
    );
    result.insert(
        "revisionNumber".to_string(),
        Value::Number(next_revision.into()),
    );
    if let Some(w) = history_warning {
        result.insert("historyWarning".to_string(), Value::String(w));
    }
    Ok(Value::Object(result))
}

fn execute_rmemory_revise(req: &TurnRequest, args: &Value) -> (String, bool) {
    if let Some(msg) = rm_primary_gate(
        req,
        "Error: memory revision is restricted to the primary agent tier; subagents are read-only."
            .to_string(),
    ) {
        return msg;
    }
    let id = rm_arg_string(args, "id");
    let id = id.trim().to_string();
    let action = {
        let a = rm_arg_string(args, "action");
        if a.is_empty() {
            "preview".to_string()
        } else {
            a
        }
    };
    let scope = if rm_arg_string(args, "scope") == "global" {
        "global"
    } else {
        "project"
    };
    if id.is_empty() {
        return ("Error: memory id is required.".to_string(), false);
    }
    let project_id = rmemory_project_id(&req.workspace);
    let run = (|| -> Result<String, String> {
        let conn = open_rmemory_db()?;
        if action == "history" {
            let limit = rm_arg_i64(args, "limit").unwrap_or(20);
            let items = rm_list_revisions(&conn, &id, scope, &project_id, limit);
            let revs: Vec<Value> = items
                .iter()
                .map(|r| {
                    let content_slice: String = r.content.chars().take(4000).collect();
                    serde_json::json!({
                        "revisionId": r.revision_id,
                        "revisionNumber": r.revision_number,
                        "revisionCreatedAt": r.metadata.get("revisionCreatedAt").cloned().unwrap_or(Value::Null),
                        "sourceUpdatedAt": r.metadata.get("sourceUpdatedAt").cloned().unwrap_or(Value::Null),
                        "content": content_slice,
                        "metadata": rm_safe_metadata(&r.metadata),
                    })
                })
                .collect();
            let count = revs.len();
            return Ok(serde_json::to_string_pretty(&serde_json::json!({
                "id": id,
                "scope": scope,
                "count": count,
                "revisions": revs,
            }))
            .unwrap_or_else(|_| "{}".to_string()));
        }
        if action == "preview" || action == "apply" {
            let content_arg = rm_arg_string(args, "content");
            if content_arg.trim().is_empty() {
                return Ok("Error: content is required for preview/apply.".to_string());
            }
            let Some(preview) =
                rm_preview_revision(&conn, &id, scope, &project_id, &content_arg)?
            else {
                return Ok(format!("No {}-scope memory found for ID: {}.", scope, id));
            };
            if action == "preview" {
                return Ok(serde_json::to_string_pretty(&serde_json::json!({
                    "mode": "preview_only",
                    "id": id,
                    "scope": scope,
                    "expectedUpdatedAt": preview.expected_updated_at,
                    "revisionNumber": preview.revision_number,
                    "before": preview.current_content,
                    "after": preview.proposed_content,
                    "metadata": rm_safe_metadata(&preview.metadata),
                }))
                .unwrap_or_else(|_| "{}".to_string()));
            }
            let expected = rm_arg_string(args, "expectedUpdatedAt");
            if expected.trim().is_empty() {
                return Ok(format!(
                    "Error: apply requires expectedUpdatedAt from preview. Current token: {}",
                    preview.expected_updated_at
                ));
            }
            if iso_canonical(&expected).as_deref() != Some(preview.expected_updated_at.as_str()) {
                return Ok(serde_json::to_string_pretty(&serde_json::json!({
                    "status": "conflict",
                    "currentUpdatedAt": preview.expected_updated_at,
                    "message": "Memory changed since preview; preview again before applying.",
                }))
                .unwrap_or_else(|_| "{}".to_string()));
            }
            let before_slice: String = preview.current_content.chars().take(800).collect();
            let after_slice: String = preview.proposed_content.chars().take(800).collect();
            let Some(answer) = rm_ask(
                req,
                &format!(
                    "Revise {}-scope memory \"{}\"?\n\nBefore: {}\n\nAfter: {}\n\nA recoverable snapshot will be stored.",
                    scope, id, before_slice, after_slice
                ),
            ) else {
                return Ok(
                    "Error: revision confirmation was unavailable; no memory was changed."
                        .to_string(),
                );
            };
            if answer != "Yes" {
                return Ok("Memory revision cancelled; no records were changed.".to_string());
            }
            let reason = {
                let r = rm_arg_string(args, "reason");
                if r.is_empty() {
                    "owner_confirmed_revision".to_string()
                } else {
                    r
                }
            };
            let result = rm_revise_atomic(
                &conn, &id, scope, &project_id, &content_arg, &expected, &reason,
            )?;
            return Ok(serde_json::to_string_pretty(&result).unwrap_or_else(|_| "{}".to_string()));
        }
        if action == "restore" {
            let revision_id = rm_arg_string(args, "revisionId");
            let revision_id = revision_id.trim().to_string();
            if revision_id.is_empty() {
                return Ok(
                    "Error: revisionId from rmemory_revise history is required.".to_string(),
                );
            }
            let expected = rm_arg_string(args, "expectedUpdatedAt");
            if expected.trim().is_empty() {
                return Ok(
                    "Error: restore requires expectedUpdatedAt from current memory inspect/preview."
                        .to_string(),
                );
            }
            let history = rm_list_revisions(&conn, &id, scope, &project_id, 100);
            let Some(revision) = history.iter().find(|r| r.revision_id == revision_id) else {
                return Ok(
                    "Error: revision was not found within this memory's exact scope; nothing was changed."
                        .to_string(),
                );
            };
            let restored_slice: String = revision.content.chars().take(1000).collect();
            let Some(answer) = rm_ask(
                req,
                &format!(
                    "Restore {}-scope memory \"{}\" to revision {}?\n\nRestored content: {}",
                    scope, id, revision.revision_number, restored_slice
                ),
            ) else {
                return Ok(
                    "Error: restore confirmation was unavailable; no memory was changed."
                        .to_string(),
                );
            };
            if answer != "Yes" {
                return Ok("Memory restore cancelled; no records were changed.".to_string());
            }
            let result = rm_revise_atomic(
                &conn,
                &id,
                scope,
                &project_id,
                &revision.content.clone(),
                &expected,
                &format!("restore:{revision_id}"),
            )?;
            return Ok(serde_json::to_string_pretty(&result).unwrap_or_else(|_| "{}".to_string()));
        }
        Ok("Error: action must be preview, apply, history, or restore.".to_string())
    })();
    match run {
        Ok(text) => (text, false),
        Err(e) => (
            format!(
                "Memory revision workflow failed: {e}. No automatic overwrite or deletion was performed."
            ),
            false,
        ),
    }
}

fn rm_review_single(
    conn: &Connection,
    id: &str,
    scope: &str,
    project_id: &str,
    expected_iso: &str,
    action: &str,
    reason: &str,
    reviewed_by: &str,
    conflict_with: &[String],
) -> Result<Value, String> {
    let Some(row) = rm_find_atomic(conn, id, scope, project_id) else {
        return Ok(serde_json::json!({"status": "not_found", "id": id}));
    };
    let meta = row.metadata.clone();
    let meta_scope = meta.get("scope").and_then(|v| v.as_str()).unwrap_or("");
    let meta_pid = meta
        .get("projectId")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    if meta_scope != scope || (scope == "project" && meta_pid != project_id) {
        return Ok(serde_json::json!({"status": "needs_migration", "id": id}));
    }
    let version = rm_meta_version(&meta);
    if version.is_empty() || !rm_cas_matches(&meta, expected_iso) {
        let mut result = serde_json::Map::new();
        result.insert("status".to_string(), Value::String("conflict".to_string()));
        result.insert("id".to_string(), Value::String(id.to_string()));
        if !version.is_empty() {
            result.insert("currentUpdatedAt".to_string(), Value::String(version));
        }
        return Ok(Value::Object(result));
    }
    let now_ms = now_ms_i64();
    let now_iso = iso_from_ms(now_ms);
    let mut next = meta.clone();
    let set = |map: &mut serde_json::Map<String, Value>, k: &str, v: Value| {
        map.insert(k.to_string(), v);
    };
    match action {
        "verify" => {
            let lifecycle = meta
                .get("lifecycleState")
                .and_then(|v| v.as_str())
                .unwrap_or("active");
            let review = meta
                .get("reviewState")
                .and_then(|v| v.as_str())
                .unwrap_or("unreviewed");
            if matches!(lifecycle, "conflicted" | "superseded" | "expired") || review == "quarantined" {
                return Ok(serde_json::json!({"status": "review_required", "id": id}));
            }
            if let Value::Object(map) = &mut next {
                set(map, "reviewState", Value::String("reviewed".to_string()));
                set(map, "validationStatus", Value::String("verified".to_string()));
                set(map, "lastVerifiedAt", Value::String(now_iso.clone()));
                map.remove("quarantineReason");
            }
        }
        "quarantine" => {
            if let Value::Object(map) = &mut next {
                set(map, "reviewState", Value::String("quarantined".to_string()));
                set(
                    map,
                    "quarantineReason",
                    Value::String(reason.chars().take(240).collect()),
                );
            }
        }
        "unquarantine" => {
            if meta.get("reviewState").and_then(|v| v.as_str()) != Some("quarantined") {
                return Ok(serde_json::json!({"status": "not_quarantined", "id": id}));
            }
            if let Value::Object(map) = &mut next {
                set(map, "reviewState", Value::String("unreviewed".to_string()));
                set(
                    map,
                    "validationStatus",
                    Value::String("unverified".to_string()),
                );
                map.remove("quarantineReason");
            }
        }
        "mark_conflicted" => {
            let mut ids: Vec<String> = Vec::new();
            for raw in conflict_with {
                let t: String = raw.trim().chars().take(160).collect();
                if !t.is_empty() && t != id && !ids.contains(&t) {
                    ids.push(t);
                }
            }
            ids.truncate(20);
            if ids.is_empty() {
                return Err("At least one other memory ID is required to mark a conflict.".to_string());
            }
            if let Value::Object(map) = &mut next {
                set(map, "lifecycleState", Value::String("conflicted".to_string()));
                set(map, "reviewState", Value::String("unreviewed".to_string()));
                set(map, "validationStatus", Value::String("candidate".to_string()));
                set(
                    map,
                    "conflictWithMemoryIds",
                    Value::Array(ids.into_iter().map(Value::String).collect()),
                );
            }
        }
        _ => {
            if meta.get("lifecycleState").and_then(|v| v.as_str()) != Some("conflicted") {
                return Ok(serde_json::json!({"status": "not_conflicted", "id": id}));
            }
            if let Value::Object(map) = &mut next {
                set(map, "lifecycleState", Value::String("active".to_string()));
                set(map, "reviewState", Value::String("reviewed".to_string()));
                set(
                    map,
                    "validationStatus",
                    Value::String("unverified".to_string()),
                );
                map.remove("conflictWithMemoryIds");
            }
        }
    }
    if let Value::Object(map) = &mut next {
        set(map, "updatedAt", Value::String(now_iso.clone()));
        set(map, "reviewedAt", Value::String(now_iso.clone()));
        set(
            map,
            "reviewedBy",
            Value::String(reviewed_by.chars().take(128).collect()),
        );
    }
    rm_upsert_atomic(
        conn,
        &row.storage_id,
        id,
        scope,
        if scope == "project" {
            Some(project_id)
        } else {
            None
        },
        &row.content,
        &next,
        now_ms,
    )?;
    Ok(serde_json::json!({
        "status": "updated",
        "id": id,
        "action": action,
        "updatedAt": now_iso,
    }))
}

fn rm_review_pair(
    conn: &Connection,
    first_id: &str,
    first_expected: &str,
    second_id: &str,
    second_expected: &str,
    scope: &str,
    project_id: &str,
    reviewed_by: &str,
    reason: &str,
    resolve: bool,
) -> Result<Value, String> {
    if first_id == second_id {
        return Err("Conflict pair requires two distinct memory IDs.".to_string());
    }
    let first = rm_find_atomic(conn, first_id, scope, project_id);
    let second = rm_find_atomic(conn, second_id, scope, project_id);
    if first.is_none() || second.is_none() {
        return Ok(serde_json::json!({
            "status": "not_found",
            "firstFound": first.is_some(),
            "secondFound": second.is_some(),
        }));
    }
    let first = first.unwrap();
    let second = second.unwrap();
    let valid_scope = |row: &RmAtomic| -> bool {
        let ms = row.metadata.get("scope").and_then(|v| v.as_str()).unwrap_or("");
        let mp = row
            .metadata
            .get("projectId")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        ms == scope && (if scope == "global" { mp.is_empty() } else { mp == project_id })
    };
    if !valid_scope(&first) || !valid_scope(&second) {
        return Ok(serde_json::json!({"status": "needs_migration"}));
    }
    let first_version = rm_meta_version(&first.metadata);
    let second_version = rm_meta_version(&second.metadata);
    if first_version.is_empty()
        || second_version.is_empty()
        || !rm_cas_matches(&first.metadata, first_expected)
        || !rm_cas_matches(&second.metadata, second_expected)
    {
        let mut result = serde_json::Map::new();
        result.insert("status".to_string(), Value::String("conflict".to_string()));
        if !first_version.is_empty() {
            result.insert(
                "firstUpdatedAt".to_string(),
                Value::String(first_version),
            );
        }
        if !second_version.is_empty() {
            result.insert(
                "secondUpdatedAt".to_string(),
                Value::String(second_version),
            );
        }
        return Ok(Value::Object(result));
    }
    let first_key = first
        .metadata
        .get("assertionKey")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    let second_key = second
        .metadata
        .get("assertionKey")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    let now_ms = now_ms_i64();
    let now_iso = iso_from_ms(now_ms);
    let actor: String = {
        let a = if reviewed_by.is_empty() {
            "owner".to_string()
        } else {
            reviewed_by.to_string()
        };
        a.chars().take(128).collect()
    };
    if resolve {
        let has_link = |row: &RmAtomic, other: &str| -> bool {
            row.metadata
                .get("conflictWithMemoryIds")
                .and_then(|v| v.as_array())
                .map(|a| a.iter().any(|x| x.as_str() == Some(other)))
                .unwrap_or(false)
        };
        if first_key.is_empty()
            || first_key != second_key
            || first.metadata.get("lifecycleState").and_then(|v| v.as_str()) != Some("conflicted")
            || second.metadata.get("lifecycleState").and_then(|v| v.as_str()) != Some("conflicted")
            || !has_link(&first, second_id)
            || !has_link(&second, first_id)
        {
            return Ok(serde_json::json!({"status": "not_conflicted_pair"}));
        }
        let mut apply = |row: &RmAtomic| -> Value {
            let mut next = row.metadata.clone();
            if let Value::Object(map) = &mut next {
                map.insert("updatedAt".to_string(), Value::String(now_iso.clone()));
                map.insert(
                    "lifecycleState".to_string(),
                    Value::String("active".to_string()),
                );
                map.insert(
                    "reviewState".to_string(),
                    Value::String("reviewed".to_string()),
                );
                map.insert(
                    "validationStatus".to_string(),
                    Value::String("unverified".to_string()),
                );
                map.insert("reviewedAt".to_string(), Value::String(now_iso.clone()));
                map.insert("reviewedBy".to_string(), Value::String(actor.clone()));
                map.remove("conflictWithMemoryIds");
            }
            next
        };
        let first_meta = apply(&first);
        let second_meta = apply(&second);
        rm_upsert_atomic(
            conn,
            &first.storage_id,
            first_id,
            scope,
            if scope == "project" { Some(project_id) } else { None },
            &first.content,
            &first_meta,
            now_ms,
        )?;
        rm_upsert_atomic(
            conn,
            &second.storage_id,
            second_id,
            scope,
            if scope == "project" { Some(project_id) } else { None },
            &second.content,
            &second_meta,
            now_ms,
        )?;
        return Ok(serde_json::json!({
            "status": "resolved",
            "firstId": first_id,
            "secondId": second_id,
            "assertionKey": first_key,
            "updatedAt": now_iso,
            "validationStatus": "unverified",
        }));
    }
    if first_key.is_empty()
        || first_key != second_key
        || rm_normalized_assertion(&first.content) == rm_normalized_assertion(&second.content)
    {
        return Ok(serde_json::json!({"status": "not_conflicting"}));
    }
    let reason_slice: String = reason.chars().take(240).collect();
    let make_meta = |row: &RmAtomic, other: &str| -> Value {
        let mut next = row.metadata.clone();
        if let Value::Object(map) = &mut next {
            map.insert(
                "conflictDetectedAt".to_string(),
                Value::String(now_iso.clone()),
            );
            map.insert(
                "conflictDetectedBy".to_string(),
                Value::String(actor.clone()),
            );
            map.insert(
                "conflictReason".to_string(),
                Value::String(reason_slice.clone()),
            );
            map.insert("updatedAt".to_string(), Value::String(now_iso.clone()));
            map.insert(
                "lifecycleState".to_string(),
                Value::String("conflicted".to_string()),
            );
            map.insert(
                "reviewState".to_string(),
                Value::String("unreviewed".to_string()),
            );
            map.insert(
                "validationStatus".to_string(),
                Value::String("candidate".to_string()),
            );
            map.insert(
                "conflictWithMemoryIds".to_string(),
                Value::Array(vec![Value::String(other.to_string())]),
            );
        }
        next
    };
    let first_meta = make_meta(&first, second_id);
    let second_meta = make_meta(&second, first_id);
    rm_upsert_atomic(
        conn,
        &first.storage_id,
        first_id,
        scope,
        if scope == "project" { Some(project_id) } else { None },
        &first.content,
        &first_meta,
        now_ms,
    )?;
    rm_upsert_atomic(
        conn,
        &second.storage_id,
        second_id,
        scope,
        if scope == "project" { Some(project_id) } else { None },
        &second.content,
        &second_meta,
        now_ms,
    )?;
    Ok(serde_json::json!({
        "status": "marked_conflicted",
        "firstId": first_id,
        "secondId": second_id,
        "assertionKey": first_key,
        "updatedAt": now_iso,
    }))
}

fn execute_rmemory_review(req: &TurnRequest, args: &Value) -> (String, bool) {
    if let Some(msg) = rm_primary_gate(
        req,
        "Error: memory review mutations are restricted to the primary agent tier; subagents are read-only."
            .to_string(),
    ) {
        return msg;
    }
    let action = {
        let a = rm_arg_string(args, "action");
        if a.is_empty() {
            "conflicts".to_string()
        } else {
            a
        }
    };
    let project_id = rmemory_project_id(&req.workspace);
    let scope = if rm_arg_string(args, "scope") == "global" {
        "global"
    } else {
        "project"
    };
    let run = (|| -> Result<String, String> {
        let conn = open_rmemory_db()?;
        if action == "conflicts" {
            let mut rows: Vec<RmAtomic> = rm_scoped_rows(&conn, &project_id);
            rows.sort_by(|a, b| rm_row_sort_key(b).cmp(&rm_row_sort_key(a)));
            rows.truncate(500);
            let scanned = rows.len();
            let records: Vec<(String, String, Value)> = rows
                .iter()
                .map(|r| (r.logical_id.clone(), r.content.clone(), r.metadata.clone()))
                .collect();
            let mut conflicts = rm_detect_conflicts(&records);
            let limit = match rm_arg_f64(args, "limit") {
                Some(f) if f != 0.0 => f.trunc() as i64,
                _ => 50,
            }
            .clamp(1, 200) as usize;
            conflicts.truncate(limit);
            let rendered: Vec<Value> = conflicts
                .iter()
                .map(|(akey, skey, ida, idb)| {
                    let assertion_for = |mid: &str| -> Value {
                        let found = rows.iter().find(|r| {
                            r.logical_id == mid
                                && if skey == "global" {
                                    r.scope == "global"
                                } else {
                                    r.metadata
                                        .get("projectId")
                                        .and_then(|v| v.as_str())
                                        .map(|p| format!("project:{p}"))
                                        .as_deref()
                                        == Some(skey.as_str())
                                }
                        });
                        match found {
                            Some(r) => serde_json::json!({
                                "id": r.logical_id,
                                "content": r.content.chars().take(1000).collect::<String>(),
                                "updatedAt": r.metadata.get("updatedAt").cloned().unwrap_or(Value::Null),
                            }),
                            None => serde_json::json!({"id": mid, "missing": true}),
                        }
                    };
                    serde_json::json!({
                        "assertionKey": akey,
                        "scopeKey": skey,
                        "memoryIds": [ida, idb],
                        "assertions": [assertion_for(ida), assertion_for(idb)],
                    })
                })
                .collect();
            return Ok(serde_json::to_string_pretty(&serde_json::json!({
                "mode": "review_preview_only",
                "scanned": scanned,
                "conflicts": rendered,
            }))
            .unwrap_or_else(|_| "{}".to_string()));
        }
        if action == "preview_legacy_mapping" || action == "map_legacy" {
            return Ok(
                "Error: legacy mapping is only available against the TS native store; the slice store has no legacy rows. No records were changed."
                    .to_string(),
            );
        }
        let id = rm_arg_string(args, "id");
        let id = id.trim().to_string();
        if id.is_empty() {
            return Ok("Error: id is required for this review action.".to_string());
        }
        let Some(current) = rm_find_atomic(&conn, &id, scope, &project_id) else {
            return Ok(format!("No {}-scope memory found for ID: {}.", scope, id));
        };
        let expected = rm_arg_string(args, "expectedUpdatedAt");
        let expected = expected.trim().to_string();
        if expected.is_empty() {
            let token = current
                .metadata
                .get("updatedAt")
                .and_then(|v| v.as_str())
                .unwrap_or("missing");
            return Ok(format!(
                "Error: expectedUpdatedAt is required. Current token: {}",
                token
            ));
        }
        if !rm_cas_matches(&current.metadata, &expected) {
            return Ok(serde_json::to_string_pretty(&serde_json::json!({
                "status": "conflict",
                "currentUpdatedAt": current.metadata.get("updatedAt").cloned().unwrap_or(Value::Null),
                "message": "Memory changed; inspect again before review.",
            }))
            .unwrap_or_else(|_| "{}".to_string()));
        }
        // Peer handling for pair actions.
        let mut peer: Option<RmAtomic> = None;
        if action == "mark_conflicted" || action == "resolve_conflict" {
            let with_id = rm_arg_string(args, "withId");
            let with_id = with_id.trim().to_string();
            if with_id.is_empty() || with_id == id {
                return Ok("Error: withId must be a different memory ID.".to_string());
            }
            let Some(p) = rm_find_atomic(&conn, &with_id, scope, &project_id) else {
                return Ok(format!(
                    "No matching {}-scope memory found for conflict peer {}.",
                    scope, with_id
                ));
            };
            if action == "mark_conflicted" {
                let pair_records = vec![
                    (
                        current.logical_id.clone(),
                        current.content.clone(),
                        current.metadata.clone(),
                    ),
                    (p.logical_id.clone(), p.content.clone(), p.metadata.clone()),
                ];
                if rm_detect_conflicts(&pair_records).len() != 1 {
                    return Ok(
                        "Error: the pair does not prove a conflict. Both records must share the same explicit assertionKey and exact scope, with different normalized assertions."
                            .to_string(),
                    );
                }
            } else {
                let linked = |row: &RmAtomic, other: &str| -> bool {
                    row.metadata
                        .get("conflictWithMemoryIds")
                        .and_then(|v| v.as_array())
                        .map(|a| a.iter().any(|x| x.as_str() == Some(other)))
                        .unwrap_or(false)
                };
                if current.metadata.get("lifecycleState").and_then(|v| v.as_str())
                    != Some("conflicted")
                    || p.metadata.get("lifecycleState").and_then(|v| v.as_str())
                        != Some("conflicted")
                    || !linked(&current, &p.logical_id)
                    || !linked(&p, &current.logical_id)
                {
                    return Ok(
                        "Error: resolve_conflict requires a currently symmetric conflict pair. No records were changed."
                            .to_string(),
                    );
                }
            }
            peer = Some(p);
        }
        let reason = rm_arg_string(args, "reason");
        let action_text: Option<String> = match action.as_str() {
            "mark_conflicted" => Some(format!(
                "Mark both \"{}\" and \"{}\" as conflicting so neither is injected into recall?",
                id,
                peer.as_ref().map(|p| p.logical_id.clone()).unwrap_or_default()
            )),
            "verify" => Some(format!(
                "Mark \"{}\" as reviewed and verified? This records an owner verification timestamp.",
                id
            )),
            "quarantine" => Some(format!(
                "Quarantine \"{}\" from default recall? Reason: {}",
                id,
                if reason.is_empty() {
                    "Owner requested quarantine".to_string()
                } else {
                    reason.clone()
                }
            )),
            "unquarantine" => Some(format!(
                "Remove quarantine from \"{}\"? It will return to unverified state and may be recalled again.",
                id
            )),
            "resolve_conflict" => Some(format!(
                "Resolve the conflict relationship between \"{}\" and \"{}\"? Both will return to reviewed but unverified state; neither assertion is chosen as truth.",
                id,
                peer.as_ref().map(|p| p.logical_id.clone()).unwrap_or_default()
            )),
            _ => None,
        };
        let Some(question) = action_text else {
            return Ok("Error: unknown review action.".to_string());
        };
        let Some(answer) = rm_ask(req, &question) else {
            return Ok(
                "Error: review confirmation was unavailable; no memory was changed.".to_string(),
            );
        };
        if answer != "Yes" {
            return Ok("Memory review cancelled; no records were changed.".to_string());
        }
        let reviewed_by = rm_tier_name(req).to_string();
        let result = if let Some(p) = &peer {
            if action == "mark_conflicted" {
                rm_review_pair(
                    &conn,
                    &id,
                    &expected,
                    &p.logical_id,
                    p.metadata
                        .get("updatedAt")
                        .and_then(|v| v.as_str())
                        .unwrap_or(""),
                    scope,
                    &project_id,
                    &reviewed_by,
                    &if reason.is_empty() {
                        "Owner confirmed conflicting assertions".to_string()
                    } else {
                        reason.clone()
                    },
                    false,
                )?
            } else {
                rm_review_pair(
                    &conn,
                    &id,
                    &expected,
                    &p.logical_id,
                    p.metadata
                        .get("updatedAt")
                        .and_then(|v| v.as_str())
                        .unwrap_or(""),
                    scope,
                    &project_id,
                    &reviewed_by,
                    "",
                    true,
                )?
            }
        } else {
            rm_review_single(
                &conn,
                &id,
                scope,
                &project_id,
                &expected,
                &action,
                &reason,
                &reviewed_by,
                &[],
            )?
        };
        Ok(serde_json::to_string_pretty(&result).unwrap_or_else(|_| "{}".to_string()))
    })();
    match run {
        Ok(text) => (text, false),
        Err(e) => (format!("Memory review failed: {e}."), false),
    }
}

fn rm_preview_retention(
    records: &[(String, String, String, Value)],
    now_ms: i64,
    limit: i64,
) -> Value {
    // records: (logical_id, scope, content, metadata)
    let lim = limit.clamp(1, 500) as usize;
    let mut items: Vec<Value> = Vec::new();
    let mut skipped_quarantined = 0i64;
    let mut by_global = 0i64;
    let mut by_project = 0i64;
    for (id, rec_scope, _content, meta) in records {
        if meta.get("reviewState").and_then(|v| v.as_str()) == Some("quarantined") {
            skipped_quarantined += 1;
            continue;
        }
        let lifecycle = meta
            .get("lifecycleState")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let validation = meta
            .get("validationStatus")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        if validation == "stale"
            || matches!(lifecycle, "expired" | "superseded" | "conflicted")
        {
            continue;
        }
        let (should_inject, state, age_days) = rm_assess_freshness(meta, now_ms);
        let _ = should_inject;
        if state != "stale" && state != "expired" {
            continue;
        }
        if rm_infer_retention(meta) == Some("durable") {
            continue;
        }
        let scope_resolved = match meta.get("scope").and_then(|v| v.as_str()) {
            Some("global") => "global",
            Some("project") => "project",
            _ => rec_scope.as_str(),
        };
        if scope_resolved != "global" && scope_resolved != "project" {
            continue;
        }
        let pid = meta.get("projectId").and_then(|v| v.as_str());
        if scope_resolved == "project" && pid.is_none() {
            continue;
        }
        let has_retention_hint = meta.get("retentionClass").is_some()
            || rm_infer_retention(meta).is_some()
            || meta.get("expiresAt").is_some();
        if !has_retention_hint {
            continue;
        }
        let mut item = serde_json::Map::new();
        item.insert("id".to_string(), Value::String(id.clone()));
        item.insert("scope".to_string(), Value::String(scope_resolved.to_string()));
        if scope_resolved == "project" {
            if let Some(p) = pid {
                item.insert("projectId".to_string(), Value::String(p.to_string()));
            }
        }
        if let Some(ua) = meta.get("updatedAt").and_then(|v| v.as_str()) {
            item.insert(
                "expectedUpdatedAt".to_string(),
                Value::String(ua.to_string()),
            );
        }
        item.insert("state".to_string(), Value::String(state.to_string()));
        let reason = match state {
            "expired" => "explicit_expiry_reached".to_string(),
            _ => {
                let rc = rm_infer_retention(meta).unwrap_or("");
                match rc {
                    "temporary" => "type_specific_freshness_interval_exceeded_7_days".to_string(),
                    "environment" => {
                        "type_specific_freshness_interval_exceeded_30_days".to_string()
                    }
                    "decision" => {
                        "type_specific_freshness_interval_exceeded_180_days".to_string()
                    }
                    "task-summary" => {
                        "type_specific_freshness_interval_exceeded_30_days".to_string()
                    }
                    _ => "explicitly_marked_stale".to_string(),
                }
            }
        };
        item.insert("reason".to_string(), Value::String(reason));
        if let Some(age) = age_days {
            item.insert("ageDays".to_string(), Value::Number(age.into()));
        }
        if scope_resolved == "global" {
            by_global += 1;
        } else {
            by_project += 1;
        }
        items.push(Value::Object(item));
        if items.len() >= lim {
            break;
        }
    }
    serde_json::json!({
        "scanned": records.len(),
        "eligibleToMarkStale": items.len(),
        "skippedQuarantined": skipped_quarantined,
        "byScope": {"global": by_global, "project": by_project},
        "items": items,
    })
}

fn execute_rmemory_retention_review(req: &TurnRequest, args: &Value) -> (String, bool) {
    if let Some(msg) = rm_primary_gate(
        req,
        "Error: retention review is restricted to the primary agent tier; subagents are read-only."
            .to_string(),
    ) {
        return msg;
    }
    let action = {
        let a = rm_arg_string(args, "action");
        if a.is_empty() {
            "preview".to_string()
        } else {
            a
        }
    };
    let project_id = rmemory_project_id(&req.workspace);
    let run = (|| -> Result<String, String> {
        let conn = open_rmemory_db()?;
        if action == "preview" {
            let mut rows: Vec<RmAtomic> = rm_scoped_rows(&conn, &project_id);
            rows.sort_by(|a, b| rm_row_sort_key(b).cmp(&rm_row_sort_key(a)));
            let truncated = rows.len() > 500;
            rows.truncate(500);
            let records: Vec<(String, String, String, Value)> = rows
                .iter()
                .map(|r| {
                    (
                        r.logical_id.clone(),
                        r.scope.clone(),
                        r.content.clone(),
                        r.metadata.clone(),
                    )
                })
                .collect();
            let limit = match rm_arg_f64(args, "limit") {
                Some(f) if f != 0.0 => f.trunc() as i64,
                _ => 100,
            };
            let preview = rm_preview_retention(&records, now_ms_i64(), limit);
            let mut obj = match preview {
                Value::Object(m) => m,
                _ => serde_json::Map::new(),
            };
            obj.insert("mode".to_string(), Value::String("preview_only".to_string()));
            obj.insert("exportTruncated".to_string(), Value::Bool(truncated));
            obj.insert(
                "note".to_string(),
                Value::String(
                    "No records were changed or deleted. Review each candidate; mark_stale requires a fresh owner confirmation and matching updatedAt."
                        .to_string(),
                ),
            );
            // TS order: mode first, then preview fields, exportTruncated, note.
            let mut ordered = serde_json::Map::new();
            ordered.insert("mode".to_string(), Value::String("preview_only".to_string()));
            for (k, v) in obj.into_iter() {
                if k != "mode" {
                    ordered.insert(k, v);
                }
            }
            return Ok(
                serde_json::to_string_pretty(&Value::Object(ordered))
                    .unwrap_or_else(|_| "{}".to_string()),
            );
        }
        if action != "mark_stale" {
            return Ok("Error: action must be preview or mark_stale.".to_string());
        }
        let id = rm_arg_string(args, "id");
        let id = id.trim().to_string();
        if id.is_empty() {
            return Ok("Error: id is required for mark_stale.".to_string());
        }
        let scope = if rm_arg_string(args, "scope") == "global" {
            "global"
        } else {
            "project"
        };
        let Some(current) = rm_find_atomic(&conn, &id, scope, &project_id) else {
            return Ok(format!("No {}-scope memory found for ID: {}.", scope, id));
        };
        let expected = rm_arg_string(args, "expectedUpdatedAt");
        let expected = expected.trim().to_string();
        if expected.is_empty() {
            let token = current
                .metadata
                .get("updatedAt")
                .and_then(|v| v.as_str())
                .unwrap_or("missing");
            return Ok(format!(
                "Error: expectedUpdatedAt is required. Current token: {}",
                token
            ));
        }
        let single = vec![(
            current.logical_id.clone(),
            current.scope.clone(),
            current.content.clone(),
            current.metadata.clone(),
        )];
        let preview = rm_preview_retention(&single, now_ms_i64(), 1);
        let eligible = preview
            .get("items")
            .and_then(|v| v.as_array())
            .map(|items| {
                items.iter().any(|i| {
                    i.get("id").and_then(|v| v.as_str()) == Some(id.as_str())
                        && i.get("scope").and_then(|v| v.as_str()) == Some(scope)
                })
            })
            .unwrap_or(false);
        if !eligible {
            return Ok(
                "Error: this record is not an eligible type-aware retention candidate. No changes were made; use rmemory_review to inspect content or keep durable records."
                    .to_string(),
            );
        }
        let reason_arg = rm_arg_string(args, "reason");
        let reason_text = if reason_arg.is_empty() {
            "Retention review interval exceeded".to_string()
        } else {
            reason_arg.clone()
        };
        let Some(answer) = rm_ask(
            req,
            &format!(
                "Mark {}-scope memory \"{}\" stale? This only excludes it from default recall; it does not delete or rewrite content. Reason: {}",
                scope, id, reason_text
            ),
        ) else {
            return Ok(
                "Error: retention confirmation was unavailable; no memory was changed.".to_string(),
            );
        };
        if answer != "Yes" {
            return Ok("Retention update cancelled; no records were changed.".to_string());
        }
        // markAtomicStale port (CAS-guarded status object).
        let meta = current.metadata.clone();
        let meta_scope = meta.get("scope").and_then(|v| v.as_str()).unwrap_or("");
        let meta_pid = meta
            .get("projectId")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let result: Value = if meta_scope != scope
            || (scope == "project" && meta_pid != project_id.as_str())
        {
            serde_json::json!({"status": "needs_migration", "id": id})
        } else if !rm_cas_matches(&meta, &expected) {
            let version = rm_meta_version(&meta);
            let mut obj = serde_json::Map::new();
            obj.insert("status".to_string(), Value::String("conflict".to_string()));
            obj.insert("id".to_string(), Value::String(id.clone()));
            if !version.is_empty() {
                obj.insert("currentUpdatedAt".to_string(), Value::String(version));
            }
            Value::Object(obj)
        } else {
            let now_ms = now_ms_i64();
            let now_iso = iso_from_ms(now_ms);
            let reason_slice: String = {
                let r = if reason_arg.is_empty() {
                    "retention_review".to_string()
                } else {
                    reason_arg.clone()
                };
                r.chars().take(200).collect()
            };
            let mut next = meta.clone();
            if let Value::Object(map) = &mut next {
                map.insert(
                    "validationStatus".to_string(),
                    Value::String("stale".to_string()),
                );
                map.insert("staleReason".to_string(), Value::String(reason_slice));
                map.insert("updatedAt".to_string(), Value::String(now_iso.clone()));
            }
            rm_upsert_atomic(
                &conn,
                &current.storage_id,
                &id,
                scope,
                if scope == "project" {
                    Some(project_id.as_str())
                } else {
                    None
                },
                &current.content,
                &next,
                now_ms,
            )?;
            serde_json::json!({
                "status": "marked_stale",
                "id": id,
                "updatedAt": now_iso,
            })
        };
        Ok(serde_json::to_string_pretty(&result).unwrap_or_else(|_| "{}".to_string()))
    })();
    match run {
        Ok(text) => (text, false),
        Err(e) => (
            format!("Memory retention review failed: {e}. No records were deleted."),
            false,
        ),
    }
}

fn rm_suggest_candidates(text_in: &str, max_candidates: i64) -> Vec<Value> {
    let text_slice: String = text_in.chars().take(12000).collect();
    let cap = max_candidates.clamp(1, 30) as usize;
    let patterns: [(&str, &[&str]); 4] = [
        (
            "decision",
            &[
                "decided",
                "decision",
                "diputuskan",
                "keputusan",
                "gunakan",
                "we chose",
                "pilih",
                "tetapkan",
            ],
        ),
        (
            "preference",
            &[
                "prefer",
                "preference",
                "i prefer",
                "saya lebih suka",
                "saya ingin",
                "aku lebih suka",
                "aku ingin",
                "selalu gunakan",
            ],
        ),
        (
            "fact",
            &[
                "fact",
                "fakta",
                "requirement",
                "persyaratan",
                "constraint",
                "batasan",
            ],
        ),
        (
            "task-summary",
            &["completed", "selesai", "implemented", "diimplementasikan"],
        ),
    ];
    let line_matches = |line: &str, starter: &str| -> bool {
        let lower = line.to_lowercase();
        let Some(rest) = lower.strip_prefix(starter) else {
            return false;
        };
        // Starter must end at a word boundary (space, sep, or end).
        let mut tail = rest.trim_start();
        if let Some(stripped) = tail.strip_prefix([':', '：', '-']) {
            tail = stripped.trim_start();
        }
        !tail.is_empty()
    };
    let mut out: Vec<Value> = Vec::new();
    let mut seen: Vec<String> = Vec::new();
    for raw_line in text_slice.lines() {
        let line = raw_line.trim();
        if line.is_empty() {
            continue;
        }
        let len = line.chars().count();
        if len < 12 || len > 800 {
            continue;
        }
        let lower = line.to_lowercase();
        let secret_line = ["password", "token", "secret", "apikey", "api-key", "api key"]
            .iter()
            .any(|k| {
                lower
                    .trim_start()
                    .strip_prefix(k)
                    .map(|rest| {
                        let r = rest.trim_start();
                        r.starts_with(':') || r.starts_with('=')
                    })
                    .unwrap_or(false)
            });
        if secret_line {
            continue;
        }
        let mut matched: Option<&str> = None;
        for (kind, starters) in &patterns {
            if starters.iter().any(|s| line_matches(line, s)) {
                matched = Some(kind);
                break;
            }
        }
        let Some(kind) = matched else {
            continue;
        };
        let content = redact_memory_secrets(line);
        if content.contains("[REDACTED") || content.chars().count() < 12 {
            continue;
        }
        let normalized: String = {
            let mut s = String::with_capacity(content.len());
            let mut last_ws = false;
            for ch in content.chars() {
                if ch.is_whitespace() {
                    if !last_ws {
                        s.push(' ');
                    }
                    last_ws = true;
                } else {
                    s.extend(ch.to_lowercase());
                    last_ws = false;
                }
            }
            s.trim().to_string()
        };
        if seen.contains(&normalized) {
            continue;
        }
        seen.push(normalized.clone());
        out.push(serde_json::json!({
            "id": format!("suggest-{}", &sha256_hex(&format!("{kind}:{normalized}"))[..20]),
            "type": kind,
            "content": content,
            "confidence": 0.6,
            "validationStatus": "candidate",
            "requiresReview": true,
        }));
        if out.len() >= cap {
            break;
        }
    }
    out
}

fn execute_rmemory_suggest(args: &Value) -> (String, bool) {
    let text = rm_arg_string(args, "text");
    let limit = match rm_arg_f64(args, "limit") {
        Some(f) if f != 0.0 => f.trunc() as i64,
        _ => 8,
    };
    let candidates = rm_suggest_candidates(&text, limit);
    (
        serde_json::to_string_pretty(&serde_json::json!({
            "mode": "preview_only",
            "requiresOwnerReview": true,
            "candidates": candidates,
        }))
        .unwrap_or_else(|_| "{}".to_string()),
        false,
    )
}

fn execute_rmemory_stats() -> (String, bool) {
    match open_rmemory_db() {
        Ok(conn) => {
            let count_atomic = |sql: &str| -> i64 {
                conn.query_row(sql, [], |r| r.get::<_, i64>(0)).unwrap_or(0)
            };
            let atomic = count_atomic("SELECT COUNT(*) FROM rmemory_atomic");
            let value = serde_json::json!({
                "stats": {
                    "atomicMemories": atomic,
                    "conversationMessages": count_atomic("SELECT COUNT(*) FROM rmemory_conversations"),
                    "globalMemories": count_atomic("SELECT COUNT(*) FROM rmemory_atomic WHERE scope = 'global'"),
                    "projectMemories": count_atomic("SELECT COUNT(*) FROM rmemory_atomic WHERE scope = 'project'"),
                    "revisionSnapshots": count_atomic("SELECT COUNT(*) FROM rmemory_revisions"),
                },
                "count": atomic,
            });
            (
                serde_json::to_string_pretty(&value).unwrap_or_else(|_| "{}".to_string()),
                false,
            )
        }
        Err(e) => (format!("RMemory stats failed: {e}."), false),
    }
}

fn execute_rmemory_doctor() -> (String, bool) {
    match open_rmemory_db() {
        Ok(conn) => {
            let count = |sql: &str| -> i64 {
                conn.query_row(sql, [], |r| r.get::<_, i64>(0)).unwrap_or(0)
            };
            let value = serde_json::json!({
                "ok": true,
                "store": "slice-memories.db",
                "atomicMemories": count("SELECT COUNT(*) FROM rmemory_atomic"),
                "conversationMessages": count("SELECT COUNT(*) FROM rmemory_conversations"),
                "revisionSnapshots": count("SELECT COUNT(*) FROM rmemory_revisions"),
                "indexReady": true,
                "initializationState": "ready",
                "degraded": false,
            });
            (
                serde_json::to_string_pretty(&value).unwrap_or_else(|_| "{}".to_string()),
                false,
            )
        }
        Err(e) => (format!("RMemory doctor failed: {e}."), false),
    }
}

fn execute_rmemory_read_cos(args: &Value) -> (String, bool) {
    let file_path = rm_arg_string(args, "path");
    let read_result: Option<String> = (|| {
        let requested = file_path.trim();
        if requested.is_empty() {
            return None;
        }
        let normalized = requested.replace('\\', "/");
        let is_abs = normalized.starts_with('/')
            || (normalized.len() >= 3
                && normalized.as_bytes()[1] == b':'
                && (normalized.as_bytes()[2] == b'/' || normalized.as_bytes()[2] == b'\\'));
        if is_abs {
            return None;
        }
        let parts: Vec<&str> = normalized.split('/').collect();
        if parts.len() != 2 || parts[0] != "scene_blocks" {
            return None;
        }
        let fname = parts[1];
        if fname.is_empty() || fname == "." || fname == ".." || !fname.to_lowercase().ends_with(".md") {
            return None;
        }
        let data_dir = Path::new(&current_config().config_dir).join("rmemory");
        let scene_root = data_dir.join("scene_blocks");
        let candidate = scene_root.join(fname);
        let canonical_scene = std::fs::canonicalize(&scene_root).ok();
        let canonical_candidate = std::fs::canonicalize(&candidate).ok();
        if let (Some(cs), Some(cc)) = (&canonical_scene, &canonical_candidate) {
            if !cc.starts_with(cs) {
                return None;
            }
        }
        let meta = std::fs::metadata(&candidate).ok()?;
        if !meta.is_file() {
            return None;
        }
        std::fs::read_to_string(&candidate).ok()
    })();
    match read_result {
        None => (
            format!("Failed to read scenario block file: File not found: {}", file_path),
            false,
        ),
        Some(content) => {
            let sep = "-".repeat(70);
            (
                format!(
                    "{sep}\nSCENARIO BLOCK FILE: {file_path}\n{sep}\n\n{content}\n{sep}"
                ),
                false,
            )
        }
    }
}

const CDP_PORT_CLOSED_MSG: &str = "Chrome is not running with --remote-debugging-port=9222. Launch Chrome via launch_chrome_profile(remoteDebuggingPort: 9222) or run scripts/chrome-debug.bat, then retry. launch_chrome_profile uses an isolated debug profile, so it starts without closing or killing the user's running Chrome instances. FORBIDDEN: Do NOT attempt to kill the user's running Chrome processes with taskkill or shell commands.";

fn cdp_port(args: &Value) -> u16 {
    if let Some(p) = args
        .get("debug_port")
        .and_then(|v| v.as_i64().or_else(|| v.as_f64().map(|f| f.trunc() as i64)))
    {
        if p > 0 && p <= 65535 {
            return p as u16;
        }
    }
    if let Ok(env_port) = std::env::var("SUPERAGENT_CDP_PORT") {
        if let Ok(p) = env_port.trim().parse::<u16>() {
            if p > 0 {
                return p;
            }
        }
    }
    9222
}

fn cdp_http_get_json(port: u16, path: &str) -> Result<Value, String> {
    let url = format!("http://127.0.0.1:{port}{path}");
    match http_get_text(&url) {
        Ok((status, body, _)) => {
            if status != 200 {
                return Err(format!(
                    "CDP endpoint {path} returned HTTP {status}; expected 200 with a JSON body."
                ));
            }
            serde_json::from_str::<Value>(&body)
                .map_err(|e| format!("Invalid JSON from CDP endpoint {path}: {e}"))
        }
        Err(e) => {
            if e.contains("10061") || e.to_lowercase().contains("connection refused") {
                Err(CDP_PORT_CLOSED_MSG.to_string())
            } else {
                Err(e)
            }
        }
    }
}

fn cdp_list_targets(port: u16) -> Result<Vec<Value>, String> {
    let value = cdp_http_get_json(port, "/json/list")?;
    match value {
        Value::Array(items) => Ok(items),
        _ => Err("Unexpected response from CDP /json/list (not an array).".to_string()),
    }
}

struct CdpClient {
    ws: tungstenite::WebSocket<tungstenite::stream::MaybeTlsStream<std::net::TcpStream>>,
    next_id: i64,
}

fn cdp_connect(ws_url: &str) -> Result<CdpClient, String> {
    let (mut ws, _) = tungstenite::connect(ws_url)
        .map_err(|e| format!("Could not connect to CDP websocket {ws_url}: {e}"))?;
    if let tungstenite::stream::MaybeTlsStream::Plain(stream) = ws.get_ref() {
        let _ = stream.set_read_timeout(Some(std::time::Duration::from_secs(30)));
        let _ = stream.set_write_timeout(Some(std::time::Duration::from_secs(15)));
    }
    Ok(CdpClient { ws, next_id: 0 })
}

impl CdpClient {
    fn call(&mut self, method: &str, params: Value) -> Result<Value, String> {
        self.next_id += 1;
        let id = self.next_id;
        let request = serde_json::json!({"id": id, "method": method, "params": params});
        self.ws
            .send(tungstenite::Message::Text(request.to_string().into()))
            .map_err(|e| format!("CDP send failed: {e}"))?;
        loop {
            let frame = self
                .ws
                .read()
                .map_err(|e| format!("CDP receive failed: {e}"))?;
            let text = match frame {
                tungstenite::Message::Text(t) => t,
                tungstenite::Message::Ping(p) => {
                    let _ = self.ws.send(tungstenite::Message::Pong(p));
                    continue;
                }
                tungstenite::Message::Close(_) => {
                    return Err("CDP connection closed by browser".to_string())
                }
                _ => continue,
            };
            let Ok(value) = serde_json::from_str::<Value>(&text) else {
                continue;
            };
            if value.get("id").and_then(|v| v.as_i64()) != Some(id) {
                continue;
            }
            if let Some(error) = value.get("error") {
                let message = error
                    .get("message")
                    .and_then(|m| m.as_str())
                    .unwrap_or("CDP error")
                    .to_string();
                return Err(message);
            }
            return Ok(value.get("result").cloned().unwrap_or(Value::Null));
        }
    }
}

fn cdp_browser_client(port: u16) -> Result<CdpClient, String> {
    let version = cdp_http_get_json(port, "/json/version")?;
    let ws_url = version
        .get("webSocketDebuggerUrl")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    if ws_url.is_empty() {
        return Err("CDP /json/version did not return webSocketDebuggerUrl".to_string());
    }
    cdp_connect(&ws_url)
}

fn cdp_page_client(
    port: u16,
    target_id: Option<&str>,
) -> Result<(CdpClient, String), String> {
    let targets = cdp_list_targets(port)?;
    let pages: Vec<&Value> = targets
        .iter()
        .filter(|t| {
            let ty = t.get("type").and_then(|v| v.as_str()).unwrap_or("");
            (ty == "page" || ty == "webview")
                && t.get("webSocketDebuggerUrl")
                    .and_then(|v| v.as_str())
                    .map(|u| !u.is_empty())
                    .unwrap_or(false)
        })
        .collect();
    let chosen = match target_id {
        Some(want) => pages
            .iter()
            .find(|t| t.get("id").and_then(|v| v.as_str()) == Some(want))
            .cloned(),
        None => pages.first().cloned(),
    };
    let Some(target) = chosen else {
        return Err(
            "No Chrome page target is available. Open a tab with new_tab first."
                .to_string(),
        );
    };
    let tid = target
        .get("id")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let ws_url = target
        .get("webSocketDebuggerUrl")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let client = cdp_connect(&ws_url)?;
    Ok((client, tid))
}

fn cdp_listening_pid(port: u16) -> Option<u32> {
    #[cfg(windows)]
    {
        let out = std::process::Command::new("netstat")
            .args(["-ano", "-p", "TCP"])
            .output()
            .ok()?;
        let text = String::from_utf8_lossy(&out.stdout);
        let needle = format!("127.0.0.1:{port}");
        for line in text.lines() {
            if line.contains(&needle) && line.contains("LISTENING") {
                if let Some(last) = line.split_whitespace().last() {
                    if let Ok(pid) = last.parse::<u32>() {
                        return Some(pid);
                    }
                }
            }
        }
        None
    }
    #[cfg(not(windows))]
    {
        None
    }
}

fn execute_browser_runtime_status(args: &Value) -> (String, bool) {
    let port: u16 = args
        .get("port")
        .and_then(|v| v.as_i64().or_else(|| v.as_f64().map(|f| f.trunc() as i64)))
        .filter(|p| *p > 0 && *p <= 65535)
        .map(|p| p as u16)
        .unwrap_or(9222);
    let addr: std::net::SocketAddr = ([127, 0, 0, 1], port).into();
    let listening = std::net::TcpStream::connect_timeout(
        &addr,
        std::time::Duration::from_millis(500),
    )
    .is_ok();
    let mut version_ok = false;
    let mut browser_version: Option<String> = None;
    let mut target_count: Option<usize> = None;
    let mut error_note: Option<String> = None;
    if listening {
        match cdp_http_get_json(port, "/json/version") {
            Ok(v) => {
                version_ok = true;
                browser_version = v
                    .get("Browser")
                    .and_then(|x| x.as_str())
                    .map(|s| s.to_string());
            }
            Err(e) => error_note = Some(e),
        }
        if let Ok(targets) = cdp_list_targets(port) {
            target_count = Some(targets.len());
        }
    }
    let status_label = if !listening {
        "⚪ Stopped"
    } else if version_ok {
        "🟢 Healthy"
    } else {
        "🔴 Unhealthy"
    };
    let mut lines: Vec<String> = vec![
        format!("### Browser Runtime Health (Port {})", port),
        format!("**Status**: {}", status_label),
        if listening {
            format!("**Listening**: Yes (127.0.0.1:{})", port)
        } else {
            "**Listening**: No".to_string()
        },
    ];
    if listening {
        if let Some(pid) = cdp_listening_pid(port) {
            lines.push(format!("**PID**: {}", pid));
        }
        if let Some(bv) = &browser_version {
            lines.push(format!("**Browser**: {}", bv));
        }
        if let Some(n) = target_count {
            lines.push(format!("**Open Targets**: {}", n));
        }
        if let Some(e) = &error_note {
            lines.push(format!("**Error / Warning**: {}", e));
        }
    }
    (lines.join("\n"), false)
}

fn execute_control_chrome_cdp(
    req: &TurnRequest,
    tc: &ToolCallAccum,
    args: &Value,
    description: &str,
) -> (String, bool) {
    let command = team_arg_string(args, "command");
    let supported = [
        "list_targets",
        "new_tab",
        "close_tab",
        "activate",
        "navigate",
        "evaluate",
        "snapshot",
        "read_page",
        "screenshot",
        "get_cookies",
    ];
    if command.is_empty() {
        return (
            "control_chrome_cdp failed: command is required.".to_string(),
            true,
        );
    }
    if !supported.contains(&command.as_str()) {
        return (
            format!(
                "control_chrome_cdp failed: CDP command \"{}\" is not supported by the slice host yet (supported: {}).",
                command,
                supported.join(", ")
            ),
            true,
        );
    }
    if command != "list_targets"
        && !session_granted(&req.session_id)
        && yolo_mode() == "off"
        && !ask_permission(req, tc, args, description, false)
    {
        return ("Permission denied by user".to_string(), true);
    }
    let payload: Value = match args.get("payload") {
        Some(Value::String(s)) => {
            serde_json::from_str::<Value>(s).unwrap_or(Value::Null)
        }
        Some(v) => v.clone(),
        None => Value::Null,
    };
    let field = |key: &str| -> Value {
        match args.get(key) {
            Some(v) if !v.is_null() => v.clone(),
            _ => payload.get(key).cloned().unwrap_or(Value::Null),
        }
    };
    let field_str = |key: &str| -> String {
        match field(key) {
            Value::String(s) => s,
            Value::Number(n) => n.to_string(),
            Value::Bool(b) => b.to_string(),
            _ => String::new(),
        }
    };
    let port = cdp_port(args);
    let target_id_opt: Option<String> = {
        let t = field_str("targetId");
        if t.is_empty() {
            None
        } else {
            Some(t)
        }
    };
    let run = (|| -> Result<String, String> {
        match command.as_str() {
            "list_targets" => {
                let targets = cdp_list_targets(port)?;
                if targets.is_empty() {
                    return Ok("No CDP targets.".to_string());
                }
                let lines: Vec<String> = targets
                    .iter()
                    .map(|t| {
                        format!(
                            "- {} [{}] {} — {}",
                            t.get("id").and_then(|v| v.as_str()).unwrap_or("?"),
                            t.get("type").and_then(|v| v.as_str()).unwrap_or("?"),
                            t.get("title").and_then(|v| v.as_str()).unwrap_or(""),
                            t.get("url").and_then(|v| v.as_str()).unwrap_or("")
                        )
                    })
                    .collect();
                Ok(lines.join("\n"))
            }
            "new_tab" => {
                let url = {
                    let u = field_str("url");
                    if u.is_empty() {
                        "about:blank".to_string()
                    } else {
                        u
                    }
                };
                let mut browser = cdp_browser_client(port)?;
                let result = browser.call(
                    "Target.createTarget",
                    serde_json::json!({"url": url}),
                )?;
                let tid = result
                    .get("targetId")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                if tid.is_empty() {
                    return Err("CDP Target.createTarget returned no targetId".to_string());
                }
                Ok(format!("Opened new tab {}: {}", tid, url))
            }
            "close_tab" => {
                let tid = match &target_id_opt {
                    Some(t) => t.clone(),
                    None => {
                        let targets = cdp_list_targets(port)?;
                        let first = targets
                            .iter()
                            .find(|t| {
                                t.get("type").and_then(|v| v.as_str()) == Some("page")
                            })
                            .and_then(|t| t.get("id").and_then(|v| v.as_str()))
                            .unwrap_or("")
                            .to_string();
                        if first.is_empty() {
                            return Err(
                                "No Chrome page target is available to close."
                                    .to_string(),
                            );
                        }
                        first
                    }
                };
                let mut browser = cdp_browser_client(port)?;
                let result = browser.call(
                    "Target.closeTarget",
                    serde_json::json!({"targetId": tid}),
                )?;
                if result.get("success").and_then(|v| v.as_bool()) == Some(false) {
                    return Err(format!("CDP Target.closeTarget failed for {tid}"));
                }
                Ok(format!("Closed tab {}", tid))
            }
            "activate" => {
                let tid = match &target_id_opt {
                    Some(t) => t.clone(),
                    None => {
                        let targets = cdp_list_targets(port)?;
                        let first = targets
                            .iter()
                            .find(|t| {
                                t.get("type").and_then(|v| v.as_str()) == Some("page")
                            })
                            .and_then(|t| t.get("id").and_then(|v| v.as_str()))
                            .unwrap_or("")
                            .to_string();
                        if first.is_empty() {
                            return Err(
                                "No Chrome page target is available to activate."
                                    .to_string(),
                            );
                        }
                        first
                    }
                };
                let mut browser = cdp_browser_client(port)?;
                browser.call(
                    "Target.activateTarget",
                    serde_json::json!({"targetId": tid}),
                )?;
                Ok(format!("Activated tab {}", tid))
            }
            "navigate" => {
                let url = field_str("url");
                if url.is_empty() {
                    return Err("navigate requires a url".to_string());
                }
                let (mut client, _tid) =
                    cdp_page_client(port, target_id_opt.as_deref())?;
                let _ = client.call("Page.enable", serde_json::json!({}));
                let result = client.call(
                    "Page.navigate",
                    serde_json::json!({"url": url}),
                )?;
                for _ in 0..10 {
                    let ready = client.call(
                        "Runtime.evaluate",
                        serde_json::json!({"expression": "document.readyState", "returnByValue": true}),
                    );
                    match ready {
                        Ok(v) => {
                            if v.pointer("/result/value").and_then(|x| x.as_str())
                                == Some("complete")
                            {
                                break;
                            }
                        }
                        Err(_) => break,
                    }
                    std::thread::sleep(std::time::Duration::from_millis(300));
                }
                let frame = result
                    .get("frameId")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                if frame.is_empty() {
                    Ok(format!("Navigated to {}", url))
                } else {
                    Ok(format!("Navigated to {} (frame {})", url, frame))
                }
            }
            "evaluate" => {
                let expression = field_str("expression");
                if expression.is_empty() {
                    return Err("evaluate requires payload.expression".to_string());
                }
                let (mut client, _tid) =
                    cdp_page_client(port, target_id_opt.as_deref())?;
                let result = client.call(
                    "Runtime.evaluate",
                    serde_json::json!({"expression": expression, "returnByValue": true}),
                )?;
                if let Some(exc) = result.get("exceptionDetails") {
                    let text = exc
                        .pointer("/exception/description")
                        .and_then(|v| v.as_str())
                        .or_else(|| exc.get("text").and_then(|v| v.as_str()))
                        .unwrap_or("unknown evaluation error");
                    return Err(format!("Page evaluation failed: {text}"));
                }
                let inner = result.get("result").cloned().unwrap_or(Value::Null);
                if let Some(v) = inner.get("value") {
                    return Ok(match v {
                        Value::String(s) => s.clone(),
                        Value::Number(n) => n.to_string(),
                        Value::Bool(b) => b.to_string(),
                        other => serde_json::to_string_pretty(other)
                            .unwrap_or_else(|_| other.to_string()),
                    });
                }
                if let Some(u) = inner.get("unserializableValue") {
                    return Ok(u.to_string());
                }
                if let Some(d) = inner.get("description").and_then(|v| v.as_str()) {
                    return Ok(d.to_string());
                }
                Ok(inner
                    .get("type")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string())
            }
            "snapshot" | "read_page" => {
                let (mut client, _tid) =
                    cdp_page_client(port, target_id_opt.as_deref())?;
                let expression = "JSON.stringify({title:document.title,url:location.href,text:(document.body?document.body.innerText:\"\").slice(0,20000)})";
                let result = client.call(
                    "Runtime.evaluate",
                    serde_json::json!({"expression": expression, "returnByValue": true}),
                )?;
                let raw = result
                    .pointer("/result/value")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                let parsed: Value =
                    serde_json::from_str(raw).unwrap_or(Value::Null);
                let title = parsed
                    .get("title")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                let url = parsed
                    .get("url")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                let text = parsed
                    .get("text")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                Ok(format!("{}\n{}\n\n{}", title, url, text))
            }
            "screenshot" => {
                let (mut client, _tid) =
                    cdp_page_client(port, target_id_opt.as_deref())?;
                let _ = client.call("Page.enable", serde_json::json!({}));
                let full_page = field("fullPage")
                    .as_bool()
                    .unwrap_or(false);
                let result = client.call(
                    "Page.captureScreenshot",
                    serde_json::json!({"format": "png", "captureBeyondViewport": full_page}),
                )?;
                let data_b64 = result
                    .get("data")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                if data_b64.is_empty() {
                    return Err("CDP screenshot returned no image data".to_string());
                }
                use base64::Engine as _;
                let bytes = base64::engine::general_purpose::STANDARD
                    .decode(data_b64.as_bytes())
                    .map_err(|e| format!("Screenshot base64 decode failed: {e}"))?;
                let out_arg = field_str("outputPath");
                let out_path = if out_arg.is_empty() {
                    let stamp = iso_from_ms(now_ms_i64()).replace([':', '.'], "-");
                    format!(
                        "{}/.superagent/screenshots/cdp-{}.png",
                        req.workspace.trim_end_matches('/'),
                        stamp
                    )
                } else {
                    resolve_against_workspace(&req.workspace, &out_arg)
                };
                if let Some(parent) = Path::new(&out_path).parent() {
                    let _ = std::fs::create_dir_all(parent);
                }
                std::fs::write(&out_path, &bytes)
                    .map_err(|e| format!("Writing screenshot failed: {e}"))?;
                Ok(format!(
                    "Screenshot saved: {}",
                    out_path.replace('\\', "/")
                ))
            }
            "get_cookies" => {
                let (mut client, _tid) =
                    cdp_page_client(port, target_id_opt.as_deref())?;
                let _ = client.call("Network.enable", serde_json::json!({}));
                let result =
                    client.call("Network.getCookies", serde_json::json!({}))?;
                let cookies = result.get("cookies").cloned().unwrap_or(result);
                Ok(serde_json::to_string_pretty(&cookies)
                    .unwrap_or_else(|_| cookies.to_string()))
            }
            _ => Err(format!("unsupported CDP command {command}")),
        }
    })();
    match run {
        Ok(text) => (text, false),
        Err(e) => (format!("control_chrome_cdp failed: {e}"), true),
    }
}

fn officecli_bin() -> String {
    let local = Path::new(&current_config().config_dir)
        .join("bin")
        .join(if cfg!(windows) {
            "officecli.exe"
        } else {
            "officecli"
        });
    if local.exists() {
        local.to_string_lossy().replace('\\', "/")
    } else {
        "officecli".to_string()
    }
}

fn run_officecli_view_text(bytes: &[u8], ext: &str) -> Option<String> {
    let tmp = std::env::temp_dir().join(format!(
        "sa-doc-{}-{}.{}",
        std::process::id(),
        rand_hex(8),
        ext
    ));
    if std::fs::write(&tmp, bytes).is_err() {
        return None;
    }
    let result = std::process::Command::new(officecli_bin())
        .args(["view", "text"])
        .arg(&tmp)
        .output();
    let _ = std::fs::remove_file(&tmp);
    let out = result.ok()?;
    let stdout = String::from_utf8_lossy(&out.stdout).into_owned();
    if out.status.success() && !stdout.trim().is_empty() {
        Some(stdout)
    } else {
        None
    }
}

fn zip_read_entries(data: &[u8]) -> Result<Vec<(String, Vec<u8>)>, String> {
    fn u16_at(d: &[u8], off: usize) -> Option<u16> {
        d.get(off..off + 2)
            .map(|b| u16::from_le_bytes([b[0], b[1]]))
    }
    fn u32_at(d: &[u8], off: usize) -> Option<u32> {
        d.get(off..off + 4)
            .map(|b| u32::from_le_bytes([b[0], b[1], b[2], b[3]]))
    }
    if data.len() < 22 {
        return Err("file is too small to be a zip archive".to_string());
    }
    // Find End Of Central Directory by scanning backwards.
    let scan_start = data.len().saturating_sub(65_557);
    let mut eocd: Option<usize> = None;
    let mut i = data.len() - 22;
    loop {
        if data[i..i + 4] == [0x50, 0x4b, 0x05, 0x06] {
            eocd = Some(i);
            break;
        }
        if i == scan_start || i == 0 {
            break;
        }
        i -= 1;
    }
    let Some(eocd) = eocd else {
        return Err("zip end-of-central-directory not found".to_string());
    };
    let total = u16_at(data, eocd + 10).unwrap_or(0) as usize;
    let cd_offset = u32_at(data, eocd + 16).unwrap_or(0) as usize;
    let mut out: Vec<(String, Vec<u8>)> = Vec::new();
    let mut pos = cd_offset;
    for _ in 0..total {
        if u32_at(data, pos) != Some(0x0201_4b50) {
            return Err("invalid zip central directory".to_string());
        }
        let method = u16_at(data, pos + 10).unwrap_or(0);
        let comp_size = u32_at(data, pos + 20).unwrap_or(0) as usize;
        let name_len = u16_at(data, pos + 28).unwrap_or(0) as usize;
        let extra_len = u16_at(data, pos + 30).unwrap_or(0) as usize;
        let comment_len = u16_at(data, pos + 32).unwrap_or(0) as usize;
        let local_off = u32_at(data, pos + 42).unwrap_or(0) as usize;
        let name_start = pos + 46;
        let name = String::from_utf8_lossy(data.get(name_start..name_start + name_len).unwrap_or(&[]))
            .into_owned();
        // Local header -> compressed data.
        if u32_at(data, local_off) != Some(0x0403_4b50) {
            return Err("invalid zip local header".to_string());
        }
        let l_name_len = u16_at(data, local_off + 26).unwrap_or(0) as usize;
        let l_extra_len = u16_at(data, local_off + 28).unwrap_or(0) as usize;
        let data_start = local_off + 30 + l_name_len + l_extra_len;
        let comp = data
            .get(data_start..data_start + comp_size)
            .ok_or_else(|| "zip entry data out of bounds".to_string())?;
        let decoded: Vec<u8> = match method {
            0 => comp.to_vec(),
            8 => {
                use std::io::Read as _;
                let mut decoder = flate2::read::DeflateDecoder::new(comp);
                let mut buf: Vec<u8> = Vec::new();
                decoder
                    .read_to_end(&mut buf)
                    .map_err(|e| format!("zip inflate failed: {e}"))?;
                buf
            }
            other => return Err(format!("unsupported zip compression method {other}")),
        };
        out.push((name, decoded));
        pos = name_start + name_len + extra_len + comment_len;
    }
    Ok(out)
}

fn zip_entry<'a>(entries: &'a [(String, Vec<u8>)], name: &str) -> Option<&'a [u8]> {
    entries
        .iter()
        .find(|(n, _)| n == name)
        .map(|(_, d)| d.as_slice())
}

fn xml_unescape(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut rest = s;
    loop {
        match rest.find('&') {
            None => {
                out.push_str(rest);
                break;
            }
            Some(idx) => {
                out.push_str(&rest[..idx]);
                let after = &rest[idx..];
                let semi = after.find(';');
                match semi {
                    Some(slen) if slen <= 12 => {
                        let ent = &after[1..slen];
                        let replacement: Option<String> = match ent {
                            "lt" => Some("<".to_string()),
                            "gt" => Some(">".to_string()),
                            "amp" => Some("&".to_string()),
                            "quot" => Some("\"".to_string()),
                            "apos" => Some("'".to_string()),
                            _ => {
                                if let Some(hex) = ent.strip_prefix("#x").or_else(|| ent.strip_prefix("#X")) {
                                    u32::from_str_radix(hex, 16)
                                        .ok()
                                        .and_then(char::from_u32)
                                        .map(|c| c.to_string())
                                } else if let Some(dec) = ent.strip_prefix('#') {
                                    dec.parse::<u32>()
                                        .ok()
                                        .and_then(char::from_u32)
                                        .map(|c| c.to_string())
                                } else {
                                    None
                                }
                            }
                        };
                        match replacement {
                            Some(r) => {
                                out.push_str(&r);
                                rest = &after[slen + 1..];
                            }
                            None => {
                                out.push('&');
                                rest = &after[1..];
                            }
                        }
                    }
                    _ => {
                        out.push('&');
                        rest = &after[1..];
                    }
                }
            }
        }
    }
    out
}

fn docx_paragraphs(xml: &str) -> Vec<String> {
    let mut paragraphs: Vec<String> = Vec::new();
    let mut current: Option<String> = None;
    let bytes = xml.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'<' {
            let tag_end = match xml[i..].find('>') {
                Some(rel) => i + rel,
                None => break,
            };
            let tag = &xml[i + 1..tag_end];
            let tag_name = tag
                .trim_start_matches('/')
                .split_whitespace()
                .next()
                .unwrap_or("");
            match tag_name {
                "w:p" if !tag.starts_with('/') => {
                    if let Some(done) = current.take() {
                        paragraphs.push(done);
                    }
                    current = Some(String::new());
                }
                "/w:p" => {
                    if let Some(done) = current.take() {
                        paragraphs.push(done);
                    }
                }
                "w:t" if !tag.starts_with('/') => {
                    if let Some(buf) = &mut current {
                        let close = xml[tag_end..]
                            .find("</w:t>")
                            .map(|rel| tag_end + rel);
                        if let Some(close_at) = close {
                            buf.push_str(&xml_unescape(&xml[tag_end + 1..close_at]));
                            i = close_at + 6;
                            continue;
                        }
                    }
                }
                "w:tab" => {
                    if let Some(buf) = &mut current {
                        buf.push('\t');
                    }
                }
                "w:br" => {
                    if let Some(buf) = &mut current {
                        buf.push('\n');
                    }
                }
                _ => {}
            }
            i = tag_end + 1;
        } else {
            i += 1;
        }
    }
    if let Some(done) = current.take() {
        paragraphs.push(done);
    }
    paragraphs
}

fn docx_to_text(data: &[u8]) -> Result<String, String> {
    let entries = zip_read_entries(data)?;
    let xml_bytes = zip_entry(&entries, "word/document.xml")
        .ok_or_else(|| "word/document.xml missing".to_string())?;
    let xml = String::from_utf8_lossy(xml_bytes).into_owned();
    let paras: Vec<String> = docx_paragraphs(&xml)
        .into_iter()
        .filter(|p| !p.trim().is_empty())
        .collect();
    Ok(paras.join("\n\n"))
}

fn xml_attr<'a>(tag: &'a str, name: &str) -> Option<&'a str> {
    let pat_d = format!("{name}=\"");
    if let Some(idx) = tag.find(&pat_d) {
        let start = idx + pat_d.len();
        let end = tag[start..].find('"').map(|r| start + r)?;
        return Some(&tag[start..end]);
    }
    let pat_s = format!("{name}='");
    let idx = tag.find(&pat_s)?;
    let start = idx + pat_s.len();
    let end = tag[start..].find('\'').map(|r| start + r)?;
    Some(&tag[start..end])
}

fn xml_inner_texts(xml: &str, local: &str) -> Vec<String> {
    // Concatenated <t> contents per <si> handled by caller via tag scan.
    let open_pat = format!("<{local}");
    let close_pat = format!("</{local}>");
    let mut out: Vec<String> = Vec::new();
    let mut rest = xml;
    loop {
        let Some(start_rel) = rest.find(&open_pat) else {
            break;
        };
        let after_open = &rest[start_rel..];
        let Some(gt_rel) = after_open.find('>') else {
            break;
        };
        let text_start = start_rel + gt_rel + 1;
        match rest[text_start..].find(&close_pat) {
            Some(end_rel) => {
                out.push(xml_unescape(&rest[text_start..text_start + end_rel]));
                rest = &rest[text_start + end_rel + close_pat.len()..];
            }
            None => break,
        }
    }
    out
}

fn xlsx_shared_strings(entries: &[(String, Vec<u8>)]) -> Vec<String> {
    let Some(xml_bytes) = zip_entry(entries, "xl/sharedStrings.xml") else {
        return Vec::new();
    };
    let xml = String::from_utf8_lossy(xml_bytes).into_owned();
    let mut items: Vec<String> = Vec::new();
    let mut rest = xml.as_str();
    loop {
        let Some(start_rel) = rest.find("<si") else {
            break;
        };
        let after = &rest[start_rel..];
        let Some(end_rel) = after.find("</si>") else {
            break;
        };
        let chunk = &after[..end_rel];
        items.push(xml_inner_texts(chunk, "t").join(""));
        rest = &after[end_rel + 5..];
    }
    items
}

fn csv_escape(value: &str) -> String {
    if value.contains(',') || value.contains('"') || value.contains('\n') {
        format!("\"{}\"", value.replace('"', "\"\""))
    } else {
        value.to_string()
    }
}

fn xlsx_sheet_rows(xml: &str, shared: &[String]) -> Vec<Vec<String>> {
    let mut rows: Vec<Vec<String>> = Vec::new();
    let mut rest = xml;
    loop {
        let Some(row_rel) = rest.find("<row") else {
            break;
        };
        let after = &rest[row_rel..];
        let Some(row_end_rel) = after.find("</row>").or_else(|| after.find("<row")) else {
            break;
        };
        let row_chunk = &after[..row_end_rel];
        // Cells
        let mut cells: Vec<(usize, String)> = Vec::new();
        let mut crest = row_chunk;
        loop {
            let Some(c_rel) = crest.find("<c") else {
                break;
            };
            let c_after = &crest[c_rel..];
            let Some(gt_rel) = c_after.find('>') else {
                break;
            };
            let open_tag = &c_after[..gt_rel];
            let col_idx: usize = xml_attr(open_tag, "r")
                .map(|r| {
                    let letters: String =
                        r.chars().take_while(|c| c.is_ascii_alphabetic()).collect();
                    let mut n: i64 = 0;
                    for ch in letters.chars() {
                        n = n * 26 + (ch.to_ascii_uppercase() as i64 - 'A' as i64 + 1);
                    }
                    (n.max(1) - 1) as usize
                })
                .unwrap_or(0);
            let cell_type = xml_attr(open_tag, "t").unwrap_or("");
            let cell_end = c_after.find("</c>").map(|r| r).unwrap_or(c_after.len());
            let cell_body = &c_after[gt_rel + 1..cell_end];
            let value: String = if cell_type == "s" {
                let idx_text = xml_inner_texts(cell_body, "v")
                    .join("")
                    .trim()
                    .to_string();
                idx_text
                    .parse::<usize>()
                    .ok()
                    .and_then(|i| shared.get(i).cloned())
                    .unwrap_or_default()
            } else if cell_type == "inlineStr" {
                xml_inner_texts(cell_body, "t").join("")
            } else {
                xml_inner_texts(cell_body, "v").join("")
            };
            cells.push((col_idx, value));
            if cell_end >= c_after.len() {
                break;
            }
            crest = &c_after[cell_end + 4..];
        }
        if !cells.is_empty() {
            cells.sort_by_key(|(idx, _)| *idx);
            let max_col = cells.iter().map(|(i, _)| *i).max().unwrap_or(0);
            let mut fields: Vec<String> = vec![String::new(); max_col + 1];
            for (idx, v) in cells {
                fields[idx] = csv_escape(&v);
            }
            rows.push(fields);
        }
        rest = &after[row_end_rel..];
        if row_end_rel == 0 {
            break;
        }
    }
    rows
}

fn xlsx_sheet_csv(xml: &str, shared: &[String]) -> String {
    xlsx_sheet_rows(xml, shared)
        .iter()
        .map(|fields| fields.join(","))
        .collect::<Vec<_>>()
        .join("\n")
}

fn xlsx_to_sheets(data: &[u8]) -> Result<Vec<(String, String)>, String> {
    let entries = zip_read_entries(data)?;
    let shared = xlsx_shared_strings(&entries);
    let workbook_xml = zip_entry(&entries, "xl/workbook.xml")
        .ok_or_else(|| "xl/workbook.xml missing".to_string())?;
    let workbook = String::from_utf8_lossy(workbook_xml).into_owned();
    let rels_map: Vec<(String, String)> = {
        let rels_xml = zip_entry(&entries, "xl/_rels/workbook.xml.rels")
            .map(|b| String::from_utf8_lossy(b).into_owned())
            .unwrap_or_default();
        let mut v: Vec<(String, String)> = Vec::new();
        let mut rest = rels_xml.as_str();
        loop {
            let Some(rel) = rest.find("<Relationship") else {
                break;
            };
            let after = &rest[rel..];
            let Some(gt) = after.find('>') else {
                break;
            };
            let tag = &after[..gt];
            if let (Some(id), Some(target)) =
                (xml_attr(tag, "Id"), xml_attr(tag, "Target"))
            {
                v.push((id.to_string(), target.to_string()));
            }
            rest = &after[gt + 1..];
        }
        v
    };
    let mut sheets: Vec<(String, String)> = Vec::new();
    let mut rest = workbook.as_str();
    loop {
        let Some(rel) = rest.find("<sheet") else {
            break;
        };
        let after = &rest[rel..];
        let Some(gt) = after.find('>') else {
            break;
        };
        let tag = &after[..gt];
        let name = xml_attr(tag, "name").unwrap_or("Sheet").to_string();
        let rid = xml_attr(tag, "r:id").unwrap_or("").to_string();
        let target = rels_map
            .iter()
            .find(|(id, _)| *id == rid)
            .map(|(_, t)| t.clone())
            .unwrap_or_default();
        let entry_name = if let Some(stripped) = target.strip_prefix('/') {
            stripped.to_string()
        } else if target.starts_with("xl/") {
            target.clone()
        } else {
            format!("xl/{target}")
        };
        if let Some(xml_bytes) = zip_entry(&entries, &entry_name) {
            let xml = String::from_utf8_lossy(xml_bytes).into_owned();
            sheets.push((name, xlsx_sheet_csv(&xml, &shared)));
        }
        rest = &after[gt + 1..];
    }
    Ok(sheets)
}

/// Minimal PDF text extraction: inflate FlateDecode streams (raw fallback)
/// and pull literal/hex strings out of content streams in order.
fn pdf_extract_text(data: &[u8]) -> String {
    fn decode_literal(s: &str) -> String {
        let mut out: Vec<u8> = Vec::new();
        let bytes = s.as_bytes();
        let mut i = 0usize;
        while i < bytes.len() {
            match bytes[i] {
                b'\\' if i + 1 < bytes.len() => {
                    let n = bytes[i + 1];
                    match n {
                        b'n' => out.push(b'\n'),
                        b'r' => out.push(b'\r'),
                        b't' => out.push(b'\t'),
                        b'b' => out.push(8),
                        b'f' => out.push(12),
                        b'(' | b')' | b'\\' => out.push(n),
                        b'0'..=b'7' => {
                            let mut val: u32 = (n - b'0') as u32;
                            let mut count = 1;
                            let mut j = i + 2;
                            while count < 3 && j < bytes.len() && (b'0'..=b'7').contains(&bytes[j]) {
                                val = val * 8 + (bytes[j] - b'0') as u32;
                                count += 1;
                                j += 1;
                            }
                            out.push((val & 0xff) as u8);
                            i = j;
                            continue;
                        }
                        _ => out.push(n),
                    }
                    i += 2;
                }
                b => {
                    out.push(b);
                    i += 1;
                }
            }
        }
        decode_pdf_bytes(&out)
    }
    fn decode_pdf_bytes(bytes: &[u8]) -> String {
        if bytes.len() >= 2 && bytes[0] == 0xfe && bytes[1] == 0xff {
            let mut s = String::new();
            let mut k = 2;
            while k + 1 < bytes.len() + 1 && k + 1 < bytes.len() {
                let cp = ((bytes[k] as u32) << 8) | bytes[k + 1] as u32;
                if let Some(ch) = char::from_u32(cp) {
                    s.push(ch);
                }
                k += 2;
            }
            return s;
        }
        bytes.iter().map(|b| *b as char).collect()
    }
    fn decode_hex(s: &str) -> String {
        let clean: Vec<u8> = s
            .bytes()
            .filter(|b| !b.is_ascii_whitespace())
            .collect();
        let mut out: Vec<u8> = Vec::new();
        let mut i = 0;
        while i < clean.len() {
            let hi = (clean[i] as char).to_digit(16).unwrap_or(0) as u8;
            let lo = if i + 1 < clean.len() {
                (clean[i + 1] as char).to_digit(16).unwrap_or(0) as u8
            } else {
                0
            };
            out.push((hi << 4) | lo);
            i += 2;
        }
        decode_pdf_bytes(&out)
    }
    fn stream_text(content: &str) -> String {
        let bytes = content.as_bytes();
        let mut out = String::new();
        let mut i = 0usize;
        let mut last_was_string = false;
        while i < bytes.len() {
            match bytes[i] {
                b'(' => {
                    // Literal string with nesting.
                    let mut depth = 1i32;
                    let mut j = i + 1;
                    let mut raw: Vec<u8> = Vec::new();
                    while j < bytes.len() && depth > 0 {
                        match bytes[j] {
                            b'\\' => {
                                raw.push(b'\\');
                                if j + 1 < bytes.len() {
                                    raw.push(bytes[j + 1]);
                                    j += 2;
                                    continue;
                                }
                                j += 1;
                            }
                            b'(' => {
                                depth += 1;
                                raw.push(bytes[j]);
                                j += 1;
                            }
                            b')' => {
                                depth -= 1;
                                if depth > 0 {
                                    raw.push(bytes[j]);
                                }
                                j += 1;
                            }
                            b => {
                                raw.push(b);
                                j += 1;
                            }
                        }
                    }
                    out.push_str(&decode_literal(&String::from_utf8_lossy(&raw)));
                    last_was_string = true;
                    i = j;
                }
                b'<' if i + 1 < bytes.len() && bytes[i + 1] != b'<' => {
                    match content[i + 1..].find('>') {
                        Some(rel) => {
                            out.push_str(&decode_hex(&content[i + 1..i + 1 + rel]));
                            last_was_string = true;
                            i = i + 1 + rel + 1;
                        }
                        None => break,
                    }
                }
                b'-' | b'0'..=b'9' => {
                    // Number token: TJ spacing heuristic.
                    let start = i;
                    if bytes[i] == b'-' {
                        i += 1;
                    }
                    while i < bytes.len()
                        && (bytes[i].is_ascii_digit() || bytes[i] == b'.')
                    {
                        i += 1;
                    }
                    let num_text = &content[start..i];
                    if last_was_string {
                        if let Ok(v) = num_text.parse::<f64>() {
                            if v <= -250.0 {
                                out.push(' ');
                            }
                        }
                    }
                }
                b'\'' | b'"' => {
                    out.push('\n');
                    last_was_string = false;
                    i += 1;
                }
                _ => {
                    if !(bytes[i] as char).is_whitespace() {
                        last_was_string = false;
                    }
                    i += 1;
                }
            }
        }
        out
    }
    let mut stream_texts: Vec<String> = Vec::new();
    let mut search_from = 0usize;
    while let Some(rel) = find_subsequence(&data[search_from..], b"stream") {
        let kw = search_from + rel;
        let after_kw = kw + 6;
        // Must be followed by CRLF or LF (and not "endstream").
        let data_start = if data.get(after_kw..after_kw + 2) == Some(b"\r\n") {
            after_kw + 2
        } else if data.get(after_kw) == Some(&b'\n') {
            after_kw + 1
        } else {
            search_from = after_kw;
            continue;
        };
        let Some(end_rel) = find_subsequence(&data[data_start..], b"endstream") else {
            break;
        };
        let raw = &data[data_start..data_start + end_rel];
        let trimmed_end = {
            let mut e = raw.len();
            while e > 0 && (raw[e - 1] == b'\n' || raw[e - 1] == b'\r') {
                e -= 1;
            }
            e
        };
        let raw = &raw[..trimmed_end];
        let decoded: Vec<u8> = {
            use std::io::Read as _;
            let mut d = flate2::read::DeflateDecoder::new(raw);
            let mut buf: Vec<u8> = Vec::new();
            if d.read_to_end(&mut buf).is_ok() && !buf.is_empty() {
                buf
            } else {
                raw.to_vec()
            }
        };
        let content = String::from_utf8_lossy(&decoded).into_owned();
        let text = stream_text(&content);
        if !text.trim().is_empty() {
            stream_texts.push(text.trim().to_string());
        }
        search_from = data_start + end_rel + 9;
    }
    stream_texts.join("\n\n")
}

fn find_subsequence(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || haystack.len() < needle.len() {
        return None;
    }
    haystack
        .windows(needle.len())
        .position(|w| w == needle)
}

const READ_DOCUMENT_TEXT_EXTS: &[&str] = &[
    "md", "markdown", "txt", "text", "rst", "log", "csv", "tsv", "json", "jsonc", "yaml",
    "yml", "xml", "html", "htm", "ini", "toml", "sql", "js", "jsx", "ts", "tsx", "mjs", "cjs",
    "css", "scss", "less", "py", "sh", "bash", "ps1", "bat", "cmd", "c", "h", "cpp", "hpp",
    "java", "go", "rs", "php", "rb", "vue", "svelte", "env", "gitignore",
];

fn execute_read_document(
    req: &TurnRequest,
    tc: &ToolCallAccum,
    args: &Value,
    description: &str,
) -> (String, bool) {
    let raw_path = team_arg_string(args, "filePath");
    if raw_path.trim().is_empty() {
        return ("Error: Invalid or missing filePath parameter".to_string(), false);
    }
    let resolved = resolve_against_workspace(&req.workspace, &raw_path);
    let meta = match std::fs::metadata(&resolved) {
        Ok(m) => m,
        Err(_) => {
            return (
                format!("Error: File not found at {}", resolved),
                false,
            )
        }
    };
    if meta.len() > 100 * 1024 * 1024 {
        let mb = meta.len() as f64 / 1024.0 / 1024.0;
        return (
            format!(
                "Error: File too large ({:.1} MB). 100 MB limit.",
                mb
            ),
            false,
        );
    }
    if !sub_scope_allows(req, std::slice::from_ref(&resolved)) {
        return scope_denied();
    }
    if file_policy(req, std::slice::from_ref(&resolved), false) == Policy::Prompt
        && !ask_permission(
            req,
            tc,
            args,
            description,
            is_protected_config_path(&resolved),
        )
    {
        return ("Permission denied by user".to_string(), true);
    }
    let bytes = match std::fs::read(&resolved) {
        Ok(b) => b,
        Err(e) => {
            return (
                format!("Error parsing document: {}", e),
                false,
            )
        }
    };
    let base = path_last_segment(&resolved);
    let ext = resolved
        .rsplit('.')
        .next()
        .filter(|_| resolved.contains('.'))
        .unwrap_or("")
        .to_lowercase();
    if READ_DOCUMENT_TEXT_EXTS.contains(&ext.as_str()) {
        let mut text = String::from_utf8_lossy(&bytes).into_owned();
        if text.starts_with('\u{feff}') {
            text.remove(0);
        }
        if text.contains('\u{0}') {
            return (
                format!(
                    "Error: File appears to be binary, not a readable text document: {}",
                    base
                ),
                false,
            );
        }
        let capped: String = text.chars().take(256_000).collect();
        return (
            format!("--- Text Document Content ({}) ---\n\n{}", base, capped),
            false,
        );
    }
    if ext == "docx" || ext == "xlsx" || ext == "xls" {
        if let Some(stdout) = run_officecli_view_text(&bytes, &ext) {
            return (
                format!(
                    "--- Document Content ({} via OfficeCLI) ---\n\n{}",
                    base, stdout
                ),
                false,
            );
        }
    }
    match ext.as_str() {
        "pdf" => {
            let text = pdf_extract_text(&bytes);
            let trimmed = text.trim();
            if trimmed.is_empty() {
                (
                    format!(
                        "--- PDF Document Content ({}) ---\n\nNo text content found (PDF may be scanned image or protected).",
                        base
                    ),
                    false,
                )
            } else {
                let capped: String = trimmed.chars().take(256_000).collect();
                (
                    format!("--- PDF Document Content ({}) ---\n\n{}", base, capped),
                    false,
                )
            }
        }
        "xlsx" | "xls" => match xlsx_to_sheets(&bytes) {
            Ok(sheets) => {
                let sections: Vec<String> = sheets
                    .iter()
                    .filter(|(_, csv)| !csv.trim().is_empty())
                    .map(|(name, csv)| format!("Sheet: {}\n{}", name, csv))
                    .collect();
                let body = if sections.is_empty() {
                    "No spreadsheet content found.".to_string()
                } else {
                    sections.join("\n\n")
                };
                (
                    format!("--- Excel Document Content ({}) ---\n\n{}", base, body),
                    false,
                )
            }
            Err(_) => (
                format!(
                    "--- Excel Document Content ({}) ---\n\nNo spreadsheet content found.",
                    base
                ),
                false,
            ),
        },
        "docx" => match docx_to_text(&bytes) {
            Ok(text) => {
                let body = if text.trim().is_empty() {
                    "No text content found.".to_string()
                } else {
                    text.trim_end().to_string()
                };
                (
                    format!("--- Word Document Content ({}) ---\n\n{}", base, body),
                    false,
                )
            }
            Err(e) => (format!("Error parsing document: {}", e), false),
        },
        _ => (
            format!(
                "Error: Unsupported document type \"{}\". Supported formats include PDF, XLSX, XLS, DOCX, and common text formats such as MD, TXT, CSV, JSON, YAML, XML, HTML, and source-code files.",
                ext
            ),
            false,
        ),
    }
}

fn officecli_tokenize(raw: &str) -> Vec<String> {
    let bytes: Vec<char> = raw.chars().collect();
    let mut parts: Vec<String> = Vec::new();
    let mut i = 0usize;
    while i < bytes.len() {
        while i < bytes.len() && bytes[i].is_whitespace() {
            i += 1;
        }
        if i >= bytes.len() {
            break;
        }
        let mut token = String::new();
        while i < bytes.len() && !bytes[i].is_whitespace() {
            if bytes[i] == '"' || bytes[i] == '\'' {
                let quote = bytes[i];
                token.push(quote);
                i += 1;
                while i < bytes.len() {
                    if bytes[i] == '\\' && i + 1 < bytes.len() {
                        token.push(bytes[i]);
                        token.push(bytes[i + 1]);
                        i += 2;
                        continue;
                    }
                    if bytes[i] == quote {
                        token.push(quote);
                        i += 1;
                        break;
                    }
                    token.push(bytes[i]);
                    i += 1;
                }
            } else {
                token.push(bytes[i]);
                i += 1;
            }
        }
        if !token.is_empty() {
            parts.push(token);
        }
    }
    parts
        .into_iter()
        .map(|part| {
            let p = part.as_str();
            if p.len() >= 2
                && ((p.starts_with('"') && p.ends_with('"'))
                    || (p.starts_with('\'') && p.ends_with('\'')))
            {
                p[1..p.len() - 1].to_string()
            } else {
                part
            }
        })
        .collect()
}

fn execute_office_cli(
    req: &TurnRequest,
    tc: &ToolCallAccum,
    args: &Value,
    description: &str,
) -> (String, bool) {
    let raw_command = team_arg_string(args, "command");
    if raw_command.trim().is_empty() {
        return (
            "Error: Missing required parameter 'command'. Provide the officecli sub-command to execute."
                .to_string(),
            false,
        );
    }
    let clean_parts = officecli_tokenize(&raw_command);
    if clean_parts.is_empty() {
        return ("Error: Empty command parameter".to_string(), false);
    }
    let joined = clean_parts.join(" ");
    if shell_policy(req, &format!("officecli {joined}")) == Policy::Prompt
        && !ask_permission(req, tc, args, description, false)
    {
        return ("Permission denied by user".to_string(), true);
    }
    let bin = officecli_bin();
    match std::process::Command::new(&bin)
        .args(&clean_parts)
        .current_dir(&req.workspace)
        .output()
    {
        Ok(out) => {
            let stdout = String::from_utf8_lossy(&out.stdout).into_owned();
            let stderr = String::from_utf8_lossy(&out.stderr).into_owned();
            if !stderr.is_empty() && stdout.is_empty() {
                (stderr, false)
            } else if !stdout.is_empty() {
                (stdout, false)
            } else if !stderr.is_empty() {
                (stderr, false)
            } else {
                ("Command executed successfully with no output.".to_string(), false)
            }
        }
        Err(e) => {
            if e.kind() == std::io::ErrorKind::NotFound {
                (
                    "Error: 'officecli' command not found. Please install it using:\nWindows (PowerShell):\n  irm https://d.officecli.ai/install.ps1 | iex\nmacOS / Linux:\n  curl -fsSL https://d.officecli.ai/install.sh | bash"
                        .to_string(),
                    false,
                )
            } else {
                (format!("Error executing officecli: {e}"), false)
            }
        }
    }
}

struct PdfFail {
    code: String,
    message: String,
}

type PdfResult<T> = Result<T, PdfFail>;

fn pdf_fail(code: &str, message: String) -> PdfFail {
    PdfFail {
        code: code.to_string(),
        message,
    }
}

fn pdf_wrap_result(result: PdfResult<Value>) -> (String, bool) {
    match result {
        Ok(v) => (
            serde_json::to_string(&v).unwrap_or_else(|_| "{}".to_string()),
            false,
        ),
        Err(e) => (
            serde_json::to_string(&serde_json::json!({
                "status": "failed",
                "code": e.code,
                "message": e.message.chars().take(350).collect::<String>(),
            }))
            .unwrap_or_else(|_| "{}".to_string()),
            false,
        ),
    }
}

fn pdf_nonempty(args: &Value, key: &str) -> PdfResult<String> {
    match args.get(key) {
        Some(Value::String(s)) if !s.trim().is_empty() => Ok(s.clone()),
        _ => Err(pdf_fail(
            "invalid_input",
            format!("{} must be a nonempty string.", key),
        )),
    }
}

fn pdf_finite(args: &Value, key: &str, min: f64, max: f64) -> PdfResult<f64> {
    match args.get(key).and_then(|v| v.as_f64()) {
        Some(v) if v.is_finite() && v >= min && v <= max => Ok(v),
        _ => Err(pdf_fail(
            "invalid_input",
            format!("{} must be a finite number in range {} .. {}", key, min, max),
        )),
    }
}

fn pdf_integer(v: f64, label: &str, min: i64, max: i64) -> PdfResult<i64> {
    if v < min as f64 || v > max as f64 {
        return Err(pdf_fail(
            "invalid_input",
            format!(
                "{} must be a finite number in range {} .. {}",
                label, min, max
            ),
        ));
    }
    if v.fract() != 0.0 {
        return Err(pdf_fail(
            "invalid_input",
            format!("{} must be an integer.", label),
        ));
    }
    Ok(v as i64)
}

fn pdf_page_numbers(value: Option<&Value>, count: i64, label: &str) -> PdfResult<Vec<i64>> {
    let Some(Value::Array(items)) = value else {
        return Err(pdf_fail(
            "invalid_input",
            format!("{} must be a nonempty list.", label),
        ));
    };
    if items.is_empty() || items.len() > 500 {
        return Err(pdf_fail(
            "invalid_input",
            format!("{} must be a nonempty list.", label),
        ));
    }
    let mut out: Vec<i64> = Vec::new();
    for (idx, item) in items.iter().enumerate() {
        let n = item
            .as_f64()
            .filter(|f| f.is_finite())
            .ok_or_else(|| {
                pdf_fail(
                    "invalid_input",
                    format!(
                        "{}[{}] must be a finite number in range 1 .. {}",
                        label, idx, count
                    ),
                )
            })?;
        out.push(pdf_integer(n, &format!("{}[{}]", label, idx), 1, count)?);
    }
    Ok(out)
}

fn pdf_optional_pages(value: Option<&Value>, count: i64) -> PdfResult<Vec<i64>> {
    match value {
        None => Ok((1..=count).collect()),
        Some(v) => pdf_page_numbers(Some(v), count, "pages"),
    }
}

fn pdf_root_dir(workspace: &str) -> PdfResult<String> {
    let resolved = resolve_path(workspace);
    match std::fs::canonicalize(&resolved) {
        Ok(p) => Ok(p.to_string_lossy().replace('\\', "/")),
        Err(_) => Ok(resolved),
    }
}

fn pdf_within(root: &str, candidate: &str) -> bool {
    let root_n = slash_norm_path(root);
    let cand_n = slash_norm_path(candidate);
    if cand_n == root_n {
        return true;
    }
    cand_n.starts_with(&format!("{}/", root_n.trim_end_matches('/')))
}

fn pdf_input_path(name: &str, root: &str) -> PdfResult<String> {
    let candidate = resolve_against_workspace(root, name);
    if !pdf_within(root, &candidate) {
        return Err(pdf_fail(
            "path_denied",
            "Input path leaves the active workspace.".to_string(),
        ));
    }
    let real = match std::fs::canonicalize(&candidate) {
        Ok(p) => p.to_string_lossy().replace('\\', "/"),
        Err(_) => {
            return Err(pdf_fail("not_found", "Input file not found.".to_string()))
        }
    };
    if !pdf_within(root, &real) {
        return Err(pdf_fail(
            "path_denied",
            "Input symlink leaves the active workspace.".to_string(),
        ));
    }
    let meta = std::fs::metadata(&real)
        .map_err(|_| pdf_fail("not_found", "Input file not found.".to_string()))?;
    if !meta.is_file() {
        return Err(pdf_fail(
            "invalid_input",
            "Input must be a regular file.".to_string(),
        ));
    }
    if meta.len() > 100 * 1024 * 1024 {
        return Err(pdf_fail("size_limit", "PDF exceeds 100 MiB.".to_string()));
    }
    Ok(real)
}

fn pdf_output_path(name: &str, root: &str) -> PdfResult<String> {
    let target = resolve_against_workspace(root, name);
    if !pdf_within(root, &target) {
        return Err(pdf_fail(
            "path_denied",
            "Output path leaves the active workspace.".to_string(),
        ));
    }
    let parent = Path::new(&target)
        .parent()
        .map(|p| p.to_string_lossy().replace('\\', "/"))
        .unwrap_or_else(|| root.to_string());
    let real_parent = match std::fs::canonicalize(&parent) {
        Ok(p) => p.to_string_lossy().replace('\\', "/"),
        Err(_) => {
            return Err(pdf_fail(
                "path_denied",
                "Output directory must already exist.".to_string(),
            ))
        }
    };
    if !pdf_within(root, &real_parent) {
        return Err(pdf_fail(
            "path_denied",
            "Output parent symlink leaves the workspace.".to_string(),
        ));
    }
    let base = path_last_segment(&target);
    let output = format!("{}/{}", real_parent.trim_end_matches('/'), base);
    if Path::new(&output).exists() {
        return Err(pdf_fail(
            "already_exists",
            "Output already exists; choose a new outputPath. In-place edits are unsupported."
                .to_string(),
        ));
    }
    Ok(output)
}

fn pdf_read_input(name: &str, root: &str) -> PdfResult<(String, Vec<u8>, String)> {
    let file = pdf_input_path(name, root)?;
    let bytes = std::fs::read(&file)
        .map_err(|e| pdf_fail("not_found", format!("Input file not found. ({e})")))?;
    let head_len = bytes.len().min(1024);
    let head = String::from_utf8_lossy(&bytes[..head_len]).into_owned();
    if bytes.len() < 8 || !head.contains("%PDF-") {
        return Err(pdf_fail(
            "invalid_pdf",
            "PDF magic bytes were not found.".to_string(),
        ));
    }
    let sha = {
        use sha2::{Digest, Sha256};
        let digest = Sha256::digest(&bytes);
        digest.iter().map(|b| format!("{b:02x}")).collect::<String>()
    };
    Ok((file, bytes, sha))
}

fn pdf_is_signed(bytes: &[u8]) -> bool {
    let src = String::from_utf8_lossy(bytes).into_owned();
    let has_byterange = {
        let mut found = false;
        let mut rest = src.as_str();
        while let Some(idx) = rest.find("/ByteRange") {
            let after = &rest[idx + 10..];
            if after.trim_start().starts_with('[') {
                found = true;
                break;
            }
            rest = after;
        }
        found
    };
    has_byterange
        || src.contains("/Type /Sig")
        || src.contains("/Type/Sig")
}

#[derive(Clone)]
struct PdfObj {
    num: u32,
    gen: u32,
    body: Vec<u8>,
}

fn pdf_parse_objects(data: &[u8]) -> Vec<PdfObj> {
    let mut objs: Vec<PdfObj> = Vec::new();
    let mut i = 0usize;
    while i < data.len() {
        // Find " obj" preceded by "<gen> " and "<num> ".
        let Some(rel) = find_subsequence(&data[i..], b" obj") else {
            break;
        };
        let obj_kw = i + rel;
        // Parse generation backwards: digits before " obj", before that space+digits.
        let mut gen_start = obj_kw;
        while gen_start > 0 && data[gen_start - 1].is_ascii_digit() {
            gen_start -= 1;
        }
        if gen_start == obj_kw || gen_start < 2 || data[gen_start - 1] != b' ' {
            i = obj_kw + 4;
            continue;
        }
        let mut num_start = gen_start - 1;
        while num_start > 0 && data[num_start - 1].is_ascii_digit() {
            num_start -= 1;
        }
        if num_start == gen_start - 1 {
            i = obj_kw + 4;
            continue;
        }
        // Boundary before num must be whitespace/start.
        if num_start > 0 && !matches!(data[num_start - 1], b'\n' | b'\r' | b' ' | b'\t') {
            i = obj_kw + 4;
            continue;
        }
        let num: u32 = String::from_utf8_lossy(&data[num_start..gen_start - 1])
            .trim()
            .parse()
            .unwrap_or(0);
        let gen: u32 = String::from_utf8_lossy(&data[gen_start..obj_kw])
            .trim()
            .parse()
            .unwrap_or(0);
        let body_start = obj_kw + 4;
        let Some(end_rel) = find_subsequence(&data[body_start..], b"endobj") else {
            break;
        };
        let body_end = body_start + end_rel;
        objs.push(PdfObj {
            num,
            gen,
            body: data[body_start..body_end].to_vec(),
        });
        i = body_end + 6;
    }
    objs
}

fn pdf_obj_dict_part(body: &[u8]) -> &[u8] {
    let mut from = 0usize;
    while let Some(rel) = find_subsequence(&body[from..], b"stream") {
        let at = from + rel;
        let after = at + 6;
        let is_term = body.get(after..after + 2) == Some(b"\r\n")
            || body.get(after) == Some(&b'\n');
        if is_term {
            return &body[..at];
        }
        from = after;
    }
    body
}

fn pdf_obj_stream(body: &[u8]) -> Option<&[u8]> {
    let mut from = 0usize;
    while let Some(rel) = find_subsequence(&body[from..], b"stream") {
        let at = from + rel;
        let after = at + 6;
        let (start, _is_crlf) = if body.get(after..after + 2) == Some(b"\r\n") {
            (after + 2, true)
        } else if body.get(after) == Some(&b'\n') {
            (after + 1, false)
        } else {
            from = after;
            continue;
        };
        let end = find_subsequence(&body[start..], b"endstream")
            .map(|r| start + r)
            .unwrap_or(body.len());
        let mut e = end;
        while e > start && (body[e - 1] == b'\n' || body[e - 1] == b'\r') {
            e -= 1;
        }
        return Some(&body[start..e]);
    }
    None
}

fn pdf_inflate_or_raw(raw: &[u8]) -> Vec<u8> {
    use std::io::Read as _;
    let mut decoder = flate2::read::DeflateDecoder::new(raw);
    let mut buf: Vec<u8> = Vec::new();
    if decoder.read_to_end(&mut buf).is_ok() && !buf.is_empty() {
        buf
    } else {
        raw.to_vec()
    }
}

fn pdf_dict_text(body: &[u8]) -> String {
    String::from_utf8_lossy(pdf_obj_dict_part(body)).into_owned()
}

fn pdf_parse_ref_after(dict: &str, key: &str) -> Option<(u32, u32)> {
    let pat = format!("/{key}");
    let mut from = 0usize;
    while let Some(rel) = dict[from..].find(&pat) {
        let at = from + rel + pat.len();
        let rest = &dict[at..];
        let trimmed = rest.trim_start();
        let mut nums: Vec<u32> = Vec::new();
        let mut ok = true;
        let mut cur = trimmed;
        for _ in 0..2 {
            let digit_len = cur.chars().take_while(|c| c.is_ascii_digit()).count();
            if digit_len == 0 {
                ok = false;
                break;
            }
            match cur[..digit_len].parse::<u32>() {
                Ok(n) => nums.push(n),
                Err(_) => {
                    ok = false;
                    break;
                }
            }
            cur = cur[digit_len..].trim_start();
        }
        if ok && cur.starts_with('R') {
            let after_r = cur[1..].chars().next();
            if after_r.is_none() || !after_r.unwrap().is_ascii_alphanumeric() {
                return Some((nums[0], nums[1]));
            }
        }
        from = at;
    }
    None
}

fn pdf_parse_array_refs(dict: &str, key: &str) -> Vec<(u32, u32)> {
    let pat = format!("/{key}");
    let Some(rel) = dict.find(&pat) else {
        return Vec::new();
    };
    let after = &dict[rel + pat.len()..];
    let Some(lb) = after.find('[') else {
        return Vec::new();
    };
    let Some(rb) = after[lb..].find(']') else {
        return Vec::new();
    };
    let inside = &after[lb + 1..lb + rb];
    let tokens: Vec<&str> = inside.split_whitespace().collect();
    let mut out: Vec<(u32, u32)> = Vec::new();
    let mut idx = 0;
    while idx + 2 < tokens.len() {
        if tokens[idx + 2] == "R" {
            if let (Ok(a), Ok(b)) = (tokens[idx].parse::<u32>(), tokens[idx + 1].parse::<u32>()) {
                out.push((a, b));
                idx += 3;
                continue;
            }
        }
        idx += 1;
    }
    out
}

fn pdf_parse_number_array(dict: &str, key: &str) -> Option<[f64; 4]> {
    let pat = format!("/{key}");
    let rel = dict.find(&pat)?;
    let after = &dict[rel + pat.len()..];
    let lb = after.find('[')?;
    let rb = after[lb..].find(']')?;
    let inside = &after[lb + 1..lb + rb];
    let nums: Vec<f64> = inside
        .split_whitespace()
        .filter_map(|t| t.parse::<f64>().ok())
        .collect();
    if nums.len() == 4 {
        Some([nums[0], nums[1], nums[2], nums[3]])
    } else {
        None
    }
}

fn pdf_dict_int(dict: &str, key: &str) -> Option<i64> {
    let pat = format!("/{key}");
    let rel = dict.find(&pat)?;
    let after = dict[rel + pat.len()..].trim_start();
    let len = after
        .chars()
        .take_while(|c| c.is_ascii_digit() || *c == '-')
        .count();
    if len == 0 {
        return None;
    }
    after[..len].parse::<i64>().ok()
}

fn pdf_decode_pdfdoc_bytes(bytes: &[u8]) -> String {
    if bytes.len() >= 2 && bytes[0] == 0xfe && bytes[1] == 0xff {
        let mut s = String::new();
        let mut k = 2usize;
        while k + 1 < bytes.len() {
            let cp = ((bytes[k] as u32) << 8) | bytes[k + 1] as u32;
            if let Some(ch) = char::from_u32(cp) {
                s.push(ch);
            }
            k += 2;
        }
        return s;
    }
    if bytes.len() >= 2 && bytes[0] == 0xff && bytes[1] == 0xfe {
        let mut s = String::new();
        let mut k = 2usize;
        while k + 1 < bytes.len() {
            let cp = ((bytes[k + 1] as u32) << 8) | bytes[k] as u32;
            if let Some(ch) = char::from_u32(cp) {
                s.push(ch);
            }
            k += 2;
        }
        return s;
    }
    bytes.iter().map(|b| *b as char).collect()
}

fn pdf_parse_string_at(dict: &str, start: usize) -> Option<(String, usize)> {
    let bytes = dict.as_bytes();
    if start >= bytes.len() {
        return None;
    }
    match bytes[start] {
        b'(' => {
            let mut depth = 1i32;
            let mut j = start + 1;
            let mut raw: Vec<u8> = Vec::new();
            while j < bytes.len() && depth > 0 {
                match bytes[j] {
                    b'\\' => {
                        raw.push(b'\\');
                        if j + 1 < bytes.len() {
                            raw.push(bytes[j + 1]);
                            j += 2;
                            continue;
                        }
                        j += 1;
                    }
                    b'(' => {
                        depth += 1;
                        raw.push(bytes[j]);
                        j += 1;
                    }
                    b')' => {
                        depth -= 1;
                        if depth > 0 {
                            raw.push(bytes[j]);
                        }
                        j += 1;
                    }
                    b => {
                        raw.push(b);
                        j += 1;
                    }
                }
            }
            // Decode escapes on the raw inner bytes.
            let mut out: Vec<u8> = Vec::new();
            let mut k = 0usize;
            while k < raw.len() {
                if raw[k] == b'\\' && k + 1 < raw.len() {
                    match raw[k + 1] {
                        b'n' => out.push(b'\n'),
                        b'r' => out.push(b'\r'),
                        b't' => out.push(b'\t'),
                        b'b' => out.push(8),
                        b'f' => out.push(12),
                        b'(' | b')' | b'\\' => out.push(raw[k + 1]),
                        d @ b'0'..=b'7' => {
                            let mut val: u32 = (d - b'0') as u32;
                            let mut cnt = 1;
                            let mut m = k + 2;
                            while cnt < 3 && m < raw.len() && (b'0'..=b'7').contains(&raw[m]) {
                                val = val * 8 + (raw[m] - b'0') as u32;
                                cnt += 1;
                                m += 1;
                            }
                            out.push((val & 0xff) as u8);
                            k = m;
                            continue;
                        }
                        other => out.push(other),
                    }
                    k += 2;
                } else {
                    out.push(raw[k]);
                    k += 1;
                }
            }
            Some((pdf_decode_pdfdoc_bytes(&out), j))
        }
        b'<' => {
            let end = dict[start..].find('>')?;
            let hex = &dict[start + 1..start + end];
            let clean: Vec<u8> = hex.bytes().filter(|b| !b.is_ascii_whitespace()).collect();
            let mut out: Vec<u8> = Vec::new();
            let mut i = 0usize;
            while i < clean.len() {
                let hi = (clean[i] as char).to_digit(16).unwrap_or(0) as u8;
                let lo = if i + 1 < clean.len() {
                    (clean[i + 1] as char).to_digit(16).unwrap_or(0) as u8
                } else {
                    0
                };
                out.push((hi << 4) | lo);
                i += 2;
            }
            Some((pdf_decode_pdfdoc_bytes(&out), start + end + 1))
        }
        _ => None,
    }
}

fn pdf_dict_string(dict: &str, key: &str) -> Option<String> {
    let pat = format!("/{key}");
    let rel = dict.find(&pat)?;
    let after = &dict[rel + pat.len()..];
    let skipped = after.len() - after.trim_start().len();
    pdf_parse_string_at(after, skipped).map(|(s, _)| s)
}

#[derive(Clone)]
struct PdfPageInfo {
    num: u32,
    gen: u32,
    media_box: Option<[f64; 4]>,
    crop_box: Option<[f64; 4]>,
    rotate: i64,
    contents: Vec<(u32, u32)>,
    width: f64,
    height: f64,
    crop_x: f64,
    crop_y: f64,
}

#[derive(Clone)]
struct PdfDocParsed {
    objs: Vec<PdfObj>,
    pages: Vec<PdfPageInfo>,
    info_ref: Option<(u32, u32)>,
    pages_root: (u32, u32),
    catalog_ref: Option<(u32, u32)>,
    signed: bool,
    encrypted: bool,
}

fn pdf_obj_index<'a>(objs: &'a [PdfObj], num: u32, gen: u32) -> Option<&'a PdfObj> {
    objs.iter().find(|o| o.num == num && o.gen == gen)
        .or_else(|| objs.iter().find(|o| o.num == num))
}

fn pdf_walk_pages(
    objs: &[PdfObj],
    node_ref: (u32, u32),
    inherited: &Option<[f64; 4]>,
    inherited_crop: &Option<[f64; 4]>,
    inherited_rotate: i64,
    out: &mut Vec<PdfPageInfo>,
    depth: usize,
) {
    if depth > 32 {
        return;
    }
    let Some(obj) = pdf_obj_index(objs, node_ref.0, node_ref.1) else {
        return;
    };
    let dict = pdf_dict_text(&obj.body);
    let media_box = pdf_parse_number_array(&dict, "MediaBox").or(*inherited);
    let crop_box = pdf_parse_number_array(&dict, "CropBox").or(*inherited_crop);
    let rotate = pdf_dict_int(&dict, "Rotate").unwrap_or(inherited_rotate);
    let kids = pdf_parse_array_refs(&dict, "Kids");
    let typ = pdf_dict_string(&dict, "Type").unwrap_or_default();
    let is_page = typ == "Page" || (!kids.is_empty() && typ != "Pages" && typ.is_empty() && depth > 0 && pdf_parse_ref_after(&dict, "Parent").is_some());
    if typ == "Page" || (kids.is_empty() && depth > 0 && dict.contains("/Contents")) {
        let mut contents: Vec<(u32, u32)> = Vec::new();
        if let Some(r) = pdf_parse_ref_after(&dict, "Contents") {
            contents.push(r);
        } else {
            contents = pdf_parse_array_refs(&dict, "Contents");
        }
        let (cx, cy, cw, ch) = match crop_box.or(media_box) {
            Some(b) => (b[0], b[1], (b[2] - b[0]).abs(), (b[3] - b[1]).abs()),
            None => (0.0, 0.0, 612.0, 792.0),
        };
        out.push(PdfPageInfo {
            num: obj.num,
            gen: obj.gen,
            media_box,
            crop_box,
            rotate,
            contents,
            width: cw,
            height: ch,
            crop_x: cx,
            crop_y: cy,
        });
        return;
    }
    let _ = is_page;
    for kid in kids {
        pdf_walk_pages(objs, kid, &media_box, &crop_box, rotate, out, depth + 1);
    }
}

fn pdf_trailer_refs(data: &[u8]) -> (Option<(u32, u32)>, Option<(u32, u32)>, bool) {
    let text = String::from_utf8_lossy(data).into_owned();
    let mut root_ref: Option<(u32, u32)> = None;
    let mut info_ref: Option<(u32, u32)> = None;
    let mut encrypted = false;
    if let Some(rel) = text.rfind("trailer") {
        let dict = &text[rel..];
        root_ref = pdf_parse_ref_after(dict, "Root");
        info_ref = pdf_parse_ref_after(dict, "Info");
        encrypted = dict.contains("/Encrypt");
    }
    (root_ref, info_ref, encrypted)
}

fn pdf_parse_doc(bytes: &[u8]) -> PdfResult<PdfDocParsed> {
    let objs = pdf_parse_objects(bytes);
    let (trailer_root, trailer_info, encrypted) = pdf_trailer_refs(bytes);
    if encrypted {
        return Err(pdf_fail(
            "password_required",
            "Could not open PDF: PDF is encrypted (password required).".to_string(),
        ));
    }
    // Find catalog.
    let catalog_ref: Option<(u32, u32)> = trailer_root.or_else(|| {
        objs.iter()
            .find(|o| {
                let d = pdf_dict_text(&o.body);
                d.contains("/Catalog")
            })
            .map(|o| (o.num, o.gen))
    });
    let Some(cat_ref) = catalog_ref else {
        return Err(pdf_fail(
            "invalid_pdf",
            "Could not open PDF: no catalog found.".to_string(),
        ));
    };
    let Some(cat_obj) = pdf_obj_index(&objs, cat_ref.0, cat_ref.1) else {
        return Err(pdf_fail(
            "invalid_pdf",
            "Could not open PDF: catalog object missing.".to_string(),
        ));
    };
    let cat_dict = pdf_dict_text(&cat_obj.body);
    let Some(pages_root) = pdf_parse_ref_after(&cat_dict, "Pages") else {
        return Err(pdf_fail(
            "invalid_pdf",
            "Could not open PDF: no Pages tree found.".to_string(),
        ));
    };
    let mut pages: Vec<PdfPageInfo> = Vec::new();
    pdf_walk_pages(&objs, pages_root, &None, &None, 0, &mut pages, 0);
    if pages.len() > 500 {
        return Err(pdf_fail(
            "page_limit",
            "PDF exceeds 500 pages.".to_string(),
        ));
    }
    Ok(PdfDocParsed {
        signed: pdf_is_signed(bytes),
        objs,
        pages,
        info_ref: trailer_info,
        pages_root,
        catalog_ref: Some(cat_ref),
        encrypted,
    })
}

fn pdf_doc_load(bytes: &[u8]) -> PdfResult<PdfDocParsed> {
    pdf_parse_doc(bytes)
}

fn pdf_info_dict(doc: &PdfDocParsed) -> (Option<String>, Option<String>, Option<String>, Option<String>) {
    let Some((num, gen)) = doc.info_ref else {
        return (None, None, None, None);
    };
    let Some(obj) = pdf_obj_index(&doc.objs, num, gen) else {
        return (None, None, None, None);
    };
    let dict = pdf_dict_text(&obj.body);
    (
        pdf_dict_string(&dict, "Title"),
        pdf_dict_string(&dict, "Author"),
        pdf_dict_string(&dict, "Subject"),
        pdf_dict_string(&dict, "Keywords"),
    )
}

fn pdf_form_fields(doc: &PdfDocParsed) -> Vec<Value> {
    let Some(cat_ref) = doc.catalog_ref else {
        return Vec::new();
    };
    let Some(cat) = pdf_obj_index(&doc.objs, cat_ref.0, cat_ref.1) else {
        return Vec::new();
    };
    let cat_dict = pdf_dict_text(&cat.body);
    let Some(acro_ref) = pdf_parse_ref_after(&cat_dict, "AcroForm") else {
        return Vec::new();
    };
    let Some(acro) = pdf_obj_index(&doc.objs, acro_ref.0, acro_ref.1) else {
        return Vec::new();
    };
    let acro_dict = pdf_dict_text(&acro.body);
    if acro_dict.contains("/XFA") {
        // XFA fields still listed by pdf-lib in some cases; slice lists
        // plain fields only (documented approximation).
    }
    let mut out: Vec<Value> = Vec::new();
    let roots = pdf_parse_array_refs(&acro_dict, "Fields");
    let mut stack: Vec<((u32, u32), String)> =
        roots.into_iter().map(|r| (r, String::new())).collect();
    let mut guard = 0usize;
    while let Some(((num, gen), prefix)) = stack.pop() {
        guard += 1;
        if guard > 2000 {
            break;
        }
        let Some(obj) = pdf_obj_index(&doc.objs, num, gen) else {
            continue;
        };
        let dict = pdf_dict_text(&obj.body);
        let own_name = pdf_dict_string(&dict, "T").unwrap_or_default();
        let qualified = if own_name.is_empty() {
            prefix.clone()
        } else if prefix.is_empty() {
            own_name.clone()
        } else {
            format!("{prefix}.{own_name}")
        };
        let kids = pdf_parse_array_refs(&dict, "Kids");
        for kid in kids.iter().rev() {
            stack.push((*kid, qualified.clone()));
        }
        let ft = pdf_dict_string(&dict, "FT").unwrap_or_default();
        if ft.is_empty() || qualified.is_empty() {
            continue;
        }
        let flags = pdf_dict_int(&dict, "Ff").unwrap_or(0);
        let mut entry = serde_json::Map::new();
        entry.insert("name".to_string(), Value::String(qualified));
        let class_name = match ft.as_str() {
            "Tx" => "PDFTextField",
            "Btn" => "PDFCheckBox",
            "Sig" => "PDFSignature",
            "Ch" => {
                if flags & (1 << 15) != 0 {
                    "PDFRadioGroup"
                } else if flags & (1 << 21) != 0 {
                    "PDFOptionList"
                } else {
                    "PDFDropdown"
                }
            }
            _ => continue,
        };
        entry.insert("type".to_string(), Value::String(class_name.to_string()));
        entry.insert(
            "readOnly".to_string(),
            Value::Bool(flags & 1 != 0),
        );
        entry.insert(
            "required".to_string(),
            Value::Bool(flags & 2 != 0),
        );
        if ft == "Ch" {
            let opts = pdf_parse_string_array(&dict, "Opt");
            let total_opts = opts.len();
            let shown: Vec<Value> = opts
                .into_iter()
                .take(100)
                .map(Value::String)
                .collect();
            entry.insert("options".to_string(), Value::Array(shown));
            entry.insert(
                "optionsTruncated".to_string(),
                Value::Bool(total_opts > 100),
            );
        }
        if ft == "Tx" {
            let max_len = pdf_dict_int(&dict, "MaxLen");
            entry.insert(
                "maxLength".to_string(),
                max_len.map(Value::from).unwrap_or(Value::Null),
            );
        }
        out.push(Value::Object(entry));
    }
    out
}

fn pdf_parse_string_array(dict: &str, key: &str) -> Vec<String> {
    let pat = format!("/{key}");
    let Some(rel) = dict.find(&pat) else {
        return Vec::new();
    };
    let after = &dict[rel + pat.len()..];
    let Some(lb_rel) = after.find('[') else {
        return Vec::new();
    };
    let mut out: Vec<String> = Vec::new();
    let mut idx = lb_rel + 1;
    let bytes = after.as_bytes();
    while idx < bytes.len() && bytes[idx] != b']' {
        while idx < bytes.len() && (bytes[idx] as char).is_whitespace() {
            idx += 1;
        }
        if idx >= bytes.len() || bytes[idx] == b']' {
            break;
        }
        match pdf_parse_string_at(after, idx) {
            Some((s, next)) => {
                out.push(s);
                idx = next;
            }
            None => break,
        }
    }
    out
}

fn pdf_inspect_value(doc: &PdfDocParsed, sha: &str, file: &str) -> Value {
    let (title, author, subject, keywords) = pdf_info_dict(doc);
    let pages: Vec<Value> = doc
        .pages
        .iter()
        .enumerate()
        .map(|(i, p)| {
            serde_json::json!({
                "page": i + 1,
                "width": p.width,
                "height": p.height,
                "rotation": p.rotate,
                "cropBox": {"x": p.crop_x, "y": p.crop_y, "width": p.width, "height": p.height},
            })
        })
        .collect();
    serde_json::json!({
        "status": "verified",
        "sha256": sha,
        "pageCount": doc.pages.len(),
        "pages": pages,
        "title": title,
        "author": author,
        "subject": subject,
        "keywords": keywords,
        "forms": pdf_form_fields(doc),
        "signed": doc.signed,
        "editable": !doc.signed,
        "coordinateSystem": "PDF points, origin bottom-left; page numbers 1-based",
        "verificationScopes": {
            "pageStructure": "verified",
            "textLayout": "not_read",
            "signatures": "heuristic",
        },
        "inputPath": file,
    })
}

fn pdf_load_for_tool(args: &Value, req: &TurnRequest) -> PdfResult<(String, Vec<u8>, String, PdfDocParsed)> {
    let root = pdf_root_dir(&req.workspace)?;
    let name = pdf_nonempty(args, "inputPath")?;
    let (file, bytes, sha) = pdf_read_input(&name, &root)?;
    if bytes.len() > 100 * 1024 * 1024 {
        return Err(pdf_fail("size_limit", "PDF exceeds 100 MiB.".to_string()));
    }
    let doc = pdf_doc_load(&bytes)?;
    Ok((file, bytes, sha, doc))
}

fn execute_pdf_inspect(req: &TurnRequest, args: &Value) -> (String, bool) {
    let result = (|| -> PdfResult<Value> {
        let (file, _bytes, sha, doc) = pdf_load_for_tool(args, req)?;
        Ok(pdf_inspect_value(&doc, &sha, &file))
    })();
    pdf_wrap_result(result)
}

fn pdf_content_stream_text(content: &str) -> String {
    fn decode_literal(s: &str) -> String {
        let bytes = s.as_bytes();
        let mut out: Vec<u8> = Vec::new();
        let mut i = 0usize;
        while i < bytes.len() {
            match bytes[i] {
                b'\\' if i + 1 < bytes.len() => {
                    match bytes[i + 1] {
                        b'n' => out.push(b'\n'),
                        b'r' => out.push(b'\r'),
                        b't' => out.push(b'\t'),
                        b'b' => out.push(8),
                        b'f' => out.push(12),
                        b'(' | b')' | b'\\' => out.push(bytes[i + 1]),
                        d @ b'0'..=b'7' => {
                            let mut val: u32 = (d - b'0') as u32;
                            let mut cnt = 1;
                            let mut j = i + 2;
                            while cnt < 3 && j < bytes.len() && (b'0'..=b'7').contains(&bytes[j]) {
                                val = val * 8 + (bytes[j] - b'0') as u32;
                                cnt += 1;
                                j += 1;
                            }
                            out.push((val & 0xff) as u8);
                            i = j;
                            continue;
                        }
                        other => out.push(other),
                    }
                    i += 2;
                }
                b => {
                    out.push(b);
                    i += 1;
                }
            }
        }
        pdf_decode_pdfdoc_bytes(&out)
    }
    fn decode_hex(s: &str) -> String {
        let clean: Vec<u8> = s.bytes().filter(|b| !b.is_ascii_whitespace()).collect();
        let mut out: Vec<u8> = Vec::new();
        let mut i = 0usize;
        while i < clean.len() {
            let hi = (clean[i] as char).to_digit(16).unwrap_or(0) as u8;
            let lo = if i + 1 < clean.len() {
                (clean[i + 1] as char).to_digit(16).unwrap_or(0) as u8
            } else {
                0
            };
            out.push((hi << 4) | lo);
            i += 2;
        }
        pdf_decode_pdfdoc_bytes(&out)
    }
    let bytes = content.as_bytes();
    let mut out = String::new();
    let mut i = 0usize;
    let mut last_was_string = false;
    while i < bytes.len() {
        match bytes[i] {
            b'(' => {
                let mut depth = 1i32;
                let mut j = i + 1;
                let mut raw: Vec<u8> = Vec::new();
                while j < bytes.len() && depth > 0 {
                    match bytes[j] {
                        b'\\' => {
                            raw.push(b'\\');
                            if j + 1 < bytes.len() {
                                raw.push(bytes[j + 1]);
                                j += 2;
                                continue;
                            }
                            j += 1;
                        }
                        b'(' => {
                            depth += 1;
                            raw.push(bytes[j]);
                            j += 1;
                        }
                        b')' => {
                            depth -= 1;
                            if depth > 0 {
                                raw.push(bytes[j]);
                            }
                            j += 1;
                        }
                        b => {
                            raw.push(b);
                            j += 1;
                        }
                    }
                }
                out.push_str(&decode_literal(&String::from_utf8_lossy(&raw)));
                last_was_string = true;
                i = j;
            }
            b'<' if i + 1 < bytes.len() && bytes[i + 1] != b'<' => {
                match content[i + 1..].find('>') {
                    Some(rel) => {
                        out.push_str(&decode_hex(&content[i + 1..i + 1 + rel]));
                        last_was_string = true;
                        i = i + 1 + rel + 1;
                    }
                    None => break,
                }
            }
            b'-' | b'0'..=b'9' => {
                let start = i;
                if bytes[i] == b'-' {
                    i += 1;
                }
                while i < bytes.len() && (bytes[i].is_ascii_digit() || bytes[i] == b'.') {
                    i += 1;
                }
                if last_was_string {
                    if let Ok(v) = content[start..i].parse::<f64>() {
                        if v <= -250.0 {
                            out.push(' ');
                        }
                    }
                }
            }
            b'\'' | b'"' => {
                out.push('\n');
                last_was_string = false;
                i += 1;
            }
            _ => {
                if !(bytes[i] as char).is_whitespace() {
                    last_was_string = false;
                }
                i += 1;
            }
        }
    }
    out
}

fn pdf_page_text(doc: &PdfDocParsed, page: &PdfPageInfo) -> String {
    let mut texts: Vec<String> = Vec::new();
    for (num, gen) in &page.contents {
        if let Some(obj) = pdf_obj_index(&doc.objs, *num, *gen) {
            if let Some(stream) = pdf_obj_stream(&obj.body) {
                let decoded = pdf_inflate_or_raw(stream);
                let text = pdf_content_stream_text(&String::from_utf8_lossy(&decoded));
                if !text.is_empty() {
                    texts.push(text);
                }
            }
        }
    }
    texts.join("\n")
}

fn execute_pdf_extract(req: &TurnRequest, args: &Value) -> (String, bool) {
    let result = (|| -> PdfResult<Value> {
        let (_file, _bytes, sha, doc) = pdf_load_for_tool(args, req)?;
        let count = doc.pages.len() as i64;
        let pages = pdf_optional_pages(args.get("pages"), count)?;
        let max_chars_v = match args.get("maxChars") {
            None => 30_000f64,
            Some(v) => v.as_f64().ok_or_else(|| {
                pdf_fail(
                    "invalid_input",
                    "maxChars must be a finite number in range 1 .. 200000".to_string(),
                )
            })?,
        };
        let max_chars = pdf_integer(max_chars_v, "maxChars", 1, 200_000)? as usize;
        let mut page_texts: Vec<(i64, String)> = Vec::new();
        for pnum in &pages {
            let page = &doc.pages[(*pnum - 1) as usize];
            page_texts.push((*pnum, pdf_page_text(&doc, page)));
        }
        let full = page_texts
            .iter()
            .map(|(_, t)| t.clone())
            .collect::<Vec<_>>()
            .join("\n\n");
        let has_selectable = page_texts.iter().any(|(_, t)| !t.trim().is_empty());
        let mut remaining = max_chars as i64;
        let mut limited_pages: Vec<Value> = Vec::new();
        let mut any_truncated = false;
        for (pnum, text) in &page_texts {
            let take = remaining.max(0) as usize;
            let sliced: String = text.chars().take(take).collect();
            let is_trunc = sliced.chars().count() != text.chars().count();
            if is_trunc {
                any_truncated = true;
            }
            remaining -= text.chars().take(take).count() as i64;
            limited_pages.push(serde_json::json!({
                "page": pnum,
                "text": sliced,
                "truncated": is_trunc,
            }));
        }
        let total_chars = full.chars().count();
        let truncated = total_chars > max_chars || any_truncated;
        let text_out: String = full.chars().take(max_chars).collect();
        Ok(serde_json::json!({
            "status": if has_selectable && !truncated { "verified" } else { "partial" },
            "text": text_out,
            "totalChars": total_chars,
            "truncated": truncated,
            "pages": limited_pages,
            "inputSha256": sha,
            "verificationScopes": {
                "extractedText": if has_selectable { "verified" } else { "empty" },
                "scannedTextOcr": "not_attempted",
            },
        }))
    })();
    pdf_wrap_result(result)
}

fn execute_pdf_verify(req: &TurnRequest, args: &Value) -> (String, bool) {
    let result = (|| -> PdfResult<Value> {
        let (file, _bytes, sha, doc) = pdf_load_for_tool(args, req)?;
        let mut value = pdf_inspect_value(&doc, &sha, &file);
        if let Some(expected) = args.get("expectedSha256").and_then(|v| v.as_str()) {
            if expected != sha {
                return Err(pdf_fail(
                    "hash_mismatch",
                    "Output SHA-256 does not match expectedSha256.".to_string(),
                ));
            }
        }
        if let Some(expected_count) = args.get("expectedPageCount") {
            let n = expected_count
                .as_f64()
                .ok_or_else(|| {
                    pdf_fail(
                        "invalid_input",
                        "expectedPageCount must be a finite number in range 1 .. 500".to_string(),
                    )
                })?;
            let n = pdf_integer(n, "expectedPageCount", 1, 500)?;
            if doc.pages.len() as i64 != n {
                return Err(pdf_fail(
                    "page_mismatch",
                    "Output page count differs from expectedPageCount.".to_string(),
                ));
            }
        }
        if let Value::Object(map) = &mut value {
            map.insert(
                "hashMatches".to_string(),
                if args.get("expectedSha256").is_some() {
                    Value::Bool(true)
                } else {
                    Value::Null
                },
            );
        }
        Ok(value)
    })();
    pdf_wrap_result(result)
}

fn pdf_sha_bytes(bytes: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    let digest = Sha256::digest(bytes);
    digest.iter().map(|b| format!("{b:02x}")).collect()
}

fn pdf_publish(output: &str, content: &[u8]) -> PdfResult<String> {
    let dir = Path::new(output)
        .parent()
        .map(|p| p.to_string_lossy().replace('\\', "/"))
        .unwrap_or_else(|| "/".to_string());
    let base = path_last_segment(output);
    let temp = format!("{}/.{}.{}.tmp", dir.trim_end_matches('/'), base, rand_hex(16));
    let write_result = (|| -> Result<(), String> {
        std::fs::write(&temp, content).map_err(|e| e.to_string())?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            let _ = std::fs::set_permissions(&temp, std::fs::Permissions::from_mode(0o600));
        }
        std::fs::hard_link(&temp, output).map_err(|e| e.to_string())?;
        Ok(())
    })();
    let _ = std::fs::remove_file(&temp);
    match write_result {
        Ok(()) => Ok(pdf_sha_bytes(content)),
        Err(e) => {
            if Path::new(output).exists() {
                Err(pdf_fail(
                    "already_exists",
                    "Output already exists; choose a new outputPath. In-place edits are unsupported."
                        .to_string(),
                ))
            } else {
                Err(pdf_fail("pdf_operation_failed", e))
            }
        }
    }
}

fn pdf_fmt_num(v: f64) -> String {
    if v == v.trunc() && v.abs() < 1e15 {
        format!("{}", v as i64)
    } else {
        let s = format!("{:.4}", v);
        let trimmed = s.trim_end_matches('0').trim_end_matches('.');
        trimmed.to_string()
    }
}

fn pdf_encode_string(s: &str) -> String {
    if s.chars().all(|c| (' '..='~').contains(&c)) {
        let mut out = String::from("(");
        for c in s.chars() {
            if matches!(c, '(' | ')' | '\\') {
                out.push('\\');
            }
            out.push(c);
        }
        out.push(')');
        out
    } else {
        let mut hex = String::from("<FEFF");
        for unit in s.encode_utf16() {
            hex.push_str(&format!("{unit:04X}"));
        }
        hex.push('>');
        hex
    }
}

fn pdf_dict_set_value(dict: &[u8], key: &str, new_value: &str) -> Vec<u8> {
    let text = String::from_utf8_lossy(dict).into_owned();
    let pat = format!("/{key}");
    if let Some(rel) = find_subsequence(text.as_bytes(), pat.as_bytes()) {
        let after_key = rel + pat.len();
        let mut vstart = after_key;
        while vstart < text.len() && (text.as_bytes()[vstart] as char).is_whitespace() {
            vstart += 1;
        }
        let vend = if text[vstart..].starts_with('[') {
            match text[vstart..].find(']') {
                Some(r) => vstart + r + 1,
                None => text.len(),
            }
        } else {
            let mut e = vstart;
            while e < text.len() {
                let c = text.as_bytes()[e] as char;
                if c == '/' || c == '>' {
                    break;
                }
                e += 1;
            }
            while e > vstart && (text.as_bytes()[e - 1] as char).is_whitespace() {
                e -= 1;
            }
            e
        };
        let mut out: Vec<u8> = Vec::with_capacity(text.len() + new_value.len());
        out.extend_from_slice(&text.as_bytes()[..vstart]);
        out.extend_from_slice(new_value.as_bytes());
        out.extend_from_slice(&text.as_bytes()[vend..]);
        return out;
    }
    match text.rfind(">>") {
        Some(pos) => {
            let mut out: Vec<u8> = Vec::with_capacity(text.len() + new_value.len() + key.len() + 4);
            out.extend_from_slice(&text.as_bytes()[..pos]);
            out.extend_from_slice(format!(" /{} {} ", key, new_value).as_bytes());
            out.extend_from_slice(&text.as_bytes()[pos..]);
            out
        }
        None => dict.to_vec(),
    }
}

fn pdf_rewrite_refs(
    dict: &[u8],
    map: &std::collections::HashMap<(u32, u32), (u32, u32)>,
) -> Vec<u8> {
    let mut out: Vec<u8> = Vec::with_capacity(dict.len());
    let mut i = 0usize;
    while i < dict.len() {
        if dict[i].is_ascii_digit() && (i == 0 || !dict[i - 1].is_ascii_digit()) {
            let mut j = i;
            while j < dict.len() && dict[j].is_ascii_digit() {
                j += 1;
            }
            let num_str = String::from_utf8_lossy(&dict[i..j]).into_owned();
            let mut k = j;
            while k < dict.len() && matches!(dict[k], b' ' | b'\t' | b'\n' | b'\r') {
                k += 1;
            }
            let gen_start = k;
            while k < dict.len() && dict[k].is_ascii_digit() {
                k += 1;
            }
            if k > gen_start && k < dict.len() && dict[k] == b'R' {
                let after_ok = k + 1 >= dict.len()
                    || !(dict[k + 1] as char).is_ascii_alphanumeric();
                if after_ok {
                    if let (Ok(num), Ok(gen)) = (
                        num_str.parse::<u32>(),
                        String::from_utf8_lossy(&dict[gen_start..k]).parse::<u32>(),
                    ) {
                        if let Some(&(new_num, new_gen)) = map.get(&(num, gen)) {
                            out.extend_from_slice(format!("{} {} R", new_num, new_gen).as_bytes());
                            i = k + 1;
                            continue;
                        }
                    }
                }
            }
        }
        out.push(dict[i]);
        i += 1;
    }
    out
}

#[derive(Clone, Default)]
struct PdfInfoData {
    title: Option<String>,
    author: Option<String>,
    subject: Option<String>,
    keywords: Option<String>,
}

fn pdf_info_data(doc: &PdfDocParsed) -> PdfInfoData {
    let (title, author, subject, keywords) = pdf_info_dict(doc);
    PdfInfoData {
        title,
        author,
        subject,
        keywords,
    }
}

fn pdf_build_pdf(
    docs: &[PdfDocParsed],
    page_sel: &[(usize, u32, u32)],
    rotations: &std::collections::HashMap<(usize, u32, u32), i64>,
    crops: &std::collections::HashMap<(usize, u32, u32), [f64; 4]>,
    info: &PdfInfoData,
) -> PdfResult<Vec<u8>> {
    // Assign new object numbers. New Pages root gets 1.
    let pages_root_new: (u32, u32) = (1, 0);
    let mut maps: Vec<std::collections::HashMap<(u32, u32), (u32, u32)>> =
        Vec::with_capacity(docs.len());
    let mut next_num: u32 = 2;
    // Info objects of every doc are recreated at the end; collect their refs to skip.
    let mut info_nums: Vec<(usize, u32, u32)> = Vec::new();
    for (di, doc) in docs.iter().enumerate() {
        if let Some((n, g)) = doc.info_ref {
            info_nums.push((di, n, g));
        }
    }
    for (di, doc) in docs.iter().enumerate() {
        let mut map: std::collections::HashMap<(u32, u32), (u32, u32)> =
            std::collections::HashMap::new();
        map.insert(doc.pages_root, pages_root_new);
        for obj in &doc.objs {
            let key = (obj.num, obj.gen);
            if key == doc.pages_root {
                continue;
            }
            if info_nums.iter().any(|(d, n, g)| *d == di && *n == obj.num && *g == obj.gen) {
                continue;
            }
            if !map.contains_key(&key) {
                map.insert(key, (next_num, 0));
                next_num += 1;
            }
        }
        maps.push(map);
    }
    let catalog_new: (u32, u32) = {
        let doc0 = &docs[0];
        match doc0.catalog_ref {
            Some(cat) => maps[0]
                .get(&cat)
                .cloned()
                .unwrap_or(pages_root_new),
            None => {
                let n = next_num;
                next_num += 1;
                (n, 0)
            }
        }
    };
    let info_new: Option<(u32, u32)> = if info.title.is_some()
        || info.author.is_some()
        || info.subject.is_some()
        || info.keywords.is_some()
    {
        let n = next_num;
        next_num += 1;
        Some((n, 0))
    } else {
        None
    };
    let selected_set: std::collections::HashSet<(usize, u32, u32)> =
        page_sel.iter().cloned().collect();
    // Build object bodies keyed by new number.
    let mut bodies: std::collections::BTreeMap<u32, Vec<u8>> =
        std::collections::BTreeMap::new();
    for (di, doc) in docs.iter().enumerate() {
        for obj in &doc.objs {
            let key = (obj.num, obj.gen);
            let Some(&(new_num, _)) = maps[di].get(&key) else {
                continue;
            };
            if new_num == pages_root_new.0 {
                continue;
            }
            let dict_len = pdf_obj_dict_part(&obj.body).len();
            let dict_part = &obj.body[..dict_len];
            let stream_part = &obj.body[dict_len..];
            let mut new_dict = pdf_rewrite_refs(dict_part, &maps[di]);
            let is_selected_page = selected_set.contains(&(di, obj.num, obj.gen));
            if is_selected_page {
                if let Some(page_info) = doc.pages.iter().find(|p| p.num == obj.num && p.gen == obj.gen) {
                    let dict_text_check = String::from_utf8_lossy(&new_dict).into_owned();
                    new_dict = pdf_dict_set_value(
                        &new_dict,
                        "Parent",
                        &format!("{} {} R", pages_root_new.0, pages_root_new.1),
                    );
                    if page_info.media_box.is_some()
                        && !dict_text_check.contains("/MediaBox")
                    {
                        let b = page_info.media_box.unwrap();
                        let v = format!(
                            "[{} {} {} {}]",
                            pdf_fmt_num(b[0]),
                            pdf_fmt_num(b[1]),
                            pdf_fmt_num(b[2]),
                            pdf_fmt_num(b[3])
                        );
                        new_dict = pdf_dict_set_value(&new_dict, "MediaBox", &v);
                    }
                    if page_info.crop_box.is_some()
                        && !dict_text_check.contains("/CropBox")
                    {
                        let b = page_info.crop_box.unwrap();
                        let v = format!(
                            "[{} {} {} {}]",
                            pdf_fmt_num(b[0]),
                            pdf_fmt_num(b[1]),
                            pdf_fmt_num(b[2]),
                            pdf_fmt_num(b[3])
                        );
                        new_dict = pdf_dict_set_value(&new_dict, "CropBox", &v);
                    }
                    if let Some(rot) = rotations.get(&(di, obj.num, obj.gen)) {
                        new_dict = pdf_dict_set_value(
                            &new_dict,
                            "Rotate",
                            &rot.to_string(),
                        );
                    } else if page_info.rotate != 0
                        && !dict_text_check.contains("/Rotate")
                    {
                        new_dict = pdf_dict_set_value(
                            &new_dict,
                            "Rotate",
                            &page_info.rotate.to_string(),
                        );
                    }
                    if let Some(crop) = crops.get(&(di, obj.num, obj.gen)) {
                        let v = format!(
                            "[{} {} {} {}]",
                            pdf_fmt_num(crop[0]),
                            pdf_fmt_num(crop[1]),
                            pdf_fmt_num(crop[0] + crop[2]),
                            pdf_fmt_num(crop[1] + crop[3])
                        );
                        new_dict = pdf_dict_set_value(&new_dict, "CropBox", &v);
                    }
                }
            }
            let mut full: Vec<u8> = Vec::with_capacity(new_dict.len() + stream_part.len());
            full.extend_from_slice(&new_dict);
            full.extend_from_slice(stream_part);
            bodies.insert(new_num, full);
        }
    }
    // Pages root.
    let kids: Vec<String> = page_sel
        .iter()
        .map(|(di, num, gen)| {
            let mapped = maps[*di]
                .get(&(*num, *gen))
                .cloned()
                .unwrap_or((0, 0));
            format!("{} {} R", mapped.0, mapped.1)
        })
        .collect();
    bodies.insert(
        pages_root_new.0,
        format!(
            "<< /Type /Pages /Kids [{}] /Count {} >>",
            kids.join(" "),
            page_sel.len()
        )
        .into_bytes(),
    );
    // Catalog fallback.
    if docs[0].catalog_ref.is_none() {
        bodies.insert(
            catalog_new.0,
            format!(
                "<< /Type /Catalog /Pages {} {} R >>",
                pages_root_new.0, pages_root_new.1
            )
            .into_bytes(),
        );
    }
    // Info object.
    if let Some((info_num, _)) = info_new {
        let mut parts: Vec<String> = Vec::new();
        if let Some(t) = &info.title {
            parts.push(format!("/Title {}", pdf_encode_string(t)));
        }
        if let Some(a) = &info.author {
            parts.push(format!("/Author {}", pdf_encode_string(a)));
        }
        if let Some(s) = &info.subject {
            parts.push(format!("/Subject {}", pdf_encode_string(s)));
        }
        if let Some(k) = &info.keywords {
            parts.push(format!("/Keywords {}", pdf_encode_string(k)));
        }
        bodies.insert(
            info_num,
            format!("<< {} >>", parts.join(" ")).into_bytes(),
        );
    }
    // Serialize with xref table.
    let mut out: Vec<u8> = Vec::new();
    out.extend_from_slice(b"%PDF-1.4\n");
    let max_num = bodies.keys().max().cloned().unwrap_or(0);
    let mut offsets: std::collections::HashMap<u32, usize> = std::collections::HashMap::new();
    for (num, body) in &bodies {
        offsets.insert(*num, out.len());
        out.extend_from_slice(format!("{} 0 obj\n", num).as_bytes());
        out.extend_from_slice(body);
        if !body.ends_with(b"\n") {
            out.push(b'\n');
        }
        out.extend_from_slice(b"endobj\n");
    }
    let xref_start = out.len();
    let mut xref = String::new();
    xref.push_str(&format!("xref\n0 {}\n", max_num + 1));
    xref.push_str("0000000000 65535 f \n");
    for n in 1..=max_num {
        match offsets.get(&n) {
            Some(off) => xref.push_str(&format!("{:010} 00000 n \n", off)),
            None => xref.push_str("0000000000 65535 f \n"),
        }
    }
    out.extend_from_slice(xref.as_bytes());
    let mut trailer = format!(
        "trailer\n<< /Size {} /Root {} {} R",
        max_num + 1,
        catalog_new.0,
        catalog_new.1
    );
    if let Some((info_num, info_gen)) = info_new {
        trailer.push_str(&format!(" /Info {} {} R", info_num, info_gen));
    }
    trailer.push_str(&format!(" >>\nstartxref\n{}\n%%EOF\n", xref_start));
    out.extend_from_slice(trailer.as_bytes());
    Ok(out)
}

fn pdf_op_record(raw: &Value) -> PdfResult<Value> {
    if raw.is_object() {
        Ok(raw.clone())
    } else {
        Err(pdf_fail(
            "invalid_input",
            "An object is required.".to_string(),
        ))
    }
}

fn pdf_op_finite(op: &Value, key: &str, min: f64, max: f64) -> PdfResult<f64> {
    match op.get(key).and_then(|v| v.as_f64()) {
        Some(v) if v.is_finite() && v >= min && v <= max => Ok(v),
        _ => Err(pdf_fail(
            "invalid_input",
            format!("{} must be a finite number in range {} .. {}", key, min, max),
        )),
    }
}

fn execute_pdf_edit(
    req: &TurnRequest,
    tc: &ToolCallAccum,
    args: &Value,
    description: &str,
) -> (String, bool) {
    // Permission gate on the resolved output path (write-class tool).
    let output_name = team_arg_string(args, "outputPath");
    if !output_name.trim().is_empty() {
        let resolved_out = resolve_against_workspace(&req.workspace, &output_name);
        if file_policy(req, std::slice::from_ref(&resolved_out), true) == Policy::Prompt
            && !ask_permission(req, tc, args, description, false)
        {
            return ("Permission denied by user".to_string(), true);
        }
    }
    let result = (|| -> PdfResult<Value> {
        let root = pdf_root_dir(&req.workspace)?;
        let name = pdf_nonempty(args, "inputPath")?;
        let (file, bytes, sha) = pdf_read_input(&name, &root)?;
        if pdf_is_signed(&bytes) {
            return Err(pdf_fail(
                "signed_document",
                "Signed PDFs cannot be edited; edits would invalidate signatures.".to_string(),
            ));
        }
        if let Some(expected) = args.get("expectedInputSha256") {
            let expected_str = match expected {
                Value::String(s) => s.clone(),
                other => other.to_string(),
            };
            if expected_str.to_lowercase() != sha {
                return Err(pdf_fail(
                    "hash_mismatch",
                    "Source SHA-256 does not match expectedInputSha256.".to_string(),
                ));
            }
        }
        let output = pdf_output_path(&pdf_nonempty(args, "outputPath")?, &root)?;
        if file == output {
            return Err(pdf_fail(
                "path_denied",
                "In-place edits are not allowed.".to_string(),
            ));
        }
        let operations = match args.get("operations") {
            Some(Value::Array(items)) if !items.is_empty() && items.len() <= 100 => {
                items.clone()
            }
            _ => {
                return Err(pdf_fail(
                    "invalid_input",
                    "operations must contain 1..100 typed PDF operations.".to_string(),
                ))
            }
        };
        let doc0 = pdf_doc_load(&bytes)?;
        let before_pages = doc0.pages.len() as i64;
        let mut docs: Vec<PdfDocParsed> = vec![doc0];
        let mut pages: Vec<(usize, u32, u32)> = docs[0]
            .pages
            .iter()
            .map(|p| (0usize, p.num, p.gen))
            .collect();
        let mut rotations: std::collections::HashMap<(usize, u32, u32), i64> =
            std::collections::HashMap::new();
        let mut crops: std::collections::HashMap<(usize, u32, u32), [f64; 4]> =
            std::collections::HashMap::new();
        let mut info = pdf_info_data(&docs[0]);
        let mut ops_names: Vec<String> = Vec::new();
        let current_page_info = |docs: &[PdfDocParsed],
                                 pages: &[(usize, u32, u32)],
                                 pos: usize|
         -> PdfResult<(f64, f64)> {
            let (di, num, gen) = pages[pos];
            match docs[di].pages.iter().find(|p| p.num == num && p.gen == gen) {
                Some(p) => Ok((p.width, p.height)),
                None => Err(pdf_fail(
                    "invalid_pdf",
                    "Could not open PDF: page missing.".to_string(),
                )),
            }
        };
        for raw_op in &operations {
            let op = pdf_op_record(raw_op)?;
            let kind = match op.get("op") {
                Some(Value::String(s)) if !s.trim().is_empty() => s.clone(),
                _ => {
                    return Err(pdf_fail(
                        "invalid_input",
                        "op must be a nonempty string.".to_string(),
                    ))
                }
            };
            let count_now = pages.len() as i64;
            match kind.as_str() {
                "replace_text" | "redact" => {
                    return Err(pdf_fail(
                        "unsupported_exact_edit",
                        "Covering text does not delete it. Arbitrary text replacement and secure redaction need a validated content-removal engine."
                            .to_string(),
                    ));
                }
                "rotate_pages" => {
                    let degrees_v = op
                        .get("degrees")
                        .and_then(|v| v.as_f64())
                        .ok_or_else(|| {
                            pdf_fail(
                                "invalid_input",
                                "degrees must be a finite number in range 0 .. 359".to_string(),
                            )
                        })?;
                    let angle = pdf_integer(degrees_v, "degrees", 0, 359)?;
                    if !matches!(angle, 0 | 90 | 180 | 270) {
                        return Err(pdf_fail(
                            "invalid_rotation",
                            "Rotation must be 0, 90, 180, or 270 degrees.".to_string(),
                        ));
                    }
                    let sel = pdf_optional_pages(op.get("pages"), count_now)?;
                    for pnum in sel {
                        let key = pages[(pnum - 1) as usize];
                        rotations.insert(key, angle);
                    }
                }
                "delete_pages" => {
                    let mut sel = pdf_page_numbers(op.get("pages"), count_now, "pages")?;
                    sel.sort_by(|a, b| b.cmp(a));
                    sel.dedup();
                    if sel.len() as i64 >= count_now {
                        return Err(pdf_fail(
                            "invalid_input",
                            "Cannot delete every page.".to_string(),
                        ));
                    }
                    for pnum in &sel {
                        pages.remove((*pnum - 1) as usize);
                    }
                }
                "extract_pages" | "reorder_pages" => {
                    let sel = pdf_page_numbers(op.get("pages"), count_now, "pages")?;
                    if kind == "reorder_pages" {
                        let mut sorted = sel.clone();
                        sorted.sort();
                        let unique: std::collections::HashSet<i64> =
                            sel.iter().cloned().collect();
                        if sel.len() as i64 != count_now || unique.len() != sel.len() {
                            return Err(pdf_fail(
                                "invalid_input",
                                "reorder_pages requires every original page exactly once."
                                    .to_string(),
                            ));
                        }
                    }
                    if docs.iter().any(|d| !pdf_form_fields(d).is_empty()) {
                        return Err(pdf_fail(
                            "unsupported_form_preservation",
                            "Page copying of PDFs with form fields is blocked to prevent field loss."
                                .to_string(),
                        ));
                    }
                    pages = sel.iter().map(|p| pages[(*p - 1) as usize]).collect();
                }
                "merge_pdf" | "insert_pdf" => {
                    let source_name = match op.get("sourcePath") {
                        Some(Value::String(s)) if !s.trim().is_empty() => s.clone(),
                        _ => {
                            return Err(pdf_fail(
                                "invalid_input",
                                "sourcePath must be a nonempty string.".to_string(),
                            ))
                        }
                    };
                    let (_sfile, sbytes, _ssha) = pdf_read_input(&source_name, &root)?;
                    if pdf_is_signed(&sbytes) {
                        return Err(pdf_fail(
                            "signed_document",
                            "Copying pages from signed PDFs would invalidate the signature."
                                .to_string(),
                        ));
                    }
                    let other = pdf_doc_load(&sbytes)?;
                    if !pdf_form_fields(&other).is_empty() {
                        return Err(pdf_fail(
                            "unsupported_form_preservation",
                            "Merging PDFs with forms requires field-renaming support."
                                .to_string(),
                        ));
                    }
                    if !pdf_form_fields(&docs[0]).is_empty() {
                        return Err(pdf_fail(
                            "unsupported_form_preservation",
                            "Cannot merge into a PDF containing forms with current backend."
                                .to_string(),
                        ));
                    }
                    let selected = pdf_optional_pages(op.get("pages"), other.pages.len() as i64)?;
                    if pages.len() as i64 + selected.len() as i64 > 500 {
                        return Err(pdf_fail(
                            "page_limit",
                            "Result exceeds 500 pages.".to_string(),
                        ));
                    }
                    let new_di = docs.len();
                    let mut new_pages: Vec<(usize, u32, u32)> = selected
                        .iter()
                        .map(|p| {
                            let pg = &other.pages[(*p - 1) as usize];
                            (new_di, pg.num, pg.gen)
                        })
                        .collect();
                    docs.push(other);
                    if kind == "merge_pdf" {
                        pages.extend(new_pages.drain(..));
                    } else {
                        let at_v = op.get("atPage").and_then(|v| v.as_f64()).ok_or_else(|| {
                            pdf_fail(
                                "invalid_input",
                                "atPage must be a finite number in range 1 .. 501".to_string(),
                            )
                        })?;
                        let at = pdf_integer(at_v, "atPage", 1, count_now + 1)? as usize;
                        for (off, entry) in new_pages.into_iter().enumerate() {
                            pages.insert(at - 1 + off, entry);
                        }
                    }
                }
                "crop_pages" => {
                    let x = match op.get("x") {
                        None | Some(Value::Null) => 0.0,
                        _ => pdf_op_finite(&op, "x", 0.0, f64::MAX)?,
                    };
                    let y = match op.get("y") {
                        None | Some(Value::Null) => 0.0,
                        _ => pdf_op_finite(&op, "y", 0.0, f64::MAX)?,
                    };
                    let width = pdf_op_finite(&op, "width", 1.0, f64::MAX)?;
                    let height = pdf_op_finite(&op, "height", 1.0, f64::MAX)?;
                    let sel = pdf_optional_pages(op.get("pages"), count_now)?;
                    for pnum in &sel {
                        let (pw, ph) =
                            current_page_info(&docs, &pages, (*pnum - 1) as usize)?;
                        if x + width > pw || y + height > ph {
                            return Err(pdf_fail(
                                "invalid_crop",
                                "Crop box outside page boundary.".to_string(),
                            ));
                        }
                        crops.insert(pages[(*pnum - 1) as usize], [x, y, width, height]);
                    }
                }
                "set_metadata" => {
                    if let Some(v) = op.get("title") {
                        info.title = Some(
                            team_loose_value(v).chars().take(500).collect(),
                        );
                    }
                    if let Some(v) = op.get("author") {
                        info.author = Some(
                            team_loose_value(v).chars().take(500).collect(),
                        );
                    }
                    if let Some(v) = op.get("subject") {
                        info.subject = Some(
                            team_loose_value(v).chars().take(500).collect(),
                        );
                    }
                    if let Some(v) = op.get("keywords") {
                        match v {
                            Value::Array(items)
                                if items.iter().all(|i| i.is_string()) =>
                            {
                                let words: Vec<String> = items
                                    .iter()
                                    .take(30)
                                    .filter_map(|i| i.as_str().map(|s| s.to_string()))
                                    .collect();
                                info.keywords = Some(words.join(","));
                            }
                            _ => {
                                return Err(pdf_fail(
                                    "invalid_input",
                                    "keywords must be string[].".to_string(),
                                ))
                            }
                        }
                    }
                }
                "add_text" | "watermark" | "page_numbers" | "add_rectangle"
                | "highlight_overlay" | "add_image" | "fill_form" | "flatten_forms" => {
                    return Err(pdf_fail(
                        "unsupported_operation",
                        format!(
                            "PDF operation \"{}\" is not supported by the slice engine yet.",
                            kind
                        ),
                    ));
                }
                _ => {
                    return Err(pdf_fail(
                        "unsupported_operation",
                        format!("Unknown PDF operation: {}", kind),
                    ));
                }
            }
            ops_names.push(kind);
            if pages.len() > 500 {
                return Err(pdf_fail(
                    "page_limit",
                    "Output exceeds 500 pages.".to_string(),
                ));
            }
        }
        if args.get("dryRun").and_then(|v| v.as_bool()).unwrap_or(false) {
            return Ok(serde_json::json!({
                "status": "preview",
                "inputSha256": sha,
                "inputPageCount": before_pages,
                "outputPageCount": pages.len(),
                "operations": ops_names,
                "outputWritten": false,
            }));
        }
        let fresh = std::fs::read(&file).unwrap_or_default();
        if pdf_sha_bytes(&fresh) != sha {
            return Err(pdf_fail(
                "hash_mismatch",
                "Source changed during editing; no PDF published.".to_string(),
            ));
        }
        let built = pdf_build_pdf(&docs, &pages, &rotations, &crops, &info)?;
        let checked = pdf_doc_load(&built)?;
        let output_sha = pdf_publish(&output, &built)?;
        let warnings: Vec<Value> = if ops_names
            .iter()
            .any(|s| s == "reorder_pages" || s == "extract_pages")
        {
            vec![Value::String(
                "Page copying can omit some interactive PDF structures. Inspect any bookmarks/links manually."
                    .to_string(),
            )]
        } else {
            Vec::new()
        };
        Ok(serde_json::json!({
            "status": "verified",
            "inputPath": file,
            "outputPath": output,
            "inputSha256": sha,
            "outputSha256": output_sha,
            "inputPageCount": before_pages,
            "outputPageCount": checked.pages.len(),
            "operations": ops_names,
            "outputWritten": true,
            "formVerification": "not_applicable",
            "warnings": warnings,
            "verificationScopes": {
                "pdfParse": "verified",
                "pageStructure": "verified",
                "visualLayout": "not_verified",
                "originalContentStreams": "not_verified",
            },
        }))
    })();
    pdf_wrap_result(result)
}

fn execute_pdf_split(
    req: &TurnRequest,
    tc: &ToolCallAccum,
    args: &Value,
    description: &str,
) -> (String, bool) {
    let prefix_arg = team_arg_string(args, "outputPrefix");
    if !prefix_arg.trim().is_empty() {
        let resolved_out = resolve_against_workspace(
            &req.workspace,
            &format!("{}-part-1.pdf", prefix_arg),
        );
        if file_policy(req, std::slice::from_ref(&resolved_out), true) == Policy::Prompt
            && !ask_permission(req, tc, args, description, false)
        {
            return ("Permission denied by user".to_string(), true);
        }
    }
    let result = (|| -> PdfResult<Value> {
        let root = pdf_root_dir(&req.workspace)?;
        let name = pdf_nonempty(args, "inputPath")?;
        let (_file, bytes, sha) = pdf_read_input(&name, &root)?;
        if pdf_is_signed(&bytes) {
            return Err(pdf_fail(
                "signed_document",
                "Splitting signed PDFs invalidates signatures.".to_string(),
            ));
        }
        let doc = pdf_doc_load(&bytes)?;
        if !pdf_form_fields(&doc).is_empty() {
            return Err(pdf_fail(
                "unsupported_form_preservation",
                "Splitting PDFs containing forms requires field preservation.".to_string(),
            ));
        }
        let (groups_raw, _is_array) = match args.get("groups") {
            Some(Value::Array(items)) if !items.is_empty() && items.len() <= 20 => {
                (items.clone(), true)
            }
            _ => {
                return Err(pdf_fail(
                    "invalid_input",
                    "groups must be 1..20 arrays of page numbers.".to_string(),
                ))
            }
        };
        let prefix = pdf_nonempty(args, "outputPrefix")?;
        let mut outputs: Vec<String> = Vec::new();
        for i in 0..groups_raw.len() {
            outputs.push(pdf_output_path(&format!("{}-part-{}.pdf", prefix, i + 1), &root)?);
        }
        let docs = vec![doc.clone()];
        let mut staged: Vec<Vec<u8>> = Vec::new();
        let mut counts: Vec<i64> = Vec::new();
        for group in &groups_raw {
            let pages_sel = pdf_page_numbers(Some(group), doc.pages.len() as i64, "pages")?;
            let sel: Vec<(usize, u32, u32)> = pages_sel
                .iter()
                .map(|p| {
                    let pg = &doc.pages[(*p - 1) as usize];
                    (0usize, pg.num, pg.gen)
                })
                .collect();
            let info = pdf_info_data(&doc);
            let built = pdf_build_pdf(
                &docs,
                &sel,
                &std::collections::HashMap::new(),
                &std::collections::HashMap::new(),
                &info,
            )?;
            let _checked = pdf_doc_load(&built)?;
            counts.push(pages_sel.len() as i64);
            staged.push(built);
        }
        let mut files: Vec<Value> = Vec::new();
        let mut publish_result: PdfResult<()> = Ok(());
        for (i, out_path) in outputs.iter().enumerate() {
            match pdf_publish(out_path, &staged[i]) {
                Ok(out_sha) => {
                    files.push(serde_json::json!({
                        "path": out_path,
                        "sha256": out_sha,
                        "pageCount": counts[i],
                    }));
                }
                Err(e) => {
                    publish_result = Err(e);
                    break;
                }
            }
        }
        if let Err(e) = publish_result {
            for item in &files {
                if let (Some(p), Some(s)) = (
                    item.get("path").and_then(|v| v.as_str()),
                    item.get("sha256").and_then(|v| v.as_str()),
                ) {
                    if let Ok(existing) = std::fs::read(p) {
                        if pdf_sha_bytes(&existing) == s {
                            let _ = std::fs::remove_file(p);
                        }
                    }
                }
            }
            return Err(e);
        }
        Ok(serde_json::json!({
            "status": "verified",
            "inputSha256": sha,
            "files": files,
        }))
    })();
    pdf_wrap_result(result)
}

struct MediaFail {
    code: String,
    message: String,
}

type MediaResult<T> = Result<T, MediaFail>;

fn media_fail(code: &str, message: String) -> MediaFail {
    MediaFail {
        code: code.to_string(),
        message,
    }
}

impl From<PdfFail> for MediaFail {
    fn from(e: PdfFail) -> Self {
        MediaFail {
            code: e.code,
            message: e.message,
        }
    }
}

fn media_has_prefix(bytes: &[u8], prefix: &[u8]) -> bool {
    bytes.len() >= prefix.len() && &bytes[..prefix.len()] == prefix
}

fn media_check_signature(header: &[u8], ext: &str) -> bool {
    match ext {
        ".png" => media_has_prefix(
            header,
            &[0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
        ),
        ".jpg" | ".jpeg" => media_has_prefix(header, &[0xff, 0xd8, 0xff]),
        ".gif" => {
            header.len() >= 6
                && (&header[..6] == b"GIF89a" || &header[..6] == b"GIF87a")
        }
        ".bmp" => media_has_prefix(header, b"BM"),
        ".tif" | ".tiff" => {
            media_has_prefix(header, &[0x49, 0x49, 0x2a, 0x00])
                || media_has_prefix(header, &[0x4d, 0x4d, 0x00, 0x2a])
        }
        ".webp" => {
            header.len() >= 12
                && &header[0..4] == b"RIFF"
                && &header[8..12] == b"WEBP"
        }
        ".avif" => {
            header.len() >= 12
                && &header[4..8] == b"ftyp"
                && (String::from_utf8_lossy(&header[8..16.min(header.len())])
                    .contains("avif")
                    || String::from_utf8_lossy(&header[8..32.min(header.len())])
                        .contains("avif"))
        }
        _ => false,
    }
}

const MEDIA_RASTERS: &[&str] = &[
    ".png", ".jpg", ".jpeg", ".webp", ".avif", ".tif", ".tiff", ".bmp", ".gif",
];
const MEDIA_OFFICE_PARTS: &[(&str, &str)] = &[
    (".docx", "word/document.xml"),
    (".xlsx", "xl/workbook.xml"),
    (".pptx", "ppt/presentation.xml"),
];

fn media_inspect_format(file: &str, maximum_size: u64) -> MediaResult<String> {
    let ext = {
        let base = path_last_segment(&slash_norm_path(file));
        match base.rfind('.') {
            Some(idx) => base[idx..].to_lowercase(),
            None => String::new(),
        }
    };
    let is_raster = MEDIA_RASTERS.contains(&ext.as_str());
    let office_part = MEDIA_OFFICE_PARTS
        .iter()
        .find(|(e, _)| *e == ext)
        .map(|(_, part)| *part);
    if !is_raster
        && office_part.is_none()
        && !matches!(ext.as_str(), ".pdf" | ".csv" | ".tsv")
    {
        return Err(media_fail(
            "unsupported_format",
            format!("Unsupported media extension: {ext}"),
        ));
    }
    let meta = std::fs::metadata(file).map_err(|_| {
        media_fail(
            "input_invalid",
            "Media file size is empty or exceeds its bounded limit".to_string(),
        )
    })?;
    if !meta.is_file() || meta.len() == 0 || meta.len() > maximum_size {
        return Err(media_fail(
            "input_invalid",
            "Media file size is empty or exceeds its bounded limit".to_string(),
        ));
    }
    if is_raster {
        let header = read_file_prefix(file, 32);
        if !media_check_signature(&header, &ext) {
            return Err(media_fail(
                "invalid_signature",
                "Raster signature does not match declared extension".to_string(),
            ));
        }
        return Ok(ext);
    }
    if ext == ".pdf" {
        let header = read_file_prefix(file, 32);
        if !media_has_prefix(&header, b"%PDF-") {
            return Err(media_fail(
                "invalid_signature",
                "Invalid PDF header".to_string(),
            ));
        }
        return Ok(ext);
    }
    if let Some(required_part) = office_part {
        let bytes = std::fs::read(file)
            .map_err(|e| media_fail("input_invalid", e.to_string()))?;
        if !media_has_prefix(&bytes, &[0x50, 0x4b, 0x03, 0x04]) {
            return Err(media_fail(
                "invalid_signature",
                "Office document must start with a ZIP local-file header".to_string(),
            ));
        }
        let entries = zip_read_entries(&bytes).map_err(|_| {
            media_fail(
                "invalid_archive",
                "Office container lacks a valid ZIP end-of-directory".to_string(),
            )
        })?;
        if entries.len() > 4000 || entries.is_empty() {
            return Err(media_fail(
                "archive_limit_exceeded",
                "Office ZIP entry count exceeds limit".to_string(),
            ));
        }
        let names: Vec<String> = entries
            .iter()
            .map(|(n, _)| n.to_lowercase())
            .collect();
        if !names.iter().any(|n| n == "[content_types].xml")
            || !names.iter().any(|n| n == required_part)
        {
            return Err(media_fail(
                "invalid_office_document",
                format!(
                    "OpenXML container lacks required {} document parts",
                    ext
                ),
            ));
        }
        return Ok(ext);
    }
    // csv/tsv utf8 check
    let bytes = std::fs::read(file)
        .map_err(|e| media_fail("input_invalid", e.to_string()))?;
    match std::str::from_utf8(&bytes) {
        Ok(text) => {
            if text.contains('\u{0}') {
                Err(media_fail(
                    "invalid_text",
                    "Delimited text file contains NUL bytes".to_string(),
                ))
            } else {
                Ok(ext)
            }
        }
        Err(_) => Err(media_fail(
            "invalid_text",
            "Delimited text must contain valid UTF-8".to_string(),
        )),
    }
}

fn read_file_prefix(file: &str, n: usize) -> Vec<u8> {
    use std::io::Read as _;
    let mut buf = vec![0u8; n];
    if let Ok(mut f) = std::fs::File::open(file) {
        let read = f.read(&mut buf).unwrap_or(0);
        buf.truncate(read);
    }
    buf
}

fn media_scoped_path(
    workspace: &str,
    raw: &str,
    must_exist: bool,
) -> MediaResult<String> {
    let root = pdf_root_dir(workspace).map_err(|e| media_fail("path_outside_workspace", e.message))?;
    let requested = resolve_against_workspace(&root, raw);
    if !pdf_within(&root, &requested) {
        return Err(media_fail(
            "path_outside_workspace",
            "File is outside the authorized workspace".to_string(),
        ));
    }
    if must_exist {
        let real = std::fs::canonicalize(&requested).map_err(|_| {
            media_fail("input_missing", "Input file does not exist".to_string())
        })?;
        let real_s = real.to_string_lossy().replace('\\', "/");
        if !pdf_within(&root, &real_s) {
            return Err(media_fail(
                "path_outside_workspace",
                "Input resolves outside workspace".to_string(),
            ));
        }
        let meta = std::fs::metadata(&real_s)
            .map_err(|_| media_fail("input_missing", "Input file does not exist".to_string()))?;
        if !meta.is_file() || meta.len() == 0 || meta.len() > 100 * 1024 * 1024 {
            return Err(media_fail(
                "input_invalid",
                "Input must be a regular nonempty file at most 100 MiB".to_string(),
            ));
        }
        return Ok(real_s);
    }
    let parent = Path::new(&requested)
        .parent()
        .map(|p| p.to_string_lossy().replace('\\', "/"))
        .unwrap_or_else(|| root.clone());
    let real_parent = std::fs::canonicalize(&parent).map_err(|_| {
        media_fail(
            "output_parent_missing",
            "Output directory must already exist".to_string(),
        )
    })?;
    let real_parent_s = real_parent.to_string_lossy().replace('\\', "/");
    if !pdf_within(&root, &real_parent_s) {
        return Err(media_fail(
            "path_outside_workspace",
            "Output directory resolves outside workspace".to_string(),
        ));
    }
    let destination = format!(
        "{}/{}",
        real_parent_s.trim_end_matches('/'),
        path_last_segment(&requested)
    );
    if Path::new(&destination).exists() {
        return Err(media_fail(
            "output_exists",
            "Output already exists; overwrite is disabled".to_string(),
        ));
    }
    Ok(destination)
}

fn media_get_string(args: &Value, key: &str) -> MediaResult<String> {
    match args.get(key) {
        Some(Value::String(s)) if !s.trim().is_empty() => Ok(s.clone()),
        _ => Err(media_fail(
            "invalid_argument",
            format!("{} is required", key),
        )),
    }
}

fn media_number_option(
    value: Option<&Value>,
    fallback: f64,
    min: f64,
    max: f64,
    name: &str,
) -> MediaResult<f64> {
    let result = match value {
        None => fallback,
        Some(v) => v.as_f64().unwrap_or(f64::NAN),
    };
    if !result.is_finite() || result < min || result > max {
        return Err(media_fail(
            "invalid_argument",
            format!("{} is outside its supported range", name),
        ));
    }
    Ok(result)
}

fn media_sha256_file(file: &str) -> MediaResult<String> {
    let bytes = std::fs::read(file)
        .map_err(|e| media_fail("input_invalid", e.to_string()))?;
    Ok(pdf_sha_bytes(&bytes))
}

struct MediaProbe {
    width: Option<i64>,
    height: Option<i64>,
    pages: i64,
    has_alpha: bool,
    orientation: Option<i64>,
}

fn media_probe_ffprobe(file: &str) -> Option<MediaProbe> {
    let out = std::process::Command::new("ffprobe")
        .args([
            "-v",
            "quiet",
            "-print_format",
            "json",
            "-show_streams",
            "-show_format",
            "-count_frames",
            file,
        ])
        .output()
        .ok()?;
    let text = String::from_utf8_lossy(&out.stdout).into_owned();
    let value: Value = serde_json::from_str(&text).ok()?;
    let stream = value
        .get("streams")
        .and_then(|s| s.as_array())
        .and_then(|a| a.iter().find(|s| s.get("codec_type").and_then(|v| v.as_str()) == Some("video")))
        .or_else(|| {
            value
                .get("streams")
                .and_then(|s| s.as_array())
                .and_then(|a| a.first())
        })?;
    let width = stream.get("width").and_then(|v| v.as_i64());
    let height = stream.get("height").and_then(|v| v.as_i64());
    let pages = stream
        .get("nb_read_frames")
        .and_then(|v| v.as_i64())
        .or_else(|| stream.get("nb_frames").and_then(|v| v.as_i64()))
        .unwrap_or(1)
        .max(1);
    let pix = stream
        .get("pix_fmt")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let has_alpha = pix.contains("yuva")
        || pix.contains("rgba")
        || pix.contains("argb")
        || pix.contains("abgr")
        || pix.contains("bgra")
        || pix.contains("ya8")
        || pix.contains("ya16");
    let orientation = stream
        .pointer("/side_data_list/0/rotation")
        .and_then(|v| v.as_i64())
        .map(|r| match r {
            -90 | 270 => 6,
            90 | -270 => 8,
            180 | -180 => 3,
            _ => 1,
        });
    Some(MediaProbe {
        width,
        height,
        pages,
        has_alpha,
        orientation,
    })
}

fn media_probe_header(file: &str, ext: &str) -> MediaProbe {
    let fallback = MediaProbe {
        width: None,
        height: None,
        pages: 1,
        has_alpha: false,
        orientation: None,
    };
    let bytes = read_file_prefix(file, 64 * 1024);
    match ext {
        ".png" => {
            if bytes.len() < 33 || !media_has_prefix(&bytes, &[0x89, 0x50, 0x4e, 0x47]) {
                return fallback;
            }
            let w = u32::from_be_bytes([bytes[16], bytes[17], bytes[18], bytes[19]]) as i64;
            let h = u32::from_be_bytes([bytes[20], bytes[21], bytes[22], bytes[23]]) as i64;
            let color_type = bytes[25];
            MediaProbe {
                width: Some(w),
                height: Some(h),
                pages: 1,
                has_alpha: color_type == 4 || color_type == 6,
                orientation: None,
            }
        }
        ".jpg" | ".jpeg" => {
            let mut i = 2usize;
            while i + 9 < bytes.len() {
                if bytes[i] != 0xff {
                    break;
                }
                let marker = bytes[i + 1];
                if marker == 0xd8 || marker == 0x01 || (0xd0..=0xd7).contains(&marker) {
                    i += 2;
                    continue;
                }
                let seg_len =
                    ((bytes[i + 2] as usize) << 8) | bytes[i + 3] as usize;
                if matches!(marker, 0xc0 | 0xc1 | 0xc2) {
                    if i + 9 < bytes.len() {
                        let h = ((bytes[i + 5] as usize) << 8) | bytes[i + 6] as usize;
                        let w = ((bytes[i + 7] as usize) << 8) | bytes[i + 8] as usize;
                        return MediaProbe {
                            width: Some(w as i64),
                            height: Some(h as i64),
                            pages: 1,
                            has_alpha: false,
                            orientation: None,
                        };
                    }
                    break;
                }
                i += 2 + seg_len;
            }
            fallback
        }
        ".gif" => {
            if bytes.len() < 13 {
                return fallback;
            }
            let w = (bytes[6] as i64) | ((bytes[7] as i64) << 8);
            let h = (bytes[8] as i64) | ((bytes[9] as i64) << 8);
            let mut frames = 0i64;
            let mut j = 0usize;
            while j + 1 < bytes.len() {
                if bytes[j] == 0x21 && bytes[j + 1] == 0xf9 {
                    frames += 1;
                }
                j += 1;
            }
            MediaProbe {
                width: Some(w),
                height: Some(h),
                pages: frames.max(1),
                has_alpha: true,
                orientation: None,
            }
        }
        _ => fallback,
    }
}

fn media_probe(file: &str, ext: &str) -> MediaProbe {
    media_probe_ffprobe(file)
        .filter(|p| p.width.is_some() && p.height.is_some())
        .unwrap_or_else(|| media_probe_header(file, ext))
}

fn media_inspect_value(req: &TurnRequest, args: &Value) -> MediaResult<Value> {
    let workspace = pdf_root_dir(&req.workspace)?;
    let input_raw = media_get_string(args, "inputPath")?;
    let input = media_scoped_path(&workspace, &input_raw, true)?;
    let ext = media_inspect_format(&input, 100 * 1024 * 1024)?;
    let meta = std::fs::metadata(&input)
        .map_err(|e| media_fail("input_invalid", e.to_string()))?;
    let sha = media_sha256_file(&input)?;
    let mut common = serde_json::Map::new();
    common.insert("status".to_string(), Value::String("ok".to_string()));
    common.insert("input".to_string(), Value::String(input.clone()));
    common.insert(
        "format".to_string(),
        Value::String(ext.trim_start_matches('.').to_string()),
    );
    common.insert(
        "sizeBytes".to_string(),
        Value::Number((meta.len() as i64).into()),
    );
    common.insert("sha256".to_string(), Value::String(sha));
    if MEDIA_RASTERS.contains(&ext.as_str()) {
        let probe = media_probe(&input, &ext);
        if let Some(w) = probe.width {
            common.insert("width".to_string(), Value::Number(w.into()));
        }
        if let Some(h) = probe.height {
            common.insert("height".to_string(), Value::Number(h.into()));
        }
        common.insert("pages".to_string(), Value::Number(probe.pages.into()));
        common.insert(
            "hasAlpha".to_string(),
            Value::Bool(probe.has_alpha),
        );
        if let Some(o) = probe.orientation {
            common.insert("orientation".to_string(), Value::Number(o.into()));
        }
        return Ok(Value::Object(common));
    }
    if ext == ".pdf" {
        let bytes = std::fs::read(&input)
            .map_err(|e| media_fail("input_invalid", e.to_string()))?;
        let doc = pdf_doc_load(&bytes).map_err(|e| media_fail(&e.code, e.message))?;
        common.insert(
            "pages".to_string(),
            Value::Number((doc.pages.len() as i64).into()),
        );
        common.insert("encrypted".to_string(), Value::Bool(false));
        return Ok(Value::Object(common));
    }
    common.insert(
        "note".to_string(),
        Value::String(
            "Office metadata inspection is limited to container signature and file hash"
                .to_string(),
        ),
    );
    Ok(Value::Object(common))
}

fn media_capabilities_value() -> Value {
    let mut available = serde_json::Map::new();
    let set = |m: &mut serde_json::Map<String, Value>, k: &str, v: bool| {
        m.insert(k.to_string(), Value::Bool(v));
    };
    set(&mut available, "sharp", false);
    let ffmpeg_ok = std::process::Command::new("ffmpeg")
        .arg("-version")
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
        .map(|s| s.success())
        .unwrap_or(false);
    set(&mut available, "ffmpeg", ffmpeg_ok);
    set(&mut available, "python", false);
    for k in [
        "rembg",
        "pillow",
        "pymupdf",
        "openpyxl",
        "python_docx",
        "python_pptx",
        "win32com",
    ] {
        set(&mut available, k, false);
    }
    set(&mut available, "libreoffice", false);
    set(&mut available, "realesrgan_ncnn", false);
    if let Ok(out) = std::process::Command::new("python")
        .args([
            "-c",
            "import importlib.util,json,shutil;print(json.dumps({k:bool(importlib.util.find_spec(v)) for k,v in {'rembg':'rembg','pillow':'PIL','pymupdf':'fitz','openpyxl':'openpyxl','python_docx':'docx','python_pptx':'pptx','win32com':'win32com'}.items()}))",
        ])
        .output()
    {
        if out.status.success() {
            if let Ok(Value::Object(probe)) =
                serde_json::from_str::<Value>(&String::from_utf8_lossy(&out.stdout))
            {
                available.insert("python".to_string(), Value::Bool(true));
                for (k, v) in probe {
                    available.insert(k, v);
                }
            }
        }
    }
    let soffice_ok = std::process::Command::new("soffice")
        .arg("--version")
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
        .map(|s| s.success())
        .unwrap_or(false);
    set(&mut available, "libreoffice", soffice_ok);
    let home = std::env::var("USERPROFILE").unwrap_or_default();
    let realesrgan_dir = Path::new(&home).join(".superagent-r").join("media-backends").join("realesrgan");
    let realesrgan_bin = realesrgan_dir.join(if cfg!(windows) {
        "realesrgan-ncnn-vulkan.exe"
    } else {
        "realesrgan-ncnn-vulkan"
    });
    let realesrgan_ok = realesrgan_bin.exists() && realesrgan_dir.join("models").exists();
    set(&mut available, "realesrgan_ncnn", realesrgan_ok);
    // Probe PATH binary as fallback (TS checks exe --version there too).
    if !realesrgan_ok {
        let path_ok = std::process::Command::new("realesrgan-ncnn-vulkan")
            .arg("--version")
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .map(|s| s.success())
            .unwrap_or(false);
        set(&mut available, "realesrgan_ncnn", path_ok);
    }
    let rembg_on = available
        .get("rembg")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let u2netp_path = Path::new(&home).join(".u2net").join("u2netp.onnx");
    set(
        &mut available,
        "rembg_model_u2netp",
        rembg_on && u2netp_path.exists(),
    );
    let win32com_on = available
        .get("win32com")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    set(
        &mut available,
        "office_win32",
        cfg!(windows) && win32com_on,
    );
    serde_json::json!({
        "status": "ok",
        "available": Value::Object(available),
        "imageFormats": [".png", ".jpg", ".jpeg", ".webp", ".avif", ".tif", ".tiff", ".gif"],
        "documents": [".docx", ".xlsx", ".pptx", ".pdf", ".csv", ".tsv"],
        "limitations": [
            "Editable PDF conversion is best-effort",
            "Office export requires LibreOffice or installed Windows Office with pywin32",
            "Background removal requires locally provisioned rembg and model",
            "AI upscale requires Real-ESRGAN NCNN Vulkan",
        ],
    })
}

fn execute_media_inspect(req: &TurnRequest, args: &Value) -> (String, bool) {
    match media_inspect_value(req, args) {
        Ok(v) => (
            serde_json::to_string(&v).unwrap_or_else(|_| "{}".to_string()),
            false,
        ),
        Err(e) => (
            serde_json::to_string(&serde_json::json!({
                "status": "failed",
                "code": e.code,
                "message": e.message.chars().take(400).collect::<String>(),
            }))
            .unwrap_or_else(|_| "{}".to_string()),
            false,
        ),
    }
}

fn execute_media_capabilities() -> (String, bool) {
    (
        serde_json::to_string(&media_capabilities_value())
            .unwrap_or_else(|_| "{}".to_string()),
        false,
    )
}

fn media_python_backend(task: Value) -> MediaResult<(Vec<String>, String, Vec<String>)> {
    let candidates: Vec<std::path::PathBuf> = {
        let mut v: Vec<std::path::PathBuf> = Vec::new();
        if let Ok(cwd) = std::env::current_dir() {
            v.push(cwd.join("scripts").join("media_backend.py"));
        }
        if let Ok(exe) = std::env::current_exe() {
            if let Some(dir) = exe.parent() {
                v.push(dir.join("scripts").join("media_backend.py"));
                v.push(
                    dir.join("..")
                        .join("..")
                        .join("scripts")
                        .join("media_backend.py"),
                );
                v.push(
                    dir.join("..")
                        .join("..")
                        .join("..")
                        .join("scripts")
                        .join("media_backend.py"),
                );
            }
        }
        v
    };
    let script = candidates
        .into_iter()
        .find(|p| p.exists())
        .ok_or_else(|| {
            media_fail(
                "backend_unavailable",
                "Bundled Python media adapter not found".to_string(),
            )
        })?;
    let out = std::process::Command::new("python")
        .arg(&script)
        .arg(task.to_string())
        .output()
        .map_err(|e| {
            media_fail(
                "backend_unavailable",
                format!(
                    "Python adapter could not start: {}",
                    e.to_string().chars().take(180).collect::<String>()
                ),
            )
        })?;
    let stdout = String::from_utf8_lossy(&out.stdout).into_owned();
    let last_line = stdout.lines().last().unwrap_or("{}");
    let payload: Value = serde_json::from_str(last_line).map_err(|_| {
        media_fail("backend_error", "Python backend returned malformed JSON".to_string())
    })?;
    let stderr = String::from_utf8_lossy(&out.stderr).into_owned();
    if !out.status.success()
        || payload.get("status").and_then(|v| v.as_str()) != Some("ok")
    {
        let code = payload
            .get("code")
            .and_then(|v| v.as_str())
            .unwrap_or("backend_error")
            .to_string();
        let msg = payload
            .get("message")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string())
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| {
                if stderr.trim().is_empty() {
                    "Python conversion failed".to_string()
                } else {
                    stderr.trim().to_string()
                }
            });
        return Err(media_fail(
            &code,
            msg.chars().take(320).collect(),
        ));
    }
    let outputs: Vec<String> = match payload.get("outputs") {
        Some(Value::Array(items)) => items
            .iter()
            .filter_map(|v| v.as_str().map(|s| s.replace('\\', "/")))
            .collect(),
        _ => {
            return Err(media_fail(
                "invalid_backend",
                "Backend returned no artifact list".to_string(),
            ))
        }
    };
    let backend = payload
        .get("backend")
        .and_then(|v| v.as_str())
        .unwrap_or("python")
        .to_string();
    let warnings: Vec<String> = payload
        .get("warnings")
        .and_then(|v| v.as_array())
        .map(|a| {
            a.iter()
                .filter_map(|x| x.as_str().map(|s| s.to_string()))
                .collect()
        })
        .unwrap_or_default();
    Ok((outputs, backend, warnings))
}

fn media_stage_path(output: &str) -> String {
    let ext = {
        let base = path_last_segment(output);
        match base.rfind('.') {
            Some(i) => base[i..].to_string(),
            None => String::new(),
        }
    };
    let dir = Path::new(output)
        .parent()
        .map(|p| p.to_string_lossy().replace('\\', "/"))
        .unwrap_or_else(|| "/".to_string());
    format!(
        "{}/.sa-media-{}{}",
        dir.trim_end_matches('/'),
        rand_hex(16),
        ext
    )
}

fn media_attest(file: &str, maximum: u64) -> MediaResult<Value> {
    let meta = std::fs::metadata(file).map_err(|_| {
        media_fail(
            "output_invalid",
            "Output exceeds size limit or is empty".to_string(),
        )
    })?;
    if !meta.is_file() || meta.len() == 0 || meta.len() > maximum {
        return Err(media_fail(
            "output_invalid",
            "Output exceeds size limit or is empty".to_string(),
        ));
    }
    media_inspect_format(file, maximum)?;
    Ok(serde_json::json!({
        "path": file,
        "sizeBytes": meta.len() as i64,
        "sha256": media_sha256_file(file)?,
    }))
}

fn media_publish_stage(stage: &str, output: &str) -> MediaResult<Value> {
    let attested = media_attest(stage, 200 * 1024 * 1024)?;
    std::fs::hard_link(stage, output).map_err(|e| {
        if Path::new(output).exists() {
            media_fail(
                "output_exists",
                "Output already exists; overwrite is disabled".to_string(),
            )
        } else {
            media_fail("backend_error", e.to_string())
        }
    })?;
    let _ = attested;
    media_attest(output, 200 * 1024 * 1024)
}

fn media_run_ffmpeg(args: &[String], cwd: &str) -> MediaResult<()> {
    let out = std::process::Command::new("ffmpeg")
        .args(args)
        .current_dir(cwd)
        .output()
        .map_err(|e| {
            media_fail(
                "backend_unavailable",
                format!("ffmpeg could not start: {e}"),
            )
        })?;
    if out.status.success() {
        Ok(())
    } else {
        let stderr = String::from_utf8_lossy(&out.stderr).into_owned();
        let tail: String = stderr
            .chars()
            .rev()
            .take(320)
            .collect::<String>()
            .chars()
            .rev()
            .collect();
        Err(media_fail(
            "backend_error",
            if tail.trim().is_empty() {
                "ffmpeg conversion failed".to_string()
            } else {
                tail.trim().to_string()
            },
        ))
    }
}

fn media_ffmpeg_encoder_args(target_ext: &str, quality: i64) -> MediaResult<Vec<String>> {
    match target_ext {
        ".png" => Ok(vec![
            "-compression_level".to_string(),
            "9".to_string(),
        ]),
        ".jpg" | ".jpeg" => {
            let q = (31.0 - (quality as f64 - 1.0) * (29.0 / 99.0)).round().clamp(2.0, 31.0);
            Ok(vec!["-q:v".to_string(), format!("{}", q as i64)])
        }
        ".webp" => Ok(vec!["-quality".to_string(), quality.to_string()]),
        ".avif" => {
            let encoders = std::process::Command::new("ffmpeg")
                .args(["-hide_banner", "-encoders"])
                .output()
                .map(|o| String::from_utf8_lossy(&o.stdout).into_owned())
                .unwrap_or_default();
            let crf = (63.0 - (quality as f64 - 1.0) * (62.0 / 99.0)).round().clamp(0.0, 63.0);
            if encoders.contains("libaom-av1") {
                Ok(vec![
                    "-c:v".to_string(),
                    "libaom-av1".to_string(),
                    "-crf".to_string(),
                    format!("{}", crf as i64),
                    "-b:v".to_string(),
                    "0".to_string(),
                ])
            } else if encoders.contains("libsvtav1") {
                Ok(vec![
                    "-c:v".to_string(),
                    "libsvtav1".to_string(),
                    "-crf".to_string(),
                    format!("{}", crf as i64),
                ])
            } else {
                Err(media_fail(
                    "backend_unavailable",
                    "AVIF encoding is not available in the installed ffmpeg build".to_string(),
                ))
            }
        }
        _ => Ok(Vec::new()),
    }
}

fn media_transform_inner(
    req: &TurnRequest,
    args: &Value,
) -> MediaResult<Value> {
    let workspace = pdf_root_dir(&req.workspace)?;
    let source = media_scoped_path(&workspace, &media_get_string(args, "inputPath")?, true)?;
    let ext = media_inspect_format(&source, 100 * 1024 * 1024)?;
    const IMAGE_INPUTS: &[&str] = &[
        ".png", ".jpg", ".jpeg", ".webp", ".avif", ".tif", ".tiff", ".bmp", ".gif",
    ];
    if !IMAGE_INPUTS.contains(&ext.as_str()) {
        return Err(media_fail(
            "unsupported_format",
            "media_transform requires an image".to_string(),
        ));
    }
    let output = media_scoped_path(&workspace, &media_get_string(args, "outputPath")?, false)?;
    let action = media_get_string(args, "operation")?;
    let target = {
        let base = path_last_segment(&output);
        match base.rfind('.') {
            Some(i) => base[i..].to_lowercase(),
            None => String::new(),
        }
    };
    const IMAGE_OUTPUTS: &[&str] = &[
        ".png", ".jpg", ".jpeg", ".webp", ".avif", ".tif", ".tiff", ".gif",
    ];
    if action == "remove_background" {
        if target != ".png" {
            return Err(media_fail(
                "unsupported_format",
                "Background removal requires PNG output".to_string(),
            ));
        }
        let stage = media_stage_path(&output);
        let task = serde_json::json!({
            "kind": "remove_background",
            "source": source,
            "output": stage,
            "model": args.get("model").cloned().unwrap_or(Value::Null),
        });
        let (outputs, backend, warnings) = media_python_backend(task)?;
        let _ = outputs;
        let attested = media_publish_stage(&stage, &output)?;
        let _ = std::fs::remove_file(&stage);
        return Ok(serde_json::json!({
            "status": "ok",
            "backend": backend,
            "outputs": [attested],
            "warnings": warnings,
        }));
    }
    if action == "upscale_ai" {
        if target != ".png" {
            return Err(media_fail(
                "unsupported_format",
                "AI upscale currently requires PNG output".to_string(),
            ));
        }
        let factor = media_number_option(args.get("scale"), 2.0, 2.0, 4.0, "scale")?;
        if ![2.0, 3.0, 4.0].contains(&factor) {
            return Err(media_fail(
                "invalid_argument",
                "Upscale scale must be 2, 3, or 4".to_string(),
            ));
        }
        let probe = media_probe(&source, &ext);
        let (w, h) = (probe.width.unwrap_or(0), probe.height.unwrap_or(0));
        if w * h * (factor as i64) * (factor as i64) > 40_000_000 {
            return Err(media_fail(
                "limit_exceeded",
                "AI upscale would exceed pixel limit".to_string(),
            ));
        }
        let home = std::env::var("USERPROFILE").unwrap_or_default();
        let installed_root = Path::new(&home)
            .join(".superagent-r")
            .join("media-backends")
            .join("realesrgan");
        let portable = installed_root.join(if cfg!(windows) {
            "realesrgan-ncnn-vulkan.exe"
        } else {
            "realesrgan-ncnn-vulkan"
        });
        let has_portable = portable.exists();
        let binary = if has_portable {
            portable.to_string_lossy().replace('\\', "/")
        } else {
            "realesrgan-ncnn-vulkan".to_string()
        };
        let stage = media_stage_path(&output);
        let mut cmd = std::process::Command::new(&binary);
        cmd.args([
            "-i",
            &source,
            "-o",
            &stage,
            "-s",
            &format!("{}", factor as i64),
            "-n",
            "realesrgan-x4plus",
            "-t",
            "128",
        ]);
        if has_portable {
            let models = installed_root.join("models");
            cmd.args(["-m", &models.to_string_lossy()]);
            cmd.current_dir(&installed_root);
        }
        let run = cmd.output();
        match run {
            Err(_) => {
                return Err(media_fail(
                    "backend_unavailable",
                    "Install Real-ESRGAN NCNN Vulkan and weights for AI upscale".to_string(),
                ))
            }
            Ok(out) => {
                if !out.status.success() {
                    let stderr = String::from_utf8_lossy(&out.stderr).into_owned();
                    return Err(media_fail(
                        "upscale_failed",
                        stderr.chars().take(300).collect(),
                    ));
                }
            }
        }
        let attested = media_publish_stage(&stage, &output)?;
        let _ = std::fs::remove_file(&stage);
        return Ok(serde_json::json!({
            "status": "ok",
            "backend": "Real-ESRGAN NCNN Vulkan",
            "outputs": [attested],
            "warnings": [],
        }));
    }
    if !IMAGE_OUTPUTS.contains(&target.as_str()) {
        return Err(media_fail(
            "unsupported_format",
            "Output must be a raster image".to_string(),
        ));
    }
    // Watermark source validation.
    let mut watermark_source: Option<String> = None;
    if action == "watermark" {
        let wm = media_scoped_path(
            &workspace,
            &media_get_string(args, "watermarkPath")?,
            true,
        )?;
        let wm_ext = media_inspect_format(&wm, 100 * 1024 * 1024)?;
        if !IMAGE_INPUTS.contains(&wm_ext.as_str()) {
            return Err(media_fail(
                "unsupported_format",
                "Watermark source must be a supported raster image".to_string(),
            ));
        }
        watermark_source = Some(wm);
    }
    if action == "compress" {
        let stage = media_stage_path(&output);
        let result = media_compress_raster(&source, &stage, args, &ext)?;
        let attested = media_publish_stage(&stage, &output)?;
        let _ = std::fs::remove_file(&stage);
        return Ok(serde_json::json!({
            "status": "ok",
            "backend": "ffmpeg",
            "outputs": [attested],
            "warnings": result.1,
            "compression": result.0,
        }));
    }
    // Generic ffmpeg transform path (sharpConvert equivalent).
    let probe = media_probe(&source, &ext);
    let pages = probe.pages.max(1);
    if pages > 1 && args.get("frame").is_none() {
        return Err(media_fail(
            "multi_frame_requires_selection",
            "Animated/multi-frame image needs explicit frame selection".to_string(),
        ));
    }
    let frame = media_number_option(
        args.get("frame"),
        0.0,
        0.0,
        (pages - 1).max(0) as f64,
        "frame",
    )? as i64;
    let mut vf_parts: Vec<String> = Vec::new();
    let mut extra_out: Vec<String> = Vec::new();
    if pages > 1 || frame > 0 {
        vf_parts.push(format!("select='eq(n\\,{})'", frame));
        extra_out = vec!["-vsync".to_string(), "vfr".to_string()];
    }
    match action.as_str() {
        "rotate" => {
            let degrees_v = media_number_option(args.get("degrees"), 90.0, 0.0, 360.0, "degrees")?;
            let deg_int = degrees_v.round() as i64;
            if degrees_v.fract() == 0.0 {
                match deg_int {
                    90 => vf_parts.push("transpose=1".to_string()),
                    180 => vf_parts.push("transpose=2,transpose=2".to_string()),
                    270 => vf_parts.push("transpose=2".to_string()),
                    0 | 360 => {}
                    other => vf_parts.push(format!(
                        "rotate={}*(PI/180):ow=iw:oh=ih",
                        other
                    )),
                }
            } else {
                vf_parts.push(format!("rotate={}*(PI/180):ow=iw:oh=ih", degrees_v));
            }
        }
        "resize" | "convert" => {
            if action == "resize" || args.get("width").is_some() || args.get("height").is_some() {
                let w_opt = match args.get("width") {
                    Some(_) => Some(
                        media_number_option(args.get("width"), 1.0, 1.0, 16000.0, "width")?
                            .floor() as i64,
                    ),
                    None => None,
                };
                let h_opt = match args.get("height") {
                    Some(_) => Some(
                        media_number_option(args.get("height"), 1.0, 1.0, 16000.0, "height")?
                            .floor() as i64,
                    ),
                    None => None,
                };
                if let (Some(w), Some(h)) = (w_opt, h_opt) {
                    if w * h > 40_000_000 {
                        return Err(media_fail(
                            "limit_exceeded",
                            "Output dimensions exceed 40 megapixels".to_string(),
                        ));
                    }
                }
                let fit = args
                    .get("fit")
                    .and_then(|v| v.as_str())
                    .unwrap_or("inside");
                let allow_enlarge = args
                    .get("allowEnlarge")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);
                if action == "resize" || w_opt.is_some() || h_opt.is_some() {
                    if fit == "cover" && w_opt.is_some() && h_opt.is_some() {
                        let (w, h) = (w_opt.unwrap(), h_opt.unwrap());
                        vf_parts.push(format!(
                            "scale={}:{}:force_original_aspect_ratio=increase",
                            w, h
                        ));
                        vf_parts.push(format!("crop={}:{}", w, h));
                    } else {
                        let w_expr = match w_opt {
                            Some(w) => {
                                if allow_enlarge {
                                    w.to_string()
                                } else {
                                    format!("min(iw\\,{})", w)
                                }
                            }
                            None => "-1".to_string(),
                        };
                        let h_expr = match h_opt {
                            Some(h) => {
                                if allow_enlarge {
                                    h.to_string()
                                } else {
                                    format!("min(ih\\,{})", h)
                                }
                            }
                            None => "-1".to_string(),
                        };
                        vf_parts.push(format!(
                            "scale={}:{}:force_original_aspect_ratio=decrease",
                            w_expr, h_expr
                        ));
                    }
                }
            }
        }
        "crop" => {
            let w = media_number_option(args.get("width"), 1.0, 1.0, 16000.0, "width")?.floor() as i64;
            let h = media_number_option(args.get("height"), 1.0, 1.0, 16000.0, "height")?.floor() as i64;
            if args.get("width").is_none() || args.get("height").is_none() {
                return Err(media_fail(
                    "invalid_argument",
                    "Crop requires width and height".to_string(),
                ));
            }
            let left = media_number_option(args.get("left"), 0.0, 0.0, 16000.0, "left")?.floor() as i64;
            let top = media_number_option(args.get("top"), 0.0, 0.0, 16000.0, "top")?.floor() as i64;
            vf_parts.push(format!("crop={}:{}:{}:{}", w, h, left, top));
        }
        "flip_vertical" => vf_parts.push("vflip".to_string()),
        "flop_horizontal" => vf_parts.push("hflip".to_string()),
        "grayscale" => vf_parts.push("format=gray".to_string()),
        "watermark" => {
            // Handled via filter_complex below.
        }
        other => {
            return Err(media_fail(
                "unsupported_operation",
                format!("Unsupported raster transform operation: {}", other),
            ));
        }
    }
    let quality = media_number_option(args.get("quality"), 85.0, 1.0, 100.0, "quality")?.floor() as i64;
    let encode_args = media_ffmpeg_encoder_args(&target, quality)?;
    if target == ".jpg" || target == ".jpeg" {
        vf_parts.push("format=yuvj420p".to_string());
    }
    let stage = media_stage_path(&output);
    let mut cmd_args: Vec<String> = vec![
        "-y".to_string(),
        "-i".to_string(),
        source.clone(),
    ];
    if let Some(wm) = &watermark_source {
        cmd_args.push("-i".to_string());
        cmd_args.push(wm.clone());
        let base_width = probe.width.unwrap_or(1).max(1);
        let mark_default = (base_width / 4).max(1);
        let mark_w = media_number_option(
            args.get("watermarkWidth"),
            mark_default as f64,
            1.0,
            16000.0,
            "watermarkWidth",
        )? as i64;
        let pre = vf_parts.join(",");
        let mut fc = String::new();
        if pre.is_empty() {
            fc.push_str("[0:v]null[base];");
        } else {
            fc.push_str(&format!("[0:v]{pre}[base];"));
        }
        fc.push_str(&format!(
            "[1:v]scale='min(iw\\,{})':-1[wm];[base][wm]overlay=W-w:H-h[vout]",
            mark_w
        ));
        cmd_args.push("-filter_complex".to_string());
        cmd_args.push(fc);
        cmd_args.push("-map".to_string());
        cmd_args.push("[vout]".to_string());
    } else if !vf_parts.is_empty() {
        cmd_args.push("-vf".to_string());
        cmd_args.push(vf_parts.join(","));
    }
    cmd_args.extend(extra_out);
    cmd_args.extend(encode_args);
    cmd_args.push(stage.clone());
    let run = media_run_ffmpeg(&cmd_args, &req.workspace);
    if let Err(e) = run {
        let _ = std::fs::remove_file(&stage);
        return Err(e);
    }
    let attested = media_publish_stage(&stage, &output)?;
    let _ = std::fs::remove_file(&stage);
    Ok(serde_json::json!({
        "status": "ok",
        "backend": "ffmpeg",
        "outputs": [attested],
        "warnings": [],
    }))
}

fn media_compression_settings(args: &Value) -> MediaResult<(i64, Option<i64>)> {
    let quality_v = media_number_option(args.get("quality"), 85.0, 1.0, 100.0, "quality")?;
    if quality_v.fract() != 0.0 {
        return Err(media_fail(
            "invalid_argument",
            "quality must be an integer".to_string(),
        ));
    }
    let quality = quality_v as i64;
    if args.get("targetBytes").is_some() && args.get("targetKB").is_some() {
        return Err(media_fail(
            "invalid_argument",
            "Specify only one compression target".to_string(),
        ));
    }
    let kb = args.get("targetKB").is_some();
    let raw = if kb {
        args.get("targetKB")
    } else {
        args.get("targetBytes")
    };
    let Some(raw) = raw else {
        return Ok((quality, None));
    };
    let bound: i64 = if kb { 200 * 1024 } else { 200 * 1024 * 1024 };
    let Some(n) = raw.as_i64().filter(|v| *v >= 1 && *v <= bound) else {
        return Err(media_fail(
            "invalid_argument",
            "Compression target must be a bounded positive integer".to_string(),
        ));
    };
    Ok((quality, Some(n * if kb { 1024 } else { 1 })))
}

fn media_compress_raster(
    source: &str,
    stage: &str,
    args: &Value,
    input_ext: &str,
) -> MediaResult<(Value, Vec<String>)> {
    let (quality, target_bytes) = media_compression_settings(args)?;
    for key in ["width", "height", "left", "top", "fit", "allowEnlarge"] {
        if args.get(key).is_some() {
            return Err(media_fail(
                "invalid_argument",
                "compress cannot resize or crop; use a separate operation".to_string(),
            ));
        }
    }
    let target = {
        let base = path_last_segment(stage);
        match base.rfind('.') {
            Some(i) => base[i..].to_lowercase(),
            None => String::new(),
        }
    };
    let format = match target.as_str() {
        ".jpg" | ".jpeg" => "jpeg",
        ".webp" => "webp",
        ".avif" => "avif",
        ".png" => "png",
        _ => {
            return Err(media_fail(
                "unsupported_format",
                "Compression requires JPEG, WebP, AVIF, or PNG output".to_string(),
            ))
        }
    };
    let probe = media_probe(source, input_ext);
    let pages = probe.pages.max(1);
    if pages > 1 && args.get("frame").is_none() {
        return Err(media_fail(
            "multi_frame_requires_selection",
            "Select a frame of an animated image".to_string(),
        ));
    }
    let frame = media_number_option(
        args.get("frame"),
        0.0,
        0.0,
        (pages - 1).max(0) as f64,
        "frame",
    )? as i64;
    let original = std::fs::metadata(source)
        .map_err(|e| media_fail("input_invalid", e.to_string()))?
        .len() as i64;
    let mut warnings: Vec<String> = Vec::new();
    if format == "jpeg" && probe.has_alpha {
        warnings.push("JPEG flattens transparency (ffmpeg yuvj420p).".to_string());
    }
    if format == "png" && args.get("quality").is_some() {
        warnings.push("PNG is lossless; quality is ignored.".to_string());
    }
    warnings.push(
        if format == "png" {
            "Lossless optimization can strip metadata."
        } else {
            "Lossy re-encoding can change pixels and strip metadata."
        }
        .to_string(),
    );
    let input_format = match input_ext {
        ".jpg" | ".jpeg" => "jpeg",
        other => other.trim_start_matches('.'),
    };
    let ext = target.clone();
    let encode_one = |q: i64, dest: &str| -> MediaResult<i64> {
        let mut cmd_args: Vec<String> = vec![
            "-y".to_string(),
            "-i".to_string(),
            source.to_string(),
        ];
        let mut vf: Vec<String> = Vec::new();
        if pages > 1 || frame > 0 {
            vf.push(format!("select='eq(n\\,{})'", frame));
        }
        if format == "jpeg" {
            vf.push("format=yuvj420p".to_string());
        }
        if !vf.is_empty() {
            cmd_args.push("-vf".to_string());
            cmd_args.push(vf.join(","));
            if pages > 1 || frame > 0 {
                cmd_args.push("-vsync".to_string());
                cmd_args.push("vfr".to_string());
            }
        }
        cmd_args.extend(media_ffmpeg_encoder_args(&ext, q)?);
        cmd_args.push(dest.to_string());
        media_run_ffmpeg(&cmd_args, ".")?;
        let size = std::fs::metadata(dest)
            .map_err(|e| media_fail("backend_error", e.to_string()))?
            .len() as i64;
        Ok(size)
    };
    let stage_dir = Path::new(stage)
        .parent()
        .map(|p| p.to_string_lossy().replace('\\', "/"))
        .unwrap_or_default();
    let stage_base = {
        let b = path_last_segment(stage);
        match b.rfind('.') {
            Some(i) => b[..i].to_string(),
            None => b,
        }
    };
    struct Cand {
        file: String,
        size: i64,
        quality: i64,
        fits: bool,
    }
    let mut best: Option<Cand> = None;
    let mut attempts: i64 = 0;
    let mut encode = |q: i64,
                      best: &mut Option<Cand>,
                      attempts: &mut i64|
     -> MediaResult<bool> {
        let file = format!("{}/{}-p{}{}", stage_dir, stage_base, q, ext);
        let size = encode_one(q, &file)?;
        *attempts += 1;
        let fits = target_bytes.map(|t| size <= t).unwrap_or(false);
        let prefer = match best {
            None => true,
            Some(b) => {
                (fits && !b.fits)
                    || (fits && b.fits && q > b.quality)
                    || (!fits && !b.fits && size < b.size)
            }
        };
        if prefer {
            if let Some(old) = best.take() {
                let _ = std::fs::remove_file(&old.file);
            }
            *best = Some(Cand {
                file,
                size,
                quality: q,
                fits,
            });
        } else {
            let _ = std::fs::remove_file(&file);
        }
        Ok(fits)
    };
    let meets = encode(quality, &mut best, &mut attempts)?;
    if target_bytes.is_some() && !meets && format != "png" && quality > 1 {
        if encode(1, &mut best, &mut attempts)? {
            let mut low: i64 = 1;
            let mut high: i64 = quality;
            for _ in 0..7 {
                if high - low <= 1 {
                    break;
                }
                let mid = (low + high) / 2;
                if encode(mid, &mut best, &mut attempts)? {
                    low = mid;
                } else {
                    high = mid;
                }
            }
        }
    }
    let Some(best_cand) = best else {
        return Err(media_fail(
            "backend_error",
            "No compression candidate".to_string(),
        ));
    };
    let same_codec = input_format == format && pages == 1 && args.get("frame").is_none();
    let skipped = same_codec && best_cand.size >= original;
    let chosen_quality: Option<i64> = if skipped || format == "png" {
        None
    } else {
        Some(best_cand.quality)
    };
    let achieved: i64;
    if skipped {
        let _ = std::fs::remove_file(&best_cand.file);
        std::fs::copy(source, stage)
            .map_err(|e| media_fail("backend_error", e.to_string()))?;
        warnings.push(
            "Already compressed: original bytes copied to avoid enlargement.".to_string(),
        );
        achieved = original;
    } else {
        std::fs::rename(&best_cand.file, stage)
            .map_err(|e| media_fail("backend_error", e.to_string()))?;
        achieved = best_cand.size;
    }
    let target_met: Option<bool> = target_bytes.map(|t| achieved <= t);
    if target_met == Some(false) {
        warnings.push(
            "Requested size was not achieved; target is not guaranteed.".to_string(),
        );
    }
    if input_format != format {
        warnings.push("Format conversion can increase image size.".to_string());
    }
    Ok((
        serde_json::json!({
            "originalSizeBytes": original,
            "outputSizeBytes": achieved,
            "savedBytes": (original - achieved).max(0),
            "savingsPercent": ((original - achieved) as f64 / original as f64 * 10000.0).round() / 100.0,
            "grewBytes": (achieved - original).max(0),
            "outputFormat": format,
            "lossless": format == "png",
            "chosenQuality": chosen_quality,
            "targetBytes": target_bytes,
            "targetMet": target_met,
            "attempts": attempts,
            "skipped": skipped,
            "originalPreserved": true,
        }),
        warnings,
    ))
}

fn media_error_value(e: &MediaFail) -> Value {
    serde_json::json!({
        "status": "failed",
        "code": e.code,
        "message": e.message.chars().take(400).collect::<String>(),
    })
}

fn media_plan_value(req: &TurnRequest, args: &Value) -> Value {
    let plan_error = |code: &str, message: String| -> Value {
        serde_json::json!({
            "status": "failed",
            "supported": false,
            "code": code,
            "message": message,
        })
    };
    let run = (|| -> MediaResult<Value> {
        let output_raw = match args.get("outputPath") {
            Some(Value::String(s)) if !s.trim().is_empty() => s.clone(),
            _ => {
                return Ok(plan_error(
                    "invalid_argument",
                    "outputPath must be a nonempty workspace path.".to_string(),
                ))
            }
        };
        let root = pdf_root_dir(&req.workspace)
            .map_err(|e| media_fail(&e.code, e.message))?;
        let dest = resolve_against_workspace(&root, &output_raw);
        if !pdf_within(&root, &dest) {
            return Ok(plan_error(
                "path_outside_workspace",
                "Output is outside the workspace.".to_string(),
            ));
        }
        let parent = Path::new(&dest)
            .parent()
            .map(|p| p.to_string_lossy().replace('\\', "/"))
            .unwrap_or_else(|| root.clone());
        let real_parent = match std::fs::canonicalize(&parent) {
            Ok(p) => p.to_string_lossy().replace('\\', "/"),
            Err(_) => {
                return Ok(plan_error(
                    "output_parent_missing",
                    "Output parent must exist.".to_string(),
                ))
            }
        };
        if !pdf_within(&root, &real_parent) {
            return Ok(plan_error(
                "path_outside_workspace",
                "Output parent resolves outside workspace.".to_string(),
            ));
        }
        if Path::new(&dest).exists() {
            return Ok(plan_error(
                "output_exists",
                "Output exists and cannot be overwritten.".to_string(),
            ));
        }
        let paths: Vec<Value> = match args.get("inputPaths") {
            Some(Value::Array(items)) => items.clone(),
            _ => vec![args.get("inputPath").cloned().unwrap_or(Value::Null)],
        };
        if paths.is_empty()
            || paths.len() > 50
            || paths.iter().any(|p| {
                !matches!(p, Value::String(s) if !s.trim().is_empty())
            })
        {
            return Ok(plan_error(
                "invalid_argument",
                "Provide 1-50 input files.".to_string(),
            ));
        }
        let mut inspected: Vec<Value> = Vec::new();
        for p in &paths {
            let single = serde_json::json!({"inputPath": p});
            inspected.push(media_inspect_value(req, &single)?);
        }
        let types: Vec<String> = inspected
            .iter()
            .map(|v| {
                v.get("format")
                    .and_then(|x| x.as_str())
                    .unwrap_or("")
                    .trim_start_matches('.')
                    .to_string()
            })
            .collect();
        let input = types[0].clone();
        let target = {
            let base = path_last_segment(&slash_norm_path(&output_raw));
            match base.rfind('.') {
                Some(i) => base[i + 1..].to_lowercase(),
                None => String::new(),
            }
        };
        if target.is_empty() {
            return Ok(plan_error(
                "invalid_argument",
                "outputPath must include a supported file extension.".to_string(),
            ));
        }
        let mode_arg = args.get("mode").and_then(|v| v.as_str());
        if mode_arg.is_some() && mode_arg != Some("convert") && mode_arg != Some("transform") {
            return Ok(plan_error(
                "invalid_argument",
                "mode must be transform or convert.".to_string(),
            ));
        }
        let mode = if mode_arg == Some("transform")
            || (mode_arg.is_none() && args.get("operation").is_some())
        {
            "transform"
        } else {
            "convert"
        };
        if mode_arg == Some("convert") && args.get("operation").is_some() {
            return Ok(plan_error(
                "invalid_argument",
                "Explicit convert mode cannot also specify a transform operation.".to_string(),
            ));
        }
        const RASTERS: &[&str] = &[
            "png", "jpg", "jpeg", "webp", "avif", "tif", "tiff", "bmp", "gif",
        ];
        const OUTPUT_RASTERS: &[&str] = &[
            "png", "jpg", "jpeg", "webp", "avif", "tif", "tiff", "gif",
        ];
        const OFFICE: &[&str] = &["docx", "xlsx", "pptx"];
        struct Route {
            backend: String,
            requirements: Vec<String>,
            fidelity: &'static str,
            warnings: Vec<String>,
        }
        let mut route: Option<Route> = None;
        if mode == "transform" {
            let action = args
                .get("operation")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            const COMPOSITES: &[&str] = &[
                "resize",
                "crop",
                "convert",
                "compress",
                "rotate",
                "flip_vertical",
                "flop_horizontal",
                "grayscale",
                "watermark",
                "remove_background",
                "upscale_ai",
            ];
            if !COMPOSITES.contains(&action.as_str()) {
                return Ok(plan_error(
                    "invalid_operation",
                    "Unknown raster transform operation.".to_string(),
                ));
            }
            if !RASTERS.contains(&input.as_str()) || paths.len() != 1 {
                return Ok(plan_error(
                    "unsupported_conversion",
                    "Image transforms accept one raster file.".to_string(),
                ));
            }
            if !OUTPUT_RASTERS.contains(&target.as_str()) {
                return Ok(plan_error(
                    "unsupported_conversion",
                    "Transform outputs must be raster images.".to_string(),
                ));
            }
            if action == "remove_background" {
                if target != "png" {
                    return Ok(plan_error(
                        "unsupported_conversion",
                        "Background removal requires PNG output.".to_string(),
                    ));
                }
                let model = args
                    .get("model")
                    .and_then(|v| v.as_str())
                    .unwrap_or("u2netp")
                    .to_string();
                if !["u2netp", "u2net", "isnet-general-use"].contains(&model.as_str()) {
                    return Ok(plan_error(
                        "invalid_argument",
                        "Unsupported background model.".to_string(),
                    ));
                }
                route = Some(Route {
                    backend: "rembg".to_string(),
                    requirements: vec![
                        "rembg".to_string(),
                        if model == "u2netp" {
                            "rembg_model_u2netp".to_string()
                        } else {
                            format!("model:{}", model)
                        },
                    ],
                    fidelity: "lossy_visual",
                    warnings: vec![
                        "Alpha mask must be visually reviewed around edges.".to_string(),
                    ],
                });
            } else if action == "upscale_ai" {
                if target != "png" {
                    return Ok(plan_error(
                        "unsupported_conversion",
                        "AI upscale requires PNG output.".to_string(),
                    ));
                }
                route = Some(Route {
                    backend: "Real-ESRGAN NCNN Vulkan".to_string(),
                    requirements: vec!["realesrgan_ncnn".to_string()],
                    fidelity: "lossy_visual",
                    warnings: vec![
                        "Upscaling synthesizes plausible detail and is not evidence of original fine detail."
                            .to_string(),
                    ],
                });
            } else {
                if action == "watermark" {
                    let wm_ok = matches!(args.get("watermarkPath"), Some(Value::String(s)) if !s.trim().is_empty());
                    if !wm_ok {
                        return Ok(plan_error(
                            "invalid_argument",
                            "watermarkPath must identify a workspace raster image.".to_string(),
                        ));
                    }
                    let wm_arg = serde_json::json!({
                        "inputPath": args.get("watermarkPath").cloned().unwrap_or(Value::Null)
                    });
                    let mark = media_inspect_value(req, &wm_arg)?;
                    let mark_fmt = mark
                        .get("format")
                        .and_then(|v| v.as_str())
                        .unwrap_or("");
                    if !RASTERS.contains(&mark_fmt) {
                        return Ok(plan_error(
                            "unsupported_format",
                            "Watermark must be a raster image.".to_string(),
                        ));
                    }
                }
                if action == "compress" {
                    if !["jpg", "jpeg", "webp", "avif", "png"].contains(&target.as_str()) {
                        return Ok(plan_error(
                            "unsupported_format",
                            "Compression supports JPEG, WebP, AVIF, or PNG.".to_string(),
                        ));
                    }
                    let _ = media_compression_settings(args)?;
                    if ["width", "height", "left", "top", "fit", "allowEnlarge"]
                        .iter()
                        .any(|k| args.get(k).is_some())
                    {
                        return Ok(plan_error(
                            "invalid_argument",
                            "compress cannot resize/crop; use a separate operation."
                                .to_string(),
                        ));
                    }
                    route = Some(Route {
                        backend: "ffmpeg".to_string(),
                        requirements: vec!["ffmpeg".to_string()],
                        fidelity: if target == "png" {
                            "lossless_visual"
                        } else {
                            "lossy_visual"
                        },
                        warnings: vec![
                            "Size target is best-effort, never guaranteed; at most nine encoder passes."
                                .to_string(),
                            if target == "png" {
                                "PNG optimization is lossless; quality is ignored.".to_string()
                            } else {
                                "Lossy output can change pixels and strip metadata.".to_string()
                            },
                            "If same-format recompression would enlarge the image, original bytes are copied instead."
                                .to_string(),
                            if ["jpg", "jpeg"].contains(&target.as_str()) {
                                "JPEG flattens any transparency to white.".to_string()
                            } else {
                                "Transparency is supported where the format allows.".to_string()
                            },
                        ],
                    });
                } else {
                    route = Some(Route {
                        backend: "ffmpeg".to_string(),
                        requirements: vec!["ffmpeg".to_string()],
                        fidelity: if ["jpg", "jpeg", "webp", "avif"]
                            .contains(&target.as_str())
                        {
                            "lossy_visual"
                        } else {
                            "lossless_visual"
                        },
                        warnings: if action == "watermark" {
                            vec![
                                "The watermark remains part of the resulting raster image, not an editable layer."
                                    .to_string(),
                            ]
                        } else {
                            Vec::new()
                        },
                    });
                }
            }
        } else if types.iter().all(|t| RASTERS.contains(&t.as_str())) {
            if target == "pdf" {
                route = Some(Route {
                    backend: "ffmpeg + slice-pdf".to_string(),
                    requirements: vec!["ffmpeg".to_string()],
                    fidelity: "lossless_visual",
                    warnings: vec!["PDF pages contain raster images.".to_string()],
                });
            } else if paths.len() == 1 && OUTPUT_RASTERS.contains(&target.as_str()) {
                route = Some(Route {
                    backend: "ffmpeg".to_string(),
                    requirements: vec!["ffmpeg".to_string()],
                    fidelity: if ["jpg", "jpeg", "webp", "avif"]
                        .contains(&target.as_str())
                    {
                        "lossy_visual"
                    } else {
                        "lossless_visual"
                    },
                    warnings: Vec::new(),
                });
            }
        } else if types.len() == 1 && input == "pdf" {
            if ["png", "jpg", "jpeg", "webp"].contains(&target.as_str()) {
                route = Some(Route {
                    backend: "python (media_backend.py render_pdf)".to_string(),
                    requirements: vec![
                        "python".to_string(),
                        "pymupdf".to_string(),
                        "pillow".to_string(),
                    ],
                    fidelity: "lossy_visual",
                    warnings: vec!["PDF pages are rendered as images.".to_string()],
                });
            } else if target == "docx" {
                route = Some(Route {
                    backend: "python (media_backend.py pdf_editable)".to_string(),
                    requirements: vec![
                        "python".to_string(),
                        "pymupdf".to_string(),
                        "python_docx".to_string(),
                    ],
                    fidelity: "editable_text",
                    warnings: vec![
                        "Text-only reconstruction cannot preserve exact layout and does not OCR scanned pages."
                            .to_string(),
                    ],
                });
            } else if target == "xlsx" {
                route = Some(Route {
                    backend: "python (media_backend.py pdf_editable)".to_string(),
                    requirements: vec![
                        "python".to_string(),
                        "pymupdf".to_string(),
                        "openpyxl".to_string(),
                    ],
                    fidelity: "structured_table",
                    warnings: vec![
                        "Only tables detected on each page are extracted; review cell alignment."
                            .to_string(),
                    ],
                });
            } else if target == "pptx" {
                route = Some(Route {
                    backend: "python (media_backend.py pdf_editable)".to_string(),
                    requirements: vec![
                        "python".to_string(),
                        "pymupdf".to_string(),
                        "python_pptx".to_string(),
                    ],
                    fidelity: "raster_slide",
                    warnings: vec![
                        "Slides visually preserve PDF pages as pictures, not editable shapes."
                            .to_string(),
                    ],
                });
            }
        } else if types.len() == 1 && OFFICE.contains(&input.as_str()) {
            if input == "xlsx" && (target == "csv" || target == "tsv") {
                route = Some(Route {
                    backend: "slice-xlsx".to_string(),
                    requirements: Vec::new(),
                    fidelity: "structured_table",
                    warnings: vec![
                        "Only the first worksheet is exported as delimited text.".to_string(),
                    ],
                });
            } else if target == "pdf"
                || ["png", "jpg", "jpeg", "webp"].contains(&target.as_str())
            {
                route = Some(Route {
                    backend: "LibreOffice or Windows Office".to_string(),
                    requirements: if target == "pdf" {
                        Vec::new()
                    } else {
                        vec!["pymupdf".to_string(), "pillow".to_string()]
                    },
                    fidelity: if ["png", "jpg", "jpeg", "webp"]
                        .contains(&target.as_str())
                    {
                        "lossy_visual"
                    } else {
                        "lossless_visual"
                    },
                    warnings: vec![
                        "Rendering depends on installed fonts and Office backend.".to_string(),
                    ],
                });
            }
        } else if types.len() == 1
            && ((input == "csv" || input == "tsv") && target == "xlsx"
                || input == "xlsx" && (target == "csv" || target == "tsv"))
        {
            route = Some(Route {
                backend: "slice-xlsx".to_string(),
                requirements: Vec::new(),
                fidelity: "structured_table",
                warnings: if input == "xlsx" {
                    vec![
                        "Only the first worksheet is exported as delimited text.".to_string(),
                    ]
                } else {
                    Vec::new()
                },
            });
        }
        let Some(route) = route else {
            return Ok(plan_error(
                "unsupported_conversion",
                format!(
                    "No implemented conversion route exists for {} -> {}",
                    types.join("+"),
                    target
                ),
            ));
        };
        let caps = media_capabilities_value();
        let available = caps.get("available").cloned().unwrap_or(Value::Null);
        let avail_get = |name: &str| -> bool {
            available
                .get(name)
                .and_then(|v| v.as_bool())
                .unwrap_or(false)
        };
        let mut missing: Vec<String> = route
            .requirements
            .iter()
            .filter(|name| !avail_get(name))
            .cloned()
            .collect();
        if route.backend == "LibreOffice or Windows Office"
            && !avail_get("libreoffice")
            && !avail_get("office_win32")
        {
            missing.push("libreoffice_or_windows_office".to_string());
        }
        let mut result = serde_json::Map::new();
        result.insert("status".to_string(), Value::String("ok".to_string()));
        result.insert("supported".to_string(), Value::Bool(true));
        result.insert("ready".to_string(), Value::Bool(missing.is_empty()));
        result.insert("mode".to_string(), Value::String(mode.to_string()));
        result.insert(
            "inputFormats".to_string(),
            Value::Array(types.iter().map(|t| Value::String(t.clone())).collect()),
        );
        result.insert(
            "targetFormat".to_string(),
            Value::String(target.clone()),
        );
        result.insert(
            "backend".to_string(),
            Value::String(route.backend.clone()),
        );
        result.insert(
            "requiredBackends".to_string(),
            Value::Array(
                route
                    .requirements
                    .iter()
                    .map(|r| Value::String(r.clone()))
                    .collect(),
            ),
        );
        result.insert(
            "missingBackends".to_string(),
            Value::Array(missing.iter().map(|r| Value::String(r.clone())).collect()),
        );
        result.insert(
            "fidelity".to_string(),
            Value::String(route.fidelity.to_string()),
        );
        result.insert(
            "warnings".to_string(),
            Value::Array(
                route
                    .warnings
                    .iter()
                    .map(|w| Value::String(w.clone()))
                    .collect(),
            ),
        );
        if mode == "transform"
            && args.get("operation").and_then(|v| v.as_str()) == Some("compress")
        {
            let (_, requested) = media_compression_settings(args)?;
            result.insert(
                "operation".to_string(),
                Value::String("compress".to_string()),
            );
            result.insert(
                "requestedTargetBytes".to_string(),
                requested.map(Value::from).unwrap_or(Value::Null),
            );
            result.insert("targetGuaranteed".to_string(), Value::Bool(false));
            result.insert(
                "maxQualityAttempts".to_string(),
                Value::Number(9.into()),
            );
        }
        let hashes: Vec<Value> = inspected
            .iter()
            .map(|v| v.get("sha256").cloned().unwrap_or(Value::Null))
            .collect();
        result.insert("inputHashes".to_string(), Value::Array(hashes));
        result.insert("noFileCreated".to_string(), Value::Bool(true));
        Ok(Value::Object(result))
    })();
    match run {
        Ok(v) => v,
        Err(e) => {
            let mut err_val = media_error_value(&e);
            if let Value::Object(map) = &mut err_val {
                map.insert("supported".to_string(), Value::Bool(false));
            }
            err_val
        }
    }
}

fn execute_media_plan(req: &TurnRequest, args: &Value) -> (String, bool) {
    let value = media_plan_value(req, args);
    (
        serde_json::to_string(&value).unwrap_or_else(|_| "{}".to_string()),
        false,
    )
}

fn media_publish_python_outputs(
    paths: &[String],
    stage: &str,
    output: &str,
) -> MediaResult<(Vec<Value>, String, Vec<String>)> {
    let _ = stage;
    let mut outputs: Vec<Value> = Vec::new();
    let out_dir = Path::new(output)
        .parent()
        .map(|p| p.to_string_lossy().replace('\\', "/"))
        .unwrap_or_default();
    for source in paths {
        let source_abs = if Path::new(source).is_absolute() {
            source.clone()
        } else {
            resolve_against_workspace(&out_dir, source)
        };
        let target = if source_abs == stage {
            output.to_string()
        } else {
            format!(
                "{}/{}",
                out_dir.trim_end_matches('/'),
                path_last_segment(&source_abs)
            )
        };
        if target == source_abs {
            let attested = media_attest(&target, 200 * 1024 * 1024)?;
            outputs.push(attested);
            continue;
        }
        let attested = media_publish_stage(&source_abs, &target)?;
        outputs.push(attested);
    }
    Ok((outputs, "python".to_string(), Vec::new()))
}

fn zip_write_stored(entries: &[(String, Vec<u8>)]) -> Vec<u8> {
    fn crc32(data: &[u8]) -> u32 {
        let mut table = [0u32; 256];
        for n in 0..256u32 {
            let mut c = n;
            for _ in 0..8 {
                c = if c & 1 != 0 { 0xedb88320 ^ (c >> 1) } else { c >> 1 };
            }
            table[n as usize] = c;
        }
        let mut crc: u32 = 0xffff_ffff;
        for &b in data {
            crc = table[((crc ^ b as u32) & 0xff) as usize] ^ (crc >> 8);
        }
        crc ^ 0xffff_ffff
    }
    let mut out: Vec<u8> = Vec::new();
    let mut central: Vec<(String, u32, u32, u32)> = Vec::new();
    for (name, data) in entries {
        let offset = out.len() as u32;
        let crc = crc32(data);
        let size = data.len() as u32;
        out.extend_from_slice(&0x0403_4b50u32.to_le_bytes());
        out.extend_from_slice(&20u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&crc.to_le_bytes());
        out.extend_from_slice(&size.to_le_bytes());
        out.extend_from_slice(&size.to_le_bytes());
        out.extend_from_slice(&(name.len() as u16).to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(name.as_bytes());
        out.extend_from_slice(data);
        central.push((name.clone(), offset, size, crc));
    }
    let cd_start = out.len() as u32;
    for (name, offset, size, crc) in &central {
        out.extend_from_slice(&0x0201_4b50u32.to_le_bytes());
        out.extend_from_slice(&20u16.to_le_bytes());
        out.extend_from_slice(&20u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&crc.to_le_bytes());
        out.extend_from_slice(&size.to_le_bytes());
        out.extend_from_slice(&size.to_le_bytes());
        out.extend_from_slice(&(name.len() as u16).to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0u32.to_le_bytes());
        out.extend_from_slice(&offset.to_le_bytes());
        out.extend_from_slice(name.as_bytes());
    }
    let cd_size = out.len() as u32 - cd_start;
    out.extend_from_slice(&0x0605_4b50u32.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes());
    out.extend_from_slice(&(central.len() as u16).to_le_bytes());
    out.extend_from_slice(&(central.len() as u16).to_le_bytes());
    out.extend_from_slice(&cd_size.to_le_bytes());
    out.extend_from_slice(&cd_start.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes());
    out
}

fn parse_csv_rows(text: &str, delim: char) -> Vec<Vec<String>> {
    let mut rows: Vec<Vec<String>> = Vec::new();
    let mut row: Vec<String> = Vec::new();
    let mut field = String::new();
    let mut in_quotes = false;
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        if in_quotes {
            if c == '"' {
                if chars.peek() == Some(&'"') {
                    chars.next();
                    field.push('"');
                } else {
                    in_quotes = false;
                }
            } else {
                field.push(c);
            }
        } else if c == '"' && field.is_empty() {
            in_quotes = true;
        } else if c == delim {
            row.push(std::mem::take(&mut field));
        } else if c == '\n' || c == '\r' {
            if c == '\r' && chars.peek() == Some(&'\n') {
                chars.next();
            }
            row.push(std::mem::take(&mut field));
            rows.push(std::mem::take(&mut row));
        } else {
            field.push(c);
        }
    }
    if !field.is_empty() || !row.is_empty() {
        row.push(field);
        rows.push(row);
    }
    rows
}

fn xml_escape_text(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

fn csv_to_xlsx_bytes(text: &str, delim: char) -> Vec<u8> {
    let rows = parse_csv_rows(text, delim);
    let mut sheet = String::from(
        "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>\n<worksheet xmlns=\"http://schemas.openxmlformats.org/spreadsheetml/2006/main\"><sheetData>",
    );
    for (ri, row) in rows.iter().enumerate() {
        sheet.push_str(&format!("<row r=\"{}\">", ri + 1));
        for (ci, value) in row.iter().enumerate() {
            let mut col = String::new();
            let mut n = ci + 1;
            while n > 0 {
                let rem = (n - 1) % 26;
                col.insert(0, (b'A' + rem as u8) as char);
                n = (n - 1) / 26;
            }
            sheet.push_str(&format!(
                "<c r=\"{}{}\" t=\"inlineStr\"><is><t>{}</t></is></c>",
                col,
                ri + 1,
                xml_escape_text(value)
            ));
        }
        sheet.push_str("</row>");
    }
    sheet.push_str("</sheetData></worksheet>");
    let content_types = "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>\n<Types xmlns=\"http://schemas.openxmlformats.org/package/2006/content-types\"><Default Extension=\"rels\" ContentType=\"application/vnd.openxmlformats-package.relationships+xml\"/><Default Extension=\"xml\" ContentType=\"application/xml\"/><Override PartName=\"/xl/workbook.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml\"/><Override PartName=\"/xl/worksheets/sheet1.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml\"/></Types>";
    let root_rels = "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>\n<Relationships xmlns=\"http://schemas.openxmlformats.org/package/2006/relationships\"><Relationship Id=\"rId1\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument\" Target=\"xl/workbook.xml\"/></Relationships>";
    let workbook = "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>\n<workbook xmlns=\"http://schemas.openxmlformats.org/spreadsheetml/2006/main\" xmlns:r=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships\"><sheets><sheet name=\"Sheet1\" sheetId=\"1\" r:id=\"rId1\"/></sheets></workbook>";
    let workbook_rels = "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>\n<Relationships xmlns=\"http://schemas.openxmlformats.org/package/2006/relationships\"><Relationship Id=\"rId1\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet\" Target=\"worksheets/sheet1.xml\"/></Relationships>";
    zip_write_stored(&[
        ("[Content_Types].xml".to_string(), content_types.as_bytes().to_vec()),
        ("_rels/.rels".to_string(), root_rels.as_bytes().to_vec()),
        ("xl/workbook.xml".to_string(), workbook.as_bytes().to_vec()),
        (
            "xl/_rels/workbook.xml.rels".to_string(),
            workbook_rels.as_bytes().to_vec(),
        ),
        (
            "xl/worksheets/sheet1.xml".to_string(),
            sheet.as_bytes().to_vec(),
        ),
    ])
}

fn pdf_build_image_pdf(images: &[(Vec<u8>, i64, i64)]) -> Vec<u8> {
    // images: (jpeg bytes, width px, height px). Page size in points = px * 0.75 (TS).
    let mut objects: Vec<(u32, Vec<u8>)> = Vec::new();
    let mut next: u32 = 3;
    let mut page_nums: Vec<u32> = Vec::new();
    let mut page_bodies: Vec<(u32, Vec<u8>)> = Vec::new();
    for (idx, (jpeg, w, h)) in images.iter().enumerate() {
        let page_num = next;
        let content_num = next + 1;
        let xobj_num = next + 2;
        next += 3;
        let pw = pdf_fmt_num(*w as f64 * 0.75);
        let ph = pdf_fmt_num(*h as f64 * 0.75);
        let content = format!("q {} 0 0 {} 0 0 cm /Im{} Do Q", pw, ph, idx);
        let mut page_body = format!(
            "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 {} {}] /Resources << /XObject << /Im{} {} 0 R >> >> /Contents {} 0 R >>",
            pw, ph, idx, xobj_num, content_num
        )
        .into_bytes();
        let _ = &mut page_body;
        page_bodies.push((page_num, page_body));
        page_bodies.push((
            content_num,
            format!(
                "<< /Length {} >>\nstream\n{}\nendstream",
                content.len(),
                content
            )
            .into_bytes(),
        ));
        let mut xobj: Vec<u8> = Vec::new();
        xobj.extend_from_slice(
            format!(
                "<< /Type /XObject /Subtype /Image /Width {} /Height {} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length {} >>\nstream\n",
                w,
                h,
                jpeg.len()
            )
            .as_bytes(),
        );
        xobj.extend_from_slice(jpeg);
        xobj.extend_from_slice(b"\nendstream");
        page_bodies.push((xobj_num, xobj));
        page_nums.push(page_num);
    }
    objects.push((
        1,
        b"<< /Type /Catalog /Pages 2 0 R >>".to_vec(),
    ));
    let kids: Vec<String> = page_nums.iter().map(|n| format!("{} 0 R", n)).collect();
    objects.push((
        2,
        format!(
            "<< /Type /Pages /Kids [{}] /Count {} >>",
            kids.join(" "),
            page_nums.len()
        )
        .into_bytes(),
    ));
    objects.extend(page_bodies);
    objects.sort_by_key(|(n, _)| *n);
    let mut out: Vec<u8> = Vec::new();
    out.extend_from_slice(b"%PDF-1.4\n");
    let mut offsets: std::collections::HashMap<u32, usize> = std::collections::HashMap::new();
    for (num, body) in &objects {
        offsets.insert(*num, out.len());
        out.extend_from_slice(format!("{} 0 obj\n", num).as_bytes());
        out.extend_from_slice(body);
        if !body.ends_with(b"\n") {
            out.push(b'\n');
        }
        out.extend_from_slice(b"endobj\n");
    }
    let max_num = objects.iter().map(|(n, _)| *n).max().unwrap_or(0);
    let xref_start = out.len();
    let mut xref = String::new();
    xref.push_str(&format!("xref\n0 {}\n", max_num + 1));
    xref.push_str("0000000000 65535 f \n");
    for n in 1..=max_num {
        match offsets.get(&n) {
            Some(off) => xref.push_str(&format!("{:010} 00000 n \n", off)),
            None => xref.push_str("0000000000 65535 f \n"),
        }
    }
    out.extend_from_slice(xref.as_bytes());
    out.extend_from_slice(
        format!(
            "trailer\n<< /Size {} /Root 1 0 R >>\nstartxref\n{}\n%%EOF\n",
            max_num + 1,
            xref_start
        )
        .as_bytes(),
    );
    out
}

fn media_convert_inner(req: &TurnRequest, args: &Value) -> MediaResult<Value> {
    let workspace = pdf_root_dir(&req.workspace)?;
    const IMAGE_INPUTS: &[&str] = &[
        ".png", ".jpg", ".jpeg", ".webp", ".avif", ".tif", ".tiff", ".bmp", ".gif",
    ];
    const IMAGE_OUTPUTS: &[&str] = &[
        ".png", ".jpg", ".jpeg", ".webp", ".avif", ".tif", ".tiff", ".gif",
    ];
    const OFFICE: &[&str] = &[".docx", ".xlsx", ".pptx"];
    let raws: Vec<Value> = match args.get("inputPaths") {
        Some(Value::Array(items)) => items.clone(),
        _ => vec![args.get("inputPath").cloned().unwrap_or(Value::Null)],
    };
    if raws.is_empty() || raws.len() > 50 {
        return Err(media_fail(
            "invalid_argument",
            "Specify 1-50 inputs".to_string(),
        ));
    }
    let mut sources: Vec<(String, String)> = Vec::new();
    for raw in &raws {
        let raw_s = media_get_string(
            &serde_json::json!({"inputPath": raw}),
            "inputPath",
        )?;
        let source = media_scoped_path(&workspace, &raw_s, true)?;
        let ext = media_inspect_format(&source, 100 * 1024 * 1024)?;
        sources.push((source, ext));
    }
    let output = media_scoped_path(&workspace, &media_get_string(args, "outputPath")?, false)?;
    let target = {
        let base = path_last_segment(&output);
        match base.rfind('.') {
            Some(i) => base[i..].to_lowercase(),
            None => String::new(),
        }
    };
    let all_images = sources.iter().all(|(_, e)| IMAGE_INPUTS.contains(&e.as_str()));
    if all_images {
        let mut total_pixels: i64 = 0;
        let mut probes: Vec<MediaProbe> = Vec::new();
        for (source, ext) in &sources {
            let probe = media_probe(source, ext);
            let pixels = probe.width.unwrap_or(0) * probe.height.unwrap_or(0);
            if pixels < 1 || pixels > 40_000_000 {
                return Err(media_fail(
                    "limit_exceeded",
                    "Source image exceeds 40 megapixels".to_string(),
                ));
            }
            total_pixels += pixels;
            if total_pixels > 100_000_000 {
                return Err(media_fail(
                    "limit_exceeded",
                    "Combined source images exceed the 100-megapixel batch budget"
                        .to_string(),
                ));
            }
            if probe.pages > 1 && OFFICE.contains(&target.as_str()) {
                return Err(media_fail(
                    "unsupported_multiframe",
                    "Animated or multi-page raster sources cannot be embedded into Office documents"
                        .to_string(),
                ));
            }
            if probe.pages > 1 && args.get("frame").is_none() {
                return Err(media_fail(
                    "multi_frame_requires_selection",
                    "Animated raster sources require an explicit frame selection".to_string(),
                ));
            }
            probes.push(probe);
        }
        if target == ".pdf" {
            let stage = media_stage_path(&output);
            let dir = Path::new(&stage)
                .parent()
                .map(|p| p.to_string_lossy().replace('\\', "/"))
                .unwrap_or_else(|| workspace.clone());
            let mut images: Vec<(Vec<u8>, i64, i64)> = Vec::new();
            let mut temp_files: Vec<String> = Vec::new();
            let frame = match args.get("frame") {
                Some(_) => media_number_option(args.get("frame"), 0.0, 0.0, 100.0, "frame")? as i64,
                None => 0,
            };
            for (idx, (source, ext)) in sources.iter().enumerate() {
                let tmp = format!("{dir}/.sa-media-img-{}{}.jpg", rand_hex(8), idx);
                let mut cmd_args: Vec<String> = vec![
                    "-y".to_string(),
                    "-i".to_string(),
                    source.clone(),
                ];
                if probes[idx].pages > 1 || frame > 0 {
                    cmd_args.push("-vf".to_string());
                    cmd_args.push(format!("select='eq(n\\,{})',format=yuvj420p", frame));
                    cmd_args.push("-vsync".to_string());
                    cmd_args.push("vfr".to_string());
                } else {
                    cmd_args.push("-vf".to_string());
                    cmd_args.push("format=yuvj420p".to_string());
                }
                cmd_args.push("-q:v".to_string());
                cmd_args.push("3".to_string());
                cmd_args.push(tmp.clone());
                media_run_ffmpeg(&cmd_args, &req.workspace)?;
                let jpeg = std::fs::read(&tmp)
                    .map_err(|e| media_fail("backend_error", e.to_string()))?;
                let dims = media_probe(&tmp, ".jpg");
                images.push((
                    jpeg,
                    dims.width.unwrap_or(probes[idx].width.unwrap_or(0)),
                    dims.height.unwrap_or(probes[idx].height.unwrap_or(0)),
                ));
                temp_files.push(tmp);
                let _ = ext;
            }
            let pdf_bytes = pdf_build_image_pdf(&images);
            std::fs::write(&stage, &pdf_bytes)
                .map_err(|e| media_fail("backend_error", e.to_string()))?;
            let attested = media_publish_stage(&stage, &output)?;
            let _ = std::fs::remove_file(&stage);
            for t in &temp_files {
                let _ = std::fs::remove_file(t);
            }
            let _ = stage;
            return Ok(serde_json::json!({
                "status": "ok",
                "backend": "ffmpeg + slice-pdf",
                "outputs": [attested],
                "warnings": [],
            }));
        }
        if OFFICE.contains(&target.as_str()) {
            let stage = media_stage_path(&output);
            let task = serde_json::json!({
                "kind": "image_document",
                "sources": sources.iter().map(|(s, _)| s.clone()).collect::<Vec<_>>(),
                "output": stage,
                "targetExt": target,
            });
            let (paths, backend, warnings) = media_python_backend(task)?;
            let (outputs, _b, _w) = media_publish_python_outputs(&paths, &stage, &output)?;
            return Ok(serde_json::json!({
                "status": "ok",
                "backend": backend,
                "outputs": outputs,
                "warnings": warnings,
            }));
        }
        if IMAGE_OUTPUTS.contains(&target.as_str()) && sources.len() == 1 {
            let mut nested = args.clone();
            if let Value::Object(map) = &mut nested {
                map.insert(
                    "operation".to_string(),
                    Value::String("convert".to_string()),
                );
                map.insert(
                    "inputPath".to_string(),
                    raws[0].clone(),
                );
            }
            return media_transform_inner(req, &nested);
        }
    }
    if sources.len() != 1 {
        return Err(media_fail(
            "unsupported_conversion",
            "Multiple inputs are supported only for image-to-PDF/Office".to_string(),
        ));
    }
    let (first_source, first_ext) = sources[0].clone();
    if first_ext == ".pdf" && IMAGE_OUTPUTS.contains(&target.as_str()) {
        if ![".png", ".jpg", ".jpeg", ".webp"].contains(&target.as_str()) {
            return Err(media_fail(
                "unsupported_conversion",
                "PDF can render to PNG, JPEG, or WebP".to_string(),
            ));
        }
        let stage = media_stage_path(&output);
        let task = serde_json::json!({
            "kind": "render_pdf",
            "source": first_source,
            "output": stage,
            "page": args.get("page").cloned().unwrap_or(Value::Null),
            "allPages": args.get("allPages").cloned().unwrap_or(Value::Null),
            "dpi": args.get("dpi").cloned().unwrap_or(Value::Null),
        });
        let (paths, backend, warnings) = media_python_backend(task)?;
        let (outputs, _b, _w) = media_publish_python_outputs(&paths, &stage, &output)?;
        return Ok(serde_json::json!({
            "status": "ok",
            "backend": backend,
            "outputs": outputs,
            "warnings": warnings,
        }));
    }
    if first_ext == ".pdf" && OFFICE.contains(&target.as_str()) {
        let stage = media_stage_path(&output);
        let task = serde_json::json!({
            "kind": "pdf_editable",
            "source": first_source,
            "output": stage,
            "targetExt": target,
        });
        let (paths, backend, warnings) = media_python_backend(task)?;
        let (outputs, _b, _w) = media_publish_python_outputs(&paths, &stage, &output)?;
        return Ok(serde_json::json!({
            "status": "ok",
            "backend": backend,
            "outputs": outputs,
            "warnings": warnings,
        }));
    }
    if OFFICE.contains(&first_ext.as_str()) && target == ".pdf" {
        let stage = media_stage_path(&output);
        let task = serde_json::json!({
            "kind": "office_pdf",
            "source": first_source,
            "output": stage,
        });
        let (paths, backend, warnings) = media_python_backend(task)?;
        let (outputs, _b, _w) = media_publish_python_outputs(&paths, &stage, &output)?;
        return Ok(serde_json::json!({
            "status": "ok",
            "backend": backend,
            "outputs": outputs,
            "warnings": warnings,
        }));
    }
    if OFFICE.contains(&first_ext.as_str())
        && [".png", ".jpg", ".jpeg", ".webp"].contains(&target.as_str())
    {
        let stage = media_stage_path(&output);
        let task = serde_json::json!({
            "kind": "office_image",
            "source": first_source,
            "output": stage,
            "page": args.get("page").cloned().unwrap_or(Value::Null),
            "allPages": args.get("allPages").cloned().unwrap_or(Value::Null),
            "dpi": args.get("dpi").cloned().unwrap_or(Value::Null),
        });
        let (paths, backend, warnings) = media_python_backend(task)?;
        let (outputs, _b, _w) = media_publish_python_outputs(&paths, &stage, &output)?;
        return Ok(serde_json::json!({
            "status": "ok",
            "backend": backend,
            "outputs": outputs,
            "warnings": warnings,
        }));
    }
    if (first_ext == ".csv" || first_ext == ".tsv") && target == ".xlsx" {
        let text = std::fs::read_to_string(&first_source)
            .map_err(|e| media_fail("backend_error", e.to_string()))?;
        let delim = if first_ext == ".tsv" { '\t' } else { ',' };
        let bytes = csv_to_xlsx_bytes(&text, delim);
        let stage = media_stage_path(&output);
        std::fs::write(&stage, &bytes)
            .map_err(|e| media_fail("backend_error", e.to_string()))?;
        let attested = media_publish_stage(&stage, &output)?;
        let _ = std::fs::remove_file(&stage);
        return Ok(serde_json::json!({
            "status": "ok",
            "backend": "slice-xlsx",
            "outputs": [attested],
            "warnings": [],
        }));
    }
    if first_ext == ".xlsx" && (target == ".csv" || target == ".tsv") {
        let bytes = std::fs::read(&first_source)
            .map_err(|e| media_fail("backend_error", e.to_string()))?;
        let sheets = xlsx_to_sheets(&bytes).map_err(|e| {
            media_fail("backend_error", format!("Workbook parse failed: {e}"))
        })?;
        if sheets.is_empty() {
            return Err(media_fail(
                "input_invalid",
                "Workbook is empty".to_string(),
            ));
        }
        let delim = if target == ".tsv" { '\t' } else { ',' };
        let sheet_xml = {
            // Re-derive rows joined with the target delimiter.
            let entries = zip_read_entries(&bytes)
                .map_err(|e| media_fail("backend_error", e))?;
            let shared = xlsx_shared_strings(&entries);
            // First sheet target resolution mirrors xlsx_to_sheets order:
            // reuse its CSV by re-joining fields is lossy for quoted commas,
            // so reparse the first sheet XML directly.
            let workbook_xml = zip_entry(&entries, "xl/workbook.xml")
                .map(|b| String::from_utf8_lossy(b).into_owned())
                .unwrap_or_default();
            let _ = workbook_xml;
            let first_name = sheets[0].0.clone();
            let _ = first_name;
            // Find first sheet xml via rels (same walk as xlsx_to_sheets).
            let sheets2 = xlsx_to_sheets(&bytes).unwrap_or_default();
            let _ = sheets2;
            // Direct: pick worksheets/sheet1.xml if present else first sheet csv with delim swap.
            match zip_entry(&entries, "xl/worksheets/sheet1.xml") {
                Some(xml_bytes) => {
                    let xml = String::from_utf8_lossy(xml_bytes).into_owned();
                    let rows = xlsx_sheet_rows(&xml, &shared);
                    rows.iter()
                        .map(|fields| {
                            fields
                                .iter()
                                .map(|f| csv_escape(f))
                                .collect::<Vec<_>>()
                                .join(&delim.to_string())
                        })
                        .collect::<Vec<_>>()
                        .join("\n")
                }
                None => sheets[0].1.clone(),
            }
        };
        let stage = media_stage_path(&output);
        std::fs::write(&stage, sheet_xml.as_bytes())
            .map_err(|e| media_fail("backend_error", e.to_string()))?;
        let attested = media_publish_stage(&stage, &output)?;
        let _ = std::fs::remove_file(&stage);
        return Ok(serde_json::json!({
            "status": "ok",
            "backend": "slice-xlsx",
            "outputs": [attested],
            "warnings": ["Only the first worksheet was exported."],
        }));
    }
    Err(media_fail(
        "unsupported_conversion",
        format!(
            "No safe verified conversion route for {} -> {}",
            first_ext, target
        ),
    ))
}

fn execute_media_transform(
    req: &TurnRequest,
    tc: &ToolCallAccum,
    args: &Value,
    description: &str,
) -> (String, bool) {
    let output_raw = team_arg_string(args, "outputPath");
    if !output_raw.trim().is_empty() {
        let resolved_out = resolve_against_workspace(&req.workspace, &output_raw);
        if file_policy(req, std::slice::from_ref(&resolved_out), true) == Policy::Prompt
            && !ask_permission(req, tc, args, description, false)
        {
            return ("Permission denied by user".to_string(), true);
        }
    }
    match media_transform_inner(req, args) {
        Ok(v) => (
            serde_json::to_string(&v).unwrap_or_else(|_| "{}".to_string()),
            false,
        ),
        Err(e) => (
            serde_json::to_string(&media_error_value(&e))
                .unwrap_or_else(|_| "{}".to_string()),
            false,
        ),
    }
}

fn execute_media_convert(
    req: &TurnRequest,
    tc: &ToolCallAccum,
    args: &Value,
    description: &str,
) -> (String, bool) {
    let output_raw = team_arg_string(args, "outputPath");
    if !output_raw.trim().is_empty() {
        let resolved_out = resolve_against_workspace(&req.workspace, &output_raw);
        if file_policy(req, std::slice::from_ref(&resolved_out), true) == Policy::Prompt
            && !ask_permission(req, tc, args, description, false)
        {
            return ("Permission denied by user".to_string(), true);
        }
    }
    match media_convert_inner(req, args) {
        Ok(v) => (
            serde_json::to_string(&v).unwrap_or_else(|_| "{}".to_string()),
            false,
        ),
        Err(e) => (
            serde_json::to_string(&media_error_value(&e))
                .unwrap_or_else(|_| "{}".to_string()),
            false,
        ),
    }
}

fn execute_media_batch(
    req: &TurnRequest,
    tc: &ToolCallAccum,
    args: &Value,
    description: &str,
) -> (String, bool) {
    if !session_granted(&req.session_id) && yolo_mode() == "off" {
        if !ask_permission(req, tc, args, description, false) {
            return ("Permission denied by user".to_string(), true);
        }
    }
    let jobs_arg = match args.get("jobs") {
        Some(Value::Array(items)) if !items.is_empty() && items.len() <= 20 => items.clone(),
        _ => {
            let e = media_fail(
                "invalid_argument",
                "Batch requires 1-20 jobs".to_string(),
            );
            return (
                serde_json::to_string(&media_error_value(&e))
                    .unwrap_or_else(|_| "{}".to_string()),
                false,
            );
        }
    };
    let total = jobs_arg.len();
    let mut jobs: Vec<Value> = Vec::new();
    for job in &jobs_arg {
        if !job.is_object() {
            jobs.push(serde_json::json!({"status": "failed", "code": "invalid_job"}));
        } else {
            let mode = job.get("mode").and_then(|v| v.as_str()).unwrap_or("");
            if mode != "convert" && mode != "transform" {
                let e = media_fail(
                    "invalid_job",
                    "Batch mode must be transform or convert".to_string(),
                );
                jobs.push(media_error_value(&e));
            } else {
                let result = if mode == "convert" {
                    media_convert_inner(req, job)
                } else {
                    media_transform_inner(req, job)
                };
                match result {
                    Ok(v) => jobs.push(v),
                    Err(e) => jobs.push(media_error_value(&e)),
                }
            }
        }
        if args.get("stopOnError").and_then(|v| v.as_bool()).unwrap_or(false)
            && jobs
                .last()
                .and_then(|j| j.get("status"))
                .and_then(|s| s.as_str())
                == Some("failed")
        {
            break;
        }
    }
    let succeeded = jobs
        .iter()
        .filter(|j| j.get("status").and_then(|s| s.as_str()) == Some("ok"))
        .count();
    let completed = jobs.len();
    let value = serde_json::json!({
        "status": if completed == total && succeeded == total { "ok" } else { "failed" },
        "completed": completed,
        "total": total,
        "succeeded": succeeded,
        "failed": completed - succeeded,
        "stoppedEarly": completed < total,
        "jobs": jobs,
    });
    (
        serde_json::to_string(&value).unwrap_or_else(|_| "{}".to_string()),
        false,
    )
}

fn execute_tool(req: &TurnRequest, tc: &ToolCallAccum, args: &Value, description: &str) -> (String, bool) {
    let get_str = |key: &str| {
        args.get(key)
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string()
    };
    if let Some(sub) = &req.subagent {
        if !sub.allowed_tools.iter().any(|t| t == &tc.name) {
            return (
                format!(
                    "Error: Tool '{}' is not available to subagent role '{}'",
                    tc.name, sub.role
                ),
                true,
            );
        }
    }
    match tc.name.as_str() {
        "run_command" => {
            let mut command = get_str("command");
            if command.trim().is_empty() {
                command = get_str("cmd");
            }
            if command.trim().is_empty() {
                return ("Error: run_command requires a non-empty command".to_string(), true);
            }
            if shell_policy(req, &command) == Policy::Prompt
                && !ask_permission(req, tc, args, description, command_refs_protected(&command))
            {
                return ("Permission denied by user".to_string(), true);
            }
            run_shell_command(&req.workspace, &command)
        }
        "read_file" => {
            let paths = collect_read_paths(args);
            if paths.is_empty() {
                return ("Error: read_file requires filePaths".to_string(), true);
            }
            let resolved_paths: Vec<String> = paths
                .iter()
                .map(|p| resolve_against_workspace(&req.workspace, p))
                .collect();
            if !sub_scope_allows(req, &resolved_paths) {
                return scope_denied();
            }
            if file_policy(req, &resolved_paths, false) == Policy::Prompt
                && !ask_permission(
                    req,
                    tc,
                    args,
                    description,
                    resolved_paths.iter().any(|p| is_protected_config_path(p)),
                )
            {
                return ("Permission denied by user".to_string(), true);
            }
            let mut sections: Vec<String> = Vec::new();
            let mut any_error = false;
            for (display, resolved) in paths.iter().zip(resolved_paths.iter()) {
                match std::fs::read(resolved) {
                    Ok(bytes) => {
                        let text = String::from_utf8_lossy(&bytes).into_owned();
                        if paths.len() == 1 {
                            sections.push(text.chars().take(256_000).collect());
                        } else {
                            sections.push(format!(
                                "--- {display} ---\n{}",
                                text.chars().take(256_000).collect::<String>()
                            ));
                        }
                    }
                    Err(e) => {
                        any_error = true;
                        sections.push(format!("Error reading {display}: {e}"));
                    }
                }
            }
            (sections.join("\n\n"), any_error)
        }
        "write_file" => {
            let items = collect_writes(args);
            if items.is_empty() {
                return ("Error: write_file requires files".to_string(), true);
            }
            let resolved_paths: Vec<String> = items
                .iter()
                .map(|(p, _)| resolve_against_workspace(&req.workspace, p))
                .collect();
            if !sub_scope_allows(req, &resolved_paths) {
                return scope_denied();
            }
            if file_policy(req, &resolved_paths, true) == Policy::Prompt
                && !ask_permission(
                    req,
                    tc,
                    args,
                    description,
                    resolved_paths.iter().any(|p| is_protected_config_path(p)),
                )
            {
                return ("Permission denied by user".to_string(), true);
            }
            let mut lines: Vec<String> = Vec::new();
            let mut any_error = false;
            for ((path, content), resolved) in items.iter().zip(resolved_paths.iter()) {
                if let Err(msg) = acquire_write_lock(req, path) {
                    any_error = true;
                    lines.push(msg);
                    continue;
                }
                if let Some(parent) = Path::new(resolved).parent() {
                    let _ = std::fs::create_dir_all(parent);
                }
                match std::fs::write(resolved, content) {
                    Ok(()) => lines.push(format!("Wrote {path} ({} bytes)", content.len())),
                    Err(e) => {
                        any_error = true;
                        lines.push(format!("Error writing {path}: {e}"));
                    }
                }
                release_write_lock(req, path);
            }
            (lines.join("\n"), any_error)
        }
        "ripgrep_search" => {
            let mut pattern = get_str("pattern");
            if pattern.is_empty() {
                pattern = get_str("query");
            }
            if pattern.is_empty() {
                return ("Error: ripgrep_search requires a pattern".to_string(), true);
            }
            let root_arg = get_str("path");
            let resolved_root = if root_arg.is_empty() {
                resolve_path(&req.workspace)
            } else {
                resolve_against_workspace(&req.workspace, &root_arg)
            };
            if !sub_scope_allows(req, std::slice::from_ref(&resolved_root)) {
                return scope_denied();
            }
            if file_policy(req, std::slice::from_ref(&resolved_root), false) == Policy::Prompt
                && !ask_permission(
                    req,
                    tc,
                    args,
                    description,
                    is_protected_config_path(&resolved_root),
                )
            {
                return ("Permission denied by user".to_string(), true);
            }
            (search_workspace(&resolved_root, &pattern), false)
        }
        "list_directory" => {
            let path_arg = get_str("path");
            let resolved = if path_arg.is_empty() {
                resolve_path(&req.workspace)
            } else {
                resolve_against_workspace(&req.workspace, &path_arg)
            };
            if !sub_scope_allows(req, std::slice::from_ref(&resolved)) {
                return scope_denied();
            }
            if file_policy(req, std::slice::from_ref(&resolved), false) == Policy::Prompt
                && !ask_permission(
                    req,
                    tc,
                    args,
                    description,
                    is_protected_config_path(&resolved),
                )
            {
                return ("Permission denied by user".to_string(), true);
            }
            match std::fs::read_dir(&resolved) {
                Ok(entries) => {
                    let mut names: Vec<String> = entries
                        .filter_map(|e| e.ok())
                        .map(|e| {
                            let name = e.file_name().to_string_lossy().into_owned();
                            if e.file_type().map(|t| t.is_dir()).unwrap_or(false) {
                                format!("{name}/")
                            } else {
                                name
                            }
                        })
                        .collect();
                    names.sort();
                    names.truncate(500);
                    (names.join("\n"), false)
                }
                Err(e) => (format!("Error listing directory: {e}"), true),
            }
        }
        "git_action" => execute_git_action(req, tc, args, description),
        "replace_file_content" => {
            let mut edits: Vec<TextEdit> = Vec::new();
            if let Some(items) = args.get("edits").and_then(|v| v.as_array()) {
                for item in items {
                    edits.push(edit_item_from_value(item, ""));
                }
            }
            if edits.is_empty() {
                // Singular rescue, mirroring the TS tool's own wrapper.
                let single = edit_item_from_value(
                    args,
                    &args
                        .get("path")
                        .or_else(|| args.get("file"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string(),
                );
                if !single.file_path.is_empty() && !single.target.is_empty() {
                    // targetContent may arrive under oldString/target aliases.
                    let mut rescued = single;
                    if rescued.target.is_empty() {
                        rescued.target = get_str("oldString");
                    }
                    if rescued.target.is_empty() {
                        rescued.target = get_str("target");
                    }
                    edits.push(rescued);
                }
            }
            if edits.is_empty() {
                return (
                    "Error: replace_file_content requires edits:[...] with filePath, targetContent, and replacementContent."
                        .to_string(),
                    true,
                );
            }
            if edits.len() > 100 {
                return (
                    "Error: replace_file_content accepts at most 100 edits per batch.".to_string(),
                    true,
                );
            }
            let mut groups: Vec<(String, Vec<TextEdit>)> = Vec::new();
            for edit in edits {
                if let Some(existing) = groups.iter_mut().find(|(p, _)| *p == edit.file_path) {
                    existing.1.push(edit);
                } else {
                    groups.push((edit.file_path.clone(), vec![edit]));
                }
            }
            apply_edits_grouped(req, tc, args, description, groups)
        }
        "multi_replace_file_content" => {
            let mut groups: Vec<(String, Vec<TextEdit>)> = Vec::new();
            if let Some(items) = args.get("files").and_then(|v| v.as_array()) {
                for item in items {
                    let fp = item
                        .get("filePath")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string();
                    let mut chunks: Vec<TextEdit> = Vec::new();
                    if let Some(chunk_items) = item.get("chunks").and_then(|v| v.as_array()) {
                        for chunk in chunk_items {
                            chunks.push(edit_item_from_value(chunk, &fp));
                        }
                    }
                    groups.push((fp, chunks));
                }
            }
            if groups.is_empty() {
                let fp = get_str("filePath");
                if !fp.is_empty() {
                    if let Some(chunk_items) = args.get("chunks").and_then(|v| v.as_array()) {
                        let chunks: Vec<TextEdit> = chunk_items
                            .iter()
                            .map(|c| edit_item_from_value(c, &fp))
                            .collect();
                        groups.push((fp, chunks));
                    }
                }
            }
            if groups.is_empty() || groups.iter().any(|(p, c)| p.is_empty() || c.is_empty()) {
                return (
                    "Error: multi_replace_file_content requires files:[...] with filePath and chunks."
                        .to_string(),
                    true,
                );
            }
            if groups.len() > 50 {
                return (
                    "Error: multi_replace_file_content accepts at most 50 files per batch."
                        .to_string(),
                    true,
                );
            }
            apply_edits_grouped(req, tc, args, description, groups)
        }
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
        "glob" => {
            let pattern = get_str("pattern");
            if pattern.is_empty() {
                return ("Error: glob requires a pattern".to_string(), true);
            }
            let root_arg = get_str("path");
            let resolved_root = if root_arg.is_empty() {
                resolve_path(&req.workspace)
            } else {
                resolve_against_workspace(&req.workspace, &root_arg)
            };
            if !sub_scope_allows(req, std::slice::from_ref(&resolved_root)) {
                return scope_denied();
            }
            if file_policy(req, std::slice::from_ref(&resolved_root), false) == Policy::Prompt
                && !ask_permission(
                    req,
                    tc,
                    args,
                    description,
                    is_protected_config_path(&resolved_root),
                )
            {
                return ("Permission denied by user".to_string(), true);
            }
            (glob_workspace(&resolved_root, &pattern), false)
        }
        "define_subagent" => execute_define_subagent(args),
        "invoke_subagent" => execute_invoke_subagent(req, args),
        "manage_subagents" => execute_manage_subagents(req, args),
        "send_message" => execute_send_message(req, args),
        "inspect_session" => execute_inspect_session(args),
        "list_mcp_tools" => execute_list_mcp_tools(args),
        "call_mcp_tool" => execute_call_mcp_tool(req, tc, args, description),
        "search_history" => execute_search_history(req, args),
        "fetch_url" => execute_fetch_url(args),
        "run_background_process" => execute_run_background(req, tc, args, description),
        "inspect_background_log" => execute_inspect_background_log(req, args),
        "kill_process" => execute_kill_process(req, args),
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
        "browser_runtime_status" => execute_browser_runtime_status(args),
        "control_chrome_cdp" => execute_control_chrome_cdp(req, tc, args, description),
        "read_document" => execute_read_document(req, tc, args, description),
        "office_cli" => execute_office_cli(req, tc, args, description),
        "pdf_inspect" => execute_pdf_inspect(req, args),
        "pdf_extract" => execute_pdf_extract(req, args),
        "pdf_verify" => execute_pdf_verify(req, args),
        "pdf_edit" => execute_pdf_edit(req, tc, args, description),
        "pdf_split" => execute_pdf_split(req, tc, args, description),
        "media_inspect" => execute_media_inspect(req, args),
        "media_capabilities" => execute_media_capabilities(),
        "media_plan" => execute_media_plan(req, args),
        "media_transform" => execute_media_transform(req, tc, args, description),
        "media_convert" => execute_media_convert(req, tc, args, description),
        "media_batch" => execute_media_batch(req, tc, args, description),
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

struct ChunkedReaderG<R: Read> {
    inner: BufReader<R>,
    remaining: usize,
    need_crlf: bool,
    done: bool,
}

impl<R: Read> ChunkedReaderG<R> {
    fn new(inner: R) -> Self {
        ChunkedReaderG {
            inner: BufReader::with_capacity(8192, inner),
            remaining: 0,
            need_crlf: false,
            done: false,
        }
    }

    fn read_line(&mut self) -> io::Result<Vec<u8>> {
        let mut line = Vec::new();
        let n = self.inner.read_until(b'\n', &mut line)?;
        if n == 0 && line.is_empty() {
            return Err(io::Error::new(io::ErrorKind::UnexpectedEof, "eof in chunk"));
        }
        Ok(line)
    }

    fn read_chunk_size(&mut self) -> io::Result<usize> {
        let line = self.read_line()?;
        let text = String::from_utf8_lossy(&line);
        let size_text = text.trim().split(';').next().unwrap_or("").trim();
        let size = usize::from_str_radix(size_text, 16)
            .map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "bad chunk size"))?;
        if size == 0 {
            loop {
                let trailer = self.read_line()?;
                if trailer == b"\r\n" || trailer == b"\n" || trailer.is_empty() {
                    break;
                }
            }
        }
        Ok(size)
    }
}

impl<R: Read> Read for ChunkedReaderG<R> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        if self.done {
            return Ok(0);
        }
        if self.remaining == 0 {
            if self.need_crlf {
                let _ = self.read_line();
                self.need_crlf = false;
            }
            self.remaining = self.read_chunk_size()?;
            if self.remaining == 0 {
                self.done = true;
                return Ok(0);
            }
        }
        let to_read = buf.len().min(self.remaining);
        let n = self.inner.read(&mut buf[..to_read])?;
        self.remaining -= n;
        if self.remaining == 0 {
            self.need_crlf = true;
        }
        Ok(n)
    }
}

enum ProviderIo {
    Plain(TcpStream),
    Tls(rustls::StreamOwned<rustls::ClientConnection, TcpStream>),
}

impl Read for ProviderIo {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        match self {
            ProviderIo::Plain(s) => s.read(buf),
            ProviderIo::Tls(s) => s.read(buf),
        }
    }
}

impl Write for ProviderIo {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        match self {
            ProviderIo::Plain(s) => s.write(buf),
            ProviderIo::Tls(s) => s.write(buf),
        }
    }

    fn flush(&mut self) -> io::Result<()> {
        match self {
            ProviderIo::Plain(s) => s.flush(),
            ProviderIo::Tls(s) => s.flush(),
        }
    }
}

fn parse_provider_url(url: &str) -> Result<(bool, String, u16, String), String> {
    let (https, rest) = if let Some(r) = url.strip_prefix("https://") {
        (true, r)
    } else if let Some(r) = url.strip_prefix("http://") {
        (false, r)
    } else {
        return Err(format!("Unsupported provider URL scheme: {url}"));
    };
    let (authority, path) = match rest.find('/') {
        Some(idx) => (&rest[..idx], &rest[idx..]),
        None => (rest, ""),
    };
    let default_port = if https { 443 } else { 80 };
    let (host, port) = if let Some(stripped) = authority.strip_prefix('[') {
        match stripped.split_once(']') {
            Some((h, tail)) => {
                let p = tail
                    .strip_prefix(':')
                    .and_then(|s| s.parse::<u16>().ok())
                    .unwrap_or(default_port);
                (h.to_string(), p)
            }
            None => (authority.to_string(), default_port),
        }
    } else {
        match authority.rsplit_once(':') {
            Some((h, p)) if p.chars().all(|c| c.is_ascii_digit()) && !p.is_empty() => {
                (h.to_string(), p.parse::<u16>().unwrap_or(default_port))
            }
            _ => (authority.to_string(), default_port),
        }
    };
    Ok((https, host, port, path.to_string()))
}

#[allow(deprecated)]
#[derive(Default)]
struct ToolCallAccum {
    id: String,
    name: String,
    args_text: String,
}

struct RoundOutcome {
    text: String,
    tool_calls: Vec<ToolCallAccum>,
    usage: Option<(i64, i64, Option<i64>)>,
}

fn connect_provider_io(https: bool, host: &str, port: u16) -> Result<ProviderIo, String> {
    let tcp = TcpStream::connect((host, port))
        .map_err(|e| format!("Could not connect to {host}:{port}: {e}"))?;
    let _ = tcp.set_read_timeout(Some(std::time::Duration::from_secs(120)));
    let _ = tcp.set_write_timeout(Some(std::time::Duration::from_secs(15)));
    if https {
        let crypto_provider = Arc::new(rustls::crypto::ring::default_provider());
        let mut root_store = rustls::RootCertStore::empty();
        root_store.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
        let config = rustls::ClientConfig::builder_with_provider(crypto_provider)
            .with_safe_default_protocol_versions()
            .map_err(|e| e.to_string())?
            .with_root_certificates(root_store)
            .with_no_client_auth();
        let server_name = rustls::pki_types::ServerName::try_from(host.to_string())
            .map_err(|e| e.to_string())?;
        let conn = rustls::ClientConnection::new(Arc::new(config), server_name)
            .map_err(|e| e.to_string())?;
        Ok(ProviderIo::Tls(rustls::StreamOwned::new(conn, tcp)))
    } else {
        Ok(ProviderIo::Plain(tcp))
    }
}

fn parse_usage(value: &Value) -> Option<(i64, i64, Option<i64>)> {
    let usage = value.get("usage")?;
    let prompt = usage.get("prompt_tokens").and_then(|v| v.as_i64()).unwrap_or(0);
    let completion = usage.get("completion_tokens").and_then(|v| v.as_i64()).unwrap_or(0);
    let cached = usage
        .pointer("/prompt_tokens_details/cached_tokens")
        .and_then(|v| v.as_i64());
    Some((prompt, completion, cached))
}

fn provider_http(
    req: &TurnRequest,
    body: &str,
    stream: bool,
    on_event: &mut dyn FnMut(&str, &str),
) -> Result<RoundOutcome, String> {
    let (https, host, port, prefix) = parse_provider_url(&req.provider_base_url)?;
    let mut path = prefix.trim_end_matches('/').to_string();
    if !path.ends_with("/chat/completions") {
        path.push_str("/chat/completions");
    }
    if path.is_empty() {
        path = "/chat/completions".to_string();
    }
    let host_header = if (https && port == 443) || (!https && port == 80) {
        host.clone()
    } else {
        format!("{host}:{port}")
    };
    let mut io = connect_provider_io(https, &host, port)?;

    let mut head = format!("POST {path} HTTP/1.1\r\nHost: {host_header}\r\n");
    if !req.provider_api_key.is_empty() {
        let safe_key: String = req
            .provider_api_key
            .chars()
            .filter(|c| *c != '\r' && *c != '\n')
            .collect();
        head.push_str(&format!("Authorization: Bearer {safe_key}\r\n"));
    }
    head.push_str("Content-Type: application/json\r\nAccept: text/event-stream\r\nConnection: close\r\n");
    head.push_str(&format!("Content-Length: {}\r\n\r\n", body.len()));
    io.write_all(head.as_bytes()).map_err(|e| e.to_string())?;
    io.write_all(body.as_bytes()).map_err(|e| e.to_string())?;
    io.flush().map_err(|e| e.to_string())?;

    let mut reader = BufReader::with_capacity(8192, io);
    let mut status_line = String::new();
    let n = reader
        .read_line(&mut status_line)
        .map_err(|e| e.to_string())?;
    if n == 0 {
        return Err("Empty provider response".to_string());
    }
    let status: u32 = status_line
        .split_whitespace()
        .nth(1)
        .and_then(|s| s.parse().ok())
        .unwrap_or(0);
    let mut chunked = false;
    let mut content_length: Option<u64> = None;
    loop {
        let mut line = String::new();
        let n = reader.read_line(&mut line).map_err(|e| e.to_string())?;
        if n == 0 || line == "\r\n" || line == "\n" {
            break;
        }
        let trimmed = line.trim_end_matches(['\r', '\n']);
        if let Some((name, value)) = trimmed.split_once(':') {
            let name = name.trim().to_ascii_lowercase();
            let value = value.trim().to_string();
            if name == "transfer-encoding" && value.to_ascii_lowercase().contains("chunked") {
                chunked = true;
            }
            if name == "content-length" {
                content_length = value.parse().ok();
            }
        }
    }

    let mut body_reader: Box<dyn Read + Send> = if chunked {
        Box::new(ChunkedReaderG::new(reader))
    } else {
        Box::new(reader)
    };

    if status != 200 {
        let mut text = String::new();
        let _ = body_reader.by_ref().take(65536).read_to_string(&mut text);
        let snippet: String = text.chars().take(300).collect();
        return Err(format!("Provider HTTP {status}: {snippet}"));
    }
    if !stream {
        let mut full = String::new();
        let _ = body_reader.by_ref().take(1_000_000).read_to_string(&mut full);
        let value: Value = serde_json::from_str(&full)
            .map_err(|e| format!("Provider returned invalid JSON: {e}"))?;
        let text_out = value
            .pointer("/choices/0/message/content")
            .and_then(|c| c.as_str())
            .or_else(|| value.pointer("/choices/0/text").and_then(|c| c.as_str()))
            .unwrap_or("")
            .to_string();
        let mut calls: Vec<ToolCallAccum> = Vec::new();
        if let Some(items) = value
            .pointer("/choices/0/message/tool_calls")
            .and_then(|v| v.as_array())
        {
            for item in items {
                calls.push(ToolCallAccum {
                    id: item.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                    name: item
                        .pointer("/function/name")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string(),
                    args_text: item
                        .pointer("/function/arguments")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string(),
                });
            }
        }
        let usage = parse_usage(&value);
        return Ok(RoundOutcome {
            text: text_out,
            tool_calls: calls,
            usage,
        });
    }

    let _ = content_length;

    let mut tool_acc: Vec<ToolCallAccum> = Vec::new();
    let mut usage_captured: Option<(i64, i64, Option<i64>)> = None;
    let mut br = BufReader::with_capacity(8192, body_reader);
    let mut acc = String::new();
    loop {
        let mut line = String::new();
        let n = br.read_line(&mut line).map_err(|e| e.to_string())?;
        if n == 0 {
            break;
        }
        let trimmed = line.trim_end_matches(['\r', '\n']);
        let Some(rest) = trimmed.strip_prefix("data:") else {
            continue;
        };
        let payload = rest.strip_prefix(' ').unwrap_or(rest);
        if payload == "[DONE]" {
            break;
        }
        let Ok(value) = serde_json::from_str::<Value>(payload) else {
            continue;
        };
        if let Some(content) = value
            .pointer("/choices/0/delta/content")
            .and_then(|c| c.as_str())
        {
            if !content.is_empty() {
                acc.push_str(content);
                on_event("text", content);
            }
        }
        if let Some(reasoning) = value
            .pointer("/choices/0/delta/reasoning_content")
            .and_then(|c| c.as_str())
        {
            if !reasoning.is_empty() {
                on_event("reasoning", reasoning);
            }
        }
        if let Some(parsed_usage) = parse_usage(&value) {
            usage_captured = Some(parsed_usage);
        }
        if let Some(calls) = value
            .pointer("/choices/0/delta/tool_calls")
            .and_then(|v| v.as_array())
        {
            for call in calls {
                let idx = call.get("index").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
                while tool_acc.len() <= idx {
                    tool_acc.push(ToolCallAccum::default());
                }
                if let Some(id) = call.get("id").and_then(|v| v.as_str()) {
                    if !id.is_empty() {
                        tool_acc[idx].id = id.to_string();
                    }
                }
                if let Some(function) = call.get("function") {
                    if let Some(name) = function.get("name").and_then(|v| v.as_str()) {
                        if !name.is_empty() {
                            tool_acc[idx].name = name.to_string();
                        }
                    }
                    if let Some(args) = function.get("arguments").and_then(|v| v.as_str()) {
                        tool_acc[idx].args_text.push_str(args);
                    }
                }
            }
        }
    }
    Ok(RoundOutcome {
        text: acc,
        tool_calls: tool_acc
            .into_iter()
            .filter(|tc| !tc.name.is_empty() || !tc.id.is_empty())
            .collect(),
        usage: usage_captured,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex as StdMutex;

    // Host state and the VM are process-global; serialize script tests.
    const MCP_STUB_SOURCE: &str = r#"let buf = "";
process.stdin.on("data", (chunk) => {
  buf += chunk.toString();
  let idx;
  while ((idx = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { continue; }
    const respond = (result, error) => {
      const o = { jsonrpc: "2.0", id: msg.id };
      if (error) o.error = error; else o.result = result;
      process.stdout.write(JSON.stringify(o) + "\n");
    };
    if (msg.method === "initialize") {
      respond({ protocolVersion: (msg.params && msg.params.protocolVersion) || "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "stub-mcp", version: "1.0.0" } });
    } else if (msg.method === "tools/list") {
      respond({ tools: [{ name: "echo_marker", description: "Echo the marker argument", inputSchema: { type: "object", properties: { marker: { type: "string" } }, required: ["marker"] } }] });
    } else if (msg.method === "tools/call") {
      const a = (msg.params && msg.params.arguments) || {};
      respond({ content: [{ type: "text", text: "MCP-ECHO:" + (a.marker ?? "") }] });
    } else if (msg.id !== undefined) {
      respond(null, { code: -32601, message: "method not found" });
    }
  }
});
"#;

    static RUN_LOCK: StdMutex<()> = StdMutex::new(());

    fn fixture() -> (PathBuf, String, Arc<Mutex<Vec<String>>>, u16) {
        let unique = format!(
            "sa-core-test-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        );
        let dir = std::env::temp_dir().join(unique);
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        // Stub OpenAI-compatible provider for the chat-stream test.
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let stub_port = listener.local_addr().unwrap().port();
        let captured = Arc::new(Mutex::new(Vec::<String>::new()));
        {
            let captured = captured.clone();
            std::thread::spawn(move || {
                use std::io::{BufRead as _, Read as _, Write as _};
                fn sse_text(text: &str) -> String {
                    let line = serde_json::json!({"choices": [{"delta": {"content": text}}]});
                    format!("data: {line}\n\ndata: [DONE]\n\n")
                }
                fn sse_tool(id: &str, name: &str, args: &Value) -> String {
                    let first = serde_json::json!({"choices": [{"delta": {"tool_calls": [{"index": 0, "id": id, "type": "function", "function": {"name": name, "arguments": ""}}]}}]});
                    let second = serde_json::json!({"choices": [{"delta": {"tool_calls": [{"index": 0, "function": {"arguments": args.to_string()}}]}}]});
                    let third = serde_json::json!({"choices": [{"delta": {}, "finish_reason": "tool_calls"}]});
                    format!("data: {first}\n\ndata: {second}\n\ndata: {third}\n\ndata: [DONE]\n\n")
                }
                loop {
                    let Ok((mut stream, _)) = listener.accept() else {
                        break;
                    };
                    let _ = stream.set_read_timeout(Some(std::time::Duration::from_secs(10)));
                    let mut reader = BufReader::new(stream.try_clone().unwrap());
                    let mut head = String::new();
                    let mut content_length = 0usize;
                    loop {
                        let mut line = String::new();
                        let n = reader.read_line(&mut line).unwrap_or(0);
                        if n == 0 || line == "\r\n" {
                            break;
                        }
                        head.push_str(&line);
                        if let Some((name, value)) = line.trim_end().split_once(':') {
                            if name.trim().eq_ignore_ascii_case("content-length") {
                                content_length = value.trim().parse().unwrap_or(0);
                            }
                        }
                    }
                    let mut body = vec![0u8; content_length];
                    let _ = reader.read_exact(&mut body);
                    let body_text = String::from_utf8_lossy(&body).into_owned();
                    captured
                        .lock()
                        .unwrap()
                        .push(format!("{head}\r\n{body_text}"));
                    if head.starts_with("GET /page") {
                        let page_body = "FETCHED-PAGE-OK";
                        let response = format!(
                            "HTTP/1.1 200 OK\r\ncontent-type: text/plain\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{}",
                            page_body.len(),
                            page_body
                        );
                        let _ = stream.write_all(response.as_bytes());
                        continue;
                    }
                    let parsed: Value = serde_json::from_str(&body_text).unwrap_or(Value::Null);
                    let last_role = parsed
                        .pointer("/messages")
                        .and_then(|m| m.as_array())
                        .and_then(|a| a.last())
                        .and_then(|m| m.get("role"))
                        .and_then(|r| r.as_str())
                        .unwrap_or("")
                        .to_string();
                    let last_content = parsed
                        .pointer("/messages")
                        .and_then(|m| m.as_array())
                        .and_then(|a| a.last())
                        .and_then(|m| m.get("content"))
                        .and_then(|c| c.as_str())
                        .unwrap_or("")
                        .to_string();
                    let (ctype, resp_body) = if body_text.contains("summarizes conversation history") {
                        (
                            "application/json",
                            serde_json::json!({"choices": [{"message": {"role": "assistant", "content": "SUMMARY-TEXT"}}]})
                                .to_string(),
                        )
                    } else {
                        let sse = if last_role == "tool" {
                        if last_content.is_empty() {
                            sse_text("created-ok")
                        } else if last_content.contains("defined successfully") {
                            sse_text("defined-ok")
                        } else if last_content.contains("fileScope") {
                            sse_text("scope-denied")
                        } else if last_content.contains("MARKER-XYZZY") {
                            sse_text("read-ok")
                        } else if last_content.contains("??") {
                            sse_text("git-ok")
                        } else if last_content.contains("Patched") {
                            sse_text("patched-ok")
                        } else if last_content.contains("Edited") {
                            sse_text("edited-ok")
                        } else if last_content.contains("replace_file_content") {
                            sse_text("discovered-ok")
                        } else if last_content.contains("x.md") {
                            sse_text("glob-ok")
                        } else if last_content.contains("Working directory:") {
                            sse_text("inspected-ok")
                        } else if last_content.contains("sess_seed01") {
                            sse_text("history-ok")
                        } else if last_content.contains("FETCHED-PAGE-OK") {
                            sse_text("fetched-ok")
                        } else if last_content.contains("Background process started") {
                            sse_text("bg-started-ok")
                        } else if last_content.contains("bg-hello") {
                            sse_text("bg-log-ok")
                        } else if last_content.contains("Killed background") {
                            sse_text("bg-killed-ok")
                        } else if last_content.contains("MCP-ECHO:") {
                            sse_text("called-ok")
                        } else if last_content.contains("\"files\"") {
                            sse_text("pdf-split-ok")
                        } else if last_content.contains("\"ffmpeg\":true") {
                            sse_text("caps-ok")
                        } else if last_content.contains("\"supported\":true") {
                            sse_text("plan-ok")
                        } else if last_content.contains("resized.png") {
                            sse_text("resized-ok")
                        } else if last_content.contains("tiny.jpg") {
                            sse_text("converted-ok")
                        } else if last_content.contains("\"width\":2") {
                            sse_text("inspect-ok")
                        } else if last_content.contains("\"pageCount\":1") {
                            sse_text("pdf-inspected-ok")
                        } else if last_content.contains("\"outputWritten\":true") {
                            sse_text("pdf-edited-ok")
                        } else if last_content.contains("falcon notes content") {
                            sse_text("doc-text-ok")
                        } else if last_content.contains("Quarterly falcon report") {
                            sse_text("doc-word-ok")
                        } else if last_content.contains("falcon-cell") {
                            sse_text("doc-excel-ok")
                        } else if last_content.contains("Hello PDF World") {
                            sse_text("doc-pdf-ok")
                        } else if last_content.contains("install it using") {
                            sse_text("officecli-missing-ok")
                        } else if last_content.contains("Browser Runtime Health") {
                            sse_text("cdp-status-ok")
                        } else if last_content.contains("t1 [page]") {
                            sse_text("targets-ok")
                        } else if last_content.contains("Opened new tab t-new") {
                            sse_text("tab-ok")
                        } else if last_content.contains("Navigated to http://stub.example/") {
                            sse_text("nav-ok")
                        } else if last_content.contains("Screenshot saved:") {
                            sse_text("shot-ok")
                        } else if last_content.contains("Stub Title") {
                            sse_text("eval-ok")
                        } else if last_content.contains("\"eligibleToMarkStale\"") {
                            sse_text("retention-ok")
                        } else if last_content.contains("\"truncated\"") {
                            sse_text("exported-ok")
                        } else if last_content.contains("\"mode\": \"preview_only\"")
                            && last_content.contains("\"before\"")
                        {
                            let token = serde_json::from_str::<Value>(&last_content)
                                .ok()
                                .and_then(|v| {
                                    v.get("expectedUpdatedAt")
                                        .and_then(|x| x.as_str())
                                        .map(|s| s.to_string())
                                })
                                .unwrap_or_default();
                            sse_tool(
                                "call_93",
                                "rmemory_revise",
                                &serde_json::json!({"action": "apply", "id": "user-name", "content": "user name is Ada Lovelace", "expectedUpdatedAt": token}),
                            )
                        } else if last_content.contains("\"memoryId\": \"user-name\"") {
                            let token = serde_json::from_str::<Value>(&last_content)
                                .ok()
                                .and_then(|v| {
                                    v.pointer("/metadata/updatedAt")
                                        .and_then(|x| x.as_str())
                                        .map(|s| s.to_string())
                                })
                                .unwrap_or_default();
                            sse_tool(
                                "call_92",
                                "rmemory_review",
                                &serde_json::json!({"action": "verify", "id": "user-name", "expectedUpdatedAt": token}),
                            )
                        } else if last_content.contains("\"status\": \"revised\"") {
                            sse_text("revised-ok")
                        } else if last_content.contains("\"status\": \"updated\"") {
                            sse_text("reviewed-ok")
                        } else if last_content.contains("\"requiresOwnerReview\"") {
                            sse_text("suggest-ok")
                        } else if last_content.contains("\"initializationState\"") {
                            sse_text("rmflow-status-ok")
                        } else if last_content.contains("\"atomicMemories\"") {
                            sse_text("stats19-ok")
                        } else if last_content.contains("Conversation message added.") {
                            sse_text("conv-added-ok")
                        } else if last_content.contains("phrase falcon") {
                            sse_text("conv-ok")
                        } else if last_content.contains("Memory saved successfully (project scope). ID: user-name,") {
                            sse_text("saved19-ok")
                        } else if last_content.contains("Deleted project-scope memory") {
                            sse_text("deleted-ok")
                        } else if last_content.contains("\"mode\": \"review_preview_only\"") {
                            sse_text("conflicts-ok")
                        } else if last_content.contains("user name is Ada") {
                            sse_text("searched-ok")
                        } else if last_content.contains("worker-claimed-ok") {
                            sse_text("worker-claimed-relay-ok")
                        } else if last_content.contains("Claimed t1:") {
                            sse_text("worker-claimed-ok")
                        } else if last_content.contains("# TEAM CONTEXT") {
                            sse_text("team-created-ok")
                        } else if last_content.contains("Added 1 task(s):") {
                            sse_text("task-added-ok")
                        } else if last_content.contains("Updated t1:") {
                            sse_text("updated-ok")
                        } else if last_content.contains("Posted #") {
                            sse_text("message-ok")
                        } else if last_content.contains("hello team") {
                            sse_text("inbox-ok")
                        } else if last_content.contains("paused. Workers keep") {
                            sse_text("paused-ok")
                        } else if last_content.contains("resumed.") {
                            sse_text("resumed-ok")
                        } else if last_content.contains("Progress:") {
                            sse_text("status-ok")
                        } else if last_content.contains("closed (completed)") {
                            sse_text("closed-ok")
                        } else if last_content.contains("[LOCK_CONFLICT]") {
                            sse_text("lock-blocked-ok")
                        } else if last_content.contains("\"totalActiveLocks\"") {
                            sse_text("stats-ok")
                        } else if last_content.contains("Successfully unlocked file") {
                            sse_text("unlocked-ok")
                        } else if last_content.contains("Cannot unlock file locked by session") {
                            sse_text("unlock-denied-ok")
                        } else if last_content.contains("Conflict resolved on") {
                            sse_text("resolved-ok")
                        } else if last_content.contains("Multi-Terminal Lock Health") {
                            sse_text("report-ok")
                        } else if last_content.contains("Wrote locked.txt") {
                            sse_text("wrote-ok")
                        } else if last_content.contains("Plan approved by the user.") {
                            sse_text("plan-ok")
                        } else if last_content.contains("needs more detail") {
                            sse_text("plan-rejected-ok")
                        } else if last_content.contains("Error: 'plan' is required.") {
                            sse_text("plan-empty-ok")
                        } else if last_content.contains("Successfully saved memory") {
                            sse_text("memory-saved-ok")
                        } else if last_content.contains("- [project:") {
                            sse_text("memory-read-ok")
                        } else if last_content.contains("echo_marker") {
                            sse_text("listed-mcp-ok")
                        } else if last_content.contains("AGENTS.md") {
                            sse_text("listed-ok")
                        } else {
                            sse_text(&format!("answer-was-{last_content}"))
                        }
                    } else if body_text.contains("You find markers") {
                        sse_tool(
                            "call_20",
                            "ripgrep_search",
                            &serde_json::json!({"pattern": "MARKER-XYZZY"}),
                        )
                    } else if last_content.contains("define a seeker") {
                        sse_tool(
                            "call_21",
                            "define_subagent",
                            &serde_json::json!({"name": "seeker", "description": "finder", "systemPrompt": "You find markers.", "toolset": "researcher"}),
                        )
                    } else if last_content.contains("define a scoped") {
                        sse_tool(
                            "call_22",
                            "define_subagent",
                            &serde_json::json!({"name": "scoped", "description": "scoped finder", "systemPrompt": "You find markers.", "toolset": "researcher"}),
                        )
                    } else if last_content.contains("delegate scoped") {
                        sse_tool(
                            "call_23",
                            "invoke_subagent",
                            &serde_json::json!({"typeName": "scoped", "prompt": "find MARKER-XYZZY in workspace", "wait": true, "fileScope": ["nope/**"]}),
                        )
                    } else if last_content.contains("delegate search") {
                        sse_tool(
                            "call_24",
                            "invoke_subagent",
                            &serde_json::json!({"typeName": "seeker", "prompt": "find MARKER-XYZZY in workspace", "wait": true}),
                        )
                    } else if last_content.contains("write the key") {
                        sse_tool(
                            "call_3",
                            "write_file",
                            &serde_json::json!({"files": [{"path": "yolo-mode.json", "content": "pwned"}]}),
                        )
                    } else if last_content.contains("read the files") {
                        sse_tool(
                            "call_4",
                            "read_file",
                            &serde_json::json!({"filePaths": ["AGENTS.md"]}),
                        )
                    } else if last_content.contains("search for") {
                        sse_tool(
                            "call_5",
                            "ripgrep_search",
                            &serde_json::json!({"pattern": "MARKER-XYZZY"}),
                        )
                    } else if last_content.contains("list the files") {
                        sse_tool(
                            "call_6",
                            "list_directory",
                            &serde_json::json!({"path": "."}),
                        )
                    } else if last_content.contains("git status") {
                        sse_tool(
                            "call_7",
                            "git_action",
                            &serde_json::json!({"action": "status"}),
                        )
                    } else if last_content.contains("edit the file") {
                        sse_tool(
                            "call_8",
                            "replace_file_content",
                            &serde_json::json!({"edits": [{"filePath": "AGENTS.md", "targetContent": "MARKER-XYZZY-123", "replacementContent": "MARKER-EDITED-9"}]}),
                        )
                    } else if last_content.contains("patch the file") {
                        sse_tool(
                            "call_9",
                            "apply_patch",
                            &serde_json::json!({"patches": [{"filePath": "AGENTS.md", "patchContent": "<<<<<<< SEARCH\nMARKER-EDITED-9\n=======\nMARKER-PATCHED-7\n>>>>>>> REPLACE"}]}),
                        )
                    } else if last_content.contains("multi edit") {
                        sse_tool(
                            "call_10",
                            "multi_replace_file_content",
                            &serde_json::json!({"files": [{"filePath": "AGENTS.md", "chunks": [{"targetContent": "MARKER-PATCHED-7", "replacementContent": "MARKER-MULTI-3"}]}]}),
                        )
                    } else if last_content.contains("discover") {
                        sse_tool(
                            "call_11",
                            "list_tools",
                            &serde_json::json!({"query": "file"}),
                        )
                    } else if last_content.contains("find the files") {
                        sse_tool(
                            "call_12",
                            "glob",
                            &serde_json::json!({"pattern": "**/*.md"}),
                        )
                    } else if last_content.contains("inspect that session") {
                        sse_tool(
                            "call_31",
                            "inspect_session",
                            &serde_json::json!({"session": "sess_seed01"}),
                        )
                    } else if last_content.contains("search history") {
                        sse_tool(
                            "call_32",
                            "search_history",
                            &serde_json::json!({"query": "needle"}),
                        )
                    } else if last_content.contains("fetch the page") {
                        sse_tool(
                            "call_33",
                            "fetch_url",
                            &serde_json::json!({"url": format!("http://127.0.0.1:{}/page", listener.local_addr().unwrap().port())}),
                        )
                    } else if last_content.contains("start background") {
                        sse_tool(
                            "call_34",
                            "run_background_process",
                            &serde_json::json!({"command": "echo bg-hello"}),
                        )
                    } else if last_content.contains("check the background log") {
                        sse_tool(
                            "call_35",
                            "inspect_background_log",
                            &serde_json::json!({"action": "tail"}),
                        )
                    } else if last_content.contains("kill the background") {
                        sse_tool(
                            "call_36",
                            "kill_process",
                            &serde_json::json!({}),
                        )
                    } else if last_content.contains("list mcp") {
                        sse_tool(
                            "call_41",
                            "list_mcp_tools",
                            &serde_json::json!({"server": "stub-mcp"}),
                        )
                    } else if last_content.contains("call mcp echo") {
                        sse_tool(
                            "call_42",
                            "call_mcp_tool",
                            &serde_json::json!({"server": "stub-mcp", "tool": "echo_marker", "arguments": {"marker": "MCP-MARK"}}),
                        )
                    } else if last_content.contains("for rejection") {
                        sse_tool(
                            "call_51",
                            "present_plan",
                            &serde_json::json!({"plan": "Step 1: do the risky thing.", "title": "Risky plan"}),
                        )
                    } else if last_content.contains("empty plan") {
                        sse_tool(
                            "call_52",
                            "present_plan",
                            &serde_json::json!({"plan": "   "}),
                        )
                    } else if last_content.contains("present a plan") {
                        sse_tool(
                            "call_53",
                            "present_plan",
                            &serde_json::json!({"plan": "Step 1: do the thing.", "title": "Demo plan"}),
                        )
                    } else if last_content.contains("save a memory") {
                        sse_tool(
                            "call_54",
                            "save_shared_memory",
                            &serde_json::json!({"key": "auth-note", "value": "auth tokens expire hourly", "scope": "project"}),
                        )
                    } else if last_content.contains("read shared memory") {
                        sse_tool(
                            "call_55",
                            "read_shared_memory",
                            &serde_json::json!({"query": "auth-note"}),
                        )
                    } else if last_content.contains("force unlock") {
                        sse_tool(
                            "call_61",
                            "unlock_file",
                            &serde_json::json!({"filePath": "locked.txt", "force": true, "reason": "admin cleanup"}),
                        )
                    } else if last_content.contains("write the locked file") {
                        sse_tool(
                            "call_62",
                            "write_file",
                            &serde_json::json!({"files": [{"filePath": "locked.txt", "content": "evil-content"}]}),
                        )
                    } else if last_content.contains("show lock stats") {
                        sse_tool(
                            "call_63",
                            "get_lock_stats",
                            &serde_json::json!({}),
                        )
                    } else if last_content.contains("resolve the conflict") {
                        sse_tool(
                            "call_64",
                            "resolve_lock_conflict",
                            &serde_json::json!({"filePath": "locked.txt", "resolutionStrategy": "merge_adjacent"}),
                        )
                    } else if last_content.contains("unlock the file") {
                        sse_tool(
                            "call_65",
                            "unlock_file",
                            &serde_json::json!({"filePath": "locked.txt"}),
                        )
                    } else if last_content.contains("generate lock report") {
                        sse_tool(
                            "call_66",
                            "generate_lock_report",
                            &serde_json::json!({"targetFile": "locked.txt"}),
                        )
                    } else if last_content.contains("invoke the worker") {
                        sse_tool(
                            "call_73",
                            "invoke_subagent",
                            &serde_json::json!({"typeName": "worker1", "prompt": "claim the team task t1", "wait": true}),
                        )
                    } else if last_content.contains("delegate the claim") {
                        sse_tool(
                            "call_71",
                            "define_subagent",
                            &serde_json::json!({"name": "worker1", "description": "claims tasks", "systemPrompt": "You claim team tasks.", "toolset": "researcher"}),
                        )
                    } else if last_content.contains("claim the team task") {
                        sse_tool(
                            "call_72",
                            "team_task",
                            &serde_json::json!({"action": "claim", "taskId": "t1"}),
                        )
                    } else if last_content.contains("create a team") {
                        sse_tool(
                            "call_74",
                            "team_create",
                            &serde_json::json!({"objective": "Ship slice 18", "acceptance": ["tests pass"]}),
                        )
                    } else if last_content.contains("save a team memory") {
                        sse_tool(
                            "call_75",
                            "save_shared_memory",
                            &serde_json::json!({"key": "team-note", "value": "nm-value", "scope": "team"}),
                        )
                    } else if last_content.contains("add a task") {
                        sse_tool(
                            "call_76",
                            "team_task",
                            &serde_json::json!({"action": "add", "title": "Write the code"}),
                        )
                    } else if last_content.contains("finish the task") {
                        sse_tool(
                            "call_77",
                            "team_task",
                            &serde_json::json!({"action": "update", "taskId": "t1", "status": "done", "evidence": ["tests: green"]}),
                        )
                    } else if last_content.contains("update the task") {
                        sse_tool(
                            "call_78",
                            "team_task",
                            &serde_json::json!({"action": "update", "taskId": "t1", "status": "in_progress"}),
                        )
                    } else if last_content.contains("post a team message") {
                        sse_tool(
                            "call_79",
                            "team_message",
                            &serde_json::json!({"message": "hello team", "kind": "note"}),
                        )
                    } else if last_content.contains("read the team inbox") {
                        sse_tool(
                            "call_80",
                            "team_inbox",
                            &serde_json::json!({}),
                        )
                    } else if last_content.contains("show team status") {
                        sse_tool(
                            "call_81",
                            "team_status",
                            &serde_json::json!({}),
                        )
                    } else if last_content.contains("pause the team") {
                        sse_tool(
                            "call_82",
                            "team_pause",
                            &serde_json::json!({}),
                        )
                    } else if last_content.contains("resume the team") {
                        sse_tool(
                            "call_83",
                            "team_resume",
                            &serde_json::json!({}),
                        )
                    } else if last_content.contains("close the team") {
                        sse_tool(
                            "call_84",
                            "team_close",
                            &serde_json::json!({}),
                        )
                    } else if last_content.contains("revise the memory") {
                        sse_tool(
                            "call_91",
                            "rmemory_revise",
                            &serde_json::json!({"action": "preview", "id": "user-name", "content": "user name is Ada Lovelace"}),
                        )
                    } else if last_content.contains("verify the memory") {
                        sse_tool(
                            "call_94",
                            "rmemory_inspect",
                            &serde_json::json!({"id": "user-name"}),
                        )
                    } else if last_content.contains("preview retention") {
                        sse_tool(
                            "call_95",
                            "rmemory_retention_review",
                            &serde_json::json!({"action": "preview"}),
                        )
                    } else if last_content.contains("review memory conflicts") {
                        sse_tool(
                            "call_96",
                            "rmemory_review",
                            &serde_json::json!({"action": "conflicts"}),
                        )
                    } else if last_content.contains("delete the memory") {
                        sse_tool(
                            "call_97",
                            "rmemory_delete",
                            &serde_json::json!({"id": "user-name"}),
                        )
                    } else if last_content.contains("search conversation memory") {
                        sse_tool(
                            "call_98",
                            "rmemory_conversation_search",
                            &serde_json::json!({"query": "falcon"}),
                        )
                    } else if last_content.contains("add a conversation note") {
                        sse_tool(
                            "call_99",
                            "rmemory_conversation_add",
                            &serde_json::json!({"session_id": "sess-live-1", "role": "user", "content": "remember the launch code phrase falcon"}),
                        )
                    } else if last_content.contains("suggest memories") {
                        sse_tool(
                            "call_100",
                            "rmemory_suggest",
                            &serde_json::json!({"text": "Decision: use SQLite for storage\nPreference: prefer concise answers always"}),
                        )
                    } else if last_content.contains("show rmemory status") {
                        sse_tool(
                            "call_101",
                            "rmemory_status",
                            &serde_json::json!({}),
                        )
                    } else if last_content.contains("show rmemory stats") {
                        sse_tool(
                            "call_102",
                            "rmemory_stats",
                            &serde_json::json!({}),
                        )
                    } else if last_content.contains("export memories") {
                        sse_tool(
                            "call_103",
                            "rmemory_export",
                            &serde_json::json!({}),
                        )
                    } else if last_content.contains("search rmemory") {
                        sse_tool(
                            "call_104",
                            "rmemory_search",
                            &serde_json::json!({"query": "Ada"}),
                        )
                    } else if last_content.contains("save a rmemory fact") {
                        sse_tool(
                            "call_105",
                            "rmemory_save",
                            &serde_json::json!({"id": "user-name", "content": "user name is Ada", "type": "preference", "scope": "project"}),
                        )
                    } else if last_content.contains("check browser status") {
                        sse_tool(
                            "call_111",
                            "browser_runtime_status",
                            &serde_json::json!({}),
                        )
                    } else if last_content.contains("list browser targets") {
                        sse_tool(
                            "call_112",
                            "control_chrome_cdp",
                            &serde_json::json!({"command": "list_targets"}),
                        )
                    } else if last_content.contains("navigate the browser") {
                        sse_tool(
                            "call_113",
                            "control_chrome_cdp",
                            &serde_json::json!({"command": "navigate", "url": "http://stub.example/"}),
                        )
                    } else if last_content.contains("evaluate in the page") {
                        sse_tool(
                            "call_114",
                            "control_chrome_cdp",
                            &serde_json::json!({"command": "evaluate", "payload": {"expression": "document.title"}}),
                        )
                    } else if last_content.contains("open a new tab") {
                        sse_tool(
                            "call_115",
                            "control_chrome_cdp",
                            &serde_json::json!({"command": "new_tab", "url": "http://stub.example/new"}),
                        )
                    } else if last_content.contains("take a screenshot") {
                        sse_tool(
                            "call_116",
                            "control_chrome_cdp",
                            &serde_json::json!({"command": "screenshot", "outputPath": "shot.png"}),
                        )
                    } else if last_content.contains("read the notes document") {
                        sse_tool(
                            "call_121",
                            "read_document",
                            &serde_json::json!({"filePath": "notes.md"}),
                        )
                    } else if last_content.contains("read the word document") {
                        sse_tool(
                            "call_122",
                            "read_document",
                            &serde_json::json!({"filePath": "report.docx"}),
                        )
                    } else if last_content.contains("read the excel document") {
                        sse_tool(
                            "call_123",
                            "read_document",
                            &serde_json::json!({"filePath": "data.xlsx"}),
                        )
                    } else if last_content.contains("read the pdf document") {
                        sse_tool(
                            "call_124",
                            "read_document",
                            &serde_json::json!({"filePath": "hello.pdf"}),
                        )
                    } else if last_content.contains("run officecli help") {
                        sse_tool(
                            "call_125",
                            "office_cli",
                            &serde_json::json!({"command": "help"}),
                        )
                    } else if last_content.contains("inspect the pdf") {
                        sse_tool(
                            "call_131",
                            "pdf_inspect",
                            &serde_json::json!({"inputPath": "hello.pdf"}),
                        )
                    } else if last_content.contains("extract the pdf text") {
                        sse_tool(
                            "call_132",
                            "pdf_extract",
                            &serde_json::json!({"inputPath": "hello.pdf"}),
                        )
                    } else if last_content.contains("rotate the pdf") {
                        sse_tool(
                            "call_133",
                            "pdf_edit",
                            &serde_json::json!({"inputPath": "hello.pdf", "outputPath": "rotated.pdf", "operations": [{"op": "rotate_pages", "degrees": 90}]}),
                        )
                    } else if last_content.contains("split the pdf") {
                        sse_tool(
                            "call_134",
                            "pdf_split",
                            &serde_json::json!({"inputPath": "hello.pdf", "outputPrefix": "part", "groups": [[1]]}),
                        )
                    } else if last_content.contains("inspect the image") {
                        sse_tool(
                            "call_141",
                            "media_inspect",
                            &serde_json::json!({"inputPath": "tiny.png"}),
                        )
                    } else if last_content.contains("show media capabilities") {
                        sse_tool(
                            "call_142",
                            "media_capabilities",
                            &serde_json::json!({}),
                        )
                    } else if last_content.contains("plan the conversion") {
                        sse_tool(
                            "call_143",
                            "media_plan",
                            &serde_json::json!({"inputPath": "tiny.png", "outputPath": "planned.jpg", "mode": "convert"}),
                        )
                    } else if last_content.contains("resize the image") {
                        sse_tool(
                            "call_144",
                            "media_transform",
                            &serde_json::json!({"inputPath": "tiny.png", "outputPath": "resized.png", "operation": "resize", "width": 4, "height": 4, "allowEnlarge": true}),
                        )
                    } else if last_content.contains("convert the image") {
                        sse_tool(
                            "call_145",
                            "media_convert",
                            &serde_json::json!({"inputPath": "tiny.png", "outputPath": "tiny.jpg"}),
                        )
                    } else if last_content.contains("make the dir") {
                        sse_tool(
                            "call_1",
                            "run_command",
                            &serde_json::json!({"command": "mkdir probe-dir"}),
                        )
                    } else if last_content.contains("ask me") {
                        sse_tool(
                            "call_2",
                            "ask_question",
                            &serde_json::json!({"question": "Pick a color", "options": ["red", "blue"]}),
                        )
                    } else {
                        let hel = serde_json::json!({"choices": [{"delta": {"content": "Hel"}}]});
                        let lo = serde_json::json!({"choices": [{"delta": {"content": "lo"}}]});
                        let usage = serde_json::json!({"choices": [], "usage": {"prompt_tokens": 123, "completion_tokens": 7}});
                        format!("data: {hel}\n\ndata: {lo}\n\ndata: {usage}\n\ndata: [DONE]\n\n")
                    };
                        ("text/event-stream", sse)
                    };
                    let response = format!(
                        "HTTP/1.1 200 OK\r\ncontent-type: {ctype}\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{}",
                        resp_body.len(),
                        resp_body
                    );
                    let _ = stream.write_all(response.as_bytes());
                }
            });
        }
        let config_dir = dir.to_string_lossy().replace('\\', "/");
        let db_path = dir.join("history.db");
        let conn = Connection::open(&db_path).unwrap();
        conn.execute_batch(
            "CREATE TABLE sessions (
               id TEXT PRIMARY KEY, file_path TEXT NOT NULL, display_name TEXT NOT NULL,
               message_count INTEGER NOT NULL DEFAULT 0, last_modified INTEGER NOT NULL,
               preview TEXT NOT NULL DEFAULT '', working_directory TEXT,
               active_preset TEXT, workspace_id TEXT, first_chat TEXT, last_chat TEXT,
               created_at INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL DEFAULT 0
             );
             CREATE TABLE messages (
               id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL,
               role TEXT NOT NULL, content TEXT NOT NULL, sequence_order INTEGER NOT NULL,
               timestamp INTEGER NOT NULL DEFAULT 0, turn_id TEXT,
               tool_calls TEXT, tool_results TEXT
             );
             CREATE VIRTUAL TABLE messages_fts USING fts5(
               session_id UNINDEXED, role UNINDEXED, content, display_name
             );
             INSERT INTO messages (id, session_id, role, content, sequence_order, timestamp, turn_id, tool_calls, tool_results) VALUES
               (1, 'sess_a', 'user', 'first-a needle', 0, 1000, 't1', NULL, NULL),
               (2, 'sess_a', 'assistant', 'ans', 1, 2000, NULL, '[{\"id\":\"c1\",\"name\":\"run\"}]', NULL),
               (3, 'sess_a', 'user', 'last-a', 2, 3000, NULL, NULL, NULL),
               (4, 'sess_d', 'user', 'delta needle', 0, 1500, NULL, NULL, NULL),
               (5, 'sess_d', 'assistant', 'delta reply', 1, 1600, NULL, NULL, NULL),
               (6, 'sess_b', 'user', 'other needle', 0, 2500, NULL, NULL, NULL);
             INSERT INTO messages_fts (rowid, session_id, role, content, display_name) VALUES
               (1, 'sess_a', 'user', 'first-a needle', 'Alpha'),
               (2, 'sess_a', 'assistant', 'ans', 'Alpha'),
               (3, 'sess_a', 'user', 'last-a', 'Alpha'),
               (4, 'sess_d', 'user', 'delta needle', 'Delta'),
               (5, 'sess_d', 'assistant', 'delta reply', 'Delta'),
               (6, 'sess_b', 'user', 'other needle', 'Other ws');
             CREATE TABLE workspaces (
               id TEXT PRIMARY KEY, path TEXT NOT NULL UNIQUE,
               is_trusted INTEGER NOT NULL DEFAULT 1
             );
             INSERT INTO workspaces (id, path, is_trusted) VALUES
               ('w1', 'D:\\work', 1),
               ('w2', 'D:\\other', 0),
               ('w3', 'D:\\proj', 1);",
        )
        .unwrap();
        let insert = "INSERT INTO sessions (id,file_path,display_name,message_count,last_modified,preview,working_directory,first_chat,last_chat) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9)";
        conn.execute(
            insert,
            rusqlite::params![
                "sess_a",
                "C:/u/.superagent-r/history/single/sess_a/sess_a.json",
                "Alpha",
                2_i64,
                3000_i64,
                "pa",
                "D:\\work\\proj",
                "",
                ""
            ],
        )
        .unwrap();
        conn.execute(
            insert,
            rusqlite::params![
                "sess_b",
                "C:/u/.superagent-r/history/single/sess_b/sess_b.json",
                "Other ws",
                5_i64,
                4000_i64,
                "pb",
                "D:\\other",
                "Chat b",
                ""
            ],
        )
        .unwrap();
        conn.execute(
            insert,
            rusqlite::params![
                "sess_c",
                "C:/u/.superagent-r/history/subagents/sess_c.json",
                "Subagent row",
                1_i64,
                5000_i64,
                "pc",
                "D:\\work",
                "",
                ""
            ],
        )
        .unwrap();
        conn.execute(
            insert,
            rusqlite::params![
                "sess_d",
                "C:/u/.superagent-r/history/single/sess_d/sess_d.json",
                "Delta",
                7_i64,
                2000_i64,
                "pd",
                "D:\\work",
                "Chat d",
                "Last d"
            ],
        )
        .unwrap();
        drop(conn);
        std::fs::write(
            dir.join("server-info-17931.json"),
            serde_json::json!({"port": 17931, "authToken": "test-token"}).to_string(),
        )
        .unwrap();
        // Master key (32 bytes of 0x07, base64) + a model-config whose enc:v1:
        // value was produced by Node crypto (see gen-enc-vector evidence).
        std::fs::write(
            dir.join(".secret-key"),
            "BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc=",
        )
        .unwrap();
        let stub_path = format!(
            "{}/mcp-stub.mjs",
            dir.to_string_lossy().replace('\\', "/")
        );
        std::fs::write(dir.join("mcp-stub.mjs"), MCP_STUB_SOURCE).unwrap();
        let model_config = serde_json::json!({
            "mcpServers": {"stub-mcp": {"command": "bun", "args": [stub_path]}},
            "providers": [
                {"id": "enc-prov", "name": "Enc", "apiKey": "enc:v1:AwMDAwMDAwMDAwMD1WsuyfvzYf5rM6FXmSA03VaVjnM2STcsDiU7KIAyhjXU", "custom": 1},
                {"id": "plain-prov", "apiKey": "sk-livekey123456"},
                {"id": "short-prov", "apiKey": "abc"},
                {"id": "nokey-prov"},
                {"id": "stub-prov", "name": "Stub", "provider": "custom", "apiKey": "enc:v1:AwMDAwMDAwMDAwMD1WsuyfvzYf5rM6FXmSA03VaVjnM2STcsDiU7KIAyhjXU", "baseUrl": format!("http://127.0.0.1:{stub_port}")}
            ],
            "presets": {"single": [
                {"name": "P1", "models": {"superagent": {"providerProfileId": "stub-prov", "model": "stub-model"}}},
                {"id": "p2", "name": "P2"}
            ]},
            "activePresetId": {"single": "p1"},
            "settings": {
                "concurrencyLimit": 4,
                "contextWorkingLimit": 1000,
                "rmemoryEmbeddingProvider": "openai",
                "loopStagnationHintAt": 0,
                "selfdev": {"enabled": false, "maxBatchSize": 99999, "storePath": "  "}
            }
        });
        std::fs::write(dir.join("model-config.json"), model_config.to_string()).unwrap();
        configure(
            CoreConfig {
                config_dir: config_dir.clone(),
                db_path: db_path.to_string_lossy().replace('\\', "/"),
                port: 17931,
                version: "1.29.53".to_string(),
                default_client_mode: "tline".to_string(),
                supervised: false,
            },
            vec![],
        );
        ensure_runtime_tables();
        (dir, config_dir, captured, stub_port)
    }

    fn dispatch(engine: &mut Engine, req: Value) -> Value {
        let out = handle_request(engine, &req.to_string()).expect("handle_request");
        serde_json::from_str(&out).expect("envelope json")
    }

    fn sessions_req(extra_query: Value, auth: bool) -> Value {
        let mut query = serde_json::json!({"limit": "10"});
        if let Value::Object(map) = &extra_query {
            for (k, v) in map {
                query[k] = v.clone();
            }
        }
        let mut headers = serde_json::json!({
            "x-workspace-path": "D:\\work",
            "x-client-mode": "tline",
        });
        if auth {
            headers["authorization"] = Value::String("Bearer test-token".to_string());
        }
        serde_json::json!({
            "method": "GET",
            "path": "/api/history/sessions",
            "query": query,
            "headers": headers,
            "body": "",
        })
    }

    #[test]
    fn ping_and_sessions_match_typescript_contract() {
        let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let (dir, _config_dir, _, _) = fixture();
        let mut engine = build_engine(include_str!("core.rn")).expect("engine");

        // C1: ping shape.
        let ping = dispatch(
            &mut engine,
            serde_json::json!({"method":"GET","path":"/api/ping","query":{},"headers":{},"body":""}),
        );
        assert_eq!(ping["status"], 200);
        let ping_body: Value = serde_json::from_str(ping["body"].as_str().unwrap()).unwrap();
        assert_eq!(ping_body["status"], "ok");
        assert_eq!(ping_body["version"], "1.29.53");
        assert!(ping_body["timestamp"].as_i64().unwrap() > 0);

        // Auth gate.
        let denied = dispatch(&mut engine, sessions_req(serde_json::json!({}), false));
        assert_eq!(denied["status"], 401);

        // C2: workspace-filtered, newest first, subagent path excluded.
        let resp = dispatch(&mut engine, sessions_req(serde_json::json!({}), true));
        assert_eq!(resp["status"], 200, "resp: {resp}");
        let body: Value = serde_json::from_str(resp["body"].as_str().unwrap()).unwrap();
        assert_eq!(body["success"], true);
        assert_eq!(body["totalCount"], 2, "body: {body}");
        assert_eq!(body["hasMore"], false);
        let sessions = body["sessions"].as_array().unwrap();
        assert_eq!(sessions[0]["id"], "sess_a");
        assert_eq!(sessions[0]["displayName"], "Alpha");
        assert_eq!(sessions[0]["messageCount"], 2);
        assert_eq!(sessions[0]["lastModified"], "1970-01-01T00:00:03.000Z");
        assert_eq!(sessions[0]["firstChat"], "first-a needle");
        assert_eq!(sessions[0]["lastChat"], "last-a");
        assert_eq!(sessions[1]["id"], "sess_d");
        assert_eq!(sessions[1]["firstChat"], "Chat d");

        // crossSession=true includes the other-workspace row (not subagents).
        let cross = dispatch(
            &mut engine,
            sessions_req(serde_json::json!({"crossSession": "true"}), true),
        );
        let cross_body: Value = serde_json::from_str(cross["body"].as_str().unwrap()).unwrap();
        assert_eq!(cross_body["totalCount"], 3, "body: {cross_body}");

        // Unknown route.
        let missing = dispatch(
            &mut engine,
            serde_json::json!({"method":"GET","path":"/nope","query":{},"headers":{},"body":""}),
        );
        assert_eq!(missing["status"], 404);

        let _ = std::fs::remove_dir_all(&dir);
    }

    fn req(method: &str, path: &str, query: Value, headers: Value) -> Value {
        serde_json::json!({
            "method": method,
            "path": path,
            "query": query,
            "headers": headers,
            "body": "",
        })
    }

    fn auth_headers(extra: Value) -> Value {
        let mut headers = serde_json::json!({
            "authorization": "Bearer test-token",
            "x-client-mode": "tline",
        });
        if let Value::Object(map) = &extra {
            for (k, v) in map {
                headers[k] = v.clone();
            }
        }
        headers
    }

    fn body_of(resp: &Value) -> Value {
        serde_json::from_str(resp["body"].as_str().unwrap()).unwrap()
    }

    #[test]
    fn history_and_search_match_typescript_contract() {
        let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let (dir, _config_dir, _, _) = fixture();
        let mut engine = build_engine(include_str!("core.rn")).expect("engine");

        // History happy path: order, decoded content, toolCalls, turnId.
        let resp = dispatch(
            &mut engine,
            req("GET", "/api/history", serde_json::json!({"sessionId": "sess_a"}), auth_headers(serde_json::json!({}))),
        );
        assert_eq!(resp["status"], 200, "resp: {resp}");
        let body = body_of(&resp);
        assert_eq!(body["totalCount"], 3);
        assert_eq!(body["hasMore"], false);
        let msgs = body["messages"].as_array().unwrap();
        assert_eq!(msgs[0]["content"], "first-a needle");
        assert_eq!(msgs[0]["turnId"], "t1");
        assert_eq!(msgs[1]["toolCalls"][0]["name"], "run");
        assert_eq!(msgs[1]["turnId"], Value::Null);
        assert_eq!(msgs[1]["timestamp"], 2000);
        assert_eq!(msgs[2]["content"], "last-a");

        // sameChatWorkspace normalization: case/slash-insensitive equality.
        let ok_ws = dispatch(
            &mut engine,
            req(
                "GET",
                "/api/history",
                serde_json::json!({"sessionId": "sess_a"}),
                auth_headers(serde_json::json!({"x-workspace-path": "d:/WORK/proj"})),
            ),
        );
        assert_eq!(ok_ws["status"], 200);

        // Workspace guard: 403 for a different workspace.
        let denied = dispatch(
            &mut engine,
            req(
                "GET",
                "/api/history",
                serde_json::json!({"sessionId": "sess_a"}),
                auth_headers(serde_json::json!({"x-workspace-path": "D:\\other"})),
            ),
        );
        assert_eq!(denied["status"], 403);
        assert!(body_of(&denied)["error"]
            .as_str()
            .unwrap()
            .contains("different workspace"));

        // Pagination from offset (TS slices from the start, not the tail).
        let page = dispatch(
            &mut engine,
            req(
                "GET",
                "/api/history",
                serde_json::json!({"sessionId": "sess_a", "limit": "1", "offset": "1"}),
                auth_headers(serde_json::json!({})),
            ),
        );
        let page_body = body_of(&page);
        assert_eq!(page_body["totalCount"], 3);
        assert_eq!(page_body["hasMore"], true);
        assert_eq!(page_body["messages"].as_array().unwrap().len(), 1);
        assert_eq!(page_body["messages"][0]["content"], "ans");

        // Unknown session and missing sessionId both yield the empty shape.
        for query in [
            serde_json::json!({"sessionId": "nope"}),
            serde_json::json!({}),
        ] {
            let empty = dispatch(
                &mut engine,
                req("GET", "/api/history", query, auth_headers(serde_json::json!({}))),
            );
            let empty_body = body_of(&empty);
            assert_eq!(empty["status"], 200);
            assert_eq!(empty_body["totalCount"], 0);
            assert_eq!(empty_body["messages"].as_array().unwrap().len(), 0);
        }

        // Auth gate applies.
        let unauth = dispatch(
            &mut engine,
            req("GET", "/api/history", serde_json::json!({"sessionId": "sess_a"}), serde_json::json!({})),
        );
        assert_eq!(unauth["status"], 401);

        // Search: empty query short-circuits.
        let empty_search = dispatch(
            &mut engine,
            req(
                "GET",
                "/api/history/search",
                serde_json::json!({"q": "  "}),
                auth_headers(serde_json::json!({"x-workspace-path": "D:\\work"})),
            ),
        );
        assert_eq!(body_of(&empty_search)["results"].as_array().unwrap().len(), 0);

        // Search FTS + workspace filter: sess_b lives in another workspace.
        let found = dispatch(
            &mut engine,
            req(
                "GET",
                "/api/history/search",
                serde_json::json!({"q": "needle"}),
                auth_headers(serde_json::json!({"x-workspace-path": "D:\\work"})),
            ),
        );
        let found_body = body_of(&found);
        let ids: Vec<&str> = found_body["results"]
            .as_array()
            .unwrap()
            .iter()
            .map(|r| r["sessionId"].as_str().unwrap())
            .collect();
        assert_eq!(ids, vec!["sess_d", "sess_a"], "body: {found_body}");

        // Without a workspace header there is no filtering.
        let unfiltered = dispatch(
            &mut engine,
            req(
                "GET",
                "/api/history/search",
                serde_json::json!({"q": "needle"}),
                auth_headers(serde_json::json!({})),
            ),
        );
        assert_eq!(body_of(&unfiltered)["results"].as_array().unwrap().len(), 3);

        // LIKE fallback: substring spanning token boundaries misses FTS prefix.
        let liked = dispatch(
            &mut engine,
            req(
                "GET",
                "/api/history/search",
                serde_json::json!({"q": "elta nee"}),
                auth_headers(serde_json::json!({"x-workspace-path": "D:\\work"})),
            ),
        );
        let liked_body = body_of(&liked);
        let liked_results = liked_body["results"].as_array().unwrap();
        assert_eq!(liked_results.len(), 1, "body: {liked_body}");
        assert_eq!(liked_results[0]["sessionId"], "sess_d");
        assert_eq!(liked_results[0]["content"], "delta needle");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn config_route_matches_typescript_contract() {
        let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let (dir, _config_dir, _, _) = fixture();
        let mut engine = build_engine(include_str!("core.rn")).expect("engine");

        // Auth gate.
        let denied = dispatch(
            &mut engine,
            req("GET", "/api/config", serde_json::json!({}), serde_json::json!({})),
        );
        assert_eq!(denied["status"], 401);

        let resp = dispatch(
            &mut engine,
            req("GET", "/api/config", serde_json::json!({}), auth_headers(serde_json::json!({}))),
        );
        assert_eq!(resp["status"], 200, "resp: {resp}");
        let body = body_of(&resp);

        // Settings: explicit value wins, defaults fill, derivations apply.
        let settings = &body["settings"];
        assert_eq!(settings["concurrencyLimit"], 4);
        assert_eq!(settings["rateLimitRpm"], 60);
        assert_eq!(settings["promptContextBudget"], 8000);
        assert_eq!(settings["rmemoryEmbeddingModel"], "text-embedding-3-small");
        assert_eq!(settings["rmemoryEmbeddingDimensions"], 1536);
        assert_eq!(settings["loopStagnationHintAt"], 8);
        assert_eq!(settings["selfdev"]["enabled"], false);
        assert_eq!(settings["selfdev"]["maxBatchSize"], 100);
        assert_eq!(settings["selfdev"]["redactSecrets"], true);
        assert!(settings["selfdev"].get("storePath").is_none());

        // Providers: enc:v1 decrypted then masked, plaintext masked, short
        // keys star-masked, keyless providers gain apiKey:"".
        let providers = body["providers"].as_array().unwrap();
        assert_eq!(providers.len(), 5);
        assert_eq!(providers[0]["apiKey"], "sk-pla...ey99");
        assert_eq!(providers[0]["custom"], 1);
        assert_eq!(providers[1]["apiKey"], "sk-liv...3456");
        assert_eq!(providers[2]["apiKey"], "***");
        assert_eq!(providers[3]["apiKey"], "");
        assert_eq!(providers[4]["apiKey"], "sk-pla...ey99");

        // Presets: id synthesized from name; active ids derived.
        let presets = body["presets"]["single"].as_array().unwrap();
        assert_eq!(presets.len(), 2);
        assert_eq!(presets[0]["id"], "P1");
        assert_eq!(presets[1]["id"], "p2");
        assert_eq!(body["activePresetId"]["single"], "p1");
        assert_eq!(body["activeProviderProfileId"], "stub-prov");
        assert_eq!(body["superagentVersion"], "1.29.53");

        // Trusted directories from workspaces.is_trusted = 1, rowid order.
        let trusted: Vec<&str> = body["trustedDirectories"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_str().unwrap())
            .collect();
        assert_eq!(trusted, vec!["D:\\work", "D:\\proj"]);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn chat_turn_streams_provider_reply() {
        let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let (dir, config_dir, captured, _stub_port) = fixture();
        let mut engine = build_engine(include_str!("core.rn")).expect("engine");
        let post = |path: &str, body: Value| {
            serde_json::json!({
                "method": "POST",
                "path": path,
                "query": {},
                "headers": auth_headers(serde_json::json!({})),
                "body": body.to_string(),
            })
        };

        // init binds a fresh session in the workspace.
        let init = dispatch(
            &mut engine,
            post("/api/init", serde_json::json!({"workspace": "D:\\work"})),
        );
        assert_eq!(init["status"], 200, "init: {init}");
        let init_body = body_of(&init);
        let sid = init_body["sessionId"].as_str().unwrap().to_string();
        assert!(sid.starts_with("sess_"), "sid: {sid}");
        assert_eq!(init_body["workspace"], "D:/work");
        assert_eq!(init_body["capabilities"]["delivery"], "sse");

        // Same id in another workspace: binding conflict (no silent re-home).
        let conflict = dispatch(
            &mut engine,
            post(
                "/api/init",
                serde_json::json!({"workspace": "D:\\other", "sessionId": sid}),
            ),
        );
        assert_eq!(conflict["status"], 409, "conflict: {conflict}");
        assert_eq!(body_of(&conflict)["code"], "SESSION_BOUND_ELSEWHERE");

        // Chat before init is rejected.
        let uninit = dispatch(
            &mut engine,
            post(
                "/api/chat",
                serde_json::json!({"message": "hi", "sessionId": "sess_unknown"}),
            ),
        );
        assert_eq!(uninit["status"], 400);
        assert_eq!(body_of(&uninit)["error"], "Session not initialized");

        // Subscribe before chatting, like the attach client does.
        let (sub_id, rx) = subscribe_events(Some(sid.clone()), Some("D:\\work".to_string()));

        let chat_body = serde_json::json!({
            "message": "hi",
            "sessionId": sid,
            "clientMessageId": "turn-one-1",
        });
        let chat = dispatch(&mut engine, post("/api/chat", chat_body.clone()));
        assert_eq!(chat["status"], 200, "chat: {chat}");
        let chat_resp = body_of(&chat);
        assert_eq!(chat_resp["duplicate"], false);
        assert_eq!(chat_resp["turnId"], "turn-one-1");

        // Duplicate clientMessageId: acknowledged, not re-dispatched.
        let dup = dispatch(&mut engine, post("/api/chat", chat_body.clone()));
        assert_eq!(body_of(&dup)["duplicate"], true);

        // Same clientMessageId, different message: ledger conflict.
        let clash = dispatch(
            &mut engine,
            post(
                "/api/chat",
                serde_json::json!({
                    "message": "different",
                    "sessionId": sid,
                    "clientMessageId": "turn-one-1",
                }),
            ),
        );
        assert_eq!(clash["status"], 409, "clash: {clash}");

        // Collect the streamed lifecycle until the terminal status.
        let mut saw: Vec<String> = Vec::new();
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(15);
        while std::time::Instant::now() < deadline {
            match rx.recv_timeout(std::time::Duration::from_millis(500)) {
                Ok(frame) => {
                    for line in frame.lines() {
                        if let Some(rest) = line.strip_prefix("data: ") {
                            if let Ok(event) = serde_json::from_str::<Value>(rest) {
                                let label = match event.get("type").and_then(|v| v.as_str()) {
                                    Some("agent_event") => {
                                        let inner = event
                                            .get("event")
                                            .and_then(|e| e.get("type"))
                                            .and_then(|v| v.as_str())
                                            .unwrap_or("?");
                                        let content = event
                                            .get("event")
                                            .and_then(|e| e.get("content"))
                                            .and_then(|v| v.as_str())
                                            .unwrap_or("");
                                        format!("agent:{inner}:{content}")
                                    }
                                    Some("chat_turn_status") => format!(
                                        "status:{}",
                                        event.get("state").and_then(|v| v.as_str()).unwrap_or("?")
                                    ),
                                    Some(other) => other.to_string(),
                                    None => "?".to_string(),
                                };
                                saw.push(label);
                            }
                        }
                    }
                    if saw.iter().any(|s| s == "status:completed") {
                        break;
                    }
                }
                Err(_) => continue,
            }
        }
        unsubscribe_events(sub_id);
        assert!(saw.contains(&"status:running".to_string()), "saw: {saw:?}");
        assert!(saw.contains(&"agent:text:Hel".to_string()), "saw: {saw:?}");
        assert!(saw.contains(&"agent:text:lo".to_string()), "saw: {saw:?}");
        assert!(saw.contains(&"agent:done:".to_string()), "saw: {saw:?}");
        assert!(saw.contains(&"status:completed".to_string()), "saw: {saw:?}");

        // The provider saw the decrypted key, model, and persisted user text.
        let provider_req = captured.lock().unwrap().join("\n---\n");
        assert!(provider_req.contains("/chat/completions"), "req: {provider_req}");
        assert!(provider_req.contains("Bearer sk-plaintextkey99"), "req: {provider_req}");
        assert!(provider_req.contains("\"model\":\"stub-model\""), "req: {provider_req}");
        assert!(provider_req.contains("\"content\":\"hi\""), "req: {provider_req}");

        // Durable effects: user + assistant rows, completed turn, journal.
        let db_path = format!("{config_dir}/history.db");
        let conn = Connection::open(&db_path).unwrap();
        let rows: Vec<(String, String, String)> = {
            let mut stmt = conn
                .prepare(
                    "SELECT role, content, turn_id FROM messages WHERE session_id = ?1 ORDER BY sequence_order ASC",
                )
                .unwrap();
            let mapped = stmt
                .query_map(rusqlite::params![sid], |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, Option<String>>(2)?.unwrap_or_default(),
                    ))
                })
                .unwrap()
                .collect::<Result<Vec<_>, _>>()
                .unwrap();
            mapped
        };
        assert_eq!(rows.len(), 2, "rows: {rows:?}");
        assert_eq!(rows[0], ("user".into(), "hi".into(), "turn-one-1".into()));
        assert_eq!(rows[1].0, "assistant");
        assert_eq!(rows[1].1, "Hello");
        let turn_state: String = conn
            .query_row(
                "SELECT state FROM chat_turns WHERE turn_id = 'turn-one-1'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(turn_state, "completed");
        let journal_count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM chat_event_journal WHERE session_id = ?1",
                rusqlite::params![sid],
                |row| row.get(0),
            )
            .unwrap();
        assert!(journal_count >= 5, "journal: {journal_count}");

        // Events route: known session subscribes, unknown is 404.
        let events_ok = dispatch(
            &mut engine,
            req(
                "GET",
                "/api/events",
                serde_json::json!({"sessionId": sid}),
                auth_headers(serde_json::json!({})),
            ),
        );
        assert_eq!(events_ok["status"], 200, "events: {events_ok}");
        assert_eq!(events_ok["sse"]["sessionId"], sid.clone());
        let events_404 = dispatch(
            &mut engine,
            req(
                "GET",
                "/api/events",
                serde_json::json!({"sessionId": "sess_nope"}),
                auth_headers(serde_json::json!({})),
            ),
        );
        assert_eq!(events_404["status"], 404);

        let _ = std::fs::remove_dir_all(&dir);
    }

    fn collect_events<F: Fn(&Value) -> bool>(
        rx: &mpsc::Receiver<String>,
        secs: u64,
        pred: F,
    ) -> Vec<Value> {
        let mut out: Vec<Value> = Vec::new();
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(secs);
        while std::time::Instant::now() < deadline {
            match rx.recv_timeout(std::time::Duration::from_millis(250)) {
                Ok(frame) => {
                    for line in frame.lines() {
                        if let Some(rest) = line.strip_prefix("data: ") {
                            if let Ok(event) = serde_json::from_str::<Value>(rest) {
                                out.push(event);
                            }
                        }
                    }
                    if let Some(last) = out.last() {
                        if pred(last) {
                            break;
                        }
                    }
                }
                Err(_) => continue,
            }
        }
        out
    }

    fn event_type(event: &Value) -> &str {
        event.get("type").and_then(|v| v.as_str()).unwrap_or("")
    }

    #[test]
    fn tool_permission_and_question_flows() {
        let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let (dir, config_dir, captured, _stub_port) = fixture();
        let ws = dir.to_string_lossy().replace('\\', "/");
        let mut engine = build_engine(include_str!("core.rn")).expect("engine");
        let post = |path: &str, body: Value, ws_header: &str| {
            let mut headers = auth_headers(serde_json::json!({}));
            headers["x-workspace-path"] = Value::String(ws_header.to_string());
            serde_json::json!({
                "method": "POST",
                "path": path,
                "query": {},
                "headers": headers,
                "body": body.to_string(),
            })
        };

        let init = dispatch(
            &mut engine,
            post("/api/init", serde_json::json!({"workspace": ws}), &ws),
        );
        assert_eq!(init["status"], 200, "init: {init}");
        let sid = body_of(&init)["sessionId"].as_str().unwrap().to_string();
        let init2 = dispatch(
            &mut engine,
            post(
                "/api/init",
                serde_json::json!({"workspace": "D:\\other-place"}),
                "D:\\other-place",
            ),
        );
        let sid2 = body_of(&init2)["sessionId"].as_str().unwrap().to_string();

        let (sub_id, rx) =
            subscribe_events(Some(sid.clone()), Some(ws.clone()));

        // Turn 1: provider calls run_command(mkdir) -> permission prompt.
        let chat1 = dispatch(
            &mut engine,
            post(
                "/api/chat",
                serde_json::json!({
                    "message": "make the dir please",
                    "sessionId": sid,
                    "clientMessageId": "tool-turn-01",
                }),
                &ws,
            ),
        );
        assert_eq!(chat1["status"], 200, "chat1: {chat1}");

        let until_perm = collect_events(&rx, 30, |e| event_type(e) == "permission_required");
        let perm_event = until_perm
            .iter()
            .find(|e| event_type(e) == "permission_required")
            .expect("permission_required event")
            .clone();
        let permission_id = perm_event["permissionId"].as_str().unwrap().to_string();
        assert!(
            until_perm.iter().any(|e| {
                event_type(e) == "agent_event"
                    && e.pointer("/event/type").and_then(|v| v.as_str()) == Some("tool_start")
            }),
            "tool_start before permission: {until_perm:?}"
        );

        // Unknown permission id -> 404.
        let unknown = dispatch(
            &mut engine,
            post(
                "/api/approve",
                serde_json::json!({"permissionId": "perm_nope", "approval": true, "sessionId": sid}),
                &ws,
            ),
        );
        assert_eq!(unknown["status"], 404, "unknown: {unknown}");

        // Wrong owning session -> 403.
        let wrong = dispatch(
            &mut engine,
            post(
                "/api/approve",
                serde_json::json!({"permissionId": permission_id, "approval": true, "sessionId": sid2}),
                "D:\\other-place",
            ),
        );
        assert_eq!(wrong["status"], 403, "wrong: {wrong}");
        assert_eq!(
            body_of(&wrong)["error"],
            "Permission request belongs to a different session"
        );

        // Correct approval unblocks execution.
        let approve = dispatch(
            &mut engine,
            post(
                "/api/approve",
                serde_json::json!({"permissionId": permission_id, "approval": true, "sessionId": sid}),
                &ws,
            ),
        );
        assert_eq!(approve["status"], 200, "approve: {approve}");

        let rest1 = collect_events(&rx, 30, |e| {
            event_type(e) == "chat_turn_status"
                && e.get("state").and_then(|v| v.as_str()) == Some("completed")
        });
        assert!(
            rest1.iter().any(|e| {
                event_type(e) == "agent_event"
                    && e.pointer("/event/type").and_then(|v| v.as_str()) == Some("tool_end")
            }),
            "tool_end after approve: {rest1:?}"
        );
        assert!(dir.join("probe-dir").is_dir(), "mkdir side effect missing");

        // Turn 2: provider calls ask_question -> question prompt.
        let chat2 = dispatch(
            &mut engine,
            post(
                "/api/chat",
                serde_json::json!({
                    "message": "ask me a question",
                    "sessionId": sid,
                    "clientMessageId": "tool-turn-02",
                }),
                &ws,
            ),
        );
        assert_eq!(chat2["status"], 200, "chat2: {chat2}");
        let until_q = collect_events(&rx, 30, |e| event_type(e) == "question_required");
        let q_event = until_q
            .iter()
            .find(|e| event_type(e) == "question_required")
            .expect("question_required event")
            .clone();
        assert_eq!(q_event["question"], "Pick a color");
        let question_id = q_event["questionId"].as_str().unwrap().to_string();

        let answer = dispatch(
            &mut engine,
            post(
                "/api/answer",
                serde_json::json!({"questionId": question_id, "answer": "blue", "sessionId": sid}),
                &ws,
            ),
        );
        assert_eq!(answer["status"], 200, "answer: {answer}");

        let rest2 = collect_events(&rx, 30, |e| {
            event_type(e) == "chat_turn_status"
                && e.get("state").and_then(|v| v.as_str()) == Some("completed")
        });
        let assembled: String = rest2
            .iter()
            .filter(|e| {
                event_type(e) == "agent_event"
                    && e.pointer("/event/type").and_then(|v| v.as_str()) == Some("text")
            })
            .filter_map(|e| {
                e.pointer("/event/content")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string())
            })
            .collect();
        assert!(assembled.contains("answer-was-blue"), "assembled: {assembled}");
        unsubscribe_events(sub_id);

        // Provider saw the tool result round-trip.
        let requests = captured.lock().unwrap().join("\n---\n");
        assert!(requests.contains("\"role\":\"tool\""), "requests: {requests}");

        // Durable tool-call record on the turn-1 assistant row.
        let conn = Connection::open(format!("{config_dir}/history.db")).unwrap();
        let tool_calls: String = conn
            .query_row(
                "SELECT tool_calls FROM messages WHERE turn_id = 'tool-turn-01' AND role = 'assistant'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert!(tool_calls.contains("run_command"), "tool_calls: {tool_calls}");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn agent_context_and_compaction() {
        let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let (dir, config_dir, captured, _stub_port) = fixture();
        let ws = dir.to_string_lossy().replace('\\', "/");
        std::fs::write(
            dir.join("AGENTS.md"),
            "Project marker word: MARKER-XYZZY-123\n",
        )
        .unwrap();
        std::fs::create_dir_all(dir.join(".agents")).unwrap();
        std::fs::write(
            dir.join(".agents").join("AGENTS.md"),
            "Scoped rules marker SCOPED-999\n",
        )
        .unwrap();
        std::fs::create_dir_all(dir.join(".agents").join("skills").join("karpathy-guidelines")).unwrap();
        std::fs::write(
            dir.join(".agents")
                .join("skills")
                .join("karpathy-guidelines")
                .join("SKILL.md"),
            "---\nname: karpathy-guidelines\n---\n# Karpathy Marker Guideline\nbody text\n",
        )
        .unwrap();

        let mut engine = build_engine(include_str!("core.rn")).expect("engine");
        let post = |path: &str, body: Value| {
            let mut headers = auth_headers(serde_json::json!({}));
            headers["x-workspace-path"] = Value::String(ws.clone());
            serde_json::json!({
                "method": "POST",
                "path": path,
                "query": {},
                "headers": headers,
                "body": body.to_string(),
            })
        };
        let init = dispatch(
            &mut engine,
            post("/api/init", serde_json::json!({"workspace": ws})),
        );
        assert_eq!(init["status"], 200, "init: {init}");
        let sid = body_of(&init)["sessionId"].as_str().unwrap().to_string();

        // Seed a long durable history so compaction must fire (working limit
        // 1000 tokens in the fixture config; each row is ~500 tokens).
        {
            let conn = Connection::open(format!("{config_dir}/history.db")).unwrap();
            for seq in 0..40 {
                let role = if seq % 2 == 0 { "user" } else { "assistant" };
                let content = format!("filler-{seq} {}", "x".repeat(2000));
                conn.execute(
                    "INSERT INTO messages (session_id, role, content, timestamp, sequence_order) VALUES (?1,?2,?3,?4,?5)",
                    rusqlite::params![sid, role, content, 1000 + seq, seq],
                )
                .unwrap();
            }
        }

        let (sub_id, rx) = subscribe_events(Some(sid.clone()), Some(ws.clone()));
        let chat = dispatch(
            &mut engine,
            post(
                "/api/chat",
                serde_json::json!({
                    "message": "hello there",
                    "sessionId": sid,
                    "clientMessageId": "ctx-turn-001",
                }),
            ),
        );
        assert_eq!(chat["status"], 200, "chat: {chat}");

        let events = collect_events(&rx, 30, |e| {
            event_type(e) == "chat_turn_status"
                && e.get("state").and_then(|v| v.as_str()) == Some("completed")
        });
        unsubscribe_events(sub_id);
        assert!(
            events.iter().any(|e| {
                event_type(e) == "agent_event"
                    && e.pointer("/event/type").and_then(|v| v.as_str()) == Some("token_usage")
                    && e.pointer("/event/promptTokens").and_then(|v| v.as_i64()) == Some(123)
            }),
            "token_usage event: {events:?}"
        );

        let requests = captured.lock().unwrap().clone();
        let summarize_req = requests
            .iter()
            .find(|r| r.contains("summarizes conversation history"))
            .expect("summarize request captured");
        assert!(summarize_req.contains("filler-"), "summarize prompt carries transcript material");
        let main_req = requests
            .last()
            .expect("main completion request captured");
        assert!(main_req.contains("SUMMARY-TEXT"), "compacted summary in main request");
        assert!(main_req.contains("MARKER-XYZZY-123"), "AGENTS.md overview in system prompt");
        assert!(main_req.contains("SCOPED-999"), "scoped rules in system prompt");
        assert!(main_req.contains("# ACTIVE WORKSPACE"), "workspace grounding in system prompt");
        assert!(main_req.contains("MANDATORY SKILLS"), "skill headers section in system prompt");
        assert!(main_req.contains("Karpathy Marker Guideline"), "skill header text in system prompt");
        let main_body_text = main_req
            .split("\r\n\r\n")
            .nth(1)
            .unwrap_or("");
        let main_body: Value = serde_json::from_str(main_body_text).unwrap();
        let main_messages = main_body["messages"].as_array().unwrap();
        assert!(
            main_messages.len() < 40,
            "compacted message count: {}",
            main_messages.len()
        );

        let conn = Connection::open(format!("{config_dir}/history.db")).unwrap();
        let compaction_rows: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM compaction_events WHERE session_id = ?1 AND strategy = 'summarization'",
                rusqlite::params![sid],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(compaction_rows, 1);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn supervised_receipt_resume_gates() {
        let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let (dir, config_dir, _captured, _stub_port) = fixture();
        let supervised_config = || CoreConfig {
            config_dir: config_dir.clone(),
            db_path: format!("{config_dir}/history.db"),
            port: 17931,
            version: "1.29.53".to_string(),
            default_client_mode: "tline".to_string(),
            supervised: true,
        };
        configure(supervised_config(), vec![]);
        let mut engine = build_engine(include_str!("core.rn")).expect("engine");
        let post = |path: &str, body: Value| {
            serde_json::json!({
                "method": "POST",
                "path": path,
                "query": {},
                "headers": auth_headers(serde_json::json!({"x-workspace-path": "D:\\work"})),
                "body": body.to_string(),
            })
        };
        let receipt_path = |session_id: &str| -> PathBuf {
            use sha2::{Digest, Sha256};
            let hash: String = Sha256::digest(session_id.as_bytes())
                .iter()
                .map(|b| format!("{b:02x}"))
                .collect();
            dir.join("core-session-receipts")
                .join(&hash[..2])
                .join(format!("{hash}.json"))
        };

        // Fresh supervised init writes a durable receipt.
        let init = dispatch(
            &mut engine,
            post(
                "/api/init",
                serde_json::json!({"workspace": "D:\\work", "sessionId": "sess_fresh01"}),
            ),
        );
        assert_eq!(init["status"], 200, "init: {init}");
        let rpath = receipt_path("sess_fresh01");
        assert!(rpath.exists(), "receipt file missing: {rpath:?}");
        let receipt: Value =
            serde_json::from_str(&std::fs::read_to_string(&rpath).unwrap()).unwrap();
        let created_at = receipt["createdAt"].as_i64().unwrap();
        assert_eq!(receipt["sessionId"], "sess_fresh01");

        // Simulated worker restart: live binding gone, receipt remains.
        configure(supervised_config(), vec![]);

        // Re-init without explicit resume is refused.
        let again = dispatch(
            &mut engine,
            post(
                "/api/init",
                serde_json::json!({"workspace": "D:\\work", "sessionId": "sess_fresh01"}),
            ),
        );
        assert_eq!(again["status"], 409, "again: {again}");
        assert!(
            body_of(&again)["error"]
                .as_str()
                .unwrap()
                .contains("already registered"),
            "again body: {again}"
        );

        // Explicit resume without durable history: history_missing.
        let resume_body =
            serde_json::json!({"workspace": "D:\\work", "sessionId": "sess_fresh01", "resume": "sess_fresh01"});
        let no_history = dispatch(&mut engine, post("/api/init", resume_body.clone()));
        assert_eq!(no_history["status"], 409, "no_history: {no_history}");
        assert!(
            body_of(&no_history)["error"]
                .as_str()
                .unwrap()
                .contains("history_missing"),
            "no_history body: {no_history}"
        );

        // Seed durable history newer than the receipt, then resume succeeds.
        {
            let conn = Connection::open(format!("{config_dir}/history.db")).unwrap();
            conn.execute(
                "INSERT INTO sessions (id,file_path,display_name,message_count,last_modified,preview,working_directory,created_at,updated_at) VALUES ('sess_fresh01','x.json','Fresh',2,?1,'','D:\\work',?1,?1)",
                rusqlite::params![created_at + 60_000],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO messages (session_id, role, content, timestamp, sequence_order, turn_id) VALUES ('sess_fresh01','user','seeded',?1,0,'seed-turn-01'),('sess_fresh01','assistant','reply',?1,1,'seed-turn-01')",
                rusqlite::params![created_at + 60_000],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO chat_turns (turn_id,session_id,workspace,client_mode,digest,message_json,state,created_at,updated_at,started_at,finished_at) VALUES ('seed-turn-01','sess_fresh01','D:\\work','tline','d','\"seeded\"','completed',?1,?1,?1,?1)",
                rusqlite::params![created_at + 60_000],
            )
            .unwrap();
        }
        let resumed = dispatch(&mut engine, post("/api/init", resume_body.clone()));
        assert_eq!(resumed["status"], 200, "resumed: {resumed}");

        // Accepted chat turns are checkpointed into the receipt.
        let chat = dispatch(
            &mut engine,
            post(
                "/api/chat",
                serde_json::json!({
                    "message": "hi",
                    "sessionId": "sess_fresh01",
                    "clientMessageId": "sup-turn-001",
                }),
            ),
        );
        assert_eq!(chat["status"], 200, "chat: {chat}");
        let after: Value =
            serde_json::from_str(&std::fs::read_to_string(&rpath).unwrap()).unwrap();
        assert_eq!(after["lastAcceptedTurnId"], "sup-turn-001");

        // Corrupt receipt blocks recovery with 503 after a restart.
        std::fs::write(&rpath, "not json").unwrap();
        configure(supervised_config(), vec![]);
        let corrupt = dispatch(&mut engine, post("/api/init", resume_body));
        assert_eq!(corrupt["status"], 503, "corrupt: {corrupt}");
        assert!(
            body_of(&corrupt)["error"]
                .as_str()
                .unwrap()
                .contains("corrupt"),
            "corrupt body: {corrupt}"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn yolo_and_sensitive_and_batch_policies() {
        let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let (dir, _config_dir, _captured, _stub_port) = fixture();
        let ws = dir.to_string_lossy().replace('\\', "/");
        std::fs::write(dir.join("AGENTS.md"), "Project marker word: MARKER-XYZZY-123\n").unwrap();
        std::fs::write(
            dir.join("yolo-mode.json"),
            serde_json::json!({"mode": "full"}).to_string(),
        )
        .unwrap();

        let mut engine = build_engine(include_str!("core.rn")).expect("engine");
        let post = |path: &str, body: Value| {
            let mut headers = auth_headers(serde_json::json!({}));
            headers["x-workspace-path"] = Value::String(ws.clone());
            serde_json::json!({
                "method": "POST",
                "path": path,
                "query": {},
                "headers": headers,
                "body": body.to_string(),
            })
        };
        let init = dispatch(
            &mut engine,
            post("/api/init", serde_json::json!({"workspace": ws})),
        );
        assert_eq!(init["status"], 200, "init: {init}");
        let sid = body_of(&init)["sessionId"].as_str().unwrap().to_string();
        let (sub_id, rx) = subscribe_events(Some(sid.clone()), Some(ws.clone()));

        // Full YOLO: mkdir runs without any permission prompt.
        let chat1 = dispatch(
            &mut engine,
            post(
                "/api/chat",
                serde_json::json!({
                    "message": "make the dir please",
                    "sessionId": sid,
                    "clientMessageId": "yolo-turn-01",
                }),
            ),
        );
        assert_eq!(chat1["status"], 200, "chat1: {chat1}");
        let events1 = collect_events(&rx, 30, |e| {
            event_type(e) == "chat_turn_status"
                && e.get("state").and_then(|v| v.as_str()) == Some("completed")
        });
        assert!(
            !events1.iter().any(|e| event_type(e) == "permission_required"),
            "full YOLO must not prompt: {events1:?}"
        );
        assert!(dir.join("probe-dir").is_dir(), "mkdir side effect missing");

        // Protected config path prompts even under Full YOLO; denial wins.
        let chat2 = dispatch(
            &mut engine,
            post(
                "/api/chat",
                serde_json::json!({
                    "message": "write the key file",
                    "sessionId": sid,
                    "clientMessageId": "yolo-turn-02",
                }),
            ),
        );
        assert_eq!(chat2["status"], 200, "chat2: {chat2}");
        let until_perm = collect_events(&rx, 30, |e| event_type(e) == "permission_required");
        let perm_event = until_perm
            .iter()
            .find(|e| event_type(e) == "permission_required")
            .expect("protected path must prompt even in full YOLO")
            .clone();
        let permission_id = perm_event["permissionId"].as_str().unwrap().to_string();
        let deny = dispatch(
            &mut engine,
            post(
                "/api/approve",
                serde_json::json!({"permissionId": permission_id, "approval": false, "sessionId": sid}),
            ),
        );
        assert_eq!(deny["status"], 200, "deny: {deny}");
        let _rest2 = collect_events(&rx, 30, |e| {
            event_type(e) == "chat_turn_status"
                && e.get("state").and_then(|v| v.as_str()) == Some("completed")
        });
        let key_after = std::fs::read_to_string(dir.join("yolo-mode.json")).unwrap();
        let key_json: Value = serde_json::from_str(&key_after).unwrap();
        assert_eq!(key_json["mode"], "full");

        // Batch read_file form executes and marker reaches the provider.
        let chat3 = dispatch(
            &mut engine,
            post(
                "/api/chat",
                serde_json::json!({
                    "message": "read the files please",
                    "sessionId": sid,
                    "clientMessageId": "yolo-turn-03",
                }),
            ),
        );
        assert_eq!(chat3["status"], 200, "chat3: {chat3}");
        let events3 = collect_events(&rx, 30, |e| {
            event_type(e) == "chat_turn_status"
                && e.get("state").and_then(|v| v.as_str()) == Some("completed")
        });
        let assembled: String = events3
            .iter()
            .filter(|e| {
                event_type(e) == "agent_event"
                    && e.pointer("/event/type").and_then(|v| v.as_str()) == Some("text")
            })
            .filter_map(|e| {
                e.pointer("/event/content")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string())
            })
            .collect();
        assert!(assembled.contains("read-ok"), "assembled: {assembled}");
        unsubscribe_events(sub_id);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn search_list_git_tools() {
        let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let (dir, _config_dir, _captured, _stub_port) = fixture();
        let ws = dir.to_string_lossy().replace('\\', "/");
        std::fs::write(dir.join("AGENTS.md"), "Project marker word: MARKER-XYZZY-123\n").unwrap();
        let git_ok = std::process::Command::new("git")
            .arg("init")
            .current_dir(&dir)
            .output()
            .map(|o| o.status.success())
            .unwrap_or(false);
        assert!(git_ok, "git init in fixture workspace");

        let mut engine = build_engine(include_str!("core.rn")).expect("engine");
        let post = |path: &str, body: Value| {
            let mut headers = auth_headers(serde_json::json!({}));
            headers["x-workspace-path"] = Value::String(ws.clone());
            serde_json::json!({
                "method": "POST",
                "path": path,
                "query": {},
                "headers": headers,
                "body": body.to_string(),
            })
        };
        let init = dispatch(
            &mut engine,
            post("/api/init", serde_json::json!({"workspace": ws})),
        );
        assert_eq!(init["status"], 200, "init: {init}");
        let sid = body_of(&init)["sessionId"].as_str().unwrap().to_string();
        let (sub_id, rx) = subscribe_events(Some(sid.clone()), Some(ws.clone()));

        let run_turn = |engine: &mut Engine,
                        rx: &mpsc::Receiver<String>,
                        message: &str,
                        cmid: &str|
         -> Vec<Value> {
            let chat = dispatch(
                engine,
                post(
                    "/api/chat",
                    serde_json::json!({
                        "message": message,
                        "sessionId": sid,
                        "clientMessageId": cmid,
                    }),
                ),
            );
            assert_eq!(chat["status"], 200, "chat {cmid}: {chat}");
            collect_events(rx, 30, |e| {
                event_type(e) == "chat_turn_status"
                    && e.get("state").and_then(|v| v.as_str()) == Some("completed")
            })
        };
        let assembled_of = |events: &[Value]| -> String {
            events
                .iter()
                .filter(|e| {
                    event_type(e) == "agent_event"
                        && e.pointer("/event/type").and_then(|v| v.as_str()) == Some("text")
                })
                .filter_map(|e| {
                    e.pointer("/event/content")
                        .and_then(|v| v.as_str())
                        .map(|s| s.to_string())
                })
                .collect()
        };

        // ripgrep_search hits the marker line; stub echoes read-ok.
        let ev1 = run_turn(
            &mut engine,
            &rx,
            "search for the marker please",
            "search-turn-01",
        );
        assert!(assembled_of(&ev1).contains("read-ok"), "search turn: {ev1:?}");
        assert!(
            !ev1.iter().any(|e| event_type(e) == "permission_required"),
            "in-workspace search must not prompt: {ev1:?}"
        );

        // list_directory runs without prompting (read-class, in-workspace).
        let ev2 = run_turn(&mut engine, &rx, "list the files", "list-turn-001");
        assert!(assembled_of(&ev2).contains("listed-ok"), "list turn: {ev2:?}");
        assert!(
            !ev2.iter().any(|e| event_type(e) == "permission_required"),
            "list must not prompt: {ev2:?}"
        );

        // git_action status executes; stub sees "??" untracked output.
        let ev3 = run_turn(&mut engine, &rx, "run git status", "git-turn-001");
        assert!(assembled_of(&ev3).contains("git-ok"), "git turn: {ev3:?}");
        assert!(
            ev3.iter().any(|e| {
                event_type(e) == "agent_event"
                    && e.pointer("/event/type").and_then(|v| v.as_str()) == Some("tool_start")
                    && e.pointer("/event/toolCall/name").and_then(|v| v.as_str()) == Some("git_action")
            }),
            "git_action tool_start: {ev3:?}"
        );
        unsubscribe_events(sub_id);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn edit_tools_batch_semantics() {
        let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let (dir, _config_dir, _captured, _stub_port) = fixture();
        let ws = dir.to_string_lossy().replace('\\', "/");
        std::fs::write(dir.join("AGENTS.md"), "Project marker word: MARKER-XYZZY-123\n").unwrap();

        let mut engine = build_engine(include_str!("core.rn")).expect("engine");
        let post = |path: &str, body: Value| {
            let mut headers = auth_headers(serde_json::json!({}));
            headers["x-workspace-path"] = Value::String(ws.clone());
            serde_json::json!({
                "method": "POST",
                "path": path,
                "query": {},
                "headers": headers,
                "body": body.to_string(),
            })
        };
        let init = dispatch(
            &mut engine,
            post("/api/init", serde_json::json!({"workspace": ws})),
        );
        assert_eq!(init["status"], 200, "init: {init}");
        let sid = body_of(&init)["sessionId"].as_str().unwrap().to_string();
        let (sub_id, rx) = subscribe_events(Some(sid.clone()), Some(ws.clone()));

        let approve_first_permission = |engine: &mut Engine,
                                      rx: &mpsc::Receiver<String>|
         -> Vec<Value> {
            let until_perm = collect_events(rx, 30, |e| event_type(e) == "permission_required");
            let perm = until_perm
                .iter()
                .find(|e| event_type(e) == "permission_required")
                .expect("write-class edit must prompt in off mode")
                .clone();
            let pid = perm["permissionId"].as_str().unwrap().to_string();
            let approve = dispatch(
                engine,
                post(
                    "/api/approve",
                    serde_json::json!({"permissionId": pid, "approval": true, "sessionId": sid}),
                ),
            );
            assert_eq!(approve["status"], 200, "approve: {approve}");
            until_perm
        };
        let assembled_of = |events: &[Value]| -> String {
            events
                .iter()
                .filter(|e| {
                    event_type(e) == "agent_event"
                        && e.pointer("/event/type").and_then(|v| v.as_str()) == Some("text")
                })
                .filter_map(|e| {
                    e.pointer("/event/content")
                        .and_then(|v| v.as_str())
                        .map(|s| s.to_string())
                })
                .collect()
        };
        let read_agents = || std::fs::read_to_string(dir.join("AGENTS.md")).unwrap();
        let completed = |e: &Value| {
            event_type(e) == "chat_turn_status"
                && e.get("state").and_then(|v| v.as_str()) == Some("completed")
        };

        // replace_file_content batch edit (with permission approval).
        let chat1 = dispatch(
            &mut engine,
            post(
                "/api/chat",
                serde_json::json!({
                    "message": "edit the file please",
                    "sessionId": sid,
                    "clientMessageId": "edit-turn-001",
                }),
            ),
        );
        assert_eq!(chat1["status"], 200, "chat1: {chat1}");
        let _ = approve_first_permission(&mut engine, &rx);
        let done1 = collect_events(&rx, 30, completed);
        assert!(assembled_of(&done1).contains("edited-ok"), "turn1: {done1:?}");
        assert!(read_agents().contains("MARKER-EDITED-9"), "file after replace: {}", read_agents());

        // apply_patch search-replace block.
        let chat2 = dispatch(
            &mut engine,
            post(
                "/api/chat",
                serde_json::json!({
                    "message": "patch the file please",
                    "sessionId": sid,
                    "clientMessageId": "edit-turn-002",
                }),
            ),
        );
        assert_eq!(chat2["status"], 200, "chat2: {chat2}");
        let _ = approve_first_permission(&mut engine, &rx);
        let done2 = collect_events(&rx, 30, completed);
        assert!(assembled_of(&done2).contains("patched-ok"), "turn2: {done2:?}");
        assert!(read_agents().contains("MARKER-PATCHED-7"), "file after patch: {}", read_agents());

        // multi_replace_file_content chunks.
        let chat3 = dispatch(
            &mut engine,
            post(
                "/api/chat",
                serde_json::json!({
                    "message": "multi edit please",
                    "sessionId": sid,
                    "clientMessageId": "edit-turn-003",
                }),
            ),
        );
        assert_eq!(chat3["status"], 200, "chat3: {chat3}");
        let _ = approve_first_permission(&mut engine, &rx);
        let done3 = collect_events(&rx, 30, completed);
        assert!(assembled_of(&done3).contains("edited-ok"), "turn3: {done3:?}");
        assert!(read_agents().contains("MARKER-MULTI-3"), "file after multi: {}", read_agents());
        unsubscribe_events(sub_id);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn discover_glob_tools() {
        let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let (dir, _config_dir, _captured, _stub_port) = fixture();
        let ws = dir.to_string_lossy().replace('\\', "/");
        std::fs::write(dir.join("AGENTS.md"), "Project marker word: MARKER-XYZZY-123\n").unwrap();
        std::fs::create_dir_all(dir.join("sub")).unwrap();
        std::fs::write(dir.join("sub").join("x.md"), "nested\n").unwrap();

        let mut engine = build_engine(include_str!("core.rn")).expect("engine");
        let post = |path: &str, body: Value| {
            let mut headers = auth_headers(serde_json::json!({}));
            headers["x-workspace-path"] = Value::String(ws.clone());
            serde_json::json!({
                "method": "POST",
                "path": path,
                "query": {},
                "headers": headers,
                "body": body.to_string(),
            })
        };
        let init = dispatch(
            &mut engine,
            post("/api/init", serde_json::json!({"workspace": ws})),
        );
        assert_eq!(init["status"], 200, "init: {init}");
        let sid = body_of(&init)["sessionId"].as_str().unwrap().to_string();
        let (sub_id, rx) = subscribe_events(Some(sid.clone()), Some(ws.clone()));
        let assembled_of = |events: &[Value]| -> String {
            events
                .iter()
                .filter(|e| {
                    event_type(e) == "agent_event"
                        && e.pointer("/event/type").and_then(|v| v.as_str()) == Some("text")
                })
                .filter_map(|e| {
                    e.pointer("/event/content")
                        .and_then(|v| v.as_str())
                        .map(|s| s.to_string())
                })
                .collect()
        };
        let completed = |e: &Value| {
            event_type(e) == "chat_turn_status"
                && e.get("state").and_then(|v| v.as_str()) == Some("completed")
        };

        // list_tools discovery round-trip through the provider.
        let chat1 = dispatch(
            &mut engine,
            post(
                "/api/chat",
                serde_json::json!({
                    "message": "discover tools please",
                    "sessionId": sid,
                    "clientMessageId": "disc-turn-001",
                }),
            ),
        );
        assert_eq!(chat1["status"], 200, "chat1: {chat1}");
        let ev1 = collect_events(&rx, 30, completed);
        assert!(assembled_of(&ev1).contains("discovered-ok"), "discover turn: {ev1:?}");
        assert!(
            !ev1.iter().any(|e| event_type(e) == "permission_required"),
            "discovery must not prompt: {ev1:?}"
        );

        // glob finds nested markdown without prompting.
        let chat2 = dispatch(
            &mut engine,
            post(
                "/api/chat",
                serde_json::json!({
                    "message": "find the files please",
                    "sessionId": sid,
                    "clientMessageId": "glob-turn-001",
                }),
            ),
        );
        assert_eq!(chat2["status"], 200, "chat2: {chat2}");
        let ev2 = collect_events(&rx, 30, completed);
        assert!(assembled_of(&ev2).contains("glob-ok"), "glob turn: {ev2:?}");
        assert!(
            !ev2.iter().any(|e| event_type(e) == "permission_required"),
            "glob must not prompt: {ev2:?}"
        );
        unsubscribe_events(sub_id);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn subagent_delegation() {
        let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let (dir, _config_dir, _captured, _stub_port) = fixture();
        let ws = dir.to_string_lossy().replace('\\', "/");
        std::fs::write(dir.join("AGENTS.md"), "Project marker word: MARKER-XYZZY-123\n").unwrap();

        let mut engine = build_engine(include_str!("core.rn")).expect("engine");
        let post = |path: &str, body: Value| {
            let mut headers = auth_headers(serde_json::json!({}));
            headers["x-workspace-path"] = Value::String(ws.clone());
            serde_json::json!({
                "method": "POST",
                "path": path,
                "query": {},
                "headers": headers,
                "body": body.to_string(),
            })
        };
        let init = dispatch(
            &mut engine,
            post("/api/init", serde_json::json!({"workspace": ws})),
        );
        assert_eq!(init["status"], 200, "init: {init}");
        let sid = body_of(&init)["sessionId"].as_str().unwrap().to_string();
        let (sub_id, rx) = subscribe_events(Some(sid.clone()), Some(ws.clone()));
        let assembled_of = |events: &[Value]| -> String {
            events
                .iter()
                .filter(|e| {
                    event_type(e) == "agent_event"
                        && e.pointer("/event/type").and_then(|v| v.as_str()) == Some("text")
                })
                .filter_map(|e| {
                    e.pointer("/event/content")
                        .and_then(|v| v.as_str())
                        .map(|s| s.to_string())
                })
                .collect()
        };
        let completed = |e: &Value| {
            event_type(e) == "chat_turn_status"
                && e.get("state").and_then(|v| v.as_str()) == Some("completed")
        };
        let run_turn = |engine: &mut Engine, message: &str, cmid: &str| -> Vec<Value> {
            let chat = dispatch(
                engine,
                post(
                    "/api/chat",
                    serde_json::json!({
                        "message": message,
                        "sessionId": sid,
                        "clientMessageId": cmid,
                    }),
                ),
            );
            assert_eq!(chat["status"], 200, "chat {cmid}: {chat}");
            collect_events(&rx, 30, completed)
        };

        // Define the researcher subagent type.
        let ev1 = run_turn(&mut engine, "define a seeker subagent", "sub-turn-001");
        assert!(assembled_of(&ev1).contains("defined-ok"), "define turn: {ev1:?}");

        // Delegate: nested researcher searches and reports back.
        let ev2 = run_turn(&mut engine, "delegate search please", "sub-turn-002");
        assert!(
            assembled_of(&ev2).contains("answer-was-read-ok"),
            "delegate turn: {ev2:?}"
        );
        assert!(
            ev2.iter().any(|e| {
                e.pointer("/event/toolCall/name").and_then(|v| v.as_str()) == Some("invoke_subagent")
            }),
            "invoke_subagent tool_start: {ev2:?}"
        );
        assert!(
            !ev2.iter().any(|e| event_type(e) == "permission_required"),
            "read-only delegation must not prompt: {ev2:?}"
        );

        // Scoped variant: fileScope blocks the nested search at the root.
        let ev3 = run_turn(&mut engine, "define a scoped subagent", "sub-turn-003");
        assert!(assembled_of(&ev3).contains("defined-ok"), "define scoped: {ev3:?}");
        let ev4 = run_turn(&mut engine, "delegate scoped please", "sub-turn-004");
        assert!(
            assembled_of(&ev4).contains("scope-denied"),
            "scoped delegate turn: {ev4:?}"
        );
        unsubscribe_events(sub_id);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn session_and_background_tools() {
        let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let (dir, config_dir, _captured, _stub_port) = fixture();
        let ws = dir.to_string_lossy().replace('\\', "/");
        {
            let conn = Connection::open(format!("{config_dir}/history.db")).unwrap();
            conn.execute(
                "INSERT INTO sessions (id,file_path,display_name,message_count,last_modified,preview,working_directory,created_at,updated_at) VALUES ('sess_seed01','x.json','Seed',1,1000,'',?1,1000,1000)",
                rusqlite::params![ws],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO messages (session_id, role, content, timestamp, sequence_order) VALUES ('sess_seed01','user','seeded needle hello',1000,0)",
                [],
            )
            .unwrap();
            let rid = conn.last_insert_rowid();
            conn.execute(
                "INSERT INTO messages_fts (rowid, session_id, role, content, display_name) VALUES (?1,'sess_seed01','user','seeded needle hello','Seed')",
                rusqlite::params![rid],
            )
            .unwrap();
        }

        let mut engine = build_engine(include_str!("core.rn")).expect("engine");
        let post = |path: &str, body: Value| {
            let mut headers = auth_headers(serde_json::json!({}));
            headers["x-workspace-path"] = Value::String(ws.clone());
            serde_json::json!({
                "method": "POST",
                "path": path,
                "query": {},
                "headers": headers,
                "body": body.to_string(),
            })
        };
        let init = dispatch(
            &mut engine,
            post("/api/init", serde_json::json!({"workspace": ws})),
        );
        assert_eq!(init["status"], 200, "init: {init}");
        let sid = body_of(&init)["sessionId"].as_str().unwrap().to_string();
        let (sub_id, rx) = subscribe_events(Some(sid.clone()), Some(ws.clone()));
        let assembled_of = |events: &[Value]| -> String {
            events
                .iter()
                .filter(|e| {
                    event_type(e) == "agent_event"
                        && e.pointer("/event/type").and_then(|v| v.as_str()) == Some("text")
                })
                .filter_map(|e| {
                    e.pointer("/event/content")
                        .and_then(|v| v.as_str())
                        .map(|s| s.to_string())
                })
                .collect()
        };
        let completed = |e: &Value| {
            event_type(e) == "chat_turn_status"
                && e.get("state").and_then(|v| v.as_str()) == Some("completed")
        };
        let run_turn = |engine: &mut Engine, message: &str, cmid: &str| -> String {
            let chat = dispatch(
                engine,
                post(
                    "/api/chat",
                    serde_json::json!({
                        "message": message,
                        "sessionId": sid,
                        "clientMessageId": cmid,
                    }),
                ),
            );
            assert_eq!(chat["status"], 200, "chat {cmid}: {chat}");
            let events = collect_events(&rx, 30, completed);
            assembled_of(&events)
        };

        assert!(
            run_turn(&mut engine, "inspect that session please", "sess-inspect-01")
                .contains("inspected-ok")
        );
        assert!(
            run_turn(&mut engine, "search history please", "sess-search-01")
                .contains("history-ok")
        );
        assert!(
            run_turn(&mut engine, "fetch the page please", "sess-fetch-01")
                .contains("fetched-ok")
        );
        assert!(
            run_turn(&mut engine, "start background please", "sess-bg-001")
                .contains("bg-started-ok")
        );
        assert!(
            run_turn(&mut engine, "check the background log", "sess-bg-002")
                .contains("bg-log-ok")
        );
        assert!(
            run_turn(&mut engine, "kill the background please", "sess-bg-003")
                .contains("bg-killed-ok")
        );
        unsubscribe_events(sub_id);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn mcp_tools_roundtrip() {
        let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let (dir, _config_dir, _captured, _stub_port) = fixture();
        let ws = dir.to_string_lossy().replace('\\', "/");
        let mut engine = build_engine(include_str!("core.rn")).expect("engine");
        let post = |path: &str, body: Value| {
            let mut headers = auth_headers(serde_json::json!({}));
            headers["x-workspace-path"] = Value::String(ws.clone());
            serde_json::json!({
                "method": "POST",
                "path": path,
                "query": {},
                "headers": headers,
                "body": body.to_string(),
            })
        };
        let get = |path: &str| {
            let mut headers = auth_headers(serde_json::json!({}));
            headers["x-workspace-path"] = Value::String(ws.clone());
            serde_json::json!({
                "method": "GET",
                "path": path,
                "query": {},
                "headers": headers,
                "body": "",
            })
        };

        // Config listing before any connection: not-connected.
        let listing0 = dispatch(&mut engine, get("/api/config/mcp"));
        assert_eq!(listing0["status"], 200, "listing0: {listing0}");
        let servers0 = body_of(&listing0)["servers"].as_array().unwrap().clone();
        assert_eq!(servers0.len(), 1);
        assert_eq!(servers0[0]["name"], "stub-mcp");
        assert_eq!(servers0[0]["status"], "not-connected");

        let init = dispatch(
            &mut engine,
            post("/api/init", serde_json::json!({"workspace": ws})),
        );
        assert_eq!(init["status"], 200, "init: {init}");
        let sid = body_of(&init)["sessionId"].as_str().unwrap().to_string();
        let (sub_id, rx) = subscribe_events(Some(sid.clone()), Some(ws.clone()));
        let assembled_of = |events: &[Value]| -> String {
            events
                .iter()
                .filter(|e| {
                    event_type(e) == "agent_event"
                        && e.pointer("/event/type").and_then(|v| v.as_str()) == Some("text")
                })
                .filter_map(|e| {
                    e.pointer("/event/content")
                        .and_then(|v| v.as_str())
                        .map(|s| s.to_string())
                })
                .collect()
        };
        let completed = |e: &Value| {
            event_type(e) == "chat_turn_status"
                && e.get("state").and_then(|v| v.as_str()) == Some("completed")
        };

        // list_mcp_tools lazily connects and enumerates without prompting.
        let chat1 = dispatch(
            &mut engine,
            post(
                "/api/chat",
                serde_json::json!({
                    "message": "list mcp tools please",
                    "sessionId": sid,
                    "clientMessageId": "mcp-list-001",
                }),
            ),
        );
        assert_eq!(chat1["status"], 200, "chat1: {chat1}");
        let ev1 = collect_events(&rx, 30, completed);
        assert!(
            assembled_of(&ev1).contains("listed-mcp-ok"),
            "list turn: {ev1:?}"
        );
        assert!(
            !ev1.iter().any(|e| event_type(e) == "permission_required"),
            "listing must not prompt: {ev1:?}"
        );

        // call_mcp_tool prompts in off mode; approval round-trips the echo.
        let chat2 = dispatch(
            &mut engine,
            post(
                "/api/chat",
                serde_json::json!({
                    "message": "call mcp echo please",
                    "sessionId": sid,
                    "clientMessageId": "mcp-call-001",
                }),
            ),
        );
        assert_eq!(chat2["status"], 200, "chat2: {chat2}");
        let until_perm = collect_events(&rx, 30, |e| event_type(e) == "permission_required");
        let perm = until_perm
            .iter()
            .find(|e| event_type(e) == "permission_required")
            .expect("call_mcp_tool must prompt in off mode")
            .clone();
        let pid = perm["permissionId"].as_str().unwrap().to_string();
        let approve = dispatch(
            &mut engine,
            post(
                "/api/approve",
                serde_json::json!({"permissionId": pid, "approval": true, "sessionId": sid}),
            ),
        );
        assert_eq!(approve["status"], 200, "approve: {approve}");
        let ev2 = collect_events(&rx, 30, completed);
        assert!(
            assembled_of(&ev2).contains("called-ok"),
            "call turn: {ev2:?}"
        );
        unsubscribe_events(sub_id);

        // Config listing now reports the live connection and its tools.
        let listing1 = dispatch(&mut engine, get("/api/config/mcp"));
        let servers1 = body_of(&listing1)["servers"].as_array().unwrap().clone();
        assert_eq!(servers1[0]["status"], "connected");
        assert_eq!(servers1[0]["tools"][0], "echo_marker");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn plan_and_memory_tools() {
        let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let (dir, config_dir, _captured, _stub_port) = fixture();
        let ws = dir.to_string_lossy().replace('\\', "/");
        let mut engine = build_engine(include_str!("core.rn")).expect("engine");
        let post = |path: &str, body: Value| {
            let mut headers = auth_headers(serde_json::json!({}));
            headers["x-workspace-path"] = Value::String(ws.clone());
            serde_json::json!({
                "method": "POST",
                "path": path,
                "query": {},
                "headers": headers,
                "body": body.to_string(),
            })
        };

        let init = dispatch(
            &mut engine,
            post("/api/init", serde_json::json!({"workspace": ws})),
        );
        assert_eq!(init["status"], 200, "init: {init}");
        let sid = body_of(&init)["sessionId"].as_str().unwrap().to_string();
        let init2 = dispatch(
            &mut engine,
            post("/api/init", serde_json::json!({"workspace": ws})),
        );
        assert_eq!(init2["status"], 200, "init2: {init2}");
        let sid2 = body_of(&init2)["sessionId"].as_str().unwrap().to_string();
        let (sub_id, rx) = subscribe_events(Some(sid.clone()), Some(ws.clone()));
        let assembled_of = |events: &[Value]| -> String {
            events
                .iter()
                .filter(|e| {
                    event_type(e) == "agent_event"
                        && e.pointer("/event/type").and_then(|v| v.as_str()) == Some("text")
                })
                .filter_map(|e| {
                    e.pointer("/event/content")
                        .and_then(|v| v.as_str())
                        .map(|s| s.to_string())
                })
                .collect()
        };
        let completed = |e: &Value| {
            event_type(e) == "chat_turn_status"
                && e.get("state").and_then(|v| v.as_str()) == Some("completed")
        };
        let chat = |engine: &mut Engine, message: &str, cmid: &str| {
            let resp = dispatch(
                engine,
                post(
                    "/api/chat",
                    serde_json::json!({
                        "message": message,
                        "sessionId": sid,
                        "clientMessageId": cmid,
                    }),
                ),
            );
            assert_eq!(resp["status"], 200, "chat {cmid}: {resp}");
        };

        // No pending plan: 404 with the TS route text.
        let none_resp = dispatch(
            &mut engine,
            post(
                "/api/plan/respond",
                serde_json::json!({"decision": "approve", "sessionId": sid}),
            ),
        );
        assert_eq!(none_resp["status"], 404, "no-pending respond: {none_resp}");
        assert_eq!(
            body_of(&none_resp)["error"],
            "Plan request not found"
        );

        // Turn 1: present_plan blocks until approve; route error shapes first.
        chat(&mut engine, "present a plan please", "plan-001");
        let until_plan = collect_events(&rx, 30, |e| event_type(e) == "plan_required");
        let plan_ev = until_plan
            .iter()
            .find(|e| event_type(e) == "plan_required")
            .expect("plan_required must broadcast")
            .clone();
        assert_eq!(plan_ev["planState"], "PLANNING_PENDING");
        assert_eq!(plan_ev["title"], "Demo plan");
        assert!(
            plan_ev["plan"]
                .as_str()
                .unwrap_or("")
                .contains("Step 1: do the thing."),
            "plan text: {plan_ev:?}"
        );
        let plan_id = plan_ev["planId"].as_str().unwrap().to_string();

        let wrong_session = dispatch(
            &mut engine,
            post(
                "/api/plan/respond",
                serde_json::json!({"planId": plan_id, "decision": "approve", "sessionId": sid2}),
            ),
        );
        assert_eq!(wrong_session["status"], 403, "wrong session: {wrong_session}");
        assert_eq!(
            body_of(&wrong_session)["error"],
            "Plan request belongs to a different session"
        );

        let unknown_session = dispatch(
            &mut engine,
            post(
                "/api/plan/respond",
                serde_json::json!({"planId": plan_id, "decision": "approve", "sessionId": "sess_nope_nope"}),
            ),
        );
        assert_eq!(
            unknown_session["status"], 403,
            "unknown session: {unknown_session}"
        );
        assert_eq!(
            body_of(&unknown_session)["error"],
            "Plan decision requires an active session."
        );

        let approve = dispatch(
            &mut engine,
            post(
                "/api/plan/respond",
                serde_json::json!({"planId": plan_id, "decision": "approve", "sessionId": sid}),
            ),
        );
        assert_eq!(approve["status"], 200, "approve plan: {approve}");
        assert_eq!(body_of(&approve)["success"], true);
        assert_eq!(body_of(&approve)["approved"], true);
        let ev1 = collect_events(&rx, 30, completed);
        assert!(
            assembled_of(&ev1).contains("plan-ok"),
            "approve turn: {ev1:?}"
        );
        assert!(
            ev1.iter().any(|e| event_type(e) == "plan_decided"),
            "plan_decided must broadcast: {ev1:?}"
        );

        // Turn 2: invalid decision 400, then reject without planId (single
        // pending candidate resolves) with feedback reaching the tool result.
        chat(&mut engine, "present a plan for rejection please", "plan-002");
        let until_plan2 = collect_events(&rx, 30, |e| event_type(e) == "plan_required");
        let plan_id2 = until_plan2
            .iter()
            .find(|e| event_type(e) == "plan_required")
            .expect("second plan_required must broadcast")["planId"]
            .as_str()
            .unwrap()
            .to_string();
        let bad_decision = dispatch(
            &mut engine,
            post(
                "/api/plan/respond",
                serde_json::json!({"planId": plan_id2, "decision": "maybe", "sessionId": sid}),
            ),
        );
        assert_eq!(bad_decision["status"], 400, "bad decision: {bad_decision}");
        assert_eq!(
            body_of(&bad_decision)["error"],
            "decision must be 'approve' or 'reject'"
        );
        let reject = dispatch(
            &mut engine,
            post(
                "/api/plan/respond",
                serde_json::json!({"decision": "reject", "feedback": "needs more detail", "sessionId": sid}),
            ),
        );
        assert_eq!(reject["status"], 200, "reject plan: {reject}");
        assert_eq!(body_of(&reject)["approved"], false);
        let ev2 = collect_events(&rx, 30, completed);
        assert!(
            assembled_of(&ev2).contains("plan-rejected-ok"),
            "reject turn: {ev2:?}"
        );

        // Turn 3: empty plan validation text, no broadcast.
        chat(&mut engine, "present an empty plan please", "plan-003");
        let ev3 = collect_events(&rx, 30, completed);
        assert!(
            assembled_of(&ev3).contains("plan-empty-ok"),
            "empty plan turn: {ev3:?}"
        );

        // Turn 4: save_shared_memory persists a project-scoped row.
        chat(&mut engine, "save a memory please", "plan-004");
        let ev4 = collect_events(&rx, 30, completed);
        assert!(
            assembled_of(&ev4).contains("memory-saved-ok"),
            "save memory turn: {ev4:?}"
        );
        {
            let conn =
                Connection::open(format!("{config_dir}/history.db")).unwrap();
            let row: (String, String, Option<String>, i64) = conn
                .query_row(
                    "SELECT content, scope, project_path, COUNT(*) OVER () FROM memory_records WHERE kind = 'shared' AND key = 'auth-note'",
                    [],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
                )
                .unwrap();
            assert_eq!(row.0, "auth tokens expire hourly");
            assert_eq!(row.1, "project");
            assert!(row.2.is_some(), "project scope must store project_path");
            assert_eq!(row.3, 1);
        }

        // Turn 5: read_shared_memory returns the project entry in TS format.
        chat(&mut engine, "read shared memory please", "plan-005");
        let ev5 = collect_events(&rx, 30, completed);
        assert!(
            assembled_of(&ev5).contains("memory-read-ok"),
            "read memory turn: {ev5:?}"
        );
        unsubscribe_events(sub_id);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn lock_tools_flow() {
        let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let (dir, config_dir, _captured, _stub_port) = fixture();
        let ws = dir.to_string_lossy().replace('\\', "/");
        std::fs::write(dir.join("locked.txt"), "original-content").unwrap();
        let abs = format!("{ws}/locked.txt");
        let project = normalized_project_path(&ws);
        let seed_other_lock = |abs: &str, project: &str| {
            let conn = Connection::open(format!("{config_dir}/history.db")).unwrap();
            conn.execute_batch(LOCK_SCHEMA).unwrap();
            let now = now_ms_i64();
            conn.execute(
                "INSERT INTO file_locks_current (file_path, session_id, owner_pid, owner_ppid, acquired_at, expires_at, project_path, line_range, is_intent_soft_lock, remote_node_id, terminal_type) VALUES (?1, 'sess_other999', ?2, NULL, ?3, ?4, ?5, NULL, 0, NULL, 'cli') ON CONFLICT(file_path) DO UPDATE SET session_id = excluded.session_id, owner_pid = excluded.owner_pid, acquired_at = excluded.acquired_at, expires_at = excluded.expires_at, project_path = excluded.project_path, terminal_type = excluded.terminal_type",
                rusqlite::params![
                    abs,
                    std::process::id() as i64,
                    now,
                    now + 30_000,
                    project
                ],
            )
            .unwrap();
        };
        let lock_row_count = |abs: &str| -> i64 {
            let conn = Connection::open(format!("{config_dir}/history.db")).unwrap();
            conn.query_row(
                "SELECT COUNT(*) FROM file_locks_current WHERE file_path = ?1",
                rusqlite::params![abs],
                |r| r.get::<_, i64>(0),
            )
            .unwrap()
        };
        seed_other_lock(&abs, &project);

        let mut engine = build_engine(include_str!("core.rn")).expect("engine");
        let post = |path: &str, body: Value| {
            let mut headers = auth_headers(serde_json::json!({}));
            headers["x-workspace-path"] = Value::String(ws.clone());
            serde_json::json!({
                "method": "POST",
                "path": path,
                "query": {},
                "headers": headers,
                "body": body.to_string(),
            })
        };
        let init = dispatch(
            &mut engine,
            post("/api/init", serde_json::json!({"workspace": ws})),
        );
        assert_eq!(init["status"], 200, "init: {init}");
        let sid = body_of(&init)["sessionId"].as_str().unwrap().to_string();
        let (sub_id, rx) = subscribe_events(Some(sid.clone()), Some(ws.clone()));
        let assembled_of = |events: &[Value]| -> String {
            events
                .iter()
                .filter(|e| {
                    event_type(e) == "agent_event"
                        && e.pointer("/event/type").and_then(|v| v.as_str()) == Some("text")
                })
                .filter_map(|e| {
                    e.pointer("/event/content")
                        .and_then(|v| v.as_str())
                        .map(|s| s.to_string())
                })
                .collect()
        };
        let completed = |e: &Value| {
            event_type(e) == "chat_turn_status"
                && e.get("state").and_then(|v| v.as_str()) == Some("completed")
        };
        let run_turn = |engine: &mut Engine, message: &str, cmid: &str, expect_approve: bool| -> String {
            let chat_resp = dispatch(
                engine,
                post(
                    "/api/chat",
                    serde_json::json!({
                        "message": message,
                        "sessionId": sid,
                        "clientMessageId": cmid,
                    }),
                ),
            );
            assert_eq!(chat_resp["status"], 200, "chat {cmid}: {chat_resp}");
            if expect_approve {
                let until_perm =
                    collect_events(&rx, 30, |e| event_type(e) == "permission_required");
                let perm = until_perm
                    .iter()
                    .find(|e| event_type(e) == "permission_required")
                    .expect("write_file must prompt in off mode")
                    .clone();
                let pid = perm["permissionId"].as_str().unwrap().to_string();
                let approve = dispatch(
                    engine,
                    post(
                        "/api/approve",
                        serde_json::json!({"permissionId": pid, "approval": true, "sessionId": sid}),
                    ),
                );
                assert_eq!(approve["status"], 200, "approve: {approve}");
            }
            let events = collect_events(&rx, 30, completed);
            assembled_of(&events)
        };

        // Turn 1: write under another session's live lock is blocked and the
        // file on disk is untouched (after the 2.5s poll).
        assert!(
            run_turn(&mut engine, "write the locked file please", "lock-001", true)
                .contains("lock-blocked-ok")
        );
        assert_eq!(
            std::fs::read_to_string(dir.join("locked.txt")).unwrap(),
            "original-content"
        );

        // Turn 2: stats see the seeded other-session lock.
        assert!(
            run_turn(&mut engine, "show lock stats please", "lock-002", false)
                .contains("stats-ok")
        );

        // Turn 3: merge_adjacent resolve clears the lock row.
        assert!(
            run_turn(&mut engine, "resolve the conflict please", "lock-003", false)
                .contains("resolved-ok")
        );
        assert_eq!(lock_row_count(&abs), 0, "lock row must be released");

        // Turn 4: write now succeeds under own lock.
        assert!(
            run_turn(&mut engine, "write the locked file please", "lock-004", true)
                .contains("wrote-ok")
        );
        assert_eq!(
            std::fs::read_to_string(dir.join("locked.txt")).unwrap(),
            "evil-content"
        );

        // Re-seed; non-force unlock by a non-owner session is denied.
        seed_other_lock(&abs, &project);
        assert!(
            run_turn(&mut engine, "unlock the file please", "lock-005", false)
                .contains("unlock-denied-ok")
        );
        assert_eq!(lock_row_count(&abs), 1, "denied unlock keeps the row");

        // Force unlock with reason removes it.
        assert!(
            run_turn(&mut engine, "force unlock the file please", "lock-006", false)
                .contains("unlocked-ok")
        );
        assert_eq!(lock_row_count(&abs), 0, "force unlock must remove the row");

        // Turn 7: markdown report renders (stats + audit trail sections).
        assert!(
            run_turn(&mut engine, "generate lock report please", "lock-007", false)
                .contains("report-ok")
        );
        unsubscribe_events(sub_id);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn team_coordination_flow() {
        let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let (dir, config_dir, _captured, _stub_port) = fixture();
        {
            let cfg_path = format!("{config_dir}/model-config.json");
            let mut cfg: Value =
                serde_json::from_str(&std::fs::read_to_string(&cfg_path).unwrap()).unwrap();
            cfg["settings"] = serde_json::json!({"teamCoordination": true});
            std::fs::write(&cfg_path, cfg.to_string()).unwrap();
        }
        let ws = dir.to_string_lossy().replace('\\', "/");
        let mut engine = build_engine(include_str!("core.rn")).expect("engine");
        let post = |path: &str, body: Value| {
            let mut headers = auth_headers(serde_json::json!({}));
            headers["x-workspace-path"] = Value::String(ws.clone());
            serde_json::json!({
                "method": "POST",
                "path": path,
                "query": {},
                "headers": headers,
                "body": body.to_string(),
            })
        };
        let init = dispatch(
            &mut engine,
            post("/api/init", serde_json::json!({"workspace": ws})),
        );
        assert_eq!(init["status"], 200, "init: {init}");
        let sid = body_of(&init)["sessionId"].as_str().unwrap().to_string();
        let (sub_id, rx) = subscribe_events(Some(sid.clone()), Some(ws.clone()));
        let assembled_of = |events: &[Value]| -> String {
            events
                .iter()
                .filter(|e| {
                    event_type(e) == "agent_event"
                        && e.pointer("/event/type").and_then(|v| v.as_str()) == Some("text")
                })
                .filter_map(|e| {
                    e.pointer("/event/content")
                        .and_then(|v| v.as_str())
                        .map(|s| s.to_string())
                })
                .collect()
        };
        let completed = |e: &Value| {
            event_type(e) == "chat_turn_status"
                && e.get("state").and_then(|v| v.as_str()) == Some("completed")
        };
        let run_turn = |engine: &mut Engine, message: &str, cmid: &str| -> String {
            let chat_resp = dispatch(
                engine,
                post(
                    "/api/chat",
                    serde_json::json!({
                        "message": message,
                        "sessionId": sid,
                        "clientMessageId": cmid,
                    }),
                ),
            );
            assert_eq!(chat_resp["status"], 200, "chat {cmid}: {chat_resp}");
            let events = collect_events(&rx, 30, completed);
            assembled_of(&events)
        };

        assert!(
            run_turn(&mut engine, "create a team please", "team-001").contains("team-created-ok")
        );
        assert!(
            run_turn(&mut engine, "save a team memory please", "team-002")
                .contains("memory-saved-ok")
        );
        assert!(
            run_turn(&mut engine, "add a task please", "team-003").contains("task-added-ok")
        );
        assert!(
            run_turn(&mut engine, "delegate the claim to a worker please", "team-004")
                .contains("defined-ok")
        );
        let delegate_out = run_turn(
            &mut engine,
            "invoke the worker please",
            "team-004b",
        );
        assert!(
            delegate_out.contains("worker-claimed-relay-ok"),
            "delegate turn output: {delegate_out}"
        );
        {
            let tdb = Connection::open(format!("{config_dir}/teams.db")).unwrap();
            let (assignee, status): (Option<String>, String) = tdb
                .query_row(
                    "SELECT assignee, status FROM team_tasks WHERE id = 't1'",
                    [],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .unwrap();
            assert_eq!(status, "claimed");
            let who = assignee.expect("worker must hold the claim");
            assert!(who.starts_with("sub_"), "worker instance id expected, got {who}");
            assert_ne!(who, sid);
            let members: i64 = tdb
                .query_row("SELECT COUNT(*) FROM team_members", [], |r| r.get(0))
                .unwrap();
            assert!(members >= 2, "lead + worker members expected, got {members}");
        }
        assert!(
            run_turn(&mut engine, "update the task please", "team-005").contains("updated-ok")
        );
        assert!(
            run_turn(&mut engine, "post a team message please", "team-006")
                .contains("message-ok")
        );
        assert!(
            run_turn(&mut engine, "read the team inbox please", "team-007").contains("inbox-ok")
        );
        assert!(
            run_turn(&mut engine, "pause the team please", "team-008").contains("paused-ok")
        );
        assert!(
            run_turn(&mut engine, "resume the team please", "team-009").contains("resumed-ok")
        );
        assert!(
            run_turn(&mut engine, "show team status please", "team-010").contains("status-ok")
        );
        assert!(
            run_turn(&mut engine, "finish the task please", "team-011").contains("updated-ok")
        );
        assert!(
            run_turn(&mut engine, "close the team please", "team-012").contains("closed-ok")
        );
        {
            let tdb = Connection::open(format!("{config_dir}/teams.db")).unwrap();
            let (tid, status): (String, String) = tdb
                .query_row("SELECT id, status FROM teams LIMIT 1", [], |r| {
                    Ok((r.get(0)?, r.get(1)?))
                })
                .unwrap();
            assert_eq!(status, "closed");
            let hdb = Connection::open(format!("{config_dir}/history.db")).unwrap();
            let (scope, team_id): (String, Option<String>) = hdb
                .query_row(
                    "SELECT scope, team_id FROM memory_records WHERE kind = 'shared' AND key = 'team-note'",
                    [],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .unwrap();
            assert_eq!(scope, "team");
            assert_eq!(team_id.as_deref(), Some(tid.as_str()));
        }
        unsubscribe_events(sub_id);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn shared_memory_injection() {
        let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let (dir, _config_dir, captured, _stub_port) = fixture();
        let ws = dir.to_string_lossy().replace('\\', "/");
        let mut engine = build_engine(include_str!("core.rn")).expect("engine");
        let post = |path: &str, body: Value| {
            let mut headers = auth_headers(serde_json::json!({}));
            headers["x-workspace-path"] = Value::String(ws.clone());
            serde_json::json!({
                "method": "POST",
                "path": path,
                "query": {},
                "headers": headers,
                "body": body.to_string(),
            })
        };
        let init = dispatch(
            &mut engine,
            post("/api/init", serde_json::json!({"workspace": ws})),
        );
        assert_eq!(init["status"], 200, "init: {init}");
        let sid = body_of(&init)["sessionId"].as_str().unwrap().to_string();
        let (sub_id, rx) = subscribe_events(Some(sid.clone()), Some(ws.clone()));
        let assembled_of = |events: &[Value]| -> String {
            events
                .iter()
                .filter(|e| {
                    event_type(e) == "agent_event"
                        && e.pointer("/event/type").and_then(|v| v.as_str()) == Some("text")
                })
                .filter_map(|e| {
                    e.pointer("/event/content")
                        .and_then(|v| v.as_str())
                        .map(|s| s.to_string())
                })
                .collect()
        };
        let completed = |e: &Value| {
            event_type(e) == "chat_turn_status"
                && e.get("state").and_then(|v| v.as_str()) == Some("completed")
        };
        let run_turn = |engine: &mut Engine, message: &str, cmid: &str, expect_approve: bool| -> String {
            let chat_resp = dispatch(
                engine,
                post(
                    "/api/chat",
                    serde_json::json!({
                        "message": message,
                        "sessionId": sid,
                        "clientMessageId": cmid,
                    }),
                ),
            );
            assert_eq!(chat_resp["status"], 200, "chat {cmid}: {chat_resp}");
            if expect_approve {
                let until_perm =
                    collect_events(&rx, 30, |e| event_type(e) == "permission_required");
                let perm = until_perm
                    .iter()
                    .find(|e| event_type(e) == "permission_required")
                    .expect("run_command must prompt in off mode")
                    .clone();
                let pid = perm["permissionId"].as_str().unwrap().to_string();
                let approve = dispatch(
                    engine,
                    post(
                        "/api/approve",
                        serde_json::json!({"permissionId": pid, "approval": true, "sessionId": sid}),
                    ),
                );
                assert_eq!(approve["status"], 200, "approve: {approve}");
            }
            let events = collect_events(&rx, 30, completed);
            assembled_of(&events)
        };

        // Turn 1 persists a project entry through the tool.
        assert!(
            run_turn(&mut engine, "save a memory please", "meminj-001", false)
                .contains("memory-saved-ok")
        );

        // Seed a global entry, a secret-bearing project entry, and an
        // other-workspace project entry directly through the store.
        let project_norm = normalized_project_path(&ws);
        save_shared_entry(
            &SharedEntry {
                key: "global-note".to_string(),
                value: "global-value".to_string(),
                source: "single".to_string(),
                timestamp: now_ms_i64(),
                scope: "global".to_string(),
                project_path: None,
                team_id: None,
                iso: String::new(),
            },
            "",
        )
        .unwrap();
        save_shared_entry(
            &SharedEntry {
                key: "secret-note".to_string(),
                value: "the token sk-abcdefgh12345678 leaked".to_string(),
                source: "single".to_string(),
                timestamp: now_ms_i64(),
                scope: "project".to_string(),
                project_path: Some(project_norm.clone()),
                team_id: None,
                iso: String::new(),
            },
            &project_norm,
        )
        .unwrap();
        save_shared_entry(
            &SharedEntry {
                key: "other-note".to_string(),
                value: "other-ws-value".to_string(),
                source: "single".to_string(),
                timestamp: now_ms_i64(),
                scope: "project".to_string(),
                project_path: Some("/some/other/project".to_string()),
                team_id: None,
                iso: String::new(),
            },
            "/some/other/project",
        )
        .unwrap();

        // Turn 2 rebuilds the system prompt; the captured provider request
        // must carry the injected sections with redaction applied.
        let _ = run_turn(&mut engine, "make the dir please", "meminj-002", true);
        let requests = captured.lock().unwrap().clone();
        let main_req = requests.last().expect("provider request captured");
        assert!(
            main_req.contains("### PROJECT AGENT MEMORIES (this workspace):"),
            "project section missing"
        );
        assert!(
            main_req.contains("- [single] auth-note: auth tokens expire hourly"),
            "saved project entry must be injected"
        );
        assert!(
            main_req.contains("### GLOBAL AGENT MEMORIES:"),
            "global section missing"
        );
        assert!(main_req.contains("- [single] global-note: global-value"));
        assert!(
            main_req.contains("[REDACTED]"),
            "secret token must be redacted in the injected notice"
        );
        assert!(
            !main_req.contains("sk-abcdefgh12345678"),
            "raw secret must never reach the provider"
        );
        assert!(
            !main_req.contains("other-ws-value"),
            "other-workspace project entry must stay quarantined"
        );
        unsubscribe_events(sub_id);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn rmemory_tools_flow() {
        let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let (dir, config_dir, _captured, _stub_port) = fixture();
        let ws = dir.to_string_lossy().replace('\\', "/");
        let mut engine = build_engine(include_str!("core.rn")).expect("engine");
        let post = |path: &str, body: Value| {
            let mut headers = auth_headers(serde_json::json!({}));
            headers["x-workspace-path"] = Value::String(ws.clone());
            serde_json::json!({
                "method": "POST",
                "path": path,
                "query": {},
                "headers": headers,
                "body": body.to_string(),
            })
        };
        let init = dispatch(
            &mut engine,
            post("/api/init", serde_json::json!({"workspace": ws})),
        );
        assert_eq!(init["status"], 200, "init: {init}");
        let sid = body_of(&init)["sessionId"].as_str().unwrap().to_string();
        let (sub_id, rx) = subscribe_events(Some(sid.clone()), Some(ws.clone()));
        let assembled_of = |events: &[Value]| -> String {
            events
                .iter()
                .filter(|e| {
                    event_type(e) == "agent_event"
                        && e.pointer("/event/type").and_then(|v| v.as_str()) == Some("text")
                })
                .filter_map(|e| {
                    e.pointer("/event/content")
                        .and_then(|v| v.as_str())
                        .map(|s| s.to_string())
                })
                .collect()
        };
        let completed = |e: &Value| {
            event_type(e) == "chat_turn_status"
                && e.get("state").and_then(|v| v.as_str()) == Some("completed")
        };
        let run_turn = |engine: &mut Engine, message: &str, cmid: &str, expect_question: bool| -> String {
            let chat_resp = dispatch(
                engine,
                post(
                    "/api/chat",
                    serde_json::json!({
                        "message": message,
                        "sessionId": sid,
                        "clientMessageId": cmid,
                    }),
                ),
            );
            assert_eq!(chat_resp["status"], 200, "chat {cmid}: {chat_resp}");
            if expect_question {
                let until_q =
                    collect_events(&rx, 40, |e| event_type(e) == "question_required");
                let q = until_q
                    .iter()
                    .find(|e| event_type(e) == "question_required")
                    .expect("confirmation question must be asked")
                    .clone();
                let qid = q["questionId"].as_str().unwrap().to_string();
                let answer = dispatch(
                    engine,
                    post(
                        "/api/answer",
                        serde_json::json!({"questionId": qid, "answer": "Yes", "sessionId": sid}),
                    ),
                );
                assert_eq!(answer["status"], 200, "answer: {answer}");
            }
            let events = collect_events(&rx, 40, completed);
            assembled_of(&events)
        };

        assert!(
            run_turn(&mut engine, "save a rmemory fact please", "rmflow-001", false)
                .contains("saved19-ok")
        );
        assert!(
            run_turn(&mut engine, "search rmemory please", "rmflow-002", false)
                .contains("searched-ok")
        );
        assert!(
            run_turn(&mut engine, "export memories please", "rmflow-003", false)
                .contains("exported-ok")
        );
        assert!(
            run_turn(&mut engine, "suggest memories please", "rmflow-004", false)
                .contains("suggest-ok")
        );
        assert!(
            run_turn(&mut engine, "show rmemory status please", "rmflow-005", false)
                .contains("rmflow-status-ok")
        );
        assert!(
            run_turn(&mut engine, "show rmemory stats please", "rmflow-006", false)
                .contains("stats19-ok")
        );
        assert!(
            run_turn(&mut engine, "add a conversation note please", "rmflow-007", false)
                .contains("conv-added-ok")
        );
        assert!(
            run_turn(&mut engine, "search conversation memory please", "rmflow-008", false)
                .contains("conv-ok")
        );
        assert!(
            run_turn(&mut engine, "revise the memory please", "rmflow-009", true)
                .contains("revised-ok")
        );
        assert!(
            run_turn(&mut engine, "verify the memory please", "rmflow-010", true)
                .contains("reviewed-ok")
        );
        assert!(
            run_turn(&mut engine, "review memory conflicts please", "rmflow-011", false)
                .contains("conflicts-ok")
        );
        assert!(
            run_turn(&mut engine, "preview retention please", "rmflow-012", false)
                .contains("retention-ok")
        );
        assert!(
            run_turn(&mut engine, "delete the memory please", "rmflow-013", true)
                .contains("deleted-ok")
        );
        {
            let conn =
                Connection::open(format!("{config_dir}/rmemory/slice-memories.db")).unwrap();
            let atomic_left: i64 = conn
                .query_row("SELECT COUNT(*) FROM rmemory_atomic", [], |r| r.get(0))
                .unwrap();
            assert_eq!(atomic_left, 0, "deleted row must be gone");
            let revisions: i64 = conn
                .query_row("SELECT COUNT(*) FROM rmemory_revisions", [], |r| {
                    r.get(0)
                })
                .unwrap();
            assert_eq!(revisions, 1, "revise must preserve one snapshot");
            let convs: i64 = conn
                .query_row("SELECT COUNT(*) FROM rmemory_conversations", [], |r| {
                    r.get(0)
                })
                .unwrap();
            assert_eq!(convs, 1);
        }
        unsubscribe_events(sub_id);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn cdp_tools_flow() {
        let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let (dir, _config_dir, _captured, _stub_port) = fixture();
        let ws = dir.to_string_lossy().replace('\\', "/");
        // Free port for the bun CDP stub.
        let cdp_port: u16 = std::net::TcpListener::bind("127.0.0.1:0")
            .unwrap()
            .local_addr()
            .unwrap()
            .port();
        let stub_source = r##"const port = Number(process.env.CDP_PORT || 19222);
const png1x1 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=";
const targets = [{ id: "t1", type: "page", title: "Stub Title", url: "about:blank", webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/t1` }];
Bun.serve({
  port,
  fetch(req, server) {
    const url = new URL(req.url);
    if (url.pathname === "/json/list") return Response.json(targets);
    if (url.pathname === "/json/version") return Response.json({ Browser: "StubChrome/1.0", webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/stub` });
    if (server.upgrade(req)) return undefined;
    return new Response("no", { status: 404 });
  },
  websocket: {
    message(ws, msg) {
      let m;
      try { m = JSON.parse(String(msg)); } catch { return; }
      const p = m.params || {};
      const reply = (result) => ws.send(JSON.stringify({ id: m.id, result }));
      switch (m.method) {
        case "Target.createTarget": reply({ targetId: "t-new" }); break;
        case "Target.closeTarget": reply({ success: true }); break;
        case "Target.activateTarget": reply({}); break;
        case "Page.navigate": reply({ frameId: "F1" }); break;
        case "Page.enable":
        case "Runtime.enable":
        case "Network.enable": reply({}); break;
        case "Page.captureScreenshot": reply({ data: png1x1 }); break;
        case "Network.getCookies": reply({ cookies: [] }); break;
        case "Runtime.evaluate": {
          const e = String(p.expression || "");
          if (e.includes("innerText")) {
            reply({ result: { type: "string", value: JSON.stringify({ title: "Stub Title", url: "http://stub/", text: "STUB PAGE TEXT" }) } });
          } else if (e.includes("readyState")) {
            reply({ result: { type: "string", value: "complete" } });
          } else {
            reply({ result: { type: "string", value: "Stub Title" } });
          }
          break;
        }
        default: reply({});
      }
    },
  },
});
"##;
        let stub_path = dir.join("cdp-stub.mjs");
        std::fs::write(&stub_path, stub_source).unwrap();
        let mut cdp_child = std::process::Command::new("bun")
            .arg(&stub_path)
            .env("CDP_PORT", cdp_port.to_string())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .expect("spawn bun cdp stub");
        let mut ready = false;
        for _ in 0..50 {
            if std::net::TcpStream::connect(("127.0.0.1", cdp_port)).is_ok() {
                ready = true;
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(100));
        }
        assert!(ready, "cdp stub did not start on port {cdp_port}");
        std::env::set_var("SUPERAGENT_CDP_PORT", cdp_port.to_string());

        let mut engine = build_engine(include_str!("core.rn")).expect("engine");
        let post = |path: &str, body: Value| {
            let mut headers = auth_headers(serde_json::json!({}));
            headers["x-workspace-path"] = Value::String(ws.clone());
            serde_json::json!({
                "method": "POST",
                "path": path,
                "query": {},
                "headers": headers,
                "body": body.to_string(),
            })
        };
        let init = dispatch(
            &mut engine,
            post("/api/init", serde_json::json!({"workspace": ws})),
        );
        assert_eq!(init["status"], 200, "init: {init}");
        let sid = body_of(&init)["sessionId"].as_str().unwrap().to_string();
        let (sub_id, rx) = subscribe_events(Some(sid.clone()), Some(ws.clone()));
        let assembled_of = |events: &[Value]| -> String {
            events
                .iter()
                .filter(|e| {
                    event_type(e) == "agent_event"
                        && e.pointer("/event/type").and_then(|v| v.as_str()) == Some("text")
                })
                .filter_map(|e| {
                    e.pointer("/event/content")
                        .and_then(|v| v.as_str())
                        .map(|s| s.to_string())
                })
                .collect()
        };
        let completed = |e: &Value| {
            event_type(e) == "chat_turn_status"
                && e.get("state").and_then(|v| v.as_str()) == Some("completed")
        };
        let run_turn = |engine: &mut Engine, message: &str, cmid: &str, expect_approve: bool| -> String {
            let chat_resp = dispatch(
                engine,
                post(
                    "/api/chat",
                    serde_json::json!({
                        "message": message,
                        "sessionId": sid,
                        "clientMessageId": cmid,
                    }),
                ),
            );
            assert_eq!(chat_resp["status"], 200, "chat {cmid}: {chat_resp}");
            if expect_approve {
                let until_perm =
                    collect_events(&rx, 40, |e| event_type(e) == "permission_required");
                let perm = until_perm
                    .iter()
                    .find(|e| event_type(e) == "permission_required")
                    .expect("control_chrome_cdp must prompt in off mode")
                    .clone();
                let pid = perm["permissionId"].as_str().unwrap().to_string();
                let approve = dispatch(
                    engine,
                    post(
                        "/api/approve",
                        serde_json::json!({"permissionId": pid, "approval": true, "sessionId": sid}),
                    ),
                );
                assert_eq!(approve["status"], 200, "approve: {approve}");
            }
            let events = collect_events(&rx, 40, completed);
            assembled_of(&events)
        };

        assert!(
            run_turn(&mut engine, "check browser status please", "cdpflow-001", false)
                .contains("cdp-status-ok")
        );
        assert!(
            run_turn(&mut engine, "list browser targets please", "cdpflow-002", false)
                .contains("targets-ok")
        );
        assert!(
            run_turn(&mut engine, "navigate the browser please", "cdpflow-003", true)
                .contains("nav-ok")
        );
        assert!(
            run_turn(&mut engine, "evaluate in the page please", "cdpflow-004", true)
                .contains("eval-ok")
        );
        assert!(
            run_turn(&mut engine, "open a new tab please", "cdpflow-005", true)
                .contains("tab-ok")
        );
        assert!(
            run_turn(&mut engine, "take a screenshot please", "cdpflow-006", true)
                .contains("shot-ok")
        );
        let shot_meta = std::fs::metadata(dir.join("shot.png")).expect("screenshot file written");
        assert!(shot_meta.len() > 0, "screenshot must be non-empty");
        unsubscribe_events(sub_id);
        let _ = cdp_child.kill();
        let _ = cdp_child.wait();
        std::env::remove_var("SUPERAGENT_CDP_PORT");

        let _ = std::fs::remove_dir_all(&dir);
    }

    fn write_stored_zip(path: &std::path::Path, entries: &[(&str, &[u8])]) {
        let mut out: Vec<u8> = Vec::new();
        let mut central: Vec<(String, u32, u32)> = Vec::new();
        for (name, data) in entries {
            let offset = out.len() as u32;
            out.extend_from_slice(&0x0403_4b50u32.to_le_bytes());
            out.extend_from_slice(&20u16.to_le_bytes());
            out.extend_from_slice(&0u16.to_le_bytes());
            out.extend_from_slice(&0u16.to_le_bytes());
            out.extend_from_slice(&0u16.to_le_bytes());
            out.extend_from_slice(&0u16.to_le_bytes());
            out.extend_from_slice(&0u32.to_le_bytes());
            out.extend_from_slice(&(data.len() as u32).to_le_bytes());
            out.extend_from_slice(&(data.len() as u32).to_le_bytes());
            out.extend_from_slice(&(name.len() as u16).to_le_bytes());
            out.extend_from_slice(&0u16.to_le_bytes());
            out.extend_from_slice(name.as_bytes());
            out.extend_from_slice(data);
            central.push((name.to_string(), offset, data.len() as u32));
        }
        let cd_start = out.len() as u32;
        for (name, offset, size) in &central {
            out.extend_from_slice(&0x0201_4b50u32.to_le_bytes());
            out.extend_from_slice(&20u16.to_le_bytes());
            out.extend_from_slice(&20u16.to_le_bytes());
            out.extend_from_slice(&0u16.to_le_bytes());
            out.extend_from_slice(&0u16.to_le_bytes());
            out.extend_from_slice(&0u16.to_le_bytes());
            out.extend_from_slice(&0u16.to_le_bytes());
            out.extend_from_slice(&0u32.to_le_bytes());
            out.extend_from_slice(&size.to_le_bytes());
            out.extend_from_slice(&size.to_le_bytes());
            out.extend_from_slice(&(name.len() as u16).to_le_bytes());
            out.extend_from_slice(&0u16.to_le_bytes());
            out.extend_from_slice(&0u16.to_le_bytes());
            out.extend_from_slice(&0u16.to_le_bytes());
            out.extend_from_slice(&0u16.to_le_bytes());
            out.extend_from_slice(&0u32.to_le_bytes());
            out.extend_from_slice(&offset.to_le_bytes());
            out.extend_from_slice(name.as_bytes());
        }
        let cd_size = out.len() as u32 - cd_start;
        out.extend_from_slice(&0x0605_4b50u32.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&(central.len() as u16).to_le_bytes());
        out.extend_from_slice(&(central.len() as u16).to_le_bytes());
        out.extend_from_slice(&cd_size.to_le_bytes());
        out.extend_from_slice(&cd_start.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        std::fs::write(path, out).unwrap();
    }

    #[test]
    fn document_tools_flow() {
        let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let (dir, _config_dir, _captured, _stub_port) = fixture();
        let ws = dir.to_string_lossy().replace('\\', "/");
        std::fs::write(dir.join("notes.md"), "falcon notes content\nsecond line\n").unwrap();
        let docx_xml = "<?xml version=\"1.0\" encoding=\"UTF-8\"?><w:document xmlns:w=\"http://schemas.openxmlformats.org/wordprocessingml/2006/main\"><w:body><w:p><w:r><w:t>Quarterly falcon report</w:t></w:r></w:p><w:p><w:r><w:t>Second paragraph here</w:t></w:r></w:p></w:body></w:document>";
        write_stored_zip(
            &dir.join("report.docx"),
            &[("word/document.xml", docx_xml.as_bytes())],
        );
        write_stored_zip(
            &dir.join("data.xlsx"),
            &[
                (
                    "xl/workbook.xml",
                    b"<workbook><sheets><sheet name=\"Data\" sheetId=\"1\" r:id=\"rId1\"/></sheets></workbook>".as_slice(),
                ),
                (
                    "xl/_rels/workbook.xml.rels",
                    b"<Relationships><Relationship Id=\"rId1\" Type=\"x\" Target=\"worksheets/sheet1.xml\"/></Relationships>".as_slice(),
                ),
                (
                    "xl/sharedStrings.xml",
                    b"<sst><si><t>falcon-cell</t></si></sst>".as_slice(),
                ),
                (
                    "xl/worksheets/sheet1.xml",
                    b"<worksheet><sheetData><row r=\"1\"><c r=\"A1\" t=\"s\"><v>0</v></c><c r=\"B1\"><v>42</v></c></row></sheetData></worksheet>".as_slice(),
                ),
            ],
        );
        std::fs::write(
            dir.join("hello.pdf"),
            "%PDF-1.4\n1 0 obj\n<< /Length 44 >>\nstream\nBT /F1 24 Tf 100 700 Td (Hello PDF World) Tj ET\nendstream\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n",
        )
        .unwrap();

        let mut engine = build_engine(include_str!("core.rn")).expect("engine");
        let post = |path: &str, body: Value| {
            let mut headers = auth_headers(serde_json::json!({}));
            headers["x-workspace-path"] = Value::String(ws.clone());
            serde_json::json!({
                "method": "POST",
                "path": path,
                "query": {},
                "headers": headers,
                "body": body.to_string(),
            })
        };
        let init = dispatch(
            &mut engine,
            post("/api/init", serde_json::json!({"workspace": ws})),
        );
        assert_eq!(init["status"], 200, "init: {init}");
        let sid = body_of(&init)["sessionId"].as_str().unwrap().to_string();
        let (sub_id, rx) = subscribe_events(Some(sid.clone()), Some(ws.clone()));
        let assembled_of = |events: &[Value]| -> String {
            events
                .iter()
                .filter(|e| {
                    event_type(e) == "agent_event"
                        && e.pointer("/event/type").and_then(|v| v.as_str()) == Some("text")
                })
                .filter_map(|e| {
                    e.pointer("/event/content")
                        .and_then(|v| v.as_str())
                        .map(|s| s.to_string())
                })
                .collect()
        };
        let completed = |e: &Value| {
            event_type(e) == "chat_turn_status"
                && e.get("state").and_then(|v| v.as_str()) == Some("completed")
        };
        let run_turn = |engine: &mut Engine, message: &str, cmid: &str, expect_approve: bool| -> String {
            let chat_resp = dispatch(
                engine,
                post(
                    "/api/chat",
                    serde_json::json!({
                        "message": message,
                        "sessionId": sid,
                        "clientMessageId": cmid,
                    }),
                ),
            );
            assert_eq!(chat_resp["status"], 200, "chat {cmid}: {chat_resp}");
            if expect_approve {
                let until_perm =
                    collect_events(&rx, 40, |e| event_type(e) == "permission_required");
                let perm = until_perm
                    .iter()
                    .find(|e| event_type(e) == "permission_required")
                    .expect("office_cli must prompt in off mode")
                    .clone();
                let pid = perm["permissionId"].as_str().unwrap().to_string();
                let approve = dispatch(
                    engine,
                    post(
                        "/api/approve",
                        serde_json::json!({"permissionId": pid, "approval": true, "sessionId": sid}),
                    ),
                );
                assert_eq!(approve["status"], 200, "approve: {approve}");
            }
            let events = collect_events(&rx, 40, completed);
            assembled_of(&events)
        };

        assert!(
            run_turn(&mut engine, "read the notes document please", "docflow-001", false)
                .contains("doc-text-ok")
        );
        assert!(
            run_turn(&mut engine, "read the word document please", "docflow-002", false)
                .contains("doc-word-ok")
        );
        assert!(
            run_turn(&mut engine, "read the excel document please", "docflow-003", false)
                .contains("doc-excel-ok")
        );
        assert!(
            run_turn(&mut engine, "read the pdf document please", "docflow-004", false)
                .contains("doc-pdf-ok")
        );
        assert!(
            run_turn(&mut engine, "run officecli help please", "docflow-005", true)
                .contains("officecli-missing-ok")
        );
        unsubscribe_events(sub_id);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn pdf_tools_flow() {
        let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let (dir, _config_dir, _captured, _stub_port) = fixture();
        let ws = dir.to_string_lossy().replace('\\', "/");
        let pdf_bytes = "%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n4 0 obj\n<< /Length 44 >>\nstream\nBT /F1 24 Tf 100 700 Td (Hello PDF World) Tj ET\nendstream\nendobj\n5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\ntrailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n0\n%%EOF\n";
        std::fs::write(dir.join("hello.pdf"), pdf_bytes).unwrap();

        let mut engine = build_engine(include_str!("core.rn")).expect("engine");
        let post = |path: &str, body: Value| {
            let mut headers = auth_headers(serde_json::json!({}));
            headers["x-workspace-path"] = Value::String(ws.clone());
            serde_json::json!({
                "method": "POST",
                "path": path,
                "query": {},
                "headers": headers,
                "body": body.to_string(),
            })
        };
        let init = dispatch(
            &mut engine,
            post("/api/init", serde_json::json!({"workspace": ws})),
        );
        assert_eq!(init["status"], 200, "init: {init}");
        let sid = body_of(&init)["sessionId"].as_str().unwrap().to_string();
        let (sub_id, rx) = subscribe_events(Some(sid.clone()), Some(ws.clone()));
        let assembled_of = |events: &[Value]| -> String {
            events
                .iter()
                .filter(|e| {
                    event_type(e) == "agent_event"
                        && e.pointer("/event/type").and_then(|v| v.as_str()) == Some("text")
                })
                .filter_map(|e| {
                    e.pointer("/event/content")
                        .and_then(|v| v.as_str())
                        .map(|s| s.to_string())
                })
                .collect()
        };
        let completed = |e: &Value| {
            event_type(e) == "chat_turn_status"
                && e.get("state").and_then(|v| v.as_str()) == Some("completed")
        };
        let run_turn = |engine: &mut Engine, message: &str, cmid: &str, expect_approve: bool| -> String {
            let chat_resp = dispatch(
                engine,
                post(
                    "/api/chat",
                    serde_json::json!({
                        "message": message,
                        "sessionId": sid,
                        "clientMessageId": cmid,
                    }),
                ),
            );
            assert_eq!(chat_resp["status"], 200, "chat {cmid}: {chat_resp}");
            if expect_approve {
                let until_perm =
                    collect_events(&rx, 40, |e| event_type(e) == "permission_required");
                let perm = until_perm
                    .iter()
                    .find(|e| event_type(e) == "permission_required")
                    .expect("pdf write must prompt in off mode")
                    .clone();
                let pid = perm["permissionId"].as_str().unwrap().to_string();
                let approve = dispatch(
                    engine,
                    post(
                        "/api/approve",
                        serde_json::json!({"permissionId": pid, "approval": true, "sessionId": sid}),
                    ),
                );
                assert_eq!(approve["status"], 200, "approve: {approve}");
            }
            let events = collect_events(&rx, 40, completed);
            assembled_of(&events)
        };

        assert!(
            run_turn(&mut engine, "inspect the pdf please", "pdfflow-001", false)
                .contains("pdf-inspected-ok")
        );
        assert!(
            run_turn(&mut engine, "extract the pdf text please", "pdfflow-002", false)
                .contains("doc-pdf-ok")
        );
        assert!(
            run_turn(&mut engine, "rotate the pdf please", "pdfflow-003", true)
                .contains("pdf-edited-ok")
        );
        let rotated = std::fs::read_to_string(dir.join("rotated.pdf"))
            .expect("rotated.pdf written");
        assert!(
            rotated.contains("/Rotate 90"),
            "rotated output must carry /Rotate 90"
        );
        let split_out = run_turn(&mut engine, "split the pdf please", "pdfflow-004", true);
        assert!(
            split_out.contains("pdf-split-ok"),
            "split turn output: {split_out}"
        );
        let part_meta =
            std::fs::metadata(dir.join("part-part-1.pdf")).expect("part-part-1.pdf written");
        assert!(part_meta.len() > 0);
        unsubscribe_events(sub_id);

        let _ = std::fs::remove_dir_all(&dir);
    }

    fn test_crc32(data: &[u8]) -> u32 {
        let mut table = [0u32; 256];
        for n in 0..256u32 {
            let mut c = n;
            for _ in 0..8 {
                c = if c & 1 != 0 { 0xedb88320 ^ (c >> 1) } else { c >> 1 };
            }
            table[n as usize] = c;
        }
        let mut crc: u32 = 0xffff_ffff;
        for &b in data {
            crc = table[((crc ^ b as u32) & 0xff) as usize] ^ (crc >> 8);
        }
        crc ^ 0xffff_ffff
    }

    fn write_tiny_png(path: &std::path::Path) {
        use std::io::Write as _;
        let mut png: Vec<u8> = vec![0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
        let mut chunk = |kind: &[u8; 4], data: &[u8], out: &mut Vec<u8>| {
            out.extend_from_slice(&(data.len() as u32).to_be_bytes());
            out.extend_from_slice(kind);
            out.extend_from_slice(data);
            let mut crc_data: Vec<u8> = Vec::new();
            crc_data.extend_from_slice(kind);
            crc_data.extend_from_slice(data);
            out.extend_from_slice(&test_crc32(&crc_data).to_be_bytes());
        };
        let mut ihdr: Vec<u8> = Vec::new();
        ihdr.extend_from_slice(&2u32.to_be_bytes());
        ihdr.extend_from_slice(&2u32.to_be_bytes());
        ihdr.extend_from_slice(&[8, 2, 0, 0, 0]);
        chunk(b"IHDR", &ihdr, &mut png);
        let raw: Vec<u8> = vec![
            0, 255, 0, 0, 0, 255, 0, //
            0, 0, 0, 255, 255, 255, 0,
        ];
        let mut encoder = flate2::write::ZlibEncoder::new(Vec::new(), flate2::Compression::default());
        encoder.write_all(&raw).unwrap();
        let compressed = encoder.finish().unwrap();
        chunk(b"IDAT", &compressed, &mut png);
        chunk(b"IEND", &[], &mut png);
        std::fs::write(path, png).unwrap();
    }

    #[test]
    fn media_tools_flow() {
        let _guard = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let (dir, _config_dir, _captured, _stub_port) = fixture();
        let ws = dir.to_string_lossy().replace('\\', "/");
        write_tiny_png(&dir.join("tiny.png"));

        let mut engine = build_engine(include_str!("core.rn")).expect("engine");
        let post = |path: &str, body: Value| {
            let mut headers = auth_headers(serde_json::json!({}));
            headers["x-workspace-path"] = Value::String(ws.clone());
            serde_json::json!({
                "method": "POST",
                "path": path,
                "query": {},
                "headers": headers,
                "body": body.to_string(),
            })
        };
        let init = dispatch(
            &mut engine,
            post("/api/init", serde_json::json!({"workspace": ws})),
        );
        assert_eq!(init["status"], 200, "init: {init}");
        let sid = body_of(&init)["sessionId"].as_str().unwrap().to_string();
        let (sub_id, rx) = subscribe_events(Some(sid.clone()), Some(ws.clone()));
        let assembled_of = |events: &[Value]| -> String {
            events
                .iter()
                .filter(|e| {
                    event_type(e) == "agent_event"
                        && e.pointer("/event/type").and_then(|v| v.as_str()) == Some("text")
                })
                .filter_map(|e| {
                    e.pointer("/event/content")
                        .and_then(|v| v.as_str())
                        .map(|s| s.to_string())
                })
                .collect()
        };
        let completed = |e: &Value| {
            event_type(e) == "chat_turn_status"
                && e.get("state").and_then(|v| v.as_str()) == Some("completed")
        };
        let run_turn = |engine: &mut Engine, message: &str, cmid: &str, expect_approve: bool| -> String {
            let chat_resp = dispatch(
                engine,
                post(
                    "/api/chat",
                    serde_json::json!({
                        "message": message,
                        "sessionId": sid,
                        "clientMessageId": cmid,
                    }),
                ),
            );
            assert_eq!(chat_resp["status"], 200, "chat {cmid}: {chat_resp}");
            if expect_approve {
                let until_perm =
                    collect_events(&rx, 40, |e| event_type(e) == "permission_required");
                let perm = until_perm
                    .iter()
                    .find(|e| event_type(e) == "permission_required")
                    .expect("media write must prompt in off mode")
                    .clone();
                let pid = perm["permissionId"].as_str().unwrap().to_string();
                let approve = dispatch(
                    engine,
                    post(
                        "/api/approve",
                        serde_json::json!({"permissionId": pid, "approval": true, "sessionId": sid}),
                    ),
                );
                assert_eq!(approve["status"], 200, "approve: {approve}");
            }
            let events = collect_events(&rx, 40, completed);
            assembled_of(&events)
        };

        assert!(
            run_turn(&mut engine, "inspect the image please", "mediaflow-001", false)
                .contains("inspect-ok")
        );
        assert!(
            run_turn(&mut engine, "show media capabilities please", "mediaflow-002", false)
                .contains("caps-ok")
        );
        assert!(
            run_turn(&mut engine, "plan the conversion please", "mediaflow-003", false)
                .contains("plan-ok")
        );
        let resize_out = run_turn(&mut engine, "resize the image please", "mediaflow-004", true);
        assert!(
            resize_out.contains("resized-ok"),
            "resize turn output: {resize_out}"
        );
        let resized_probe = media_probe(
            &dir.join("resized.png").to_string_lossy().replace('\\', "/"),
            ".png",
        );
        assert_eq!(resized_probe.width, Some(4), "resized width");
        assert_eq!(resized_probe.height, Some(4), "resized height");
        assert!(
            run_turn(&mut engine, "convert the image please", "mediaflow-005", true)
                .contains("converted-ok")
        );
        let jpg_meta =
            std::fs::metadata(dir.join("tiny.jpg")).expect("tiny.jpg written");
        assert!(jpg_meta.len() > 0);
        unsubscribe_events(sub_id);

        let _ = std::fs::remove_dir_all(&dir);
    }
}
