//! Core startup preserves owner evidence and requires both private and public readiness.
use crate::{runtime_control, runtime_detection};
use reqwest::{Client, StatusCode};
use serde_json::Value;
use std::{net::{SocketAddr, TcpListener}, path::Path, time::Duration};

pub async fn launched_owner(owner_pid: u32, bootstrap_pid: u32) -> Result<bool, String> {
    tokio::task::spawn_blocking(move || {
        let mut system = sysinfo::System::new();
        system.refresh_processes();
        let mut current = Some(sysinfo::Pid::from_u32(owner_pid));
        for _ in 0..12 {
            let Some(pid) = current else { return false };
            if pid.as_u32() == bootstrap_pid { return true; }
            current = system.process(pid).and_then(sysinfo::Process::parent);
        }
        false
    }).await.map_err(|_| "Core bootstrap ownership inspection failed".into())
}

#[cfg(windows)]
pub(crate) fn listener_matches_output(output: &str, port: u16, pid: u32) -> bool {
    let address = format!("127.0.0.1:{}", port);
    output.lines().any(|line| {
        let fields: Vec<_> = line.split_whitespace().collect();
        fields.len() == 5 && fields[0] == "TCP" && fields[1] == address &&
            fields[3] == "LISTENING" && fields[4].parse::<u32>() == Ok(pid)
    })
}

#[cfg(windows)]
async fn verify_listener(port: u16, pid: u32) -> Result<(), String> {
    tokio::task::spawn_blocking(move || {
        use std::os::windows::process::CommandExt;
        let root = std::env::var_os("SystemRoot").ok_or("Windows system directory unavailable")?;
        let output = std::process::Command::new(std::path::PathBuf::from(root).join("System32/netstat.exe"))
            .args(["-ano", "-p", "TCP"]).creation_flags(0x08000000)
            .output().map_err(|_| "Core listener ownership probe unavailable")?;
        if !output.status.success() || !listener_matches_output(&String::from_utf8_lossy(&output.stdout), port, pid) {
            return Err("Core kernel listener owner does not match its registration");
        }
        Ok(())
    }).await.map_err(|_| "Core listener ownership task failed")?
        .map_err(str::to_owned)
}

pub async fn verified_owner(dir: &Path, port: u16) -> Result<u32, String> {
    let info = runtime_detection::server_info_for_port(dir, port)?;
    let pid = info.pid.filter(|pid| *pid > 0).ok_or("Core owner PID is missing")?;
    let born = info.started_at.filter(|born| *born > 0).ok_or("Core process identity is missing")?;
    #[cfg(windows)]
    verify_listener(port, pid).await?;
    let supervisor_path = dir.join(format!("core-supervisor-{}.json", port));
    let has_supervisor = match std::fs::symlink_metadata(&supervisor_path) {
        Ok(_) => true,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => false,
        Err(_) => return Err("Core supervisor registration metadata cannot be verified".into()),
    };
    let active_pid = if has_supervisor {
        let owner = runtime_control::verified_core_status(dir, port, pid, born).await?;
        owner["active"]["pid"].as_u64()
    } else {
        // Direct native Core mode (no legacy TS supervisor file): still require
        // matching OS process birth identity, kernel listener ownership above,
        // and authenticated /api/status confirming both PID and port below.
        if !runtime_control::owned_pid(pid, born) {
            return Err("Core registration no longer matches its running process".into());
        }
        None
    };
    let client = Client::builder()
        .timeout(Duration::from_millis(1500))
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .build().map_err(|_| "Core readiness client unavailable")?;
    let mut response = client.get(format!("http://127.0.0.1:{}/api/status", port))
        .bearer_auth(&info.auth_token).send().await
        .map_err(|_| "Core public readiness did not respond")?;
    if response.status() == StatusCode::SERVICE_UNAVAILABLE {
        let mut err_bytes = Vec::new();
        while let Ok(Some(chunk)) = response.chunk().await {
            if err_bytes.len() + chunk.len() > 4 * 1024 {
                break;
            }
            err_bytes.extend_from_slice(&chunk);
        }
        let code = serde_json::from_slice::<Value>(&err_bytes)
            .ok()
            .and_then(|v| v["code"].as_str().map(str::to_owned))
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "SERVICE_UNAVAILABLE".into());
        return Err(format!(
            "SESSION_WORKER_UNAVAILABLE: Core supervisor on port {} responded HTTP 503 ({}). Stop the stale supervisor or explicitly resume the session; no process was stopped and no recovery files were removed.",
            port, code
        ));
    }
    if response.status() != StatusCode::OK {
        return Err("Core public readiness did not authenticate".into());
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| "Core readiness interrupted")? {
        if bytes.len() + chunk.len() > 16 * 1024 {
            return Err("Core readiness response exceeds safe limit".into());
        }
        bytes.extend_from_slice(&chunk);
    }
    let value: Value = serde_json::from_slice(&bytes).map_err(|_| "Invalid Core readiness JSON")?;
    if value["status"] != "online" || value["version"].as_str().is_none_or(str::is_empty) {
        return Err("Core public readiness identity does not match its supervisor".into());
    }
    if has_supervisor {
        if let Some(observed) = value["pid"].as_u64() {
            let matches_direct = observed == u64::from(pid) || Some(observed) == active_pid;
            let matches_child = if !matches_direct {
                match (u32::try_from(observed).ok(), active_pid.and_then(|p| u32::try_from(p).ok())) {
                    (Some(obs), Some(act)) => launched_owner(obs, act).await.unwrap_or(false),
                    _ => false,
                }
            } else {
                true
            };
            if !matches_child {
                return Err("Core public readiness identity does not match its supervisor".into());
            }
        }
    } else {
        let pid_ok = value["pid"].as_u64() == Some(u64::from(pid));
        let port_ok = value["port"].as_u64().is_none_or(|p| p == u64::from(port));
        if !pid_ok || !port_ok {
            return Err("Core public readiness identity does not match its registered owner".into());
        }
    }
    Ok(pid)
}

/// An occupied port is evidence to refuse a launch, never permission to adopt it.
pub async fn preflight(dir: &Path, port: u16) -> Result<bool, String> {
    if port == 0 { return Err("Invalid Core port".into()); }
    match verified_owner(dir, port).await {
        Ok(_) => return Ok(true),
        Err(err) if err.starts_with("SESSION_WORKER_UNAVAILABLE:") => return Err(err),
        Err(_) => {}
    }
    let address = SocketAddr::from(([127, 0, 0, 1], port));
    match TcpListener::bind(address) {
        Ok(reservation) => { drop(reservation); Ok(false) }
        Err(error) if error.kind() == std::io::ErrorKind::AddrInUse => Err(format!(
            "Core port {} is occupied but its owner registration/readiness could not be verified. Restore the matching registration or review the original owner; no process was stopped and no recovery files were removed.", port)),
        Err(_) => Err("Core listener state is uncertain; startup refused and recovery evidence preserved".into()),
    }
}
