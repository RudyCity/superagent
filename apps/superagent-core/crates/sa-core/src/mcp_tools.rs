// MCP transport/management family: session spawn, JSON-RPC over stdio,
// tool listing/calling, metrics and manage_mcp executor.
use std::io::{BufRead as _, BufReader, Write as _};
use std::path::Path;
use std::sync::{Arc, Mutex, mpsc};

use serde_json::Value;

use crate::host::{
    ask_permission, current_config, hidden_command, load_model_config_json, now_ms_i64,
    session_granted, state, yolo_mode, ToolCallAccum, TurnRequest,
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

pub(crate) fn mcp_disconnect(name: &str) {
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
            let _ = session.child.kill();
        }
    }
}

pub(crate) fn mcp_disconnect_all() {
    let removed: Vec<Arc<Mutex<McpSession>>> = {
        let mut guard = state().lock().unwrap();
        guard.mcp_errors.clear();
        std::mem::take(&mut guard.mcp_sessions)
    };
    for arc in removed {
        if let Ok(mut session) = arc.lock() {
            let _ = session.child.kill();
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
    let alive = matches!(session.child.try_wait(), Ok(None));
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

pub(crate) struct McpSession {
    pub(crate) name: String,
    pub(crate) child: std::process::Child,
    pub(crate) stdin: std::process::ChildStdin,
    pub(crate) rx: mpsc::Receiver<String>,
    pub(crate) next_id: i64,
    pub(crate) tools: Vec<Value>,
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
    let result = mcp_ensure_session_inner(name, cfg, workspace);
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
                matches!(session.child.try_wait(), Ok(None))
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
            let alive = matches!(session.child.try_wait(), Ok(None));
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
            (
                "Successfully reloaded all MCP servers and updated toolsets.".to_string(),
                false,
            )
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
    let mut session = session_arc.lock().unwrap();
    let params = serde_json::json!({"name": tool, "arguments": arguments});
    let (ret_text, ret_is_error, rec_failed, rec_bytes) =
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
                let bytes = text.len();
                (
                    text.chars().take(100_000).collect::<String>(),
                    is_error,
                    is_error,
                    bytes,
                )
            }
            Err(e) => (format!("Error: {e}"), true, true, 0usize),
        };
    drop(session);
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

pub(crate) fn register(m: &mut rune::Module) -> Result<(), rune::ContextError> {
    m.function_meta(sa_mcp_status__meta)?;
    Ok(())
}

#[cfg(test)]
mod error_tests {
    use super::{mcp_disconnect, mcp_ensure_session, mcp_session_error};
    use serde_json::json;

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
        mcp_disconnect(&name);
        assert!(mcp_session_error(&name).is_none());
    }
}
