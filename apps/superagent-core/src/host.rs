//! Host natives exposed to the Core Rune script (`core.rn`).
//!
//! The script owns all routing/application logic; Rust provides only what
//! Rune cannot do itself: SQLite access (`db_query`), filesystem reads, path
//! resolution, the clock, and small string/JSON helpers. This mirrors the
//! host split proven by the Rune attach client (`apps/superagent-attach`).

use rune::{Context, Module, Source, Sources, Vm};
use rusqlite::{params_from_iter, types::Value as SqlValue, Connection, OpenFlags};
use serde_json::{Map, Value};
use std::io::{self, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

#[derive(Clone)]
pub struct CoreConfig {
    pub config_dir: String,
    pub db_path: String,
    pub port: i64,
    pub version: String,
}

struct HostState {
    config: Option<CoreConfig>,
    args: Vec<String>,
}

static STATE: OnceLock<Mutex<HostState>> = OnceLock::new();

fn state() -> &'static Mutex<HostState> {
    STATE.get_or_init(|| {
        Mutex::new(HostState {
            config: None,
            args: Vec::new(),
        })
    })
}

pub fn configure(config: CoreConfig, argv: Vec<String>) {
    let mut guard = state().lock().unwrap();
    guard.config = Some(config);
    guard.args = argv;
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

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex as StdMutex;

    // Host state and the VM are process-global; serialize script tests.
    static RUN_LOCK: StdMutex<()> = StdMutex::new(());

    fn fixture() -> (PathBuf, String) {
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
        let config_dir = dir.to_string_lossy().replace('\\', "/");
        let db_path = dir.join("history.db");
        let conn = Connection::open(&db_path).unwrap();
        conn.execute_batch(
            "CREATE TABLE sessions (
               id TEXT PRIMARY KEY, file_path TEXT NOT NULL, display_name TEXT NOT NULL,
               message_count INTEGER NOT NULL DEFAULT 0, last_modified INTEGER NOT NULL,
               preview TEXT NOT NULL DEFAULT '', working_directory TEXT,
               active_preset TEXT, workspace_id TEXT, first_chat TEXT, last_chat TEXT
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
        let model_config = serde_json::json!({
            "providers": [
                {"id": "enc-prov", "name": "Enc", "apiKey": "enc:v1:AwMDAwMDAwMDAwMD1WsuyfvzYf5rM6FXmSA03VaVjnM2STcsDiU7KIAyhjXU", "custom": 1},
                {"id": "plain-prov", "apiKey": "sk-livekey123456"},
                {"id": "short-prov", "apiKey": "abc"},
                {"id": "nokey-prov"}
            ],
            "presets": {"single": [
                {"name": "P1", "models": {"superagent": {"providerProfileId": "prov-x"}}},
                {"id": "p2", "name": "P2"}
            ]},
            "activePresetId": {"single": "p1"},
            "settings": {
                "concurrencyLimit": 4,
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
            },
            vec![],
        );
        (dir, config_dir)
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
        let (dir, _config_dir) = fixture();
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
        let (dir, _config_dir) = fixture();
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
        let (dir, _config_dir) = fixture();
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
        assert_eq!(providers.len(), 4);
        assert_eq!(providers[0]["apiKey"], "sk-pla...ey99");
        assert_eq!(providers[0]["custom"], 1);
        assert_eq!(providers[1]["apiKey"], "sk-liv...3456");
        assert_eq!(providers[2]["apiKey"], "***");
        assert_eq!(providers[3]["apiKey"], "");

        // Presets: id synthesized from name; active ids derived.
        let presets = body["presets"]["single"].as_array().unwrap();
        assert_eq!(presets.len(), 2);
        assert_eq!(presets[0]["id"], "P1");
        assert_eq!(presets[1]["id"], "p2");
        assert_eq!(body["activePresetId"]["single"], "p1");
        assert_eq!(body["activeProviderProfileId"], "prov-x");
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
}
