//! Read-only SuperAgent runtime inventory for Tauri.
//! Combines authenticated loopback Core probes with the official local
//! SuperAgent process journal. Never exports bearer credentials or process
//! command lines to the WebView. File presence or PID alone is not "online".

use crate::remote_service_detection::{self, RemoteService};
use reqwest::{Client, StatusCode};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    fs,
    io::Read,
    path::{Path, PathBuf},
    sync::{Mutex, OnceLock},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use sysinfo::{Pid, System};

const MAX_REGISTERED_CORES: usize = 24;
const MAX_JOURNAL_ENTRIES: usize = 100;
const MAX_JSON_BYTES: u64 = 2 * 1024 * 1024;

static SELECTED_PORT: OnceLock<Mutex<Option<u16>>> = OnceLock::new();

fn selected_port_lock() -> &'static Mutex<Option<u16>> {
    SELECTED_PORT.get_or_init(|| Mutex::new(None))
}

pub fn selected_port() -> Option<u16> {
    selected_port_lock().lock().ok().and_then(|guard| *guard)
}

#[derive(Clone, Deserialize)]
#[allow(non_snake_case)]
struct RawServerInfo {
    port: u16,
    pid: Option<u32>,
    #[serde(default)]
    startedAt: Option<u64>,
    authToken: String,
}

#[derive(Clone)]
struct CoreRecord {
    info: RawServerInfo,
    origin: &'static str,
}

pub struct RuntimeCredentials {
    pub port: u16,
    pub pid: Option<u32>,
    pub started_at: Option<u64>,
    pub auth_token: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeProcess {
    pid: u32,
    role: String,
    state: &'static str,
    workspace: String,
    agent_running: bool,
    heartbeat_age_seconds: u64,
    evidence: &'static str,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeCore {
    port: u16,
    source: &'static str,
    pid: Option<u32>,
    pid_verified: bool,
    state: &'static str,
    version: Option<String>,
    build_digest: Option<String>,
    build_modified_at: Option<u64>,
    selected: bool,
    evidence: &'static str,
    daemon: Option<Value>,
    gateway: Option<Value>,
    services: Option<Value>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeIndependentHost {
    kind: &'static str,
    port: u16,
    pid: Option<u32>,
    state: &'static str,
    backend_ready: Option<bool>,
    detail: String,
    evidence: &'static str,
}

#[derive(Clone)]
struct HostCandidate {
    port: u16,
    pid: Option<u32>,
    instance_id: Option<String>,
    kind: &'static str,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeCompanionDaemon {
    kind: &'static str,
    label: &'static str,
    process_name: String,
    pid: u32,
    started_at: u64,
    port: Option<u16>,
    state: &'static str,
    version: Option<String>,
    build_digest: Option<String>,
    build_modified_at: Option<u64>,
    evidence: &'static str,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeSnapshot {
    scanned_at: u64,
    core_count: usize,
    healthy_core_count: usize,
    active_process_count: usize,
    selected_core_port: Option<u16>,
    cores: Vec<RuntimeCore>,
    processes: Vec<RuntimeProcess>,
    independent_hosts: Vec<RuntimeIndependentHost>,
    remote_services: Vec<RemoteService>,
    companion_daemons: Vec<RuntimeCompanionDaemon>,
    notes: Vec<String>,
}

struct LocalInventory {
    cores: Vec<CoreRecord>,
    pid_verified: HashSet<u32>,
    os_pids: HashSet<u32>,
    hosts: Vec<HostCandidate>,
    processes: Vec<RuntimeProcess>,
}

fn checked_file_read(path: &Path, max: u64) -> Result<Vec<u8>, String> {
    let metadata =
        fs::symlink_metadata(path).map_err(|_| "Runtime metadata is missing".to_string())?;
    if !metadata.file_type().is_file() || metadata.len() > max {
        return Err("Runtime metadata must be a bounded regular file".into());
    }
    fs::read(path).map_err(|_| "Runtime metadata cannot be read".into())
}

fn parse_core(path: &Path, expected_port: Option<u16>, origin: &'static str) -> Option<CoreRecord> {
    let bytes = checked_file_read(path, 16 * 1024).ok()?;
    let info: RawServerInfo = serde_json::from_slice(&bytes).ok()?;
    let token = info.authToken.as_bytes();
    if info.port == 0
        || expected_port.is_some_and(|port| port != info.port)
        || !matches!(token.len(), 48 | 64)
        || !token.iter().all(u8::is_ascii_hexdigit)
    {
        return None;
    }
    Some(CoreRecord { info, origin })
}

fn core_records(dir: &Path) -> Vec<CoreRecord> {
    let mut indexed = BTreeMap::<u16, CoreRecord>::new();
    if let Some(info) = parse_core(&dir.join("server-info.json"), None, "default") {
        indexed.insert(info.info.port, info);
    }
    if let Ok(entries) = fs::read_dir(dir) {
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
            if port == 0 {
                continue;
            }
            if let Some(info) = parse_core(&entry.path(), Some(port), "per-port") {
                indexed.insert(port, info);
            }
        }
    }
    let mut records: Vec<CoreRecord> = indexed.into_values().collect();
    records.sort_by(|a, b| {
        let a_per_port = u8::from(a.origin == "per-port");
        let b_per_port = u8::from(b.origin == "per-port");
        let a_default_port = u8::from(a.info.port == 7888);
        let b_default_port = u8::from(b.info.port == 7888);
        b_default_port
            .cmp(&a_default_port)
            .then_with(|| b.info.startedAt.unwrap_or(0).cmp(&a.info.startedAt.unwrap_or(0)))
            .then_with(|| b_per_port.cmp(&a_per_port))
            .then_with(|| a.info.port.cmp(&b.info.port))
    });
    records.truncate(MAX_REGISTERED_CORES);
    records
}

fn record_pid_live(record: &CoreRecord, system: &System) -> bool {
    let Some(pid) = record.info.pid.filter(|p| *p > 0) else {
        return false;
    };
    let Some(proc_info) = system.process(Pid::from_u32(pid)) else {
        return false;
    };
    match record.info.startedAt.filter(|t| *t > 0) {
        Some(born) => {
            let proc_birth_ms = proc_info.start_time().saturating_mul(1000);
            proc_birth_ms > 0 && proc_birth_ms <= born.saturating_add(5_000)
        }
        None => true,
    }
}

fn pick_preferred_core(dir: &Path, cores: Vec<CoreRecord>, selected: Option<u16>) -> Result<CoreRecord, String> {
    if let Some(port) = selected {
        return cores
            .into_iter()
            .find(|entry| entry.info.port == port)
            .ok_or_else(|| "Selected Core is no longer registered. Select another active Core from Runtime Detection.".to_string());
    }
    let mut system = System::new();
    system.refresh_processes();
    let shared = parse_core(&dir.join("server-info.json"), None, "default");
    if let Some(live) = cores.iter().find(|entry| record_pid_live(entry, &system)) {
        return Ok(live.clone());
    }
    if let Some(shared_rec) = shared {
        if record_pid_live(&shared_rec, &system) {
            return Ok(shared_rec);
        }
        return Ok(cores
            .into_iter()
            .find(|entry| entry.info.port == shared_rec.info.port)
            .unwrap_or(shared_rec));
    }
    cores.into_iter().next().ok_or_else(|| {
        "No SuperAgent Core registration found. Start Core or use Runtime Detection.".to_string()
    })
}

pub fn server_info(dir: &Path) -> Result<RuntimeCredentials, String> {
    let cores = core_records(dir);
    let chosen = pick_preferred_core(dir, cores, selected_port())?;
    Ok(RuntimeCredentials {
        port: chosen.info.port,
        pid: chosen.info.pid,
        started_at: chosen.info.startedAt,
        auth_token: chosen.info.authToken,
    })
}

pub fn server_info_for_port(dir: &Path, port: u16) -> Result<RuntimeCredentials, String> {
    let chosen = parse_core(&dir.join(format!("server-info-{}.json", port)), Some(port), "per-port")
        .or_else(|| parse_core(&dir.join("server-info.json"), Some(port), "default"))
        .ok_or_else(|| format!("Core registration is missing or invalid on port {}", port))?;
    Ok(RuntimeCredentials {
        port: chosen.info.port,
        pid: chosen.info.pid,
        started_at: chosen.info.startedAt,
        auth_token: chosen.info.authToken,
    })
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct JournalEntry {
    pid: u32,
    mode: String,
    #[serde(default)]
    working_directory: String,
    #[serde(default)]
    started_at: u64,
    #[serde(default)]
    last_heartbeat: u64,
    #[serde(default)]
    is_agent_running: bool,
}

fn host_candidates(dir: &Path) -> Vec<HostCandidate> {
    let mut hosts = vec![HostCandidate {
        port: 7891,
        pid: None,
        instance_id: None,
        kind: "tline-transport",
    }];
    if let Ok(entries) = fs::read_dir(dir) {
        for entry in entries.flatten().take(2048) {
            let name = entry.file_name().to_string_lossy().to_string();
            let Some(port_text) = name
                .strip_prefix("channel-host-")
                .and_then(|s| s.strip_suffix(".json"))
            else {
                continue;
            };
            let Ok(port) = port_text.parse::<u16>() else {
                continue;
            };
            if port == 0 || port == 7891 || hosts.len() > 16 {
                continue;
            }
            let Some(raw) = checked_file_read(&entry.path(), 1024)
                .ok()
                .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
            else {
                continue;
            };
            let pid = raw["pid"]
                .as_u64()
                .filter(|n| *n > 0 && *n <= u32::MAX as u64)
                .map(|n| n as u32);
            let instance_id = raw["instanceId"].as_str().map(str::to_owned);
            if raw["version"] != 1
                || raw["port"].as_u64() != Some(port as u64)
                || pid.is_none()
                || instance_id.as_deref().unwrap_or("").len() < 8
            {
                continue;
            }
            hosts.push(HostCandidate {
                port,
                pid,
                instance_id,
                kind: "channel-host",
            });
        }
    }
    hosts
}

async fn probe_independent_host(
    candidate: HostCandidate,
    os_pids: &HashSet<u32>,
) -> Option<RuntimeIndependentHost> {
    let mut result = RuntimeIndependentHost {
        kind: candidate.kind,
        port: candidate.port,
        pid: candidate.pid,
        state: "unreachable",
        backend_ready: None,
        detail: String::new(),
        evidence: "registration only; endpoint not confirmed",
    };
    let client = Client::builder()
        .timeout(Duration::from_millis(1600))
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .ok()?;
    let path = if candidate.kind == "channel-host" {
        "/_channel/health"
    } else {
        "/_transport/health"
    };
    let url = format!("http://127.0.0.1:{}{}", candidate.port, path);
    let Ok(mut response) = client.get(&url).send().await else {
        // T-Line default port has no registration file; don't show invented
        // "stopped" service when nothing identified is there.
        return if candidate.kind == "tline-transport" {
            None
        } else {
            Some(result)
        };
    };
    if response.status() != StatusCode::OK {
        return if candidate.kind == "tline-transport" {
            None
        } else {
            Some(result)
        };
    }
    let mut bytes = Vec::new();
    loop {
        match response.chunk().await {
            Ok(Some(chunk)) if bytes.len() + chunk.len() <= 16 * 1024 => {
                bytes.extend_from_slice(&chunk)
            }
            Ok(None) => break,
            _ => {
                return if candidate.kind == "tline-transport" {
                    None
                } else {
                    Some(result)
                }
            }
        }
    }
    let Ok(value) = serde_json::from_slice::<Value>(&bytes) else {
        return if candidate.kind == "tline-transport" {
            None
        } else {
            Some(result)
        };
    };
    let observed_pid = value["pid"]
        .as_u64()
        .filter(|n| *n > 0 && *n <= u32::MAX as u64)
        .map(|n| n as u32);
    let identity_ok = candidate.kind == "channel-host"
        && value["service"] == "superagent-channel-host"
        && value["port"].as_u64() == Some(candidate.port as u64)
        && value["instanceId"].as_str() == candidate.instance_id.as_deref()
        && candidate.pid == observed_pid;
    let transport_ok = candidate.kind == "tline-transport"
        && value["service"] == "superagent-transport-host"
        && value["publicPort"].as_u64() == Some(candidate.port as u64);
    if !(identity_ok || transport_ok) {
        result.state = "unverified";
        result.evidence = "endpoint identity does not match a SuperAgent service";
        return if candidate.kind == "tline-transport" {
            None
        } else {
            Some(result)
        };
    }
    result.pid = observed_pid;
    if !observed_pid.is_some_and(|pid| os_pids.contains(&pid)) {
        result.state = "unverified";
        result.evidence = "service response PID is not alive on this machine";
        return Some(result);
    }
    result.evidence = "service-identity HTTP health + live OS PID";
    if candidate.kind == "tline-transport" {
        let ready = value["backendReady"] == true;
        result.backend_ready = Some(ready);
        result.state = if ready { "online" } else { "degraded" };
        result.detail = if ready {
            "T-Line front door; Core backend ready"
        } else {
            "T-Line listener responding; Core backend unavailable"
        }
        .into();
    } else {
        result.state = match value["status"].as_str() {
            Some("running") => "online",
            Some("starting") => "starting",
            Some("idle") => "idle",
            Some("error") => "error",
            _ => "unverified",
        };
        let mode = value["mode"].as_str().unwrap_or("unknown");
        let watcher = value["watcherActive"] == true;
        result.detail = format!(
            "Mode: {} · Watcher: {}",
            mode.chars().take(32).collect::<String>(),
            if watcher { "yes" } else { "no" }
        );
    }
    Some(result)
}

fn read_inventory(dir: &Path) -> LocalInventory {
    let cores = core_records(dir);
    // This OS inspection is independent of Core availability. It checks that a
    // journal heartbeat still belongs to the same process, preventing PID reuse.
    // Process-only refresh: avoid loading unrelated disk/RAM/CPU metadata
    // every time the desktop panel polls for runtime presence.
    let mut system = System::new();
    system.refresh_processes();
    let os_pids: HashSet<u32> = system.processes().keys().map(|pid| pid.as_u32()).collect();
    let hosts = host_candidates(dir);
    let now_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |duration| duration.as_millis() as u64);
    let mut pid_verified = HashSet::new();
    for core in &cores {
        if let Some(pid) = core.info.pid {
            if let Some(process) = system.process(Pid::from_u32(pid)) {
                let born_ms = process.start_time().saturating_mul(1000);
                if core.info.startedAt.map_or(true, |registered| {
                    born_ms <= registered.saturating_add(5000)
                }) {
                    pid_verified.insert(pid);
                }
            }
        }
    }
    let journal = checked_file_read(&dir.join("active-processes.json"), MAX_JSON_BYTES)
        .ok()
        .and_then(|bytes| serde_json::from_slice::<Vec<Value>>(&bytes).ok())
        .unwrap_or_default();
    let mut processes = Vec::new();
    let mut seen = HashSet::new();
    for raw in journal.into_iter().take(MAX_JOURNAL_ENTRIES) {
        let Ok(entry) = serde_json::from_value::<JournalEntry>(raw) else {
            continue;
        };
        if entry.pid == 0 || !seen.insert(entry.pid) {
            continue;
        }
        if !["server", "mcp", "cli", "single"].contains(&entry.mode.as_str()) {
            continue;
        }
        let process = system.process(Pid::from_u32(entry.pid));
        let heartbeat_age = now_ms.saturating_sub(entry.last_heartbeat);
        let has_matching_pid = process.is_some_and(|found| {
            let created = found.start_time().saturating_mul(1000);
            created <= entry.started_at.saturating_add(5000)
        });
        let heartbeat_fresh =
            entry.last_heartbeat <= now_ms.saturating_add(5000) && heartbeat_age <= 20_000;
        let active = has_matching_pid && heartbeat_fresh;
        let basename = PathBuf::from(&entry.working_directory)
            .file_name()
            .map(|name| name.to_string_lossy().to_string())
            .unwrap_or_else(|| "unknown".into());
        processes.push(RuntimeProcess {
            pid: entry.pid,
            role: match entry.mode.as_str() {
                "server" => "Core / API host",
                "mcp" => "MCP host",
                "single" | "cli" => "SuperAgent CLI",
                _ => "SuperAgent process",
            }
            .to_string(),
            state: if active { "active" } else { "stale" },
            workspace: basename.chars().take(96).collect(),
            agent_running: active && entry.is_agent_running,
            heartbeat_age_seconds: heartbeat_age / 1000,
            evidence: if active {
                "OS PID + start time + fresh SuperAgent heartbeat"
            } else {
                "stale journal / PID mismatch / no process"
            },
        });
    }
    processes.sort_by_key(|entry| (entry.state != "active", entry.pid));
    LocalInventory {
        cores,
        pid_verified,
        os_pids,
        hosts,
        processes,
    }
}

async fn bounded_json(
    client: &Client,
    info: &RawServerInfo,
    route: &'static str,
) -> Result<(StatusCode, Value), String> {
    let url = format!("http://127.0.0.1:{}{}", info.port, route);
    let mut reply = client
        .get(&url)
        .bearer_auth(&info.authToken)
        .send()
        .await
        .map_err(|_| "Unreachable".to_string())?;
    let status = reply.status();
    let mut bytes = Vec::new();
    while let Some(chunk) = reply
        .chunk()
        .await
        .map_err(|_| "Invalid HTTP response".to_string())?
    {
        if bytes.len() + chunk.len() > 64 * 1024 {
            return Err("Oversized HTTP response".into());
        }
        bytes.extend_from_slice(&chunk);
    }
    let value = serde_json::from_slice(&bytes).map_err(|_| "Invalid Core JSON".to_string())?;
    Ok((status, value))
}

async fn probe_core(record: CoreRecord, pid_verified: bool) -> RuntimeCore {
    let mut core = RuntimeCore {
        port: record.info.port,
        source: record.origin,
        pid: record.info.pid,
        pid_verified,
        state: "unreachable",
        version: None,
        build_digest: None,
        build_modified_at: None,
        selected: selected_port() == Some(record.info.port),
        evidence: "registration only; no authenticated API confirmation",
        daemon: None,
        gateway: None,
        services: None,
    };
    let Ok(client) = Client::builder()
        .timeout(Duration::from_millis(1600))
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .build()
    else {
        return core;
    };
    match bounded_json(&client, &record.info, "/api/status").await {
        Ok((StatusCode::OK, value))
            if value.get("status").and_then(Value::as_str) == Some("online")
                && value.get("version").and_then(Value::as_str).is_some() =>
        {
            core.state = "online";
            core.version = value
                .get("version")
                .and_then(Value::as_str)
                .map(|s| s.chars().take(50).collect());
            core.evidence = "authenticated /api/status";
            // Existing Core endpoints; unsupported endpoints remain unknown,
            // never reported as definitely stopped.
            let (daemon, gateway, services) = tokio::join!(
                bounded_json(&client, &record.info, "/api/daemon/status"),
                bounded_json(&client, &record.info, "/api/gateway/status"),
                bounded_json(&client, &record.info, "/api/desktop/runtime-services"),
            );
            if let Ok((StatusCode::OK, value)) = daemon {
                core.daemon = Some(json!({
                    "running": value["running"] == true,
                    "totalJobs": value["totalJobsCount"].as_u64().unwrap_or(0),
                    "activeJobs": value["activeJobsCount"].as_u64().unwrap_or(0),
                }));
            }
            if let Ok((StatusCode::OK, value)) = gateway {
                core.gateway = Some(json!({
                    "enabled": value["enabled"] == true,
                    "status": value["status"].as_str().unwrap_or("unknown"),
                }));
            }
            if let Ok((StatusCode::OK, value)) = services {
                // This path is intentionally read-only and already redacted by Core.
                if value["success"] == true && value["scope"] == "this-core-process" {
                    core.services = Some(value);
                }
            }
        }
        Ok((StatusCode::UNAUTHORIZED, _)) | Ok((StatusCode::FORBIDDEN, _)) => {
            core.state = "unauthorized";
            core.evidence = "API reachable but credentials rejected";
        }
        Ok(_) => {
            core.state = "unverified";
            core.evidence = "HTTP response did not authenticate as SuperAgent Core";
        }
        Err(_) => {}
    }
    core
}

pub async fn select_core(dir: &Path, port: u16) -> Result<(), String> {
    let record = core_records(dir)
        .into_iter()
        .find(|r| r.info.port == port)
        .ok_or_else(|| "Core is not registered on the requested port".to_string())?;
    let result = probe_core(record, false).await;
    if result.state != "online" {
        return Err("Cannot select Core until its authenticated health check succeeds".into());
    }
    *selected_port_lock()
        .lock()
        .map_err(|_| "Selected Core lock unavailable")? = Some(port);
    Ok(())
}

fn classify_companion_binary(name: &str) -> Option<(&'static str, &'static str)> {
    let lower = name.trim().to_ascii_lowercase();
    let base = lower.strip_suffix(".exe").unwrap_or(&lower);
    match base {
        "remember" => Some(("remember", "Remember Memory Service")),
        "tline-backend-rs" => Some(("tline-backend", "T-Line Backend")),
        "superagent-mcp" => Some(("mcp", "MCP Server (Native stdio)")),
        "superagent-acp" => Some(("acp", "ACP Server")),
        "superagent-daemon" => Some(("daemon-native", "Native Daemon CLI")),
        _ => None,
    }
}

#[cfg(windows)]
fn parse_listening_ports_by_pid(output: &str) -> BTreeMap<u32, u16> {
    let mut map = BTreeMap::new();
    for line in output.lines() {
        let fields: Vec<&str> = line.split_whitespace().collect();
        if fields.len() != 5 || fields[0] != "TCP" || fields[3] != "LISTENING" {
            continue;
        }
        let Ok(pid) = fields[4].parse::<u32>() else { continue };
        let Some(port_text) = fields[1].rsplit(':').next() else { continue };
        let Ok(port) = port_text.parse::<u16>() else { continue };
        if pid > 0 && port > 0 {
            map.entry(pid).or_insert(port);
        }
    }
    map
}

#[cfg(windows)]
fn listening_ports_by_pid() -> BTreeMap<u32, u16> {
    use std::os::windows::process::CommandExt;
    let Some(root) = std::env::var_os("SystemRoot") else {
        return BTreeMap::new();
    };
    let Ok(output) = std::process::Command::new(PathBuf::from(root).join("System32/netstat.exe"))
        .args(["-ano", "-p", "TCP"])
        .creation_flags(0x0800_0000)
        .output()
    else {
        return BTreeMap::new();
    };
    if !output.status.success() {
        return BTreeMap::new();
    }
    parse_listening_ports_by_pid(&String::from_utf8_lossy(&output.stdout))
}

#[cfg(not(windows))]
fn listening_ports_by_pid() -> BTreeMap<u32, u16> {
    BTreeMap::new()
}

#[derive(Clone, Default)]
struct BinaryAuditMeta {
    digest: Option<String>,
    modified_at: Option<u64>,
    version: Option<String>,
}

#[cfg(windows)]
fn read_pe_file_version(path: &Path) -> Option<String> {
    use std::os::windows::ffi::OsStrExt;
    #[repr(C)]
    struct VsFixedFileInfo {
        dw_signature: u32,
        dw_struc_version: u32,
        dw_file_version_ms: u32,
        dw_file_version_ls: u32,
        dw_product_version_ms: u32,
        dw_product_version_ls: u32,
        dw_file_flags_mask: u32,
        dw_file_flags: u32,
        dw_file_os: u32,
        dw_file_type: u32,
        dw_file_subtype: u32,
        dw_file_date_ms: u32,
        dw_file_date_ls: u32,
    }
    #[link(name = "version")]
    extern "system" {
        fn GetFileVersionInfoSizeW(lptstr_filename: *const u16, lpdw_handle: *mut u32) -> u32;
        fn GetFileVersionInfoW(
            lptstr_filename: *const u16,
            dw_handle: u32,
            dw_len: u32,
            lp_data: *mut std::ffi::c_void,
        ) -> i32;
        fn VerQueryValueW(
            p_block: *const std::ffi::c_void,
            lp_sub_block: *const u16,
            lplp_buffer: *mut *mut std::ffi::c_void,
            pu_len: *mut u32,
        ) -> i32;
    }
    let wide_path: Vec<u16> = path
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let mut handle: u32 = 0;
    let size = unsafe { GetFileVersionInfoSizeW(wide_path.as_ptr(), &mut handle) };
    if size == 0 || size > 4 * 1024 * 1024 {
        return None;
    }
    let mut buf = vec![0u8; size as usize];
    let ok = unsafe { GetFileVersionInfoW(wide_path.as_ptr(), 0, size, buf.as_mut_ptr().cast()) };
    if ok == 0 {
        return None;
    }
    let sub_block: [u16; 2] = [b'\\' as u16, 0];
    let mut ptr: *mut std::ffi::c_void = std::ptr::null_mut();
    let mut len: u32 = 0;
    let qok = unsafe { VerQueryValueW(buf.as_ptr().cast(), sub_block.as_ptr(), &mut ptr, &mut len) };
    if qok == 0 || ptr.is_null() || (len as usize) < std::mem::size_of::<VsFixedFileInfo>() {
        return None;
    }
    let info = unsafe { std::ptr::read_unaligned(ptr.cast::<VsFixedFileInfo>()) };
    if info.dw_signature != 0xFEEF_04BD {
        return None;
    }
    let (ms, ls) = if info.dw_product_version_ms != 0 || info.dw_product_version_ls != 0 {
        (info.dw_product_version_ms, info.dw_product_version_ls)
    } else {
        (info.dw_file_version_ms, info.dw_file_version_ls)
    };
    let major = ms >> 16;
    let minor = ms & 0xFFFF;
    let patch = ls >> 16;
    let build = ls & 0xFFFF;
    if major == 0 && minor == 0 && patch == 0 && build == 0 {
        return None;
    }
    if build == 0 {
        Some(format!("{major}.{minor}.{patch}"))
    } else {
        Some(format!("{major}.{minor}.{patch}.{build}"))
    }
}

#[cfg(not(windows))]
fn read_pe_file_version(_path: &Path) -> Option<String> {
    None
}

static BUILD_AUDIT_CACHE: OnceLock<Mutex<HashMap<(PathBuf, u64, u64), BinaryAuditMeta>>> = OnceLock::new();

fn binary_audit_meta(exe_path: Option<&Path>) -> BinaryAuditMeta {
    let Some(path) = exe_path else {
        return BinaryAuditMeta::default();
    };
    let Ok(meta) = fs::metadata(path) else {
        return BinaryAuditMeta::default();
    };
    if !meta.is_file() {
        return BinaryAuditMeta::default();
    }
    let len = meta.len();
    let mtime_ms = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    let key = (path.to_path_buf(), len, mtime_ms);
    let cache = BUILD_AUDIT_CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    if let Ok(guard) = cache.lock() {
        if let Some(cached) = guard.get(&key) {
            return cached.clone();
        }
    }
    let version = read_pe_file_version(path);
    let modified_at = if mtime_ms > 0 { Some(mtime_ms) } else { None };
    let Ok(mut file) = fs::File::open(path) else {
        return BinaryAuditMeta {
            digest: None,
            modified_at,
            version,
        };
    };
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 65536];
    loop {
        match file.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => hasher.update(&buf[..n]),
            Err(_) => {
                return BinaryAuditMeta {
                    digest: None,
                    modified_at,
                    version,
                };
            }
        }
    }
    let hash = hasher.finalize();
    let short_hex = format!("{:02x}{:02x}{:02x}{:02x}", hash[0], hash[1], hash[2], hash[3]);
    let result = BinaryAuditMeta {
        digest: Some(short_hex),
        modified_at,
        version,
    };
    if let Ok(mut guard) = cache.lock() {
        if guard.len() > 64 {
            guard.clear();
        }
        guard.insert(key, result.clone());
    }
    result
}

fn scan_companion_daemons() -> Vec<RuntimeCompanionDaemon> {
    let mut system = System::new();
    system.refresh_processes();
    let ports = listening_ports_by_pid();
    let mut found = Vec::new();
    for (pid, process) in system.processes() {
        let name = process.name().to_string();
        let Some((kind, label)) = classify_companion_binary(&name) else {
            continue;
        };
        let pid_num = pid.as_u32();
        if pid_num <= 4 {
            continue;
        }
        let port = ports.get(&pid_num).copied();
        let started_at = process.start_time();
        let audit = binary_audit_meta(process.exe());
        found.push(RuntimeCompanionDaemon {
            kind,
            label,
            process_name: name,
            pid: pid_num,
            started_at,
            port,
            state: "online",
            version: audit.version,
            build_digest: audit.digest,
            build_modified_at: audit.modified_at,
            evidence: if port.is_some() {
                "OS process + listening TCP socket verified (no command-line leaked)"
            } else {
                "OS process verified (no listening TCP port; stdio/background)"
            },
        });
    }
    found.sort_by_key(|d| (d.kind, d.pid));
    found
}

pub(crate) fn is_drainable_superagent_binary(name: &str) -> bool {
    if classify_companion_binary(name).is_some() {
        return true;
    }
    let normalized = name.trim().to_ascii_lowercase();
    let stem = normalized.strip_suffix(".exe").unwrap_or(&normalized);
    stem == "superagent-core"
}

pub fn stop_all_drainable_binaries() -> Vec<Value> {
    let self_pid = std::process::id();
    let mut system = System::new();
    system.refresh_processes();
    let mut results = Vec::new();
    for (pid, process) in system.processes() {
        let pid_num = pid.as_u32();
        if pid_num <= 4 || pid_num == self_pid {
            continue;
        }
        let name = process.name().to_string();
        if !is_drainable_superagent_binary(&name) {
            continue;
        }
        if process.start_time() == 0 {
            results.push(json!({
                "pid": pid_num,
                "processName": name,
                "stopped": false,
                "reason": "BIRTH_TIME_UNAVAILABLE",
            }));
            continue;
        }
        let stopped = process.kill();
        results.push(json!({
            "pid": pid_num,
            "processName": name,
            "stopped": stopped,
        }));
    }
    results
}

pub fn stop_companion_daemon_verified(
    pid: u32,
    expected_started_at: u64,
    expected_name: &str,
) -> Result<Value, String> {
    if pid <= 4 || pid == std::process::id() {
        return Err("COMPANION_STOP_PROTECTED_PID".into());
    }
    if expected_started_at == 0 {
        return Err("COMPANION_STOP_BIRTH_REQUIRED".into());
    }
    let Some((expected_kind, expected_label)) = classify_companion_binary(expected_name) else {
        return Err("COMPANION_STOP_UNKNOWN_BINARY".into());
    };
    let mut system = System::new();
    system.refresh_processes();
    let Some(process) = system.process(Pid::from_u32(pid)) else {
        return Err("COMPANION_STOP_NOT_RUNNING".into());
    };
    let actual_name = process.name().to_string();
    let actual_started_at = process.start_time();
    if actual_started_at == 0 || actual_started_at != expected_started_at {
        return Err("COMPANION_STOP_IDENTITY_MISMATCH".into());
    }
    if classify_companion_binary(&actual_name).map(|(k, _)| k) != Some(expected_kind) {
        return Err("COMPANION_STOP_NAME_MISMATCH".into());
    }
    if !process.kill() {
        return Err("COMPANION_STOP_SIGNAL_DENIED".into());
    }
    Ok(json!({
        "success": true,
        "pid": pid,
        "kind": expected_kind,
        "label": expected_label,
        "processName": actual_name,
    }))
}

pub async fn detect_runtime(dir: &Path) -> Result<RuntimeSnapshot, String> {
    let path = dir.to_owned();
    let remote = remote_service_detection::scan(dir);
    let companions_task = tokio::task::spawn_blocking(scan_companion_daemons);
    let local = tokio::task::spawn_blocking(move || read_inventory(&path))
        .await
        .map_err(|_| "Local runtime inspection failed".to_string())?;
    let host_pids = local.os_pids.clone();
    let mut host_handles = Vec::new();
    for candidate in local.hosts {
        let live_pids = host_pids.clone();
        host_handles.push(tokio::spawn(async move {
            probe_independent_host(candidate, &live_pids).await
        }));
    }
    let mut handles = Vec::new();
    for record in local.cores {
        let verified = record
            .info
            .pid
            .is_some_and(|pid| local.pid_verified.contains(&pid));
        handles.push(tokio::spawn(probe_core(record, verified)));
    }
    let mut cores = Vec::new();
    for handle in handles {
        if let Ok(probe) = handle.await {
            cores.push(probe);
        }
    }
    cores.sort_by_key(|core| core.port);
    let core_audit_targets: Vec<(u16, u32)> = cores
        .iter()
        .filter_map(|c| c.pid.map(|pid| (c.port, pid)))
        .collect();
    if !core_audit_targets.is_empty() {
        let audit_map = tokio::task::spawn_blocking(move || {
            let mut system = System::new();
            system.refresh_processes();
            let mut out = HashMap::new();
            for (port, pid) in core_audit_targets {
                if let Some(proc) = system.process(Pid::from_u32(pid)) {
                    let meta = binary_audit_meta(proc.exe());
                    out.insert(port, meta);
                }
            }
            out
        })
        .await
        .unwrap_or_default();
        for core in &mut cores {
            if let Some(audit) = audit_map.get(&core.port) {
                core.build_digest = audit.digest.clone();
                core.build_modified_at = audit.modified_at;
                if core.version.is_none() {
                    core.version = audit.version.clone();
                }
            }
        }
    }
    let mut independent_hosts = Vec::new();
    for handle in host_handles {
        if let Ok(Some(host)) = handle.await {
            independent_hosts.push(host);
        }
    }
    independent_hosts.sort_by_key(|host| (host.kind, host.port));
    let remote_services = remote.await;
    let companion_daemons = companions_task.await.unwrap_or_default();
    let effective_port = selected_port()
        .or_else(|| {
            parse_core(&dir.join("server-info.json"), None, "default").map(|core| core.info.port)
        })
        .or_else(|| cores.first().map(|core| core.port));
    for core in &mut cores {
        core.selected = Some(core.port) == effective_port;
    }
    let healthy_core_count = cores.iter().filter(|core| core.state == "online").count();
    let active_process_count = local
        .processes
        .iter()
        .filter(|process| process.state == "active")
        .count();
    Ok(RuntimeSnapshot {
        scanned_at: SystemTime::now().duration_since(UNIX_EPOCH)
            .map_or(0, |duration| duration.as_millis() as u64),
        core_count: cores.len(),
        healthy_core_count,
        active_process_count,
        selected_core_port: effective_port,
        cores,
        processes: local.processes,
        independent_hosts,
        remote_services,
        companion_daemons,
        notes: vec![
            "Core online requires authenticated GET /api/status; a saved port or PID is not proof.".into(),
            "CLI and MCP processes require a matching OS PID, creation time and fresh process-journal heartbeat.".into(),
            "Muse, Telegram, MCP and tunnel health are per-Core snapshots, not global proof for a separate owner process.".into(),
        ],
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpListener;

    #[tokio::test]
    async fn channel_host_requires_matching_registry_identity_and_live_pid() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let instance_id = "verified-channel-host";
        let pid = std::process::id();
        let body = json!({
            "service":"superagent-channel-host", "instanceId":instance_id,
            "pid":pid,"port":port,"mode":"telegram-fallback","status":"running",
            "watcherActive":true
        })
        .to_string();
        let serving = std::thread::spawn(move || {
            let (mut socket, _) = listener.accept().unwrap();
            let mut buf = [0u8; 1024];
            let _ = socket.read(&mut buf);
            let response = format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n{}", body.len(), body);
            socket.write_all(response.as_bytes()).unwrap();
        });
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("sagent-channel-{}-{}", pid, unique));
        fs::create_dir_all(&dir).unwrap();
        fs::write(
            dir.join(format!("channel-host-{}.json", port)),
            json!({
                "version":1,"port":port,"pid":pid,"instanceId":instance_id,
                "ipcToken":"private-token-must-not-escape"
            })
            .to_string(),
        )
        .unwrap();
        let selected = host_candidates(&dir)
            .into_iter()
            .find(|entry| entry.kind == "channel-host")
            .unwrap();
        let observed = probe_independent_host(selected, &HashSet::from([pid]))
            .await
            .unwrap();
        serving.join().unwrap();
        assert_eq!(observed.state, "online");
        assert!(observed.detail.contains("telegram-fallback"));
        assert!(!serde_json::to_string(&observed)
            .unwrap()
            .contains("private-token"));
        fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn tline_transport_reports_degraded_when_backend_is_not_ready() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let pid = std::process::id();
        let body = json!({
            "service":"superagent-transport-host","pid":pid,
            "publicPort":port,"corePort":7888,"backendReady":false
        })
        .to_string();
        let serving = std::thread::spawn(move || {
            let (mut socket, _) = listener.accept().unwrap();
            let mut buf = [0u8; 1024];
            let _ = socket.read(&mut buf);
            let response = format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n{}",body.len(),body);
            socket.write_all(response.as_bytes()).unwrap();
        });
        let detected = probe_independent_host(
            HostCandidate {
                port,
                pid: None,
                instance_id: None,
                kind: "tline-transport",
            },
            &HashSet::from([pid]),
        )
        .await
        .unwrap();
        serving.join().unwrap();
        assert_eq!(detected.state, "degraded");
        assert_eq!(detected.backend_ready, Some(false));
    }

    #[tokio::test]
    async fn detects_authentic_local_core_and_live_journal_without_leaking_tokens() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let token = "b".repeat(48);
        let expected = token.clone();
        let worker = std::thread::spawn(move || {
            let (mut socket, _) = listener.accept().unwrap();
            socket
                .set_read_timeout(Some(Duration::from_secs(3)))
                .unwrap();
            let mut buffer = [0u8; 4096];
            let bytes = socket.read(&mut buffer).unwrap();
            let request = String::from_utf8_lossy(&buffer[..bytes]);
            let good = request.contains(&format!("Bearer {}", expected))
                && request.starts_with("GET /api/status ");
            let response = if good {
                r#"{"status":"online","version":"1.14.63"}"#
            } else {
                r#"{"error":"Unauthorized"}"#
            };
            let status = if good { "200 OK" } else { "401 Unauthorized" };
            let reply = format!("HTTP/1.1 {}\r\nContent-Type: application/json\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{}", status, response.len(), response);
            socket.write_all(reply.as_bytes()).unwrap();
        });
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "sagent-runtime-live-test-{}-{}",
            std::process::id(),
            unique
        ));
        fs::create_dir_all(&dir).unwrap();
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_millis() as u64;
        fs::write(
            dir.join(format!("server-info-{}.json", port)),
            json!({"port":port,"pid":std::process::id(),"startedAt":now,"authToken":token})
                .to_string(),
        )
        .unwrap();
        fs::write(
            dir.join("active-processes.json"),
            json!([{
                "pid":std::process::id(),"mode":"mcp","workingDirectory":"C:/test/superagent",
                "startedAt":now,"lastHeartbeat":now,"isAgentRunning":false
            }])
            .to_string(),
        )
        .unwrap();
        let result = detect_runtime(&dir).await.unwrap();
        worker.join().unwrap();
        assert_eq!(result.healthy_core_count, 1);
        assert_eq!(result.cores[0].port, port);
        assert_eq!(result.cores[0].state, "online");
        assert!(result.cores[0].pid_verified);
        assert_eq!(result.processes.len(), 1);
        assert_eq!(result.processes[0].state, "active");
        assert_eq!(result.processes[0].role, "MCP host");
        assert!(!serde_json::to_string(&result).unwrap().contains(&token));
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn default_registration_wins_over_an_earlier_per_port_record() {
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("sagent-preferred-core-test-{}", unique));
        fs::create_dir_all(&dir).unwrap();
        let token = "c".repeat(48);
        fs::write(
            dir.join("server-info-3000.json"),
            json!({"port":3000,"authToken":token}).to_string(),
        )
        .unwrap();
        fs::write(
            dir.join("server-info.json"),
            json!({"port":7999,"authToken":token}).to_string(),
        )
        .unwrap();
        fs::write(
            dir.join("server-info-7999.json"),
            json!({"port":7999,"authToken":token}).to_string(),
        )
        .unwrap();
        assert_eq!(server_info(&dir).unwrap().port, 7999);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn registration_rejects_mismatched_ports_and_invalid_tokens() {
        let root = std::env::temp_dir().join(format!(
            "sagent-detection-test-{}",
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        // Add the PID to ensure parallel test processes do not collide.
        let dir = root.join(format!("{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        fs::write(
            dir.join("server-info-7788.json"),
            serde_json::to_vec(&json!({"port": 7888, "authToken": "a".repeat(48)})).unwrap(),
        )
        .unwrap();
        fs::write(
            dir.join("server-info-7789.json"),
            serde_json::to_vec(&json!({"port": 7789, "authToken": "not-a-token"})).unwrap(),
        )
        .unwrap();
        assert!(core_records(&dir).is_empty());
        fs::write(
            dir.join("server-info-7788.json"),
            serde_json::to_vec(&json!({"port": 7788, "authToken": "a".repeat(48)})).unwrap(),
        )
        .unwrap();
        assert_eq!(core_records(&dir).len(), 1);
        fs::write(
            dir.join("server-info-7790.json"),
            serde_json::to_vec(&json!({"port": 7790, "authToken": "f".repeat(64)})).unwrap(),
        )
        .unwrap();
        fs::write(
            dir.join("server-info-7791.json"),
            serde_json::to_vec(&json!({"port": 7791, "authToken": "f".repeat(32)})).unwrap(),
        )
        .unwrap();
        assert_eq!(core_records(&dir).len(), 2);
        assert!(server_info_for_port(&dir, 7790).is_ok());
        assert!(server_info_for_port(&dir, 7791).is_err());
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn server_info_prefers_live_per_port_over_stale_shared_record() {
        let dir = std::env::temp_dir().join(format!("sa-rt-prefer-live-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let now_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_millis() as u64;
        fs::write(
            dir.join("server-info.json"),
            serde_json::to_vec(&json!({
                "port": 7888,
                "pid": u32::MAX,
                "startedAt": now_ms.saturating_sub(60_000),
                "authToken": "1".repeat(48)
            }))
            .unwrap(),
        )
        .unwrap();
        fs::write(
            dir.join("server-info-7888.json"),
            serde_json::to_vec(&json!({
                "port": 7888,
                "pid": std::process::id(),
                "startedAt": now_ms,
                "authToken": "2".repeat(48)
            }))
            .unwrap(),
        )
        .unwrap();
        let chosen = server_info(&dir).unwrap();
        assert_eq!(chosen.pid, Some(std::process::id()));
        assert_eq!(chosen.auth_token, "2".repeat(48));
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn runtime_journal_never_treats_dead_or_stale_pids_as_active() {
        let dir = std::env::temp_dir().join(format!(
            "sagent-process-journal-test-{}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).unwrap();
        let stale = json!([{"pid": 4294967290u32, "mode":"mcp",
            "workingDirectory":"C:/projects/superagent", "startedAt": 1,
            "lastHeartbeat": 1, "isAgentRunning": true}]);
        fs::write(dir.join("active-processes.json"), stale.to_string()).unwrap();
        let inventory = read_inventory(&dir);
        assert_eq!(inventory.processes.len(), 1);
        assert_eq!(inventory.processes[0].state, "stale");
        assert!(!inventory.processes[0].agent_running);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn companion_binary_classifier_matches_only_known_superagent_daemons() {
        assert_eq!(classify_companion_binary("remember.exe"), Some(("remember", "Remember Memory Service")));
        assert_eq!(classify_companion_binary("REMEMBER"), Some(("remember", "Remember Memory Service")));
        assert_eq!(classify_companion_binary("tline-backend-rs.exe"), Some(("tline-backend", "T-Line Backend")));
        assert_eq!(classify_companion_binary("superagent-mcp.exe"), Some(("mcp", "MCP Server (Native stdio)")));
        assert_eq!(classify_companion_binary("superagent-acp.exe"), Some(("acp", "ACP Server")));
        assert_eq!(classify_companion_binary("superagent-daemon.exe"), Some(("daemon-native", "Native Daemon CLI")));
        assert_eq!(classify_companion_binary("WUDFHost.exe"), None);
        assert_eq!(classify_companion_binary("notepad.exe"), None);
        assert_eq!(classify_companion_binary("superagent-tray.exe"), None);
        assert_eq!(stop_companion_daemon_verified(std::process::id(), 1234, "remember.exe"), Err("COMPANION_STOP_PROTECTED_PID".into()));
        assert_eq!(stop_companion_daemon_verified(999999, 0, "remember.exe"), Err("COMPANION_STOP_BIRTH_REQUIRED".into()));
        assert_eq!(stop_companion_daemon_verified(999999, 1234, "WUDFHost.exe"), Err("COMPANION_STOP_UNKNOWN_BINARY".into()));
        #[cfg(windows)]
        {
            if let Ok(exe) = std::env::current_exe() {
                let audit = binary_audit_meta(Some(&exe));
                assert!(audit.digest.as_ref().is_some_and(|d| d.len() == 8));
            }
        }
        assert!(is_drainable_superagent_binary("superagent-core.exe"));
        assert!(is_drainable_superagent_binary("superagent-core"));
        assert!(is_drainable_superagent_binary("remember.exe"));
        assert!(is_drainable_superagent_binary("tline-backend-rs.exe"));
        assert!(is_drainable_superagent_binary("superagent-mcp.exe"));
        assert!(is_drainable_superagent_binary("superagent-acp.exe"));
        assert!(is_drainable_superagent_binary("superagent-daemon.exe"));
        assert!(!is_drainable_superagent_binary("superagent-tray.exe"));
        assert!(!is_drainable_superagent_binary("WUDFHost.exe"));
        assert!(!is_drainable_superagent_binary("notepad.exe"));
    }
}
