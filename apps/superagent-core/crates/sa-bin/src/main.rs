//! `superagent-core`: HTTP host for the Rune Core script.
//!
//! Serves the read-only history API (`GET /api/ping`,
//! `GET /api/history/sessions`) with semantics mirrored from the TypeScript
//! Core. Requests are dispatched, one at a time, into the embedded Rune VM
//! (`core.rn`); this host only owns the socket, request parsing, the
//! server-info token bootstrap, and response writing.

#![recursion_limit = "1024"]


use sa_core::host::{build_engine, configure, handle_request, CoreConfig, Engine};
use serde_json::{Map, Value};
use std::collections::HashMap;
use std::io::{self, BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::PathBuf;
use std::sync::mpsc;
use std::time::{SystemTime, UNIX_EPOCH};

const SCRIPT: &str = include_str!("../../sa-core/src/core.rn");
const MCP_SCRIPT: &str = include_str!("../../../../superagent-mcp/src/mcp.rn");
const DEFAULT_PORT: u16 = 7888;

struct Cli {
    port: u16,
    config_dir: Option<String>,
    db_path: Option<String>,
    chrome_extension: bool,
    mcp_owner: bool,
    mcp_nonce: Option<String>,
    mcp_created_at: Option<i64>,
    mcp_auth_mode: Option<String>,
    mcp_allow_dangerous: bool,
    mcp_tool_exposure: Option<String>,
    mcp_external_url: Option<String>,
    mcp_workspace: Option<String>,
    mcp_skip_tunnel: bool,
}

fn parse_cli(args: &[String]) -> Cli {
    let mut port = DEFAULT_PORT;
    let mut config_dir: Option<String> = None;
    let mut db_path: Option<String> = None;
    let mut chrome_extension = false;
    let mut mcp_owner = false;
    let mut mcp_nonce: Option<String> = None;
    let mut mcp_created_at: Option<i64> = None;
    let mut mcp_auth_mode: Option<String> = None;
    let mut mcp_allow_dangerous = false;
    let mut mcp_tool_exposure: Option<String> = None;
    let mut mcp_external_url: Option<String> = None;
    let mut mcp_workspace: Option<String> = None;
    let mut mcp_skip_tunnel = false;
    let mut i = 0;
    while i < args.len() {
        let arg = &args[i];
        let next = args.get(i + 1);
        if arg == "--server" || arg == "--port" {
            if let Some(value) = next {
                if let Ok(p) = value.parse::<u16>() {
                    port = p;
                }
            }
        } else if let Some(value) = arg.strip_prefix("--server=").or_else(|| arg.strip_prefix("--port=")) {
            if let Ok(p) = value.parse::<u16>() {
                port = p;
            }
        } else if arg == "--config-dir" {
            config_dir = next.cloned();
        } else if let Some(value) = arg.strip_prefix("--config-dir=") {
            config_dir = Some(value.to_string());
        } else if arg == "--db" {
            db_path = next.cloned();
        } else if let Some(value) = arg.strip_prefix("--db=") {
            db_path = Some(value.to_string());
        } else if arg == "--client-mode" {
            if let Some(value) = next {
                if value.to_lowercase().contains("chrome") {
                    chrome_extension = true;
                }
            }
        } else if let Some(value) = arg.strip_prefix("--client-mode=") {
            if value.to_lowercase().contains("chrome") {
                chrome_extension = true;
            }
        } else if arg == "--chrome-extension" {
            chrome_extension = true;
        } else if arg == "--mcp-owner" {
            mcp_owner = true;
        } else if arg == "--mcp-nonce" {
            mcp_nonce = next.cloned();
        } else if let Some(v) = arg.strip_prefix("--mcp-nonce=") {
            mcp_nonce = Some(v.to_string());
        } else if arg == "--mcp-created-at" {
            mcp_created_at = next.and_then(|v| v.parse::<i64>().ok());
        } else if let Some(v) = arg.strip_prefix("--mcp-created-at=") {
            mcp_created_at = v.parse::<i64>().ok();
        } else if arg == "--mcp-auth-mode" {
            mcp_auth_mode = next.cloned();
        } else if let Some(v) = arg.strip_prefix("--mcp-auth-mode=") {
            mcp_auth_mode = Some(v.to_string());
        } else if arg == "--mcp-allow-dangerous" {
            mcp_allow_dangerous = true;
        } else if arg == "--mcp-tool-exposure" {
            mcp_tool_exposure = next.cloned();
        } else if let Some(v) = arg.strip_prefix("--mcp-tool-exposure=") {
            mcp_tool_exposure = Some(v.to_string());
        } else if arg == "--mcp-external-url" {
            mcp_external_url = next.cloned();
        } else if let Some(v) = arg.strip_prefix("--mcp-external-url=") {
            mcp_external_url = Some(v.to_string());
        } else if arg == "--mcp-skip-tunnel" {
            mcp_skip_tunnel = true;
        } else if arg == "--workspace" {
            mcp_workspace = next.cloned();
        } else if let Some(v) = arg.strip_prefix("--workspace=") {
            mcp_workspace = Some(v.to_string());
        } else if arg == "--version" || arg == "-V" {
            println!("superagent-core {}", env!("CARGO_PKG_VERSION"));
            std::process::exit(0);
        } else if arg == "--help" || arg == "-h" {
            println!("superagent-core (Rune slice 1: read-only history API)");
            println!("  --server [port]   Listen port (default {DEFAULT_PORT})");
            println!("  --config-dir <p>  Config dir (default ~/.superagent-r or $SUPERAGENT_CONFIG_DIR)");
            println!("  --db <path>       history.db path override");
            std::process::exit(0);
        } else if !arg.starts_with('-') {
            if let Ok(p) = arg.parse::<u16>() {
                port = p;
            }
        }
        i += 1;
    }
    Cli { port, config_dir, db_path, chrome_extension, mcp_owner, mcp_nonce, mcp_created_at, mcp_auth_mode, mcp_allow_dangerous, mcp_tool_exposure, mcp_external_url, mcp_workspace, mcp_skip_tunnel }
}

fn default_config_dir() -> PathBuf {
    if let Ok(dir) = std::env::var("SUPERAGENT_CONFIG_DIR") {
        if !dir.is_empty() {
            return PathBuf::from(dir);
        }
    }
    sa_core::host::home_dir().join(".superagent-r")
}

fn read_token_file(path: &std::path::Path) -> String {
    let Ok(text) = std::fs::read_to_string(path) else {
        return String::new();
    };
    serde_json::from_str::<Value>(&text)
        .ok()
        .and_then(|v| v.get("authToken").and_then(|t| t.as_str()).map(|s| s.to_string()))
        .unwrap_or_default()
}

/// Mirror the TS Core bootstrap: reuse the per-port (or matching shared)
/// token if present, else generate one with the OS CSPRNG and write
/// `server-info-<port>.json` with owner identity (`pid`, `startedAt`).
fn now_millis() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn write_json_atomic(path: &std::path::Path, payload: &str) -> Result<(), String> {
    let file_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("server-info.json");
    let tmp = path
        .parent()
        .unwrap_or_else(|| std::path::Path::new("."))
        .join(format!(".{file_name}.{}.tmp", std::process::id()));
    std::fs::write(&tmp, payload)
        .map_err(|e| format!("Failed to write temporary {}: {e}", path.display()))?;
    if let Err(err) = std::fs::rename(&tmp, path) {
        let _ = std::fs::remove_file(&tmp);
        return Err(format!("Failed to persist {}: {err}", path.display()));
    }
    Ok(())
}

fn write_server_info_with_shared(
    config_dir: &std::path::Path,
    port: u16,
    token: &str,
    update_shared: bool,
) -> Result<(), String> {
    std::fs::create_dir_all(config_dir)
        .map_err(|e| format!("Failed to create config dir: {e}"))?;
    let payload = serde_json::json!({
        "port": port,
        "pid": std::process::id(),
        "startedAt": now_millis(),
        "authToken": token,
    })
    .to_string();
    let per_port = config_dir.join(format!("server-info-{port}.json"));
    write_json_atomic(&per_port, &payload)?;
    if update_shared {
        let shared = config_dir.join("server-info.json");
        write_json_atomic(&shared, &payload)?;
    }
    Ok(())
}

fn write_server_info(config_dir: &std::path::Path, port: u16, token: &str) -> Result<(), String> {
    let is_worker = std::env::var("SUPERAGENT_CORE_WORKER")
        .map(|v| v == "1")
        .unwrap_or(false);
    write_server_info_with_shared(config_dir, port, token, !is_worker)
}

fn http_get_loopback(port: u16, path: &str, bearer: Option<&str>) -> Option<(u16, String)> {
    use std::io::Read as _;
    let addr = std::net::SocketAddr::from(([127, 0, 0, 1], port));
    let mut stream =
        std::net::TcpStream::connect_timeout(&addr, std::time::Duration::from_millis(350)).ok()?;
    let timeout = Some(std::time::Duration::from_millis(600));
    let _ = stream.set_read_timeout(timeout);
    let _ = stream.set_write_timeout(timeout);
    let auth_header = match bearer {
        Some(tok) if !tok.is_empty() => format!("Authorization: Bearer {tok}\r\n"),
        _ => String::new(),
    };
    let req = format!(
        "GET {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n{auth_header}\r\n"
    );
    stream.write_all(req.as_bytes()).ok()?;
    let mut buf = Vec::new();
    let mut chunk = [0u8; 2048];
    while buf.len() < 16_384 {
        match stream.read(&mut chunk) {
            Ok(0) => break,
            Ok(n) => buf.extend_from_slice(&chunk[..n]),
            Err(_) => break,
        }
    }
    let text = String::from_utf8_lossy(&buf);
    let (head, body) = text.split_once("\r\n\r\n").unwrap_or((&text, ""));
    let status = head
        .lines()
        .next()?
        .split_whitespace()
        .nth(1)?
        .parse::<u16>()
        .ok()?;
    Some((status, body.to_string()))
}

fn find_authenticated_other_core(config_dir: &std::path::Path, target_port: u16) -> Option<u16> {
    let mut candidates: Vec<(u16, String)> = Vec::new();
    let push_file = |path: &std::path::Path, expected_port: Option<u16>, list: &mut Vec<(u16, String)>| {
        let Ok(text) = std::fs::read_to_string(path) else { return };
        let Ok(value) = serde_json::from_str::<Value>(&text) else { return };
        let Some(port) = value
            .get("port")
            .and_then(|v| v.as_u64())
            .and_then(|p| u16::try_from(p).ok())
            .filter(|p| *p > 0 && *p != target_port)
        else {
            return;
        };
        if expected_port.is_some_and(|exp| exp != port) {
            return;
        }
        let Some(token) = value
            .get("authToken")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
        else {
            return;
        };
        if !list.iter().any(|(p, _)| *p == port) {
            list.push((port, token.to_string()));
        }
    };

    push_file(&config_dir.join("server-info.json"), None, &mut candidates);
    if let Ok(entries) = std::fs::read_dir(config_dir) {
        for entry in entries.flatten().take(2048) {
            let name = entry.file_name().to_string_lossy().to_string();
            let Some(port_text) = name
                .strip_prefix("server-info-")
                .and_then(|s| s.strip_suffix(".json"))
            else {
                continue;
            };
            let Ok(port) = port_text.parse::<u16>() else {
                continue;
            };
            if port > 0 && port != target_port {
                push_file(&entry.path(), Some(port), &mut candidates);
            }
        }
    }

    for (port, token) in candidates {
        let Some((ping_status, ping_body)) = http_get_loopback(port, "/api/ping", None) else {
            continue;
        };
        if ping_status != 200 || !ping_body.contains("\"ok\"") {
            continue;
        }
        if let Some((auth_status, _)) = http_get_loopback(port, "/api/status", Some(&token)) {
            if auth_status == 200 {
                return Some(port);
            }
        }
    }
    None
}

fn resolve_token(config_dir: &std::path::Path, port: u16) -> (String, bool) {
    let per_port = config_dir.join(format!("server-info-{port}.json"));
    let token = read_token_file(&per_port);
    if !token.is_empty() {
        return (token, false);
    }
    let shared_path = config_dir.join("server-info.json");
    if let Ok(text) = std::fs::read_to_string(&shared_path) {
        if let Ok(value) = serde_json::from_str::<Value>(&text) {
            let port_ok = match value.get("port") {
                None | Some(Value::Null) => true,
                Some(v) => v.as_u64().map(|p| p == port as u64).unwrap_or(false),
            };
            if port_ok {
                if let Some(t) = value.get("authToken").and_then(|t| t.as_str()).filter(|s| !s.is_empty()) {
                    return (t.to_string(), false);
                }
            }
        }
    }
    (generate_token(), true)
}

#[cfg(test)]
fn ensure_token(config_dir: &std::path::Path, port: u16) -> String {
    let (token, generated) = resolve_token(config_dir, port);
    if generated {
        let _ = write_server_info(config_dir, port, &token);
    }
    token
}

#[cfg(windows)]
fn fill_csprng(buf: &mut [u8]) -> Result<(), String> {
    const BCRYPT_USE_SYSTEM_PREFERRED_RNG: u32 = 0x0000_0002;
    #[link(name = "bcrypt")]
    extern "system" {
        fn BCryptGenRandom(
            h_algorithm: *mut std::ffi::c_void,
            pb_buffer: *mut u8,
            cb_buffer: u32,
            dw_flags: u32,
        ) -> i32;
    }
    let len = u32::try_from(buf.len()).map_err(|_| "Token buffer exceeds u32".to_string())?;
    let status = unsafe {
        BCryptGenRandom(
            std::ptr::null_mut(),
            buf.as_mut_ptr(),
            len,
            BCRYPT_USE_SYSTEM_PREFERRED_RNG,
        )
    };
    if status != 0 {
        return Err(format!("BCryptGenRandom failed with NTSTATUS 0x{status:08x}"));
    }
    Ok(())
}

#[cfg(not(windows))]
fn fill_csprng(buf: &mut [u8]) -> Result<(), String> {
    let mut file = std::fs::File::open("/dev/urandom")
        .map_err(|e| format!("Failed to open /dev/urandom: {e}"))?;
    file.read_exact(buf)
        .map_err(|e| format!("Failed to read /dev/urandom: {e}"))
}

fn generate_token() -> String {
    let mut bytes = [0u8; 32];
    fill_csprng(&mut bytes).expect("OS CSPRNG unavailable for Core auth token");
    let mut out = String::with_capacity(64);
    for b in bytes {
        out.push_str(&format!("{b:02x}"));
    }
    out
}

fn url_decode(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'+' => {
                out.push(b' ');
                i += 1;
            }
            b'%' if i + 2 < bytes.len() => {
                let hex = std::str::from_utf8(&bytes[i + 1..i + 3]).unwrap_or("");
                match u8::from_str_radix(hex, 16) {
                    Ok(byte) => {
                        out.push(byte);
                        i += 3;
                    }
                    Err(_) => {
                        out.push(bytes[i]);
                        i += 1;
                    }
                }
            }
            b => {
                out.push(b);
                i += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn reason_phrase(status: u32) -> &'static str {
    match status {
        200 => "OK",
        401 => "Unauthorized",
        404 => "Not Found",
        500 => "Internal Server Error",
        _ => "Status",
    }
}

fn write_response_cors(stream: &mut TcpStream, status: u32, body: &str, cors_origin: Option<&str>) {
    let cors = match cors_origin {
        Some(origin) => format!(
            "access-control-allow-origin: {origin}\r\nvary: Origin\r\naccess-control-allow-headers: authorization, content-type, x-auth-token\r\naccess-control-allow-methods: GET, POST, DELETE, OPTIONS\r\n"
        ),
        None => String::new(),
    };
    let head = format!(
        "HTTP/1.1 {status} {}\r\ncontent-type: application/json\r\n{cors}content-length: {}\r\nconnection: close\r\n\r\n",
        reason_phrase(status),
        body.len()
    );
    let _ = stream.write_all(head.as_bytes());
    let _ = stream.write_all(body.as_bytes());
    let _ = stream.flush();
}

fn write_response(stream: &mut TcpStream, status: u32, body: &str) {
    write_response_cors(stream, status, body, None);
}

struct Dispatch {
    req: Value,
    reply: mpsc::Sender<Value>,
}

fn dispatch(engine: &mut Engine, req: &Value) -> Value {
    match handle_request(engine, &req.to_string()) {
        Ok(out) => serde_json::from_str::<Value>(&out)
            .unwrap_or_else(|_| serde_json::json!({"status": 500, "body": "{\"error\":\"invalid script envelope\"}"})),
        Err(error) => serde_json::json!({
            "status": 500,
            "body": serde_json::json!({"error": error}).to_string(),
        }),
    }
}

fn handle_connection(mut stream: TcpStream, dispatch_tx: mpsc::Sender<Dispatch>) {
    // Accepted sockets inherit the listener's nonblocking mode on
    // Windows: without this, the first read can return WouldBlock
    // (treated as EOF) when the handler thread outruns the client's
    // send, resetting the connection (observed as client-side
    // WinError 10053). Force blocking mode; the read timeout below
    // bounds stalls.
    let _ = stream.set_nonblocking(false);
    let _ = stream.set_read_timeout(Some(std::time::Duration::from_secs(15)));
    let mut reader = BufReader::with_capacity(8192, stream.try_clone().unwrap_or_else(|_| {
        // try_clone failing is unrecoverable; fall back to a dummy by exiting the handler.
        std::process::exit(1)
    }));

    let mut request_line = String::new();
    if reader.read_line(&mut request_line).unwrap_or(0) == 0 {
        return;
    }
    let mut parts = request_line.split_whitespace();
    let method = parts.next().unwrap_or("").to_string();
    let target = parts.next().unwrap_or("/").to_string();

    let mut headers: HashMap<String, String> = HashMap::new();
    let mut header_lines = 0;
    loop {
        let mut line = String::new();
        let n = reader.read_line(&mut line).unwrap_or(0);
        header_lines += 1;
        if n == 0 || line == "\r\n" || line == "\n" || header_lines > 200 {
            break;
        }
        if let Some((name, value)) = line.trim_end_matches(['\r', '\n']).split_once(':') {
            headers.insert(name.trim().to_ascii_lowercase(), value.trim().to_string());
        }
    }

    let cors_origin: Option<String> = headers
        .get("origin")
        .filter(|o| sa_core::rune_natives::extension_origin_allowed(o))
        .cloned();
    if let Some(origin) = headers.get("origin") {
        if origin.starts_with("chrome-extension://") && cors_origin.is_none() {
            write_response(&mut stream, 403, "{\"error\":\"Extension origin not allowed\"}");
            return;
        }
    }
    if method == "OPTIONS" {
        write_response_cors(&mut stream, 204, "", cors_origin.as_deref());
        return;
    }

    if headers
        .get("transfer-encoding")
        .map(|v| v.to_ascii_lowercase().contains("chunked"))
        .unwrap_or(false)
    {
        write_response_cors(&mut stream, 411, "{\"error\":\"chunked request bodies are not supported in slice 1\"}", cors_origin.as_deref());
        return;
    }

    let content_length: usize = headers
        .get("content-length")
        .and_then(|v| v.parse().ok())
        .unwrap_or(0);
    if content_length > 32 * 1024 * 1024 {
        write_response(&mut stream, 413, "{\"error\":\"Chat payload exceeds 32 MiB\"}");
        return;
    }
    let mut body_bytes = vec![0u8; content_length];
    if content_length > 0 {
        let _ = reader.read_exact(&mut body_bytes);
    }
    let body = String::from_utf8_lossy(&body_bytes).into_owned();

    let (path, query_text) = match target.split_once('?') {
        Some((p, q)) => (p.to_string(), q.to_string()),
        None => (target.clone(), String::new()),
    };
    let mut query = Map::new();
    for pair in query_text.split('&').filter(|p| !p.is_empty()) {
        let (k, v) = match pair.split_once('=') {
            Some((k, v)) => (k, v),
            None => (pair, ""),
        };
        query
            .entry(url_decode(k))
            .or_insert_with(|| Value::String(url_decode(v)));
    }
    let headers_json: Map<String, Value> = headers
        .into_iter()
        .map(|(k, v)| (k, Value::String(v)))
        .collect();
    let req = serde_json::json!({
        "method": method,
        "path": path,
        "query": Value::Object(query),
        "headers": Value::Object(headers_json),
        "body": body,
    });

    let (reply_tx, reply_rx) = mpsc::channel::<Value>();
    if dispatch_tx.send(Dispatch { req, reply: reply_tx }).is_err() {
        write_response(&mut stream, 500, "{\"error\":\"dispatch unavailable\"}");
        return;
    }
    let envelope: Value = reply_rx.recv().unwrap_or_else(|_| {
        serde_json::json!({"status": 500, "body": "{\"error\":\"dispatch closed\"}"})
    });
    let status = envelope.get("status").and_then(|s| s.as_u64()).unwrap_or(500) as u32;
    let response_body = envelope
        .get("body")
        .and_then(|b| b.as_str())
        .unwrap_or("{\"error\":\"invalid script envelope\"}")
        .to_string();

    if method == "GET" && path == "/api/events" && status == 200 {
        if let Some(sse) = envelope.get("sse") {
            stream_sse(&mut stream, sse);
            return;
        }
    }
    write_response_cors(&mut stream, status, &response_body, cors_origin.as_deref());
}

/// Stream an SSE subscription: connected banner, optional journal replay,
/// then live frames with 15s keepalives (mirrors server.ts /api/events).
fn stream_sse(stream: &mut TcpStream, sse: &Value) {
    let _ = stream.set_write_timeout(Some(std::time::Duration::from_secs(15)));
    let sid = sse.get("sessionId").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let ws = sse.get("workspace").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let (sub_id, rx) = sa_core::host::subscribe_events(
        if sid.is_empty() { None } else { Some(sid.clone()) },
        if ws.is_empty() { None } else { Some(ws.clone()) },
    );
    let fail = |stream: &mut TcpStream| -> bool {
        stream.write_all(b"").is_err()
    };
    let head = "HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\ncache-control: no-cache\r\nconnection: keep-alive\r\n\r\n";
    if stream.write_all(head.as_bytes()).is_err() || fail(stream) {
        sa_core::host::unsubscribe_events(sub_id);
        return;
    }
    let _ = stream.write_all(b": connected\n\n");
    if sse.get("hasLastEventId").and_then(|v| v.as_str()) == Some("true") {
        let cursor = sse.get("lastEventId").and_then(|v| v.as_str()).unwrap_or("");
        let (frames, gap) = sa_core::host::replay_frames(&sid, cursor);
        if gap {
            let gap_frame = format!(
                "data: {}\n\n",
                serde_json::json!({"type": "chat_replay_gap", "sessionId": sid})
            );
            if stream.write_all(gap_frame.as_bytes()).is_err() {
                sa_core::host::unsubscribe_events(sub_id);
                return;
            }
        }
        for frame in frames {
            if stream.write_all(frame.as_bytes()).is_err() {
                sa_core::host::unsubscribe_events(sub_id);
                return;
            }
        }
    }
    let _ = stream.flush();
    loop {
        match rx.recv_timeout(std::time::Duration::from_secs(15)) {
            Ok(frame) => {
                if stream.write_all(frame.as_bytes()).is_err() {
                    break;
                }
                let _ = stream.flush();
            }
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
                if stream.write_all(b": keepalive\n\n").is_err() {
                    break;
                }
                let _ = stream.flush();
            }
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => break,
        }
    }
    sa_core::host::unsubscribe_events(sub_id);
}

/// Supervised-worker parent-death binding: when the TS worker process that
/// spawned this binary dies, a supervised native Core must not outlive it as
/// an orphan holding the worker port and the config DB. Unix uses
/// PR_SET_PDEATHSIG; Windows polls the parent process handle. Only engaged
/// for supervised workers (SUPERAGENT_CORE_WORKER=1); standalone and detached
/// launches keep their current lifetime semantics. A supervisor crash does
/// not trigger this (the TS worker parent survives it), so checkpoint
/// adoption of the surviving worker is unaffected.
fn bind_parent_death_watchdog() {
    #[cfg(target_os = "linux")]
    {
        extern "C" {
            fn prctl(option: i32, ...) -> i32;
            fn getppid() -> i32;
        }
        const PR_SET_PDEATHSIG: i32 = 1;
        const SIGKILL: i32 = 9;
        let expected_parent = std::env::var("SUPERAGENT_CORE_WORKER_PID")
            .ok()
            .and_then(|v| v.parse::<i32>().ok())
            .filter(|p| *p > 0);
        unsafe {
            prctl(PR_SET_PDEATHSIG, SIGKILL);
        }
        if let Some(expected) = expected_parent {
            if unsafe { getppid() } != expected {
                std::process::exit(1);
            }
        }
    }
    #[cfg(all(unix, not(target_os = "linux")))]
    {
        // No prctl on macOS/BSD: poll getppid() instead. The parent pid to
        // watch defaults to the spawner recorded at startup.
        extern "C" {
            fn getppid() -> i32;
        }
        let expected_parent = std::env::var("SUPERAGENT_CORE_WORKER_PID")
            .ok()
            .and_then(|v| v.parse::<i32>().ok())
            .filter(|p| *p > 0)
            .unwrap_or_else(|| unsafe { getppid() });
        if expected_parent > 1 {
            std::thread::spawn(move || loop {
                std::thread::sleep(std::time::Duration::from_millis(500));
                if unsafe { getppid() } != expected_parent {
                    std::process::exit(1);
                }
            });
        }
    }
    #[cfg(windows)]
    {
        let parent_pid: u32 = match std::env::var("SUPERAGENT_CORE_WORKER_PID")
            .ok()
            .and_then(|v| v.parse::<u32>().ok())
            .filter(|p| *p > 0)
        {
            Some(p) => p,
            None => return,
        };
        std::thread::spawn(move || {
            type Handle = *mut std::ffi::c_void;
            extern "system" {
                fn OpenProcess(desired_access: u32, inherit_handle: i32, process_id: u32) -> Handle;
                fn WaitForSingleObject(handle: Handle, milliseconds: u32) -> u32;
                fn CloseHandle(handle: Handle) -> i32;
            }
            const SYNCHRONIZE: u32 = 0x0010_0000;
            const WAIT_OBJECT_0: u32 = 0;
            const WAIT_TIMEOUT: u32 = 0x0000_0102;
            unsafe {
                let handle = OpenProcess(SYNCHRONIZE, 0, parent_pid);
                if handle.is_null() {
                    return;
                }
                loop {
                    let rc = WaitForSingleObject(handle, 500);
                    if rc == WAIT_OBJECT_0 {
                        std::process::exit(1);
                    }
                    if rc != WAIT_TIMEOUT {
                        break;
                    }
                }
                CloseHandle(handle);
            }
        });
    }
}

fn run() -> i32 {
    let argv: Vec<String> = std::env::args().skip(1).collect();
    let cli = parse_cli(&argv);
    let config_dir = cli
        .config_dir
        .as_ref()
        .map(PathBuf::from)
        .unwrap_or_else(default_config_dir);
    let db_path = cli
        .db_path
        .clone()
        .unwrap_or_else(|| config_dir.join("history.db").to_string_lossy().replace('\\', "/"));

    if cli.mcp_owner {
        return run_mcp_owner(&cli, &config_dir, &argv);
    }

    let (token, _generated) = resolve_token(&config_dir, cli.port);
    configure(
        CoreConfig {
            config_dir: config_dir.to_string_lossy().replace('\\', "/"),
            db_path,
            port: cli.port as i64,
            version: env!("CARGO_PKG_VERSION").to_string(),
            default_client_mode: if cli.chrome_extension {
                "chrome-extension".to_string()
            } else {
                "tline".to_string()
            },
            supervised: std::env::var("SUPERAGENT_CORE_WORKER")
                .map(|v| v == "1")
                .unwrap_or(false),
        },
        argv,
    );
    sa_core::host::ensure_runtime_tables();

    let mut engine = match build_engine(SCRIPT) {
        Ok(engine) => engine,
        Err(error) => {
            eprintln!("superagent-core: failed to build Rune script: {error}");
            return 1;
        }
    };

    let is_worker = std::env::var("SUPERAGENT_CORE_WORKER")
        .map(|v| v == "1")
        .unwrap_or(false);
    if is_worker {
        bind_parent_death_watchdog();
    }
    if !is_worker {
        if let Some(active_port) = find_authenticated_other_core(&config_dir, cli.port) {
            eprintln!(
                "superagent-core: an authenticated Core for this profile is already running on port {active_port}; refusing to start a second Core on port {}",
                cli.port
            );
            return 1;
        }
    }

    let listener = match TcpListener::bind(("127.0.0.1", cli.port)) {
        Ok(listener) => listener,
        Err(error) => {
            eprintln!("superagent-core: could not bind 127.0.0.1:{}: {error}", cli.port);
            return 1;
        }
    };
    if let Err(error) = write_server_info(&config_dir, cli.port, &token) {
        eprintln!("superagent-core: {error}");
        return 1;
    }
    println!("SuperAgent Core (Rune slice 1) listening on http://127.0.0.1:{}", cli.port);
    let _ = io::stdout().flush();

    // The Rune Vm is !Send, so it lives on this thread and requests are
    // dispatched into it serially over a channel. Connection threads own
    // socket I/O (including long-lived SSE streams) and never touch the Vm.
    //
    // Accepting runs on its own thread and the Vm blocks on the channel: the
    // previous single loop polled `accept` and slept 2 ms per iteration, which
    // put a ~5 ms floor on every API call (measured against a plain event loop
    // at 0.1 ms) and made init/chat/approve feel sluggish.
    let (dispatch_tx, dispatch_rx) = mpsc::channel::<Dispatch>();
    let accept_tx = dispatch_tx.clone();
    std::thread::spawn(move || loop {
        match listener.accept() {
            Ok((stream, _)) => {
                let tx = accept_tx.clone();
                std::thread::spawn(move || handle_connection(stream, tx));
            }
            // A failed accept is not fatal: back off briefly so a persistent
            // error cannot spin the thread.
            Err(_) => std::thread::sleep(std::time::Duration::from_millis(20)),
        }
    });
    while let Ok(request) = dispatch_rx.recv() {
        let envelope = dispatch(&mut engine, &request.req);
        let _ = request.reply.send(envelope);
    }
    0
}


fn run_mcp_owner(cli: &Cli, config_dir: &PathBuf, argv: &[String]) -> i32 {
    let auth_mode = cli.mcp_auth_mode.clone().unwrap_or_else(|| "static-bearer".to_string());
    if auth_mode != "static-bearer" && auth_mode != "oauth" {
        eprintln!("superagent-core mcp-owner: unsupported auth mode '{auth_mode}'");
        return 1;
    }
    let nonce = match &cli.mcp_nonce {
        Some(n) if n.len() == 64 && n.bytes().all(|b| b.is_ascii_hexdigit()) => n.clone(),
        Some(_) => {
            eprintln!("superagent-core mcp-owner: --mcp-nonce must be 64 hex chars");
            return 1;
        }
        None => {
            use std::io::Read as _;
            let mut buf = [0u8; 32];
            match std::fs::File::open("/dev/urandom") {
                Ok(mut f) => {
                    let _ = f.read_exact(&mut buf);
                }
                Err(_) => {
                    let seed = std::time::SystemTime::now()
                        .duration_since(std::time::UNIX_EPOCH)
                        .map(|d| d.as_nanos())
                        .unwrap_or(0);
                    for (i, b) in buf.iter_mut().enumerate() {
                        *b = ((seed >> ((i % 8) * 8)) & 0xff) as u8 ^ (i as u8).wrapping_mul(31);
                    }
                }
            }
            buf.iter().map(|b| format!("{b:02x}")).collect()
        }
    };
    let created_at = cli.mcp_created_at.unwrap_or_else(|| {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0)
    });
    let workspace = cli
        .mcp_workspace
        .clone()
        .or_else(|| std::env::var("SUPERAGENT_MCP_WORKSPACE").ok().filter(|s| !s.is_empty()))
        .unwrap_or_else(|| {
            std::env::current_dir()
                .map(|p| p.to_string_lossy().replace('\\', "/"))
                .unwrap_or_default()
        });
    let db_path = cli
        .db_path
        .clone()
        .unwrap_or_else(|| config_dir.join("history.db").to_string_lossy().replace('\\', "/"));
    configure(
        CoreConfig {
            config_dir: config_dir.to_string_lossy().replace('\\', "/"),
            db_path,
            port: cli.port as i64,
            version: env!("CARGO_PKG_VERSION").to_string(),
            default_client_mode: "tline".to_string(),
            supervised: false,
        },
        argv.to_vec(),
    );
    let config = sa_core::mcp_gateway::McpOwnerConfig {
        port: cli.port,
        nonce,
        created_at,
        workspace,
        allow_dangerous: cli.mcp_allow_dangerous,
        tool_exposure: cli
            .mcp_tool_exposure
            .clone()
            .unwrap_or_else(|| "full".to_string()),
        external_base_url: cli.mcp_external_url.clone(),
        auth_mode,
        skip_quick_tunnel: cli.mcp_skip_tunnel,
    };
    sa_core::mcp_gateway::run_mcp_owner_server(MCP_SCRIPT, config)
}

fn main() {
    let code = run();
    sa_core::remember_tools::shutdown_remember_runtime();
    std::process::exit(code);
}

#[cfg(test)]
mod bootstrap_tests {
    use super::{ensure_token, generate_token, write_server_info};
    use serde_json::Value;

    fn test_dir(tag: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "sa-core-bootstrap-{tag}-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn bootstrap_generates_and_reuses_server_info_tokens() {
        let dir = test_dir("per-port");
        let generated = ensure_token(&dir, 19331);
        assert_eq!(generated.len(), 64);
        assert!(generated.chars().all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase()));
        let saved: Value = serde_json::from_str(
            &std::fs::read_to_string(dir.join("server-info-19331.json")).unwrap(),
        )
        .unwrap();
        assert_eq!(saved["port"], 19331);
        assert_eq!(saved["pid"], std::process::id());
        assert!(saved["startedAt"].as_u64().unwrap_or(0) > 0);
        assert_eq!(saved["authToken"], generated);
        assert_eq!(ensure_token(&dir, 19331), generated);
        assert_ne!(generate_token(), generate_token());
        let _ = std::fs::remove_dir_all(&dir);

        let shared_dir = test_dir("shared");
        std::fs::write(
            shared_dir.join("server-info.json"),
            serde_json::json!({"port": 19332, "authToken": "shared-token"}).to_string(),
        )
        .unwrap();
        assert_eq!(ensure_token(&shared_dir, 19332), "shared-token");
        assert_ne!(ensure_token(&shared_dir, 19333), "shared-token");
        let _ = std::fs::remove_dir_all(&shared_dir);
    }

    #[test]
    fn write_server_info_updates_owner_identity_and_preserves_existing_token() {
        let dir = test_dir("rewrite");
        let existing_token = "a".repeat(64);
        std::fs::write(
            dir.join("server-info-19334.json"),
            serde_json::json!({"port": 19334, "authToken": existing_token}).to_string(),
        )
        .unwrap();
        let (resolved, generated) = super::resolve_token(&dir, 19334);
        assert!(!generated);
        assert_eq!(resolved, existing_token);
        write_server_info(&dir, 19334, &resolved).unwrap();
        let saved: Value = serde_json::from_str(
            &std::fs::read_to_string(dir.join("server-info-19334.json")).unwrap(),
        )
        .unwrap();
        assert_eq!(saved["port"], 19334);
        assert_eq!(saved["pid"], std::process::id());
        assert!(saved["startedAt"].as_u64().unwrap_or(0) > 0);
        assert_eq!(saved["authToken"], existing_token);
        let shared_saved: Value = serde_json::from_str(
            &std::fs::read_to_string(dir.join("server-info.json")).unwrap(),
        )
        .unwrap();
        assert_eq!(shared_saved["port"], 19334);
        assert_eq!(shared_saved["pid"], std::process::id());
        assert_eq!(shared_saved["authToken"], existing_token);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn find_authenticated_other_core_detects_live_peer_and_ignores_stale() {
        let dir = test_dir("single-instance");
        let stale_port = 19339u16;
        std::fs::write(
            dir.join(format!("server-info-{stale_port}.json")),
            serde_json::json!({"port": stale_port, "authToken": "dead-token"}).to_string(),
        )
        .unwrap();
        let peer_token = "b".repeat(64);
        let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let peer_port = listener.local_addr().unwrap().port();
        std::fs::write(
            dir.join(format!("server-info-{peer_port}.json")),
            serde_json::json!({"port": peer_port, "authToken": peer_token}).to_string(),
        )
        .unwrap();
        let expected_auth = format!("Authorization: Bearer {peer_token}");
        let handle = std::thread::spawn(move || {
            use std::io::{Read as _, Write as _};
            for _ in 0..2 {
                let (mut stream, _) = listener.accept().unwrap();
                let mut buf = [0u8; 1024];
                let n = stream.read(&mut buf).unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]);
                if req.starts_with("GET /api/ping") {
                    let body = r#"{"status":"ok","version":"1.0.0"}"#;
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    let _ = stream.write_all(resp.as_bytes());
                } else if req.starts_with("GET /api/status") && req.contains(&expected_auth) {
                    let body = r#"{"status":"online"}"#;
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    let _ = stream.write_all(resp.as_bytes());
                } else {
                    let _ = stream.write_all(b"HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
                }
            }
        });
        assert_eq!(super::find_authenticated_other_core(&dir, 19340), Some(peer_port));
        let _ = handle.join();
        let _ = std::fs::remove_dir_all(&dir);
    }
}
