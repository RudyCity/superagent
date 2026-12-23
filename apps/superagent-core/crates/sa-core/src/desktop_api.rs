//! Unified native handler for SuperAgent Tray `/api/desktop/*` and
//! `/api/lifecycle/action` routes.
//!
//! Uses real local JSON/JSONL stores, real OS window enumeration
//! (`desktop_tools::desk_list_windows_raw`), real child-process management
//! for Tray Terminal Tasks, and exact HMAC-SHA256 verification for
//! operator-signed mutations. Subsystems genuinely absent in the native
//! Rust Core (screen-capture streaming, CDP replay control, remote HTTPS
//! gateway, physical LAN pairing daemon, OS thread suspend/resume, live
//! Muse WSS owner) fail closed with HTTP 501 `NOT_SUPPORTED_IN_NATIVE_CORE`
//! rather than returning fake successes.

use std::collections::HashMap;
use std::fs::{self, OpenOptions};
use std::io::{Read, Write};
use std::net::{IpAddr, Ipv4Addr, SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use crate::host::{current_config, home_dir};
use crate::rune_natives::{now_ms_i64, rand_bytes};

const MAX_LOG_TAIL_BYTES: u64 = 64 * 1024;
const CHALLENGE_TTL: Duration = Duration::from_secs(120);

fn hex_encode(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn config_dir() -> PathBuf {
    PathBuf::from(current_config().config_dir)
}

fn tcp_loopback_open(port: u16) -> bool {
    if port == 0 {
        return false;
    }
    let addr = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), port);
    TcpStream::connect_timeout(&addr, Duration::from_millis(120)).is_ok()
}

fn read_json_file(dir: &Path, name: &str) -> Option<Value> {
    let bytes = fs::read(dir.join(name)).ok()?;
    serde_json::from_slice(&bytes).ok()
}

fn write_json_atomic(dir: &Path, name: &str, value: &Value) -> Result<(), String> {
    fs::create_dir_all(dir).map_err(|e| format!("create_dir_all failed: {e}"))?;
    let target = dir.join(name);
    if target.is_file() {
        let _ = fs::copy(&target, dir.join(format!("{name}.bak")));
    }
    let tmp = dir.join(format!(".{name}.{}.{}.tmp", std::process::id(), now_ms_i64()));
    let encoded = serde_json::to_vec_pretty(value).map_err(|e| format!("encode failed: {e}"))?;
    let mut f = fs::File::create(&tmp).map_err(|e| format!("create temp failed: {e}"))?;
    f.write_all(&encoded).map_err(|e| format!("write temp failed: {e}"))?;
    let _ = f.sync_all();
    drop(f);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600));
    }
    if let Err(err) = fs::rename(&tmp, &target) {
        let _ = fs::remove_file(&tmp);
        return Err(format!("rename failed: {err}"));
    }
    Ok(())
}

fn append_jsonl(dir: &Path, name: &str, entry: &Value) {
    let _ = fs::create_dir_all(dir);
    let path = dir.join(name);
    if let Ok(mut f) = OpenOptions::new().create(true).append(true).open(path) {
        let _ = writeln!(f, "{}", entry);
    }
}

fn read_tail_lines(path: &Path, max_bytes: u64) -> Vec<String> {
    let Ok(mut f) = fs::File::open(path) else {
        return Vec::new();
    };
    let Ok(meta) = f.metadata() else {
        return Vec::new();
    };
    let len = meta.len();
    let start = len.saturating_sub(max_bytes);
    if start > 0 {
        use std::io::Seek;
        let _ = f.seek(std::io::SeekFrom::Start(start));
    }
    let mut buf = Vec::new();
    if f.read_to_end(&mut buf).is_err() {
        return Vec::new();
    }
    let text = String::from_utf8_lossy(&buf);
    let mut lines: Vec<String> = text.lines().map(|l| l.to_string()).collect();
    if start > 0 && !lines.is_empty() {
        lines.remove(0);
    }
    lines
}

fn hmac_sha256_hex(key: &[u8], message: &[u8]) -> String {
    let mut k = [0u8; 64];
    if key.len() > 64 {
        let hashed = Sha256::digest(key);
        k[..hashed.len()].copy_from_slice(&hashed);
    } else {
        k[..key.len()].copy_from_slice(key);
    }
    let mut ipad = [0x36u8; 64];
    let mut opad = [0x5cu8; 64];
    for i in 0..64 {
        ipad[i] ^= k[i];
        opad[i] ^= k[i];
    }
    let mut inner = Sha256::new();
    inner.update(ipad);
    inner.update(message);
    let inner_hash = inner.finalize();
    let mut outer = Sha256::new();
    outer.update(opad);
    outer.update(inner_hash);
    hex_encode(&outer.finalize())
}

fn ct_eq(a: &str, b: &str) -> bool {
    if a.len() != b.len() {
        return false;
    }
    a.bytes()
        .zip(b.bytes())
        .fold(0u8, |acc, (x, y)| acc | (x ^ y))
        == 0
}

fn parse_query(query: &str) -> HashMap<String, String> {
    let mut out = HashMap::new();
    let trimmed = query.trim();
    if trimmed.starts_with('{') {
        if let Ok(Value::Object(map)) = serde_json::from_str::<Value>(trimmed) {
            for (k, v) in map {
                let s = match v {
                    Value::String(s) => s,
                    Value::Bool(b) => b.to_string(),
                    Value::Number(n) => n.to_string(),
                    _ => continue,
                };
                out.insert(k, s);
            }
            return out;
        }
    }
    for pair in trimmed.trim_start_matches('?').split('&') {
        if pair.is_empty() {
            continue;
        }
        if let Some((k, v)) = pair.split_once('=') {
            out.insert(k.to_string(), percent_decode(v));
        }
    }
    out
}

fn percent_decode(s: &str) -> String {
    let mut out = Vec::with_capacity(s.len());
    let bytes = s.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Ok(hex_str) = std::str::from_utf8(&bytes[i + 1..i + 3]) {
                if let Ok(val) = u8::from_str_radix(hex_str, 16) {
                    out.push(val);
                    i += 3;
                    continue;
                }
            }
        } else if bytes[i] == b'+' {
            out.push(b' ');
            i += 1;
            continue;
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).to_string()
}

fn ok_resp(body: Value) -> (u16, String) {
    (200, body.to_string())
}

fn err_resp(status: u16, code: &str, message: impl Into<String>) -> (u16, String) {
    (
        status,
        json!({
            "success": false,
            "error": code,
            "code": code,
            "message": message.into(),
        })
        .to_string(),
    )
}

fn not_supported(feature: &str) -> (u16, String) {
    err_resp(
        501,
        "NOT_SUPPORTED_IN_NATIVE_CORE",
        format!("{feature} is not yet implemented in the native Rust Core."),
    )
}

fn parse_body(body_text: &str) -> Value {
    if body_text.trim().is_empty() {
        return json!({});
    }
    serde_json::from_str(body_text).unwrap_or_else(|_| json!({}))
}

fn redact_value(val: &Value) -> Value {
    match val {
        Value::Object(map) => {
            let mut out = serde_json::Map::new();
            for (k, v) in map {
                let low = k.to_ascii_lowercase();
                if low.contains("token")
                    || low.contains("secret")
                    || low.contains("password")
                    || low.contains("nonce")
                    || low.contains("authorization")
                {
                    out.insert(k.clone(), Value::String("[redacted]".into()));
                } else {
                    out.insert(k.clone(), redact_value(v));
                }
            }
            Value::Object(out)
        }
        Value::Array(arr) => Value::Array(arr.iter().map(redact_value).collect()),
        other => other.clone(),
    }
}

// ---------------------------------------------------------------------------
// Project operator challenge cache (single-use, 120s TTL)
// ---------------------------------------------------------------------------

static PROJECT_CHALLENGES: OnceLock<Mutex<HashMap<String, Instant>>> = OnceLock::new();

fn project_challenges() -> &'static Mutex<HashMap<String, Instant>> {
    PROJECT_CHALLENGES.get_or_init(|| Mutex::new(HashMap::new()))
}

fn issue_project_challenge() -> String {
    let nonce = hex_encode(&rand_bytes(24)); // 48 hex chars
    if let Ok(mut map) = project_challenges().lock() {
        let now = Instant::now();
        map.retain(|_, exp| *exp > now);
        if map.len() > 64 {
            map.clear();
        }
        map.insert(nonce.clone(), now + CHALLENGE_TTL);
    }
    nonce
}

fn consume_project_challenge(nonce: &str) -> bool {
    if nonce.len() != 48 || !nonce.bytes().all(|b| b.is_ascii_hexdigit()) {
        return false;
    }
    let Ok(mut map) = project_challenges().lock() else {
        return false;
    };
    let now = Instant::now();
    map.retain(|_, exp| *exp > now);
    map.remove(nonce).is_some()
}

fn load_operator_key(dir: &Path) -> Option<[u8; 32]> {
    let raw = fs::read_to_string(dir.join(".mcp-project-operator.key")).ok()?;
    let trimmed = raw.trim();
    if trimmed.len() != 64 || !trimmed.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    let mut key = [0u8; 32];
    for (i, slot) in key.iter_mut().enumerate() {
        *slot = u8::from_str_radix(&trimmed[i * 2..i * 2 + 2], 16).ok()?;
    }
    Some(key)
}

// ---------------------------------------------------------------------------
// Tray Terminal Background Tasks
// ---------------------------------------------------------------------------

struct TerminalTask {
    id: String,
    command: String,
    pid: u32,
    started_at: i64,
    ended_at: Option<i64>,
    exit_code: Option<i32>,
    status: String,
    log_path: PathBuf,
    child: Option<Child>,
}

impl TerminalTask {
    fn refresh(&mut self) {
        if let Some(child) = self.child.as_mut() {
            if let Ok(Some(st)) = child.try_wait() {
                self.exit_code = st.code();
                self.ended_at = Some(now_ms_i64());
                self.status = if st.success() { "exited" } else { "failed" }.to_string();
                self.child = None;
            }
        }
    }

    fn to_json(&self) -> Value {
        json!({
            "taskId": self.id,
            "id": self.id,
            "command": self.command,
            "pid": self.pid,
            "startedAt": self.started_at,
            "endedAt": self.ended_at,
            "exitCode": self.exit_code,
            "status": self.status,
            "running": self.status == "running",
        })
    }
}

static TERMINAL_TASKS: OnceLock<Mutex<HashMap<String, TerminalTask>>> = OnceLock::new();

fn terminal_tasks() -> &'static Mutex<HashMap<String, TerminalTask>> {
    TERMINAL_TASKS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn new_terminal_task_id() -> String {
    // Matches Tray validator: starts with "term-bg-", len 15, lowercase alnum suffix (7 chars).
    const CHARS: &[u8] = b"abcdefghijklmnopqrstuvwxyz0123456789";
    let bytes = rand_bytes(7);
    let suffix: String = bytes
        .iter()
        .map(|b| CHARS[(*b as usize) % CHARS.len()] as char)
        .collect();
    format!("term-bg-{suffix}")
}

fn handle_terminal_tasks(query: &HashMap<String, String>) -> (u16, String) {
    let running_only = query
        .get("runningOnly")
        .is_some_and(|v| v == "true" || v == "1");
    let search = query
        .get("search")
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    let Ok(mut map) = terminal_tasks().lock() else {
        return err_resp(500, "TERMINAL_LOCK_FAILED", "Terminal task store unavailable.");
    };
    let mut running_count = 0usize;
    let mut tasks = Vec::new();
    for task in map.values_mut() {
        task.refresh();
        if task.status == "running" {
            running_count += 1;
        }
        if running_only && task.status != "running" {
            continue;
        }
        if !search.is_empty()
            && !task.command.to_ascii_lowercase().contains(&search)
            && !task.id.to_ascii_lowercase().contains(&search)
        {
            continue;
        }
        tasks.push(task.to_json());
    }
    let total_count = map.len();
    tasks.sort_by_key(|v| std::cmp::Reverse(v["startedAt"].as_i64().unwrap_or(0)));
    ok_resp(json!({
        "success": true,
        "tasks": tasks,
        "runningCount": running_count,
        "totalCount": total_count,
    }))
}

fn handle_terminal_presets(dir: &Path) -> (u16, String) {
    let presets = read_json_file(dir, "terminal-presets.json")
        .and_then(|v| v.get("presets").cloned().or(Some(v)))
        .filter(Value::is_array)
        .unwrap_or_else(|| json!([]));
    ok_resp(json!({
        "success": true,
        "presets": presets,
    }))
}

fn handle_terminal_launch(dir: &Path, body: &Value) -> (u16, String) {
    let mut cmd_str = body
        .get("command")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    if cmd_str.is_empty() {
        if let Some(preset_name) = body.get("presetName").and_then(Value::as_str) {
            if let Some(presets) = read_json_file(dir, "terminal-presets.json")
                .and_then(|v| v.get("presets").and_then(Value::as_array).cloned())
            {
                if let Some(found) = presets.iter().find(|p| {
                    p.get("name").and_then(Value::as_str) == Some(preset_name)
                }) {
                    cmd_str = found
                        .get("command")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .trim()
                        .to_string();
                }
            }
        }
    }
    if cmd_str.is_empty() || cmd_str.len() > 2048 {
        return err_resp(400, "INVALID_TERMINAL_COMMAND", "Command is required (1-2048 chars).");
    }
    let task_id = new_terminal_task_id();
    let logs_dir = dir.join("terminal-logs");
    let _ = fs::create_dir_all(&logs_dir);
    let log_path = logs_dir.join(format!("{task_id}.log"));
    let Ok(stdout_file) = fs::File::create(&log_path) else {
        return err_resp(500, "TERMINAL_LOG_CREATE_FAILED", "Could not create task log file.");
    };
    let stderr_file = stdout_file.try_clone().ok();
    let mut cmd = if cfg!(windows) {
        let mut c = Command::new("cmd");
        c.args(["/C", &cmd_str]);
        c
    } else {
        let mut c = Command::new("sh");
        c.args(["-c", &cmd_str]);
        c
    };
    cmd.stdin(Stdio::null())
        .stdout(Stdio::from(stdout_file))
        .stderr(stderr_file.map(Stdio::from).unwrap_or_else(Stdio::null));
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    let child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            return err_resp(500, "TERMINAL_SPAWN_FAILED", format!("Failed to spawn command: {e}"));
        }
    };
    let pid = child.id();
    let task = TerminalTask {
        id: task_id.clone(),
        command: cmd_str,
        pid,
        started_at: now_ms_i64(),
        ended_at: None,
        exit_code: None,
        status: "running".into(),
        log_path,
        child: Some(child),
    };
    let snapshot = task.to_json();
    if let Ok(mut map) = terminal_tasks().lock() {
        map.insert(task_id, task);
    }
    ok_resp(json!({
        "success": true,
        "task": snapshot,
    }))
}

fn handle_terminal_kill(body: &Value) -> (u16, String) {
    let task_id = body
        .get("taskId")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let Ok(mut map) = terminal_tasks().lock() else {
        return err_resp(500, "TERMINAL_LOCK_FAILED", "Terminal task store unavailable.");
    };
    let Some(task) = map.get_mut(task_id) else {
        return err_resp(404, "TERMINAL_TASK_NOT_FOUND", "Terminal task not found.");
    };
    task.refresh();
    if let Some(mut child) = task.child.take() {
        let _ = child.kill();
        let _ = child.wait();
        task.status = "killed".into();
        task.ended_at = Some(now_ms_i64());
    }
    ok_resp(json!({
        "success": true,
        "task": task.to_json(),
    }))
}

fn handle_terminal_logs(query: &HashMap<String, String>) -> (u16, String) {
    let task_id = query.get("taskId").map(String::as_str).unwrap_or("");
    let Ok(mut map) = terminal_tasks().lock() else {
        return err_resp(500, "TERMINAL_LOCK_FAILED", "Terminal task store unavailable.");
    };
    let Some(task) = map.get_mut(task_id) else {
        return err_resp(404, "TERMINAL_TASK_NOT_FOUND", "Terminal task not found.");
    };
    task.refresh();
    let lines = read_tail_lines(&task.log_path, MAX_LOG_TAIL_BYTES);
    ok_resp(json!({
        "success": true,
        "taskId": task.id,
        "status": task.status,
        "logs": lines.join("\n"),
        "lines": lines,
    }))
}

fn handle_terminal_prune() -> (u16, String) {
    let Ok(mut map) = terminal_tasks().lock() else {
        return err_resp(500, "TERMINAL_LOCK_FAILED", "Terminal task store unavailable.");
    };
    let mut removed = 0usize;
    let keys: Vec<String> = map
        .iter_mut()
        .filter_map(|(k, t)| {
            t.refresh();
            if t.status != "running" {
                Some(k.clone())
            } else {
                None
            }
        })
        .collect();
    for k in keys {
        if let Some(task) = map.remove(&k) {
            let _ = fs::remove_file(&task.log_path);
            removed += 1;
        }
    }
    ok_resp(json!({
        "success": true,
        "removed": removed,
    }))
}

// ---------------------------------------------------------------------------
// Access Manager Mutations (requests, direct-grant, signed projects/mutate)
// ---------------------------------------------------------------------------

fn mutate_request_status(
    dir: &Path,
    request_id: &str,
    new_status: &str,
    reason: Option<&str>,
    capabilities: Option<&Value>,
) -> (u16, String) {
    if request_id.is_empty() || request_id.len() > 96 {
        return err_resp(400, "INVALID_REQUEST_ID", "Invalid requestId.");
    }
    let mut store = read_json_file(dir, "project-access-requests.json")
        .unwrap_or_else(|| json!({ "requests": [] }));
    let Some(arr) = store.get_mut("requests").and_then(Value::as_array_mut) else {
        return err_resp(500, "ACCESS_STORE_INVALID", "project-access-requests.json malformed.");
    };
    let Some(req) = arr
        .iter_mut()
        .find(|item| item.get("requestId").and_then(Value::as_str) == Some(request_id) || item.get("id").and_then(Value::as_str) == Some(request_id))
    else {
        return err_resp(404, "ACCESS_REQUEST_NOT_FOUND", "Access request not found.");
    };
    let now = now_ms_i64();
    let req_obj = req.as_object_mut().unwrap();
    req_obj.insert("status".into(), Value::String(new_status.into()));
    req_obj.insert("updatedAt".into(), json!(now));
    if let Some(r) = reason {
        req_obj.insert("reason".into(), Value::String(r.into()));
    }
    if let Some(caps) = capabilities {
        req_obj.insert("capabilities".into(), caps.clone());
    }
    let req_snapshot = req.clone();
    if let Err(e) = write_json_atomic(dir, "project-access-requests.json", &store) {
        return err_resp(500, "ACCESS_WRITE_FAILED", e);
    }

    // Mirror approval/revocation into project-access.json grants.
    if new_status == "approved" || new_status == "revoked" {
        let mut grants_store = read_json_file(dir, "project-access.json")
            .unwrap_or_else(|| json!({ "grants": [] }));
        if !grants_store.get("grants").is_some_and(Value::is_array) {
            grants_store["grants"] = json!([]);
        }
        let grants = grants_store["grants"].as_array_mut().unwrap();
        if new_status == "approved" {
            let grant_id = format!("grant_{request_id}");
            let entry = json!({
                "grantId": grant_id,
                "requestId": request_id,
                "identityHandle": req_snapshot.get("identityHandle").cloned().unwrap_or(Value::Null),
                "projectId": req_snapshot.get("projectId").cloned().unwrap_or(Value::Null),
                "capabilities": capabilities.cloned().or_else(|| req_snapshot.get("capabilities").cloned()).unwrap_or_else(|| json!([])),
                "status": "active",
                "grantedAt": now,
                "source": "native-core-operator",
            });
            if let Some(existing) = grants.iter_mut().find(|g| g.get("requestId").and_then(Value::as_str) == Some(request_id)) {
                *existing = entry;
            } else {
                grants.push(entry);
            }
        } else {
            for g in grants.iter_mut() {
                if g.get("requestId").and_then(Value::as_str) == Some(request_id) {
                    if let Some(obj) = g.as_object_mut() {
                        obj.insert("status".into(), Value::String("revoked".into()));
                        obj.insert("revokedAt".into(), json!(now));
                    }
                }
            }
        }
        let _ = write_json_atomic(dir, "project-access.json", &grants_store);
    }

    append_jsonl(
        dir,
        "desktop-access-audit.jsonl",
        &json!({
            "timestamp": now,
            "action": format!("access.request.{new_status}"),
            "requestId": request_id,
            "reason": reason,
            "source": "native-core",
        }),
    );
    ok_resp(json!({
        "success": true,
        "request": req_snapshot,
    }))
}

fn handle_direct_grant(dir: &Path, body: &Value) -> (u16, String) {
    let identity = body
        .get("identityHandle")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let project_id = body
        .get("projectId")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let caps = body.get("capabilities").cloned().unwrap_or_else(|| json!([]));
    if identity.is_empty() || project_id.is_empty() || project_id == "mcp-connection" {
        return err_resp(
            400,
            "INVALID_GRANT_TARGET",
            "Valid identityHandle and non-mcp-connection projectId are required.",
        );
    }
    let now = now_ms_i64();
    let mut store =
        read_json_file(dir, "project-access.json").unwrap_or_else(|| json!({ "grants": [] }));
    if !store.get("grants").is_some_and(Value::is_array) {
        store["grants"] = json!([]);
    }
    let grant_id = format!("grant_{}", hex_encode(&rand_bytes(8)));
    let entry = json!({
        "grantId": grant_id,
        "identityHandle": identity,
        "projectId": project_id,
        "capabilities": caps,
        "status": "active",
        "grantedAt": now,
        "source": "native-core-direct-grant",
    });
    store["grants"].as_array_mut().unwrap().push(entry.clone());
    if let Err(e) = write_json_atomic(dir, "project-access.json", &store) {
        return err_resp(500, "ACCESS_WRITE_FAILED", e);
    }
    append_jsonl(
        dir,
        "desktop-access-audit.jsonl",
        &json!({
            "timestamp": now,
            "action": "access.direct_grant",
            "grantId": grant_id,
            "identityHandle": identity,
            "projectId": project_id,
            "source": "native-core",
        }),
    );
    ok_resp(json!({
        "success": true,
        "grant": entry,
    }))
}

fn handle_projects_mutate(dir: &Path, body: &Value) -> (u16, String) {
    let Some(payload_text) = body.get("payloadText").and_then(Value::as_str) else {
        return err_resp(400, "MISSING_PAYLOAD", "payloadText is required.");
    };
    let nonce = body
        .get("proof")
        .and_then(|p| p.get("nonce"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let mac = body
        .get("proof")
        .and_then(|p| p.get("mac"))
        .and_then(Value::as_str)
        .unwrap_or("");
    if !consume_project_challenge(nonce) {
        return err_resp(403, "INVALID_OPERATOR_CHALLENGE", "Challenge expired or invalid.");
    }
    let Some(key) = load_operator_key(dir) else {
        return err_resp(403, "OPERATOR_KEY_UNAVAILABLE", "Operator proof key is unavailable.");
    };
    let msg = format!("superagent-project-operator-v1:{nonce}:{payload_text}");
    let expected = hmac_sha256_hex(&key, msg.as_bytes());
    if !ct_eq(&expected, &mac.to_ascii_lowercase()) {
        return err_resp(403, "INVALID_OPERATOR_PROOF", "HMAC proof verification failed.");
    }
    let Ok(payload) = serde_json::from_str::<Value>(payload_text) else {
        return err_resp(400, "INVALID_PROJECT_PAYLOAD", "payloadText is not valid JSON.");
    };
    let action = payload.get("action").and_then(Value::as_str).unwrap_or("");
    let mut store = read_json_file(dir, "projects.json").unwrap_or_else(|| json!({ "projects": [] }));
    if !store.get("projects").is_some_and(Value::is_array) {
        store["projects"] = json!([]);
    }
    let projects = store["projects"].as_array_mut().unwrap();
    let now = now_ms_i64();
    match action {
        "register_project" | "register" => {
            let mut item = payload.get("project").cloned().unwrap_or_else(|| payload.clone());
            if let Some(obj) = item.as_object_mut() {
                obj.insert("updatedAt".into(), json!(now));
                if !obj.contains_key("createdAt") {
                    obj.insert("createdAt".into(), json!(now));
                }
            }
            let pid = item
                .get("id")
                .or_else(|| item.get("projectId"))
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            if pid.is_empty() {
                return err_resp(400, "MISSING_PROJECT_ID", "Project id is required.");
            }
            projects.retain(|p| p.get("id").and_then(Value::as_str) != Some(pid.as_str()));
            projects.push(item.clone());
            if let Err(e) = write_json_atomic(dir, "projects.json", &store) {
                return err_resp(500, "PROJECTS_WRITE_FAILED", e);
            }
            ok_resp(json!({ "success": true, "project": item }))
        }
        "update_project" | "update" => {
            let pid = payload
                .get("projectId")
                .or_else(|| payload.get("id"))
                .and_then(Value::as_str)
                .unwrap_or("");
            let Some(existing) = projects.iter_mut().find(|p| p.get("id").and_then(Value::as_str) == Some(pid)) else {
                return err_resp(404, "PROJECT_NOT_FOUND", "Project not found.");
            };
            if let (Some(dst), Some(src)) = (existing.as_object_mut(), payload.as_object()) {
                for (k, v) in src {
                    if k != "action" && k != "projectId" {
                        dst.insert(k.clone(), v.clone());
                    }
                }
                dst.insert("updatedAt".into(), json!(now));
            }
            let snapshot = existing.clone();
            if let Err(e) = write_json_atomic(dir, "projects.json", &store) {
                return err_resp(500, "PROJECTS_WRITE_FAILED", e);
            }
            ok_resp(json!({ "success": true, "project": snapshot }))
        }
        "remove_project" | "remove" => {
            let pid = payload
                .get("projectId")
                .or_else(|| payload.get("id"))
                .and_then(Value::as_str)
                .unwrap_or("");
            let before = projects.len();
            projects.retain(|p| p.get("id").and_then(Value::as_str) != Some(pid));
            if projects.len() == before {
                return err_resp(404, "PROJECT_NOT_FOUND", "Project not found.");
            }
            if let Err(e) = write_json_atomic(dir, "projects.json", &store) {
                return err_resp(500, "PROJECTS_WRITE_FAILED", e);
            }
            ok_resp(json!({ "success": true, "removedProjectId": pid }))
        }
        _ => err_resp(400, "UNSUPPORTED_PROJECT_ACTION", format!("Unknown action '{action}'.")),
    }
}

// ---------------------------------------------------------------------------
// Connection Logs (real bounded tail from local JSONL audit/event stores)
// ---------------------------------------------------------------------------

pub(crate) fn collect_connection_logs_public(limit: usize) -> Vec<Value> {
    collect_connection_logs(&config_dir(), limit)
}

fn collect_connection_logs(dir: &Path, limit: usize) -> Vec<Value> {
    let mut entries = Vec::new();
    let audit_path = dir.join("desktop-access-audit.jsonl");
    for line in read_tail_lines(&audit_path, MAX_LOG_TAIL_BYTES) {
        if let Ok(val) = serde_json::from_str::<Value>(&line) {
            entries.push(redact_value(&val));
        }
    }
    if let Ok(dir_entries) = fs::read_dir(dir) {
        for entry in dir_entries.flatten().take(64) {
            let name = entry.file_name().to_string_lossy().to_string();
            if name.starts_with("mcp-owner-") && name.ends_with("-events.jsonl") {
                for line in read_tail_lines(&entry.path(), 16 * 1024) {
                    if let Ok(mut val) = serde_json::from_str::<Value>(&line) {
                        if let Some(obj) = val.as_object_mut() {
                            obj.entry("sourceFile").or_insert_with(|| Value::String(name.clone()));
                        }
                        entries.push(redact_value(&val));
                    }
                }
            }
        }
    }
    entries.sort_by_key(|v| {
        std::cmp::Reverse(
            v.get("timestamp")
                .or_else(|| v.get("ts"))
                .and_then(Value::as_i64)
                .unwrap_or(0),
        )
    });
    entries.truncate(limit);
    entries
}

// ---------------------------------------------------------------------------
// Desktop lifecycle console (POST /api/desktop/lifecycle)
// Read-only actions are served from live native probes. Owner-bound Core
// and in-process daemon mutations execute here; every other mutation is
// forwarded over the supervisor control channel (discovery file + bearer)
// to the TS supervisor, which runs the canonical manageServices owner
// protocols. Without a reachable supervisor the forward fails closed
// with 409 and nothing is mutated. Profiles mirror the TS
// lifecycleProfiles defaults and honor the persisted profile file.
// ---------------------------------------------------------------------------

const LIFECYCLE_SERVICES: &[&str] = &[
    "core", "mcp", "transport", "channel_host", "muse", "telegram",
    "vision", "guardian", "daemon", "tray", "rest_tunnel",
    "muse_tunnel", "process_supervisor",
];
const LIFECYCLE_ALLOWLIST: &[&str] = &[
    "core", "mcp", "transport", "channel_host", "muse", "telegram",
    "vision", "guardian", "daemon", "tray", "process_supervisor",
];

fn lifecycle_defaults() -> Vec<Value> {
    let deps: Vec<(&str, Vec<&str>)> = vec![
        ("core", vec![]), ("mcp", vec![]), ("transport", vec!["core"]),
        ("channel_host", vec![]), ("muse", vec!["channel_host"]),
        ("telegram", vec!["channel_host"]), ("vision", vec![]),
        ("guardian", vec!["core"]), ("daemon", vec!["core"]), ("tray", vec![]),
        ("rest_tunnel", vec!["core"]), ("muse_tunnel", vec!["muse"]),
        ("process_supervisor", vec![]),
    ];
    let actions: Vec<(&str, Vec<&str>)> = vec![
        ("core", vec!["status", "start", "restart", "rollback", "drain", "recycle"]),
        ("mcp", vec!["status", "reload", "restart"]),
        ("transport", vec!["status", "start", "stop", "restart"]),
        ("channel_host", vec!["status", "start", "stop", "restart"]),
        ("muse", vec!["status", "start", "stop", "restart"]),
        ("telegram", vec!["status", "start", "stop", "restart"]),
        ("vision", vec!["status", "start", "stop", "restart"]),
        ("guardian", vec!["status", "start", "stop", "restart"]),
        ("daemon", vec!["status", "start", "stop", "restart"]),
        ("tray", vec!["status", "start", "stop", "restart", "upgrade", "rollback", "recycle"]),
        ("rest_tunnel", vec!["status", "stop", "start"]),
        ("muse_tunnel", vec!["status", "stop", "start"]),
        ("process_supervisor", vec!["status", "doctor"]),
    ];
    LIFECYCLE_SERVICES
        .iter()
        .map(|name| {
            let depends_on = deps.iter().find(|(n, _)| n == name).map(|(_, d)| d.clone()).unwrap_or_default();
            let allowed = actions.iter().find(|(n, _)| n == name).map(|(_, a)| a.clone()).unwrap_or_default();
            json!({
                "service": name,
                "startOnBoot": false,
                "autoRecover": false,
                "maxRestartsPerHour": 2,
                "failureThreshold": 3,
                "intervalSeconds": 30,
                "dependsOn": depends_on,
                "allowedActions": allowed,
            })
        })
        .collect()
}

fn lifecycle_profiles(dir: &std::path::Path) -> (String, i64, Vec<Value>) {
    let file = dir.join("lifecycle-service-profiles.json");
    if let Ok(raw) = std::fs::read_to_string(&file) {
        if let Ok(parsed) = serde_json::from_str::<Value>(&raw) {
            if parsed.get("version").and_then(Value::as_i64) == Some(1) {
                if let Some(profiles) = parsed.get("profiles").and_then(Value::as_array) {
                    if profiles.len() == LIFECYCLE_SERVICES.len() {
                        let revision = parsed.get("revision").and_then(Value::as_str).unwrap_or("default").to_string();
                        let updated_at = parsed.get("updatedAt").and_then(Value::as_i64).unwrap_or(0);
                        return (revision, updated_at, profiles.clone());
                    }
                }
            }
        }
    }
    ("default".to_string(), 0, lifecycle_defaults())
}

fn lifecycle_dependency_order(profiles: &[Value]) -> Vec<String> {
    fn visit(
        service: &str,
        by_name: &std::collections::HashMap<String, Vec<String>>,
        states: &mut std::collections::HashMap<String, u8>,
        order: &mut Vec<String>,
    ) {
        match states.get(service).copied().unwrap_or(0) {
            1 => return, // cycle: stop descending (TS threw; native degrades)
            2 => return,
            _ => {}
        }
        states.insert(service.to_string(), 1);
        if let Some(deps) = by_name.get(service) {
            for dep in deps.clone() {
                visit(&dep, by_name, states, order);
            }
        }
        states.insert(service.to_string(), 2);
        order.push(service.to_string());
    }
    let by_name: std::collections::HashMap<String, Vec<String>> = profiles
        .iter()
        .filter_map(|p| {
            let name = p.get("service")?.as_str()?.to_string();
            let deps = p.get("dependsOn").and_then(Value::as_array)
                .map(|a| a.iter().filter_map(|v| v.as_str().map(String::from)).collect())
                .unwrap_or_default();
            Some((name, deps))
        })
        .collect();
    let mut states = std::collections::HashMap::new();
    let mut order = Vec::new();
    for p in profiles {
        if let Some(name) = p.get("service").and_then(Value::as_str) {
            visit(name, &by_name, &mut states, &mut order);
        }
    }
    order
}

fn lifecycle_service_state(name: &str, profiles: &[Value]) -> Value {
    let worker_pid = std::env::var("SUPERAGENT_CORE_WORKER_PID")
        .ok()
        .and_then(|v| v.parse::<i64>().ok())
        .filter(|p| *p > 0)
        .unwrap_or_else(|| i64::from(std::process::id()));
    let current_port = crate::host::current_config().port as u16;
    let (state, owner_pid, verified, port): (&str, Option<i64>, bool, Option<u16>) = match name {
        "core" => ("active", Some(worker_pid), true, Some(current_port)),
        "daemon" => (
            if crate::daemon_exec::scheduler_is_running() { "embedded" } else { "inactive" },
            Some(worker_pid), true, Some(current_port),
        ),
        "process_supervisor" => ("embedded", Some(worker_pid), true, None),
        "guardian" => ("active", None, false, Some(current_port)),
        "tray" | "rest_tunnel" => ("unknown", None, false, None),
        "mcp" => if tcp_loopback_open(8857) { ("active", None, false, Some(8857)) } else { ("inactive", None, false, Some(8857)) },
        "transport" => if tcp_loopback_open(7891) { ("active", None, false, Some(7891)) } else { ("inactive", None, false, Some(7891)) },
        "channel_host" | "muse" | "telegram" => if tcp_loopback_open(7892) { ("active", None, false, Some(7892)) } else { ("inactive", None, false, Some(7892)) },
        "vision" => if tcp_loopback_open(8095) { ("active", None, false, Some(8095)) } else { ("inactive", None, false, Some(8095)) },
        "muse_tunnel" => if tcp_loopback_open(9225) { ("active", None, false, Some(9225)) } else { ("inactive", None, false, Some(9225)) },
        _ => ("unknown", None, false, None),
    };
    let actions = profiles
        .iter()
        .find(|p| p.get("service").and_then(Value::as_str) == Some(name))
        .and_then(|p| p.get("allowedActions").cloned())
        .unwrap_or_else(|| json!([]));
    let mut state_obj = json!({
        "service": name,
        "state": state,
        "port": port,
        "ownerPid": owner_pid,
        "ownershipVerified": verified,
        "actions": actions,
        "reason": "",
    });
    if name == "transport" {
        state_obj["details"] = json!({"backendReady": tcp_loopback_open(current_port)});
    }
    if name == "vision" {
        state_obj["details"] = json!({"modelLoaded": false});
    }
    state_obj
}

/// Public port of the supervised Core deployment this worker belongs to:
/// supervisor-provided env wins, then the request body, then our own port
/// (standalone mode, where supervisor discovery will simply miss).
fn supervisor_public_port(body: &Value) -> i64 {
    std::env::var("SUPERAGENT_CORE_PUBLIC_PORT")
        .ok()
        .and_then(|v| v.parse::<i64>().ok())
        .filter(|p| *p > 0)
        .or_else(|| body.get("port").and_then(Value::as_i64))
        .unwrap_or_else(|| crate::host::current_config().port)
}

fn handle_desktop_lifecycle(dir: &std::path::Path, body: &Value) -> (u16, String) {
    let started = Instant::now();
    let finish = |status: u16, mut payload: Value| -> (u16, String) {
        let duration_ms = started.elapsed().as_millis() as i64;
        let telemetry = json!({
            "durationMs": duration_ms,
            "budgetMs": 6000,
            "exceeded": duration_ms > 6000,
            "overByMs": (duration_ms - 6000).max(0),
        });
        if let Some(data) = payload.get_mut("data").and_then(Value::as_object_mut) {
            data.insert("telemetryBudget".to_string(), telemetry);
        }
        (status, payload.to_string())
    };
    let action = body.get("action").and_then(Value::as_str).unwrap_or("");
    let service = body.get("service").and_then(Value::as_str).unwrap_or("all");
    const READ_ACTIONS: &[&str] = &["status", "inventory", "health", "doctor", "dashboard", "logs", "profile", "watchdog"];
    const MUTATION_ACTIONS: &[&str] = &["configure", "reconcile", "start", "stop", "restart", "upgrade", "rollback", "drain", "reload", "recycle"];
    if service != "all" && !LIFECYCLE_ALLOWLIST.contains(&service) {
        return (409, json!({"success": false, "error": "DESKTOP_LIFECYCLE_SERVICE_NOT_ALLOWLISTED"}).to_string());
    }
    // Owner-bound Core operations delegate to the supervisor control
    // channel (same verified path as the manage_core MCP tool).
    let public_port = supervisor_public_port(body);
    if action == "plan" && service == "core" {
        let target = body.get("targetAction").and_then(Value::as_str).unwrap_or("");
        if !matches!(target, "restart" | "rollback" | "drain") {
            return (409, json!({"success": false, "error": "DESKTOP_LIFECYCLE_PLAN_TARGET_UNSUPPORTED"}).to_string());
        }
        return match crate::lifecycle_tools::core_prepare_lifecycle(target, public_port) {
            Ok(plan) => finish(200, json!({"success": true, "data": plan})),
            Err(error) => (409, json!({"success": false, "error": error}).to_string()),
        };
    }
    if service == "core" && matches!(action, "restart" | "rollback" | "drain") {
        if body.get("confirm") != Some(&Value::Bool(true)) {
            return (409, json!({"success": false, "error": "CORE_CONTROL_CONFIRM_REQUIRED"}).to_string());
        }
        let operation_id = body.get("operationId").and_then(Value::as_str).map(String::from);
        let digest = body.get("expectedBuildDigest").and_then(Value::as_str).map(String::from);
        return match crate::lifecycle_tools::core_control_lifecycle(
            action, public_port, true, operation_id.as_deref(), digest.as_deref(),
        ) {
            Ok(result) => finish(200, json!({"success": true, "data": result})),
            Err(error) => (409, json!({"success": false, "error": error}).to_string()),
        };
    }
    // The embedded scheduler lives in this worker, so daemon start/stop is
    // executed in-process (same state the /api/daemon/* routes mutate).
    if service == "daemon" && matches!(action, "start" | "stop" | "restart") {
        if body.get("confirm") != Some(&Value::Bool(true)) {
            return (409, json!({"success": false, "error": "DAEMON_LIFECYCLE_CONFIRM_REQUIRED"}).to_string());
        }
        match action {
            "start" => { crate::daemon_exec::scheduler_start(crate::rune_natives::core_daemon_cfg()); }
            "stop" => { crate::daemon_exec::scheduler_stop(); }
            _ => {
                if crate::daemon_exec::scheduler_is_running() {
                    crate::daemon_exec::scheduler_stop();
                }
                crate::daemon_exec::scheduler_start(crate::rune_natives::core_daemon_cfg());
            }
        }
        let total_jobs = std::fs::read_to_string(dir.join("daemon-jobs.json"))
            .ok()
            .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
            .and_then(|v| v.as_array().map(|a| a.len()))
            .unwrap_or(0);
        let data = json!({
            "action": action,
            "service": "daemon",
            "changed": true,
            "running": crate::daemon_exec::scheduler_is_running(),
            "activeJobsCount": crate::daemon_exec::scheduler_active_jobs_count(),
            "totalJobsCount": total_jobs,
            "pid": std::env::var("SUPERAGENT_CORE_WORKER_PID")
                .ok()
                .and_then(|v| v.parse::<i64>().ok())
                .filter(|p| *p > 0)
                .unwrap_or_else(|| i64::from(std::process::id())),
        });
        return finish(200, json!({"success": true, "data": data}));
    }
    // Every remaining mutation (including non-Core plans and confirmed
    // watchdog recovery) is owned by a TS-side protocol the supervisor
    // runs: vision/tray spawns and attestation, sidecar and tunnel
    // owners, MCP reload, profile configure, global recycle. Forward the
    // validated-by-supervisor request over the control channel; without
    // a reachable supervisor this fails closed with 409.
    let watchdog_execute = action == "watchdog" && body.get("confirm") == Some(&Value::Bool(true));
    if MUTATION_ACTIONS.contains(&action) || action == "plan" || watchdog_execute {
        let mut forwarded = body.clone();
        if forwarded.get("port").is_none() {
            forwarded["port"] = json!(public_port);
        }
        return match crate::lifecycle_tools::supervisor_forward_json(
            "/service-lifecycle", public_port, &forwarded, 120_000,
        ) {
            Ok(result) => finish(200, json!({"success": true, "data": result})),
            Err(error) => (409, json!({"success": false, "error": error}).to_string()),
        };
    }
    if !READ_ACTIONS.contains(&action) {
        return (400, json!({"success": false, "error": "DESKTOP_LIFECYCLE_ACTION_DENIED"}).to_string());
    }

    let (revision, updated_at, profiles) = lifecycle_profiles(dir);
    let names: Vec<&str> = if service == "all" {
        LIFECYCLE_SERVICES.to_vec()
    } else {
        vec![service]
    };

    let data: Value = match action {
        "profile" => {
            let filtered: Vec<Value> = profiles
                .iter()
                .filter(|p| service == "all" || p.get("service").and_then(Value::as_str) == Some(service))
                .cloned()
                .collect();
            json!({
                "action": action,
                "readOnly": true,
                "revision": revision,
                "updatedAt": updated_at,
                "order": lifecycle_dependency_order(&profiles),
                "profiles": filtered,
            })
        }
        "logs" => json!({
            "action": action,
            "readOnly": true,
            "events": [],
            "lines": collect_connection_logs_public(100).iter().map(|v| Value::String(v.to_string())).collect::<Vec<Value>>(),
            "note": "Bounded metadata only: no tokens, user messages, prompts or raw operation IDs.",
        }),
        "status" | "inventory" => {
            let services: Vec<Value> = names.iter().map(|n| lifecycle_service_state(n, &profiles)).collect();
            json!({
                "action": action,
                "readOnly": true,
                "services": services,
                "note": "Owner-scoped status; no process/tunnel mutation.",
            })
        }
        _ => {
            // health | doctor | dashboard | watchdog
            let all_states: Vec<Value> = LIFECYCLE_SERVICES.iter().map(|n| lifecycle_service_state(n, &profiles)).collect();
            let by_name: std::collections::HashMap<String, Value> = all_states
                .iter()
                .filter_map(|s| s.get("service").and_then(Value::as_str).map(|n| (n.to_string(), s.clone())))
                .collect();
            let states: Vec<Value> = names.iter().filter_map(|n| by_name.get(*n).cloned()).collect();
            let checks: Vec<Value> = states
                .iter()
                .map(|item| {
                    let svc = item.get("service").and_then(Value::as_str).unwrap_or("");
                    let policy = profiles.iter().find(|p| p.get("service").and_then(Value::as_str) == Some(svc));
                    let deps: Vec<Value> = policy
                        .and_then(|p| p.get("dependsOn"))
                        .and_then(Value::as_array)
                        .map(|a| a.iter().filter_map(|d| d.as_str()).map(|dep| {
                            let dep_state = by_name.get(dep);
                            json!({
                                "service": dep,
                                "state": dep_state.and_then(|s| s.get("state")).cloned().unwrap_or(json!("unknown")),
                                "verified": dep_state.and_then(|s| s.get("ownershipVerified")).cloned().unwrap_or(json!(false)),
                            })
                        }).collect())
                        .unwrap_or_default();
                    let blocked = deps.iter().any(|d| {
                        let st = d.get("state").and_then(Value::as_str).unwrap_or("unknown");
                        st != "active" && st != "embedded"
                    });
                    let state_str = item.get("state").and_then(Value::as_str).unwrap_or("unknown");
                    let verified = item.get("ownershipVerified").and_then(Value::as_bool).unwrap_or(false);
                    let available = matches!(state_str, "active" | "embedded" | "degraded");
                    let vision_ready = svc != "vision" || item.pointer("/details/modelLoaded") == Some(&Value::Bool(true));
                    let transport_ready = svc != "transport" || item.pointer("/details/backendReady") == Some(&Value::Bool(true));
                    let ready = matches!(state_str, "active" | "embedded") && !blocked
                        && (verified || svc == "process_supervisor") && vision_ready && transport_ready;
                    let category = if ready {
                        "ready"
                    } else if state_str == "unverified" {
                        "unverified"
                    } else if state_str == "unknown" {
                        "failed"
                    } else if blocked {
                        "blocked"
                    } else if state_str == "degraded" || available {
                        "degraded"
                    } else if state_str == "inactive" && policy.and_then(|p| p.get("startOnBoot")).and_then(Value::as_bool) == Some(false) && policy.and_then(|p| p.get("autoRecover")).and_then(Value::as_bool) == Some(false) {
                        "not_configured"
                    } else if state_str == "inactive" {
                        "inactive"
                    } else {
                        "failed"
                    };
                    let owner_managed = if svc == "core" && verified {
                        json!({"enabled": true, "strategy": "verified_supervisor_rollback_monitor"})
                    } else {
                        json!({"enabled": false, "strategy": null})
                    };
                    json!({
                        "service": svc,
                        "state": state_str,
                        "category": category,
                        "ownerVerified": verified,
                        "alive": available,
                        "ready": ready,
                        "dependsOn": deps,
                        "dependencyBlocked": blocked,
                        "reason": item.get("reason").cloned().unwrap_or(json!("")),
                        "recoveryPolicy": {
                            "enabled": policy.and_then(|p| p.get("autoRecover")).cloned().unwrap_or(json!(false)),
                            "configuredWatchdog": policy.and_then(|p| p.get("autoRecover")).cloned().unwrap_or(json!(false)),
                            "ownerManaged": owner_managed,
                            "threshold": policy.and_then(|p| p.get("failureThreshold")).cloned().unwrap_or(json!(3)),
                            "maxPerHour": policy.and_then(|p| p.get("maxRestartsPerHour")).cloned().unwrap_or(json!(2)),
                        },
                    })
                })
                .collect();
            let count_cat = |cat: &str| checks.iter().filter(|c| c.get("category").and_then(Value::as_str) == Some(cat)).count();
            let mut answer = json!({
                "action": action,
                "readOnly": true,
                "observedAt": now_ms_i64(),
                "services": states,
                "checks": checks,
                "summary": {
                    "total": checks.len(),
                    "ready": count_cat("ready"),
                    "degraded": count_cat("degraded"),
                    "unverified": count_cat("unverified"),
                    "notConfigured": count_cat("not_configured"),
                    "inactive": count_cat("inactive"),
                    "blocked": count_cat("blocked"),
                    "failed": count_cat("failed"),
                    "unavailable": count_cat("failed") + count_cat("unverified"),
                },
                "note": "Monitoring is read-only; configuration does not grant permission to restart a process.",
            });
            if action == "dashboard" {
                if let Value::Object(map) = &mut answer {
                    map.insert("timeline".to_string(), json!([]));
                    map.insert("dependencyOrder".to_string(), json!(lifecycle_dependency_order(&profiles)));
                    map.insert("profileRevision".to_string(), json!(revision));
                }
            }
            answer
        }
    };
    finish(200, json!({"success": true, "data": data}))
}

// ---------------------------------------------------------------------------
// Main Dispatcher
// ---------------------------------------------------------------------------

/// Handle Tray `/api/desktop/*` and `/api/lifecycle/action` routes that are
/// not handled directly by `core.rn`. Returns `Some((http_status, json_body))`
/// when matched, or `None` so `core.rn` can fall through to other routes.
pub fn dispatch(method: &str, path: &str, query_raw: &str, body_text: &str) -> Option<(u16, String)> {
    let dir = config_dir();
    let query = parse_query(query_raw);
    let body = parse_body(body_text);

    match (method, path) {
        // --- System drain / logs / lifecycle ---
        ("POST", "/api/desktop/drain-all") => {
            let scheduler_was_running = crate::daemon_exec::scheduler_stop();
            let mut stopped_tasks = 0usize;
            if let Ok(mut map) = terminal_tasks().lock() {
                for task in map.values_mut() {
                    if let Some(mut child) = task.child.take() {
                        let _ = child.kill();
                        let _ = child.wait();
                        task.status = "killed".into();
                        task.ended_at = Some(now_ms_i64());
                        stopped_tasks += 1;
                    }
                }
            }
            Some(ok_resp(json!({
                "success": true,
                "drained": true,
                "schedulerStopped": scheduler_was_running,
                "stoppedTerminalTasks": stopped_tasks,
                "timestamp": now_ms_i64(),
            })))
        }
        ("GET", "/api/desktop/connection-logs") => {
            let limit = query
                .get("limit")
                .and_then(|s| s.parse::<usize>().ok())
                .unwrap_or(100)
                .clamp(1, 500);
            let logs = collect_connection_logs(&dir, limit);
            Some(ok_resp(json!({
                "success": true,
                "logs": logs,
                "count": logs.len(),
            })))
        }
        ("POST", "/api/desktop/lifecycle") => {
            Some(handle_desktop_lifecycle(&dir, &body))
        }
        ("POST", "/api/lifecycle/action") => {
            let action = body.get("action").and_then(Value::as_str).unwrap_or("");
            match action {
                "" | "status" | "health" | "doctor" | "inventory" => Some(ok_resp(json!({
                    "success": true,
                    "action": action,
                    "mode": "native-core",
                    "pid": std::process::id(),
                    "port": current_config().port,
                    "version": current_config().version,
                    "schedulerRunning": crate::daemon_exec::scheduler_is_running(),
                }))),
                _ => Some(not_supported(&format!("Lifecycle action '{action}'"))),
            }
        }

        // --- Access Manager mutations ---
        ("POST", "/api/desktop/access/requests/approve") => {
            let id = body.get("requestId").and_then(Value::as_str).unwrap_or("");
            Some(mutate_request_status(
                &dir,
                id,
                "approved",
                None,
                body.get("capabilities"),
            ))
        }
        ("POST", "/api/desktop/access/requests/deny") => {
            let id = body.get("requestId").and_then(Value::as_str).unwrap_or("");
            let reason = body.get("reason").and_then(Value::as_str);
            Some(mutate_request_status(&dir, id, "denied", reason, None))
        }
        ("POST", "/api/desktop/access/requests/revoke") => {
            let id = body.get("requestId").and_then(Value::as_str).unwrap_or("");
            Some(mutate_request_status(&dir, id, "revoked", None, None))
        }
        ("POST", "/api/desktop/access/direct-grant") => Some(handle_direct_grant(&dir, &body)),
        ("GET", "/api/desktop/access/projects/challenge") => Some(ok_resp(json!({
            "success": true,
            "nonce": issue_project_challenge(),
            "expiresInMs": CHALLENGE_TTL.as_millis(),
        }))),
        ("POST", "/api/desktop/access/projects/mutate") => Some(handle_projects_mutate(&dir, &body)),

        // --- Desktop UI session requests (backed by desktop_tools::desk_requests) ---
        ("GET", "/api/desktop/ui/session-requests") => {
            let now = now_ms_i64();
            let requests = if let Ok(map) = crate::desktop_tools::desk_requests().lock() {
                map.values()
                    .map(|r| {
                        let status = if r.consumed {
                            "resolved"
                        } else if now > r.expires_at {
                            "expired"
                        } else {
                            "pending"
                        };
                        json!({
                            "requestId": r.request_id,
                            "status": status,
                            "pid": r.pid,
                            "nativeId": r.native_id,
                            "title": r.title,
                            "application": r.application,
                            "accessMode": r.access_mode,
                            "ttlMs": r.ttl_ms,
                            "reason": r.reason,
                            "createdAt": r.created_at,
                            "expiresAt": r.expires_at,
                        })
                    })
                    .collect::<Vec<_>>()
            } else {
                Vec::new()
            };
            Some(ok_resp(json!({ "success": true, "requests": requests })))
        }
        ("POST", "/api/desktop/ui/session-requests/challenge")
        | ("POST", "/api/desktop/ui/session-requests/decision") => {
            Some(not_supported("Desktop UI native session-request challenge/decision"))
        }

        // --- Desktop Live windows + attestation ---
        ("GET", "/api/desktop/live/windows") => {
            match crate::desktop_tools::desk_list_windows_raw() {
                Ok(windows) => Some(ok_resp(json!({ "success": true, "windows": windows }))),
                Err(e) => Some(err_resp(500, "LIVE_WINDOWS_FAILED", e)),
            }
        }
        ("GET", "/api/desktop/live/access-executable") => {
            let path = std::env::current_exe()
                .ok()
                .map(|p| p.to_string_lossy().to_string())
                .unwrap_or_default();
            Some(ok_resp(json!({
                "success": true,
                "pid": std::process::id(),
                "path": path,
            })))
        }
        ("GET", "/api/desktop/live/remote/status") => Some(ok_resp(json!({
            "success": true,
            "running": false,
            "active": false,
            "sessions": [],
            "mode": "native-core",
        }))),
        ("GET", "/api/desktop/live/frame")
        | ("POST", "/api/desktop/live/start")
        | ("POST", "/api/desktop/live/stop")
        | ("POST", "/api/desktop/live/challenge")
        | ("POST", "/api/desktop/live/manage")
        | ("POST", "/api/desktop/live/manage/stop")
        | ("POST", "/api/desktop/live/remote/stop") => {
            Some(not_supported("Desktop Live screen capture/control"))
        }

        // --- Terminal tasks & presets ---
        ("GET", "/api/desktop/terminal/tasks") => Some(handle_terminal_tasks(&query)),
        ("GET", "/api/desktop/terminal/presets") => Some(handle_terminal_presets(&dir)),
        ("POST", "/api/desktop/terminal/launch") => Some(handle_terminal_launch(&dir, &body)),
        ("POST", "/api/desktop/terminal/kill") => Some(handle_terminal_kill(&body)),
        ("GET", "/api/desktop/terminal/logs") => Some(handle_terminal_logs(&query)),
        ("POST", "/api/desktop/terminal/prune") => Some(handle_terminal_prune()),
        ("POST", "/api/desktop/terminal/control") => {
            let action = body.get("action").and_then(Value::as_str).unwrap_or("");
            Some(not_supported(&format!("Terminal task control '{action}' (suspend/resume)")))
        }
        ("GET", "/api/desktop/terminal/external") => Some(ok_resp(json!({
            "success": true,
            "sessions": [],
            "tasks": [],
        }))),
        ("POST", "/api/desktop/terminal/external") => {
            Some(not_supported("External terminal process control"))
        }

        // --- Delegate ---
        ("GET", "/api/desktop/delegate/status") => {
            let paired = dir.join("delegate-auth-token").is_file();
            let running = tcp_loopback_open(17341);
            Some(ok_resp(json!({
                "success": true,
                "running": running,
                "desiredEnabled": paired,
                "paired": paired,
                "port": 17341,
                // Supervisor handover contract (coreDelegateHandover.ts):
                // the native worker does not own the 17341 listener (a
                // separate bridge process does), so it reports no sockets
                // of its own; explicit lifecycle start/stop forwards to
                // the supervisor control channel (below).
                "openSockets": 0,
                "activeProfiles": [],
                "tabs": [],
                "mode": "native-core",
            })))
        }
        ("POST", "/api/desktop/delegate/renew-pair-code") => {
            let code = hex_encode(&rand_bytes(16));
            let token_path = dir.join("delegate-auth-token");
            let _ = fs::create_dir_all(&dir);
            match fs::write(&token_path, format!("{code}\n")) {
                Ok(()) => Some(ok_resp(json!({
                    "success": true,
                    "pairCode": code,
                    "paired": false,
                    "message": "Generated new Delegate pair code.",
                }))),
                Err(e) => Some(err_resp(500, "DELEGATE_PAIR_WRITE_FAILED", e.to_string())),
            }
        }
        ("POST", "/api/desktop/delegate/disconnect") => {
            let _ = fs::remove_file(dir.join("delegate-auth-token"));
            Some(ok_resp(json!({
                "success": true,
                "paired": false,
                "message": "Delegate disconnected and pair token removed.",
            })))
        }
        ("GET", "/api/desktop/delegate/orchestrator") => Some(ok_resp(json!({
            "success": true,
            "running": false,
            "queue": [],
            "workers": [],
            "mode": "native-core",
        }))),
        ("POST", "/api/desktop/delegate/lifecycle") => {
            let action = body.get("action").and_then(Value::as_str).unwrap_or("");
            if !matches!(action, "start" | "stop" | "status") {
                return Some(err_resp(
                    400,
                    "DELEGATE_LIFECYCLE_INVALID_ACTION",
                    "expected start, stop or status",
                ));
            }
            // Ground truth first: whichever process owns 17341 (agent host
            // or supervisor), an already-satisfied start/stop is an
            // idempotent success and must not disturb the other owner.
            let port_open = tcp_loopback_open(17341);
            let local_status = |running: bool| {
                ok_resp(json!({
                    "success": true,
                    "running": running,
                    "port": 17341,
                    "openSockets": 0,
                    "activeProfiles": [],
                    "mode": "native-core",
                }))
            };
            if (action == "start" && port_open) || (action == "stop" && !port_open) {
                return Some(local_status(port_open));
            }
            // Explicit operator start/stop runs in the supervisor process
            // (headless deployments with no agent-host bridge owner) over
            // the control channel. Supervisor handovers never use this
            // route: they are skipped for native workers (mode above).
            let forwarded = json!({ "action": action });
            match crate::lifecycle_tools::supervisor_forward_json(
                "/delegate-lifecycle",
                supervisor_public_port(&body),
                &forwarded,
                10_000,
            ) {
                Ok(st) => {
                    let still_open = tcp_loopback_open(17341);
                    if action == "start" && !still_open {
                        return Some(err_resp(
                            409,
                            "DELEGATE_LISTENER_NOT_READY",
                            "supervisor reported success but 17341 is not listening",
                        ));
                    }
                    if action == "stop" && still_open {
                        return Some(err_resp(
                            409,
                            "DELEGATE_LISTENER_OWNED_ELSEWHERE",
                            "17341 is still listening in another process (agent host)",
                        ));
                    }
                    Some(ok_resp(json!({
                        "success": true,
                        "running": still_open,
                        "port": 17341,
                        "openSockets": st.get("openSockets").and_then(Value::as_i64).unwrap_or(0),
                        "pendingRequests": st.get("pendingRequests").and_then(Value::as_i64).unwrap_or(0),
                        "activeProfiles": st.get("activeProfiles").cloned().unwrap_or(json!([])),
                        "mode": "native-core",
                    })))
                }
                Err(error) => {
                    // Status stays honest without a supervisor: the probe
                    // above already reflects whoever owns the listener.
                    if action == "status" {
                        Some(local_status(port_open))
                    } else {
                        Some(err_resp(409, "DELEGATE_LIFECYCLE_FORWARD_FAILED", error))
                    }
                }
            }
        }
        ("POST", "/api/desktop/delegate/orchestrator") => {
            Some(not_supported("Chrome Delegate multi-tab orchestrator"))
        }

        // --- CDP ---
        ("GET", "/api/desktop/cdp/live") => Some(ok_resp(json!({
            "success": true,
            "running": tcp_loopback_open(9222),
            "events": [],
            "cursor": Value::Null,
            "mode": "native-core",
        }))),
        ("GET", "/api/desktop/cdp/recordings") => Some(ok_resp(json!({
            "success": true,
            "recordings": [],
            "mode": "native-core",
        }))),
        ("POST", "/api/desktop/cdp/preview")
        | ("POST", "/api/desktop/cdp/approval")
        | ("POST", "/api/desktop/cdp/control") => {
            Some(not_supported("CDP browser replay/control"))
        }

        // --- Tray password & remote gateway ---
        ("GET", "/api/desktop/tray-password/status") => {
            let configured = read_json_file(&dir, "tray-password.json")
                .and_then(|v| v.get("hash").and_then(Value::as_str).map(|s| !s.is_empty()))
                .unwrap_or(false);
            Some(ok_resp(json!({
                "success": true,
                "configured": configured,
                "locked": false,
            })))
        }
        ("POST", "/api/desktop/tray-password/set") => {
            let pw = body.get("password").and_then(Value::as_str).unwrap_or("");
            if pw.is_empty() {
                let _ = fs::remove_file(dir.join("tray-password.json"));
                Some(ok_resp(json!({ "success": true, "configured": false })))
            } else {
                let salt = hex_encode(&rand_bytes(16));
                let mut h = Sha256::new();
                h.update(salt.as_bytes());
                h.update(b":");
                h.update(pw.as_bytes());
                let digest = hex_encode(&h.finalize());
                match write_json_atomic(
                    &dir,
                    "tray-password.json",
                    &json!({ "version": 1, "salt": salt, "hash": digest, "updatedAt": now_ms_i64() }),
                ) {
                    Ok(()) => Some(ok_resp(json!({ "success": true, "configured": true }))),
                    Err(e) => Some(err_resp(500, "TRAY_PASSWORD_WRITE_FAILED", e)),
                }
            }
        }
        ("GET", "/api/desktop/tray-remote/status") => {
            let cfg = read_json_file(&dir, "tray-remote.json");
            let port = cfg
                .as_ref()
                .and_then(|v| v.get("port").and_then(Value::as_u64))
                .and_then(|p| u16::try_from(p).ok())
                .unwrap_or(0);
            Some(ok_resp(json!({
                "success": true,
                "running": port >= 1024 && tcp_loopback_open(port),
                "mode": "native-core",
            })))
        }
        ("POST", "/api/desktop/tray-remote/start")
        | ("POST", "/api/desktop/tray-remote/start-quick")
        | ("POST", "/api/desktop/tray-remote/stop") => {
            Some(not_supported("Remote Tray HTTPS gateway"))
        }

        // --- Muse files & telegram settings ---
        ("GET", "/api/desktop/muse-files/status") => {
            let settings = read_json_file(&dir, "muse-files-settings.json").unwrap_or_else(|| json!({}));
            Some(ok_resp(json!({
                "success": true,
                "active": [],
                "history": [],
                "running": false,
                "settings": settings,
            })))
        }
        ("POST", "/api/desktop/muse-files/settings") => {
            let settings = body.get("settings").cloned().unwrap_or_else(|| body.clone());
            match write_json_atomic(&dir, "muse-files-settings.json", &settings) {
                Ok(()) => Some(ok_resp(json!({ "success": true, "settings": settings }))),
                Err(e) => Some(err_resp(500, "MUSE_SETTINGS_WRITE_FAILED", e)),
            }
        }
        ("POST", "/api/desktop/muse-files/start")
        | ("POST", "/api/desktop/muse-files/pause")
        | ("POST", "/api/desktop/muse-files/resume")
        | ("POST", "/api/desktop/muse-files/cancel")
        | ("POST", "/api/desktop/muse-lifecycle") => {
            Some(not_supported("Muse WSS/Telegram transfer owner"))
        }
        ("GET", "/api/desktop/muse-telegram-settings") => {
            let raw = read_json_file(&dir, "muse-telegram-settings.json");
            let configured = raw.is_some();
            let enabled = raw
                .as_ref()
                .and_then(|v| v.get("enabled").and_then(Value::as_bool))
                .unwrap_or(false);
            let token_set = raw
                .as_ref()
                .and_then(|v| v.get("botToken").and_then(Value::as_str))
                .is_some_and(|s| !s.trim().is_empty());
            let ws_token_set = raw
                .as_ref()
                .and_then(|v| v.get("wsToken").and_then(Value::as_str))
                .is_some_and(|s| !s.trim().is_empty());
            Some(ok_resp(json!({
                "success": true,
                "configured": configured,
                "enabled": enabled,
                "botTokenConfigured": token_set,
                "wsTokenConfigured": ws_token_set,
            })))
        }
        ("POST", "/api/desktop/muse-telegram-settings") => {
            let action = body.get("action").and_then(Value::as_str).unwrap_or("save");
            match action {
                "save" => {
                    let mut store = read_json_file(&dir, "muse-telegram-settings.json")
                        .unwrap_or_else(|| json!({}));
                    if let Some(src) = body.get("settings").and_then(Value::as_object) {
                        if let Some(dst) = store.as_object_mut() {
                            for (k, v) in src {
                                dst.insert(k.clone(), v.clone());
                            }
                        }
                    }
                    match write_json_atomic(&dir, "muse-telegram-settings.json", &store) {
                        Ok(()) => Some(ok_resp(json!({
                            "success": true,
                            "configured": true,
                            "message": "Muse Telegram settings saved.",
                        }))),
                        Err(e) => Some(err_resp(500, "MUSE_TELEGRAM_WRITE_FAILED", e)),
                    }
                }
                "regenerate-ws-token" => {
                    let mut store = read_json_file(&dir, "muse-telegram-settings.json")
                        .unwrap_or_else(|| json!({}));
                    store["wsToken"] = Value::String(hex_encode(&rand_bytes(32)));
                    store["updatedAt"] = json!(now_ms_i64());
                    match write_json_atomic(&dir, "muse-telegram-settings.json", &store) {
                        Ok(()) => Some(ok_resp(json!({
                            "success": true,
                            "wsTokenConfigured": true,
                            "message": "Muse WS token rotated.",
                        }))),
                        Err(e) => Some(err_resp(500, "MUSE_TELEGRAM_WRITE_FAILED", e)),
                    }
                }
                _ => Some(not_supported(&format!("Muse Telegram action '{action}'"))),
            }
        }

        // --- LAN controller & support ---
        ("POST", "/api/desktop/lan-controller/status") => {
            let peers = read_json_file(&dir, "lan-paired-devices.json")
                .and_then(|v| v.get("devices").cloned().or(Some(v)))
                .filter(Value::is_array)
                .unwrap_or_else(|| json!([]));
            Some(ok_resp(json!({
                "success": true,
                "running": false,
                "peers": peers,
            })))
        }
        ("POST", "/api/desktop/lan-support") => {
            let action = body.get("action").and_then(Value::as_str).unwrap_or("");
            if action == "list" {
                let devices = read_json_file(&dir, "lan-paired-devices.json")
                    .and_then(|v| v.get("devices").cloned().or(Some(v)))
                    .filter(Value::is_array)
                    .unwrap_or_else(|| json!([]));
                Some(ok_resp(json!({
                    "success": true,
                    "devices": devices,
                })))
            } else {
                Some(not_supported(&format!("LAN support action '{action}'")))
            }
        }
        ("POST", "/api/desktop/lan-controller/challenge")
        | ("POST", "/api/desktop/lan-controller/approve")
        | ("POST", "/api/desktop/lan-controller/revoke") => {
            Some(not_supported("LAN controller physical pairing daemon"))
        }

        // Unused path safety: ensure home_dir import is kept for future parity checks
        _ => {
            let _ = home_dir;
            None
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "sa-desktop-api-{tag}-{}-{}",
            std::process::id(),
            now_ms_i64()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn access_requests_approve_deny_revoke_and_direct_grant() {
        let dir = temp_dir("access");
        write_json_atomic(
            &dir,
            "project-access-requests.json",
            &json!({
                "requests": [
                    { "requestId": "req_1", "identityHandle": "idh_0123456789abcdef", "projectId": "demo", "status": "pending", "capabilities": ["read"] }
                ]
            }),
        )
        .unwrap();

        let (code, raw) = mutate_request_status(&dir, "req_1", "approved", None, Some(&json!(["read", "write"])));
        assert_eq!(code, 200);
        let v: Value = serde_json::from_str(&raw).unwrap();
        assert_eq!(v["request"]["status"], "approved");

        let grants = read_json_file(&dir, "project-access.json").unwrap();
        assert_eq!(grants["grants"].as_array().unwrap().len(), 1);
        assert_eq!(grants["grants"][0]["status"], "active");

        let (code, _) = mutate_request_status(&dir, "req_1", "revoked", None, None);
        assert_eq!(code, 200);
        let grants = read_json_file(&dir, "project-access.json").unwrap();
        assert_eq!(grants["grants"][0]["status"], "revoked");

        let (code, _) = handle_direct_grant(
            &dir,
            &json!({"identityHandle": "idh_0123456789abcdef", "projectId": "mcp-connection", "capabilities": ["read"]}),
        );
        assert_eq!(code, 400);

        let (code, _) = handle_direct_grant(
            &dir,
            &json!({"identityHandle": "idh_0123456789abcdef", "projectId": "my-app", "capabilities": ["read"]}),
        );
        assert_eq!(code, 200);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn projects_mutate_requires_valid_single_use_hmac_challenge() {
        let dir = temp_dir("proj");
        let key_hex = "a1".repeat(32);
        fs::write(dir.join(".mcp-project-operator.key"), &key_hex).unwrap();
        let nonce = issue_project_challenge();
        let payload_text = json!({
            "action": "register_project",
            "project": { "id": "demo-app", "name": "Demo", "path": "/tmp/demo" }
        })
        .to_string();
        let key = load_operator_key(&dir).unwrap();
        let msg = format!("superagent-project-operator-v1:{nonce}:{payload_text}");
        let mac = hmac_sha256_hex(&key, msg.as_bytes());

        let (code, _) = handle_projects_mutate(
            &dir,
            &json!({ "payloadText": payload_text, "proof": { "nonce": nonce, "mac": mac } }),
        );
        assert_eq!(code, 200);
        let saved = read_json_file(&dir, "projects.json").unwrap();
        assert_eq!(saved["projects"][0]["id"], "demo-app");

        // Replay must fail closed (single-use nonce consumed).
        let (replay_code, _) = handle_projects_mutate(
            &dir,
            &json!({ "payloadText": payload_text, "proof": { "nonce": nonce, "mac": mac } }),
        );
        assert_eq!(replay_code, 403);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn connection_logs_redact_secrets_and_terminal_roundtrips() {
        let dir = temp_dir("logs");
        append_jsonl(
            &dir,
            "desktop-access-audit.jsonl",
            &json!({ "timestamp": 123, "action": "test", "secretToken": "TOP_SECRET" }),
        );
        let logs = collect_connection_logs(&dir, 10);
        assert_eq!(logs.len(), 1);
        assert_eq!(logs[0]["secretToken"], "[redacted]");

        let (code, raw) = handle_terminal_launch(&dir, &json!({ "command": "echo hi-desktop-api" }));
        assert_eq!(code, 200);
        let launched: Value = serde_json::from_str(&raw).unwrap();
        let tid = launched["task"]["taskId"].as_str().unwrap().to_string();
        assert!(tid.starts_with("term-bg-") && tid.len() == 15);
        std::thread::sleep(Duration::from_millis(250));
        let (code, log_raw) = handle_terminal_logs(&HashMap::from([("taskId".into(), tid.clone())]));
        assert_eq!(code, 200);
        assert!(log_raw.contains("hi-desktop-api"));
        let _ = handle_terminal_kill(&json!({ "taskId": tid }));
        let _ = handle_terminal_prune();
        let _ = fs::remove_dir_all(&dir);
    }
}
