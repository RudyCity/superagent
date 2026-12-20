// Browser CDP family: managed CDP client, page actions, frames,
// coordinator leases, recorder/workflows, terminal bridge and archive.
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

use serde_json::{Map, Value};

use crate::host::{
    ask_permission, current_config, file_policy, hidden_command, home_dir, http_get_full,
    http_get_text,
    iso_from_ms, normalize_cmp_path, now_ms_i64, pl_as_string, pl_content_matches, rand_bytes, resolve_against_workspace, resolve_path, run_hidden, sa_uuid,
    session_granted, state, yolo_mode, Policy, core_http_read_response,
    ToolCallAccum, TurnRequest,
};
use crate::pdf_tools::{resolve_bundled_script, resolve_bundled_script_dir};
use crate::remember_tools::rm_arg_string;
use crate::service_tools::{svc_http_get, svc_now_ms};
use crate::shared_tools::{take_utf16, utf16_len};
use crate::studio_tools::stu_normalize_path;
use crate::team_tools::team_arg_string;

const CDP_PORT_CLOSED_MSG: &str = "Chrome is not running with --remote-debugging-port=9222. Launch Chrome via launch_chrome_profile(remoteDebuggingPort: 9222) or run scripts/chrome-debug.bat, then retry. launch_chrome_profile uses an isolated debug profile, so it starts without closing or killing the user's running Chrome instances. FORBIDDEN: Do NOT attempt to kill the user's running Chrome processes with taskkill or shell commands.";

pub(crate) fn cdp_port(args: &Value) -> u16 {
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

pub(crate) fn cdp_http_get_json(port: u16, path: &str) -> Result<Value, String> {
    let url = format!("http://127.0.0.1:{port}{path}");
    let mut attempt = http_get_text(&url);
    if let Err(error) = &attempt {
        let refused = error.contains("10061")
            || error.to_lowercase().contains("connection refused");
        if refused && cdp_auto_launch(port) {
            attempt = http_get_text(&url);
        }
    }
    match attempt {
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

fn cdp_auto_launch_allowed(port: u16) -> bool {
    if port != 9222 || cfg!(test) {
        return false;
    }
    if std::env::var("SUPERAGENT_CDP_AUTO_LAUNCH").ok().as_deref() == Some("0") {
        return false;
    }
    let testing = std::env::var("NODE_ENV").ok().as_deref() == Some("test")
        || std::env::var("VITEST").ok().as_deref() == Some("true");
    !testing
        || std::env::var("SUPERAGENT_ALLOW_TEST_BROWSER_LAUNCH").ok().as_deref() == Some("1")
}

/// TS `ensureCdpRunning` equivalent for the default 9222 port: launch the
/// isolated debug-profile Chrome, then briefly wait for the CDP socket.
fn cdp_auto_launch(port: u16) -> bool {
    if !cdp_auto_launch_allowed(port) {
        return false;
    }
    static LAST_ATTEMPT: OnceLock<Mutex<std::collections::HashMap<u16, i64>>> = OnceLock::new();
    {
        let now = now_ms_i64();
        let cache = LAST_ATTEMPT.get_or_init(|| Mutex::new(std::collections::HashMap::new()));
        if let Ok(mut guard) = cache.lock() {
            if guard.get(&port).is_some_and(|last| now - *last < 10_000) {
                return false;
            }
            guard.insert(port, now);
        }
    }
    let Some(exe) = chrome_discover_executable() else {
        return false;
    };
    let home_slashed = home_dir().to_string_lossy().replace('\\', "/");
    let dir = format!("{home_slashed}/.superagent-r/chrome-debug-profile");
    let _ = std::fs::create_dir_all(&dir);
    #[allow(unused_mut)]
    let mut args: Vec<String> = vec![
        format!("--remote-debugging-port={port}"),
        "--remote-debugging-address=127.0.0.1".to_string(),
        format!("--user-data-dir={dir}"),
        "--profile-directory=Default".to_string(),
        "--no-first-run".to_string(),
        "--no-default-browser-check".to_string(),
    ];
    #[cfg(target_os = "linux")]
    {
        let has_display = std::env::var("DISPLAY").map(|v| !v.is_empty()).unwrap_or(false)
            || std::env::var("WAYLAND_DISPLAY")
                .map(|v| !v.is_empty())
                .unwrap_or(false);
        if !has_display {
            args.push("--headless=new".to_string());
            args.push("--disable-gpu".to_string());
        }
    }
    let workspace = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
    if hidden_command(&exe)
        .args(&args)
        .current_dir(workspace)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .is_err()
    {
        return false;
    }
    for _ in 0..30 {
        if std::net::TcpStream::connect_timeout(
            &std::net::SocketAddr::from(([127, 0, 0, 1], port)),
            std::time::Duration::from_millis(200),
        )
        .is_ok()
        {
            return true;
        }
        std::thread::sleep(std::time::Duration::from_millis(100));
    }
    false
}

pub(crate) fn cdp_list_targets(port: u16) -> Result<Vec<Value>, String> {
    let value = cdp_http_get_json(port, "/json/list")?;
    match value {
        Value::Array(items) => Ok(items),
        _ => Err("Unexpected response from CDP /json/list (not an array).".to_string()),
    }
}

#[derive(Clone)]
#[allow(dead_code)]
pub(crate) struct CdpDialogEntry {
    dtype: String,
    message: String,
    url: Option<String>,
    default_prompt: Option<String>,
    timestamp: i64,
    accepted: bool,
    prompt_text: Option<String>,
}

fn cdp_dialog_policy(tid: &str) -> (bool, Option<String>) {
    let guard = state().lock().unwrap();
    if let Some((_, p)) = guard.dialog_policies.iter().find(|(t, _)| t == tid) {
        return p.clone();
    }
    if let Some((_, p)) = guard.dialog_policies.iter().find(|(t, _)| t == "*") {
        return p.clone();
    }
    (true, None)
}

fn cdp_set_dialog_policy(tid: &str, accept: bool, prompt_text: Option<String>) {
    let mut guard = state().lock().unwrap();
    if let Some(entry) = guard
        .dialog_policies
        .iter_mut()
        .find(|(t, _)| t == tid)
    {
        entry.1 = (accept, prompt_text);
    } else {
        guard
            .dialog_policies
            .push((tid.to_string(), (accept, prompt_text)));
    }
}

fn cdp_record_dialog(tid: &str, entry: CdpDialogEntry) {
    let mut guard = state().lock().unwrap();
    let existing = guard.dialog_store.iter_mut().find(|(t, _)| t == tid);
    match existing {
        Some((_, list)) => {
            list.push(entry);
            if list.len() > 25 {
                let excess = list.len() - 25;
                list.drain(0..excess);
            }
        }
        None => guard.dialog_store.push((tid.to_string(), vec![entry])),
    }
}

fn cdp_recent_dialogs(tid: &str, since_ms: i64) -> Vec<CdpDialogEntry> {
    let guard = state().lock().unwrap();
    let Some((_, list)) = guard.dialog_store.iter().find(|(t, _)| t == tid) else {
        return Vec::new();
    };
    if since_ms <= 0 {
        return list.clone();
    }
    list.iter()
        .filter(|d| d.timestamp >= since_ms)
        .cloned()
        .collect()
}

fn cdp_format_dialog_entry(d: &CdpDialogEntry) -> String {
    let kind = if d.dtype.is_empty() {
        "ALERT".to_string()
    } else {
        d.dtype.to_uppercase()
    };
    let status = if d.accepted { "accepted" } else { "dismissed" };
    let prompt_suffix = match &d.prompt_text {
        Some(p) => format!(", promptText=\"{}\"", p),
        None => String::new(),
    };
    format!(
        "[NATIVE {}] \"{}\" ({}{})",
        kind, d.message, status, prompt_suffix
    )
}

pub(crate) struct CdpClient {
    ws: Option<tungstenite::WebSocket<tungstenite::stream::MaybeTlsStream<std::net::TcpStream>>>,
    next_id: i64,
    target_id: String,
    port: u16,
    events: Vec<Value>,
    ws_url: String,
    pooled: bool,
    healthy: bool,
}

#[derive(Clone)]
struct CdpFileChooserEvent {
    backend_node_id: Option<i64>,
    frame_id: Option<String>,
    mode: Option<String>,
}

#[derive(Default)]
struct CdpFileChooserState {
    armed: bool,
    pending: Option<CdpFileChooserEvent>,
}

static CDP_FILE_CHOOSERS: OnceLock<Mutex<std::collections::HashMap<String, CdpFileChooserState>>> =
    OnceLock::new();

fn cdp_file_choosers() -> &'static Mutex<std::collections::HashMap<String, CdpFileChooserState>> {
    CDP_FILE_CHOOSERS.get_or_init(|| Mutex::new(std::collections::HashMap::new()))
}

fn cdp_file_chooser_armed(target_id: &str) -> bool {
    cdp_file_choosers()
        .lock()
        .unwrap()
        .get(target_id)
        .map(|s| s.armed)
        .unwrap_or(false)
}

fn cdp_file_chooser_set_armed(target_id: &str, armed: bool) {
    let mut map = cdp_file_choosers().lock().unwrap();
    let entry = map.entry(target_id.to_string()).or_default();
    entry.armed = armed;
    if armed {
        entry.pending = None;
    }
}

fn cdp_file_chooser_record(target_id: &str, params: &Value) {
    let mut map = cdp_file_choosers().lock().unwrap();
    let entry = map.entry(target_id.to_string()).or_default();
    entry.pending = Some(CdpFileChooserEvent {
        backend_node_id: params.get("backendNodeId").and_then(|v| v.as_i64()),
        frame_id: params.get("frameId").and_then(|v| v.as_str()).map(|s| s.to_string()),
        mode: params.get("mode").and_then(|v| v.as_str()).map(|s| s.to_string()),
    });
}

fn cdp_file_chooser_take(target_id: &str) -> Option<CdpFileChooserEvent> {
    let mut map = cdp_file_choosers().lock().unwrap();
    let entry = map.get_mut(target_id)?;
    let ev = entry.pending.take();
    if ev.is_some() {
        entry.armed = false;
    }
    ev
}

struct CdpPooledEntry {
    ws_url: String,
    ws: Option<tungstenite::WebSocket<tungstenite::stream::MaybeTlsStream<std::net::TcpStream>>>,
    next_id: i64,
}

static CDP_POOL: OnceLock<Mutex<std::collections::HashMap<(u16, String), CdpPooledEntry>>> =
    OnceLock::new();
static CDP_POOL_PUMP_STARTED: OnceLock<()> = OnceLock::new();

fn cdp_pool() -> &'static Mutex<std::collections::HashMap<(u16, String), CdpPooledEntry>> {
    CDP_POOL.get_or_init(|| Mutex::new(std::collections::HashMap::new()))
}

fn cdp_set_read_timeout(
    ws: &mut tungstenite::WebSocket<tungstenite::stream::MaybeTlsStream<std::net::TcpStream>>,
    timeout: Option<std::time::Duration>,
) {
    if let tungstenite::stream::MaybeTlsStream::Plain(stream) = ws.get_ref() {
        let _ = stream.set_read_timeout(timeout);
    }
}

fn cdp_ensure_pool_pump() {
    CDP_POOL_PUMP_STARTED.get_or_init(|| {
        std::thread::Builder::new()
            .name("sa-cdp-pool-pump".to_string())
            .spawn(|| loop {
                std::thread::sleep(std::time::Duration::from_millis(120));
                let keys: Vec<(u16, String)> = {
                    let guard = cdp_pool().lock().unwrap();
                    guard
                        .iter()
                        .filter(|((_, tid), entry)| {
                            entry.ws.is_some()
                                && (cdp_debug_capture_active(tid) || cdp_file_chooser_armed(tid))
                        })
                        .map(|(k, _)| k.clone())
                        .collect()
                };
                for key in keys {
                    let taken = {
                        let mut guard = cdp_pool().lock().unwrap();
                        if let Some(entry) = guard.get_mut(&key) {
                            entry.ws.take().map(|ws| (entry.ws_url.clone(), ws, entry.next_id))
                        } else {
                            None
                        }
                    };
                    let Some((ws_url, ws, next_id)) = taken else {
                        continue;
                    };
                    let mut client = CdpClient {
                        ws: Some(ws),
                        next_id,
                        target_id: key.1.clone(),
                        port: key.0,
                        events: Vec::new(),
                        ws_url,
                        pooled: true,
                        healthy: true,
                    };
                    client.poll_events(10, 32);
                    // Drop returns healthy ws to CDP_POOL or discards broken socket.
                }
            })
            .ok();
    });
}

fn cdp_pool_take(port: u16, target_id: &str, ws_url: &str) -> Option<CdpClient> {
    let mut guard = cdp_pool().lock().unwrap();
    let entry = guard.get_mut(&(port, target_id.to_string()))?;
    if entry.ws_url != ws_url {
        entry.ws = None;
        return None;
    }
    let mut ws = entry.ws.take()?;
    cdp_set_read_timeout(&mut ws, Some(std::time::Duration::from_secs(30)));
    Some(CdpClient {
        ws: Some(ws),
        next_id: entry.next_id,
        target_id: target_id.to_string(),
        port,
        events: Vec::new(),
        ws_url: ws_url.to_string(),
        pooled: true,
        healthy: true,
    })
}

#[cfg(test)]
fn cdp_pool_evict(port: u16, target_id: &str) {
    let mut guard = cdp_pool().lock().unwrap();
    guard.remove(&(port, target_id.to_string()));
}

impl Drop for CdpClient {
    fn drop(&mut self) {
        if self.pooled && self.healthy && !self.target_id.is_empty() {
            if let Some(ws) = self.ws.take() {
                let mut guard = cdp_pool().lock().unwrap();
                guard.insert(
                    (self.port, self.target_id.clone()),
                    CdpPooledEntry {
                        ws_url: self.ws_url.clone(),
                        ws: Some(ws),
                        next_id: self.next_id,
                    },
                );
            }
        }
    }
}

fn cdp_connect(ws_url: &str) -> Result<CdpClient, String> {
    let (ws, _) = tungstenite::connect(ws_url)
        .map_err(|e| format!("Could not connect to CDP websocket {ws_url}: {e}"))?;
    if let tungstenite::stream::MaybeTlsStream::Plain(stream) = ws.get_ref() {
        let _ = stream.set_read_timeout(Some(std::time::Duration::from_secs(30)));
        let _ = stream.set_write_timeout(Some(std::time::Duration::from_secs(15)));
    }
    let port_from_url: u16 = ws_url
        .split("://")
        .nth(1)
        .and_then(|rest| rest.split('/').next())
        .and_then(|hostport| hostport.rsplit(':').next())
        .and_then(|p| p.parse::<u16>().ok())
        .unwrap_or(9222);
    Ok(CdpClient {
        ws: Some(ws),
        next_id: 0,
        target_id: String::new(),
        port: port_from_url,
        events: Vec::new(),
        ws_url: ws_url.to_string(),
        pooled: false,
        healthy: true,
    })
}

impl CdpClient {
    fn dispatch_event(&mut self, method: &str, params: &Value, raw: &Value) {
        if method == "Page.javascriptDialogOpening" {
            self.handle_dialog_event(params);
        } else if method == "Page.fileChooserOpened" {
            cdp_file_chooser_record(&self.target_id.clone(), params);
        }
        cdp_debug_record_event(&self.target_id.clone(), method, params);
        {
            let archive_key = format!("managed:{}:{}", self.port, self.target_id);
            if let Some(kind) = match method {
                "Runtime.consoleAPICalled" => Some("console"),
                "Runtime.exceptionThrown" => Some("exception"),
                "Log.entryAdded" => Some("log"),
                "Network.requestWillBeSent" => Some("request"),
                "Network.responseReceived" => Some("response"),
                "Network.loadingFailed" => Some("request_failed"),
                "Network.loadingFinished" => Some("request_finished"),
                _ => None,
            } {
                let details = match kind {
                    "console" => serde_json::json!({
                        "level": params.get("type").cloned().unwrap_or(Value::Null),
                    }),
                    "exception" => serde_json::json!({
                        "lineNumber": params.pointer("/exceptionDetails/lineNumber").cloned().unwrap_or(Value::Null),
                        "columnNumber": params.pointer("/exceptionDetails/columnNumber").cloned().unwrap_or(Value::Null),
                    }),
                    "log" => serde_json::json!({
                        "level": params.pointer("/entry/level").cloned().unwrap_or(Value::Null),
                        "lineNumber": params.pointer("/entry/lineNumber").cloned().unwrap_or(Value::Null),
                    }),
                    "request" => serde_json::json!({
                        "method": params.pointer("/request/method").cloned().unwrap_or(Value::Null),
                    }),
                    "response" => serde_json::json!({
                        "status": params.pointer("/response/status").cloned().unwrap_or(Value::Null),
                    }),
                    "request_failed" => serde_json::json!({
                        "canceled": params.get("canceled").cloned().unwrap_or(Value::Null),
                    }),
                    _ => serde_json::json!({}),
                };
                cdp_archive_record_diagnostic(&archive_key, kind, &details);
            }
        }
        if self.events.len() < 1000 {
            self.events.push(raw.clone());
        }
    }

    fn poll_events(&mut self, timeout_ms: u64, max_frames: usize) {
        let Some(ws) = self.ws.as_mut() else {
            self.healthy = false;
            return;
        };
        cdp_set_read_timeout(ws, Some(std::time::Duration::from_millis(timeout_ms.max(1))));
        let mut pending_events: Vec<(String, Value, Value)> = Vec::new();
        for _ in 0..max_frames {
            let Some(ws) = self.ws.as_mut() else {
                self.healthy = false;
                break;
            };
            match ws.read() {
                Ok(tungstenite::Message::Text(t)) => {
                    if let Ok(value) = serde_json::from_str::<Value>(&t) {
                        if let Some(method) = value.get("method").and_then(|v| v.as_str()) {
                            pending_events.push((
                                method.to_string(),
                                value.get("params").cloned().unwrap_or(Value::Null),
                                value,
                            ));
                        }
                    }
                }
                Ok(tungstenite::Message::Ping(p)) => {
                    let _ = ws.send(tungstenite::Message::Pong(p));
                }
                Ok(tungstenite::Message::Close(_)) => {
                    self.healthy = false;
                    break;
                }
                Ok(_) => continue,
                Err(tungstenite::Error::Io(ref e))
                    if matches!(
                        e.kind(),
                        std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
                    ) =>
                {
                    break;
                }
                Err(_) => {
                    self.healthy = false;
                    break;
                }
            }
        }
        if let Some(ws) = self.ws.as_mut() {
            cdp_set_read_timeout(ws, Some(std::time::Duration::from_secs(30)));
        }
        for (method, params, raw) in pending_events {
            self.dispatch_event(&method, &params, &raw);
        }
    }

    pub(crate) fn call(&mut self, method: &str, params: Value) -> Result<Value, String> {
        self.call_session(method, params, None)
    }

    fn call_session(
        &mut self,
        method: &str,
        params: Value,
        session_id: Option<&str>,
    ) -> Result<Value, String> {
        self.next_id += 1;
        let id = self.next_id;
        let mut request = serde_json::json!({"id": id, "method": method, "params": params});
        if let Some(sid) = session_id {
            request["sessionId"] = Value::String(sid.to_string());
        }
        let ws = self
            .ws
            .as_mut()
            .ok_or_else(|| "CDP socket is unavailable".to_string())?;
        if let Err(e) = ws.send(tungstenite::Message::Text(request.to_string().into())) {
            self.healthy = false;
            return Err(format!("CDP send failed: {e}"));
        }
        loop {
            let ws = self
                .ws
                .as_mut()
                .ok_or_else(|| "CDP socket is unavailable".to_string())?;
            let frame = match ws.read() {
                Ok(f) => f,
                Err(e) => {
                    self.healthy = false;
                    return Err(format!("CDP receive failed: {e}"));
                }
            };
            let text = match frame {
                tungstenite::Message::Text(t) => t,
                tungstenite::Message::Ping(p) => {
                    let _ = ws.send(tungstenite::Message::Pong(p));
                    continue;
                }
                tungstenite::Message::Close(_) => {
                    self.healthy = false;
                    return Err("CDP connection closed by browser".to_string());
                }
                _ => continue,
            };
            let Ok(value) = serde_json::from_str::<Value>(&text) else {
                continue;
            };
            if let Some(method) = value.get("method").and_then(|v| v.as_str()) {
                let method = method.to_string();
                let params = value.get("params").cloned().unwrap_or(Value::Null);
                self.dispatch_event(&method, &params, &value);
                continue;
            }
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

    fn handle_dialog_event(&mut self, params: &Value) {
        let dtype = params
            .get("type")
            .and_then(|v| v.as_str())
            .unwrap_or("alert")
            .to_string();
        let message = params
            .get("message")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let url = params
            .get("url")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .map(|s| s.to_string());
        let default_prompt = params
            .get("defaultPrompt")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .map(|s| s.to_string());
        let (auto_accept, policy_prompt) = cdp_dialog_policy(&self.target_id);
        let prompt_text = policy_prompt.clone().or_else(|| default_prompt.clone());
        let entry = CdpDialogEntry {
            dtype,
            message,
            url,
            default_prompt,
            timestamp: now_ms_i64(),
            accepted: auto_accept,
            prompt_text: prompt_text.clone(),
        };
        cdp_record_dialog(&self.target_id.clone(), entry);
        self.next_id += 1;
        let handle_id = self.next_id;
        let mut handle_params = serde_json::json!({"accept": auto_accept});
        if let Some(pt) = &prompt_text {
            handle_params["promptText"] = Value::String(pt.clone());
        }
        let request = serde_json::json!({
            "id": handle_id,
            "method": "Page.handleJavaScriptDialog",
            "params": handle_params,
        });
        if let Some(ws) = self.ws.as_mut() {
            let _ = ws.send(tungstenite::Message::Text(request.to_string().into()));
        }
    }
}

pub(crate) fn cdp_browser_client(port: u16) -> Result<CdpClient, String> {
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

pub(crate) fn ms_to_iso8601(ms: i64) -> String {
    let secs = ms.div_euclid(1000);
    let milli = ms.rem_euclid(1000);
    let days = secs.div_euclid(86400);
    let tod = secs.rem_euclid(86400);
    let (hh, mm, ss) = (tod / 3600, (tod % 3600) / 60, tod % 60);
    let z = days + 719468;
    let era = if z >= 0 { z } else { z - 146096 } / 146097;
    let doe = z - era * 146097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if m <= 2 { y + 1 } else { y };
    format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z",
        year, m, d, hh, mm, ss, milli
    )
}

pub(crate) fn cdp_safe_url(input: &str) -> String {
    match input.find("://") {
        Some(i) => {
            let rest = &input[i + 3..];
            let auth_end = rest
                .find(|c| c == '/' || c == '?' || c == '#')
                .unwrap_or(rest.len());
            let authority = &rest[..auth_end];
            let tail = &rest[auth_end..];
            let path_end = tail
                .find(|c| c == '?' || c == '#')
                .unwrap_or(tail.len());
            let path = if tail.starts_with('/') {
                &tail[..path_end]
            } else {
                "/"
            };
            format!("{}{}{}", &input[..i + 3], authority, path)
        }
        None => input
            .split(|c| c == '?' || c == '#')
            .next()
            .unwrap_or("")
            .chars()
            .take(300)
            .collect(),
    }
}

fn cdp_redact_text(input: &str) -> String {
    let Ok(re) = regex::Regex::new(
        r"(?i)(authorization|cookie|token|password|secret|api[_-]?key)\s*[:=]\s*[^\s,;]+",
    ) else {
        return take_utf16(input, 1200);
    };
    let redacted = re.replace_all(input, "$1=[REDACTED]");
    take_utf16(&redacted, 1200)
}

fn cdp_redact_value_text(value: &Value) -> String {
    match value {
        Value::String(s) => cdp_redact_text(s),
        Value::Number(n) => n.to_string(),
        Value::Bool(b) => b.to_string(),
        Value::Null => String::new(),
        _ => "[object Object]".to_string(),
    }
}

struct CdpCaptureState {
    active: bool,
    events: Vec<Value>,
    requests: std::collections::HashMap<String, (String, i64, String, Option<String>)>,
}

static CDP_DEBUG_CAPTURES: OnceLock<Mutex<std::collections::HashMap<String, CdpCaptureState>>> =
    OnceLock::new();

fn cdp_debug_captures(
) -> &'static Mutex<std::collections::HashMap<String, CdpCaptureState>> {
    CDP_DEBUG_CAPTURES.get_or_init(|| Mutex::new(std::collections::HashMap::new()))
}

fn cdp_debug_capture_active(target_id: &str) -> bool {
    cdp_debug_captures()
        .lock()
        .unwrap()
        .get(target_id)
        .map(|s| s.active)
        .unwrap_or(false)
}

fn cdp_debug_insert(map: &mut Map<String, Value>, key: &str, value: Option<Value>) {
    if let Some(v) = value {
        if !v.is_null() {
            map.insert(key.to_string(), v);
        }
    }
}

fn cdp_debug_record_event(target_id: &str, method: &str, params: &Value) {
    let mut captures = cdp_debug_captures().lock().unwrap();
    let Some(state) = captures.get_mut(target_id) else {
        return;
    };
    if !state.active {
        return;
    }
    let now = now_ms_i64();
    let at = ms_to_iso8601(now);
    let mut event: Option<Value> = None;
    match method {
        "Runtime.consoleAPICalled" => {
            let values: Vec<Value> = params
                .get("args")
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .take(12)
                        .map(|arg| {
                            let raw = arg.get("value").cloned();
                            let text = match &raw {
                                Some(v) if !v.is_null() => cdp_redact_value_text(v),
                                _ => {
                                    let fallback = arg
                                        .get("description")
                                        .and_then(|v| v.as_str())
                                        .map(|s| s.to_string())
                                        .or_else(|| {
                                            arg.get("type")
                                                .and_then(|v| v.as_str())
                                                .map(|s| s.to_string())
                                        })
                                        .unwrap_or_default();
                                    cdp_redact_text(&fallback)
                                }
                            };
                            Value::String(text)
                        })
                        .collect()
                })
                .unwrap_or_default();
            let mut details = Map::new();
            details.insert(
                "level".to_string(),
                Value::String(
                    params
                        .get("type")
                        .and_then(|v| v.as_str())
                        .unwrap_or("log")
                        .to_string(),
                ),
            );
            details.insert("values".to_string(), Value::Array(values));
            cdp_debug_insert(
                &mut details,
                "executionContextId",
                params.get("executionContextId").cloned(),
            );
            event = Some(serde_json::json!({
                "at": at,
                "kind": "console",
                "details": Value::Object(details),
            }));
        }
        "Runtime.exceptionThrown" => {
            let ex = params.get("exceptionDetails").cloned().unwrap_or(Value::Null);
            let mut details = Map::new();
            details.insert(
                "text".to_string(),
                Value::String(cdp_redact_text(
                    ex.get("text").and_then(|v| v.as_str()).unwrap_or(""),
                )),
            );
            details.insert(
                "description".to_string(),
                Value::String(cdp_redact_text(
                    ex.pointer("/exception/description")
                        .and_then(|v| v.as_str())
                        .unwrap_or(""),
                )),
            );
            details.insert(
                "url".to_string(),
                Value::String(cdp_safe_url(
                    ex.get("url").and_then(|v| v.as_str()).unwrap_or(""),
                )),
            );
            cdp_debug_insert(&mut details, "lineNumber", ex.get("lineNumber").cloned());
            cdp_debug_insert(
                &mut details,
                "columnNumber",
                ex.get("columnNumber").cloned(),
            );
            event = Some(serde_json::json!({
                "at": at,
                "kind": "exception",
                "details": Value::Object(details),
            }));
        }
        "Log.entryAdded" => {
            let entry = params.get("entry").cloned().unwrap_or(Value::Null);
            let mut details = Map::new();
            cdp_debug_insert(&mut details, "level", entry.get("level").cloned());
            cdp_debug_insert(&mut details, "source", entry.get("source").cloned());
            details.insert(
                "text".to_string(),
                Value::String(cdp_redact_text(
                    entry.get("text").and_then(|v| v.as_str()).unwrap_or(""),
                )),
            );
            details.insert(
                "url".to_string(),
                Value::String(cdp_safe_url(
                    entry.get("url").and_then(|v| v.as_str()).unwrap_or(""),
                )),
            );
            cdp_debug_insert(
                &mut details,
                "lineNumber",
                entry.get("lineNumber").cloned(),
            );
            event = Some(serde_json::json!({
                "at": at,
                "kind": "log",
                "details": Value::Object(details),
            }));
        }
        "Network.requestWillBeSent" => {
            let request = params.get("request").cloned().unwrap_or(Value::Null);
            let request_id = params
                .get("requestId")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let url = cdp_safe_url(request.get("url").and_then(|v| v.as_str()).unwrap_or(""));
            let method_name = request
                .get("method")
                .and_then(|v| v.as_str())
                .unwrap_or("GET")
                .to_string();
            let req_type = params.get("type").and_then(|v| v.as_str()).map(|s| s.to_string());
            state.requests.insert(
                request_id.clone(),
                (url.clone(), now, method_name.clone(), req_type.clone()),
            );
            let mut details = Map::new();
            details.insert("requestId".to_string(), Value::String(request_id));
            details.insert("method".to_string(), Value::String(method_name));
            details.insert("url".to_string(), Value::String(url));
            cdp_debug_insert(
                &mut details,
                "type",
                req_type.map(Value::String),
            );
            event = Some(serde_json::json!({
                "at": at,
                "kind": "request",
                "details": Value::Object(details),
            }));
        }
        "Network.responseReceived" => {
            let response = params.get("response").cloned().unwrap_or(Value::Null);
            let mut details = Map::new();
            cdp_debug_insert(
                &mut details,
                "requestId",
                params.get("requestId").cloned(),
            );
            details.insert(
                "url".to_string(),
                Value::String(cdp_safe_url(
                    response.get("url").and_then(|v| v.as_str()).unwrap_or(""),
                )),
            );
            cdp_debug_insert(&mut details, "status", response.get("status").cloned());
            cdp_debug_insert(
                &mut details,
                "mimeType",
                response.get("mimeType").cloned(),
            );
            cdp_debug_insert(
                &mut details,
                "fromDiskCache",
                response.get("fromDiskCache").cloned(),
            );
            cdp_debug_insert(&mut details, "type", params.get("type").cloned());
            event = Some(serde_json::json!({
                "at": at,
                "kind": "response",
                "details": Value::Object(details),
            }));
        }
        "Network.loadingFailed" => {
            let mut details = Map::new();
            cdp_debug_insert(
                &mut details,
                "requestId",
                params.get("requestId").cloned(),
            );
            details.insert(
                "errorText".to_string(),
                Value::String(cdp_redact_text(
                    params.get("errorText").and_then(|v| v.as_str()).unwrap_or(""),
                )),
            );
            cdp_debug_insert(
                &mut details,
                "canceled",
                params.get("canceled").cloned(),
            );
            cdp_debug_insert(
                &mut details,
                "blockedReason",
                params.get("blockedReason").cloned(),
            );
            event = Some(serde_json::json!({
                "at": at,
                "kind": "request_failed",
                "details": Value::Object(details),
            }));
        }
        "Network.loadingFinished" => {
            let request_id = params
                .get("requestId")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let known = state.requests.remove(&request_id);
            let mut details = Map::new();
            details.insert("requestId".to_string(), Value::String(request_id));
            if let Some((url, started_at, method_name, _)) = &known {
                details.insert("url".to_string(), Value::String(url.clone()));
                details.insert("method".to_string(), Value::String(method_name.clone()));
                details.insert(
                    "durationMs".to_string(),
                    Value::Number((now - *started_at).into()),
                );
            }
            cdp_debug_insert(
                &mut details,
                "encodedDataLength",
                params.get("encodedDataLength").cloned(),
            );
            event = Some(serde_json::json!({
                "at": at,
                "kind": "request_finished",
                "details": Value::Object(details),
            }));
        }
        _ => {}
    }
    if let Some(event) = event {
        state.events.push(event);
        if state.events.len() > 300 {
            let excess = state.events.len() - 300;
            state.events.drain(0..excess);
        }
    }
}

fn cdp_pick_page_target(port: u16, target_id: Option<&str>) -> Result<Value, String> {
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
    chosen
        .cloned()
        .ok_or_else(|| "No Chrome page target is available. Open a tab with new_tab first.".to_string())
}

fn cdp_execute_debug_capture(
    port: u16,
    target_id: Option<&str>,
    command: &str,
    payload: &Value,
) -> Result<String, String> {
    let target = cdp_pick_page_target(port, target_id)?;
    let tid = target
        .get("id")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let url = target
        .get("url")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    match command {
        "start_debug_capture" => {
            {
                let mut captures = cdp_debug_captures().lock().unwrap();
                let state = captures
                    .entry(tid.clone())
                    .or_insert_with(|| CdpCaptureState {
                        active: false,
                        events: Vec::new(),
                        requests: std::collections::HashMap::new(),
                    });
                state.events.clear();
                state.requests.clear();
                state.active = true;
            }
            let (mut client, _, _) = cdp_page_client(port, Some(&tid))?;
            client.call("Runtime.enable", serde_json::json!({}))?;
            client.call("Log.enable", serde_json::json!({}))?;
            client.call("Network.enable", serde_json::json!({}))?;
            Ok(format!(
                "control_chrome_cdp: debug capture started for {}; recording console messages, uncaught exceptions, and network request/response metadata (without bodies or query strings).",
                cdp_safe_url(&url)
            ))
        }
        "clear_debug_capture" => {
            {
                let mut captures = cdp_debug_captures().lock().unwrap();
                if let Some(state) = captures.get_mut(&tid) {
                    state.events.clear();
                    state.requests.clear();
                }
            }
            Ok(format!(
                "control_chrome_cdp: cleared debug capture buffer for target {}.",
                tid
            ))
        }
        "stop_debug_capture" => {
            let retained = {
                let mut captures = cdp_debug_captures().lock().unwrap();
                match captures.get_mut(&tid) {
                    Some(state) => {
                        state.active = false;
                        state.events.len()
                    }
                    None => 0,
                }
            };
            Ok(format!(
                "control_chrome_cdp: debug capture stopped; {} event(s) retained for read_debug_capture.",
                retained
            ))
        }
        _ => {
            let limit_raw = payload
                .get("limit")
                .and_then(|v| v.as_f64())
                .unwrap_or(100.0);
            let limit: usize = if limit_raw.is_finite() {
                let floored = limit_raw.floor() as i64;
                floored.clamp(1, 300) as usize
            } else {
                100
            };
            let (events, active) = {
                let captures = cdp_debug_captures().lock().unwrap();
                match captures.get(&tid) {
                    Some(state) => (state.events.clone(), state.active),
                    None => (Vec::new(), false),
                }
            };
            let shown: Vec<Value> = if events.len() > limit {
                events[events.len() - limit..].to_vec()
            } else {
                events.clone()
            };
            Ok(format!(
                "control_chrome_cdp: debug capture for {} — {} of {} retained event(s), capture {}.\n{}",
                cdp_safe_url(&url),
                shown.len(),
                events.len(),
                if active { "active" } else { "stopped" },
                serde_json::to_string_pretty(&shown).unwrap_or_else(|_| "[]".to_string())
            ))
        }
    }
}

pub(crate) fn cdp_page_client(
    port: u16,
    target_id: Option<&str>,
) -> Result<(CdpClient, String, String), String> {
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
    let title = target
        .get("title")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    cdp_ensure_pool_pump();
    if let Some(mut client) = cdp_pool_take(port, &tid, &ws_url) {
        if cdp_debug_capture_active(&tid) {
            client.poll_events(10, 32);
        }
        if client.healthy {
            return Ok((client, tid, title));
        }
    }
    let mut client = cdp_connect(&ws_url)?;
    client.target_id = tid.clone();
    client.port = port;
    client.pooled = true;
    let _ = client.call("Page.enable", serde_json::json!({}));
    if cdp_debug_capture_active(&tid) {
        let _ = client.call("Runtime.enable", serde_json::json!({}));
        let _ = client.call("Log.enable", serde_json::json!({}));
        let _ = client.call("Network.enable", serde_json::json!({}));
    }
    Ok((client, tid, title))
}

pub(crate) fn cdp_listening_pid(#[allow(unused_variables)] port: u16) -> Option<u32> {
    #[cfg(windows)]
    {
        let out = crate::exec_helpers::hide_console(
            std::process::Command::new("netstat").args(["-ano", "-p", "TCP"]),
        )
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

fn process_start_time_ms(pid: u32) -> Option<i64> {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let script = format!(
            "$p=Get-Process -Id {pid} -ErrorAction Stop; ([DateTimeOffset]$p.StartTime).ToUnixTimeMilliseconds()"
        );
        let out = std::process::Command::new("powershell")
            .args(["-NoProfile", "-Command", &script])
            .creation_flags(CREATE_NO_WINDOW)
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::null())
            .output()
            .ok()?;
        if !out.status.success() {
            return None;
        }
        String::from_utf8_lossy(&out.stdout).trim().parse::<i64>().ok()
    }
    #[cfg(not(windows))]
    {
        #[cfg(any(target_os = "linux", target_os = "android"))]
        if let Ok(stat) = std::fs::read_to_string(format!("/proc/{pid}/stat")) {
            let btime = std::fs::read_to_string("/proc/stat")
                .ok()
                .and_then(|text| {
                    text.lines().find_map(|line| {
                        line.strip_prefix("btime ")
                            .and_then(|v| v.trim().parse::<i64>().ok())
                    })
                });
            if let Some(btime) = btime {
                if let Some(ms) = parse_proc_start_time_ms(&stat, btime) {
                    return Some(ms);
                }
            }
        }
        if let Ok(out) = std::process::Command::new("ps")
            .args(["-o", "etime=", "-p", &pid.to_string()])
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::null())
            .output()
        {
            if out.status.success() {
                if let Some(secs) =
                    parse_etime_seconds(&String::from_utf8_lossy(&out.stdout))
                {
                    return Some(now_ms_i64().saturating_sub(secs.saturating_mul(1000)));
                }
            }
        }
        None
    }
}

#[allow(dead_code)]
fn parse_proc_start_time_ms(stat: &str, btime_secs: i64) -> Option<i64> {
    let after_comm = stat.rsplit_once(')')?.1;
    let start_ticks = after_comm
        .split_whitespace()
        .nth(19)?
        .parse::<i64>()
        .ok()?;
    Some(btime_secs.saturating_mul(1000).saturating_add(start_ticks.saturating_mul(10)))
}

#[allow(dead_code)]
fn parse_etime_seconds(raw: &str) -> Option<i64> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let (days, rest) = if let Some((d, r)) = trimmed.split_once('-') {
        (d.parse::<i64>().ok()?, r)
    } else {
        (0, trimmed)
    };
    let parts: Vec<i64> = rest
        .split(':')
        .map(|p| p.trim().parse::<i64>().ok())
        .collect::<Option<Vec<_>>>()?;
    let seconds = match parts.as_slice() {
        [m, s] => m.saturating_mul(60).saturating_add(*s),
        [h, m, s] => h
            .saturating_mul(3600)
            .saturating_add(m.saturating_mul(60))
            .saturating_add(*s),
        _ => return None,
    };
    Some(
        days.saturating_mul(86400)
            .saturating_add(seconds),
    )
}

pub(crate) fn execute_browser_runtime_status(args: &Value) -> (String, bool) {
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
    let mut listening_pid: Option<u32> = None;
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
        listening_pid = cdp_listening_pid(port);
        if let Some(pid) = listening_pid {
            lines.push(format!("**PID**: {}", pid));
        }
        if let Some(bv) = &browser_version {
            lines.push(format!("**Browser**: {}", bv));
        }
        if let Some(n) = target_count {
            lines.push(format!("**Open Targets**: {}", n));
        }
        if let Some(pid) = listening_pid {
            if let Some(start_ms) = process_start_time_ms(pid) {
                let uptime_s = (now_ms_i64() - start_ms).max(0) / 1000;
                lines.push(format!("**Uptime**: {}s", uptime_s));
            }
        }
        if let Some(e) = &error_note {
            lines.push(format!("**Error / Warning**: {}", e));
        }
    }
    let reg_path = Path::new(&current_config().config_dir).join("process-registry-v1.json");
    if let Some((record_id, rec_state, component)) =
        lookup_browser_supervisor_record(&reg_path, port, listening_pid)
    {
        lines.push(format!("**Supervisor Record**: `{}`", record_id));
        lines.push(format!("**Supervisor State**: {}", rec_state));
        if !component.is_empty() {
            lines.push(format!("**Supervisor Component**: `{}`", component));
        }
    }
    (lines.join("\n"), false)
}

fn lookup_browser_supervisor_record(
    registry_path: &Path,
    port: u16,
    listening_pid: Option<u32>,
) -> Option<(String, String, String)> {
    let raw = std::fs::read_to_string(registry_path).ok()?;
    let parsed: Value = serde_json::from_str(&raw).ok()?;
    if parsed.get("version").and_then(|v| v.as_i64()) != Some(1) {
        return None;
    }
    let records = parsed.get("records")?.as_array()?;
    let port_flag = format!("--remote-debugging-port={port}");
    // Prefer exact listening PID match; otherwise match an active browser record for this port.
    let best = records
        .iter()
        .filter(|r| {
            let comp = r.get("component").and_then(|v| v.as_str()).unwrap_or("");
            let is_browser = comp.to_ascii_lowercase().contains("browser")
                || comp.to_ascii_lowercase().contains("chrome");
            let state = r.get("state").and_then(|v| v.as_str()).unwrap_or("");
            let active = !matches!(state, "exited" | "failed" | "terminated");
            is_browser && active
        })
        .find(|r| {
            if let Some(pid) = listening_pid {
                if r.get("pid").and_then(|v| v.as_u64()) == Some(pid as u64) {
                    return true;
                }
            }
            r.get("sanitizedArgs")
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|a| a.as_str())
                        .any(|a| a == port_flag || a.contains(&port_flag))
                })
                .unwrap_or(false)
        })?;
    let record_id = best.get("recordId").and_then(|v| v.as_str())?.to_string();
    let rec_state = best.get("state").and_then(|v| v.as_str()).unwrap_or("unknown").to_string();
    let component = best.get("component").and_then(|v| v.as_str()).unwrap_or("").to_string();
    Some((record_id, rec_state, component))
}

const CDP_SNAPSHOT_JS: &str = r##"/*cdp-snapshot-walk*/(() => {
  function collectInteractive(root, list) {
    if (!root) return;
    try {
      const found = root.querySelectorAll(
        'button, a, input, select, textarea, [role="button"], [role="link"], [role="textbox"], [role="checkbox"], [role="radio"], [role="switch"], [role="tab"], [role="combobox"], [role="option"], [role="menuitem"], [role="searchbox"], [contenteditable="true"], [onclick], summary'
      );
      for (let i = 0; i < found.length; i++) list.push(found[i]);
    } catch (e) {}
    try {
      const all = root.querySelectorAll('*');
      for (let i = 0; i < all.length; i++) {
        if (all[i].shadowRoot) {
          collectInteractive(all[i].shadowRoot, list);
        }
      }
    } catch (e) {}
  }
  const els = [];
  collectInteractive(document, els);
  function visible(el) {
    const r = el.getBoundingClientRect();
    if (!r || r.width === 0 || r.height === 0) return false;
    const cs = getComputedStyle(el);
    if (cs.visibility === 'hidden' || cs.display === 'none') return false;
    if (el.getAttribute('aria-hidden') === 'true') return false;
    const role = el.getAttribute('role');
    if (role === 'presentation' || role === 'none') return false;
    const tag = el.tagName.toLowerCase();
    if (tag === 'a' && !el.getAttribute('href') && !el.getAttribute('onclick') && !role) return false;
    return true;
  }
  function genSelector(el) {
    if (el.id) return '#' + CSS.escape(el.id);
    const parts = [];
    let cur = el;
    while (cur && cur.nodeType === 1 && cur !== document.documentElement && parts.length < 5) {
      let seg = cur.tagName.toLowerCase();
      const parent = cur.parentElement;
      if (parent) {
        const same = Array.from(parent.children).filter((c) => c.tagName === cur.tagName);
        if (same.length > 1) seg += ':nth-of-type(' + (same.indexOf(cur) + 1) + ')';
      }
      parts.unshift(seg);
      cur = parent;
    }
    return parts.join(' > ');
  }
  function label(el) {
    const t = (el.innerText || el.value || el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.getAttribute('title') || '').replace(/\s+/g, ' ').trim();
    return t.slice(0, 140);
  }
  const elements = els.filter(visible).map((el, i) => {
    const roleAttr = el.getAttribute('role') || undefined;
    const isDis = el.disabled || el.getAttribute('aria-disabled') === 'true' || undefined;
    const expAttr = el.getAttribute('aria-expanded');
    const ariaExp = expAttr === 'true' ? true : expAttr === 'false' ? false : undefined;
    return {
      index: i,
      tag: el.tagName.toLowerCase(),
      text: label(el),
      type: el.getAttribute('type') || undefined,
      placeholder: el.getAttribute('placeholder') || undefined,
      ariaLabel: el.getAttribute('aria-label') || undefined,
      id: el.id || undefined,
      name: el.getAttribute('name') || undefined,
      selector: genSelector(el),
      role: roleAttr,
      disabled: isDis,
      ariaExpanded: ariaExp,
    };
  });

  const headings = Array.from(document.querySelectorAll('h1, h2, [role="heading"]'))
    .map(h => ({ tag: h.tagName.toLowerCase(), text: (h.innerText || '').replace(/\s+/g, ' ').trim() }))
    .filter(h => h.text.length > 0 && h.text.length < 150)
    .slice(0, 6);

  const alerts = Array.from(document.querySelectorAll('[role="alert"], [role="status"], [role="alertdialog"], [aria-live="assertive"], [aria-live="polite"], [data-sonner-toast], [data-radix-toast-viewport] > *, .toast, .alert, .error, .notification, .banner, [class*="toast" i], [class*="snackbar" i]'))
    .map(a => (a.innerText || '').replace(/\s+/g, ' ').trim())
    .filter(t => t.length > 0 && t.length < 200)
    .slice(0, 5);

  const hasModal = Boolean(document.querySelector('[role="dialog"], dialog[open], [class*="modal" i]:not(body), div.fixed.inset-0:not(#__next):not(#root)'));
  const hasDrawer = Boolean(document.querySelector('[role="region"][class*="drawer" i], [class*="slide-over" i], aside.fixed'));
  const formInputs = els.filter(e => visible(e) && (e.tagName === 'INPUT' || e.tagName === 'TEXTAREA' || e.tagName === 'SELECT') && e.type !== 'hidden' && e.type !== 'search');
  const hasForm = (formInputs.length >= 2 && !hasModal) || Boolean(document.querySelector('form, [data-form], #form'));
  const hasTable = Boolean(document.querySelector('table, [role="table"], [role="grid"], tbody tr'));

  const workspacePath = window.location.pathname || '';
  const workspaceHost = window.location.hostname || '';
  let viewMode = 'general_view';
  if (workspaceHost === 'docs.google.com' && workspacePath.includes('/document/')) viewMode = 'google_docs_editor';
  else if (workspaceHost === 'docs.google.com' && workspacePath.includes('/spreadsheets/')) viewMode = 'google_sheets_editor';
  else if (workspaceHost === 'docs.google.com' && workspacePath.includes('/presentation/')) viewMode = 'google_slides_editor';
  else if (workspaceHost === 'docs.google.com' && workspacePath.includes('/forms/')) viewMode = 'google_forms';
  else if (workspaceHost === 'drive.google.com') viewMode = 'google_drive';
  else if (hasModal) viewMode = 'modal_view';
  else if (hasDrawer) viewMode = 'drawer_view';
  else if (hasForm && (!hasTable || formInputs.length >= 3)) viewMode = 'form_view';
  else if (hasTable) viewMode = 'table_list_view';

  return {
    title: document.title,
    url: window.location.href,
    headings,
    alerts,
    viewMode,
    elements
  };
})()"##;

const CDP_READ_PAGE_JS: &str = r##"/*cdp-read-page*/(() => {
  const url = window.location.href;
  const title = document.title;

  const headings = Array.from(document.querySelectorAll('h1, h2, h3, [role="heading"]'))
    .map(h => ({ tag: h.tagName.toLowerCase(), text: (h.innerText || '').replace(/\s+/g, ' ').trim() }))
    .filter(h => h.text.length > 0)
    .slice(0, 10);

  const alerts = Array.from(document.querySelectorAll('[role="alert"], [role="status"], [role="alertdialog"], [aria-live="assertive"], [aria-live="polite"], [data-sonner-toast], [data-radix-toast-viewport] > *, .toast, .alert, .error, .notification, .banner, [class*="toast" i], [class*="snackbar" i]'))
    .map(a => (a.innerText || '').replace(/\s+/g, ' ').trim())
    .filter(t => t.length > 0)
    .slice(0, 5);

  function cleanText(v) {
    return String(v || "").replace(/\r\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  }
  function readDocumentText(doc) {
    if (!doc || !doc.body) return "";
    const clone = doc.body.cloneNode(true);
    const unneeded = clone.querySelectorAll('script, style, noscript, svg, iframe');
    unneeded.forEach(el => el.remove());
    return cleanText(clone.innerText || "");
  }
  let bodyText = readDocumentText(document);
  let sameOriginFrames = 0;
  let crossOriginFrames = 0;
  const frameTexts = [];
  for (const frame of Array.from(document.querySelectorAll('iframe'))) {
    try {
      const doc = frame.contentDocument;
      if (doc && doc.body) {
        sameOriginFrames++;
        const text = readDocumentText(doc);
        if (text) frameTexts.push(text);
      } else {
        crossOriginFrames++;
      }
    } catch (e) {
      crossOriginFrames++;
    }
  }
  if (frameTexts.length > 0) bodyText = cleanText([bodyText, ...frameTexts].filter(Boolean).join("\n\n"));

  const links = Array.from(document.querySelectorAll('a[href]'))
    .map(a => {
      const text = (a.innerText || a.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
      const href = a.href || '';
      return { text: text.slice(0, 100), href };
    })
    .filter(l => l.href && !l.href.startsWith('javascript:') && !l.href.startsWith('#'))
    .slice(0, 30);

  const hasModal = Boolean(document.querySelector('[role="dialog"], dialog[open], [class*="modal" i]:not(body), div.fixed.inset-0:not(#__next):not(#root)'));
  const hasDrawer = Boolean(document.querySelector('[role="region"][class*="drawer" i], [class*="slide-over" i], aside.fixed'));
  const editableInputs = Array.from(document.querySelectorAll('input:not([type="hidden"]):not([type="search"]), select, textarea'));
  const hasForm = (editableInputs.length >= 2 && !hasModal) || Boolean(document.querySelector('form, [data-form], #form'));
  const hasTable = Boolean(document.querySelector('table, [role="table"], [role="grid"], tbody tr'));

  const workspacePath = window.location.pathname || '';
  const workspaceHost = window.location.hostname || '';
  let viewMode = 'general_view';
  if (workspaceHost === 'docs.google.com' && workspacePath.includes('/document/')) viewMode = 'google_docs_editor';
  else if (workspaceHost === 'docs.google.com' && workspacePath.includes('/spreadsheets/')) viewMode = 'google_sheets_editor';
  else if (workspaceHost === 'docs.google.com' && workspacePath.includes('/presentation/')) viewMode = 'google_slides_editor';
  else if (workspaceHost === 'docs.google.com' && workspacePath.includes('/forms/')) viewMode = 'google_forms';
  else if (workspaceHost === 'drive.google.com') viewMode = 'google_drive';
  else if (hasModal) viewMode = 'modal_view';
  else if (hasDrawer) viewMode = 'drawer_view';
  else if (hasForm && (!hasTable || editableInputs.length >= 3)) viewMode = 'form_view';
  else if (hasTable) viewMode = 'table_list_view';

  return {
    url,
    title,
    headings,
    alerts,
    viewMode,
    bodyText,
    bodyLength: bodyText.length,
    sameOriginFrames,
    crossOriginFrames,
    links
  };
})()"##;

fn cdp_build_click_js(selector: &str) -> String {
    let template = r##"/*cdp-click*/(() => {
    function findEl(sel) {
      try { const el = document.querySelector(sel); if (el) return el; } catch (e) {}
      function walk(root) {
        const all = root.querySelectorAll('*');
        for (let i = 0; i < all.length; i++) {
          if (all[i].shadowRoot) {
            try {
              const found = all[i].shadowRoot.querySelector(sel) || walk(all[i].shadowRoot);
              if (found) return found;
            } catch (e) {}
          }
        }
        return null;
      }
      return walk(document);
    }
    const el = findEl(__SEL_JSON__);
    if (!el) return JSON.stringify({ ok: false, reason: "no element matches selector" });
    try { el.scrollIntoView({ block: "center" }); } catch (e) {}
    el.click();
    const t = (el.innerText || el.value || "").replace(/\s+/g, " ").trim().slice(0, 120);
    return JSON.stringify({ ok: true, tag: el.tagName.toLowerCase(), text: t });
  })()"##;
    template.replace("__SEL_JSON__", &serde_json::to_string(selector).unwrap_or_else(|_| "\"\"".to_string()))
}

fn cdp_build_type_js(selector: &str, text: &str, clear: bool, native: bool) -> String {
    let template = r##"/*cdp-type*/(() => {
    function findEl(sel) {
      try { const el = document.querySelector(sel); if (el) return el; } catch (e) {}
      function walk(root) {
        const all = root.querySelectorAll('*');
        for (let i = 0; i < all.length; i++) {
          if (all[i].shadowRoot) {
            try {
              const found = all[i].shadowRoot.querySelector(sel) || walk(all[i].shadowRoot);
              if (found) return found;
            } catch (e) {}
          }
        }
        return null;
      }
      return walk(document);
    }
    const el = findEl(__SEL_JSON__);
    if (!el) return JSON.stringify({ ok: false, reason: "no element matches selector" });
    try { el.scrollIntoView({ block: "center" }); } catch (e) {}
    try { el.focus(); } catch (e) {}
    const tag = el.tagName.toLowerCase();
    const text = __TEXT_JSON__;
    const doClear = __CLEAR__;
    if (__NATIVE__) { if (tag === "input" || tag === "textarea") { const end = el.value.length; el.setSelectionRange(doClear ? 0 : end, end); } else if (el.isContentEditable) { const range = document.createRange(); range.selectNodeContents(el); if (!doClear) range.collapse(false); const selection = window.getSelection(); if (selection) { selection.removeAllRanges(); selection.addRange(range); } } else return JSON.stringify({ ok: false, reason: "element is not editable" }); return JSON.stringify({ ok: true, tag, typed: "" }); }
    function fire(prevVal) {
      if (el._valueTracker) {
        try { el._valueTracker.setValue(prevVal !== undefined ? String(prevVal) : ""); } catch (e) {}
      }
      try {
        el.dispatchEvent(new InputEvent("input", { bubbles: true, composed: true, inputType: "insertText", data: text }));
      } catch (e) {
        el.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
      }
      el.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
      el.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
    }
    if (tag === "input" || tag === "textarea") {
      const proto = tag === "input" ? window.HTMLInputElement.prototype : window.HTMLTextAreaElement.prototype;
      const desc = Object.getOwnPropertyDescriptor(proto, "value");
      const setter = desc && desc.set;
      if (doClear) {
        const beforeClear = el.value || "";
        if (setter) setter.call(el, ""); else el.value = "";
        fire(beforeClear);
      }
      const prevVal = el.value || "";
      const finalVal = doClear ? text : (prevVal + text);
      if (setter) setter.call(el, finalVal); else el.value = finalVal;
      fire(prevVal);
      try {
        el.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, composed: true, key: text.slice(-1) || "a" }));
        el.dispatchEvent(new KeyboardEvent("keyup", { bubbles: true, composed: true, key: text.slice(-1) || "a" }));
      } catch (e) {}
      try {
        el.dispatchEvent(new FocusEvent("blur", { bubbles: true, composed: true }));
      } catch (e) {
        el.dispatchEvent(new Event("blur", { bubbles: true, composed: true }));
      }
    } else if (el.isContentEditable) {
      const sel = window.getSelection();
      if (doClear) el.textContent = "";
      const range = document.createRange();
      range.selectNodeContents(el);
      range.collapse(false);
      if (sel) { sel.removeAllRanges(); sel.addRange(range); }
      let inserted = false;
      try { inserted = document.execCommand("insertText", false, text); } catch (e) {}
      if (!inserted) el.textContent = doClear ? text : el.textContent + text;
      fire(el.textContent);
      try {
        el.dispatchEvent(new FocusEvent("blur", { bubbles: true, composed: true }));
      } catch (e) {
        el.dispatchEvent(new Event("blur", { bubbles: true, composed: true }));
      }
    } else {
      return JSON.stringify({ ok: false, reason: "element is not editable (not input/textarea/contenteditable)" });
    }
    return JSON.stringify({ ok: true, tag: tag, typed: text.slice(0, 120) });
  })()"##;
    template
        .replace("__SEL_JSON__", &serde_json::to_string(selector).unwrap_or_else(|_| "\"\"".to_string()))
        .replace("__TEXT_JSON__", &serde_json::to_string(text).unwrap_or_else(|_| "\"\"".to_string()))
        .replace("__CLEAR__", if clear { "true" } else { "false" })
        .replace("__NATIVE__", if native { "true" } else { "false" })
}

fn cdp_build_wait_for_js(selector: Option<&str>, text: Option<&str>, timeout_ms: i64) -> String {
    let mut opts = serde_json::Map::new();
    if let Some(s) = selector {
        opts.insert("selector".to_string(), Value::String(s.to_string()));
    }
    if let Some(t) = text {
        opts.insert("text".to_string(), Value::String(t.to_string()));
    }
    opts.insert("timeoutMs".to_string(), Value::Number(timeout_ms.into()));
    let opts_json = serde_json::to_string(&Value::Object(opts)).unwrap_or_else(|_| "{}".to_string());
    let template = r##"/*cdp-wait-for*/(() => {
    const o = __OPTS_JSON__;
    return new Promise((resolve) => {
      const timeoutMs = o.timeoutMs;
      const deadline = Date.now() + timeoutMs;
      function visible(el) {
        if (!el || el.nodeType !== 1) return false;
        const r = el.getBoundingClientRect();
        if (!r || r.width === 0 || r.height === 0) return false;
        try {
          const cs = getComputedStyle(el);
          if (cs.visibility === "hidden" || cs.display === "none") return false;
        } catch (e) {}
        return true;
      }
      function finishOk(kind, el) {
        const t = el ? ((el.innerText || el.value || "").replace(/\s+/g, " ").trim()).slice(0, 120) : "";
        resolve(JSON.stringify({
          ok: true, kind: kind,
          selector: o.selector || undefined, text: o.text || undefined,
          tag: el ? el.tagName.toLowerCase() : undefined, foundText: t || undefined
        }));
      }
      function finishTimeout() {
        const waiting = o.selector ? ("selector '" + o.selector + "'") : ("text '" + o.text + "'");
        resolve(JSON.stringify({ ok: false, reason: "timeout after " + timeoutMs + "ms waiting for " + waiting }));
      }
      function check() {
        if (o.selector) {
          let el = null;
          try {
            el = document.querySelector(o.selector);
            if (!el) {
              const all = document.querySelectorAll('*');
              for (let i = 0; i < all.length; i++) {
                if (all[i].shadowRoot) {
                  try {
                    el = all[i].shadowRoot.querySelector(o.selector);
                    if (el) break;
                  } catch (e) {}
                }
              }
            }
          } catch (e) {}
          if (el && visible(el)) { finishOk("selector", el); return true; }
        }
        if (o.text) {
          try {
            const bodyText = (document.body && document.body.innerText) || "";
            if (bodyText.indexOf(o.text) !== -1) { finishOk("text", null); return true; }
          } catch (e) {}
        }
        return false;
      }
      if (check()) return;
      const iv = setInterval(() => {
        if (check()) { clearInterval(iv); return; }
        if (Date.now() >= deadline) { clearInterval(iv); finishTimeout(); }
      }, 200);
    });
  })()"##;
    template.replace("__OPTS_JSON__", &opts_json)
}

fn cdp_build_extract_links_js(pattern: &str) -> String {
    let template = r##"/*cdp-extract-links*/(() => {
    const filter = __PAT_JSON__.toLowerCase();
    const links = Array.from(document.querySelectorAll('a[href]'))
      .map(a => {
        const text = (a.innerText || a.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
        const href = a.href || '';
        return { text: text.slice(0, 120), href };
      })
      .filter(l => l.href && !l.href.startsWith('javascript:') && !l.href.startsWith('#'))
      .filter(l => !filter || l.text.toLowerCase().includes(filter) || l.href.toLowerCase().includes(filter));
    return links.slice(0, 50);
  })()"##;
    template.replace(
        "__PAT_JSON__",
        &serde_json::to_string(pattern).unwrap_or_else(|_| "\"\"".to_string()),
    )
}

fn cdp_build_select_option_js(
    selector: &str,
    target: &Value,
    exact: bool,
    wait_ms: i64,
) -> String {
    let sel_json = serde_json::to_string(selector).unwrap_or_else(|_| "\"\"".to_string());
    let is_num = target.is_number();
    let target_json = serde_json::to_string(&match target {
        Value::String(s) => Value::String(s.clone()),
        Value::Number(n) => Value::String(n.to_string()),
        other => Value::String(other.to_string()),
    })
    .unwrap_or_else(|_| "\"\"".to_string());
    let num_code = if is_num {
        format!("matchIdx = {};", target.to_string())
    } else {
        format!(
            "const targetStr = {}.trim().toLowerCase();\n        matchIdx = options.findIndex((opt, idx) => {{\n          const text = (opt.textContent || opt.text || \"\").trim().toLowerCase();\n          const val = (opt.value || \"\").trim().toLowerCase();\n          return {} ? (text === targetStr || val === targetStr) : (text.includes(targetStr) || val.includes(targetStr));\n        }});",
            target_json,
            if exact { "true" } else { "false" }
        )
    };
    let custom_match = if is_num {
        format!(
            "const idx = {};\n          if (idx >= 0 && idx < itemSummaries.length) {{\n            matched = itemSummaries[idx];\n          }}",
            target.to_string()
        )
    } else {
        format!(
            "const targetStr = {}.trim().toLowerCase();\n          matched = itemSummaries.find((it) => {{\n            const t = it.text.toLowerCase();\n            const v = it.val.toLowerCase();\n            return {} ? (t === targetStr || v === targetStr) : (t.includes(targetStr) || v.includes(targetStr));\n          }});",
            target_json,
            if exact { "true" } else { "false" }
        )
    };
    let template = r##"(() => {
    return new Promise((resolve) => {
      const trigger = document.querySelector(__SEL_JSON__);
      if (!trigger) {
        return resolve(JSON.stringify({ ok: false, reason: "Trigger element not found: " + __SEL_JSON__ }));
      }

      // 1. Native <select> handling
      if (trigger.tagName.toLowerCase() === "select") {
        const sel = trigger;
        const options = Array.from(sel.options);
        if (options.length === 0) {
          return resolve(JSON.stringify({ ok: false, reason: "Native select element contains 0 options.", availableOptions: [] }));
        }

        let matchIdx = -1;
        __NUM_CODE__

        if (matchIdx >= 0 && matchIdx < options.length) {
          sel.selectedIndex = matchIdx;
          sel.dispatchEvent(new Event("input", { bubbles: true }));
          sel.dispatchEvent(new Event("change", { bubbles: true }));
          return resolve(JSON.stringify({
            ok: true,
            type: "native",
            selected: options[matchIdx].text || options[matchIdx].value,
            selectedIndex: matchIdx,
            availableCount: options.length,
          }));
        }

        return resolve(JSON.stringify({
          ok: false,
          reason: "Option not found in native select: " + __TARGET_JSON__,
          availableOptions: options.map(o => o.text || o.value).slice(0, 15),
        }));
      }

      // 2. Custom headless / Radix / Shadcn / ARIA dropdown handling
      const isAlreadyExpanded = trigger.getAttribute("aria-expanded") === "true";
      if (!isAlreadyExpanded) {
        trigger.scrollIntoView({ block: "nearest" });
        if (typeof trigger.focus === "function") trigger.focus();
        trigger.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
        trigger.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, cancelable: true }));
        trigger.click();
      }

      const startTime = Date.now();
      const pollInterval = 100;
      const maxWait = __WAITMS__;

      const checkOverlay = () => {
        const optionSelectors = [
          '[role="option"]',
          '[role="menuitem"]',
          '[role="menuitemradio"]',
          '[data-radix-collection-item]',
          '[data-radix-select-item]',
          '.select__option',
          '.ant-select-item-option-content',
          'ul[role="listbox"] > li',
          'div[role="listbox"] > div'
        ];

        let items = [];
        for (const s of optionSelectors) {
          const found = Array.from(document.querySelectorAll(s)).filter((el) => {
            const style = window.getComputedStyle(el);
            return style.display !== "none" && style.visibility !== "hidden" && style.opacity !== "0";
          });
          if (found.length > 0) {
            items = found;
            break;
          }
        }

        if (items.length > 0) {
          const itemSummaries = items.map((it) => {
            const text = (it.innerText || it.textContent || it.getAttribute("data-value") || it.getAttribute("value") || "").trim();
            const val = (it.getAttribute("data-value") || it.getAttribute("value") || text).trim();
            return { el: it, text, val };
          });

          let matched = null;
          __CUSTOM_MATCH__

          if (matched) {
            matched.el.scrollIntoView({ block: "nearest" });
            matched.el.dispatchEvent(new MouseEvent("mouseenter", { bubbles: true }));
            matched.el.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
            matched.el.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, cancelable: true }));
            matched.el.click();
            return resolve(JSON.stringify({
              ok: true,
              type: "custom",
              selected: matched.text || matched.val,
              availableCount: items.length,
            }));
          }

          return resolve(JSON.stringify({
            ok: false,
            reason: "Option '" + __TARGET_JSON__ + "' not found in dropdown.",
            availableOptions: itemSummaries.map((i) => i.text).filter(Boolean).slice(0, 20),
            availableCount: itemSummaries.length,
          }));
        }

        if (Date.now() - startTime >= maxWait) {
          return resolve(JSON.stringify({
            ok: false,
            reason: "Dropdown opened but no selectable options appeared within " + maxWait + "ms (empty list or slow render).",
            availableOptions: [],
            availableCount: 0,
          }));
        }

        setTimeout(checkOverlay, pollInterval);
      };

      setTimeout(checkOverlay, 100);
    });
  })()"##;
    template
        .replace("__SEL_JSON__", &sel_json)
        .replace("__TARGET_JSON__", &target_json)
        .replace("__WAITMS__", &wait_ms.to_string())
        .replace("__NUM_CODE__", &num_code)
        .replace("__CUSTOM_MATCH__", &custom_match)
}

fn cdp_build_check_form_js(form_selector: Option<&str>) -> String {
    let sel_json = match form_selector {
        Some(s) => serde_json::to_string(s).unwrap_or_else(|_| "null".to_string()),
        None => "null".to_string(),
    };
    let template = r##"(() => {
    const root = __SEL_JSON__ ? document.querySelector(__SEL_JSON__) : document;
    if (!root) {
      return JSON.stringify({ ok: false, reason: "Form root element not found: " + __SEL_JSON__ });
    }

    const fieldElements = Array.from(root.querySelectorAll("input, select, textarea, [role='combobox']"));
    const fields = [];
    const missingRequired = [];

    for (const el of fieldElements) {
      const tag = el.tagName.toLowerCase();
      const type = (el.getAttribute("type") || "").toLowerCase();

      if (type === "hidden" || type === "submit" || type === "button" || type === "reset" || type === "image") continue;
      const style = window.getComputedStyle(el);
      if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") continue;

      const id = el.id || "";
      const name = el.getAttribute("name") || "";
      let label = "";

      if (id) {
        const lblEl = document.querySelector("label[for='" + CSS.escape(id) + "']");
        if (lblEl) label = (lblEl.innerText || lblEl.textContent || "").trim();
      }
      if (!label && el.closest("label")) {
        label = (el.closest("label").innerText || el.closest("label").textContent || "").trim();
      }
      if (!label) {
        label = el.getAttribute("aria-label") || el.getAttribute("placeholder") || name || id || "";
      }

      const isRequired = Boolean(
        el.required ||
        el.getAttribute("required") !== null ||
        el.getAttribute("aria-required") === "true" ||
        el.getAttribute("data-required") === "true"
      );

      const val = tag === "select"
        ? (el.selectedIndex >= 0 && el.options[el.selectedIndex] ? el.options[el.selectedIndex].text : "")
        : (el.value !== undefined ? String(el.value) : (el.innerText || "").trim());

      const isEmpty = !val || !val.trim();
      const isDisabled = Boolean(el.disabled || el.getAttribute("aria-disabled") === "true");
      const isValid = typeof el.checkValidity === "function" ? el.checkValidity() : (isRequired ? !isEmpty : true);
      const validationMessage = el.validationMessage || (el.getAttribute("aria-invalid") === "true" ? "Invalid value" : "");

      const fieldInfo = {
        tag,
        type: type || (tag === "select" ? "select" : "text"),
        id,
        name,
        label,
        required: isRequired,
        value: val ? (type === "password" ? "••••••••" : val.slice(0, 80)) : "",
        isEmpty,
        isValid,
        disabled: isDisabled,
        validationMessage,
      };

      fields.push(fieldInfo);

      if (isRequired && (isEmpty || !isValid)) {
        missingRequired.push(fieldInfo);
      }
    }

    const errorSelectors = [
      '[role="alert"]',
      '.error-message',
      '.text-red-500',
      '.text-danger',
      '.invalid-feedback',
      '[data-error]'
    ];
    const visibleErrors = [];
    for (const s of errorSelectors) {
      const errNodes = Array.from(root.querySelectorAll(s));
      for (const en of errNodes) {
        const text = (en.innerText || en.textContent || "").trim();
        if (text && !visibleErrors.includes(text) && text.length < 150) {
          const style = window.getComputedStyle(en);
          if (style.display !== "none" && style.visibility !== "hidden") {
            visibleErrors.push(text);
          }
        }
      }
    }

    const submitBtnCandidates = Array.from(root.querySelectorAll("button[type='submit'], input[type='submit'], button"));
    const submitButtons = [];
    for (const btn of submitBtnCandidates) {
      const text = (btn.innerText || btn.textContent || btn.value || "").trim();
      const isExplicitSubmit = btn.type === "submit";
      const isSubmitKeyword = /submit|kirim|bayar|beli|checkout|lanjut|save|simpan|pesan|register|daftar/i.test(text);

      if (isExplicitSubmit || isSubmitKeyword) {
        const isDisabled = Boolean(btn.disabled || btn.getAttribute("aria-disabled") === "true" || btn.classList.contains("disabled"));
        submitButtons.push({
          text: text || "Submit",
          disabled: isDisabled,
          type: btn.type || "button",
        });
      }
    }

    const readyToSubmit = missingRequired.length === 0 && visibleErrors.length === 0 && submitButtons.some(b => !b.disabled);

    return JSON.stringify({
      ok: true,
      readyToSubmit,
      status: readyToSubmit ? "READY" : "INCOMPLETE",
      fieldCount: fields.length,
      filledCount: fields.filter(f => !f.isEmpty).length,
      missingRequiredCount: missingRequired.length,
      missingRequired,
      visibleErrors,
      submitButtons,
    });
  })()"##;
    template.replace("__SEL_JSON__", &sel_json)
}

fn cdp_truncate(s: &str, n: usize) -> String {
    take_utf16(s, n)
}

fn cdp_parse_timeout(v: Option<&Value>, def: i64) -> i64 {
    match v {
        None | Some(Value::Null) => def,
        Some(Value::String(s)) if s.is_empty() => def,
        Some(Value::Number(n)) => match n.as_f64() {
            Some(f) if f.is_finite() && f >= 0.0 => f.trunc() as i64,
            _ => def,
        },
        Some(Value::Bool(b)) => {
            if *b {
                1
            } else {
                0
            }
        }
        Some(Value::String(s)) => match s.trim().parse::<f64>() {
            Ok(f) if f.is_finite() && f >= 0.0 => f.trunc() as i64,
            _ => def,
        },
        _ => def,
    }
}

pub(crate) fn cdp_loose_bool(v: &Value) -> bool {
    match v {
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().map(|f| f != 0.0).unwrap_or(false),
        Value::String(s) => !s.is_empty(),
        Value::Null => false,
        _ => true,
    }
}

fn cdp_snapshot_entry_str(e: &Value, compact: bool) -> String {
    let get = |k: &str| e.get(k);
    let text_of = get("text")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .or_else(|| get("placeholder").and_then(|v| v.as_str()))
        .or_else(|| get("ariaLabel").and_then(|v| v.as_str()))
        .unwrap_or("");
    let text_str = if text_of.is_empty() {
        String::new()
    } else {
        format!(" \"{}\"", text_of)
    };
    let index = get("index").and_then(|v| v.as_i64()).unwrap_or(0);
    let tag = get("tag").and_then(|v| v.as_str()).unwrap_or("");
    if compact {
        let mut extra = String::new();
        let role = get("role").and_then(|v| v.as_str());
        let typ = get("type").and_then(|v| v.as_str());
        let is_form_tag = matches!(tag, "input" | "textarea" | "select" | "button");
        if is_form_tag || role.is_some() {
            let mut parts: Vec<String> = Vec::new();
            if let Some(t) = typ {
                if t != "text" {
                    parts.push(format!("type=\"{}\"", t));
                }
            }
            if let Some(r) = role {
                if r != "button" && r != "link" {
                    parts.push(format!("role=\"{}\"", r));
                }
            }
            if let Some(id) = get("id").and_then(|v| v.as_str()) {
                if !id.is_empty() {
                    parts.push(format!("id=\"{}\"", id));
                }
            } else if let Some(nm) = get("name").and_then(|v| v.as_str()) {
                if !nm.is_empty() {
                    parts.push(format!("name=\"{}\"", nm));
                }
            }
            if get("disabled").and_then(|v| v.as_bool()).unwrap_or(false) {
                parts.push("disabled".to_string());
            }
            if let Some(exp) = get("ariaExpanded").and_then(|v| v.as_bool()) {
                parts.push(if exp { "expanded" } else { "collapsed" }.to_string());
            }
            if !parts.is_empty() {
                extra = format!(" [{}]", parts.join(" "));
            }
        }
        format!("[{}] <{}>{}{}", index, tag, extra, text_str)
    } else {
        let mut attrs: Vec<String> = Vec::new();
        if let Some(r) = get("role").and_then(|v| v.as_str()) {
            if !r.is_empty() {
                attrs.push(format!("role=\"{}\"", r));
            }
        }
        if let Some(t) = get("type").and_then(|v| v.as_str()) {
            if !t.is_empty() {
                attrs.push(format!("type=\"{}\"", t));
            }
        }
        if let Some(p) = get("placeholder").and_then(|v| v.as_str()) {
            if !p.is_empty() {
                attrs.push(format!("placeholder=\"{}\"", p));
            }
        }
        if let Some(a) = get("ariaLabel").and_then(|v| v.as_str()) {
            if !a.is_empty() {
                attrs.push(format!("aria-label=\"{}\"", a));
            }
        }
        if let Some(id) = get("id").and_then(|v| v.as_str()) {
            if !id.is_empty() {
                attrs.push(format!("id=\"{}\"", id));
            }
        }
        if get("disabled").and_then(|v| v.as_bool()).unwrap_or(false) {
            attrs.push("disabled".to_string());
        }
        if let Some(exp) = get("ariaExpanded").and_then(|v| v.as_bool()) {
            attrs.push(format!("aria-expanded=\"{}\"", exp));
        }
        let attr_str = if attrs.is_empty() {
            String::new()
        } else {
            format!(" {}", attrs.join(" "))
        };
        format!("[{}] <{}{}>{}", index, tag, attr_str, text_str)
    }
}

fn cdp_context_header(overview: Option<&Value>) -> String {
    let Some(overview) = overview else {
        return String::new();
    };
    let mut parts: Vec<String> = Vec::new();
    if let Some(vm) = overview.get("viewMode").and_then(|v| v.as_str()) {
        if !vm.is_empty() {
            parts.push(format!("View Mode: [{}]", vm.to_uppercase()));
        }
    }
    if let Some(headings) = overview.get("headings").and_then(|v| v.as_array()) {
        let h_list: Vec<String> = headings
            .iter()
            .map(|h| {
                format!(
                    "[{}] {}",
                    h.get("tag")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_uppercase(),
                    h.get("text").and_then(|v| v.as_str()).unwrap_or("")
                )
            })
            .collect();
        if !h_list.is_empty() {
            parts.push(format!("Headings: {}", h_list.join(" | ")));
        }
    }
    if let Some(alerts) = overview.get("alerts").and_then(|v| v.as_array()) {
        let a_list: Vec<String> = alerts
            .iter()
            .filter_map(|a| a.as_str().map(|s| format!("[ALERT] {}", s)))
            .collect();
        if !a_list.is_empty() {
            parts.push(format!("Alerts/Status: {}", a_list.join(" | ")));
        }
    }
    if parts.is_empty() {
        String::new()
    } else {
        format!("\n{}", parts.join("\n"))
    }
}

fn cdp_format_snapshot_diff(
    title_quoted: &str,
    entries: &[Value],
    prev: &[Value],
    compact: bool,
) -> String {
    let entry_line = |e: &Value| cdp_snapshot_entry_str(e, compact);
    if prev.is_empty() {
        let lines: Vec<String> = entries.iter().map(|e| entry_line(e)).collect();
        return format!(
            "control_chrome_cdp: snapshot diff of {} - no previous snapshot, showing full list ({} interactive element(s)).\nUse click/type with {{\"index\": N}}.\n{}",
            title_quoted,
            entries.len(),
            lines.join("\n")
        );
    }
    let sel_of = |e: &Value| {
        e.get("selector")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string()
    };
    let mut added: Vec<&Value> = Vec::new();
    let mut changed: Vec<(&Value, String)> = Vec::new();
    for e in entries {
        let sel = sel_of(e);
        match prev.iter().find(|p| sel_of(p) == sel) {
            None => added.push(e),
            Some(p) => {
                let p_text = p.get("text").and_then(|v| v.as_str()).unwrap_or("");
                let e_text = e.get("text").and_then(|v| v.as_str()).unwrap_or("");
                let p_tag = p.get("tag").and_then(|v| v.as_str()).unwrap_or("");
                let e_tag = e.get("tag").and_then(|v| v.as_str()).unwrap_or("");
                if p_text != e_text || p_tag != e_tag {
                    changed.push((e, p_text.to_string()));
                }
            }
        }
    }
    let removed: Vec<&Value> = prev
        .iter()
        .filter(|p| !entries.iter().any(|e| sel_of(e) == sel_of(p)))
        .collect();
    let mut dlines: Vec<String> = Vec::new();
    for e in &added {
        dlines.push(format!("+ {}", entry_line(e)));
    }
    for e in &removed {
        dlines.push(format!("- {}", entry_line(e)));
    }
    for (e, was) in &changed {
        dlines.push(format!("~ {} (was \"{}\")", entry_line(e), was));
    }
    format!(
        "control_chrome_cdp: snapshot diff of {} - +{} added, -{} removed, ~{} changed.\n{}",
        title_quoted,
        added.len(),
        removed.len(),
        changed.len(),
        if dlines.is_empty() {
            "(no changes)".to_string()
        } else {
            dlines.join("\n")
        }
    )
}

fn cdp_snapshot_rev(port: u16, target_id: &str) -> i64 {
    let key = cdp_coord_key(port, target_id);
    cdp_coord_load(&key)
        .ok()
        .flatten()
        .and_then(|s| s.get("revision").and_then(|v| v.as_i64()))
        .unwrap_or(0)
}

fn cdp_snapshot_key_scoped(port: u16, target_id: &str, agent_id: Option<&str>) -> String {
    let actor = agent_id.filter(|s| !s.trim().is_empty()).unwrap_or("legacy");
    let rev = cdp_snapshot_rev(port, target_id);
    format!("{port}:{actor}:{target_id}:{rev}")
}

#[allow(dead_code)]
fn cdp_snapshot_key(port: u16, target_id: &str) -> String {
    cdp_snapshot_key_scoped(port, target_id, None)
}

fn cdp_snapshot_store_set_scoped(
    port: u16,
    target_id: &str,
    agent_id: Option<&str>,
    fresh: Vec<Value>,
) {
    let key = cdp_snapshot_key_scoped(port, target_id, agent_id);
    let mut guard = state().lock().unwrap();
    if let Some(entry) = guard
        .cdp_snapshots
        .iter_mut()
        .find(|(t, _, _)| t == &key)
    {
        entry.2 = std::mem::take(&mut entry.1);
        entry.1 = fresh;
    } else {
        guard
            .cdp_snapshots
            .push((key, fresh, Vec::new()));
    }
}

#[cfg(test)]
fn cdp_snapshot_store_set(port: u16, target_id: &str, fresh: Vec<Value>) {
    cdp_snapshot_store_set_scoped(port, target_id, None, fresh);
}

fn cdp_snapshot_get_scoped(
    port: u16,
    target_id: &str,
    agent_id: Option<&str>,
) -> Option<Vec<Value>> {
    let key = cdp_snapshot_key_scoped(port, target_id, agent_id);
    state()
        .lock()
        .unwrap()
        .cdp_snapshots
        .iter()
        .find(|(t, _, _)| t == &key)
        .map(|(_, cur, _)| cur.clone())
}

#[cfg(test)]
fn cdp_snapshot_get(port: u16, target_id: &str) -> Option<Vec<Value>> {
    cdp_snapshot_get_scoped(port, target_id, None)
}

fn cdp_resolve_action_selector(
    field: &dyn Fn(&str) -> Value,
    target_id: &str,
    port: u16,
) -> Result<String, String> {
    let index_val = field("index");
    let index_int: Option<i64> = match &index_val {
        Value::Number(n) => n
            .as_f64()
            .filter(|f| f.fract() == 0.0 && f.is_finite())
            .map(|f| f as i64),
        _ => None,
    };
    if let Some(idx) = index_int {
        let agent_owned = field("agentId")
            .as_str()
            .filter(|s| !s.is_empty())
            .map(|s| s.to_string());
        let Some(entries) = cdp_snapshot_get_scoped(port, target_id, agent_owned.as_deref()) else {
            return Err(
                "control_chrome_cdp failed: no snapshot for this tab yet. Run command 'snapshot' first, then click/type with {\"index\": N}."
                    .to_string(),
            );
        };
        if entries.is_empty() {
            return Err(
                "control_chrome_cdp failed: the snapshot for this tab is empty — 'snapshot' found no interactive elements on this page."
                    .to_string(),
            );
        }
        if idx < 0 || idx as usize >= entries.len() {
            return Err(format!(
                "control_chrome_cdp failed: index {} out of range — snapshot has {} element(s) (indices 0..{}). Run 'snapshot' again to refresh.",
                idx,
                entries.len(),
                entries.len() - 1
            ));
        }
        return Ok(entries[idx as usize]
            .get("selector")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string());
    }
    let selector = match field("selector") {
        Value::String(s) => s,
        _ => String::new(),
    };
    if selector.is_empty() {
        return Err(
            "control_chrome_cdp failed: provide either {\"index\": N} (from 'snapshot') or {\"selector\": \"<css>\"}."
                .to_string(),
        );
    }
    Ok(selector)
}

struct CdpWaitOutcome {
    ok: bool,
    kind: Option<String>,
    tag: Option<String>,
    found_text: Option<String>,
    reason: Option<String>,
}

fn cdp_wait_for_in_page(
    client: &mut CdpClient,
    selector: Option<&str>,
    text: Option<&str>,
    timeout_ms: i64,
) -> CdpWaitOutcome {
    let expression = cdp_build_wait_for_js(selector, text, timeout_ms);
    let res = client.call(
        "Runtime.evaluate",
        serde_json::json!({"expression": expression, "awaitPromise": true, "returnByValue": true}),
    );
    let raw = match res {
        Ok(v) => {
            let value = v.get("result").and_then(|r| r.get("value")).cloned().unwrap_or(Value::Null);
            match value {
                Value::String(s) => s,
                other => other.to_string(),
            }
        }
        Err(e) => {
            return CdpWaitOutcome {
                ok: false,
                kind: None,
                tag: None,
                found_text: None,
                reason: Some(e),
            }
        }
    };
    match serde_json::from_str::<Value>(&raw) {
        Ok(obj) if obj.is_object() => CdpWaitOutcome {
            ok: obj.get("ok").and_then(|v| v.as_bool()).unwrap_or(false),
            kind: obj.get("kind").and_then(|v| v.as_str()).map(|s| s.to_string()),
            tag: obj.get("tag").and_then(|v| v.as_str()).map(|s| s.to_string()),
            found_text: obj
                .get("foundText")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string()),
            reason: obj
                .get("reason")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string()),
        },
        _ => CdpWaitOutcome {
            ok: false,
            kind: None,
            tag: None,
            found_text: None,
            reason: Some(format!(
                "unexpected wait_for result: {}",
                take_utf16(&raw, 200)
            )),
        },
    }
}

struct CdpActionParsed {
    ok: bool,
    tag: String,
    text: String,
    typed: String,
    reason: String,
}

fn cdp_parse_action_result(raw: &str) -> CdpActionParsed {
    if let Ok(obj) = serde_json::from_str::<Value>(raw) {
        if obj.is_object() {
            let get_str = |k: &str| {
                obj.get(k)
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string()
            };
            return CdpActionParsed {
                ok: obj.get("ok").and_then(|v| v.as_bool()).unwrap_or(false),
                tag: get_str("tag"),
                text: get_str("text"),
                typed: get_str("typed"),
                reason: get_str("reason"),
            };
        }
    }
    CdpActionParsed {
        ok: false,
        tag: String::new(),
        text: String::new(),
        typed: String::new(),
        reason: format!(
            "unexpected result: {}",
            take_utf16(raw, 200)
        ),
    }
}

pub(crate) fn cdp_num_fmt(f: f64) -> String {
    if f.fract() == 0.0 && f.is_finite() && f.abs() < 9.0e15 {
        format!("{}", f as i64)
    } else {
        format!("{f}")
    }
}

fn cdp_num_value(f: f64) -> Value {
    if f.fract() == 0.0 && f.is_finite() && f.abs() < 9.0e15 {
        Value::Number((f as i64).into())
    } else {
        serde_json::Number::from_f64(f)
            .map(Value::Number)
            .unwrap_or(Value::Null)
    }
}

fn cdp_save_pdf_artifact(
    workspace: &str,
    base64_data: &str,
    output_path: Option<&str>,
) -> Result<(String, usize), String> {
    if base64_data.is_empty() {
        return Err("CDP PDF data is empty.".to_string());
    }
    let estimated = base64_data.len() * 3 / 4;
    if estimated > 25 * 1024 * 1024 {
        return Err(
            "PDF exceeds the 25 MiB output limit; reduce page size or split the document."
                .to_string(),
        );
    }
    let saved_path = match output_path {
        Some(p) if !p.is_empty() => resolve_against_workspace(workspace, p),
        _ => format!(
            "{}/cdp_document_{}.pdf",
            workspace.trim_end_matches('/'),
            now_ms_i64()
        ),
    };
    let allow_external =
        std::env::var("SUPERAGENT_CDP_ALLOW_EXTERNAL_OUTPUT").map(|v| v == "true").unwrap_or(false);
    if !allow_external {
        let root_norm = normalize_cmp_path(workspace);
        let saved_norm = normalize_cmp_path(&saved_path);
        if !saved_norm.starts_with(&format!("{root_norm}/")) && saved_norm != root_norm {
            return Err(
                "PDF outputPath must remain inside the current workspace. Set SUPERAGENT_CDP_ALLOW_EXTERNAL_OUTPUT=true only when external output paths are intentional."
                    .to_string(),
            );
        }
    }
    use base64::{engine::general_purpose::STANDARD, Engine as _};
    let bytes = STANDARD
        .decode(base64_data)
        .map_err(|e| e.to_string())?;
    if bytes.len() > 25 * 1024 * 1024 {
        return Err("PDF exceeds the 25 MiB output limit.".to_string());
    }
    if let Some(parent) = Path::new(&saved_path).parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    std::fs::write(&saved_path, &bytes).map_err(|e| e.to_string())?;
    Ok((saved_path, bytes.len()))
}

struct CdpDevicePreset {
    name: &'static str,
    width: f64,
    height: f64,
    scale: f64,
    mobile: bool,
    touch: bool,
    user_agent: &'static str,
    platform: &'static str,
    description: &'static str,
}

const CDP_DEVICE_PRESETS: &[(&str, CdpDevicePreset)] = &[
    (
        "mobile",
        CdpDevicePreset {
            name: "mobile",
            width: 390.0,
            height: 844.0,
            scale: 3.0,
            mobile: true,
            touch: true,
            user_agent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1",
            platform: "iPhone",
            description: "Modern Smartphone (iPhone 14/15/16, 390x844 @3x, touch)",
        },
    ),
    (
        "iphone",
        CdpDevicePreset {
            name: "iphone",
            width: 390.0,
            height: 844.0,
            scale: 3.0,
            mobile: true,
            touch: true,
            user_agent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1",
            platform: "iPhone",
            description: "Apple iPhone (390x844 @3x, touch)",
        },
    ),
    (
        "android",
        CdpDevicePreset {
            name: "android",
            width: 412.0,
            height: 915.0,
            scale: 2.625,
            mobile: true,
            touch: true,
            user_agent: "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36",
            platform: "Linux armv8l",
            description: "Android Device (Google Pixel 8 / Galaxy, 412x915 @2.6x, touch)",
        },
    ),
    (
        "pixel",
        CdpDevicePreset {
            name: "pixel",
            width: 412.0,
            height: 915.0,
            scale: 2.625,
            mobile: true,
            touch: true,
            user_agent: "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36",
            platform: "Linux armv8l",
            description: "Google Pixel (412x915 @2.6x, touch)",
        },
    ),
    (
        "tablet",
        CdpDevicePreset {
            name: "tablet",
            width: 820.0,
            height: 1180.0,
            scale: 2.0,
            mobile: true,
            touch: true,
            user_agent: "Mozilla/5.0 (iPad; CPU OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1",
            platform: "iPad",
            description: "Tablet (iPad Air / Pro 11, 820x1180 @2x, touch)",
        },
    ),
    (
        "ipad",
        CdpDevicePreset {
            name: "ipad",
            width: 820.0,
            height: 1180.0,
            scale: 2.0,
            mobile: true,
            touch: true,
            user_agent: "Mozilla/5.0 (iPad; CPU OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1",
            platform: "iPad",
            description: "Apple iPad (820x1180 @2x, touch)",
        },
    ),
    (
        "desktop",
        CdpDevicePreset {
            name: "desktop",
            width: 1920.0,
            height: 1080.0,
            scale: 1.0,
            mobile: false,
            touch: false,
            user_agent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
            platform: "Win32",
            description: "Desktop 1080p (1920x1080 @1x, mouse/keyboard)",
        },
    ),
    (
        "laptop",
        CdpDevicePreset {
            name: "laptop",
            width: 1366.0,
            height: 768.0,
            scale: 1.0,
            mobile: false,
            touch: false,
            user_agent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
            platform: "Win32",
            description: "Compact Laptop / 720p (1366x768 @1x)",
        },
    ),
];

fn cdp_format_presets_help() -> String {
    let mut lines: Vec<String> = CDP_DEVICE_PRESETS
        .iter()
        .map(|(key, p)| format!("  - {:<10}: {}", key, p.description))
        .collect();
    lines.push("  - reset     : Restore native desktop viewport and clear overrides".to_string());
    format!("Available device presets:\n{}", lines.join("\n"))
}

fn cdp_execute_emulation(
    client: &mut CdpClient,
    field: &dyn Fn(&str) -> Value,
) -> Result<String, String> {
    let field_str = |key: &str| -> String {
        match field(key) {
            Value::String(s) => s,
            _ => String::new(),
        }
    };
    let mut raw_preset = field_str("preset");
    if raw_preset.is_empty() {
        raw_preset = field_str("device");
    }
    if raw_preset.is_empty() {
        raw_preset = field_str("mode");
    }
    let raw_preset = raw_preset.trim().to_lowercase();
    let list_flag = |key: &str| !field(key).is_null();
    if list_flag("list_presets")
        || list_flag("listPresets")
        || raw_preset == "list"
        || raw_preset == "help"
    {
        return Ok(cdp_format_presets_help());
    }
    if matches!(
        raw_preset.as_str(),
        "reset" | "default" | "clear" | "desktop_reset"
    ) {
        client.call("Emulation.clearDeviceMetricsOverride", serde_json::json!({}))?;
        client.call(
            "Emulation.setTouchEmulationEnabled",
            serde_json::json!({"enabled": false}),
        )?;
        client.call(
            "Emulation.setUserAgentOverride",
            serde_json::json!({"userAgent": ""}),
        )?;
        let mut dom_report = String::new();
        if let Ok(chk) = client.call(
            "Runtime.evaluate",
            serde_json::json!({"expression": "JSON.stringify({ innerWidth: window.innerWidth, innerHeight: window.innerHeight, dpr: window.devicePixelRatio })", "returnByValue": true}),
        ) {
            if let Some(Value::String(s)) = chk.pointer("/result/value").cloned() {
                if let Ok(val) = serde_json::from_str::<Value>(&s) {
                    let iw = val.get("innerWidth").cloned().unwrap_or(Value::Null);
                    let ih = val.get("innerHeight").cloned().unwrap_or(Value::Null);
                    let dpr = val.get("dpr").cloned().unwrap_or(Value::Null);
                    let fmt_v = |v: &Value| match v {
                        Value::Number(n) => cdp_num_fmt(n.as_f64().unwrap_or(0.0)),
                        other => other.to_string(),
                    };
                    dom_report = format!(
                        " (DOM reported viewport: {}x{} @{}x)",
                        fmt_v(&iw),
                        fmt_v(&ih),
                        fmt_v(&dpr)
                    );
                }
            }
        }
        return Ok(format!(
            "control_chrome_cdp: device emulation cleared. Restored host desktop viewport and native user-agent{dom_report}."
        ));
    }
    let preset = CDP_DEVICE_PRESETS
        .iter()
        .find(|(key, _)| *key == raw_preset)
        .map(|(_, p)| p);
    let pick_num = |key: &str, fallback: f64| -> f64 {
        match field(key).as_f64() {
            Some(f) if f != 0.0 && f.is_finite() => f,
            _ => fallback,
        }
    };
    let width = pick_num("width", preset.map(|p| p.width).unwrap_or(1920.0));
    let height = pick_num("height", preset.map(|p| p.height).unwrap_or(1080.0));
    let scale = {
        let s1 = field("scale").as_f64().filter(|f| *f != 0.0 && f.is_finite());
        let s2 = field("deviceScaleFactor").as_f64().filter(|f| *f != 0.0 && f.is_finite());
        s1.or(s2).unwrap_or_else(|| preset.map(|p| p.scale).unwrap_or(1.0))
    };
    let mobile = if !field("mobile").is_null() {
        cdp_loose_bool(&field("mobile"))
    } else {
        preset.map(|p| p.mobile).unwrap_or(false)
    };
    let touch = if !field("touch").is_null() {
        cdp_loose_bool(&field("touch"))
    } else {
        preset.map(|p| p.touch).unwrap_or(false)
    };
    let user_agent = if !field("userAgent").is_null() {
        match field("userAgent") {
            Value::String(s) => s,
            other => other.to_string(),
        }
    } else {
        preset.map(|p| p.user_agent.to_string()).unwrap_or_default()
    };
    let platform = if !field("platform").is_null() {
        match field("platform") {
            Value::String(s) => s,
            other => other.to_string(),
        }
    } else {
        preset.map(|p| p.platform.to_string()).unwrap_or_default()
    };
    let mut orientation = field_str("orientation");
    if orientation.is_empty() {
        orientation = field_str("screenOrientation");
    }
    let orientation = if orientation.is_empty() {
        "portrait".to_string()
    } else {
        orientation.to_lowercase()
    };
    let (mut m_width, mut m_height) = (width, height);
    let mut screen_orientation: Option<Value> = None;
    if orientation == "landscape" {
        if m_width < m_height {
            std::mem::swap(&mut m_width, &mut m_height);
        }
        screen_orientation =
            Some(serde_json::json!({"angle": 90, "type": "landscapePrimary"}));
    } else if orientation == "portrait" {
        if m_width > m_height && mobile {
            std::mem::swap(&mut m_width, &mut m_height);
        }
        screen_orientation =
            Some(serde_json::json!({"angle": 0, "type": "portraitPrimary"}));
    }
    let mut metrics = serde_json::json!({
        "width": cdp_num_value(m_width),
        "height": cdp_num_value(m_height),
        "deviceScaleFactor": cdp_num_value(scale),
        "mobile": mobile,
    });
    if let Some(so) = screen_orientation {
        metrics["screenOrientation"] = so;
    }
    client.call("Emulation.setDeviceMetricsOverride", metrics)?;
    client.call(
        "Emulation.setTouchEmulationEnabled",
        serde_json::json!({"enabled": touch, "maxTouchPoints": if touch { 5 } else { 0 }}),
    )?;
    if !user_agent.is_empty() {
        client.call(
            "Emulation.setUserAgentOverride",
            serde_json::json!({"userAgent": user_agent, "platform": platform}),
        )?;
    }
    let mut dom_verified = String::new();
    if let Ok(chk) = client.call(
        "Runtime.evaluate",
        serde_json::json!({"expression": "JSON.stringify({ innerWidth: window.innerWidth, innerHeight: window.innerHeight, dpr: window.devicePixelRatio, mobile: /iPhone|iPad|Android|Mobile/i.test(navigator.userAgent) })", "returnByValue": true}),
    ) {
        if let Some(Value::String(s)) = chk.pointer("/result/value").cloned() {
            if let Ok(val) = serde_json::from_str::<Value>(&s) {
                let fmt_v = |v: &Value| match v {
                    Value::Number(n) => cdp_num_fmt(n.as_f64().unwrap_or(0.0)),
                    other => other.to_string(),
                };
                let iw = fmt_v(val.get("innerWidth").unwrap_or(&Value::Null));
                let ih = fmt_v(val.get("innerHeight").unwrap_or(&Value::Null));
                let dpr = fmt_v(val.get("dpr").unwrap_or(&Value::Null));
                let mob = val.get("mobile").and_then(|v| v.as_bool()).unwrap_or(false);
                dom_verified = format!(
                    "\nDOM In-Page Viewport: {iw}x{ih} @{dpr}x (mobile: {mob})"
                );
            }
        }
    }
    let device_label = preset
        .map(|p| p.name.to_string())
        .unwrap_or_else(|| if raw_preset.is_empty() { "custom".to_string() } else { raw_preset.clone() });
    Ok(format!(
        "control_chrome_cdp: device emulation set to '{device_label}' ({}x{} @{}x, mobile: {}, touch: {}, orientation: {}).{}",
        cdp_num_fmt(m_width),
        cdp_num_fmt(m_height),
        cdp_num_fmt(scale),
        mobile,
        touch,
        orientation,
        dom_verified
    ))
}

fn cdp_generate_bezier(
    start: (f64, f64),
    target: (f64, f64),
    steps_opt: Option<i64>,
) -> Vec<(f64, f64)> {
    let dx = target.0 - start.0;
    let dy = target.1 - start.1;
    let dist = (dx * dx + dy * dy).sqrt();
    if dist < 1.0 {
        return vec![start];
    }
    let default_steps = (dist / 22.0).round().clamp(12.0, 36.0) as i64;
    let steps = steps_opt
        .map(|s| s.max(2))
        .unwrap_or(default_steps)
        .max(1) as usize;
    let intensity = 0.22f64;
    let nx = -dy / dist;
    let ny = dx / dist;
    let curve_sign = if (start.0 * 31.0 + start.1 * 17.0).abs() % 2.0 == 0.0 {
        1.0
    } else {
        -1.0
    };
    let deflection1 = dist * intensity * curve_sign;
    let deflection2 = dist * (intensity * 0.65) * -curve_sign;
    let p1 = (start.0 + dx * 0.28 + nx * deflection1, start.1 + dy * 0.28 + ny * deflection1);
    let p2 = (start.0 + dx * 0.72 + nx * deflection2, start.1 + dy * 0.72 + ny * deflection2);
    let ease = |t: f64| -> f64 {
        if t < 0.5 {
            4.0 * t * t * t
        } else {
            1.0 - (-2.0 * t + 2.0).powi(3) / 2.0
        }
    };
    let mut points: Vec<(f64, f64)> = Vec::new();
    for i in 0..=steps {
        let s = i as f64 / steps as f64;
        let t = ease(s);
        let u = 1.0 - t;
        let mut x = u * u * u * start.0 + 3.0 * u * u * t * p1.0 + 3.0 * u * t * t * p2.0 + t * t * t * target.0;
        let mut y = u * u * u * start.1 + 3.0 * u * u * t * p1.1 + 3.0 * u * t * t * p2.1 + t * t * t * target.1;
        if i > 0 && i < steps {
            let damp = (std::f64::consts::PI * s).sin();
            let i_f = i as f64;
            x += ((i_f * 1.7).sin() * 0.8 + (i_f * 2.3).cos() * 0.4) * damp;
            y += ((i_f * 1.9).cos() * 0.8 + (i_f * 2.1).sin() * 0.4) * damp;
        }
        points.push((((x * 10.0).round()) / 10.0, ((y * 10.0).round()) / 10.0));
    }
    if let Some(first) = points.first_mut() {
        *first = start;
    }
    if let Some(last) = points.last_mut() {
        *last = target;
    }
    points
}

fn cdp_cursor_key(tid: &str, cursor_id: &str) -> String {
    let id = if cursor_id.is_empty() { "legacy" } else { cursor_id };
    format!("{tid}:{id}")
}

fn cdp_cursor_get_for(tid: &str, cursor_id: &str) -> (f64, f64) {
    let key = cdp_cursor_key(tid, cursor_id);
    let guard = state().lock().unwrap();
    guard
        .cursor_positions
        .iter()
        .find(|(t, _)| t == &key)
        .map(|(_, p)| *p)
        .unwrap_or((400.0, 300.0))
}

fn cdp_cursor_set_for(tid: &str, cursor_id: &str, pt: (f64, f64)) {
    let key = cdp_cursor_key(tid, cursor_id);
    let rounded = ((pt.0 * 10.0).round() / 10.0, (pt.1 * 10.0).round() / 10.0);
    let mut guard = state().lock().unwrap();
    if let Some(entry) = guard.cursor_positions.iter_mut().find(|(t, _)| t == &key) {
        entry.1 = rounded;
    } else {
        guard.cursor_positions.push((key, rounded));
    }
}

#[cfg(test)]
fn cdp_cursor_set(tid: &str, pt: (f64, f64)) {
    cdp_cursor_set_for(tid, "legacy", pt);
}

fn cdp_cursor_display_name(name: &str) -> String {
    let cleaned: String = name
        .chars()
        .filter(|c| !c.is_control())
        .collect::<String>()
        .trim()
        .chars()
        .take(40)
        .collect();
    if cleaned.is_empty() {
        "SuperAgent".to_string()
    } else {
        cleaned
    }
}

fn cdp_cursor_initials(name: &str) -> String {
    let clean = cdp_cursor_display_name(name);
    let segments: Vec<&str> = clean
        .split(|c: char| !c.is_ascii_alphanumeric())
        .filter(|s| !s.is_empty())
        .collect();
    let raw = if segments.len() > 1 {
        let mut s = String::new();
        s.push(segments[0].chars().next().unwrap_or('S'));
        s.push(segments[1].chars().next().unwrap_or('A'));
        s
    } else {
        let first = segments.first().copied().unwrap_or("SA");
        first.chars().take(2).collect()
    };
    raw.to_uppercase()
}

const CDP_CURSOR_DOM_ID: &str = "__superagent_virtual_cursor__";
const CDP_CURSOR_COLOR: &str = "#1d4ed8";
const CDP_CURSOR_COLORS: [&str; 7] = [
    "#1d4ed8", "#7c3aed", "#047857", "#b45309", "#be185d", "#0f766e", "#b91c1c",
];

fn cdp_encode_uri_component(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.as_bytes() {
        match b {
            b'A'..=b'Z'
            | b'a'..=b'z'
            | b'0'..=b'9'
            | b'-'
            | b'_'
            | b'.'
            | b'!'
            | b'~'
            | b'*'
            | b'\''
            | b'('
            | b')' => out.push(*b as char),
            _ => {
                out.push('%');
                out.push_str(&format!("{b:02X}"));
            }
        }
    }
    out
}

fn cdp_cursor_dom_id(cursor_id: &str) -> String {
    let id = if cursor_id.is_empty() { "legacy" } else { cursor_id };
    if id == "legacy" {
        CDP_CURSOR_DOM_ID.to_string()
    } else {
        format!("{CDP_CURSOR_DOM_ID}{}", cdp_encode_uri_component(id))
    }
}

fn cdp_cursor_color(cursor_id: &str) -> &'static str {
    let id = if cursor_id.is_empty() { "legacy" } else { cursor_id };
    if id == "legacy" {
        return CDP_CURSOR_COLORS[0];
    }
    let mut hash: u32 = 2_166_136_261;
    let mut buf = [0u16; 2];
    for ch in id.chars() {
        let code = ch.encode_utf16(&mut buf)[0] as u32;
        hash ^= code;
        hash = hash.wrapping_mul(16_777_619);
    }
    CDP_CURSOR_COLORS[(hash as usize) % CDP_CURSOR_COLORS.len()]
}

fn cdp_cursor_overlay_js(name: &str, cursor_id: &str) -> String {
    let dom_id_json = serde_json::to_string(&cdp_cursor_dom_id(cursor_id)).unwrap();
    let color = cdp_cursor_color(cursor_id);
    let label_json = serde_json::to_string(&cdp_cursor_display_name(name)).unwrap();
    let initials_json = serde_json::to_string(&cdp_cursor_initials(name)).unwrap();
    format!(
        r##"(() => {{
    let el = document.getElementById({dom_id_json});
    if (!el) {{
      el = document.createElement('div');
      el.id = {dom_id_json};
      el.setAttribute('data-superagent-cursor', 'true');
      el.setAttribute('aria-hidden', 'true');
      el.style.cssText = 'position:fixed;top:0;left:0;width:22px;height:22px;z-index:2147483647;pointer-events: none;transform:translate3d(-50px,-50px,0);opacity:0;transition:opacity .18s ease;will-change:transform;';
      el.innerHTML = '<span data-superagent-cursor-glyph style="display:block;width:22px;height:22px;pointer-events:none"><svg width="22" height="22" viewBox="0 0 24 24" fill="none" style="filter:drop-shadow(0 2px 3px rgba(0,0,0,.4))"><path d="M4 3L18 12L11.5 13.5L9 20L4 3Z" fill="{color}" stroke="#fff" stroke-width="1.8" stroke-linejoin="round"/></svg></span><div data-superagent-cursor-ripple style="position:absolute;top:0;left:0;width:24px;height:24px;border:2px solid {color};border-radius:50%;opacity:0;transform:scale(.4);pointer-events:none;"></div><span data-superagent-cursor-name style="position:absolute;top:19px;left:14px;max-width:180px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;background:{color};color:#fff;padding:4px 8px;border:1px solid rgba(255,255,255,.75);border-radius:7px;font:600 12px/1.2 system-ui,-apple-system,Segoe UI,sans-serif;box-shadow:0 2px 8px rgba(0,0,0,.25);pointer-events:none;"></span>';
      (document.body || document.documentElement).appendChild(el);
    }}
    const label = el.querySelector('[data-superagent-cursor-name]');
    if (label) label.textContent = {label_json};
    let avatar = el.querySelector('[data-superagent-cursor-avatar]');
    if (!avatar) {{
      avatar = document.createElement('span');
      avatar.setAttribute('data-superagent-cursor-avatar', 'true');
      avatar.style.cssText = 'position:absolute;top:-16px;left:14px;min-width:20px;height:20px;padding:0 3px;box-sizing:border-box;border-radius:50%;background:{color};border:1px solid #fff;color:#fff;text-align:center;font:600 9px/19px system-ui,sans-serif;pointer-events:none;';
      el.appendChild(avatar);
    }}
    avatar.textContent = {initials_json};
    if (!el.hasAttribute('data-superagent-cursor-state')) {{
      el.setAttribute('data-superagent-cursor-state', 'hidden');
    }}
    return true;
  }})()"##
    )
}

fn cdp_cursor_update_js(x: f64, y: f64, ripple: bool, reveal: bool, cursor_id: &str) -> String {
    let dom_id_json = serde_json::to_string(&cdp_cursor_dom_id(cursor_id)).unwrap();
    let color = cdp_cursor_color(cursor_id);
    let xs = cdp_num_fmt(x);
    let ys = cdp_num_fmt(y);
    let reveal_block = if reveal {
        r##"        el.style.opacity = '1';
        el.setAttribute('data-superagent-cursor-state', 'active');
        if (el.__superagentCursorHideTimer !== undefined) {
          clearTimeout(el.__superagentCursorHideTimer);
        }
        el.__superagentCursorHideTimer = setTimeout(() => {
          if (el.isConnected) {
            el.style.opacity = '0';
            el.setAttribute('data-superagent-cursor-state', 'hidden');
          }
          el.__superagentCursorHideTimer = undefined;
        }, 4000);
"##
    } else {
        ""
    };
    let ripple_block = if ripple {
        r##"        const rip = el.querySelector('[data-superagent-cursor-ripple]');
        if (rip) {
          rip.style.transition = 'none';
          rip.style.transform = 'scale(0.4)';
          rip.style.opacity = '0.9';
          rip.offsetHeight;
          rip.style.transition = 'transform .35s cubic-bezier(0,0,0.2,1), opacity .35s ease-out';
          rip.style.transform = 'scale(2.2)';
          rip.style.opacity = '0';
        }
"##
    } else {
        ""
    };
    format!(
        r##"(() => {{
    const el = document.getElementById({dom_id_json});
    if (el) {{
      el.style.transform = 'translate3d({xs}px, {ys}px, 0)';
      try {{
        let hit = document.elementFromPoint({xs}, {ys});
        for (let depth = 0; hit && hit.shadowRoot && depth < 4; depth++) {{
          const inner = hit.shadowRoot.elementFromPoint({xs}, {ys});
          if (!inner || inner === hit) break;
          hit = inner;
        }}
        const cssCursor = hit ? getComputedStyle(hit).cursor : 'default';
        const semanticText = hit && (hit.matches('input:not([type=button]):not([type=submit]):not([type=checkbox]):not([type=radio]),textarea,[contenteditable="true"]'));
        const kind = cssCursor === 'pointer' || cssCursor === 'grab' || cssCursor === 'grabbing' ? 'pointer'
          : cssCursor === 'text' || semanticText ? 'text'
          : cssCursor === 'crosshair' ? 'crosshair' : 'arrow';
        if (el.getAttribute('data-superagent-cursor-kind') !== kind) {{
          const glyph = el.querySelector('[data-superagent-cursor-glyph]');
          if (glyph) {{
            const shape = kind === 'pointer'
              ? '<path d="M9 21l-3-6a2 2 0 0 1 3-2l1 1V5a2 2 0 0 1 4 0v6a2 2 0 0 1 3 0 2 2 0 0 1 3 2v4c0 2-2 4-4 4H9Z" fill="white" stroke="black" stroke-width="1.4"/>'
              : kind === 'text'
              ? '<path d="M9 3h6M12 3v18M9 21h6M9 8L7 10M15 8l2 2M9 16l-2-2M15 16l2-2" fill="none" stroke="white" stroke-width="2.8" stroke-linecap="round"/><path d="M9 3h6M12 3v18M9 21h6" stroke="black" stroke-width="1.3"/>'
              : kind === 'crosshair'
              ? '<circle cx="12" cy="12" r="5" fill="none" stroke="white" stroke-width="2.4"/><path d="M12 1v7m0 8v7M1 12h7m8 0h7" stroke="white" stroke-width="2.4"/>'
              : '<path d="M4 3L18 12L11.5 13.5L9 20L4 3Z" fill="{color}" stroke="#fff" stroke-width="1.8" stroke-linejoin="round"/>';
            glyph.innerHTML = '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" style="filter:drop-shadow(0 2px 3px rgba(0,0,0,.4))">' + shape + '</svg>';
          }}
          el.setAttribute('data-superagent-cursor-kind', kind);
        }}
      }} catch {{ /* Cosmetic glyph lookup must never block native mouse input. */ }}
{reveal_block}{ripple_block}    }}
    return true;
  }})()"##
    )
}

fn cdp_cursor_remove_js(cursor_id: &str) -> String {
    let dom_id_json = serde_json::to_string(&cdp_cursor_dom_id(cursor_id)).unwrap();
    format!(
        r##"(() => {{
    const el = document.getElementById({dom_id_json});
    if (el) {{
      if (el.__superagentCursorHideTimer !== undefined) {{
        clearTimeout(el.__superagentCursorHideTimer);
      }}
      el.remove();
    }}
    return true;
  }})()"##
    )
}

fn cdp_cursor_persist(
    client: &mut CdpClient,
    tid: &str,
    pos: (f64, f64),
    name: &str,
    cursor_id: &str,
) -> bool {
    let key = cdp_cursor_key(tid, cursor_id);
    let previous: Option<String> = {
        let guard = state().lock().unwrap();
        guard
            .cursor_scripts
            .iter()
            .find(|(t, _)| t == &key)
            .map(|(_, id)| id.clone())
    };
    if let Some(prev) = previous {
        match client.call(
            "Page.removeScriptToEvaluateOnNewDocument",
            serde_json::json!({"identifier": prev}),
        ) {
            Ok(_) => {
                let mut guard = state().lock().unwrap();
                guard.cursor_scripts.retain(|(t, _)| t != &key);
            }
            Err(_) => return false,
        }
    }
    let source = format!(
        "(() => {{\n    if (window !== window.top) return;\n    const mount = () => {{\n      if (!document.body && !document.documentElement) return;\n      {};\n      {};\n    }};\n    if (document.documentElement) mount();\n    else document.addEventListener('DOMContentLoaded', mount, {{ once: true }});\n  }})()",
        cdp_cursor_overlay_js(name, cursor_id),
        cdp_cursor_update_js(pos.0, pos.1, false, false, cursor_id)
    );
    match client.call(
        "Page.addScriptToEvaluateOnNewDocument",
        serde_json::json!({"source": source}),
    ) {
        Ok(res) => match res.get("identifier").and_then(|v| v.as_str()) {
            Some(identifier) if !identifier.is_empty() => {
                let mut guard = state().lock().unwrap();
                guard.cursor_scripts.push((key, identifier.to_string()));
                true
            }
            _ => false,
        },
        Err(_) => false,
    }
}

fn cdp_cursor_remove_persistent(client: &mut CdpClient, tid: &str, cursor_id: &str) {
    let key = cdp_cursor_key(tid, cursor_id);
    let identifier: Option<String> = {
        let guard = state().lock().unwrap();
        guard
            .cursor_scripts
            .iter()
            .find(|(t, _)| t == &key)
            .map(|(_, id)| id.clone())
    };
    if let Some(id) = identifier {
        let _ = client.call(
            "Page.removeScriptToEvaluateOnNewDocument",
            serde_json::json!({"identifier": id}),
        );
        let mut guard = state().lock().unwrap();
        guard.cursor_scripts.retain(|(t, _)| t != &key);
    }
    let _ = client.call(
        "Runtime.evaluate",
        serde_json::json!({"expression": cdp_cursor_remove_js(cursor_id)}),
    );
}

fn cdp_dispatch_mouse_move(
    client: &mut CdpClient,
    tid: &str,
    from: (f64, f64),
    to: (f64, f64),
    steps_opt: Option<i64>,
    step_delay_ms: i64,
    visual: bool,
    name: &str,
    cursor_id: &str,
) -> Result<usize, String> {
    if visual {
        let _ = client.call(
            "Runtime.evaluate",
            serde_json::json!({"expression": cdp_cursor_overlay_js(name, cursor_id)}),
        );
    }
    let trajectory = cdp_generate_bezier(from, to, steps_opt);
    let total = trajectory.len();
    for (i, pt) in trajectory.iter().enumerate() {
        client.call(
            "Input.dispatchMouseEvent",
            serde_json::json!({"type": "mouseMoved", "x": cdp_num_value(pt.0), "y": cdp_num_value(pt.1), "buttons": 0}),
        )?;
        if visual {
            let _ = client.call(
                "Runtime.evaluate",
                serde_json::json!({"expression": cdp_cursor_update_js(pt.0, pt.1, false, true, cursor_id)}),
            );
        }
        if step_delay_ms > 0 && i + 1 < total {
            std::thread::sleep(std::time::Duration::from_millis(step_delay_ms as u64));
        }
    }
    cdp_cursor_set_for(tid, cursor_id, to);
    if visual {
        cdp_cursor_persist(client, tid, to, name, cursor_id);
    }
    Ok(total)
}

fn cdp_resolve_element_center(
    client: &mut CdpClient,
    selector: &str,
) -> Option<(f64, f64)> {
    let sel_json = serde_json::to_string(selector).unwrap_or_else(|_| "\"\"".to_string());
    let expr = format!(
        "(() => {{\n    const el = document.querySelector({sel_json});\n    if (!el) return null;\n    try {{ el.scrollIntoView({{ block: 'center', inline: 'center' }}); }} catch (e) {{}}\n    const r = el.getBoundingClientRect();\n    if (!r || (r.width === 0 && r.height === 0)) return null;\n    return {{\n      x: Math.round(r.left + r.width / 2),\n      y: Math.round(r.top + r.height / 2)\n    }};\n  }})()"
    );
    let res = client
        .call(
            "Runtime.evaluate",
            serde_json::json!({"expression": expr, "returnByValue": true}),
        )
        .ok()?;
    let value = res.pointer("/result/value")?;
    let x = value.get("x").and_then(|v| v.as_f64())?;
    let y = value.get("y").and_then(|v| v.as_f64())?;
    Some((x, y))
}

fn cdp_resolve_drag_location(
    field: &dyn Fn(&str) -> Value,
    client: &mut CdpClient,
    tid: &str,
    port: u16,
    role: &str,
    reference: Option<(f64, f64)>,
) -> Result<((f64, f64), String, Option<String>), String> {
    let num_field = |key: &str| -> Option<f64> {
        field(key).as_f64().filter(|f| f.is_finite())
    };
    let (x_keys, y_keys): (&[&str], &[&str]) = if role == "source" {
        (
            &["sourceX", "fromX", "startX"],
            &["sourceY", "fromY", "startY"],
        )
    } else {
        (&["targetX", "toX", "endX"], &["targetY", "toY", "endY"])
    };
    let mut x: Option<f64> = x_keys.iter().find_map(|k| num_field(k));
    let mut y: Option<f64> = y_keys.iter().find_map(|k| num_field(k));
    let obj_key = if role == "source" { "source" } else { "target" };
    let obj = field(obj_key);
    if obj.is_object() {
        if let Some(v) = obj.get("x").and_then(|v| v.as_f64()) {
            x = Some(v);
        }
        if let Some(v) = obj.get("y").and_then(|v| v.as_f64()) {
            y = Some(v);
        }
    }
    if let (Some(xv), Some(yv)) = (x, y) {
        return Ok((
            (xv, yv),
            format!("coordinates ({}, {})", cdp_num_fmt(xv), cdp_num_fmt(yv)),
            None,
        ));
    }
    if role == "target" {
        let dx = ["dx", "deltaX", "delta_x"].iter().find_map(|k| num_field(k));
        let dy = ["dy", "deltaY", "delta_y"].iter().find_map(|k| num_field(k));
        if dx.is_some() || dy.is_some() {
            let base = reference.unwrap_or((0.0, 0.0));
            let dxv = dx.unwrap_or(0.0);
            let dyv = dy.unwrap_or(0.0);
            let sign_x = if dxv >= 0.0 { "+" } else { "" };
            let sign_y = if dyv >= 0.0 { "+" } else { "" };
            let tp = (base.0 + dxv, base.1 + dyv);
            return Ok((
                tp,
                format!(
                    "offset ({}{}, {}{}) to ({}, {})",
                    sign_x,
                    cdp_num_fmt(dxv),
                    sign_y,
                    cdp_num_fmt(dyv),
                    cdp_num_fmt(tp.0),
                    cdp_num_fmt(tp.1)
                ),
                None,
            ));
        }
    }
    let idx_keys: &[&str] = if role == "source" {
        &["sourceIndex", "source_index", "fromIndex"]
    } else {
        &["targetIndex", "target_index", "toIndex"]
    };
    let mut raw_idx: Option<i64> = idx_keys.iter().find_map(|k| {
        field(k)
            .as_f64()
            .filter(|f| f.is_finite() && f.fract() == 0.0)
            .map(|f| f as i64)
    });
    if raw_idx.is_none() {
        if let Some(n) = obj.as_f64().filter(|f| f.is_finite() && f.fract() == 0.0) {
            raw_idx = Some(n as i64);
        }
    }
    if let Some(idx) = raw_idx {
        let agent_owned = field("agentId")
            .as_str()
            .filter(|s| !s.is_empty())
            .map(|s| s.to_string());
        let Some(entries) = cdp_snapshot_get_scoped(port, tid, agent_owned.as_deref()) else {
            return Err(format!(
                "control_chrome_cdp failed: no snapshot for tab '{tid}'. Run 'snapshot' first before referencing index {idx}."
            ));
        };
        if idx < 0 || idx as usize >= entries.len() {
            return Err(format!(
                "control_chrome_cdp failed: index {idx} out of range — snapshot has {} elements (0..{}).",
                entries.len(),
                entries.len().saturating_sub(1)
            ));
        }
        let entry = &entries[idx as usize];
        let selector = entry
            .get("selector")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let Some(center) = cdp_resolve_element_center(client, &selector) else {
            return Err(format!(
                "control_chrome_cdp failed: element at index {idx} ({selector}) could not be resolved in the DOM."
            ));
        };
        let tag = entry.get("tag").and_then(|v| v.as_str()).unwrap_or("element");
        let label_raw = entry
            .get("text")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .or_else(|| entry.get("ariaLabel").and_then(|v| v.as_str()))
            .or_else(|| entry.get("name").and_then(|v| v.as_str()))
            .unwrap_or(&selector);
        let label: String = label_raw.split_whitespace().collect::<Vec<_>>().join(" ");
        let label40: String = take_utf16(&label, 40);
        return Ok((
            center,
            format!("index {idx} (<{tag}> \"{label40}\")"),
            Some(selector),
        ));
    }
    let sel_keys: &[&str] = if role == "source" {
        &["sourceSelector", "source_selector", "fromSelector"]
    } else {
        &["targetSelector", "target_selector", "toSelector"]
    };
    let mut raw_sel: Option<String> =
        sel_keys.iter().find_map(|k| match field(k) {
            Value::String(s) if !s.trim().is_empty() => Some(s),
            _ => None,
        });
    if raw_sel.is_none() {
        if let Value::String(s) = &obj {
            if !s.trim().is_empty() {
                raw_sel = Some(s.clone());
            }
        }
    }
    if let Some(sel_raw) = raw_sel {
        let sel = sel_raw.trim().to_string();
        let Some(center) = cdp_resolve_element_center(client, &sel) else {
            return Err(format!(
                "control_chrome_cdp failed: could not locate element with selector '{sel}'."
            ));
        };
        return Ok((center, format!("selector '{sel}'"), Some(sel)));
    }
    if role == "source" {
        let agent_val = field("agentId");
        let agent_owned = agent_val
            .as_str()
            .filter(|s| !s.is_empty())
            .unwrap_or("legacy");
        return Ok(cdp_drag_source_fallback_for(tid, agent_owned));
    }
    Err(
        "control_chrome_cdp failed: drag_and_drop requires a target (targetSelector, targetIndex, target {x,y}, or dx/dy offsets)."
            .to_string(),
    )
}

#[allow(dead_code)]
fn cdp_drag_source_fallback(tid: &str) -> ((f64, f64), String, Option<String>) {
    cdp_drag_source_fallback_for(tid, "legacy")
}

fn cdp_drag_source_fallback_for(
    tid: &str,
    cursor_id: &str,
) -> ((f64, f64), String, Option<String>) {
    let (x, y) = cdp_cursor_get_for(tid, cursor_id);
    (
        (x, y),
        format!(
            "current cursor position ({}, {})",
            cdp_num_fmt(x),
            cdp_num_fmt(y)
        ),
        None,
    )
}

fn cdp_build_html5_drag_js(source_selector: &str, target_selector: &str) -> String {
    let src_json = serde_json::to_string(source_selector).unwrap_or_else(|_| "\"\"".to_string());
    let tgt_json = serde_json::to_string(target_selector).unwrap_or_else(|_| "\"\"".to_string());
    format!(
        r##"(() => {{
    function findEl(sel) {{
      try {{ const el = document.querySelector(sel); if (el) return el; }} catch (e) {{}}
      function walk(root) {{
        const all = root.querySelectorAll('*');
        for (let i = 0; i < all.length; i++) {{
          if (all[i].shadowRoot) {{
            try {{
              const found = all[i].shadowRoot.querySelector(sel) || walk(all[i].shadowRoot);
              if (found) return found;
            }} catch (e) {{}}
          }}
        }}
        return null;
      }}
      return walk(document);
    }}
    const src = findEl({src_json});
    const dst = findEl({tgt_json});
    if (!src) return {{ ok: false, error: "source element not found: " + {src_json} }};
    if (!dst) return {{ ok: false, error: "target element not found: " + {tgt_json} }};
    try {{ src.scrollIntoView({{ block: 'center', inline: 'center' }}); }} catch (e) {{}}
    try {{ dst.scrollIntoView({{ block: 'center', inline: 'center' }}); }} catch (e) {{}}
    let dt;
    try {{
      dt = new DataTransfer();
    }} catch (e) {{
      dt = {{ data: {{}}, setData: function(k, v) {{ this.data[k] = v; }}, getData: function(k) {{ return this.data[k]; }} }};
    }}
    src.dispatchEvent(new DragEvent('dragstart', {{ dataTransfer: dt, bubbles: true, cancelable: true }}));
    dst.dispatchEvent(new DragEvent('dragenter', {{ dataTransfer: dt, bubbles: true, cancelable: true }}));
    dst.dispatchEvent(new DragEvent('dragover', {{ dataTransfer: dt, bubbles: true, cancelable: true }}));
    dst.dispatchEvent(new DragEvent('drop', {{ dataTransfer: dt, bubbles: true, cancelable: true }}));
    src.dispatchEvent(new DragEvent('dragend', {{ dataTransfer: dt, bubbles: true, cancelable: true }}));
    return {{ ok: true, sourceTag: src.tagName.toLowerCase(), targetTag: dst.tagName.toLowerCase() }};
  }})()"##
    )
}

fn cdp_dispatch_drag(
    client: &mut CdpClient,
    tid: &str,
    start: (f64, f64),
    target: (f64, f64),
    mode: &str,
    steps_opt: Option<i64>,
    step_delay_ms: i64,
    hold_ms: i64,
    drop_dwell_ms: i64,
    source_selector: Option<&str>,
    target_selector: Option<&str>,
    visual: bool,
    name: &str,
    cursor_id: &str,
) -> Result<usize, String> {
    let mut total_steps: usize = 0;
    if mode == "mouse" || mode == "both" {
        let cursor_from = cdp_cursor_get_for(tid, cursor_id);
        let pre = cdp_dispatch_mouse_move(
            client,
            tid,
            cursor_from,
            start,
            Some(8),
            8,
            visual,
            name,
            cursor_id,
        )?;
        total_steps += pre;
        std::thread::sleep(std::time::Duration::from_millis(50));
        client.call(
            "Input.dispatchMouseEvent",
            serde_json::json!({"type": "mousePressed", "x": cdp_num_value(start.0), "y": cdp_num_value(start.1), "button": "left", "buttons": 1, "clickCount": 1}),
        )?;
        if visual {
            let _ = client.call(
                "Runtime.evaluate",
                serde_json::json!({"expression": cdp_cursor_update_js(start.0, start.1, true, true, cursor_id)}),
            );
        }
        if hold_ms > 0 {
            std::thread::sleep(std::time::Duration::from_millis(hold_ms as u64));
        }
        let dx = target.0 - start.0;
        let dy = target.1 - start.1;
        let dist = (dx * dx + dy * dy).sqrt();
        if dist > 8.0 {
            let tx = ((start.0 + (dx / dist) * 5.0) * 10.0).round() / 10.0;
            let ty = ((start.1 + (dy / dist) * 5.0) * 10.0).round() / 10.0;
            client.call(
                "Input.dispatchMouseEvent",
                serde_json::json!({"type": "mouseMoved", "x": cdp_num_value(tx), "y": cdp_num_value(ty), "button": "left", "buttons": 1}),
            )?;
        }
        let trajectory = cdp_generate_bezier(start, target, steps_opt);
        let tlen = trajectory.len();
        for (i, pt) in trajectory.iter().enumerate() {
            client.call(
                "Input.dispatchMouseEvent",
                serde_json::json!({"type": "mouseMoved", "x": cdp_num_value(pt.0), "y": cdp_num_value(pt.1), "button": "left", "buttons": 1}),
            )?;
            if visual {
                let _ = client.call(
                    "Runtime.evaluate",
                    serde_json::json!({"expression": cdp_cursor_update_js(pt.0, pt.1, false, true, cursor_id)}),
                );
            }
            if step_delay_ms > 0 && i + 1 < tlen {
                std::thread::sleep(std::time::Duration::from_millis(step_delay_ms as u64));
            }
        }
        total_steps += tlen;
        if drop_dwell_ms > 0 {
            std::thread::sleep(std::time::Duration::from_millis(drop_dwell_ms as u64));
        }
        client.call(
            "Input.dispatchMouseEvent",
            serde_json::json!({"type": "mouseReleased", "x": cdp_num_value(target.0), "y": cdp_num_value(target.1), "button": "left", "buttons": 0, "clickCount": 1}),
        )?;
        cdp_cursor_set_for(tid, cursor_id, target);
        if visual {
            cdp_cursor_persist(client, tid, target, name, cursor_id);
        }
    }
    if mode == "html5" || mode == "both" {
        if let (Some(ss), Some(ts)) = (source_selector, target_selector) {
            let _ = client.call(
                "Runtime.evaluate",
                serde_json::json!({"expression": cdp_build_html5_drag_js(ss, ts), "returnByValue": true}),
            );
        }
        for drag_type in ["dragEnter", "dragOver", "drop"] {
            let _ = client.call(
                "Input.dispatchDragEvent",
                serde_json::json!({"type": drag_type, "x": cdp_num_value(target.0), "y": cdp_num_value(target.1), "data": {"dragOperationsMask": 1, "items": []}}),
            );
        }
    }
    Ok(total_steps)
}

fn cdp_execute_cursor_command(
    client: &mut CdpClient,
    tid: &str,
    command: &str,
    field: &dyn Fn(&str) -> Value,
    name: &str,
    cursor_id: &str,
) -> Result<String, String> {
    let field_str = |key: &str| -> String {
        match field(key) {
            Value::String(s) => s,
            _ => String::new(),
        }
    };
    let num_ts = |key: &str| -> f64 {
        match field(key) {
            Value::Number(n) => n.as_f64().unwrap_or(f64::NAN),
            Value::String(s) => s.trim().parse::<f64>().unwrap_or(f64::NAN),
            _ => f64::NAN,
        }
    };
    match command {
        "get_cursor" => {
            let pos = cdp_cursor_get_for(tid, cursor_id);
            Ok(format!(
                "control_chrome_cdp: Current cursor position: ({}, {}) for tab '{}'.",
                cdp_num_fmt(pos.0),
                cdp_num_fmt(pos.1),
                tid
            ))
        }
        "show_cursor" => {
            client.call(
                "Runtime.evaluate",
                serde_json::json!({"expression": cdp_cursor_overlay_js(name, cursor_id)}),
            )?;
            let position = cdp_cursor_get_for(tid, cursor_id);
            client.call(
                "Input.dispatchMouseEvent",
                serde_json::json!({"type": "mouseMoved", "x": cdp_num_value(position.0), "y": cdp_num_value(position.1), "buttons": 0}),
            )?;
            let _ = client.call(
                "Runtime.evaluate",
                serde_json::json!({"expression": cdp_cursor_update_js(position.0, position.1, false, true, cursor_id)}),
            );
            let persistent = cdp_cursor_persist(client, tid, position, name, cursor_id);
            Ok(if persistent {
                "control_chrome_cdp: visual cursor overlay enabled on page (persistent across navigation).".to_string()
            } else {
                "control_chrome_cdp: visual cursor overlay enabled on page (navigation persistence unavailable).".to_string()
            })
        }
        "hide_cursor" => {
            cdp_cursor_remove_persistent(client, tid, cursor_id);
            Ok(
                "control_chrome_cdp: visual cursor overlay removed from page and navigation registration removed."
                    .to_string(),
            )
        }
        "scroll_cursor" => {
            let delta_x = num_ts("deltaX");
            let delta_y = num_ts("deltaY");
            if !delta_x.is_finite()
                || !delta_y.is_finite()
                || (delta_x == 0.0 && delta_y == 0.0)
                || delta_x.abs() > 10000.0
                || delta_y.abs() > 10000.0
            {
                return Ok(
                    "control_chrome_cdp failed: scroll_cursor requires bounded nonzero deltaX/deltaY."
                        .to_string(),
                );
            }
            let current = cdp_cursor_get_for(tid, cursor_id);
            let x_raw = field("x");
            let y_raw = field("y");
            let x = if matches!(x_raw, Value::Number(_)) {
                x_raw.as_f64().unwrap_or(f64::NAN)
            } else {
                current.0
            };
            let y = if matches!(y_raw, Value::Number(_)) {
                y_raw.as_f64().unwrap_or(f64::NAN)
            } else {
                current.1
            };
            if !x.is_finite() || !y.is_finite() {
                return Ok(
                    "control_chrome_cdp failed: scroll_cursor coordinates must be finite."
                        .to_string(),
                );
            }
            let visual = field("visualCursor") != Value::Bool(false)
                && field("visual") != Value::Bool(false);
            if visual {
                client.call(
                    "Runtime.evaluate",
                    serde_json::json!({"expression": cdp_cursor_overlay_js(name, cursor_id)}),
                )?;
                let _ = client.call(
                    "Runtime.evaluate",
                    serde_json::json!({"expression": cdp_cursor_update_js(x, y, false, true, cursor_id)}),
                );
            }
            client.call(
                "Input.dispatchMouseEvent",
                serde_json::json!({"type": "mouseMoved", "x": cdp_num_value(x), "y": cdp_num_value(y), "buttons": 0}),
            )?;
            client.call(
                "Input.dispatchMouseEvent",
                serde_json::json!({"type": "mouseWheel", "x": cdp_num_value(x), "y": cdp_num_value(y), "deltaX": cdp_num_value(delta_x), "deltaY": cdp_num_value(delta_y)}),
            )?;
            cdp_cursor_set_for(tid, cursor_id, (x, y));
            if visual {
                cdp_cursor_persist(client, tid, (x, y), name, cursor_id);
            }
            Ok(format!(
                "control_chrome_cdp: real CDP wheel dispatched at ({}, {}) delta ({}, {}).",
                cdp_num_fmt(x),
                cdp_num_fmt(y),
                cdp_num_fmt(delta_x),
                cdp_num_fmt(delta_y)
            ))
        }
        "move_cursor" | "hover_cursor" | "click_cursor" => {
            let x_num = field("x").as_f64().filter(|f| f.is_finite());
            let y_num = field("y").as_f64().filter(|f| f.is_finite());
            let selector_raw = field_str("selector");
            let mut target_pt: Option<(f64, f64)> = None;
            if let (Some(xv), Some(yv)) = (x_num, y_num) {
                target_pt = Some((xv, yv));
            } else if !selector_raw.is_empty() {
                match cdp_resolve_element_center(client, &selector_raw) {
                    Some(p) => target_pt = Some(p),
                    None => {
                        return Ok(format!(
                            "control_chrome_cdp failed: could not locate element with selector '{selector_raw}'."
                        ));
                    }
                }
            }
            let Some(target_pt) = target_pt else {
                return Ok(
                    "control_chrome_cdp failed: cursor interaction requires either { x, y } coordinates or { selector }."
                        .to_string(),
                );
            };
            if !target_pt.0.is_finite() || !target_pt.1.is_finite() {
                return Ok(
                    "control_chrome_cdp failed: cursor coordinates must be finite numbers."
                        .to_string(),
                );
            }
            let steps_opt = field("steps")
                .as_f64()
                .filter(|f| f.is_finite())
                .map(|f| f.trunc() as i64);
            let step_delay = field("step_delay_ms")
                .as_f64()
                .filter(|f| f.is_finite())
                .map(|f| f.trunc() as i64)
                .unwrap_or(8);
            let visual = field("visualCursor") != Value::Bool(false)
                && field("visual") != Value::Bool(false);
            let dwell_ms: f64 = match field("dwell_ms") {
                Value::Null => 450.0,
                other => other
                    .as_f64()
                    .unwrap_or_else(|| match &other {
                        Value::String(s) => s.trim().parse::<f64>().unwrap_or(f64::NAN),
                        _ => f64::NAN,
                    }),
            };
            if !dwell_ms.is_finite() || dwell_ms < 0.0 || dwell_ms > 5000.0 {
                return Ok(
                    "control_chrome_cdp failed: dwell_ms must be 0–5000 milliseconds."
                        .to_string(),
                );
            }
            let ensure_hit = |client: &mut CdpClient, selector: &str, pt: (f64, f64)| -> Result<(), String> {
                if selector.is_empty() {
                    return Ok(());
                }
                let sel_json = serde_json::to_string(selector).unwrap_or_else(|_| "\"\"".to_string());
                let expr = format!(
                    "(() => {{\n            const selected = document.querySelector({sel_json});\n            const hit = document.elementFromPoint({}, {});\n            return !!selected && !!hit &&\n              (selected === hit || selected.contains(hit) || !!hit.closest?.({sel_json}));\n          }})()",
                    cdp_num_fmt(pt.0),
                    cdp_num_fmt(pt.1)
                );
                let report = client.call(
                    "Runtime.evaluate",
                    serde_json::json!({"expression": expr, "returnByValue": true}),
                )?;
                if report.pointer("/result/value").and_then(|v| v.as_bool()) != Some(true) {
                    return Err(
                        "Native cursor target is covered or moved; action aborted.".to_string()
                    );
                }
                Ok(())
            };
            if command == "click_cursor" {
                let press_ms: f64 = match field("press_ms") {
                    Value::Null => 65.0,
                    other => other
                        .as_f64()
                        .unwrap_or_else(|| match &other {
                            Value::String(s) => s.trim().parse::<f64>().unwrap_or(f64::NAN),
                            _ => f64::NAN,
                        }),
                };
                if !press_ms.is_finite() || press_ms < 0.0 || press_ms > 1000.0 {
                    return Ok(
                        "control_chrome_cdp failed: press_ms must be 0–1000 milliseconds."
                            .to_string(),
                    );
                }
                let from = cdp_cursor_get_for(tid, cursor_id);
                let move_result = (|| -> Result<usize, String> {
                    let steps_dispatched = cdp_dispatch_mouse_move(
                        client,
                        tid,
                        from,
                        target_pt,
                        steps_opt,
                        step_delay,
                        visual,
                        name,
                        cursor_id,
                    )?;
                    if dwell_ms > 0.0 {
                        std::thread::sleep(std::time::Duration::from_millis(dwell_ms as u64));
                    }
                    if visual {
                        let _ = client.call(
                            "Runtime.evaluate",
                            serde_json::json!({"expression": cdp_cursor_update_js(target_pt.0, target_pt.1, true, true, cursor_id)}),
                        );
                    }
                    ensure_hit(client, &selector_raw, target_pt)?;
                    client.call(
                        "Input.dispatchMouseEvent",
                        serde_json::json!({"type": "mousePressed", "x": cdp_num_value(target_pt.0), "y": cdp_num_value(target_pt.1), "button": "left", "clickCount": 1}),
                    )?;
                    if press_ms > 0.0 {
                        std::thread::sleep(std::time::Duration::from_millis(press_ms as u64));
                    }
                    client.call(
                        "Input.dispatchMouseEvent",
                        serde_json::json!({"type": "mouseReleased", "x": cdp_num_value(target_pt.0), "y": cdp_num_value(target_pt.1), "button": "left", "clickCount": 1}),
                    )?;
                    Ok(steps_dispatched)
                })();
                return Ok(match move_result {
                    Ok(steps) => format!(
                        "control_chrome_cdp: native mouse click dispatched once at ({}, {}) in {} trajectory steps.",
                        cdp_num_fmt(target_pt.0),
                        cdp_num_fmt(target_pt.1),
                        steps
                    ),
                    Err(e) => format!("control_chrome_cdp failed: {e}"),
                });
            }
            let from = cdp_cursor_get_for(tid, cursor_id);
            let steps_dispatched = cdp_dispatch_mouse_move(
                client,
                tid,
                from,
                target_pt,
                steps_opt,
                step_delay,
                visual,
                name,
                cursor_id,
            )?;
            if command == "hover_cursor" {
                if dwell_ms > 0.0 {
                    std::thread::sleep(std::time::Duration::from_millis(dwell_ms as u64));
                }
                if let Err(e) = ensure_hit(client, &selector_raw, target_pt) {
                    return Ok(format!("control_chrome_cdp failed: {e}"));
                }
                return Ok(format!(
                    "control_chrome_cdp: native mouse hover dispatched at ({}, {}) with {}ms dwell, across {} steps.",
                    cdp_num_fmt(target_pt.0),
                    cdp_num_fmt(target_pt.1),
                    cdp_num_fmt(dwell_ms),
                    steps_dispatched
                ));
            }
            Ok(format!(
                "control_chrome_cdp: cursor moved naturally to ({}, {}) in {} trajectory steps.",
                cdp_num_fmt(target_pt.0),
                cdp_num_fmt(target_pt.1),
                steps_dispatched
            ))
        }
        _ => Ok(format!(
            "control_chrome_cdp: unknown cursor command '{command}'."
        )),
    }
}

const CDP_CAPTURE_DOM_STATE_JS: &str = r##"/*cdp-capture-dom-state*/(() => {
  const url = window.location.href;
  const pathname = window.location.pathname;
  const search = window.location.search;
  const title = document.title;

  function isVisible(el) {
    if (!el || el.nodeType !== 1) return false;
    const r = el.getBoundingClientRect();
    if (!r || r.width === 0 || r.height === 0) return false;
    try {
      const cs = getComputedStyle(el);
      if (cs.visibility === 'hidden' || cs.display === 'none') return false;
      if (el.getAttribute('aria-hidden') === 'true') return false;
    } catch (e) {}
    return true;
  }

  // 1. Modal / Dialog detection (Radix, Tailwind overlay, HTML5 dialog, ARIA dialog)
  let hasModal = false;
  let modalTitle = "";
  const modalCandidates = Array.from(document.querySelectorAll(
    '[role="dialog"], dialog[open], [class*="modal" i]:not(body), div.fixed.inset-0:not(#__next):not(#root), [data-state="open"][role="dialog"]'
  ));
  for (const el of modalCandidates) {
    if (isVisible(el)) {
      hasModal = true;
      const heading = el.querySelector('h1, h2, h3, h4, [role="heading"], [class*="title" i]');
      modalTitle = (heading ? heading.innerText : el.innerText || "").slice(0, 80).replace(/\s+/g, " ").trim();
      break;
    }
  }

  // 2. Drawer / Slide-over sheet detection
  let hasDrawer = false;
  const drawerCandidates = Array.from(document.querySelectorAll(
    '[role="region"][class*="drawer" i], [class*="slide-over" i], aside.fixed, div.fixed.right-0:not(.inset-0), div.fixed.left-0:not(.inset-0)'
  ));
  for (const el of drawerCandidates) {
    if (isVisible(el)) {
      const r = el.getBoundingClientRect();
      if (r.width > 120 && r.height > 150) {
        hasDrawer = true;
        break;
      }
    }
  }

  // 3. Form fields and Full-Page Form detection
  const allInputs = Array.from(document.querySelectorAll('input:not([type="hidden"]):not([type="search"]), select, textarea'));
  const visibleInputs = allInputs.filter(isVisible);
  const formInputsCount = visibleInputs.length;
  const formFields = visibleInputs.slice(0, 10).map(el => {
    const labelEl = el.id ? document.querySelector('label[for="' + CSS.escape(el.id) + '"]') : null;
    const labelText = labelEl ? labelEl.innerText : "";
    const name = el.getAttribute('name') || el.id || el.getAttribute('placeholder') || el.getAttribute('aria-label') || labelText || "";
    const tag = el.tagName.toLowerCase();
    const cleanName = name.slice(0, 40).replace(/\s+/g, " ").trim();
    return cleanName ? (tag + ':' + cleanName) : tag;
  });

  const formTag = document.querySelector('form, [data-form], #form');
  const hasForm = (formInputsCount >= 2 && !hasModal) || Boolean(formTag && isVisible(formTag));

  // 4. Table detection
  const tables = Array.from(document.querySelectorAll('table, [role="table"], [role="grid"], tbody'));
  let hasTable = false;
  let tableRowsCount = 0;
  for (const t of tables) {
    if (isVisible(t)) {
      const rows = t.querySelectorAll('tr, [role="row"]');
      if (rows.length > 0) {
        hasTable = true;
        tableRowsCount = rows.length;
        break;
      }
    }
  }

  // 5. Headings and alerts
  const headings = Array.from(document.querySelectorAll('h1, h2, [role="heading"]'))
    .map(h => (h.innerText || '').replace(/\s+/g, ' ').trim())
    .filter(t => t.length > 0 && t.length < 100)
    .slice(0, 5);

  const alerts = Array.from(document.querySelectorAll('[role="alert"], [role="status"], [role="alertdialog"], [aria-live="assertive"], [aria-live="polite"], [data-sonner-toast], [data-radix-toast-viewport] > *, .toast, .alert, .error, .notification, .banner, [class*="toast" i], [class*="snackbar" i]'))
    .map(a => (a.innerText || '').replace(/\s+/g, ' ').trim())
    .filter(t => t.length > 0 && t.length < 150)
    .slice(0, 5);

  // 6. View Mode classification
  let viewMode = 'general_view';
  if (hasModal) viewMode = 'modal_view';
  else if (hasDrawer) viewMode = 'drawer_view';
  else if (hasForm && (!hasTable || formInputsCount >= 3)) viewMode = 'form_view';
  else if (hasTable) viewMode = 'table_list_view';

  return {
    url,
    pathname,
    search,
    title,
    viewMode,
    hasModal,
    modalTitle: modalTitle || undefined,
    hasDrawer,
    hasForm,
    formInputsCount,
    formFields,
    hasTable,
    tableRowsCount,
    headings,
    alerts
  };
})()"##;

const CDP_INSPECT_FRAMES_JS: &str = r##"/*cdp-inspect-frames*/(() => {
  return Array.from(document.querySelectorAll("iframe")).map((frame, index) => {
    const out = {
      index,
      src: String(frame.src || ""),
      title: String(frame.title || ""),
      name: String(frame.name || ""),
      sameOrigin: false,
      bodyTextLength: 0,
      tables: 0,
      rows: 0,
      cells: 0,
    };
    try {
      const doc = frame.contentDocument;
      if (doc) {
        out.sameOrigin = true;
        out.bodyTextLength = String(doc.body && doc.body.innerText || "").length;
        out.tables = doc.querySelectorAll("table").length;
        out.rows = doc.querySelectorAll("tr").length;
        out.cells = doc.querySelectorAll("td,th").length;
      }
    } catch {}
    return out;
  });
})()"##;

fn cdp_capture_dom_state(client: &mut CdpClient, tid: &str, target_title: &str) -> Value {
    let default_state = serde_json::json!({
        "url": "", "pathname": "", "search": "", "title": target_title,
        "viewMode": "general_view", "hasModal": false, "hasDrawer": false,
        "hasForm": false, "formInputsCount": 0, "formFields": [],
        "hasTable": false, "tableRowsCount": 0, "headings": [], "alerts": []
    });
    let _ = tid;
    match client.call(
        "Runtime.evaluate",
        serde_json::json!({"expression": CDP_CAPTURE_DOM_STATE_JS, "returnByValue": true}),
    ) {
        Ok(res) => match res.pointer("/result/value").cloned() {
            Some(v @ Value::Object(_)) => v,
            _ => default_state,
        },
        Err(_) => default_state,
    }
}

fn cdp_dom_state_str(state: &Value, key: &str) -> String {
    state.get(key).and_then(|v| v.as_str()).unwrap_or("").to_string()
}

fn cdp_dom_state_bool(state: &Value, key: &str) -> bool {
    state.get(key).and_then(|v| v.as_bool()).unwrap_or(false)
}

fn cdp_dom_state_count(state: &Value, key: &str) -> i64 {
    state.get(key).and_then(|v| v.as_i64()).unwrap_or(0)
}

fn cdp_dom_state_list(state: &Value, key: &str) -> Vec<String> {
    state
        .get(key)
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str().map(|s| s.to_string()))
                .collect()
        })
        .unwrap_or_default()
}

fn cdp_format_transition_summary(
    diff_type: &str,
    description: &str,
    url_changed: bool,
    before_url: &str,
    after_url: &str,
    view_before: &str,
    view_after: &str,
    form_opened: bool,
    form_fields: &[String],
    alerts: &[String],
) -> String {
    let mut parts: Vec<String> = vec![format!(
        "Transition: [{}] {}",
        diff_type.to_uppercase(),
        description
    )];
    if url_changed {
        parts.push(format!("URL: {before_url} -> {after_url}"));
    }
    if view_before != view_after {
        parts.push(format!("View Mode: {view_before} -> {view_after}"));
    }
    if form_opened && !form_fields.is_empty() {
        parts.push(format!("Form Fields: {}", form_fields.join(", ")));
    }
    if !alerts.is_empty() {
        parts.push(format!("Alerts: {}", alerts.join(" | ")));
    }
    parts.join("\n")
}

fn cdp_highlight_rect_json(rect: &Value) -> String {
    let field = |key: &str| -> String {
        rect.get(key)
            .map(|value| value.to_string())
            .unwrap_or_else(|| "null".to_string())
    };
    format!(
        "{{\"x\":{},\"y\":{},\"width\":{},\"height\":{}}}",
        field("x"),
        field("y"),
        field("width"),
        field("height")
    )
}

fn cdp_build_highlight_js(selector: &str, ttl_ms: i64) -> String {
    let sel_json = serde_json::to_string(selector).unwrap_or_else(|_| "\"\"".to_string());
    let ttl = ttl_ms.clamp(250, 5000);
    let marker_id = "__superagent_target_highlight__legacy";
    let marker_json = serde_json::to_string(marker_id).unwrap();
    format!(
        r##"(() => {{
    let target;
    const selector = {sel_json};
    try {{
      const locate = (root, depth) => {{
        const direct = root.querySelector(selector);
        if (direct) return direct;
        if (depth >= 3) return null;
        let visited = 0;
        for (const element of root.querySelectorAll('*')) {{
          if (++visited > 3000) break;
          if (!element.shadowRoot) continue;
          const nested = locate(element.shadowRoot, depth + 1);
          if (nested) return nested;
        }}
        return null;
      }};
      target = locate(document, 0);
    }} catch {{ return {{ ok: false, code: 'INVALID_SELECTOR' }}; }}
    if (!target) return {{ ok: false, code: 'TARGET_NOT_FOUND' }};
    if (target.matches(':disabled') || target.getAttribute('aria-disabled') === 'true')
      return {{ ok: false, code: 'TARGET_DISABLED' }};
    const rect = target.getBoundingClientRect();
    const style = getComputedStyle(target);
    if (!rect || rect.width < 1 || rect.height < 1 || style.display === 'none' ||
        style.visibility === 'hidden' || style.visibility === 'collapse')
      return {{ ok: false, code: 'TARGET_NOT_VISIBLE' }};
    const left = Math.max(0, rect.left);
    const top = Math.max(0, rect.top);
    const right = Math.min(window.innerWidth, rect.right);
    const bottom = Math.min(window.innerHeight, rect.bottom);
    if (left >= right || top >= bottom) return {{ ok: false, code: 'TARGET_OUTSIDE_VIEWPORT' }};
    const cx = Math.floor((left + right) / 2);
    const cy = Math.floor((top + bottom) / 2);
    const hit = document.elementFromPoint(cx, cy);
    let visibleHit = !!hit && (target.contains(hit) || hit.contains(target));
    let root = target.getRootNode();
    while (!visibleHit && root && root.host) {{
      visibleHit = hit === root.host || Boolean(hit && hit.contains(root.host));
      root = root.host.getRootNode();
    }}
    if (!visibleHit) return {{ ok: false, code: 'TARGET_OCCLUDED' }};
    const id = {marker_json};
    let marker = document.getElementById(id);
    if (!marker) {{
      marker = document.createElement('div');
      marker.id = id;
      marker.setAttribute('data-superagent-target-highlight', 'true');
      marker.setAttribute('aria-hidden', 'true');
      marker.style.position = 'fixed';
      marker.style.pointerEvents = 'none';
      marker.style.zIndex = '2147483646';
      marker.style.boxSizing = 'border-box';
      marker.style.borderRadius = '4px';
      marker.style.border = '2px solid {CDP_CURSOR_COLOR}';
      marker.style.boxShadow = '0 0 0 3px rgba(255,255,255,.7)';
      (document.body || document.documentElement).appendChild(marker);
    }}
    marker.style.top = rect.top + 'px';
    marker.style.left = rect.left + 'px';
    marker.style.width = rect.width + 'px';
    marker.style.height = rect.height + 'px';
    const nonce = String(Date.now()) + String(Math.random());
    marker.setAttribute('data-highlight-nonce', nonce);
    setTimeout(() => {{
      const current = document.getElementById(id);
      if (current && current.getAttribute('data-highlight-nonce') === nonce) current.remove();
    }}, {ttl});
    return {{
      ok: true, code: 'TARGET_HIGHLIGHTED',
      rect: {{ x: rect.left, y: rect.top, width: rect.width, height: rect.height }},
      tag: String(target.tagName || '').toLowerCase()
    }};
  }})()"##
    )
}

fn cdp_clear_highlight_js() -> String {
    let marker_json =
        serde_json::to_string("__superagent_target_highlight__legacy").unwrap();
    format!(
        r##"(() => {{
    const marker = document.getElementById({marker_json});
    if (marker) marker.remove();
    return {{ ok: true, code: 'TARGET_HIGHLIGHT_CLEARED' }};
  }})()"##
    )
}

const CDP_AUDIT_PAGE: &str = r##"(() => { const images=[...document.images],links=[...document.querySelectorAll('a[href]')],forms=[...document.forms],inputs=[...document.querySelectorAll('input,textarea,select')]; return {url:location.href,title:document.title,lang:document.documentElement.lang,viewport:{width:innerWidth,height:innerHeight},counts:{images:images.length,links:links.length,forms:forms.length,inputs:inputs.length},imagesWithoutAlt:images.filter(i=>!i.hasAttribute('alt')).slice(0,50).map(i=>i.currentSrc||i.src),emptyLinks:links.filter(a=>!(a.innerText||a.getAttribute('aria-label')||a.querySelector('img[alt]'))).slice(0,50).map(a=>a.href),unlabeledInputs:inputs.filter(i=>!i.labels?.length&&!i.getAttribute('aria-label')&&!i.getAttribute('aria-labelledby')&&i.type!=='hidden').slice(0,50).map(i=>({tag:i.tagName.toLowerCase(),type:i.type||'',name:i.name||'',id:i.id||''})),formsWithoutAction:forms.filter(f=>!f.getAttribute('action')).length}; })()"##;
const CDP_AUDIT_ACCESSIBILITY: &str = r##"(() => { const visible=e=>{const r=e.getBoundingClientRect(),s=getComputedStyle(e);return r.width>0&&r.height>0&&s.display!=='none'&&s.visibility!=='hidden'}; const controls=[...document.querySelectorAll('button,a[href],input:not([type=hidden]),select,textarea,[role=button],[role=link],[tabindex]:not([tabindex="-1"])')].filter(visible); const name=e=>e.getAttribute('aria-label')||e.getAttribute('aria-labelledby')||e.innerText?.trim()||e.value||e.getAttribute('title')||e.querySelector('img[alt]')?.getAttribute('alt')||''; return {url:location.href,controls:controls.length,unnamedControls:controls.filter(e=>!name(e)).slice(0,60).map(e=>({tag:e.tagName.toLowerCase(),role:e.getAttribute('role'),type:e.type||'',html:e.outerHTML.slice(0,180)})),imagesMissingAlt:[...document.images].filter(i=>!i.hasAttribute('alt')).slice(0,40).map(i=>i.src),headingOrder:[...document.querySelectorAll('h1,h2,h3,h4,h5,h6')].map(h=>({level:Number(h.tagName.slice(1)),text:(h.innerText||'').trim().slice(0,100)})),multipleH1:document.querySelectorAll('h1').length>1,documentLanguage:!!document.documentElement.lang,autofocusElements:document.querySelectorAll('[autofocus]').length,positiveTabIndex:[...document.querySelectorAll('[tabindex]')].filter(e=>Number(e.tabIndex)>0).length,landmarks:{main:document.querySelectorAll('main,[role=main]').length,nav:document.querySelectorAll('nav,[role=navigation]').length,banner:document.querySelectorAll('header,[role=banner]').length,contentinfo:document.querySelectorAll('footer,[role=contentinfo]').length},note:'Automated DOM checks only; color contrast and keyboard behavior require manual or dedicated browser testing.'}; })()"##;
const CDP_AUDIT_SEO: &str = r##"(() => { const meta=n=>document.querySelector('meta[name="'+n+'" i]')?.content||'',og=n=>document.querySelector('meta[property="og:'+n+'"]')?.content||'',links=[...document.querySelectorAll('a[href]')]; const headings=[...document.querySelectorAll('h1,h2,h3,h4,h5,h6')].map(h=>({level:Number(h.tagName.slice(1)),text:(h.innerText||'').trim().slice(0,120)})); return {url:location.href,title:document.title,titleLength:document.title.length,description:meta('description'),descriptionLength:meta('description').length,robots:meta('robots'),canonical:document.querySelector('link[rel="canonical"]')?.href||'',language:document.documentElement.lang,h1:[...document.querySelectorAll('h1')].map(h=>(h.innerText||'').trim()),headingCount:headings.length,headings:headings.slice(0,40),openGraph:{title:og('title'),description:og('description'),image:og('image'),type:og('type')},twitterCard:meta('twitter:card'),jsonLdScripts:document.querySelectorAll('script[type="application/ld+json"]').length,imagesMissingAlt:[...document.images].filter(i=>!i.hasAttribute('alt')).length,linksWithoutText:links.filter(a=>!(a.innerText||a.getAttribute('aria-label')||a.querySelector('img[alt]'))).length}; })()"##;
const CDP_AUDIT_RESPONSIVE: &str = r##"(() => { const vw=innerWidth,offenders=[]; for(const e of [...document.body.querySelectorAll('*')].slice(0,3000)){const r=e.getBoundingClientRect();if(r.width>0&&r.height>0&&(r.left < -2 || r.right > vw+2)){offenders.push({tag:e.tagName.toLowerCase(),id:e.id||'',className:typeof e.className==='string'?e.className.slice(0,100):'',left:Math.round(r.left),right:Math.round(r.right),width:Math.round(r.width)});if(offenders.length>=30)break;}} return {url:location.href,viewport:{width:vw,height:innerHeight,devicePixelRatio},document:{scrollWidth:document.documentElement.scrollWidth,clientWidth:document.documentElement.clientWidth,scrollHeight:document.documentElement.scrollHeight},horizontalOverflow:document.documentElement.scrollWidth>document.documentElement.clientWidth+1,offscreenOrOverflowingElements:offenders,touchTargets:[...document.querySelectorAll('button,a[href],input,select,textarea,[role=button]')].map(e=>{const r=e.getBoundingClientRect();return {tag:e.tagName.toLowerCase(),name:(e.innerText||e.getAttribute('aria-label')||'').trim().slice(0,60),width:Math.round(r.width),height:Math.round(r.height)}}).filter(e=>e.width>0&&e.height>0&&(e.width<24||e.height<24)).slice(0,40)}; })()"##;
const CDP_AUDIT_PERFORMANCE: &str = r##"(() => { const nav=performance.getEntriesByType('navigation')[0],paints=performance.getEntriesByType('paint'),resources=performance.getEntriesByType('resource'),round=n=>Number.isFinite(n)?Math.round(n*100)/100:null; return {url:location.href,readyState:document.readyState,visibilityState:document.visibilityState,now:round(performance.now()),navigation:nav?{type:nav.type,dns:round(nav.domainLookupEnd-nav.domainLookupStart),connect:round(nav.connectEnd-nav.connectStart),ttfb:round(nav.responseStart-nav.requestStart),download:round(nav.responseEnd-nav.responseStart),domInteractive:round(nav.domInteractive),domContentLoaded:round(nav.domContentLoadedEventEnd),load:round(nav.loadEventEnd),transferSize:nav.transferSize,encodedBodySize:nav.encodedBodySize}:null,paint:Object.fromEntries(paints.map(p=>[p.name,round(p.startTime)])),resources:{count:resources.length,transferBytes:resources.reduce((s,r)=>s+(r.transferSize||0),0),byType:resources.reduce((o,r)=>{const t=r.initiatorType||'other';o[t]=(o[t]||0)+1;return o;},{})},memory:performance.memory?{usedJSHeapSize:performance.memory.usedJSHeapSize,totalJSHeapSize:performance.memory.totalJSHeapSize,jsHeapSizeLimit:performance.memory.jsHeapSizeLimit}:null,note:'Point-in-time timing snapshot; Core Web Vitals require observation over time.'}; })()"##;

const CDP_MEDIA_INSPECT_JS: &str = r##"(async () => {
  const result = {
    url: window.location.href,
    origin: window.location.origin,
    permissions: {},
    audioInputs: [],
    audioOutputs: [],
    videoInputs: [],
    sinkIdSupported: 'setSinkId' in HTMLMediaElement.prototype,
    audioContextState: undefined,
    autoplayPolicy: {
      mediaElement: undefined,
      audioContext: undefined,
    },
    mediaElements: [],
  };

  try {
    if (navigator.permissions && typeof navigator.permissions.query === 'function') {
      try {
        const p = await navigator.permissions.query({ name: 'microphone' as any });
        result.permissions.microphone = p.state;
      } catch {}
      try {
        const p = await navigator.permissions.query({ name: 'camera' as any });
        result.permissions.camera = p.state;
      } catch {}
      try {
        const p = await navigator.permissions.query({ name: 'speaker-selection' as any });
        result.permissions.speakerSelection = p.state;
      } catch {}
      try {
        const p = await navigator.permissions.query({ name: 'display-capture' as any });
        result.permissions.displayCapture = p.state;
      } catch {}
    }
  } catch {}

  try {
    if (navigator.mediaDevices && typeof navigator.mediaDevices.enumerateDevices === 'function') {
      const devices = await navigator.mediaDevices.enumerateDevices();
      for (const d of devices) {
        const item = {
          deviceId: d.deviceId || '',
          kind: d.kind,
          label: d.label || '',
          groupId: d.groupId || '',
        };
        if (d.kind === 'audioinput') result.audioInputs.push(item);
        else if (d.kind === 'audiooutput') result.audioOutputs.push(item);
        else if (d.kind === 'videoinput') result.videoInputs.push(item);
      }
    }
  } catch {}

  try {
    const Ctx = (window as any).AudioContext || (window as any).webkitAudioContext;
    if (Ctx) {
      result.audioContextState = 'running';
    }
  } catch {}

  try {
    if (typeof (navigator as any).getAutoplayPolicy === 'function') {
      result.autoplayPolicy.mediaElement = (navigator as any).getAutoplayPolicy('mediaelement');
      result.autoplayPolicy.audioContext = (navigator as any).getAutoplayPolicy('audiocontext');
    }
  } catch {}

  try {
    const elements = Array.from(document.querySelectorAll('audio, video'));
    result.mediaElements = elements.map((el, i) => {
      const media = el as HTMLMediaElement;
      let selector = '';
      if (media.id) selector = '#' + media.id;
      else if (media.className && typeof media.className === 'string') {
        const firstClass = media.className.trim().split(/\s+/)[0];
        if (firstClass) selector = '.' + firstClass;
      }
      if (!selector) selector = '[' + i + ']';

      const isPlaying = !media.paused && !media.ended && media.readyState > 2;
      return {
        tag: media.tagName.toLowerCase(),
        selector,
        isPlaying,
        paused: media.paused,
        muted: media.muted,
        volume: media.volume,
        currentTime: Math.round(media.currentTime * 10) / 10,
        duration: isNaN(media.duration) ? 0 : Math.round(media.duration * 10) / 10,
        sinkId: (media as any).sinkId || '',
        readyState: media.readyState,
        currentSrc: media.currentSrc || media.src || '',
        error: media.error ? (media.error.message || 'Code ' + media.error.code) : null,
      };
    });
  } catch {}

  return result;
})()"##;

fn cdp_format_media_inspection(result: &Value) -> String {
    let get_str = |obj: &Value, key: &str| -> String {
        obj.get(key).and_then(|v| v.as_str()).unwrap_or("").to_string()
    };
    let url = get_str(result, "url");
    let mut lines: Vec<String> = Vec::new();
    lines.push(format!("control_chrome_cdp: media device inspection for '{url}':"));
    lines.push(String::new());
    lines.push("Permissions:".to_string());
    let perm = |key: &str| -> String {
        result
            .pointer(&format!("/permissions/{key}"))
            .and_then(|v| v.as_str())
            .map(|s| s.to_uppercase())
            .unwrap_or_else(|| "UNKNOWN".to_string())
    };
    lines.push(format!("  Microphone: {}", perm("microphone")));
    lines.push(format!("  Camera: {}", perm("camera")));
    lines.push(format!("  Speaker Selection: {}", perm("speakerSelection")));
    if let Some(dc) = result.pointer("/permissions/displayCapture").and_then(|v| v.as_str()) {
        lines.push(format!("  Display Capture: {}", dc.to_uppercase()));
    }
    lines.push(String::new());
    for (header, key) in [
        ("Audio Input Devices / Microphones", "audioInputs"),
        ("Audio Output Devices / Speakers", "audioOutputs"),
        ("Video Input Devices / Cameras", "videoInputs"),
    ] {
        let devices: Vec<Value> = result
            .get(key)
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();
        lines.push(format!("{} ({}):", header, devices.len()));
        if devices.is_empty() {
            lines.push("  (no audio input devices detected or permission required)".to_string());
            if key == "audioOutputs" {
                let last = lines.len() - 1;
                lines[last] = "  (no audio output devices detected or permission required)".to_string();
            } else if key == "videoInputs" {
                let last = lines.len() - 1;
                lines[last] = "  (no video input devices detected or permission required)".to_string();
            }
        } else {
            for (idx, d) in devices.iter().enumerate() {
                let label = get_str(d, "label");
                let label = if label.is_empty() { "(unlabeled)".to_string() } else { label };
                let device_id = get_str(d, "deviceId");
                let device_id = if device_id.is_empty() { "default".to_string() } else { device_id };
                let group_id = get_str(d, "groupId");
                let group_id = if group_id.is_empty() { "default".to_string() } else { group_id };
                lines.push(format!(
                    "  {}. \"{}\" [{}] (group: {})",
                    idx + 1,
                    label,
                    device_id,
                    group_id
                ));
            }
        }
        lines.push(String::new());
    }
    lines.push(format!(
        "Audio Output Routing (setSinkId): {}",
        if result.get("sinkIdSupported").and_then(|v| v.as_bool()).unwrap_or(false) {
            "SUPPORTED"
        } else {
            "UNSUPPORTED"
        }
    ));
    lines.push(format!(
        "AudioContext State: {}",
        result
            .get("audioContextState")
            .and_then(|v| v.as_str())
            .unwrap_or("N/A")
            .to_uppercase()
    ));
    let auto_elem = result
        .pointer("/autoplayPolicy/mediaElement")
        .and_then(|v| v.as_str())
        .unwrap_or("unknown");
    let auto_ctx = result
        .pointer("/autoplayPolicy/audioContext")
        .and_then(|v| v.as_str())
        .unwrap_or("unknown");
    lines.push(format!(
        "Autoplay Policy: mediaElement={}, audioContext={}",
        auto_elem, auto_ctx
    ));
    lines.push(String::new());
    let media_elements: Vec<Value> = result
        .get("mediaElements")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    lines.push(format!("Active Media Elements ({}):", media_elements.len()));
    if media_elements.is_empty() {
        lines.push("  (no active audio or video elements detected on page)".to_string());
    } else {
        for el in &media_elements {
            let state = if el.get("isPlaying").and_then(|v| v.as_bool()).unwrap_or(false) {
                "PLAYING"
            } else {
                "PAUSED"
            };
            let vol = (el.get("volume").and_then(|v| v.as_f64()).unwrap_or(1.0) * 100.0).round() as i64;
            let sink_raw = get_str(el, "sinkId");
            let sink = if sink_raw.is_empty() {
                "\"(default)\"".to_string()
            } else {
                format!("\"{sink_raw}\"")
            };
            lines.push(format!(
                "  - <{}{}>: [{}] volume={}%, muted={}, sinkId={}",
                get_str(el, "tag"),
                get_str(el, "selector"),
                state,
                vol,
                el.get("muted").and_then(|v| v.as_bool()).unwrap_or(false),
                sink
            ));
        }
    }
    lines.join("\n")
}

fn cdp_build_mock_display_media_js(
    label: &str,
    width: i64,
    height: i64,
    fps: i64,
    include_audio: bool,
) -> String {
    let audio_flag = if include_audio { "true" } else { "false" };
    format!(
        r##"(() => {{
    try {{
      if (!navigator.mediaDevices) {{
        navigator.mediaDevices = {{}};
      }}
      navigator.mediaDevices.getDisplayMedia = async function(constraints) {{
        const canvas = document.createElement('canvas');
        canvas.width = {width};
        canvas.height = {height};
        const ctx = canvas.getContext('2d');
        if (ctx) {{
          ctx.fillStyle = '#181a1f';
          ctx.fillRect(0, 0, canvas.width, canvas.height);
          ctx.fillStyle = '#61afef';
          ctx.font = 'bold 36px monospace';
          ctx.fillText('{label}', 80, {});
        }}
        const stream = canvas.captureStream({fps});
        if ({audio_flag} && constraints && (constraints.audio || constraints.video === undefined)) {{
          try {{
            const AudioCtx = window.AudioContext || window.webkitAudioContext;
            if (AudioCtx) {{
              const actx = new AudioCtx();
              const osc = actx.createOscillator();
              const dst = actx.createMediaStreamDestination();
              const gain = actx.createGain();
              gain.gain.value = 0.0001;
              osc.connect(gain);
              gain.connect(dst);
              osc.start();
              dst.stream.getAudioTracks().forEach(t => stream.addTrack(t));
            }}
          }} catch {{}}
        }}
        return stream;
      }};
      window.__superagentMockDisplayMediaInstalled = true;
      return {{ ok: true }};
    }} catch (e) {{
      return {{ ok: false, error: String(e) }};
    }}
  }})()"##,
        height / 2
    )
}

pub(crate) fn run_hidden_full(
    program: &str,
    args: &[String],
    timeout_ms: u64,
) -> Option<(bool, String, String)> {
    use std::io::Read as _;
    let mut child = hidden_command(program).args(args).spawn().ok()?;
    // Drain stdout+stderr concurrently (see run_hidden): reading only
    // after exit deadlocks once output exceeds the pipe buffer.
    let stdout_reader = child.stdout.take().map(|mut pipe| {
        std::thread::spawn(move || {
            let mut buf: Vec<u8> = Vec::new();
            let _ = pipe.read_to_end(&mut buf);
            buf
        })
    });
    let stderr_reader = child.stderr.take().map(|mut pipe| {
        std::thread::spawn(move || {
            let mut buf: Vec<u8> = Vec::new();
            let _ = pipe.read_to_end(&mut buf);
            buf
        })
    });
    let deadline = std::time::Instant::now() + std::time::Duration::from_millis(timeout_ms);
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) => {
                if std::time::Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    if let Some(r) = stdout_reader { let _ = r.join(); }
                    if let Some(r) = stderr_reader { let _ = r.join(); }
                    return None;
                }
                std::thread::sleep(std::time::Duration::from_millis(10));
            }
            Err(_) => return None,
        }
    };
    let stdout = stdout_reader.and_then(|r| r.join().ok()).unwrap_or_default();
    let stderr = stderr_reader.and_then(|r| r.join().ok()).unwrap_or_default();
    Some((
        status.success(),
        String::from_utf8_lossy(&stdout).into_owned(),
        String::from_utf8_lossy(&stderr).into_owned(),
    ))
}

pub(crate) fn run_ps_encoded(script: &str, timeout_ms: u64) -> Result<String, String> {
    use base64::{engine::general_purpose::STANDARD, Engine as _};
    let mut utf16_bytes: Vec<u8> = Vec::with_capacity(script.len() * 2);
    for u in script.encode_utf16() {
        utf16_bytes.extend_from_slice(&u.to_le_bytes());
    }
    let encoded = STANDARD.encode(&utf16_bytes);
    match run_hidden_full(
        "powershell.exe",
        &[
            "-NoProfile".to_string(),
            "-NonInteractive".to_string(),
            "-EncodedCommand".to_string(),
            encoded,
        ],
        timeout_ms,
    ) {
        Some((_, stdout, _)) => Ok(stdout.trim().to_string()),
        None => Err("powershell spawn failed or timed out".to_string()),
    }
}

fn cdp_validate_upload_paths(
    field: &dyn Fn(&str) -> Value,
    workspace: &str,
) -> Result<Vec<String>, String> {
    let raw = ["files", "filePaths", "paths", "filePath", "path"]
        .iter()
        .find_map(|k| {
            let v = field(k);
            if v.is_null() { None } else { Some(v) }
        });
    let inputs: Vec<String> = match &raw {
        Some(Value::String(s)) => vec![s.clone()],
        Some(Value::Array(arr)) => arr
            .iter()
            .filter_map(|v| v.as_str().map(|s| s.to_string()))
            .collect(),
        _ => Vec::new(),
    };
    let valid_shape = matches!(&raw, Some(Value::Array(_)))
        && (1..=10).contains(&inputs.len())
        && inputs.iter().all(|p| !p.is_empty() && utf16_len(p) <= 4096)
        || matches!(&raw, Some(Value::String(_)))
            && inputs.len() == 1
            && !inputs[0].is_empty()
            && utf16_len(&inputs[0]) <= 4096;
    if !valid_shape {
        return Err(
            "upload_file requires 1-10 absolute local file paths in files or filePath."
                .to_string(),
        );
    }
    let root = std::fs::canonicalize(workspace)
        .map(|p| p.to_string_lossy().replace('\\', "/"))
        .unwrap_or_else(|_| resolve_path(workspace));
    let allow_outside = field("allowOutsideWorkspace") == Value::Bool(true)
        && field("confirmExternalFile") == Value::Bool(true);
    let mut total: u64 = 0;
    let mut result: Vec<String> = Vec::new();
    for value in &inputs {
        if !Path::new(value).is_absolute() {
            return Err(
                "File path must be absolute. Relative paths and URLs are not accepted."
                    .to_string(),
            );
        }
        let resolved = std::fs::canonicalize(value)
            .map(|p| p.to_string_lossy().replace('\\', "/"))
            .map_err(|_| "Requested upload file does not exist or is inaccessible.".to_string())?;
        if !allow_outside {
            let root_norm = normalize_cmp_path(&root);
            let resolved_norm = normalize_cmp_path(&resolved);
            if resolved_norm != root_norm
                && !resolved_norm.starts_with(&format!("{root_norm}/"))
            {
                return Err(
                    "File is outside authorized workspace. To upload an explicitly requested external file, set allowOutsideWorkspace and confirmExternalFile to true."
                        .to_string(),
                );
            }
        }
        let info = std::fs::metadata(&resolved).map_err(|e| e.to_string())?;
        if !info.is_file() {
            return Err("Upload input must refer to an ordinary file.".to_string());
        }
        if info.len() > 100 * 1024 * 1024 {
            return Err("Upload file exceeds the 100 MiB per-file limit.".to_string());
        }
        total += info.len();
        if total > 200 * 1024 * 1024 {
            return Err("Upload files exceed the 200 MiB combined limit.".to_string());
        }
        result.push(resolved);
    }
    let mut lowered: Vec<String> = result.iter().map(|p| p.to_lowercase()).collect();
    let dedup_len = {
        let mut sorted = lowered.clone();
        sorted.sort();
        sorted.dedup();
        sorted.len()
    };
    lowered.clear();
    if dedup_len != result.len() {
        return Err("Duplicate file paths are not permitted.".to_string());
    }
    Ok(result)
}

fn cdp_file_list_script(selector: &str) -> String {
    let sel_json = serde_json::to_string(selector).unwrap_or_else(|_| "\"input[type=file]\"".to_string());
    format!(
        "(() => {{ const selector={sel_json}; const els=Array.from(document.querySelectorAll(selector)); return els.map((e,i)=>({{index:i,tag:e.tagName.toLowerCase(),type:e.type,multiple:e.multiple,disabled:e.disabled,accept:e.accept,hidden:e.getClientRects().length===0,selected:Array.from(e.files||[]).map(f=>({{name:f.name,size:f.size}}))}})); }})()"
    )
}

fn cdp_result_value(response: &Value) -> Result<Value, String> {
    if response.get("exceptionDetails").is_some() {
        return Err("Unable to inspect file input in the selected browser tab.".to_string());
    }
    Ok(response
        .pointer("/result/value")
        .cloned()
        .unwrap_or(Value::Null))
}

fn cdp_list_file_inputs(
    client: &mut CdpClient,
    selector: &str,
) -> Result<Vec<Value>, String> {
    let res = client.call(
        "Runtime.evaluate",
        serde_json::json!({"expression": cdp_file_list_script(selector), "returnByValue": true}),
    )?;
    let value = cdp_result_value(&res)?;
    match value {
        Value::Array(rows) => Ok(rows),
        _ => Err("Could not inspect file inputs.".to_string()),
    }
}

struct CdpFileInput {
    node_id: i64,
    multiple: bool,
    disabled: bool,
}

fn cdp_get_file_input(
    client: &mut CdpClient,
    field: &dyn Fn(&str) -> Value,
) -> Result<CdpFileInput, String> {
    let selector_raw = match field("selector") {
        Value::String(s) if !s.is_empty() => s,
        _ => "input[type=file]".to_string(),
    };
    if selector_raw.is_empty() || utf16_len(&selector_raw) > 512 {
        return Err("Invalid file input CSS selector.".to_string());
    }
    let document = client.call(
        "DOM.getDocument",
        serde_json::json!({"depth": 1, "pierce": true}),
    )?;
    let root_node_id = document
        .pointer("/root/nodeId")
        .and_then(|v| v.as_i64())
        .ok_or_else(|| "Browser DOM is unavailable.".to_string())?;
    let queried = client.call(
        "DOM.querySelectorAll",
        serde_json::json!({"nodeId": root_node_id, "selector": selector_raw}),
    )?;
    let ids: Vec<i64> = queried
        .get("nodeIds")
        .and_then(|v| v.as_array())
        .map(|arr| arr.iter().filter_map(|v| v.as_i64()).collect())
        .unwrap_or_default();
    let idx_raw = field("inputIndex");
    let idx_raw = if idx_raw.is_null() {
        field("input_index")
    } else {
        idx_raw
    };
    let idx: i64 = if idx_raw.is_null() {
        0
    } else {
        match idx_raw.as_f64() {
            Some(f) if f.fract() == 0.0 && f.is_finite() => f as i64,
            _ => -1,
        }
    };
    if idx < 0 {
        return Err("inputIndex must be a zero-based nonnegative integer.".to_string());
    }
    if ids.is_empty() {
        return Err(
            "No matching file input was found. For frames, select the correct tab or frame before upload."
                .to_string(),
        );
    }
    if idx_raw.is_null() && ids.len() > 1 {
        return Err(
            "More than one file input matches. Specify selector or inputIndex.".to_string(),
        );
    }
    if idx as usize >= ids.len() {
        return Err("inputIndex is out of range.".to_string());
    }
    let node_id = ids[idx as usize];
    let described = client.call(
        "DOM.describeNode",
        serde_json::json!({"nodeId": node_id}),
    )?;
    let node = described.get("node").cloned().unwrap_or(Value::Null);
    let attributes: Vec<String> = node
        .get("attributes")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str().map(|s| s.to_string()))
                .collect()
        })
        .unwrap_or_default();
    let mut type_value = String::new();
    let mut multiple = false;
    let mut disabled = false;
    let mut i = 0;
    while i < attributes.len() {
        let key_l = attributes[i].to_lowercase();
        let val = attributes.get(i + 1).cloned().unwrap_or_default();
        if key_l == "type" {
            type_value = val;
        } else if key_l == "multiple" {
            multiple = true;
        } else if key_l == "disabled" {
            disabled = true;
        }
        i += 2;
    }
    let node_name = node
        .get("nodeName")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_lowercase();
    if node_name != "input" || type_value.to_lowercase() != "file" {
        return Err("Selected element must be an input type=file.".to_string());
    }
    Ok(CdpFileInput {
        node_id,
        multiple,
        disabled,
    })
}

fn cdp_confirm_selected(
    client: &mut CdpClient,
    field: &dyn Fn(&str) -> Value,
    expected: &[String],
) -> Result<Value, String> {
    let selector = match field("selector") {
        Value::String(s) if !s.is_empty() => s,
        _ => "input[type=file]".to_string(),
    };
    let rows = cdp_list_file_inputs(client, &selector)?;
    let idx_raw = field("inputIndex");
    let idx_raw = if idx_raw.is_null() {
        field("input_index")
    } else {
        idx_raw
    };
    let idx: i64 = idx_raw
        .as_f64()
        .filter(|f| f.is_finite())
        .map(|f| f.trunc() as i64)
        .unwrap_or(0);
    let row = if idx >= 0 {
        rows.get(idx as usize)
    } else {
        None
    };
    let Some(row) = row else {
        return Err("File input disappeared before selection could be verified.".to_string());
    };
    if row.get("type").and_then(|v| v.as_str()) != Some("file") {
        return Err("File input disappeared before selection could be verified.".to_string());
    }
    let actual: Vec<String> = row
        .get("selected")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|f| f.get("name").and_then(|v| v.as_str()).map(|s| s.to_string()))
                .collect()
        })
        .unwrap_or_default();
    let matches = actual.len() == expected.len()
        && actual.iter().zip(expected.iter()).all(|(a, e)| a == e);
    Ok(serde_json::json!({
        "status": if matches { "selected_in_browser" } else { "selection_unverified" },
        "verification": "dom_file_list",
        "files": actual,
        "matchesExpected": matches,
        "serverUploadConfirmed": false,
    }))
}

fn cdp_handle_native_file_dialog(
    files: &[String],
    confirm_native: bool,
    window_title: &str,
) -> Result<Value, String> {
    if !cfg!(windows) {
        return Err("Native file picker automation is supported only on Windows.".to_string());
    }
    if !confirm_native {
        return Err(
            "Native Windows dialog automation requires confirmNativeDialog=true.".to_string(),
        );
    }
    if files.is_empty() || files.len() > 10 {
        return Err("Expected 1-10 validated files.".to_string());
    }
    if files.len() > 1 {
        let first_dir = Path::new(&files[0])
            .parent()
            .map(|p| p.to_string_lossy().to_lowercase())
            .unwrap_or_default();
        let same_dir = files.iter().all(|f| {
            Path::new(f)
                .parent()
                .map(|p| p.to_string_lossy().to_lowercase())
                .unwrap_or_default()
                == first_dir
        });
        if !same_dir {
            return Err(
                "Native multi-file picker requires files in the same folder. Use direct CDP upload for multiple folders."
                    .to_string(),
            );
        }
    }
    use base64::{engine::general_purpose::STANDARD, Engine as _};
    let payload_json = serde_json::json!({"files": files, "windowTitle": window_title}).to_string();
    let payload_b64 = STANDARD.encode(payload_json.as_bytes());
    let script = format!(
        r##"$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient
$payload = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('{payload_b64}')) | ConvertFrom-Json
$root = [System.Windows.Automation.AutomationElement]::RootElement
$condition = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ClassNameProperty, '#32770')
$dialogs = $root.FindAll([System.Windows.Automation.TreeScope]::Children, $condition)
$matches = @()
for ($i = 0; $i -lt $dialogs.Count; $i++) {{
  $dialog = $dialogs.Item($i)
  $title = [string]$dialog.Current.Name
  if ($payload.windowTitle -and $title -ne [string]$payload.windowTitle) {{ continue }}
  if (-not $payload.windowTitle -and $title -notmatch '^(Open|Buka|Choose File|Select File|Open File)$') {{ continue }}
  $pidValue = [int]$dialog.Current.ProcessId
  try {{ $processName = [System.Diagnostics.Process]::GetProcessById($pidValue).ProcessName.ToLowerInvariant() }}
  catch {{ continue }}
  if ($processName -notin @('chrome', 'msedge')) {{ continue }}
  $matches += $dialog
}}
if ($matches.Count -ne 1) {{ throw "Expected exactly one Chrome-owned native Open dialog; found $($matches.Count)." }}
$dialog = $matches[0]
$editCond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Edit)
$edits = $dialog.FindAll([System.Windows.Automation.TreeScope]::Descendants, $editCond)
$matchingEdits = @()
for ($i = 0; $i -lt $edits.Count; $i++) {{
  $el = $edits.Item($i)
  $id = [string]$el.Current.AutomationId
  $name = [string]$el.Current.Name
  if ($id -eq '1148' -or $name -match '(File name|Nama file)') {{ $matchingEdits += $el }}
}}
if ($matchingEdits.Count -ne 1) {{ throw "Cannot unambiguously identify the native File name input." }}
$edit = $matchingEdits[0]
$pattern = $edit.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern)
$paths = @($payload.files)
if ($paths.Count -eq 1) {{ $textValue = [string]$paths[0] }}
else {{ $textValue = ($paths | ForEach-Object {{ '"' + [string]$_ + '"' }}) -join ' ' }}
$pattern.SetValue($textValue)
$buttonCond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Button)
$buttons = $dialog.FindAll([System.Windows.Automation.TreeScope]::Descendants, $buttonCond)
$openButtons = @()
for ($i = 0; $i -lt $buttons.Count; $i++) {{
  $el = $buttons.Item($i)
  if ([string]$el.Current.AutomationId -eq '1' -and [string]$el.Current.Name -match '(Open|Buka)') {{ $openButtons += $el }}
}}
if ($openButtons.Count -ne 1) {{ throw "Cannot unambiguously identify the native Open button." }}
$openButtons[0].GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke()
Start-Sleep -Milliseconds 350
$stillOpen = $false
try {{ $stillOpen = $dialog.Current.IsEnabled -and (-not $dialog.Current.IsOffscreen) }} catch {{}}
if ($stillOpen) {{ throw "Native dialog remains visible after Open; file selection not confirmed." }}
'{{"status":"native_dialog_closed"}}'
"##
    );
    let mut utf16_bytes: Vec<u8> = Vec::with_capacity(script.len() * 2);
    for u in script.encode_utf16() {
        utf16_bytes.extend_from_slice(&u.to_le_bytes());
    }
    let encoded = STANDARD.encode(&utf16_bytes);
    match run_hidden_full(
        "powershell.exe",
        &[
            "-NoProfile".to_string(),
            "-NonInteractive".to_string(),
            "-EncodedCommand".to_string(),
            encoded,
        ],
        15000,
    ) {
        None => Err("Native file chooser timed out (15 seconds).".to_string()),
        Some((success, stdout, stderr)) => {
            if !success || !stdout.contains("\"native_dialog_closed\"") {
                let detail = {
                    let e = stderr.trim();
                    let o = stdout.trim();
                    let chosen = if !e.is_empty() { e } else { o };
                    take_utf16(chosen, 700)
                };
                return Err(format!(
                    "Native Open dialog could not be handled: {}",
                    if detail.is_empty() { "unknown error".to_string() } else { detail }
                ));
            }
            let basenames: Vec<String> = files
                .iter()
                .map(|f| {
                    Path::new(f)
                        .file_name()
                        .map(|n| n.to_string_lossy().into_owned())
                        .unwrap_or_default()
                })
                .collect();
            Ok(serde_json::json!({
                "status": "native_dialog_closed",
                "files": basenames,
                "serverUploadConfirmed": false,
            }))
        }
    }
}

fn cdp_evaluate_text(client: &mut CdpClient, expression: &str) -> Result<String, String> {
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
            other => {
                serde_json::to_string_pretty(other).unwrap_or_else(|_| other.to_string())
            }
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

fn cdp_valid_frame_id(x: &str) -> bool {
    !x.is_empty()
        && x.len() <= 128
        && x.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

fn cdp_frame_origin_only(raw: &str) -> String {
    if raw.is_empty() {
        return "unknown".to_string();
    }
    if let Some(i) = raw.find("://") {
        let scheme = &raw[..i];
        let rest = &raw[i + 3..];
        let auth_end = rest
            .find(|c| c == '/' || c == '?' || c == '#')
            .unwrap_or(rest.len());
        let authority = &rest[..auth_end];
        let host_part = authority.rsplit('@').next().unwrap_or(authority);
        if scheme == "http" || scheme == "https" {
            format!("{}://{}", scheme, host_part)
        } else {
            format!("{}://[redacted]", scheme)
        }
    } else if let Some(colon) = raw.find(':') {
        let scheme = &raw[..colon];
        if scheme == "about" {
            "about:".to_string()
        } else if scheme.is_empty()
            || !scheme
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'+' || b == b'-' || b == b'.')
        {
            "unknown".to_string()
        } else {
            format!("{}://[redacted]", scheme)
        }
    } else {
        "unknown".to_string()
    }
}

#[derive(Clone)]
struct CdpFrameDescriptor {
    frame_id: String,
    parent_id: Option<String>,
    depth: i64,
    origin: String,
    is_main: bool,
}

impl CdpFrameDescriptor {
    fn to_json(&self) -> Value {
        let mut map = Map::new();
        map.insert("frameId".to_string(), Value::String(self.frame_id.clone()));
        if let Some(parent) = &self.parent_id {
            map.insert("parentId".to_string(), Value::String(parent.clone()));
        }
        map.insert("depth".to_string(), Value::Number(self.depth.into()));
        map.insert("origin".to_string(), Value::String(self.origin.clone()));
        map.insert("isMain".to_string(), Value::Bool(self.is_main));
        Value::Object(map)
    }
}

fn cdp_frame_tree_visit(
    node: &Value,
    parent_id: Option<&str>,
    depth: i64,
    out: &mut Vec<CdpFrameDescriptor>,
) -> Result<(), String> {
    if out.len() >= 64 {
        return Err("CDP frame tree exceeds safety capacity.".to_string());
    }
    let id = node.pointer("/frame/id").and_then(|v| v.as_str()).unwrap_or("");
    if !cdp_valid_frame_id(id) {
        return Err("CDP frame identity unavailable.".to_string());
    }
    if out.iter().any(|f| f.frame_id == id) {
        return Err("Duplicate CDP frame identity.".to_string());
    }
    out.push(CdpFrameDescriptor {
        frame_id: id.to_string(),
        parent_id: parent_id.map(|s| s.to_string()),
        depth,
        origin: cdp_frame_origin_only(
            node.pointer("/frame/url").and_then(|v| v.as_str()).unwrap_or(""),
        ),
        is_main: parent_id.is_none(),
    });
    let children = node.get("childFrames").and_then(|v| v.as_array());
    if depth >= 8 && children.map(|c| !c.is_empty()).unwrap_or(false) {
        return Err("CDP frame nesting exceeds safety capacity.".to_string());
    }
    if let Some(children) = children {
        for child in children {
            cdp_frame_tree_visit(child, Some(id), depth + 1, out)?;
        }
    }
    Ok(())
}

fn cdp_inspect_frame_tree(client: &mut CdpClient) -> Result<Vec<CdpFrameDescriptor>, String> {
    let result = client.call("Page.getFrameTree", serde_json::json!({}))?;
    let root = result
        .get("frameTree")
        .cloned()
        .ok_or_else(|| "CDP frame tree unavailable.".to_string())?;
    let root_id = root.pointer("/frame/id").and_then(|v| v.as_str()).unwrap_or("");
    if !cdp_valid_frame_id(root_id) {
        return Err("CDP frame tree unavailable.".to_string());
    }
    let mut out: Vec<CdpFrameDescriptor> = Vec::new();
    cdp_frame_tree_visit(&root, None, 0, &mut out)?;
    // OOPIF descendants via Target.getTargets (best effort except capacity).
    if let Ok(infos_res) = client.call("Target.getTargets", serde_json::json!({})) {
        let mut pending: Vec<Value> = infos_res
            .get("targetInfos")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter(|x| {
                        x.get("type").and_then(|v| v.as_str()) == Some("iframe")
                            && x.get("targetId")
                                .and_then(|v| v.as_str())
                                .map(cdp_valid_frame_id)
                                .unwrap_or(false)
                            && x.get("parentId")
                                .and_then(|v| v.as_str())
                                .map(cdp_valid_frame_id)
                                .unwrap_or(false)
                    })
                    .cloned()
                    .collect()
            })
            .unwrap_or_default();
        for _pass in 0..8 {
            if pending.is_empty() {
                break;
            }
            let mut found = false;
            let mut i = pending.len();
            while i > 0 {
                i -= 1;
                let entry = &pending[i];
                let entry_target = entry
                    .get("targetId")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let entry_parent = entry
                    .get("parentId")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let parent = out.iter().find(|f| f.frame_id == entry_parent).cloned();
                let Some(parent) = parent else {
                    continue;
                };
                if out.iter().any(|f| f.frame_id == entry_target) {
                    pending.remove(i);
                    continue;
                }
                if out.len() >= 64 {
                    return Err("CDP frame tree exceeds safety capacity.".to_string());
                }
                let parent_frame_id = entry
                    .get("parentFrameId")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                if !parent_frame_id.is_empty()
                    && parent_frame_id != entry_parent
                    && !out.iter().any(|f| f.frame_id == parent_frame_id)
                {
                    continue;
                }
                let effective_parent =
                    if cdp_valid_frame_id(parent_frame_id) && !parent_frame_id.is_empty() {
                        parent_frame_id.to_string()
                    } else {
                        entry_parent.clone()
                    };
                out.push(CdpFrameDescriptor {
                    frame_id: entry_target.clone(),
                    parent_id: Some(effective_parent),
                    depth: parent.depth + 1,
                    origin: cdp_frame_origin_only(
                        entry.get("url").and_then(|v| v.as_str()).unwrap_or(""),
                    ),
                    is_main: false,
                });
                pending.remove(i);
                found = true;
            }
            if !found {
                break;
            }
        }
    }
    Ok(out)
}

enum CdpFrameCtx {
    ContextId(i64),
    SessionId(String),
}

fn cdp_resolve_frame_context(
    client: &mut CdpClient,
    frame_id: &str,
) -> Result<CdpFrameCtx, String> {
    if !cdp_valid_frame_id(frame_id) {
        return Err("Explicit valid frameId required.".to_string());
    }
    let frames = cdp_inspect_frame_tree(client)?;
    let matched = frames.iter().find(|f| f.frame_id == frame_id).cloned();
    let Some(matched) = matched else {
        return Err("Explicit child iframe identity required; refresh inspect_frames.".to_string());
    };
    if matched.is_main {
        return Err("Explicit child iframe identity required; refresh inspect_frames.".to_string());
    }
    let parent_id = matched.parent_id.clone().unwrap_or_default();
    let mut ctx: Option<CdpFrameCtx> = None;
    if let Ok(isolated) = client.call(
        "Page.createIsolatedWorld",
        serde_json::json!({"frameId": frame_id, "worldName": "__superagent_qualified_frame__", "grantUniveralAccess": false}),
    ) {
        if let Some(cid) = isolated.get("executionContextId").and_then(|v| v.as_i64()) {
            if cid > 0 {
                ctx = Some(CdpFrameCtx::ContextId(cid));
            }
        }
    }
    if ctx.is_none() {
        let attached = client.call(
            "Target.attachToTarget",
            serde_json::json!({"targetId": frame_id, "flatten": true}),
        )?;
        let session_id = attached
            .get("sessionId")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                "Cross-origin iframe session unavailable; refusing parent fallback.".to_string()
            })?
            .to_string();
        let verify = (|| -> Result<(), String> {
            client.call_session("Page.enable", serde_json::json!({}), Some(&session_id))?;
            let child =
                client.call_session("Page.getFrameTree", serde_json::json!({}), Some(&session_id))?;
            if child.pointer("/frameTree/frame/id").and_then(|v| v.as_str()) != Some(frame_id) {
                return Err("Attached CDP child target identity mismatch.".to_string());
            }
            Ok(())
        })();
        if let Err(e) = verify {
            let _ = client.call(
                "Target.detachFromTarget",
                serde_json::json!({"sessionId": session_id}),
            );
            return Err(e);
        }
        ctx = Some(CdpFrameCtx::SessionId(session_id));
    }
    let ctx_ref = ctx.as_ref().unwrap();
    let latest = cdp_inspect_frame_tree(client);
    let requalified = latest.map(|frames| {
        frames.iter().any(|f| {
            f.frame_id == frame_id && f.parent_id.as_deref() == Some(parent_id.as_str())
        })
    });
    match requalified {
        Ok(true) => Ok(ctx.unwrap()),
        Ok(false) => {
            cdp_frame_detach(client, ctx_ref);
            Err("CDP iframe detached or navigated during qualification.".to_string())
        }
        Err(e) => {
            cdp_frame_detach(client, ctx_ref);
            Err(e)
        }
    }
}

fn cdp_frame_detach(client: &mut CdpClient, ctx: &CdpFrameCtx) {
    if let CdpFrameCtx::SessionId(sid) = ctx {
        let _ = client.call(
            "Target.detachFromTarget",
            serde_json::json!({"sessionId": sid}),
        );
    }
}

fn cdp_frame_call(
    client: &mut CdpClient,
    ctx: &CdpFrameCtx,
    method: &str,
    params: Value,
) -> Result<Value, String> {
    match ctx {
        CdpFrameCtx::ContextId(cid) => {
            if method == "Runtime.evaluate" {
                let mut p = params;
                p["contextId"] = Value::Number((*cid).into());
                client.call(method, p)
            } else {
                Err("Only scoped Runtime.evaluate is supported for same-process frames.".to_string())
            }
        }
        CdpFrameCtx::SessionId(sid) => client.call_session(method, params, Some(sid)),
    }
}

fn cdp_frame_evaluate_value(
    client: &mut CdpClient,
    ctx: &CdpFrameCtx,
    expression: &str,
) -> Result<Value, String> {
    let res = cdp_frame_call(
        client,
        ctx,
        "Runtime.evaluate",
        serde_json::json!({"expression": expression, "returnByValue": true}),
    )?;
    Ok(res.pointer("/result/value").cloned().unwrap_or(Value::Null))
}

fn cdp_frame_highlight_rect(
    client: &mut CdpClient,
    ctx: &CdpFrameCtx,
    selector: &str,
    ttl_ms: i64,
) -> Result<Value, String> {
    let value = cdp_frame_evaluate_value(client, ctx, &cdp_build_highlight_js(selector, ttl_ms))?;
    if value.get("ok").and_then(|v| v.as_bool()) != Some(true) {
        let code = value
            .get("code")
            .and_then(|v| v.as_str())
            .unwrap_or("HIGHLIGHT_UNAVAILABLE");
        return Err(format!("control_chrome_cdp failed: {}", code));
    }
    let rect = value.get("rect").cloned().unwrap_or(Value::Null);
    let finite = ["x", "y", "width", "height"].iter().all(|k| {
        rect.get(*k)
            .and_then(|v| v.as_f64())
            .map(|f| f.is_finite())
            .unwrap_or(false)
    });
    if !finite {
        return Err("Iframe target geometry unavailable.".to_string());
    }
    Ok(rect)
}

fn cdp_json_string_literal(value: &str) -> String {
    serde_json::to_string(value).unwrap_or_else(|_| "\"\"".to_string())
}

fn cdp_build_frame_click_js(selector: &str) -> String {
    format!(
        r#"(() => {{
    const selector={};
    const locate=(root,depth)=>{{
      let node=root.querySelector(selector);
      if(node||depth>=3)return node;
      let visited=0;
      for(const element of root.querySelectorAll('*')){{
        if(++visited>3000)break;
        if(element.shadowRoot){{node=locate(element.shadowRoot,depth+1);if(node)return node;}}
      }}
      return null;
    }};
    try {{
      const element=locate(document,0);
      if(!element)return {{ok:false,code:'TARGET_NOT_FOUND'}};
      if(element.matches(':disabled')||element.getAttribute('aria-disabled')==='true')
        return {{ok:false,code:'TARGET_DISABLED'}};
      element.click();
      return {{ok:true,code:'FRAME_CLICK_DISPATCHED',tag:String(element.tagName||'').toLowerCase()}};
    }} catch{{return {{ok:false,code:'FRAME_CLICK_UNVERIFIED'}};}}
  }})()"#,
        cdp_json_string_literal(selector)
    )
}

fn cdp_coord_dir() -> PathBuf {
    if let Ok(v) = std::env::var("SUPERAGENT_CDP_SESSION_DIR") {
        if !v.trim().is_empty() {
            return PathBuf::from(v);
        }
    }
    home_dir().join(".superagent-r/cdp-sessions")
}

const CDP_TAB_PREFIX: &str = "🔴 CDP · ";
const CDP_PILL_HOST_ID: &str = "__superagent_cdp_floating_pill_host__";
const CDP_TAB_SLOT: &str = "__superagent_cdp_tab_indicator_v1__";

fn build_cdp_tab_indicator_js(mode: &str, expiry: i64) -> String {
    let slot_json = serde_json::to_string(CDP_TAB_SLOT).unwrap();
    let prefix_json = serde_json::to_string(CDP_TAB_PREFIX).unwrap();
    let pill_json = serde_json::to_string(CDP_PILL_HOST_ID).unwrap();
    let mode_json = serde_json::to_string(mode).unwrap();
    let template = r##"(() => {
if (window !== window.top) return false;
const slot = __SLOT__;
const prefix = __PREFIX__;
const pillHostId = __PILL_HOST_ID__;
const previous = window[slot];
const removePill = () => {
 try {
  const el = typeof document !== 'undefined' && typeof document.getElementById === 'function' ? document.getElementById(pillHostId) : null;
  if (el && el.parentNode) el.parentNode.removeChild(el);
 } catch {}
};
const mountPill = () => {
 try {
  if (typeof document === 'undefined' || typeof document.createElement !== 'function') return;
  if (document.getElementById(pillHostId)) return;
  const parent = document.body || document.documentElement;
  if (!parent) return;
  const host = document.createElement('div');
  host.id = pillHostId;
  host.style.cssText = 'all:initial;position:fixed;top:14px;left:50%;transform:translateX(-50%);z-index:2147483646;pointer-events:none;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;';
  let root = host;
  if (typeof host.attachShadow === 'function') {
   try { root = host.attachShadow({ mode: 'open' }); } catch {}
  }
  root.innerHTML = '<style>.sa-pill{pointer-events:auto;display:inline-flex;align-items:center;gap:9px;height:36px;padding:3px 10px 3px 6px;background:rgba(15,23,42,0.88);backdrop-filter:blur(14px) saturate(180%);border:1px solid rgba(255,255,255,0.15);border-radius:9999px;box-shadow:0 8px 24px -4px rgba(0,0,0,0.4),0 2px 6px rgba(0,0,0,0.25);color:#f8fafc;font-size:13px;font-weight:500;user-select:none;box-sizing:border-box;}.sa-pulse-dot{width:7px;height:7px;border-radius:50%;background:#10b981;flex-shrink:0;}.sa-status-text{white-space:nowrap;line-height:1;}.sa-close-btn{display:flex;align-items:center;justify-content:center;width:20px;height:20px;border-radius:50%;background:rgba(255,255,255,0.08);border:none;color:#94a3b8;cursor:pointer;padding:0;}</style><div class="sa-pill"><span class="sa-pulse-dot"></span><span class="sa-status-text">SuperAgent Working...</span><button class="sa-close-btn" aria-label="Dismiss status" title="Dismiss status">&times;</button></div>';
  const btn = root.querySelector('.sa-close-btn');
  if (btn) btn.addEventListener('click', (e) => { e.stopPropagation(); removePill(); });
  parent.appendChild(host);
 } catch {}
};
if (__MODE__ === 'hide') {
 if (previous && typeof previous.stop === 'function') previous.stop();
 else {
  if (document.title.startsWith(prefix)) document.title = document.title.slice(prefix.length);
  removePill();
 }
 return true;
}
const expiresAt = __EXPIRY__;
if (!Number.isSafeInteger(expiresAt) || expiresAt <= Date.now()) return false;
if (previous && typeof previous.stop === 'function') previous.stop();
let stopped = false; let timer = null; let scheduled = false;
const observer = new MutationObserver(() => {
 if (!scheduled && !stopped) { scheduled = true; queueMicrotask(() => { scheduled = false; apply(); }); }
});
const stop = () => {
 if (stopped) return;
 stopped = true; observer.disconnect();
 if (timer !== null) clearTimeout(timer);
 document.removeEventListener('DOMContentLoaded', bootstrap);
 if (document.title.startsWith(prefix)) document.title = document.title.slice(prefix.length);
 removePill();
 if (window[slot] === state) delete window[slot];
};
const state = { stop, expiresAt };
const apply = () => {
 if (stopped) return;
 if (Date.now() >= expiresAt) return stop();
 const title = document.title || '';
 if (!title.startsWith(prefix)) document.title = prefix + title;
 mountPill();
};
const bootstrap = () => {
 if (stopped) return;
 if (document.head) observer.observe(document.head, { childList: true, subtree: true, characterData: true });
 apply();
};
window[slot] = state;
if (document.head || document.body) bootstrap();
else document.addEventListener('DOMContentLoaded', bootstrap, { once: true });
timer = setTimeout(stop, Math.min(2147483647, Math.max(1, expiresAt - Date.now())));
return true;
})()"##;
    template
        .replace("__SLOT__", &slot_json)
        .replace("__PREFIX__", &prefix_json)
        .replace("__PILL_HOST_ID__", &pill_json)
        .replace("__MODE__", &mode_json)
        .replace("__EXPIRY__", &expiry.to_string())
}

fn cdp_tab_indicator_scripts() -> &'static std::sync::Mutex<std::collections::HashMap<String, String>> {
    static MAP: OnceLock<std::sync::Mutex<std::collections::HashMap<String, String>>> = OnceLock::new();
    MAP.get_or_init(|| std::sync::Mutex::new(std::collections::HashMap::new()))
}

fn show_managed_cdp_tab_indicator(port: u16, tid: &str, expires_at: i64) -> bool {
    if expires_at <= now_ms_i64() {
        return false;
    }
    let Ok((mut client, _, _)) = cdp_page_client(port, Some(tid)) else {
        return false;
    };
    let key = format!("{port}:{tid}");
    let prev = cdp_tab_indicator_scripts().lock().unwrap().remove(&key);
    if let Some(old) = prev {
        if client
            .call(
                "Page.removeScriptToEvaluateOnNewDocument",
                serde_json::json!({"identifier": old}),
            )
            .is_err()
        {
            return false;
        }
    }
    let expr = build_cdp_tab_indicator_js("show", expires_at);
    let Ok(entry) = client.call(
        "Page.addScriptToEvaluateOnNewDocument",
        serde_json::json!({"source": expr}),
    ) else {
        return false;
    };
    let Some(id) = entry.get("identifier").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) else {
        return false;
    };
    cdp_tab_indicator_scripts()
        .lock()
        .unwrap()
        .insert(key, id.to_string());
    let _ = client.call(
        "Runtime.evaluate",
        serde_json::json!({"expression": expr, "returnByValue": true}),
    );
    true
}

fn hide_managed_cdp_tab_indicator(port: u16, tid: &str) {
    let Ok((mut client, _, _)) = cdp_page_client(port, Some(tid)) else {
        return;
    };
    let key = format!("{port}:{tid}");
    let prev = cdp_tab_indicator_scripts().lock().unwrap().remove(&key);
    if let Some(old) = prev {
        let _ = client.call(
            "Page.removeScriptToEvaluateOnNewDocument",
            serde_json::json!({"identifier": old}),
        );
    }
    let expr = build_cdp_tab_indicator_js("hide", 0);
    let _ = client.call(
        "Runtime.evaluate",
        serde_json::json!({"expression": expr, "returnByValue": true}),
    );
}

struct CdpCrossProcessLock {
    lock_dir: PathBuf,
}

impl Drop for CdpCrossProcessLock {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.lock_dir);
    }
}

fn cdp_coord_acquire_cross_process_lock(key: &str, wait_ms: u64) -> Result<CdpCrossProcessLock, String> {
    let locks_root = cdp_coord_dir().join("locks");
    std::fs::create_dir_all(&locks_root).map_err(|e| format!("Failed creating CDP locks dir: {e}"))?;
    let lock_dir = locks_root.join(format!("{key}.lock"));
    let deadline = std::time::Instant::now() + std::time::Duration::from_millis(wait_ms.min(120_000));
    loop {
        match std::fs::create_dir(&lock_dir) {
            Ok(()) => {
                let meta = serde_json::json!({
                    "pid": std::process::id(),
                    "at": now_ms_i64(),
                });
                let _ = std::fs::write(lock_dir.join("owner.json"), meta.to_string());
                return Ok(CdpCrossProcessLock { lock_dir });
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                // Reclaim stale lock directory older than 120s.
                let stale = std::fs::metadata(&lock_dir)
                    .and_then(|m| m.modified())
                    .ok()
                    .and_then(|t| t.elapsed().ok())
                    .map(|d| d.as_secs() > 120)
                    .unwrap_or(false);
                if stale {
                    let _ = std::fs::remove_dir_all(&lock_dir);
                    continue;
                }
                if std::time::Instant::now() >= deadline {
                    return Err("CDP target lock wait timed out.".to_string());
                }
                std::thread::sleep(std::time::Duration::from_millis(20));
            }
            Err(e) => return Err(format!("Failed acquiring CDP target lock: {e}")),
        }
    }
}

fn cdp_coord_lock() -> &'static std::sync::Mutex<()> {
    static LOCK: OnceLock<std::sync::Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| std::sync::Mutex::new(()))
}

fn cdp_coord_key(port: u16, target_id: &str) -> String {
    use sha2::{Digest, Sha256};
    let d = Sha256::digest(format!("{}:{}", port, target_id).as_bytes());
    d.iter().map(|b| format!("{:02x}", b)).collect()
}

fn cdp_coord_file(key: &str) -> PathBuf {
    cdp_coord_dir().join("owners").join(format!("{}.json", key))
}

fn cdp_coord_audit(event: &str, key: &str, actor: Option<&str>) {
    let dir = cdp_coord_dir();
    let _ = std::fs::create_dir_all(&dir);
    let line = serde_json::json!({
        "time": ms_to_iso8601(now_ms_i64()),
        "event": event,
        "key": key.chars().take(16).collect::<String>(),
        "actor": actor.unwrap_or("legacy"),
    });
    if let Ok(mut f) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(dir.join("events.jsonl"))
    {
        use std::io::Write as _;
        let _ = writeln!(f, "{}", line.to_string());
    }
}

fn cdp_coord_validate(port: u16, target_id: &str) -> Result<(), String> {
    if port < 1024 {
        return Err("Invalid CDP port.".to_string());
    }
    let ok = !target_id.is_empty()
        && target_id.len() <= 128
        && target_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-');
    if !ok {
        return Err("CDP targetId must be explicit and valid.".to_string());
    }
    Ok(())
}

fn cdp_coord_valid_agent(agent: &str) -> Result<(), String> {
    let bad = ["__proto__", "constructor", "prototype"].contains(&agent);
    let ok = !bad
        && !agent.is_empty()
        && agent.len() <= 96
        && agent
            .bytes()
            .enumerate()
            .all(|(i, b)| {
                if i == 0 {
                    b.is_ascii_alphanumeric()
                } else {
                    b.is_ascii_alphanumeric() || b"_.:@-".contains(&b)
                }
            });
    if !ok {
        return Err("Invalid CDP agentId.".to_string());
    }
    Ok(())
}

pub(crate) fn cdp_coord_sha_hex(text: &str) -> String {
    use sha2::{Digest, Sha256};
    let d = Sha256::digest(text.as_bytes());
    d.iter().map(|b| format!("{:02x}", b)).collect()
}

fn cdp_coord_valid_capability(supplied: Option<&str>, hash_hex: &str) -> bool {
    let Some(supplied) = supplied else {
        return false;
    };
    if supplied.is_empty()
        || hash_hex.len() != 64
        || !hash_hex.bytes().all(|b| b.is_ascii_hexdigit())
    {
        return false;
    }
    let expected = cdp_coord_sha_hex(supplied);
    let a = expected.to_lowercase();
    let b = hash_hex.to_lowercase();
    let mut diff: u8 = 0;
    for (x, y) in a.bytes().zip(b.bytes()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn cdp_coord_issue_token() -> String {
    use base64::{engine::general_purpose::STANDARD, Engine as _};
    let bytes = rand_bytes(32);
    STANDARD
        .encode(&bytes)
        .replace('+', "-")
        .replace('/', "_")
        .trim_end_matches('=')
        .to_string()
}

fn cdp_coord_load(key: &str) -> Result<Option<Value>, String> {
    let path = cdp_coord_file(key);
    if !path.exists() {
        return Ok(None);
    }
    let text = std::fs::read_to_string(&path)
        .map_err(|_| "Corrupt CDP owner state: access denied until repaired.".to_string())?;
    let data: Value = serde_json::from_str(&text)
        .map_err(|_| "Corrupt CDP owner state: access denied until repaired.".to_string())?;
    let valid = data.get("key").and_then(|v| v.as_str()) == Some(key)
        && data.get("expiresAt").and_then(|v| v.as_f64()).map(|f| f.is_finite()).unwrap_or(false)
        && data.get("agentId").map(|v| v.is_string()).unwrap_or(false)
        && data.get("tokenHash").map(|v| v.is_string()).unwrap_or(false);
    if !valid {
        return Err("Corrupt CDP owner state: access denied until repaired.".to_string());
    }
    Ok(Some(data))
}

fn cdp_coord_save(session: &Value) -> Result<(), String> {
    let key = session
        .get("key")
        .and_then(|v| v.as_str())
        .ok_or_else(|| "Invalid CDP lease metadata.".to_string())?;
    let owners = cdp_coord_dir().join("owners");
    std::fs::create_dir_all(&owners).map_err(|e| e.to_string())?;
    let tmp = owners.join(format!("{}.{}.tmp", key, now_ms_i64()));
    std::fs::write(&tmp, session.to_string()).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, cdp_coord_file(key)).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(
            cdp_coord_file(key),
            std::fs::Permissions::from_mode(0o600),
        );
    }
    Ok(())
}

fn cdp_coord_auth(
    session: &Value,
    agent_id: Option<&str>,
    token: Option<&str>,
    owner_only: bool,
) -> Result<String, String> {
    let now = now_ms_i64();
    if session.get("expiresAt").and_then(|v| v.as_i64()).unwrap_or(0) <= now {
        return Err("CDP session expired.".to_string());
    }
    let Some(agent) = agent_id.filter(|s| !s.is_empty()) else {
        return Err("CDP target claimed: valid agentId AND sessionToken required.".to_string());
    };
    let owner_agent = session.get("agentId").and_then(|v| v.as_str()).unwrap_or("");
    let token_hash = session.get("tokenHash").and_then(|v| v.as_str()).unwrap_or("");
    if owner_agent == agent && cdp_coord_valid_capability(token, token_hash) {
        return Ok("owner".to_string());
    }
    let is_shared = session.get("mode").and_then(|v| v.as_str()) == Some("shared");
    if !owner_only && is_shared {
        if let Some(member) = session.pointer(&format!("/members/{}", agent)) {
            let member_exp = member
                .get("expiresAt")
                .and_then(|v| v.as_i64())
                .unwrap_or_else(|| session.get("expiresAt").and_then(|v| v.as_i64()).unwrap_or(0));
            let member_hash = member.get("tokenHash").and_then(|v| v.as_str()).unwrap_or("");
            if member_exp > now && cdp_coord_valid_capability(token, member_hash) {
                return Ok(member
                    .get("role")
                    .and_then(|v| v.as_str())
                    .unwrap_or("observer")
                    .to_string());
            }
        }
    }
    Err("CDP target claimed: valid agentId AND sessionToken required.".to_string())
}

fn cdp_coord_public(session: &Value) -> Value {
    let now = now_ms_i64();
    let shared = session.get("mode").and_then(|v| v.as_str()) == Some("shared");
    let mut participants: Vec<Value> = vec![serde_json::json!({
        "agentId": session.get("agentId").cloned().unwrap_or(Value::Null),
        "role": "owner",
        "joinedAt": session.get("claimedAt").cloned().unwrap_or(Value::Null),
    })];
    if shared {
        if let Some(members) = session.get("members").and_then(|v| v.as_object()) {
            let session_exp = session.get("expiresAt").and_then(|v| v.as_i64()).unwrap_or(0);
            for (agent_id, member) in members {
                let exp = member
                    .get("expiresAt")
                    .and_then(|v| v.as_i64())
                    .unwrap_or(session_exp);
                if exp > now {
                    participants.push(serde_json::json!({
                        "agentId": agent_id,
                        "role": member.get("role").cloned().unwrap_or(Value::String("observer".to_string())),
                        "joinedAt": member.get("joinedAt").cloned().unwrap_or(Value::Null),
                    }));
                }
            }
        }
    }
    let mut out = serde_json::json!({
        "key": session.get("key").cloned().unwrap_or(Value::Null),
        "port": session.get("port").cloned().unwrap_or(Value::Null),
        "targetId": session.get("targetId").cloned().unwrap_or(Value::Null),
        "agentId": session.get("agentId").cloned().unwrap_or(Value::Null),
        "claimedAt": session.get("claimedAt").cloned().unwrap_or(Value::Null),
        "expiresAt": session.get("expiresAt").cloned().unwrap_or(Value::Null),
        "generation": session.get("generation").cloned().unwrap_or(Value::Null),
        "mode": if shared { "shared" } else { "isolated" },
        "revision": session.get("revision").and_then(|v| v.as_i64()).unwrap_or(0),
        "paused": session.get("paused") == Some(&Value::Bool(true)),
        "participants": participants,
    });
    if session.get("paused") == Some(&Value::Bool(true)) {
        if let Some(pa) = session.get("pausedAt") {
            if let Some(obj) = out.as_object_mut() {
                obj.insert("pausedAt".to_string(), pa.clone());
            }
        }
    }
    out
}

const CDP_COORD_TTL_MS: i64 = 300_000;
const CDP_COORD_MEMBER_TTL_MS: i64 = 120_000;

fn cdp_coord_claim(
    port: u16,
    target_id: &str,
    agent_id: &str,
    session_token: Option<&str>,
) -> Result<Value, String> {
    cdp_coord_valid_agent(agent_id)?;
    cdp_coord_validate(port, target_id)?;
    let _guard = cdp_coord_lock().lock().unwrap();
    let key = cdp_coord_key(port, target_id);
    let _xproc = cdp_coord_acquire_cross_process_lock(&key, 8_000)?;
    let now = now_ms_i64();
    if let Some(previous) = cdp_coord_load(&key)? {
        let prev_exp = previous.get("expiresAt").and_then(|v| v.as_i64()).unwrap_or(0);
        if prev_exp > now {
            cdp_coord_auth(&previous, Some(agent_id), session_token, true)?;
            let mut next = previous.clone();
            next["expiresAt"] = Value::Number((now + CDP_COORD_TTL_MS).into());
            cdp_coord_save(&next)?;
            cdp_coord_audit("renew", &key, Some(agent_id));
            let mut out = cdp_coord_public(&next).as_object().cloned().unwrap_or_default();
            out.insert(
                "sessionToken".to_string(),
                Value::String(session_token.unwrap_or("").to_string()),
            );
            return Ok(Value::Object(out));
        }
    }
    let token = cdp_coord_issue_token();
    let session = serde_json::json!({
        "key": key,
        "port": port,
        "targetId": target_id,
        "agentId": agent_id,
        "claimedAt": now,
        "expiresAt": now + CDP_COORD_TTL_MS,
        "tokenHash": cdp_coord_sha_hex(&token),
        "generation": sa_uuid(),
        "revision": 0,
    });
    cdp_coord_save(&session)?;
    cdp_coord_audit(
        if cdp_coord_load(&key).ok().flatten().is_some() {
            "reclaim_expired"
        } else {
            "claim"
        },
        &key,
        Some(agent_id),
    );
    let mut out = cdp_coord_public(&session).as_object().cloned().unwrap_or_default();
    out.insert("sessionToken".to_string(), Value::String(token));
    Ok(Value::Object(out))
}

fn cdp_coord_release(
    port: u16,
    target_id: &str,
    agent_id: &str,
    session_token: Option<&str>,
) -> Result<(), String> {
    cdp_coord_valid_agent(agent_id)?;
    cdp_coord_validate(port, target_id)?;
    let _guard = cdp_coord_lock().lock().unwrap();
    let key = cdp_coord_key(port, target_id);
    let _xproc = cdp_coord_acquire_cross_process_lock(&key, 8_000)?;
    if let Some(session) = cdp_coord_load(&key)? {
        let exp = session.get("expiresAt").and_then(|v| v.as_i64()).unwrap_or(0);
        if exp > now_ms_i64() {
            cdp_coord_auth(&session, Some(agent_id), session_token, true)?;
        }
    }
    let _ = std::fs::remove_file(cdp_coord_file(&key));
    cdp_coord_audit("release", &key, Some(agent_id));
    Ok(())
}

fn cdp_coord_rebind(
    port: u16,
    previous_target_id: &str,
    next_target_id: &str,
    agent_id: &str,
    session_token: &str,
) -> Result<Value, String> {
    cdp_coord_validate(port, previous_target_id)?;
    cdp_coord_validate(port, next_target_id)?;
    cdp_coord_valid_agent(agent_id)?;
    if previous_target_id == next_target_id {
        return Err("New target must differ from the previous target.".to_string());
    }
    let old_key = cdp_coord_key(port, previous_target_id);
    let previous = {
        let _guard = cdp_coord_lock().lock().unwrap();
        let prev = cdp_coord_load(&old_key)?;
        let Some(prev) = prev else {
            return Err("Old CDP lease has expired. Claim the new target explicitly.".to_string());
        };
        if prev.get("expiresAt").and_then(|v| v.as_i64()).unwrap_or(0) <= now_ms_i64() {
            return Err("Old CDP lease has expired. Claim the new target explicitly.".to_string());
        }
        cdp_coord_auth(&prev, Some(agent_id), Some(session_token), true)?;
        prev
    };
    let _ = &previous;
    let next = cdp_coord_claim(port, next_target_id, agent_id, None)?;
    let _ = std::fs::remove_file(cdp_coord_file(&old_key));
    cdp_coord_audit("rebind", &old_key, Some(agent_id));
    Ok(next)
}

fn cdp_coord_load_required(port: u16, target_id: &str) -> Result<Value, String> {
    let key = cdp_coord_key(port, target_id);
    cdp_coord_load(&key)?.ok_or_else(|| "CDP tab not claimed.".to_string())
}

fn cdp_coord_set_sharing(
    port: u16,
    target_id: &str,
    agent_id: &str,
    session_token: &str,
    enabled: bool,
) -> Result<Value, String> {
    cdp_coord_valid_agent(agent_id)?;
    cdp_coord_validate(port, target_id)?;
    let _guard = cdp_coord_lock().lock().unwrap();
    let key = cdp_coord_key(port, target_id);
    let Some(s) = cdp_coord_load(&key)? else {
        return Err("Claim the CDP target before sharing.".to_string());
    };
    cdp_coord_auth(&s, Some(agent_id), Some(session_token), true)?;
    let mut next = s.clone();
    if let Some(obj) = next.as_object_mut() {
        if enabled {
            obj.insert("mode".to_string(), Value::String("shared".to_string()));
            obj.entry("members".to_string())
                .or_insert_with(|| serde_json::json!({}));
            obj.entry("invitations".to_string())
                .or_insert_with(|| serde_json::json!({}));
        } else {
            obj.remove("mode");
            obj.remove("members");
            obj.remove("invitations");
        }
    }
    cdp_coord_save(&next)?;
    cdp_coord_audit(
        if enabled { "share_enabled" } else { "share_disabled" },
        &key,
        Some(agent_id),
    );
    Ok(cdp_coord_public(&next))
}

fn cdp_coord_invite(
    port: u16,
    target_id: &str,
    owner_id: &str,
    owner_token: &str,
    member_id: &str,
    role: &str,
) -> Result<Value, String> {
    cdp_coord_valid_agent(owner_id)?;
    cdp_coord_valid_agent(member_id)?;
    if role != "observer" && role != "contributor" {
        return Err("Invalid shared tab role.".to_string());
    }
    cdp_coord_validate(port, target_id)?;
    let _guard = cdp_coord_lock().lock().unwrap();
    let key = cdp_coord_key(port, target_id);
    let mut s = cdp_coord_load_required(port, target_id)?;
    cdp_coord_auth(&s, Some(owner_id), Some(owner_token), true)?;
    if s.get("mode").and_then(|v| v.as_str()) != Some("shared") {
        return Err("Enable shared mode first.".to_string());
    }
    let owner_agent = s.get("agentId").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let members_empty = s.get("members").map(|v| !v.is_object()).unwrap_or(true);
    let already = member_id == owner_agent
        || s.pointer(&format!("/members/{}", member_id)).is_some();
    if already {
        return Err("Agent already owns or joined the tab.".to_string());
    }
    let _ = members_empty;
    let now = now_ms_i64();
    // Prune expired invitations.
    if let Some(invs) = s.get("invitations").and_then(|v| v.as_object()).cloned() {
        let mut kept = Map::new();
        for (k2, v2) in invs {
            if v2.get("expiresAt").and_then(|v| v.as_i64()).unwrap_or(0) > now {
                kept.insert(k2, v2);
            }
        }
        s["invitations"] = Value::Object(kept);
    }
    let member_count = s.get("members").and_then(|v| v.as_object()).map(|o| o.len()).unwrap_or(0);
    let invite_count = s
        .get("invitations")
        .and_then(|v| v.as_object())
        .map(|o| o.len())
        .unwrap_or(0);
    if member_count >= 12 || invite_count >= 12 {
        return Err("Shared tab participant/invitation limit reached.".to_string());
    }
    let invitation_token = cdp_coord_issue_token();
    let invite_id = sa_uuid();
    let session_exp = s.get("expiresAt").and_then(|v| v.as_i64()).unwrap_or(0);
    let expires_at = session_exp.min(now + 120_000);
    if let Some(obj) = s.as_object_mut() {
        let invs = obj
            .entry("invitations".to_string())
            .or_insert_with(|| serde_json::json!({}));
        if let Some(imap) = invs.as_object_mut() {
            imap.insert(
                invite_id.clone(),
                serde_json::json!({
                    "agentId": member_id,
                    "role": role,
                    "tokenHash": cdp_coord_sha_hex(&invitation_token),
                    "expiresAt": expires_at,
                }),
            );
        }
    }
    cdp_coord_save(&s)?;
    cdp_coord_audit(&format!("invite_{}", role), &key, Some(owner_id));
    Ok(serde_json::json!({
        "inviteId": invite_id,
        "invitationToken": invitation_token,
        "expiresAt": expires_at,
        "agentId": member_id,
        "role": role,
    }))
}

fn cdp_coord_join(
    port: u16,
    target_id: &str,
    agent_id: &str,
    invite_id: &str,
    invitation_token: &str,
) -> Result<Value, String> {
    cdp_coord_valid_agent(agent_id)?;
    cdp_coord_validate(port, target_id)?;
    let _guard = cdp_coord_lock().lock().unwrap();
    let key = cdp_coord_key(port, target_id);
    let mut s = cdp_coord_load(&key)?.ok_or_else(|| "No active shared CDP session.".to_string())?;
    let now = now_ms_i64();
    if s.get("mode").and_then(|v| v.as_str()) != Some("shared")
        || s.get("expiresAt").and_then(|v| v.as_i64()).unwrap_or(0) <= now
    {
        return Err("No active shared CDP session.".to_string());
    }
    let invitation = s
        .pointer(&format!("/invitations/{}", invite_id))
        .cloned()
        .ok_or_else(|| "Invalid or expired shared tab invitation.".to_string())?;
    let inv_agent = invitation.get("agentId").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let inv_role = invitation.get("role").and_then(|v| v.as_str()).unwrap_or("observer").to_string();
    let inv_hash = invitation.get("tokenHash").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let inv_exp = invitation.get("expiresAt").and_then(|v| v.as_i64()).unwrap_or(0);
    if inv_agent != agent_id || inv_exp <= now || !cdp_coord_valid_capability(Some(invitation_token), &inv_hash) {
        return Err("Invalid or expired shared tab invitation.".to_string());
    }
    if s.pointer(&format!("/members/{}", agent_id)).is_some() {
        return Err("Agent already joined this tab.".to_string());
    }
    let member_token = cdp_coord_issue_token();
    let session_exp = s.get("expiresAt").and_then(|v| v.as_i64()).unwrap_or(0);
    if let Some(obj) = s.as_object_mut() {
        let members = obj
            .entry("members".to_string())
            .or_insert_with(|| serde_json::json!({}));
        if let Some(mmap) = members.as_object_mut() {
            mmap.insert(
                agent_id.to_string(),
                serde_json::json!({
                    "role": inv_role,
                    "tokenHash": cdp_coord_sha_hex(&member_token),
                    "joinedAt": now,
                    "expiresAt": session_exp.min(now + CDP_COORD_MEMBER_TTL_MS),
                }),
            );
        }
        if let Some(invs) = obj.get_mut("invitations").and_then(|v| v.as_object_mut()) {
            invs.remove(invite_id);
        }
    }
    cdp_coord_save(&s)?;
    cdp_coord_audit(&format!("join_{}", inv_role), &key, Some(agent_id));
    let mut out = cdp_coord_public(&s).as_object().cloned().unwrap_or_default();
    out.insert("sessionToken".to_string(), Value::String(member_token));
    out.insert("role".to_string(), Value::String(inv_role));
    Ok(Value::Object(out))
}

fn cdp_coord_leave(
    port: u16,
    target_id: &str,
    agent_id: &str,
    session_token: &str,
) -> Result<(), String> {
    cdp_coord_valid_agent(agent_id)?;
    cdp_coord_validate(port, target_id)?;
    let _guard = cdp_coord_lock().lock().unwrap();
    let key = cdp_coord_key(port, target_id);
    let mut s = cdp_coord_load(&key)?.ok_or_else(|| "Agent is not a shared tab participant.".to_string())?;
    if s.get("mode").and_then(|v| v.as_str()) != Some("shared")
        || s.pointer(&format!("/members/{}", agent_id)).is_none()
    {
        return Err("Agent is not a shared tab participant.".to_string());
    }
    cdp_coord_auth(&s, Some(agent_id), Some(session_token), false)?;
    if let Some(obj) = s.as_object_mut() {
        if let Some(mmap) = obj.get_mut("members").and_then(|v| v.as_object_mut()) {
            mmap.remove(agent_id);
        }
    }
    cdp_coord_save(&s)?;
    cdp_coord_audit("leave", &key, Some(agent_id));
    Ok(())
}

fn cdp_coord_revoke(
    port: u16,
    target_id: &str,
    owner_id: &str,
    owner_token: &str,
    member_id: &str,
) -> Result<Value, String> {
    cdp_coord_valid_agent(member_id)?;
    cdp_coord_validate(port, target_id)?;
    let _guard = cdp_coord_lock().lock().unwrap();
    let key = cdp_coord_key(port, target_id);
    let mut s = cdp_coord_load(&key)?.ok_or_else(|| "No active shared CDP session.".to_string())?;
    if s.get("mode").and_then(|v| v.as_str()) != Some("shared") {
        return Err("No active shared CDP session.".to_string());
    }
    cdp_coord_auth(&s, Some(owner_id), Some(owner_token), true)?;
    if s.pointer(&format!("/members/{}", member_id)).is_none() {
        return Err("Agent is not joined.".to_string());
    }
    if let Some(obj) = s.as_object_mut() {
        if let Some(mmap) = obj.get_mut("members").and_then(|v| v.as_object_mut()) {
            mmap.remove(member_id);
        }
    }
    cdp_coord_save(&s)?;
    cdp_coord_audit("revoke", &key, Some(owner_id));
    Ok(cdp_coord_public(&s))
}

fn cdp_coord_handover(
    port: u16,
    target_id: &str,
    owner_id: &str,
    owner_token: &str,
    member_id: &str,
) -> Result<Value, String> {
    cdp_coord_valid_agent(member_id)?;
    cdp_coord_validate(port, target_id)?;
    let _guard = cdp_coord_lock().lock().unwrap();
    let key = cdp_coord_key(port, target_id);
    let mut s = cdp_coord_load(&key)?.ok_or_else(|| "No active shared CDP session.".to_string())?;
    if s.get("mode").and_then(|v| v.as_str()) != Some("shared") {
        return Err("No active shared CDP session.".to_string());
    }
    cdp_coord_auth(&s, Some(owner_id), Some(owner_token), true)?;
    let target_member = s
        .pointer(&format!("/members/{}", member_id))
        .cloned()
        .ok_or_else(|| "Handover requires a joined contributor.".to_string())?;
    if target_member.get("role").and_then(|v| v.as_str()) != Some("contributor") {
        return Err("Handover requires a joined contributor.".to_string());
    }
    let member_hash = target_member
        .get("tokenHash")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    if let Some(obj) = s.as_object_mut() {
        if let Some(mmap) = obj.get_mut("members").and_then(|v| v.as_object_mut()) {
            mmap.remove(member_id);
        }
        obj.insert("agentId".to_string(), Value::String(member_id.to_string()));
        obj.insert("tokenHash".to_string(), Value::String(member_hash));
        obj.insert("invitations".to_string(), serde_json::json!({}));
        obj.insert(
            "claimedAt".to_string(),
            Value::Number(now_ms_i64().into()),
        );
        obj.insert(
            "generation".to_string(),
            Value::String(sa_uuid()),
        );
    }
    cdp_coord_save(&s)?;
    cdp_coord_audit("handover", &key, Some(owner_id));
    Ok(cdp_coord_public(&s))
}

fn cdp_coord_heartbeat(
    port: u16,
    target_id: &str,
    agent_id: &str,
    session_token: &str,
) -> Result<Value, String> {
    cdp_coord_valid_agent(agent_id)?;
    cdp_coord_validate(port, target_id)?;
    let _guard = cdp_coord_lock().lock().unwrap();
    let key = cdp_coord_key(port, target_id);
    let mut s = cdp_coord_load(&key)?.ok_or_else(|| "CDP claim required.".to_string())?;
    let role = cdp_coord_auth(&s, Some(agent_id), Some(session_token), false)?;
    let now = now_ms_i64();
    let expires_at = if role == "owner" {
        let v = now + CDP_COORD_TTL_MS;
        s["expiresAt"] = Value::Number(v.into());
        v
    } else {
        let session_exp = s.get("expiresAt").and_then(|v| v.as_i64()).unwrap_or(0);
        let v = session_exp.min(now + CDP_COORD_MEMBER_TTL_MS);
        if let Some(obj) = s.as_object_mut() {
            if let Some(mmap) = obj.get_mut("members").and_then(|x| x.as_object_mut()) {
                if let Some(member) = mmap.get_mut(agent_id) {
                    member["expiresAt"] = Value::Number(v.into());
                }
            }
        }
        v
    };
    cdp_coord_save(&s)?;
    cdp_coord_audit(&format!("heartbeat_{}", role), &key, Some(agent_id));
    Ok(serde_json::json!({
        "agentId": agent_id,
        "role": role,
        "expiresAt": expires_at,
    }))
}

fn cdp_coord_assert_frame_allowed(
    port: u16,
    target_id: &str,
    agent_id: Option<&str>,
    session_token: Option<&str>,
) -> Result<(), String> {
    let key = cdp_coord_key(port, target_id);
    let session = {
        let _guard = cdp_coord_lock().lock().unwrap();
        cdp_coord_load(&key)?
    };
    let Some(s) = session else {
        return Ok(());
    };
    if s.get("expiresAt").and_then(|v| v.as_i64()).unwrap_or(0) <= now_ms_i64() {
        return Ok(());
    }
    if s.get("paused") == Some(&Value::Bool(true)) {
        cdp_coord_audit("write_denied_paused", &key, agent_id);
        return Err("Target is paused by owner; frame write action denied.".to_string());
    }
    if agent_id.is_some() || session_token.is_some() {
        if let Err(e) = cdp_coord_auth(&s, agent_id, session_token, true) {
            cdp_coord_audit("write_denied_observer", &key, agent_id);
            return Err(e);
        }
    }
    Ok(())
}

fn cdp_coord_pause(
    port: u16,
    target_id: &str,
    agent_id: &str,
    session_token: &str,
) -> Result<Value, String> {
    cdp_coord_valid_agent(agent_id)?;
    cdp_coord_validate(port, target_id)?;
    let _guard = cdp_coord_lock().lock().unwrap();
    let key = cdp_coord_key(port, target_id);
    let s = cdp_coord_load(&key)?.ok_or_else(|| "Pause requires an active CDP claim.".to_string())?;
    if s.get("expiresAt").and_then(|v| v.as_i64()).unwrap_or(0) <= now_ms_i64() {
        return Err("Pause requires an active CDP claim.".to_string());
    }
    cdp_coord_auth(&s, Some(agent_id), Some(session_token), true)?;
    if s.get("paused") == Some(&Value::Bool(true)) {
        return Ok(cdp_coord_public(&s));
    }
    let mut next = s.clone();
    let rev = next.get("revision").and_then(|v| v.as_i64()).unwrap_or(0) + 1;
    if let Some(obj) = next.as_object_mut() {
        obj.insert("paused".to_string(), Value::Bool(true));
        obj.insert(
            "pausedAt".to_string(),
            Value::Number(now_ms_i64().into()),
        );
        obj.insert("revision".to_string(), Value::Number(rev.into()));
    }
    cdp_coord_save(&next)?;
    cdp_coord_audit("paused_by_owner", &key, Some(agent_id));
    Ok(cdp_coord_public(&next))
}

fn cdp_coord_resume(
    port: u16,
    target_id: &str,
    agent_id: &str,
    session_token: &str,
    expected_revision: Option<i64>,
    verify_fresh: &dyn Fn() -> Result<bool, String>,
) -> Result<Value, String> {
    cdp_coord_valid_agent(agent_id)?;
    let Some(expected_revision) = expected_revision else {
        return Err("Resume requires a fresh target snapshot and expectedRevision.".to_string());
    };
    if expected_revision < 0 {
        return Err("Resume requires a fresh target snapshot and expectedRevision.".to_string());
    }
    cdp_coord_validate(port, target_id)?;
    let _guard = cdp_coord_lock().lock().unwrap();
    let key = cdp_coord_key(port, target_id);
    let s = cdp_coord_load(&key)?.ok_or_else(|| "Resume requires an active CDP claim.".to_string())?;
    if s.get("expiresAt").and_then(|v| v.as_i64()).unwrap_or(0) <= now_ms_i64() {
        return Err("Resume requires an active CDP claim.".to_string());
    }
    cdp_coord_auth(&s, Some(agent_id), Some(session_token), true)?;
    if s.get("paused") != Some(&Value::Bool(true)) {
        return Err("Target is not paused.".to_string());
    }
    if s.get("revision").and_then(|v| v.as_i64()).unwrap_or(0) != expected_revision {
        return Err("CDP stale revision: refresh snapshot before resuming.".to_string());
    }
    if !verify_fresh()? {
        return Err("Resume target document cannot be verified; leave agent paused.".to_string());
    }
    let mut next = s.clone();
    let rev = next.get("revision").and_then(|v| v.as_i64()).unwrap_or(0) + 1;
    if let Some(obj) = next.as_object_mut() {
        obj.insert("paused".to_string(), Value::Bool(false));
        obj.remove("pausedAt");
        obj.insert("generation".to_string(), Value::String(sa_uuid()));
        obj.insert("revision".to_string(), Value::Number(rev.into()));
    }
    cdp_coord_save(&next)?;
    cdp_coord_audit("resumed_by_owner", &key, Some(agent_id));
    Ok(cdp_coord_public(&next))
}

fn cdp_coord_participation(
    port: u16,
    target_id: &str,
    agent_id: &str,
    session_token: &str,
) -> Result<Value, String> {
    cdp_coord_valid_agent(agent_id)?;
    cdp_coord_validate(port, target_id)?;
    let _guard = cdp_coord_lock().lock().unwrap();
    let key = cdp_coord_key(port, target_id);
    let s = cdp_coord_load(&key)?.ok_or_else(|| "CDP session not active.".to_string())?;
    if s.get("expiresAt").and_then(|v| v.as_i64()).unwrap_or(0) <= now_ms_i64() {
        return Err("CDP session not active.".to_string());
    }
    cdp_coord_auth(&s, Some(agent_id), Some(session_token), false)?;
    Ok(cdp_coord_public(&s))
}

fn cdp_coord_list() -> Result<Vec<Value>, String> {
    let owners = cdp_coord_dir().join("owners");
    let rd = match std::fs::read_dir(&owners) {
        Ok(r) => r,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(e.to_string()),
    };
    let now = now_ms_i64();
    let mut out: Vec<Value> = Vec::new();
    for entry in rd.filter_map(|e| e.ok()) {
        let name = entry.file_name().to_string_lossy().into_owned();
        let valid_name = name.len() == 69
            && name.ends_with(".json")
            && name[..64].bytes().all(|b| b.is_ascii_hexdigit() && !(b >= b'A' && b <= b'F'));
        if !valid_name {
            continue;
        }
        let key = &name[..64];
        if let Some(session) = cdp_coord_load(key)? {
            if session.get("expiresAt").and_then(|v| v.as_i64()).unwrap_or(0) > now {
                out.push(cdp_coord_public(&session));
            }
        }
    }
    Ok(out)
}

fn cdp_coord_activity(sessions: &[Value]) -> Vec<Value> {
    const ALLOWED: &[&str] = &[
        "claim", "renew", "release", "rebind", "share_enabled", "share_disabled", "join",
        "leave", "revoke", "handover", "write_success", "write_failed",
        "write_denied_observer", "write_denied_paused", "paused_by_owner", "resumed_by_owner",
    ];
    if sessions.is_empty() {
        return Vec::new();
    }
    let mut by_key16: std::collections::HashMap<String, Value> = std::collections::HashMap::new();
    for s in sessions {
        if let Some(k) = s.get("key").and_then(|v| v.as_str()) {
            by_key16.insert(k.chars().take(16).collect(), s.clone());
        }
    }
    let path = cdp_coord_dir().join("events.jsonl");
    let Ok(text) = std::fs::read_to_string(&path) else {
        return Vec::new();
    };
    let now = now_ms_i64();
    let mut recent: Vec<Value> = Vec::new();
    let lines: Vec<&str> = text.lines().collect();
    let mut i = lines.len();
    while i > 0 && recent.len() < 32 {
        i -= 1;
        let Ok(raw) = serde_json::from_str::<Value>(lines[i]) else {
            continue;
        };
        let Some(key16) = raw.get("key").and_then(|v| v.as_str()) else {
            continue;
        };
        let Some(event) = raw.get("event").and_then(|v| v.as_str()) else {
            continue;
        };
        if !ALLOWED.contains(&event) {
            continue;
        }
        let Some(session) = by_key16.get(key16) else {
            continue;
        };
        let Some(actor) = raw.get("actor").and_then(|v| v.as_str()) else {
            continue;
        };
        let is_participant = session
            .get("participants")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .any(|p| p.get("agentId").and_then(|v| v.as_str()) == Some(actor))
            })
            .unwrap_or(false);
        if !is_participant {
            continue;
        }
        let time_text = raw.get("time").and_then(|v| v.as_str()).unwrap_or("");
        let at = iso_to_ms(time_text).unwrap_or(0);
        let claimed_at = session.get("claimedAt").and_then(|v| v.as_i64()).unwrap_or(0);
        if at == 0 || at > now + 10_000 || at < now - 3_600_000 || at < claimed_at - 1000 {
            continue;
        }
        recent.push(serde_json::json!({
            "port": session.get("port").cloned().unwrap_or(Value::Null),
            "targetId": session.get("targetId").cloned().unwrap_or(Value::Null),
            "actor": actor,
            "event": event,
            "at": at,
        }));
    }
    recent
}

fn iso_to_ms(text: &str) -> Option<i64> {
    // Handles the ms_to_iso8601 output shape (and TS Date.toISOString()).
    let bytes = text.as_bytes();
    if bytes.len() < 20 {
        return None;
    }
    let num = |a: usize, b: usize| -> Option<i64> { text.get(a..b)?.parse::<i64>().ok() };
    let year = num(0, 4)?;
    let month = num(5, 7)?;
    let day = num(8, 10)?;
    let hh = num(11, 13)?;
    let mm = num(14, 16)?;
    let ss = num(17, 19)?;
    let milli: i64 = if bytes.len() > 20 && bytes.get(19) == Some(&b'.') {
        let frac: String = text[20..]
            .chars()
            .take_while(|c| c.is_ascii_digit())
            .collect();
        let mut padded = frac.clone();
        while padded.len() < 3 {
            padded.push('0');
        }
        padded[..3].parse::<i64>().unwrap_or(0)
    } else {
        0
    };
    // days from civil (Howard Hinnant inverse)
    let y_adj = if month <= 2 { year - 1 } else { year };
    let era = if y_adj >= 0 { y_adj } else { y_adj - 399 } / 400;
    let yoe = y_adj - era * 400;
    let mp = if month > 2 { month - 3 } else { month + 9 };
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146097 + doe - 719468;
    Some((((days * 24 + hh) * 60 + mm) * 60 + ss) * 1000 + milli)
}

fn cdp_cursor_presence_dir() -> PathBuf {
    cdp_coord_dir().join("gateway").join("cursor-presence")
}

fn cdp_cursor_presence_file(port: u16, target_id: &str, actor_id: &str) -> PathBuf {
    cdp_cursor_presence_dir().join(format!(
        "{}.json",
        cdp_coord_sha_hex(&format!("{port}:{target_id}:{actor_id}"))
    ))
}

fn cdp_cursor_presence_valid_id(id: &str) -> bool {
    let bytes = id.as_bytes();
    if bytes.is_empty() || bytes.len() > 96 || !bytes[0].is_ascii_alphanumeric() {
        return false;
    }
    bytes
        .iter()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b':' | b'@' | b'-'))
}

fn cdp_cursor_presence_valid(event: &Value) -> bool {
    let port = event.get("port").and_then(|v| v.as_i64()).unwrap_or(-1);
    let tid = event.get("targetId").and_then(|v| v.as_str()).unwrap_or("");
    let actor = event.get("actorId").and_then(|v| v.as_str()).unwrap_or("");
    let generation = event.get("generation").and_then(|v| v.as_str()).unwrap_or("");
    let kind = event.get("kind").and_then(|v| v.as_str()).unwrap_or("");
    let at = event.get("at").and_then(|v| v.as_i64()).unwrap_or(-1);
    let valid_coord = |k: &str| match event.get(k) {
        None | Some(Value::Null) => true,
        Some(v) => v
            .as_f64()
            .map(|f| f.is_finite() && f.abs() <= 100_000.0)
            .unwrap_or(false),
    };
    (1024..=65535).contains(&port)
        && !tid.is_empty()
        && tid.len() <= 128
        && tid.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
        && cdp_cursor_presence_valid_id(actor)
        && cdp_valid_uuid_shape(generation)
        && matches!(kind, "move" | "click" | "scroll" | "drag" | "type")
        && at >= 0
        && valid_coord("x")
        && valid_coord("y")
}

#[allow(dead_code)]
fn cdp_cursor_presence_publish(event: &Value) -> Result<(), String> {
    if !cdp_cursor_presence_valid(event) {
        return Err("Invalid cursor presence metadata.".to_string());
    }
    let dir = cdp_cursor_presence_dir();
    std::fs::create_dir_all(&dir).map_err(|e| format!("Failed creating cursor presence dir: {e}"))?;
    let port = event["port"].as_i64().unwrap() as u16;
    let tid = event["targetId"].as_str().unwrap();
    let actor = event["actorId"].as_str().unwrap();
    let path = cdp_cursor_presence_file(port, tid, actor);
    let tmp = path.with_extension(format!("json.{}.tmp", sa_uuid()));
    let mut data = serde_json::json!({
        "port": port,
        "targetId": tid,
        "actorId": actor,
        "generation": event["generation"],
        "kind": event["kind"],
        "at": event["at"],
    });
    if let (Some(x), Some(y)) = (
        event.get("x").and_then(|v| v.as_f64()),
        event.get("y").and_then(|v| v.as_f64()),
    ) {
        data["x"] = serde_json::json!(x);
        data["y"] = serde_json::json!(y);
    }
    std::fs::write(&tmp, data.to_string()).map_err(|e| e.to_string())?;
    let res = std::fs::rename(&tmp, &path).map_err(|e| e.to_string());
    if res.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    res
}

fn cdp_cursor_presence_read(sessions: &[Value], now: i64) -> Vec<Value> {
    let mut found = Vec::new();
    for session in sessions.iter().take(128) {
        let Some(port) = session.get("port").and_then(|v| v.as_i64()).map(|p| p as u16) else {
            continue;
        };
        let Some(tid) = session.get("targetId").and_then(|v| v.as_str()) else {
            continue;
        };
        let Some(generation) = session.get("generation").and_then(|v| v.as_str()) else {
            continue;
        };
        let Some(participants) = session.get("participants").and_then(|v| v.as_array()) else {
            continue;
        };
        for actor in participants.iter().take(24) {
            let Some(actor_id) = actor.get("agentId").and_then(|v| v.as_str()) else {
                continue;
            };
            let path = cdp_cursor_presence_file(port, tid, actor_id);
            let Ok(raw) = std::fs::read_to_string(&path) else {
                continue;
            };
            if raw.len() > 1024 {
                continue;
            }
            let Ok(record) = serde_json::from_str::<Value>(&raw) else {
                continue;
            };
            if !cdp_cursor_presence_valid(&record)
                || record.get("port").and_then(|v| v.as_i64()) != Some(port as i64)
                || record.get("targetId").and_then(|v| v.as_str()) != Some(tid)
                || record.get("actorId").and_then(|v| v.as_str()) != Some(actor_id)
                || record.get("generation").and_then(|v| v.as_str()) != Some(generation)
            {
                continue;
            }
            let at = record.get("at").and_then(|v| v.as_i64()).unwrap_or(-1);
            if at > now + 10_000 || at < now - 30_000 {
                continue;
            }
            found.push(record);
        }
    }
    found
}

#[allow(dead_code)]
fn cdp_cursor_presence_remove(port: u16, target_id: &str, actor_id: &str) {
    if !target_id.is_empty()
        && target_id.len() <= 128
        && target_id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
        && cdp_cursor_presence_valid_id(actor_id)
    {
        let _ = std::fs::remove_file(cdp_cursor_presence_file(port, target_id, actor_id));
    }
}

fn cdp_coord_status(port_filter: Option<u16>) -> Result<Value, String> {
    let all = cdp_coord_list()?;
    let sessions: Vec<Value> = all
        .iter()
        .filter(|s| port_filter.map(|p| s.get("port").and_then(|v| v.as_i64()) == Some(p as i64)).unwrap_or(true))
        .cloned()
        .collect();
    let queue: Vec<Value> = Vec::new();
    let activity = cdp_coord_activity(&sessions);
    let cursors = cdp_cursor_presence_read(&sessions, now_ms_i64());
    let agents: std::collections::HashSet<String> = sessions
        .iter()
        .flat_map(|s| {
            s.get("participants")
                .and_then(|v| v.as_array())
                .cloned()
                .unwrap_or_default()
                .iter()
                .filter_map(|p| p.get("agentId").and_then(|v| v.as_str()).map(|a| a.to_string()))
                .collect::<Vec<_>>()
        })
        .collect();
    Ok(serde_json::json!({
        "sessions": sessions,
        "queue": queue,
        "activity": activity,
        "cursors": cursors,
        "summary": {
            "activeAgents": agents.len(),
            "activeTabs": sessions.len(),
            "queued": 0,
            "busyTargets": 0,
            "extensionBlocked": !sessions.is_empty(),
        },
    }))
}

fn cdp_coord_shared_precheck(
    port: u16,
    target_id: &str,
    agent_id: Option<&str>,
    session_token: Option<&str>,
) -> Result<(), String> {
    let _guard = cdp_coord_lock().lock().unwrap();
    let key = cdp_coord_key(port, target_id);
    let session = cdp_coord_load(&key)?;
    match session {
        Some(s)
            if s.get("expiresAt").and_then(|v| v.as_i64()).unwrap_or(0) > now_ms_i64() =>
        {
            let role = cdp_coord_auth(&s, agent_id, session_token, false)?;
            if s.get("mode").and_then(|v| v.as_str()) != Some("shared") {
                return Err("Shared snapshot requires shared mode.".to_string());
            }
            if role == "owner" {
                let mut next = s.clone();
                next["expiresAt"] = Value::Number((now_ms_i64() + CDP_COORD_TTL_MS).into());
                let _ = cdp_coord_save(&next);
            }
            Ok(())
        }
        _ => Err("CDP read denied: expired or unclaimed tab; claim target explicitly.".to_string()),
    }
}

fn cdp_trace_store() -> &'static Mutex<std::collections::HashMap<String, Value>> {
    static STORE: OnceLock<Mutex<std::collections::HashMap<String, Value>>> = OnceLock::new();
    STORE.get_or_init(|| Mutex::new(std::collections::HashMap::new()))
}

fn cdp_workflow_store() -> &'static Mutex<std::collections::HashMap<String, Value>> {
    static STORE: OnceLock<Mutex<std::collections::HashMap<String, Value>>> = OnceLock::new();
    STORE.get_or_init(|| Mutex::new(std::collections::HashMap::new()))
}

fn cdp_trace_key(target_key: &str, actor: &str) -> String {
    format!("{}\0{}", target_key, actor)
}

fn cdp_trace_prune(map: &mut std::collections::HashMap<String, Value>, now: i64) {
    map.retain(|_, t| t.get("expiresAt").and_then(|v| v.as_i64()).unwrap_or(0) > now);
}

fn cdp_trace_summary(trace: &Value) -> Value {
    let count = trace
        .get("events")
        .and_then(|v| v.as_array())
        .map(|a| a.len())
        .unwrap_or(0);
    serde_json::json!({
        "recordingId": trace.get("id").cloned().unwrap_or(Value::Null),
        "active": trace.get("active").and_then(|v| v.as_bool()).unwrap_or(false),
        "startedAt": trace.get("startedAt").cloned().unwrap_or(Value::Null),
        "expiresAt": trace.get("expiresAt").cloned().unwrap_or(Value::Null),
        "recordedCount": count,
        "capped": count >= 128,
    })
}

fn cdp_trace_inspect<'a>(
    map: &'a mut std::collections::HashMap<String, Value>,
    target_key: &str,
    actor: &str,
    generation: &str,
    id: Option<&str>,
) -> Option<&'a mut Value> {
    let now = now_ms_i64();
    cdp_trace_prune(map, now);
    let key = cdp_trace_key(target_key, actor);
    let trace = map.get_mut(&key)?;
    if trace.get("generation").and_then(|v| v.as_str()) != Some(generation) {
        return None;
    }
    if let Some(want) = id {
        if trace.get("id").and_then(|v| v.as_str()) != Some(want) {
            return None;
        }
    }
    Some(trace)
}

fn cdp_rec_begin(target_key: &str, actor: &str, generation: &str) -> Result<Value, String> {
    if target_key.is_empty() || actor.is_empty() || generation.is_empty() {
        return Err("Recording requires a verified target lease.".to_string());
    }
    let now = now_ms_i64();
    let mut map = cdp_trace_store().lock().unwrap();
    cdp_trace_prune(&mut map, now);
    let key = cdp_trace_key(target_key, actor);
    if !map.contains_key(&key) && map.len() >= 32 {
        return Err("Browser action recorder capacity reached.".to_string());
    }
    let trace = serde_json::json!({
        "id": sa_uuid(),
        "targetKey": target_key,
        "actorId": actor,
        "generation": generation,
        "startedAt": now,
        "expiresAt": now + 600_000,
        "active": true,
        "events": [],
    });
    let summary = cdp_trace_summary(&trace);
    map.insert(key, trace);
    Ok(summary)
}

fn cdp_rec_stop(target_key: &str, actor: &str, generation: &str) -> Result<Value, String> {
    let mut map = cdp_trace_store().lock().unwrap();
    let Some(trace) = cdp_trace_inspect(&mut map, target_key, actor, generation, None) else {
        return Err("No recording belongs to this active target generation.".to_string());
    };
    trace["active"] = Value::Bool(false);
    Ok(cdp_trace_summary(trace))
}

fn cdp_rec_status(
    target_key: &str,
    actor: &str,
    generation: &str,
    recording_id: Option<&str>,
) -> Value {
    let mut map = cdp_trace_store().lock().unwrap();
    match cdp_trace_inspect(&mut map, target_key, actor, generation, recording_id) {
        Some(trace) => cdp_trace_summary(trace),
        None => serde_json::json!({"active": false, "recordedCount": 0}),
    }
}

fn cdp_rec_read(
    target_key: &str,
    actor: &str,
    generation: &str,
    recording_id: &str,
) -> Result<Value, String> {
    let mut map = cdp_trace_store().lock().unwrap();
    let Some(trace) = cdp_trace_inspect(&mut map, target_key, actor, generation, Some(recording_id)) else {
        return Err("Recording unavailable for the current target lease.".to_string());
    };
    let mut out = cdp_trace_summary(trace)
        .as_object()
        .cloned()
        .unwrap_or_default();
    out.insert(
        "events".to_string(),
        trace.get("events").cloned().unwrap_or(Value::Array(Vec::new())),
    );
    Ok(Value::Object(out))
}

fn cdp_rec_has_active(target_key: &str, actor: &str) -> bool {
    let mut map = cdp_trace_store().lock().unwrap();
    cdp_trace_prune(&mut map, now_ms_i64());
    map.get(&cdp_trace_key(target_key, actor))
        .and_then(|t| t.get("active"))
        .and_then(|v| v.as_bool())
        .unwrap_or(false)
}

fn cdp_rec_append(
    target_key: &str,
    actor: &str,
    generation: &str,
    action: &str,
    position: Option<(f64, f64)>,
    click_binding: Option<(String, String)>,
) -> bool {
    const KNOWN: &[&str] = &[
        "move_cursor",
        "click",
        "type",
        "drag_and_drop",
        "navigate",
        "scroll_cursor",
    ];
    if !KNOWN.contains(&action) {
        return false;
    }
    let mut map = cdp_trace_store().lock().unwrap();
    let Some(trace) = cdp_trace_inspect(&mut map, target_key, actor, generation, None) else {
        return false;
    };
    if trace.get("active").and_then(|v| v.as_bool()) != Some(true) {
        return false;
    }
    let count = trace
        .get("events")
        .and_then(|v| v.as_array())
        .map(|a| a.len())
        .unwrap_or(0);
    if count >= 128 {
        trace["active"] = Value::Bool(false);
        return false;
    }
    let mut event = serde_json::json!({
        "sequence": count + 1,
        "action": action,
        "status": "dispatched",
        "at": now_ms_i64(),
    });
    if action == "move_cursor" {
        if let Some((x, y)) = position {
            if x.is_finite() && y.is_finite() && x.abs() <= 100_000.0 && y.abs() <= 100_000.0 {
                event["position"] = serde_json::json!({"x": x, "y": y});
            }
        }
    }
    if action == "click" {
        if let Some((locator, url)) = click_binding {
            if !locator.is_empty()
                && utf16_len(&locator) <= 500
                && !url.is_empty()
                && utf16_len(&url) <= 4096
            {
                event["locatorDigest"] = Value::String(cdp_coord_sha_hex(&locator));
                event["pageDigest"] = Value::String(cdp_coord_sha_hex(&url));
            }
        }
    }
    if let Some(obj) = trace.as_object_mut() {
        if let Some(arr) = obj.get_mut("events").and_then(|v| v.as_array_mut()) {
            arr.push(event);
        }
    }
    let new_count = trace
        .get("events")
        .and_then(|v| v.as_array())
        .map(|a| a.len())
        .unwrap_or(0);
    if new_count >= 128 {
        trace["active"] = Value::Bool(false);
    }
    true
}

fn cdp_rec_preview(
    target_key: &str,
    actor: &str,
    generation: &str,
    recording_id: &str,
    sequence: i64,
) -> Result<Value, String> {
    let mut map = cdp_trace_store().lock().unwrap();
    let Some(trace) = cdp_trace_inspect(&mut map, target_key, actor, generation, Some(recording_id))
    else {
        return Err("Replay blocked: recording or target generation mismatch.".to_string());
    };
    let trace_id = trace.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let found = trace
        .get("events")
        .and_then(|v| v.as_array())
        .and_then(|arr| {
            arr.iter()
                .find(|e| e.get("sequence").and_then(|v| v.as_i64()) == Some(sequence))
                .cloned()
        })
        .ok_or_else(|| "Replay blocked: action not found.".to_string())?;
    if found.get("action").and_then(|v| v.as_str()) != Some("move_cursor")
        || found.get("position").is_none()
    {
        return Err(
            "Replay blocked: only recorded pointer movement can be safely repeated."
                .to_string(),
        );
    }
    Ok(serde_json::json!({
        "recordingId": trace_id,
        "sequence": sequence,
        "action": "move_cursor",
        "position": found.get("position").cloned().unwrap_or(Value::Null),
        "requiresExplicitConfirmation": true,
    }))
}

fn cdp_workflow_sweep(map: &mut std::collections::HashMap<String, Value>, now: i64) {
    map.retain(|_, w| w.get("expiresAt").and_then(|v| v.as_i64()).unwrap_or(0) > now);
}

fn cdp_workflow_get<'a>(
    map: &'a mut std::collections::HashMap<String, Value>,
    key: &str,
    actor: &str,
    generation: &str,
    workflow_id: &str,
) -> Result<&'a mut Value, String> {
    cdp_workflow_sweep(map, now_ms_i64());
    let scope = format!("{}\0{}", key, actor);
    let workflow = map
        .get_mut(&scope)
        .ok_or_else(|| "Replay workflow is unavailable for this actor or target generation.".to_string())?;
    if workflow.get("id").and_then(|v| v.as_str()) != Some(workflow_id)
        || workflow.get("generation").and_then(|v| v.as_str()) != Some(generation)
    {
        return Err(
            "Replay workflow is unavailable for this actor or target generation.".to_string(),
        );
    }
    Ok(workflow)
}

fn cdp_workflow_snapshot(workflow: &Value) -> Value {
    let index = workflow.get("index").and_then(|v| v.as_i64()).unwrap_or(0) as usize;
    let steps = workflow
        .get("steps")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    let next = steps.get(index).cloned().unwrap_or(Value::Null);
    serde_json::json!({
        "workflowId": workflow.get("id").cloned().unwrap_or(Value::Null),
        "recordingId": workflow.get("recordingId").cloned().unwrap_or(Value::Null),
        "expiresAt": workflow.get("expiresAt").cloned().unwrap_or(Value::Null),
        "completedCount": index,
        "totalCount": steps.len(),
        "done": steps.get(index).is_none(),
        "next": next,
        "steps": steps,
    })
}

fn cdp_workflow_start(
    key: &str,
    actor: &str,
    generation: &str,
    recording_id: &str,
    events: &[Value],
) -> Result<Value, String> {
    if key.is_empty()
        || actor.is_empty()
        || generation.is_empty()
        || recording_id.is_empty()
        || events.is_empty()
        || events.len() > 128
    {
        return Err("A stopped, bounded recording is required to start a workflow.".to_string());
    }
    let mut steps: Vec<Value> = Vec::new();
    for (idx, event) in events.iter().enumerate() {
        let seq = event.get("sequence").and_then(|v| v.as_i64()).unwrap_or(-1);
        let action = event.get("action").and_then(|v| v.as_str()).unwrap_or("");
        if seq != idx as i64 + 1
            || !["move_cursor", "click", "type", "navigate", "drag_and_drop", "scroll_cursor"]
                .contains(&action)
        {
            return Err("Recorded actions are not a valid monotonic workflow.".to_string());
        }
        let locator = event.get("locatorDigest").and_then(|v| v.as_str()).unwrap_or("");
        let page = event.get("pageDigest").and_then(|v| v.as_str()).unwrap_or("");
        let hex64 = |s: &str| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit() && !(b >= b'A' && b <= b'F'));
        let bound = action == "click" && hex64(locator) && hex64(page);
        let mode = if action == "move_cursor" && event.get("position").is_some() {
            "cursor"
        } else if bound {
            "approval"
        } else {
            "manual"
        };
        steps.push(serde_json::json!({
            "sequence": seq,
            "action": action,
            "mode": mode,
            "status": "pending",
            "hasBoundClick": bound,
        }));
    }
    let now = now_ms_i64();
    let workflow = serde_json::json!({
        "id": sa_uuid(),
        "key": key,
        "actorId": actor,
        "generation": generation,
        "recordingId": recording_id,
        "startedAt": now,
        "expiresAt": now + 300_000,
        "steps": steps,
        "index": 0,
    });
    let snapshot = cdp_workflow_snapshot(&workflow);
    let mut map = cdp_workflow_store().lock().unwrap();
    cdp_workflow_sweep(&mut map, now);
    let scope = format!("{}\0{}", key, actor);
    if !map.contains_key(&scope) && map.len() >= 16 {
        return Err("Replay workflow capacity reached.".to_string());
    }
    map.insert(scope, workflow);
    Ok(snapshot)
}

fn cdp_workflow_active_id(key: &str, actor: &str, generation: &str) -> Option<String> {
    let mut map = cdp_workflow_store().lock().unwrap();
    cdp_workflow_sweep(&mut map, now_ms_i64());
    let scope = format!("{}\0{}", key, actor);
    let wf = map.get(&scope)?;
    if wf.get("generation").and_then(|v| v.as_str()) != Some(generation) {
        return None;
    }
    let index = wf.get("index").and_then(|v| v.as_i64()).unwrap_or(0) as usize;
    let total = wf.get("steps").and_then(|v| v.as_array()).map(|a| a.len()).unwrap_or(0);
    if index < total {
        wf.get("id").and_then(|v| v.as_str()).map(|s| s.to_string())
    } else {
        None
    }
}

fn cdp_workflow_assert_next(
    workflow: &Value,
    sequence: i64,
    mode: &str,
) -> Result<Value, String> {
    let index = workflow.get("index").and_then(|v| v.as_i64()).unwrap_or(0) as usize;
    let next = workflow
        .get("steps")
        .and_then(|v| v.as_array())
        .and_then(|a| a.get(index))
        .cloned();
    let Some(next) = next else {
        return Err("Replay step out of order or not executable; refresh workflow status.".to_string());
    };
    if next.get("sequence").and_then(|v| v.as_i64()) != Some(sequence)
        || next.get("mode").and_then(|v| v.as_str()) != Some(mode)
        || next.get("status").and_then(|v| v.as_str()) != Some("pending")
    {
        return Err("Replay step out of order or not executable; refresh workflow status.".to_string());
    }
    Ok(next)
}

fn cdp_workflow_status(
    key: &str,
    actor: &str,
    generation: &str,
    workflow_id: &str,
) -> Result<Value, String> {
    let mut map = cdp_workflow_store().lock().unwrap();
    let wf = cdp_workflow_get(&mut map, key, actor, generation, workflow_id)?;
    Ok(cdp_workflow_snapshot(wf))
}

fn cdp_workflow_consume(
    key: &str,
    actor: &str,
    generation: &str,
    workflow_id: &str,
    sequence: i64,
    mode: &str,
) -> Result<Value, String> {
    let mut map = cdp_workflow_store().lock().unwrap();
    let wf = cdp_workflow_get(&mut map, key, actor, generation, workflow_id)?;
    let next = cdp_workflow_assert_next(wf, sequence, mode)?;
    let index = wf.get("index").and_then(|v| v.as_i64()).unwrap_or(0) as usize;
    if let Some(obj) = wf.as_object_mut() {
        if let Some(steps) = obj.get_mut("steps").and_then(|v| v.as_array_mut()) {
            if let Some(slot) = steps.get_mut(index) {
                *slot = next.clone();
                if let Some(sobj) = slot.as_object_mut() {
                    sobj.insert("status".to_string(), Value::String("consumed".to_string()));
                }
            }
        }
        obj.insert(
            "index".to_string(),
            Value::Number((index as i64 + 1).into()),
        );
    }
    Ok(cdp_workflow_snapshot(wf))
}

fn cdp_workflow_skip(
    key: &str,
    actor: &str,
    generation: &str,
    workflow_id: &str,
    sequence: i64,
    confirmed: bool,
) -> Result<Value, String> {
    if !confirmed {
        return Err("Skipping a manual replay step requires confirmation.".to_string());
    }
    let mut map = cdp_workflow_store().lock().unwrap();
    let wf = cdp_workflow_get(&mut map, key, actor, generation, workflow_id)?;
    let next = cdp_workflow_assert_next(wf, sequence, "manual")?;
    let index = wf.get("index").and_then(|v| v.as_i64()).unwrap_or(0) as usize;
    if let Some(obj) = wf.as_object_mut() {
        if let Some(steps) = obj.get_mut("steps").and_then(|v| v.as_array_mut()) {
            if let Some(slot) = steps.get_mut(index) {
                *slot = next.clone();
                if let Some(sobj) = slot.as_object_mut() {
                    sobj.insert("status".to_string(), Value::String("skipped".to_string()));
                }
            }
        }
        obj.insert(
            "index".to_string(),
            Value::Number((index as i64 + 1).into()),
        );
    }
    Ok(cdp_workflow_snapshot(wf))
}

fn cdp_approval_root() -> PathBuf {
    cdp_coord_dir().join("gateway").join("replay-approvals")
}

fn cdp_valid_uuid_shape(s: &str) -> bool {
    s.len() == 36
        && s.bytes()
            .all(|b| b.is_ascii_hexdigit() || b == b'-')
}

fn cdp_approval_read(id: &str) -> Result<Option<Value>, String> {
    if !cdp_valid_uuid_shape(id) {
        return Err("Invalid approval identifier.".to_string());
    }
    let path = cdp_approval_root().join(format!("{}.json", id));
    let text = match std::fs::read_to_string(&path) {
        Ok(t) => t,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err("Replay approval state unavailable; denied.".to_string()),
    };
    if utf16_len(&text) > 2300 {
        return Err("Invalid approval metadata.".to_string());
    }
    let obj: Value = serde_json::from_str(&text)
        .map_err(|_| "Replay approval state unavailable; denied.".to_string())?;
    let valid_port = obj
        .get("port")
        .and_then(|v| v.as_i64())
        .map(|p| (1024..=65535).contains(&p))
        .unwrap_or(false);
    let seq_ok = obj
        .get("sequence")
        .and_then(|v| v.as_i64())
        .map(|s| s >= 1)
        .unwrap_or(false);
    let rev_ok = obj
        .get("revision")
        .and_then(|v| v.as_i64())
        .map(|r| r >= 0)
        .unwrap_or(false);
    let hex64 = |k: &str| -> bool {
        obj.get(k)
            .and_then(|v| v.as_str())
            .map(|s| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit() && !(b >= b'A' && b <= b'F')))
            .unwrap_or(false)
    };
    let status_ok = matches!(
        obj.get("status").and_then(|v| v.as_str()),
        Some("pending" | "approved" | "denied" | "consumed")
    );
    let valid = obj.get("id").and_then(|v| v.as_str()) == Some(id)
        && obj
            .get("targetId")
            .and_then(|v| v.as_str())
            .map(|t| {
                !t.is_empty()
                    && t.len() <= 128
                    && t.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
            })
            .unwrap_or(false)
        && obj
            .get("actorId")
            .and_then(|v| v.as_str())
            .map(|a| cdp_coord_valid_agent(a).is_ok())
            .unwrap_or(false)
        && valid_port
        && obj
            .get("generation")
            .and_then(|v| v.as_str())
            .map(cdp_valid_uuid_shape)
            .unwrap_or(false)
        && obj
            .get("recordingId")
            .and_then(|v| v.as_str())
            .map(cdp_valid_uuid_shape)
            .unwrap_or(false)
        && seq_ok
        && hex64("selectorHash")
        && hex64("urlHash")
        && rev_ok
        && obj.get("expiresAt").and_then(|v| v.as_i64()).is_some()
        && status_ok;
    if !valid {
        return Err("Invalid approval metadata.".to_string());
    }
    Ok(Some(obj))
}

fn cdp_approval_save(a: &Value) -> Result<(), String> {
    let id = a
        .get("id")
        .and_then(|v| v.as_str())
        .ok_or_else(|| "Invalid approval metadata.".to_string())?;
    let root = cdp_approval_root();
    std::fs::create_dir_all(&root).map_err(|e| e.to_string())?;
    let temp = root.join(format!("{}.{}.tmp", id, now_ms_i64()));
    std::fs::write(&temp, a.to_string()).map_err(|e| e.to_string())?;
    let target = root.join(format!("{}.json", id));
    std::fs::rename(&temp, &target).map_err(|e| {
        let _ = std::fs::remove_file(&temp);
        e.to_string()
    })
}

fn cdp_approval_public(a: &Value) -> Value {
    serde_json::json!({
        "approvalId": a.get("id").cloned().unwrap_or(Value::Null),
        "port": a.get("port").cloned().unwrap_or(Value::Null),
        "targetId": a.get("targetId").cloned().unwrap_or(Value::Null),
        "actorId": a.get("actorId").cloned().unwrap_or(Value::Null),
        "action": "click",
        "recordingId": a.get("recordingId").cloned().unwrap_or(Value::Null),
        "sequence": a.get("sequence").cloned().unwrap_or(Value::Null),
        "revision": a.get("revision").cloned().unwrap_or(Value::Null),
        "createdAt": a.get("createdAt").cloned().unwrap_or(Value::Null),
        "expiresAt": a.get("expiresAt").cloned().unwrap_or(Value::Null),
        "status": a.get("status").cloned().unwrap_or(Value::Null),
        "warning": "One-time browser click. Review the exact visible managed tab before approving.",
    })
}

fn cdp_approval_current(a: &Value) -> Result<(), String> {
    let port = a.get("port").and_then(|v| v.as_i64()).unwrap_or(0);
    let target_id = a.get("targetId").and_then(|v| v.as_str()).unwrap_or("");
    let sessions = cdp_coord_list()?;
    let session = sessions.iter().find(|s| {
        s.get("port").and_then(|v| v.as_i64()).unwrap_or(-1) == port
            && s.get("targetId").and_then(|v| v.as_str()) == Some(target_id)
    });
    let Some(session) = session else {
        return Err("Replay target lease/revision changed; approval denied.".to_string());
    };
    let actor = a.get("actorId").and_then(|v| v.as_str()).unwrap_or("");
    let participant_ok = session
        .get("participants")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .any(|p| p.get("agentId").and_then(|v| v.as_str()) == Some(actor))
        })
        .unwrap_or(false);
    if session.get("generation").and_then(|v| v.as_str())
        != a.get("generation").and_then(|v| v.as_str())
        || session.get("revision").and_then(|v| v.as_i64()).unwrap_or(-1)
            != a.get("revision").and_then(|v| v.as_i64()).unwrap_or(-2)
        || session.get("paused") == Some(&Value::Bool(true))
        || !participant_ok
    {
        return Err("Replay target lease/revision changed; approval denied.".to_string());
    }
    if a.get("expiresAt").and_then(|v| v.as_i64()).unwrap_or(0) <= now_ms_i64() {
        return Err("Replay approval expired.".to_string());
    }
    Ok(())
}

struct CdpReplayProposal {
    port: u16,
    target_id: String,
    actor_id: String,
    generation: String,
    recording_id: String,
    sequence: i64,
    selector: String,
    target_url: String,
    revision: i64,
}

fn cdp_approval_prepare(p: &CdpReplayProposal) -> Result<Value, String> {
    let selector_ok = !p.selector.is_empty()
        && utf16_len(&p.selector) <= 500
        && !p.selector.chars().any(|c| (c as u32) < 0x20 || (c as u32) == 0x7f);
    if p.port < 1024
        || p.target_id.is_empty()
        || p.target_id.len() > 128
        || !p
            .target_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
        || cdp_coord_valid_agent(&p.actor_id).is_err()
        || !cdp_valid_uuid_shape(&p.generation)
        || !cdp_valid_uuid_shape(&p.recording_id)
        || p.sequence < 1
        || !selector_ok
        || p.target_url.is_empty()
        || utf16_len(&p.target_url) > 4096
        || p.revision < 0
    {
        return Err("Invalid replay proposal.".to_string());
    }
    let root = cdp_approval_root();
    let existing_count = std::fs::read_dir(&root)
        .map(|rd| {
            rd.filter_map(|e| e.ok())
                .filter(|e| {
                    e.file_name()
                        .to_string_lossy()
                        .ends_with(".json")
                })
                .count()
        })
        .unwrap_or(0);
    if existing_count >= 48 {
        return Err("Replay approval capacity reached.".to_string());
    }
    let now = now_ms_i64();
    let a = serde_json::json!({
        "id": sa_uuid(),
        "port": p.port,
        "targetId": p.target_id,
        "actorId": p.actor_id,
        "generation": p.generation,
        "recordingId": p.recording_id,
        "sequence": p.sequence,
        "selectorHash": cdp_coord_sha_hex(&p.selector),
        "urlHash": cdp_coord_sha_hex(&p.target_url),
        "revision": p.revision,
        "createdAt": now,
        "expiresAt": now + 120_000,
        "status": "pending",
    });
    cdp_approval_current(&a)?;
    cdp_approval_save(&a)?;
    Ok(cdp_approval_public(&a))
}

fn cdp_recorder_scope(
    port: u16,
    target_id: &str,
    agent_id: Option<&str>,
) -> Result<(String, String, String), String> {
    let Some(actor) = agent_id.filter(|s| !s.is_empty()) else {
        return Err("Recording requires a claimed, authenticated CDP agent.".to_string());
    };
    let sessions = cdp_coord_list()?;
    let session = sessions.iter().find(|s| {
        s.get("port").and_then(|v| v.as_i64()) == Some(port as i64)
            && s.get("targetId").and_then(|v| v.as_str()) == Some(target_id)
            && s.get("participants")
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .any(|p| p.get("agentId").and_then(|v| v.as_str()) == Some(actor))
                })
                .unwrap_or(false)
    });
    let Some(session) = session else {
        return Err("Recording requires a live target lease.".to_string());
    };
    let generation = session
        .get("generation")
        .and_then(|v| v.as_str())
        .filter(|g| !g.is_empty())
        .ok_or_else(|| "Recording requires a live target lease.".to_string())?
        .to_string();
    Ok((
        format!("managed:{}:{}", port, target_id),
        actor.to_string(),
        generation,
    ))
}

const CDP_READ_TERMINAL_FN: &str = r##"function browserReadTerminal(opts) {
  const roots = [];
  const rootSelector = ".xterm, .hterm, [data-terminal], .terminal, .terminal-output, [role='log']";
  const MAX_TERMINALS = 32;
  function visit(node, depth) {
    if (depth > 5) return;
    try {
      for (const el of node.querySelectorAll(rootSelector)) {
        if (roots.length >= MAX_TERMINALS) break;
        if (!roots.some((parent) => parent.contains(el))) roots.push(el);
      }
      let scanned = 0;
      for (const el of node.querySelectorAll("*")) {
        if (++scanned > 5000) break;
        if (el.shadowRoot) visit(el.shadowRoot, depth + 1);
      }
      for (const frame of Array.from(node.querySelectorAll("iframe"))) {
        try { if (frame.contentDocument) visit(frame.contentDocument, depth + 1); } catch { }
      }
    } catch { }
  }
  visit(document, 0);
  const instances = [];
  const isTerm = (v) => {
    try { return v && v.buffer && v.buffer.active && typeof v.buffer.active.getLine === "function"; }
    catch { return false; }
  };
  const attachedTerm = (root) => {
    const keys = ["_xterm", "terminal", "__xterm", "__terminal", "_terminalInstance"];
    const descendants = [];
    try {
      for (const query of [".xterm", ".xterm-screen", "textarea.xterm-helper-textarea"]) {
        const node = root.querySelector(query);
        if (node) descendants.push(node);
      }
    } catch { }
    for (const node of [root, ...descendants]) {
      if (!node) continue;
      for (const key of keys) {
        try {
          const desc = Object.getOwnPropertyDescriptor(node, key);
          const value = desc && "value" in desc ? desc.value : undefined;
          if (isTerm(value)) return value;
        } catch { }
      }
    }
    const fiberKeys = Object.keys(root).filter((key) =>
      key.startsWith("__reactFiber$") || key.startsWith("__reactContainer$"));
    for (const key of fiberKeys.slice(0, 2)) {
      try {
        const start = root[key];
        const stack = [{ fiber: start, depth: 0 }];
        const visited = new Set();
        while (stack.length && visited.size < 160) {
          const { fiber, depth } = stack.pop();
          if (!fiber || typeof fiber !== "object" || visited.has(fiber) || depth > 12) continue;
          visited.add(fiber);
          const values = [fiber.stateNode, fiber.memoizedProps, fiber.pendingProps];
          let hook = fiber.memoizedState;
          for (let i = 0; hook && i < 10; i++, hook = hook.next) values.push(hook.memoizedState);
          for (const value of values) {
            if (isTerm(value)) return value;
            if (!value || typeof value !== "object") continue;
            for (const name of ["current", "terminal", "xterm", "_xterm", "term", "instance"]) {
              const candidate = Object.getOwnPropertyDescriptor(value, name)?.value;
              if (isTerm(candidate)) return candidate;
            }
          }
          if (fiber.child) stack.push({ fiber: fiber.child, depth: depth + 1 });
          if (fiber.sibling) stack.push({ fiber: fiber.sibling, depth: depth + 1 });
        }
      } catch { }
    }
    return undefined;
  };
  for (const key of ["term", "terminal", "xterm", "__xterm", "__terminal", "terminals"]) {
    try {
      const descriptor = Object.getOwnPropertyDescriptor(window, key);
      const value = descriptor && "value" in descriptor ? descriptor.value : null;
      const candidates = Array.isArray(value) ? value.slice(0, 20) : [value];
      for (const v of candidates) if (isTerm(v) && !instances.includes(v)) instances.push(v);
    } catch { }
  }
  const entries = roots.length ? roots.map((root) => ({ root })) : instances.map((instance) => ({ instance, root: instance.element }));
  const results = [];
  for (const entry of entries) {
    const root = entry.root;
    if (opts.selector) {
      try {
        if (!root || !(root.matches(opts.selector) || root.closest(opts.selector) || root.querySelector(opts.selector))) continue;
      } catch {
        return { terminals: [], detected: entries.length, warning: "Invalid CSS selector." };
      }
    }
    const idx = entries.indexOf(entry);
    const instance = entry.instance || (root ? attachedTerm(root) : undefined) || instances.find((t) => {
      try { return !!(root && t.element && (root === t.element || root.contains(t.element) || t.element.contains(root))); }
      catch { return false; }
    }) || (entries.length === 1 && instances.length === 1 ? instances[0] : undefined);
    let selector = "(exposed instance)";
    if (root) {
      selector = root.id ? "#" + root.id : root.tagName.toLowerCase() +
        (typeof root.className === "string" ? "." + root.className.trim().split(/\s+/).join(".") : "");
    }
    const kind = root && root.classList.contains("xterm") ? "xterm.js"
      : root && root.classList.contains("hterm") ? "hterm" : "web-terminal";
    let source = "unavailable";
    let lines = [];
    let totalLines = null;
    let startLine = undefined;
    if (instance && isTerm(instance)) {
      try {
        const b = instance.buffer.active;
        const total = Math.max(0, Math.min(100000, Number(b.length) || 0));
        const baseY = Math.max(0, Number(b.baseY) || 0);
        const rows = Math.max(0, Math.min(10000, Number(instance.rows) || 0));
        const last = opts.viewport_only && rows ? Math.min(total, baseY + rows) : total;
        const end = Math.min(last, opts.before_line === null ? last : opts.before_line);
        const start = Math.max(opts.viewport_only ? baseY : 0, end - opts.max_lines);
        startLine = start;
        for (let i = start; i < end; i++) {
          const line = b.getLine(i);
          lines.push(line ? String(line.translateToString(true)) : "");
        }
        while (lines.length && lines[lines.length - 1].trim() === "") lines.pop();
        totalLines = total;
        source = "xterm-buffer";
      } catch { }
    }
    if (source === "unavailable" && root) {
      const sources = [
        ["xterm-accessibility", ".xterm-accessibility-tree [role='listitem'], .xterm-accessibility-tree .xterm-accessibility-row"],
        ["xterm-dom", ".xterm-rows > div, .xterm-rows > span"],
        ["hterm-dom", ".hterm-row, .hterm-screen > div"],
        ["terminal-dom", ".terminal-line, .terminal-output > div, .terminal-output pre, [role='log'] > div"]
      ];
      for (const [name, query] of sources) {
        try {
          const rows = Array.from(root.querySelectorAll(query));
          const data = rows.map((el) => el.textContent || el.getAttribute("aria-label") || "");
          if (data.some((line) => line.trim())) {
            const end = Math.min(data.length, opts.before_line ?? data.length);
            startLine = Math.max(0, end - opts.max_lines);
            lines = data.slice(startLine, end);
            totalLines = rows.length;
            source = name;
            break;
          }
        } catch { }
      }
      if (source === "unavailable") {
        try {
          const pre = root.matches("pre, [role='log']") ? root : root.querySelector("pre, [role='log']");
          if (pre && pre.textContent && pre.textContent.trim()) {
            const data = pre.textContent.split(/\r?\n/);
            const end = Math.min(data.length, opts.before_line ?? data.length);
            startLine = Math.max(0, end - opts.max_lines);
            lines = data.slice(startLine, end);
            totalLines = data.length;
            source = "plaintext-dom";
          }
        } catch { }
      }
    }
    const warning = source === "unavailable"
      ? "Terminal renderer has no readable DOM rows or exposed xterm buffer. Canvas/WebGL pixels cannot be decoded as text by CDP; use screenshot/vision or application-side terminal export."
      : undefined;
    const idKey = "__superagentCdpTerminalRegistryV1";
    const world = window;
    let validRegistry = false;
    try {
      WeakMap.prototype.has.call(world[idKey]?.ids, document);
      validRegistry = true;
    } catch { }
    if (!validRegistry) {
      world[idKey] = { ids: new WeakMap(), prefix: "term-" + Math.random().toString(36).slice(2) + "-", seq: 0 };
    }
    const registry = world[idKey];
    const reference = root || instance;
    let terminalId = undefined;
    if (reference) {
      terminalId = registry.ids.get(reference);
      if (!terminalId) { terminalId = registry.prefix + (++registry.seq); registry.ids.set(reference, terminalId); }
    }
    let rect = undefined;
    if (source === "unavailable" && root) {
      try {
        const box = root.getBoundingClientRect();
        if (box.width > 0 && box.height > 0 && [box.left, box.top, box.width, box.height].every(Number.isFinite)) {
          rect = { x: box.left, y: box.top, width: box.width, height: box.height };
        }
      } catch { }
    }
    const rec = { index: idx, terminalId, kind, selector, source, lines, totalLines, startLine, warning };
    if (rect) rec.rect = rect;
    results.push(rec);
  }
  const selected = results.filter((r) =>
    (opts.index === null || r.index === opts.index) &&
    (!opts.terminal_id || r.terminalId === opts.terminal_id));
  let remaining = opts.max_chars;
  for (const item of selected) {
    const kept = [];
    for (let n = item.lines.length - 1; n >= 0 && remaining > 0; n--) {
      const text = item.lines[n].slice(0, remaining);
      kept.unshift(text);
      remaining -= text.length + 1;
    }
    if (kept.length !== item.lines.length) {
      item.warning = (item.warning ? item.warning + " " : "") + "Output truncated by max_chars.";
    }
    item.lines = kept;
  }
  return {
    terminals: selected,
    detected: entries.length,
    warning: entries.length ? undefined : "No supported terminal element or exposed buffer found in this tab."
  };
}"##;

const CDP_FOCUS_TERMINAL_FN: &str = r##"function browserFocusTerminal(opts) {
  const roots = [];
  const rootSelector = ".xterm, .hterm, [data-terminal], .terminal, .terminal-output, [role='log']";
  const MAX_TERMINALS = 32;
  const visit = (doc, depth) => {
    if (depth > 5 || roots.length >= MAX_TERMINALS) return;
    try {
      for (const el of doc.querySelectorAll(rootSelector)) {
        if (roots.length >= MAX_TERMINALS) break;
        if (!roots.some((root) => root.contains(el))) roots.push(el);
      }
      let count = 0;
      for (const el of doc.querySelectorAll("*")) {
        if (++count > 5000) break;
        if (el.shadowRoot) visit(el.shadowRoot, depth + 1);
      }
      for (const frame of doc.querySelectorAll("iframe")) {
        try { if (frame.contentDocument) visit(frame.contentDocument, depth + 1); } catch { }
      }
    } catch { }
  };
  visit(document, 0);
  const idKey = "__superagentCdpTerminalRegistryV1";
  const world = window;
  let validRegistry = false;
  try {
    WeakMap.prototype.has.call(world[idKey]?.ids, document);
    validRegistry = true;
  } catch { }
  if (!validRegistry) {
    world[idKey] = { ids: new WeakMap(), prefix: "term-" + Math.random().toString(36).slice(2) + "-", seq: 0 };
  }
  const registry = world[idKey];
  const matches = [];
  for (let i = 0; i < roots.length; i++) {
    const root = roots[i];
    let terminalId = registry.ids.get(root);
    if (!terminalId) { terminalId = registry.prefix + (++registry.seq); registry.ids.set(root, terminalId); }
    if (opts.index !== null && opts.index !== i) continue;
    if (opts.terminal_id && terminalId !== opts.terminal_id) continue;
    if (opts.selector) {
      try {
        if (!(root.matches(opts.selector) || root.closest(opts.selector) || root.querySelector(opts.selector))) continue;
      } catch {
        return { ok: false, reason: "Invalid CSS selector.", count: roots.length };
      }
    }
    matches.push({ root, index: i, terminalId });
  }
  if (!matches.length) return { ok: false, reason: "No matching terminal found. Run read_terminal to discover indices or selectors.", count: roots.length };
  if (matches.length > 1) return { ok: false, reason: "Multiple terminals found: specify index or selector to avoid sending to the wrong shell.", count: matches.length };
  const { root, index, terminalId } = matches[0];
  const kind = root.classList.contains("xterm") ? "xterm.js" :
    root.classList.contains("hterm") ? "hterm" : "web-terminal";
  const inputSelector = [
    "textarea.xterm-helper-textarea", "textarea.hterm", "textarea",
    "input[type='text']", "[contenteditable='true']", "[role='textbox']"
  ].join(", ");
  let input = null;
  try { input = root.querySelector(inputSelector); } catch { }
  if (!input && (root.matches("[contenteditable='true'], [role='textbox']") ||
      (typeof root.focus === "function" && root.tabIndex >= 0))) input = root;
  if (!input || typeof input.focus !== "function") {
    return { ok: false, reason: "Terminal has no focusable input. Expose a textarea/contenteditable element for CDP keyboard input.", terminalIndex: index, count: roots.length, kind };
  }
  try {
    input.focus();
    const owner = input.ownerDocument;
    const rootNode = input.getRootNode();
    const focusedWithinShadow = typeof ShadowRoot !== "undefined" &&
      rootNode instanceof ShadowRoot && rootNode.activeElement === input;
    if (owner.activeElement !== input && !focusedWithinShadow) {
      return { ok: false, reason: "Terminal input could not receive focus.", terminalIndex: index, count: roots.length, kind };
    }
  } catch {
    return { ok: false, reason: "Failed to focus terminal input.", terminalIndex: index, count: roots.length, kind };
  }
  return { ok: true, terminalIndex: index, terminalId, count: roots.length, kind, inputTag: input.tagName.toLowerCase() };
}"##;

fn cdp_term_bound(v: Option<&Value>, fallback: f64, min: f64, max: f64) -> f64 {
    match v {
        None | Some(Value::Null) => fallback,
        Some(Value::String(s)) if s.is_empty() => fallback,
        Some(other) => match other.as_f64() {
            Some(n) if n.is_finite() => n.floor().clamp(min, max),
            _ => fallback,
        },
    }
}

fn cdp_build_read_terminal_js(
    selector: Option<&Value>,
    index: Option<&Value>,
    terminal_id: Option<&Value>,
    max_lines: Option<&Value>,
    max_chars: Option<&Value>,
    before_line: Option<&Value>,
    viewport_only: bool,
) -> String {
    let opts = serde_json::json!({
        "selector": take_utf16(&pl_as_string(selector, ""), 300),
        "index": match index {
            None | Some(Value::Null) => Value::Null,
            Some(v) => Value::Number((cdp_term_bound(Some(v), 0.0, 0.0, 1000.0) as i64).into()),
        },
        "terminal_id": take_utf16(&pl_as_string(terminal_id, ""), 120),
        "max_lines": cdp_term_bound(max_lines, 80.0, 1.0, 200.0) as i64,
        "max_chars": cdp_term_bound(max_chars, 12000.0, 200.0, 20000.0) as i64,
        "before_line": match before_line {
            None | Some(Value::Null) => Value::Null,
            Some(v) => Value::Number((cdp_term_bound(Some(v), 0.0, 0.0, 100000.0) as i64).into()),
        },
        "viewport_only": viewport_only,
    });
    format!(
        "/*cdp-read-terminal*/({})({})",
        CDP_READ_TERMINAL_FN,
        opts.to_string()
    )
}

fn cdp_build_focus_terminal_js(
    selector: Option<&Value>,
    index: Option<&Value>,
    terminal_id: Option<&Value>,
) -> String {
    let index_json: Value = match index {
        Some(Value::Number(n)) => match n.as_i64() {
            Some(i) if (0..=1000).contains(&i) => Value::Number(i.into()),
            _ => Value::Null,
        },
        _ => Value::Null,
    };
    let opts = serde_json::json!({
        "selector": take_utf16(&pl_as_string(selector, ""), 300),
        "index": index_json,
        "terminal_id": take_utf16(&pl_as_string(terminal_id, ""), 120),
    });
    format!(
        "/*cdp-focus-terminal*/({})({})",
        CDP_FOCUS_TERMINAL_FN,
        opts.to_string()
    )
}

fn cdp_format_terminal_read_result(data: &Value) -> String {
    let Some(terminals) = data.get("terminals").and_then(|v| v.as_array()) else {
        return "control_chrome_cdp: read_terminal returned no structured output.".to_string();
    };
    let detected = data.get("detected").and_then(|v| v.as_i64()).unwrap_or(0);
    let mut parts: Vec<String> = vec![format!(
        "control_chrome_cdp: read_terminal detected {} terminal(s).",
        detected
    )];
    if let Some(warning) = data.get("warning").and_then(|v| v.as_str()) {
        if !warning.is_empty() {
            parts.push(format!("Note: {}", warning));
        }
    }
    for terminal in terminals {
        let index = terminal.get("index").and_then(|v| v.as_i64()).unwrap_or(0);
        let kind = terminal.get("kind").and_then(|v| v.as_str()).unwrap_or("");
        let tid = terminal.get("terminalId").and_then(|v| v.as_str()).unwrap_or("");
        let selector = terminal.get("selector").and_then(|v| v.as_str()).unwrap_or("");
        let source = terminal.get("source").and_then(|v| v.as_str()).unwrap_or("");
        let total = match terminal.get("totalLines") {
            Some(Value::Number(n)) => n.to_string(),
            _ => "unknown".to_string(),
        };
        parts.push(format!(
            "Terminal [{}] {}{} ({}), source: {}, total lines: {}",
            index,
            kind,
            if tid.is_empty() {
                String::new()
            } else {
                format!(" id={}", tid)
            },
            selector,
            source,
            total
        ));
        if source == "unavailable" {
            parts.push(format!(
                "Unavailable: {}",
                terminal.get("warning").and_then(|v| v.as_str()).unwrap_or("")
            ));
        } else {
            let lines: Vec<String> = terminal
                .get("lines")
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .map(|l| l.as_str().unwrap_or("").to_string())
                        .collect()
                })
                .unwrap_or_default();
            if lines.is_empty() {
                parts.push("Output: (empty)".to_string());
            } else {
                parts.push(format!("Output:\n{}", lines.join("\n")));
            }
        }
        if let (Some(start_line), Some(total_lines)) = (
            terminal.get("startLine").and_then(|v| v.as_i64()),
            terminal.get("totalLines").and_then(|v| v.as_i64()),
        ) {
            parts.push(format!(
                "Read window starts at line {} (zero-based). For older lines call read_terminal with before_line={} and the same terminal_id.",
                start_line, start_line
            ));
            let _ = total_lines;
        }
        if source != "unavailable" {
            if let Some(w) = terminal.get("warning").and_then(|v| v.as_str()) {
                if !w.is_empty() {
                    parts.push(format!("Note: {}", w));
                }
            }
        }
    }
    parts.join("\n")
}

fn cdp_term_sessions_store() -> &'static Mutex<std::collections::HashMap<String, Value>> {
    static STORE: OnceLock<Mutex<std::collections::HashMap<String, Value>>> = OnceLock::new();
    STORE.get_or_init(|| Mutex::new(std::collections::HashMap::new()))
}

fn cdp_term_find_agent(text: &str) -> Option<String> {
    let recent: String = text.chars().rev().take(1200).collect::<String>().chars().rev().collect();
    let patterns: &[(&str, &str)] = &[
        (r"(?i)\bclaude\s+code\b|\bclaude\s+(?:sonnet|opus)\b", "claude-code (signature)"),
        (r"(?i)\bcodex\b", "codex (signature)"),
        (r"(?i)\bantigravity\b", "antigravity (signature)"),
        (r"(?i)\b(?:gemini\s+cli|gemini\s+code)\b", "gemini-cli (signature)"),
        (r"(?i)\b(?:aider|opencode)\b", "cli-agent (signature)"),
    ];
    for (pat, label) in patterns {
        if pl_content_matches(pat, &recent) {
            return Some(label.to_string());
        }
    }
    None
}

fn cdp_term_appended(old_text: &str, new_text: &str) -> (String, bool) {
    if old_text.is_empty() {
        return (new_text.to_string(), false);
    }
    if old_text == new_text {
        return (String::new(), false);
    }
    if let Some(rest) = new_text.strip_prefix(old_text) {
        return (rest.to_string(), false);
    }
    let max_len = old_text.len().min(new_text.len());
    let mut length = max_len;
    while length > 4 {
        if old_text.ends_with(&new_text[..length]) {
            return (new_text[length..].to_string(), false);
        }
        length -= 1;
    }
    (new_text.to_string(), true)
}

fn cdp_term_observe(scope: &str, pane: &Value) -> Value {
    let now = now_ms_i64();
    let index = pane.get("index").and_then(|v| v.as_i64()).unwrap_or(0);
    let terminal_id = pane
        .get("terminalId")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string())
        .unwrap_or_else(|| format!("index:{}", index));
    let raw_text: String = pane
        .get("lines")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .map(|l| l.as_str().unwrap_or("").to_string())
                .collect::<Vec<_>>()
                .join("\n")
        })
        .unwrap_or_default();
    let raw_text: String = {
        let chars: Vec<char> = raw_text.chars().collect();
        if chars.len() > 20000 {
            chars[chars.len() - 20000..].iter().collect()
        } else {
            raw_text
        }
    };
    let mut store = cdp_term_sessions_store().lock().unwrap();
    // prune expired + capacity
    store.retain(|_, s| now - s.get("updatedAt").and_then(|v| v.as_i64()).unwrap_or(0) <= 1_800_000);
    while store.len() > 80 {
        let first = store.keys().next().cloned();
        match first {
            Some(k) => {
                store.remove(&k);
            }
            None => break,
        }
    }
    let key = format!("{}\0{}", scope, terminal_id);
    let previous = store.get(&key).cloned();
    let prev_text = previous
        .as_ref()
        .and_then(|p| p.get("currentText"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let (delta, reset) = cdp_term_appended(&prev_text, &raw_text);
    let prev_cursor = previous
        .as_ref()
        .and_then(|p| p.get("cursor"))
        .and_then(|v| v.as_i64())
        .unwrap_or(0);
    let prev_changed_at = previous
        .as_ref()
        .and_then(|p| p.get("changedAt"))
        .and_then(|v| v.as_i64())
        .unwrap_or(now);
    let cursor = if !delta.is_empty() { prev_cursor + 1 } else { prev_cursor };
    let pending = previous
        .as_ref()
        .and_then(|p| p.get("pendingVerification"))
        .filter(|p| {
            now - p.get("at").and_then(|v| v.as_i64()).unwrap_or(0) < 1_800_000
        })
        .cloned();
    let mut next = serde_json::json!({
        "targetId": scope,
        "terminalId": terminal_id,
        "index": index,
        "kind": pane.get("kind").cloned().unwrap_or(Value::Null),
        "selector": pane.get("selector").cloned().unwrap_or(Value::Null),
        "source": pane.get("source").cloned().unwrap_or(Value::Null),
        "updatedAt": now,
        "changedAt": if !delta.is_empty() { now } else { prev_changed_at },
        "cursor": cursor,
        "currentText": raw_text,
        "agent": match cdp_term_find_agent(&raw_text) {
            Some(a) => Value::String(a),
            None => Value::Null,
        },
        "recentActions": previous
            .as_ref()
            .and_then(|p| p.get("recentActions").cloned())
            .unwrap_or_else(|| Value::Array(Vec::new())),
    });
    if let Some(p) = pending {
        next["pendingVerification"] = p;
    }
    let delta_tail: String = {
        let chars: Vec<char> = delta.chars().collect();
        if chars.len() > 12000 {
            chars[chars.len() - 12000..].iter().collect()
        } else {
            delta.clone()
        }
    };
    store.insert(key, next.clone());
    serde_json::json!({
        "changed": !delta.is_empty(),
        "delta": delta_tail,
        "reset": reset,
        "cursor": cursor,
        "session": next,
    })
}

fn cdp_term_record_action(scope: &str, terminal_id: &str, action: &str, dispatched: bool) {
    let mut store = cdp_term_sessions_store().lock().unwrap();
    let key = format!("{}\0{}", scope, terminal_id);
    if let Some(s) = store.get_mut(&key) {
        if let Some(arr) = s.get_mut("recentActions").and_then(|v| v.as_array_mut()) {
            arr.push(serde_json::json!({
                "action": action,
                "at": now_ms_i64(),
                "dispatched": dispatched,
            }));
            let excess = arr.len().saturating_sub(20);
            if excess > 0 {
                arr.drain(0..excess);
            }
        }
    }
}

fn cdp_term_set_pending(scope: &str, terminal_id: &str, marker: &str) {
    let mut store = cdp_term_sessions_store().lock().unwrap();
    let key = format!("{}\0{}", scope, terminal_id);
    if let Some(s) = store.get_mut(&key) {
        s["pendingVerification"] = serde_json::json!({"marker": marker, "at": now_ms_i64()});
    }
}

fn cdp_term_pending(scope: &str, terminal_id: &str) -> Option<String> {
    let store = cdp_term_sessions_store().lock().unwrap();
    let key = format!("{}\0{}", scope, terminal_id);
    let item = store.get(&key)?.get("pendingVerification")?;
    let at = item.get("at").and_then(|v| v.as_i64()).unwrap_or(0);
    if now_ms_i64() - at < 1_800_000 {
        item.get("marker").and_then(|v| v.as_str()).map(|s| s.to_string())
    } else {
        None
    }
}

fn cdp_term_clear_pending(scope: &str, terminal_id: &str) {
    let mut store = cdp_term_sessions_store().lock().unwrap();
    let key = format!("{}\0{}", scope, terminal_id);
    if let Some(s) = store.get_mut(&key) {
        if let Some(obj) = s.as_object_mut() {
            obj.remove("pendingVerification");
        }
    }
}

fn cdp_term_sessions_list() -> Vec<Value> {
    let mut store = cdp_term_sessions_store().lock().unwrap();
    let now = now_ms_i64();
    store.retain(|_, s| now - s.get("updatedAt").and_then(|v| v.as_i64()).unwrap_or(0) <= 1_800_000);
    while store.len() > 80 {
        let first = store.keys().next().cloned();
        match first {
            Some(k) => {
                store.remove(&k);
            }
            None => break,
        }
    }
    store
        .values()
        .map(|s| {
            let chars = s
                .get("currentText")
                .and_then(|v| v.as_str())
                .map(|t| t.len())
                .unwrap_or(0);
            let awaiting = s.get("pendingVerification").is_some();
            serde_json::json!({
                "targetId": s.get("targetId").cloned().unwrap_or(Value::Null),
                "terminalId": s.get("terminalId").cloned().unwrap_or(Value::Null),
                "index": s.get("index").cloned().unwrap_or(Value::Null),
                "kind": s.get("kind").cloned().unwrap_or(Value::Null),
                "source": s.get("source").cloned().unwrap_or(Value::Null),
                "agent": s.get("agent").cloned().unwrap_or(Value::Null),
                "updatedAt": s.get("updatedAt").cloned().unwrap_or(Value::Null),
                "changedAt": s.get("changedAt").cloned().unwrap_or(Value::Null),
                "cursor": s.get("cursor").cloned().unwrap_or(Value::Null),
                "outputChars": chars,
                "awaitingCompletion": awaiting,
                "recentActions": s.get("recentActions").cloned().unwrap_or(Value::Array(Vec::new())),
            })
        })
        .collect()
}

fn cdp_term_clear_sessions(target_scope: Option<&str>) {
    let mut store = cdp_term_sessions_store().lock().unwrap();
    match target_scope {
        None => store.clear(),
        Some(scope) => {
            store.retain(|_, s| s.get("targetId").and_then(|v| v.as_str()) != Some(scope));
        }
    }
}

fn cdp_term_command_risk(text: &str, allow_multiline: bool) -> (bool, String) {
    let value = text.trim();
    if value.is_empty() {
        return (true, "Empty command.".to_string());
    }
    let has_control = text
        .chars()
        .any(|c| { let cp = c as u32; cp < 0x20 && c != '\n' && c != '\r' && c != '\t' || cp == 0x7f });
    if has_control || (!allow_multiline && (text.contains('\r') || text.contains('\n'))) {
        return (true, "Multiline/control characters are not allowed.".to_string());
    }
    let hazards: &[&str] = &[
        r"(?i)(?:^|\s)(?:rm\s+-[\w]*r[\w]*f|rm\s+-[\w]*f[\w]*r|rmdir\s+/s|del\s+/s|format\s+[a-z]:|diskpart|mkfs\b|dd\s+if=)",
        r"(?i)(?:^|\s)(?:git\s+(?:reset\s+--hard|clean\s+-f|push\s+--force)|docker\s+(?:system\s+prune|volume\s+prune))\b",
        r"(?i)(?:^|\s)(?:shutdown|reboot|poweroff)\b",
    ];
    for pat in hazards {
        if pl_content_matches(pat, value) {
            return (
                true,
                "Potentially destructive shell command. Explicit allow_dangerous:true is required."
                    .to_string(),
            );
        }
    }
    (false, String::new())
}

fn cdp_term_writers() -> &'static Mutex<std::collections::HashSet<String>> {
    static W: OnceLock<Mutex<std::collections::HashSet<String>>> = OnceLock::new();
    W.get_or_init(|| Mutex::new(std::collections::HashSet::new()))
}

fn cdp_term_lock_path(config_dir: &str, scope: &str) -> PathBuf {
    use sha1::{Digest as _, Sha1};
    let digest = Sha1::digest(scope.as_bytes());
    let hex: String = digest.iter().map(|b| format!("{b:02x}")).collect();
    Path::new(config_dir)
        .join("locks")
        .join(format!("cdp-term-{}.lock", &hex[..16]))
}

fn cdp_term_lock_acquire_at(path: &Path) -> Result<(), ()> {
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    for _ in 0..2 {
        match std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(path)
        {
            Ok(mut file) => {
                use std::io::Write as _;
                let _ = writeln!(file, "pid={} at={}", std::process::id(), now_ms_i64());
                return Ok(());
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                let stale = std::fs::metadata(path)
                    .ok()
                    .and_then(|m| m.modified().ok())
                    .and_then(|t| t.elapsed().ok())
                    .map(|d| d.as_secs() > 300)
                    .unwrap_or(false);
                if stale {
                    let _ = std::fs::remove_file(path);
                    continue;
                }
                return Err(());
            }
            Err(_) => return Err(()),
        }
    }
    Err(())
}

fn cdp_term_lock_release_at(path: &Path) {
    let _ = std::fs::remove_file(path);
}

fn cdp_term_num(v: Option<&Value>, fallback: f64, max: f64) -> f64 {
    match v {
        None | Some(Value::Null) => fallback,
        Some(other) => match other.as_f64() {
            Some(n) if n.is_finite() => n.floor().clamp(0.0, max),
            _ => fallback,
        },
    }
}

fn cdp_term_prepare_input(text: &str, payload: &Value) -> Result<(String, String), String> {
    let multiline = text.contains('\r') || text.contains('\n');
    let requested = payload.get("multiline_mode");
    if let Some(req) = requested {
        if !matches!(req.as_str(), Some("reject" | "bracketed" | "base64" | "raw")) {
            return Err("multiline_mode must be reject, bracketed, base64 or raw.".to_string());
        }
    }
    if !multiline {
        return Ok((text.to_string(), "single".to_string()));
    }
    let mode = match requested.and_then(|v| v.as_str()) {
        Some(m) => m.to_string(),
        None => {
            if pl_content_matches(r"<<[^\n]*\n", text) {
                "base64".to_string()
            } else {
                "bracketed".to_string()
            }
        }
    };
    if mode == "reject" {
        return Err("multiline terminal input rejected by multiline_mode.".to_string());
    }
    if mode == "raw" {
        if payload.get("allow_dangerous") != Some(&Value::Bool(true)) {
            return Err("raw multi-line input can execute partial commands; explicit allow_dangerous:true required.".to_string());
        }
        return Ok((text.to_string(), mode));
    }
    if mode == "base64" {
        if payload.get("verify_shell").and_then(|v| v.as_str()) != Some("posix") {
            return Err("base64 multiline mode requires verify_shell:'posix' (known bash environment).".to_string());
        }
        use base64::{engine::general_purpose::STANDARD, Engine as _};
        let encoded = STANDARD.encode(text.as_bytes());
        return Ok((format!("printf '%s' '{}' | base64 -d | bash", encoded), mode));
    }
    Ok((
        format!("\x1b[200~{}\x1b[201~", text.replace("\r\n", "\n")),
        mode,
    ))
}

fn cdp_term_key_event(key: &str) -> Option<(Value, Value)> {
    let normalized: String = key
        .trim()
        .to_lowercase()
        .chars()
        .filter(|c| !c.is_whitespace())
        .collect();
    if let Some(rest) = normalized.strip_prefix('f') {
        if let Ok(n) = rest.parse::<i64>() {
            if (1..=12).contains(&n) {
                let code = format!("F{}", n);
                let wvkc = 112 + n - 1;
                return Some((
                    serde_json::json!({"type": "keyDown", "key": code, "code": code, "windowsVirtualKeyCode": wvkc, "nativeVirtualKeyCode": wvkc, "modifiers": 0}),
                    serde_json::json!({"type": "keyUp", "key": code, "code": code, "windowsVirtualKeyCode": wvkc, "nativeVirtualKeyCode": wvkc, "modifiers": 0}),
                ));
            }
        }
    }
    let spec: (&str, &str, i64, i64, Option<&str>) = match normalized.as_str() {
        "enter" => ("Enter", "Enter", 13, 0, Some("\r")),
        "tab" => ("Tab", "Tab", 9, 0, Some("\t")),
        "escape" => ("Escape", "Escape", 27, 0, None),
        "backspace" => ("Backspace", "Backspace", 8, 0, None),
        "delete" => ("Delete", "Delete", 46, 0, None),
        "arrowup" => ("ArrowUp", "ArrowUp", 38, 0, None),
        "arrowdown" => ("ArrowDown", "ArrowDown", 40, 0, None),
        "arrowleft" => ("ArrowLeft", "ArrowLeft", 37, 0, None),
        "arrowright" => ("ArrowRight", "ArrowRight", 39, 0, None),
        "home" => ("Home", "Home", 36, 0, None),
        "end" => ("End", "End", 35, 0, None),
        "pageup" => ("PageUp", "PageUp", 33, 0, None),
        "pagedown" => ("PageDown", "PageDown", 34, 0, None),
        "insert" => ("Insert", "Insert", 45, 0, None),
        "ctrl+c" => ("c", "KeyC", 67, 2, None),
        "ctrl+d" => ("d", "KeyD", 68, 2, None),
        "ctrl+l" => ("l", "KeyL", 76, 2, None),
        "ctrl+a" => ("a", "KeyA", 65, 2, None),
        "ctrl+e" => ("e", "KeyE", 69, 2, None),
        "ctrl+u" => ("u", "KeyU", 85, 2, None),
        "ctrl+k" => ("k", "KeyK", 75, 2, None),
        "ctrl+w" => ("w", "KeyW", 87, 2, None),
        "ctrl+r" => ("r", "KeyR", 82, 2, None),
        "ctrl+z" => ("z", "KeyZ", 90, 2, None),
        _ => return None,
    };
    let (key_name, code, wvkc, mods, text) = spec;
    let mut down = serde_json::json!({
        "type": "keyDown",
        "key": key_name,
        "code": code,
        "windowsVirtualKeyCode": wvkc,
        "nativeVirtualKeyCode": wvkc,
        "modifiers": mods,
    });
    if let Some(t) = text {
        down["text"] = Value::String(t.to_string());
        down["unmodifiedText"] = Value::String(t.to_string());
    }
    let up = serde_json::json!({
        "type": "keyUp",
        "key": key_name,
        "code": code,
        "windowsVirtualKeyCode": wvkc,
        "nativeVirtualKeyCode": wvkc,
        "modifiers": mods,
    });
    Some((down, up))
}

fn cdp_term_check_payload(payload: &Value) -> Option<String> {
    if let Some(idx) = payload.get("index") {
        if !idx.is_null() {
            let ok = idx
                .as_i64()
                .map(|i| (0..=1000).contains(&i) && idx.as_f64().map(|f| f.fract() == 0.0).unwrap_or(false))
                .unwrap_or(false);
            if !ok {
                return Some("terminal index must be an integer between 0 and 1000.".to_string());
            }
        }
    }
    if let Some(tid) = payload.get("terminal_id") {
        if !tid.is_null() {
            let ok = tid.as_str().map(|s| {
                s.len() >= 10
                    && s.to_lowercase().starts_with("term-")
                    && s.rsplit('-').next().map(|tail| {
                        !tail.is_empty()
                            && tail.len() <= 6
                            && tail.bytes().all(|b| b.is_ascii_digit())
                    }).unwrap_or(false)
                    && s[5..s.rfind('-').unwrap_or(5)]
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric())
            }).unwrap_or(false);
            if !ok {
                return Some(
                    "Invalid opaque terminal_id. Obtain a current id from read_terminal."
                        .to_string(),
                );
            }
        }
    }
    None
}

fn cdp_term_capture(
    client: &mut CdpClient,
    payload: &Value,
) -> Result<Value, String> {
    let get = |k: &str| payload.get(k);
    let expression = cdp_build_read_terminal_js(
        get("selector"),
        get("index"),
        get("terminal_id"),
        Some(&Value::Number(
            (cdp_term_num(get("max_lines"), 80.0, 1e9) as i64).into(),
        )),
        Some(&Value::Number(
            (cdp_term_num(get("max_chars"), 20000.0, 1e9) as i64).into(),
        )),
        get("before_line"),
        payload.get("viewport_only") == Some(&Value::Bool(true)),
    );
    let res = client.call(
        "Runtime.evaluate",
        serde_json::json!({"expression": expression, "returnByValue": true}),
    )?;
    if res.get("exceptionDetails").is_some() {
        return Err("Terminal read page evaluation failed.".to_string());
    }
    let value = res
        .pointer("/result/value")
        .cloned()
        .unwrap_or(Value::Null);
    if value.get("terminals").and_then(|v| v.as_array()).is_none() {
        return Err("Terminal read returned no structured data.".to_string());
    }
    Ok(value)
}

fn cdp_term_wants_visual(payload: &Value) -> bool {
    payload.get("allow_visual_fallback") == Some(&Value::Bool(true))
        || payload.get("auto_crop_screenshot") == Some(&Value::Bool(true))
}

fn cdp_term_visual_fallback(
    client: &mut CdpClient,
    pane: &Value,
) -> Value {
    let terminal_id = pane
        .get("terminalId")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let rect = pane.get("rect").cloned().unwrap_or(Value::Null);
    let (rw, rh) = (
        rect.get("width").and_then(|v| v.as_f64()).unwrap_or(0.0),
        rect.get("height").and_then(|v| v.as_f64()).unwrap_or(0.0),
    );
    if rw <= 0.0 || rh <= 0.0 {
        return serde_json::json!({
            "status": "unavailable",
            "source": "unavailable",
            "reason": "Terminal has no visible bounding box for screenshot.",
            "terminalId": terminal_id,
        });
    }
    let rx = rect.get("x").and_then(|v| v.as_f64()).unwrap_or(0.0);
    let ry = rect.get("y").and_then(|v| v.as_f64()).unwrap_or(0.0);
    let x = rx.max(0.0).floor();
    let y = ry.max(0.0).floor();
    let neg_x = (-rx).max(0.0);
    let height_neg = (-ry).max(0.0);
    let width = (rw - neg_x).ceil().min(1400.0);
    let height = (rh - height_neg).ceil().min(900.0);
    let shot_result: Result<Value, String> = (|| {
        if width < 1.0 || height < 1.0 {
            return Err("terminal is off-screen".to_string());
        }
        client.call(
            "Page.captureScreenshot",
            serde_json::json!({"format": "png", "fromSurface": true, "captureBeyondViewport": false, "clip": {"x": x, "y": y, "width": width, "height": height, "scale": 1}}),
        )
    })();
    match shot_result {
        Ok(shot) => {
            let data = shot.get("data").and_then(|v| v.as_str()).unwrap_or("").to_string();
            let omitted = utf16_len(&data) > 1_500_000;
            serde_json::json!({
                "status": "visual_only_unverified",
                "source": "canvas-visual",
                "terminalId": terminal_id,
                "completionVerified": false,
                "exitCode": Value::Null,
                "output": Value::Null,
                "rect": {"x": x, "y": y, "width": width, "height": height},
                "screenshot": if omitted { Value::Null } else { Value::String(format!("data:image/png;base64,{}", data)) },
                "warning": format!(
                    "Screenshot pixels only; no text, output change, shell exit code or command completion can be verified.{}",
                    if omitted { " Image was omitted due to size." } else { "" }
                ),
            })
        }
        Err(e) => serde_json::json!({
            "status": "unavailable",
            "source": "unavailable",
            "terminalId": terminal_id,
            "reason": format!("Terminal screenshot failed: {}", e),
        }),
    }
}

fn cdp_term_focus_and_dispatch(
    client: &mut CdpClient,
    scope: &str,
    payload: &Value,
    command: &str,
) -> Result<(bool, String), String> {
    let text = payload
        .get("text")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let is_write = command == "write_terminal";
    if is_write && text.is_empty() {
        return Ok((
            false,
            "write_terminal requires nonempty payload {\"text\":\"...\"}.".to_string(),
        ));
    }
    if is_write && utf16_len(&text) > 4000 {
        return Ok((false, "write_terminal text exceeds 4000 characters.".to_string()));
    }
    let (prepared_text, prepared_mode) = if is_write {
        match cdp_term_prepare_input(&text, payload) {
            Ok(pair) => pair,
            Err(reason) => return Ok((false, reason)),
        }
    } else {
        (String::new(), "single".to_string())
    };
    if is_write && utf16_len(&prepared_text) > 8000 {
        return Ok((false, "encoded terminal input exceeds 8000 characters.".to_string()));
    }
    let enter = payload.get("enter") == Some(&Value::Bool(true));
    if is_write && (enter || text.contains('\r') || text.contains('\n')) {
        let (blocked, reason) = cdp_term_command_risk(&text, true);
        if blocked && payload.get("allow_dangerous") != Some(&Value::Bool(true)) {
            return Ok((false, reason));
        }
    }
    let key_name = if is_write {
        "Enter".to_string()
    } else {
        payload
            .get("key")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string()
    };
    let key_event = cdp_term_key_event(&key_name);
    if !is_write && key_event.is_none() {
        return Ok((false, "unsupported terminal key.".to_string()));
    }
    let focus_expr = cdp_build_focus_terminal_js(
        payload.get("selector"),
        payload.get("index"),
        payload.get("terminal_id"),
    );
    let response = client.call(
        "Runtime.evaluate",
        serde_json::json!({"expression": focus_expr, "returnByValue": true}),
    )?;
    if response.get("exceptionDetails").is_some() {
        return Ok((false, "terminal focus evaluation raised an exception.".to_string()));
    }
    let focus = response
        .pointer("/result/value")
        .cloned()
        .unwrap_or(Value::Null);
    if focus.get("ok") != Some(&Value::Bool(true)) {
        let reason = focus
            .get("reason")
            .and_then(|v| v.as_str())
            .unwrap_or("could not focus input.");
        return Ok((false, format!("terminal input not sent: {}", reason)));
    }
    if is_write {
        client.call(
            "Input.insertText",
            serde_json::json!({"text": prepared_text}),
        )?;
    }
    if !is_write || enter {
        if let Some((down, up)) = &key_event {
            if key_name.to_lowercase() == "enter" {
                let mut raw_down = down.as_object().cloned().unwrap_or_default();
                raw_down.remove("text");
                raw_down.remove("unmodifiedText");
                raw_down.insert(
                    "type".to_string(),
                    Value::String("rawKeyDown".to_string()),
                );
                client.call(
                    "Input.dispatchKeyEvent",
                    Value::Object(raw_down),
                )?;
                client.call(
                    "Input.dispatchKeyEvent",
                    serde_json::json!({"type": "char", "key": "Enter", "code": "Enter", "windowsVirtualKeyCode": 13, "text": "\r", "unmodifiedText": "\r"}),
                )?;
            } else {
                client.call("Input.dispatchKeyEvent", down.clone())?;
            }
            client.call("Input.dispatchKeyEvent", up.clone())?;
        }
    }
    let terminal_index = focus.get("terminalIndex").and_then(|v| v.as_i64()).unwrap_or(0);
    let kind = focus
        .get("kind")
        .and_then(|v| v.as_str())
        .unwrap_or("web-terminal");
    let destination = format!("terminal [{}] {}", terminal_index, kind);
    let focus_tid = focus
        .get("terminalId")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string())
        .unwrap_or_else(|| format!("index:{}", terminal_index));
    cdp_term_record_action(scope, &focus_tid, command, true);
    let message = if is_write {
        format!(
            "dispatched {} character(s) to {} using {} mode{}",
            utf16_len(&text),
            destination,
            prepared_mode,
            if enter {
                " and sent Enter"
            } else {
                " (Enter not sent)"
            }
        ) + ". Input was dispatched; command execution is not verified."
    } else {
        format!(
            "dispatched key {} to {}. Key was dispatched; terminal reaction is not verified.",
            key_name, destination
        )
    };
    Ok((true, message))
}

fn cdp_term_poll(
    client: &mut CdpClient,
    scope: &str,
    payload: &Value,
    wait_ms: i64,
    expected: &str,
    marker: Option<&str>,
) -> Result<Value, String> {
    let deadline = now_ms_i64() + wait_ms;
    let mut combined = String::new();
    let mut polls: i64 = 0;
    let mut found_exit_code: Option<i64> = None;
    let mut last_changed: bool;
    let mut last_reset: bool;
    let mut last_cursor: Option<i64>;
    let mut last_terminal_id: Option<String>;
    let mut last_agent: Option<String>;
    loop {
        let mut cap_payload = payload.as_object().cloned().unwrap_or_default();
        if !cap_payload.contains_key("max_lines") {
            cap_payload.insert("max_lines".to_string(), Value::Number(200.into()));
        }
        let result = cdp_term_capture(client, &Value::Object(cap_payload))?;
        let terminals = result
            .get("terminals")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();
        if terminals.len() != 1 {
            return Ok(serde_json::json!({
                "status": "unavailable",
                "reason": "Watch requires one matching terminal; specify index or terminal_id.",
                "detected": result.get("detected").cloned().unwrap_or(Value::Null),
            }));
        }
        let term = &terminals[0];
        if term.get("source").and_then(|v| v.as_str()) == Some("unavailable") {
            if cdp_term_wants_visual(payload) {
                return Ok(cdp_term_visual_fallback(client, term));
            }
            return Ok(serde_json::json!({
                "status": "unavailable",
                "reason": term.get("warning").cloned().unwrap_or(Value::Null),
            }));
        }
        let observed = cdp_term_observe(scope, term);
        last_changed = observed.get("changed").and_then(|v| v.as_bool()).unwrap_or(false);
        last_reset = observed.get("reset").and_then(|v| v.as_bool()).unwrap_or(false);
        last_cursor = observed.get("cursor").and_then(|v| v.as_i64());
        let session = observed.get("session").cloned().unwrap_or(Value::Null);
        let session_tid = session
            .get("terminalId")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        last_terminal_id = if session_tid.is_empty() { None } else { Some(session_tid.clone()) };
        last_agent = session
            .get("agent")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string());
        let verification_marker: Option<String> = marker
            .map(|s| s.to_string())
            .or_else(|| cdp_term_pending(scope, &session_tid));
        polls += 1;
        let delta = observed.get("delta").and_then(|v| v.as_str()).unwrap_or("");
        if !delta.is_empty() {
            if !combined.is_empty() {
                combined.push('\n');
            }
            combined.push_str(delta);
            let chars: Vec<char> = combined.chars().collect();
            if chars.len() > 12000 {
                combined = chars[chars.len() - 12000..].iter().collect();
            }
        }
        if let Some(m) = &verification_marker {
            let pattern = format!(r"(?:^|\n){}:(-?\d+)(?:\r?\n|$)", regex::escape(m));
            if let Ok(re) = regex::Regex::new(&pattern) {
                if let Some(caps) = re.captures(&combined) {
                    if let Some(code) = caps.get(1).and_then(|g| g.as_str().parse::<i64>().ok()) {
                        found_exit_code = Some(code);
                        cdp_term_clear_pending(scope, &session_tid);
                        break;
                    }
                }
            }
        }
        if !expected.is_empty() && combined.contains(expected) {
            break;
        }
        if last_changed && expected.is_empty() && verification_marker.is_none() {
            break;
        }
        if now_ms_i64() >= deadline {
            break;
        }
        let remaining = (deadline - now_ms_i64()).clamp(1, 400);
        std::thread::sleep(std::time::Duration::from_millis(remaining as u64));
    }
    let expected_matched = !expected.is_empty() && combined.contains(expected);
    let status = if found_exit_code.is_some() {
        "exit_code_observed"
    } else if expected_matched {
        "expected_output_observed"
    } else if last_changed {
        "output_changed_unverified"
    } else {
        "timed_out_unverified"
    };
    let mut output = combined.clone();
    if let Some(m) = marker {
        let pattern = format!(r"(?:^|\n){}:-?\d+(?:\r?\n|$)", regex::escape(m));
        if let Ok(re) = regex::Regex::new(&pattern) {
            output = re.replace_all(&output, "\n").into_owned();
        }
    }
    let output_tail: String = {
        let chars: Vec<char> = output.chars().collect();
        if chars.len() > 12000 {
            chars[chars.len() - 12000..].iter().collect()
        } else {
            output
        }
    };
    Ok(serde_json::json!({
        "status": status,
        "exitCode": match found_exit_code {
            Some(c) => Value::Number(c.into()),
            None => Value::Null,
        },
        "completionVerified": found_exit_code.is_some(),
        "expectedOutputMatched": expected_matched,
        "output": output_tail,
        "reset": last_reset,
        "cursor": match last_cursor {
            Some(c) => Value::Number(c.into()),
            None => Value::Null,
        },
        "terminalId": match last_terminal_id {
            Some(t) => Value::String(t),
            None => Value::Null,
        },
        "agent": match last_agent {
            Some(a) => Value::String(a),
            None => Value::Null,
        },
        "polls": polls,
    }))
}

fn cdp_term_verified_shell_line(original: &str, shell: &str, marker: &str) -> String {
    if shell == "posix" {
        format!("{}; __sa_exit=$?; printf '\\n{}:%s\\n' \"$__sa_exit\"", original, marker)
    } else {
        format!(
            "{}; $__sa_exit = if ($?) {{ 0 }} else {{ if ($LASTEXITCODE) {{ $LASTEXITCODE }} else {{ 1 }} }}; Write-Output \"{}:$__sa_exit\"",
            original, marker
        )
    }
}

fn cdp_execute_terminal(
    port: u16,
    target_id_opt: Option<&str>,
    agent_id_opt: Option<&str>,
    command: &str,
    payload: &Value,
) -> Result<String, String> {
    if command == "list_terminal_sessions" || command == "monitor_terminal_agents" {
        let mut sessions = cdp_term_sessions_list();
        if command == "monitor_terminal_agents" {
            sessions.retain(|s| {
                s.get("agent")
                    .and_then(|v| v.as_str())
                    .map(|a| !a.is_empty())
                    .unwrap_or(false)
            });
        }
        return Ok(serde_json::json!({"sessions": sessions}).to_string());
    }
    if command == "clear_terminal_sessions" {
        let scope_arg = payload
            .get("targetId")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .map(|s| s.to_string());
        cdp_term_clear_sessions(scope_arg.as_deref());
        return Ok(
            "control_chrome_cdp: terminal observation cache cleared (no terminal processes affected)."
                .to_string(),
        );
    }
    if let Some(bad) = cdp_term_check_payload(payload) {
        return Ok(format!("control_chrome_cdp failed: {}", bad));
    }
    let picked = cdp_pick_page_target(port, target_id_opt)?;
    let tid = picked
        .get("id")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let scope = format!("port{}:{}", port, tid);
    let needs_writer = matches!(command, "write_terminal" | "send_terminal_key" | "execute_terminal");
    let writer_lock_path = cdp_term_lock_path(&current_config().config_dir, &scope);
    if needs_writer {
        let mut writers = cdp_term_writers().lock().unwrap();
        if writers.contains(&scope) {
            return Ok("control_chrome_cdp failed: terminal writer busy for this CDP target; retry after the active command completes.".to_string());
        }
        if cdp_term_lock_acquire_at(&writer_lock_path).is_err() {
            return Ok("control_chrome_cdp failed: terminal writer busy for this CDP target; retry after the active command completes.".to_string());
        }
        writers.insert(scope.clone());
    }
    let result = (|| -> Result<String, String> {
        let (mut client, _, _) = cdp_page_client(port, Some(&tid))?;
        if command == "read_terminal" || command == "read_terminal_delta" {
            let result = cdp_term_capture(&mut client, payload)?;
            let terminals = result
                .get("terminals")
                .and_then(|v| v.as_array())
                .cloned()
                .unwrap_or_default();
            if cdp_term_wants_visual(payload)
                && terminals.len() == 1
                && terminals[0].get("source").and_then(|v| v.as_str()) == Some("unavailable")
            {
                return Ok(cdp_term_visual_fallback(&mut client, &terminals[0]).to_string());
            }
            if command == "read_terminal" {
                return Ok(cdp_format_terminal_read_result(&result));
            }
            let mut observations: Vec<Value> = Vec::new();
            for pane in &terminals {
                if pane.get("source").and_then(|v| v.as_str()) == Some("unavailable") {
                    observations.push(serde_json::json!({
                        "index": pane.get("index").cloned().unwrap_or(Value::Null),
                        "terminalId": pane.get("terminalId").cloned().unwrap_or(Value::Null),
                        "status": "unavailable",
                        "warning": pane.get("warning").cloned().unwrap_or(Value::Null),
                    }));
                    continue;
                }
                let o = cdp_term_observe(&scope, pane);
                observations.push(serde_json::json!({
                    "index": pane.get("index").cloned().unwrap_or(Value::Null),
                    "terminalId": pane.get("terminalId").cloned().unwrap_or(Value::Null),
                    "changed": o.get("changed").cloned().unwrap_or(Value::Null),
                    "delta": o.get("delta").cloned().unwrap_or(Value::Null),
                    "cursor": o.get("cursor").cloned().unwrap_or(Value::Null),
                    "reset": o.get("reset").cloned().unwrap_or(Value::Null),
                    "agent": o.pointer("/session/agent").cloned().unwrap_or(Value::Null),
                    "source": pane.get("source").cloned().unwrap_or(Value::Null),
                }));
            }
            let mut out = serde_json::json!({
                "detected": result.get("detected").cloned().unwrap_or(Value::Null),
                "observations": observations,
            });
            if let Some(w) = result.get("warning") {
                if !w.is_null() {
                    out["warning"] = w.clone();
                }
            }
            return Ok(out.to_string());
        }
        if command == "recover_terminal" {
            let mut result = cdp_term_capture(&mut client, payload)?;
            let mut rebound = false;
            let count_f = |r: &Value| {
                r.get("terminals")
                    .and_then(|v| v.as_array())
                    .map(|a| a.len())
                    .unwrap_or(0)
            };
            if count_f(&result) != 1
                && payload.get("rebind_on_reload") == Some(&Value::Bool(true))
                && payload.get("terminal_id").and_then(|v| v.as_str()).map(|s| !s.is_empty()).unwrap_or(false)
            {
                let mut stripped = payload.as_object().cloned().unwrap_or_default();
                stripped.remove("terminal_id");
                stripped.remove("index");
                result = cdp_term_capture(&mut client, &Value::Object(stripped))?;
                rebound = count_f(&result) == 1;
            }
            if count_f(&result) != 1 {
                return Ok(serde_json::json!({
                    "status": "unavailable",
                    "rebound": false,
                    "reason": "Cannot identify a unique terminal after reconnect. Run list_targets/read_terminal and choose a new terminal_id.",
                    "detected": result.get("detected").cloned().unwrap_or(Value::Null),
                })
                .to_string());
            }
            let pane = result
                .get("terminals")
                .and_then(|v| v.as_array())
                .and_then(|a| a.first())
                .cloned()
                .unwrap_or(Value::Null);
            let observed = if pane.get("source").and_then(|v| v.as_str()) == Some("unavailable") {
                None
            } else {
                Some(cdp_term_observe(&scope, &pane))
            };
            let warning = if rebound {
                Value::String(
                    "Terminal id changed after reload; verify identity before writing."
                        .to_string(),
                )
            } else {
                pane.get("warning").cloned().unwrap_or(Value::Null)
            };
            return Ok(serde_json::json!({
                "status": if observed.is_some() { "connected" } else { "unavailable" },
                "rebound": rebound,
                "targetId": tid,
                "terminalId": pane.get("terminalId").cloned().unwrap_or(Value::Null),
                "index": pane.get("index").cloned().unwrap_or(Value::Null),
                "source": pane.get("source").cloned().unwrap_or(Value::Null),
                "cursor": observed.as_ref().and_then(|o| o.get("cursor").cloned()).unwrap_or(Value::Null),
                "warning": warning,
            })
            .to_string());
        }
        if command == "write_terminal" || command == "send_terminal_key" {
            let (ok, message) = cdp_term_focus_and_dispatch(&mut client, &scope, payload, command)?;
            return Ok(format!(
                "control_chrome_cdp{}{}",
                if ok { ": " } else { " failed: " },
                message
            ));
        }
        if command == "watch_terminal" {
            let baseline = cdp_term_capture(&mut client, payload)?;
            let bterms = baseline
                .get("terminals")
                .and_then(|v| v.as_array())
                .cloned()
                .unwrap_or_default();
            if bterms.len() == 1
                && bterms[0].get("source").and_then(|v| v.as_str()) != Some("unavailable")
            {
                let pane = &bterms[0];
                let id = pane
                    .get("terminalId")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                    .map(|s| s.to_string())
                    .unwrap_or_else(|| {
                        format!(
                            "index:{}",
                            pane.get("index").and_then(|v| v.as_i64()).unwrap_or(0)
                        )
                    });
                let known = {
                    let list = cdp_term_sessions_list();
                    list.iter().any(|s| {
                        s.get("targetId").and_then(|v| v.as_str()) == Some(scope.as_str())
                            && s.get("terminalId").and_then(|v| v.as_str()) == Some(id.as_str())
                    })
                };
                if !known {
                    cdp_term_observe(&scope, pane);
                }
            }
            let wait_ms = cdp_term_num(payload.get("wait_ms"), 5000.0, 15000.0) as i64;
            let expected: String = payload
                .get("expected_output")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .chars()
                .take(250)
                .collect();
            let polled = cdp_term_poll(&mut client, &scope, payload, wait_ms, &expected, None)?;
            return Ok(polled.to_string());
        }
        if command == "execute_terminal" {
            let original = payload
                .get("text")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            if original.is_empty() || utf16_len(&original) > 3400 {
                return Ok(
                    "control_chrome_cdp failed: execute_terminal requires 1-3400 characters of text."
                        .to_string(),
                );
            }
            let (blocked, _reason) = cdp_term_command_risk(&original, true);
            if blocked && payload.get("allow_dangerous") != Some(&Value::Bool(true)) {
                let (_, reason) = cdp_term_command_risk(&original, true);
                return Ok(format!("control_chrome_cdp failed: {}", reason));
            }
            let shell_opt = payload.get("verify_shell").and_then(|v| v.as_str()).map(|s| s.to_string());
            if let Some(shell) = &shell_opt {
                if shell != "posix" && shell != "powershell" {
                    return Ok(
                        "control_chrome_cdp failed: verify_shell must be posix or powershell."
                            .to_string(),
                    );
                }
            }
            let mut baseline_payload = payload.as_object().cloned().unwrap_or_default();
            if !baseline_payload.contains_key("max_lines") {
                baseline_payload.insert("max_lines".to_string(), Value::Number(200.into()));
            }
            let baseline = cdp_term_capture(&mut client, &Value::Object(baseline_payload.clone()))?;
            let bterms = baseline
                .get("terminals")
                .and_then(|v| v.as_array())
                .cloned()
                .unwrap_or_default();
            if bterms.len() != 1
                || (bterms[0].get("source").and_then(|v| v.as_str()) == Some("unavailable")
                    && !cdp_term_wants_visual(payload))
            {
                return Ok("control_chrome_cdp failed: execute_terminal needs exactly one readable terminal (or explicitly opt into allow_visual_fallback); use read_terminal and select terminal_id.".to_string());
            }
            let base = bterms[0].clone();
            let base_index = base.get("index").cloned().unwrap_or(Value::Null);
            let base_tid = base
                .get("terminalId")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let (session_tid, has_session) =
                if base.get("source").and_then(|v| v.as_str()) == Some("unavailable") {
                    (String::new(), false)
                } else {
                    let o = cdp_term_observe(&scope, &base);
                    let t = o
                        .pointer("/session/terminalId")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string();
                    (t, true)
                };
            if has_session
                && cdp_term_pending(&scope, &session_tid).is_some()
                && payload.get("force_new_command") != Some(&Value::Bool(true))
            {
                return Ok("control_chrome_cdp failed: a previous shell-marker command is still awaiting completion. Use watch_terminal or explicit force_new_command:true.".to_string());
            }
            let (prepared_text, prepared_mode) = match cdp_term_prepare_input(&original, payload) {
                Ok(pair) => pair,
                Err(reason) => {
                    return Ok(format!("control_chrome_cdp failed: {}", reason));
                }
            };
            if (original.contains('\r') || original.contains('\n'))
                && prepared_mode == "bracketed"
                && shell_opt.is_some()
            {
                return Ok("control_chrome_cdp failed: verified multiline scripts require multiline_mode:'base64' and verify_shell:'posix'.".to_string());
            }
            let marker: Option<String> = shell_opt.as_ref().map(|_| {
                let hex: String = rand_bytes(10).iter().map(|b| format!("{:02x}", b)).collect();
                format!("__SA_EXIT_{}", hex)
            });
            let line = if prepared_mode == "bracketed" {
                original.clone()
            } else if let (Some(shell), Some(m)) = (&shell_opt, &marker) {
                cdp_term_verified_shell_line(&prepared_text, shell, m)
            } else {
                prepared_text.clone()
            };
            if utf16_len(&line) > 8000 {
                return Ok(
                    "control_chrome_cdp failed: wrapped command exceeds 8000 characters."
                        .to_string(),
                );
            }
            let mut dispatch_payload = payload.as_object().cloned().unwrap_or_default();
            dispatch_payload.insert("index".to_string(), base_index.clone());
            dispatch_payload.insert(
                "terminal_id".to_string(),
                if base_tid.is_empty() {
                    Value::Null
                } else {
                    Value::String(base_tid.clone())
                },
            );
            dispatch_payload.insert("text".to_string(), Value::String(line.clone()));
            dispatch_payload.insert("enter".to_string(), Value::Bool(true));
            match prepared_mode.as_str() {
                "bracketed" => {
                    dispatch_payload.insert(
                        "multiline_mode".to_string(),
                        Value::String("bracketed".to_string()),
                    );
                }
                "raw" => {
                    dispatch_payload.insert(
                        "multiline_mode".to_string(),
                        Value::String("raw".to_string()),
                    );
                }
                _ => {
                    dispatch_payload.remove("multiline_mode");
                }
            }
            let (sent_ok, sent_msg) = cdp_term_focus_and_dispatch(
                &mut client,
                &scope,
                &Value::Object(dispatch_payload),
                "write_terminal",
            )?;
            if !sent_ok {
                return Ok(format!("control_chrome_cdp failed: {}", sent_msg));
            }
            if let (Some(m), true) = (&marker, has_session) {
                cdp_term_set_pending(&scope, &session_tid, m);
            }
            let wait_ms = cdp_term_num(payload.get("wait_ms"), 6000.0, 15000.0) as i64;
            let expected: String = payload
                .get("expected_output")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .chars()
                .take(250)
                .collect();
            let mut poll_payload = payload.as_object().cloned().unwrap_or_default();
            poll_payload.insert("index".to_string(), base_index.clone());
            poll_payload.insert(
                "terminal_id".to_string(),
                if base_tid.is_empty() {
                    Value::Null
                } else {
                    Value::String(base_tid.clone())
                },
            );
            let polled = cdp_term_poll(
                &mut client,
                &scope,
                &Value::Object(poll_payload),
                wait_ms,
                &expected,
                marker.as_deref(),
            )?;
            let mut out = Map::new();
            out.insert(
                "command".to_string(),
                Value::String("execute_terminal".to_string()),
            );
            out.insert("dispatched".to_string(), Value::Bool(true));
            out.insert("riskOverride".to_string(), Value::Bool(blocked));
            out.insert(
                "verification".to_string(),
                Value::String(shell_opt.clone().unwrap_or_else(|| "none".to_string())),
            );
            if let Value::Object(pm) = polled {
                for (k2, v2) in pm {
                    out.insert(k2, v2);
                }
            }
            return Ok(Value::Object(out).to_string());
        }
        Ok(format!(
            "control_chrome_cdp failed: unsupported terminal command {}",
            command
        ))
    })();
    if needs_writer {
        let mut writers = cdp_term_writers().lock().unwrap();
        writers.remove(&scope);
        cdp_term_lock_release_at(&writer_lock_path);
    }
    let _ = agent_id_opt;
    result
}

#[allow(dead_code)]
struct CdpArchiveInner {
    id: String,
    target_key: String,
    actor_id: String,
    generation: String,
    directory: String,
    start_ms: i64,
    preset: String,
    fps: i64,
    width: i64,
    height: i64,
    crf: i64,
    status: String,
    frames: i64,
    dropped: i64,
    consecutive_failures: i64,
    commands: i64,
    diagnostics: i64,
    problems: Vec<String>,
    total_frame_bytes: i64,
    last_capture_at: i64,
    encoder_stdin: Option<std::process::ChildStdin>,
    encoder_exit: std::sync::Arc<Mutex<Option<(i32, String)>>>,
    stop_diagnostics: bool,
    finalized: bool,
    final_manifest: Option<Value>,
}

fn cdp_archive_store() -> &'static Mutex<std::collections::HashMap<String, std::sync::Arc<Mutex<CdpArchiveInner>>>> {
    static STORE: OnceLock<Mutex<std::collections::HashMap<String, std::sync::Arc<Mutex<CdpArchiveInner>>>>> =
        OnceLock::new();
    STORE.get_or_init(|| Mutex::new(std::collections::HashMap::new()))
}

fn cdp_archive_scope_key(target_key: &str, actor: &str) -> String {
    format!("{}\0{}", target_key, actor)
}

fn cdp_archive_safe_error(message: &str) -> String {
    let lower = message.to_lowercase();
    if ["ffmpeg", "encoder", "codec", "pipe:"].iter().any(|k| lower.contains(k)) {
        "RECORDING_ENCODER_ERROR".to_string()
    } else if ["screenshot", "target", "detach", "websocket", "navigation", "capture", "frame"]
        .iter()
        .any(|k| lower.contains(k))
    {
        "RECORDING_CAPTURE_ERROR".to_string()
    } else if ["lease", "owner", "generation", "permission", "authorized"]
        .iter()
        .any(|k| lower.contains(k))
    {
        "RECORDING_OWNERSHIP_ERROR".to_string()
    } else if ["directory", "filesystem", "file", "write", "space", "enoent", "eacces", "eperm"]
        .iter()
        .any(|k| lower.contains(k))
    {
        "RECORDING_STORAGE_ERROR".to_string()
    } else {
        "RECORDING_OPERATION_ERROR".to_string()
    }
}

enum CdpArchiveWrite {
    Line(PathBuf, String),
    Flush(std::sync::mpsc::Sender<()>),
}

fn cdp_archive_writer() -> &'static Mutex<std::sync::mpsc::Sender<CdpArchiveWrite>> {
    static WRITER: OnceLock<Mutex<std::sync::mpsc::Sender<CdpArchiveWrite>>> = OnceLock::new();
    WRITER.get_or_init(|| {
        let (tx, rx) = std::sync::mpsc::channel::<CdpArchiveWrite>();
        std::thread::spawn(move || {
            while let Ok(message) = rx.recv() {
                match message {
                    CdpArchiveWrite::Line(path, line) => {
                        use std::io::Write as _;
                        if let Ok(mut f) = std::fs::OpenOptions::new()
                            .create(true)
                            .append(true)
                            .open(&path)
                        {
                            let _ = writeln!(f, "{line}");
                        }
                    }
                    CdpArchiveWrite::Flush(ack) => {
                        let _ = ack.send(());
                    }
                }
            }
        });
        Mutex::new(tx)
    })
}

fn cdp_archive_append_line(dir: &str, file: &str, payload: &Value) {
    let path = Path::new(dir).join(file);
    if let Ok(sender) = cdp_archive_writer().lock() {
        let _ = sender.send(CdpArchiveWrite::Line(path, payload.to_string()));
    }
}

fn cdp_archive_flush() {
    let (tx, rx) = std::sync::mpsc::channel::<()>();
    if let Ok(sender) = cdp_archive_writer().lock() {
        if sender.send(CdpArchiveWrite::Flush(tx)).is_ok() {
            let _ = rx.recv_timeout(std::time::Duration::from_secs(5));
        }
    }
}

fn cdp_archive_public_status(item: &CdpArchiveInner) -> Value {
    let source = if item.target_key.starts_with("native:") {
        "native-window-exact-window"
    } else if item.target_key.starts_with("delegate:") {
        "delegate-cdp-exact-tab"
    } else {
        "managed-cdp-exact-tab"
    };
    serde_json::json!({
        "recordingId": item.id,
        "status": item.status,
        "startedAt": ms_to_iso8601(item.start_ms),
        "elapsedMs": (now_ms_i64() - item.start_ms).max(0),
        "video": true,
        "source": source,
        "fps": item.fps,
        "videoPreset": item.preset,
        "videoWidth": item.width,
        "videoHeight": item.height,
        "frameCount": item.frames,
        "droppedFrames": item.dropped,
        "commandCount": item.commands,
        "diagnosticCount": item.diagnostics,
        "directory": item.directory,
        "videoFile": format!("{}/video.mp4", item.directory),
        "transcriptFile": format!("{}/transcript.jsonl", item.directory),
        "diagnosticsFile": format!("{}/diagnostics.jsonl", item.directory),
        "consoleFile": format!("{}/console.jsonl", item.directory),
        "networkFile": format!("{}/network.jsonl", item.directory),
        "errorsFile": format!("{}/errors.jsonl", item.directory),
        "manifestFile": format!("{}/manifest.json", item.directory),
        "errors": item.problems.clone(),
    })
}

fn cdp_archive_find(
    target_key: &str,
    actor: &str,
    generation: &str,
) -> Result<std::sync::Arc<Mutex<CdpArchiveInner>>, String> {
    let store = cdp_archive_store().lock().unwrap();
    let item = store
        .get(&cdp_archive_scope_key(target_key, actor))
        .cloned()
        .ok_or_else(|| {
            "Session recording not available for this verified actor and target generation."
                .to_string()
        })?;
    let gen_ok = item.lock().unwrap().generation == generation;
    if !gen_ok {
        return Err(
            "Session recording not available for this verified actor and target generation."
                .to_string(),
        );
    }
    Ok(item)
}

fn cdp_archive_preset(value: Option<&Value>) -> Result<(String, i64, i64, i64, i64), String> {
    match value {
        None | Some(Value::Null) => Ok(("standard".to_string(), 5, 960, 540, 29)),
        Some(Value::String(s)) => match s.as_str() {
            "compact" => Ok(("compact".to_string(), 3, 640, 360, 32)),
            "standard" => Ok(("standard".to_string(), 5, 960, 540, 29)),
            "detail" => Ok(("detail".to_string(), 5, 1280, 720, 26)),
            _ => Err("videoPreset must be compact, standard, or detail.".to_string()),
        },
        Some(_) => Err("videoPreset must be compact, standard, or detail.".to_string()),
    }
}

fn cdp_archive_root(project_directory: &str) -> Result<String, String> {
    if project_directory.is_empty() || !Path::new(project_directory).is_absolute() {
        return Err(
            "Recording requires an explicit active project directory.".to_string(),
        );
    }
    let desired = Path::new(project_directory)
        .canonicalize()
        .unwrap_or_else(|_| PathBuf::from(project_directory))
        .to_string_lossy()
        .replace('\\', "/");
    let mut protected: Vec<String> = vec![current_config().config_dir.replace('\\', "/")];
    if let Some(scripts_dir) = resolve_bundled_script_dir("pdf_vector_backend.py") {
        if let Some(parent) = Path::new(&scripts_dir).parent() {
            protected.push(parent.to_string_lossy().replace('\\', "/"));
        }
    }
    let outside = |base: &str, candidate: &str| -> bool {
        let strip = |s: &str| -> String {
            s.strip_prefix(r"\\?\")
                .or_else(|| s.strip_prefix("//?/"))
                .unwrap_or(s)
                .to_string()
        };
        let b = strip(base);
        let c = strip(candidate);
        let b_parts: Vec<String> = b
            .trim_end_matches('/')
            .split('/')
            .map(|s| if cfg!(windows) { s.to_lowercase() } else { s.to_string() })
            .collect();
        let c_parts: Vec<String> = c
            .trim_end_matches('/')
            .split('/')
            .map(|s| if cfg!(windows) { s.to_lowercase() } else { s.to_string() })
            .collect();
        // TS outside(): candidate is NOT base itself and NOT inside base.
        !(c_parts.len() >= b_parts.len() && c_parts[..b_parts.len()] == b_parts[..])
    };
    for base in &protected {
        if !base.is_empty() && !outside(base, &desired) {
            return Err("Recording may not be saved in the SuperAgent runtime/configuration/source directory; select an active external project.".to_string());
        }
    }
    let project = Path::new(project_directory)
        .canonicalize()
        .map_err(|e| e.to_string())?;
    if project.parent().is_none() {
        return Err("Recording at a filesystem root is prohibited.".to_string());
    }
    let project_str = project.to_string_lossy().replace('\\', "/");
    for base in &protected {
        if base.is_empty() {
            continue;
        }
        let forbidden = Path::new(base)
            .canonicalize()
            .map(|p| p.to_string_lossy().replace('\\', "/"))
            .unwrap_or_else(|_| base.trim_end_matches('/').to_string());
        if !outside(&forbidden, &project_str) {
            return Err("Recording may not be saved in the SuperAgent runtime/configuration/source directory; select an active external project.".to_string());
        }
    }
    let parent = project.join(".superagent");
    let recordings = parent.join("recordings");
    let cdp_dir = recordings.join("cdp");
    for folder in [&parent, &recordings, &cdp_dir] {
        if folder.exists() {
            let meta = std::fs::symlink_metadata(folder).map_err(|e| e.to_string())?;
            if meta.file_type().is_symlink() || !meta.is_dir() {
                return Err("Recording destination is not a real project directory.".to_string());
            }
        } else {
            std::fs::create_dir(folder).map_err(|e| e.to_string())?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let _ = std::fs::set_permissions(
                    folder,
                    std::fs::Permissions::from_mode(0o700),
                );
            }
        }
    }
    let ignore = recordings.join(".gitignore");
    if ignore.exists() {
        let meta = std::fs::symlink_metadata(&ignore).map_err(|e| e.to_string())?;
        if meta.file_type().is_symlink() || !meta.is_file() {
            return Err("Unsafe recording ignore file.".to_string());
        }
    } else {
        std::fs::write(&ignore, "*\n").map_err(|e| e.to_string())?;
    }
    Ok(cdp_dir.to_string_lossy().replace('\\', "/"))
}

fn cdp_archive_capture_frame(port: u16, tid: &str) -> Result<String, String> {
    let (mut client, _, _) = cdp_page_client(port, Some(tid))?;
    let shot = client.call(
        "Page.captureScreenshot",
        serde_json::json!({"format": "jpeg", "quality": 42, "captureBeyondViewport": false, "fromSurface": true, "optimizeForSpeed": true}),
    )?;
    shot.get("data")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string())
        .ok_or_else(|| "CDP screenshot unavailable for the active project recording.".to_string())
}

fn cdp_archive_lease_valid(port: u16, tid: &str, generation: &str, actor: &str) -> bool {
    let Ok(sessions) = cdp_coord_list() else {
        return false;
    };
    let now = now_ms_i64();
    sessions.iter().any(|s| {
        s.get("port").and_then(|v| v.as_i64()) == Some(port as i64)
            && s.get("targetId").and_then(|v| v.as_str()) == Some(tid)
            && s.get("generation").and_then(|v| v.as_str()) == Some(generation)
            && s.get("agentId").and_then(|v| v.as_str()) == Some(actor)
            && s.get("expiresAt").and_then(|v| v.as_i64()).unwrap_or(0) > now
    })
}

fn cdp_archive_frame_tick(
    item: &std::sync::Arc<Mutex<CdpArchiveInner>>,
    port: u16,
    tid: &str,
) -> Result<(), String> {
    let (start_ms, fps, generation, actor_id, directory) = {
        let g = item.lock().unwrap();
        (g.start_ms, g.fps, g.generation.clone(), g.actor_id.clone(), g.directory.clone())
    };
    {
        let mut g = item.lock().unwrap();
        if g.status != "recording" {
            return Ok(());
        }
        if now_ms_i64() - start_ms >= 600_000 || g.frames >= fps * 600 {
            g.problems.push(
                "Maximum 10-minute video duration reached; recording needs an explicit stop."
                    .to_string(),
            );
            g.status = "stopping".to_string();
            return Ok(());
        }
    }
    if !cdp_archive_lease_valid(port, tid, &generation, &actor_id) {
        let mut g = item.lock().unwrap();
        g.problems.push(
            "Target ownership or session generation changed; capture stopped.".to_string(),
        );
        g.status = "stopping".to_string();
        return Ok(());
    }
    let base64 = cdp_archive_capture_frame(port, tid)?;
    let valid_b64 = !base64.is_empty()
        && base64.len() <= (1_000_000 * 4 / 3) + 4
        && base64
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'+' || b == b'/' || b == b'=');
    if !valid_b64 {
        return Err("CDP video frame is invalid or exceeds the size bound.".to_string());
    }
    use base64::{engine::general_purpose::STANDARD, Engine as _};
    let frame = STANDARD
        .decode(base64.as_bytes())
        .map_err(|_| "CDP video frame is invalid or exceeds the size bound.".to_string())?;
    if frame.len() < 100
        || frame.len() > 1_000_000
        || frame[0] != 0xff
        || frame[1] != 0xd8
        || frame[2] != 0xff
    {
        return Err("CDP frame must be a bounded JPEG.".to_string());
    }
    use std::io::Write as _;
    let mut g = item.lock().unwrap();
    if g.total_frame_bytes + frame.len() as i64 > 160_000_000 {
        return Err("Session capture byte budget exceeded.".to_string());
    }
    match g.encoder_stdin.as_mut() {
        Some(stdin) => {
            if stdin.write_all(&frame).is_err() {
                return Err(
                    "Video encoder backpressure; capture halted to avoid unbounded buffering."
                        .to_string(),
                );
            }
        }
        None => {
            return Err(
                "Video encoder backpressure; capture halted to avoid unbounded buffering."
                    .to_string(),
            );
        }
    }
    let _ = directory;
    g.frames += 1;
    g.consecutive_failures = 0;
    g.total_frame_bytes += frame.len() as i64;
    g.last_capture_at = now_ms_i64();
    Ok(())
}

fn cdp_archive_finalize(
    item: &std::sync::Arc<Mutex<CdpArchiveInner>>,
    action_transcript: Option<&Value>,
) -> Result<Value, String> {
    let (already_finalized, was_saved) = {
        let g = item.lock().unwrap();
        (g.finalized, g.status == "saved")
    };
    if was_saved {
        let g = item.lock().unwrap();
        if let Some(m) = &g.final_manifest {
            return Ok(m.clone());
        }
        let status = cdp_archive_public_status(&g);
        return Ok(status);
    }
    if already_finalized {
        let g = item.lock().unwrap();
        if let Some(m) = &g.final_manifest {
            return Ok(m.clone());
        }
        return Err("Session archive cannot be stopped again.".to_string());
    }
    {
        let mut g = item.lock().unwrap();
        if g.status != "recording" && g.status != "stopping" {
            return Err("Session archive cannot be stopped again.".to_string());
        }
        g.status = "stopping".to_string();
        g.finalized = true;
    }
    let (directory, id, width, height, fps) = {
        let g = item.lock().unwrap();
        (
            g.directory.clone(),
            g.id.clone(),
            g.width,
            g.height,
            g.fps,
        )
    };
    cdp_archive_append_line(
        &directory,
        "transcript.jsonl",
        &serde_json::json!({
            "at": ms_to_iso8601(now_ms_i64()),
            "category": "recording_stopped",
            "frameCount": item.lock().unwrap().frames,
            "droppedFrames": item.lock().unwrap().dropped,
        }),
    );
    let stop_diag = item.lock().unwrap().stop_diagnostics;
    if stop_diag {
        // Stop the debug capture this recording started (best-effort).
        let (port, tid) = {
            let g = item.lock().unwrap();
            let tid = g
                .target_key
                .rsplit(':')
                .next()
                .unwrap_or("")
                .to_string();
            let port: u16 = g
                .target_key
                .split(':')
                .nth(1)
                .and_then(|p| p.parse().ok())
                .unwrap_or(9222);
            (port, tid)
        };
        let _ = cdp_execute_debug_capture(port, Some(&tid), "stop_debug_capture", &serde_json::json!({}));
    }
    {
        let mut g = item.lock().unwrap();
        if let Some(stdin) = g.encoder_stdin.take() {
            drop(stdin);
        }
    }
    // Wait encoder exit ≤15s.
    let exit_code: i32 = {
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(15);
        loop {
            let done = item.lock().unwrap().encoder_exit.lock().unwrap().clone();
            if let Some((code, _log)) = done {
                break code;
            }
            if std::time::Instant::now() >= deadline {
                break -1;
            }
            std::thread::sleep(std::time::Duration::from_millis(50));
        }
    };
    let mut mp4_bytes: i64 = 0;
    if exit_code != 0 {
        let log = item
            .lock()
            .unwrap()
            .encoder_exit
            .lock()
            .unwrap()
            .clone()
            .map(|(_, l)| l)
            .unwrap_or_default();
        let problem = format!("Video encoding failed: {}", cdp_archive_safe_error(&log));
        item.lock().unwrap().problems.push(problem.clone());
        cdp_archive_append_line(
            &directory,
            "errors.jsonl",
            &serde_json::json!({
                "at": ms_to_iso8601(now_ms_i64()),
                "kind": "video_encoder_failed",
                "error": problem,
            }),
        );
    }
    if let Ok(meta) = std::fs::metadata(format!("{}/video.mp4", directory)) {
        mp4_bytes = meta.len() as i64;
    }
    if mp4_bytes < 256 || mp4_bytes > 160_000_000 {
        item.lock()
            .unwrap()
            .problems
            .push("MP4 output is missing, incomplete, or oversized.".to_string());
    }
    let outcome = if exit_code == 0 && mp4_bytes >= 256 && mp4_bytes <= 160_000_000 {
        "saved"
    } else {
        "failed"
    };
    item.lock().unwrap().status = outcome.to_string();
    // Allowlisted actions.json
    const ARCHIVE_ALLOWED_ACTIONS: &[&str] = &[
        "move_cursor", "hover_cursor", "click_cursor", "click", "type", "navigate", "drag",
        "drag_and_drop", "scroll_cursor", "show_cursor", "hide_cursor", "select_option",
        "upload_file", "handle_file_chooser", "frame_click", "frame_type", "frame_scroll",
        "evaluate", "handle_dialog", "activate", "close_tab", "new_tab",
    ];
    let mut actions: Vec<Value> = Vec::new();
    if let Some(src) = action_transcript {
        if let Some(events) = src.get("events").and_then(|v| v.as_array()) {
            for value in events.iter().take(128) {
                let Some(obj) = value.as_object() else {
                    continue;
                };
                let Some(seq) = obj.get("sequence").and_then(|v| v.as_i64()) else {
                    continue;
                };
                let Some(action) = obj.get("action").and_then(|v| v.as_str()) else {
                    continue;
                };
                if !ARCHIVE_ALLOWED_ACTIONS.contains(&action) {
                    continue;
                }
                let mut row = serde_json::json!({
                    "sequence": seq,
                    "action": action,
                    "status": "dispatched",
                });
                if let Some(at) = obj.get("at").and_then(|v| v.as_i64()) {
                    row["at"] = Value::Number(at.into());
                }
                if let Some(pos) = obj.get("position") {
                    let px = pos.get("x").and_then(|v| v.as_f64());
                    let py = pos.get("y").and_then(|v| v.as_f64());
                    if let (Some(x), Some(y)) = (px, py) {
                        if x.is_finite() && y.is_finite() && x.abs() <= 100_000.0 && y.abs() <= 100_000.0 {
                            row["position"] = serde_json::json!({"x": x, "y": y});
                        }
                    }
                }
                for digest in ["locatorDigest", "pageDigest"] {
                    if let Some(d) = obj.get(digest).and_then(|v| v.as_str()) {
                        if d.len() == 64
                            && d.bytes()
                                .all(|b| b.is_ascii_hexdigit() && !(b >= b'A' && b <= b'F'))
                        {
                            row[digest] = Value::String(d.to_string());
                        }
                    }
                }
                actions.push(row);
            }
        }
    }
    let actions_count = actions.len();
    let actions_doc = serde_json::json!({
        "source": "redacted_action_journal",
        "recordedCount": actions_count,
        "events": actions,
    });
    let _ = std::fs::write(
        format!("{}/actions.json", directory),
        format!("{}\n", serde_json::to_string_pretty(&actions_doc).unwrap_or_default()),
    );
    let mut manifest = cdp_archive_public_status(&item.lock().unwrap())
        .as_object()
        .cloned()
        .unwrap_or_default();
    manifest.insert(
        "finishedAt".to_string(),
        Value::String(ms_to_iso8601(now_ms_i64())),
    );
    manifest.insert("videoBytes".to_string(), Value::Number(mp4_bytes.into()));
    manifest.insert("sensitiveVisualContent".to_string(), Value::Bool(true));
    manifest.insert("includesAudio".to_string(), Value::Bool(false));
    manifest.insert("includesNetworkBodies".to_string(), Value::Bool(false));
    manifest.insert("includesTypedText".to_string(), Value::Bool(false));
    manifest.insert(
        "source".to_string(),
        Value::String("managed-cdp-exact-tab".to_string()),
    );
    manifest.insert(
        "retention".to_string(),
        Value::String("Local; delete manually when no longer required.".to_string()),
    );
    let _ = std::fs::write(
        format!("{}/manifest.json", directory),
        format!("{}\n", serde_json::to_string_pretty(&Value::Object(manifest.clone())).unwrap_or_default()),
    );
    let (frames_n, dropped_n, commands_n, diagnostics_n, problems) = {
        let g = item.lock().unwrap();
        (g.frames, g.dropped, g.commands, g.diagnostics, g.problems.clone())
    };
    let mut summary = vec![
        "# SuperAgent exact-target session recording".to_string(),
        format!("Recording ID: {}", id),
        format!("Status: {}", outcome),
        format!("Captured frames: {}", frames_n),
        format!("Dropped frames: {}", dropped_n),
        format!("Recorded commands: {}", commands_n),
        format!("Captured diagnostics: {}", diagnostics_n),
        format!(
            "Video: video.mp4 ({}×{}, {} FPS, no audio)",
            width, height, fps
        ),
        "Action transcript: transcript.jsonl, actions.json".to_string(),
        "Console: console.jsonl | Errors: errors.jsonl | Network metadata: network.jsonl".to_string(),
        "Combined diagnostics: diagnostics.jsonl".to_string(),
        "Sensitive contents of the approved window may appear in the video. Keep the archive private."
            .to_string(),
    ];
    for p in &problems {
        summary.push(format!("Warning: {}", cdp_archive_safe_error(p)));
    }
    let _ = std::fs::write(
        format!("{}/README.txt", directory),
        format!("{}\n", summary.join("\n")),
    );
    {
        let mut g = item.lock().unwrap();
        g.final_manifest = Some(Value::Object(manifest.clone()));
    }
    cdp_archive_flush();
    Ok(Value::Object(manifest))
}

fn cdp_archive_start(
    port: u16,
    tid: &str,
    target_key: &str,
    actor_id: &str,
    generation: &str,
    project_directory: &str,
    preset_value: Option<&Value>,
    stop_diagnostics: bool,
) -> Result<Value, String> {
    if !target_key.starts_with("managed:")
        && !target_key.starts_with("delegate:")
        && !target_key.starts_with("native:")
        || actor_id.is_empty()
        || generation.is_empty()
    {
        return Err(
            "A verified managed/Delegate CDP target or native approved window is required."
                .to_string(),
        );
    }
    let scope_key = cdp_archive_scope_key(target_key, actor_id);
    {
        let store = cdp_archive_store().lock().unwrap();
        if let Some(prev) = store.get(&scope_key) {
            let status = prev.lock().unwrap().status.clone();
            if status != "saved" && status != "failed" {
                return Err(
                    "A recording already exists for this actor/target. Stop it first."
                        .to_string(),
                );
            }
        }
        let recording_count = store
            .values()
            .filter(|x| x.lock().unwrap().status == "recording")
            .count();
        if recording_count >= 4 {
            return Err("Too many concurrent recordings.".to_string());
        }
    }
    let (preset, fps, width, height, crf) = cdp_archive_preset(preset_value)?;
    // ffmpeg presence (spawnSync -version equivalent: run and check exit).
    let ffmpeg_ok = hidden_command("ffmpeg")
        .args(["-version"])
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
        .map(|s| s.success())
        .unwrap_or(false);
    if !ffmpeg_ok {
        return Err(
            "Video recording requires an installed ffmpeg executable on PATH.".to_string()
        );
    }
    let root = cdp_archive_root(project_directory)?;
    let id = sa_uuid();
    let directory = format!("{}/{}", root, id);
    std::fs::create_dir_all(&directory).map_err(|e| e.to_string())?;
    for file in [
        "transcript.jsonl",
        "diagnostics.jsonl",
        "errors.jsonl",
        "console.jsonl",
        "network.jsonl",
    ] {
        let _ = std::fs::write(format!("{}/{}", directory, file), "");
    }
    let filter = format!(
        "scale={}:{}:force_original_aspect_ratio=decrease,pad={}:{}:(ow-iw)/2:(oh-ih)/2",
        width, height, width, height
    );
    let encoder_args: Vec<String> = vec![
        "-hide_banner".into(),
        "-loglevel".into(),
        "error".into(),
        "-nostdin".into(),
        "-y".into(),
        "-f".into(),
        "image2pipe".into(),
        "-framerate".into(),
        fps.to_string(),
        "-vcodec".into(),
        "mjpeg".into(),
        "-i".into(),
        "pipe:0".into(),
        "-vf".into(),
        filter,
        "-pix_fmt".into(),
        "yuv420p".into(),
        "-c:v".into(),
        "libx264".into(),
        "-preset".into(),
        "ultrafast".into(),
        "-crf".into(),
        crf.to_string(),
        "-movflags".into(),
        "+faststart".into(),
        format!("{}/video.mp4", directory),
    ];
    let mut encoder = hidden_command("ffmpeg")
        .args(&encoder_args)
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .map_err(|e| e.to_string())?;
    let encoder_stdin = encoder.stdin.take();
    let stderr_tail = std::sync::Arc::new(Mutex::new(String::new()));
    let stderr_handle = encoder.stderr.take();
    {
        let tail = stderr_tail.clone();
        std::thread::spawn(move || {
            if let Some(mut se) = stderr_handle {
                use std::io::Read as _;
                let mut chunk = [0u8; 4096];
                loop {
                    match se.read(&mut chunk) {
                        Ok(0) | Err(_) => break,
                        Ok(n) => {
                            let text = String::from_utf8_lossy(&chunk[..n]).into_owned();
                            let mut g = tail.lock().unwrap();
                            *g = format!("{}{}", g, text);
                            let chars: Vec<char> = g.chars().collect();
                            if chars.len() > 1500 {
                                *g = chars[chars.len() - 1500..].iter().collect();
                            }
                        }
                    }
                }
            }
        });
    }
    let exit_slot: std::sync::Arc<Mutex<Option<(i32, String)>>> =
        std::sync::Arc::new(Mutex::new(None));
    {
        let slot = exit_slot.clone();
        let tail = stderr_tail.clone();
        std::thread::spawn(move || {
            let code = match encoder.wait() {
                Ok(s) => s.code().unwrap_or(-1),
                Err(_) => -1,
            };
            let log = cdp_archive_safe_error(&tail.lock().unwrap().clone());
            *slot.lock().unwrap() = Some((code, log));
        });
    }
    let item = std::sync::Arc::new(Mutex::new(CdpArchiveInner {
        id: id.clone(),
        target_key: target_key.to_string(),
        actor_id: actor_id.to_string(),
        generation: generation.to_string(),
        directory: directory.clone(),
        start_ms: now_ms_i64(),
        preset: preset.clone(),
        fps,
        width,
        height,
        crf,
        status: "recording".to_string(),
        frames: 0,
        dropped: 0,
        consecutive_failures: 0,
        commands: 0,
        diagnostics: 0,
        problems: Vec::new(),
        total_frame_bytes: 0,
        last_capture_at: 0,
        encoder_stdin,
        encoder_exit: exit_slot,
        stop_diagnostics,
        finalized: false,
        final_manifest: None,
    }));
    // First frame must succeed before announcing.
    if let Err(e) = cdp_archive_frame_tick(&item, port, tid) {
        let _ = std::fs::remove_dir_all(&directory);
        return Err(e);
    }
    cdp_archive_append_line(
        &directory,
        "transcript.jsonl",
        &serde_json::json!({
            "at": ms_to_iso8601(now_ms_i64()),
            "category": "recording_started",
            "actorHash": cdp_coord_sha_hex(actor_id).chars().take(12).collect::<String>(),
        }),
    );
    // Capture thread.
    {
        let item_c = item.clone();
        let tid_c = tid.to_string();
        let (fps_i, generation_c, actor_c) = {
            let g = item.lock().unwrap();
            (g.fps, g.generation.clone(), g.actor_id.clone())
        };
        let _ = (generation_c.clone(), actor_c.clone());
        std::thread::spawn(move || {
            let interval_ms = if fps_i > 0 { 1000 / fps_i } else { 200 };
            loop {
                let status = item_c.lock().unwrap().status.clone();
                if status != "recording" {
                    break;
                }
                let tick = cdp_archive_frame_tick(&item_c, port, &tid_c);
                if let Err(e) = tick {
                    let transient = {
                        let lower = e.to_lowercase();
                        (lower.contains("capture") || lower.contains("screenshot"))
                            && (lower.contains("not attached")
                                || lower.contains("closed")
                                || lower.contains("detach")
                                || lower.contains("cannot find context")
                                || lower.contains("navigat"))
                    };
                    let problem = cdp_archive_safe_error(&e);
                    let should_stop = {
                        let mut g = item_c.lock().unwrap();
                        g.dropped += 1;
                        g.problems.push(problem.clone());
                        if transient {
                            g.consecutive_failures += 1;
                            g.consecutive_failures > 8
                        } else {
                            true
                        }
                    };
                    cdp_archive_append_line(
                        &item_c.lock().unwrap().directory.clone(),
                        "errors.jsonl",
                        &serde_json::json!({
                            "at": ms_to_iso8601(now_ms_i64()),
                            "kind": "video_frame_capture_failed",
                            "error": problem,
                        }),
                    );
                    if should_stop {
                        item_c.lock().unwrap().status = "stopping".to_string();
                        let item_finalize = item_c.clone();
                        std::thread::spawn(move || {
                            let _ = cdp_archive_finalize(&item_finalize, None);
                        });
                        break;
                    }
                } else {
                    let now_stopped = item_c.lock().unwrap().status != "recording";
                    if now_stopped {
                        // External stop requested: loop head will exit; if we set
                        // stopping internally (limits/lease), finalize here.
                        let internal = {
                            let g = item_c.lock().unwrap();
                            g.problems.iter().any(|p| {
                                p.contains("Maximum 10-minute")
                                    || p.contains("ownership or session generation changed")
                            })
                        };
                        if internal {
                            let item_finalize = item_c.clone();
                            std::thread::spawn(move || {
                                let _ = cdp_archive_finalize(&item_finalize, None);
                            });
                        }
                        break;
                    }
                }
                std::thread::sleep(std::time::Duration::from_millis(interval_ms as u64));
            }
        });
    }
    {
        let mut store = cdp_archive_store().lock().unwrap();
        store.insert(scope_key, item.clone());
    }
    let status = {
        let g = item.lock().unwrap();
        cdp_archive_public_status(&g)
    };
    Ok(status)
}

fn cdp_archive_status(
    target_key: &str,
    actor: &str,
    generation: &str,
) -> Result<Value, String> {
    let item = cdp_archive_find(target_key, actor, generation)?;
    let status = {
        let g = item.lock().unwrap();
        cdp_archive_public_status(&g)
    };
    Ok(status)
}

fn cdp_archive_stop(
    target_key: &str,
    actor: &str,
    generation: &str,
    action_transcript: Option<&Value>,
) -> Result<Value, String> {
    let item = cdp_archive_find(target_key, actor, generation)?;
    {
        let mut g = item.lock().unwrap();
        if g.status == "recording" {
            g.status = "stopping".to_string();
        }
    }
    // Give capture thread a moment to observe stopping before finalizing
    // (finalize is idempotent via finalized flag).
    std::thread::sleep(std::time::Duration::from_millis(30));
    cdp_archive_finalize(&item, action_transcript)
}

const CDP_ARCHIVE_ALLOWED_ACTIONS: &[&str] = &[
    "move_cursor", "hover_cursor", "click_cursor", "click", "type", "navigate", "drag",
    "drag_and_drop", "scroll_cursor", "show_cursor", "hide_cursor", "select_option",
    "upload_file", "handle_file_chooser", "frame_click", "frame_type", "frame_scroll",
    "evaluate", "handle_dialog", "activate", "close_tab", "new_tab",
];

fn cdp_archive_record_command(
    target_key: &str,
    actor: &str,
    generation: &str,
    command: &str,
    result: &str,
) {
    if !CDP_ARCHIVE_ALLOWED_ACTIONS.contains(&command) {
        return;
    }
    let item = {
        let store = cdp_archive_store().lock().unwrap();
        store.get(&cdp_archive_scope_key(target_key, actor)).cloned()
    };
    let Some(item) = item else {
        return;
    };
    let (directory, seq) = {
        let mut g = item.lock().unwrap();
        if g.generation != generation || g.status != "recording" || g.commands >= 2500 {
            return;
        }
        g.commands += 1;
        (g.directory.clone(), g.commands)
    };
    let failed = result.starts_with("control_chrome_cdp failed:");
    let mut row = serde_json::json!({
        "at": ms_to_iso8601(now_ms_i64()),
        "sequence": seq,
        "action": command,
        "outcome": if failed { "failed" } else { "completed" },
    });
    if failed {
        row["errorCode"] = Value::String("BROWSER_ACTION_FAILED".to_string());
    }
    cdp_archive_append_line(&directory, "transcript.jsonl", &row);
    if failed {
        cdp_archive_append_line(&directory, "errors.jsonl", &row);
    }
}

fn cdp_archive_record_diagnostic(target_key: &str, kind: &str, details: &Value) {
    const KINDS: &[&str] = &[
        "console", "log", "exception", "request", "response", "request_failed",
        "request_finished",
    ];
    if !KINDS.contains(&kind) {
        return;
    }
    let mut clean = Map::new();
    if let Some(level) = details.get("level").and_then(|v| v.as_str()) {
        let lv = level.to_lowercase();
        if ["error", "warning", "warn", "info", "debug", "log", "verbose"].contains(&lv.as_str()) {
            clean.insert("level".to_string(), Value::String(lv));
        }
    }
    if let Some(method) = details.get("method").and_then(|v| v.as_str()) {
        let m = method.to_uppercase();
        if ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"].contains(&m.as_str()) {
            clean.insert("method".to_string(), Value::String(m));
        }
    }
    for field in ["status", "lineNumber", "columnNumber", "durationMs"] {
        if let Some(v) = details.get(field).and_then(|v| v.as_f64()) {
            if v.is_finite() && (0.0..=1_000_000.0).contains(&v) {
                clean.insert(field.to_string(), Value::Number(serde_json::Number::from_f64(v).unwrap_or(0.into())));
            }
        }
    }
    if let Some(c) = details.get("canceled").and_then(|v| v.as_bool()) {
        clean.insert("canceled".to_string(), Value::Bool(c));
    }
    clean.insert("messageRedacted".to_string(), Value::Bool(true));
    let items: Vec<std::sync::Arc<Mutex<CdpArchiveInner>>> = {
        let store = cdp_archive_store().lock().unwrap();
        store.values().cloned().collect()
    };
    for item in items {
        let directory = {
            let mut g = item.lock().unwrap();
            if g.target_key != target_key || g.status != "recording" || g.diagnostics >= 2500 {
                continue;
            }
            g.diagnostics += 1;
            g.directory.clone()
        };
        let row = serde_json::json!({
            "at": ms_to_iso8601(now_ms_i64()),
            "kind": kind,
            "details": Value::Object(clean.clone()),
        });
        cdp_archive_append_line(&directory, "diagnostics.jsonl", &row);
        if kind == "console" || kind == "log" || kind == "exception" {
            cdp_archive_append_line(&directory, "console.jsonl", &row);
        }
        if ["request", "response", "request_failed", "request_finished"].contains(&kind) {
            cdp_archive_append_line(&directory, "network.jsonl", &row);
        }
        let level_str = clean.get("level").and_then(|v| v.as_str()).unwrap_or("");
        let status_num = clean.get("status").and_then(|v| v.as_i64()).unwrap_or(0);
        if kind == "exception"
            || kind == "request_failed"
            || ((kind == "console" || kind == "log")
                && ["error", "warning", "warn"].contains(&level_str))
            || (kind == "response" && status_num >= 400)
        {
            cdp_archive_append_line(&directory, "errors.jsonl", &row);
        }
    }
}

fn cdp_discover_parse_targets(port: u16, input: &str) -> Result<Value, String> {
    let data: Value =
        serde_json::from_str(input).map_err(|e| format!("Unexpected CDP target response: {}", e))?;
    let Some(arr) = data.as_array() else {
        return Err("Unexpected CDP target response".to_string());
    };
    let targets: Vec<Value> = arr
        .iter()
        .take(60)
        .filter(|item| item.get("id").map(|v| v.is_string()).unwrap_or(false))
        .map(|item| {
            serde_json::json!({
                "id": take_utf16(item.get("id").and_then(|v| v.as_str()).unwrap_or(""), 150),
                "type": take_utf16(item.get("type").and_then(|v| v.as_str()).unwrap_or(""), 40),
                "title": take_utf16(item.get("title").and_then(|v| v.as_str()).unwrap_or(""), 180),
                "url": take_utf16(item.get("url").and_then(|v| v.as_str()).unwrap_or(""), 350),
                "connectable": item.get("webSocketDebuggerUrl").map(|v| v.is_string()).unwrap_or(false),
            })
        })
        .collect();
    let matches_tline = targets.iter().any(|t| {
        let hay = format!(
            "{} {}",
            t.get("title").and_then(|v| v.as_str()).unwrap_or(""),
            t.get("url").and_then(|v| v.as_str()).unwrap_or("")
        )
        .to_lowercase();
        hay.contains("tline") || hay.contains("t-line")
    });
    Ok(serde_json::json!({
        "port": port,
        "available": true,
        "applicationHint": if matches_tline { "possible-tline-electron" } else { "chromium-or-electron" },
        "targets": targets,
    }))
}

fn cdp_discover_probe_ws(port: u16) -> Value {
    use tungstenite::client::IntoClientRequest;
    let base = serde_json::json!({
        "port": port,
        "available": false,
        "applicationHint": "chromium-or-electron",
        "targets": [],
    });
    let with_err = |msg: String| -> Value {
        let mut o = base.as_object().cloned().unwrap_or_default();
        o.insert("error".to_string(), Value::String(msg));
        Value::Object(o)
    };
    let url = format!("ws://127.0.0.1:{}/json/list", port);
    let mut request = match url.into_client_request() {
        Ok(r) => r,
        Err(e) => return with_err(format!("CDP HTTP 426; WebSocket fallback failed: {}", e)),
    };
    if let Ok(origin) = format!("http://127.0.0.1:{}", port).parse() {
        request.headers_mut().insert("Origin", origin);
    }
    let mut ws = match tungstenite::connect(request) {
        Ok((s, _)) => s,
        Err(e) => {
            return with_err(format!(
                "CDP HTTP 426; WebSocket fallback failed: {}",
                e
            ))
        }
    };
    if let tungstenite::stream::MaybeTlsStream::Plain(stream) = ws.get_ref() {
        let _ = stream.set_read_timeout(Some(std::time::Duration::from_millis(2000)));
        let _ = stream.set_write_timeout(Some(std::time::Duration::from_millis(1500)));
    }
    match ws.read() {
        Ok(tungstenite::Message::Text(text)) => {
            let raw = text.to_string();
            if utf16_len(&raw) > 1_048_576 {
                return with_err("CDP WS target response too large".to_string());
            }
            match cdp_discover_parse_targets(port, &raw) {
                Ok(v) => v,
                Err(e) => with_err(format!("CDP WS response invalid: {}", e)),
            }
        }
        Ok(_) => with_err("CDP HTTP 426; WebSocket fallback closed without targets".to_string()),
        Err(e) => {
            let lower = e.to_string().to_lowercase();
            if lower.contains("timed out") || lower.contains("would block") {
                with_err("CDP WebSocket discovery timed out after HTTP 426".to_string())
            } else {
                with_err("CDP HTTP 426; WebSocket fallback closed without targets".to_string())
            }
        }
    }
}

fn cdp_discover_probe(port: u16) -> Value {
    use std::io::{Read as _, Write as _};
    let base = serde_json::json!({
        "port": port,
        "available": false,
        "applicationHint": "chromium-or-electron",
        "targets": [],
    });
    let with_err = |msg: String| -> Value {
        let mut o = base.as_object().cloned().unwrap_or_default();
        o.insert("error".to_string(), Value::String(msg));
        Value::Object(o)
    };
    let addr = format!("127.0.0.1:{}", port);
    let mut stream = match std::net::TcpStream::connect(&addr) {
        Ok(s) => s,
        Err(e) => return with_err(e.to_string()),
    };
    let _ = stream.set_read_timeout(Some(std::time::Duration::from_millis(1500)));
    let _ = stream.set_write_timeout(Some(std::time::Duration::from_millis(1500)));
    let request = format!(
        "GET /json/list HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nConnection: close\r\n\r\n",
        port
    );
    if stream.write_all(request.as_bytes()).is_err() {
        return with_err("CDP discovery timed out".to_string());
    }
    let mut raw: Vec<u8> = Vec::new();
    let mut buf = [0u8; 8192];
    loop {
        match stream.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                raw.extend_from_slice(&buf[..n]);
                if raw.len() > 1_048_576 + 65536 {
                    return with_err("Discovery response too large".to_string());
                }
            }
            Err(e) => {
                let lower = e.to_string().to_lowercase();
                if lower.contains("timed out") || lower.contains("would block") {
                    return with_err("CDP discovery timed out".to_string());
                }
                break;
            }
        }
    }
    let text = String::from_utf8_lossy(&raw).into_owned();
    let Some(header_end) = text.find("\r\n\r\n") else {
        return with_err("CDP discovery timed out".to_string());
    };
    let status_line = text.lines().next().unwrap_or("");
    let status: i64 = status_line
        .split_whitespace()
        .nth(1)
        .and_then(|s| s.parse().ok())
        .unwrap_or(0);
    if status == 426 {
        return cdp_discover_probe_ws(port);
    }
    if status != 200 {
        return with_err(format!("CDP discovery HTTP {}", status));
    }
    let body = &text[header_end + 4..];
    if text.to_lowercase().contains("transfer-encoding: chunked") {
        let mut decoded = String::new();
        let mut rest = body;
        loop {
            let Some(nl) = rest.find("\r\n") else { break };
            let size = i64::from_str_radix(rest[..nl].trim(), 16).unwrap_or(0);
            if size <= 0 {
                break;
            }
            let start = nl + 2;
            let end = (start + size as usize).min(rest.len());
            decoded.push_str(&rest[start..end]);
            rest = &rest[(end + 2).min(rest.len())..];
        }
        return match cdp_discover_parse_targets(port, &decoded) {
            Ok(v) => v,
            Err(e) => with_err(e),
        };
    }
    if utf16_len(&body) > 1_048_576 {
        return with_err("Discovery response too large".to_string());
    }
    match cdp_discover_parse_targets(port, body) {
        Ok(v) => v,
        Err(e) => with_err(e),
    }
}

fn cdp_discover_desktop_targets(port_list: &str) -> Result<Value, String> {
    let raw: Vec<&str> = port_list
        .split(',')
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .collect();
    let valid = !raw.is_empty()
        && raw.len() <= 8
        && raw.iter().all(|s| {
            s.len() >= 4
                && s.len() <= 5
                && s.bytes().all(|b| b.is_ascii_digit())
                && s.parse::<i64>().map(|n| (1024..=65535).contains(&n)).unwrap_or(false)
        });
    if !valid {
        return Err(
            "Supply 1-8 explicitly selected local CDP ports (1024-65535) using debug_ports."
                .to_string(),
        );
    }
    let mut ports: Vec<u16> = Vec::new();
    for s in &raw {
        let p: u16 = s.parse().unwrap_or(0);
        if !ports.contains(&p) {
            ports.push(p);
        }
    }
    let probes: Vec<Value> = ports.iter().map(|p| cdp_discover_probe(*p)).collect();
    Ok(serde_json::json!({
        "probes": probes,
        "note": "Electron/TLine access requires the desktop app to expose its Chromium debugging port. Select the matching debug_port and targetId for subsequent commands; discovery does not grant access to OS-native terminals.",
    }))
}

fn takeover_sessions_dir() -> Result<PathBuf, String> {
    if let Ok(cfg) = std::env::var("SUPERAGENT_TAKEOVER_SESSIONS_DIR") {
        if !cfg.trim().is_empty() {
            let p = PathBuf::from(&cfg);
            if !p.is_absolute() {
                return Err("Takeover session directory must be absolute.".to_string());
            }
            return Ok(p);
        }
    }
    Ok(home_dir().join(".superagent-r/browser-takeover/sessions"))
}

fn takeover_valid_session_id(id: &str) -> bool {
    // TS: /^[a-f0-9-]{36}$/ (lowercase hex + dashes, fixed length)
    id.len() == 36
        && id.bytes()
            .all(|b| b.is_ascii_hexdigit() && !(b >= b'A' && b <= b'F') || b == b'-')
}

fn takeover_load_session(dir: &Path, session_id: &str) -> Option<Value> {
    if !takeover_valid_session_id(session_id) {
        return None;
    }
    let text = std::fs::read_to_string(dir.join(format!("{}.json", session_id))).ok()?;
    if text.len() > 65536 {
        return None;
    }
    let parsed: Value = serde_json::from_str(&text).ok()?;
    if parsed.get("sessionId").and_then(|v| v.as_str()) != Some(session_id)
        || parsed.get("state").map(|v| !v.is_string()).unwrap_or(true)
    {
        return None;
    }
    Some(parsed)
}

fn takeover_sanitize(session: &Value) -> Value {
    let mut out = session.as_object().cloned().unwrap_or_default();
    for key in ["tokenHash", "operatorTokenHash", "csrfTokenHash", "vncPassword"] {
        out.remove(key);
    }
    Value::Object(out)
}

pub(crate) fn execute_request_human_takeover(args: &Value) -> (String, bool) {
    let target_id = args
        .get("targetId")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let reason = args.get("reason").and_then(|v| v.as_str()).unwrap_or("");
    if target_id.is_empty() || reason.is_empty() {
        return (
            "Failed to request human takeover: targetId and reason are required."
                .to_string(),
            false,
        );
    }
    let work = (|| -> Result<String, String> {
        let port_value: Option<i64> = match args.get("port") {
            Some(Value::Number(n)) => n.as_i64().filter(|_| n.as_f64().map(|f| f.fract() == 0.0).unwrap_or(false)),
            Some(Value::String(s)) => s.trim().parse::<i64>().ok(),
            Some(_) => None,
            None => std::env::var("SUPERAGENT_CDP_PORT")
                .ok()
                .and_then(|v| v.trim().parse::<i64>().ok())
                .or(Some(9222)),
        };
        let port = match port_value {
            Some(p) if (1024..=65535).contains(&p) => p,
            _ => return Err("Invalid CDP port.".to_string()),
        };
        let _ = port;
        Err(
            "Managed Linux virtual-display browser with explicitly enabled local VNC/noVNC required."
                .to_string(),
        )
    })();
    match work {
        Ok(s) => (s, false),
        Err(e) => (format!("Failed to request human takeover: {}", e), false),
    }
}

pub(crate) fn execute_takeover_status(args: &Value) -> (String, bool) {
    let work = (|| -> Result<String, String> {
        let dir = takeover_sessions_dir()?;
        let session_id = args
            .get("sessionId")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        if !session_id.is_empty() {
            return Ok(match takeover_load_session(&dir, &session_id) {
                Some(s) => serde_json::to_string_pretty(&takeover_sanitize(&s))
                    .unwrap_or_else(|_| "{}".to_string()),
                None => format!("Takeover session '{}' not found.", session_id),
            });
        }
        let mut sessions: Vec<Value> = Vec::new();
        if let Ok(rd) = std::fs::read_dir(&dir) {
            let mut ids: Vec<String> = rd
                .filter_map(|e| e.ok())
                .map(|e| e.file_name().to_string_lossy().into_owned())
                .filter(|n| {
                    n.len() == 41
                        && n.ends_with(".json")
                        && takeover_valid_session_id(&n[..36])
                })
                .map(|n| n[..36].to_string())
                .collect();
            ids.truncate(100);
            for id in ids {
                if let Some(s) = takeover_load_session(&dir, &id) {
                    sessions.push(s);
                }
            }
        }
        sessions.sort_by(|a, b| {
            b.get("createdAt")
                .and_then(|v| v.as_i64())
                .unwrap_or(0)
                .cmp(&a.get("createdAt").and_then(|v| v.as_i64()).unwrap_or(0))
        });
        if sessions.is_empty() {
            return Ok("No active or recent human takeover sessions.".to_string());
        }
        let sanitized: Vec<Value> = sessions
            .iter()
            .take(10)
            .map(takeover_sanitize)
            .collect();
        Ok(serde_json::to_string_pretty(&Value::Array(sanitized))
            .unwrap_or_else(|_| "[]".to_string()))
    })();
    match work {
        Ok(s) => (s, false),
        Err(e) => (format!("Failed to inspect takeover status: {}", e), false),
    }
}

pub(crate) fn execute_return_to_agent(args: &Value) -> (String, bool) {
    let session_id = args
        .get("sessionId")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    if session_id.is_empty() {
        return (
            "Failed to return control to agent: sessionId is required.".to_string(),
            false,
        );
    }
    (
        "Human hold remains active. Only the authorized human takeover UI can return control to the agent."
            .to_string(),
        false,
    )
}

#[cfg(test)]
mod drag_cursor_tests {
    use super::{cdp_cursor_set, cdp_drag_source_fallback};

    #[test]
    fn drag_source_uses_stored_cursor_position() {
        let tid = format!("drag-cursor-test-{}", std::process::id());
        cdp_cursor_set(&tid, (123.4, 56.7));
        let ((x, y), description, selector) = cdp_drag_source_fallback(&tid);
        assert_eq!((x, y), (123.4, 56.7));
        assert!(description.contains("123.4"), "{description}");
        assert!(description.contains("56.7"), "{description}");
        assert!(selector.is_none());
    }
}

fn ws_detect_app(url: &str) -> &'static str {
    fn host_of(u: &str) -> (String, String) {
        // crude parse: scheme://host/path?query#hash
        let rest = u.split("://").nth(1).unwrap_or(u);
        let host = rest.split(['/', '?', '#']).next().unwrap_or("").to_lowercase();
        let path = rest[host.len()..].split(['?', '#']).next().unwrap_or("").to_string();
        (host, path)
    }
    fn query_param(u: &str, key: &str) -> String {
        let Some(q) = u.split('?').nth(1) else {
            return String::new();
        };
        let q = q.split('#').next().unwrap_or("");
        for pair in q.split('&') {
            if let Some((k, v)) = pair.split_once('=') {
                if k == key {
                    // minimal percent-decode
                    let mut out = String::new();
                    let bytes = v.as_bytes();
                    let mut i = 0;
                    while i < bytes.len() {
                        if bytes[i] == b'%' && i + 2 < bytes.len() {
                            let hex = std::str::from_utf8(&bytes[i + 1..i + 3]).unwrap_or("");
                            if let Ok(n) = u8::from_str_radix(hex, 16) {
                                out.push(n as char);
                                i += 3;
                                continue;
                            }
                        }
                        out.push(if bytes[i] == b'+' { ' ' } else { bytes[i] as char });
                        i += 1;
                    }
                    return out;
                }
            }
        }
        String::new()
    }
    let (host, path) = host_of(url);
    if host == "docs.google.com" {
        if path.contains("/document/") {
            return "docs";
        }
        if path.contains("/spreadsheets/") {
            return "sheets";
        }
        if path.contains("/presentation/") {
            return "slides";
        }
        if path.contains("/forms/") {
            return "forms";
        }
    }
    if host == "drive.google.com" {
        return "drive";
    }
    if host == "accounts.google.com" {
        let cont = query_param(url, "continue");
        if !cont.is_empty() {
            return ws_detect_app(&cont);
        }
    }
    "unknown"
}

fn ws_id_from_path(url: &str, marker: &str) -> Option<String> {
    let rest = url.split("://").nth(1).unwrap_or(url);
    let host_len = rest.find('/').unwrap_or(rest.len());
    let path = &rest[host_len..];
    let path = path.split(['?', '#']).next().unwrap_or("");
    let parts: Vec<&str> = path.split('/').filter(|s| !s.is_empty()).collect();
    let i = parts.iter().position(|p| *p == marker)?;
    parts.get(i + 1).map(|s| s.to_string())
}

fn ws_account_prefix(url: &str) -> String {
    let rest = url.split("://").nth(1).unwrap_or(url);
    let host_len = rest.find('/').unwrap_or(rest.len());
    let path = rest[host_len..].split(['?', '#']).next().unwrap_or("");
    let parts: Vec<&str> = path.split('/').filter(|s| !s.is_empty()).collect();
    if let Some(i) = parts.iter().position(|p| *p == "u") {
        if let Some(next) = parts.get(i + 1) {
            if !next.is_empty() && next.bytes().all(|b| b.is_ascii_digit()) {
                return format!("/u/{}", next);
            }
        }
    }
    if let Some(q) = url.split('?').nth(1) {
        for pair in q.split('&') {
            if let Some((k, v)) = pair.split_once('=') {
                if k == "authuser" && !v.is_empty() && v.bytes().all(|b| b.is_ascii_digit()) {
                    return format!("/u/{}", v);
                }
            }
        }
    }
    String::new()
}

fn ws_route(url: &str, gid_override: Option<&str>) -> Option<(String, String, String)> {
    // (app, source, route_url)
    let app = ws_detect_app(url);
    let prefix = ws_account_prefix(url);
    let enc = |s: &str| {
        s.bytes()
            .map(|b| match b {
                b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                    (b as char).to_string()
                }
                _ => format!("%{:02X}", b),
            })
            .collect::<String>()
    };
    match app {
        "docs" => {
            let id = ws_id_from_path(url, "d")?;
            Some((
                app.to_string(),
                "preview".to_string(),
                format!("https://docs.google.com/document{}/d/{}/preview", prefix, enc(&id)),
            ))
        }
        "sheets" => {
            let id = ws_id_from_path(url, "d")?;
            let override_val = gid_override.unwrap_or("").trim().to_string();
            let gid = if !override_val.is_empty()
                && override_val.bytes().all(|b| b.is_ascii_digit())
            {
                override_val
            } else {
                let from_query = url
                    .split('?')
                    .nth(1)
                    .unwrap_or("")
                    .split('#')
                    .next()
                    .unwrap_or("")
                    .split('&')
                    .find_map(|pair| {
                        pair.split_once('=')
                            .filter(|(k, _)| *k == "gid")
                            .map(|(_, v)| v.to_string())
                    })
                    .unwrap_or_default();
                if !from_query.is_empty() {
                    from_query
                } else if let Some(hash) = url.split('#').nth(1) {
                    let mut found = String::new();
                    for part in hash.split(['&', '#']) {
                        if let Some(v) = part.strip_prefix("gid=") {
                            if !v.is_empty() && v.bytes().all(|b| b.is_ascii_digit()) {
                                found = v.to_string();
                            }
                        }
                    }
                    if found.is_empty() {
                        "0".to_string()
                    } else {
                        found
                    }
                } else {
                    "0".to_string()
                }
            };
            Some((
                app.to_string(),
                "htmlview".to_string(),
                format!(
                    "https://docs.google.com/spreadsheets{}/d/{}/htmlview?gid={}",
                    prefix,
                    enc(&id),
                    enc(&gid)
                ),
            ))
        }
        "slides" => {
            let id = ws_id_from_path(url, "d")?;
            Some((
                app.to_string(),
                "htmlpresent".to_string(),
                format!(
                    "https://docs.google.com/presentation{}/d/{}/htmlpresent",
                    prefix,
                    enc(&id)
                ),
            ))
        }
        "drive" | "forms" => Some((app.to_string(), "current".to_string(), url.to_string())),
        _ => None,
    }
}

fn ws_detect_failure(
    url: &str,
    title: &str,
    body_text: &str,
    headings_joined: &str,
) -> Option<(String, String)> {
    let title_l = title.to_lowercase();
    let headings_l = headings_joined.to_lowercase();
    let combined = format!(
        "{} {} {}",
        title_l,
        headings_l,
        take_utf16(body_text, 3000).to_lowercase()
    );
    let any_re = |patterns: &[&str], text: &str| -> bool {
        patterns.iter().any(|p| {
            regex::Regex::new(p)
                .map(|re| re.is_match(text))
                .unwrap_or(false)
        })
    };
    if any_re(&[r"accounts\.google\.com/(?:servicelogin|signin|v3/signin|accountchooser)"], url)
        || any_re(
            &[r"sign in - google accounts|masuk - akun google|choose an account|pilih akun"],
            &title_l,
        )
        || any_re(
            &[r"sign in to continue to google|sign in with your google account|gunakan akun google anda"],
            &combined,
        )
    {
        return Some((
            "login_required".to_string(),
            "Google Workspace authentication required. Current session is signed out or redirected to Google Sign-In.".to_string(),
        ));
    }
    let is_permission_request = any_re(
        &[r"request access|minta akses|ask for access|request edit access|minta akses edit", r"you need permission|anda memerlukan izin"],
        &combined,
    );
    let is_access_denied = any_re(
        &[r"access denied|permission denied|akses ditolak|authfailure|error=access_denied"],
        &combined,
    ) || any_re(&[r"you need access|anda memerlukan akses"], &title_l);
    if is_permission_request || is_access_denied {
        return Some((
            if is_permission_request {
                "permission_request".to_string()
            } else {
                "access_denied".to_string()
            },
            if is_permission_request {
                "Google Workspace document access requires owner permission or approval.".to_string()
            } else {
                "Google Workspace access denied: current user does not have permission to view this document.".to_string()
            },
        ));
    }
    if any_re(
        &[r"file not found|page not found|document look-up failed|halaman tidak ditemukan|berkas tidak ditemukan"],
        &title_l,
    ) || any_re(
        &[r"file not found|page not found|document look-up failed"],
        &headings_l,
    ) || any_re(
        &[r"we're sorry, this document is not found|we're sorry, this file does not exist|it may have been deleted|sorry, the file you have requested does not exist|404\. that’s an error|404\. that's an error|the requested url was not found on this server"],
        &combined,
    ) {
        return Some((
            "file_not_found".to_string(),
            "Google Workspace file not found or deleted (404).".to_string(),
        ));
    }
    if any_re(
        &[r"google docs has encountered an error|google sheets has encountered an error|google slides has encountered an error|temporary error \(500\)|server error", r"something went wrong\. please reload this page|terjadi kesalahan\. silakan muat ulang"],
        &combined,
    ) {
        return Some((
            "google_error".to_string(),
            "Google Workspace service error encountered (500 / server error).".to_string(),
        ));
    }
    None
}

fn ws_failure_json(
    kind: &str,
    reason: &str,
    message: &str,
    url: &str,
    title: &str,
) -> String {
    serde_json::to_string_pretty(&serde_json::json!({
        "kind": kind,
        "status": "failed",
        "complete": false,
        "failed": true,
        "reason": reason,
        "error": message,
        "url": url,
        "title": title,
        "warnings": [message],
    }))
    .unwrap_or_default()
}

fn ws_paginate(
    value: &Value,
    cursor_raw: Option<&Value>,
    max_items_raw: Option<&Value>,
    max_chars_raw: Option<&Value>,
) -> Value {
    let cursor = cursor_raw
        .and_then(|v| v.as_f64())
        .map(|n| if n.is_finite() && n > 0.0 { n.floor() as usize } else { 0 })
        .unwrap_or(0);
    let max_items = max_items_raw
        .and_then(|v| v.as_f64())
        .map(|n| {
            if n.is_finite() && n >= 1.0 {
                (n.floor() as usize).min(500)
            } else {
                100
            }
        })
        .unwrap_or(100);
    let max_chars = max_chars_raw
        .and_then(|v| v.as_f64())
        .map(|n| {
            if n.is_finite() && n >= 500.0 {
                (n.floor() as usize).min(100_000)
            } else if n.is_finite() {
                500
            } else {
                20_000
            }
        })
        .unwrap_or(20_000);
    if !value.is_object() {
        return value.clone();
    }
    let mut out = value.clone();
    if value.get("failed") == Some(&Value::Bool(true))
        || value.get("status").and_then(|v| v.as_str()) == Some("failed")
    {
        if let Some(obj) = out.as_object_mut() {
            obj.insert("status".to_string(), Value::String("failed".to_string()));
            obj.insert("complete".to_string(), Value::Bool(false));
            obj.insert("truncated".to_string(), Value::Bool(false));
            obj.insert("hasMore".to_string(), Value::Bool(false));
            obj.remove("completeCandidate");
        }
        return out;
    }
    let detected = ws_detect_failure(
        value
            .get("url")
            .and_then(|v| v.as_str())
            .or_else(|| value.get("readUrl").and_then(|v| v.as_str()))
            .or_else(|| value.get("originalUrl").and_then(|v| v.as_str()))
            .unwrap_or(""),
        value.get("title").and_then(|v| v.as_str()).unwrap_or(""),
        value.get("bodyText").and_then(|v| v.as_str()).unwrap_or(""),
        "",
    );
    if let Some((reason, message)) = detected {
        if let Some(obj) = out.as_object_mut() {
            obj.insert("failed".to_string(), Value::Bool(true));
            obj.insert("status".to_string(), Value::String("failed".to_string()));
            obj.insert("complete".to_string(), Value::Bool(false));
            obj.insert("reason".to_string(), Value::String(reason));
            obj.insert("error".to_string(), Value::String(message.clone()));
            obj.insert("truncated".to_string(), Value::Bool(false));
            obj.insert("hasMore".to_string(), Value::Bool(false));
            let mut warnings: Vec<Value> = obj
                .get("warnings")
                .and_then(|v| v.as_array())
                .cloned()
                .unwrap_or_default();
            warnings.push(Value::String(message));
            obj.insert("warnings".to_string(), Value::Array(warnings));
            obj.remove("completeCandidate");
        }
        return out;
    }
    let mut total = 0usize;
    let mut next_cursor: Option<usize> = None;
    if let Some(blocks) = value.get("blocks").and_then(|v| v.as_array()) {
        total = blocks.len();
        let page: Vec<Value> = blocks.iter().skip(cursor).take(max_items).cloned().collect();
        let consumed = page.len();
        if let Some(obj) = out.as_object_mut() {
            obj.insert("blocks".to_string(), Value::Array(page));
            obj.insert("totalBlocks".to_string(), Value::from(total));
        }
        if cursor + consumed < total {
            next_cursor = Some(cursor + consumed);
        }
    } else if let Some(sheets) = value.get("sheets").and_then(|v| v.as_array()) {
        total = sheets.len();
        let max_rows = if max_chars > 10_000 { 500 } else { 100 };
        let sliced: Vec<Value> = sheets
            .iter()
            .skip(cursor)
            .take(max_items)
            .map(|s| {
                if let Some(rows) = s.get("rows").and_then(|v| v.as_array()) {
                    if rows.len() > max_rows {
                        let mut s2 = s.clone();
                        if let Some(obj) = s2.as_object_mut() {
                            obj.insert(
                                "rows".to_string(),
                                Value::Array(rows.iter().take(max_rows).cloned().collect()),
                            );
                            obj.insert("truncated".to_string(), Value::Bool(true));
                            obj.insert("totalRows".to_string(), Value::from(rows.len()));
                        }
                        return s2;
                    }
                }
                s.clone()
            })
            .collect();
        let consumed = sliced.len();
        let any_incomplete = sliced.iter().any(|s| {
            s.get("status").and_then(|v| v.as_str()) != Some("verified")
                || s.get("truncated") == Some(&Value::Bool(true))
        });
        if let Some(obj) = out.as_object_mut() {
            obj.insert("sheets".to_string(), Value::Array(sliced));
            if any_incomplete {
                obj.insert("completeCandidate".to_string(), Value::Bool(false));
            }
        }
        if cursor + consumed < total {
            next_cursor = Some(cursor + consumed);
        }
    } else if let Some(rows) = value.get("rows").and_then(|v| v.as_array()) {
        total = rows.len();
        let page: Vec<Value> = rows.iter().skip(cursor).take(max_items).cloned().collect();
        let consumed = page.len();
        if let Some(obj) = out.as_object_mut() {
            obj.insert("rows".to_string(), Value::Array(page));
        }
        if cursor + consumed < total {
            next_cursor = Some(cursor + consumed);
        }
    } else if let Some(slides) = value.get("slides").and_then(|v| v.as_array()) {
        total = slides.len();
        let page: Vec<Value> = slides.iter().skip(cursor).take(max_items).cloned().collect();
        let consumed = page.len();
        if let Some(obj) = out.as_object_mut() {
            obj.insert("slides".to_string(), Value::Array(page));
        }
        if cursor + consumed < total {
            next_cursor = Some(cursor + consumed);
        }
    } else if let Some(items) = value.get("items").and_then(|v| v.as_array()) {
        total = items.len();
        let page: Vec<Value> = items.iter().skip(cursor).take(max_items).cloned().collect();
        let consumed = page.len();
        if let Some(obj) = out.as_object_mut() {
            obj.insert("items".to_string(), Value::Array(page));
        }
        if cursor + consumed < total {
            next_cursor = Some(cursor + consumed);
        }
    } else if let Some(questions) = value.get("questions").and_then(|v| v.as_array()) {
        total = questions.len();
        let page: Vec<Value> = questions.iter().skip(cursor).take(max_items).cloned().collect();
        let consumed = page.len();
        if let Some(obj) = out.as_object_mut() {
            obj.insert("questions".to_string(), Value::Array(page));
        }
        if cursor + consumed < total {
            next_cursor = Some(cursor + consumed);
        }
    } else if let Some(body_text) = value.get("bodyText").and_then(|v| v.as_str()) {
        total = utf16_len(body_text);
        let skipped = take_utf16(body_text, cursor).len();
        let sliced = take_utf16(&body_text[skipped..], max_chars);
        let consumed = utf16_len(&sliced);
        if let Some(obj) = out.as_object_mut() {
            obj.insert("bodyText".to_string(), Value::String(sliced));
        }
        if cursor + consumed < total {
            next_cursor = Some(cursor + consumed);
        }
    }
    let candidate = value.get("completeCandidate") == Some(&Value::Bool(true));
    let complete = candidate && next_cursor.is_none();
    if let Some(obj) = out.as_object_mut() {
        obj.insert("cursor".to_string(), Value::from(cursor));
        obj.insert(
            "nextCursor".to_string(),
            next_cursor.map(Value::from).unwrap_or(Value::Null),
        );
        obj.insert("hasMore".to_string(), Value::Bool(next_cursor.is_some()));
        obj.insert("truncated".to_string(), Value::Bool(next_cursor.is_some()));
        if total > 0 {
            obj.insert("totalAvailable".to_string(), Value::from(total));
        }
        obj.insert("complete".to_string(), Value::Bool(complete));
        obj.insert(
            "status".to_string(),
            Value::String(if complete { "verified" } else { "partial" }.to_string()),
        );
        obj.remove("completeCandidate");
    }
    out
}

const WS_PROBE_JS: &str = r##"/*SUPERAGENT_WS_PROBE*/(() => {
  const url = location.href;
  const title = document.title || "";
  const bodyText = (document.body ? document.body.innerText : "").slice(0, 3000);
  const headings = Array.from(document.querySelectorAll('h1,h2,h3,[role="heading"]'))
    .map(h => (h.innerText || h.getAttribute("aria-label") || ""))
    .join(" ");
  return { url, title, bodyText, headings };
})()"##;

include!("ws_extractors.rs");

fn ws_fetch_docs_export(
    client: &mut CdpClient,
    original_url: &str,
) -> Option<String> {
    let rest = original_url.split("://").nth(1).unwrap_or(original_url);
    let host_len = rest.find('/').unwrap_or(rest.len());
    let path = rest[host_len..].split(['?', '#']).next().unwrap_or("");
    let parts: Vec<&str> = path.split('/').filter(|s| !s.is_empty()).collect();
    let d_index = parts.iter().position(|p| *p == "d")?;
    let document_id = parts.get(d_index + 1)?;
    if document_id.is_empty() {
        return None;
    }
    let account_prefix = ws_account_prefix(original_url);
    let cookie_resp = client
        .call(
            "Network.getCookies",
            serde_json::json!({"urls": ["https://docs.google.com/", "https://accounts.google.com/"]}),
        )
        .ok()?;
    let cookies = cookie_resp
        .get("cookies")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    let cookie_header = cookies
        .iter()
        .filter_map(|c| {
            let name = c.get("name").and_then(|v| v.as_str())?;
            let value = c.get("value").and_then(|v| v.as_str())?;
            if name.is_empty() || value.is_empty() {
                None
            } else {
                Some(format!("{}={}", name, value))
            }
        })
        .collect::<Vec<_>>()
        .join("; ");
    if cookie_header.is_empty() {
        return None;
    }
    let mut enc_id = String::new();
    for b in document_id.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => enc_id.push(b as char),
            _ => enc_id.push_str(&format!("%{:02X}", b)),
        }
    }
    let export_url = format!(
        "https://docs.google.com/document{}/d/{}/export?format=txt",
        account_prefix, enc_id
    );
    let (status, body, content_type, _headers) = http_get_full(
        &export_url,
        &[("Cookie", cookie_header.as_str())],
        "Mozilla/5.0",
    )
    .ok()?;
    if status != 200 {
        return None;
    }
    if !content_type.to_lowercase().contains("text/plain") {
        return None;
    }
    if body.trim().is_empty() {
        return None;
    }
    Some(body)
}

fn cdp_screenshot_attachment_requested(field: &dyn Fn(&str) -> Value) -> bool {
    let truthy = |value: &Value| -> bool {
        match value {
            Value::Bool(b) => *b,
            Value::String(s) => !s.is_empty(),
            Value::Number(n) => n.as_f64().map(|f| f != 0.0).unwrap_or(false),
            _ => false,
        }
    };
    ["screenshot", "auto_screenshot", "autoScreenshot"]
        .iter()
        .any(|key| truthy(&field(key)))
}

fn cdp_try_attach_screenshot(
    req: &TurnRequest,
    port: u16,
    target_id: Option<&str>,
    field: &dyn Fn(&str) -> Value,
) -> Option<String> {
    let (mut client, _tid, _title) = cdp_page_client(port, target_id).ok()?;
    let format = field("format")
        .as_str()
        .unwrap_or("png")
        .to_string();
    let format = if format == "jpeg" || format == "webp" {
        format
    } else {
        "png".to_string()
    };
    let mut params = serde_json::json!({"format": format});
    if let Some(q) = field("quality").as_f64() {
        if format != "png" {
            params["quality"] = Value::Number(
                (q.round().clamp(0.0, 100.0) as i64).into(),
            );
        }
    }
    let full_page = field("fullPage").as_bool().unwrap_or(false)
        || field("full_page").as_bool().unwrap_or(false);
    if full_page {
        params["captureBeyondViewport"] = Value::Bool(true);
    }
    let res = client.call("Page.captureScreenshot", params).ok()?;
    let data_b64 = res.get("data").and_then(|v| v.as_str())?.to_string();
    if data_b64.is_empty() {
        return None;
    }
    use base64::Engine as _;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(data_b64.as_bytes())
        .ok()?;
    if bytes.len() > 25 * 1024 * 1024 {
        return None;
    }
    let ext = if format == "jpeg" { "jpg" } else { format.as_str() };
    let out_raw = {
        let p = field("outputPath").as_str().unwrap_or("").to_string();
        if p.trim().is_empty() {
            field("output_path").as_str().unwrap_or("").to_string()
        } else {
            p
        }
    };
    let out_path = if out_raw.trim().is_empty() {
        format!(
            "{}/screenshots/cdp_screenshot_{}.{}",
            req.workspace.trim_end_matches('/'),
            now_ms_i64(),
            ext
        )
    } else {
        resolve_against_workspace(&req.workspace, &out_raw)
    };
    let workspace_norm = req
        .workspace
        .replace('\\', "/")
        .trim_end_matches('/')
        .to_lowercase();
    let out_norm = out_path.replace('\\', "/").to_lowercase();
    let allow_external = std::env::var("SUPERAGENT_CDP_ALLOW_EXTERNAL_OUTPUT")
        .map(|v| v == "true")
        .unwrap_or(false);
    if !allow_external
        && !(out_norm == workspace_norm || out_norm.starts_with(&format!("{workspace_norm}/")))
    {
        return None;
    }
    if let Some(parent) = Path::new(&out_path).parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    std::fs::write(&out_path, &bytes).ok()?;
    let saved = out_path.replace('\\', "/");
    let mime = if format == "jpeg" {
        "image/jpeg"
    } else if format == "webp" {
        "image/webp"
    } else {
        "image/png"
    };
    let include = field("includeImageData").as_bool().unwrap_or(false)
        || field("include_image_data").as_bool().unwrap_or(false);
    let suffix = if include {
        format!("\n\ndata:{mime};base64,{data_b64}")
    } else {
        ". Set includeImageData: true to include inline image data.".to_string()
    };
    Some(format!("Screenshot saved: {saved}{suffix}"))
}

pub(crate) fn execute_control_chrome_cdp(
    req: &TurnRequest,
    tc: &ToolCallAccum,
    args: &Value,
    description: &str,
) -> (String, bool) {
    let command_raw = team_arg_string(args, "command");
    let command = match command_raw.as_str() {
        "select_dropdown" | "pick_option" => "select_option".to_string(),
        "check_form_readiness" | "audit_form" => "check_form".to_string(),
        "move_mouse" => "move_cursor".to_string(),
        "media_devices" => "inspect_media_devices".to_string(),
        "mock_screen_share" | "bypass_screen_share" => "mock_display_media".to_string(),
        "accept_screen_share" | "dismiss_screen_share" => "handle_screen_share".to_string(),
        "drag" | "drag_drop" => "drag_and_drop".to_string(),
        "set_device" | "set_viewport" | "emulate_viewport" => "emulate_device".to_string(),
        _ => command_raw.clone(),
    };
    const TS_ENUM: &[&str] = &[
        "list_targets", "claim_target", "release_target", "recover_session", "recover_target",
        "list_sessions", "coordinator_status", "transport_status", "heartbeat_session",
        "pause_target", "resume_target", "share_target", "stop_sharing", "invite_agent",
        "join_target", "leave_target", "revoke_agent", "handover_target",
        "session_participants", "shared_snapshot", "new_tab", "close_tab", "activate",
        "navigate", "evaluate", "snapshot", "read_page", "read_workspace",
        "read_accessibility_tree", "inspect_frames", "capture_dom_snapshot", "read_terminal",
        "read_terminal_delta", "write_terminal", "send_terminal_key",
        "list_terminal_sessions", "clear_terminal_sessions", "monitor_terminal_agents",
        "watch_terminal", "execute_terminal", "recover_terminal", "discover_desktop_targets",
        "extract_links", "click", "type", "wait_for", "select_option", "check_form",
        "verify_action", "get_dialogs", "handle_dialog", "list_file_inputs", "upload_file",
        "handle_file_chooser", "verify_upload", "screenshot", "pdf", "get_cookies",
        "inspect_media_devices", "mock_display_media", "handle_screen_share", "move_cursor",
        "hover_cursor", "click_cursor", "scroll_cursor", "show_cursor", "hide_cursor",
        "get_cursor", "drag_and_drop", "drag", "emulate_device", "highlight_target",
        "clear_highlight", "inspect_qualified_frames", "frame_read", "frame_highlight",
        "frame_click", "frame_snapshot", "frame_type", "frame_scroll", "record_start",
        "record_stop", "record_status", "record_export", "record_session_start",
        "record_session_stop", "record_session_status", "replay_preview", "replay_cursor",
        "replay_prepare_click", "replay_execute_click", "workflow_start", "workflow_status",
        "workflow_skip", "page_audit", "accessibility_audit", "seo_audit", "responsive_audit",
        "performance_metrics", "start_debug_capture", "read_debug_capture", "stop_debug_capture",
        "clear_debug_capture",
    ];
    let supported = [
        "list_targets",
        "new_tab",
        "close_tab",
        "activate",
        "navigate",
        "evaluate",
        "snapshot",
        "read_page",
        "read_workspace",
        "screenshot",
        "get_cookies",
        "click",
        "type",
        "wait_for",
        "extract_links",
        "select_option",
        "check_form",
        "pdf",
        "emulate_device",
        "drag_and_drop",
        "move_cursor",
        "hover_cursor",
        "click_cursor",
        "show_cursor",
        "hide_cursor",
        "get_cursor",
        "scroll_cursor",
        "read_accessibility_tree",
        "capture_dom_snapshot",
        "inspect_frames",
        "verify_action",
        "highlight_target",
        "clear_highlight",
        "page_audit",
        "accessibility_audit",
        "seo_audit",
        "responsive_audit",
        "performance_metrics",
        "inspect_media_devices",
        "mock_display_media",
        "handle_screen_share",
        "list_file_inputs",
        "upload_file",
        "verify_upload",
        "handle_file_chooser",
        "get_dialogs",
        "handle_dialog",
        "start_debug_capture",
        "read_debug_capture",
        "stop_debug_capture",
        "clear_debug_capture",
        "inspect_qualified_frames",
        "frame_read",
        "frame_highlight",
        "frame_click",
        "frame_snapshot",
        "frame_type",
        "frame_scroll",
        "claim_target",
        "release_target",
        "recover_session",
        "recover_target",
        "list_sessions",
        "coordinator_status",
        "transport_status",
        "heartbeat_session",
        "pause_target",
        "resume_target",
        "share_target",
        "stop_sharing",
        "invite_agent",
        "join_target",
        "leave_target",
        "revoke_agent",
        "handover_target",
        "session_participants",
        "shared_snapshot",
        "record_start",
        "record_stop",
        "record_status",
        "record_export",
        "replay_preview",
        "replay_cursor",
        "replay_prepare_click",
        "replay_execute_click",
        "workflow_start",
        "workflow_status",
        "workflow_skip",
        "record_session_start",
        "record_session_stop",
        "record_session_status",
        "read_terminal",
        "read_terminal_delta",
        "write_terminal",
        "send_terminal_key",
        "list_terminal_sessions",
        "clear_terminal_sessions",
        "monitor_terminal_agents",
        "watch_terminal",
        "execute_terminal",
        "recover_terminal",
        "discover_desktop_targets",
    ];
    if command_raw.is_empty() {
        return (
            "control_chrome_cdp failed: command is required.".to_string(),
            true,
        );
    }
    if !supported.contains(&command.as_str()) {
        if TS_ENUM.contains(&command_raw.as_str()) {
            return (
                format!(
                    "control_chrome_cdp failed: CDP command \"{}\" is not supported by the slice host yet (supported: {}).",
                    command_raw,
                    supported.join(", ")
                ),
                true,
            );
        }
        return (
            format!(
                "control_chrome_cdp failed: unknown command '{}'. Valid commands: {}.",
                command_raw,
                TS_ENUM.join(", ")
            ),
            true,
        );
    }
    let open_read_coord = matches!(
        command.as_str(),
        "list_targets"
            | "claim_target"
            | "recover_session"
            | "recover_target"
            | "release_target"
            | "list_sessions"
            | "coordinator_status"
            | "transport_status"
            | "share_target"
            | "stop_sharing"
            | "invite_agent"
            | "join_target"
            | "leave_target"
            | "revoke_agent"
            | "handover_target"
            | "session_participants"
            | "heartbeat_session"
            | "pause_target"
            | "resume_target"
    );
    if !open_read_coord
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
    // Coordinator opts (TS: agentId/sessionToken args-first, expectedRevision payload-first).
    let agent_id_opt: Option<String> = {
        let a = field_str("agentId");
        if a.is_empty() { None } else { Some(a) }
    };
    let session_token_opt: Option<String> = match field("sessionToken") {
        Value::Null => None,
        Value::String(s) => Some(s),
        other => Some(other.to_string()),
    };
    let expected_revision_opt: Option<i64> = {
        let raw = payload
            .get("expectedRevision")
            .filter(|v| !v.is_null())
            .cloned()
            .or_else(|| args.get("expectedRevision").filter(|v| !v.is_null()).cloned());
        match raw {
            None => None,
            Some(Value::Number(n)) => match n.as_i64().filter(|i| *i >= 0) {
                Some(i) if n.as_f64().map(|f| f.fract() == 0.0).unwrap_or(false) => Some(i),
                _ => {
                    return (
                        "control_chrome_cdp failed: expectedRevision must be a nonnegative integer."
                            .to_string(),
                        false,
                    )
                }
            },
            Some(Value::String(s)) => match s.trim().parse::<i64>() {
                Ok(i) if i >= 0 => Some(i),
                _ => {
                    return (
                        "control_chrome_cdp failed: expectedRevision must be a nonnegative integer."
                            .to_string(),
                        false,
                    )
                }
            },
            Some(_) => {
                return (
                    "control_chrome_cdp failed: expectedRevision must be a nonnegative integer."
                        .to_string(),
                    false,
                )
            }
        }
    };
    let run = (|| -> Result<String, String> {
        let command: String = if command == "shared_snapshot" {
            let picked = cdp_pick_page_target(port, target_id_opt.as_deref())?;
            let picked_id = picked
                .get("id")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            cdp_coord_shared_precheck(
                port,
                &picked_id,
                agent_id_opt.as_deref(),
                session_token_opt.as_deref(),
            )?;
            "snapshot".to_string()
        } else {
            command.clone()
        };
        // U172: fence ordinary mutating CDP commands when a coordinator lease
        // owns or pauses the target tab.
        if matches!(
            command.as_str(),
            "click"
                | "type"
                | "navigate"
                | "drag"
                | "drag_and_drop"
                | "press_key"
                | "scroll_cursor"
                | "move_cursor"
                | "hover_cursor"
                | "click_cursor"
        ) {
            if let Ok(picked) = cdp_pick_page_target(port, target_id_opt.as_deref()) {
                let picked_id = picked
                    .get("id")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                if !picked_id.is_empty() {
                    cdp_coord_assert_frame_allowed(
                        port,
                        &picked_id,
                        agent_id_opt.as_deref(),
                        session_token_opt.as_deref(),
                    )?;
                }
            }
        }
        match command.as_str() {
            "read_terminal" | "read_terminal_delta" | "write_terminal" | "send_terminal_key"
            | "list_terminal_sessions" | "clear_terminal_sessions" | "monitor_terminal_agents"
            | "watch_terminal" | "execute_terminal" | "recover_terminal" => {
                // TS merges top-level convenience keys into payload (payload wins).
                let mut merged = payload.as_object().cloned().unwrap_or_default();
                for key in [
                    "text",
                    "key",
                    "enter",
                    "selector",
                    "index",
                    "terminal_id",
                    "max_lines",
                    "max_chars",
                    "before_line",
                    "viewport_only",
                    "wait_ms",
                    "expected_output",
                    "verify_shell",
                    "multiline_mode",
                    "allow_dangerous",
                    "allow_visual_fallback",
                    "auto_crop_screenshot",
                    "rebind_on_reload",
                    "force_new_command",
                    "targetId",
                ] {
                    if !merged.contains_key(key) {
                        if let Some(v) = args.get(key) {
                            if !v.is_null() {
                                merged.insert(key.to_string(), v.clone());
                            }
                        }
                    }
                }
                cdp_execute_terminal(
                    port,
                    target_id_opt.as_deref(),
                    agent_id_opt.as_deref(),
                    command.as_str(),
                    &Value::Object(merged),
                )
            }
            "discover_desktop_targets" => {
                let list_value = payload
                    .get("debug_ports")
                    .filter(|v| !v.is_null())
                    .cloned()
                    .unwrap_or(Value::Null);
                let list_str = match &list_value {
                    Value::String(s) if !s.is_empty() => s.clone(),
                    Value::Number(n) => n.to_string(),
                    Value::Array(arr) => arr
                        .iter()
                        .map(|v| match v {
                            Value::String(s) => s.clone(),
                            Value::Number(n) => n.to_string(),
                            other => other.to_string(),
                        })
                        .collect::<Vec<_>>()
                        .join(","),
                    _ => std::env::var("SUPERAGENT_ELECTRON_CDP_PORTS")
                        .unwrap_or_else(|_| port.to_string()),
                };
                Ok(cdp_discover_desktop_targets(&list_str)?.to_string())
            }
            "transport_status" => {
                let sessions = cdp_coord_list()?;
                Ok(serde_json::json!({
                    "transport": "managed",
                    "host": std::env::var("SUPERAGENT_CDP_HOST")
                        .unwrap_or_else(|_| "127.0.0.1".to_string()),
                    "port": port,
                    "sessions": sessions,
                })
                .to_string())
            }
            "list_sessions" => {
                Ok(serde_json::json!({"sessions": cdp_coord_list()?}).to_string())
            }
            "coordinator_status" => Ok(cdp_coord_status(Some(port))?.to_string()),
            "claim_target" | "recover_session" | "release_target" => {
                let (Some(tid), Some(agent)) = (target_id_opt.clone(), agent_id_opt.clone())
                else {
                    return Ok(
                        "control_chrome_cdp failed: targetId and agentId are required."
                            .to_string(),
                    );
                };
                let picked = cdp_pick_page_target(port, Some(&tid))?;
                let picked_id = picked
                    .get("id")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                if command == "release_target" {
                    cdp_coord_release(port, &picked_id, &agent, session_token_opt.as_deref())?;
                    hide_managed_cdp_tab_indicator(port, &picked_id);
                    Ok(format!(
                        "control_chrome_cdp: released target {} for agent {}",
                        picked_id, agent
                    ))
                } else {
                    let claim = cdp_coord_claim(
                        port,
                        &picked_id,
                        &agent,
                        session_token_opt.as_deref(),
                    )?;
                    if let Some(exp) = claim.get("expiresAt").and_then(|v| v.as_i64()) {
                        let _ = show_managed_cdp_tab_indicator(port, &picked_id, exp);
                    }
                    let mut out = claim.as_object().cloned().unwrap_or_default();
                    out.insert(
                        "status".to_string(),
                        Value::String(
                            if command == "recover_session" {
                                "recovered"
                            } else {
                                "claimed"
                            }
                            .to_string(),
                        ),
                    );
                    Ok(Value::Object(out).to_string())
                }
            }
            "recover_target" => {
                let previous = field_str("previousTargetId");
                let expected_url = field_str("expectedUrl");
                let recover_by_url = field("recoverByUrl") == Value::Bool(true);
                if previous.is_empty()
                    || agent_id_opt.is_none()
                    || session_token_opt.is_none()
                    || (target_id_opt.is_none() && !recover_by_url)
                {
                    return Ok("control_chrome_cdp failed: recover_target requires previousTargetId, agentId, sessionToken and explicit targetId or recoverByUrl with exact expectedUrl.".to_string());
                }
                let agent = agent_id_opt.clone().unwrap();
                let token = session_token_opt.clone().unwrap();
                let (picked_id, verification): (String, &str) =
                    if target_id_opt.is_none() && recover_by_url {
                        if expected_url.is_empty() {
                            return Err(
                                "recoverByUrl requires exact expectedUrl.".to_string()
                            );
                        }
                        let targets = cdp_list_targets(port)?;
                        let matching: Vec<&Value> = targets
                            .iter()
                            .filter(|t| {
                                t.get("url").and_then(|v| v.as_str())
                                    == Some(expected_url.as_str())
                            })
                            .collect();
                        if matching.len() != 1 {
                            return Err("Recovery target ambiguous or missing: expected one exact URL match.".to_string());
                        }
                        (
                            matching[0]
                                .get("id")
                                .and_then(|v| v.as_str())
                                .unwrap_or("")
                                .to_string(),
                            "unique_exact_url",
                        )
                    } else {
                        let picked = cdp_pick_page_target(port, target_id_opt.as_deref())?;
                        let picked_url = picked
                            .get("url")
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                            .to_string();
                        if !expected_url.is_empty() && picked_url != expected_url {
                            return Err(
                                "Recovery target URL mismatch; refusing unsafe rebind."
                                    .to_string(),
                            );
                        }
                        (
                            picked
                                .get("id")
                                .and_then(|v| v.as_str())
                                .unwrap_or("")
                                .to_string(),
                            "explicit_target",
                        )
                    };
                let next = cdp_coord_rebind(port, &previous, &picked_id, &agent, &token)?;
                let mut out = next.as_object().cloned().unwrap_or_default();
                out.insert("status".to_string(), Value::String("rebound".to_string()));
                out.insert(
                    "verification".to_string(),
                    Value::String(verification.to_string()),
                );
                out.insert(
                    "participantsReinviteRequired".to_string(),
                    Value::Bool(true),
                );
                Ok(Value::Object(out).to_string())
            }
            "heartbeat_session" | "share_target" | "stop_sharing" | "invite_agent"
            | "join_target" | "leave_target" | "revoke_agent" | "handover_target"
            | "session_participants" | "pause_target" | "resume_target" => {
                let (Some(tid), Some(agent)) = (target_id_opt.clone(), agent_id_opt.clone())
                else {
                    return Err(
                        "Shared tab command requires targetId and agentId.".to_string()
                    );
                };
                let token = session_token_opt.clone().unwrap_or_default();
                let member_id = field_str("memberId");
                match command.as_str() {
                    "heartbeat_session" => {
                        Ok(cdp_coord_heartbeat(port, &tid, &agent, &token)?.to_string())
                    }
                    "share_target" => Ok(serde_json::json!({
                        "status": "shared",
                        "session": cdp_coord_set_sharing(port, &tid, &agent, &token, true)?,
                    })
                    .to_string()),
                    "stop_sharing" => Ok(serde_json::json!({
                        "status": "isolated",
                        "session": cdp_coord_set_sharing(port, &tid, &agent, &token, false)?,
                    })
                    .to_string()),
                    "invite_agent" => {
                        let role = field_str("role");
                        Ok(cdp_coord_invite(port, &tid, &agent, &token, &member_id, &role)?
                            .to_string())
                    }
                    "join_target" => {
                        let invite_id = field_str("inviteId");
                        let invitation_token = field_str("invitationToken");
                        let joined =
                            cdp_coord_join(port, &tid, &agent, &invite_id, &invitation_token)?;
                        let mut out = joined.as_object().cloned().unwrap_or_default();
                        out.insert(
                            "status".to_string(),
                            Value::String("joined".to_string()),
                        );
                        Ok(Value::Object(out).to_string())
                    }
                    "leave_target" => {
                        cdp_coord_leave(port, &tid, &agent, &token)?;
                        Ok(serde_json::json!({
                            "status": "left",
                            "agentId": agent,
                            "targetId": tid,
                        })
                        .to_string())
                    }
                    "revoke_agent" => Ok(serde_json::json!({
                        "status": "revoked",
                        "session": cdp_coord_revoke(port, &tid, &agent, &token, &member_id)?,
                    })
                    .to_string()),
                    "handover_target" => Ok(serde_json::json!({
                        "status": "handed_over",
                        "session": cdp_coord_handover(port, &tid, &agent, &token, &member_id)?,
                    })
                    .to_string()),
                    "session_participants" => Ok(serde_json::json!({
                        "session": cdp_coord_participation(port, &tid, &agent, &token)?,
                    })
                    .to_string()),
                    "pause_target" => Ok(serde_json::json!({
                        "status": "paused",
                        "session": cdp_coord_pause(port, &tid, &agent, &token)?,
                    })
                    .to_string()),
                    "resume_target" => {
                        let Some(expected_revision) = expected_revision_opt else {
                            return Err(
                                "resume_target requires an explicit expectedRevision."
                                    .to_string(),
                            );
                        };
                        let expected_url = field_str("expectedUrl");
                        if expected_url.is_empty() || utf16_len(&expected_url) > 4096 {
                            return Err("resume_target requires exact expectedUrl from a fresh target snapshot.".to_string());
                        }
                        let tid_c = tid.clone();
                        let expected_url_c = expected_url.clone();
                        let verify = move || -> Result<bool, String> {
                            let picked = cdp_pick_page_target(port, Some(&tid_c))?;
                            let url = picked
                                .get("url")
                                .and_then(|v| v.as_str())
                                .unwrap_or("");
                            if url != expected_url_c.as_str() {
                                return Err("Resume target URL changed; refresh snapshot and expectedUrl.".to_string());
                            }
                            let (mut client, _, _) = cdp_page_client(port, Some(&tid_c))?;
                            let res = client.call(
                                "Runtime.evaluate",
                                serde_json::json!({"expression": "Boolean(document.documentElement && document.documentElement.isConnected)", "returnByValue": true}),
                            )?;
                            Ok(res.pointer("/result/value") == Some(&Value::Bool(true)))
                        };
                        Ok(serde_json::json!({
                            "status": "resumed",
                            "session": cdp_coord_resume(
                                port, &tid, &agent, &token,
                                Some(expected_revision), &verify,
                            )?,
                        })
                        .to_string())
                    }
                    _ => Err(command.clone()),
                }
            }
            "record_session_start" | "record_session_stop" | "record_session_status" => {
                let picked = cdp_pick_page_target(port, target_id_opt.as_deref())?;
                let tid = picked
                    .get("id")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let target_key = format!("managed:{}:{}", port, tid);
                let (_scope_key_2, actor_id, generation) =
                    cdp_recorder_scope(port, &tid, agent_id_opt.as_deref())?;
                if command == "record_session_status" {
                    let status = cdp_archive_status(&target_key, &actor_id, &generation)?;
                    return Ok(status.to_string());
                }
                if command == "record_session_start" {
                    if field("confirmSensitiveVideo") != Value::Bool(true)
                        || field("video") == Value::Bool(false)
                    {
                        return Err("Recording requires explicit confirmSensitiveVideo:true (video enabled by default).".to_string());
                    }
                    let sessions = cdp_coord_list()?;
                    let lease_ok = sessions.iter().any(|s| {
                        s.get("port").and_then(|v| v.as_i64()) == Some(port as i64)
                            && s.get("targetId").and_then(|v| v.as_str()) == Some(tid.as_str())
                            && s.get("generation").and_then(|v| v.as_str())
                                == Some(generation.as_str())
                            && s.get("agentId").and_then(|v| v.as_str())
                                == Some(actor_id.as_str())
                    });
                    if !lease_ok {
                        return Err("Only the verified managed CDP tab owner can start sensitive video recording.".to_string());
                    }
                    if cdp_rec_has_active(&target_key, &actor_id) {
                        return Err("Stop the previous action journal before starting a session archive.".to_string());
                    }
                    let was_debug_active = cdp_debug_capture_active(&tid);
                    if !was_debug_active {
                        let _ = cdp_execute_debug_capture(
                            port,
                            Some(&tid),
                            "start_debug_capture",
                            &serde_json::json!({}),
                        );
                    }
                    let preset_arg = args
                        .get("videoPreset")
                        .filter(|v| !v.is_null())
                        .cloned()
                        .or_else(|| payload.get("videoPreset").filter(|v| !v.is_null()).cloned());
                    let started = (|| -> Result<Value, String> {
                        let out = cdp_archive_start(
                            port,
                            &tid,
                            &target_key,
                            &actor_id,
                            &generation,
                            &req.workspace,
                            preset_arg.as_ref(),
                            !was_debug_active,
                        )?;
                        let journal = cdp_rec_begin(&target_key, &actor_id, &generation)?;
                        let mut merged = out.as_object().cloned().unwrap_or_default();
                        merged.insert(
                            "actionRecordingId".to_string(),
                            journal
                                .get("recordingId")
                                .cloned()
                                .unwrap_or(Value::Null),
                        );
                        Ok(Value::Object(merged))
                    })();
                    match started {
                        Ok(v) => return Ok(v.to_string()),
                        Err(e) => {
                            if !was_debug_active {
                                let _ = cdp_execute_debug_capture(
                                    port,
                                    Some(&tid),
                                    "stop_debug_capture",
                                    &serde_json::json!({}),
                                );
                            }
                            return Err(e);
                        }
                    }
                }
                // record_session_stop
                let mut actions: Option<Value> = None;
                if cdp_rec_has_active(&target_key, &actor_id) {
                    let _ = cdp_rec_stop(&target_key, &actor_id, &generation);
                    let status = cdp_rec_status(&target_key, &actor_id, &generation, None);
                    if let Some(rid) = status.get("recordingId").and_then(|v| v.as_str()) {
                        if let Ok(trace) =
                            cdp_rec_read(&target_key, &actor_id, &generation, rid)
                        {
                            actions = Some(trace);
                        }
                    }
                }
                let manifest = cdp_archive_stop(
                    &target_key,
                    &actor_id,
                    &generation,
                    actions.as_ref(),
                )?;
                Ok(manifest.to_string())
            }
            "record_start" | "record_stop" | "record_status" | "record_export"
            | "replay_preview" | "replay_cursor" | "replay_prepare_click"
            | "replay_execute_click" | "workflow_start" | "workflow_status"
            | "workflow_skip" => {
                let picked = cdp_pick_page_target(port, target_id_opt.as_deref())?;
                let tid = picked
                    .get("id")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let target_url = picked
                    .get("url")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let (target_key, actor_id, generation) =
                    cdp_recorder_scope(port, &tid, agent_id_opt.as_deref())?;
                let payload_recording_id = field_str("recordingId");
                if command == "record_start" {
                    let summary = cdp_rec_begin(&target_key, &actor_id, &generation)?;
                    let mut out = summary.as_object().cloned().unwrap_or_default();
                    out.insert(
                        "status".to_string(),
                        Value::String("recording".to_string()),
                    );
                    return Ok(Value::Object(out).to_string());
                }
                if command == "record_stop" {
                    let summary = cdp_rec_stop(&target_key, &actor_id, &generation)?;
                    let mut out = summary.as_object().cloned().unwrap_or_default();
                    out.insert(
                        "status".to_string(),
                        Value::String("stopped".to_string()),
                    );
                    return Ok(Value::Object(out).to_string());
                }
                if command == "record_status" {
                    let status = cdp_rec_status(
                        &target_key,
                        &actor_id,
                        &generation,
                        if payload_recording_id.is_empty() {
                            None
                        } else {
                            Some(payload_recording_id.as_str())
                        },
                    );
                    return Ok(status.to_string());
                }
                if payload_recording_id.is_empty() || payload_recording_id.len() > 80 {
                    return Ok(
                        "control_chrome_cdp failed: recordingId is required for export/replay."
                            .to_string(),
                    );
                }
                let recording_id = payload_recording_id.clone();
                if command == "record_export" {
                    let trace = cdp_rec_read(
                        &target_key,
                        &actor_id,
                        &generation,
                        &recording_id,
                    )?;
                    return Ok(trace.to_string());
                }
                let workflow_id = field_str("workflowId");
                if command == "workflow_start" {
                    let sessions = cdp_coord_list()?;
                    let session = sessions.iter().find(|s| {
                        s.get("port").and_then(|v| v.as_i64()) == Some(port as i64)
                            && s.get("targetId").and_then(|v| v.as_str()) == Some(tid.as_str())
                    });
                    let current_revision =
                        session.and_then(|s| s.get("revision").and_then(|v| v.as_i64()));
                    if expected_revision_opt.is_none()
                        || current_revision != expected_revision_opt
                    {
                        return Err(
                            "Workflow start requires the current CDP revision.".to_string()
                        );
                    }
                    let trace = cdp_rec_read(
                        &target_key,
                        &actor_id,
                        &generation,
                        &recording_id,
                    )?;
                    if trace.get("active").and_then(|v| v.as_bool()) == Some(true) {
                        return Err(
                            "Stop recording before starting a replay workflow.".to_string()
                        );
                    }
                    let events = trace
                        .get("events")
                        .and_then(|v| v.as_array())
                        .cloned()
                        .unwrap_or_default();
                    let snapshot = cdp_workflow_start(
                        &target_key,
                        &actor_id,
                        &generation,
                        &recording_id,
                        &events,
                    )?;
                    return Ok(snapshot.to_string());
                }
                if command == "workflow_status" {
                    let snapshot = cdp_workflow_status(
                        &target_key,
                        &actor_id,
                        &generation,
                        &workflow_id,
                    )?;
                    return Ok(snapshot.to_string());
                }
                let sequence_v = field("sequence");
                let sequence: i64 = match &sequence_v {
                    Value::Number(n) => n.as_i64().filter(|_i| n.as_f64().map(|f| f.fract() == 0.0).unwrap_or(false)).unwrap_or(-1),
                    Value::String(s) => s.trim().parse::<i64>().unwrap_or(-1),
                    _ => -1,
                };
                if sequence < 1 {
                    return Ok("control_chrome_cdp failed: a positive recorded action sequence is required.".to_string());
                }
                if command == "workflow_skip" {
                    let sessions = cdp_coord_list()?;
                    let session = sessions.iter().find(|s| {
                        s.get("port").and_then(|v| v.as_i64()) == Some(port as i64)
                            && s.get("targetId").and_then(|v| v.as_str()) == Some(tid.as_str())
                    });
                    let current_revision =
                        session.and_then(|s| s.get("revision").and_then(|v| v.as_i64()));
                    if expected_revision_opt.is_none()
                        || current_revision != expected_revision_opt
                    {
                        return Err("Workflow skip requires a fresh CDP revision.".to_string());
                    }
                    let confirmed = field("confirmSkip") == Value::Bool(true);
                    let snapshot = cdp_workflow_skip(
                        &target_key,
                        &actor_id,
                        &generation,
                        &workflow_id,
                        sequence,
                        confirmed,
                    )?;
                    return Ok(snapshot.to_string());
                }
                let active_workflow =
                    cdp_workflow_active_id(&target_key, &actor_id, &generation);
                if let Some(active) = &active_workflow {
                    if workflow_id != *active
                        && matches!(
                            command.as_str(),
                            "replay_prepare_click" | "replay_execute_click" | "replay_cursor"
                        )
                    {
                        return Err("An active replay workflow requires its workflowId; action order cannot be bypassed.".to_string());
                    }
                }
                if command == "replay_prepare_click" || command == "replay_execute_click" {
                    if !workflow_id.is_empty() {
                        let mut map = cdp_workflow_store().lock().unwrap();
                        let wf = cdp_workflow_get(
                            &mut map,
                            &target_key,
                            &actor_id,
                            &generation,
                            &workflow_id,
                        )?;
                        cdp_workflow_assert_next(wf, sequence, "approval")?;
                    }
                    let sessions = cdp_coord_list()?;
                    let session = sessions.iter().find(|s| {
                        s.get("port").and_then(|v| v.as_i64()) == Some(port as i64)
                            && s.get("targetId").and_then(|v| v.as_str()) == Some(tid.as_str())
                    });
                    let current_revision =
                        session.and_then(|s| s.get("revision").and_then(|v| v.as_i64()));
                    if expected_revision_opt.is_none()
                        || current_revision != expected_revision_opt
                    {
                        return Err(
                            "Replay click requires exact current target revision."
                                .to_string(),
                        );
                    }
                    let expected_revision = expected_revision_opt.unwrap();
                    let trace = cdp_rec_read(
                        &target_key,
                        &actor_id,
                        &generation,
                        &recording_id,
                    )?;
                    if trace.get("active").and_then(|v| v.as_bool()) == Some(true) {
                        return Err(
                            "Stop recording before requesting replay approval."
                                .to_string(),
                        );
                    }
                    let step = trace
                        .get("events")
                        .and_then(|v| v.as_array())
                        .and_then(|arr| {
                            arr.iter()
                                .find(|e| e.get("sequence").and_then(|v| v.as_i64()) == Some(sequence))
                                .cloned()
                        })
                        .ok_or_else(|| {
                            "Replay click requires a recorded click action; type and navigation cannot be replayed."
                                .to_string()
                        })?;
                    if step.get("action").and_then(|v| v.as_str()) != Some("click") {
                        return Err("Replay click requires a recorded click action; type and navigation cannot be replayed.".to_string());
                    }
                    let selector = field_str("selector");
                    if selector.trim().is_empty() || utf16_len(&selector) > 500 {
                        return Err(
                            "Replay click requires an explicit fresh CSS selector."
                                .to_string(),
                        );
                    }
                    let locator_digest = cdp_coord_sha_hex(&selector);
                    let page_digest = cdp_coord_sha_hex(&target_url);
                    if step.get("locatorDigest").and_then(|v| v.as_str()) != Some(locator_digest.as_str())
                        || step.get("pageDigest").and_then(|v| v.as_str()) != Some(page_digest.as_str())
                    {
                        return Err("Replay click refused: recorded selector or document URL no longer matches.".to_string());
                    }
                    let highlight_check = |client: &mut CdpClient| -> Result<Value, String> {
                        let res = client.call(
                            "Runtime.evaluate",
                            serde_json::json!({"expression": cdp_build_highlight_js(&selector, 1500), "returnByValue": true}),
                        )?;
                        let value = res.pointer("/result/value").cloned().unwrap_or(Value::Null);
                        if value.get("ok").and_then(|v| v.as_bool()) != Some(true) {
                            let code = value
                                .get("code")
                                .and_then(|v| v.as_str())
                                .unwrap_or("HIGHLIGHT_UNAVAILABLE");
                            return Err(format!(
                                "Replay target unavailable: control_chrome_cdp failed: {}",
                                code
                            ));
                        }
                        let rect = value.get("rect").cloned().unwrap_or(Value::Null);
                        let ok = ["x", "y", "width", "height"].iter().all(|k| {
                            rect.get(*k)
                                .and_then(|v| v.as_f64())
                                .map(|f| f.is_finite())
                                .unwrap_or(false)
                        }) && rect.get("width").and_then(|v| v.as_f64()).unwrap_or(0.0) > 0.0
                            && rect.get("height").and_then(|v| v.as_f64()).unwrap_or(0.0) > 0.0;
                        if !ok {
                            return Err(
                                "Replay target geometry cannot be verified.".to_string()
                            );
                        }
                        Ok(rect)
                    };
                    let proposal = CdpReplayProposal {
                        port,
                        target_id: tid.clone(),
                        actor_id: actor_id.clone(),
                        generation: generation.clone(),
                        recording_id: recording_id.clone(),
                        sequence,
                        selector: selector.clone(),
                        target_url: target_url.clone(),
                        revision: expected_revision,
                    };
                    if command == "replay_prepare_click" {
                        {
                            let (mut client, _, _) = cdp_page_client(port, Some(&tid))?;
                            highlight_check(&mut client)?;
                        }
                        let prepared = cdp_approval_prepare(&proposal)?;
                        let mut out = prepared.as_object().cloned().unwrap_or_default();
                        out.insert(
                            "approvalState".to_string(),
                            Value::String("awaiting_local_operator_approval".to_string()),
                        );
                        out.insert(
                            "note".to_string(),
                            Value::String(
                                "No browser click executed. Inspect the exact live target in SuperAgent Tray."
                                    .to_string(),
                            ),
                        );
                        return Ok(Value::Object(out).to_string());
                    }
                    if field("confirmReplay") != Value::Bool(true) {
                        return Err("replay_execute_click requires confirmReplay=true in addition to native operator approval.".to_string());
                    }
                    let approval_id = field_str("approvalId");
                    let (mut client, _, _) = cdp_page_client(port, Some(&tid))?;
                    let before = highlight_check(&mut client)?;
                    // Consume approval before any physical click.
                    let approval = cdp_approval_read(&approval_id)?
                        .ok_or_else(|| {
                            "Explicit local operator approval required or already consumed."
                                .to_string()
                        })?;
                    let mut approval = approval.clone();
                    // U173: strict two-party operator rule matching TS
                    // chromeCdpTools.ts:2195-2202 & chromeCdpReplayApprovals.ts:143-144.
                    // Never allow Chat YOLO or in-tool prompt to self-approve a pending click.
                    if approval.get("status").and_then(|v| v.as_str()) != Some("approved") {
                        return Err("Explicit local operator approval required or already consumed.".to_string());
                    }
                    let context_ok = approval.get("port").and_then(|v| v.as_i64()) == Some(port as i64)
                        && approval.get("targetId").and_then(|v| v.as_str()) == Some(tid.as_str())
                        && approval.get("actorId").and_then(|v| v.as_str()) == Some(actor_id.as_str())
                        && approval.get("generation").and_then(|v| v.as_str()) == Some(generation.as_str())
                        && approval.get("recordingId").and_then(|v| v.as_str()) == Some(recording_id.as_str())
                        && approval.get("sequence").and_then(|v| v.as_i64()) == Some(sequence)
                        && approval.get("revision").and_then(|v| v.as_i64()) == Some(expected_revision)
                        && approval.get("selectorHash").and_then(|v| v.as_str()) == Some(locator_digest.as_str())
                        && approval.get("urlHash").and_then(|v| v.as_str()) == Some(page_digest.as_str());
                    if !context_ok {
                        return Err("Replay context changed; operator approval does not match.".to_string());
                    }
                    cdp_approval_current(&approval)?;
                    approval["status"] = Value::String("consumed".to_string());
                    cdp_approval_save(&approval)?;
                    if !workflow_id.is_empty() {
                        cdp_workflow_consume(
                            &target_key,
                            &actor_id,
                            &generation,
                            &workflow_id,
                            sequence,
                            "approval",
                        )?;
                    }
                    let bx = before.get("x").and_then(|v| v.as_f64()).unwrap_or(0.0);
                    let by = before.get("y").and_then(|v| v.as_f64()).unwrap_or(0.0);
                    let bw = before.get("width").and_then(|v| v.as_f64()).unwrap_or(0.0);
                    let bh = before.get("height").and_then(|v| v.as_f64()).unwrap_or(0.0);
                    let center = (bx + bw / 2.0, by + bh / 2.0);
                    let fresh = highlight_check(&mut client)?;
                    let moved = ["x", "y", "width", "height"].iter().any(|k| {
                        let a = before.get(*k).and_then(|v| v.as_f64()).unwrap_or(0.0);
                        let b = fresh.get(*k).and_then(|v| v.as_f64()).unwrap_or(0.0);
                        (a - b).abs() > 4.0
                    });
                    if moved {
                        return Err("Replay click target moved after approval; action blocked.".to_string());
                    }
                    let from = cdp_cursor_get_for(&tid, &actor_id);
                    let steps = cdp_dispatch_mouse_move(
                        &mut client,
                        &tid,
                        from,
                        center,
                        field("steps").as_i64(),
                        field("step_delay_ms")
                            .as_i64()
                            .or_else(|| field("stepDelayMs").as_i64())
                            .unwrap_or(0)
                            .max(0),
                        true,
                        &actor_id,
                        &actor_id,
                    )?;
                    client.call(
                        "Input.dispatchMouseEvent",
                        serde_json::json!({"type": "mousePressed", "x": cdp_num_value(center.0), "y": cdp_num_value(center.1), "button": "left", "clickCount": 1}),
                    )?;
                    client.call(
                        "Input.dispatchMouseEvent",
                        serde_json::json!({"type": "mouseReleased", "x": cdp_num_value(center.0), "y": cdp_num_value(center.1), "button": "left", "clickCount": 1}),
                    )?;
                    return Ok(serde_json::json!({
                        "status": "approved_click_dispatched_once",
                        "approvalId": approval_id,
                        "recordingId": recording_id,
                        "sequence": sequence,
                        "steps": steps,
                        "note": "One native click dispatched; no duplicate retry on uncertain outcome.",
                    })
                    .to_string());
                }
                let preview = cdp_rec_preview(
                    &target_key,
                    &actor_id,
                    &generation,
                    &recording_id,
                    sequence,
                )?;
                if command == "replay_preview" {
                    let mut out = preview.as_object().cloned().unwrap_or_default();
                    out.insert(
                        "status".to_string(),
                        Value::String("dry-run".to_string()),
                    );
                    return Ok(Value::Object(out).to_string());
                }
                if field("confirmReplay") != Value::Bool(true) || expected_revision_opt.is_none() {
                    return Ok("control_chrome_cdp failed: replay_cursor requires confirmReplay=true and expectedRevision.".to_string());
                }
                if !workflow_id.is_empty() {
                    cdp_workflow_consume(
                        &target_key,
                        &actor_id,
                        &generation,
                        &workflow_id,
                        sequence,
                        "cursor",
                    )?;
                }
                let position = preview
                    .get("position")
                    .cloned()
                    .unwrap_or(Value::Null);
                let px = position.get("x").and_then(|v| v.as_f64()).unwrap_or(0.0);
                let py = position.get("y").and_then(|v| v.as_f64()).unwrap_or(0.0);
                let (mut client, _, _) = cdp_page_client(port, Some(&tid))?;
                let from = cdp_cursor_get_for(&tid, &actor_id);
                let steps = cdp_dispatch_mouse_move(
                    &mut client,
                    &tid,
                    from,
                    (px, py),
                    field("steps").as_i64(),
                    field("step_delay_ms")
                        .as_i64()
                        .or_else(|| field("stepDelayMs").as_i64())
                        .unwrap_or(0)
                        .max(0),
                    true,
                    &actor_id,
                    &actor_id,
                )?;
                Ok(serde_json::json!({
                    "status": "cursor_movement_dispatched",
                    "recordingId": recording_id,
                    "sequence": sequence,
                    "steps": steps,
                    "note": "No click, type, navigation or form submission was replayed.",
                })
                .to_string())
            }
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
                let (mut client, _tid, _title) =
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
                let (mut client, tid, _title) =
                    cdp_page_client(port, target_id_opt.as_deref())?;
                let eval_start_ts = now_ms_i64() - 2;
                let base_text = cdp_evaluate_text(&mut client, &expression)?;
                let recent = cdp_recent_dialogs(&tid, eval_start_ts);
                if recent.is_empty() {
                    return Ok(base_text);
                }
                let suffix = recent
                    .iter()
                    .map(cdp_format_dialog_entry)
                    .collect::<Vec<_>>()
                    .join(" | ");
                return Ok(format!(
                    "{base_text}\nIntercepted Native Dialog(s): {suffix}"
                ));
            }
            "snapshot" => {
                let (mut client, tid, target_title) =
                    cdp_page_client(port, target_id_opt.as_deref())?;
                let compact = match field("compact") {
                    Value::Null => true,
                    v => cdp_loose_bool(&v),
                };
                let diff_v = field("diff");
                let diff = !diff_v.is_null() && cdp_loose_bool(&diff_v);
                let max_raw = field("max_elements");
                let max_present = !max_raw.is_null()
                    && !matches!(&max_raw, Value::String(s) if s.is_empty());
                let max_elements: usize = if max_present {
                    match max_raw.as_f64().filter(|f| f.is_finite()) {
                        Some(f) if f.trunc() >= 1.0 => f.trunc() as usize,
                        _ => {
                            return Err(
                                "'max_elements' must be a positive integer."
                                    .to_string(),
                            )
                        }
                    }
                } else {
                    100
                };
                let eval_snapshot = |client: &mut CdpClient| -> Result<(Vec<Value>, Option<Value>), String> {
                    let result = client.call(
                        "Runtime.evaluate",
                        serde_json::json!({"expression": CDP_SNAPSHOT_JS, "returnByValue": true}),
                    )?;
                    let value = result
                        .pointer("/result/value")
                        .cloned()
                        .unwrap_or(Value::Null);
                    Ok(match &value {
                        Value::Array(items) => (items.clone(), None),
                        Value::Object(obj) => {
                            if let Some(Value::Array(items)) = obj.get("elements") {
                                (items.clone(), Some(value.clone()))
                            } else {
                                (Vec::new(), None)
                            }
                        }
                        _ => (Vec::new(), None),
                    })
                };
                let (mut fresh, mut overview) = eval_snapshot(&mut client)?;
                let wait_field = field("wait_for_elements");
                if fresh.is_empty()
                    && !wait_field.is_null()
                    && cdp_loose_bool(&wait_field)
                {
                    let wait_ms = cdp_parse_timeout(Some(&wait_field), 2000);
                    let deadline = std::time::Instant::now()
                        + std::time::Duration::from_millis(wait_ms.max(0) as u64);
                    while std::time::Instant::now() < deadline {
                        std::thread::sleep(std::time::Duration::from_millis(200));
                        match eval_snapshot(&mut client) {
                            Ok((f, o)) => {
                                fresh = f;
                                overview = o;
                                if !fresh.is_empty() {
                                    break;
                                }
                            }
                            Err(_) => break,
                        }
                    }
                }
                let prev: Vec<Value> = {
                    let key = cdp_snapshot_key_scoped(port, &tid, agent_id_opt.as_deref());
                    let mut guard = state().lock().unwrap();
                    match guard
                        .cdp_snapshots
                        .iter_mut()
                        .find(|(t, _, _)| t == &key)
                    {
                        Some(entry) => {
                            let p = std::mem::take(&mut entry.1);
                            entry.1 = fresh.clone();
                            p
                        }
                        None => {
                            guard
                                .cdp_snapshots
                                .push((key, fresh.clone(), Vec::new()));
                            Vec::new()
                        }
                    }
                };
                let entries: Vec<Value> =
                    fresh.iter().take(max_elements).cloned().collect();
                let title_q = format!("'{}'", cdp_truncate(&target_title, 60));
                if diff {
                    return Ok(cdp_format_snapshot_diff(
                        &title_q, &entries, &prev, compact,
                    ));
                }
                if entries.is_empty() {
                    return Ok(
                        "control_chrome_cdp: snapshot found no interactive elements on this page."
                            .to_string(),
                    );
                }
                let is_limited = max_present || fresh.len() > max_elements;
                let context_header = cdp_context_header(overview.as_ref());
                let lines: Vec<String> = entries
                    .iter()
                    .map(|e| cdp_snapshot_entry_str(e, compact))
                    .collect();
                Ok(format!(
                    "control_chrome_cdp: snapshot of {} - {} interactive element(s){}{}.\n{}Use click/type with {{\"index\": N}}.\n{}",
                    title_q,
                    entries.len(),
                    if compact { " (compact)" } else { "" },
                    if is_limited {
                        format!(" (limited to {})", max_elements)
                    } else {
                        String::new()
                    },
                    if context_header.is_empty() {
                        String::new()
                    } else {
                        format!("{}\n", context_header)
                    },
                    lines.join("\n")
                ))
            }
            "read_page" => {
                let (mut client, tid, target_title) =
                    cdp_page_client(port, target_id_opt.as_deref())?;
                let _ = &tid;
                let result = client.call(
                    "Runtime.evaluate",
                    serde_json::json!({"expression": CDP_READ_PAGE_JS, "returnByValue": true}),
                )?;
                let data = result
                    .pointer("/result/value")
                    .cloned()
                    .unwrap_or(Value::Null);
                if !data.is_object() {
                    return Ok(format!(
                        "control_chrome_cdp: could not read page content from tab '{}'.",
                        cdp_truncate(&target_title, 80)
                    ));
                }
                let title = data
                    .get("title")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string())
                    .unwrap_or_else(|| target_title.clone());
                let url = data
                    .get("url")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let headings: Vec<Value> = data
                    .get("headings")
                    .and_then(|v| v.as_array())
                    .cloned()
                    .unwrap_or_default();
                let dom_alerts: Vec<String> = data
                    .get("alerts")
                    .and_then(|v| v.as_array())
                    .map(|a| {
                        a.iter()
                            .filter_map(|x| x.as_str().map(|s| s.to_string()))
                            .collect()
                    })
                    .unwrap_or_default();
                let body_text = data
                    .get("bodyText")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .trim()
                    .to_string();
                let source_body_length = data
                    .get("bodyLength")
                    .and_then(|v| v.as_i64())
                    .unwrap_or(utf16_len(&body_text) as i64);
                let links: Vec<Value> = data
                    .get("links")
                    .and_then(|v| v.as_array())
                    .cloned()
                    .unwrap_or_default();
                let mut sections: Vec<String> = Vec::new();
                sections.push(format!(
                    "control_chrome_cdp: page content for '{}' ({}):",
                    title, url
                ));
                if let Some(vm) = data.get("viewMode").and_then(|v| v.as_str()) {
                    if !vm.is_empty() {
                        sections.push(format!("View Mode: [{}]", vm.to_uppercase()));
                    }
                }
                if !headings.is_empty() {
                    let lines: Vec<String> = headings
                        .iter()
                        .map(|h| {
                            format!(
                                "- [{}] {}",
                                h.get("tag")
                                    .and_then(|v| v.as_str())
                                    .unwrap_or("")
                                    .to_uppercase(),
                                h.get("text").and_then(|v| v.as_str()).unwrap_or("")
                            )
                        })
                        .collect();
                    sections.push(format!("Headings:\n{}", lines.join("\n")));
                }
                if !dom_alerts.is_empty() {
                    let lines: Vec<String> =
                        dom_alerts.iter().map(|a| format!("- {}", a)).collect();
                    sections.push(format!("Alerts / Status:\n{}", lines.join("\n")));
                }
                let requested_chars = field("max_chars");
                let requested_chars = if requested_chars.is_null() {
                    field("maxChars")
                } else {
                    requested_chars
                };
                let max_chars: usize = match requested_chars.as_f64() {
                    Some(f) if f.is_finite() => {
                        (f.trunc() as i64).clamp(500, 20000) as usize
                    }
                    _ => 5000,
                };
                let body_len_chars = utf16_len(&body_text);
                let clipped = take_utf16(&body_text, max_chars);
                sections.push(if clipped.is_empty() {
                    "Visible Content: (no visible text)".to_string()
                } else {
                    format!("Visible Content:\n{}", clipped)
                });
                if body_len_chars > max_chars {
                    sections.push(format!(
                        "Read Status: [PARTIAL] returned {} of {} extracted characters. Retry with a larger max_chars (up to 20000) or use read_workspace pagination for Google Workspace content.",
                        max_chars, body_len_chars
                    ));
                } else {
                    let same_frames = data
                        .get("sameOriginFrames")
                        .and_then(|v| v.as_i64())
                        .unwrap_or(0);
                    let cross_frames = data
                        .get("crossOriginFrames")
                        .and_then(|v| v.as_i64())
                        .unwrap_or(0);
                    let src_note = if source_body_length != body_len_chars as i64 {
                        format!(" (source reports {})", source_body_length)
                    } else {
                        String::new()
                    };
                    sections.push(format!(
                        "Read Status: [VERIFIED_VISIBLE_DOM] {} extracted characters{}. Same-origin frames: {}; cross-origin frames: {}.",
                        body_len_chars, src_note, same_frames, cross_frames
                    ));
                }
                let requested_links = field("max_links");
                let requested_links = if requested_links.is_null() {
                    field("maxLinks")
                } else {
                    requested_links
                };
                let max_links: usize = match requested_links.as_f64() {
                    Some(f) if f.is_finite() => {
                        (f.trunc() as i64).clamp(0, 30) as usize
                    }
                    _ => 20,
                };
                if !links.is_empty() && max_links > 0 {
                    let shown = links.len().min(max_links);
                    let lines: Vec<String> = links
                        .iter()
                        .take(max_links)
                        .map(|l| {
                            format!(
                                "- \"{}\" -> {}",
                                cdp_truncate(
                                    l.get("text").and_then(|v| v.as_str()).unwrap_or("(no text)"),
                                    100
                                ),
                                cdp_truncate(
                                    l.get("href").and_then(|v| v.as_str()).unwrap_or(""),
                                    500
                                )
                            )
                        })
                        .collect();
                    sections.push(format!(
                        "Key Links (showing {} of {}):\n{}",
                        shown,
                        links.len(),
                        lines.join("\n")
                    ));
                }
                Ok(sections.join("\n\n"))
            }
            "click" => {
                let (mut client, tid, target_title) =
                    cdp_page_client(port, target_id_opt.as_deref())?;
                let resolved = match cdp_resolve_action_selector(&field, &tid, port) {
                    Ok(s) => s,
                    Err(e) => return Ok(e),
                };
                let wait_ms = {
                    let v = field("timeout_ms");
                    if v.is_null() {
                        10000
                    } else {
                        cdp_parse_timeout(Some(&v), 10000)
                    }
                };
                if wait_ms > 0 {
                    let w = cdp_wait_for_in_page(&mut client, Some(&resolved), None, wait_ms);
                    if !w.ok {
                        return Ok(format!(
                            "control_chrome_cdp: click timed out after {}ms waiting for '{}' to appear and become visible. Run 'snapshot' to refresh the element list, or 'wait_for' with a longer timeout.",
                            wait_ms, resolved
                        ));
                    }
                }
                let guarded_highlight = field("highlightBeforeClick") == Value::Bool(true);
                let mut initial_rect: Option<Value> = None;
                if guarded_highlight {
                    match cdp_verify_highlight_rect(&mut client, &resolved, None, None) {
                        Ok(rect) => initial_rect = Some(rect),
                        Err(err) => return Ok(format!("control_chrome_cdp failed: {err}")),
                    }
                }
                let want_verify =
                    cdp_loose_bool(&field("verify")) || cdp_loose_bool(&field("observe"));
                let before_state = if want_verify {
                    Some(cdp_capture_dom_state(&mut client, &tid, &target_title))
                } else {
                    None
                };
                let show_pointer = field("visualCursor") != Value::Bool(false)
                    && field("visual") != Value::Bool(false);
                let smooth = cdp_loose_bool(&field("smooth"))
                    || cdp_loose_bool(&field("human"))
                    || cdp_loose_bool(&field("realistic"));
                let native_click = field("nativeClick") == Value::Bool(true);
                let mut smooth_info = String::new();
                let mut native_click_info: Option<((f64, f64), usize)> = None;
                let action_ts = now_ms_i64() - 2;
                let cursor_id = agent_id_opt.as_deref().unwrap_or("legacy");
                let cursor_name = {
                    let n = field_str("cursorName");
                    if n.trim().is_empty() {
                        if cursor_id == "legacy" {
                            "SuperAgent".to_string()
                        } else {
                            cursor_id.to_string()
                        }
                    } else {
                        n
                    }
                };
                if show_pointer || smooth || native_click {
                    match cdp_resolve_element_center(&mut client, &resolved) {
                        Some(center_pt)
                            if center_pt.0.is_finite() && center_pt.1.is_finite() =>
                        {
                            let from = cdp_cursor_get_for(&tid, cursor_id);
                            let steps = cdp_dispatch_mouse_move(
                                &mut client,
                                &tid,
                                from,
                                center_pt,
                                None,
                                8,
                                show_pointer,
                                &cursor_name,
                                cursor_id,
                            )?;
                            if native_click {
                                if guarded_highlight {
                                    if let Err(err) = cdp_verify_highlight_rect(
                                        &mut client,
                                        &resolved,
                                        initial_rect.as_ref(),
                                        Some(center_pt),
                                    ) {
                                        return Ok(format!("control_chrome_cdp failed: {err}"));
                                    }
                                }
                                if show_pointer {
                                    let _ = client.call(
                                        "Runtime.evaluate",
                                        serde_json::json!({"expression": cdp_cursor_update_js(center_pt.0, center_pt.1, true, true, cursor_id)}),
                                    );
                                }
                                client.call(
                                    "Input.dispatchMouseEvent",
                                    serde_json::json!({"type": "mousePressed", "x": cdp_num_value(center_pt.0), "y": cdp_num_value(center_pt.1), "button": "left", "clickCount": 1}),
                                )?;
                                std::thread::sleep(std::time::Duration::from_millis(65));
                                client.call(
                                    "Input.dispatchMouseEvent",
                                    serde_json::json!({"type": "mouseReleased", "x": cdp_num_value(center_pt.0), "y": cdp_num_value(center_pt.1), "button": "left", "clickCount": 1}),
                                )?;
                                native_click_info = Some((center_pt, steps));
                            } else if smooth {
                                smooth_info = format!(
                                    " [human-like cursor at ({}, {}) across {} steps]",
                                    cdp_num_fmt(center_pt.0),
                                    cdp_num_fmt(center_pt.1),
                                    steps
                                );
                            }
                        }
                        _ if native_click => {
                            return Ok(
                                "control_chrome_cdp failed: nativeClick requires an element with valid viewport coordinates."
                                    .to_string(),
                            );
                        }
                        _ => {}
                    }
                }
                let mut click_result = if let Some((pt, steps)) = native_click_info {
                    format!(
                        "control_chrome_cdp: native click dispatched at ({}, {}) across {} steps.",
                        cdp_num_fmt(pt.0),
                        cdp_num_fmt(pt.1),
                        steps
                    )
                } else {
                    if guarded_highlight {
                        if let Err(err) = cdp_verify_highlight_rect(
                            &mut client,
                            &resolved,
                            initial_rect.as_ref(),
                            None,
                        ) {
                            return Ok(format!("control_chrome_cdp failed: {err}"));
                        }
                    }
                    let result = client.call(
                        "Runtime.evaluate",
                        serde_json::json!({"expression": cdp_build_click_js(&resolved), "returnByValue": true}),
                    )?;
                    let raw = match result.pointer("/result/value") {
                        Some(Value::String(s)) => s.clone(),
                        Some(other) => other.to_string(),
                        None => String::new(),
                    };
                    let parsed = cdp_parse_action_result(&raw);
                    if !parsed.ok {
                        let reason = if parsed.reason.is_empty() {
                            "unknown reason".to_string()
                        } else {
                            parsed.reason.clone()
                        };
                        return Ok(format!(
                            "control_chrome_cdp: click failed - {}.",
                            reason
                        ));
                    }
                    let text_str = if parsed.text.is_empty() {
                        String::new()
                    } else {
                        format!(" \"{}\"", parsed.text)
                    };
                    format!(
                        "control_chrome_cdp: clicked <{}>{}{}.",
                        parsed.tag, text_str, smooth_info
                    )
                };
                let recent_dialogs = cdp_recent_dialogs(&tid, action_ts);
                if !recent_dialogs.is_empty() {
                    let formatted: Vec<String> =
                        recent_dialogs.iter().map(cdp_format_dialog_entry).collect();
                    click_result.push_str(&format!(
                        "\nIntercepted Native Dialog(s): {}",
                        formatted.join(" | ")
                    ));
                }
                if let Some(before) = before_state {
                    let debounce_ms = {
                        let v = field("debounce_ms");
                        if v.is_null() {
                            200
                        } else {
                            cdp_parse_timeout(Some(&v), 200)
                        }
                    };
                    if debounce_ms > 0 {
                        std::thread::sleep(std::time::Duration::from_millis(debounce_ms as u64));
                    }
                    let after = cdp_capture_dom_state(&mut client, &tid, &target_title);
                    let summary = cdp_diff_dom_transition(&tid, action_ts, &before, &after);
                    click_result.push_str(&format!("\n{summary}"));
                }
                Ok(click_result)
            }
            "type" => {
                let text = field_str("text");
                if text.is_empty() {
                    return Ok(
                        "control_chrome_cdp failed: command 'type' needs payload {\"text\": \"...\"} plus {\"index\": N} (from 'snapshot') or {\"selector\": \"<css>\"}."
                            .to_string(),
                    );
                }
                let mut client_pair = cdp_page_client(port, target_id_opt.as_deref())?;
                let client = &mut client_pair.0;
                let tid = client_pair.1.clone();
                let resolved = match cdp_resolve_action_selector(&field, &tid, port) {
                    Ok(s) => s,
                    Err(e) => return Ok(e),
                };
                let wait_ms = {
                    let v = field("timeout_ms");
                    if v.is_null() {
                        10000
                    } else {
                        cdp_parse_timeout(Some(&v), 10000)
                    }
                };
                if wait_ms > 0 {
                    let w = cdp_wait_for_in_page(client, Some(&resolved), None, wait_ms);
                    if !w.ok {
                        return Ok(format!(
                            "control_chrome_cdp: type timed out after {}ms waiting for '{}' to appear and become visible. Run 'snapshot' to refresh the element list, or 'wait_for' with a longer timeout.",
                            wait_ms, resolved
                        ));
                    }
                }
                let clear_v = field("clear");
                let clear = clear_v.is_null() || cdp_loose_bool(&clear_v);
                let native = {
                    let n1 = field("native");
                    let n2 = field("dispatch_keys");
                    (!n1.is_null() && cdp_loose_bool(&n1))
                        || (!n2.is_null() && cdp_loose_bool(&n2))
                };
                let result = client.call(
                    "Runtime.evaluate",
                    serde_json::json!({"expression": cdp_build_type_js(&resolved, &text, clear, native), "returnByValue": true}),
                )?;
                let raw = match result.pointer("/result/value") {
                    Some(Value::String(s)) => s.clone(),
                    Some(other) => other.to_string(),
                    None => String::new(),
                };
                let parsed = cdp_parse_action_result(&raw);
                if !parsed.ok {
                    let reason = if parsed.reason.is_empty() {
                        "unknown reason".to_string()
                    } else {
                        parsed.reason.clone()
                    };
                    return Ok(format!(
                        "control_chrome_cdp: type failed - {}.",
                        reason
                    ));
                }
                if native {
                    client.call(
                        "Input.insertText",
                        serde_json::json!({"text": text}),
                    )?;
                }
                let typed_shown = if parsed.typed.is_empty() {
                    text.clone()
                } else {
                    parsed.typed.clone()
                };
                Ok(format!(
                    "control_chrome_cdp: typed into <{}>: \"{}\".",
                    parsed.tag,
                    cdp_truncate(&typed_shown, 80)
                ))
            }
            "wait_for" => {
                let selector = field_str("selector");
                let text = field_str("text");
                if selector.is_empty() && text.is_empty() {
                    return Ok(
                        "control_chrome_cdp failed: command 'wait_for' needs payload {\"selector\": \"<css>\"} or {\"text\": \"<teks>\"} (optionally \"timeout_ms\")."
                            .to_string(),
                    );
                }
                let wait_ms = {
                    let v = field("timeout_ms");
                    if v.is_null() {
                        15000
                    } else {
                        cdp_parse_timeout(Some(&v), 15000)
                    }
                };
                let (mut client, _tid, _title) =
                    cdp_page_client(port, target_id_opt.as_deref())?;
                let w = cdp_wait_for_in_page(
                    &mut client,
                    if selector.is_empty() { None } else { Some(selector.as_str()) },
                    if text.is_empty() { None } else { Some(text.as_str()) },
                    wait_ms,
                );
                if !w.ok {
                    let reason = w.reason.clone().unwrap_or_else(|| "timed out".to_string());
                    return Ok(format!(
                        "control_chrome_cdp: wait_for {}.",
                        reason
                    ));
                }
                let what = if w.kind.as_deref() == Some("text") {
                    format!("text \"{}\"", text)
                } else {
                    let mut s = format!("selector '{}'", selector);
                    if let Some(tag) = &w.tag {
                        s.push_str(&format!(" (<{}>", tag));
                        if let Some(ft) = &w.found_text {
                            if !ft.is_empty() {
                                s.push_str(&format!(" \"{}\"", ft));
                            }
                        }
                        s.push(')');
                    }
                    s
                };
                Ok(format!("control_chrome_cdp: wait_for matched {}.", what))
            }
            "read_workspace" => {
                let (mut client, tid, _title0) =
                    cdp_page_client(port, target_id_opt.as_deref())?;
                let targets0 = cdp_list_targets(port)?;
                let orig = targets0
                    .iter()
                    .find(|t| t.get("id").and_then(|v| v.as_str()) == Some(tid.as_str()))
                    .cloned()
                    .unwrap_or(Value::Null);
                let orig_url = orig
                    .get("url")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let orig_title = orig
                    .get("title")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                if let Some((reason, message)) =
                    ws_detect_failure(&orig_url, &orig_title, "", "")
                {
                    return Ok(ws_failure_json(
                        "google_workspace",
                        &reason,
                        &message,
                        &orig_url,
                        &orig_title,
                    ));
                }
                let app = ws_detect_app(&orig_url);
                if app == "unknown" {
                    return Ok("control_chrome_cdp: read_workspace supports Google Docs, Sheets, Slides, Drive, and Forms URLs. Use read_page for generic websites.".to_string());
                }
                let all_sheets = payload.get("all_sheets") == Some(&Value::Bool(true))
                    || payload.get("allSheets") == Some(&Value::Bool(true))
                    || args.get("all_sheets") == Some(&Value::Bool(true))
                    || args.get("allSheets") == Some(&Value::Bool(true));
                let gid_override: Option<String> = match field("gid") {
                    Value::String(s) => Some(s),
                    Value::Number(n) => Some(n.to_string()),
                    _ => None,
                };
                let route = ws_route(&orig_url, gid_override.as_deref());
                let rich = payload.get("rich_blocks") == Some(&Value::Bool(true))
                    || payload.get("richBlocks") == Some(&Value::Bool(true))
                    || args.get("rich_blocks") == Some(&Value::Bool(true))
                    || args.get("richBlocks") == Some(&Value::Bool(true));
                let export_scopes = serde_json::json!({
                    "text_content": "verified",
                    "block_order": "unavailable",
                    "image_order": "unavailable",
                    "image_anchor": "unavailable",
                    "image_binary": "unavailable",
                    "tables": "not_read",
                    "headings": "not_read",
                    "lists": "not_read",
                    "captions": "unavailable",
                    "comments": "not_read",
                    "suggestions": "not_read",
                    "drawings": "not_read",
                    "footnotes": "not_read",
                    "document_tabs": "not_read",
                    "images": "not_read",
                });
                let export_warning = "Text content verified through authenticated Google Docs export; rich formatting, tables, images, drawings, comments, suggestions, and footnotes are outside this verification scope and marked not_read.";
                let has_coord_session = cdp_coord_list().ok().is_some_and(|sessions| {
                    sessions
                        .iter()
                        .any(|s| s.get("port").and_then(|v| v.as_i64()) == Some(port as i64))
                });
                if app == "docs" && !rich && !has_coord_session {
                    if let Some(text) = ws_fetch_docs_export(&mut client, &orig_url) {
                        let value = serde_json::json!({
                            "kind": "google_docs",
                            "source": "authenticated_export_txt",
                            "verificationScope": "text_content",
                            "verificationScopes": export_scopes.clone(),
                            "title": orig_title,
                            "originalUrl": orig_url,
                            "readUrl": orig_url,
                            "routeSource": "authenticated_export_txt",
                            "bodyText": text,
                            "completeCandidate": true,
                            "warnings": [export_warning],
                        });
                        let max_items_owned = {
                            let a = field("max_items");
                            if a.is_null() {
                                field("maxItems")
                            } else {
                                a
                            }
                        };
                        let max_chars_owned = {
                            let a = field("max_chars");
                            if a.is_null() {
                                field("maxChars")
                            } else {
                                a
                            }
                        };
                        let paged = ws_paginate(
                            &value,
                            Some(&field("cursor")),
                            Some(&max_items_owned),
                            Some(&max_chars_owned),
                        );
                        return Ok(serde_json::to_string_pretty(&paged).unwrap_or_default());
                    }
                }
                let mut working_tid = tid.clone();
                let mut temp_tid: Option<String> = None;
                let mut working_url = orig_url.clone();
                let mut working_title = orig_title.clone();
                if let Some((_app, source, route_url)) = &route {
                    if source != "current" && route_url != &orig_url {
                        let mut browser = cdp_browser_client(port)?;
                        let created = browser.call(
                            "Target.createTarget",
                            serde_json::json!({"url": route_url}),
                        )?;
                        let new_id = created
                            .get("targetId")
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                            .to_string();
                        if !new_id.is_empty() {
                            working_tid = new_id.clone();
                            temp_tid = Some(new_id);
                            working_url = route_url.clone();
                            std::thread::sleep(std::time::Duration::from_millis(800));
                        }
                    }
                }
                let cursor_raw = field("cursor");
                let max_items_raw = {
                    let a = field("max_items");
                    if a.is_null() {
                        field("maxItems")
                    } else {
                        a
                    }
                };
                let max_chars_raw = {
                    let a = field("max_chars");
                    if a.is_null() {
                        field("maxChars")
                    } else {
                        a
                    }
                };
                let work_result: Result<String, String> = (|| {
                    let (mut wclient, _wtid, _wt) =
                        cdp_page_client(port, Some(&working_tid))?;
                    if let Ok(targets_w) = cdp_list_targets(port) {
                        if let Some(wt) = targets_w.iter().find(|t| {
                            t.get("id").and_then(|v| v.as_str()) == Some(working_tid.as_str())
                        }) {
                            if let Some(u) = wt.get("url").and_then(|v| v.as_str()) {
                                working_url = u.to_string();
                            }
                            if let Some(t) = wt.get("title").and_then(|v| v.as_str()) {
                                working_title = t.to_string();
                            }
                        }
                    }
                    // Failure probe over collected page fields.
                    if let Ok(probe_res) = wclient.call(
                        "Runtime.evaluate",
                        serde_json::json!({"expression": WS_PROBE_JS, "returnByValue": true}),
                    ) {
                        if let Some(pv) = probe_res.pointer("/result/value").cloned() {
                            if let Some((reason, message)) = ws_detect_failure(
                                pv.get("url").and_then(|v| v.as_str()).unwrap_or(""),
                                pv.get("title").and_then(|v| v.as_str()).unwrap_or(""),
                                pv.get("bodyText").and_then(|v| v.as_str()).unwrap_or(""),
                                pv.get("headings").and_then(|v| v.as_str()).unwrap_or(""),
                            ) {
                                return Ok(ws_failure_json(
                                    &format!("google_{}", app),
                                    &reason,
                                    &message,
                                    &working_url,
                                    &working_title,
                                ));
                            }
                        }
                    }
                    if app == "sheets" {
                        let deadline = std::time::Instant::now()
                            + std::time::Duration::from_secs(8);
                        let mut ready = false;
                        while std::time::Instant::now() < deadline {
                            let probe_expr = "(() => Array.from(document.querySelectorAll('iframe')).some(f => { try { return !!(f.contentDocument && f.contentDocument.querySelectorAll('tr').length > 1); } catch { return false; } }))()";
                            if vis_eval(&mut wclient, probe_expr)
                                .map(|v| v == Value::Bool(true))
                                .unwrap_or(false)
                            {
                                ready = true;
                                break;
                            }
                            std::thread::sleep(std::time::Duration::from_millis(150));
                        }
                        if !ready {
                            if let Some((reason, message)) =
                                ws_detect_failure(&working_url, &working_title, "", "")
                            {
                                return Ok(ws_failure_json(
                                    "google_sheets",
                                    &reason,
                                    &message,
                                    &working_url,
                                    &working_title,
                                ));
                            }
                        }
                    }
                    if app == "docs" {
                        let support_expr = "(() => Array.from(document.querySelectorAll('a,[role=button]')).some(e => /turn on screen reader support|aktifkan dukungan pembaca layar/i.test(String(e.innerText || e.getAttribute('aria-label') || ''))))()";
                        if vis_eval(&mut wclient, support_expr)
                            .map(|v| v == Value::Bool(true))
                            .unwrap_or(false)
                        {
                            let _ = wclient.call(
                                "Input.dispatchKeyEvent",
                                serde_json::json!({"type": "rawKeyDown", "key": "z", "code": "KeyZ", "modifiers": 3}),
                            );
                            let _ = wclient.call(
                                "Input.dispatchKeyEvent",
                                serde_json::json!({"type": "keyUp", "key": "z", "code": "KeyZ", "modifiers": 3}),
                            );
                            std::thread::sleep(std::time::Duration::from_millis(500));
                        }
                    }
                    let sheets_expr: String;
                    let expr = match app {
                        "docs" => WS_DOCS_JS,
                        "sheets" => {
                            sheets_expr = ws_sheets_js(all_sheets);
                            sheets_expr.as_str()
                        }
                        "slides" => WS_SLIDES_JS,
                        "forms" => WS_FORMS_JS,
                        _ => WS_DRIVE_JS,
                    };
                    let eval_res = wclient.call(
                        "Runtime.evaluate",
                        serde_json::json!({"expression": expr, "returnByValue": true, "awaitPromise": true}),
                    )?;
                    let mut value =
                        eval_res.pointer("/result/value").cloned().unwrap_or(Value::Null);
                    if !value.is_object() {
                        return Err(
                            "Workspace extractor returned no structured value.".to_string()
                        );
                    }
                    if value.get("failed") == Some(&Value::Bool(true))
                        || value.get("status").and_then(|v| v.as_str()) == Some("failed")
                    {
                        return Ok(serde_json::to_string_pretty(&value).unwrap_or_default());
                    }
                    if app == "docs" {
                        if let Some(text) = ws_fetch_docs_export(&mut wclient, &orig_url) {
                            let blocks_empty = value
                                .get("blocks")
                                .and_then(|v| v.as_array())
                                .map(|a| a.is_empty())
                                .unwrap_or(true);
                            if blocks_empty {
                                if let Some(obj) = value.as_object_mut() {
                                    obj.insert("bodyText".to_string(), Value::String(text));
                                    obj.insert(
                                        "source".to_string(),
                                        Value::String("authenticated_export_txt".to_string()),
                                    );
                                    obj.insert(
                                        "verificationScope".to_string(),
                                        Value::String("text_content".to_string()),
                                    );
                                    obj.insert(
                                        "verificationScopes".to_string(),
                                        export_scopes.clone(),
                                    );
                                    obj.insert(
                                        "completeCandidate".to_string(),
                                        Value::Bool(true),
                                    );
                                    obj.insert(
                                        "warnings".to_string(),
                                        Value::Array(vec![Value::String(
                                            export_warning.to_string(),
                                        )]),
                                    );
                                }
                            } else if let Some(scopes) =
                                value.get_mut("verificationScopes").and_then(|v| v.as_object_mut())
                            {
                                scopes.insert(
                                    "text_content".to_string(),
                                    Value::String("verified".to_string()),
                                );
                            }
                        }
                        let blocks_nonempty = value
                            .get("blocks")
                            .and_then(|v| v.as_array())
                            .map(|a| !a.is_empty())
                            .unwrap_or(false);
                        if rich && blocks_nonempty {
                            if let Some(obj) = value.as_object_mut() {
                                obj.insert(
                                    "verificationScope".to_string(),
                                    Value::String("rich_blocks".to_string()),
                                );
                            }
                        }
                    }
                    if let Some(obj) = value.as_object_mut() {
                        obj.insert("originalUrl".to_string(), Value::String(orig_url.clone()));
                        obj.insert("readUrl".to_string(), Value::String(working_url.clone()));
                        obj.insert(
                            "routeSource".to_string(),
                            Value::String(
                                route
                                    .as_ref()
                                    .map(|r| r.1.clone())
                                    .unwrap_or_else(|| "current".to_string()),
                            ),
                        );
                    }
                    let paged = ws_paginate(
                        &value,
                        Some(&cursor_raw),
                        Some(&max_items_raw),
                        Some(&max_chars_raw),
                    );
                    Ok(serde_json::to_string_pretty(&paged).unwrap_or_default())
                })();
                if let Some(temp) = &temp_tid {
                    if let Ok(mut browser) = cdp_browser_client(port) {
                        let _ = browser.call(
                            "Target.closeTarget",
                            serde_json::json!({"targetId": temp}),
                        );
                    }
                }
                match work_result {
                    Ok(s) => Ok(s),
                    Err(e) => {
                        let lower = e.to_lowercase();
                        let reason = if lower.contains("target closed")
                            || lower.contains("session closed")
                            || lower.contains("websocket")
                            || lower.contains("connection")
                        {
                            "target_closed"
                        } else if lower.contains("timeout") {
                            "timeout"
                        } else {
                            "google_error"
                        };
                        Ok(ws_failure_json(
                            &format!("google_{}", app),
                            reason,
                            &e,
                            &working_url,
                            &working_title,
                        ))
                    }
                }
            }
            "extract_links" => {
                let (mut client, _tid, target_title) =
                    cdp_page_client(port, target_id_opt.as_deref())?;
                let pattern = {
                    let mut p = field_str("pattern");
                    if p.is_empty() {
                        p = field_str("query");
                    }
                    if p.is_empty() {
                        p = field_str("filter");
                    }
                    p
                };
                let result = client.call(
                    "Runtime.evaluate",
                    serde_json::json!({"expression": cdp_build_extract_links_js(&pattern), "returnByValue": true}),
                )?;
                let links: Vec<Value> = result
                    .pointer("/result/value")
                    .and_then(|v| v.as_array())
                    .cloned()
                    .unwrap_or_default();
                let title = cdp_truncate(&target_title, 60);
                if links.is_empty() {
                    return Ok(format!(
                        "control_chrome_cdp: found 0 links on '{}'{}.",
                        title,
                        if pattern.is_empty() {
                            String::new()
                        } else {
                            format!(" matching '{}'", pattern)
                        }
                    ));
                }
                let formatted: Vec<String> = links
                    .iter()
                    .map(|l| {
                        format!(
                            "- \"{}\" -> {}",
                            l.get("text").and_then(|v| v.as_str()).unwrap_or("(no text)"),
                            l.get("href").and_then(|v| v.as_str()).unwrap_or("")
                        )
                    })
                    .collect();
                Ok(format!(
                    "control_chrome_cdp: extracted {} link(s) on '{}'{}:\n{}",
                    links.len(),
                    title,
                    if pattern.is_empty() {
                        String::new()
                    } else {
                        format!(" matching '{}'", pattern)
                    },
                    formatted.join("\n")
                ))
            }
            "select_option" => {
                let (mut client, tid, _title) =
                    cdp_page_client(port, target_id_opt.as_deref())?;
                let resolved = match cdp_resolve_action_selector(&field, &tid, port) {
                    Ok(s) => s,
                    Err(e) => return Ok(e),
                };
                let raw_option: Option<Value> = ["option", "value", "optionText", "text", "optionIndex"]
                    .iter()
                    .find_map(|k| {
                        let v = field(k);
                        if v.is_null() {
                            None
                        } else if matches!(&v, Value::String(s) if s.is_empty()) {
                            None
                        } else {
                            Some(v)
                        }
                    });
                let Some(raw_option) = raw_option else {
                    return Ok(
                        "control_chrome_cdp failed: command 'select_option' needs \"option\" or \"value\" (e.g. {\"index\": 5, \"option\": \"Paket Basic\"})."
                            .to_string(),
                    );
                };
                let exact_v = field("exact");
                let exact = !exact_v.is_null() && cdp_loose_bool(&exact_v);
                let wait_ms = {
                    let t1 = field("timeout_ms");
                    let t2 = field("wait_ms");
                    let chosen = if !t1.is_null() && cdp_loose_bool(&t1) {
                        t1
                    } else if !t2.is_null() {
                        t2
                    } else {
                        Value::Null
                    };
                    if chosen.is_null() {
                        3000
                    } else {
                        cdp_parse_timeout(Some(&chosen), 3000)
                    }
                };
                let result = client.call(
                    "Runtime.evaluate",
                    serde_json::json!({"expression": cdp_build_select_option_js(&resolved, &raw_option, exact, wait_ms), "returnByValue": true, "awaitPromise": true}),
                )?;
                let val = result
                    .pointer("/result/value")
                    .cloned()
                    .unwrap_or(Value::Null);
                let parsed: Option<Value> = match &val {
                    Value::String(s) => serde_json::from_str::<Value>(s).ok(),
                    other => Some(other.clone()),
                };
                let Some(parsed) = parsed else {
                    let shown = match &val {
                        Value::String(s) => s.clone(),
                        Value::Null => "undefined".to_string(),
                        other => other.to_string(),
                    };
                    return Ok(format!(
                        "control_chrome_cdp: select_option returned unparseable result: {}",
                        shown
                    ));
                };
                if parsed.get("ok").and_then(|v| v.as_bool()) != Some(true) {
                    let reason = parsed
                        .get("reason")
                        .and_then(|v| v.as_str())
                        .unwrap_or("unknown reason");
                    let mut msg = format!(
                        "control_chrome_cdp: select_option failed — {}.",
                        reason
                    );
                    if let Some(Value::Array(avail)) =
                        parsed.get("availableOptions")
                    {
                        if !avail.is_empty() {
                            let joined: Vec<String> = avail
                                .iter()
                                .map(|o| {
                                    format!(
                                        "\"{}\"",
                                        o.as_str()
                                            .map(|s| s.to_string())
                                            .unwrap_or_else(|| o.to_string())
                                    )
                                })
                                .collect();
                            msg.push_str(&format!(
                                "\nAvailable options: {}",
                                joined.join(", ")
                            ));
                        }
                    }
                    return Ok(msg);
                }
                let selected = match parsed.get("selected") {
                    Some(Value::String(s)) => s.clone(),
                    Some(other) => other.to_string(),
                    None => String::new(),
                };
                let typ = parsed
                    .get("type")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                let count = parsed
                    .get("availableCount")
                    .and_then(|v| v.as_i64())
                    .unwrap_or(0);
                Ok(format!(
                    "control_chrome_cdp: selected option \"{}\" via {} dropdown ({} options available).",
                    selected, typ, count
                ))
            }
            "check_form" => {
                let (mut client, _tid, _title) =
                    cdp_page_client(port, target_id_opt.as_deref())?;
                let form_selector = {
                    let s = field_str("selector");
                    if s.is_empty() {
                        None
                    } else {
                        Some(s)
                    }
                };
                let result = client.call(
                    "Runtime.evaluate",
                    serde_json::json!({"expression": cdp_build_check_form_js(form_selector.as_deref()), "returnByValue": true}),
                )?;
                let val = result
                    .pointer("/result/value")
                    .cloned()
                    .unwrap_or(Value::Null);
                let parsed: Option<Value> = match &val {
                    Value::String(s) => serde_json::from_str::<Value>(s).ok(),
                    other => Some(other.clone()),
                };
                let Some(parsed) = parsed else {
                    let shown = match &val {
                        Value::String(s) => s.clone(),
                        Value::Null => "undefined".to_string(),
                        other => other.to_string(),
                    };
                    return Ok(format!(
                        "control_chrome_cdp: check_form returned unparseable result: {}",
                        shown
                    ));
                };
                if parsed.get("ok").and_then(|v| v.as_bool()) != Some(true) {
                    let reason = parsed
                        .get("reason")
                        .and_then(|v| v.as_str())
                        .unwrap_or("unknown reason");
                    return Ok(format!(
                        "control_chrome_cdp: check_form failed — {}.",
                        reason
                    ));
                }
                let mut lines: Vec<String> = vec![format!(
                    "[Form Readiness Check] Status: {} ({}/{} fields filled)",
                    parsed.get("status").and_then(|v| v.as_str()).unwrap_or(""),
                    parsed.get("filledCount").and_then(|v| v.as_i64()).unwrap_or(0),
                    parsed.get("fieldCount").and_then(|v| v.as_i64()).unwrap_or(0),
                )];
                let missing: Vec<Value> = parsed
                    .get("missingRequired")
                    .and_then(|v| v.as_array())
                    .cloned()
                    .unwrap_or_default();
                if !missing.is_empty() {
                    lines.push(format!(
                        "\nUnfilled / Invalid Required Fields ({}):",
                        missing.len()
                    ));
                    for f in &missing {
                        let identifier = f
                            .get("label")
                            .and_then(|v| v.as_str())
                            .filter(|s| !s.is_empty())
                            .or_else(|| f.get("name").and_then(|v| v.as_str()))
                            .filter(|s| !s.is_empty())
                            .or_else(|| f.get("id").and_then(|v| v.as_str()))
                            .filter(|s| !s.is_empty())
                            .map(|s| s.to_string())
                            .unwrap_or_else(|| {
                                format!(
                                    "<{}>",
                                    f.get("tag").and_then(|v| v.as_str()).unwrap_or("")
                                )
                            });
                        let validation_message = f
                            .get("validationMessage")
                            .and_then(|v| v.as_str())
                            .unwrap_or("");
                        let issue = if !validation_message.is_empty() {
                            format!("INVALID ({})", validation_message)
                        } else {
                            "EMPTY".to_string()
                        };
                        lines.push(format!(
                            "  - <{} type=\"{}\"> \"{}\": {}",
                            f.get("tag").and_then(|v| v.as_str()).unwrap_or(""),
                            f.get("type").and_then(|v| v.as_str()).unwrap_or(""),
                            identifier,
                            issue
                        ));
                    }
                } else {
                    lines.push("\nAll required fields are completed.".to_string());
                }
                let visible_errors: Vec<Value> = parsed
                    .get("visibleErrors")
                    .and_then(|v| v.as_array())
                    .cloned()
                    .unwrap_or_default();
                if !visible_errors.is_empty() {
                    lines.push("\nVisible Page Validation Errors:".to_string());
                    for e in &visible_errors {
                        lines.push(format!(
                            "  - \"{}\"",
                            e.as_str().unwrap_or("")
                        ));
                    }
                }
                let submit_buttons: Vec<Value> = parsed
                    .get("submitButtons")
                    .and_then(|v| v.as_array())
                    .cloned()
                    .unwrap_or_default();
                if !submit_buttons.is_empty() {
                    lines.push("\nSubmit Button Status:".to_string());
                    for b in &submit_buttons {
                        let disabled = b
                            .get("disabled")
                            .and_then(|v| v.as_bool())
                            .unwrap_or(false);
                        lines.push(format!(
                            "  - \"{}\": {}",
                            b.get("text").and_then(|v| v.as_str()).unwrap_or(""),
                            if disabled {
                                "DISABLED"
                            } else {
                                "ENABLED (Ready to click)"
                            }
                        ));
                    }
                }
                if parsed
                    .get("readyToSubmit")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false)
                {
                    lines.push(
                        "\nVerdict: Form is completely filled and ready for submission."
                            .to_string(),
                    );
                } else {
                    lines.push(
                        "\nVerdict: Form is not ready. Complete the missing required fields before clicking submit."
                            .to_string(),
                    );
                }
                Ok(lines.join("\n"))
            }
            "screenshot" => {
                let (mut client, _tid, _title) =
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
            "move_cursor" | "hover_cursor" | "click_cursor" | "show_cursor" | "hide_cursor"
            | "get_cursor" | "scroll_cursor" => {
                let (mut client, tid, _title) =
                    cdp_page_client(port, target_id_opt.as_deref())?;
                let cursor_id = agent_id_opt.as_deref().unwrap_or("legacy");
                let cursor_name = {
                    let n = field_str("cursorName");
                    if n.trim().is_empty() {
                        if cursor_id == "legacy" {
                            "SuperAgent".to_string()
                        } else {
                            cursor_id.to_string()
                        }
                    } else {
                        n
                    }
                };
                Ok(cdp_execute_cursor_command(
                    &mut client,
                    &tid,
                    &command,
                    &field,
                    &cursor_name,
                    cursor_id,
                )?)
            }
            "inspect_media_devices" => {
                let (mut client, tid, _title) =
                    cdp_page_client(port, target_id_opt.as_deref())?;
                let loose_flag = |key: &str| -> bool {
                    let v = field(key);
                    if v.is_null() {
                        false
                    } else {
                        cdp_loose_bool(&v)
                    }
                };
                if loose_flag("resetPermissions") || loose_flag("reset_permissions") {
                    let _ = client.call("Browser.resetPermissions", serde_json::json!({}));
                }
                if loose_flag("grantPermissions") || loose_flag("grant_permissions") {
                    let target_url = cdp_list_targets(port)
                        .ok()
                        .and_then(|targets| {
                            targets
                                .iter()
                                .find(|t| t.get("id").and_then(|v| v.as_str()) == Some(tid.as_str()))
                                .and_then(|t| t.get("url").and_then(|v| v.as_str()))
                                .map(|s| s.to_string())
                        })
                        .unwrap_or_default();
                    let origin = match target_url.split_once("://") {
                        Some((scheme, rest)) => {
                            let host = rest.split(['/', '?', '#']).next().unwrap_or("");
                            if host.is_empty() {
                                String::new()
                            } else {
                                format!("{scheme}://{host}")
                            }
                        }
                        None => String::new(),
                    };
                    if !origin.is_empty() && origin != "about:blank" {
                        let _ = client.call(
                            "Browser.grantPermissions",
                            serde_json::json!({
                                "permissions": ["audioCapture", "videoCapture", "displayCapture", "speakerSelection"],
                                "origin": origin,
                            }),
                        );
                    }
                }
                let res = client.call(
                    "Runtime.evaluate",
                    serde_json::json!({"expression": CDP_MEDIA_INSPECT_JS, "returnByValue": true, "awaitPromise": true}),
                )?;
                let value = res.pointer("/result/value").cloned().unwrap_or(Value::Null);
                if !value.is_object() {
                    return Ok(
                        "control_chrome_cdp: media device inspection returned empty result."
                            .to_string(),
                    );
                }
                Ok(cdp_format_media_inspection(&value))
            }
            "mock_display_media" => {
                let (mut client, _tid, target_title) =
                    cdp_page_client(port, target_id_opt.as_deref())?;
                let label_raw = {
                    let l = field_str("label");
                    if l.is_empty() {
                        "Superagent Screen Capture".to_string()
                    } else {
                        l
                    }
                };
                let label: String = label_raw
                    .chars()
                    .filter(|c| *c != '"' && *c != '\'' && *c != '\\')
                    .collect();
                let num_or = |key: &str, fallback: i64| -> i64 {
                    match field(key).as_f64() {
                        Some(f) if f != 0.0 && f.is_finite() => f.trunc() as i64,
                        _ => fallback,
                    }
                };
                let width = num_or("width", 1280);
                let height = num_or("height", 720);
                let fps = num_or("fps", 30);
                let include_audio = field("includeAudio") != Value::Bool(false);
                let script =
                    cdp_build_mock_display_media_js(&label, width, height, fps, include_audio);
                let _ = client.call(
                    "Page.addScriptToEvaluateOnNewDocument",
                    serde_json::json!({"source": script}),
                );
                let res = client.call(
                    "Runtime.evaluate",
                    serde_json::json!({"expression": script, "returnByValue": true, "awaitPromise": true}),
                )?;
                let val = res.pointer("/result/value").cloned().unwrap_or(Value::Null);
                if val.get("ok").and_then(|v| v.as_bool()) == Some(false) {
                    let err_text = val
                        .get("error")
                        .and_then(|v| v.as_str())
                        .unwrap_or("unknown error");
                    return Ok(format!(
                        "control_chrome_cdp: failed to install mock display media: {err_text}"
                    ));
                }
                Ok(format!(
                    "control_chrome_cdp: mock navigator.mediaDevices.getDisplayMedia active on '{}' ({}x{} @ {}fps{}). getDisplayMedia() will resolve immediately without native picker dialog.",
                    target_title,
                    width,
                    height,
                    fps,
                    if include_audio { ", with audio" } else { "" }
                ))
            }
            "handle_screen_share" => {
                if !cfg!(windows) {
                    return Ok(
                        "handle_screen_share OS dialog interaction is currently implemented for Windows."
                            .to_string(),
                    );
                }
                let action_raw = if command_raw == "dismiss_screen_share" {
                    "dismiss".to_string()
                } else {
                    let a = field_str("action");
                    if a.is_empty() {
                        "accept".to_string()
                    } else {
                        a
                    }
                };
                let tab_index: i64 = {
                    let raw = field("tabIndex");
                    let raw = if raw.is_null() { field("tab_index") } else { raw };
                    match raw.as_f64().filter(|f| f.is_finite() && *f != 0.0) {
                        Some(f) => (f.trunc() as i64).max(1),
                        None => 1,
                    }
                };
                if action_raw == "dismiss" {
                    let script = [
                        "$wshell = New-Object -ComObject wscript.shell",
                        "if ($wshell.AppActivate('Chrome')) {",
                        "  Start-Sleep -Milliseconds 250",
                        "  $wshell.SendKeys('{ESC}')",
                        "  Write-Output 'DISMISSED'",
                        "} else {",
                        "  Write-Output 'CHROME_NOT_FOCUSED'",
                        "}",
                    ]
                    .join("\n");
                    let out = run_ps_encoded(&script, 10000)?;
                    if out == "CHROME_NOT_FOCUSED" {
                        return Ok(
                            "control_chrome_cdp: Chrome window was not found or could not be focused to dismiss screen share dialog."
                                .to_string(),
                        );
                    }
                    return Ok(
                        "control_chrome_cdp: sent ESC to dismiss the native screen share picker dialog."
                            .to_string(),
                    );
                }
                let down_keys = "{DOWN}".repeat(tab_index.max(1) as usize);
                let script = [
                    "$wshell = New-Object -ComObject wscript.shell",
                    "if ($wshell.AppActivate('Chrome')) {",
                    "  Start-Sleep -Milliseconds 300",
                    &format!("  $wshell.SendKeys('{}')", down_keys),
                    "  Start-Sleep -Milliseconds 200",
                    "  $wshell.SendKeys('{ENTER}')",
                    "  Write-Output 'ACCEPTED'",
                    "} else {",
                    "  Write-Output 'CHROME_NOT_FOCUSED'",
                    "}",
                ]
                .join("\n");
                let out = run_ps_encoded(&script, 10000)?;
                if out == "CHROME_NOT_FOCUSED" {
                    return Ok(
                        "control_chrome_cdp: Chrome window was not found or could not be focused to accept screen share dialog."
                            .to_string(),
                    );
                }
                Ok(format!(
                    "control_chrome_cdp: automatically selected tab (item {}) and confirmed native screen share dialog.",
                    tab_index
                ))
            }
            "list_file_inputs" => {
                let (mut client, _tid, _title) =
                    cdp_page_client(port, target_id_opt.as_deref())?;
                let selector = {
                    let s = field_str("selector");
                    if s.is_empty() {
                        "input[type=file]".to_string()
                    } else {
                        s
                    }
                };
                let rows = cdp_list_file_inputs(&mut client, &selector)?;
                let report = serde_json::json!({
                    "command": command,
                    "count": rows.len(),
                    "inputs": rows,
                });
                Ok(report.to_string())
            }
            "verify_upload" => {
                let (mut client, _tid, _title) =
                    cdp_page_client(port, target_id_opt.as_deref())?;
                let selector = {
                    let s = field_str("selector");
                    if s.is_empty() {
                        "input[type=file]".to_string()
                    } else {
                        s
                    }
                };
                let rows = cdp_list_file_inputs(&mut client, &selector)?;
                let idx_raw = field("inputIndex");
                let idx_raw = if idx_raw.is_null() {
                    field("input_index")
                } else {
                    idx_raw
                };
                let idx: i64 = idx_raw
                    .as_f64()
                    .filter(|f| f.is_finite())
                    .map(|f| f.trunc() as i64)
                    .unwrap_or(0);
                let entry = if idx >= 0 {
                    rows.get(idx as usize)
                } else {
                    None
                };
                let Some(entry) = entry else {
                    let report = serde_json::json!({
                        "status": "input_not_found",
                        "serverUploadConfirmed": false,
                    });
                    return Ok(report.to_string());
                };
                let expected: Vec<String> = {
                    let raw = field("expectedNames");
                    let raw = if raw.is_null() { field("fileNames") } else { raw };
                    match &raw {
                        Value::Array(arr) => {
                            if arr.iter().all(|v| v.is_string()) {
                                arr.iter()
                                    .filter_map(|v| v.as_str().map(|s| s.to_string()))
                                    .collect()
                            } else {
                                return Err(
                                    "expectedNames must be an array of file names.".to_string()
                                );
                            }
                        }
                        Value::Null => Vec::new(),
                        _ => {
                            return Err(
                                "expectedNames must be an array of file names.".to_string()
                            )
                        }
                    }
                };
                let selected_names: Vec<String> = entry
                    .get("selected")
                    .and_then(|v| v.as_array())
                    .map(|arr| {
                        arr.iter()
                            .filter_map(|f| f.get("name").and_then(|v| v.as_str()).map(|s| s.to_string()))
                            .collect()
                    })
                    .unwrap_or_default();
                let matches_expected = !expected.is_empty()
                    && expected.len() == selected_names.len()
                    && expected.iter().zip(selected_names.iter()).all(|(e, a)| e == a);
                let success_selector = field_str("successSelector");
                let page_evidence = if !success_selector.is_empty() {
                    let sel_json = serde_json::to_string(&success_selector)
                        .unwrap_or_else(|_| "\"\"".to_string());
                    let expr = format!("Boolean(document.querySelector({sel_json}))");
                    let res = client.call(
                        "Runtime.evaluate",
                        serde_json::json!({"expression": expr, "returnByValue": true}),
                    )?;
                    cdp_result_value(&res)?.as_bool().unwrap_or(false)
                } else {
                    false
                };
                let status = if page_evidence {
                    "page_evidence_observed"
                } else if matches_expected {
                    "selected_in_browser"
                } else {
                    "unverified"
                };
                let report = serde_json::json!({
                    "status": status,
                    "selectedNames": selected_names,
                    "matchesExpected": matches_expected,
                    "pageEvidenceObserved": page_evidence,
                    "serverUploadConfirmed": false,
                    "note": "CDP FileList and page selector do not prove a server accepted or stored the upload.",
                });
                Ok(report.to_string())
            }
            "upload_file" => {
                let (mut client, _tid, _title) =
                    cdp_page_client(port, target_id_opt.as_deref())?;
                let files = cdp_validate_upload_paths(&field, &req.workspace)?;
                let input = cdp_get_file_input(&mut client, &field)?;
                if input.disabled {
                    return Err("File input is disabled.".to_string());
                }
                if !input.multiple && files.len() > 1 {
                    return Err("File input does not support multiple files.".to_string());
                }
                client.call(
                    "DOM.setFileInputFiles",
                    serde_json::json!({"files": files, "nodeId": input.node_id}),
                )?;
                let expected: Vec<String> = files
                    .iter()
                    .map(|f| {
                        Path::new(f)
                            .file_name()
                            .map(|n| n.to_string_lossy().into_owned())
                            .unwrap_or_default()
                    })
                    .collect();
                let confirmed = cdp_confirm_selected(&mut client, &field, &expected)?;
                let mut report = serde_json::Map::new();
                report.insert("command".to_string(), Value::String(command.clone()));
                if let Value::Object(map) = confirmed {
                    for (k, v) in map {
                        report.insert(k, v);
                    }
                }
                Ok(Value::Object(report).to_string())
            }
            "handle_file_chooser" => {
                let (mut client, tid, _title) =
                    cdp_page_client(port, target_id_opt.as_deref())?;
                if field("nativeDialog") == Value::Bool(true) {
                    let files = cdp_validate_upload_paths(&field, &req.workspace)?;
                    let confirm_native = field("confirmNativeDialog") == Value::Bool(true);
                    let window_title = field_str("windowTitle");
                    let dialog_result =
                        cdp_handle_native_file_dialog(&files, confirm_native, &window_title)?;
                    let expected: Vec<String> = files
                        .iter()
                        .map(|f| {
                            Path::new(f)
                                .file_name()
                                .map(|n| n.to_string_lossy().into_owned())
                                .unwrap_or_default()
                        })
                        .collect();
                    return Ok(match cdp_confirm_selected(&mut client, &field, &expected) {
                        Ok(selected) => {
                            let matches = selected
                                .get("matchesExpected")
                                .and_then(|v| v.as_bool())
                                .unwrap_or(false);
                            let mut report = dialog_result;
                            report["status"] = Value::String(
                                if matches {
                                    "selected_in_browser"
                                } else {
                                    "native_dialog_closed_selection_unverified"
                                }
                                .to_string(),
                            );
                            report["browserSelection"] = selected;
                            report.to_string()
                        }
                        Err(_) => {
                            let mut report = dialog_result;
                            report["status"] =
                                Value::String("native_dialog_closed_selection_unverified".to_string());
                            report["note"] = Value::String(
                                "Windows dialog closed, but the website file input was not independently verified."
                                    .to_string(),
                            );
                            report.to_string()
                        }
                    });
                }
                let no_files = ["files", "filePath", "filePaths", "paths"]
                    .iter()
                    .all(|k| field(k).is_null());
                if field("arm") == Value::Bool(true) || no_files {
                    client.call("Page.enable", serde_json::json!({}))?;
                    client.call(
                        "Page.setInterceptFileChooserDialog",
                        serde_json::json!({"enabled": true}),
                    )?;
                    cdp_file_chooser_set_armed(&tid, true);
                    let report = serde_json::json!({
                        "status": "armed",
                        "note": "Trigger the webpage file chooser, then call handle_file_chooser with files. An already-open native Windows Open dialog cannot be controlled through CDP.",
                    });
                    return Ok(report.to_string());
                }
                let files = cdp_validate_upload_paths(&field, &req.workspace)?;
                let mut event = cdp_file_chooser_take(&tid);
                if event.is_none() {
                    for _ in 0..5 {
                        client.poll_events(50, 32);
                        event = cdp_file_chooser_take(&tid);
                        if event.is_some() {
                            break;
                        }
                    }
                }
                if let Some(ev) = event {
                    if let Some(backend_node_id) = ev.backend_node_id {
                        client.call(
                            "DOM.setFileInputFiles",
                            serde_json::json!({
                                "files": files,
                                "backendNodeId": backend_node_id,
                            }),
                        )?;
                        let _ = client.call(
                            "Page.setInterceptFileChooserDialog",
                            serde_json::json!({"enabled": false}),
                        );
                        let mut report = serde_json::json!({
                            "status": "files_set",
                            "files": files,
                            "backendNodeId": backend_node_id,
                        });
                        if let Some(mode) = ev.mode {
                            report["mode"] = Value::String(mode);
                        }
                        if let Some(frame_id) = ev.frame_id {
                            report["frameId"] = Value::String(frame_id);
                        }
                        return Ok(report.to_string());
                    }
                }
                Err(
                    "No intercepted file chooser event. Call handle_file_chooser with arm:true before clicking the upload button; a native Open dialog already on screen needs OS-level automation."
                        .to_string(),
                )
            }
            "get_dialogs" => {
                let (_client, tid, target_title) =
                    cdp_page_client(port, target_id_opt.as_deref())?;
                let dialogs = cdp_recent_dialogs(&tid, 0);
                let should_clear = {
                    let v = field("clear");
                    !v.is_null() && cdp_loose_bool(&v)
                };
                if should_clear {
                    let mut guard = state().lock().unwrap();
                    guard.dialog_store.retain(|(t, _)| t != &tid);
                }
                if dialogs.is_empty() {
                    return Ok(format!(
                        "control_chrome_cdp: 0 native JavaScript dialogs recorded on '{}'.",
                        target_title
                    ));
                }
                let lines: Vec<String> = dialogs
                    .iter()
                    .enumerate()
                    .map(|(idx, d)| format!("{}. {}", idx + 1, cdp_format_dialog_entry(d)))
                    .collect();
                Ok(format!(
                    "control_chrome_cdp: {} native JavaScript dialog(s) captured on '{}':\n{}",
                    dialogs.len(),
                    target_title,
                    lines.join("\n")
                ))
            }
            "handle_dialog" => {
                let (mut client, tid, target_title) =
                    cdp_page_client(port, target_id_opt.as_deref())?;
                let accept = {
                    let v = field("accept");
                    if v.is_null() {
                        true
                    } else {
                        cdp_loose_bool(&v)
                    }
                };
                let prompt_text: Option<String> = ["promptText", "prompt_text", "text"]
                    .iter()
                    .find_map(|k| match field(k) {
                        Value::String(s) => Some(s),
                        Value::Null => None,
                        other => Some(other.to_string()),
                    });
                cdp_set_dialog_policy(&tid, accept, prompt_text.clone());
                let mut params = serde_json::json!({"accept": accept});
                if let Some(pt) = &prompt_text {
                    params["promptText"] = Value::String(pt.clone());
                }
                let _ = client.call("Page.handleJavaScriptDialog", params);
                Ok(format!(
                    "control_chrome_cdp: dialog policy updated for '{}' (autoAccept={}{}).",
                    target_title,
                    accept,
                    match &prompt_text {
                        Some(pt) => format!(", promptText=\"{}\"", pt),
                        None => String::new(),
                    }
                ))
            }
            "start_debug_capture" | "read_debug_capture" | "stop_debug_capture"
            | "clear_debug_capture" => {
                cdp_execute_debug_capture(
                    port,
                    target_id_opt.as_deref(),
                    command.as_str(),
                    &payload,
                )
            }
            "inspect_qualified_frames" => {
                let (mut client, _tid, _title) =
                    cdp_page_client(port, target_id_opt.as_deref())?;
                let frames = cdp_inspect_frame_tree(&mut client)?;
                let frames_json: Vec<Value> = frames.iter().map(|f| f.to_json()).collect();
                Ok(serde_json::json!({
                    "status": "qualified_frame_tree",
                    "frames": frames_json,
                })
                .to_string())
            }
            "frame_read" | "frame_highlight" | "frame_click" => {
                let frame_id = field_str("frameId");
                let selector = field_str("selector");
                if !cdp_valid_frame_id(&frame_id) {
                    return Err("Explicit iframe frameId required.".to_string());
                }
                if command != "frame_read"
                    && (selector.trim().is_empty() || utf16_len(&selector) > 500)
                {
                    return Err(
                        "Explicit bounded CSS selector required for iframe action.".to_string(),
                    );
                }
                let (mut client, tid, _title) =
                    cdp_page_client(port, target_id_opt.as_deref())?;
                if command == "frame_click" || command == "frame_highlight" {
                    let ag = field_str("agentId");
                    let tok = field_str("sessionToken");
                    cdp_coord_assert_frame_allowed(
                        port,
                        &tid,
                        if ag.is_empty() { None } else { Some(ag.as_str()) },
                        if tok.is_empty() { None } else { Some(tok.as_str()) },
                    )?;
                }
                let ctx = cdp_resolve_frame_context(&mut client, &frame_id)?;
                let result = (|| -> Result<String, String> {
                    if command == "frame_read" {
                        let v = cdp_frame_evaluate_value(
                            &mut client,
                            &ctx,
                            "({title:String(document.title||'').slice(0,120),text:String(document.body?.innerText||'').slice(0,10000),frameId:location.origin})",
                        )?;
                        let text = v
                            .get("text")
                            .and_then(|t| t.as_str())
                            .ok_or_else(|| "Iframe content unavailable.".to_string())?;
                        let title: String = v
                            .get("title")
                            .and_then(|t| t.as_str())
                            .unwrap_or("")
                            .chars()
                            .take(120)
                            .collect();
                        let text: String = take_utf16(&text, 10000);
                        return Ok(serde_json::json!({
                            "status": "read",
                            "frameId": frame_id,
                            "title": title,
                            "text": text,
                        })
                        .to_string());
                    }
                    let first =
                        cdp_frame_highlight_rect(&mut client, &ctx, &selector, 1600)?;
                    if command == "frame_highlight" {
                        return Ok(serde_json::json!({
                            "status": "highlighted",
                            "frameId": frame_id,
                            "rect": first,
                        })
                        .to_string());
                    }
                    let second =
                        cdp_frame_highlight_rect(&mut client, &ctx, &selector, 1600)?;
                    let moved = ["x", "y", "width", "height"].iter().any(|k| {
                        let a = first.get(*k).and_then(|v| v.as_f64()).unwrap_or(0.0);
                        let b = second.get(*k).and_then(|v| v.as_f64()).unwrap_or(0.0);
                        (a - b).abs() > 4.0
                    });
                    if moved {
                        return Err("Iframe target moved before click; denied.".to_string());
                    }
                    let value = cdp_frame_evaluate_value(
                        &mut client,
                        &ctx,
                        &cdp_build_frame_click_js(&selector),
                    )?;
                    if value.get("ok").and_then(|v| v.as_bool()) != Some(true) {
                        let code = value
                            .get("code")
                            .and_then(|v| v.as_str())
                            .unwrap_or("unknown");
                        return Err(format!("Iframe click rejected: {}", code));
                    }
                    Ok(serde_json::json!({
                        "status": "frame_dom_click_dispatched_once",
                        "frameId": frame_id,
                        "note": "One DOM click dispatched in the exact qualified iframe context.",
                    })
                    .to_string())
                })();
                cdp_frame_detach(&mut client, &ctx);
                result
            }
            "frame_snapshot" | "frame_type" | "frame_scroll" => {
                let frame_id = field_str("frameId");
                if !cdp_valid_frame_id(&frame_id) {
                    return Err("Explicit child iframe frameId required.".to_string());
                }
                let (mut client, tid, _title) =
                    cdp_page_client(port, target_id_opt.as_deref())?;
                if command == "frame_type" || command == "frame_scroll" {
                    let ag = field_str("agentId");
                    let tok = field_str("sessionToken");
                    cdp_coord_assert_frame_allowed(
                        port,
                        &tid,
                        if ag.is_empty() { None } else { Some(ag.as_str()) },
                        if tok.is_empty() { None } else { Some(tok.as_str()) },
                    )?;
                }
                let ctx = cdp_resolve_frame_context(&mut client, &frame_id)?;
                let result = (|| -> Result<String, String> {
                    if command == "frame_snapshot" {
                        let expression = "(() => Array.from(document.querySelectorAll('button,a,input,textarea,select,[role=button],[role=textbox]')).slice(0,80).map((el,index)=>({index,tag:String(el.tagName||'').toLowerCase(),type:String(el.getAttribute('type')||'').slice(0,24),label:String(el.getAttribute('aria-label')||el.textContent||'').trim().slice(0,100),disabled:!!el.disabled||el.getAttribute('aria-disabled')==='true'})))()";
                        let value = cdp_frame_evaluate_value(&mut client, &ctx, expression)?;
                        let arr = value
                            .as_array()
                            .ok_or_else(|| "Iframe snapshot unavailable.".to_string())?;
                        let elements: Vec<Value> = arr.iter().take(80).cloned().collect();
                        return Ok(serde_json::json!({
                            "status": "frame_snapshot",
                            "frameId": frame_id,
                            "elements": elements,
                        })
                        .to_string());
                    }
                    if command == "frame_scroll" {
                        let num_field = |key: &str| -> f64 {
                            match field(key) {
                                Value::Number(n) => n.as_f64().unwrap_or(f64::NAN),
                                Value::String(s) => {
                                    s.trim().parse::<f64>().unwrap_or(f64::NAN)
                                }
                                _ => f64::NAN,
                            }
                        };
                        let dx_raw = field("deltaX");
                        let dy_raw = field("deltaY");
                        let dx: f64 = if dx_raw.is_null() {
                            0.0
                        } else {
                            num_field("deltaX")
                        };
                        let dy: f64 = if dy_raw.is_null() {
                            0.0
                        } else {
                            num_field("deltaY")
                        };
                        if !dx.is_finite()
                            || !dy.is_finite()
                            || dx.abs() > 10000.0
                            || dy.abs() > 10000.0
                            || (dx == 0.0 && dy == 0.0)
                        {
                            return Err(
                                "Frame scroll requires bounded nonzero delta.".to_string(),
                            );
                        }
                        let dx_js = serde_json::Number::from_f64(dx)
                            .map(|n| n.to_string())
                            .unwrap_or_else(|| "0".to_string());
                        let dy_js = serde_json::Number::from_f64(dy)
                            .map(|n| n.to_string())
                            .unwrap_or_else(|| "0".to_string());
                        let expression = format!(
                            "(() => {{const root=document.scrollingElement||document.documentElement;const before={{x:root.scrollLeft,y:root.scrollTop}};window.scrollBy({},{}) ;return {{before,after:{{x:root.scrollLeft,y:root.scrollTop}}}};}})()",
                            dx_js, dy_js
                        );
                        let value = cdp_frame_evaluate_value(&mut client, &ctx, &expression)?;
                        let after_ok = value
                            .pointer("/after/x")
                            .and_then(|v| v.as_f64())
                            .map(|f| f.is_finite())
                            .unwrap_or(false)
                            && value
                                .pointer("/after/y")
                                .and_then(|v| v.as_f64())
                                .map(|f| f.is_finite())
                                .unwrap_or(false);
                        if !after_ok {
                            return Err("Iframe scroll unavailable.".to_string());
                        }
                        let mut out = Map::new();
                        out.insert(
                            "status".to_string(),
                            Value::String("frame_scrolled".to_string()),
                        );
                        out.insert("frameId".to_string(), Value::String(frame_id.clone()));
                        if let Value::Object(map) = &value {
                            for (k, v) in map {
                                out.insert(k.clone(), v.clone());
                            }
                        }
                        out.insert(
                            "note".to_string(),
                            Value::String(
                                "Frame-local DOM scroll, not a native mouseWheel event."
                                    .to_string(),
                            ),
                        );
                        return Ok(Value::Object(out).to_string());
                    }
                    let selector = field_str("selector");
                    let text = field_str("text");
                    if selector.is_empty()
                        || utf16_len(&selector) > 500
                        || text.is_empty()
                        || utf16_len(&text) > 10000
                        || text.contains('\0')
                    {
                        return Err(
                            "Iframe type requires bounded CSS selector and nonempty text."
                                .to_string(),
                        );
                    }
                    if let Err(e) =
                        cdp_frame_highlight_rect(&mut client, &ctx, &selector, 1000)
                    {
                        return Err(format!("Iframe input unavailable: {}", e));
                    }
                    let expression = format!(
                        r#"(() => {{
      try {{
        const el=document.querySelector({});
        if(!el||!(el instanceof HTMLInputElement||el instanceof HTMLTextAreaElement)||
           el.disabled||el.readOnly||el.type==='file')return {{ok:false,code:'FIELD_UNAVAILABLE'}};
        const before=el.value;
        const setter=Object.getOwnPropertyDescriptor(el instanceof HTMLTextAreaElement
          ? HTMLTextAreaElement.prototype:HTMLInputElement.prototype,'value')?.set;
        if(!setter)return {{ok:false,code:'NATIVE_SETTER_UNAVAILABLE'}};
        setter.call(el,{});
        if(el._valueTracker?.setValue)el._valueTracker.setValue(before);
        el.dispatchEvent(new Event('input',{{bubbles:true}}));
        el.dispatchEvent(new Event('change',{{bubbles:true}}));
        return {{ok:true,length:el.value.length}};
      }} catch{{return {{ok:false,code:'FRAME_TYPE_UNVERIFIED'}};}}
    }})()"#,
                        cdp_json_string_literal(&selector),
                        cdp_json_string_literal(&text)
                    );
                    let value = cdp_frame_evaluate_value(&mut client, &ctx, &expression)?;
                    if value.get("ok").and_then(|v| v.as_bool()) != Some(true) {
                        let code = value
                            .get("code")
                            .and_then(|v| v.as_str())
                            .unwrap_or("unknown");
                        return Err(format!("Frame typing denied: {}", code));
                    }
                    Ok(serde_json::json!({
                        "status": "frame_field_updated",
                        "frameId": frame_id,
                        "length": value.get("length").cloned().unwrap_or(Value::Null),
                        "note": "Typed text is not included in the result or activity stream.",
                    })
                    .to_string())
                })();
                cdp_frame_detach(&mut client, &ctx);
                result
            }
            "read_accessibility_tree" => {
                let (mut client, _tid, _title) =
                    cdp_page_client(port, target_id_opt.as_deref())?;
                client.call("Accessibility.enable", serde_json::json!({}))?;
                let tree = client.call("Accessibility.getFullAXTree", serde_json::json!({}))?;
                let nodes: Vec<Value> = tree
                    .get("nodes")
                    .and_then(|v| v.as_array())
                    .cloned()
                    .unwrap_or_default();
                let node_count = nodes.len();
                let mut names: Vec<String> = Vec::new();
                let mut seen: Vec<String> = Vec::new();
                for node in &nodes {
                    let role = node
                        .pointer("/role/value")
                        .and_then(|v| v.as_str())
                        .unwrap_or("");
                    if !matches!(
                        role,
                        "StaticText" | "InlineTextBox" | "heading" | "paragraph" | "link" | "cell"
                    ) {
                        continue;
                    }
                    let raw_name = node
                        .pointer("/name/value")
                        .and_then(|v| v.as_str())
                        .unwrap_or("");
                    let name: String =
                        raw_name.split_whitespace().collect::<Vec<_>>().join(" ");
                    if name.is_empty() || seen.contains(&name) {
                        continue;
                    }
                    seen.push(name.clone());
                    names.push(name);
                }
                let cursor_raw = field("cursor")
                    .as_f64()
                    .filter(|f| f.is_finite())
                    .unwrap_or(0.0);
                let cursor = (cursor_raw.trunc() as i64).max(0) as usize;
                let requested = field("max_items")
                    .as_f64()
                    .filter(|f| f.is_finite())
                    .or_else(|| field("maxItems").as_f64().filter(|f| f.is_finite()))
                    .unwrap_or(100.0);
                let max_items = (requested.trunc() as i64).clamp(1, 500) as usize;
                let page: Vec<Value> = names
                    .iter()
                    .skip(cursor)
                    .take(max_items)
                    .cloned()
                    .map(Value::String)
                    .collect();
                let next_cursor = if cursor + page.len() < names.len() {
                    Some(cursor + page.len())
                } else {
                    None
                };
                let report = serde_json::json!({
                    "status": if next_cursor.is_none() { "verified" } else { "partial" },
                    "nodeCount": node_count,
                    "namedTextCount": names.len(),
                    "cursor": cursor,
                    "nextCursor": next_cursor,
                    "hasMore": next_cursor.is_some(),
                    "names": page,
                });
                Ok(serde_json::to_string_pretty(&report).unwrap_or_else(|_| report.to_string()))
            }
            "capture_dom_snapshot" => {
                let (mut client, _tid, _title) =
                    cdp_page_client(port, target_id_opt.as_deref())?;
                let snap = client.call(
                    "DOMSnapshot.captureSnapshot",
                    serde_json::json!({
                        "computedStyles": [],
                        "includePaintOrder": false,
                        "includeDOMRects": false,
                        "includeBlendedBackgroundColors": false,
                        "includeTextColorOpacities": false,
                    }),
                )?;
                let docs: Vec<Value> = snap
                    .get("documents")
                    .and_then(|v| v.as_array())
                    .cloned()
                    .unwrap_or_default();
                let strings: Vec<Value> = snap
                    .get("strings")
                    .and_then(|v| v.as_array())
                    .cloned()
                    .unwrap_or_default();
                let node_counts: Vec<usize> = docs
                    .iter()
                    .map(|d| {
                        d.pointer("/nodes/nodeType")
                            .and_then(|v| v.as_array())
                            .map(|a| a.len())
                            .unwrap_or(0)
                    })
                    .collect();
                let layout_counts: Vec<usize> = docs
                    .iter()
                    .map(|d| {
                        d.pointer("/layout/nodeIndex")
                            .and_then(|v| v.as_array())
                            .map(|a| a.len())
                            .unwrap_or(0)
                    })
                    .collect();
                let sample_strings: Vec<Value> = strings
                    .iter()
                    .filter(|s| s.as_str().map(|t| !t.trim().is_empty()).unwrap_or(false))
                    .take(100)
                    .cloned()
                    .collect();
                let report = serde_json::json!({
                    "status": "verified",
                    "documents": docs.len(),
                    "nodeCounts": node_counts,
                    "layoutCounts": layout_counts,
                    "stringTableSize": strings.len(),
                    "sampleStrings": sample_strings,
                });
                Ok(serde_json::to_string_pretty(&report).unwrap_or_else(|_| report.to_string()))
            }
            "inspect_frames" => {
                let (mut client, _tid, _title) =
                    cdp_page_client(port, target_id_opt.as_deref())?;
                let res = client.call(
                    "Runtime.evaluate",
                    serde_json::json!({"expression": CDP_INSPECT_FRAMES_JS, "returnByValue": true, "awaitPromise": true}),
                )?;
                let frames = res
                    .pointer("/result/value")
                    .cloned()
                    .unwrap_or_else(|| Value::Array(Vec::new()));
                let report = serde_json::json!({"frames": frames});
                Ok(serde_json::to_string_pretty(&report).unwrap_or_else(|_| report.to_string()))
            }
            "verify_action" => {
                let (mut client, tid, target_title) =
                    cdp_page_client(port, target_id_opt.as_deref())?;
                let resolved = match cdp_resolve_action_selector(&field, &tid, port) {
                    Ok(s) => s,
                    Err(e) => return Ok(e),
                };
                let wait_ms = {
                    let v = field("timeout_ms");
                    if v.is_null() {
                        10000
                    } else {
                        cdp_parse_timeout(Some(&v), 10000)
                    }
                };
                if wait_ms > 0 {
                    let w = cdp_wait_for_in_page(&mut client, Some(&resolved), None, wait_ms);
                    if !w.ok {
                        return Ok(format!(
                            "control_chrome_cdp: verify_action timed out after {}ms waiting for '{}' to appear and become visible. Run 'snapshot' to refresh the element list, or 'wait_for' with a longer timeout.",
                            wait_ms, resolved
                        ));
                    }
                }
                let before = cdp_capture_dom_state(&mut client, &tid, &target_title);
                let action_ts = now_ms_i64() - 2;
                let click_res = client.call(
                    "Runtime.evaluate",
                    serde_json::json!({"expression": cdp_build_click_js(&resolved), "returnByValue": true}),
                )?;
                let raw = match click_res.pointer("/result/value") {
                    Some(Value::String(s)) => s.clone(),
                    Some(other) => other.to_string(),
                    None => String::new(),
                };
                let parsed = cdp_parse_action_result(&raw);
                if !parsed.ok {
                    let reason = if parsed.reason.is_empty() {
                        "unknown reason".to_string()
                    } else {
                        parsed.reason.clone()
                    };
                    return Ok(format!(
                        "control_chrome_cdp: verify_action click failed - {}.",
                        reason
                    ));
                }
                let debounce_ms = {
                    let v = field("debounce_ms");
                    if v.is_null() {
                        250
                    } else {
                        cdp_parse_timeout(Some(&v), 250)
                    }
                };
                if debounce_ms > 0 {
                    std::thread::sleep(std::time::Duration::from_millis(debounce_ms as u64));
                }
                let after = cdp_capture_dom_state(&mut client, &tid, &target_title);
                let summary = cdp_diff_dom_transition(&tid, action_ts, &before, &after);
                // Refresh snapshot store (TS: only when fresh non-empty).
                if let Ok(s_res) = client.call(
                    "Runtime.evaluate",
                    serde_json::json!({"expression": CDP_SNAPSHOT_JS, "returnByValue": true}),
                ) {
                    let fresh: Vec<Value> = match s_res.pointer("/result/value") {
                        Some(Value::Array(items)) => items.clone(),
                        Some(v) => v
                            .get("elements")
                            .and_then(|e| e.as_array())
                            .cloned()
                            .unwrap_or_default(),
                        None => Vec::new(),
                    };
                    if !fresh.is_empty() {
                        cdp_snapshot_store_set_scoped(port, &tid, agent_id_opt.as_deref(), fresh);
                    }
                }
                let available = cdp_snapshot_get_scoped(port, &tid, agent_id_opt.as_deref())
                    .map(|v| v.len())
                    .unwrap_or(0);
                let text_str = if parsed.text.is_empty() {
                    String::new()
                } else {
                    format!(" \"{}\"", parsed.text)
                };
                Ok(format!(
                    "control_chrome_cdp: verified action on <{}>{} with selector '{}'.\n\n{}\n\nInteractive elements updated ({} available).",
                    parsed.tag, text_str, resolved, summary, available
                ))
            }
            "highlight_target" => {
                let (mut client, _tid, _title) =
                    cdp_page_client(port, target_id_opt.as_deref())?;
                let selector = field_str("selector");
                if selector.trim().is_empty() || utf16_len(&selector) > 1000 {
                    return Ok(
                        "control_chrome_cdp failed: highlight_target requires a CSS selector (1-1000 characters)."
                            .to_string(),
                    );
                }
                let ttl_raw = field("ttlMs");
                let ttl_num: f64 = match &ttl_raw {
                    Value::Number(n) => n.as_f64().unwrap_or(f64::NAN),
                    Value::String(s) => s.trim().parse::<f64>().unwrap_or(f64::NAN),
                    _ => f64::NAN,
                };
                let ttl_ms = if ttl_num.is_finite() && ttl_num != 0.0 {
                    ttl_num.trunc() as i64
                } else {
                    1500
                };
                let res = client.call(
                    "Runtime.evaluate",
                    serde_json::json!({"expression": cdp_build_highlight_js(&selector, ttl_ms), "returnByValue": true}),
                )?;
                let value = res.pointer("/result/value").cloned().unwrap_or(Value::Null);
                if value.get("ok").and_then(|v| v.as_bool()) != Some(true) {
                    let code = value
                        .get("code")
                        .and_then(|v| v.as_str())
                        .unwrap_or("HIGHLIGHT_UNAVAILABLE");
                    return Ok(format!("control_chrome_cdp failed: {code}"));
                }
                let tag_json = value
                    .get("tag")
                    .cloned()
                    .unwrap_or(Value::Null)
                    .to_string();
                let rect_json = cdp_highlight_rect_json(
                    &value.get("rect").cloned().unwrap_or(Value::Null),
                );
                Ok(format!(
                    "{{\"status\":\"highlighted\",\"tag\":{tag_json},\"rect\":{rect_json}}}"
                ))
            }
            "clear_highlight" => {
                let (mut client, _tid, _title) =
                    cdp_page_client(port, target_id_opt.as_deref())?;
                let _ = client.call(
                    "Runtime.evaluate",
                    serde_json::json!({"expression": cdp_clear_highlight_js(), "returnByValue": true}),
                );
                Ok("control_chrome_cdp: target highlight cleared.".to_string())
            }
            "page_audit"
            | "accessibility_audit"
            | "seo_audit"
            | "responsive_audit"
            | "performance_metrics" => {
                let (mut client, tid, _title) =
                    cdp_page_client(port, target_id_opt.as_deref())?;
                let expression = match command.as_str() {
                    "accessibility_audit" => CDP_AUDIT_ACCESSIBILITY,
                    "seo_audit" => CDP_AUDIT_SEO,
                    "responsive_audit" => CDP_AUDIT_RESPONSIVE,
                    "performance_metrics" => CDP_AUDIT_PERFORMANCE,
                    _ => CDP_AUDIT_PAGE,
                };
                let res = client.call(
                    "Runtime.evaluate",
                    serde_json::json!({"expression": expression, "returnByValue": true, "awaitPromise": true}),
                )?;
                if let Some(exc) = res.get("exceptionDetails") {
                    let error_text = exc
                        .pointer("/exception/description")
                        .and_then(|v| v.as_str())
                        .or_else(|| exc.get("text").and_then(|v| v.as_str()))
                        .unwrap_or("Audit evaluation failed");
                    return Ok(format!(
                        "control_chrome_cdp: {} failed: {}",
                        command,
                        take_utf16(error_text, 1000)
                    ));
                }
                let result = res.pointer("/result/value").cloned().unwrap_or(Value::Null);
                if !result.is_object() {
                    return Ok(format!(
                        "control_chrome_cdp: {} returned no structured result.",
                        command
                    ));
                }
                let requested = field("max_chars")
                    .as_f64()
                    .filter(|f| f.is_finite())
                    .or_else(|| field("maxChars").as_f64().filter(|f| f.is_finite()))
                    .unwrap_or(12000.0);
                let max_chars = (requested.trunc() as i64).clamp(500, 30000) as usize;
                let formatted =
                    serde_json::to_string_pretty(&result).unwrap_or_else(|_| result.to_string());
                let target_url = cdp_list_targets(port)
                    .ok()
                    .and_then(|targets| {
                        targets
                            .iter()
                            .find(|t| t.get("id").and_then(|v| v.as_str()) == Some(tid.as_str()))
                            .and_then(|t| t.get("url").and_then(|v| v.as_str()))
                            .map(|s| s.to_string())
                    })
                    .filter(|s| !s.is_empty())
                    .unwrap_or_else(|| "current page".to_string());
                let body = if utf16_len(&formatted) > max_chars {
                    format!(
                        "{}\n… [truncated at {} characters]",
                        take_utf16(&formatted, max_chars),
                        max_chars
                    )
                } else {
                    formatted
                };
                Ok(format!(
                    "control_chrome_cdp: {} report for {}\n{}",
                    command, target_url, body
                ))
            }
            "pdf" => {
                let (mut client, _tid, _title) =
                    cdp_page_client(port, target_id_opt.as_deref())?;
                let res = client.call("Page.printToPDF", serde_json::json!({}))?;
                let data = res
                    .get("data")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                if data.is_empty() {
                    return Ok(
                        "control_chrome_cdp: printToPDF returned no data.".to_string()
                    );
                }
                let out_path = {
                    let p1 = field_str("outputPath");
                    if p1.is_empty() {
                        field_str("output_path")
                    } else {
                        p1
                    }
                };
                let (saved_path, byte_size) = cdp_save_pdf_artifact(
                    &req.workspace,
                    &data,
                    if out_path.is_empty() {
                        None
                    } else {
                        Some(out_path.as_str())
                    },
                )?;
                let include_b64 = field("includeBase64") == Value::Bool(true)
                    || field("include_base64") == Value::Bool(true);
                let suffix = if include_b64 {
                    format!(
                        "Base64 (limited to 1,000,000 chars):\n{}",
                        take_utf16(&data, 1_000_000)
                    )
                } else {
                    "Binary payload omitted by default.".to_string()
                };
                Ok(format!(
                    "control_chrome_cdp: PDF saved to {saved_path} ({byte_size} bytes). {suffix}"
                ))
            }
            "emulate_device" => {
                let (mut client, _tid, _title) =
                    cdp_page_client(port, target_id_opt.as_deref())?;
                Ok(cdp_execute_emulation(&mut client, &field)?)
            }
            "drag_and_drop" => {
                let (mut client, tid, _title) =
                    cdp_page_client(port, target_id_opt.as_deref())?;
                let (src_pt, src_desc, src_sel) =
                    match cdp_resolve_drag_location(&field, &mut client, &tid, port, "source", None) {
                        Ok(v) => v,
                        Err(e) => return Ok(e),
                    };
                let (tgt_pt, tgt_desc, tgt_sel) = match cdp_resolve_drag_location(
                    &field,
                    &mut client,
                    &tid,
                    port,
                    "target",
                    Some(src_pt),
                ) {
                    Ok(v) => v,
                    Err(e) => return Ok(e),
                };
                let mode_raw = field_str("mode");
                let mode = if mode_raw == "html5" || mode_raw == "both" {
                    mode_raw.as_str()
                } else {
                    "mouse"
                };
                let num_opt = |keys: &[&str]| -> Option<i64> {
                    keys.iter()
                        .find_map(|k| field(k).as_f64().filter(|f| f.is_finite()))
                        .map(|f| f.trunc() as i64)
                };
                let steps_opt = num_opt(&["steps"]);
                let step_delay = num_opt(&["step_delay_ms", "stepDelayMs"]).unwrap_or(8);
                let hold_ms = num_opt(&["hold_duration_ms", "holdDurationMs"]).unwrap_or(60);
                let drop_dwell = num_opt(&["drop_dwell_ms", "dropDwellMs"]).unwrap_or(60);
                let visual = field("visualCursor") != Value::Bool(false)
                    && field("visual") != Value::Bool(false);
                let cursor_id = agent_id_opt.as_deref().unwrap_or("legacy");
                let drag_name = {
                    let n = field_str("cursorName");
                    if n.trim().is_empty() {
                        if cursor_id == "legacy" {
                            "SuperAgent".to_string()
                        } else {
                            cursor_id.to_string()
                        }
                    } else {
                        n
                    }
                };
                let total_steps = cdp_dispatch_drag(
                    &mut client,
                    &tid,
                    src_pt,
                    tgt_pt,
                    mode,
                    steps_opt,
                    step_delay,
                    hold_ms,
                    drop_dwell,
                    src_sel.as_deref(),
                    tgt_sel.as_deref(),
                    visual,
                    &drag_name,
                    cursor_id,
                )?;
                Ok(format!(
                    "control_chrome_cdp: dragged successfully from {src_desc} to {tgt_desc} in {total_steps} trajectory steps [mode: {mode}]."
                ))
            }
            "get_cookies" => {
                let (mut client, _tid, _title) =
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
        Ok(mut text) => {
            if command != "screenshot" && cdp_screenshot_attachment_requested(&field) {
                if let Some(suffix) =
                    cdp_try_attach_screenshot(req, port, target_id_opt.as_deref(), &field)
                {
                    text.push_str("\n\n");
                    text.push_str(&suffix);
                }
            }
            // Best-effort action journal (TS appends only on success categories).
            if let Some(agent) = agent_id_opt.as_deref() {
                let action = match command.as_str() {
                    "move_mouse" | "hover_cursor" => Some("move_cursor"),
                    "click_cursor" => Some("click"),
                    "drag" => Some("drag_and_drop"),
                    "click" | "type" | "drag_and_drop" | "navigate" | "scroll_cursor"
                    | "move_cursor" => Some(command.as_str()),
                    _ => None,
                };
                if let Some(action) = action {
                    if !text.starts_with("control_chrome_cdp failed") {
                        if let Ok(picked) =
                            cdp_pick_page_target(port, target_id_opt.as_deref())
                        {
                            let tid = picked
                                .get("id")
                                .and_then(|v| v.as_str())
                                .unwrap_or("")
                                .to_string();
                            let url = picked
                                .get("url")
                                .and_then(|v| v.as_str())
                                .unwrap_or("")
                                .to_string();
                            if let Ok((target_key, actor_id, generation)) =
                                cdp_recorder_scope(port, &tid, Some(agent))
                            {
                                if cdp_rec_has_active(&target_key, &actor_id) {
                                    let position = if action == "move_cursor" {
                                        Some(cdp_cursor_get_for(&tid, agent))
                                    } else {
                                        None
                                    };
                                    let binding = if action == "click" {
                                        let sel = field_str("selector");
                                        if !sel.is_empty() && utf16_len(&sel) <= 500 {
                                            Some((sel, url.clone()))
                                        } else {
                                            None
                                        }
                                    } else {
                                        None
                                    };
                                    cdp_rec_append(
                                        &target_key,
                                        &actor_id,
                                        &generation,
                                        action,
                                        position,
                                        binding,
                                    );
                                }
                            }
                        }
                    }
                }
            }
            if let Some(agent) = agent_id_opt.as_deref() {
                if let Ok(picked) = cdp_pick_page_target(port, target_id_opt.as_deref()) {
                    let tid2 = picked
                        .get("id")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string();
                    if let Ok((tk, actor_id2, gen2)) =
                        cdp_recorder_scope(port, &tid2, Some(agent))
                    {
                        cdp_archive_record_command(
                            &tk,
                            &actor_id2,
                            &gen2,
                            command.as_str(),
                            &text,
                        );
                    }
                }
            }
            (text, false)
        }
        Err(e) => {
            let failed_text = format!("control_chrome_cdp failed: {}", e);
            if let Some(agent) = agent_id_opt.as_deref() {
                if let Ok(picked) = cdp_pick_page_target(port, target_id_opt.as_deref()) {
                    let tid2 = picked
                        .get("id")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string();
                    if let Ok((tk, actor_id2, gen2)) =
                        cdp_recorder_scope(port, &tid2, Some(agent))
                    {
                        cdp_archive_record_command(
                            &tk,
                            &actor_id2,
                            &gen2,
                            command.as_str(),
                            &failed_text,
                        );
                    }
                }
            }
            (failed_text, true)
        }
    }
}

// ---- Browser remainder (profiles/vision/stubs/stop) ----

fn chrome_user_data_path() -> String {
    let home = home_dir().to_string_lossy().replace('\\', "/");
    if cfg!(windows) {
        let local = std::env::var("LOCALAPPDATA")
            .map(|v| v.replace('\\', "/"))
            .unwrap_or_else(|_| format!("{home}/AppData/Local"));
        format!("{local}/Google/Chrome/User Data")
    } else if cfg!(target_os = "macos") {
        format!("{home}/Library/Application Support/Google/Chrome")
    } else {
        format!("{home}/.config/google-chrome")
    }
}

#[derive(Clone)]
#[allow(dead_code)]
struct ChromeProfileInfo {
    directory_name: String,
    name: String,
    email: Option<String>,
    is_g_suite: bool,
    avatar_icon: Option<String>,
}

fn detect_chrome_profiles(
    custom_user_data_path: Option<&str>,
    allow_directory_fallback: bool,
) -> Vec<ChromeProfileInfo> {
    const PROFILES_CACHE_TTL_MS: i64 = 30_000;
    let user_data_path = custom_user_data_path
        .map(|s| s.to_string())
        .unwrap_or_else(chrome_user_data_path);
    let cache_key = (user_data_path.clone(), allow_directory_fallback);
    let now = now_ms_i64();
    static CACHE: std::sync::OnceLock<
        std::sync::Mutex<std::collections::HashMap<(String, bool), (i64, Vec<ChromeProfileInfo>)>>,
    > = std::sync::OnceLock::new();
    let cache = CACHE.get_or_init(|| std::sync::Mutex::new(std::collections::HashMap::new()));
    if let Ok(g) = cache.lock() {
        if let Some((ts, cached)) = g.get(&cache_key) {
            if now - *ts < PROFILES_CACHE_TTL_MS {
                return cached.clone();
            }
        }
    }
    let mut profiles: Vec<ChromeProfileInfo> = Vec::new();
    let local_state_path = format!("{user_data_path}/Local State");
    let read_result: Result<Value, String> = (|| {
        let text = std::fs::read_to_string(&local_state_path)
            .map_err(|e| e.to_string())?;
        serde_json::from_str::<Value>(&text).map_err(|e| e.to_string())
    })();
    match read_result {
        Ok(local_state) => {
            if let Some(info_cache) = local_state
                .pointer("/profile/info_cache")
                .and_then(|v| v.as_object())
            {
                for (dir_name, profile_data) in info_cache {
                    let name = profile_data
                        .get("name")
                        .and_then(|v| v.as_str())
                        .filter(|s| !s.is_empty())
                        .unwrap_or(dir_name.as_str())
                        .to_string();
                    let email = profile_data
                        .get("user_name")
                        .and_then(|v| v.as_str())
                        .filter(|s| !s.is_empty())
                        .or_else(|| {
                            profile_data
                                .get("user_email")
                                .and_then(|v| v.as_str())
                                .filter(|s| !s.is_empty())
                        })
                        .map(|s| s.to_string());
                    let is_g_suite = profile_data
                        .get("is_using_default_name")
                        .and_then(|v| v.as_bool())
                        .map(|b| !b)
                        .unwrap_or(false)
                        && profile_data
                            .get("hosted_domain")
                            .and_then(|v| v.as_str())
                            .map(|s| !s.is_empty())
                            .unwrap_or(false);
                    profiles.push(ChromeProfileInfo {
                        directory_name: dir_name.clone(),
                        name,
                        email,
                        is_g_suite,
                        avatar_icon: profile_data
                            .get("avatar_icon")
                            .and_then(|v| v.as_str())
                            .map(|s| s.to_string()),
                    });
                }
            }
        }
        Err(_) => {
            if allow_directory_fallback {
                if let Ok(rd) = std::fs::read_dir(&user_data_path) {
                    let mut entries: Vec<_> = rd.filter_map(|e| e.ok()).collect();
                    entries.sort_by_key(|e| e.file_name());
                    for entry in entries {
                        let is_dir = entry.file_type().map(|t| t.is_dir()).unwrap_or(false);
                        let entry_name = entry.file_name().to_string_lossy().to_string();
                        if is_dir
                            && (entry_name == "Default"
                                || entry_name.starts_with("Profile "))
                        {
                            profiles.push(ChromeProfileInfo {
                                directory_name: entry_name.clone(),
                                name: entry_name,
                                email: None,
                                is_g_suite: false,
                                avatar_icon: None,
                            });
                        }
                    }
                }
            }
        }
    }
    if let Ok(mut g) = cache.lock() {
        g.insert(cache_key, (now, profiles.clone()));
    }
    profiles
}

fn extract_chrome_profile_dir(command_line: &str) -> Option<String> {
    let marker = "--profile-directory=";
    let start = command_line.find(marker)? + marker.len();
    let rest = &command_line[start..];
    if let Some(stripped) = rest.strip_prefix('"') {
        let end = stripped.find('"')?;
        Some(stripped[..end].to_string())
    } else {
        let end = rest.find(char::is_whitespace).unwrap_or(rest.len());
        let value = &rest[..end];
        if value.is_empty() {
            None
        } else {
            Some(value.to_string())
        }
    }
}

fn is_chrome_browser_main(command_line: &str) -> bool {
    command_line.contains("--profile-directory=") && !command_line.contains("--type=")
}

#[derive(Clone)]
struct ChromeWindowInfo {
    hwnd: i64,
    title: String,
    tabs: Vec<String>,
    tabs_available: bool,
}

#[derive(Clone)]
struct ChromeBrowserInfo {
    pid: i64,
    profile_dir: String,
    profile_name: String,
    start_time: String,
    windows: Vec<ChromeWindowInfo>,
}

fn parse_windows_scan_result(raw: &Value) -> Vec<ChromeBrowserInfo> {
    let items: Vec<Value> = match raw {
        Value::Array(arr) => arr.clone(),
        other => vec![other.clone()],
    };
    let mut out: Vec<ChromeBrowserInfo> = Vec::new();
    for item in &items {
        if !item.is_object() {
            continue;
        }
        let cmd = item
            .get("commandLine")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        if !is_chrome_browser_main(cmd) {
            continue;
        }
        let Some(dir) = extract_chrome_profile_dir(cmd) else {
            continue;
        };
        let mut windows: Vec<ChromeWindowInfo> = Vec::new();
        if let Some(raw_windows) = item.get("windows").and_then(|v| v.as_array()) {
            for w in raw_windows {
                if !w.is_object() {
                    continue;
                }
                let tabs: Vec<String> = w
                    .get("tabs")
                    .and_then(|v| v.as_array())
                    .map(|arr| {
                        arr.iter()
                            .map(|t| t.as_str().unwrap_or("").to_string())
                            .collect()
                    })
                    .unwrap_or_default();
                windows.push(ChromeWindowInfo {
                    hwnd: w.get("hwnd").and_then(|v| v.as_i64()).unwrap_or(0),
                    title: w.get("title").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                    tabs,
                    tabs_available: w
                        .get("tabsAvailable")
                        .and_then(|v| v.as_bool())
                        .unwrap_or(false),
                });
            }
        }
        out.push(ChromeBrowserInfo {
            pid: item.get("pid").and_then(|v| v.as_i64()).unwrap_or(0),
            profile_dir: dir.clone(),
            profile_name: dir,
            start_time: item
                .get("startTime")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string(),
            windows,
        });
    }
    out
}

const CHROME_SCAN_PS: &str = r##"Add-Type @"
using System;
using System.Runtime.InteropServices;
using System.Text;
public class W32 {
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc cb, IntPtr l);
  [DllImport("user32.dll")] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint p);
  public delegate bool EnumWindowsProc(IntPtr h, IntPtr l);
}
"@
$winMap = @{}
$cb = {
  param($h,$l)
  if ([W32]::IsWindowVisible($h)) {
    $sb = New-Object Text.StringBuilder 512
    [W32]::GetWindowText($h,$sb,512) | Out-Null
    $t = $sb.ToString()
    if ($t -ne "") {
      $procId = 0
      [W32]::GetWindowThreadProcessId($h,[ref]$procId) | Out-Null
      $k = "$procId"
      if (-not $winMap.ContainsKey($k)) { $winMap[$k] = @() }
      $winMap[$k] += @{ hwnd = [int64]$h; title = $t }
    }
  }
  return $true
}
[W32]::EnumWindows($cb, [IntPtr]::Zero) | Out-Null
$result = @()
$procs = Get-CimInstance Win32_Process -Filter "Name='chrome.exe'"
foreach ($p in $procs) {
  $cl = "$($p.CommandLine)"
  if ($cl -like '*--profile-directory=*' -and $cl -notlike '*--type=*') {
    $wins = @()
    foreach ($w in $winMap["$([int]$p.ProcessId)"]) {
      $wins += @{ hwnd = $w.hwnd; title = $w.title; tabs = @(); tabsAvailable = $false }
    }
    $result += @{ pid = [int]$p.ProcessId; commandLine = $cl; startTime = $p.CreationDate.ToString('yyyy-MM-dd HH:mm:ss'); windows = @($wins) }
  }
}
$result | ConvertTo-Json -Depth 5 -Compress"##;

fn chrome_scan_browsers() -> Result<Vec<ChromeBrowserInfo>, String> {
    #[cfg(windows)]
    {
        let stdout = run_ps_encoded(CHROME_SCAN_PS, 30000)?;
        let raw = stdout.trim();
        if raw.is_empty() {
            return Ok(Vec::new());
        }
        let parsed: Value = match serde_json::from_str(raw) {
            Ok(v) => v,
            Err(_) => return Ok(Vec::new()),
        };
        Ok(parse_windows_scan_result(&parsed))
    }
    #[cfg(not(windows))]
    {
        let out = run_hidden_full(
            "ps",
            &["-ax".to_string(), "-o".to_string(), "pid,lstart,command".to_string()],
            30000,
        )
        .ok_or_else(|| "ps scan failed".to_string())?;
        let stdout = out.1;
        let mut browsers: Vec<ChromeBrowserInfo> = Vec::new();
        for line in stdout.lines() {
            let trimmed = line.trim();
            let mut parts = trimmed.splitn(7, char::is_whitespace);
            let pid_str: String = parts.next().unwrap_or("").to_string();
            let Ok(pid) = pid_str.parse::<i64>() else {
                continue;
            };
            let day = parts.next().unwrap_or("");
            let mon = parts.next().unwrap_or("");
            let date = parts.next().unwrap_or("");
            let time = parts.next().unwrap_or("");
            let year = parts.next().unwrap_or("");
            let cmd = parts.next().unwrap_or("");
            if day.is_empty() || mon.is_empty() || date.is_empty() || time.is_empty() || year.is_empty() {
                continue;
            }
            let exe = cmd
                .trim()
                .split_whitespace()
                .next()
                .unwrap_or("")
                .to_lowercase();
            if !exe.contains("chrome") {
                continue;
            }
            if !is_chrome_browser_main(cmd) {
                continue;
            }
            let Some(dir) = extract_chrome_profile_dir(cmd) else {
                continue;
            };
            browsers.push(ChromeBrowserInfo {
                pid,
                profile_dir: dir.clone(),
                profile_name: dir,
                start_time: format!("{day} {mon} {date} {time} {year}"),
                windows: Vec::new(),
            });
        }
        Ok(browsers)
    }
}

fn chrome_safe_scan(what: &str) -> Result<Vec<ChromeBrowserInfo>, String> {
    chrome_scan_browsers()
        .map_err(|e| format!("Failed to scan Chrome {}: {}", what, e))
}

fn chrome_apply_display_names(browsers: &mut [ChromeBrowserInfo]) {
    for p in detect_chrome_profiles(None, true) {
        for b in browsers.iter_mut() {
            if b.profile_dir == p.directory_name && !p.name.is_empty() {
                b.profile_name = p.name.clone();
            }
        }
    }
}

fn chrome_enrich_tabs(#[allow(unused_variables)] browsers: &mut [ChromeBrowserInfo]) {
    #[cfg(windows)]
    {
        let mut hwnds: Vec<i64> = Vec::new();
        for b in browsers.iter() {
            for w in &b.windows {
                if w.hwnd != 0 {
                    hwnds.push(w.hwnd);
                }
            }
        }
        if hwnds.is_empty() {
            return;
        }
        let hwnd_list: Vec<String> = hwnds.iter().map(|h| h.to_string()).collect();
        let script = format!(
            r##"$hwnds = @({list})
$uiaOk = $false
try {{ Add-Type -AssemblyName UIAutomationClient; $uiaOk = $true }} catch {{}}
$out = @()
foreach ($hwnd in $hwnds) {{
  $tabs = @(); $ok = $false
  if ($uiaOk) {{
    try {{
      $el = [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]([int64]$hwnd))
      if ($null -ne $el) {{
        $cond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::TabItem)
        $found = $el.FindAll([System.Windows.Automation.TreeScope]::Descendants, $cond)
        foreach ($t in $found) {{
          try {{ $n = $t.GetCurrentPropertyValue([System.Windows.Automation.AutomationElement]::NameProperty); if ($n) {{ $tabs += [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes([string]$n)) }} }} catch {{}}
        }}
        if ($tabs.Count -gt 0) {{ $ok = $true }}
      }}
    }} catch {{}}
  }}
  $out += @{{ hwnd = [int64]$hwnd; tabs = @($tabs); tabsAvailable = $ok }}
}}
$out | ConvertTo-Json -Depth 4 -Compress"##,
            list = hwnd_list.join(", ")
        );
        let Ok(stdout) = run_ps_encoded(&script, 20000) else {
            return;
        };
        let raw = stdout.trim();
        if raw.is_empty() {
            return;
        }
        let Ok(parsed) = serde_json::from_str::<Value>(raw) else {
            return;
        };
        let items: Vec<Value> = match parsed {
            Value::Array(arr) => arr,
            other => vec![other],
        };
        use base64::{engine::general_purpose::STANDARD, Engine as _};
        for item in &items {
            let Some(hwnd) = item.get("hwnd").and_then(|v| v.as_i64()) else {
                continue;
            };
            let tabs_available = item
                .get("tabsAvailable")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let tabs: Vec<String> = item
                .get("tabs")
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|t| {
                            let s = t.as_str()?;
                            if s.is_empty() {
                                return None;
                            }
                            match STANDARD.decode(s) {
                                Ok(bytes) => Some(String::from_utf8_lossy(&bytes).into_owned()),
                                Err(_) => Some(s.to_string()),
                            }
                        })
                        .collect()
                })
                .unwrap_or_default();
            for b in browsers.iter_mut() {
                for w in b.windows.iter_mut() {
                    if w.hwnd == hwnd {
                        w.tabs = tabs.clone();
                        w.tabs_available = tabs_available;
                    }
                }
            }
        }
    }
}

fn chrome_format_browser_block(b: &ChromeBrowserInfo) -> String {
    let profile_label = if !b.profile_name.is_empty() && b.profile_name != b.profile_dir {
        format!("{} (\"{}\")", b.profile_dir, b.profile_name)
    } else {
        b.profile_dir.clone()
    };
    let mut lines: Vec<String> = vec![format!(
        "PID {} | Profile: {} | Started: {}",
        b.pid, profile_label, b.start_time
    )];
    if b.windows.is_empty() {
        lines.push("  (no visible windows enumerated)".to_string());
    }
    for w in &b.windows {
        lines.push(format!("  Window: \"{}\"", w.title));
        if w.tabs_available && !w.tabs.is_empty() {
            lines.push(format!(
                "    Tabs ({}): {}",
                w.tabs.len(),
                w.tabs
                    .iter()
                    .map(|t| format!("\"{t}\""))
                    .collect::<Vec<_>>()
                    .join(" | ")
            ));
        } else {
            lines.push("    Tabs: unavailable".to_string());
        }
    }
    lines.join("\n")
}

pub(crate) fn execute_list_running_chrome() -> (String, bool) {
    let mut browsers = match chrome_safe_scan("processes") {
        Ok(b) => b,
        Err(e) => return (e, true),
    };
    if browsers.is_empty() {
        return ("No running Chrome browser processes found.".to_string(), false);
    }
    chrome_apply_display_names(&mut browsers);
    chrome_enrich_tabs(&mut browsers);
    let mut lines: Vec<String> = vec![format!(
        "### Running Chrome browsers ({})",
        browsers.len()
    )];
    for b in &browsers {
        lines.push(chrome_format_browser_block(b));
    }
    lines.push(String::new());
    lines.push("_Tabs_: titles only (no URLs). Tab data is UI-Automation best-effort and marked unavailable when inaccessible. Scans run under strict timeouts and never hang._".to_string());
    (lines.join("\n"), false)
}

pub(crate) fn execute_close_chrome_profile(
    req: &TurnRequest,
    tc: &ToolCallAccum,
    args: &Value,
    description: &str,
) -> (String, bool) {
    let target = args
        .get("profileName")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    if target.is_empty() {
        return ("profileName is required and must not be empty.".to_string(), true);
    }
    let browsers = match chrome_safe_scan("processes") {
        Ok(b) => b,
        Err(e) => return (e, true),
    };
    let victims: Vec<&ChromeBrowserInfo> = browsers
        .iter()
        .filter(|b| b.profile_dir == target)
        .collect();
    if victims.is_empty() {
        return (
            format!(
                "No running Chrome browser found for profile \"{}\". Nothing was closed.",
                target
            ),
            false,
        );
    }
    let mode = yolo_mode();
    let allowed = session_granted(&req.session_id) || mode == "full" || mode == "scoped";
    if !allowed && !ask_permission(req, tc, args, description, false) {
        return ("Permission denied by user".to_string(), true);
    }
    let window_count: usize = victims.iter().map(|b| b.windows.len()).sum();
    let mut killed: Vec<i64> = Vec::new();
    let mut failed: Vec<String> = Vec::new();
    for b in &victims {
        let result = if cfg!(windows) {
            match hidden_command("taskkill")
                .args(["/F", "/PID", &b.pid.to_string()])
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::piped())
                .status()
            {
                Ok(s) if s.success() => Ok(()),
                Ok(_) => Err("taskkill failed".to_string()),
                Err(e) => Err(e.to_string()),
            }
        } else {
            match hidden_command("kill")
                .arg(b.pid.to_string())
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::piped())
                .status()
            {
                Ok(s) if s.success() => Ok(()),
                Ok(_) => Err("kill failed".to_string()),
                Err(e) => Err(e.to_string()),
            }
        };
        match result {
            Ok(()) => killed.push(b.pid),
            Err(e) => failed.push(format!("PID {}: {}", b.pid, e)),
        }
    }
    let mut parts: Vec<String> = vec![format!(
        "Closed Chrome profile \"{}\": {} process(es) terminated{}.",
        target,
        killed.len(),
        if killed.is_empty() {
            String::new()
        } else {
            format!(
                " (PID {})",
                killed
                    .iter()
                    .map(|p| p.to_string())
                    .collect::<Vec<_>>()
                    .join(", ")
            )
        }
    )];
    parts.push(format!(
        "WARNING: Chrome shares one browser process across profiles -- this closed {} visible window(s) across ALL profiles using the terminated process, not just \"{}\".",
        window_count, target
    ));
    if !failed.is_empty() {
        parts.push(format!("Failed: {}", failed.join("; ")));
    }
    (parts.join("\n"), false)
}

pub(crate) fn execute_close_chrome_window(args: &Value) -> (String, bool) {
    let hwnd_raw = args.get("hwnd").cloned().unwrap_or(Value::Null);
    let sub = args
        .get("titleSubstring")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    let hwnd_present = !hwnd_raw.is_null();
    if !hwnd_present && sub.is_empty() {
        return (
            "Provide hwnd (from list_running_chrome) or titleSubstring.".to_string(),
            true,
        );
    }
    let hwnd_valid: Option<i64> = hwnd_raw
        .as_f64()
        .filter(|f| f.is_finite() && f.fract() == 0.0 && *f > 0.0)
        .map(|f| f as i64);
    if hwnd_present && hwnd_valid.is_none() {
        let shown = match &hwnd_raw {
            Value::String(s) => s.clone(),
            other => other.to_string(),
        };
        return (
            format!(
                "Invalid hwnd \"{}\": must be a positive integer from list_running_chrome.",
                shown
            ),
            true,
        );
    }
    if !cfg!(windows) {
        return (
            "close_chrome_window is only supported on Windows.".to_string(),
            true,
        );
    }
    let browsers = match chrome_safe_scan("windows") {
        Ok(b) => b,
        Err(e) => return (e, true),
    };
    let target_hit: (ChromeBrowserInfo, ChromeWindowInfo);
    if let Some(hwnd) = hwnd_valid {
        let mut found: Option<(ChromeBrowserInfo, ChromeWindowInfo)> = None;
        for b in &browsers {
            for w in &b.windows {
                if w.hwnd == hwnd {
                    found = Some((b.clone(), w.clone()));
                    break;
                }
            }
            if found.is_some() {
                break;
            }
        }
        let Some(hit) = found else {
            return (
                format!(
                    "No scanned Chrome window has HWND {}. Nothing was closed. Run list_running_chrome to see current windows.",
                    hwnd
                ),
                false,
            );
        };
        target_hit = hit;
    } else {
        let sub_lower = sub.to_lowercase();
        let mut hits: Vec<(ChromeBrowserInfo, ChromeWindowInfo)> = Vec::new();
        for b in &browsers {
            for w in &b.windows {
                if w.title.to_lowercase().contains(sub_lower.as_str()) {
                    hits.push((b.clone(), w.clone()));
                }
            }
        }
        if hits.is_empty() {
            return (
                format!(
                    "No Chrome window title matches \"{}\". Nothing was closed.",
                    sub
                ),
                false,
            );
        }
        if hits.len() > 1 {
            let list = hits
                .iter()
                .map(|(_, w)| format!("HWND {}: \"{}\"", w.hwnd, w.title))
                .collect::<Vec<_>>()
                .join("; ");
            return (
                format!(
                    "Title \"{}\" matched {} windows -- refusing to guess. Nothing was closed. Be more specific or use hwnd. Matches: {}",
                    sub,
                    hits.len(),
                    list
                ),
                false,
            );
        }
        target_hit = hits.into_iter().next().unwrap();
    }
    let (browser, window_info) = target_hit;
    let ps_script = format!(
        r##"Add-Type @"
using System;
using System.Runtime.InteropServices;
public class W32WmClose {{
  [DllImport("user32.dll")] public static extern IntPtr SendMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);
}}
"@
[W32WmClose]::SendMessage([IntPtr]{}, 0x0010, [IntPtr]::Zero, [IntPtr]::Zero) | Out-Null"##,
        window_info.hwnd
    );
    match run_ps_encoded(&ps_script, 15000) {
        Ok(_) => (
            format!(
                "Sent WM_CLOSE to window \"{}\" (HWND {}, PID {}). The browser process was NOT terminated; other windows are unaffected.",
                window_info.title, window_info.hwnd, browser.pid
            ),
            false,
        ),
        Err(e) => (
            format!(
                "Failed to close window \"{}\" (HWND {}): {}",
                window_info.title, window_info.hwnd, e
            ),
            true,
        ),
    }
}

pub(crate) fn execute_list_chrome_profiles(args: &Value) -> (String, bool) {
    let custom = args
        .get("customUserDataPath")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string());
    let user_data_path = custom.clone().unwrap_or_else(chrome_user_data_path);
    let allow_fallback = args.get("strictLocalState") != Some(&Value::Bool(true));
    let profiles = detect_chrome_profiles(custom.as_deref(), allow_fallback);
    if profiles.is_empty() {
        return (
            format!(
                "No Chrome profiles detected in User Data directory: `{}`. Ensure Google Chrome is installed on this system.",
                user_data_path
            ),
            false,
        );
    }
    let mut lines: Vec<String> = vec![
        format!("### Chrome Profiles Found ({})", profiles.len()),
        format!("**User Data Path**: `{}`\n", user_data_path),
        "| Directory | Profile Name | User / Email | Full Path |".to_string(),
        "| --- | --- | --- | --- |".to_string(),
    ];
    for p in &profiles {
        let email = p
            .email
            .as_ref()
            .map(|e| format!("`{}`", e))
            .unwrap_or_else(|| "—".to_string());
        lines.push(format!(
            "| `{}` | **{}** | {} | `{}/{}` |",
            p.directory_name, p.name, email, user_data_path, p.directory_name
        ));
    }
    lines.push("\n*To launch Chrome with a specific profile on Windows:*".to_string());
    lines.push(format!(
        "```cmd\nstart chrome --profile-directory=\"{}\"\n```",
        profiles[0].directory_name
    ));
    (lines.join("\n"), false)
}

fn chrome_discover_executable() -> Option<String> {
    #[cfg(windows)]
    {
        let mut candidates: Vec<String> = vec![
            "C:/Program Files/Google/Chrome/Application/chrome.exe".to_string(),
            "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe".to_string(),
        ];
        if let Ok(lad) = std::env::var("LOCALAPPDATA") {
            candidates.push(format!(
                "{}/Google/Chrome/Application/chrome.exe",
                lad.replace('\\', "/")
            ));
        }
        for env_key in ["PROGRAMFILES", "PROGRAMFILES(X86)"] {
            if let Ok(v) = std::env::var(env_key) {
                candidates.push(format!(
                    "{}/Google/Chrome/Application/chrome.exe",
                    v.replace('\\', "/")
                ));
            }
        }
        for cand in candidates {
            if Path::new(&cand).exists() {
                return Some(cand);
            }
        }
        Some("chrome.exe".to_string())
    }
    #[cfg(not(windows))]
    {
        for name in ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser"] {
            if hidden_command("which")
                .arg(name)
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .status()
                .map(|s| s.success())
                .unwrap_or(false)
            {
                return Some(name.to_string());
            }
        }
        None
    }
}

pub(crate) fn execute_launch_chrome_profile(
    req: &TurnRequest,
    tc: &ToolCallAccum,
    args: &Value,
    description: &str,
) -> (String, bool) {
    let get_str = |key: &str| -> String {
        match args.get(key) {
            Some(Value::String(s)) => s.clone(),
            _ => String::new(),
        }
    };
    let profile_name_raw = match args.get("profileName") {
        Some(Value::String(s)) => s.clone(),
        _ => "Default".to_string(),
    };
    let safe_profile: String = profile_name_raw
        .chars()
        .filter(|c| *c != '"' && *c != '\'' && *c != '\\')
        .collect();
    let url = get_str("url");
    let mode = {
        let m = get_str("mode");
        if m.is_empty() {
            "auto".to_string()
        } else {
            m
        }
    };
    if mode == "virtual-display" && !cfg!(target_os = "linux") {
        return (
            format!(
                "Failed to launch Chrome: Virtual display mode (Xvfb/minimal WM) is only supported on Linux. On {}, use 'headed' or 'headless' mode.",
                if cfg!(windows) {
                    "win32"
                } else if cfg!(target_os = "macos") {
                    "darwin"
                } else {
                    "linux"
                }
            ),
            true,
        );
    }
    #[cfg(target_os = "linux")]
    if mode == "headed" {
        let has_display = std::env::var("DISPLAY").map(|v| !v.is_empty()).unwrap_or(false)
            || std::env::var("WAYLAND_DISPLAY").map(|v| !v.is_empty()).unwrap_or(false);
        if !has_display {
            return (
                "Failed to launch Chrome: Cannot launch Chrome in 'headed' mode on Linux because neither DISPLAY nor WAYLAND_DISPLAY is set. Use 'headless' mode or provide an active display server."
                    .to_string(),
                true,
            );
        }
    }
    let requested_port: Option<i64> = args
        .get("remoteDebuggingPort")
        .and_then(|v| v.as_f64())
        .filter(|f| f.is_finite())
        .map(|f| f.trunc() as i64);
    let managed_cdp = args.get("managedCdp") == Some(&Value::Bool(true));
    let requested_debug_port: Option<i64> =
        requested_port.or(if managed_cdp { Some(9222) } else { None });
    let mode_is_virtual = mode == "virtual-display";
    if requested_debug_port.is_some() || mode_is_virtual {
        // planManagedChromeLaunch validation (verbatim codes).
        let port = requested_debug_port.unwrap_or(9222);
        let fail = |msg: String| -> (String, bool) {
            (format!("Failed to launch Chrome with profile `{}`: {}", safe_profile, msg), true)
        };
        if !(1024..=65535).contains(&port) {
            return fail(
                "MANAGED_CDP_INVALID_PORT: select a local TCP port between 1024 and 65535."
                    .to_string(),
            );
        }
        if args.get("isolated") == Some(&Value::Bool(false)) {
            return fail(
                "MANAGED_CDP_ISOLATION_REQUIRED: debug Chrome must use an isolated profile; use Delegate-CDP for an existing login."
                    .to_string(),
            );
        }
        let plan_profile = profile_name_raw.clone();
        let is_valid_profile = plan_profile == "Default"
            || {
                let rest = plan_profile.strip_prefix("Profile ");
                match rest {
                    Some(digits) => {
                        !digits.is_empty()
                            && digits.len() <= 3
                            && digits.chars().all(|c| c.is_ascii_digit())
                            && digits.chars().next().map(|c| c != '0').unwrap_or(false)
                    }
                    None => false,
                }
            };
        if !is_valid_profile {
            return fail(
                "MANAGED_CDP_INVALID_PROFILE: use Default or Profile N inside the isolated data directory."
                    .to_string(),
            );
        }
        let plan_url = {
            let u = url.trim();
            if u.is_empty() {
                "about:blank".to_string()
            } else {
                u.to_string()
            }
        };
        if utf16_len(&plan_url) > 2048 {
            return fail("MANAGED_CDP_INVALID_URL: URL exceeds 2048 characters.".to_string());
        }
        if plan_url != "about:blank" {
            let valid_url = {
                let lower = plan_url.to_lowercase();
                let after = lower
                    .strip_prefix("https://")
                    .or_else(|| lower.strip_prefix("http://"));
                match after {
                    Some(rest) => {
                        let hostpart = rest.split(['/', '?', '#']).next().unwrap_or("");
                        !hostpart.is_empty() && !hostpart.contains('@')
                    }
                    None => false,
                }
            };
            if !valid_url {
                let has_creds = plan_url.contains('@');
                return fail(if has_creds {
                    "MANAGED_CDP_INVALID_URL: only HTTP(S) URLs without embedded credentials are permitted."
                        .to_string()
                } else {
                    "MANAGED_CDP_INVALID_URL: use an absolute HTTP(S) URL or about:blank."
                        .to_string()
                });
            }
        }
        let explicit_dir = {
            let d = get_str("userDataDir");
            if d.is_empty() {
                None
            } else {
                Some(d)
            }
        };
        let home_slashed = home_dir().to_string_lossy().replace('\\', "/");
        let dir = explicit_dir.clone().unwrap_or_else(|| {
            if port == 9222 {
                format!("{home_slashed}/.superagent-r/chrome-debug-profile")
            } else {
                format!("{home_slashed}/.superagent-r/chrome-debug-profile-{port}")
            }
        });
        if !Path::new(&dir).is_absolute() || dir.contains('\0') || dir.contains(['\r', '\n']) {
            return fail(
                "MANAGED_CDP_INVALID_PROFILE_DIR: supply an absolute user-data directory."
                    .to_string(),
            );
        }
        {
            let default_chrome_dir = chrome_user_data_path();
            if normalize_cmp_path(&dir) == normalize_cmp_path(&default_chrome_dir) {
                return fail(
                    "MANAGED_CDP_PROFILE_CONFLICT: default personal Chrome profile cannot be used for debugging; choose an isolated directory."
                        .to_string(),
                );
            }
        }
        if mode_is_virtual {
            return fail(
                "Virtual display mode is not available in the slice host.".to_string(),
            );
        }
        let resolved_mode = match mode.as_str() {
            "headless" => "headless",
            "headed" => "headed",
            _ => {
                #[cfg(target_os = "linux")]
                {
                    let has_display =
                        std::env::var("DISPLAY").map(|v| !v.is_empty()).unwrap_or(false)
                            || std::env::var("WAYLAND_DISPLAY")
                                .map(|v| !v.is_empty())
                                .unwrap_or(false);
                    if has_display { "headed" } else { "headless" }
                }
                #[cfg(not(target_os = "linux"))]
                {
                    "headed"
                }
            }
        };
        let _ = (req, tc, description);
        let Some(exe) = chrome_discover_executable() else {
            return fail("No Chrome/Chromium executable could be discovered.".to_string());
        };
        let _ = std::fs::create_dir_all(&dir);
        let mut cmd_args: Vec<String> = vec![
            format!("--remote-debugging-port={port}"),
            "--remote-debugging-address=127.0.0.1".to_string(),
            format!("--user-data-dir={dir}"),
            format!("--profile-directory={safe_profile}"),
            "--no-first-run".to_string(),
            "--no-default-browser-check".to_string(),
        ];
        if resolved_mode == "headless" {
            cmd_args.push("--headless=new".to_string());
            cmd_args.push("--disable-gpu".to_string());
        }
        let auto_select = get_str("autoSelectDesktopCaptureSource");
        if !auto_select.is_empty() {
            cmd_args.push(format!("--auto-select-desktop-capture-source={auto_select}"));
        }
        let use_fake = match args.get("useFakeMediaUi") {
            Some(v) if !v.is_null() => cdp_loose_bool(v),
            _ => true,
        };
        if use_fake {
            cmd_args.push("--use-fake-ui-for-media-stream".to_string());
            cmd_args.push("--enable-usermedia-screen-capturing".to_string());
        }
        cmd_args.push(plan_url.clone());
        let spawn_result = hidden_command(&exe)
            .args(&cmd_args)
            .current_dir(&req.workspace)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn();
        return match spawn_result {
            Ok(child) => {
                let pid = child.id();
                drop(child);
                (
                    format!(
                        "Launched Chrome in `{}` mode with profile `{}` (isolated debug profile: `{}`) (CDP port {}, PID {}). NEXT_ACTION: Verify with control_chrome_cdp(command: 'list_targets', transport: 'managed', debug_port: {}).",
                        resolved_mode, safe_profile, dir, port, pid, port
                    ),
                    false,
                )
            }
            Err(e) => fail(e.to_string()),
        };
    }
    // Standard launch without remote debugging port.
    let isolated = args.get("isolated") == Some(&Value::Bool(true));
    let resolved_data_dir: Option<String> = {
        let explicit = get_str("userDataDir");
        if !explicit.is_empty() {
            Some(explicit)
        } else if isolated {
            let home_slashed = home_dir().to_string_lossy().replace('\\', "/");
            Some(format!("{home_slashed}/.superagent-r/chrome-debug-profile"))
        } else {
            None
        }
    };
    if let Some(d) = &resolved_data_dir {
        let _ = std::fs::create_dir_all(d);
    }
    let Some(exe) = chrome_discover_executable() else {
        return (
            format!(
                "Failed to launch Chrome with profile `{}`: No Chrome/Chromium executable could be discovered.",
                safe_profile
            ),
            true,
        );
    };
    let mut cmd_args: Vec<String> = vec![format!("--profile-directory={safe_profile}")];
    if let Some(d) = &resolved_data_dir {
        cmd_args.push(format!("--user-data-dir={}", d.replace('\\', "/")));
        cmd_args.push("--no-first-run".to_string());
        cmd_args.push("--no-default-browser-check".to_string());
    }
    #[cfg(target_os = "linux")]
    if mode == "headless" {
        cmd_args.push("--headless=new".to_string());
        cmd_args.push("--disable-gpu".to_string());
    }
    if !url.is_empty() {
        cmd_args.push(url.clone());
    }
    match hidden_command(&exe)
        .args(&cmd_args)
        .current_dir(&req.workspace)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
    {
        Ok(child) => {
            drop(child);
            let isolated_note = match &resolved_data_dir {
                Some(d) => format!(" (isolated debug profile: `{}`)", d),
                None => String::new(),
            };
            (
                format!(
                    "Launched Chrome with profile `{}`{}{}.",
                    safe_profile,
                    isolated_note,
                    if url.is_empty() {
                        String::new()
                    } else {
                        format!(" opening `{}`", url)
                    }
                ),
                false,
            )
        }
        Err(e) => (
            format!(
                "Failed to launch Chrome with profile `{}`: {}",
                safe_profile, e
            ),
            true,
        ),
    }
}

fn execa_playwright_failure(cmd_args: &[String], code: Option<i32>, raw: &str) -> String {
    match code {
        Some(code) => {
            let mut out = format!(
                "Command failed with exit code {code}: bun {}",
                cmd_args.join(" ")
            );
            let raw = raw.trim_end();
            if !raw.is_empty() {
                out.push('\n');
                out.push_str(raw);
            }
            out
        }
        None => raw.to_string(),
    }
}

#[cfg(test)]
mod playwright_failure_tests {
    use super::execa_playwright_failure;

    #[test]
    fn wraps_exit_failures_like_execa() {
        let args = vec![
            "x".to_string(),
            "playwright".to_string(),
            "screenshot".to_string(),
        ];
        assert_eq!(
            execa_playwright_failure(&args, Some(1), "boom\n"),
            "Command failed with exit code 1: bun x playwright screenshot\nboom"
        );
        assert_eq!(
            execa_playwright_failure(&args, Some(2), ""),
            "Command failed with exit code 2: bun x playwright screenshot"
        );
        assert_eq!(
            execa_playwright_failure(&args, None, "playwright screenshot timed out"),
            "playwright screenshot timed out"
        );
    }
}

pub(crate) fn execute_playwright_screenshot(
    req: &TurnRequest,
    tc: &ToolCallAccum,
    args: &Value,
    description: &str,
) -> (String, bool) {
    let raw_url = args
        .get("url")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    if raw_url.is_empty() {
        return ("Error: URL parameter is required.".to_string(), true);
    }
    let lower = raw_url.to_lowercase();
    let target_url = if lower.starts_with("http://") || lower.starts_with("https://") {
        raw_url.clone()
    } else {
        format!("http://{raw_url}")
    };
    let output_arg = args
        .get("outputPath")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let target_output = if output_arg.is_empty() {
        format!(
            "{}/screenshots/playwright_screenshot_{}.png",
            req.workspace.trim_end_matches('/'),
            now_ms_i64()
        )
    } else {
        resolve_against_workspace(&req.workspace, &output_arg)
    };
    let mode = yolo_mode();
    let allowed = session_granted(&req.session_id) || mode == "full" || mode == "scoped";
    if !allowed
        && file_policy(req, std::slice::from_ref(&target_output), true) == Policy::Prompt
        && !ask_permission(req, tc, args, description, false)
    {
        return ("Permission denied by user".to_string(), true);
    }
    let mut cmd_args: Vec<String> = vec!["x".to_string(), "playwright".to_string(), "screenshot".to_string()];
    if args.get("fullPage") == Some(&Value::Bool(true)) {
        cmd_args.push("--full-page".to_string());
    }
    let width: i64 = args
        .get("viewportWidth")
        .and_then(|v| v.as_f64())
        .filter(|f| f.is_finite())
        .map(|f| f.trunc() as i64)
        .unwrap_or(1280);
    let height: i64 = args
        .get("viewportHeight")
        .and_then(|v| v.as_f64())
        .filter(|f| f.is_finite())
        .map(|f| f.trunc() as i64)
        .unwrap_or(720);
    cmd_args.push("--viewport-size".to_string());
    cmd_args.push(format!("{width}, {height}"));
    if let Some(wait_ms) = args
        .get("waitMs")
        .and_then(|v| v.as_f64())
        .filter(|f| f.is_finite() && *f > 0.0)
    {
        cmd_args.push("--wait-for-timeout".to_string());
        cmd_args.push(cdp_num_fmt(wait_ms));
    }
    let wait_selector = args
        .get("waitForSelector")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    if !wait_selector.is_empty() {
        cmd_args.push("--wait-for-selector".to_string());
        cmd_args.push(wait_selector);
    }
    let browser = args
        .get("browser")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    if !browser.is_empty() {
        cmd_args.push("-b".to_string());
        cmd_args.push(browser.clone());
    }
    let color_scheme = args
        .get("colorScheme")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    if !color_scheme.is_empty() {
        cmd_args.push("--color-scheme".to_string());
        cmd_args.push(color_scheme);
    }
    if args.get("ignoreHttpsErrors") == Some(&Value::Bool(true)) {
        cmd_args.push("--ignore-https-errors".to_string());
    }
    cmd_args.push(target_url.clone());
    cmd_args.push(target_output.clone());
    if let Some(parent) = Path::new(&target_output).parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let run_pw = |cmd_args: &[String]| -> Option<(bool, String, Option<i32>)> {
        let mut cmd = hidden_command("bun");
        cmd.args(cmd_args)
            .current_dir(&req.workspace)
            .stdin(std::process::Stdio::null());
        match cmd.spawn() {
            Ok(mut child) => {
                let deadline = std::time::Instant::now() + std::time::Duration::from_secs(300);
                loop {
                    match child.try_wait() {
                        Ok(Some(status)) => {
                            let output = child.wait_with_output().ok()?;
                            let mut text =
                                String::from_utf8_lossy(&output.stdout).into_owned();
                            let err_text = String::from_utf8_lossy(&output.stderr).into_owned();
                            if !err_text.is_empty() {
                                if !text.is_empty() && !text.ends_with('\n') {
                                    text.push('\n');
                                }
                                text.push_str(&err_text);
                            }
                            return Some((
                                status.success(),
                                text.trim().to_string(),
                                status.code(),
                            ));
                        }
                        Ok(None) => {
                            if std::time::Instant::now() >= deadline {
                                let _ = child.kill();
                                let _ = child.wait();
                                return Some((
                                    false,
                                    "playwright screenshot timed out".to_string(),
                                    None,
                                ));
                            }
                            std::thread::sleep(std::time::Duration::from_millis(25));
                        }
                        Err(e) => return Some((false, e.to_string(), None)),
                    }
                }
            }
            Err(e) => Some((false, e.to_string(), None)),
        }
    };
    let success_text =
        format!("Playwright screenshot successfully captured and saved to: {target_output}");
    match run_pw(&cmd_args) {
        Some((true, _, _)) => (success_text, false),
        Some((false, message, code)) => {
            let needs_install = message.contains("playwright install")
                || message.contains("Executable doesn't exist")
                || message.contains("Looks like Playwright was just installed")
                || message.contains("browser has not been downloaded");
            if needs_install {
                let browser_type = if browser.is_empty() {
                    "chromium".to_string()
                } else {
                    browser.clone()
                };
                let install_args = vec![
                    "x".to_string(),
                    "playwright".to_string(),
                    "install".to_string(),
                    browser_type,
                ];
                match run_pw(&install_args) {
                    Some((true, _, _)) => match run_pw(&cmd_args) {
                        Some((true, _, _)) => (success_text, false),
                        Some((false, retry_msg, retry_code)) => (
                            format!(
                                "Failed to capture Playwright screenshot (auto-install failed): {}",
                                execa_playwright_failure(&cmd_args, retry_code, &retry_msg)
                            ),
                            true,
                        ),
                        None => (
                            "Failed to capture Playwright screenshot (auto-install failed): spawn failed"
                                .to_string(),
                            true,
                        ),
                    },
                    Some((false, install_msg, install_code)) => (
                        format!(
                            "Failed to capture Playwright screenshot (auto-install failed): {}",
                            execa_playwright_failure(&install_args, install_code, &install_msg)
                        ),
                        true,
                    ),
                    None => (
                        "Failed to capture Playwright screenshot (auto-install failed): spawn failed"
                            .to_string(),
                        true,
                    ),
                }
            } else {
                (
                    format!(
                        "Failed to capture Playwright screenshot: {}",
                        execa_playwright_failure(&cmd_args, code, &message)
                    ),
                    true,
                )
            }
        }
        None => ("Failed to capture Playwright screenshot: spawn failed".to_string(), true),
    }
}

pub(crate) fn execute_control_browser_tab() -> (String, bool) {
    (
        "Error: Browser control handler is not active. Connect the SuperAgent sidepanel directly, or use control_chrome_cdp with transport:delegate for a paired Delegate tab. The old standalone remote extension was removed."
            .to_string(),
        false,
    )
}

pub(crate) fn execute_list_chrome_extensions(args: &Value) -> (String, bool) {
    let profile_name = match args.get("profileName") {
        Some(Value::String(s)) if !s.is_empty() => s.clone(),
        _ => "Default".to_string(),
    };
    let user_data_path = chrome_user_data_path();
    let ext_dir = format!(
        "{}/{}/Extensions",
        user_data_path.trim_end_matches('/'),
        profile_name
    );
    let entries: Vec<String> = match std::fs::read_dir(&ext_dir) {
        Ok(rd) => rd
            .filter_map(|e| e.ok())
            .filter(|e| e.file_type().map(|t| t.is_dir()).unwrap_or(false))
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect(),
        Err(e) => {
            return (
                format!(
                    "Failed to list installed extensions for profile `{}`: {}",
                    profile_name, e
                ),
                false,
            )
        }
    };
    if entries.is_empty() {
        return (
            format!("No extensions found in Chrome profile `{}`.", profile_name),
            false,
        );
    }
    let mut lines: Vec<String> = vec![
        format!(
            "### Installed Chrome Extensions ({}) - Profile `{}`",
            entries.len(),
            profile_name
        ),
        format!("**Directory**: `{}`\n", ext_dir),
        "| Extension ID | Location |".to_string(),
        "| --- | --- |".to_string(),
    ];
    for id in entries.iter().take(30) {
        lines.push(format!("| `{}` | `{}/{}` |", id, ext_dir, id));
    }
    if entries.len() > 30 {
        lines.push(format!(
            "\n*... and {} more extensions.*",
            entries.len() - 30
        ));
    }
    (lines.join("\n"), false)
}

pub(crate) fn execute_manage_chrome_downloads() -> (String, bool) {
    let download_dir = home_dir().join("Downloads");
    let download_str = download_dir.to_string_lossy().replace('\\', "/");
    let files: Vec<String> = match std::fs::read_dir(&download_dir) {
        Ok(rd) => rd
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect(),
        Err(e) => {
            return (
                format!("Failed to inspect download directory: {}", e),
                false,
            )
        }
    };
    if files.is_empty() {
        return (
            format!("Downloads directory `{}` is empty.", download_str),
            false,
        );
    }
    let mut lines: Vec<String> = vec![
        format!("### Recent Downloads (`{}`)", download_str),
        "| File Name | Path |".to_string(),
        "| --- | --- |".to_string(),
    ];
    for f in files.iter().take(15) {
        lines.push(format!("| **{}** | `{}/{}` |", f, download_str, f));
    }
    (lines.join("\n"), false)
}

pub(crate) fn execute_manage_chrome_history(args: &Value) -> (String, bool) {
    let query = args
        .get("query")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    (
        format!(
            "Browsing history search query: \"{}\". Ensure Superagent Chrome Extension is connected to query live browsing history via extension APIs.",
            query
        ),
        false,
    )
}

fn macro_store_path() -> PathBuf {
    Path::new(&current_config().config_dir).join("browser-macros.json")
}

fn macro_load_all() -> Vec<Value> {
    let text = std::fs::read_to_string(macro_store_path()).unwrap_or_default();
    serde_json::from_str::<Value>(&text)
        .ok()
        .and_then(|v| v.as_array().cloned())
        .unwrap_or_default()
}

fn macro_save_all(macros: &[Value]) {
    let path = macro_store_path();
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let text = serde_json::to_string_pretty(&Value::Array(macros.to_vec()))
        .unwrap_or_else(|_| "[]".to_string());
    let _ = std::fs::write(&path, text);
}

fn macro_interpolate(text: &str, args: &Map<String, Value>) -> String {
    let mut out = String::new();
    let chars: Vec<char> = text.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        if chars[i] == '{' && chars.get(i + 1) == Some(&'{') {
            let mut j = i + 2;
            let mut key = String::new();
            while j < chars.len() && (chars[j].is_ascii_alphanumeric() || chars[j] == '_') {
                key.push(chars[j]);
                j += 1;
            }
            if !key.is_empty() && chars.get(j) == Some(&'}') && chars.get(j + 1) == Some(&'}') {
                match args.get(&key) {
                    Some(Value::String(s)) => out.push_str(s),
                    Some(other) => out.push_str(&other.to_string()),
                    None => {
                        out.push_str("{{");
                        out.push_str(&key);
                        out.push_str("}}");
                    }
                }
                i = j + 2;
                continue;
            }
        }
        out.push(chars[i]);
        i += 1;
    }
    out
}

fn macro_resolve_steps(steps: &[Value], args: &Map<String, Value>) -> Vec<Value> {
    steps
        .iter()
        .map(|step| {
            let mut resolved = step.as_object().cloned().unwrap_or_default();
            if let Some(t) = resolved.get("target").and_then(|v| v.as_str()).map(|s| s.to_string()) {
                resolved.insert(
                    "target".to_string(),
                    Value::String(macro_interpolate(&t, args)),
                );
            }
            if let Some(v) = resolved.get("value").and_then(|v| v.as_str()).map(|s| s.to_string()) {
                resolved.insert(
                    "value".to_string(),
                    Value::String(macro_interpolate(&v, args)),
                );
            }
            Value::Object(resolved)
        })
        .collect()
}

pub(crate) fn execute_control_browser_macro_save(args: &Value) -> (String, bool) {
    let name = rm_arg_string(args, "name");
    if args.get("delete") == Some(&Value::Bool(true)) {
        let mut macros = macro_load_all();
        let before = macros.len();
        macros.retain(|m| {
            m.get("name")
                .and_then(|v| v.as_str())
                .map(|n| !n.eq_ignore_ascii_case(&name))
                .unwrap_or(true)
        });
        if macros.len() == before {
            return (format!("Error: Macro \"{}\" not found.", name), false);
        }
        macro_save_all(&macros);
        return (format!("Macro \"{}\" deleted.", name), false);
    }
    let steps = args.get("steps").and_then(|v| v.as_array()).cloned().unwrap_or_default();
    if steps.is_empty() {
        return (
            "Error: \"steps\" must be a non-empty array of browser action steps.".to_string(),
            false,
        );
    }
    let description = rm_arg_string(args, "description");
    let params = args.get("params").filter(|p| p.is_object()).cloned();
    let now_iso = ms_to_iso8601(now_ms_i64());
    let mut macros = macro_load_all();
    let index = macros.iter().position(|m| {
        m.get("name")
            .and_then(|v| v.as_str())
            .map(|n| n.eq_ignore_ascii_case(&name))
            .unwrap_or(false)
    });
    let saved = if let Some(idx) = index {
        let existing_version = macros[idx].get("version").and_then(|v| v.as_i64()).unwrap_or(0);
        let existing_created = macros[idx]
            .get("createdAt")
            .and_then(|v| v.as_str())
            .unwrap_or(&now_iso)
            .to_string();
        let mut saved = serde_json::json!({
            "name": name,
            "description": description,
            "steps": steps,
            "version": existing_version + 1,
            "createdAt": existing_created,
            "updatedAt": now_iso,
        });
        if let Some(p) = params {
            saved["params"] = p;
        }
        macros[idx] = saved.clone();
        saved
    } else {
        let mut saved = serde_json::json!({
            "name": name,
            "description": description,
            "steps": steps,
            "version": 1,
            "createdAt": now_iso,
            "updatedAt": now_iso,
        });
        if let Some(p) = params {
            saved["params"] = p;
        }
        macros.push(saved.clone());
        saved
    };
    macro_save_all(&macros);
    let version = saved.get("version").and_then(|v| v.as_i64()).unwrap_or(1);
    let step_count = saved
        .get("steps")
        .and_then(|v| v.as_array())
        .map(|a| a.len())
        .unwrap_or(0);
    let updated_at = saved
        .get("updatedAt")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    (
        format!(
            "Macro \"{}\" saved (v{}) with {} steps. Updated: {}",
            name, version, step_count, updated_at
        ),
        false,
    )
}

pub(crate) fn execute_control_browser_macro_run(args: &Value) -> (String, bool) {
    let name = rm_arg_string(args, "name");
    let args_map: Map<String, Value> = args
        .get("args")
        .and_then(|v| v.as_object())
        .cloned()
        .unwrap_or_default();
    let is_dry_run = args.get("dryRun") == Some(&Value::Bool(true));
    let macros = macro_load_all();
    if name == "list" {
        if macros.is_empty() {
            return ("No macros saved yet.".to_string(), false);
        }
        let blocks: Vec<String> = macros
            .iter()
            .map(|m| {
                let param_list = match m.get("params").and_then(|v| v.as_object()) {
                    Some(params) if !params.is_empty() => params
                        .iter()
                        .map(|(k, v)| {
                            format!(
                                "  - {{{{{}}}}}: {}",
                                k,
                                v.as_str().unwrap_or("").to_string()
                            )
                        })
                        .collect::<Vec<_>>()
                        .join("\n"),
                    _ => "  (none)".to_string(),
                };
                let version = m.get("version").and_then(|v| v.as_i64()).unwrap_or(1);
                let created = m
                    .get("createdAt")
                    .and_then(|v| v.as_str())
                    .unwrap_or("unknown");
                let updated = m
                    .get("updatedAt")
                    .and_then(|v| v.as_str())
                    .unwrap_or("unknown");
                let step_count = m
                    .get("steps")
                    .and_then(|v| v.as_array())
                    .map(|a| a.len())
                    .unwrap_or(0);
                format!(
                    "Macro: {} (v{} | created: {} | updated: {})\nDescription: {}\nParams:\n{}\nSteps: {} actions",
                    m.get("name").and_then(|v| v.as_str()).unwrap_or(""),
                    version,
                    created,
                    updated,
                    m.get("description").and_then(|v| v.as_str()).unwrap_or(""),
                    param_list,
                    step_count
                )
            })
            .collect();
        return (blocks.join("\n\n"), false);
    }
    let Some(macro_def) = macros.iter().find(|m| {
        m.get("name")
            .and_then(|v| v.as_str())
            .map(|n| n.eq_ignore_ascii_case(&name))
            .unwrap_or(false)
    }) else {
        return (
            format!(
                "Error: Macro \"{}\" not found. Use name 'list' to see available macros.",
                name
            ),
            false,
        );
    };
    let steps = macro_def
        .get("steps")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    let resolved = macro_resolve_steps(&steps, &args_map);
    if is_dry_run {
        let version = macro_def.get("version").and_then(|v| v.as_i64()).unwrap_or(1);
        let mut lines: Vec<String> = vec![
            format!(
                "DRY-RUN: Macro \"{}\" (v{}) — {} steps",
                name,
                version,
                resolved.len()
            ),
            format!(
                "Args: {}",
                Value::Object(args_map.clone()).to_string()
            ),
            String::new(),
        ];
        for (i, step) in resolved.iter().enumerate() {
            let action = step.get("action").and_then(|v| v.as_str()).unwrap_or("");
            let label = step
                .get("label")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let label_shown = if label.is_empty() || label == format!("Step {}", i + 1) {
                String::new()
            } else {
                format!(" \"{}\"", label)
            };
            let target_part = step
                .get("target")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .map(|t| format!(" on \"{}\"", t))
                .unwrap_or_default();
            let value_part = step
                .get("value")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .map(|t| format!(" with value \"{}\"", t))
                .unwrap_or_default();
            lines.push(format!(
                "  {}. [{}]{}: [DRY-RUN] Would execute: {}{}{}",
                i + 1,
                action,
                label_shown,
                action,
                target_part,
                value_part
            ));
        }
        return (lines.join("\n"), false);
    }
    (
        "Error: Browser control handler is not active. Connect the SuperAgent sidepanel directly, or use control_chrome_cdp with transport:delegate for a paired Delegate tab. The old standalone remote extension was removed."
            .to_string(),
        false,
    )
}

const VIS_NOT_RUNNING_MSG: &str = "UI-DETR-1 Vision service could not be started automatically. Start it manually with: python scripts/vision_server.py 8095 (from the superagent repo root).";

fn vis_download_offer(reason: Option<&str>) -> String {
    let mut s = "VISION_MODEL_OFFER: the UI-DETR-1 visual fallback is not ready".to_string();
    if let Some(r) = reason {
        if !r.is_empty() {
            s.push_str(&format!(" ({})", r));
        }
    }
    s.push_str(
        ".\n- Needs: operator venv (Python 3.10-3.13) + wheels + racineai/UI-DETR-1 weights (~510 MB, one-time download).\n- The DOM/AX engine (engine 'dom', default) keeps working with no download.\n- Ask the user before downloading. Only after explicit approval run:\n  control_chrome_vision command='setup' download=true   (weights; requires the venv)\n  shell: bun scripts/setup-vision-venv.ts --download-model   (venv + wheels + weights)\n- Never download silently, never retry in a loop, and report 'not available' if the user declines.",
    );
    s
}

pub(crate) fn vis_home_dir() -> String {
    std::env::var("USERPROFILE")
        .ok()
        .filter(|s| !s.is_empty())
        .or_else(|| std::env::var("HOME").ok())
        .unwrap_or_default()
}

fn vis_cache_dir() -> String {
    if let Ok(v) = std::env::var("HF_HOME") {
        if !v.trim().is_empty() {
            return v;
        }
    }
    if let Ok(v) = std::env::var("SUPERAGENT_VISION_CACHE_DIR") {
        if !v.trim().is_empty() {
            return v;
        }
    }
    // TS default is repo-local .hf-cache; the slice anchors at the cwd.
    let cwd = std::env::current_dir()
        .map(|p| p.to_string_lossy().replace('\\', "/"))
        .unwrap_or_default();
    if cwd.is_empty() {
        ".hf-cache".to_string()
    } else {
        format!("{}/.hf-cache", cwd.trim_end_matches('/'))
    }
}

fn vis_weights_path() -> Option<String> {
    let repo_dir = Path::new(&vis_cache_dir())
        .join("hub")
        .join("models--racineai--UI-DETR-1")
        .join("snapshots");
    let entries = std::fs::read_dir(&repo_dir).ok()?;
    for entry in entries.flatten() {
        let candidate = entry.path().join("model.pth");
        if candidate.is_file() {
            return Some(candidate.to_string_lossy().replace('\\', "/"));
        }
    }
    None
}

fn vis_python() -> Option<(String, String, String)> {
    // (executable, version, source)
    let probe_version = |exe: &str| -> Option<String> {
        let (_, out) = run_hidden(exe, &["--version".to_string()], 5000)?;
        let text = out.trim().to_string();
        let version = text
            .strip_prefix("Python ")
            .map(|s| s.trim().to_string())
            .unwrap_or(text);
        if version.is_empty() {
            None
        } else {
            Some(version)
        }
    };
    if let Ok(configured) = std::env::var("SUPERAGENT_VISION_PYTHON") {
        let exe = configured.trim().to_string();
        if !exe.is_empty() && Path::new(&exe).is_file() {
            if let Some(version) = probe_version(&exe) {
                return Some((exe, version, "configured".to_string()));
            }
        }
    }
    if let Some(version) = probe_version("python") {
        return Some(("python".to_string(), version, "path".to_string()));
    }
    None
}

fn vis_port() -> u16 {
    std::env::var("SUPERAGENT_VISION_PORT")
        .ok()
        .and_then(|v| v.trim().parse::<u16>().ok())
        .filter(|p| *p > 0)
        .unwrap_or(8095)
}

fn vis_health() -> Option<Value> {
    svc_http_get(vis_port() as i64, "/health").and_then(|(_, b)| b)
}

fn vis_ensure_daemon() -> Result<(), String> {
    if vis_health().is_some() {
        return Ok(());
    }
    if vis_weights_path().is_none() {
        return Err(VIS_NOT_RUNNING_MSG.to_string());
    }
    let Some((python, _, _)) = vis_python() else {
        return Err(VIS_NOT_RUNNING_MSG.to_string());
    };
    let Some(script) = resolve_bundled_script("vision_server.py") else {
        return Err(VIS_NOT_RUNNING_MSG.to_string());
    };
    let mut cmd = hidden_command(&python);
    cmd.arg(&script)
        .arg(vis_port().to_string())
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    if cmd.spawn().is_err() {
        return Err(VIS_NOT_RUNNING_MSG.to_string());
    }
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(20);
    while std::time::Instant::now() < deadline {
        if vis_health().is_some() {
            return Ok(());
        }
        std::thread::sleep(std::time::Duration::from_millis(500));
    }
    Err(VIS_NOT_RUNNING_MSG.to_string())
}

fn vis_post_json(port: u16, path: &str, body: &Value, timeout_ms: u64) -> Option<Value> {
    use std::io::Write as _;
    let addr: std::net::SocketAddr = match format!("127.0.0.1:{}", port).parse() {
        Ok(a) => a,
        Err(_) => return None,
    };
    let mut stream =
        std::net::TcpStream::connect_timeout(&addr, std::time::Duration::from_millis(1400)).ok()?;
    let _ = stream.set_read_timeout(Some(std::time::Duration::from_millis(timeout_ms)));
    let _ = stream.set_write_timeout(Some(std::time::Duration::from_millis(5000)));
    let payload = body.to_string();
    let request = format!(
        "POST {} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",
        path,
        port,
        payload.len(),
        payload
    );
    if stream.write_all(request.as_bytes()).is_err() {
        return None;
    }
    let (_status, text) = core_http_read_response(&mut stream, timeout_ms as i64).ok()?;
    serde_json::from_str::<Value>(&text).ok()
}

fn vis_cache_store() -> &'static Mutex<std::collections::HashMap<String, Value>> {
    static STORE: OnceLock<Mutex<std::collections::HashMap<String, Value>>> = OnceLock::new();
    STORE.get_or_init(|| Mutex::new(std::collections::HashMap::new()))
}

fn vis_cache_get(target_id: &str) -> Option<Value> {
    vis_cache_store()
        .lock()
        .ok()
        .and_then(|g| g.get(target_id).cloned())
}

fn vis_cache_set(target_id: &str, value: Value) {
    if let Ok(mut g) = vis_cache_store().lock() {
        g.insert(target_id.to_string(), value);
    }
}

fn vis_pick_client(
    payload: &Value,
) -> Result<(CdpClient, String), String> {
    let port = cdp_port(&Value::Null);
    let targets = cdp_list_targets(port)?;
    let pages: Vec<Value> = targets
        .into_iter()
        .filter(|t| {
            t.get("type").and_then(|v| v.as_str()) == Some("page")
                && t.get("webSocketDebuggerUrl")
                    .and_then(|v| v.as_str())
                    .map(|u| !u.is_empty())
                    .unwrap_or(false)
        })
        .collect();
    if pages.is_empty() {
        return Err("No open Chrome tabs found.".to_string());
    }
    let want = payload
        .get("targetId")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let chosen: Value = if !want.is_empty() {
        let found = pages.iter().find(|t| {
            t.get("id").and_then(|v| v.as_str()).map(|id| id == want || id.starts_with(want)).unwrap_or(false)
        });
        match found {
            Some(t) => t.clone(),
            None => return Err(format!("No tab matches targetId '{}'.", want)),
        }
    } else {
        if payload.get("agentId").and_then(|v| v.as_str()).is_some() && pages.len() > 1 {
            return Err(
                "Multiple CDP tabs: specify targetId for agent-scoped vision operations."
                    .to_string(),
            );
        }
        pages[0].clone()
    };
    let tid = chosen
        .get("id")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let (mut client, _, _) = cdp_page_client(port, Some(&tid))?;
    let _ = &mut client;
    Ok((client, tid))
}

pub(crate) fn vis_eval(client: &mut CdpClient, expression: &str) -> Result<Value, String> {
    let res = client.call(
        "Runtime.evaluate",
        serde_json::json!({"expression": expression, "returnByValue": true, "awaitPromise": false}),
    )?;
    if res.get("exceptionDetails").is_some() {
        let msg = res
            .pointer("/exceptionDetails/text")
            .and_then(|v| v.as_str())
            .unwrap_or("Runtime.evaluate exception");
        return Err(msg.to_string());
    }
    Ok(res
        .pointer("/result/value")
        .cloned()
        .unwrap_or(Value::Null))
}

fn vis_screenshot(client: &mut CdpClient) -> Result<String, String> {
    let res = client.call(
        "Page.captureScreenshot",
        serde_json::json!({"format": "png"}),
    )?;
    res.get("data")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string())
        .ok_or_else(|| "Page.captureScreenshot returned no data.".to_string())
}

fn vis_click_at(client: &mut CdpClient, x: f64, y: f64) -> Result<(), String> {
    let _ = cdp_dispatch_mouse_move(
        client,
        "vision",
        (x - 16.0, y - 10.0),
        (x, y),
        Some(4),
        6,
        false,
        "vision",
        "legacy",
    );
    for ty in ["mousePressed", "mouseReleased"] {
        client.call(
            "Input.dispatchMouseEvent",
            serde_json::json!({"type": ty, "x": x, "y": y, "button": "left", "clickCount": 1}),
        )?;
    }
    Ok(())
}

const VIS_DOM_EXPR: &str = r##"(() => {
    const INTERACTIVE = 'a[href],button,input,select,textarea,summary,[role="button"],[role="link"],[role="textbox"],[role="checkbox"],[role="radio"],[role="switch"],[role="tab"],[role="menuitem"],[role="option"],[contenteditable="true"]';
    const MAX_ELEMENTS = 200;
    const viewport = { width: window.innerWidth, height: window.innerHeight };
    const visibleBox = (el) => {
      const rect = el.getBoundingClientRect();
      if (rect.width < 4 || rect.height < 4) return null;
      const style = getComputedStyle(el);
      if (style.visibility === "hidden" || style.display === "none" || Number(style.opacity) === 0) return null;
      if (rect.bottom < 0 || rect.right < 0 || rect.top > viewport.height || rect.left > viewport.width) return null;
      if (el.closest('[aria-hidden="true"]')) return null;
      return rect;
    };
    const labelOf = (el) => {
      const part = (value) => (value == null ? "" : String(value)).trim().replace(/\s+/g, " ");
      const labelled = el.labels && el.labels[0] ? part(el.labels[0].textContent) : "";
      const text = part(el.getAttribute("aria-label")) || part(el.getAttribute("alt")) || part(el.getAttribute("title")) || labelled || part(el.textContent) || part(el.getAttribute("placeholder")) || part(el.getAttribute("name")) || part(el.getAttribute("value"));
      return text.slice(0, 80);
    };
    const selectorOf = (el) => {
      if (el.id) return "#" + CSS.escape(el.id);
      if (el.getAttribute("name")) return el.tagName.toLowerCase() + '[name="' + CSS.escape(el.getAttribute("name")) + '"]';
      const parts = [];
      let node = el;
      for (let depth = 0; node && node.nodeType === 1 && depth < 4; depth += 1) {
        let part = node.tagName.toLowerCase();
        if (node.id) { parts.unshift("#" + CSS.escape(node.id)); break; }
        if (node.classList && node.classList.length) part += "." + CSS.escape(node.classList[0]);
        else {
          const parent = node.parentElement;
          if (parent) {
            const sameTag = [...parent.children].filter((child) => child.tagName === node.tagName);
            if (sameTag.length > 1) part += ":nth-of-type(" + (sameTag.indexOf(node) + 1) + ")";
          }
        }
        parts.unshift(part);
        node = node.parentElement;
      }
      return parts.join(" > ");
    };
    const elements = [];
    const seen = new Set();
    for (const el of document.querySelectorAll(INTERACTIVE)) {
      const rect = visibleBox(el);
      if (!rect) continue;
      const selector = selectorOf(el);
      const key = selector + "|" + Math.round(rect.x) + "," + Math.round(rect.y);
      if (seen.has(key)) continue;
      seen.add(key);
      elements.push({
        id: elements.length + 1,
        label: labelOf(el) || el.tagName.toLowerCase(),
        selector: selector,
        role: el.getAttribute("role") || el.tagName.toLowerCase(),
        box: [rect.x, rect.y, rect.x + rect.width, rect.y + rect.height],
        center: [rect.x + rect.width / 2, rect.y + rect.height / 2]
      });
      if (elements.length >= MAX_ELEMENTS) break;
    }
    let canvasArea = 0;
    for (const canvas of document.querySelectorAll("canvas")) {
      const rect = visibleBox(canvas);
      if (!rect) continue;
      const width = Math.max(0, Math.min(rect.right, viewport.width) - Math.max(rect.left, 0));
      const height = Math.max(0, Math.min(rect.bottom, viewport.height) - Math.max(rect.top, 0));
      canvasArea += width * height;
    }
    const viewportArea = Math.max(1, viewport.width * viewport.height);
    return { elements: elements, viewport: viewport, canvasRatio: canvasArea / viewportArea };
  })()"##;

fn vis_dom_perceive(
    client: &mut CdpClient,
) -> Result<(Vec<Value>, f64), String> {
    let value = vis_eval(client, VIS_DOM_EXPR)?;
    let raw_elements = value
        .get("elements")
        .and_then(|v| v.as_array())
        .cloned()
        .ok_or_else(|| {
            "DOM perception returned no element payload (page may be sandboxed or detached)."
                .to_string()
        })?;
    let canvas_ratio = value
        .get("canvasRatio")
        .and_then(|v| v.as_f64())
        .unwrap_or(0.0);
    let mut elements: Vec<Value> = Vec::new();
    for (index, raw) in raw_elements.iter().enumerate() {
        let box_arr = raw.get("box").and_then(|v| v.as_array());
        let center_arr = raw.get("center").and_then(|v| v.as_array());
        let (Some(box4), Some(center2)) = (box_arr, center_arr) else {
            continue;
        };
        if box4.len() != 4 || center2.len() != 2 {
            continue;
        }
        let nums_ok = box4
            .iter()
            .chain(center2.iter())
            .all(|v| v.as_f64().map(|n| n.is_finite()).unwrap_or(false));
        if !nums_ok {
            continue;
        }
        let label = raw
            .get("label")
            .and_then(|v| v.as_str())
            .unwrap_or("element")
            .chars()
            .take(80)
            .collect::<String>();
        let selector = raw.get("selector").and_then(|v| v.as_str()).unwrap_or("");
        let id = raw
            .get("id")
            .and_then(|v| v.as_f64())
            .map(|n| n as i64)
            .unwrap_or(index as i64 + 1);
        elements.push(serde_json::json!({
            "id": id,
            "label": label,
            "score": 1.0,
            "box": box4,
            "center": center2,
            "text": label,
            "domSelector": if selector.is_empty() { Value::Null } else { Value::String(selector.to_string()) },
        }));
    }
    for (i, el) in elements.iter_mut().enumerate() {
        el["id"] = Value::from(i as i64 + 1);
    }
    Ok((elements, canvas_ratio))
}

fn vis_inspect_at_point(
    client: &mut CdpClient,
    x: f64,
    y: f64,
) -> (String, Option<String>) {
    let expr = format!(
        "(() => {{ const el = document.elementFromPoint({x}, {y}); if (!el) return null; const text = (el.innerText || el.value || el.getAttribute('aria-label') || el.title || el.placeholder || '').trim().slice(0, 50); let sel = el.id ? '#' + el.id : el.tagName.toLowerCase(); if (el.className && typeof el.className === 'string') {{ const cls = el.className.trim().split(/\\s+/)[0]; if (cls) sel += '.' + cls; }} return {{ text, selector: sel }}; }})()"
    );
    match vis_eval(client, &expr) {
        Ok(v) if v.is_object() => {
            let text = v.get("text").and_then(|t| t.as_str()).unwrap_or("").to_string();
            let sel = v
                .get("selector")
                .and_then(|t| t.as_str())
                .map(|s| s.to_string());
            (text, sel)
        }
        _ => (String::new(), None),
    }
}

fn vis_format_elements(elements: &[Value]) -> String {
    if elements.is_empty() {
        return "No UI elements detected by UI-DETR-1.".to_string();
    }
    elements
        .iter()
        .map(|e| {
            let id = e.get("id").and_then(|v| v.as_i64()).unwrap_or(0);
            let label = e.get("label").and_then(|v| v.as_str()).unwrap_or("");
            let text = e.get("text").and_then(|v| v.as_str()).unwrap_or("");
            let text_hint = if text.is_empty() {
                String::new()
            } else {
                format!(" \"{}\"", text)
            };
            let sel = e.get("domSelector").and_then(|v| v.as_str()).unwrap_or("");
            let sel_hint = if sel.is_empty() {
                String::new()
            } else {
                format!(" ({})", sel)
            };
            let box4: Vec<f64> = e
                .get("box")
                .and_then(|v| v.as_array())
                .map(|a| a.iter().filter_map(|x| x.as_f64()).collect())
                .unwrap_or_default();
            let center2: Vec<f64> = e
                .get("center")
                .and_then(|v| v.as_array())
                .map(|a| a.iter().filter_map(|x| x.as_f64()).collect())
                .unwrap_or_default();
            let (w, h) = if box4.len() == 4 {
                (box4[2] - box4[0], box4[3] - box4[1])
            } else {
                (0.0, 0.0)
            };
            let (cx, cy) = if center2.len() == 2 {
                (center2[0], center2[1])
            } else {
                (0.0, 0.0)
            };
            let score = e.get("score").and_then(|v| v.as_f64()).unwrap_or(0.0);
            format!(
                "[{}] {}{} @ center:({}, {}){} [{}x{}] score:{}%",
                id,
                label,
                text_hint,
                vis_fmt_num(cx),
                vis_fmt_num(cy),
                sel_hint,
                vis_fmt_num(w),
                vis_fmt_num(h),
                (score * 100.0).round() as i64
            )
        })
        .collect::<Vec<_>>()
        .join("\n")
}

fn vis_fmt_num(n: f64) -> String {
    if n.fract() == 0.0 && n.is_finite() {
        format!("{}", n as i64)
    } else {
        let s = format!("{}", n);
        s
    }
}

fn vis_perceive(
    client: &mut CdpClient,
    target_id: &str,
    threshold: f64,
    annotate: bool,
    engine: &str,
) -> Result<(Vec<Value>, String, String), String> {
    // Returns (elements, engine_used, screenshot_b64)
    if engine == "dom" || engine == "auto" {
        match vis_dom_perceive(client) {
            Ok((elements, canvas_ratio)) => {
                let needs_fallback = engine == "auto"
                    && (elements.is_empty()
                        || elements.len() < 2
                        || canvas_ratio >= 0.6);
                if !needs_fallback {
                    let shot = vis_screenshot(client)?;
                    let cache_val = serde_json::json!({"elements": elements, "screenshot": shot});
                    vis_cache_set(target_id, cache_val);
                    return Ok((elements, "dom".to_string(), shot));
                }
            }
            Err(e) => {
                if engine == "dom" {
                    return Err(e);
                }
            }
        }
    }
    if vis_weights_path().is_none() {
        return Err(vis_download_offer(Some("weights missing")));
    }
    vis_ensure_daemon()?;
    let shot = vis_screenshot(client)?;
    let path = if annotate { "/perceive" } else { "/detect" };
    let body = serde_json::json!({"image_base64": shot, "threshold": threshold, "annotate": annotate});
    let res = vis_post_json(vis_port(), path, &body, 60000)
        .ok_or_else(|| VIS_NOT_RUNNING_MSG.to_string())?;
    let raw_elements: Vec<Value> = res
        .get("elements")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    let mut elements: Vec<Value> = Vec::new();
    for (i, raw) in raw_elements.iter().enumerate() {
        let center: Vec<f64> = raw
            .get("center")
            .and_then(|v| v.as_array())
            .map(|a| a.iter().filter_map(|x| x.as_f64()).collect())
            .unwrap_or_default();
        let (text, selector) = if center.len() == 2 {
            vis_inspect_at_point(client, center[0], center[1])
        } else {
            (String::new(), None)
        };
        let id = raw
            .get("id")
            .and_then(|v| v.as_f64())
            .map(|n| n as i64)
            .unwrap_or(i as i64 + 1);
        elements.push(serde_json::json!({
            "id": id,
            "label": raw.get("label").cloned().unwrap_or(Value::String("element".to_string())),
            "score": raw.get("score").cloned().unwrap_or(Value::Null),
            "box": raw.get("box").cloned().unwrap_or(Value::Null),
            "center": raw.get("center").cloned().unwrap_or(Value::Null),
            "text": text,
            "domSelector": selector,
        }));
    }
    let cache_val = serde_json::json!({"elements": elements, "screenshot": shot});
    vis_cache_set(target_id, cache_val);
    Ok((elements, "ui-detr".to_string(), shot))
}

fn vis_fresh_point(
    client: &mut CdpClient,
    el: &Value,
    cached_screenshot: &str,
) -> Result<(f64, f64), String> {
    let center: Vec<f64> = el
        .get("center")
        .and_then(|v| v.as_array())
        .map(|a| a.iter().filter_map(|x| x.as_f64()).collect())
        .unwrap_or_default();
    let (cx, cy) = if center.len() == 2 {
        (center[0], center[1])
    } else {
        (0.0, 0.0)
    };
    let current = vis_screenshot(client)?;
    if cdp_coord_sha_hex(&current) == cdp_coord_sha_hex(cached_screenshot) {
        return Ok((cx, cy));
    }
    let selector = el
        .get("domSelector")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    if selector.is_empty() {
        return Err(
            "Visual state changed; target lacks a stable selector. Run perceive_page again."
                .to_string(),
        );
    }
    let sel_json = serde_json::to_string(selector).unwrap_or_else(|_| "\"\"".to_string());
    let expr = format!(
        "(() => {{ const selector = {sel_json}; const matched = document.querySelectorAll(selector); if (matched.length !== 1) return null; const node = matched[0], rect = node.getBoundingClientRect(); if (!rect.width || !rect.height) return null; const x = rect.left + rect.width / 2, y = rect.top + rect.height / 2; const onTop = document.elementFromPoint(x, y); if (onTop !== node && !node.contains(onTop)) return null; return {{ x, y }}; }})()"
    );
    let point = vis_eval(client, &expr).unwrap_or(Value::Null);
    let (px, py) = (
        point.get("x").and_then(|v| v.as_f64()),
        point.get("y").and_then(|v| v.as_f64()),
    );
    let (Some(px), Some(py)) = (px, py) else {
        return Err(
            "Visual element moved or no longer matches its unique DOM selector. Re-run perceive_page."
                .to_string(),
        );
    };
    if (px - cx).hypot(py - cy) > 24.0 {
        return Err(
            "Visual element moved or no longer matches its unique DOM selector. Re-run perceive_page."
                .to_string(),
        );
    }
    Ok((px, py))
}

fn vis_diff(before_b64: &str, after_b64: &str) -> (bool, f64) {
    let body = serde_json::json!({"image_before": before_b64, "image_after": after_b64});
    if let Some(res) = vis_post_json(vis_port(), "/diff", &body, 30000) {
        let changed = res.get("changed") == Some(&Value::Bool(true));
        let ratio = res.get("diff_ratio").and_then(|v| v.as_f64()).unwrap_or(0.0);
        return (changed, ratio);
    }
    // Fallback byte-diff approximation (slice has no PIL diff endpoint when
    // the daemon is down).
    let decode = |s: &str| -> Vec<u8> {
        use base64::Engine as _;
        let cleaned: String = s.chars().filter(|c| !c.is_whitespace()).collect();
        base64::engine::general_purpose::STANDARD
            .decode(cleaned.as_bytes())
            .unwrap_or_default()
    };
    let a = decode(before_b64);
    let b = decode(after_b64);
    if a == b {
        return (false, 0.0);
    }
    let maxlen = a.len().max(b.len()).max(1);
    let differing = a
        .iter()
        .zip(b.iter())
        .filter(|(x, y)| x != y)
        .count()
        + a.len().abs_diff(b.len());
    let ratio = differing as f64 / maxlen as f64;
    (ratio > 0.001, ratio)
}

fn vis_match_label(candidate: &str, query: &str) -> bool {
    let l = candidate.to_lowercase();
    query
        .to_lowercase()
        .split_whitespace()
        .all(|w| l.contains(w))
}

fn vis_status() -> String {
    let cdp_port_num = cdp_port(&Value::Null);
    let cdp_ok = svc_http_get(cdp_port_num as i64, "/json/version").is_some();
    let chrome_line = format!(
        "- Chrome CDP (port {}): {}",
        cdp_port_num,
        if cdp_ok { "connected" } else { "not reachable" }
    );
    let health = vis_health();
    let service_up = health.is_some();
    let asleep = health
        .as_ref()
        .and_then(|h| h.get("asleep"))
        .map(|v| v == &Value::Bool(true))
        .unwrap_or(false);
    let managed = health
        .as_ref()
        .and_then(|h| h.get("managed"))
        .map(|v| v == &Value::Bool(true))
        .unwrap_or(false);
    let service_line = if !service_up {
        "stopped (wakes on demand)".to_string()
    } else if asleep {
        "running, asleep (model unloaded; the next request reloads it)".to_string()
    } else {
        "running".to_string()
    };
    let idle_line = if service_up {
        let unload = health
            .as_ref()
            .and_then(|h| h.get("idle_unload_seconds"))
            .and_then(|v| v.as_i64())
            .unwrap_or(300);
        if managed {
            format!(
                "- Idle sleep: model unloaded after {}s idle; managed daemon never exits on its own",
                unload
            )
        } else {
            let exit_s = health
                .as_ref()
                .and_then(|h| h.get("idle_exit_seconds"))
                .and_then(|v| v.as_i64())
                .unwrap_or(1800);
            format!(
                "- Idle sleep: model unloaded after {}s idle; daemon exits after {}s idle and the next request restarts it",
                unload, exit_s
            )
        }
    } else {
        "- Idle sleep: default unload 300s / exit 1800s after the last request (never when managed)"
            .to_string()
    };
    let weights_ready = vis_weights_path().is_some();
    let sessions = vis_cache_store().lock().map(|g| g.len()).unwrap_or(0);
    let python_line = match vis_python() {
        Some((exe, version, source)) => {
            format!("- Python runtime: Python {} ({})", version, source)
                .replace(&exe, &exe)
        }
        None => "- Python runtime: not available to MCP (set SUPERAGENT_VISION_PYTHON)".to_string(),
    };
    let vp = vis_port();
    [
        "UI-DETR-1 Set-of-Mark (SoM) Vision Status:".to_string(),
        chrome_line,
        format!(
            "- Perception engines: dom (live DOM/AX, always available) + UI-DETR-1 ({})",
            if service_up { "running" } else { "stopped (auto-starts on demand)" }
        ),
        format!(
            "- UI-DETR-1 weights: {}",
            if weights_ready {
                "cached".to_string()
            } else {
                "missing (~510 MB; command='setup' offers the download)".to_string()
            }
        ),
        format!("- Vision daemon (port {}): {}", vp, service_line),
        idle_line,
        "- Model: racineai/UI-DETR-1 (~535MB RF-DETR Medium)".to_string(),
        "- Endpoints: /detect, /perceive (SoM tags), /diff (visual state verification)".to_string(),
        format!("- Cached Perception Sessions: {}", sessions),
        python_line,
    ]
    .join("\n")
}

fn vis_setup(download: bool) -> (String, bool) {
    let python = vis_python();
    let weights = vis_weights_path();
    let cache_dir = vis_cache_dir();
    let mut lines: Vec<String> = vec![
        "UI-DETR-1 visual model setup:".to_string(),
        format!(
            "- Python interpreter: {}",
            match &python {
                Some((exe, _, _)) => exe.clone(),
                None => "not found (install Python 3.10-3.13 or set SUPERAGENT_VISION_PYTHON)"
                    .to_string(),
            }
        ),
        format!(
            "- Weights: {}",
            match &weights {
                Some(p) => format!("ready at {}", p),
                None => "not downloaded (~510 MB, one-time)".to_string(),
            }
        ),
        format!("- Cache: {}", cache_dir),
    ];
    if weights.is_some() {
        lines.push("- Nothing to download; the daemon loads the model on the first ui-detr request.".to_string());
        return (lines.join("\n"), false);
    }
    if !download {
        lines.push(String::new());
        lines.push(vis_download_offer(Some("weights missing")));
        return (lines.join("\n"), false);
    }
    if python.is_none() {
        return (
            "No Python interpreter found for the vision daemon. Install Python 3.10-3.13 or run bun scripts/setup-vision-venv.ts, then retry."
                .to_string(),
            false,
        );
    }
    // Slice safety deviation: never silently download ~510 MB of weights from
    // inside the tool; direct the operator to the consent-gated setup script.
    lines.push(String::new());
    lines.push(vis_download_offer(Some("weights missing")));
    lines.push("- Slice host refuses in-tool weights download; run: bun scripts/setup-vision-venv.ts --download-model (shell) after user approval, then retry.".to_string());
    (lines.join("\n"), false)
}

pub(crate) fn execute_control_chrome_vision(args: &Value) -> (String, bool) {
    let command = args
        .get("command")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let mut payload = serde_json::json!({});
    if let Some(p) = args.get("payload") {
        if p.is_string() {
            match serde_json::from_str::<Value>(p.as_str().unwrap_or("")) {
                Ok(v) => payload = v,
                Err(_) => return ("'payload' must be a valid JSON string.".to_string(), false),
            }
        } else if p.is_object() {
            payload = p.clone();
        }
    }
    for key in ["agentId", "targetId", "transport", "delegateClientId", "delegateTabId", "connectionId"] {
        if payload.get(key).is_none() {
            if let Some(v) = args.get(key) {
                payload[key] = v.clone();
            }
        }
    }
    let engine_raw = payload
        .get("engine")
        .and_then(|v| v.as_str())
        .unwrap_or("auto")
        .to_lowercase();
    let engine: &str = if engine_raw == "dom" || engine_raw == "ui-detr" {
        match engine_raw.as_str() {
            "dom" => "dom",
            _ => "ui-detr",
        }
    } else {
        "auto"
    };
    let work = (|| -> Result<String, String> {
        match command.as_str() {
            "status" => Ok(vis_status()),
            "setup" => {
                let download = payload.get("download") == Some(&Value::Bool(true))
                    || args.get("download") == Some(&Value::Bool(true));
                Ok(vis_setup(download).0)
            }
            "perceive_page" | "parse_screenshot" => {
                if payload.get("transport").and_then(|v| v.as_str()) == Some("delegate") {
                    return Err("Delegate Chrome transport is not available in the slice host; use managed CDP.".to_string());
                }
                let threshold = payload
                    .get("threshold")
                    .and_then(|v| v.as_f64())
                    .unwrap_or(0.35);
                let (mut client, tid) = vis_pick_client(&payload)?;
                let (elements, used_engine, _shot) =
                    vis_perceive(&mut client, &tid, threshold, true, engine)?;
                let _ = &mut client;
                let engine_line = if used_engine == "dom" {
                    "engine: dom (live DOM/AX — real selectors, no model)"
                } else {
                    "engine: ui-detr (visual model fallback — canvas/visual-only page)"
                };
                Ok(format!(
                    "[Visual Page Perception - Set-of-Mark (SoM)] ({}):\nDetected {} Interactive UI Elements:\nTo interact with any element, use command='click_id' payload='{{\"id\": N}}' or command='type_id' payload='{{\"id\": N, \"text\": \"...\"}}'.\n\n{}",
                    engine_line,
                    elements.len(),
                    vis_format_elements(&elements)
                ))
            }
            "click_id" | "type_id" => {
                let id_opt = payload.get("id").and_then(|v| v.as_f64()).map(|n| n as i64);
                let text_opt = payload.get("text").and_then(|v| v.as_str()).map(|s| s.to_string());
                let (Some(id), is_type) = (id_opt, command == "type_id") else {
                    return Err(if command == "type_id" {
                        "type_id requires payload {\"id\": <number>, \"text\": \"...\"}. Run perceive_page first to get element IDs.".to_string()
                    } else {
                        "click_id requires payload {\"id\": <number>}. Run perceive_page first to get element IDs.".to_string()
                    });
                };
                if is_type && text_opt.is_none() {
                    return Err("type_id requires payload {\"id\": <number>, \"text\": \"...\"}. Run perceive_page first to get element IDs.".to_string());
                }
                let (mut client, tid) = vis_pick_client(&payload)?;
                if vis_cache_get(&tid).is_none() {
                    vis_perceive(&mut client, &tid, 0.35, true, "auto")?;
                }
                let cache = vis_cache_get(&tid).unwrap_or(Value::Null);
                let elements: Vec<Value> = cache
                    .get("elements")
                    .and_then(|v| v.as_array())
                    .cloned()
                    .unwrap_or_default();
                let cached_shot = cache
                    .get("screenshot")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let Some(el) = elements
                    .iter()
                    .find(|e| e.get("id").and_then(|v| v.as_i64()) == Some(id))
                    .cloned()
                else {
                    let available = elements
                        .iter()
                        .take(15)
                        .map(|e| {
                            format!(
                                "[{}] {}",
                                e.get("id").and_then(|v| v.as_i64()).unwrap_or(0),
                                e.get("label").and_then(|v| v.as_str()).unwrap_or("")
                            )
                        })
                        .collect::<Vec<_>>()
                        .join(", ");
                    return Err(format!(
                        "Element ID [{}] not found in perceived page. Available: {}. Run perceive_page to refresh.",
                        id,
                        if available.is_empty() { "(none)".to_string() } else { available }
                    ));
                };
                let (cx, cy) = vis_fresh_point(&mut client, &el, &cached_shot)?;
                vis_click_at(&mut client, cx, cy)?;
                let label = el.get("label").and_then(|v| v.as_str()).unwrap_or("").to_string();
                let text = el.get("text").and_then(|v| v.as_str()).unwrap_or("").to_string();
                let text_hint = if text.is_empty() {
                    String::new()
                } else {
                    format!(" (\"{}\")", text)
                };
                if is_type {
                    std::thread::sleep(std::time::Duration::from_millis(200));
                    let text_value = text_opt.unwrap_or_default();
                    client.call(
                        "Input.insertText",
                        serde_json::json!({"text": text_value}),
                    )?;
                    return Ok(format!(
                        "Clicked visual element [{}] {}{} at center ({}, {}) and typed {} char(s).",
                        id,
                        label,
                        text_hint,
                        vis_fmt_num(cx),
                        vis_fmt_num(cy),
                        utf16_len(&text_value)
                    ));
                }
                let mut diff_feedback = String::new();
                if payload.get("verify") == Some(&Value::Bool(true)) {
                    std::thread::sleep(std::time::Duration::from_millis(600));
                    if let Ok(new_shot) = vis_screenshot(&mut client) {
                        let (changed, ratio) = vis_diff(&cached_shot, &new_shot);
                        diff_feedback = format!(
                            " | Visual State Verification: {}",
                            if changed {
                                format!("CHANGED (UI responded, diff ratio {})", ratio)
                            } else {
                                "NO VISUAL CHANGE DETECTED".to_string()
                            }
                        );
                    }
                }
                Ok(format!(
                    "Clicked visual element [{}] {}{} at center ({}, {}){}.",
                    id,
                    label,
                    text_hint,
                    vis_fmt_num(cx),
                    vis_fmt_num(cy),
                    diff_feedback
                ))
            }
            "click_label" | "type_label" => {
                let label_q = payload
                    .get("label")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                if label_q.is_empty() {
                    return Err(format!(
                        "{}/type_label need payload {{\"label\": \"...\"}}.",
                        command
                    ));
                }
                if command == "type_label"
                    && payload.get("text").and_then(|v| v.as_str()).is_none()
                {
                    return Err(
                        "type_label need payload {\"label\": \"...\", \"text\": \"...\"}."
                            .to_string(),
                    );
                }
                let (mut client, tid) = vis_pick_client(&payload)?;
                let (elements, _used, _shot) =
                    vis_perceive(&mut client, &tid, 0.25, false, "auto")?;
                let mut matches: Vec<Value> = elements
                    .into_iter()
                    .filter(|e| {
                        let label = e.get("label").and_then(|v| v.as_str()).unwrap_or("");
                        let text = e.get("text").and_then(|v| v.as_str()).unwrap_or("");
                        vis_match_label(label, &label_q) || vis_match_label(text, &label_q)
                    })
                    .collect();
                if matches.is_empty() {
                    let available = vis_cache_get(&tid)
                        .and_then(|c| c.get("elements").and_then(|v| v.as_array()).cloned())
                        .unwrap_or_default()
                        .iter()
                        .take(20)
                        .map(|e| {
                            let label = e.get("label").and_then(|v| v.as_str()).unwrap_or("");
                            let text = e.get("text").and_then(|v| v.as_str()).unwrap_or("");
                            if text.is_empty() {
                                label.to_string()
                            } else {
                                format!("{}(\"{}\")", label, text)
                            }
                        })
                        .collect::<Vec<_>>()
                        .join(", ");
                    return Err(format!(
                        "No UI-DETR-1 element matches label/text \"{}\". Available: {}",
                        label_q,
                        if available.is_empty() { "(none)".to_string() } else { available }
                    ));
                }
                matches.sort_by(|a, b| {
                    let sa = a.get("score").and_then(|v| v.as_f64()).unwrap_or(0.0);
                    let sb = b.get("score").and_then(|v| v.as_f64()).unwrap_or(0.0);
                    sb.partial_cmp(&sa).unwrap_or(std::cmp::Ordering::Equal)
                });
                let el = matches[0].clone();
                let center: Vec<f64> = el
                    .get("center")
                    .and_then(|v| v.as_array())
                    .map(|a| a.iter().filter_map(|x| x.as_f64()).collect())
                    .unwrap_or_default();
                let (cx, cy) = if center.len() == 2 {
                    (center[0], center[1])
                } else {
                    (0.0, 0.0)
                };
                let label = el.get("label").and_then(|v| v.as_str()).unwrap_or("").to_string();
                let text = el.get("text").and_then(|v| v.as_str()).unwrap_or("").to_string();
                vis_click_at(&mut client, cx, cy)?;
                if command == "click_label" {
                    let text_hint = if text.is_empty() {
                        String::new()
                    } else {
                        format!(" (\"{}\")", text)
                    };
                    return Ok(format!(
                        "Clicked UI-DETR element {}{} at center ({}, {}).",
                        label,
                        text_hint,
                        vis_fmt_num(cx),
                        vis_fmt_num(cy)
                    ));
                }
                std::thread::sleep(std::time::Duration::from_millis(200));
                let typed = payload
                    .get("text")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                client.call(
                    "Input.insertText",
                    serde_json::json!({"text": typed}),
                )?;
                let label_hint = if text.is_empty() {
                    String::new()
                } else {
                    format!(" (\"{}\")", text)
                };
                Ok(format!(
                    "Clicked UI-DETR element {}{} at center ({}, {}) and typed {} char(s).",
                    label,
                    label_hint,
                    vis_fmt_num(cx),
                    vis_fmt_num(cy),
                    utf16_len(&typed)
                ))
            }
            "verify_visual_state" => {
                let (mut client, tid) = vis_pick_client(&payload)?;
                let Some(cache) = vis_cache_get(&tid) else {
                    return Err(
                        "No fresh agent-scoped perception for this tab. Run perceive_page with the same targetId/agentId."
                            .to_string(),
                    );
                };
                let cached_shot = cache
                    .get("screenshot")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let fresh = vis_screenshot(&mut client)?;
                let (changed, ratio) = vis_diff(&cached_shot, &fresh);
                let (elements, _used, _shot) =
                    vis_perceive(&mut client, &tid, 0.35, true, "auto")?;
                Ok(format!(
                    "[Visual State Verification Result]:\n- Page Changed: {}\n- Diff Pixel Ratio: {}\n- Current Active Elements: {}\n\n{}",
                    if changed { "YES" } else { "NO" },
                    ratio,
                    elements.len(),
                    vis_format_elements(&elements)
                ))
            }
            "audit_layout" => {
                let (mut client, tid) = vis_pick_client(&payload)?;
                let (elements, _used, _shot) =
                    vis_perceive(&mut client, &tid, 0.3, true, "auto")?;
                let box_of = |e: &Value| -> [f64; 4] {
                    let b: Vec<f64> = e
                        .get("box")
                        .and_then(|v| v.as_array())
                        .map(|a| a.iter().filter_map(|x| x.as_f64()).collect())
                        .unwrap_or_default();
                    if b.len() == 4 {
                        [b[0], b[1], b[2], b[3]]
                    } else {
                        [0.0, 0.0, 0.0, 0.0]
                    }
                };
                let id_of = |e: &Value| e.get("id").and_then(|v| v.as_i64()).unwrap_or(0);
                let label_of = |e: &Value| {
                    e.get("label").and_then(|v| v.as_str()).unwrap_or("").to_string()
                };
                let mut defects: Vec<String> = Vec::new();
                for i in 0..elements.len() {
                    for j in (i + 1)..elements.len() {
                        let a = &elements[i];
                        let b = &elements[j];
                        let (ba, bb) = (box_of(a), box_of(b));
                        let x_overlap =
                            (ba[2].min(bb[2]) - ba[0].max(bb[0])).max(0.0);
                        let y_overlap =
                            (ba[3].min(bb[3]) - ba[1].max(bb[1])).max(0.0);
                        let overlap_area = x_overlap * y_overlap;
                        let area_a = (ba[2] - ba[0]) * (ba[3] - ba[1]);
                        let area_b = (bb[2] - bb[0]) * (bb[3] - bb[1]);
                        let min_area = area_a.min(area_b);
                        if min_area > 0.0 && overlap_area / min_area > 0.4 {
                            defects.push(format!(
                                "- OVERLAP: [{}] {} overlaps with [{}] {} (overlap area: {}px, {}%). Potential click interception hazard.",
                                id_of(a),
                                label_of(a),
                                id_of(b),
                                label_of(b),
                                vis_fmt_num(overlap_area),
                                (overlap_area / min_area * 100.0).round() as i64
                            ));
                        }
                    }
                }
                for el in &elements {
                    let label = label_of(el);
                    let bb = box_of(el);
                    let (w, h) = (bb[2] - bb[0], bb[3] - bb[1]);
                    if ["button", "field", "link"].contains(&label.as_str()) && (w < 24.0 || h < 24.0) {
                        let text = el.get("text").and_then(|v| v.as_str()).unwrap_or("");
                        defects.push(format!(
                            "- SMALL TOUCH TARGET: [{}] {} \"{}\" is only {}x{}px (minimum recommended is 24x24px).",
                            id_of(el),
                            label,
                            text,
                            vis_fmt_num(w),
                            vis_fmt_num(h)
                        ));
                    }
                }
                for el in &elements {
                    let label = label_of(el);
                    let text = el.get("text").and_then(|v| v.as_str()).unwrap_or("");
                    if ["button", "link"].contains(&label.as_str()) && text.is_empty() {
                        let center: Vec<f64> = el
                            .get("center")
                            .and_then(|v| v.as_array())
                            .map(|a| a.iter().filter_map(|x| x.as_f64()).collect())
                            .unwrap_or_default();
                        let (cx, cy) = if center.len() == 2 {
                            (center[0], center[1])
                        } else {
                            (0.0, 0.0)
                        };
                        defects.push(format!(
                            "- UNLABELED ELEMENT: [{}] {} at ({}, {}) has no visible text or aria-label.",
                            id_of(el),
                            label,
                            vis_fmt_num(cx),
                            vis_fmt_num(cy)
                        ));
                    }
                }
                let summary = if defects.is_empty() {
                    "Zero layout anomalies detected (no overlaps, all click targets meet minimum dimensions).".to_string()
                } else {
                    format!(
                        "Detected {} Layout/Accessibility Anomalies:\n{}",
                        defects.len(),
                        defects.join("\n")
                    )
                };
                Ok(format!(
                    "[Visual Layout & Accessibility Audit]:\nTotal UI Elements Checked: {}\n\n{}",
                    elements.len(),
                    summary
                ))
            }
            _ => Err(format!(
                "Unknown vision command '{}'. Use perceive_page, click_id, type_id, verify_visual_state, audit_layout, click_label, type_label, status, or setup.",
                command
            )),
        }
    })();
    match work {
        Ok(s) => (s, false),
        Err(e) => (e, false),
    }
}

fn vis_code_failure(code: &str, message: &str) -> String {
    format!(
        "VISION_TO_CODE_FAILED [{}]: {}\n\nLocal prerequisites:\n- UI detection: `bun scripts/setup-vision-venv.ts --download-model` (one-time ~510 MB) or `python scripts/vision_server.py 8095`.\n- Text recognition: pinned PP-OCRv6 under `~/.superagent-r/models/pdf-ocr-v6` with the `pdf-ocr-rapid` venv.\n- Never retry in a loop; if a prerequisite is missing, report it to the user instead of downloading silently.",
        code,
        take_utf16(&message, 600)
    )
}

pub(crate) fn execute_vision_to_code(req: &TurnRequest, args: &Value) -> (String, bool) {
    let image_path_raw = args
        .get("imagePath")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    if image_path_raw.is_empty() {
        return (
            vis_code_failure("invalid_input", "imagePath is required."),
            false,
        );
    }
    let ws = Path::new(&req.workspace);
    let resolve_inside = |raw: &str| -> Option<PathBuf> {
        let candidate = if Path::new(raw).is_absolute() {
            PathBuf::from(raw)
        } else {
            ws.join(raw)
        };
        let canon_ws = std::fs::canonicalize(ws).ok()?;
        let canon = std::fs::canonicalize(&candidate).ok()?;
        if canon.starts_with(&canon_ws) {
            Some(canon)
        } else {
            None
        }
    };
    // outputPath validation mirrors TS (inside workspace, non-empty relative).
    if let Some(out) = args.get("outputPath").and_then(|v| v.as_str()) {
        let trimmed = out.trim();
        if !trimmed.is_empty() {
            let target = if Path::new(trimmed).is_absolute() {
                PathBuf::from(trimmed)
            } else {
                ws.join(trimmed)
            };
            let inside = target.starts_with(ws)
                && target.components().count() > ws.components().count();
            if !inside {
                return (
                    vis_code_failure(
                        "invalid_output_path",
                        "outputPath must stay inside the workspace directory.",
                    ),
                    false,
                );
            }
            if let Ok(meta) = std::fs::symlink_metadata(&target) {
                if meta.file_type().is_symlink() {
                    return (
                        vis_code_failure(
                            "invalid_output_path",
                            "outputPath must not be a symbolic link.",
                        ),
                        false,
                    );
                }
            }
        }
    }
    let ext_ok = {
        let lower = image_path_raw.to_lowercase();
        lower.ends_with(".png")
            || lower.ends_with(".jpg")
            || lower.ends_with(".jpeg")
            || lower.ends_with(".webp")
            || lower.ends_with(".bmp")
    };
    if !ext_ok {
        return (
            vis_code_failure(
                "invalid_input",
                "imagePath must be a png, jpg/jpeg, webp or bmp screenshot.",
            ),
            false,
        );
    }
    match resolve_inside(&image_path_raw) {
        None => {
            // Distinguish missing-inside vs outside for codes.
            let candidate = if Path::new(&image_path_raw).is_absolute() {
                PathBuf::from(&image_path_raw)
            } else {
                ws.join(&image_path_raw)
            };
            if candidate.exists() {
                return (
                    vis_code_failure(
                        "invalid_input",
                        "imagePath must stay inside the workspace directory.",
                    ),
                    false,
                );
            }
            return (
                vis_code_failure(
                    "invalid_input",
                    &format!("imagePath not found inside workspace: {}", image_path_raw),
                ),
                false,
            );
        }
        Some(_resolved) => {}
    }
    if vis_weights_path().is_none() {
        return (
            vis_code_failure(
                "vision_to_code_failed",
                "UI-DETR-1 weights are not downloaded (~510 MB one-time); run control_chrome_vision setup or bun scripts/setup-vision-venv.ts --download-model with user approval.",
            ),
            false,
        );
    }
    (
        vis_code_failure(
            "vision_to_code_failed",
            "Slice vision_to_code pipeline (UI-DETR + PP-OCR analysis) is not available in this host; detection weights are present but the analyzer is not ported.",
        ),
        false,
    )
}

pub(crate) fn execute_screenshot(req: &TurnRequest) -> (String, bool) {
    let ws = stu_normalize_path(&req.workspace);
    let dir = format!("{}/screenshots", ws.trim_end_matches('/'));
    let _ = std::fs::create_dir_all(&dir);
    let output_path = format!("{}/screenshot_{}.png", dir, svc_now_ms());
    #[cfg(windows)]
    {
        let ps = format!(
            "Add-Type -AssemblyName System.Windows.Forms,System.Drawing; $bounds = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds; $bmp = New-Object System.Drawing.Bitmap $bounds.Width, $bounds.Height; $graphics = [System.Drawing.Graphics]::FromImage($bmp); $graphics.CopyFromScreen($bounds.Location, [System.Drawing.Point]::Empty, $bounds.Size); $bmp.Save('{}'); $graphics.Dispose(); $bmp.Dispose();",
            output_path
        );
        match run_hidden_full(
            "powershell.exe",
            &["-Command".to_string(), ps],
            30000,
        ) {
            Some((true, _, _)) if Path::new(&output_path).is_file() => {
                (format!("Screenshot successfully captured: {}", output_path), false)
            }
            Some(_) => (
                format!(
                    "Failed to capture screenshot: powershell screenshot failed for {}",
                    output_path
                ),
                false,
            ),
            None => (
                "Failed to capture screenshot: powershell spawn failed or timed out".to_string(),
                false,
            ),
        }
    }
    #[cfg(target_os = "macos")]
    {
        match run_hidden_full("screencapture", &["-x".to_string(), output_path.clone()], 30000) {
            Some((status, _, _)) if status && Path::new(&output_path).is_file() => {
                (format!("Screenshot successfully captured: {}", output_path), false)
            }
            _ => ("Failed to capture screenshot: screencapture failed".to_string(), false),
        }
    }
    #[cfg(all(not(windows), not(target_os = "macos")))]
    {
        if let Some((status, _, _)) =
            run_hidden_full("scrot", &[output_path.clone()], 30000)
        {
            if status && Path::new(&output_path).is_file() {
                return (format!("Screenshot successfully captured: {}", output_path), false);
            }
        }
        if let Some((status, _, _)) = run_hidden_full(
            "gnome-screenshot",
            &["-f".to_string(), output_path.clone()],
            30000,
        ) {
            if status && Path::new(&output_path).is_file() {
                return (format!("Screenshot successfully captured: {}", output_path), false);
            }
        }
        if cfg!(target_os = "linux") {
            (
                "Failed to capture screenshot on Linux: scrot or gnome-screenshot must be installed."
                    .to_string(),
                false,
            )
        } else {
            let platform = std::env::consts::OS;
            (
                format!("Screenshot tool is not supported on platform: {}", platform),
                false,
            )
        }
    }
}

pub(crate) const NO_BROWSER_CONTROL_CONNECTION_MSG: &str = "No active browser control connection. The Superagent Chrome Extension must be installed and connected on the target Chrome browser. Ensure `superagent --server` is running and the extension is active.";

pub(crate) const NO_BROWSER_CONNECTION_MSG: &str = "No active browser connection. The Superagent Chrome Extension must be installed and connected on the target Chrome browser. Ensure `superagent --server` is running and the extension is active.";

pub(crate) fn execute_get_active_browser_tabs() -> (String, bool) {
    (NO_BROWSER_CONTROL_CONNECTION_MSG.to_string(), false)
}

pub(crate) fn execute_extract_page_content_markdown() -> (String, bool) {
    (NO_BROWSER_CONTROL_CONNECTION_MSG.to_string(), false)
}

pub(crate) fn execute_capture_tab_fullpage_pdf() -> (String, bool) {
    (NO_BROWSER_CONTROL_CONNECTION_MSG.to_string(), false)
}

pub(crate) fn execute_manage_browser_cookies_storage() -> (String, bool) {
    (NO_BROWSER_CONNECTION_MSG.to_string(), false)
}

pub(crate) fn execute_set_browser_emulation() -> (String, bool) {
    (NO_BROWSER_CONNECTION_MSG.to_string(), false)
}

pub(crate) fn execute_set_network_conditions() -> (String, bool) {
    (NO_BROWSER_CONNECTION_MSG.to_string(), false)
}

pub(crate) fn execute_get_browser_console_logs() -> (String, bool) {
    (NO_BROWSER_CONNECTION_MSG.to_string(), false)
}

pub(crate) fn execute_get_browser_network_logs() -> (String, bool) {
    (NO_BROWSER_CONNECTION_MSG.to_string(), false)
}

pub(crate) fn execute_chrome_extension_status() -> (String, bool) {
    let text = [
        "### Legacy Remote Chrome Bridge (compatibility) Status",
        "**Status**: 🔴 Disconnected",
        "**Bridge Port**: 9223 (WebSocket Server Listening)",
        "\n**Troubleshooting (for Remote Control mode):**",
        "1. The old Remote Chrome extension package was removed from this repository; do not reinstall it.",
        "2. For supported browser automation, pair `chrome-extension-delegate/` and use `control_chrome_cdp` with `transport:delegate` (separate authenticated bridge on port 17341).",
    ]
    .join("\n");
    (text, false)
}

fn bookmarks_traverse(
    node: &Value,
    folder_name: &str,
    query_lower: &str,
    has_query: bool,
    out: &mut Vec<(String, String, String)>,
) {
    let node_type = node.get("type").and_then(|v| v.as_str()).unwrap_or("");
    let url = node.get("url").and_then(|v| v.as_str()).unwrap_or("");
    if node_type == "url" && !url.is_empty() {
        let title = node
            .get("name")
            .and_then(|v| v.as_str())
            .unwrap_or("Untitled")
            .to_string();
        if !has_query
            || title.to_lowercase().contains(query_lower)
            || url.to_lowercase().contains(query_lower)
        {
            out.push((title, url.to_string(), folder_name.to_string()));
        }
        return;
    }
    let children = node.get("children").and_then(|v| v.as_array());
    if node_type == "folder" || children.is_some() {
        let name_owned = node
            .get("name")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .unwrap_or(folder_name)
            .to_string();
        if let Some(children) = children {
            for child in children {
                bookmarks_traverse(child, &name_owned, query_lower, has_query, out);
            }
        }
    }
}

pub(crate) fn execute_manage_chrome_bookmarks(args: &Value) -> (String, bool) {
    let profile_name = match args.get("profileName") {
        Some(Value::String(s)) if !s.is_empty() => s.clone(),
        _ => "Default".to_string(),
    };
    let root_path = args
        .get("userDataPath")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string())
        .unwrap_or_else(chrome_user_data_path);
    let search_query = args
        .get("searchQuery")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let bookmarks_path = format!(
        "{}/{}/Bookmarks",
        root_path.trim_end_matches('/'),
        profile_name
    );
    let fail = |e: String| {
        (
            format!(
                "Failed to read bookmarks for profile `{}`: {}. Ensure profile directory exists at `{}`.",
                profile_name, e, bookmarks_path
            ),
            true,
        )
    };
    let content = match std::fs::read_to_string(&bookmarks_path) {
        Ok(c) => c,
        Err(e) => return fail(e.to_string()),
    };
    let json: Value = match serde_json::from_str(&content) {
        Ok(v) => v,
        Err(e) => return fail(e.to_string()),
    };
    let has_query = !search_query.is_empty();
    let query_lower = search_query.to_lowercase();
    let mut results: Vec<(String, String, String)> = Vec::new();
    if let Some(roots) = json.get("roots").and_then(|v| v.as_object()) {
        for (key, root_node) in roots {
            bookmarks_traverse(root_node, key, &query_lower, has_query, &mut results);
        }
    }
    if results.is_empty() {
        return (
            format!(
                "No bookmarks found{} in profile `{}`.",
                if search_query.is_empty() {
                    String::new()
                } else {
                    format!(" matching query `{}`", search_query)
                },
                profile_name
            ),
            false,
        );
    }
    let mut lines: Vec<String> = vec![
        format!(
            "### Chrome Bookmarks Found ({}) - Profile `{}`",
            results.len(),
            profile_name
        ),
    ];
    if has_query {
        let mut filtered = String::from("*Filtered by query: ");
        filtered.push('"');
        filtered.push_str(&search_query);
        filtered.push('"');
        filtered.push_str("*\n");
        lines.push(filtered);
    } else {
        lines.push("\n".to_string());
    }
    lines.push("| Title | Folder | URL |".to_string());
    lines.push("| --- | --- | --- |".to_string());
    for (title, url, folder) in results.iter().take(50) {
        lines.push(format!(
            "| **{}** | `{}` | [{}]({}) |",
            title.replace('|', "\\|"),
            folder,
            url,
            url
        ));
    }
    if results.len() > 50 {
        lines.push(format!(
            "\n*... and {} more bookmarks.*",
            results.len() - 50
        ));
    }
    (lines.join("\n"), false)
}

fn chrome_pid_matches_debug_port(pid: u32, port: u16) -> bool {
    let needle = format!("--remote-debugging-port={}", port);
    #[cfg(windows)]
    {
        let script = format!(
            "(Get-CimInstance Win32_Process -Filter \"ProcessId={}\").CommandLine",
            pid
        );
        match run_ps_encoded(&script, 15000) {
            Ok(out) => {
                let cmd = out.trim().to_lowercase();
                cmd.contains("chrome") && cmd.contains(&needle)
            }
            Err(_) => false,
        }
    }
    #[cfg(not(windows))]
    {
        match hidden_command("ps")
            .args(["-p", &pid.to_string(), "-o", "command="])
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::null())
            .output()
        {
            Ok(out) => {
                let cmd = String::from_utf8_lossy(&out.stdout).to_lowercase();
                cmd.contains("chrome") && cmd.contains(&needle)
            }
            Err(_) => false,
        }
    }
}

fn chrome_pid_alive(pid: u32) -> bool {
    #[cfg(windows)]
    {
        let out = hidden_command("tasklist")
            .args(["/FI", &format!("PID eq {}", pid)])
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::null())
            .output();
        match out {
            Ok(o) => String::from_utf8_lossy(&o.stdout).contains(&pid.to_string()),
            Err(_) => false,
        }
    }
    #[cfg(not(windows))]
    {
        hidden_command("kill")
            .args(["-0", &pid.to_string()])
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .map(|s| s.success())
            .unwrap_or(false)
    }
}

fn chrome_kill_pid(pid: u32, force: bool) {
    #[cfg(windows)]
    {
        let mut cmd = hidden_command("taskkill");
        if force {
            cmd.arg("/F");
        }
        let _ = cmd
            .args(["/PID", &pid.to_string()])
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status();
    }
    #[cfg(not(windows))]
    {
        let sig = if force { "-9" } else { "-TERM" };
        let _ = hidden_command("kill")
            .args([sig, &pid.to_string()])
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status();
    }
}

pub(crate) fn execute_stop_browser_runtime(
    req: &TurnRequest,
    tc: &ToolCallAccum,
    args: &Value,
    description: &str,
) -> (String, bool) {
    let port: i64 = args
        .get("port")
        .and_then(|v| v.as_i64().or_else(|| v.as_f64().map(|f| f.trunc() as i64)))
        .filter(|p| *p > 0 && *p <= 65535)
        .unwrap_or(9222);
    let port_u16 = port as u16;
    let Some(pid) = cdp_listening_pid(port_u16) else {
        return (
            format!(
                "Could not stop browser on port {}: No tracked browser instance found on port {}. Refusing to kill unverified processes.",
                port, port
            ),
            false,
        );
    };
    if !chrome_pid_matches_debug_port(pid, port_u16) {
        return (
            format!(
                "Could not stop browser on port {}: No verifiable owned process identity for PID {}; refusing termination.",
                port, pid
            ),
            false,
        );
    }
    let mode = yolo_mode();
    let allowed = session_granted(&req.session_id) || mode == "full" || mode == "scoped";
    if !allowed && !ask_permission(req, tc, args, description, false) {
        return ("Permission denied by user".to_string(), true);
    }
    let _lifecycle_guard = cdp_coord_acquire_cross_process_lock(&format!("browser_runtime_{port_u16}"), 2_000)
        .map_err(|e| format!("Could not stop browser on port {port}: {e}"));
    let Ok(_guard) = _lifecycle_guard else {
        return (_lifecycle_guard.err().unwrap_or_default(), true);
    };
    chrome_kill_pid(pid, false);
    let deadline = std::time::Instant::now() + std::time::Duration::from_millis(3000);
    let mut exited = false;
    while std::time::Instant::now() < deadline {
        if !chrome_pid_alive(pid) {
            exited = true;
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(150));
    }
    let reg_path = Path::new(&current_config().config_dir).join("process-registry-v1.json");
    if !exited {
        if !chrome_pid_matches_debug_port(pid, port_u16) {
            return (
                format!(
                    "Could not stop browser on port {}: PID identity unverified after grace period; refusing force kill.",
                    port
                ),
                false,
            );
        }
        chrome_kill_pid(pid, true);
        let _ = record_browser_supervisor_exit(&reg_path, port_u16, pid, 137, "SIGKILL", now_ms_i64());
        return (
            format!(
                "Stopped browser on port {}: Browser process (PID {}) force-terminated after 3000ms.",
                port, pid
            ),
            false,
        );
    }
    let _ = record_browser_supervisor_exit(&reg_path, port_u16, pid, 0, "SIGTERM", now_ms_i64());
    (
        format!(
            "Stopped browser on port {}: Browser process (PID {}) terminated gracefully.",
            port, pid
        ),
        false,
    )
}

/// Monotonic terminal update for `<config_dir>/process-registry-v1.json`
/// matching `ProcessRegistry.reconcileRecordPair` (`processRegistry.ts:281-305`).
fn record_browser_supervisor_exit(
    registry_path: &Path,
    port: u16,
    pid: u32,
    exit_code: i64,
    signal: &str,
    now_ms: i64,
) -> bool {
    let Ok(raw) = std::fs::read_to_string(registry_path) else {
        return false;
    };
    let Ok(mut parsed) = serde_json::from_str::<Value>(&raw) else {
        return false;
    };
    if parsed.get("version").and_then(|v| v.as_i64()) != Some(1) {
        return false;
    }
    let port_flag = format!("--remote-debugging-port={port}");
    let mut changed = false;
    if let Some(records) = parsed.get_mut("records").and_then(|v| v.as_array_mut()) {
        for rec in records.iter_mut() {
            let state = rec.get("state").and_then(|v| v.as_str()).unwrap_or("");
            // Monotonic terminal invariant: never overwrite an already-terminal state.
            if matches!(state, "exited" | "failed" | "terminated") {
                continue;
            }
            let pid_match = rec.get("pid").and_then(|v| v.as_u64()) == Some(pid as u64);
            let port_match = rec
                .get("sanitizedArgs")
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|a| a.as_str())
                        .any(|a| a == port_flag || a.contains(&port_flag))
                })
                .unwrap_or(false);
            if pid_match && port_match {
                if let Some(obj) = rec.as_object_mut() {
                    let final_state = if signal == "SIGKILL" { "terminated" } else { "exited" };
                    obj.insert("state".to_string(), Value::String(final_state.to_string()));
                    obj.insert("exitCode".to_string(), Value::from(exit_code));
                    obj.insert("signal".to_string(), Value::String(signal.to_string()));
                    obj.insert("exitedAt".to_string(), Value::from(now_ms));
                    obj.insert("updatedAt".to_string(), Value::from(now_ms));
                    obj.insert(
                        "terminalObservation".to_string(),
                        serde_json::json!({
                            "observedAt": now_ms,
                            "exitCode": exit_code,
                            "signal": signal,
                            "source": "sa-core.stop_browser_runtime"
                        }),
                    );
                    changed = true;
                }
            }
        }
    }
    if !changed {
        return false;
    }
    if let Some(root) = parsed.as_object_mut() {
        root.insert("updatedAt".to_string(), Value::from(now_ms));
    }
    let tmp = registry_path.with_extension(format!("tmp.{}", std::process::id()));
    let Ok(bytes) = serde_json::to_string_pretty(&parsed) else {
        return false;
    };
    if std::fs::write(&tmp, bytes).is_ok() {
        if std::fs::rename(&tmp, registry_path).is_err() {
            let _ = std::fs::remove_file(&tmp);
            return false;
        }
        return true;
    }
    false
}

#[cfg(test)]
mod cdp_auto_launch_tests {
    use super::{
        cdp_archive_append_line, cdp_archive_flush, cdp_auto_launch_allowed,
        cdp_highlight_rect_json, cdp_http_get_json, cdp_screenshot_attachment_requested,
        cdp_snapshot_get, cdp_snapshot_store_set, cdp_term_lock_acquire_at,
        cdp_term_lock_path, cdp_term_lock_release_at, parse_etime_seconds,
        parse_proc_start_time_ms, process_start_time_ms, CDP_PORT_CLOSED_MSG,
    };

    #[test]
    fn auto_launch_is_guarded_in_tests_and_not_used_for_other_ports() {
        assert!(!cdp_auto_launch_allowed(9222));
        assert!(!cdp_auto_launch_allowed(9223));
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        drop(listener);
        let error = cdp_http_get_json(port, "/json/version").unwrap_err();
        assert_eq!(error, CDP_PORT_CLOSED_MSG);
    }

    #[cfg(windows)]
    #[test]
    fn process_start_time_is_available_for_current_process() {
        let start = process_start_time_ms(std::process::id())
            .expect("current process start time should be queryable");
        assert!(start > 0);
        assert!(start <= crate::rune_natives::now_ms_i64() + 1000);
    }

    #[test]
    fn snapshots_are_scoped_by_port() {
        let target = format!("u135_scope_{}", std::process::id());
        cdp_snapshot_store_set(9322, &target, vec![serde_json::json!({"marker": "port-a"})]);
        cdp_snapshot_store_set(9323, &target, vec![serde_json::json!({"marker": "port-b"})]);
        assert_eq!(
            cdp_snapshot_get(9322, &target).unwrap()[0]["marker"],
            "port-a"
        );
        assert_eq!(
            cdp_snapshot_get(9323, &target).unwrap()[0]["marker"],
            "port-b"
        );
        cdp_snapshot_store_set(9322, &target, vec![serde_json::json!({"marker": "port-a2"})]);
        assert_eq!(
            cdp_snapshot_get(9322, &target).unwrap()[0]["marker"],
            "port-a2"
        );
        assert_eq!(
            cdp_snapshot_get(9323, &target).unwrap()[0]["marker"],
            "port-b"
        );
        // Agent-scoped snapshots must stay isolated on the same port and target.
        super::cdp_snapshot_store_set_scoped(
            9322,
            &target,
            Some("agent-a"),
            vec![serde_json::json!({"marker": "agent-a"})],
        );
        super::cdp_snapshot_store_set_scoped(
            9322,
            &target,
            Some("agent-b"),
            vec![serde_json::json!({"marker": "agent-b"})],
        );
        assert_eq!(
            super::cdp_snapshot_get_scoped(9322, &target, Some("agent-a")).unwrap()[0]["marker"],
            "agent-a"
        );
        assert_eq!(
            super::cdp_snapshot_get_scoped(9322, &target, Some("agent-b")).unwrap()[0]["marker"],
            "agent-b"
        );
    }

    #[test]
    fn highlight_rect_json_preserves_ts_key_order() {
        let rect = serde_json::json!({"height": 40, "width": 30, "y": 20, "x": 10});
        assert_eq!(
            cdp_highlight_rect_json(&rect),
            "{\"x\":10,\"y\":20,\"width\":30,\"height\":40}"
        );
    }

    #[test]
    fn archive_async_writer_preserves_order_and_flushes() {
        let dir = std::env::temp_dir().join(format!("sa-u175-queue-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let dir_s = dir.to_string_lossy().replace('\\', "/");
        for i in 0..50 {
            cdp_archive_append_line(&dir_s, "transcript.jsonl", &serde_json::json!({"i": i}));
        }
        cdp_archive_flush();
        let text = std::fs::read_to_string(dir.join("transcript.jsonl")).unwrap();
        let lines: Vec<&str> = text.lines().collect();
        assert_eq!(lines.len(), 50);
        assert_eq!(lines[0], "{\"i\":0}");
        assert_eq!(lines[49], "{\"i\":49}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn screenshot_attachment_flag_matches_ts_truthy_fields() {
        let on = |key: &str| {
            if key == "screenshot" {
                serde_json::json!(true)
            } else {
                serde_json::Value::Null
            }
        };
        assert!(cdp_screenshot_attachment_requested(&on));
        let off = |_key: &str| serde_json::Value::Null;
        assert!(!cdp_screenshot_attachment_requested(&off));
        let auto = |key: &str| {
            if key == "autoScreenshot" {
                serde_json::json!(true)
            } else {
                serde_json::Value::Null
            }
        };
        assert!(cdp_screenshot_attachment_requested(&auto));
    }

    #[test]
    fn unix_process_start_time_parsers_match_proc_and_ps_formats() {
        let mut fields = vec!["S".to_string()];
        fields.extend((0..18).map(|i| i.to_string()));
        fields.push("100".to_string());
        let stat = format!("123 (chrome --type=renderer) {}", fields.join(" "));
        assert_eq!(parse_proc_start_time_ms(&stat, 1000), Some(1_001_000));
        assert_eq!(parse_etime_seconds("01:02"), Some(62));
        assert_eq!(parse_etime_seconds("02:03:04"), Some(7_384));
        assert_eq!(parse_etime_seconds("1-02:03:04"), Some(93_784));
        assert_eq!(parse_etime_seconds(""), None);
    }

    #[test]
    fn terminal_writer_lock_is_exclusive_and_releasable() {
        let dir = std::env::temp_dir().join(format!("sa-u174-term-lock-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = cdp_term_lock_path(&dir.to_string_lossy(), "port9222:target-1");
        assert!(cdp_term_lock_acquire_at(&path).is_ok());
        assert!(cdp_term_lock_acquire_at(&path).is_err());
        cdp_term_lock_release_at(&path);
        assert!(cdp_term_lock_acquire_at(&path).is_ok());
        cdp_term_lock_release_at(&path);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn persistent_pool_reuses_socket_and_pumps_idle_events() {
        use super::{
            cdp_connect, cdp_debug_captures, cdp_ensure_pool_pump, cdp_file_chooser_set_armed,
            cdp_file_chooser_take, cdp_pool_evict, cdp_pool_take, CdpCaptureState,
        };
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::sync::Arc;

        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let accepts = Arc::new(AtomicUsize::new(0));
        let accepts_srv = accepts.clone();
        let (push_tx, push_rx) = std::sync::mpsc::channel::<()>();
        let (done_tx, done_rx) = std::sync::mpsc::channel::<()>();

        let srv = std::thread::spawn(move || {
            let (stream, _) = listener.accept().unwrap();
            accepts_srv.fetch_add(1, Ordering::SeqCst);
            let mut ws = tungstenite::accept(stream).unwrap();
            // Answer Page.enable then push idle console + fileChooserOpened events.
            push_rx.recv().unwrap();
            let console_ev = serde_json::json!({
                "method": "Runtime.consoleAPICalled",
                "params": {"type": "log", "args": [{"type": "string", "value": "idle-msg"}]}
            })
            .to_string();
            ws.send(tungstenite::Message::Text(console_ev.into())).unwrap();
            let chooser_ev = serde_json::json!({
                "method": "Page.fileChooserOpened",
                "params": {"frameId": "f1", "mode": "selectSingle", "backendNodeId": 42}
            })
            .to_string();
            ws.send(tungstenite::Message::Text(chooser_ev.into())).unwrap();
            let _ = done_rx.recv();
            let _ = ws.close(None);
        });

        let tid = format!("pool_tid_{}", std::process::id());
        let ws_url = format!("ws://127.0.0.1:{port}/devtools/page/{tid}");
        cdp_debug_captures().lock().unwrap().insert(
            tid.clone(),
            CdpCaptureState {
                active: true,
                events: Vec::new(),
                requests: std::collections::HashMap::new(),
            },
        );
        cdp_file_chooser_set_armed(&tid, true);
        cdp_ensure_pool_pump();

        // First connection goes into the pool on drop.
        {
            let mut client = cdp_connect(&ws_url).unwrap();
            client.port = port;
            client.target_id = tid.clone();
            client.pooled = true;
        }
        // Re-acquiring from the pool must reuse the exact same WebSocket (1 accept).
        {
            let reused = cdp_pool_take(port, &tid, &ws_url);
            assert!(reused.is_some(), "pooled CDP socket should be reused");
            assert_eq!(accepts.load(Ordering::SeqCst), 1);
        }
        // While idle, trigger server-pushed events; pool pump must capture both.
        push_tx.send(()).unwrap();
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(3);
        let mut got_console = false;
        let mut got_chooser = false;
        while std::time::Instant::now() < deadline && !(got_console && got_chooser) {
            if !got_console {
                let cap = cdp_debug_captures().lock().unwrap();
                if let Some(st) = cap.get(&tid) {
                    got_console = st
                        .events
                        .iter()
                        .any(|e| e["kind"] == "console" && e.to_string().contains("idle-msg"));
                }
            }
            if !got_chooser {
                if let Some(ev) = cdp_file_chooser_take(&tid) {
                    assert_eq!(ev.backend_node_id, Some(42));
                    assert_eq!(ev.frame_id.as_deref(), Some("f1"));
                    assert_eq!(ev.mode.as_deref(), Some("selectSingle"));
                    got_chooser = true;
                }
            }
            if !(got_console && got_chooser) {
                std::thread::sleep(std::time::Duration::from_millis(40));
            }
        }
        assert!(got_console, "pool pump should capture idle Runtime.consoleAPICalled");
        assert!(got_chooser, "pool pump should capture idle Page.fileChooserOpened");

        cdp_pool_evict(port, &tid);
        cdp_debug_captures().lock().unwrap().remove(&tid);
        let _ = done_tx.send(());
        srv.join().unwrap();
    }

    #[test]
    fn frame_actions_respect_paused_coordinator_lease() {
        use super::{cdp_coord_assert_frame_allowed, cdp_coord_key, cdp_coord_lock, cdp_coord_save};
        let port = 9444u16;
        let tid = format!("u168_frame_{}", std::process::id());
        let key = cdp_coord_key(port, &tid);
        assert!(cdp_coord_assert_frame_allowed(port, &tid, None, None).is_ok());
        let session = serde_json::json!({
            "key": key,
            "port": port,
            "targetId": tid,
            "agentId": "owner-1",
            "tokenHash": "deadbeef",
            "expiresAt": crate::rune_natives::now_ms_i64() + 60_000,
            "paused": true,
            "participants": [{"agentId": "owner-1", "role": "owner"}],
        });
        {
            let _g = cdp_coord_lock().lock().unwrap();
            cdp_coord_save(&session).unwrap();
        }
        let err = cdp_coord_assert_frame_allowed(port, &tid, None, None).unwrap_err();
        assert!(err.contains("paused"), "{err}");
        let _ = std::fs::remove_file(super::cdp_coord_file(&key));
    }

    #[test]
    fn multi_actor_cursors_have_distinct_ids_colors_and_positions() {
        use super::{
            cdp_cursor_color, cdp_cursor_dom_id, cdp_cursor_get_for, cdp_cursor_overlay_js,
            cdp_cursor_set_for,
        };
        assert_eq!(cdp_cursor_dom_id("legacy"), "__superagent_virtual_cursor__");
        assert_eq!(cdp_cursor_color("legacy"), "#1d4ed8");
        assert_eq!(
            cdp_cursor_dom_id("agent a/1"),
            "__superagent_virtual_cursor__agent%20a%2F1"
        );
        let c1 = cdp_cursor_color("agent-alpha");
        let c2 = cdp_cursor_color("agent-alpha");
        let c3 = cdp_cursor_color("agent-beta");
        assert_eq!(c1, c2);
        assert!(super::CDP_CURSOR_COLORS.contains(&c1));
        assert!(super::CDP_CURSOR_COLORS.contains(&c3));

        let js = cdp_cursor_overlay_js("Alpha Agent", "agent-alpha");
        assert!(js.contains("__superagent_virtual_cursor__agent-alpha"));
        assert!(js.contains(c1));
        assert!(js.contains("data-superagent-cursor-avatar"));
        assert!(js.contains("\"AA\""));

        let tid = format!("u154_tab_{}", std::process::id());
        cdp_cursor_set_for(&tid, "agent-alpha", (12.0, 34.0));
        cdp_cursor_set_for(&tid, "agent-beta", (56.0, 78.0));
        assert_eq!(cdp_cursor_get_for(&tid, "agent-alpha"), (12.0, 34.0));
        assert_eq!(cdp_cursor_get_for(&tid, "agent-beta"), (56.0, 78.0));
        assert_eq!(cdp_cursor_get_for(&tid, "legacy"), (400.0, 300.0));
    }

    #[test]
    fn click_highlight_check_and_transition_diff_work() {
        use super::{cdp_check_highlight_rect_value, cdp_diff_dom_transition};
        let ok_val = serde_json::json!({
            "ok": true,
            "rect": { "x": 10.0, "y": 20.0, "width": 100.0, "height": 40.0 }
        });
        let rect = cdp_check_highlight_rect_value(&ok_val, None, None).unwrap();
        assert!(cdp_check_highlight_rect_value(&ok_val, Some(&rect), Some((60.0, 40.0))).is_ok());

        let drifted = serde_json::json!({
            "ok": true,
            "rect": { "x": 20.0, "y": 20.0, "width": 100.0, "height": 40.0 }
        });
        assert!(cdp_check_highlight_rect_value(&drifted, Some(&rect), None)
            .unwrap_err()
            .contains("geometry changed"));
        assert!(cdp_check_highlight_rect_value(&ok_val, Some(&rect), Some((70.0, 40.0)))
            .unwrap_err()
            .contains("moved away"));

        let before = serde_json::json!({
            "url": "https://example.test/list",
            "pathname": "/list",
            "search": "",
            "viewMode": "table_list_view",
            "hasModal": false,
            "hasDrawer": false,
            "hasForm": false,
            "hasTable": true,
            "tableRowsCount": 3,
            "formInputsCount": 0,
            "alerts": [],
            "formFields": []
        });
        let after = serde_json::json!({
            "url": "https://example.test/list",
            "pathname": "/list",
            "search": "",
            "viewMode": "table_list_view",
            "hasModal": true,
            "modalTitle": "Confirm",
            "hasDrawer": false,
            "hasForm": false,
            "hasTable": true,
            "tableRowsCount": 3,
            "formInputsCount": 0,
            "alerts": [],
            "formFields": []
        });
        let summary = cdp_diff_dom_transition("u133-no-dialogs", 0, &before, &after);
        assert!(summary.contains("MODAL_DIALOG"), "{summary}");
        assert!(summary.contains("Confirm"), "{summary}");
    }

    #[test]
    fn workspace_extractors_match_ts_fields_and_all_sheets() {
        let sheets_true = super::ws_sheets_js(true);
        let sheets_false = super::ws_sheets_js(false);
        assert!(sheets_true.contains("const shouldReadAllSheets = true;"));
        assert!(sheets_false.contains("const shouldReadAllSheets = false;"));
        assert!(!sheets_true.contains("__SA_ALL_SHEETS_BOOL__"));
        assert!(sheets_true.contains("mergedRanges"));
        assert!(sheets_true.contains("sheetTabs"));
        assert!(super::WS_SLIDES_JS.contains("verificationScopes"));
        assert!(super::WS_DOCS_JS.contains("binaryReference"));
        assert!(super::WS_DRIVE_JS.contains("reachedEnd"));
        assert!(super::WS_FORMS_JS.contains("formMode"));
        assert!(super::WS_FORMS_JS.contains("options"));
    }

    #[test]
    fn cursor_presence_publish_read_ttl_and_remove() {
        let dir = std::env::temp_dir().join(format!("sa_cp_u172_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::env::set_var("SUPERAGENT_CDP_SESSION_DIR", &dir);
        let generation = "11111111-2222-3333-4444-555555555555";
        let now = crate::rune_natives::now_ms_i64();
        let event = serde_json::json!({
            "port": 9222,
            "targetId": "tab_abc",
            "actorId": "agent-1",
            "generation": generation,
            "kind": "click",
            "at": now,
            "x": 120.5,
            "y": 44.0,
        });
        super::cdp_cursor_presence_publish(&event).unwrap();
        let sessions = vec![serde_json::json!({
            "port": 9222,
            "targetId": "tab_abc",
            "generation": generation,
            "participants": [{"agentId": "agent-1", "role": "owner"}],
        })];
        let live = super::cdp_cursor_presence_read(&sessions, now);
        assert_eq!(live.len(), 1);
        assert_eq!(live[0]["kind"], "click");
        // Expired >30s ago must be filtered out.
        assert!(super::cdp_cursor_presence_read(&sessions, now + 35_000).is_empty());
        super::cdp_cursor_presence_remove(9222, "tab_abc", "agent-1");
        assert!(super::cdp_cursor_presence_read(&sessions, now).is_empty());
        std::env::remove_var("SUPERAGENT_CDP_SESSION_DIR");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn tab_indicator_js_and_cross_process_lock_work() {
        let show = super::build_cdp_tab_indicator_js("show", crate::rune_natives::now_ms_i64() + 60_000);
        assert!(show.contains("SuperAgent Working..."));
        assert!(show.contains(super::CDP_TAB_PREFIX));
        assert!(show.contains(super::CDP_PILL_HOST_ID));
        let hide = super::build_cdp_tab_indicator_js("hide", 0);
        assert!(hide.contains("\"hide\""));

        let dir = std::env::temp_dir().join(format!("sa_lock_u172_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::env::set_var("SUPERAGENT_CDP_SESSION_DIR", &dir);
        let key = "test_key_u172";
        {
            let guard = super::cdp_coord_acquire_cross_process_lock(key, 500).unwrap();
            assert!(guard.lock_dir.is_dir());
            assert!(super::cdp_coord_acquire_cross_process_lock(key, 60).is_err());
        }
        assert!(!dir.join("locks").join(format!("{key}.lock")).exists());
        std::env::remove_var("SUPERAGENT_CDP_SESSION_DIR");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn browser_supervisor_registry_lookup_matches_pid_and_port() {
        let dir = std::env::temp_dir().join(format!("sa_brow_reg_u163_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let reg = dir.join("process-registry-v1.json");
        let data = serde_json::json!({
            "version": 1,
            "updatedAt": 1,
            "runtimeGeneration": "g1",
            "records": [
                {
                    "recordId": "sp_proc_exited",
                    "pid": 4242,
                    "component": "browser-runtime",
                    "state": "exited",
                    "sanitizedArgs": ["--remote-debugging-port=9222"]
                },
                {
                    "recordId": "sp_proc_active_9223",
                    "pid": 5151,
                    "component": "chrome-browser",
                    "state": "running",
                    "sanitizedArgs": ["--remote-debugging-port=9223"]
                }
            ]
        });
        std::fs::write(&reg, data.to_string()).unwrap();
        assert!(super::lookup_browser_supervisor_record(&reg, 9222, Some(4242)).is_none());
        let found = super::lookup_browser_supervisor_record(&reg, 9223, None).unwrap();
        assert_eq!(found.0, "sp_proc_active_9223");
        assert_eq!(found.1, "running");
        assert_eq!(found.2, "chrome-browser");
        assert!(super::record_browser_supervisor_exit(&reg, 9223, 5151, 0, "SIGTERM", 9999));
        assert!(super::lookup_browser_supervisor_record(&reg, 9223, Some(5151)).is_none());
        // Already terminal: monotonic invariant prevents overwriting.
        assert!(!super::record_browser_supervisor_exit(&reg, 9223, 5151, 137, "SIGKILL", 10000));
        let parsed: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(&reg).unwrap()).unwrap();
        assert_eq!(parsed["records"][1]["state"], "exited");
        assert_eq!(parsed["records"][1]["signal"], "SIGTERM");
        let _ = std::fs::remove_dir_all(&dir);
    }
}

fn cdp_check_highlight_rect_value(
    value: &Value,
    initial_rect: Option<&Value>,
    point: Option<(f64, f64)>,
) -> Result<Value, String> {
    if value.get("ok").and_then(|v| v.as_bool()) != Some(true) {
        let code = value
            .get("code")
            .and_then(|v| v.as_str())
            .unwrap_or("HIGHLIGHT_UNAVAILABLE");
        return Err(code.to_string());
    }
    let rect = value.get("rect").cloned().unwrap_or(Value::Null);
    let num = |v: &Value, k: &str| v.get(k).and_then(|x| x.as_f64()).filter(|f| f.is_finite());
    let (Some(x), Some(y), Some(w), Some(h)) = (
        num(&rect, "x"),
        num(&rect, "y"),
        num(&rect, "width"),
        num(&rect, "height"),
    ) else {
        return Err("CDP target rectangle unavailable before click.".to_string());
    };
    if let Some(prev) = initial_rect {
        let drifted = ["x", "y", "width", "height"].iter().any(|k| {
            match (num(&rect, k), num(prev, k)) {
                (Some(a), Some(b)) => (a - b).abs() > 4.0,
                _ => true,
            }
        });
        if drifted {
            return Err("CDP target geometry changed since highlight; action aborted.".to_string());
        }
    }
    if let Some((px, py)) = point {
        let cx = x + w / 2.0;
        let cy = y + h / 2.0;
        if (px - cx).abs() > 5.0 || (py - cy).abs() > 5.0 {
            return Err("CDP target moved away from cursor; action aborted.".to_string());
        }
    }
    Ok(rect)
}

fn cdp_verify_highlight_rect(
    client: &mut CdpClient,
    selector: &str,
    initial_rect: Option<&Value>,
    point: Option<(f64, f64)>,
) -> Result<Value, String> {
    let res = client.call(
        "Runtime.evaluate",
        serde_json::json!({"expression": cdp_build_highlight_js(selector, 1200), "returnByValue": true}),
    )?;
    let value = res.pointer("/result/value").cloned().unwrap_or(Value::Null);
    cdp_check_highlight_rect_value(&value, initial_rect, point)
}

fn cdp_diff_dom_transition(tid: &str, action_ts: i64, before: &Value, after: &Value) -> String {
    // Transition diff, including recent native-dialog records merged below.
    let before_url = cdp_dom_state_str(before, "url");
    let after_url = cdp_dom_state_str(after, "url");
    let before_path = cdp_dom_state_str(before, "pathname");
    let after_path = cdp_dom_state_str(after, "pathname");
    let before_search = cdp_dom_state_str(before, "search");
    let after_search = cdp_dom_state_str(after, "search");
    let before_mode = cdp_dom_state_str(before, "viewMode");
    let after_mode = cdp_dom_state_str(after, "viewMode");
    let modal_opened = !cdp_dom_state_bool(before, "hasModal")
        && cdp_dom_state_bool(after, "hasModal");
    let drawer_opened = !cdp_dom_state_bool(before, "hasDrawer")
        && cdp_dom_state_bool(after, "hasDrawer");
    let form_opened = (!cdp_dom_state_bool(before, "hasForm")
        && cdp_dom_state_bool(after, "hasForm"))
        || (before_mode == "table_list_view" && after_mode == "form_view")
        || (!cdp_dom_state_bool(before, "hasModal")
            && cdp_dom_state_count(after, "formInputsCount")
                > cdp_dom_state_count(before, "formInputsCount") + 1);
    let before_alerts = cdp_dom_state_list(before, "alerts");
    let mut after_alerts = cdp_dom_state_list(after, "alerts");
    {
        let recent = cdp_recent_dialogs(tid, action_ts);
        if !recent.is_empty() {
            let mut merged: Vec<String> =
                recent.iter().map(cdp_format_dialog_entry).collect();
            merged.extend(after_alerts.iter().cloned());
            after_alerts = merged;
        }
    }
    let new_alerts: Vec<String> = after_alerts
        .iter()
        .filter(|a| !before_alerts.contains(a))
        .cloned()
        .collect();
    let native_alert = new_alerts
        .iter()
        .find(|a| a.starts_with("[NATIVE "))
        .cloned();
    let path_changed = before_path != after_path;
    let search_changed = before_search != after_search;
    let url_changed = before_url != after_url;
    let (diff_type, description): (&str, String) = if modal_opened {
        let title = cdp_dom_state_str(after, "modalTitle");
        (
            "modal_dialog",
            format!(
                "modal dialog opened{}",
                if title.is_empty() {
                    String::new()
                } else {
                    format!(" (\"{title}\")")
                }
            ),
        )
    } else if form_opened {
        let fields = cdp_dom_state_list(after, "formFields");
        let field_summary = if fields.is_empty() {
            String::new()
        } else {
            format!(" ({})", fields.iter().take(4).cloned().collect::<Vec<_>>().join(", "))
        };
        (
            "full_page_form",
            format!(
                "full-page form view rendered with {} editable field(s){}",
                cdp_dom_state_count(after, "formInputsCount"),
                field_summary
            ),
        )
    } else if drawer_opened {
        ("drawer_panel", "slide-over drawer panel opened".to_string())
    } else if path_changed {
        (
            "navigation",
            format!("route navigated from '{before_path}' to '{after_path}'"),
        )
    } else if search_changed {
        (
            "query_change",
            format!(
                "URL search query changed to '{}'",
                if after_search.is_empty() { "(empty)" } else { &after_search }
            ),
        )
    } else if let Some(alert) = &native_alert {
        (
            "native_dialog",
            format!("native browser dialog intercepted: {alert}"),
        )
    } else if after_alerts.len() > before_alerts.len() || !new_alerts.is_empty() {
        let shown = new_alerts
            .first()
            .cloned()
            .or_else(|| after_alerts.first().cloned())
            .unwrap_or_default();
        (
            "toast_notification",
            format!("notification/toast displayed: \"{shown}\""),
        )
    } else if cdp_dom_state_bool(before, "hasTable")
        && cdp_dom_state_bool(after, "hasTable")
        && cdp_dom_state_count(before, "tableRowsCount")
            != cdp_dom_state_count(after, "tableRowsCount")
    {
        (
            "table_update",
            format!(
                "table updated (rows changed from {} to {})",
                cdp_dom_state_count(before, "tableRowsCount"),
                cdp_dom_state_count(after, "tableRowsCount")
            ),
        )
    } else if url_changed {
        ("query_change", format!("URL updated to '{after_url}'"))
    } else {
        ("none", "no visible view transition detected".to_string())
    };
    let after_fields = cdp_dom_state_list(after, "formFields");
    cdp_format_transition_summary(
        diff_type,
        &description,
        url_changed,
        &before_url,
        &after_url,
        &before_mode,
        &after_mode,
        form_opened,
        &after_fields,
        &after_alerts,
    )
}
