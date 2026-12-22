//! Native ACP (Agent Client Protocol) server host.
//!
//! Owns stdio/HTTP framing, session state, the Core HTTP/SSE client,
//! outbound permission requests, and turn threads. Protocol shaping
//! (initialize/session results, goal transform, event mapping) lives
//! in the Rune script `acp.rn` (apps/superagent-acp), mirroring the
//! TS acpServer/acpRuntime split: this host is the transport, the
//! script is the protocol brain. Turns execute against a running
//! native Core over its HTTP chat + SSE surface (like the attach
//! client), so agent behavior is Core-identical by construction.

use std::collections::{HashMap, HashSet};
use std::io::{BufRead, BufReader, Write};
use std::net::TcpStream;
use std::sync::{mpsc, Arc, Mutex};
use std::time::Duration;

use rune::{Context, Source, Sources, Vm};
use serde_json::{json, Value};

use crate::host::current_config;
use crate::mcp_anchor::http_loopback;
use crate::rune_natives::{now_ms_i64, rand_bytes};

pub struct AcpConfig {
    pub workspace: String,
    pub agent_name: String,
    pub agent_version: String,
    pub core_url: Option<String>,
    pub core_token: Option<String>,
    pub http_port: Option<u16>,
    pub http_host: String,
}

struct AcpSession {
    workspace: String,
    core_session: Option<String>,
    cancelled: bool,
    done_sent: bool,
    active_turn: bool,
}

#[allow(dead_code)]
struct PendingPermission {
    core_permission_id: String,
    core_session: String,
    acp_session: String,
    expires_at: i64,
}

enum Input {
    Line(String),
    SseLine(String, String), // acp session id, raw SSE data payload
    TurnGone(String),
}

struct AcpInner {
    sessions: HashMap<String, AcpSession>,
    seq: u64,
    outbound_counter: u64,
    pending_permissions: HashMap<String, PendingPermission>,
    http_waiters: HashMap<String, mpsc::Sender<String>>,
    cancelled_turns: Arc<Mutex<HashSet<String>>>,
    recent_updates: HashMap<String, Vec<String>>,
    turn_state: HashMap<String, String>,
    sse_clients: Vec<(Option<String>, mpsc::Sender<String>)>,
}

impl AcpInner {
    fn new() -> Self {
        AcpInner {
            sessions: HashMap::new(),
            seq: 0,
            outbound_counter: 1,
            pending_permissions: HashMap::new(),
            http_waiters: HashMap::new(),
            cancelled_turns: Arc::new(Mutex::new(HashSet::new())),
            recent_updates: HashMap::new(),
            turn_state: HashMap::new(),
            sse_clients: Vec::new(),
        }
    }
}

struct AcpRuntime {
    inner: Arc<Mutex<AcpInner>>,
    script_vm: Vm,
    config: AcpConfig,
    core_port: (u16, String), // resolved (port, token) filled at start
    http_mode: bool,
    stdout: Mutex<std::io::Stdout>,
    trigger_tx: mpsc::Sender<Input>,
    trigger_rx: mpsc::Receiver<Input>,
}

fn rpc_error(id_raw: &str, code: i64, message: &str) -> String {
    json!({
        "jsonrpc": "2.0",
        "id": serde_json::from_str::<Value>(id_raw).unwrap_or(Value::Null),
        "error": { "code": code, "message": message },
    })
    .to_string()
}

fn rpc_result(id_raw: &str, result: &Value) -> String {
    json!({
        "jsonrpc": "2.0",
        "id": serde_json::from_str::<Value>(id_raw).unwrap_or(Value::Null),
        "result": result,
    })
    .to_string()
}

pub(crate) fn resolve_core_endpoint(config: &AcpConfig) -> (u16, String) {
    // Explicit token wins; else newest server-info file in the config dir.
    let mut port: u16 = 7888;
    if let Some(url) = &config.core_url {
        if let Some(p) = url
            .rsplit(':')
            .next()
            .and_then(|s| s.split('/').next())
            .and_then(|s| s.parse::<u16>().ok())
        {
            port = p;
        }
    }
    let mut token = config.core_token.clone().unwrap_or_default();
    if token.is_empty() {
        if let Ok(v) = std::env::var("SUPERAGENT_CORE_TOKEN") {
            token = v;
        }
    }
    if token.is_empty() || config.core_url.is_none() {
        let config_dir = current_config().config_dir;
        let dir = std::path::Path::new(&config_dir);
        let mut best: Option<(i64, u16, String)> = None;
        if let Ok(entries) = std::fs::read_dir(dir) {
            for entry in entries.flatten() {
                let name = entry.file_name().to_string_lossy().to_string();
                if !name.starts_with("server-info") || !name.ends_with(".json") {
                    continue;
                }
                let Ok(raw) = std::fs::read_to_string(entry.path()) else { continue };
                let Ok(v) = serde_json::from_str::<Value>(&raw) else { continue };
                let p = v.get("port").and_then(|x| x.as_i64()).unwrap_or(0) as u16;
                let t = v
                    .get("authToken")
                    .and_then(|x| x.as_str())
                    .unwrap_or("")
                    .to_string();
                let started = v.get("startedAt").and_then(|x| x.as_i64()).unwrap_or(0);
                if p == 0 || t.is_empty() {
                    continue;
                }
                if best.as_ref().map(|(s, _, _)| started >= *s).unwrap_or(true) {
                    best = Some((started, p, t));
                }
            }
        }
        if let Some((_, p, t)) = best {
            if token.is_empty() {
                token = t;
            }
            if config.core_url.is_none() {
                port = p;
            }
        }
    }
    (port, token)
}

fn core_post(port: u16, token: &str, path: &str, body: &Value) -> Result<(u16, String), String> {
    http_loopback(
        port,
        "POST",
        path,
        if token.is_empty() { None } else { Some(token) },
        Some(&body.to_string()),
        Duration::from_secs(30),
    )
}

fn rand_session_suffix() -> String {
    // sess_<ms>_<6 base36 chars> mirror of the TS generator.
    const ALPHABET: &[u8] = b"0123456789abcdefghijklmnopqrstuvwxyz";
    let bytes = rand_bytes(6);
    bytes
        .iter()
        .map(|b| ALPHABET[(*b % 36) as usize] as char)
        .collect()
}

impl AcpRuntime {
    fn vm_call(&mut self, func: &str, args: (String,)) -> Result<String, String> {
        let output = self
            .script_vm
            .call([func], args)
            .map_err(|e| e.to_string())?;
        rune::from_value::<String>(output).map_err(|e| e.to_string())
    }

    fn vm_call2(&mut self, func: &str, a: String, b: String) -> Result<String, String> {
        let output = self
            .script_vm
            .call([func], (a, b))
            .map_err(|e| e.to_string())?;
        rune::from_value::<String>(output).map_err(|e| e.to_string())
    }

    fn vm_call3(&mut self, func: &str, a: String, b: String, c: String) -> Result<String, String> {
        let output = self
            .script_vm
            .call([func], (a, b, c))
            .map_err(|e| e.to_string())?;
        rune::from_value::<String>(output).map_err(|e| e.to_string())
    }

    fn emit_line(&self, line: &str) {
        // Stdout (stdio mode always writes; HTTP mode stdout unused but harmless
        // to also mirror when http_mode is false).
        if !self.http_mode {
            let mut out = self.stdout.lock().unwrap();
            let _ = writeln!(out, "{line}");
            let _ = out.flush();
        }
        // Hub broadcast + HTTP waiter resolution + recent-update recording.
        let mut inner = self.inner.lock().unwrap();
        let parsed: Value = serde_json::from_str(line).unwrap_or(Value::Null);
        if let Some(id) = parsed.get("id") {
            let key = id.to_string();
            if let Some(tx) = inner.http_waiters.remove(&key) {
                let _ = tx.send(line.to_string());
            }
        }
        // Record session/update payloads for SSE replay.
        if parsed.get("method").and_then(|v| v.as_str()) == Some("session/update") {
            self.record_session_update(&mut inner, &parsed, line);
        }
        let frame_name = parsed
            .get("method")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string())
            .unwrap_or_else(|| {
                if parsed.get("id").is_some() {
                    "response".to_string()
                } else {
                    "message".to_string()
                }
            });
        let frame = format!("event: {frame_name}\ndata: {line}\n\n");
        let target_session = parsed
            .get("params")
            .and_then(|p| p.get("sessionId"))
            .and_then(|v| v.as_str())
            .map(|s| s.to_string());
        inner.sse_clients.retain(|(filter, tx)| {
            let deliver = match filter {
                None => true,
                Some(want) => target_session.as_deref() == Some(want.as_str()),
            };
            if deliver {
                let _ = tx.send(frame.clone());
            }
            true
        });
    }

    fn record_session_update(&self, inner: &mut AcpInner, parsed: &Value, raw_line: &str) {
        let Some(session_id) = parsed
            .get("params")
            .and_then(|p| p.get("sessionId"))
            .and_then(|v| v.as_str())
            .map(|s| s.to_string())
        else {
            return;
        };
        let frame_name = parsed
            .get("method")
            .and_then(|v| v.as_str())
            .unwrap_or("message")
            .to_string();
        let sse_payload = format!("event: {frame_name}\ndata: {raw_line}\n\n");
        let queue = inner.recent_updates.entry(session_id.clone()).or_default();
        queue.push(sse_payload);
        if queue.len() > 100 {
            let excess = queue.len() - 100;
            queue.drain(..excess);
        }
        if let Some(update) = parsed.get("params").and_then(|p| p.get("update")) {
            if update.get("kind").and_then(|v| v.as_str()) == Some("status_change") {
                match update.get("status").and_then(|v| v.as_str()) {
                    Some("thinking") => {
                        inner.turn_state.insert(session_id, "thinking".to_string());
                    }
                    Some("done") | Some("error") => {
                        let st = update.get("status").and_then(|v| v.as_str()).unwrap_or("done").to_string();
                        inner.turn_state.insert(session_id, st);
                    }
                    _ => {}
                }
            }
        }
    }

    fn send_update(&self, acp_session: &str, update: Value) {
        let (seq, ts) = {
            let mut inner = self.inner.lock().unwrap();
            inner.seq += 1;
            (inner.seq, now_ms_i64())
        };
        let line = json!({
            "jsonrpc": "2.0",
            "method": "session/update",
            "params": {
                "sessionId": acp_session,
                "seq": seq,
                "timestamp": ts,
                "update": update,
            },
        })
        .to_string();
        self.emit_line(&line);
    }

    fn send_status(&self, acp_session: &str, status: &str, summary: &str) {
        self.send_update(
            acp_session,
            json!({ "kind": "status_change", "status": status, "summary": summary }),
        );
    }

    fn handle_line(&mut self, line: &str) {
        let parsed: Value = match serde_json::from_str(line) {
            Ok(v) => v,
            Err(_) => {
                self.emit_line(&rpc_error("null", -32700, "Parse error: Malformed JSON"));
                return;
            }
        };
        let obj = match parsed.as_object() {
            Some(o) => o.clone(),
            None => {
                self.emit_line(&rpc_error("null", -32600, "Invalid JSON-RPC 2.0 object"));
                return;
            }
        };
        let has_id = obj.contains_key("id");
        let id_raw = obj.get("id").map(|v| v.to_string()).unwrap_or_else(|| "null".to_string());
        let method = obj.get("method").and_then(|v| v.as_str()).unwrap_or("").to_string();
        let is_request = obj.get("jsonrpc").and_then(|v| v.as_str()) == Some("2.0")
            && !method.is_empty()
            && has_id;
        let is_notification = obj.get("jsonrpc").and_then(|v| v.as_str()) == Some("2.0")
            && !method.is_empty()
            && !has_id;
        let is_response = obj.get("jsonrpc").and_then(|v| v.as_str()) == Some("2.0")
            && has_id
            && (obj.contains_key("result") || obj.contains_key("error"));
        if is_response && method.is_empty() {
            self.handle_permission_response(&parsed);
            return;
        }
        if is_notification {
            // No notification handlers are registered (mirror TS default).
            return;
        }
        if !is_request {
            self.emit_line(&rpc_error("null", -32600, "Invalid JSON-RPC 2.0 object"));
            return;
        }
        let params = obj.get("params").cloned().unwrap_or(Value::Null);
        match method.as_str() {
            "initialize" => {
                let result_json = self.vm_call2(
                    "acp_initialize_result",
                    self.config.agent_name.clone(),
                    self.config.agent_version.clone(),
                );
                match result_json {
                    Ok(text) => {
                        match serde_json::from_str::<Value>(&text) {
                            Ok(result) => self.emit_line(&rpc_result(&id_raw, &result)),
                            Err(pe) => self.emit_line(&rpc_error(
                                &id_raw,
                                -32603,
                                &format!("initialize result not JSON ({pe}): {}", text.chars().take(200).collect::<String>()),
                            )),
                        }
                    }
                    Err(e) => self.emit_line(&rpc_error(&id_raw, -32603, &e)),
                }
            }
            "session/new" => {
                let workspace_param = params
                    .get("workspacePath")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string());
                let workspace_path = workspace_param.clone().unwrap_or_default();
                let workspace_echo = workspace_param
                    .unwrap_or_else(|| "__ACP_DEFAULT_WORKSPACE__".to_string());
                let session_id = params
                    .get("sessionId")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                    .map(|s| s.to_string())
                    .unwrap_or_else(|| format!("sess_{}_{}", now_ms_i64(), rand_session_suffix()));
                let created_at = now_ms_i64();
                {
                    let mut inner = self.inner.lock().unwrap();
                    inner.sessions.insert(
                        session_id.clone(),
                        AcpSession {
                            workspace: workspace_path.clone(),
                            core_session: None,
                            cancelled: false,
                            done_sent: false,
                            active_turn: false,
                        },
                    );
                }
                let result_text = self.vm_call3(
                    "acp_session_new_result",
                    session_id.clone(),
                    workspace_echo,
                    created_at.to_string(),
                );
                match result_text {
                    Ok(text) => {
                        let result: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
                        self.emit_line(&rpc_result(&id_raw, &result));
                    }
                    Err(e) => self.emit_line(&rpc_error(&id_raw, -32603, &e)),
                }
            }
            "session/cancel" => {
                let session_id = params.get("sessionId").and_then(|v| v.as_str()).unwrap_or("").to_string();
                let (exists, core_session) = {
                    let mut inner = self.inner.lock().unwrap();
                    match inner.sessions.get_mut(&session_id) {
                        Some(sess) => (true, sess.core_session.clone()),
                        None => (false, None),
                    }
                };
                if !exists {
                    self.emit_line(&rpc_error(&id_raw, -32001, &format!("Session {session_id} not found")));
                    return;
                }
                {
                    let mut inner = self.inner.lock().unwrap();
                    if let Some(sess) = inner.sessions.get_mut(&session_id) {
                        sess.cancelled = true;
                    }
                    inner.cancelled_turns.lock().unwrap().insert(session_id.clone());
                }
                // Cooperative abort of the underlying Core turn (slice
                // 162): the Core loop observes the flag between rounds
                // and settles the turn as cancelled over SSE.
                if let Some(core_sid) = core_session.filter(|s| !s.is_empty()) {
                    let (port, token) = self.core_port.clone();
                    let _ = core_post(port, &token, "/api/abort", &json!({ "sessionId": core_sid }));
                }
                self.emit_line(&rpc_result(
                    &id_raw,
                    &json!({ "sessionId": session_id, "cancelled": true, "stoppedAt": now_ms_i64() }),
                ));
            }
            "session/prompt" => {
                let session_id = params.get("sessionId").and_then(|v| v.as_str()).unwrap_or("").to_string();
                let exists = self.inner.lock().unwrap().sessions.contains_key(&session_id);
                if !exists {
                    self.emit_line(&rpc_error(&id_raw, -32001, &format!("Session {session_id} not found")));
                    return;
                }
                let prompt_id = format!("prompt_{}", now_ms_i64());
                // Transform (goal mode etc.) via Rune, send pre-updates, spawn turn.
                let transformed_text = self.vm_call("acp_prompt_transform", (params.to_string(),));
                let (prompt_content, pre_updates) = match transformed_text {
                    Ok(text) => {
                        let v: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
                        let p = v.get("prompt").and_then(|x| x.as_str()).unwrap_or("").to_string();
                        let updates: Vec<Value> = v
                            .get("updates")
                            .and_then(|x| x.as_array())
                            .cloned()
                            .unwrap_or_default();
                        (p, updates)
                    }
                    Err(_) => (String::new(), Vec::new()),
                };
                for update in &pre_updates {
                    self.send_update(&session_id, update.clone());
                }
                self.start_turn_thread(session_id.clone(), prompt_content);
                self.emit_line(&rpc_result(
                    &id_raw,
                    &json!({
                        "promptId": prompt_id,
                        "sessionId": session_id,
                        "accepted": true,
                        "startedAt": now_ms_i64(),
                    }),
                ));
            }
            other => {
                self.emit_line(&rpc_error(&id_raw, -32601, &format!("Method '{other}' not found")));
            }
        }
    }

    fn handle_permission_response(&mut self, parsed: &Value) {
        let id_key = parsed.get("id").map(|v| v.to_string()).unwrap_or_default();
        // Outbound ids are strings like perm_req_1; JSON-RPC id echo keeps quotes.
        let plain_id = parsed
            .get("id")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string())
            .unwrap_or_else(|| id_key.trim_matches('"').to_string());
        let pending = {
            let mut inner = self.inner.lock().unwrap();
            inner.pending_permissions.remove(&plain_id).or_else(|| inner.pending_permissions.remove(&id_key))
        };
        let Some(pending) = pending else {
            return;
        };
        let decision = parsed
            .get("result")
            .and_then(|r| r.get("decision"))
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let approval: Value = match decision {
            "approved" => json!(true),
            "approved_session" => json!("session"),
            _ => json!(false),
        };
        let (port, token) = self.core_port.clone();
        let body = json!({
            "permissionId": pending.core_permission_id,
            "approval": approval,
            "sessionId": pending.core_session,
        });
        let _ = core_post(port, &token, "/api/approve", &body);
    }

    fn start_turn_thread(&mut self, acp_session: String, prompt_content: String) {
        let (core_port, token) = self.core_port.clone();
        let default_workspace = self.config.workspace.clone();
        let (workspace, existing_core) = {
            let mut inner = self.inner.lock().unwrap();
            match inner.sessions.get_mut(&acp_session) {
                Some(sess) => {
                    sess.active_turn = true;
                    sess.done_sent = false;
                    sess.cancelled = false;
                    (sess.workspace.clone(), sess.core_session.clone())
                }
                None => return,
            }
        };
        let workspace = if workspace.is_empty() {
            default_workspace
        } else {
            workspace
        };
        {
            let inner = self.inner.lock().unwrap();
            inner.cancelled_turns.lock().unwrap().remove(&acp_session);
        }
        let tx = self.trigger_tx.clone();
        let cancelled = self.inner.lock().unwrap().cancelled_turns.clone();
        std::thread::spawn(move || {
            run_turn_thread(acp_session, prompt_content, workspace, existing_core, core_port, token, tx, cancelled);
        });
    }

    fn handle_sse_event(&mut self, acp_session: &str, data: &str) {
        // Terminal turn status handled host-side (dedupe with agent done).
        let parsed: Value = serde_json::from_str(data).unwrap_or(Value::Null);
        let top_type = parsed.get("type").and_then(|v| v.as_str()).unwrap_or("").to_string();
        if top_type == "chat_turn_status" {
            let state = parsed.get("state").and_then(|v| v.as_str()).unwrap_or("").to_string();
            let terminal = matches!(state.as_str(), "completed" | "failed" | "cancelled" | "interrupted");
            if terminal {
                let (was_cancelled, already_done) = {
                    let inner = self.inner.lock().unwrap();
                    let sess = inner.sessions.get(acp_session);
                    (
                        sess.map(|s| s.cancelled).unwrap_or(false),
                        sess.map(|s| s.done_sent).unwrap_or(false),
                    )
                };
                if was_cancelled {
                    if !already_done {
                        self.send_status(acp_session, "done", "Task aborted by user");
                    }
                } else if state == "completed" {
                    if !already_done {
                        self.send_status(acp_session, "done", "Completed turn");
                    }
                } else if state == "failed" {
                    let summary = parsed
                        .get("error")
                        .and_then(|v| v.as_str())
                        .map(|s| s.to_string())
                        .filter(|s| !s.is_empty())
                        .unwrap_or_else(|| "Execution error".to_string());
                    self.send_status(acp_session, "error", &summary);
                }
                let mut inner = self.inner.lock().unwrap();
                if let Some(sess) = inner.sessions.get_mut(acp_session) {
                    sess.active_turn = false;
                }
            }
            return;
        }
        let mapped = match self.vm_call("acp_map_event", (data.to_string(),)) {
            Ok(text) => text,
            Err(_) => return,
        };
        if mapped.trim().is_empty() {
            return;
        }
        let value: Value = match serde_json::from_str(&mapped) {
            Ok(v) => v,
            Err(_) => return,
        };
        if let Some(perm) = value.get("__permission") {
            self.forward_permission(acp_session, perm);
            return;
        }
        if let Some(q) = value.get("__question") {
            self.forward_question(acp_session, q);
            return;
        }
        // Track done_sent for status_change done updates.
        if value.get("kind").and_then(|v| v.as_str()) == Some("status_change")
            && value.get("status").and_then(|v| v.as_str()) == Some("done")
        {
            let mut inner = self.inner.lock().unwrap();
            if let Some(sess) = inner.sessions.get_mut(acp_session) {
                sess.done_sent = true;
            }
        }
        self.send_update(acp_session, value);
    }

    fn forward_permission(&mut self, acp_session: &str, perm: &Value) {
        let permission_id = perm.get("permissionId").and_then(|v| v.as_str()).unwrap_or("").to_string();
        let tool_call = perm.get("toolCall").cloned().unwrap_or(Value::Null);
        let tool_name = tool_call.get("name").and_then(|v| v.as_str()).unwrap_or("system_tool").to_string();
        let is_write = tool_name.contains("write") || tool_name.contains("edit");
        let description = perm.get("description").and_then(|v| v.as_str()).unwrap_or("").to_string();
        let core_session = perm.get("sessionId").and_then(|v| v.as_str()).unwrap_or("").to_string();
        let workspace = perm.get("workspace").and_then(|v| v.as_str()).unwrap_or("").to_string();
        let outbound_id = {
            let mut inner = self.inner.lock().unwrap();
            let n = inner.outbound_counter;
            inner.outbound_counter += 1;
            format!("perm_req_{n}")
        };
        {
            let mut inner = self.inner.lock().unwrap();
            inner.pending_permissions.insert(
                outbound_id.clone(),
                PendingPermission {
                    core_permission_id: permission_id.clone(),
                    core_session,
                    acp_session: acp_session.to_string(),
                    expires_at: now_ms_i64() + 300_000,
                },
            );
        }
        let request = json!({
            "jsonrpc": "2.0",
            "id": outbound_id,
            "method": "session/request_permission",
            "params": {
                "permissionId": permission_id,
                "sessionId": acp_session,
                "workspacePath": workspace,
                "action": if is_write { "file_write" } else { "command_execute" },
                "target": tool_name,
                "description": description,
                "riskLevel": if is_write { "medium" } else { "high" },
                "expiresInMs": 300000,
            },
        });
        self.emit_line(&request.to_string());
    }

    fn forward_question(&mut self, acp_session: &str, q: &Value) {
        let question_id = q.get("questionId").and_then(|v| v.as_str()).unwrap_or("").to_string();
        let question = q.get("question").and_then(|v| v.as_str()).unwrap_or("").to_string();
        let options: Vec<String> = q
            .get("options")
            .and_then(|v| v.as_array())
            .map(|arr| arr.iter().filter_map(|o| o.as_str().map(|s| s.to_string())).collect())
            .unwrap_or_default();
        let core_session = {
            let inner = self.inner.lock().unwrap();
            inner
                .sessions
                .get(acp_session)
                .and_then(|s| s.core_session.clone())
                .unwrap_or_default()
        };
        let answer = if (question.contains("maximum iteration limit") || question.contains("iteration limit"))
            && options.iter().any(|o| o == "Yes, continue")
        {
            self.send_status(acp_session, "thinking", "Auto-continuing iteration block for long loop...");
            "Yes, continue".to_string()
        } else {
            options.first().cloned().unwrap_or_default()
        };
        let (port, token) = self.core_port.clone();
        let body = json!({
            "questionId": question_id,
            "answer": answer,
            "sessionId": core_session,
        });
        let _ = core_post(port, &token, "/api/answer", &body);
    }

    fn expire_permissions(&mut self) {
        let now = now_ms_i64();
        let expired: Vec<(String, PendingPermission)> = {
            let mut inner = self.inner.lock().unwrap();
            let keys: Vec<String> = inner
                .pending_permissions
                .iter()
                .filter(|(_, p)| p.expires_at <= now)
                .map(|(k, _)| k.clone())
                .collect();
            keys.into_iter()
                .filter_map(|k| inner.pending_permissions.remove(&k).map(|p| (k, p)))
                .collect()
        };
        let (port, token) = self.core_port.clone();
        for (_, pending) in expired {
            let body = json!({
                "permissionId": pending.core_permission_id,
                "approval": false,
                "sessionId": pending.core_session,
            });
            let _ = core_post(port, &token, "/api/approve", &body);
        }
    }
}

fn run_turn_thread(
    acp_session: String,
    prompt_content: String,
    workspace: String,
    existing_core: Option<String>,
    core_port: u16,
    token: String,
    tx: mpsc::Sender<Input>,
    cancelled: Arc<Mutex<HashSet<String>>>,
) {
    // 1) Reuse the ACP session's Core session when present (TS keeps one
    // agent per ACP session); otherwise init a fresh one.
    let core_session = match existing_core.filter(|v| !v.is_empty()) {
        Some(id) => id,
        None => {
            let init_body = json!({ "workspace": workspace });
            let id = match core_post(core_port, &token, "/api/init", &init_body) {
                Ok((status, body)) if status == 200 => {
                    let parsed: Value = serde_json::from_str(&body).unwrap_or(Value::Null);
                    parsed
                        .get("sessionId")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string()
                }
                _ => String::new(),
            };
            if id.is_empty() {
                let _ = tx.send(Input::SseLine(
                    acp_session.clone(),
                    json!({ "type": "error", "message": "Failed to initialize Core session" }).to_string(),
                ));
                let _ = tx.send(Input::TurnGone(acp_session));
                return;
            }
            // Record core session id via a synthetic SSE input handled by main loop.
            let _ = tx.send(Input::SseLine(
                acp_session.clone(),
                json!({ "__acp_core_session__": id.clone() }).to_string(),
            ));
            id
        }
    };

    // 2) Subscribe SSE.
    let mut stream = match TcpStream::connect(("127.0.0.1", core_port)) {
        Ok(s) => s,
        Err(_) => {
            let _ = tx.send(Input::TurnGone(acp_session));
            return;
        }
    };
    stream.set_read_timeout(Some(Duration::from_millis(500))).ok();
    let mut req = format!(
        "GET /api/events?sessionId={} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nAccept: text/event-stream\r\nConnection: close\r\n",
        core_session, core_port
    );
    if !token.is_empty() {
        req.push_str(&format!("Authorization: Bearer {token}\r\n"));
    }
    req.push_str(&format!(
        "x-workspace-path: {}\r\nx-client-mode: tline\r\n\r\n",
        workspace.replace('\\', "/")
    ));
    if stream.write_all(req.as_bytes()).is_err() {
        let _ = tx.send(Input::TurnGone(acp_session));
        return;
    }
    let mut reader = BufReader::new(stream);
    // Consume response head.
    let mut head_line = String::new();
    loop {
        head_line.clear();
        match reader.read_line(&mut head_line) {
            Ok(0) => {
                let _ = tx.send(Input::TurnGone(acp_session));
                return;
            }
            Ok(_) => {
                if head_line.trim().is_empty() {
                    break;
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::WouldBlock || e.kind() == std::io::ErrorKind::TimedOut => {
                if is_cancelled(&cancelled, &acp_session) {
                    let _ = tx.send(Input::TurnGone(acp_session));
                    return;
                }
                continue;
            }
            Err(_) => {
                let _ = tx.send(Input::TurnGone(acp_session));
                return;
            }
        }
    }

    // 3) Post chat.
    let chat_body = json!({
        "message": prompt_content,
        "sessionId": core_session,
        "clientMessageId": format!("acp_{}", now_ms_i64()),
    });
    let _ = core_post(core_port, &token, "/api/chat", &chat_body);

    // 4) Forward SSE data lines until terminal/cancel/EOF.
    let mut line = String::new();
    loop {
        if is_cancelled(&cancelled, &acp_session) {
            break;
        }
        line.clear();
        match reader.read_line(&mut line) {
            Ok(0) => break,
            Ok(_) => {
                let trimmed = line.trim_end_matches(['\r', '\n']);
                if let Some(data) = trimmed.strip_prefix("data:") {
                    let payload = data.trim().to_string();
                    if !payload.is_empty() {
                        let _ = tx.send(Input::SseLine(acp_session.clone(), payload));
                    }
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::WouldBlock || e.kind() == std::io::ErrorKind::TimedOut => {
                continue;
            }
            Err(_) => break,
        }
    }
    let _ = tx.send(Input::TurnGone(acp_session));
}

fn is_cancelled(cancelled: &Arc<Mutex<HashSet<String>>>, acp_session: &str) -> bool {
    cancelled.lock().map(|s| s.contains(acp_session)).unwrap_or(false)
}

fn build_vm(script: &str) -> Result<Vm, String> {
    let mut context = Context::with_default_modules().map_err(|e| e.to_string())?;
    let natives = crate::rune_natives::module().map_err(|e| e.to_string())?;
    context.install(natives).map_err(|e| e.to_string())?;
    let runtime = Arc::new(context.runtime().map_err(|e| e.to_string())?);
    let mut sources = Sources::new();
    let source = Source::memory(script).map_err(|e| e.to_string())?;
    sources.insert(source).map_err(|e| e.to_string())?;
    let mut diagnostics = rune::Diagnostics::new();
    let prepared = rune::prepare(&mut sources)
        .with_context(&context)
        .with_diagnostics(&mut diagnostics)
        .build();
    let unit = match prepared {
        Ok(u) => u,
        Err(error) => {
            if !diagnostics.is_empty() {
                use rune::termcolor::{ColorChoice, StandardStream};
                let mut writer = StandardStream::stderr(ColorChoice::Never);
                let _ = diagnostics.emit(&mut writer, &sources);
            }
            return Err(error.to_string());
        }
    };
    Ok(Vm::new(runtime, Arc::new(unit)))
}

pub fn run_acp_stdio(script: &str, config: AcpConfig) -> i32 {
    let vm = match build_vm(script) {
        Ok(v) => v,
        Err(e) => {
            eprintln!("superagent-acp: failed to build Rune script: {e}");
            return 1;
        }
    };
    let (core_port, core_token) = resolve_core_endpoint(&config);
    let (tx, rx) = mpsc::channel::<Input>();
    let tx_stdin = tx.clone();
    std::thread::spawn(move || {
        let stdin = std::io::stdin();
        let mut reader = BufReader::new(stdin.lock());
        let mut line = String::new();
        loop {
            line.clear();
            match reader.read_line(&mut line) {
                Ok(0) | Err(_) => break,
                Ok(_) => {
                    let trimmed = line.trim().to_string();
                    if !trimmed.is_empty() && tx_stdin.send(Input::Line(trimmed)).is_err() {
                        break;
                    }
                }
            }
        }
    });
    let mut runtime = AcpRuntime {
        inner: Arc::new(Mutex::new(AcpInner::new())),
        script_vm: vm,
        core_port: (core_port, core_token),
        config,
        http_mode: false,
        stdout: Mutex::new(std::io::stdout()),
        trigger_tx: tx,
        trigger_rx: rx,
    };
    runtime.run_loop()
}

impl AcpRuntime {
    fn run_loop(&mut self) -> i32 {
        loop {
            let input = match self.trigger_rx.recv_timeout(Duration::from_millis(250)) {
                Ok(v) => Some(v),
                Err(mpsc::RecvTimeoutError::Timeout) => {
                    self.expire_permissions();
                    continue;
                }
                Err(mpsc::RecvTimeoutError::Disconnected) => None,
            };
            let Some(input) = input else { break };
            match input {
                Input::Line(line) => self.handle_line(&line),
                Input::SseLine(acp_session, data) => {
                    if let Some(core_sid) = data
                        .strip_prefix("{\"__acp_core_session__\":\"")
                        .and_then(|rest| rest.strip_suffix("\"}"))
                    {
                        let mut inner = self.inner.lock().unwrap();
                        if let Some(sess) = inner.sessions.get_mut(&acp_session) {
                            sess.core_session = Some(core_sid.to_string());
                        }
                        continue;
                    }
                    self.handle_sse_event(&acp_session, &data);
                }
                Input::TurnGone(acp_session) => {
                    let was_cancelled = {
                        let mut inner = self.inner.lock().unwrap();
                        let cancelled = inner
                            .sessions
                            .get(&acp_session)
                            .map(|s| s.cancelled)
                            .unwrap_or(false);
                        if let Some(sess) = inner.sessions.get_mut(&acp_session) {
                            sess.active_turn = false;
                        }
                        cancelled
                    };
                    if was_cancelled {
                        self.send_status(&acp_session, "done", "Task aborted by user");
                    }
                }
            }
            self.expire_permissions();
        }
        0
    }
}

pub fn run_acp_http(script: &str, config: AcpConfig, port: u16, host: String) -> i32 {
    let vm = match build_vm(script) {
        Ok(v) => v,
        Err(e) => {
            eprintln!("superagent-acp: failed to build Rune script: {e}");
            return 1;
        }
    };
    let (core_port, core_token) = resolve_core_endpoint(&config);
    let (tx, rx) = mpsc::channel::<Input>();
    let inner = Arc::new(Mutex::new(AcpInner::new()));
    let listener = match std::net::TcpListener::bind((host.as_str(), port)) {
        Ok(l) => l,
        Err(e) => {
            eprintln!("superagent-acp: bind {host}:{port} failed: {e}");
            return 1;
        }
    };
    listener.set_nonblocking(true).ok();
    let http_inner = inner.clone();
    let http_tx = tx.clone();
    let accept_thread = std::thread::spawn(move || {
        loop {
            match listener.accept() {
                Ok((stream, _)) => {
                    // On Windows, accepted sockets inherit the listener's non-blocking
                    // mode and fail immediately with WSAEWOULDBLOCK on read.
                    let _ = stream.set_nonblocking(false);
                    let inner = http_inner.clone();
                    let tx = http_tx.clone();
                    std::thread::spawn(move || {
                        handle_http_connection(stream, inner, tx);
                    });
                }
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    std::thread::sleep(Duration::from_millis(50));
                }
                Err(_) => break,
            }
        }
    });
    let mut runtime = AcpRuntime {
        inner: inner.clone(),
        script_vm: vm,
        core_port: (core_port, core_token),
        config,
        http_mode: true,
        stdout: Mutex::new(std::io::stdout()),
        trigger_tx: tx,
        trigger_rx: rx,
    };
    let _ = accept_thread;
    runtime.run_loop()
}

fn handle_http_connection(
    mut stream: TcpStream,
    inner: Arc<Mutex<AcpInner>>,
    tx: mpsc::Sender<Input>,
) {
    let _ = stream.set_nonblocking(false);
    stream.set_read_timeout(Some(Duration::from_secs(30))).ok();
    let (head_text, prefix) = match crate::mcp_anchor::read_until_head(&mut stream, 64 * 1024) {
        Ok(v) => v,
        Err(_) => return,
    };
    let head = match crate::mcp_anchor::parse_head(&head_text) {
        Ok(h) => h,
        Err(_) => {
            write_http(&mut stream, 400, "application/json", &[], "");
            return;
        }
    };
    let pathname = head.raw_target.split('?').next().unwrap_or("").to_string();
    let cors: Vec<(String, String)> = vec![
        ("Access-Control-Allow-Origin".to_string(), "*".to_string()),
        ("Access-Control-Allow-Methods".to_string(), "GET, POST, OPTIONS".to_string()),
        (
            "Access-Control-Allow-Headers".to_string(),
            "Content-Type, Authorization, x-workspace-path".to_string(),
        ),
    ];
    if head.method == "OPTIONS" {
        write_http(&mut stream, 204, "application/json", &cors, "");
        return;
    }
    if pathname == "/api/acp/stream" && head.method == "GET" {
        let session_filter = head
            .raw_target
            .split('?')
            .nth(1)
            .and_then(|q| {
                q.split('&').find_map(|kv| {
                    kv.strip_prefix("sessionId=")
                        .map(|v| crate::mcp_oauth::url_decode(v))
                })
            })
            .unwrap_or_default();
        let mut resp = String::from(
            "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream; charset=utf-8\r\nCache-Control: no-store, no-transform\r\nConnection: keep-alive\r\nX-Accel-Buffering: no\r\n",
        );
        for (k2, v2) in &cors {
            resp.push_str(&format!("{k2}: {v2}\r\n"));
        }
        resp.push_str("\r\n: heartbeat\r\n\r\n");
        if stream.write_all(resp.as_bytes()).is_err() {
            return;
        }
        {
            let guard = inner.lock().unwrap();
            if !session_filter.is_empty() {
                if let Some(queue) = guard.recent_updates.get(&session_filter) {
                    for payload in queue {
                        let _ = stream.write_all(payload.as_bytes());
                    }
                }
                if let Some(state) = guard.turn_state.get(&session_filter) {
                    if state == "done" || state == "error" {
                        let frame = json!({
                            "jsonrpc": "2.0",
                            "method": "session/update",
                            "params": {
                                "sessionId": session_filter,
                                "update": {
                                    "kind": "status_change",
                                    "status": state,
                                    "summary": if state == "done" { "Completed turn" } else { "Execution error" },
                                },
                            },
                        });
                        let _ = stream.write_all(format!("event: session/update\ndata: {frame}\n\n").as_bytes());
                    }
                }
            }
        }
        let (tx2, rx2) = mpsc::channel::<String>();
        {
            let mut guard = inner.lock().unwrap();
            guard.sse_clients.push((
                if session_filter.is_empty() { None } else { Some(session_filter.clone()) },
                tx2,
            ));
        }
        stream.set_read_timeout(Some(Duration::from_millis(500))).ok();
        loop {
            match rx2.recv_timeout(Duration::from_millis(500)) {
                Ok(payload) => {
                    if stream.write_all(payload.as_bytes()).is_err() {
                        break;
                    }
                    let _ = stream.flush();
                }
                Err(mpsc::RecvTimeoutError::Timeout) => {
                    // Detect client disconnect via zero-byte peek is unreliable;
                    // rely on write failures. Send keepalive comment.
                    if stream.write_all(b": heartbeat\n\n").is_err() {
                        break;
                    }
                }
                Err(mpsc::RecvTimeoutError::Disconnected) => break,
            }
        }
        return;
    }
    if pathname == "/api/acp" && head.method == "POST" {
        let body = match crate::mcp_anchor::read_request_body(&mut stream, &head, &prefix) {
            Ok(b) => b,
            Err(_) => {
                write_http(&mut stream, 400, "application/json", &cors, "");
                return;
            }
        };
        let body_text = String::from_utf8_lossy(&body).to_string();
        let parsed: Value = match serde_json::from_str(&body_text) {
            Ok(v) => v,
            Err(_) => {
                let err = json!({ "jsonrpc": "2.0", "id": null, "error": { "code": -32700, "message": "Invalid JSON payload" } });
                write_http(&mut stream, 400, "application/json", &cors, &err.to_string());
                return;
            }
        };
        let is_request = parsed.get("jsonrpc").and_then(|v| v.as_str()) == Some("2.0")
            && parsed.get("method").and_then(|v| v.as_str()).map(|m| !m.is_empty()).unwrap_or(false)
            && parsed.as_object().map(|o| o.contains_key("id")).unwrap_or(false);
        if !is_request {
            let err = json!({ "jsonrpc": "2.0", "id": null, "error": { "code": -32600, "message": "Expected JSON-RPC 2.0 request" } });
            write_http(&mut stream, 400, "application/json", &cors, &err.to_string());
            return;
        }
        let request_id = parsed.get("id").map(|v| v.to_string()).unwrap_or_else(|| "null".to_string());
        let (resp_tx, resp_rx) = mpsc::channel::<String>();
        {
            let mut guard = inner.lock().unwrap();
            guard.http_waiters.insert(request_id.clone(), resp_tx);
        }
        if tx.send(Input::Line(body_text)).is_err() {
            write_http(&mut stream, 500, "application/json", &cors, "{\"error\":\"runtime unavailable\"}");
            return;
        }
        match resp_rx.recv_timeout(Duration::from_secs(120)) {
            Ok(line) => write_http(&mut stream, 200, "application/json", &cors, &line),
            Err(_) => write_http(&mut stream, 500, "application/json", &cors, "{\"error\":\"ACP response timeout\"}"),
        }
        return;
    }
    write_http(
        &mut stream,
        404,
        "application/json",
        &cors,
        &json!({ "error": format!("Not Found: {pathname}") }).to_string(),
    );
}

fn write_http(stream: &mut TcpStream, status: u16, content_type: &str, extra: &[(String, String)], body: &str) {
    let reason = match status {
        200 => "OK",
        202 => "Accepted",
        204 => "No Content",
        400 => "Bad Request",
        401 => "Unauthorized",
        404 => "Not Found",
        405 => "Method Not Allowed",
        500 => "Internal Server Error",
        502 => "Bad Gateway",
        _ => "Status",
    };
    let mut resp = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: close\r\n",
        body.len()
    );
    for (k, v) in extra {
        resp.push_str(&format!("{k}: {v}\r\n"));
    }
    resp.push_str("\r\n");
    resp.push_str(body);
    let _ = stream.write_all(resp.as_bytes());
    let _ = stream.flush();
}
