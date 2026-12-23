// Tray + Core lifecycle family: tray status/launch resolution and the
// supervised-core lifecycle HTTP client (manage_core).
use std::path::Path;

use serde_json::Value;

use crate::host::{current_config, hidden_command, sa_uuid};
#[cfg(windows)]
use crate::host::run_hidden;
use crate::remember_tools::rm_arg_string;

fn tray_file_sha256(path: &Path) -> Result<String, String> {
    use sha2::{Digest, Sha256};
    let meta = std::fs::symlink_metadata(path).map_err(|e| e.to_string())?;
    if !meta.file_type().is_file() || meta.file_type().is_symlink() {
        return Err("TRAY_RELEASE_UNTRUSTED_BINARY".to_string());
    }
    if meta.len() < 1024 || meta.len() > 200 * 1024 * 1024 {
        return Err("TRAY_RELEASE_UNTRUSTED_BINARY".to_string());
    }
    let bytes = std::fs::read(path).map_err(|e| e.to_string())?;
    let digest = Sha256::digest(&bytes);
    Ok(digest.iter().map(|b| format!("{b:02x}")).collect())
}

fn tray_active_release_binary(config_dir: &str) -> Result<Option<String>, String> {
    let root = Path::new(config_dir);
    let manifest = root.join("tray-release-state.json");
    let meta = match std::fs::symlink_metadata(&manifest) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e.to_string()),
    };
    if !meta.file_type().is_file() || meta.file_type().is_symlink() || meta.len() < 1 || meta.len() > 2048 {
        return Err("TRAY_RELEASE_MANIFEST_UNSAFE".to_string());
    }
    let text = std::fs::read_to_string(&manifest).map_err(|e| e.to_string())?;
    let parsed: Value = serde_json::from_str(&text).map_err(|_| "TRAY_RELEASE_MANIFEST_INVALID".to_string())?;
    let is_digest = |s: &str| s.len() == 64 && s.chars().all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase());
    let revision_ok = parsed
        .get("revision")
        .and_then(|v| v.as_str())
        .map(|r| r.len() == 24 && r.chars().all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase()))
        .unwrap_or(false);
    let digest_ok = |key: &str| -> bool {
        match parsed.get(key) {
            Some(Value::Null) => true,
            Some(Value::String(s)) => is_digest(s),
            _ => false,
        }
    };
    let updated_ok = parsed
        .get("updatedAt")
        .and_then(|v| v.as_i64())
        .map(|n| n >= 1)
        .unwrap_or(false);
    if parsed.get("version").and_then(|v| v.as_i64()) != Some(1)
        || !revision_ok
        || !digest_ok("activeDigest")
        || !digest_ok("previousDigest")
        || !updated_ok
    {
        return Err("TRAY_RELEASE_MANIFEST_INVALID".to_string());
    }
    for key in ["activeDigest", "previousDigest"] {
        if let Some(digest) = parsed.get(key).and_then(|v| v.as_str()) {
            let slot = root
                .join("bin/tray-releases")
                .join(format!("superagent-tray-{digest}.exe"));
            if tray_file_sha256(&slot)? != digest {
                return Err("TRAY_RELEASE_HASH_MISMATCH".to_string());
            }
        }
    }
    Ok(parsed
        .get("activeDigest")
        .and_then(|v| v.as_str())
        .map(|d| {
            root.join("bin/tray-releases")
                .join(format!("superagent-tray-{d}.exe"))
                .to_string_lossy()
                .replace('\\', "/")
        }))
}

fn tray_project_root() -> String {
    if let Ok(explicit) = std::env::var("SUPERAGENT_PACKAGE_ROOT") {
        let trimmed = explicit.trim();
        if !trimmed.is_empty() && Path::new(trimmed).is_absolute() {
            return trimmed.replace('\\', "/");
        }
    }
    let manifest_root = crate::rune_natives::sa_package_root();
    let looks_like_root = |candidate: &Path| -> bool {
        candidate.join("apps/superagent-tray").exists()
            || (candidate.join("package.json").exists()
                && candidate.join("apps").exists())
    };
    if looks_like_root(Path::new(&manifest_root)) {
        return manifest_root;
    }
    if let Ok(exe) = std::env::current_exe() {
        for ancestor in exe.ancestors().skip(1) {
            if looks_like_root(ancestor) {
                return ancestor.to_string_lossy().replace('\\', "/");
            }
        }
    }
    manifest_root
}

fn tray_executable_candidates(config_dir: &str) -> Vec<String> {
    let active_release = match tray_active_release_binary(config_dir) {
        Ok(v) => v,
        Err(_) => return Vec::new(),
    };
    let project_root = tray_project_root();
    let mut candidates: Vec<Option<String>> = vec![active_release];
    if let Ok(explicit) = std::env::var("SUPERAGENT_TRAY_EXECUTABLE") {
        if !explicit.is_empty() {
            candidates.push(Some(explicit));
        }
    }
    candidates.push(Some(format!("{config_dir}/bin/superagent-tray.exe")));
    #[cfg(windows)]
    {
        let local_app_data = std::env::var("LOCALAPPDATA").ok();
        let program_files =
            std::env::var("PROGRAMFILES").unwrap_or_else(|_| "C:\\Program Files".to_string());
        let pf = program_files.replace('\\', "/");
        let mut std_paths: Vec<String> = Vec::new();
        if let Some(lad) = &local_app_data {
            let lad = lad.replace('\\', "/");
            std_paths.push(format!("{lad}/SuperAgent/superagent-tray.exe"));
            std_paths.push(format!("{lad}/Programs/SuperAgent/superagent-tray.exe"));
            std_paths.push(format!("{lad}/Programs/superagent/superagent-tray.exe"));
        }
        std_paths.push(format!("{pf}/SuperAgent/superagent-tray.exe"));
        std_paths.push(format!("{pf}/superagent/superagent-tray.exe"));
        let pr = project_root.trim_end_matches('/');
        let parent = pr.rsplitn(2, '/').nth(1).unwrap_or(pr);
        std_paths.push(format!("{parent}/superagent-tray.exe"));
        for p in std_paths {
            if Path::new(&p).exists() {
                candidates.push(Some(p));
            }
        }
    }
    candidates.push(Some(format!(
        "{project_root}/apps/superagent-tray/src-tauri/target/release/superagent-tray.exe"
    )));
    candidates.push(Some(format!(
        "{project_root}/apps/superagent-tray/src-tauri/target/debug/superagent-tray.exe"
    )));
    let mut out: Vec<String> = Vec::new();
    for cand in candidates.into_iter().flatten() {
        if Path::new(&cand).is_absolute() && !out.contains(&cand) {
            out.push(cand);
        }
    }
    out
}

fn tray_has_safe_executable(candidate: &str) -> bool {
    match std::fs::symlink_metadata(candidate) {
        Ok(meta) => meta.file_type().is_file() && !meta.file_type().is_symlink(),
        Err(_) => false,
    }
}

fn tray_resolve_executable(config_dir: &str) -> Option<String> {
    tray_executable_candidates(config_dir)
        .into_iter()
        .find(|c| tray_has_safe_executable(c))
}

fn tray_preferences_allow_auto_launch(config_dir: &str) -> bool {
    match std::env::var("SUPERAGENT_TRAY_AUTOSTART").as_deref() {
        Ok("0") => return false,
        Ok("1") => return true,
        _ => {}
    }
    let file = Path::new(config_dir).join("tray-settings.json");
    let meta = match std::fs::symlink_metadata(&file) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return true,
        Err(_) => return false,
    };
    if !meta.file_type().is_file() || meta.file_type().is_symlink() || meta.len() > 4096 {
        return false;
    }
    let Ok(text) = std::fs::read_to_string(&file) else {
        return false;
    };
    let Ok(value) = serde_json::from_str::<Value>(&text) else {
        return false;
    };
    let Some(obj) = value.as_object() else {
        return false;
    };
    let expected_keys = [
        "version",
        "autoLaunchWithSuperagent",
        "notificationsEnabled",
        "closeToTray",
        "runtimeScanSeconds",
        "jobsRefreshSeconds",
        "notificationPollSeconds",
        "startupPage",
    ];
    let mut actual_keys: Vec<&str> = obj.keys().map(|s| s.as_str()).collect();
    actual_keys.sort();
    let mut expected_sorted: Vec<&str> = expected_keys.to_vec();
    expected_sorted.sort();
    if actual_keys != expected_sorted {
        return false;
    }
    if value.get("version").and_then(|v| v.as_i64()) != Some(1) {
        return false;
    }
    for key in ["autoLaunchWithSuperagent", "notificationsEnabled", "closeToTray"] {
        if !value.get(key).map(|v| v.is_boolean()).unwrap_or(false) {
            return false;
        }
    }
    let num_in = |key: &str, allowed: &[i64]| -> bool {
        value
            .get(key)
            .and_then(|v| v.as_i64())
            .map(|n| allowed.contains(&n))
            .unwrap_or(false)
    };
    if !num_in("runtimeScanSeconds", &[10, 20, 30, 60, 120]) {
        return false;
    }
    if !num_in("jobsRefreshSeconds", &[15, 30, 60, 120]) {
        return false;
    }
    if !num_in("notificationPollSeconds", &[15, 30, 60, 120]) {
        return false;
    }
    let startup_page = value.get("startupPage").and_then(|v| v.as_str()).unwrap_or("");
    if !matches!(startup_page, "jobs" | "runtime" | "history") {
        return false;
    }
    value
        .get("autoLaunchWithSuperagent")
        .and_then(|v| v.as_bool())
        .unwrap_or(false)
}

fn tray_autostart_blocked_by(config_dir: &str) -> Option<String> {
    if !cfg!(windows) {
        return Some("platform".to_string());
    }
    if std::env::var("SUPERAGENT_TRAY_AUTOSTART").as_deref() == Ok("0") {
        return Some("SUPERAGENT_TRAY_AUTOSTART=0".to_string());
    }
    if std::env::var("SUPERAGENT_TRAY_CHILD").as_deref() == Ok("1") {
        return Some("running inside the Tray".to_string());
    }
    if std::env::var("SUPERAGENT_CORE_WORKER").as_deref() == Ok("1") {
        return Some("headless Core worker".to_string());
    }
    let env_nonempty = |key: &str| {
        std::env::var(key)
            .map(|v| !v.is_empty())
            .unwrap_or(false)
    };
    if std::env::var("NODE_ENV").as_deref() == Ok("test")
        || env_nonempty("VITEST")
        || env_nonempty("BUN_TEST")
    {
        return Some("test environment".to_string());
    }
    if env_nonempty("GITHUB_ACTIONS") || env_nonempty("TF_BUILD") {
        return Some("CI runner".to_string());
    }
    if !tray_preferences_allow_auto_launch(config_dir) {
        return Some("tray-settings.json preference".to_string());
    }
    None
}

fn tray_read_json_object(file: &Path) -> Option<Value> {
    let meta = std::fs::symlink_metadata(file).ok()?;
    if !meta.file_type().is_file() || meta.len() > 64 * 1024 {
        return None;
    }
    let text = std::fs::read_to_string(file).ok()?;
    serde_json::from_str::<Value>(&text).ok()
}

fn tray_is_process_alive(pid: i64) -> bool {
    if pid <= 0 {
        return false;
    }
    #[cfg(windows)]
    {
        match run_hidden(
            "tasklist",
            &[
                "/FI".to_string(),
                format!("PID eq {pid}"),
                "/FO".to_string(),
                "CSV".to_string(),
                "/NH".to_string(),
            ],
            2000,
        ) {
            Some((_, stdout)) => {
                !stdout.to_lowercase().contains("no tasks")
                    && stdout
                        .lines()
                        .next()
                        .map(|l| !l.trim().is_empty())
                        .unwrap_or(false)
            }
            None => false,
        }
    }
    #[cfg(not(windows))]
    {
        std::process::Command::new("kill")
            .args(["-0", &pid.to_string()])
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .map(|s| s.success())
            .unwrap_or(false)
    }
}

fn tray_platform_name() -> &'static str {
    if cfg!(windows) {
        "win32"
    } else if cfg!(target_os = "macos") {
        "darwin"
    } else {
        "linux"
    }
}

#[derive(serde::Serialize)]
struct TrayOwnerStatus {
    pid: i64,
    alive: bool,
    #[serde(rename = "executablePath")]
    executable_path: String,
}

#[derive(serde::Serialize)]
struct TrayAutostartStatus {
    allowed: bool,
    #[serde(rename = "blockedBy")]
    blocked_by: Option<String>,
}

#[derive(serde::Serialize)]
struct TrayRuntimeStatus {
    platform: &'static str,
    supported: bool,
    executable: Option<String>,
    #[serde(rename = "installedReleases")]
    installed_releases: usize,
    #[serde(rename = "activeDigest")]
    active_digest: Option<String>,
    owner: Option<TrayOwnerStatus>,
    autostart: TrayAutostartStatus,
}

#[derive(serde::Serialize)]
struct TrayStatusResponse {
    action: &'static str,
    #[serde(flatten)]
    status: TrayRuntimeStatus,
}

#[derive(serde::Serialize)]
struct TrayStartSuccess {
    action: &'static str,
    launched: bool,
    manual: bool,
    executable: String,
    pid: u32,
    detail: String,
}

#[derive(serde::Serialize)]
struct TrayStartFailure {
    action: &'static str,
    launched: bool,
    manual: bool,
    reason: &'static str,
    detail: String,
}

#[derive(serde::Serialize)]
struct TrayErrorResponse {
    error: &'static str,
    action: String,
}

fn tray_pretty<T: serde::Serialize>(value: &T) -> String {
    serde_json::to_string_pretty(value).unwrap_or_else(|_| "{}".to_string())
}

fn tray_runtime_status(config_dir: &str) -> TrayStatusResponse {
    let owner_obj = tray_read_json_object(&Path::new(config_dir).join("tray-lifecycle-owner.json"));
    let release_state = tray_read_json_object(&Path::new(config_dir).join("tray-release-state.json"));
    let installed_releases: usize = std::fs::read_dir(Path::new(config_dir).join("bin/tray-releases"))
        .map(|rd| {
            rd.filter_map(|e| e.ok())
                .filter(|e| {
                    e.file_name()
                        .to_string_lossy()
                        .to_lowercase()
                        .ends_with(".exe")
                })
                .count()
        })
        .unwrap_or(0);
    let blocked_by = tray_autostart_blocked_by(config_dir);
    let owner = owner_obj.and_then(|o| {
        o.get("pid").and_then(|v| v.as_i64()).map(|pid| TrayOwnerStatus {
            pid,
            alive: tray_is_process_alive(pid),
            executable_path: o
                .get("executablePath")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string(),
        })
    });
    TrayStatusResponse {
        action: "status",
        status: TrayRuntimeStatus {
            platform: tray_platform_name(),
            supported: cfg!(windows),
            executable: tray_resolve_executable(config_dir),
            installed_releases,
            active_digest: release_state
                .as_ref()
                .and_then(|s| s.get("activeDigest"))
                .and_then(|v| v.as_str())
                .map(|s| s.to_string()),
            owner,
            autostart: TrayAutostartStatus {
                allowed: blocked_by.is_none(),
                blocked_by,
            },
        },
    }
}

pub(crate) fn execute_control_superagent_tray(args: &Value) -> (String, bool) {
    let action_owned: String = match args.get("action") {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Null) | None => "status".to_string(),
        Some(other) => other.to_string(),
    };
    let action = action_owned.to_lowercase();
    let config_dir = current_config().config_dir.trim_end_matches('/').to_string();
    if action == "start" || action == "launch" || action == "open" {
        let result = if !cfg!(windows) {
            tray_pretty(&TrayStartFailure {
                action: "start",
                launched: false,
                manual: true,
                reason: "unsupported_platform",
                detail: "SuperAgent Tray is a Windows companion app.".to_string(),
            })
        } else {
            match tray_resolve_executable(&config_dir) {
                None => tray_pretty(&TrayStartFailure {
                    action: "start",
                    launched: false,
                    manual: true,
                    reason: "executable_missing",
                    detail: "No tray executable is installed; run bun scripts/install-superagent-tray.ts.".to_string(),
                }),
                Some(executable) => {
                    let exe_dir = Path::new(&executable)
                        .parent()
                        .map(|p| p.to_string_lossy().into_owned())
                        .unwrap_or_default();
                    let spawn_result = {
                        let mut cmd = hidden_command(&executable);
                        cmd.arg("--background")
                            .current_dir(&exe_dir)
                            .env("SUPERAGENT_TRAY_CHILD", "1");
                        cmd.spawn()
                    };
                    match spawn_result {
                        Ok(child) => {
                            let pid = child.id();
                            drop(child);
                            tray_pretty(&TrayStartSuccess {
                                action: "start",
                                launched: true,
                                manual: true,
                                executable,
                                pid,
                                detail: "Tray launch requested by an explicit operator or agent action.".to_string(),
                            })
                        }
                        Err(e) => tray_pretty(&TrayStartFailure {
                            action: "start",
                            launched: false,
                            manual: true,
                            reason: "spawn_failed",
                            detail: format!("Tray launch failed: {e}"),
                        }),
                    }
                }
            }
        };
        return (result, false);
    }
    if action == "status" {
        return (tray_pretty(&tray_runtime_status(&config_dir)), false);
    }
    let report = TrayErrorResponse {
        error: "Unsupported action. Use 'status' or 'start'.",
        action,
    };
    (tray_pretty(&report), false)
}

pub(crate) fn core_validate_operation_id(id: &str) -> Result<&str, String> {
    let ok = id.len() >= 16
        && id.len() <= 128
        && id.bytes().enumerate().all(|(i, b)| {
            if i == 0 {
                b.is_ascii_alphanumeric()
            } else {
                b.is_ascii_alphanumeric() || b == b'_' || b == b'.' || b == b':' || b == b'-'
            }
        });
    if !ok {
        return Err("CORE_OPERATION_ID_REQUIRED: 16-128 URL-safe characters".to_string());
    }
    Ok(id)
}

fn core_port_of(v: Option<&Value>) -> Result<i64, String> {
    match v {
        None | Some(Value::Null) => Ok(7888),
        Some(Value::Number(n)) => match n.as_i64().filter(|_| n.as_f64().map(|f| f.fract() == 0.0).unwrap_or(false)) {
            Some(i) if (1024..=65535).contains(&i) => Ok(i),
            _ => Err("CORE_CONTROL_INVALID_PORT".to_string()),
        },
        _ => Err("CORE_CONTROL_INVALID_PORT".to_string()),
    }
}

fn core_read_discovery(port: i64) -> Result<(i64, String), String> {
    let path = Path::new(&current_config().config_dir)
        .join(format!("core-supervisor-{}.json", port));
    let text = std::fs::read_to_string(&path)
        .map_err(|_| format!("No supervised core is registered on port {}. Start: superagent core start --port {}", port, port))?;
    let state: Value = serde_json::from_str(&text)
        .map_err(|_| format!("No supervised core is registered on port {}. Start: superagent core start --port {}", port, port))?;
    let public_port = state.get("publicPort").and_then(|v| v.as_i64()).unwrap_or(-1);
    let control_port = state.get("controlPort").and_then(|v| v.as_i64()).unwrap_or(-1);
    let token = state
        .get("controlToken")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let token_ok = token.len() == 64
        && token
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !(b >= b'A' && b <= b'F'));
    if public_port != port || !(1..=65535).contains(&control_port) || !token_ok {
        return Err(format!(
            "No supervised core is registered on port {}. Start: superagent core start --port {}",
            port, port
        ));
    }
    Ok((control_port, token))
}

pub(crate) fn core_http_read_response(
    stream: &mut std::net::TcpStream,
    timeout_ms: i64,
) -> Result<(i64, String), String> {
    use std::io::{Read as _, Write as _};
    let deadline = std::time::Instant::now() + std::time::Duration::from_millis(timeout_ms.max(1) as u64);
    let mut raw: Vec<u8> = Vec::new();
    let mut buf = [0u8; 4096];
    loop {
        if std::time::Instant::now() >= deadline {
            return Err("TIMEOUT".to_string());
        }
        match stream.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                raw.extend_from_slice(&buf[..n]);
                if raw.len() > 16384 + 65536 {
                    break;
                }
            }
            Err(e) => {
                let lower = e.to_string().to_lowercase();
                if lower.contains("timed out") || lower.contains("would block") {
                    return Err("TIMEOUT".to_string());
                }
                break;
            }
        }
    }
    let text = String::from_utf8_lossy(&raw).into_owned();
    let Some(header_end) = text.find("\r\n\r\n") else {
        return Err("Core supervisor rejected request".to_string());
    };
    let status_line = text.lines().next().unwrap_or("");
    let status: i64 = status_line
        .split_whitespace()
        .nth(1)
        .and_then(|s| s.parse().ok())
        .unwrap_or(0);
    let headers = text[..header_end].to_lowercase();
    let mut body = &text[header_end + 4..];
    if headers.contains("transfer-encoding: chunked") {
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
            if end + 2 > rest.len() {
                break;
            }
            rest = &rest[end + 2..];
        }
        return Ok((status, decoded));
    }
    if let Some(cl) = headers
        .lines()
        .find_map(|l| l.strip_prefix("content-length:"))
    {
        if let Ok(n) = cl.trim().parse::<usize>() {
            body = &body[..n.min(body.len())];
        }
    }
    let _ = stream.flush();
    Ok((status, body.to_string()))
}

pub(crate) fn core_supervisor_request(
    action: &str,
    port: i64,
    timeout_ms: i64,
    operation_id: Option<&str>,
    expected_digest: Option<&str>,
) -> Result<Value, String> {
    let (control_port, token) = core_read_discovery(port)?;
    if action != "status" {
        if let Some(id) = operation_id {
            core_validate_operation_id(id)?;
        }
    }
    use std::io::Write as _;
    let addr = format!("127.0.0.1:{}", control_port);
    let socket_addr: std::net::SocketAddr = match addr.parse() {
        Ok(a) => a,
        Err(_) => {
            return Err(format!(
                "Supervisor is unreachable or stale on port {}; no processes were stopped (invalid control port)",
                port
            ))
        }
    };
    let mut stream = match std::net::TcpStream::connect_timeout(
        &socket_addr,
        std::time::Duration::from_millis(timeout_ms.max(1) as u64),
    ) {
        Ok(s) => s,
        Err(e) => {
            let cause = match e.kind() {
                std::io::ErrorKind::ConnectionRefused => "ECONNREFUSED".to_string(),
                std::io::ErrorKind::TimedOut => {
                    return Err(format!(
                        "Core control request timed out after {}ms on port {}; no processes were stopped",
                        timeout_ms, port
                    ))
                }
                _ => e.to_string(),
            };
            return Err(format!(
                "Supervisor is unreachable or stale on port {}; no processes were stopped ({})",
                port, cause
            ));
        }
    };
    let _ = stream.set_read_timeout(Some(std::time::Duration::from_millis(timeout_ms.max(1) as u64)));
    let _ = stream.set_write_timeout(Some(std::time::Duration::from_millis(timeout_ms.max(1) as u64)));
    let method = if action == "status" { "GET" } else { "POST" };
    let mut request = format!(
        "{} /{} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nConnection: close\r\nAuthorization: Bearer {}\r\n",
        method, action, control_port, token
    );
    if action != "status" {
        if let Some(id) = operation_id {
            request.push_str(&format!("x-superagent-operation-id: {}\r\n", id));
        }
        if let Some(d) = expected_digest {
            request.push_str(&format!("x-superagent-expected-build: {}\r\n", d));
        }
        request.push_str("Content-Length: 0\r\n");
    }
    request.push_str("\r\n");
    if stream.write_all(request.as_bytes()).is_err() {
        return Err(format!(
            "Supervisor is unreachable or stale on port {}; no processes were stopped (transport error)",
            port
        ));
    }
    let (status, body) = match core_http_read_response(&mut stream, timeout_ms) {
        Ok(pair) => pair,
        Err(e) if e == "TIMEOUT" => {
            return Err(format!(
                "Core control request timed out after {}ms on port {}; no processes were stopped",
                timeout_ms, port
            ))
        }
        Err(e) => {
            return Err(format!(
                "Supervisor is unreachable or stale on port {}; no processes were stopped ({})",
                port, e
            ))
        }
    };
    let parsed: Value = serde_json::from_str(&body)
        .map_err(|_| "Core supervisor rejected request".to_string())?;
    if status != 200 {
        let msg = parsed
            .get("error")
            .and_then(|v| v.as_str())
            .unwrap_or("Core supervisor rejected request");
        return Err(msg.to_string());
    }
    Ok(parsed)
}

/// Forward a JSON body to a supervisor control extension route
/// (`/service-lifecycle`, `/delegate-lifecycle`) using the same discovery
/// file + bearer token as `core_supervisor_request`. The supervisor
/// executes owner-scoped protocols this worker does not own; this worker
/// only relays the already route-authenticated desktop request.
/// Fail-closed: any discovery/transport/protocol problem is an Err and
/// the caller reports 409 without having mutated anything locally.
pub(crate) fn supervisor_forward_json(
    path: &str,
    port: i64,
    body: &Value,
    timeout_ms: i64,
) -> Result<Value, String> {
    let (control_port, token) = core_read_discovery(port)?;
    let payload = body.to_string();
    if payload.len() > 32768 {
        return Err("SERVICE_FORWARD_BODY_TOO_LARGE".to_string());
    }
    use std::io::Write as _;
    let addr = format!("127.0.0.1:{}", control_port);
    let socket_addr: std::net::SocketAddr = match addr.parse() {
        Ok(a) => a,
        Err(_) => {
            return Err(format!(
                "Supervisor is unreachable or stale on port {}; no processes were stopped (invalid control port)",
                port
            ))
        }
    };
    let mut stream = match std::net::TcpStream::connect_timeout(
        &socket_addr,
        std::time::Duration::from_millis(timeout_ms.max(1) as u64),
    ) {
        Ok(s) => s,
        Err(e) => {
            let cause = match e.kind() {
                std::io::ErrorKind::ConnectionRefused => "ECONNREFUSED".to_string(),
                std::io::ErrorKind::TimedOut => {
                    return Err(format!(
                        "Core control request timed out after {}ms on port {}; nothing was changed",
                        timeout_ms, port
                    ))
                }
                _ => e.to_string(),
            };
            return Err(format!(
                "Supervisor is unreachable or stale on port {}; nothing was changed ({})",
                port, cause
            ));
        }
    };
    let _ = stream.set_read_timeout(Some(std::time::Duration::from_millis(timeout_ms.max(1) as u64)));
    let _ = stream.set_write_timeout(Some(std::time::Duration::from_millis(timeout_ms.max(1) as u64)));
    let request = format!(
        "POST {} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nConnection: close\r\nAuthorization: Bearer {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",
        path,
        control_port,
        token,
        payload.len(),
        payload
    );
    if stream.write_all(request.as_bytes()).is_err() {
        return Err(format!(
            "Supervisor is unreachable or stale on port {}; nothing was changed (transport error)",
            port
        ));
    }
    let (status, response_body) = match core_http_read_response(&mut stream, timeout_ms) {
        Ok(pair) => pair,
        Err(e) if e == "TIMEOUT" => {
            return Err(format!(
                "Core control request timed out after {}ms on port {}; nothing was changed",
                timeout_ms, port
            ))
        }
        Err(e) => {
            return Err(format!(
                "Supervisor is unreachable or stale on port {}; nothing was changed ({})",
                port, e
            ))
        }
    };
    let parsed: Value = serde_json::from_str(&response_body)
        .map_err(|_| "Core supervisor rejected request".to_string())?;
    if status != 200 {
        let msg = parsed
            .get("error")
            .and_then(|v| v.as_str())
            .unwrap_or("Core supervisor rejected request");
        return Err(msg.to_string());
    }
    Ok(parsed)
}

fn core_verify_status(s: &Value, port: i64, owner: Option<i64>) -> Result<(), String> {
    let bad = || "CORE_CONTROL_OWNER_CHANGED_OR_UNVERIFIED".to_string();
    if s.get("publicPort").and_then(|v| v.as_i64()) != Some(port) {
        return Err(bad());
    }
    let supervisor_pid = s.get("supervisorPid").and_then(|v| v.as_i64()).unwrap_or(0);
    if supervisor_pid <= 0 {
        return Err(bad());
    }
    let role = s.pointer("/ownerContract/role").and_then(|v| v.as_str());
    let lifecycle = s
        .pointer("/ownerContract/mcpLifecycle")
        .and_then(|v| v.as_str());
    if role != Some("core-supervisor") || lifecycle != Some("not-owned") {
        return Err(bad());
    }
    if let Some(owner_pid) = owner {
        if supervisor_pid != owner_pid {
            return Err(bad());
        }
    }
    let active_pid = s.pointer("/active/pid").and_then(|v| v.as_i64()).unwrap_or(0);
    let active_port = s.pointer("/active/port").and_then(|v| v.as_i64());
    if active_pid <= 0 || active_port != Some(active_port.unwrap_or(-1)) || active_port == Some(port) {
        return Err(bad());
    }
    Ok(())
}

fn core_hex64(s: &str) -> bool {
    s.len() == 64
        && s.bytes()
            .all(|b| b.is_ascii_hexdigit() && !(b >= b'A' && b <= b'F'))
}

pub(crate) fn core_control_lifecycle(
    action: &str,
    port: i64,
    confirm: bool,
    operation_id: Option<&str>,
    expected_digest: Option<&str>,
) -> Result<Value, String> {
    if action != "status" && !confirm {
        return Err("CORE_CONTROL_CONFIRM_REQUIRED".to_string());
    }
    if let Some(id) = operation_id {
        core_validate_operation_id(id)?;
    }
    if let Some(d) = expected_digest {
        if !core_hex64(d) {
            return Err("CORE_BUILD_INVALID_EXPECTED_DIGEST".to_string());
        }
    }
    let before = core_supervisor_request("status", port, 2500, None, None)?;
    core_verify_status(&before, port, None)?;
    let supervisor_pid = before.get("supervisorPid").and_then(|v| v.as_i64()).unwrap_or(0);
    let before_pid = before.pointer("/active/pid").and_then(|v| v.as_i64()).unwrap_or(0);
    if action == "status" {
        return Ok(serde_json::json!({
            "action": action,
            "port": port,
            "changed": false,
            "verified": true,
            "supervisorPid": supervisor_pid,
            "previousWorkerPid": before_pid,
            "activeWorkerPid": before_pid,
            "status": before,
            "note": "Read-only; no worker or tunnel changed.",
        }));
    }
    let current_build = before.get("currentBuild").cloned().unwrap_or(Value::Null);
    let digest = current_build
        .get("digest")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    if current_build.get("fresh") != Some(&Value::Bool(true)) || !core_hex64(&digest) {
        return Err(
            "CORE_BUILD_UNVERIFIED: supervised Core must run source mode or freshly compiled dist"
                .to_string(),
        );
    }
    let expected = expected_digest.unwrap_or(&digest).to_string();
    if expected != digest {
        return Err("CORE_BUILD_CHANGED_SINCE_PLAN".to_string());
    }
    let id = operation_id.map(|s| s.to_string()).unwrap_or_else(sa_uuid);
    core_validate_operation_id(&id)?;
    let result = core_supervisor_request(action, port, 30000, Some(&id), Some(&expected))?;
    core_verify_status(&result, port, Some(supervisor_pid))?;
    let after = core_supervisor_request("status", port, 2500, None, None)?;
    core_verify_status(&after, port, Some(supervisor_pid))?;
    let after_pid = after.pointer("/active/pid").and_then(|v| v.as_i64()).unwrap_or(0);
    let result_pid = result.pointer("/active/pid").and_then(|v| v.as_i64()).unwrap_or(0);
    if after_pid != result_pid {
        return Err("CORE_CONTROL_GENERATION_UNSTABLE".to_string());
    }
    if result.pointer("/operation/replayed") == Some(&Value::Bool(true)) {
        return Ok(serde_json::json!({
            "action": action,
            "port": port,
            "changed": false,
            "replayed": true,
            "operationId": id,
            "expectedBuildDigest": expected,
            "verified": true,
            "supervisorPid": after.get("supervisorPid").cloned().unwrap_or(Value::Null),
            "previousWorkerPid": after_pid,
            "activeWorkerPid": after_pid,
            "status": after,
            "note": "Previously completed operation confirmed; no second restart or rollback was performed.",
        }));
    }
    if action == "restart" {
        let retained_has_before = after
            .get("retained")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .any(|w| w.get("pid").and_then(|v| v.as_i64()) == Some(before_pid))
            })
            .unwrap_or(false);
        if after_pid == before_pid || !retained_has_before {
            return Err("CORE_CONTROL_RESTART_NOT_VERIFIED".to_string());
        }
        if after.pointer("/active/buildDigest").and_then(|v| v.as_str()) != Some(expected.as_str()) {
            return Err("CORE_BUILD_ATTESTATION_MISMATCH".to_string());
        }
    }
    if action == "rollback" && after_pid == before_pid {
        return Err("CORE_CONTROL_ROLLBACK_NOT_VERIFIED".to_string());
    }
    let before_digest = before
        .pointer("/active/buildDigest")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let after_digest = after
        .pointer("/active/buildDigest")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let retained_len_before = before
        .get("retained")
        .and_then(|v| v.as_array())
        .map(|a| a.len())
        .unwrap_or(0);
    let retained_len_after = after
        .get("retained")
        .and_then(|v| v.as_array())
        .map(|a| a.len())
        .unwrap_or(0);
    Ok(serde_json::json!({
        "action": action,
        "port": port,
        "changed": action == "restart" || action == "rollback" || retained_len_before != retained_len_after,
        "replayed": false,
        "operationId": id,
        "expectedBuildDigest": expected,
        "codeChanged": if action == "restart" { before_digest != after_digest } else { false },
        "verified": true,
        "supervisorPid": after.get("supervisorPid").cloned().unwrap_or(Value::Null),
        "previousWorkerPid": before_pid,
        "activeWorkerPid": after_pid,
        "status": after,
        "note": "Supervisor operation and source/dist fingerprint verified. Tunnels untouched; existing sessions retain their owner.",
    }))
}

pub(crate) fn core_prepare_lifecycle(
    action: &str,
    port: i64,
) -> Result<Value, String> {
    let before = core_supervisor_request("status", port, 2500, None, None)?;
    core_verify_status(&before, port, None)?;
    let current_build = before.get("currentBuild").cloned().unwrap_or(Value::Null);
    let digest = current_build
        .get("digest")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    if current_build.get("fresh") != Some(&Value::Bool(true)) || !core_hex64(&digest) {
        return Err("CORE_BUILD_UNVERIFIED: rebuild compiled Core or use source mode".to_string());
    }
    let active_digest = before
        .pointer("/active/buildDigest")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let retained_pids: Vec<Value> = before
        .get("retained")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|w| w.get("pid").cloned())
                .collect()
        })
        .unwrap_or_default();
    let supervisor_pid = before.get("supervisorPid").and_then(|v| v.as_i64()).unwrap_or(0);
    let active_pid = before.pointer("/active/pid").and_then(|v| v.as_i64()).unwrap_or(0);
    Ok(serde_json::json!({
        "action": action,
        "port": port,
        "operationId": sa_uuid(),
        "expectedBuildDigest": digest,
        "buildMode": current_build.get("mode").cloned().unwrap_or(Value::Null),
        "codeChangedSinceActiveWorker": active_digest != digest,
        "supervisorPid": supervisor_pid,
        "activeWorkerPid": active_pid,
        "expectedSupervisorPid": supervisor_pid,
        "expectedWorkerPid": active_pid,
        "retainedWorkerPids": retained_pids,
        "note": "Read-only plan, not human authorization. Mutation still requires write scope and confirm:true.",
    }))
}

pub(crate) fn execute_manage_core(args: &Value) -> (String, bool) {
    let work = (|| -> Result<Value, String> {
        let action_raw = rm_arg_string(args, "action");
        if action_raw == "plan" {
            let target = rm_arg_string(args, "targetAction");
            if target != "restart" && target != "rollback" && target != "drain" {
                return Err("CORE_CONTROL_PLAN_TARGET_REQUIRED".to_string());
            }
            let port = core_port_of(args.get("port"))?;
            return core_prepare_lifecycle(&target, port);
        }
        let action = match action_raw.as_str() {
            "status" | "restart" | "rollback" | "drain" => action_raw.clone(),
            _ => return Err("CORE_CONTROL_INVALID_ACTION".to_string()),
        };
        let operation_id = args
            .get("operationId")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string());
        let expected_digest = args
            .get("expectedBuildDigest")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string());
        if action != "status" && (operation_id.is_none() || expected_digest.is_none()) {
            return Err(
                "CORE_OPERATION_PLAN_REQUIRED: call manage_core action=plan first".to_string(),
            );
        }
        let port = core_port_of(args.get("port"))?;
        let confirm = args.get("confirm") == Some(&Value::Bool(true));
        core_control_lifecycle(
            &action,
            port,
            confirm,
            operation_id.as_deref(),
            expected_digest.as_deref(),
        )
    })();
    match work {
        Ok(v) => (
            serde_json::to_string_pretty(&v).unwrap_or_else(|_| "{}".to_string()),
            false,
        ),
        Err(e) => (format!("Error: {}", e), false),
    }
}

#[cfg(test)]
mod tray_json_order_tests {
    use super::*;

    #[test]
    fn status_and_error_json_follow_ts_key_order() {
        let dir = std::env::temp_dir().join(format!("sa-tray-order-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("bin/tray-releases")).unwrap();
        std::fs::write(dir.join("bin/tray-releases/a.exe"), b"fake").unwrap();
        std::fs::write(
            dir.join("tray-release-state.json"),
            serde_json::json!({"activeDigest": "abc"}).to_string(),
        )
        .unwrap();
        std::fs::write(
            dir.join("tray-lifecycle-owner.json"),
            serde_json::json!({
                "pid": std::process::id(),
                "executablePath": "C:/fake/superagent-tray.exe",
            })
            .to_string(),
        )
        .unwrap();
        let dir_s = dir.to_string_lossy().replace('\\', "/");
        let status = tray_pretty(&tray_runtime_status(&dir_s));
        let keys = [
            "\"action\": \"status\"",
            "\"platform\"",
            "\"supported\"",
            "\"executable\"",
            "\"installedReleases\"",
            "\"activeDigest\"",
            "\"owner\"",
            "\"autostart\"",
        ];
        let mut last = 0usize;
        for key in keys {
            let pos = status
                .find(key)
                .unwrap_or_else(|| panic!("missing status key {key}: {status}"));
            assert!(pos >= last, "status key {key} out of TS insertion order");
            last = pos;
        }
        let owner_start = status.find("\"owner\"").unwrap();
        let owner_section = &status[owner_start..];
        let owner_keys = ["\"pid\"", "\"alive\"", "\"executablePath\""];
        let mut last = 0usize;
        for key in owner_keys {
            let pos = owner_section
                .find(key)
                .unwrap_or_else(|| panic!("missing owner key {key}: {status}"));
            assert!(pos >= last, "owner key {key} out of TS insertion order");
            last = pos;
        }
        let autostart_start = status.find("\"autostart\"").unwrap();
        let autostart_section = &status[autostart_start..];
        assert!(
            autostart_section.find("\"allowed\"").unwrap()
                < autostart_section.find("\"blockedBy\"").unwrap(),
            "autostart keys must follow TS order: {autostart_section}"
        );

        let (error_out, is_error) =
            execute_control_superagent_tray(&serde_json::json!({"action": "bogus"}));
        assert!(!is_error, "{error_out}");
        assert!(
            error_out.find("\"error\"").unwrap() < error_out.find("\"action\"").unwrap(),
            "error response must put error before action: {error_out}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn tray_project_root_resolves_repo_root_not_crate_dir() {
        let root = tray_project_root();
        assert!(
            Path::new(&root).join("apps/superagent-tray").exists(),
            "tray project root must be the repo root, got {root}"
        );
        assert!(
            Path::new(&root).join("package.json").exists(),
            "tray project root must contain package.json, got {root}"
        );
        assert!(
            !root.ends_with("/apps/superagent-core"),
            "tray project root must not be the Core crate directory: {root}"
        );
    }
}
