//! Native MCP tunnel anchor: independent long-lived Cloudflare ingress
//! process (port of scripts/mcp-tunnel-anchor.ts +
//! src/core/runtime/mcpTunnelAnchor{,Lease,Observer}.ts semantics).
//!
//! The anchor owns only the public tunnel + loopback listener, never
//! the MCP owner. Switching owners requires explicit plan/activate
//! with a drained old owner; it never replays requests or adopts
//! ports silently.

use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use crate::host::current_config;
use crate::process_tools::inspect_port_impl;
use crate::rune_natives::{now_ms_i64, rand_bytes};

// ---------------------------------------------------------------------------
// Paths / small helpers
// ---------------------------------------------------------------------------

fn config_root() -> PathBuf {
    PathBuf::from(current_config().config_dir)
}

fn home_state_dir() -> PathBuf {
    crate::host::home_dir().join(".superagent-r")
}

#[allow(dead_code)]
fn assert_anchor_port(port: i64) -> Result<u16, String> {
    if !(1024..=65535).contains(&port) || port == 7888 {
        return Err("MCP_ANCHOR_INVALID_PORT".to_string());
    }
    Ok(port as u16)
}

fn is_hex64(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}

fn sha_equal(received: &str, expected: &str) -> bool {
    if received.is_empty() || expected.is_empty() {
        return false;
    }
    let a = Sha256::digest(received.as_bytes());
    let b = Sha256::digest(expected.as_bytes());
    a.as_slice() == b.as_slice()
}

#[allow(dead_code)]
fn is_regular_file_no_symlink(path: &Path) -> bool {
    match std::fs::symlink_metadata(path) {
        Ok(m) => m.file_type().is_file() && !m.file_type().is_symlink(),
        Err(_) => false,
    }
}

#[allow(dead_code)]
fn file_len(path: &Path) -> u64 {
    std::fs::symlink_metadata(path).map(|m| m.len()).unwrap_or(0)
}

fn listener_owner_pid(port: u16) -> Option<u32> {
    inspect_port_impl(port)
        .into_iter()
        .map(|info| info.pid)
        .find(|pid| *pid > 0)
}

pub(crate) fn process_alive(pid: u32) -> bool {
    if pid == 0 {
        return false;
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let out = std::process::Command::new("tasklist")
            .args(["/FI", &format!("PID eq {pid}"), "/NH"])
            .creation_flags(CREATE_NO_WINDOW)
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::null())
            .output();
        match out {
            Ok(o) => {
                let text = String::from_utf8_lossy(&o.stdout);
                text.contains(&pid.to_string())
            }
            Err(_) => false,
        }
    }
    #[cfg(not(windows))]
    {
        std::path::Path::new(&format!("/proc/{pid}")).exists()
    }
}

/// Windows process birth attestation (port of mcpProcessBirth.ts):
/// kernel creation time vs recorded lease time, gap -5s..30s.
fn process_birth_verdict(pid: u32, recorded_started_at: i64) -> &'static str {
    #[cfg(windows)]
    {
        if pid == 0 || recorded_started_at <= 0 {
            return "unverified";
        }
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
            .output();
        let kernel_created: Option<i64> = out
            .ok()
            .and_then(|o| String::from_utf8_lossy(&o.stdout).trim().parse::<i64>().ok())
            .filter(|v| *v > 0);
        match kernel_created {
            None => "unverified",
            Some(kernel) => {
                let gap = recorded_started_at - kernel;
                if (-5_000..=30_000).contains(&gap) {
                    "matched"
                } else {
                    "mismatch"
                }
            }
        }
    }
    #[cfg(not(windows))]
    {
        let _ = (pid, recorded_started_at);
        "unverified"
    }
}

fn process_command_line(pid: u32) -> String {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let script = format!(
            "Get-CimInstance Win32_Process | Where-Object {{ $_.ProcessId -eq {pid} }} | Select-Object -ExpandProperty CommandLine"
        );
        let out = std::process::Command::new("powershell")
            .args(["-NoProfile", "-Command", &script])
            .creation_flags(CREATE_NO_WINDOW)
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::null())
            .output();
        match out {
            Ok(o) => String::from_utf8_lossy(&o.stdout).trim().to_string(),
            Err(_) => String::new(),
        }
    }
    #[cfg(not(windows))]
    {
        let _ = pid;
        String::new()
    }
}

// ---------------------------------------------------------------------------
// Minimal raw HTTP client (loopback control calls)
// ---------------------------------------------------------------------------

pub(crate) fn http_loopback(
    port: u16,
    method: &str,
    path: &str,
    bearer: Option<&str>,
    body: Option<&str>,
    timeout: Duration,
) -> Result<(u16, String), String> {
    let mut stream = TcpStream::connect(("127.0.0.1", port))
        .map_err(|e| format!("connect failed: {e}"))?;
    stream.set_read_timeout(Some(timeout)).ok();
    stream.set_write_timeout(Some(timeout)).ok();
    let mut req = format!("{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n");
    if let Some(token) = bearer {
        req.push_str(&format!("Authorization: Bearer {token}\r\n"));
    }
    if let Some(b) = body {
        req.push_str(&format!("Content-Type: application/json\r\nContent-Length: {}\r\n", b.len()));
    }
    req.push_str("\r\n");
    if let Some(b) = body {
        req.push_str(b);
    }
    stream
        .write_all(req.as_bytes())
        .map_err(|e| format!("write failed: {e}"))?;
    let mut raw: Vec<u8> = Vec::new();
    let mut buf = [0u8; 8192];
    loop {
        match stream.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                raw.extend_from_slice(&buf[..n]);
                if raw.len() > 1_048_576 {
                    break;
                }
            }
            Err(e) => {
                if raw.is_empty() {
                    return Err(format!("read failed: {e}"));
                }
                break;
            }
        }
    }
    let text = String::from_utf8_lossy(&raw).to_string();
    let status = text
        .split_whitespace()
        .nth(1)
        .and_then(|s| s.parse::<u16>().ok())
        .unwrap_or(0);
    let (head_text, body_raw) = text
        .split_once("\r\n\r\n")
        .map(|(h, b)| (h.to_string(), b.to_string()))
        .unwrap_or_default();
    let chunked = head_text
        .lines()
        .any(|l| l.to_lowercase().starts_with("transfer-encoding:") && l.to_lowercase().contains("chunked"));
    let body_text = if chunked {
        dechunk_bytes(body_raw.as_bytes())
    } else {
        body_raw
    };
    Ok((status, body_text))
}

fn dechunk_bytes(data: &[u8]) -> String {
    let mut out: Vec<u8> = Vec::new();
    let mut pos = 0usize;
    while pos < data.len() {
        let Some(line_end_rel) = data[pos..].windows(2).position(|w| w == b"\r\n") else {
            break;
        };
        let line_end = pos + line_end_rel;
        let size_str = String::from_utf8_lossy(&data[pos..line_end]).to_string();
        let size_str = size_str.split(';').next().unwrap_or("0").trim();
        let size = usize::from_str_radix(size_str, 16).unwrap_or(0);
        pos = line_end + 2;
        if size == 0 {
            break;
        }
        let take = size.min(data.len() - pos);
        out.extend_from_slice(&data[pos..pos + take]);
        pos += take + 2;
        if pos > data.len() {
            break;
        }
    }
    String::from_utf8_lossy(&out).to_string()
}

// ---------------------------------------------------------------------------
// Anchor lease
// ---------------------------------------------------------------------------

#[derive(Clone, Debug)]
#[allow(dead_code)]
pub(crate) struct AnchorLease {
    pub version: i64,
    pub kind: String,
    pub pid: u32,
    pub port: u16,
    pub created_at: i64,
    pub public_url: String,
    pub nonce: String,
    pub tunnel_pid: Option<u32>,
    pub tunnel_mode: Option<String>,
}

fn valid_public_url(url: &str) -> bool {
    // /^https:\/\/[^/\s?#]+\/mcp$/
    let Some(rest) = url.strip_prefix("https://") else {
        return false;
    };
    let Some((host, path)) = rest.split_once('/') else {
        return false;
    };
    !host.is_empty()
        && !host.contains(['/', '?', '#'])
        && !host.chars().any(|c| c.is_whitespace())
        && path == "mcp"
}

fn valid_anchor_lease(v: &Value) -> bool {
    let Some(obj) = v.as_object() else { return false };
    let version = obj.get("version").and_then(|x| x.as_i64());
    let kind = obj.get("kind").and_then(|x| x.as_str());
    let pid = obj.get("pid").and_then(|x| x.as_i64());
    let port = obj.get("port").and_then(|x| x.as_i64());
    let created_at = obj.get("createdAt").and_then(|x| x.as_i64());
    let nonce = obj.get("nonce").and_then(|x| x.as_str());
    let public_url = obj.get("publicUrl").and_then(|x| x.as_str());
    let tunnel_pid_val = obj.get("tunnelPid");
    let tunnel_mode = obj.get("tunnelMode").and_then(|x| x.as_str());
    if version != Some(1) || kind != Some("mcp_tunnel_anchor") {
        return false;
    }
    match (pid, port, created_at) {
        (Some(p), Some(pot), Some(c)) if p > 0 && (1024..=65535).contains(&pot) && pot != 7888 && c > 0 => {}
        _ => return false,
    }
    match tunnel_mode {
        None | Some("quick") => {}
        Some("named-external") => {
            if tunnel_pid_val != Some(&Value::Null) {
                return false;
            }
        }
        _ => return false,
    }
    let tunnel_pid_ok = match tunnel_pid_val {
        Some(Value::Null) | None => true,
        Some(Value::Number(n)) => n.as_i64().map(|v| v > 0).unwrap_or(false),
        _ => false,
    };
    tunnel_pid_ok
        && nonce.map(is_hex64).unwrap_or(false)
        && public_url.map(valid_public_url).unwrap_or(false)
}

fn anchor_lease_path(port: u16) -> PathBuf {
    config_root().join(format!("mcp-tunnel-anchor-{port}.json"))
}

pub(crate) fn read_anchor_lease(port: u16) -> Result<Option<AnchorLease>, String> {
    let file = anchor_lease_path(port);
    if !file.exists() {
        return Ok(None);
    }
    let meta = std::fs::symlink_metadata(&file).map_err(|e| e.to_string())?;
    if !meta.file_type().is_file() || meta.file_type().is_symlink() || meta.len() > 4096 {
        return Err("MCP_ANCHOR_LEASE_UNSAFE".to_string());
    }
    let raw = std::fs::read_to_string(&file).map_err(|e| e.to_string())?;
    let v: Value = serde_json::from_str(&raw).map_err(|_| "MCP_ANCHOR_LEASE_INVALID".to_string())?;
    if !valid_anchor_lease(&v) || v.get("port").and_then(|x| x.as_i64()) != Some(port as i64) {
        return Err("MCP_ANCHOR_LEASE_INVALID".to_string());
    }
    Ok(Some(AnchorLease {
        version: v.get("version").and_then(|x| x.as_i64()).unwrap_or(1),
        kind: v.get("kind").and_then(|x| x.as_str()).unwrap_or("").to_string(),
        pid: v.get("pid").and_then(|x| x.as_i64()).unwrap_or(0) as u32,
        port,
        created_at: v.get("createdAt").and_then(|x| x.as_i64()).unwrap_or(0),
        public_url: v.get("publicUrl").and_then(|x| x.as_str()).unwrap_or("").to_string(),
        nonce: v.get("nonce").and_then(|x| x.as_str()).unwrap_or("").to_string(),
        tunnel_pid: v.get("tunnelPid").and_then(|x| x.as_i64()).and_then(|n| if n > 0 { Some(n as u32) } else { None }),
        tunnel_mode: v.get("tunnelMode").and_then(|x| x.as_str()).map(|s| s.to_string()),
    }))
}

fn write_anchor_lease(lease: &AnchorLease) -> Result<(), String> {
    let value = json!({
        "version": 1,
        "kind": "mcp_tunnel_anchor",
        "pid": lease.pid,
        "port": lease.port,
        "createdAt": lease.created_at,
        "publicUrl": lease.public_url,
        "nonce": lease.nonce,
        "tunnelPid": lease.tunnel_pid,
        "tunnelMode": lease.tunnel_mode,
    });
    if !valid_anchor_lease(&value) {
        return Err("MCP_ANCHOR_LEASE_INVALID".to_string());
    }
    let file = anchor_lease_path(lease.port);
    if let Some(dir) = file.parent() {
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700));
        }
        if std::fs::symlink_metadata(dir).map(|m| m.file_type().is_symlink()).unwrap_or(false) {
            return Err("MCP_ANCHOR_LEASE_DIRECTORY_UNSAFE".to_string());
        }
    }
    let text = format!("{}\n", serde_json::to_string(&value).unwrap_or_default());
    let mut opts = std::fs::OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut f = opts.open(&file).map_err(|e| e.to_string())?;
    f.write_all(text.as_bytes()).map_err(|e| e.to_string())?;
    Ok(())
}

fn clean_anchor_lease(lease: &AnchorLease) {
    if let Ok(Some(latest)) = read_anchor_lease(lease.port) {
        if latest.pid == lease.pid
            && latest.created_at == lease.created_at
            && latest.nonce == lease.nonce
            && latest.public_url == lease.public_url
        {
            let _ = std::fs::remove_file(anchor_lease_path(lease.port));
        }
    }
}

pub(crate) fn probe_anchor(lease: &AnchorLease) -> Result<Value, String> {
    if listener_owner_pid(lease.port) != Some(lease.pid) {
        return Err("MCP_ANCHOR_OS_LISTENER_UNVERIFIED".to_string());
    }
    #[cfg(windows)]
    if process_birth_verdict(lease.pid, lease.created_at) != "matched" {
        return Err("MCP_ANCHOR_PROCESS_BIRTH_UNVERIFIED".to_string());
    }
    let (status, body) = http_loopback(
        lease.port,
        "GET",
        "/_internal/anchor/status",
        Some(&lease.nonce),
        None,
        Duration::from_millis(3500),
    )?;
    if status != 200 {
        return Err("MCP_ANCHOR_PRIVATE_STATUS_UNAVAILABLE".to_string());
    }
    if body.len() > 4096 {
        return Err("MCP_ANCHOR_STATUS_OVERSIZED".to_string());
    }
    let s: Value = serde_json::from_str(&body).map_err(|_| "MCP_ANCHOR_PRIVATE_STATUS_MISMATCH".to_string())?;
    let geti = |k: &str| s.get(k).and_then(|v| v.as_i64());
    let tunnel_mode_ok = {
        let st_mode = s.get("tunnelMode").and_then(|v| v.as_str()).unwrap_or("quick");
        let lease_mode = lease.tunnel_mode.as_deref().unwrap_or("quick");
        st_mode == lease_mode
    };
    let pid_ok = match s.get("tunnelPid") {
        Some(Value::Null) => lease.tunnel_pid.is_none(),
        Some(Value::Number(n)) => Some(n.as_i64().unwrap_or(-1)) == lease.tunnel_pid.map(|p| p as i64),
        _ => false,
    };
    let owner_pid_ok = matches!(s.get("currentOwnerPid"), Some(Value::Null))
        || geti("currentOwnerPid").map(|v| v > 0).unwrap_or(false);
    let owner_port_ok = matches!(s.get("currentOwnerPort"), Some(Value::Null))
        || geti("currentOwnerPort").map(|v| v > 0).unwrap_or(false);
    let ok = s.get("version").and_then(|v| v.as_i64()) == Some(1)
        && s.get("kind").and_then(|v| v.as_str()) == Some("mcp_tunnel_anchor")
        && geti("pid") == Some(lease.pid as i64)
        && geti("port") == Some(lease.port as i64)
        && geti("startedAt") == Some(lease.created_at)
        && s.get("publicUrl").and_then(|v| v.as_str()) == Some(lease.public_url.as_str())
        && pid_ok
        && tunnel_mode_ok
        && matches!(s.get("ready"), Some(Value::Bool(_)))
        && geti("inFlightRequests").map(|v| v >= 0).unwrap_or(false)
        && owner_pid_ok
        && owner_port_ok;
    if !ok {
        return Err("MCP_ANCHOR_PRIVATE_STATUS_MISMATCH".to_string());
    }
    Ok(s)
}

// ---------------------------------------------------------------------------
// Managed owner lease (subset needed by observer + plan/activate CLI)
// ---------------------------------------------------------------------------

#[derive(Clone, Debug)]
#[allow(dead_code)]
pub(crate) struct ManagedLease {
    pub pid: u32,
    pub port: u16,
    pub nonce: String,
    pub created_at: i64,
    pub workspace: String,
}

pub(crate) fn read_managed_lease(port: u16) -> Result<Option<ManagedLease>, String> {
    let file = config_root().join(format!("mcp-owner-{port}.json"));
    if !file.exists() {
        return Ok(None);
    }
    let meta = std::fs::symlink_metadata(&file).map_err(|e| e.to_string())?;
    if !meta.file_type().is_file() || meta.file_type().is_symlink() || meta.len() > 8192 {
        return Err("Unsafe MCP tunnel owner lease".to_string());
    }
    let raw = std::fs::read_to_string(&file).map_err(|e| e.to_string())?;
    let v: Value = serde_json::from_str(&raw).map_err(|_| "Invalid MCP tunnel owner lease".to_string())?;
    let pid = v.get("pid").and_then(|x| x.as_i64());
    let lport = v.get("port").and_then(|x| x.as_i64());
    let nonce = v.get("nonce").and_then(|x| x.as_str()).unwrap_or("");
    let created = v.get("createdAt").and_then(|x| x.as_i64());
    let workspace = v.get("workspace").and_then(|x| x.as_str()).unwrap_or("");
    let valid = v.get("version").and_then(|x| x.as_i64()) == Some(1)
        && v.get("kind").and_then(|x| x.as_str()) == Some("managed_mcp_tunnel_owner")
        && pid.map(|p| p >= 1).unwrap_or(false)
        && lport == Some(port as i64)
        && is_hex64(nonce)
        && created.map(|c| c > 0).unwrap_or(false)
        && !workspace.is_empty()
        && workspace.len() <= 4096;
    if !valid {
        return Err("Invalid MCP tunnel owner lease".to_string());
    }
    Ok(Some(ManagedLease {
        pid: pid.unwrap_or(0) as u32,
        port,
        nonce: nonce.to_string(),
        created_at: created.unwrap_or(0),
        workspace: workspace.to_string(),
    }))
}

pub(crate) fn probe_owner_status(lease: &ManagedLease) -> Result<Value, String> {
    let (status, body) = http_loopback(
        lease.port,
        "GET",
        "/_internal/owner/status",
        Some(&lease.nonce),
        None,
        Duration::from_millis(2500),
    )?;
    if status != 200 {
        return Err("MCP_ANCHOR_TARGET_AUTH_FAILED".to_string());
    }
    if body.len() > 16384 {
        return Err("MCP_ANCHOR_TARGET_RESPONSE_TOO_LARGE".to_string());
    }
    serde_json::from_str(&body).map_err(|_| "MCP_ANCHOR_TARGET_STATUS_UNVERIFIED".to_string())
}

pub(crate) fn verify_managed_owner_identity(lease: &ManagedLease) -> Result<(), String> {
    // Mirrors TS: state file pid + kernel listener pid + Windows birth.
    // Polls until deadline (owner may still be writing state at call time).
    let deadline = Instant::now() + Duration::from_secs(15);
    loop {
        let state_file = home_state_dir().join(format!("mcp-{}.json", lease.port));
        let state_pid = std::fs::read_to_string(&state_file)
            .ok()
            .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
            .and_then(|v| v.get("pid").and_then(|x| x.as_i64()))
            .map(|p| p as u32);
        let listener = listener_owner_pid(lease.port);
        if state_pid == Some(lease.pid) && listener == Some(lease.pid) {
            #[cfg(windows)]
            {
                if process_birth_verdict(lease.pid, lease.created_at) == "matched" {
                    return Ok(());
                }
            }
            #[cfg(not(windows))]
            {
                return Ok(());
            }
        }
        if Instant::now() > deadline {
            return Err("MCP tunnel owner identity does not match state and kernel listener".to_string());
        }
        std::thread::sleep(Duration::from_millis(500));
    }
}

// ---------------------------------------------------------------------------
// Named tunnel spec / remote profile validation
// ---------------------------------------------------------------------------

fn valid_hostname(hostname: &str) -> bool {
    if hostname != hostname.to_lowercase()
        || hostname.len() < 4
        || hostname.len() > 253
        || hostname.ends_with(".trycloudflare.com")
        || hostname.ends_with(".cfargotunnel.com")
        || hostname == "localhost"
    {
        return false;
    }
    let labels: Vec<&str> = hostname.split('.').collect();
    if labels.len() < 2 {
        return false;
    }
    for label in &labels {
        if label.is_empty() || label.len() > 63 {
            return false;
        }
        let bytes = label.as_bytes();
        if !bytes[0].is_ascii_alphanumeric() || !bytes[bytes.len() - 1].is_ascii_alphanumeric() {
            return false;
        }
        if !label.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') {
            return false;
        }
    }
    labels.last().map(|l| l.chars().next().map(|c| c.is_ascii_alphabetic()).unwrap_or(false)).unwrap_or(false)
}

fn is_uuid(s: &str) -> bool {
    let parts: Vec<&str> = s.split('-').collect();
    parts.len() == 5
        && parts[0].len() == 8
        && parts[1].len() == 4
        && parts[2].len() == 4
        && parts[3].len() == 4
        && parts[4].len() == 12
        && parts.iter().all(|p| p.bytes().all(|b| b.is_ascii_hexdigit()))
        && parts[2].starts_with(['1', '2', '3', '4', '5', '6', '7', '8'])
        && parts[3].starts_with(['8', '9', 'a', 'b'])
}

fn regular_file(path: &Path) -> Result<u64, String> {
    if !path.is_absolute() {
        return Err("MCP_NAMED_PATH_NOT_ABSOLUTE".to_string());
    }
    let meta = std::fs::symlink_metadata(path).map_err(|e| e.to_string())?;
    if !meta.file_type().is_file() || meta.file_type().is_symlink() {
        return Err("MCP_NAMED_UNSAFE_FILE".to_string());
    }
    #[cfg(windows)]
    {
        // nlink check is Unix-only in std metadata; Windows file identity is
        // approximated by the regular-file + non-symlink checks above.
    }
    Ok(meta.len())
}

#[derive(Clone, Debug)]
struct NamedSpec {
    tunnel_id: String,
    hostname: String,
    credentials_file: String,
    cloudflared_path: String,
}

fn validate_named_spec(v: &Value) -> Result<NamedSpec, String> {
    let Some(obj) = v.as_object() else {
        return Err("MCP_NAMED_SPEC_INVALID".to_string());
    };
    let mut keys: Vec<&str> = obj.keys().map(|k| k.as_str()).collect();
    keys.sort();
    if keys.join(",") != "cloudflaredPath,credentialsFile,hostname,schemaVersion,tunnelId"
        || obj.get("schemaVersion").and_then(|x| x.as_i64()) != Some(1)
    {
        return Err("MCP_NAMED_SPEC_INVALID".to_string());
    }
    let tunnel_id = obj.get("tunnelId").and_then(|x| x.as_str()).unwrap_or("");
    let hostname = obj.get("hostname").and_then(|x| x.as_str()).unwrap_or("");
    let credentials_file = obj.get("credentialsFile").and_then(|x| x.as_str()).unwrap_or("");
    let cloudflared_path = obj.get("cloudflaredPath").and_then(|x| x.as_str()).unwrap_or("");
    if !is_uuid(tunnel_id) || credentials_file.is_empty() || cloudflared_path.is_empty() {
        return Err("MCP_NAMED_SPEC_INVALID".to_string());
    }
    if !valid_hostname(hostname) {
        return Err("MCP_NAMED_HOSTNAME_INVALID".to_string());
    }
    if !Path::new(credentials_file).is_absolute() || !Path::new(cloudflared_path).is_absolute() {
        return Err("MCP_NAMED_PATH_NOT_ABSOLUTE".to_string());
    }
    Ok(NamedSpec {
        tunnel_id: tunnel_id.to_string(),
        hostname: hostname.to_string(),
        credentials_file: credentials_file.to_string(),
        cloudflared_path: cloudflared_path.to_string(),
    })
}

fn read_named_spec(filename: &str) -> Result<NamedSpec, String> {
    let path = Path::new(filename);
    let size = regular_file(path)?;
    if !(40..=4096).contains(&size) {
        return Err("MCP_NAMED_SPEC_SIZE_INVALID".to_string());
    }
    let raw = std::fs::read_to_string(path).map_err(|e| e.to_string())?;
    let v: Value = serde_json::from_str(&raw).map_err(|_| "MCP_NAMED_SPEC_INVALID".to_string())?;
    validate_named_spec(&v)
}

fn validate_named_credentials(spec: &NamedSpec) -> Result<(), String> {
    let path = Path::new(&spec.credentials_file);
    let size = regular_file(path)?;
    if !(40..=32_768).contains(&size) {
        return Err("MCP_NAMED_CREDENTIALS_SIZE_INVALID".to_string());
    }
    let raw = std::fs::read_to_string(path).map_err(|e| e.to_string())?;
    let cred: Value = serde_json::from_str(&raw).map_err(|_| "MCP_NAMED_CREDENTIALS_INVALID".to_string())?;
    let tunnel_ok = cred.get("TunnelID").and_then(|x| x.as_str()) == Some(spec.tunnel_id.as_str());
    let account_ok = cred
        .get("AccountTag")
        .and_then(|x| x.as_str())
        .map(|s| !s.is_empty())
        .unwrap_or(false);
    let secret_ok = cred
        .get("TunnelSecret")
        .and_then(|x| x.as_str())
        .map(|s| !s.is_empty())
        .unwrap_or(false);
    if !tunnel_ok || !account_ok || !secret_ok {
        return Err("MCP_NAMED_CREDENTIALS_MISMATCH".to_string());
    }
    let bin = Path::new(&spec.cloudflared_path);
    let bin_size = regular_file(bin)?;
    let base = bin.file_name().and_then(|n| n.to_str()).unwrap_or("");
    let base_ok = {
        let lower = base.to_lowercase();
        lower == "cloudflared" || lower == "cloudflared.exe"
    };
    if bin_size < 1 || !base_ok {
        return Err("MCP_NAMED_BINARY_INVALID".to_string());
    }
    Ok(())
}

fn render_named_ingress(spec: &NamedSpec, port: u16) -> String {
    format!(
        "tunnel: {}\ncredentials-file: {}\ningress:\n  - hostname: {}\n    service: http://127.0.0.1:{}\n  - service: http_status:404\n",
        spec.tunnel_id, spec.credentials_file, spec.hostname, port
    )
}

fn verify_staged_named(spec: &NamedSpec, port: u16) -> Result<String, String> {
    validate_named_credentials(spec)?;
    if !(1024..=65535).contains(&(port as i64)) || port == 7888 || port == 9227 {
        return Err("MCP_NAMED_PORT_INVALID".to_string());
    }
    let rendered = render_named_ingress(spec, port);
    let config_file = config_root().join(format!("mcp-named-{port}.yml"));
    let size = regular_file(&config_file)?;
    if size > 8192 {
        return Err("MCP_NAMED_CONFIG_OVERSIZED".to_string());
    }
    let current = std::fs::read_to_string(&config_file).map_err(|e| e.to_string())?;
    if current != rendered {
        return Err("MCP_NAMED_CONFIG_CHANGED".to_string());
    }
    Ok(format!("https://{}/mcp", spec.hostname))
}

#[derive(Clone, Debug)]
#[allow(dead_code)]
pub(crate) struct RemoteProfile {
    pub(crate) tunnel_id: String,
    pub(crate) hostname: String,
    pub(crate) anchor_port: u16,
    pub(crate) owner_port: u16,
}

fn read_bounded_regular(path: &Path, limit: u64) -> Result<Vec<u8>, String> {
    if !path.is_absolute() {
        return Err("NAMED_REMOTE_PATH_NOT_ABSOLUTE".to_string());
    }
    let meta = std::fs::symlink_metadata(path).map_err(|e| e.to_string())?;
    if !meta.file_type().is_file() || meta.file_type().is_symlink() || meta.len() < 1 || meta.len() > limit {
        return Err("NAMED_REMOTE_FILE_UNSAFE".to_string());
    }
    std::fs::read(path).map_err(|e| e.to_string())
}

pub(crate) fn verify_remote_profile() -> Result<RemoteProfile, String> {
    let root = config_root();
    let file = root.join("mcp-named-tunnel-settings.json");
    let raw = read_bounded_regular(&file, 8192)?;
    let v: Value = serde_json::from_slice(&raw).map_err(|_| "NAMED_REMOTE_PROFILE_INVALID".to_string())?;
    let Some(obj) = v.as_object() else {
        return Err("NAMED_REMOTE_PROFILE_INVALID".to_string());
    };
    let mut keys: Vec<&str> = obj.keys().map(|k| k.as_str()).collect();
    keys.sort();
    let tunnel_id = obj.get("tunnelId").and_then(|x| x.as_str()).unwrap_or("").to_string();
    let hostname = obj.get("hostname").and_then(|x| x.as_str()).unwrap_or("").to_string();
    let token_file = obj.get("tokenFilePath").and_then(|x| x.as_str()).unwrap_or("").to_string();
    let cf_path = obj.get("cloudflaredPath").and_then(|x| x.as_str()).unwrap_or("").to_string();
    let anchor_port = obj.get("anchorPort").and_then(|x| x.as_i64()).unwrap_or(0);
    let owner_port = obj.get("ownerPort").and_then(|x| x.as_i64()).unwrap_or(0);
    let forbidden = [7888i64, 9227, 6759, 6789, 9877];
    let valid = keys.join(",")
        == "anchorPort,cloudflaredPath,connectorMode,credentialsFilePath,hostname,ownerPort,tokenFilePath,tunnelId,version"
        && obj.get("version").and_then(|x| x.as_i64()) == Some(1)
        && obj.get("connectorMode").and_then(|x| x.as_str()) == Some("remote-managed")
        && is_uuid(&tunnel_id)
        && obj.get("credentialsFilePath").and_then(|x| x.as_str()) == Some("")
        && (1024..=65535).contains(&anchor_port)
        && (1024..=65535).contains(&owner_port)
        && anchor_port != owner_port
        && !forbidden.contains(&anchor_port)
        && !forbidden.contains(&owner_port);
    if !valid || !valid_hostname(&hostname) {
        return Err("NAMED_REMOTE_PROFILE_INVALID".to_string());
    }
    let expected = root.join("private").join("cloudflare-named").join(format!("{tunnel_id}.token"));
    if Path::new(&token_file) != expected.as_path() {
        return Err("NAMED_REMOTE_TOKEN_NOT_IN_PRIVATE_PROFILE".to_string());
    }
    if let Some(parent) = expected.parent() {
        let meta = std::fs::symlink_metadata(parent).map_err(|e| e.to_string())?;
        if !meta.is_dir() || meta.file_type().is_symlink() {
            return Err("NAMED_REMOTE_TOKEN_DIRECTORY_UNSAFE".to_string());
        }
    }
    let raw_token = read_bounded_regular(&expected, 4096)?;
    let token_text = String::from_utf8_lossy(&raw_token).trim().to_string();
    // eyJ[A-Za-z0-9_\\-=]{60,4096}
    let token_body = token_text.strip_prefix("eyJ").unwrap_or("");
    if token_text.len() < 63
        || token_body.len() < 60
        || !token_text
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '='))
    {
        return Err("NAMED_REMOTE_TOKEN_INVALID".to_string());
    }
    let decoded = base64url_decode(&token_text).ok_or("NAMED_REMOTE_TOKEN_INVALID")?;
    let cred: Value = serde_json::from_slice(&decoded).map_err(|_| "NAMED_REMOTE_TOKEN_INVALID".to_string())?;
    let cred_tunnel = cred
        .get("t")
        .or_else(|| cred.get("TunnelID"))
        .and_then(|x| x.as_str())
        .unwrap_or("");
    let cred_account = cred
        .get("a")
        .or_else(|| cred.get("AccountTag"))
        .and_then(|x| x.as_str())
        .unwrap_or("");
    let cred_secret = cred
        .get("s")
        .or_else(|| cred.get("TunnelSecret"))
        .and_then(|x| x.as_str())
        .unwrap_or("");
    if cred_tunnel != tunnel_id || cred_account.len() < 8 || cred_secret.len() < 8 {
        return Err("NAMED_REMOTE_TOKEN_IDENTITY_MISMATCH".to_string());
    }
    let bin = Path::new(&cf_path);
    let bin_meta = std::fs::symlink_metadata(bin).map_err(|e| e.to_string())?;
    let base = bin.file_name().and_then(|n| n.to_str()).unwrap_or("").to_lowercase();
    if !bin.is_absolute()
        || !bin_meta.file_type().is_file()
        || bin_meta.file_type().is_symlink()
        || bin_meta.len() < 1
        || bin_meta.len() > 300_000_000
        || !(base == "cloudflared" || base == "cloudflared.exe")
    {
        return Err("NAMED_REMOTE_CLOUDFLARED_INVALID".to_string());
    }
    Ok(RemoteProfile {
        tunnel_id,
        hostname,
        anchor_port: anchor_port as u16,
        owner_port: owner_port as u16,
    })
}

fn base64url_decode(input: &str) -> Option<Vec<u8>> {
    use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
    let trimmed = input.trim_end_matches('=');
    URL_SAFE_NO_PAD.decode(trimmed).ok().or_else(|| {
        use base64::{engine::general_purpose::URL_SAFE, Engine as _};
        URL_SAFE.decode(input).ok()
    })
}

// ---------------------------------------------------------------------------
// Quick tunnel (cloudflared)
// ---------------------------------------------------------------------------

fn find_cloudflared_binary() -> Option<PathBuf> {
    // 1. Bundled next to installed state (matches ~/.superagent-r/bin layout).
    let bundled = config_root().join("bin").join(if cfg!(windows) { "cloudflared.exe" } else { "cloudflared" });
    if bundled.exists() {
        return Some(bundled);
    }
    // 2. PATH via where.exe / which.
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        if let Ok(out) = std::process::Command::new("where.exe")
            .arg("cloudflared")
            .creation_flags(CREATE_NO_WINDOW)
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::null())
            .output()
        {
            let text = String::from_utf8_lossy(&out.stdout);
            for line in text.lines() {
                let candidate = line.trim();
                if !candidate.is_empty() && Path::new(candidate).exists() {
                    return Some(PathBuf::from(candidate));
                }
            }
        }
        let mut candidates: Vec<PathBuf> = Vec::new();
        if let Ok(local) = std::env::var("LOCALAPPDATA") {
            let winget_base = Path::new(&local).join("Microsoft").join("WinGet").join("Packages");
            if let Ok(entries) = std::fs::read_dir(&winget_base) {
                for entry in entries.flatten() {
                    let name = entry.file_name().to_string_lossy().to_lowercase();
                    if name.contains("cloudflare.cloudflared") {
                        candidates.push(entry.path().join("cloudflared.exe"));
                    }
                }
            }
        }
        candidates.push(PathBuf::from(r"C:\ProgramData\chocolatey\bin\cloudflared.exe"));
        candidates.push(PathBuf::from(r"C:\Program Files\cloudflared\cloudflared.exe"));
        candidates.push(PathBuf::from(r"C:\Program Files (x86)\cloudflared\cloudflared.exe"));
        if let Some(home) = dirs_home() {
            candidates.push(home.join("scoop").join("shims").join("cloudflared.exe"));
        }
        for candidate in candidates {
            if candidate.exists() {
                return Some(candidate);
            }
        }
    }
    #[cfg(not(windows))]
    {
        if let Ok(out) = std::process::Command::new("which")
            .arg("cloudflared")
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::null())
            .output()
        {
            let text = String::from_utf8_lossy(&out.stdout);
            for line in text.lines() {
                let candidate = line.trim();
                if !candidate.is_empty() && Path::new(candidate).exists() {
                    return Some(PathBuf::from(candidate));
                }
            }
        }
    }
    None
}

fn dirs_home() -> Option<PathBuf> {
    std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from)
}

pub(crate) fn tunnel_state_path(port: u16) -> PathBuf {
    home_state_dir().join(format!("tunnel-{port}.json"))
}

fn read_tunnel_state(port: u16) -> Option<Value> {
    let file = tunnel_state_path(port);
    let raw = std::fs::read_to_string(file).ok()?;
    serde_json::from_str(&raw).ok()
}

fn active_tunnel_servers_in(dir: &Path) -> Vec<Value> {
    let Ok(rd) = std::fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut servers: Vec<Value> = Vec::new();
    for entry in rd.filter_map(|e| e.ok()) {
        let name = entry.file_name().to_string_lossy().to_string();
        if !(name.starts_with("tunnel-") && name.ends_with(".json")) {
            continue;
        }
        let Some(meta) = std::fs::read_to_string(entry.path())
            .ok()
            .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
        else {
            continue;
        };
        let pid = meta.get("pid").and_then(|v| v.as_i64()).unwrap_or(0);
        if pid > 0 && process_alive(pid as u32) {
            servers.push(meta);
        }
    }
    servers.sort_by_key(|v| v.get("port").and_then(|p| p.as_i64()).unwrap_or(0));
    servers
}

pub(crate) fn active_tunnel_servers() -> Vec<Value> {
    active_tunnel_servers_in(&home_state_dir())
}

fn is_own_quick_tunnel_process(pid: u32, local_url: &str) -> bool {
    if pid == 0 || local_url.is_empty() {
        return false;
    }
    let cmdline = process_command_line(pid).to_lowercase();
    cmdline.contains("cloudflared") && cmdline.contains(&format!("tunnel --url {}", local_url.to_lowercase()))
}

fn existing_quick_tunnel_on_port(port: u16) -> bool {
    let Some(meta) = read_tunnel_state(port) else {
        return false;
    };
    let pid = meta.get("pid").and_then(|v| v.as_i64()).unwrap_or(0);
    if pid <= 0 || !process_alive(pid as u32) {
        return false;
    }
    let local_url = format!("http://127.0.0.1:{port}");
    is_own_quick_tunnel_process(pid as u32, &local_url)
}

fn scan_tunnel_url(buffer: &mut String, chunk: &str) -> Option<String> {
    buffer.push_str(chunk);
    if buffer.chars().count() > 4096 {
        let skip = buffer.chars().count() - 4096;
        let trimmed: String = buffer.chars().skip(skip).collect();
        *buffer = trimmed;
    }
    // https://<label>.trycloudflare.com (case-insensitive, labels [a-zA-Z0-9-])
    let lower = buffer.to_lowercase();
    let marker = "https://";
    let mut search_from = 0usize;
    while let Some(rel) = lower[search_from..].find(marker) {
        let start = search_from + rel + marker.len();
        let rest = &lower[start..];
        if let Some(end) = rest.find(".trycloudflare.com") {
            let label = &rest[..end];
            if !label.is_empty()
                && label.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
            {
                return Some(format!("https://{label}.trycloudflare.com"));
            }
        }
        search_from = start;
        if search_from >= lower.len() {
            break;
        }
    }
    None
}

pub(crate) struct QuickTunnel {
    pub(crate) child_pid: u32,
    pub(crate) public_url: String,
    pub(crate) child: std::process::Child,
}

pub(crate) fn start_quick_tunnel(port: u16) -> Result<QuickTunnel, String> {
    let binary = find_cloudflared_binary().ok_or_else(|| {
        "cloudflared binary not found. Please install Cloudflare Tunnel".to_string()
    })?;
    let local_target = format!("http://127.0.0.1:{port}");
    let mut cmd = std::process::Command::new(&binary);
    cmd.args(["tunnel", "--url", &local_target, "--no-autoupdate"])
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    let mut child = cmd.spawn().map_err(|e| format!("failed to spawn cloudflared: {e}"))?;
    let child_pid = child.id();
    let (tx, rx) = std::sync::mpsc::channel::<String>();
    if let Some(mut out) = child.stdout.take() {
        let tx2 = tx.clone();
        std::thread::spawn(move || {
            let mut buf = [0u8; 4096];
            loop {
                match out.read(&mut buf) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        let _ = tx2.send(String::from_utf8_lossy(&buf[..n]).to_string());
                    }
                }
            }
        });
    }
    if let Some(mut err) = child.stderr.take() {
        let tx3 = tx.clone();
        std::thread::spawn(move || {
            let mut buf = [0u8; 4096];
            loop {
                match err.read(&mut buf) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        let _ = tx3.send(String::from_utf8_lossy(&buf[..n]).to_string());
                    }
                }
            }
        });
    }
    drop(tx);
    let deadline = Instant::now() + Duration::from_secs(30);
    let mut buffer = String::new();
    let public_url = loop {
        if Instant::now() > deadline {
            let _ = child.kill();
            return Err("Timed out after 30s waiting for Cloudflare Tunnel URL.".to_string());
        }
        match rx.recv_timeout(Duration::from_millis(500)) {
            Ok(chunk) => {
                if let Some(url) = scan_tunnel_url(&mut buffer, &chunk) {
                    break url;
                }
            }
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
                if let Ok(Some(_)) = child.try_wait() {
                    return Err("cloudflared exited before reporting a tunnel URL".to_string());
                }
            }
            Err(_) => {
                return Err("cloudflared output closed before reporting a tunnel URL".to_string());
            }
        }
    };
    // Persist tunnel state (mirrors cloudflareTunnel.saveTunnelState).
    let meta = json!({
        "pid": child_pid,
        "publicUrl": public_url,
        "localUrl": local_target,
        "port": port,
        "startedAt": now_ms_i64(),
        "serviceKind": "mcp-http",
    });
    if let Ok(text) = serde_json::to_string_pretty(&meta) {
        let _ = std::fs::create_dir_all(home_state_dir());
        let _ = std::fs::write(tunnel_state_path(port), text);
    }
    Ok(QuickTunnel { child_pid, public_url, child })
}

pub(crate) fn kill_process_tree(pid: u32) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let _ = std::process::Command::new("taskkill")
            .args(["/PID", &pid.to_string(), "/T", "/F"])
            .creation_flags(CREATE_NO_WINDOW)
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status();
    }
    #[cfg(not(windows))]
    {
        let _ = std::process::Command::new("kill").args(["-TERM", &pid.to_string()]).status();
    }
}

#[allow(dead_code)]
fn stop_quick_tunnel(port: u16, child: &mut Option<std::process::Child>) {
    if let Some(mut c) = child.take() {
        let pid = c.id();
        kill_process_tree(pid);
        let _ = c.wait();
    }
    let _ = std::fs::remove_file(tunnel_state_path(port));
}

// ---------------------------------------------------------------------------
// Anchor server state + HTTP control plane
// ---------------------------------------------------------------------------

#[derive(Clone, Debug)]
struct OwnerTarget {
    port: u16,
    pid: u32,
    started_at: i64,
    nonce: String,
}

#[derive(Clone, Debug)]
struct Plan {
    id: String,
    expires_at: i64,
    expected_previous_pid: Option<u32>,
    target: OwnerTarget,
    requires_drain: bool,
}

struct AnchorState {
    port: u16,
    nonce: String,
    created_at: i64,
    named_host: Option<String>,
    base_url: String,
    tunnel_pid: Option<u32>,
    owned_tunnel: bool,
    current: Option<OwnerTarget>,
    plan: Option<Plan>,
    in_flight: i64,
    switching: bool,
    closing: bool,
    shutdown_requested: bool,
    tunnel_child: Option<std::process::Child>,
}

impl AnchorState {
    fn redact_status(&self, self_pid: u32) -> Value {
        json!({
            "version": 1,
            "kind": "mcp_tunnel_anchor",
            "pid": self_pid,
            "port": self.port,
            "startedAt": self.created_at,
            "publicUrl": format!("{}/mcp", self.base_url),
            "tunnelPid": self.tunnel_pid,
            "tunnelMode": if self.named_host.is_some() { "named-external" } else { "quick" },
            "externalConnectorVerified": false,
            "currentOwnerPid": self.current.as_ref().map(|t| t.pid),
            "currentOwnerPort": self.current.as_ref().map(|t| t.port),
            "inFlightRequests": self.in_flight,
            "switching": self.switching,
            "ready": self.current.is_some(),
            "noImplicitReplay": true,
            "quickTunnelUrlNotRecoverable": self.named_host.is_none(),
            "shutdownRequested": self.shutdown_requested,
        })
    }
}

fn valid_target(v: &Value, anchor_port: u16) -> Option<OwnerTarget> {
    let port = v.get("port").and_then(|x| x.as_i64())?;
    let pid = v.get("pid").and_then(|x| x.as_i64())?;
    let started_at = v.get("startedAt").and_then(|x| x.as_i64())?;
    let nonce = v.get("nonce").and_then(|x| x.as_str())?;
    if !(1024..=65535).contains(&port)
        || port == anchor_port as i64
        || port == 7888
        || pid <= 0
        || started_at <= 0
        || !is_hex64(nonce)
    {
        return None;
    }
    Some(OwnerTarget {
        port: port as u16,
        pid: pid as u32,
        started_at,
        nonce: nonce.to_string(),
    })
}

fn verify_listener(port: u16, pid: u32) -> bool {
    listener_owner_pid(port) == Some(pid)
}

fn read_owner_status(state: &AnchorState, target: &OwnerTarget) -> Result<Value, String> {
    if !verify_listener(target.port, target.pid) {
        return Err("MCP_ANCHOR_TARGET_LISTENER_UNVERIFIED".to_string());
    }
    let (status, body) = http_loopback(
        target.port,
        "GET",
        "/_internal/owner/status",
        Some(&target.nonce),
        None,
        Duration::from_millis(2500),
    )?;
    if status != 200 {
        return Err("MCP_ANCHOR_TARGET_AUTH_FAILED".to_string());
    }
    if body.len() > 16384 {
        return Err("MCP_ANCHOR_TARGET_RESPONSE_TOO_LARGE".to_string());
    }
    let s: Value = serde_json::from_str(&body).map_err(|_| "MCP_ANCHOR_TARGET_STATUS_UNVERIFIED".to_string())?;
    let geti = |k: &str| s.get(k).and_then(|v| v.as_i64());
    let getb = |k: &str| s.get(k).and_then(|v| v.as_bool());
    let ok = s.get("kind").and_then(|v| v.as_str()) == Some("private_mcp_owner")
        && geti("pid") == Some(target.pid as i64)
        && geti("port") == Some(target.port as i64)
        && geti("startedAt") == Some(target.started_at)
        && s.get("publicUrl").and_then(|v| v.as_str()) == Some(format!("{}/mcp", state.base_url).as_str())
        && s.get("ingressMode").and_then(|v| v.as_str()) == Some("external-anchor")
        && getb("reloadable") == Some(true)
        && getb("backendHealthy") == Some(true)
        && geti("activeSessions").map(|v| v >= 0).unwrap_or(false)
        && geti("inFlightRequests").map(|v| v >= 0).unwrap_or(false)
        && matches!(s.get("draining"), Some(Value::Bool(_)))
        && matches!(s.get("oauthEnabled"), Some(Value::Bool(_)))
        && matches!(s.get("safeToolsOnly"), Some(Value::Bool(_)))
        && !(s.get("oauthEnabled").and_then(|v| v.as_bool()) == Some(true)
            && s.get("oauthStatePersistent").and_then(|v| v.as_bool()) != Some(true));
    if !ok {
        return Err("MCP_ANCHOR_TARGET_STATUS_UNVERIFIED".to_string());
    }
    Ok(s)
}

pub(crate) fn is_permitted_ingress(method: &str, raw_path: &str) -> bool {
    if raw_path.len() > 2048 {
        return false;
    }
    let path_only = raw_path.split('?').next().unwrap_or(raw_path);
    if path_only.contains('\\') || path_only.to_lowercase().contains("%2f") || path_only.to_lowercase().contains("%5c") || path_only.to_lowercase().contains("%00") {
        return false;
    }
    let pathname = path_only;
    if pathname == "/mcp" {
        return ["GET", "HEAD", "POST", "DELETE"].contains(&method);
    }
    if let Some(rest) = pathname.strip_prefix("/oauth/") {
        let full = format!("/oauth/{rest}");
        let endpoints: [(&str, &str); 5] = [
            ("GET", "/oauth/authorize"),
            ("POST", "/oauth/authorize"),
            ("POST", "/oauth/authorize/setup"),
            ("POST", "/oauth/token"),
            ("POST", "/oauth/register"),
        ];
        return endpoints.iter().any(|(m, p)| *m == method && *p == full);
    }
    if pathname.starts_with("/.well-known/") {
        return method == "GET"
            && [
                "/.well-known/oauth-protected-resource",
                "/.well-known/oauth-protected-resource/mcp",
                "/.well-known/oauth-authorization-server",
                "/.well-known/openid-configuration",
            ]
            .contains(&pathname);
    }
    false
}

const STRIP_HEADERS: &[&str] = &[
    "forwarded", "connection", "keep-alive", "te", "trailer", "upgrade",
    "transfer-encoding", "proxy-authorization", "proxy-authenticate", "proxy-connection",
];

fn sanitized_proxy_head(
    request_line: &str,
    headers: &[(String, String)],
    target_port: u16,
    body_len: usize,
) -> String {
    let mut out = format!("{request_line}\r\nHost: 127.0.0.1:{target_port}\r\n");
    for (key, value) in headers {
        let lower = key.to_lowercase();
        if lower == "host" || STRIP_HEADERS.contains(&lower.as_str())
            || lower.starts_with("x-forwarded-")
            || lower.starts_with("proxy-")
            || lower.starts_with("x-original-")
            || lower.starts_with("x-real-")
            || lower == "content-length"
        {
            continue;
        }
        out.push_str(&format!("{key}: {value}\r\n"));
    }
    out.push_str(&format!("Content-Length: {body_len}\r\nConnection: close\r\n\r\n"));
    out
}

pub(crate) struct HttpRequestHead {
    pub(crate) method: String,
    pub(crate) raw_target: String,
    pub(crate) version: String,
    pub(crate) headers: Vec<(String, String)>,
    pub(crate) content_length: usize,
    pub(crate) chunked: bool,
}

pub(crate) fn read_until_head(stream: &mut TcpStream, limit: usize) -> Result<(String, Vec<u8>), String> {
    let mut buf: Vec<u8> = Vec::new();
    let mut chunk = [0u8; 4096];
    loop {
        if let Some(pos) = find_subsequence(&buf, b"\r\n\r\n") {
            let head = String::from_utf8_lossy(&buf[..pos]).to_string();
            let rest = buf[pos + 4..].to_vec();
            return Ok((head, rest));
        }
        if buf.len() > limit {
            return Err("header too large".to_string());
        }
        match stream.read(&mut chunk) {
            Ok(0) => return Err("eof before headers".to_string()),
            Ok(n) => buf.extend_from_slice(&chunk[..n]),
            Err(e) => return Err(e.to_string()),
        }
    }
}

fn find_subsequence(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack.windows(needle.len()).position(|w| w == needle)
}

pub(crate) fn parse_head(head: &str) -> Result<HttpRequestHead, String> {
    let mut lines = head.lines();
    let request_line = lines.next().ok_or("missing request line")?;
    let mut parts = request_line.split_whitespace();
    let method = parts.next().unwrap_or("").to_string();
    let raw_target = parts.next().unwrap_or("/").to_string();
    let version = parts.next().unwrap_or("HTTP/1.1").to_string();
    let mut headers = Vec::new();
    let mut content_length: usize = 0;
    let mut chunked = false;
    for line in lines {
        if let Some((k, v)) = line.split_once(':') {
            let key = k.trim().to_string();
            let value = v.trim().to_string();
            let lower = key.to_lowercase();
            if lower == "content-length" {
                content_length = value.parse().unwrap_or(0);
            } else if lower == "transfer-encoding" && value.to_lowercase().contains("chunked") {
                chunked = true;
            }
            headers.push((key, value));
        }
    }
    Ok(HttpRequestHead { method, raw_target, version, headers, content_length, chunked })
}

fn read_exact_bytes(stream: &mut TcpStream, prefix: &[u8], n: usize) -> Result<Vec<u8>, String> {
    let mut out: Vec<u8> = prefix.to_vec();
    let mut chunk = [0u8; 8192];
    while out.len() < n {
        match stream.read(&mut chunk) {
            Ok(0) => break,
            Ok(m) => out.extend_from_slice(&chunk[..m.min(n - out.len())]),
            Err(e) => return Err(e.to_string()),
        }
    }
    out.truncate(n);
    Ok(out)
}

fn read_chunked_body(stream: &mut TcpStream, prefix: &[u8]) -> Result<Vec<u8>, String> {
    let mut pending: Vec<u8> = prefix.to_vec();
    let mut out: Vec<u8> = Vec::new();
    loop {
        // Ensure a full line is buffered.
        while find_subsequence(&pending, b"\r\n").is_none() {
            let mut chunk = [0u8; 4096];
            match stream.read(&mut chunk) {
                Ok(0) => return Ok(out),
                Ok(n) => pending.extend_from_slice(&chunk[..n]),
                Err(e) => return Err(e.to_string()),
            }
        }
        let line_end = find_subsequence(&pending, b"\r\n").unwrap_or(0);
        let size_str = String::from_utf8_lossy(&pending[..line_end]).to_string();
        let size_str = size_str.split(';').next().unwrap_or("0").trim();
        let size = usize::from_str_radix(size_str, 16).unwrap_or(0);
        pending.drain(..line_end + 2);
        if size == 0 {
            // Consume trailers until empty line (bounded best effort).
            break;
        }
        while pending.len() < size + 2 {
            let mut chunk = [0u8; 4096];
            match stream.read(&mut chunk) {
                Ok(0) => break,
                Ok(n) => pending.extend_from_slice(&chunk[..n]),
                Err(e) => return Err(e.to_string()),
            }
        }
        let take = size.min(pending.len());
        out.extend_from_slice(&pending[..take]);
        pending.drain(..take.min(pending.len()));
        if pending.len() >= 2 {
            pending.drain(..2);
        }
    }
    Ok(out)
}

pub(crate) fn read_request_body(stream: &mut TcpStream, head: &HttpRequestHead, prefix: &[u8]) -> Result<Vec<u8>, String> {
    if head.chunked {
        read_chunked_body(stream, prefix)
    } else if head.content_length > 0 {
        read_exact_bytes(stream, prefix, head.content_length)
    } else {
        Ok(Vec::new())
    }
}

fn write_response(stream: &mut TcpStream, status: u16, body: &str) {
    let reason = match status {
        200 => "OK",
        400 => "Bad Request",
        401 => "Unauthorized",
        404 => "Not Found",
        409 => "Conflict",
        500 => "Internal Server Error",
        502 => "Bad Gateway",
        503 => "Service Unavailable",
        _ => "Status",
    };
    let resp = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json\r\nCache-Control: no-store\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
        body.len(),
        body
    );
    let _ = stream.write_all(resp.as_bytes());
    let _ = stream.flush();
}

fn handle_control(
    state: &Arc<Mutex<AnchorState>>,
    self_pid: u32,
    stop_flag: &Arc<AtomicBool>,
    route: &str,
    method: &str,
    body: &Value,
    stream: &mut TcpStream,
) {
    match route {
        "/_internal/anchor/status" if method == "GET" => {
            let st = state.lock().unwrap();
            let payload = st.redact_status(self_pid);
            write_response(stream, 200, &payload.to_string());
        }
        "/_internal/anchor/shutdown" if method == "POST" => {
            let result: Result<Value, String> = (|| {
                let mut st = state.lock().unwrap();
                if st.named_host.is_none() {
                    return Err("MCP_NAMED_ANCHOR_SHUTDOWN_UNAVAILABLE".to_string());
                }
                let expected_url = format!("{}/mcp", st.base_url);
                if body.get("reviewed").and_then(|v| v.as_bool()) != Some(true)
                    || body.get("expectedAnchorPid").and_then(|v| v.as_i64()) != Some(self_pid as i64)
                    || body.get("expectedPort").and_then(|v| v.as_i64()) != Some(st.port as i64)
                    || body.get("expectedPublicUrl").and_then(|v| v.as_str()) != Some(expected_url.as_str())
                    || body.get("expectedCurrentOwnerPid").map(|v| !v.is_null()).unwrap_or(true)
                {
                    return Err("MCP_NAMED_ANCHOR_SHUTDOWN_NOT_REVIEWED".to_string());
                }
                if st.shutdown_requested || st.closing || st.switching || st.plan.is_some() || st.current.is_some() || st.in_flight != 0 {
                    return Err("MCP_ANCHOR_NOT_IDLE_OR_DETACHED".to_string());
                }
                st.shutdown_requested = true;
                Ok(json!({
                    "accepted": true,
                    "anchorPid": self_pid,
                    "publicUrl": expected_url,
                    "noQuickTunnelMutation": true,
                }))
            })();
            match result {
                Ok(payload) => {
                    write_response(stream, 200, &payload.to_string());
                    stop_flag.store(true, Ordering::SeqCst);
                }
                Err(e) => write_response(stream, 409, &json!({ "error": e }).to_string()),
            }
        }
        "/_internal/anchor/detach" if method == "POST" => {
            let result: Result<Value, String> = (|| {
                let selected = {
                    let mut st = state.lock().unwrap();
                    if st.named_host.is_none() {
                        return Err("MCP_NAMED_ANCHOR_DETACH_UNAVAILABLE".to_string());
                    }
                    let expected_url = format!("{}/mcp", st.base_url);
                    if body.get("reviewed").and_then(|v| v.as_bool()) != Some(true)
                        || body.get("expectedAnchorPid").and_then(|v| v.as_i64()) != Some(self_pid as i64)
                        || body.get("expectedPort").and_then(|v| v.as_i64()) != Some(st.port as i64)
                        || body.get("expectedPublicUrl").and_then(|v| v.as_str()) != Some(expected_url.as_str())
                        || body.get("expectedOwnerPid").and_then(|v| v.as_i64()) != st.current.as_ref().map(|c| c.pid as i64)
                        || body.get("expectedOwnerPort").and_then(|v| v.as_i64()) != st.current.as_ref().map(|c| c.port as i64)
                    {
                        return Err("MCP_ANCHOR_DETACH_NOT_REVIEWED".to_string());
                    }
                    if st.shutdown_requested || st.closing || st.switching || st.plan.is_some() || st.in_flight != 0 || st.current.is_none() {
                        return Err("MCP_ANCHOR_DETACH_BUSY".to_string());
                    }
                    st.switching = true;
                    st.current.clone().unwrap()
                };
                let outcome = (|| {
                    let st = state.lock().unwrap();
                    let owner = read_owner_status(&st, &selected)?;
                    if owner.get("pid").and_then(|v| v.as_i64()) != Some(selected.pid as i64)
                        || owner.get("port").and_then(|v| v.as_i64()) != Some(selected.port as i64)
                        || owner.get("draining").and_then(|v| v.as_bool()) != Some(true)
                        || owner.get("activeSessions").and_then(|v| v.as_i64()) != Some(0)
                        || owner.get("inFlightRequests").and_then(|v| v.as_i64()) != Some(0)
                        || owner.get("inFlightToolCalls").and_then(|v| v.as_i64()) != Some(0)
                        || st.in_flight != 0
                        || st.current.as_ref().map(|c| (c.pid, c.port)) != Some((selected.pid, selected.port))
                    {
                        return Err("MCP_ANCHOR_DETACH_OWNER_NOT_DRAINED".to_string());
                    }
                    Ok(())
                })();
                {
                    let mut st = state.lock().unwrap();
                    st.switching = false;
                    if outcome.is_ok() {
                        st.current = None;
                        st.plan = None;
                    }
                }
                outcome?;
                let st = state.lock().unwrap();
                Ok(json!({
                    "detached": true,
                    "ownerPid": selected.pid,
                    "anchorPid": self_pid,
                    "publicUrl": format!("{}/mcp", st.base_url),
                    "noQuickTunnelMutation": true,
                    "noRequestReplay": true,
                }))
            })();
            match result {
                Ok(payload) => write_response(stream, 200, &payload.to_string()),
                Err(e) => write_response(stream, 409, &json!({ "error": e }).to_string()),
            }
        }
        "/_internal/anchor/plan" if method == "POST" => {
            let result: Result<Value, String> = (|| {
                let (next, current_snapshot, base_url, anchor_port) = {
                    let st = state.lock().unwrap();
                    if st.switching || st.closing || st.shutdown_requested {
                        return Err("MCP_ANCHOR_BUSY".to_string());
                    }
                    let next = body
                        .get("target")
                        .and_then(|t| valid_target(t, st.port))
                        .ok_or_else(|| "MCP_ANCHOR_INVALID_TARGET".to_string())?;
                    if body.get("expectedAnchorPid").and_then(|v| v.as_i64()) != Some(self_pid as i64)
                        || body.get("expectedPublicUrl").and_then(|v| v.as_str()) != Some(format!("{}/mcp", st.base_url).as_str())
                        || body.get("expectedPreviousPid").and_then(|v| v.as_i64()) != st.current.as_ref().map(|c| c.pid as i64)
                    {
                        return Err("MCP_ANCHOR_PLAN_IDENTITY_CHANGED".to_string());
                    }
                    if st.current.as_ref().map(|c| c.port) == Some(next.port) {
                        return Err("MCP_ANCHOR_TARGET_ALREADY_ACTIVE".to_string());
                    }
                    (next, st.current.clone(), st.base_url.clone(), st.port)
                };
                let (plan_id, requires_drain, expected_previous) = {
                    let mut st = state.lock().unwrap();
                    let new_status = read_owner_status(&st, &next)?;
                    if new_status.get("draining").and_then(|v| v.as_bool()) == Some(true) {
                        return Err("MCP_ANCHOR_NEW_OWNER_DRAINING".to_string());
                    }
                    let old_status = match &current_snapshot {
                        Some(cur) => Some(read_owner_status(&st, cur)?),
                        None => None,
                    };
                    if let Some(old) = &old_status {
                        if old.get("oauthEnabled") != new_status.get("oauthEnabled")
                            || old.get("safeToolsOnly") != new_status.get("safeToolsOnly")
                        {
                            return Err("MCP_ANCHOR_SECURITY_MODE_MISMATCH".to_string());
                        }
                    }
                    let requires_drain = match &old_status {
                        Some(old) => {
                            old.get("draining").and_then(|v| v.as_bool()) != Some(true)
                                || old.get("activeSessions").and_then(|v| v.as_i64()) != Some(0)
                                || old.get("inFlightRequests").and_then(|v| v.as_i64()) != Some(0)
                                || st.in_flight != 0
                        }
                        None => false,
                    };
                    let plan = Plan {
                        id: hex_encode(&rand_bytes(16)),
                        expires_at: now_ms_i64() + 120_000,
                        expected_previous_pid: current_snapshot.as_ref().map(|c| c.pid),
                        target: next.clone(),
                        requires_drain,
                    };
                    let out = (
                        plan.id.clone(),
                        plan.requires_drain,
                        plan.expected_previous_pid,
                    );
                    st.plan = Some(plan);
                    out
                };
                let _ = (base_url, anchor_port);
                Ok(json!({
                    "planId": plan_id,
                    "expiresAt": now_ms_i64() + 120_000,
                    "expectedAnchorPid": self_pid,
                    "expectedPreviousPid": expected_previous,
                    "expectedPublicUrl": format!("{}/mcp", {
                        let st = state.lock().unwrap();
                        st.base_url.clone()
                    }),
                    "newOwnerPid": next.pid,
                    "newOwnerPort": next.port,
                    "requiresDrain": requires_drain,
                    "noTunnelRestart": true,
                    "noImplicitReplay": true,
                }))
            })();
            match result {
                Ok(payload) => write_response(stream, 200, &payload.to_string()),
                Err(e) => write_response(stream, 409, &json!({ "error": e }).to_string()),
            }
        }
        "/_internal/anchor/activate" if method == "POST" => {
            let result: Result<Value, String> = (|| {
                let selected = {
                    let mut st = state.lock().unwrap();
                    if st.switching || st.closing || st.shutdown_requested {
                        return Err("MCP_ANCHOR_BUSY".to_string());
                    }
                    let plan = st.plan.clone();
                    let Some(plan) = plan else {
                        return Err("MCP_ANCHOR_ACTIVATION_NOT_REVIEWED_OR_STALE".to_string());
                    };
                    let plan_id_ok = body
                        .get("planId")
                        .and_then(|v| v.as_str())
                        .map(|id| sha_equal(id, &plan.id))
                        .unwrap_or(false);
                    if !plan_id_ok
                        || body.get("reviewed").and_then(|v| v.as_bool()) != Some(true)
                        || plan.expires_at < now_ms_i64()
                        || body.get("expectedAnchorPid").and_then(|v| v.as_i64()) != Some(self_pid as i64)
                        || body.get("expectedPublicUrl").and_then(|v| v.as_str()) != Some(format!("{}/mcp", st.base_url).as_str())
                        || body.get("expectedPreviousPid").and_then(|v| v.as_i64()) != st.current.as_ref().map(|c| c.pid as i64)
                        || body.get("expectedNextOwnerPid").and_then(|v| v.as_i64()) != Some(plan.target.pid as i64)
                        || body.get("expectedNextOwnerPort").and_then(|v| v.as_i64()) != Some(plan.target.port as i64)
                        || plan.expected_previous_pid != st.current.as_ref().map(|c| c.pid)
                    {
                        return Err("MCP_ANCHOR_ACTIVATION_NOT_REVIEWED_OR_STALE".to_string());
                    }
                    st.switching = true;
                    plan.target.clone()
                };
                let outcome: Result<Option<u32>, String> = (|| {
                    let st = state.lock().unwrap();
                    if st.in_flight != 0 {
                        return Err("MCP_ANCHOR_ACTIVE_REQUESTS".to_string());
                    }
                    let old_status = match &st.current {
                        Some(cur) => {
                            let s = read_owner_status(&st, cur)?;
                            if s.get("draining").and_then(|v| v.as_bool()) != Some(true)
                                || s.get("activeSessions").and_then(|v| v.as_i64()) != Some(0)
                                || s.get("inFlightRequests").and_then(|v| v.as_i64()) != Some(0)
                            {
                                return Err("MCP_ANCHOR_OLD_OWNER_NOT_DRAINED".to_string());
                            }
                            Some(s)
                        }
                        None => None,
                    };
                    let next_status = read_owner_status(&st, &selected)?;
                    if next_status.get("draining").and_then(|v| v.as_bool()) == Some(true) {
                        return Err("MCP_ANCHOR_NEW_OWNER_DRAINING".to_string());
                    }
                    if let Some(old) = &old_status {
                        if old.get("oauthEnabled") != next_status.get("oauthEnabled")
                            || old.get("safeToolsOnly") != next_status.get("safeToolsOnly")
                        {
                            return Err("MCP_ANCHOR_SECURITY_MODE_MISMATCH".to_string());
                        }
                    }
                    if st.in_flight != 0 {
                        return Err("MCP_ANCHOR_ACTIVATION_RACED".to_string());
                    }
                    Ok(old_status.as_ref().and_then(|s| s.get("pid").and_then(|v| v.as_i64())).map(|p| p as u32))
                })();
                let previous_pid = match outcome {
                    Ok(p) => {
                        let mut st = state.lock().unwrap();
                        st.current = Some(selected.clone());
                        st.plan = None;
                        p
                    }
                    Err(e) => {
                        let mut st = state.lock().unwrap();
                        st.switching = false;
                        return Err(e);
                    }
                };
                {
                    let mut st = state.lock().unwrap();
                    st.switching = false;
                }
                let st = state.lock().unwrap();
                Ok(json!({
                    "success": true,
                    "publicUrl": format!("{}/mcp", st.base_url),
                    "anchorPid": self_pid,
                    "ownerPid": selected.pid,
                    "previousOwnerPid": previous_pid,
                    "noTunnelRestart": true,
                    "noImplicitReplay": true,
                }))
            })();
            match result {
                Ok(payload) => write_response(stream, 200, &payload.to_string()),
                Err(e) => write_response(stream, 409, &json!({ "error": e }).to_string()),
            }
        }
        _ => {
            let _ = write_response(stream, 404, "");
        }
    }
}

fn hex_encode(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn proxy_to_owner(
    state: &Arc<Mutex<AnchorState>>,
    mut client: TcpStream,
    head: &HttpRequestHead,
    body_prefix: Vec<u8>,
) {
    let serving = {
        let st = state.lock().unwrap();
        if st.switching || st.closing || st.shutdown_requested {
            None
        } else {
            st.current.clone()
        }
    };
    let Some(serving) = serving else {
        write_response(&mut client, 503, "{\"error\":\"MCP_ANCHOR_TARGET_UNAVAILABLE\"}");
        return;
    };
    if !verify_listener(serving.port, serving.pid) {
        write_response(&mut client, 503, "{\"error\":\"MCP_ANCHOR_TARGET_UNAVAILABLE\"}");
        return;
    }
    {
        let mut st = state.lock().unwrap();
        st.in_flight += 1;
    }
    let result = (|| -> Result<(), String> {
        let body = read_request_body(&mut client, head, &body_prefix)?;
        let mut upstream = TcpStream::connect(("127.0.0.1", serving.port))
            .map_err(|_| "upstream connect failed".to_string())?;
        upstream.set_read_timeout(Some(Duration::from_secs(600))).ok();
        let request_line = format!("{} {} {}", head.method, head.raw_target, head.version);
        let out_head = sanitized_proxy_head(&request_line, &head.headers, serving.port, body.len());
        upstream.write_all(out_head.as_bytes()).map_err(|e| e.to_string())?;
        upstream.write_all(&body).map_err(|e| e.to_string())?;
        upstream.flush().ok();
        let (resp_head_text, resp_prefix) = read_until_head(&mut upstream, 64 * 1024)?;
        let resp_head = parse_head(&resp_head_text)?;
        // Stream response head back (drop hop-by-hop), then body by CL/chunked.
        let status_line = resp_head_text.lines().next().unwrap_or("HTTP/1.1 502 Bad Gateway").to_string();
        let mut down_head = format!("{status_line}\r\n");
        for (k, v) in &resp_head.headers {
            let lower = k.to_lowercase();
            if STRIP_HEADERS.contains(&lower.as_str()) {
                continue;
            }
            down_head.push_str(&format!("{k}: {v}\r\n"));
        }
        down_head.push_str("Connection: close\r\n\r\n");
        client.write_all(down_head.as_bytes()).map_err(|e| e.to_string())?;
        if resp_head.chunked {
            // Forward dechunked body re-chunked minimally: read all then send CL-less chunked.
            let decoded = read_chunked_body(&mut upstream, &resp_prefix)?;
            let mut remaining: &[u8] = &decoded;
            while !remaining.is_empty() {
                let take = remaining.len().min(8192);
                client
                    .write_all(format!("{:x}\r\n", take).as_bytes())
                    .map_err(|e| e.to_string())?;
                client.write_all(&remaining[..take]).map_err(|e| e.to_string())?;
                client.write_all(b"\r\n").map_err(|e| e.to_string())?;
                remaining = &remaining[take..];
            }
            client.write_all(b"0\r\n\r\n").map_err(|e| e.to_string())?;
        } else if resp_head.content_length > 0 {
            let bytes = read_exact_bytes(&mut upstream, &resp_prefix, resp_head.content_length)?;
            client.write_all(&bytes).map_err(|e| e.to_string())?;
        } else {
            // No length: stream until EOF.
            if !resp_prefix.is_empty() {
                client.write_all(&resp_prefix).map_err(|e| e.to_string())?;
            }
            let mut buf = [0u8; 8192];
            loop {
                match upstream.read(&mut buf) {
                    Ok(0) => break,
                    Ok(n) => {
                        client.write_all(&buf[..n]).map_err(|e| e.to_string())?;
                    }
                    Err(_) => break,
                }
            }
        }
        let _ = client.flush();
        Ok(())
    })();
    {
        let mut st = state.lock().unwrap();
        st.in_flight = (st.in_flight - 1).max(0);
    }
    if result.is_err() {
        write_response(&mut client, 502, "");
    }
}

fn handle_connection(
    mut stream: TcpStream,
    state: Arc<Mutex<AnchorState>>,
    stop_flag: Arc<AtomicBool>,
    self_pid: u32,
) {
    stream.set_read_timeout(Some(Duration::from_secs(30))).ok();
    let (head_text, prefix) = match read_until_head(&mut stream, 64 * 1024) {
        Ok(v) => v,
        Err(_) => return,
    };
    let head = match parse_head(&head_text) {
        Ok(h) => h,
        Err(_) => {
            write_response(&mut stream, 400, "");
            return;
        }
    };
    let raw_target = head.raw_target.clone();
    let pathname = raw_target.split('?').next().unwrap_or("").to_string();

    if pathname.starts_with("/_internal/anchor/") {
        let peer_ok = stream
            .peer_addr()
            .map(|a| a.ip().is_loopback())
            .unwrap_or(false);
        let host_ok = head.headers.iter().any(|(k, v)| {
            k.eq_ignore_ascii_case("host")
                && (v.eq_ignore_ascii_case(&format!("127.0.0.1:{}", state.lock().unwrap().port))
                    || v.eq_ignore_ascii_case(&format!("localhost:{}", state.lock().unwrap().port)))
        });
        if !peer_ok || !host_ok {
            write_response(&mut stream, 404, "");
            return;
        }
        let bearer = head
            .headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case("authorization"))
            .map(|(_, v)| v.strip_prefix("Bearer ").unwrap_or(v.as_str()).trim().to_string())
            .unwrap_or_default();
        let expected = state.lock().unwrap().nonce.clone();
        if !sha_equal(&bearer, &expected) {
            write_response(&mut stream, 401, "");
            return;
        }
        // Body (bounded 4096 for control routes, mirroring readJsonBounded).
        let body_value: Value = if head.method == "POST" {
            match read_request_body(&mut stream, &head, &prefix) {
                Ok(bytes) => {
                    if bytes.len() > 4096 {
                        write_response(&mut stream, 409, "{\"error\":\"MCP_ANCHOR_CONTROL_TOO_LARGE\"}");
                        return;
                    }
                    serde_json::from_slice::<Value>(&bytes).unwrap_or(Value::Null)
                }
                Err(_) => Value::Null,
            }
        } else {
            Value::Null
        };
        handle_control(&state, self_pid, &stop_flag, &pathname, &head.method, &body_value, &mut stream);
        return;
    }

    if !is_permitted_ingress(&head.method, &raw_target) {
        write_response(&mut stream, 404, "");
        return;
    }
    proxy_to_owner(&state, stream, &head, prefix);
}

#[cfg(windows)]
mod ctrl_handler {
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::OnceLock;

    static STOP: OnceLock<AtomicBool> = OnceLock::new();

    extern "system" fn handler(_ctrl_type: u32) -> i32 {
        if let Some(flag) = STOP.get() {
            flag.store(true, Ordering::SeqCst);
        }
        1
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn SetConsoleCtrlHandler(handler: Option<extern "system" fn(u32) -> i32>, add: bool) -> i32;
    }

    pub fn install(flag: &'static AtomicBool) {
        let _ = STOP.set(AtomicBool::new(false));
        // Bridge: replace OnceLock storage with the caller's flag by
        // leaking a reference swap is unnecessary — we instead store into
        // the caller's flag via a raw pointer cast handled by caller.
        let _ = flag;
        unsafe {
            SetConsoleCtrlHandler(Some(handler), true);
        }
    }

    pub fn triggered() -> bool {
        STOP.get().map(|f| f.load(Ordering::SeqCst)).unwrap_or(false)
    }
}

struct AnchorServer {
    state: Arc<Mutex<AnchorState>>,
    stop_flag: Arc<AtomicBool>,
    thread: Option<std::thread::JoinHandle<()>>,
}

impl AnchorServer {
    fn start(state: AnchorState) -> Result<AnchorServer, String> {
        let port = state.port;
        let listener = TcpListener::bind(("127.0.0.1", port)).map_err(|e| e.to_string())?;
        listener.set_nonblocking(true).ok();
        // Quick tunnel launch happens after listen (mirrors TS order:
        // listen first, then launch()).
        let stop_flag = Arc::new(AtomicBool::new(false));
        let shared = Arc::new(Mutex::new(state));
        let handle = {
            let shared = shared.clone();
            let stop_flag = stop_flag.clone();
            std::thread::spawn(move || {
                let self_pid = std::process::id();
                loop {
                    if stop_flag.load(Ordering::SeqCst) {
                        break;
                    }
                    match listener.accept() {
                        Ok((stream, _)) => {
                            // On Windows, sockets accepted from a non-blocking listener
                            // inherit non-blocking mode and fail with WSAEWOULDBLOCK.
                            let _ = stream.set_nonblocking(false);
                            let shared = shared.clone();
                            let stop_flag = stop_flag.clone();
                            std::thread::spawn(move || {
                                handle_connection(stream, shared, stop_flag, self_pid);
                            });
                        }
                        Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                            std::thread::sleep(Duration::from_millis(100));
                        }
                        Err(_) => {
                            std::thread::sleep(Duration::from_millis(100));
                        }
                    }
                }
            })
        };
        Ok(AnchorServer {
            state: shared,
            stop_flag,
            thread: Some(handle),
        })
    }

    fn close(&mut self) {
        self.stop_flag.store(true, Ordering::SeqCst);
        let (child, owned) = {
            let mut st = self.state.lock().unwrap();
            st.closing = true;
            (st.tunnel_child.take(), st.owned_tunnel)
        };
        if owned {
            if let Some(mut c) = child {
                let pid = c.id();
                kill_process_tree(pid);
                let _ = c.wait();
            }
            let port = self.state.lock().unwrap().port;
            let _ = std::fs::remove_file(tunnel_state_path(port));
        }
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
    }
}

fn public_origin(raw: &str) -> Result<String, String> {
    // https://<host> exactly (no userinfo/port/query/fragment, path "/").
    let Some(rest) = raw.strip_prefix("https://") else {
        return Err("MCP_ANCHOR_INVALID_PUBLIC_URL".to_string());
    };
    if rest.is_empty() || rest.contains(['/', '?', '#', '@']) || rest.contains(':') {
        return Err("MCP_ANCHOR_INVALID_PUBLIC_URL".to_string());
    }
    Ok(format!("https://{rest}"))
}

fn observe_anchor(port: u16) -> Value {
    let now = now_ms_i64();
    let base = |level: &str, code: &str| {
        json!({
            "version": 1,
            "observedAt": now,
            "port": port,
            "level": level,
            "code": code,
            "publicUrl": null,
            "anchorPid": null,
            "tunnelPid": null,
            "ownerPid": null,
            "ownerPort": null,
            "noAutomaticTunnelRestart": true,
            "remoteEdgeCertified": false,
            "operatorReviewRequired": level == "degraded" || level == "unavailable",
        })
    };
    let lease = match read_anchor_lease(port) {
        Ok(Some(l)) => l,
        _ => return base("unavailable", "ANCHOR_LEASE_UNAVAILABLE"),
    };
    if lease.port != port {
        return base("unavailable", "ANCHOR_IDENTITY_UNVERIFIED");
    }
    let proof = match probe_anchor(&lease) {
        Ok(p) => p,
        Err(_) => return base("unavailable", "ANCHOR_IDENTITY_UNVERIFIED"),
    };
    if proof.get("pid").and_then(|v| v.as_i64()) != Some(lease.pid as i64)
        || proof.get("port").and_then(|v| v.as_i64()) != Some(port as i64)
        || proof.get("startedAt").and_then(|v| v.as_i64()) != Some(lease.created_at)
        || proof.get("publicUrl").and_then(|v| v.as_str()) != Some(lease.public_url.as_str())
    {
        return base("unavailable", "ANCHOR_IDENTITY_UNVERIFIED");
    }
    let mut out = base("unavailable", "ANCHOR_LEASE_UNAVAILABLE");
    if let Some(map) = out.as_object_mut() {
        map.insert("publicUrl".to_string(), Value::String(lease.public_url.clone()));
        map.insert("anchorPid".to_string(), json!(lease.pid));
        map.insert("tunnelPid".to_string(), lease.tunnel_pid.map(|p| json!(p)).unwrap_or(Value::Null));
    }
    if lease.tunnel_mode.as_deref() == Some("named-external") {
        let mut m = base("degraded", "NAMED_CONNECTOR_UNVERIFIED");
        merge_obs(&mut out, &mut m);
        return out;
    }
    let tunnel = read_tunnel_state(port);
    let target = format!("http://127.0.0.1:{port}");
    let state_ok = match &tunnel {
        Some(meta) => {
            meta.get("pid").and_then(|v| v.as_i64()) == lease.tunnel_pid.map(|p| p as i64)
                && meta.get("port").and_then(|v| v.as_i64()) == Some(port as i64)
                && meta.get("serviceKind").and_then(|v| v.as_str()) == Some("mcp-http")
                && meta.get("localUrl").and_then(|v| v.as_str()) == Some(target.as_str())
                && meta
                    .get("publicUrl")
                    .and_then(|v| v.as_str())
                    .map(|u| format!("{u}/mcp") == lease.public_url)
                    .unwrap_or(false)
        }
        None => false,
    };
    if !state_ok || lease.tunnel_pid.is_none() {
        let mut m = base("degraded", "TUNNEL_STATE_MISMATCH");
        if let (Some(o), Some(n)) = (out.as_object_mut(), m.as_object_mut()) {
            for k in ["publicUrl", "anchorPid", "tunnelPid"] {
                o.insert(k.to_string(), n.remove(k).unwrap_or(Value::Null));
            }
        }
        return out;
    }
    if !is_own_quick_tunnel_process(lease.tunnel_pid.unwrap_or(0), &target) {
        let mut m = base("degraded", "TUNNEL_PROCESS_UNVERIFIED");
        if let (Some(o), Some(n)) = (out.as_object_mut(), m.as_object_mut()) {
            for k in ["publicUrl", "anchorPid", "tunnelPid"] {
                o.insert(k.to_string(), n.remove(k).unwrap_or(Value::Null));
            }
        }
        return out;
    }
    let owner_pid = proof.get("currentOwnerPid").and_then(|v| v.as_i64());
    let owner_port = proof.get("currentOwnerPort").and_then(|v| v.as_i64());
    if let Some(map) = out.as_object_mut() {
        map.insert("ownerPid".to_string(), owner_pid.map(|p| json!(p)).unwrap_or(Value::Null));
        map.insert("ownerPort".to_string(), owner_port.map(|p| json!(p)).unwrap_or(Value::Null));
    }
    if proof.get("currentOwnerPort").is_none()
        || proof.get("currentOwnerPid").is_none()
        || proof.get("ready").and_then(|v| v.as_bool()) != Some(true)
    {
        if proof.get("currentOwnerPort").map(|v| v.is_null()).unwrap_or(false)
            && proof.get("currentOwnerPid").map(|v| v.is_null()).unwrap_or(false)
            && proof.get("ready").and_then(|v| v.as_bool()) != Some(true)
        {
            let mut m = base("unattached", "ANCHOR_UNATTACHED");
            merge_obs(&mut out, &mut m);
            return out;
        }
        let mut m = base("degraded", "OWNER_LEASE_UNVERIFIED");
        merge_obs(&mut out, &mut m);
        return out;
    }
    let owner_port_u16 = owner_port.unwrap_or(0) as u16;
    let managed = match read_managed_lease(owner_port_u16) {
        Ok(Some(l)) if l.port == owner_port_u16 && Some(l.pid as i64) == owner_pid => l,
        _ => {
            let mut m = base("degraded", "OWNER_LEASE_UNVERIFIED");
            merge_obs(&mut out, &mut m);
            return out;
        }
    };
    let birth_ok = {
        #[cfg(windows)]
        {
            process_birth_verdict(managed.pid, managed.created_at) == "matched"
        }
        #[cfg(not(windows))]
        {
            true
        }
    };
    if listener_owner_pid(managed.port) != Some(managed.pid) || !birth_ok {
        let mut m = base("degraded", "OWNER_PROCESS_UNVERIFIED");
        merge_obs(&mut out, &mut m);
        return out;
    }
    let status = match probe_owner_status(&managed) {
        Ok(s) => s,
        Err(_) => {
            let mut m = base("degraded", "OWNER_STATUS_UNVERIFIED");
            merge_obs(&mut out, &mut m);
            return out;
        }
    };
    if status.get("kind").and_then(|v| v.as_str()) != Some("private_mcp_owner")
        || status.get("pid").and_then(|v| v.as_i64()) != Some(managed.pid as i64)
        || status.get("port").and_then(|v| v.as_i64()) != Some(managed.port as i64)
        || status.get("startedAt").and_then(|v| v.as_i64()) != Some(managed.created_at)
        || status.get("publicUrl").and_then(|v| v.as_str()) != Some(lease.public_url.as_str())
        || status.get("ingressMode").and_then(|v| v.as_str()) != Some("external-anchor")
    {
        let mut m = base("degraded", "OWNER_STATUS_UNVERIFIED");
        merge_obs(&mut out, &mut m);
        return out;
    }
    if proof.get("ready").and_then(|v| v.as_bool()) != Some(true)
        || status.get("draining").and_then(|v| v.as_bool()) == Some(true)
        || status.get("backendHealthy").and_then(|v| v.as_bool()) != Some(true)
        || status.get("reloadable").and_then(|v| v.as_bool()) != Some(true)
        || (status.get("oauthEnabled").and_then(|v| v.as_bool()) == Some(true)
            && status.get("oauthStatePersistent").and_then(|v| v.as_bool()) != Some(true))
    {
        let mut m = base("degraded", "OWNER_NOT_SERVING");
        merge_obs(&mut out, &mut m);
        return out;
    }
    let mut m = base("verified_local", "ANCHOR_VERIFIED_LOCAL");
    merge_obs(&mut out, &mut m);
    out
}

fn merge_obs(out: &mut Value, marked: &mut Value) {
    if let (Some(o), Some(n)) = (out.as_object_mut(), marked.as_object_mut()) {
        for k in ["publicUrl", "anchorPid", "tunnelPid", "ownerPid", "ownerPort"] {
            if let Some(v) = n.remove(k) {
                if !matches!(v, Value::Null) {
                    o.insert(k.to_string(), v);
                }
            }
        }
        o.insert("level".to_string(), n.remove("level").unwrap_or(Value::Null));
        o.insert("code".to_string(), n.remove("code").unwrap_or(Value::Null));
        o.insert(
            "operatorReviewRequired".to_string(),
            n.remove("operatorReviewRequired").unwrap_or(Value::Bool(true)),
        );
    }
}

fn stop_requested(stop_flag: &Arc<AtomicBool>) -> bool {
    if stop_flag.load(Ordering::SeqCst) {
        return true;
    }
    #[cfg(windows)]
    {
        if ctrl_handler::triggered() {
            return true;
        }
    }
    false
}

fn anchor_start(
    port: u16,
    named_host: Option<String>,
    _stop_flag: Arc<AtomicBool>,
) -> Result<(AnchorServer, AnchorLease), String> {
    if existing_quick_tunnel_on_port(port) {
        return Err("MCP_ANCHOR_PORT_HAS_EXISTING_TUNNEL".to_string());
    }
    let nonce = hex_encode(&rand_bytes(32));
    let created_at = now_ms_i64();
    let state = AnchorState {
        port,
        nonce: nonce.clone(),
        created_at,
        named_host: named_host.clone(),
        base_url: String::new(),
        tunnel_pid: None,
        owned_tunnel: false,
        current: None,
        plan: None,
        in_flight: 0,
        switching: false,
        closing: false,
        shutdown_requested: false,
        tunnel_child: None,
    };
    let mut server = AnchorServer::start(state)?;
    // Launch tunnel after listen (mirrors TS order).
    let (base_url, tunnel_pid) = if let Some(host) = &named_host {
        (public_origin(&format!("https://{host}"))?, None)
    } else {
        let tunnel = start_quick_tunnel(port)?;
        let pid = tunnel.child_pid;
        let url = tunnel.public_url.clone();
        {
            let mut st = server.state.lock().unwrap();
            st.tunnel_child = Some(tunnel.child);
            st.owned_tunnel = true;
            st.tunnel_pid = Some(pid);
        }
        (public_origin(&url)?, Some(pid))
    };
    {
        let mut st = server.state.lock().unwrap();
        st.base_url = base_url.clone();
        st.tunnel_pid = tunnel_pid;
    }
    let lease = AnchorLease {
        version: 1,
        kind: "mcp_tunnel_anchor".to_string(),
        pid: std::process::id(),
        port,
        created_at,
        public_url: format!("{base_url}/mcp"),
        nonce,
        tunnel_pid,
        tunnel_mode: if named_host.is_some() {
            Some("named-external".to_string())
        } else {
            None
        },
    };
    // Probe readiness like the TS launcher (status must answer 200).
    let probe = probe_anchor(&AnchorLease { tunnel_pid, ..lease.clone() })
        .or_else(|_| {
            // Lease file not written yet; verify via direct HTTP instead.
            let (status, body) = http_loopback(
                port,
                "GET",
                "/_internal/anchor/status",
                Some(&lease.nonce),
                None,
                Duration::from_millis(3000),
            )?;
            if status != 200 {
                return Err("MCP_ANCHOR_NOT_READY".to_string());
            }
            serde_json::from_str::<Value>(&body).map_err(|_| "MCP_ANCHOR_NOT_READY".to_string())
        });
    if let Err(e) = probe {
        server.close();
        return Err(e);
    }
    match write_anchor_lease(&lease) {
        Ok(()) => {}
        Err(e) => {
            server.close();
            return Err(e);
        }
    }
    Ok((server, lease))
}

fn anchor_close(server: &mut AnchorServer, lease: &AnchorLease) {
    server.close();
    clean_anchor_lease(lease);
}

pub fn run_anchor_cli(args: Vec<String>) -> i32 {
    let command = args.first().cloned().unwrap_or_default();
    let port_raw = args.get(1).cloned().unwrap_or_default();
    let port_parsed: i64 = port_raw.parse().unwrap_or(-1);
    let usage_ok = ["start", "start-named", "start-profile", "status", "plan", "activate"].contains(&command.as_str())
        && (1024..=65535).contains(&port_parsed)
        && port_parsed != 7888;
    if !usage_ok {
        eprintln!("MCP_ANCHOR_USAGE: start PORT | start-named PORT ABSOLUTE_SPEC_JSON --reviewed | status PORT | plan PORT OWNER_PORT | activate PORT OWNER_PORT PLAN_ID EXPECTED_PREVIOUS_PID --reviewed");
        return 1;
    }
    let port = port_parsed as u16;

    #[cfg(windows)]
    {
        let flag: &'static AtomicBool = Box::leak(Box::new(AtomicBool::new(false)));
        ctrl_handler::install(flag);
    }
    let stop_flag = Arc::new(AtomicBool::new(false));

    let result: Result<(), String> = (|| {
        if ["start", "start-named", "start-profile"].contains(&command.as_str()) {
            let arg_shape_ok = match command.as_str() {
                "start" => args.len() == 2,
                "start-named" => args.len() == 4 && args.get(3).map(|s| s == "--reviewed").unwrap_or(false),
                "start-profile" => args.len() == 3 && args.get(2).map(|s| s == "--reviewed").unwrap_or(false),
                _ => false,
            };
            if !arg_shape_ok || read_anchor_lease(port).ok().flatten().is_some() {
                return Err("MCP_ANCHOR_REFUSE_DUPLICATE_OR_EXISTING_LEASE".to_string());
            }
            let named_host: Option<String> = match command.as_str() {
                "start-named" => {
                    let spec_file = args.get(2).cloned().unwrap_or_default();
                    let spec = read_named_spec(&spec_file)?;
                    verify_staged_named(&spec, port)?;
                    Some(spec.hostname.clone())
                }
                "start-profile" => {
                    let profile = verify_remote_profile()?;
                    if profile.anchor_port != port {
                        return Err("MCP_NAMED_REMOTE_ANCHOR_PORT_MISMATCH".to_string());
                    }
                    Some(profile.hostname.clone())
                }
                _ => None,
            };
            let (mut server, lease) = anchor_start(port, named_host.clone(), stop_flag.clone())?;
            println!(
                "{}",
                serde_json::to_string_pretty(&json!({
                    "state": "active",
                    "anchorPid": lease.pid,
                    "port": port,
                    "publicUrl": lease.public_url,
                    "autoOwnerRestart": false,
                    "tunnelMode": if named_host.is_some() { "named-external" } else { "quick" },
                    "externalConnectorVerified": false,
                    "dnsChanged": false,
                }))
                .unwrap_or_default()
            );
            // Wait for SIGINT/SIGTERM (windows ctrl handler) or the
            // authenticated shutdown control route.
            loop {
                if stop_requested(&stop_flag) {
                    break;
                }
                let shutdown_seen = {
                    let st = server.state.lock().unwrap();
                    st.shutdown_requested
                };
                if shutdown_seen {
                    // Give the 200 response a moment to flush, then close.
                    std::thread::sleep(Duration::from_millis(50));
                    break;
                }
                std::thread::sleep(Duration::from_millis(100));
            }
            anchor_close(&mut server, &lease);
            return Ok(());
        }

        // status / plan / activate
        let shape_ok = match command.as_str() {
            "status" => args.len() == 2,
            "plan" => args.len() == 3,
            "activate" => args.len() == 6 && args.get(5).map(|s| s == "--reviewed").unwrap_or(false),
            _ => false,
        };
        if !shape_ok {
            return Err("MCP_ANCHOR_CONTROL_USAGE_INVALID".to_string());
        }
        let lease = read_anchor_lease(port)?
            .ok_or_else(|| "MCP_ANCHOR_LEASE_MISSING".to_string())?;
        let status = probe_anchor(&lease)?;
        if command == "status" {
            let observation = observe_anchor(port);
            let mut merged = status.clone();
            if let (Some(m), Some(o)) = (merged.as_object_mut(), observation.as_object()) {
                for (k, v) in o {
                    m.insert(k.clone(), v.clone());
                }
            }
            println!("{}", serde_json::to_string_pretty(&merged).unwrap_or_default());
            return Ok(());
        }
        let owner_port_raw = args.get(2).cloned().unwrap_or_default();
        let owner_port_parsed: i64 = owner_port_raw.parse().unwrap_or(-1);
        if !(1024..=65535).contains(&owner_port_parsed) || owner_port_parsed == port as i64 {
            return Err("MCP_ANCHOR_OWNER_PORT_INVALID".to_string());
        }
        let owner_port = owner_port_parsed as u16;
        let owner = read_managed_lease(owner_port)?
            .ok_or_else(|| "MCP_ANCHOR_OWNER_LEASE_MISSING".to_string())?;
        verify_managed_owner_identity(&owner)?;
        let current_owner_pid = status.get("currentOwnerPid").and_then(|v| v.as_i64());
        let body: Value = if command == "plan" {
            json!({
                "target": { "port": owner.port, "pid": owner.pid, "startedAt": owner.created_at, "nonce": owner.nonce },
                "expectedAnchorPid": lease.pid,
                "expectedPublicUrl": lease.public_url,
                "expectedPreviousPid": current_owner_pid,
            })
        } else {
            let plan_id = args.get(3).cloned().unwrap_or_default();
            let prev_raw = args.get(4).cloned().unwrap_or_default();
            let expected_previous: Option<i64> = if prev_raw == "none" {
                None
            } else {
                prev_raw.parse::<i64>().ok()
            };
            if expected_previous != current_owner_pid
                || plan_id.len() != 32
                || !plan_id.bytes().all(|b| b.is_ascii_hexdigit())
            {
                return Err("MCP_ANCHOR_ACTIVATE_STALE_PLAN_OR_OWNER".to_string());
            }
            json!({
                "planId": plan_id,
                "reviewed": true,
                "expectedAnchorPid": lease.pid,
                "expectedPublicUrl": lease.public_url,
                "expectedPreviousPid": expected_previous,
                "expectedNextOwnerPid": owner.pid,
                "expectedNextOwnerPort": owner.port,
            })
        };
        let endpoint = if command == "plan" { "plan" } else { "activate" };
        let (resp_status, resp_body) = http_loopback(
            port,
            "POST",
            &format!("/_internal/anchor/{endpoint}"),
            Some(&lease.nonce),
            Some(&body.to_string()),
            Duration::from_millis(8000),
        )?;
        let result: Value = serde_json::from_str(&resp_body).unwrap_or(Value::Null);
        if resp_status != 200 {
            let err_text = result
                .get("error")
                .and_then(|v| v.as_str())
                .unwrap_or("MCP_ANCHOR_CONTROL_FAILED");
            return Err(format!("MCP_ANCHOR_{}_BLOCKED: {err_text}", endpoint.to_uppercase()));
        }
        let after = probe_anchor(&lease)?;
        if after.get("publicUrl").and_then(|v| v.as_str()) != status.get("publicUrl").and_then(|v| v.as_str())
            || after.get("pid").and_then(|v| v.as_i64()) != status.get("pid").and_then(|v| v.as_i64())
        {
            return Err("MCP_ANCHOR_IDENTITY_CHANGED".to_string());
        }
        let mut out = json!({ "action": endpoint });
        if let Value::Object(result_map) = &result {
            for (k, v) in result_map {
                out.as_object_mut().unwrap().insert(k.clone(), v.clone());
            }
        }
        if command == "activate" {
            out.as_object_mut()
                .unwrap()
                .insert("verifiedOwnerPid".to_string(), after.get("currentOwnerPid").cloned().unwrap_or(Value::Null));
        }
        out.as_object_mut()
            .unwrap()
            .insert("publicUrl".to_string(), status.get("publicUrl").cloned().unwrap_or(Value::Null));
        println!("{}", serde_json::to_string_pretty(&out).unwrap_or_default());
        Ok(())
    })();

    match result {
        Ok(()) => 0,
        Err(e) => {
            eprintln!("{e}");
            1
        }
    }
}

#[cfg(test)]
mod active_tunnel_state_tests {
    use super::active_tunnel_servers_in;

    #[test]
    fn active_tunnel_servers_include_only_live_pids() {
        let dir = std::env::temp_dir().join(format!("sa-u170-tunnels-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join("tunnel-12345.json"),
            serde_json::json!({"pid": std::process::id(), "port": 12345, "publicUrl": "https://a.example", "serviceKind": "mcp-http"}).to_string(),
        )
        .unwrap();
        std::fs::write(
            dir.join("tunnel-12346.json"),
            serde_json::json!({"pid": 99999999u32, "port": 12346, "publicUrl": "https://b.example", "serviceKind": "mcp-http"}).to_string(),
        )
        .unwrap();
        std::fs::write(dir.join("other.json"), "{}").unwrap();
        let active = active_tunnel_servers_in(&dir);
        assert_eq!(active.len(), 1);
        assert_eq!(active[0]["port"], 12345);
        assert_eq!(active[0]["publicUrl"], "https://a.example");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
