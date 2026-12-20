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
/// token if present, else generate one and write `server-info-<port>.json`.
fn ensure_token(config_dir: &std::path::Path, port: u16) -> String {
    let per_port = config_dir.join(format!("server-info-{port}.json"));
    let token = read_token_file(&per_port);
    if !token.is_empty() {
        return token;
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
                    return t.to_string();
                }
            }
        }
    }
    let generated = generate_token();
    let _ = std::fs::create_dir_all(config_dir);
    let _ = std::fs::write(
        &per_port,
        serde_json::json!({"port": port, "authToken": generated}).to_string(),
    );
    generated
}

fn generate_token() -> String {
    // Slice-1 bootstrap entropy: time + pid through xorshift64*. The TS Core
    // owns production token generation; this only covers a fresh profile.
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos() as u64)
        .unwrap_or(0x9e3779b97f4a7c15);
    let mut state = nanos ^ ((std::process::id() as u64) << 32) ^ 0xa0761d6478bd642f;
    let mut out = String::with_capacity(64);
    while out.len() < 64 {
        state ^= state << 13;
        state ^= state >> 7;
        state ^= state << 17;
        out.push_str(&format!("{:016x}", state.wrapping_mul(0x2545f4914f6cdd1d)));
    }
    out.truncate(64);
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

    let _token = ensure_token(&config_dir, cli.port);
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

    let listener = match TcpListener::bind(("127.0.0.1", cli.port)) {
        Ok(listener) => listener,
        Err(error) => {
            eprintln!("superagent-core: could not bind 127.0.0.1:{}: {error}", cli.port);
            return 1;
        }
    };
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
    use super::ensure_token;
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
        assert!(generated.chars().all(|c| c.is_ascii_hexdigit()));
        let saved: Value = serde_json::from_str(
            &std::fs::read_to_string(dir.join("server-info-19331.json")).unwrap(),
        )
        .unwrap();
        assert_eq!(saved["port"], 19331);
        assert_eq!(saved["authToken"], generated);
        assert_eq!(ensure_token(&dir, 19331), generated);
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
}
