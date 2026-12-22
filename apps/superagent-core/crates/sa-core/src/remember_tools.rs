// Memory tool family backed by the external `remember` service (MCP
// JSON-RPC over loopback HTTP). The former slice-local SQLite store and its
// 21 legacy memory tools were removed; the model-facing surface now mirrors
// remember's 15 MCP tools.

use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};

use crate::host::{
    current_config, normalized_project_path, now_ms_i64, request_question, sha256_hex, TurnRequest,
};

const REMEMBER_TOOL_NAMES: &[&str] = &[
    "remember_add",
    "remember_recall",
    "remember_recall_multi_hop",
    "remember_list",
    "remember_get",
    "remember_forget",
    "remember_forget_where",
    "remember_forget_agent",
    "remember_clear",
    "remember_supersede",
    "remember_stats",
    "remember_audit",
    "remember_doctor",
    "remember_consolidate",
    "remember_reflect",
];

const REMEMBER_MUTATING_TOOLS: &[&str] = &[
    "remember_add",
    "remember_forget",
    "remember_forget_where",
    "remember_forget_agent",
    "remember_clear",
    "remember_supersede",
    "remember_consolidate",
    "remember_reflect",
];

pub(crate) fn remember_project_id(workspace: &str) -> String {
    let normalized = normalized_project_path(workspace);
    let stable = if cfg!(windows) {
        normalized.to_lowercase()
    } else {
        normalized
    };
    format!("p_{}", &sha256_hex(&stable)[..16])
}

pub(crate) fn rm_arg_string(args: &Value, key: &str) -> String {
    crate::team_tools::team_arg_string(args, key)
}

fn is_remember_tool(name: &str) -> bool {
    REMEMBER_TOOL_NAMES.contains(&name)
}

fn is_mutating_remember_tool(name: &str) -> bool {
    REMEMBER_MUTATING_TOOLS.contains(&name)
}

struct RememberRuntime {
    addr: String,
    token: Option<String>,
    session_id: Option<String>,
    child: Option<Child>,
    next_id: u64,
}

static REMEMBER_RUNTIME: OnceLock<Mutex<Option<RememberRuntime>>> = OnceLock::new();

fn runtime_lock() -> &'static Mutex<Option<RememberRuntime>> {
    REMEMBER_RUNTIME.get_or_init(|| Mutex::new(None))
}

/// Stop the remember service this process spawned, if any. An externally
/// managed server (REMEMBER_URL) is never killed.
pub fn shutdown_remember_runtime() {
    if let Ok(mut guard) = runtime_lock().lock() {
        if let Some(runtime) = guard.take() {
            if let Some(mut child) = runtime.child {
                let _ = child.kill();
                let _ = child.wait();
            }
        }
    }
}

fn remember_data_dir() -> PathBuf {
    let cfg = current_config();
    let base = if cfg.config_dir.trim().is_empty() {
        std::env::var("HOME")
            .or_else(|_| std::env::var("USERPROFILE"))
            .map(PathBuf::from)
            .unwrap_or_else(|_| PathBuf::from("."))
            .join(".superagent-r")
    } else {
        PathBuf::from(cfg.config_dir)
    };
    base.join("remember")
}

fn generate_token() -> String {
    let mut hasher = Sha256::new();
    hasher.update(now_ms_i64().to_le_bytes());
    hasher.update(std::process::id().to_le_bytes());
    if let Ok(elapsed) = SystemTime::now().duration_since(UNIX_EPOCH) {
        hasher.update(elapsed.as_nanos().to_le_bytes());
    }
    static COUNTER: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
    let counter = COUNTER.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    hasher.update(counter.to_le_bytes());
    hasher
        .finalize()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

fn remember_token_path(data_dir: &Path) -> PathBuf {
    data_dir.join("remember-token.txt")
}

fn read_remember_token(data_dir: &Path) -> Option<String> {
    std::fs::read_to_string(remember_token_path(data_dir))
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| value.len() >= 32)
}

fn load_or_create_remember_token(data_dir: &Path) -> String {
    if let Some(token) = read_remember_token(data_dir) {
        return token;
    }
    let token = generate_token();
    if std::fs::create_dir_all(data_dir).is_ok() {
        let _ = std::fs::write(remember_token_path(data_dir), &token);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(
                remember_token_path(data_dir),
                std::fs::Permissions::from_mode(0o600),
            );
        }
    }
    token
}

fn remember_binary_name() -> &'static str {
    if cfg!(windows) {
        "remember.exe"
    } else {
        "remember"
    }
}

fn resolve_remember_binary() -> Option<PathBuf> {
    for key in ["REMEMBER_BIN", "SUPERAGENT_REMEMBER_BIN"] {
        if let Ok(value) = std::env::var(key) {
            let path = PathBuf::from(value.trim());
            if path.is_file() {
                return Some(path);
            }
        }
    }
    let name = remember_binary_name();
    let data_dir = remember_data_dir();
    let mut candidates = vec![data_dir.join("bin").join(name)];
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            candidates.push(dir.join(name));
            for depth in 4..=6 {
                if let Some(ancestor) = dir.ancestors().nth(depth) {
                    candidates.push(
                        ancestor
                            .join("remember")
                            .join("target")
                            .join("release")
                            .join(name),
                    );
                    candidates.push(
                        ancestor
                            .join("remember")
                            .join("target")
                            .join("debug")
                            .join(name),
                    );
                }
            }
        }
    }
    candidates.into_iter().find(|path| path.is_file())
}

fn free_port() -> Result<u16, String> {
    let listener = TcpListener::bind("127.0.0.1:0")
        .map_err(|error| format!("cannot reserve a loopback port: {error}"))?;
    listener
        .local_addr()
        .map(|addr| addr.port())
        .map_err(|error| format!("cannot read the reserved loopback port: {error}"))
}

fn preview_text(value: &str, max_chars: usize) -> String {
    value.chars().take(max_chars).collect()
}

fn decode_chunked_body(body: &str) -> Result<String, String> {
    let bytes = body.as_bytes();
    let mut out = String::new();
    let mut pos = 0usize;
    loop {
        let mut line_end = pos;
        while line_end + 1 < bytes.len()
            && !(bytes[line_end] == b'\r' && bytes[line_end + 1] == b'\n')
        {
            line_end += 1;
        }
        if line_end + 1 >= bytes.len() {
            return Err("truncated chunked HTTP response".to_string());
        }
        let line = std::str::from_utf8(&bytes[pos..line_end])
            .map_err(|_| "invalid chunk size line".to_string())?;
        let size_text = line.split(';').next().unwrap_or("").trim();
        let size = usize::from_str_radix(size_text, 16)
            .map_err(|_| format!("invalid chunk size: {size_text}"))?;
        pos = line_end + 2;
        if size == 0 {
            break;
        }
        if pos + size > bytes.len() {
            return Err("truncated chunked HTTP response".to_string());
        }
        out.push_str(&String::from_utf8_lossy(&bytes[pos..pos + size]));
        pos += size;
        if pos + 1 < bytes.len() && bytes[pos] == b'\r' && bytes[pos + 1] == b'\n' {
            pos += 2;
        }
    }
    Ok(out)
}

fn http_request(
    addr: &str,
    method: &str,
    path: &str,
    headers: &[(String, String)],
    body: Option<&str>,
) -> Result<(u16, Vec<(String, String)>, String), String> {
    let mut stream = TcpStream::connect(addr)
        .map_err(|error| format!("cannot connect to remember at {addr}: {error}"))?;
    let _ = stream.set_read_timeout(Some(Duration::from_secs(30)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(10)));
    let mut request = format!(
        "{method} {path} HTTP/1.1\r\nHost: {addr}\r\nConnection: close\r\nAccept: application/json\r\n"
    );
    for (key, value) in headers {
        request.push_str(&format!("{key}: {value}\r\n"));
    }
    if let Some(body) = body {
        request.push_str(&format!(
            "Content-Type: application/json\r\nContent-Length: {}\r\n",
            body.len()
        ));
    }
    request.push_str("\r\n");
    if let Some(body) = body {
        request.push_str(body);
    }
    stream
        .write_all(request.as_bytes())
        .map_err(|error| format!("cannot send remember request: {error}"))?;
    let _ = stream.flush();
    let mut raw = Vec::new();
    stream
        .read_to_end(&mut raw)
        .map_err(|error| format!("cannot read remember response: {error}"))?;
    let text = String::from_utf8_lossy(&raw).to_string();
    let split = text
        .find("\r\n\r\n")
        .ok_or_else(|| "remember returned a malformed HTTP response".to_string())?;
    let head = &text[..split];
    let body = &text[split + 4..];
    let mut lines = head.split("\r\n");
    let status_line = lines.next().unwrap_or("");
    let status = status_line
        .split_whitespace()
        .nth(1)
        .and_then(|value| value.parse::<u16>().ok())
        .ok_or_else(|| format!("remember returned an invalid status line: {status_line}"))?;
    let mut parsed_headers = Vec::new();
    let mut chunked = false;
    for line in lines {
        if let Some((key, value)) = line.split_once(':') {
            let key = key.trim().to_string();
            let value = value.trim().to_string();
            if key.eq_ignore_ascii_case("transfer-encoding")
                && value.to_lowercase().contains("chunked")
            {
                chunked = true;
            }
            parsed_headers.push((key, value));
        }
    }
    let body = if chunked {
        decode_chunked_body(body)?
    } else {
        body.to_string()
    };
    Ok((status, parsed_headers, body))
}

fn remember_health(addr: &str) -> bool {
    match http_request(addr, "GET", "/health", &[], None) {
        Ok((status, _, body)) => status == 200 && body.contains("\"ok\":true"),
        Err(_) => false,
    }
}

fn remember_initialize(addr: &str, token: Option<&str>) -> Result<String, String> {
    let mut headers: Vec<(String, String)> = Vec::new();
    if let Some(token) = token {
        headers.push(("Authorization".to_string(), format!("Bearer {token}")));
    }
    let request = json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "initialize",
        "params": {
            "protocolVersion": "2024-11-05",
            "capabilities": {},
            "clientInfo": {
                "name": "superagent-core",
                "version": env!("CARGO_PKG_VERSION")
            }
        }
    })
    .to_string();
    let (status, response_headers, response_body) =
        http_request(addr, "POST", "/mcp", &headers, Some(&request))?;
    if status == 401 || status == 403 {
        return Err(format!("remember authentication failed (HTTP {status})"));
    }
    if status != 200 {
        return Err(format!(
            "remember initialize failed (HTTP {status}): {}",
            preview_text(&response_body, 300)
        ));
    }
    let parsed: Value = serde_json::from_str(&response_body)
        .map_err(|error| format!("remember initialize returned invalid JSON: {error}"))?;
    if let Some(error) = parsed.get("error") {
        let message = error
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or("unknown error");
        return Err(format!("remember initialize error: {message}"));
    }
    response_headers
        .iter()
        .find(|(key, _)| key.eq_ignore_ascii_case("mcp-session-id"))
        .map(|(_, value)| value.clone())
        .ok_or_else(|| "remember initialize response did not include Mcp-Session-Id".to_string())
}

fn normalize_http_addr(url: &str) -> Result<String, String> {
    let value = url.trim();
    if value.starts_with("https://") {
        return Err("REMEMBER_URL must be a loopback http:// URL".to_string());
    }
    let value = value.strip_prefix("http://").unwrap_or(value);
    let host_port = value.split('/').next().unwrap_or("").trim();
    if host_port.is_empty() {
        return Err(format!("invalid REMEMBER_URL: {url}"));
    }
    Ok(host_port.to_string())
}

#[cfg(windows)]
mod win_inherit {
    use core::ffi::c_void;

    type Handle = *mut c_void;

    const HANDLE_FLAG_INHERIT: u32 = 1;
    const STD_INPUT_HANDLE: u32 = 0xFFFF_FFF6;
    const STD_OUTPUT_HANDLE: u32 = 0xFFFF_FFF5;
    const STD_ERROR_HANDLE: u32 = 0xFFFF_FFF4;

    #[link(name = "kernel32")]
    extern "system" {
        fn GetStdHandle(n_std_handle: u32) -> Handle;
        fn GetHandleInformation(h_object: Handle, lpdw_flags: *mut u32) -> i32;
        fn SetHandleInformation(h_object: Handle, dw_mask: u32, dw_flags: u32) -> i32;
    }

    pub(super) unsafe fn disable_std_inheritance() -> Vec<(Handle, u32)> {
        let mut saved = Vec::new();
        for id in [STD_INPUT_HANDLE, STD_OUTPUT_HANDLE, STD_ERROR_HANDLE] {
            let handle = GetStdHandle(id);
            if handle.is_null() || handle == usize::MAX as Handle {
                continue;
            }
            let mut flags = 0u32;
            if GetHandleInformation(handle, &mut flags) != 0
                && flags & HANDLE_FLAG_INHERIT != 0
                && SetHandleInformation(handle, HANDLE_FLAG_INHERIT, 0) != 0
            {
                saved.push((handle, flags));
            }
        }
        saved
    }

    pub(super) unsafe fn restore_std_inheritance(saved: Vec<(Handle, u32)>) {
        for (handle, flags) in saved {
            SetHandleInformation(handle, HANDLE_FLAG_INHERIT, flags & HANDLE_FLAG_INHERIT);
        }
    }
}

fn start_runtime() -> Result<RememberRuntime, String> {
    let data_dir = remember_data_dir();
    std::fs::create_dir_all(&data_dir)
        .map_err(|error| format!("cannot create {}: {error}", data_dir.display()))?;
    let tenants_root = data_dir.join("tenants");
    std::fs::create_dir_all(&tenants_root)
        .map_err(|error| format!("cannot create {}: {error}", tenants_root.display()))?;

    if let Ok(url) = std::env::var("REMEMBER_URL") {
        let addr = normalize_http_addr(&url)?;
        let token = std::env::var("REMEMBER_TOKEN")
            .ok()
            .or_else(|| std::env::var("REMEMBER_HTTP_TOKEN").ok())
            .filter(|value| !value.trim().is_empty())
            .or_else(|| read_remember_token(&data_dir));
        let session = remember_initialize(&addr, token.as_deref())?;
        return Ok(RememberRuntime {
            addr,
            token,
            session_id: Some(session),
            child: None,
            next_id: 2,
        });
    }

    let token = load_or_create_remember_token(&data_dir);
    let preferred_port = std::env::var("REMEMBER_PORT")
        .ok()
        .and_then(|value| value.trim().parse::<u16>().ok())
        .unwrap_or(8420);
    let mut addr = format!("127.0.0.1:{preferred_port}");
    if remember_health(&addr) {
        if let Ok(session) = remember_initialize(&addr, Some(&token)) {
            return Ok(RememberRuntime {
                addr,
                token: Some(token),
                session_id: Some(session),
                child: None,
                next_id: 2,
            });
        }
        addr = format!("127.0.0.1:{}", free_port()?);
    } else if TcpListener::bind(&addr).is_err() {
        addr = format!("127.0.0.1:{}", free_port()?);
    }

    let binary = resolve_remember_binary().ok_or_else(|| {
        "remember binary not found. Build the remember project with `cargo build --release --features mcp-http`, then set REMEMBER_BIN or place remember(.exe) next to superagent-core.".to_string()
    })?;
    let mut command = Command::new(&binary);
    crate::exec_helpers::hide_console(&mut command);
    command
        .args([
            "serve",
            "--http",
            &addr,
            "--tenants-root",
            &tenants_root.to_string_lossy(),
        ])
        .env("REMEMBER_HTTP_TOKEN", &token)
        .env("REMEMBER_AUDIT", "1")
        .env("AGENT_ID", "superagent")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(windows)]
    let saved_inheritance = unsafe { win_inherit::disable_std_inheritance() };
    let spawn_result = command.spawn();
    #[cfg(windows)]
    unsafe {
        win_inherit::restore_std_inheritance(saved_inheritance);
    }
    let mut child = spawn_result
        .map_err(|error| format!("failed to start remember ({}): {error}", binary.display()))?;

    let mut healthy = false;
    for _ in 0..100 {
        if remember_health(&addr) {
            healthy = true;
            break;
        }
        if let Ok(Some(status)) = child.try_wait() {
            return Err(format!("remember exited before becoming ready ({status})"));
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    if !healthy {
        let _ = child.kill();
        let _ = child.wait();
        return Err(format!("remember did not become ready at {addr}"));
    }
    let session = match remember_initialize(&addr, Some(&token)) {
        Ok(session) => session,
        Err(error) => {
            let _ = child.kill();
            let _ = child.wait();
            return Err(error);
        }
    };
    Ok(RememberRuntime {
        addr,
        token: Some(token),
        session_id: Some(session),
        child: Some(child),
        next_id: 2,
    })
}

fn call_mcp_tool(
    runtime: &mut RememberRuntime,
    name: &str,
    arguments: Value,
) -> Result<String, String> {
    runtime.next_id += 1;
    let request = json!({
        "jsonrpc": "2.0",
        "id": runtime.next_id,
        "method": "tools/call",
        "params": {
            "name": name,
            "arguments": arguments
        }
    })
    .to_string();
    let mut headers: Vec<(String, String)> = Vec::new();
    if let Some(token) = &runtime.token {
        headers.push(("Authorization".to_string(), format!("Bearer {token}")));
    }
    if let Some(session) = &runtime.session_id {
        headers.push(("Mcp-Session-Id".to_string(), session.clone()));
    }
    let (status, _, body) = http_request(&runtime.addr, "POST", "/mcp", &headers, Some(&request))?;
    if status == 401 || status == 403 {
        return Err(format!("remember authentication failed (HTTP {status})"));
    }
    if status == 404 {
        return Err("__retry__remember session expired (HTTP 404)".to_string());
    }
    if status != 200 {
        return Err(format!(
            "remember HTTP {status}: {}",
            preview_text(&body, 300)
        ));
    }
    let parsed: Value = serde_json::from_str(&body).map_err(|error| {
        format!(
            "remember returned invalid JSON: {error}: {}",
            preview_text(&body, 300)
        )
    })?;
    if let Some(error) = parsed.get("error") {
        let message = error
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or("remember JSON-RPC error");
        if message.to_lowercase().contains("session") {
            return Err(format!("__retry__remember error: {message}"));
        }
        return Err(format!("remember error: {message}"));
    }
    let result = parsed.get("result").ok_or_else(|| {
        format!(
            "remember response missing result: {}",
            preview_text(&body, 300)
        )
    })?;
    let text = result
        .pointer("/content/0/text")
        .and_then(Value::as_str)
        .unwrap_or("");
    if result.get("isError").and_then(Value::as_bool).unwrap_or(false) {
        let message = if text.is_empty() {
            "remember tool failed"
        } else {
            text
        };
        return Err(format!("remember {name}: {message}"));
    }
    Ok(text.to_string())
}

pub(crate) fn mcp_call(name: &str, arguments: Value) -> Result<String, String> {
    let mut guard = runtime_lock()
        .lock()
        .map_err(|_| "remember runtime lock poisoned".to_string())?;
    for attempt in 0..2 {
        let dead = match guard.as_mut() {
            Some(runtime) => match runtime.child.as_mut() {
                Some(child) => matches!(child.try_wait(), Ok(Some(_))),
                None => false,
            },
            None => false,
        };
        if dead {
            *guard = None;
        }
        if guard.is_none() {
            *guard = Some(start_runtime()?);
        }
        let result = {
            let runtime = guard.as_mut().expect("remember runtime initialized");
            call_mcp_tool(runtime, name, arguments.clone())
        };
        match result {
            Ok(text) => return Ok(text),
            Err(error) if attempt == 0 && error.starts_with("__retry__") => {
                let runtime = guard.as_mut().expect("remember runtime initialized");
                let session = remember_initialize(&runtime.addr, runtime.token.as_deref())?;
                runtime.session_id = Some(session);
            }
            Err(error) => {
                return Err(error.trim_start_matches("__retry__").to_string());
            }
        }
    }
    Err("remember request failed after retry".to_string())
}

pub(crate) fn execute_remember_tool(
    req: &TurnRequest,
    name: &str,
    args: &Value,
) -> (String, bool) {
    if !is_remember_tool(name) {
        return (format!("Error: unknown remember tool '{name}'"), true);
    }
    let project_id = remember_project_id(&req.workspace);
    let mut object = args.as_object().cloned().unwrap_or_else(Map::new);
    let requested = object
        .get("tenant")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("");
    let tenant = if requested.is_empty() {
        project_id.clone()
    } else {
        requested.to_string()
    };
    if tenant != project_id && tenant != "global" {
        return (
            "Error: remember tenant must be the current project or \"global\".".to_string(),
            true,
        );
    }
    object.insert("tenant".to_string(), Value::String(tenant));
    let has_empty_id = object
        .get("id")
        .and_then(Value::as_str)
        .map(str::trim)
        .map(str::is_empty)
        .unwrap_or(true);
    if name == "remember_add"
        && has_empty_id
        && (object.contains_key("metadata") || object.contains_key("agent"))
    {
        let auto_id = format!(
            "m_{}_{}",
            now_ms_i64(),
            generate_token().chars().take(12).collect::<String>()
        );
        object.insert("id".to_string(), Value::String(auto_id));
    }
    if req.subagent.is_some() && is_mutating_remember_tool(name) {
        return (
            format!(
                "Error: {name} is restricted to the primary agent tier; subagents are read-only."
            ),
            true,
        );
    }
    if let Some(response) = confirm_remember_mutation(req, name, &object) {
        return response;
    }
    if name == "remember_consolidate" {
        if let Some(response) =
            crate::remember_auto::remember_consolidate::try_llm_consolidate(req, &object)
        {
            return response;
        }
    }
    if name == "remember_reflect" {
        if let Some(response) =
            crate::remember_auto::remember_consolidate::try_llm_reflect(req, &object)
        {
            return response;
        }
    }
    match mcp_call(name, Value::Object(object)) {
        Ok(text) => (text, false),
        Err(error) => (format!("Error: {error}"), true),
    }
}

fn confirm_remember_mutation(
    req: &TurnRequest,
    name: &str,
    args: &Map<String, Value>,
) -> Option<(String, bool)> {
    let text = |key: &str| {
        args.get(key)
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string()
    };
    let tenant = text("tenant");
    let prompt = match name {
        "remember_forget" => format!(
            "Permanently delete memory \"{}\" from tenant \"{}\"?",
            text("id"),
            tenant
        ),
        "remember_forget_where" => format!(
            "Permanently delete every memory in tenant \"{}\" matching metadata {}?",
            tenant,
            serde_json::to_string(args.get("filter").unwrap_or(&Value::Null))
                .unwrap_or_else(|_| "?".to_string())
        ),
        "remember_forget_agent" => format!(
            "Permanently delete every memory attributed to agent \"{}\" in tenant \"{}\"?",
            text("agent"),
            tenant
        ),
        "remember_clear" => format!(
            "Permanently delete EVERY memory in tenant \"{}\"?",
            tenant
        ),
        "remember_supersede" => format!(
            "Mark memory \"{}\" superseded by \"{}\" in tenant \"{}\"?",
            text("old_id"),
            text("new_id"),
            tenant
        ),
        "remember_reflect" => {
            let dry_run = args
                .get("dry_run")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            if dry_run {
                return None;
            }
            format!(
                "Run remember maintenance in tenant \"{}\": consolidate and hard-delete superseded memories older than the prune window?",
                tenant
            )
        }
        _ => return None,
    };
    let options = vec!["Yes".to_string(), "No".to_string()];
    match request_question(&req.session_id, &req.workspace, &prompt, &options, false, None) {
        Some(answer) if answer == "Yes" => None,
        Some(_) => Some((
            format!("{name} cancelled; no memory was changed."),
            false,
        )),
        None => Some((
            format!(
                "Error: confirmation was unavailable for {name}; no memory was changed."
            ),
            false,
        )),
    }
}

pub(crate) fn remember_add_entry(
    workspace: &str,
    id: &str,
    content: &str,
    kind: &str,
    tags: &[&str],
    metadata: Value,
    agent: Option<&str>,
    importance: Option<f64>,
) -> Result<Value, String> {
    let mut object = Map::new();
    object.insert("content".to_string(), json!(content));
    object.insert("kind".to_string(), json!(kind));
    object.insert("tags".to_string(), json!(tags));
    object.insert("id".to_string(), json!(id));
    object.insert("metadata".to_string(), metadata);
    object.insert(
        "tenant".to_string(),
        json!(remember_project_id(workspace)),
    );
    if let Some(agent) = agent {
        object.insert("agent".to_string(), json!(agent));
    }
    if let Some(importance) = importance {
        object.insert("importance".to_string(), json!(importance));
    }
    let text = mcp_call("remember_add", Value::Object(object))?;
    serde_json::from_str(&text)
        .map_err(|error| format!("remember_add returned invalid JSON: {error}"))
}

pub(crate) fn remember_get_entry(
    workspace: &str,
    id: &str,
) -> Result<Option<Value>, String> {
    let arguments = json!({
        "id": id,
        "tenant": remember_project_id(workspace)
    });
    match mcp_call("remember_get", arguments) {
        Ok(text) => serde_json::from_str(&text)
            .map(Some)
            .map_err(|error| format!("remember_get returned invalid JSON: {error}")),
        Err(error) if error.to_lowercase().contains("no memory with id") => Ok(None),
        Err(error) => Err(error),
    }
}

pub(crate) fn remember_reflect_store(
    workspace: &str,
    prune_after_days: u64,
) -> Result<Value, String> {
    let arguments = json!({
        "tenant": remember_project_id(workspace),
        "prune_after_days": prune_after_days,
        "dry_run": false
    });
    let text = mcp_call("remember_reflect", arguments)?;
    serde_json::from_str(&text)
        .map_err(|error| format!("remember_reflect returned invalid JSON: {error}"))
}

pub(crate) fn remember_tool_schemas() -> Vec<Value> {
    let tenant = json!({
        "type": "string",
        "description": "Tenant id. Omit to use the current project; pass \"global\" for cross-project memories."
    });
    vec![
        json!({
            "type": "function",
            "function": {
                "name": "remember_add",
                "description": "Store a durable memory in remember (episodic event, semantic fact, procedural how-to, or working note with optional TTL). Tenant defaults to the current project; use tenant \"global\" for user-wide preferences.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "content": {"type": "string", "description": "Memory text to store."},
                        "kind": {"type": "string", "enum": ["episodic", "semantic", "procedural", "working"], "description": "Memory kind; default episodic."},
                        "tags": {"type": "array", "items": {"type": "string"}, "description": "Tags participate in recall scoring."},
                        "importance": {"type": "number", "minimum": 0, "maximum": 1},
                        "ttl_seconds": {"type": "integer", "minimum": 1},
                        "id": {"type": "string", "description": "Optional explicit id for deterministic upsert."},
                        "metadata": {"type": "object", "description": "Optional filterable metadata."},
                        "agent": {"type": "string"},
                        "tenant": tenant
                    },
                    "required": ["content"]
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "remember_recall",
                "description": "Hybrid recall over one tenant's memories (BM25, tags, embedding cosine, importance, recency), best first.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "query": {"type": "string", "description": "Natural-language query."},
                        "kind": {"type": "string", "enum": ["episodic", "semantic", "procedural", "working"]},
                        "limit": {"type": "integer", "minimum": 1, "maximum": 100},
                        "filter": {"type": "object", "description": "Metadata subset filter."},
                        "tenant": tenant
                    },
                    "required": ["query"]
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "remember_recall_multi_hop",
                "description": "Multi-hop recall: decompose a compound question into sub-queries and merge the evidence.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "query": {"type": "string"},
                        "kind": {"type": "string", "enum": ["episodic", "semantic", "procedural", "working"]},
                        "limit": {"type": "integer", "minimum": 1, "maximum": 100},
                        "tenant": tenant
                    },
                    "required": ["query"]
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "remember_list",
                "description": "List a tenant's most recently updated memories without scoring.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "kind": {"type": "string", "enum": ["episodic", "semantic", "procedural", "working"]},
                        "limit": {"type": "integer", "minimum": 1},
                        "filter": {"type": "object"},
                        "tenant": tenant
                    }
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "remember_get",
                "description": "Fetch one memory by id (works even for superseded entries).",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "id": {"type": "string"},
                        "tenant": tenant
                    },
                    "required": ["id"]
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "remember_forget",
                "description": "Delete one memory by id.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "id": {"type": "string"},
                        "tenant": tenant
                    },
                    "required": ["id"]
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "remember_forget_where",
                "description": "Delete every memory whose metadata matches all given key/value pairs.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "filter": {"type": "object"},
                        "tenant": tenant
                    },
                    "required": ["filter"]
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "remember_forget_agent",
                "description": "Delete every memory attributed to one agent id.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "agent": {"type": "string"},
                        "tenant": tenant
                    },
                    "required": ["agent"]
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "remember_clear",
                "description": "Delete every memory in the selected tenant.",
                "parameters": {
                    "type": "object",
                    "properties": {"tenant": tenant}
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "remember_supersede",
                "description": "Mark an old memory invalid from the point a new memory starts (bi-temporal correction, nothing deleted).",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "old_id": {"type": "string"},
                        "new_id": {"type": "string"},
                        "tenant": tenant
                    },
                    "required": ["old_id", "new_id"]
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "remember_stats",
                "description": "Entry counts for the selected tenant (total and per kind).",
                "parameters": {
                    "type": "object",
                    "properties": {"tenant": tenant}
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "remember_audit",
                "description": "Read a tenant's append-only audit log (newest events, optional tool and sequence filters).",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "limit": {"type": "integer", "minimum": 1},
                        "tool": {"type": "string"},
                        "since_seq": {"type": "integer", "minimum": 0},
                        "tenant": tenant
                    }
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "remember_doctor",
                "description": "Run remember's offline store diagnostics (integrity, TTL, archive and backend checks).",
                "parameters": {
                    "type": "object",
                    "properties": {"tenant": tenant}
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "remember_consolidate",
                "description": "Distil clusters of related episodic or working memories into semantic facts, then supersede the originals. When the active model preset enables rememberLLMConsolidation (default true), the Core clusters/distils with rememberLLMConsolidationModel when configured (or the active Superagent LLM) and falls back to extractive remember consolidation on failure.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "threshold": {"type": "number", "minimum": 0, "maximum": 1},
                        "max_clusters": {"type": "integer", "minimum": 1},
                        "session_scoped": {"type": "boolean"},
                        "tenant": tenant
                    }
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "remember_reflect",
                "description": "Maintenance pass: consolidate related memories, then hard-delete superseded entries older than the prune window. When the active model preset enables rememberLLMConsolidation (default true) and dry_run is false, the Core distils clusters with rememberLLMConsolidationModel when configured (or the active Superagent LLM) first and runs remember only for pruning; dry_run keeps remember's extractive preview.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "threshold": {"type": "number", "minimum": 0, "maximum": 1},
                        "prune_after_days": {"type": "integer", "minimum": 1},
                        "dry_run": {"type": "boolean"},
                        "tenant": tenant
                    }
                }
            }
        }),
    ]
}

#[cfg(test)]
mod tests {
    use super::*;

    fn request(workspace: &str) -> TurnRequest {
        TurnRequest {
            session_id: "remember-test".to_string(),
            workspace: workspace.to_string(),
            client_mode: "tline".to_string(),
            agent_profile: String::new(),
            provider_base_url: String::new(),
            provider_api_key: String::new(),
            provider_model: String::new(),
            provider_type: String::new(),
            provider_error: String::new(),
            provider_headers: Vec::new(),
            system_prompt: String::new(),
            model_limit: 0,
            working_limit: 0,
            subagent: None,
        }
    }

    #[test]
    fn remember_tool_schemas_cover_all_fifteen_tools() {
        let schemas = remember_tool_schemas();
        assert_eq!(schemas.len(), 15);
        let names: Vec<String> = schemas
            .iter()
            .filter_map(|schema| {
                schema
                    .pointer("/function/name")
                    .and_then(Value::as_str)
                    .map(str::to_string)
            })
            .collect();
        for expected in REMEMBER_TOOL_NAMES {
            assert!(
                names.iter().any(|name| name == expected),
                "missing schema for {expected}"
            );
        }
    }

    #[test]
    fn remember_rejects_unknown_tool_and_foreign_tenant() {
        let req = request("C:/tmp/remember-test-workspace");
        let (text, is_err) =
            execute_remember_tool(&req, "old_memory_search", &json!({"query": "x"}));
        assert!(is_err);
        assert!(text.contains("unknown remember tool"));
        let (text, is_err) = execute_remember_tool(
            &req,
            "remember_recall",
            &json!({"query": "x", "tenant": "someone-else"}),
        );
        assert!(is_err);
        assert!(text.contains("current project or \"global\""));
    }
}
