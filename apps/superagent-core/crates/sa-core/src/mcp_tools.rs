// MCP transport/management family: session spawn, JSON-RPC over stdio,
// tool listing/calling, metrics and manage_mcp executor.
use std::io::{BufReader, Write as _};
use std::path::Path;
use std::sync::{Arc, Mutex, mpsc};

use serde_json::Value;

use crate::host::{
    ask_permission, current_config, load_model_config_json,
    session_granted, state, ToolCallAccum, TurnRequest,
};

#[derive(Clone)]
pub(crate) struct McpMetricEntry {
    tool: String,
    calls: i64,
    failures: i64,
    total_ms: i64,
    last_ms: i64,
    total_bytes: i64,
    last_bytes: i64,
    max_bytes: i64,
    samples: Vec<i64>,
}

pub(crate) fn mcp_metrics_record(tool: &str, elapsed_ms: i64, failed: bool, response_bytes: usize) {
    let duration = elapsed_ms.max(0);
    let bytes = response_bytes as i64;
    let mut guard = state().lock().unwrap();
    let existing = guard.mcp_metrics.iter().position(|e| e.tool == tool);
    let mut entry = match existing {
        Some(idx) => guard.mcp_metrics.remove(idx),
        None => McpMetricEntry {
            tool: tool.to_string(),
            calls: 0,
            failures: 0,
            total_ms: 0,
            last_ms: 0,
            total_bytes: 0,
            last_bytes: 0,
            max_bytes: 0,
            samples: Vec::new(),
        },
    };
    entry.calls += 1;
    if failed {
        entry.failures += 1;
    }
    entry.total_ms += duration;
    entry.last_ms = duration;
    entry.total_bytes += bytes;
    entry.last_bytes = bytes;
    entry.max_bytes = entry.max_bytes.max(bytes);
    entry.samples.push(duration);
    if entry.samples.len() > 64 {
        entry.samples.remove(0);
    }
    guard.mcp_metrics.push(entry);
    while guard.mcp_metrics.len() > 256 {
        guard.mcp_metrics.remove(0);
    }
}

pub(crate) fn mcp_metrics_snapshot(server: Option<&str>) -> Vec<McpMetricEntry> {
    let guard = state().lock().unwrap();
    let prefix = server.map(|s| format!("{}_", s.to_lowercase()));
    let mut entries: Vec<McpMetricEntry> = guard
        .mcp_metrics
        .iter()
        .filter(|e| match &prefix {
            None => true,
            Some(p) => e.tool.to_lowercase().starts_with(p.as_str()),
        })
        .cloned()
        .collect();
    entries.sort_by(|a, b| b.calls.cmp(&a.calls).then_with(|| a.tool.cmp(&b.tool)));
    entries
}

pub(crate) fn mcp_metric_percentile(entry: &McpMetricEntry, fraction: f64) -> i64 {
    if entry.samples.is_empty() {
        return 0;
    }
    let mut sorted = entry.samples.clone();
    sorted.sort();
    let idx = ((sorted.len() as f64 * fraction).ceil() as i64 - 1).max(0) as usize;
    sorted[idx.min(sorted.len() - 1)]
}

pub(crate) fn save_model_config_json(cfg: &Value) -> Result<(), String> {
    let text = serde_json::to_string_pretty(cfg).map_err(|e| e.to_string())?;
    std::fs::write(
        Path::new(&current_config().config_dir).join("model-config.json"),
        format!("{text}\n"),
    )
    .map_err(|e| e.to_string())
}

fn mcp_retry_map() -> &'static Mutex<std::collections::HashMap<String, u32>> {
    static MAP: std::sync::OnceLock<Mutex<std::collections::HashMap<String, u32>>> =
        std::sync::OnceLock::new();
    MAP.get_or_init(|| Mutex::new(std::collections::HashMap::new()))
}

const MCP_RECONNECT_MAX_ATTEMPTS: u32 = 5;
const MCP_RECONNECT_BASE_DELAY_MS: u64 = 1_000;
const MCP_RECONNECT_MAX_DELAY_MS: u64 = 30_000;

fn mcp_retry_delay_ms(attempt: u32) -> u64 {
    let exp = attempt.saturating_sub(1).min(16);
    MCP_RECONNECT_MAX_DELAY_MS.min(MCP_RECONNECT_BASE_DELAY_MS.saturating_mul(1u64 << exp))
}

fn mcp_retry_state(name: &str) -> (u32, Option<u64>) {
    let attempts = mcp_retry_map()
        .lock()
        .unwrap()
        .get(&name.to_ascii_lowercase())
        .copied()
        .unwrap_or(0);
    if attempts == 0 {
        (0, None)
    } else if attempts <= MCP_RECONNECT_MAX_ATTEMPTS {
        (attempts, Some(mcp_retry_delay_ms(attempts)))
    } else {
        (attempts, None)
    }
}

pub(crate) fn mcp_disconnect(name: &str) {
    mcp_retry_map()
        .lock()
        .unwrap()
        .remove(&name.to_ascii_lowercase());
    let removed: Vec<Arc<Mutex<McpSession>>> = {
        let mut guard = state().lock().unwrap();
        let mut removed = Vec::new();
        guard.mcp_sessions.retain(|s| {
            let is_target = s.lock().unwrap().name.eq_ignore_ascii_case(name);
            if is_target {
                removed.push(s.clone());
            }
            !is_target
        });
        guard
            .mcp_errors
            .retain(|(server, _)| !server.eq_ignore_ascii_case(name));
        removed
    };
    for arc in removed {
        if let Ok(mut session) = arc.lock() {
            session.kill();
        }
    }
}

pub(crate) fn mcp_disconnect_all() {
    mcp_retry_map().lock().unwrap().clear();
    let removed: Vec<Arc<Mutex<McpSession>>> = {
        let mut guard = state().lock().unwrap();
        guard.mcp_errors.clear();
        std::mem::take(&mut guard.mcp_sessions)
    };
    for arc in removed {
        if let Ok(mut session) = arc.lock() {
            session.kill();
        }
    }
}

pub(crate) fn mcp_session_status(name: &str) -> Option<(bool, Vec<String>)> {
    let guard = state().lock().unwrap();
    let arc = guard
        .mcp_sessions
        .iter()
        .find(|s| s.lock().unwrap().name.eq_ignore_ascii_case(name))?;
    let mut session = arc.lock().unwrap();
    let alive = session.is_alive();
    let tools: Vec<String> = session
        .tools
        .iter()
        .filter_map(|t| t.get("name").and_then(|v| v.as_str()).map(|n| n.to_string()))
        .collect();
    Some((alive, tools))
}

pub(crate) fn mcp_session_error(name: &str) -> Option<String> {
    let guard = state().lock().unwrap();
    guard
        .mcp_errors
        .iter()
        .rev()
        .find(|(server, _)| server.eq_ignore_ascii_case(name))
        .map(|(_, error)| error.clone())
}

pub(crate) enum McpTransport {
    Stdio {
        child: std::process::Child,
        stdin: std::process::ChildStdin,
        rx: mpsc::Receiver<String>,
    },
    Http {
        url: String,
        session_id: Option<String>,
        headers: Vec<(String, String)>,
    },
}

pub(crate) struct McpSession {
    pub(crate) name: String,
    pub(crate) transport: McpTransport,
    pub(crate) next_id: i64,
    pub(crate) tools: Vec<Value>,
}

impl McpSession {
    pub(crate) fn is_alive(&mut self) -> bool {
        match &mut self.transport {
            McpTransport::Stdio { child, .. } => matches!(child.try_wait(), Ok(None)),
            McpTransport::Http { .. } => true,
        }
    }

    pub(crate) fn kill(&mut self) {
        if let McpTransport::Stdio { child, .. } = &mut self.transport {
            let _ = child.kill();
        }
    }
}

fn expand_env_value(raw: &str) -> String {
    if let Some(stripped) = raw.strip_prefix("${") {
        if let Some(var) = stripped.strip_suffix('}') {
            return std::env::var(var).unwrap_or_default();
        }
    }
    raw.to_string()
}

fn decode_chunked_body(raw: &[u8]) -> Vec<u8> {
    let mut out = Vec::new();
    let mut pos = 0usize;
    while pos < raw.len() {
        let Some(rel_end) = raw[pos..].windows(2).position(|w| w == b"\r\n") else {
            break;
        };
        let size_line = String::from_utf8_lossy(&raw[pos..pos + rel_end]);
        let size_str = size_line.split(';').next().unwrap_or("").trim();
        let Ok(size) = usize::from_str_radix(size_str, 16) else {
            break;
        };
        pos += rel_end + 2;
        if size == 0 {
            break;
        }
        let end = (pos + size).min(raw.len());
        out.extend_from_slice(&raw[pos..end]);
        pos = end;
        if raw.get(pos..pos + 2) == Some(b"\r\n") {
            pos += 2;
        }
    }
    out
}

fn mcp_http_post(
    url: &str,
    body: &str,
    extra_headers: &[(String, String)],
    session_id: Option<&str>,
) -> Result<(u16, Option<String>, String, String), String> {
    use std::io::Read as _;
    let (https, host, port, prefix) = crate::provider::parse_provider_url(url)?;
    let path = if prefix.is_empty() { "/".to_string() } else { prefix };
    let host_header = if (https && port == 443) || (!https && port == 80) {
        host.clone()
    } else {
        format!("{host}:{port}")
    };
    let mut io = crate::provider::connect_provider_io(https, &host, port)?;
    let timeout = std::time::Duration::from_secs(30);
    io.set_read_timeout(Some(timeout));
    io.set_write_timeout(Some(timeout));

    let mut req = format!(
        "POST {path} HTTP/1.1\r\nHost: {host_header}\r\nContent-Type: application/json\r\nAccept: application/json, text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n",
        body.len()
    );
    if let Some(sid) = session_id.filter(|s| !s.is_empty()) {
        req.push_str(&format!("Mcp-Session-Id: {sid}\r\n"));
    }
    for (k, v) in extra_headers {
        req.push_str(&format!("{k}: {v}\r\n"));
    }
    req.push_str("\r\n");
    req.push_str(body);
    io.write_all(req.as_bytes()).map_err(|e| format!("MCP HTTP write failed: {e}"))?;
    io.flush().map_err(|e| format!("MCP HTTP flush failed: {e}"))?;

    let mut raw = Vec::new();
    let mut buf = [0u8; 8192];
    loop {
        match io.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => raw.extend_from_slice(&buf[..n]),
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(e) => {
                if raw.is_empty() {
                    return Err(format!("MCP HTTP read failed: {e}"));
                }
                break;
            }
        }
    }
    let Some(split) = raw.windows(4).position(|w| w == b"\r\n\r\n") else {
        return Err("MCP HTTP invalid response (missing header terminator)".to_string());
    };
    let head = String::from_utf8_lossy(&raw[..split]).into_owned();
    let body_raw = &raw[split + 4..];
    let mut lines = head.lines();
    let status_line = lines.next().unwrap_or("");
    let status: u16 = status_line
        .split_whitespace()
        .nth(1)
        .and_then(|s| s.parse().ok())
        .unwrap_or(0);
    let mut resp_sid: Option<String> = None;
    let mut content_type = String::new();
    let mut chunked = false;
    let mut content_len: Option<usize> = None;
    for line in lines {
        if let Some((k, v)) = line.split_once(':') {
            let kl = k.trim().to_ascii_lowercase();
            let vt = v.trim();
            if kl == "mcp-session-id" && !vt.is_empty() {
                resp_sid = Some(vt.to_string());
            } else if kl == "content-type" {
                content_type = vt.to_ascii_lowercase();
            } else if kl == "transfer-encoding" && vt.to_ascii_lowercase().contains("chunked") {
                chunked = true;
            } else if kl == "content-length" {
                content_len = vt.parse::<usize>().ok();
            }
        }
    }
    let decoded = if chunked {
        decode_chunked_body(body_raw)
    } else if let Some(len) = content_len {
        body_raw[..len.min(body_raw.len())].to_vec()
    } else {
        body_raw.to_vec()
    };
    let body_text = String::from_utf8_lossy(&decoded).into_owned();
    Ok((status, resp_sid, content_type, body_text))
}

fn parse_mcp_jsonrpc_response(id: i64, content_type: &str, body: &str) -> Result<Value, String> {
    if content_type.contains("text/event-stream") {
        let mut last_err: Option<String> = None;
        for frame in body.split("\n\n") {
            let mut data_parts: Vec<&str> = Vec::new();
            for line in frame.lines() {
                let line = line.trim_end_matches('\r');
                if let Some(rest) = line.strip_prefix("data:") {
                    data_parts.push(rest.trim_start());
                }
            }
            if data_parts.is_empty() {
                continue;
            }
            let payload = data_parts.join("\n");
            let Ok(value) = serde_json::from_str::<Value>(&payload) else {
                last_err = Some("Invalid JSON in MCP SSE event".to_string());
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
        return Err(last_err.unwrap_or_else(|| "MCP SSE stream contained no matching JSON-RPC response".to_string()));
    }
    let value: Value = serde_json::from_str(body.trim())
        .map_err(|e| format!("Invalid MCP HTTP JSON response: {e}"))?;
    if let Some(error) = value.get("error") {
        let message = error
            .get("message")
            .and_then(|m| m.as_str())
            .unwrap_or("MCP error")
            .to_string();
        return Err(message);
    }
    Ok(value.get("result").cloned().unwrap_or(Value::Null))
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
    match &mut session.transport {
        McpTransport::Http {
            url,
            session_id,
            headers,
        } => {
            let (status, new_sid, content_type, body) = mcp_http_post(
                url,
                &request.to_string(),
                headers,
                session_id.as_deref(),
            )?;
            if let Some(sid) = new_sid {
                *session_id = Some(sid);
            }
            if !(200..300).contains(&status) {
                return Err(format!("MCP HTTP {method} failed with status {status}: {body}"));
            }
            parse_mcp_jsonrpc_response(id, &content_type, &body)
        }
        McpTransport::Stdio { stdin, rx, .. } => {
            use std::io::Write as _;
            let line = format!("{}\n", request.to_string());
            stdin
                .write_all(line.as_bytes())
                .map_err(|e| format!("MCP write failed: {e}"))?;
            stdin.flush().map_err(|e| e.to_string())?;
            let deadline = std::time::Instant::now() + std::time::Duration::from_secs(30);
            loop {
                let remaining = deadline.saturating_duration_since(std::time::Instant::now());
                if remaining.is_zero() {
                    return Err(format!("MCP request timed out: {method}"));
                }
                let line = rx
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
    }
}

fn mcp_ensure_session(
    name: &str,
    cfg: &Value,
    workspace: &str,
) -> Result<Arc<Mutex<McpSession>>, String> {
    let result = mcp_ensure_session_inner(name, cfg, workspace);
    let key = name.to_ascii_lowercase();
    {
        let mut retries = mcp_retry_map().lock().unwrap();
        match &result {
            Ok(_) => {
                retries.remove(&key);
            }
            Err(_) => {
                let entry = retries.entry(key).or_insert(0);
                *entry = entry.saturating_add(1);
            }
        }
    }
    let mut guard = state().lock().unwrap();
    guard
        .mcp_errors
        .retain(|(server, _)| !server.eq_ignore_ascii_case(name));
    if let Err(error) = &result {
        guard.mcp_errors.push((name.to_string(), error.clone()));
    }
    result
}

fn mcp_ensure_session_inner(
    name: &str,
    cfg: &Value,
    workspace: &str,
) -> Result<Arc<Mutex<McpSession>>, String> {
    {
        let existing = {
            let guard = state().lock().unwrap();
            guard
                .mcp_sessions
                .iter()
                .find(|s| s.lock().unwrap().name == name)
                .cloned()
        };
        if let Some(existing) = existing {
            let alive = {
                let mut session = existing.lock().unwrap();
                session.is_alive()
            };
            if alive {
                return Ok(existing);
            }
            let mut guard = state().lock().unwrap();
            guard
                .mcp_sessions
                .retain(|s| !Arc::ptr_eq(s, &existing));
        }
    }
    if cfg.get("disabled").and_then(|v| v.as_bool()).unwrap_or(false) {
        return Err(format!("MCP server '{name}' is disabled"));
    }
    let transport = cfg.get("transport").and_then(|v| v.as_str()).unwrap_or("");
    let url = cfg.get("url").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    let command = cfg
        .get("command")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    if transport == "http" || transport == "streamable-http" || (command.trim().is_empty() && !url.is_empty()) {
        if url.is_empty() {
            return Err(format!("MCP HTTP server '{name}' has no url configured"));
        }
        let mut headers: Vec<(String, String)> = Vec::new();
        if let Some(hobj) = cfg.get("headers").and_then(|v| v.as_object()) {
            for (k, v) in hobj {
                if let Some(s) = v.as_str() {
                    headers.push((k.clone(), expand_env_value(s)));
                }
            }
        }
        if let Some(eobj) = cfg.get("headersFromEnv").and_then(|v| v.as_object()) {
            for (k, v) in eobj {
                if let Some(var_name) = v.as_str() {
                    if let Ok(val) = std::env::var(var_name) {
                        if !val.is_empty() {
                            headers.push((k.clone(), val));
                        }
                    }
                }
            }
        }
        let mut session = McpSession {
            name: name.to_string(),
            transport: McpTransport::Http {
                url: url.clone(),
                session_id: None,
                headers: headers.clone(),
            },
            next_id: 0,
            tools: Vec::new(),
        };
        let init_params = serde_json::json!({
            "protocolVersion": "2025-03-26",
            "capabilities": {},
            "clientInfo": {"name": "superagent-core-rune", "version": env!("CARGO_PKG_VERSION")},
        });
        mcp_request_locked(&mut session, "initialize", init_params)?;
        if let McpTransport::Http { session_id, .. } = &session.transport {
            let _ = mcp_http_post(
                &url,
                &serde_json::json!({"jsonrpc": "2.0", "method": "notifications/initialized"}).to_string(),
                &headers,
                session_id.as_deref(),
            );
        }
        let tools_result = mcp_request_locked(&mut session, "tools/list", serde_json::json!({}))?;
        session.tools = tools_result
            .get("tools")
            .and_then(|t| t.as_array())
            .cloned()
            .unwrap_or_default();
        let arc = Arc::new(Mutex::new(session));
        state().lock().unwrap().mcp_sessions.push(arc.clone());
        return Ok(arc);
    }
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
    crate::exec_helpers::hide_console(&mut cmd);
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
        transport: McpTransport::Stdio { child, stdin, rx },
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
    if let McpTransport::Stdio { stdin, .. } = &mut session.transport {
        let _ = writeln!(
            stdin,
            "{}",
            serde_json::json!({"jsonrpc": "2.0", "method": "notifications/initialized"})
        );
        let _ = stdin.flush();
    }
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

pub(crate) fn execute_manage_mcp(req: &TurnRequest, args: &Value) -> (String, bool) {
    let get_str = |key: &str| {
        args.get(key)
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string()
    };
    let action = get_str("action");
    let name = get_str("name");
    match action.as_str() {
        "list" => {
            let config = load_model_config_json();
            let names = configured_mcp_names();
            if names.is_empty() {
                return ("No MCP servers configured.".to_string(), false);
            }
            let mut result = format!("Configured MCP Servers ({}):\n", names.len());
            for srv_name in &names {
                let srv_config = config
                    .get("mcpServers")
                    .and_then(|s| s.get(srv_name))
                    .cloned()
                    .unwrap_or(Value::Null);
                let session_status = mcp_session_status(srv_name);
                let error = mcp_session_error(srv_name);
                let status = match session_status.as_ref() {
                    Some((true, _)) => "connected",
                    _ if error.is_some() => "error",
                    _ => "disconnected",
                };
                let error_text = error
                    .as_ref()
                    .map(|e| format!(" (Error: {e})"))
                    .unwrap_or_default();
                result.push_str(&format!(
                    "- [{}] | Status: {}{}\n",
                    srv_name, status, error_text
                ));
                let (attempts, next_delay) = mcp_retry_state(srv_name);
                if attempts > 0 {
                    match next_delay {
                        Some(ms) => result.push_str(&format!("  Retries: {attempts}/{MCP_RECONNECT_MAX_ATTEMPTS} (next backoff: {ms}ms)\n")),
                        None => result.push_str(&format!("  Retries: {attempts} (max attempts reached)\n")),
                    }
                }
                if !srv_config.as_object().map(|o| o.contains_key("command")).unwrap_or(false) {
                    let transport = srv_config
                        .get("transport")
                        .and_then(|v| v.as_str())
                        .unwrap_or("undefined");
                    let url = srv_config
                        .get("url")
                        .and_then(|v| v.as_str())
                        .unwrap_or("undefined");
                    result.push_str(&format!("  Transport: {transport}\n"));
                    result.push_str(&format!("  URL: {url}\n"));
                    if srv_config.get("oauth").and_then(|v| v.as_bool()).unwrap_or(false) {
                        result.push_str("  OAuth: enabled\n");
                    }
                } else {
                    let command = srv_config
                        .get("command")
                        .and_then(|v| v.as_str())
                        .unwrap_or("");
                    let cmd_args: Vec<String> = srv_config
                        .get("args")
                        .and_then(|v| v.as_array())
                        .map(|arr| {
                            arr.iter()
                                .filter_map(|a| a.as_str().map(|s| s.to_string()))
                                .collect()
                        })
                        .unwrap_or_default();
                    result.push_str(&format!(
                        "  Command: {} {}\n",
                        command,
                        cmd_args.join(" ")
                    ));
                }
                if let Some((_, tools)) = session_status.as_ref() {
                    if !tools.is_empty() {
                        result.push_str(&format!("  Tools: {}\n", tools.join(", ")));
                    }
                }
            }
            (result, false)
        }
        "add" => {
            if name.is_empty() {
                return (
                    "Error: 'name' is required to add an MCP server.".to_string(),
                    true,
                );
            }
            let mut config = load_model_config_json();
            if config.get("mcpServers").map(|v| !v.is_object()).unwrap_or(false)
                || config.get("mcpServers").is_none()
            {
                config["mcpServers"] = serde_json::json!({});
            }
            let transport = {
                let t = get_str("transport");
                if t.is_empty() {
                    "stdio".to_string()
                } else {
                    t
                }
            };
            let entry: Value = if transport == "http" || transport == "streamable-http" {
                let url = get_str("url");
                if url.is_empty() {
                    return (
                        "Error: 'url' is required for HTTP MCP servers.".to_string(),
                        true,
                    );
                }
                let rest_ok = url
                    .strip_prefix("https://")
                    .or_else(|| url.strip_prefix("http://"))
                    .map(|rest| {
                        let host = rest
                            .split(['/', '?', '#'])
                            .next()
                            .unwrap_or("");
                        !host.is_empty() && !url.chars().any(|c| c.is_whitespace())
                    })
                    .unwrap_or(false);
                if !rest_ok {
                    let looks_absolute = url.starts_with("http://") || url.starts_with("https://");
                    return (
                        if looks_absolute {
                            "Error: 'url' must be a valid absolute HTTP(S) URL.".to_string()
                        } else {
                            "Error: MCP HTTP URL must use http or https.".to_string()
                        },
                        true,
                    );
                }
                let mut obj = serde_json::json!({
                    "transport": transport,
                    "url": url,
                    "headersFromEnv": args.get("headersFromEnv").cloned().filter(|v| v.is_object()).unwrap_or_else(|| serde_json::json!({})),
                    "oauth": args.get("oauth").and_then(|v| v.as_bool()).unwrap_or(false),
                });
                if let Some(ar) = args.get("autoReconnect").and_then(|v| v.as_bool()) {
                    obj["autoReconnect"] = Value::Bool(ar);
                }
                obj
            } else {
                let command = get_str("command");
                if command.is_empty() {
                    return (
                        "Error: 'command' is required for stdio MCP servers.".to_string(),
                        true,
                    );
                }
                let cmd_args: Vec<String> = args
                    .get("args")
                    .and_then(|v| v.as_array())
                    .map(|arr| {
                        arr.iter()
                            .filter_map(|a| a.as_str().map(|s| s.to_string()))
                            .collect()
                    })
                    .unwrap_or_default();
                let mut obj = serde_json::json!({
                    "transport": "stdio",
                    "command": command,
                    "args": cmd_args,
                    "env": args.get("env").cloned().filter(|v| v.is_object()).unwrap_or_else(|| serde_json::json!({})),
                });
                if let Some(ar) = args.get("autoReconnect").and_then(|v| v.as_bool()) {
                    obj["autoReconnect"] = Value::Bool(ar);
                }
                obj
            };
            config["mcpServers"][&name] = entry.clone();
            if let Err(e) = save_model_config_json(&config) {
                return (format!("Error: {e}"), true);
            }
            match mcp_ensure_session(&name, &entry, &req.workspace) {
                Ok(arc) => {
                    let tools: Vec<String> = {
                        let session = arc.lock().unwrap();
                        session
                            .tools
                            .iter()
                            .filter_map(|t| {
                                t.get("name").and_then(|v| v.as_str()).map(|n| n.to_string())
                            })
                            .collect()
                    };
                    (
                        format!(
                            "Successfully added and connected MCP server \"{}\". Discovered tools: {}",
                            name,
                            tools.join(", ")
                        ),
                        false,
                    )
                }
                Err(e) => (
                    format!(
                        "Added MCP server \"{name}\" to config, but connection failed: {e}"
                    ),
                    false,
                ),
            }
        }
        "remove" => {
            if name.is_empty() {
                return (
                    "Error: 'name' is required to remove an MCP server.".to_string(),
                    true,
                );
            }
            let mut config = load_model_config_json();
            let exists = config
                .get("mcpServers")
                .and_then(|s| s.as_object())
                .map(|o| o.contains_key(&name))
                .unwrap_or(false);
            if !exists {
                return (
                    format!("Error: MCP server \"{name}\" is not configured."),
                    true,
                );
            }
            if let Some(servers) = config["mcpServers"].as_object_mut() {
                servers.remove(&name);
            }
            if let Err(e) = save_model_config_json(&config) {
                return (format!("Error: {e}"), true);
            }
            mcp_disconnect(&name);
            (
                format!(
                    "Successfully removed MCP server \"{name}\" and refreshed toolsets."
                ),
                false,
            )
        }
        "stats" => {
            let name_opt = if name.is_empty() { None } else { Some(name.as_str()) };
            let metrics = mcp_metrics_snapshot(name_opt);
            let top: Vec<&McpMetricEntry> = metrics.iter().take(40).collect();
            if top.is_empty() {
                return ("No MCP tool execution metrics recorded.".to_string(), false);
            }
            let lines: Vec<String> = top
                .iter()
                .map(|m| {
                    let avg_ms = if m.calls > 0 {
                        (m.total_ms as f64 / m.calls as f64).round() as i64
                    } else {
                        0
                    };
                    let avg_bytes = if m.calls > 0 {
                        (m.total_bytes as f64 / m.calls as f64).round() as i64
                    } else {
                        0
                    };
                    format!(
                        "{}: calls={} failures={} avgMs={} p95Ms={} lastMs={} avgResponseBytes={} maxResponseBytes={}",
                        m.tool,
                        m.calls,
                        m.failures,
                        avg_ms,
                        mcp_metric_percentile(m, 0.95),
                        m.last_ms,
                        avg_bytes,
                        m.max_bytes
                    )
                })
                .collect();
            (lines.join("\n"), false)
        }
        "refresh" => {
            if name.is_empty() {
                return (
                    "Error: 'name' is required to refresh a single MCP server.".to_string(),
                    true,
                );
            }
            let arc = {
                let guard = state().lock().unwrap();
                guard
                    .mcp_sessions
                    .iter()
                    .find(|s| s.lock().unwrap().name.eq_ignore_ascii_case(&name))
                    .cloned()
            };
            let Some(arc) = arc else {
                return (
                    format!("Error: MCP server \"{name}\" is not connected."),
                    true,
                );
            };
            let mut session = arc.lock().unwrap();
            let alive = session.is_alive();
            if !alive {
                return (
                    format!("Error: MCP server \"{name}\" is not connected."),
                    true,
                );
            }
            match mcp_request_locked(&mut session, "tools/list", serde_json::json!({})) {
                Ok(result) => {
                    let new_tools: Vec<Value> = result
                        .get("tools")
                        .and_then(|t| t.as_array())
                        .cloned()
                        .unwrap_or_default();
                    let names_of = |tools: &[Value]| -> Vec<String> {
                        tools
                            .iter()
                            .filter_map(|t| {
                                t.get("name").and_then(|v| v.as_str()).map(|n| n.to_string())
                            })
                            .collect()
                    };
                    let changed = names_of(&new_tools) != names_of(&session.tools);
                    session.tools = new_tools;
                    let total = session.tools.len();
                    (
                        format!(
                            "MCP server \"{name}\" tools {}; total: {}.",
                            if changed { "refreshed" } else { "already up to date" },
                            total
                        ),
                        false,
                    )
                }
                Err(_) => (
                    format!(
                        "Error refreshing MCP server \"{name}\". Inspect MCP connection status for diagnostics."
                    ),
                    true,
                ),
            }
        }
        "reconnect" => {
            let shown_name = if name.is_empty() {
                "undefined".to_string()
            } else {
                name.clone()
            };
            let Some(cfg) = mcp_server_config(&name) else {
                return (
                    format!(
                        "MCP server \"{shown_name}\" reconnect failed. Check status for diagnostics."
                    ),
                    true,
                );
            };
            mcp_disconnect(&name);
            match mcp_ensure_session(&name, &cfg, &req.workspace) {
                Ok(arc) => {
                    let total = arc.lock().unwrap().tools.len();
                    (
                        format!(
                            "MCP server \"{shown_name}\" reconnected; tools: {total}."
                        ),
                        false,
                    )
                }
                Err(_) => (
                    format!(
                        "MCP server \"{shown_name}\" did not reconnect. Check the configuration and status."
                    ),
                    false,
                ),
            }
        }
        "reload" => {
            mcp_disconnect_all();
            let config = load_model_config_json();
            let names = configured_mcp_names();
            let mut connected = 0usize;
            let mut failed: Vec<String> = Vec::new();
            for srv_name in &names {
                let Some(srv_cfg) = config.get("mcpServers").and_then(|s| s.get(srv_name)) else {
                    continue;
                };
                if srv_cfg.get("disabled").and_then(|v| v.as_bool()).unwrap_or(false) {
                    continue;
                }
                match mcp_ensure_session(srv_name, srv_cfg, &req.workspace) {
                    Ok(_) => connected += 1,
                    Err(e) => failed.push(format!("{srv_name}: {e}")),
                }
            }
            if failed.is_empty() {
                (
                    format!(
                        "Successfully reloaded all MCP servers and updated toolsets. Connected: {connected}."
                    ),
                    false,
                )
            } else {
                (
                    format!(
                        "Successfully reloaded all MCP servers and updated toolsets. Connected: {connected}. Failed: {}.",
                        failed.join("; ")
                    ),
                    false,
                )
            }
        }
        _ => (format!("Error: Unknown action \"{action}\"."), true),
    }
}

pub(crate) fn execute_list_mcp_tools(args: &Value) -> (String, bool) {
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

pub(crate) fn execute_call_mcp_tool(req: &TurnRequest, tc: &ToolCallAccum, args: &Value, description: &str) -> (String, bool) {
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
    // MCP permission isolation: Chat YOLO mode must never authorize an MCP
    // call. Require an explicit session grant/approval regardless of YOLO.
    if !session_granted(&req.session_id) {
        if !ask_permission(req, tc, args, description, false) {
            return ("Permission denied by user".to_string(), true);
        }
    }
    let started = std::time::Instant::now();
    let session_arc = match mcp_ensure_session(&server, &cfg, &req.workspace) {
        Ok(s) => s,
        Err(e) => {
            mcp_metrics_record(
                &format!("{server}_{tool}"),
                started.elapsed().as_millis() as i64,
                true,
                0,
            );
            return (format!("Error: {e}"), true);
        }
    };
    let params = serde_json::json!({"name": tool, "arguments": arguments});
    let http_snapshot = {
        let mut session = session_arc.lock().unwrap();
        let next = if let McpTransport::Http {
            url,
            session_id,
            headers,
        } = &session.transport
        {
            Some((url.clone(), session_id.clone(), headers.clone()))
        } else {
            None
        };
        next.map(|(url, session_id, headers)| {
            session.next_id += 1;
            (url, session_id, headers, session.next_id)
        })
    };
    let (ret_text, ret_is_error, rec_failed, rec_bytes) = {
        let call_result = if let Some((url, session_id, headers, id)) = http_snapshot {
            // Release the per-server mutex across HTTP I/O so concurrent calls
            // do not serialize behind a slow or hung server.
            let request = serde_json::json!({
                "jsonrpc": "2.0",
                "id": id,
                "method": "tools/call",
                "params": params,
            });
            match mcp_http_post(&url, &request.to_string(), &headers, session_id.as_deref()) {
                Ok((status, new_sid, content_type, body)) => {
                    if let Some(sid) = new_sid {
                        let mut session = session_arc.lock().unwrap();
                        if let McpTransport::Http { session_id, .. } = &mut session.transport {
                            *session_id = Some(sid);
                        }
                    }
                    if !(200..300).contains(&status) {
                        Err(format!("MCP HTTP tools/call failed with status {status}: {body}"))
                    } else {
                        parse_mcp_jsonrpc_response(id, &content_type, &body)
                    }
                }
                Err(e) => Err(e),
            }
        } else {
            let mut session = session_arc.lock().unwrap();
            mcp_request_locked(&mut session, "tools/call", params)
        };
        match call_result {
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
                let bytes = text.len();
                (
                    text.chars().take(100_000).collect::<String>(),
                    is_error,
                    is_error,
                    bytes,
                )
            }
            Err(e) => (format!("Error: {e}"), true, true, 0usize),
        }
    };
    mcp_metrics_record(
        &format!("{server}_{tool}"),
        started.elapsed().as_millis() as i64,
        rec_failed,
        rec_bytes,
    );
    (ret_text, ret_is_error)
}

#[rune::function(keep)]
fn sa_mcp_status(server: &str) -> String {
    let guard = state().lock().unwrap();
    let found = guard
        .mcp_sessions
        .iter()
        .find(|s| s.lock().unwrap().name.eq_ignore_ascii_case(server))
        .map(|s| {
            let mut session = s.lock().unwrap();
            let names: Vec<String> = session
                .tools
                .iter()
                .filter_map(|t| t.get("name").and_then(|v| v.as_str()).map(|n| n.to_string()))
                .collect();
            (names, session.is_alive())
        });
    match found {
        Some((names, alive)) => {
            if alive {
                serde_json::json!({"status": "connected", "tools": names}).to_string()
            } else {
                serde_json::json!({"status": "error", "tools": names, "error": "process exited"}).to_string()
            }
        }
        None => {
            if let Some(err) = guard
                .mcp_errors
                .iter()
                .rev()
                .find(|(s, _)| s.eq_ignore_ascii_case(server))
                .map(|(_, e)| e.clone())
            {
                serde_json::json!({"status": "error", "tools": [], "error": err}).to_string()
            } else {
                serde_json::json!({"status": "not-connected", "tools": []}).to_string()
            }
        }
    }
}

pub(crate) fn register(m: &mut rune::Module) -> Result<(), rune::ContextError> {
    m.function_meta(sa_mcp_status__meta)?;
    Ok(())
}

#[cfg(test)]
mod error_tests {
    use super::{mcp_disconnect, mcp_ensure_session, mcp_session_error, sa_mcp_status};
    use serde_json::{json, Value};

    #[test]
    fn ensure_failure_records_and_disconnect_clears_error() {
        let name = format!("missing-mcp-{}", std::process::id());
        let cfg = json!({"command": "definitely-no-such-mcp-binary-xyz"});
        let ws = std::env::temp_dir().to_string_lossy().replace('\\', "/");
        let result = mcp_ensure_session(&name, &cfg, &ws);
        assert!(result.is_err(), "missing binary must fail");
        assert!(
            mcp_session_error(&name).is_some(),
            "failed session must retain an error for manage_mcp list"
        );
        let (attempts, delay) = super::mcp_retry_state(&name);
        assert_eq!(attempts, 1);
        assert_eq!(delay, Some(1_000));
        let status_err: Value = serde_json::from_str(&sa_mcp_status(&name)).unwrap();
        assert_eq!(status_err["status"], "error", "{status_err}");
        assert!(status_err["error"].as_str().is_some_and(|s| !s.is_empty()));
        mcp_disconnect(&name);
        assert_eq!(super::mcp_retry_state(&name), (0, None));
        assert!(mcp_session_error(&name).is_none());
        let status_cleared: Value = serde_json::from_str(&sa_mcp_status(&name)).unwrap();
        assert_eq!(status_cleared["status"], "not-connected", "{status_cleared}");
    }

    #[test]
    fn streamable_http_mcp_roundtrip_over_loopback() {
        use super::mcp_request_locked;
        use std::io::{Read as _, Write as _};
        use std::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let handle = std::thread::spawn(move || {
            for _ in 0..4 {
                let (mut sock, _) = listener.accept().unwrap();
                let mut buf = vec![0u8; 8192];
                let n = sock.read(&mut buf).unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]).into_owned();
                let body = req.split_once("\r\n\r\n").map(|(_, b)| b).unwrap_or("");
                let parsed: Value = serde_json::from_str(body).unwrap_or(Value::Null);
                let method = parsed["method"].as_str().unwrap_or("");
                let id = parsed["id"].as_i64().unwrap_or(0);
                let resp = match method {
                    "initialize" => {
                        let out = json!({"jsonrpc":"2.0","id":id,"result":{"protocolVersion":"2025-03-26","capabilities":{},"serverInfo":{"name":"loopback-http","version":"1.0"}}}).to_string();
                        format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nMcp-Session-Id: sess_http_1\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{out}", out.len())
                    }
                    "notifications/initialized" => {
                        "HTTP/1.1 202 Accepted\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".to_string()
                    }
                    "tools/list" => {
                        assert!(req.to_ascii_lowercase().contains("mcp-session-id: sess_http_1"), "missing session header: {req}");
                        let out = json!({"jsonrpc":"2.0","id":id,"result":{"tools":[{"name":"echo_http","description":"echo"}]}}).to_string();
                        format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n{:x}\r\n{out}\r\n0\r\n\r\n", out.len())
                    }
                    "tools/call" => {
                        assert!(req.to_ascii_lowercase().contains("mcp-session-id: sess_http_1"), "missing session header: {req}");
                        let sse = format!("event: message\ndata: {}\n\n", json!({"jsonrpc":"2.0","id":id,"result":{"content":[{"type":"text","text":"pong-sse"}]}}));
                        format!("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{sse}", sse.len())
                    }
                    _ => "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".to_string(),
                };
                let _ = sock.write_all(resp.as_bytes());
                let _ = sock.flush();
            }
        });

        let name = format!("http-mcp-{}", std::process::id());
        let cfg = json!({
            "transport": "streamable-http",
            "url": format!("http://127.0.0.1:{port}/mcp"),
            "headers": {"X-Test-Header": "ok"}
        });
        let arc = mcp_ensure_session(&name, &cfg, ".").expect("http mcp session");
        let status: Value = serde_json::from_str(&sa_mcp_status(&name)).unwrap();
        assert_eq!(status["status"], "connected", "{status}");
        assert_eq!(status["tools"][0], "echo_http", "{status}");

        let res = mcp_request_locked(
            &mut arc.lock().unwrap(),
            "tools/call",
            json!({"name": "echo_http", "arguments": {}}),
        )
        .expect("sse tools/call");
        assert_eq!(res["content"][0]["text"], "pong-sse", "{res}");

        mcp_disconnect(&name);
        handle.join().unwrap();
    }

    #[test]
    fn http_mcp_calls_do_not_serialize_on_session_mutex() {
        use std::io::{Read as _, Write as _};
        use std::net::TcpListener;
        use std::sync::{Arc, Barrier};

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let slow_entered = Arc::new(Barrier::new(2));
        let slow_release = Arc::new(Barrier::new(2));
        let entered_srv = slow_entered.clone();
        let release_srv = slow_release.clone();

        let srv = std::thread::spawn(move || {
            let mut handlers = Vec::new();
            for _ in 0..5 {
                let (mut sock, _) = listener.accept().unwrap();
                let entered = entered_srv.clone();
                let release = release_srv.clone();
                handlers.push(std::thread::spawn(move || {
                    let mut buf = vec![0u8; 8192];
                    let n = sock.read(&mut buf).unwrap_or(0);
                    let req = String::from_utf8_lossy(&buf[..n]).into_owned();
                    let body = req.split_once("\r\n\r\n").map(|(_, b)| b).unwrap_or("");
                    let parsed: Value = serde_json::from_str(body).unwrap_or(Value::Null);
                    let method = parsed["method"].as_str().unwrap_or("");
                    let id = parsed["id"].as_i64().unwrap_or(0);
                    let tool = parsed.pointer("/params/name").and_then(|v| v.as_str()).unwrap_or("");
                    let resp = match method {
                        "initialize" => {
                            let out = json!({"jsonrpc":"2.0","id":id,"result":{"protocolVersion":"2025-03-26","capabilities":{},"serverInfo":{"name":"conc","version":"1.0"}}}).to_string();
                            format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{out}", out.len())
                        }
                        "notifications/initialized" => {
                            "HTTP/1.1 202 Accepted\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".to_string()
                        }
                        "tools/list" => {
                            let out = json!({"jsonrpc":"2.0","id":id,"result":{"tools":[{"name":"slow"},{"name":"fast"}]}}).to_string();
                            format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{out}", out.len())
                        }
                        "tools/call" if tool == "slow" => {
                            entered.wait();
                            release.wait();
                            let out = json!({"jsonrpc":"2.0","id":id,"result":{"content":[{"type":"text","text":"slow-ok"}]}}).to_string();
                            format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{out}", out.len())
                        }
                        "tools/call" => {
                            let out = json!({"jsonrpc":"2.0","id":id,"result":{"content":[{"type":"text","text":"fast-ok"}]}}).to_string();
                            format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{out}", out.len())
                        }
                        _ => "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".to_string(),
                    };
                    let _ = sock.write_all(resp.as_bytes());
                    let _ = sock.flush();
                }));
            }
            for h in handlers {
                let _ = h.join();
            }
        });

        let dir = std::env::temp_dir().join(format!("sa-u71-conc-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let name = format!("conc-http-{}", std::process::id());
        let cfg = json!({
            "transport": "streamable-http",
            "url": format!("http://127.0.0.1:{port}/mcp"),
        });
        let session_arc = mcp_ensure_session(&name, &cfg, ".").expect("http session");
        let _ = crate::host::state().lock().unwrap().mcp_sessions.len();
        let slow_arc = session_arc.clone();
        let fast_arc = session_arc.clone();
        let url_base = format!("http://127.0.0.1:{port}/mcp");
        let slow_thread = std::thread::spawn(move || {
            let (url, sid, headers, id) = {
                let mut s = slow_arc.lock().unwrap();
                s.next_id += 1;
                let id = s.next_id;
                match &s.transport {
                    super::McpTransport::Http { url, session_id, headers } => {
                        (url.clone(), session_id.clone(), headers.clone(), id)
                    }
                    _ => unreachable!(),
                }
            };
            let req = json!({"jsonrpc":"2.0","id":id,"method":"tools/call","params":{"name":"slow","arguments":{}}}).to_string();
            super::mcp_http_post(&url, &req, &headers, sid.as_deref()).unwrap()
        });
        slow_entered.wait();
        // While slow call is blocked inside the server, fast call must acquire
        // the session mutex and finish immediately, then release slow!
        let (url, sid, headers, id) = {
            let mut s = fast_arc.lock().unwrap();
            s.next_id += 1;
            let id = s.next_id;
            match &s.transport {
                super::McpTransport::Http { url, session_id, headers } => {
                    (url.clone(), session_id.clone(), headers.clone(), id)
                }
                _ => unreachable!(),
            }
        };
        assert_eq!(url, url_base);
        let fast_req = json!({"jsonrpc":"2.0","id":id,"method":"tools/call","params":{"name":"fast","arguments":{}}}).to_string();
        let (status, _, _, body) = super::mcp_http_post(&url, &fast_req, &headers, sid.as_deref()).unwrap();
        assert_eq!(status, 200);
        assert!(body.contains("fast-ok"), "{body}");
        slow_release.wait();
        let (slow_status, _, _, slow_body) = slow_thread.join().unwrap();
        assert_eq!(slow_status, 200);
        assert!(slow_body.contains("slow-ok"), "{slow_body}");

        mcp_disconnect(&name);
        srv.join().unwrap();
        let _ = std::fs::remove_dir_all(&dir);
    }
}
