// Service lifecycle family: svc_* inspection/validation/watchdog helpers
// plus the manage_services executor (TS slice 64 port).
use std::io::{Read as _, Write as _};
use std::path::{Path, PathBuf};

use serde_json::Value;

use crate::host::{
    cdp_coord_sha_hex, core_control_lifecycle, core_http_read_response,
    core_prepare_lifecycle, core_supervisor_request, core_validate_operation_id,
    current_config, sa_uuid,
};
use crate::process_tools::inspect_port_impl;

pub(crate) fn svc_now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn svc_hex64(s: &str) -> bool {
    s.len() == 64
        && s.bytes()
            .all(|b| b.is_ascii_hexdigit() && !(b >= b'A' && b <= b'F'))
}

pub(crate) fn svc_int_of(v: &Value) -> Option<i64> {
    match v {
        Value::Number(n) => n
            .as_i64()
            .filter(|_| n.as_f64().map(|f| f.fract() == 0.0).unwrap_or(false)),
        _ => None,
    }
}

fn svc_port_valid(v: Option<&Value>) -> Result<Option<i64>, String> {
    match v {
        None | Some(Value::Null) => Ok(None),
        Some(other) => match svc_int_of(other) {
            Some(i) if (1024..=65535).contains(&i) => Ok(Some(i)),
            _ => Err("SERVICE_INVALID_PORT".to_string()),
        },
    }
}

fn svc_names() -> Vec<&'static str> {
    vec![
        "core",
        "mcp",
        "transport",
        "channel_host",
        "muse",
        "telegram",
        "vision",
        "guardian",
        "daemon",
        "tray",
        "rest_tunnel",
        "muse_tunnel",
        "process_supervisor",
    ]
}

fn svc_default_port(name: &str) -> Option<i64> {
    match name {
        "core" => Some(7888),
        "mcp" => Some(8857),
        "transport" => Some(7891),
        "channel_host" | "muse" | "telegram" => Some(7892),
        "vision" => Some(8095),
        "guardian" | "daemon" | "rest_tunnel" => Some(7888),
        "muse_tunnel" => Some(9225),
        _ => None,
    }
}

fn svc_dependencies(name: &str) -> Vec<&'static str> {
    match name {
        "transport" | "guardian" | "daemon" | "rest_tunnel" => vec!["core"],
        "muse" | "telegram" => vec!["channel_host"],
        "muse_tunnel" => vec!["muse"],
        _ => vec![],
    }
}

fn svc_allowed_actions(name: &str) -> Vec<&'static str> {
    match name {
        "core" => vec!["status", "start", "restart", "rollback", "drain", "recycle"],
        "mcp" => vec!["status", "reload", "restart"],
        "transport" | "channel_host" | "muse" | "telegram" | "vision" | "guardian" | "daemon" => {
            vec!["status", "start", "stop", "restart"]
        }
        "tray" => vec!["status", "start", "stop", "restart", "upgrade", "rollback", "recycle"],
        "rest_tunnel" | "muse_tunnel" => vec!["status", "stop", "start"],
        "process_supervisor" => vec!["status", "doctor"],
        _ => vec!["status"],
    }
}

fn svc_snap(
    service: &str,
    port: Option<i64>,
    state: &str,
    owner_pid: Option<i64>,
    verified: bool,
    actions: &[&str],
    reason: &str,
    details: Option<Value>,
) -> Value {
    let mut out = serde_json::json!({
        "service": service,
        "state": state,
        "ownerPid": owner_pid,
        "ownershipVerified": verified,
        "actions": actions,
        "reason": reason,
    });
    if let Some(p) = port {
        out["port"] = Value::from(p);
    }
    if let Some(d) = details {
        out["details"] = d;
    }
    out
}

fn svc_owner(
    cache: &mut std::collections::HashMap<i64, Option<i64>>,
    port: i64,
) -> Option<i64> {
    if let Some(v) = cache.get(&port) {
        return *v;
    }
    let owner = if (1..=65535).contains(&port) {
        inspect_port_impl(port as u16)
            .first()
            .map(|info| info.pid as i64)
    } else {
        None
    };
    cache.insert(port, owner);
    owner
}

pub(crate) fn svc_http_get(port: i64, path: &str) -> Option<(i64, Option<Value>)> {
    use std::io::Write as _;
    if !(1..=65535).contains(&port) {
        return None;
    }
    let addr: std::net::SocketAddr = match format!("127.0.0.1:{}", port).parse() {
        Ok(a) => a,
        Err(_) => return None,
    };
    let mut stream = std::net::TcpStream::connect_timeout(
        &addr,
        std::time::Duration::from_millis(1400),
    )
    .ok()?;
    let _ = stream.set_read_timeout(Some(std::time::Duration::from_millis(1400)));
    let _ = stream.set_write_timeout(Some(std::time::Duration::from_millis(1400)));
    let request = format!(
        "GET {} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nConnection: close\r\n\r\n",
        path, port
    );
    if stream.write_all(request.as_bytes()).is_err() {
        return None;
    }
    let (status, body) = core_http_read_response(&mut stream, 1400).ok()?;
    let parsed = serde_json::from_str::<Value>(&body).ok();
    Some((status, parsed))
}

fn svc_home_superagent_r() -> PathBuf {
    let home = std::env::var("USERPROFILE")
        .ok()
        .filter(|s| !s.is_empty())
        .or_else(|| std::env::var("HOME").ok())
        .unwrap_or_default();
    Path::new(&home).join(".superagent-r")
}

fn svc_read_json_file(path: &Path) -> Option<Value> {
    let text = std::fs::read_to_string(path).ok()?;
    serde_json::from_str::<Value>(&text).ok()
}

fn svc_observed_mcp_port(
    cache: &mut std::collections::HashMap<i64, Option<i64>>,
) -> i64 {
    let dir = svc_home_superagent_r();
    let mut best: Option<(i64, i64, i64)> = None; // (startedAt, port, pref)
    if let Ok(entries) = std::fs::read_dir(&dir) {
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            let Some(rest) = name.strip_prefix("mcp-").and_then(|s| s.strip_suffix(".json")) else {
                continue;
            };
            let Ok(port) = rest.parse::<i64>() else {
                continue;
            };
            let Some(state) = svc_read_json_file(&entry.path()) else {
                continue;
            };
            let pid = state.get("pid").and_then(|v| v.as_i64()).unwrap_or(0);
            if pid <= 0 || svc_owner(cache, port) != Some(pid) {
                continue;
            }
            let started = state.get("startedAt").and_then(|v| v.as_i64()).unwrap_or(0);
            let pref = if port == 8857 { 1 } else { 0 };
            let cand = (started, port, pref);
            let better = match best {
                None => true,
                Some(b) => cand.0 > b.0 || (cand.0 == b.0 && cand.2 > b.2),
            };
            if better {
                best = Some(cand);
            }
        }
    }
    best.map(|b| b.1).unwrap_or(8857)
}

fn svc_inspect_one(
    name: &str,
    port: Option<i64>,
    cache: &mut std::collections::HashMap<i64, Option<i64>>,
) -> Value {
    let owner = port.and_then(|p| svc_owner(cache, p));
    match name {
        "core" => {
            let port = port.unwrap_or(7888);
            match core_supervisor_request("status", port, 2500, None, None) {
                Ok(s) => {
                    let supervisor_pid = s.get("supervisorPid").and_then(|v| v.as_i64()).unwrap_or(0);
                    let role = s.pointer("/ownerContract/role").and_then(|v| v.as_str());
                    let lifecycle = s
                        .pointer("/ownerContract/mcpLifecycle")
                        .and_then(|v| v.as_str());
                    let kernel_match = owner.map(|o| o == supervisor_pid).unwrap_or(false);
                    let verified = s.get("publicPort").and_then(|v| v.as_i64()) == Some(port)
                        && role == Some("core-supervisor")
                        && lifecycle == Some("not-owned")
                        && kernel_match;
                    let build_fresh = s
                        .pointer("/currentBuild/fresh")
                        .and_then(|v| v.as_bool());
                    let active_pid = s.pointer("/active/pid").and_then(|v| v.as_i64());
                    let digest_ok = |v: Option<&Value>| -> Option<String> {
                        let s = v.and_then(|x| x.as_str()).unwrap_or("");
                        if svc_hex64(s) {
                            Some(s.to_string())
                        } else {
                            None
                        }
                    };
                    let details = serde_json::json!({
                        "workerPid": active_pid,
                        "retainedWorkers": s.get("retained").and_then(|v| v.as_array()).map(|a| a.len()).unwrap_or(0),
                        "activeWorkerPid": if verified { active_pid.map(Value::from).unwrap_or(Value::Null) } else { Value::Null },
                        "activeWorkerSince": if verified { s.pointer("/active/since").cloned().unwrap_or(Value::Null) } else { Value::Null },
                        "activeWorkerBuildMode": if verified { s.pointer("/active/buildMode").cloned().unwrap_or(Value::Null) } else { Value::Null },
                        "supervisorLifecycleVersion": if verified { s.pointer("/ownerContract/safeLifecycleVersion").cloned().unwrap_or(Value::Null) } else { Value::Null },
                        "sessionCount": s.get("affinitySessions").cloned().unwrap_or(Value::Null),
                        "buildFresh": build_fresh,
                        "runtimeVersion": Value::Null,
                        "sourceVersion": Value::Null,
                        "versionDrift": false,
                        "sourceBuildDigest": if verified { digest_ok(s.pointer("/currentBuild/digest")).map(Value::from).unwrap_or(Value::Null) } else { Value::Null },
                        "activeBuildDigest": if verified { digest_ok(s.pointer("/active/buildDigest")).map(Value::from).unwrap_or(Value::Null) } else { Value::Null },
                        "ownerManagedRecovery": if verified { Value::String("verified_rollback_monitor".to_string()) } else { Value::Null },
                        "runtimeWarning": if build_fresh == Some(false) { Value::String("SOURCE_DIST_DRIFT".to_string()) } else { Value::Null },
                        "kernelListenerPid": owner,
                        "ownershipEvidence": if supervisor_pid > 0 && owner == Some(supervisor_pid) { Value::String("kernel_listener_pid".to_string()) } else if verified { Value::String("authenticated_server_info_fallback".to_string()) } else { Value::Null },
                    });
                    let (state, reason, actions): (&str, String, Vec<&str>) = if verified {
                        if build_fresh == Some(false) {
                            (
                                "degraded",
                                "Authenticated Core supervisor is serving a stale compiled generation; rebuild/restart recommended".to_string(),
                                vec!["status", "plan", "restart", "rollback", "drain"],
                            )
                        } else {
                            (
                                "active",
                                "Authenticated Core supervisor + kernel listener".to_string(),
                                vec!["status", "plan", "restart", "rollback", "drain"],
                            )
                        }
                    } else {
                        (
                            "unverified",
                            "Core supervisor identity/kernel listener mismatch".to_string(),
                            vec!["status"],
                        )
                    };
                    svc_snap(
                        name,
                        Some(port),
                        state,
                        Some(supervisor_pid),
                        verified,
                        &actions,
                        &reason,
                        Some(details),
                    )
                }
                Err(_) => {
                    let response = svc_http_get(port, "/api/status");
                    if let Some((_status, body)) = response {
                        let runtime_version = body
                            .as_ref()
                            .and_then(|b| b.get("version"))
                            .and_then(|v| v.as_str())
                            .map(|s| s.chars().take(64).collect::<String>());
                        let details = serde_json::json!({
                            "runtimeVersion": runtime_version,
                            "sourceVersion": Value::Null,
                            "versionDrift": false,
                            "runtimeWarning": "OWNER_UNVERIFIED",
                        });
                        svc_snap(
                            name,
                            Some(port),
                            "unverified",
                            owner,
                            false,
                            &["status", "plan", "recycle"],
                            "Core HTTP responds but supervisor ownership is not currently attested; recycle requires independent preflight",
                            Some(details),
                        )
                    } else if owner.is_some() {
                        svc_snap(
                            name,
                            Some(port),
                            "unverified",
                            owner,
                            false,
                            &["status", "plan", "start"],
                            "Core listener exists but supervisor attestation is unavailable; mutation blocked",
                            None,
                        )
                    } else {
                        svc_snap(
                            name,
                            Some(port),
                            "inactive",
                            None,
                            false,
                            &["status", "plan", "start"],
                            "No Core supervisor, listener, or responsive API",
                            None,
                        )
                    }
                }
            }
        }
        "mcp" => {
            let port = port.unwrap_or(8857);
            let file = svc_home_superagent_r().join(format!("mcp-{}.json", port));
            let registered = svc_read_json_file(&file);
            match registered {
                None => {
                    let sessions = crate::host::mcp_session_count();
                    if sessions > 0 {
                        let details = serde_json::json!({
                            "authMode": Value::Null,
                            "tunnelProvider": Value::Null,
                            "publicUrl": Value::Null,
                            "registeredPid": Value::Null,
                            "listenerPid": owner,
                            "reloadable": false,
                            "backendPid": Value::Null,
                            "backendGenerations": Value::Null,
                            "backendHealthy": Value::Null,
                            "backendReleaseDigest": Value::Null,
                            "backendGenerationDetails": [],
                            "activeSessions": sessions,
                            "inFlightRequests": Value::Null,
                            "sessionTelemetry": Value::Null,
                            "memoryTelemetry": Value::Null,
                            "runtimeWarning": Value::Null,
                            "ownerManagedRecovery": Value::Null,
                        });
                        return svc_snap(
                            name,
                            Some(port),
                            "embedded",
                            None,
                            false,
                            &["status"],
                            "Slice in-process MCP client sessions; no registered MCP owner record",
                            Some(details),
                        );
                    }
                    svc_snap(
                        name,
                        Some(port),
                        if owner.is_some() { "unverified" } else { "inactive" },
                        owner,
                        false,
                        &["status"],
                        if owner.is_some() {
                            "Listener exists without MCP owner record"
                        } else {
                            "No registered MCP owner"
                        },
                        None,
                    )
                }
                Some(reg) => {
                    let pid = reg.get("pid").and_then(|v| v.as_i64()).unwrap_or(0);
                    let matched = owner == Some(pid) && pid > 0;
                    let reloadable_reg = reg.get("reloadable") == Some(&Value::Bool(true));
                    let details = serde_json::json!({
                        "authMode": reg.get("authMode").cloned().unwrap_or(Value::Null),
                        "tunnelProvider": reg.get("tunnelProvider").cloned().unwrap_or(Value::Null),
                        "publicUrl": reg.get("publicUrl").cloned().unwrap_or(Value::Null),
                        "registeredPid": pid,
                        "listenerPid": owner,
                        "reloadable": false,
                        "backendPid": reg.get("backendPid").cloned().unwrap_or(Value::Null),
                        "backendGenerations": Value::Null,
                        "backendHealthy": Value::Null,
                        "backendReleaseDigest": Value::Null,
                        "backendGenerationDetails": [],
                        "activeSessions": Value::Null,
                        "inFlightRequests": Value::Null,
                        "sessionTelemetry": Value::Null,
                        "memoryTelemetry": Value::Null,
                        "runtimeWarning": Value::Null,
                        "ownerManagedRecovery": Value::Null,
                    });
                    svc_snap(
                        name,
                        Some(port),
                        if !matched { "unverified" } else { "degraded" },
                        Some(pid),
                        false,
                        &["status"],
                        if reloadable_reg {
                            "Reloadable identity unverified; mutation blocked"
                        } else {
                            "Legacy MCP owner: cannot guarantee same public URL on restart"
                        },
                        Some(details),
                    )
                }
            }
        }
        "transport" => {
            let port = port.unwrap_or(7891);
            let response = svc_http_get(port, "/_transport/health");
            let data = response.as_ref().and_then(|(_, b)| b.clone());
            let valid = data
                .as_ref()
                .map(|d| {
                    d.get("service").and_then(|v| v.as_str()) == Some("superagent-transport-host")
                        && d.get("publicPort").and_then(|v| v.as_i64()) == Some(port)
                })
                .unwrap_or(false);
            if !valid {
                return svc_snap(
                    name,
                    Some(port),
                    if owner.is_some() { "unverified" } else { "inactive" },
                    owner,
                    false,
                    &["status"],
                    if owner.is_some() {
                        "Unrecognized listener"
                    } else {
                        "No T-Line Transport Host"
                    },
                    None,
                );
            }
            let data = data.unwrap_or(Value::Null);
            let data_pid = data.get("pid").and_then(|v| v.as_i64());
            let reg_path = Path::new(&current_config().config_dir)
                .join(format!("transport-host-{}.json", port));
            let reg = svc_read_json_file(&reg_path);
            let verified = data_pid.is_some()
                && owner == data_pid
                && reg
                    .as_ref()
                    .map(|r| {
                        r.get("pid").and_then(|v| v.as_i64()) == data_pid
                            && r.get("instanceId").and_then(|v| v.as_str())
                                == data.get("instanceId").and_then(|v| v.as_str())
                    })
                    .unwrap_or(false);
            let backend_ready = data.get("backendReady") == Some(&Value::Bool(true));
            let details = serde_json::json!({
                "corePort": data.get("corePort").cloned().unwrap_or(Value::Null),
                "backendReady": data.get("backendReady").cloned().unwrap_or(Value::Null),
                "activeRequests": data.get("activeHttpRequests").cloned().unwrap_or(Value::Null),
                "upgradedSockets": data.get("upgradedSockets").cloned().unwrap_or(Value::Null),
            });
            svc_snap(
                name,
                Some(port),
                if !verified {
                    "unverified"
                } else if backend_ready {
                    "active"
                } else {
                    "degraded"
                },
                data_pid,
                verified,
                if verified {
                    &["status", "plan", "stop", "restart"]
                } else {
                    &["status"]
                },
                if verified {
                    "Identified T-Line front door"
                } else {
                    "Transport PID mismatch"
                },
                Some(details),
            )
        }
        "channel_host" | "muse" | "telegram" => svc_snap(
            name,
            if name == "channel_host" { port } else { None },
            "inactive",
            None,
            false,
            &["status"],
            &format!("No verified independent channel host for {}", name),
            None,
        ),
        "vision" => {
            let port = port.unwrap_or(8095);
            match svc_http_get(port, "/health") {
                None => svc_snap(
                    name,
                    Some(port),
                    "inactive",
                    owner,
                    false,
                    &["status"],
                    "Vision helper not responding",
                    None,
                ),
                Some((status, body)) => {
                    let model_loaded = body
                        .as_ref()
                        .and_then(|b| b.get("model_loaded"))
                        .map(|v| v == &Value::Bool(true))
                        .unwrap_or(false);
                    let details = serde_json::json!({
                        "httpStatus": status,
                        "modelLoaded": model_loaded,
                        "activeRequests": Value::Null,
                    });
                    svc_snap(
                        name,
                        Some(port),
                        "unverified",
                        owner,
                        false,
                        &["status"],
                        "Core-spawned or unverified Vision server; do not adopt or kill",
                        Some(details),
                    )
                }
            }
        }
        "guardian" => {
            let port = port.unwrap_or(7888);
            let lease_path = Path::new(&current_config().config_dir)
                .join(format!("core-guardian-{}.json", port));
            let lease = svc_read_json_file(&lease_path);
            let lease_pid = lease
                .as_ref()
                .and_then(|l| l.get("pid").and_then(|v| v.as_i64()))
                .filter(|p| *p > 0);
            if let (Some(lease), Some(pid)) = (&lease, lease_pid) {
                let details = serde_json::json!({
                    "clientMode": lease.get("clientMode").cloned().unwrap_or(Value::Null),
                    "coreSupervisorPid": lease.get("supervisorPid").cloned().unwrap_or(Value::Null),
                    "diagnosticCode": "GUARDIAN_LEGACY_LEASE_UNVERIFIED",
                    "legacyLeasePresent": true,
                    "managedOwnerRecordPresent": false,
                    "manualReviewRequired": true,
                    "managed": false,
                    "coreUnaffected": true,
                });
                return svc_snap(
                    name,
                    Some(port),
                    "unverified",
                    Some(pid),
                    false,
                    &["status"],
                    "Legacy Guardian lease without verified managed owner; inspect owner identity before any lifecycle action",
                    Some(details),
                );
            }
            let details = serde_json::json!({
                "clientMode": Value::Null,
                "coreSupervisorPid": Value::Null,
                "diagnosticCode": "GUARDIAN_NOT_CONFIGURED",
                "legacyLeasePresent": false,
                "managedOwnerRecordPresent": false,
                "manualReviewRequired": false,
                "managed": false,
                "coreUnaffected": true,
            });
            svc_snap(
                name,
                Some(port),
                "inactive",
                None,
                false,
                &["status"],
                "No authenticated Guardian owner",
                Some(details),
            )
        }
        "rest_tunnel" | "muse_tunnel" => svc_snap(
            name,
            port,
            "inactive",
            None,
            false,
            &["status"],
            "No registered Cloudflare tunnel of this kind",
            None,
        ),
        "daemon" => {
            let port = port.unwrap_or(7888);
            let (reason, supervisor_pid) =
                match core_supervisor_request("status", port, 2500, None, None) {
                    Ok(s) => (
                        "DAEMON_UNVERIFIED".to_string(),
                        s.get("supervisorPid").and_then(|v| v.as_i64()),
                    ),
                    Err(e) => (e, None),
                };
            let details = serde_json::json!({
                "embeddedInCore": true,
                "running": Value::Null,
                "activeJobs": Value::Null,
                "totalJobs": Value::Null,
                "coreSupervisorPid": supervisor_pid,
            });
            svc_snap(
                name,
                Some(port),
                "unverified",
                None,
                false,
                &["status"],
                &reason,
                Some(details),
            )
        }
        "tray" => {
            let owner_path =
                Path::new(&current_config().config_dir).join("tray-lifecycle-owner.json");
            let rec = svc_read_json_file(&owner_path);
            let rec_pid = rec
                .as_ref()
                .and_then(|r| {
                    r.get("pid")
                        .and_then(|v| v.as_i64())
                        .or_else(|| r.get("ownerPid").and_then(|v| v.as_i64()))
                })
                .filter(|p| *p > 0);
            let control_port = rec
                .as_ref()
                .and_then(|r| r.get("controlPort").and_then(|v| v.as_i64()));
            let details = serde_json::json!({"desktopProcess": true, "coreUnaffected": true});
            match rec_pid {
                Some(pid) => svc_snap(
                    name,
                    control_port,
                    "unverified",
                    Some(pid),
                    false,
                    &["status", "plan", "start"],
                    "Tray owner unknown",
                    Some(details),
                ),
                None => svc_snap(
                    name,
                    None,
                    "inactive",
                    None,
                    false,
                    &["status", "plan", "start"],
                    "No managed Tray owner; legacy instances cannot be adopted",
                    Some(details),
                ),
            }
        }
        "process_supervisor" => {
            let details = serde_json::json!({
                "workspaceScoped": true,
                "registryCorrupt": false,
                "tracked": 0,
                "activeOwned": 0,
                "historical": 0,
                "terminal": 0,
                "identityMismatch": 0,
                "unverifiedPid": 0,
                "stalePid": 0,
                "lastMaintenance": Value::Null,
            });
            svc_snap(
                name,
                None,
                "embedded",
                None,
                false,
                &["status", "doctor"],
                "In-process ownership registry; managed process lifecycles are controlled through their individual service owners",
                Some(details),
            )
        }
        _ => svc_snap(
            name,
            port,
            if owner.is_some() { "unverified" } else { "unknown" },
            owner,
            false,
            &["status"],
            "Public tunnel must be managed via its dedicated owner; listener PID is not shutdown authorization",
            None,
        ),
    }
}

fn svc_inspect_services(service: &str, port: Option<i64>) -> Vec<Value> {
    let names: Vec<&str> = if service == "all" {
        svc_names()
    } else {
        vec![match service {
            "core" => "core",
            "mcp" => "mcp",
            "transport" => "transport",
            "channel_host" => "channel_host",
            "muse" => "muse",
            "telegram" => "telegram",
            "vision" => "vision",
            "guardian" => "guardian",
            "daemon" => "daemon",
            "tray" => "tray",
            "rest_tunnel" => "rest_tunnel",
            "muse_tunnel" => "muse_tunnel",
            _ => "process_supervisor",
        }]
    };
    let mut cache: std::collections::HashMap<i64, Option<i64>> =
        std::collections::HashMap::new();
    names
        .iter()
        .map(|&name| {
            let selected = if service != "all" && port.is_some() {
                port
            } else if name == "mcp" {
                Some(svc_observed_mcp_port(&mut cache))
            } else {
                svc_default_port(name)
            };
            svc_inspect_one(name, selected, &mut cache)
        })
        .collect()
}

fn svc_default_profiles() -> Vec<Value> {
    svc_names()
        .iter()
        .map(|&name| {
            serde_json::json!({
                "service": name,
                "startOnBoot": false,
                "autoRecover": false,
                "maxRestartsPerHour": 2,
                "failureThreshold": 3,
                "intervalSeconds": 30,
                "dependsOn": svc_dependencies(name),
                "allowedActions": svc_allowed_actions(name),
            })
        })
        .collect()
}

fn svc_profiles() -> Result<(String, i64, Vec<Value>), String> {
    let path = Path::new(&current_config().config_dir)
        .join("lifecycle-service-profiles.json");
    let text = match std::fs::read_to_string(&path) {
        Ok(t) => t,
        Err(_) => return Ok(("default".to_string(), 0, svc_default_profiles())),
    };
    let state: Value = serde_json::from_str(&text)
        .map_err(|_| "LIFECYCLE_PROFILE_INVALID_FILE".to_string())?;
    let revision = state
        .get("revision")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let rev_ok = revision == "default"
        || (revision.len() == 24
            && revision
                .bytes()
                .all(|b| b.is_ascii_hexdigit() && !(b >= b'A' && b <= b'F')));
    let profiles = state
        .get("profiles")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    if state.get("version").and_then(|v| v.as_i64()) != Some(1)
        || !rev_ok
        || profiles.len() != svc_names().len()
    {
        return Err("LIFECYCLE_PROFILE_INVALID_FILE".to_string());
    }
    let auto_supported = ["transport", "channel_host", "vision", "guardian", "tray"];
    for item in &profiles {
        let name = item.get("service").and_then(|v| v.as_str()).unwrap_or("");
        let bad = || "LIFECYCLE_PROFILE_UNSAFE_SETTING".to_string();
        if !svc_names().contains(&name)
            || item.get("startOnBoot").and_then(|v| v.as_bool()).is_none()
            || item.get("autoRecover").and_then(|v| v.as_bool()).is_none()
        {
            return Err(bad());
        }
        let start_on_boot = item["startOnBoot"].as_bool().unwrap_or(false);
        let auto_recover = item["autoRecover"].as_bool().unwrap_or(false);
        let mhr = item.get("maxRestartsPerHour").and_then(|v| svc_int_of(v));
        let ft = item.get("failureThreshold").and_then(|v| svc_int_of(v));
        let isec = item.get("intervalSeconds").and_then(|v| svc_int_of(v));
        let deps: Vec<String> = item
            .get("dependsOn")
            .and_then(|v| v.as_array())
            .map(|a| {
                a.iter()
                    .filter_map(|x| x.as_str().map(|s| s.to_string()))
                    .collect()
            })
            .unwrap_or_default();
        let allowed: Vec<String> = item
            .get("allowedActions")
            .and_then(|v| v.as_array())
            .map(|a| {
                a.iter()
                    .filter_map(|x| x.as_str().map(|s| s.to_string()))
                    .collect()
            })
            .unwrap_or_default();
        let deps_ok: Vec<String> = svc_dependencies(name).iter().map(|s| s.to_string()).collect();
        let allowed_ok: Vec<String> =
            svc_allowed_actions(name).iter().map(|s| s.to_string()).collect();
        if deps != deps_ok
            || allowed != allowed_ok
            || !mhr.map(|n| (0..=6).contains(&n)).unwrap_or(false)
            || !ft.map(|n| (2..=12).contains(&n)).unwrap_or(false)
            || !isec.map(|n| (10..=300).contains(&n)).unwrap_or(false)
            || (auto_recover && !auto_supported.contains(&name))
            || (start_on_boot && !auto_supported.contains(&name))
            || (start_on_boot && ["mcp", "rest_tunnel", "muse_tunnel"].contains(&name))
        {
            return Err(bad());
        }
    }
    let updated = state.get("updatedAt").and_then(|v| v.as_i64()).unwrap_or(0);
    Ok((revision, updated, profiles))
}

fn svc_dependency_order(profiles: &[Value]) -> Result<Vec<String>, String> {
    let mut states: std::collections::HashMap<String, u8> = std::collections::HashMap::new();
    let mut order: Vec<String> = Vec::new();
    fn visit(
        name: &str,
        profiles: &[Value],
        states: &mut std::collections::HashMap<String, u8>,
        order: &mut Vec<String>,
    ) -> Result<(), String> {
        match states.get(name).copied().unwrap_or(0) {
            1 => return Err("LIFECYCLE_DEPENDENCY_CYCLE".to_string()),
            2 => return Ok(()),
            _ => {}
        }
        let Some(profile) = profiles
            .iter()
            .find(|p| p.get("service").and_then(|v| v.as_str()) == Some(name))
        else {
            return Err("LIFECYCLE_MISSING_DEPENDENCY".to_string());
        };
        states.insert(name.to_string(), 1);
        let deps: Vec<String> = profile
            .get("dependsOn")
            .and_then(|v| v.as_array())
            .map(|a| {
                a.iter()
                    .filter_map(|x| x.as_str().map(|s| s.to_string()))
                    .collect()
            })
            .unwrap_or_default();
        for dep in &deps {
            visit(dep, profiles, states, order)?;
        }
        states.insert(name.to_string(), 2);
        order.push(name.to_string());
        Ok(())
    }
    for profile in profiles {
        if let Some(name) = profile.get("service").and_then(|v| v.as_str()) {
            visit(name, profiles, &mut states, &mut order)?;
        }
    }
    Ok(order)
}

fn svc_read_events(service: Option<&str>, limit: i64) -> Result<Vec<Value>, String> {
    if !(1..=200).contains(&limit) {
        return Err("LIFECYCLE_EVENT_LIMIT_INVALID".to_string());
    }
    let root = Path::new(&current_config().config_dir).to_path_buf();
    let mut entries: Vec<Value> = Vec::new();
    for suffix in [".1", ""] {
        let file = root.join(format!("lifecycle-events.jsonl{}", suffix));
        let text = match std::fs::read_to_string(&file) {
            Ok(t) => t,
            Err(_) => continue,
        };
        if text.len() > 600_000 {
            return Err("LIFECYCLE_EVENT_LOG_UNSAFE".to_string());
        }
        for line in text.lines() {
            if line.is_empty() {
                continue;
            }
            let item: Value = serde_json::from_str(line)
                .map_err(|_| "LIFECYCLE_EVENT_INVALID_METADATA".to_string())?;
            if let Some(svc) = service {
                if item.get("service").and_then(|v| v.as_str()) != Some(svc) {
                    continue;
                }
            }
            entries.push(item);
        }
    }
    let keep = (entries.len() as i64 - limit).max(0) as usize;
    let mut out: Vec<Value> = entries.into_iter().skip(keep).collect();
    out.reverse();
    Ok(out)
}

fn svc_audit_append(event: Value) {
    let root = Path::new(&current_config().config_dir).to_path_buf();
    if std::fs::create_dir_all(&root).is_err() {
        return;
    }
    let file = root.join("lifecycle-events.jsonl");
    if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(&file) {
        use std::io::Write as _;
        let _ = writeln!(f, "{}", event.to_string());
    }
}

fn svc_op_hash_prefix(id: &str) -> String {
    cdp_coord_sha_hex(id).chars().take(16).collect()
}

fn svc_summarize_owner_status(rows: &[Value]) -> Value {
    let services: Vec<Value> = rows
        .iter()
        .map(|s| {
            let name = s.get("service").and_then(|v| v.as_str()).unwrap_or("");
            let state_str = s.get("state").and_then(|v| v.as_str()).unwrap_or("");
            let verified = s.get("ownershipVerified") == Some(&Value::Bool(true));
            let owner_pid = s.get("ownerPid").and_then(|v| v.as_i64());
            let owner_ok = verified && owner_pid.map(|p| p > 0).unwrap_or(false);
            let d = s.get("details").cloned().unwrap_or(Value::Null);
            let sha_or_null = |v: &Value| -> Value {
                match v.as_str() {
                    Some(x) if svc_hex64(x) => Value::String(x.to_string()),
                    _ => Value::Null,
                }
            };
            let runtime_raw = if name == "mcp" {
                d.get("backendReleaseDigest").cloned().unwrap_or(Value::Null)
            } else if name == "tray" {
                d.get("installedReleaseDigest").cloned().unwrap_or(Value::Null)
            } else {
                d.get("activeBuildDigest").cloned().unwrap_or(Value::Null)
            };
            let runtime_digest = sha_or_null(&runtime_raw);
            let source_raw = d.get("sourceBuildDigest").cloned().unwrap_or(Value::Null);
            let source_digest = sha_or_null(&source_raw);
            let build_fresh_false = d.get("buildFresh") == Some(&Value::Bool(false));
            let version_drift = d.get("versionDrift") == Some(&Value::Bool(true));
            let digest_mismatch = runtime_digest.is_string()
                && source_digest.is_string()
                && runtime_digest != source_digest;
            let digest_unavailable = !runtime_digest.is_string()
                || (name != "tray" && !source_digest.is_string());
            let code = if state_str == "inactive" {
                "NOT_RUNNING"
            } else if !owner_ok {
                "HOST_OWNER_UNVERIFIED"
            } else if build_fresh_false || version_drift || digest_mismatch {
                "SOURCE_CHANGED_NOT_LOADED"
            } else if digest_unavailable {
                "RUNTIME_DIGEST_UNAVAILABLE"
            } else {
                "OWNER_BUILD_ATTESTED"
            };
            let supervisor_verified = owner_ok
                && name == "core"
                && d.get("supervisorLifecycleVersion").and_then(|v| v.as_i64()) == Some(2);
            serde_json::json!({
                "service": name,
                "port": s.get("port").cloned().unwrap_or(Value::Null),
                "state": state_str,
                "owner": {
                    "verified": owner_ok,
                    "pid": if owner_ok { Value::from(owner_pid.unwrap_or(0)) } else { Value::Null },
                    "processBirth": {"state": "unknown", "identity": Value::Null, "observationOnly": true},
                },
                "supervisor": {
                    "state": if supervisor_verified { "authenticated" } else { "unknown" },
                    "safeLifecycleVersion": if supervisor_verified { Value::from(2) } else { Value::Null },
                },
                "nativeSigner": {"state": "unknown", "reasonCode": "NATIVE_SIGNER_NOT_ATTESTED"},
                "build": {
                    "runtimeDigest": runtime_digest,
                    "sourceDigest": source_digest,
                    "webviewDigest": Value::Null,
                    "runtimeKind": if name == "tray" { Value::String("active-release".to_string()) } else { Value::Null },
                    "worker": {
                        "pid": if owner_ok && name == "core" { d.get("activeWorkerPid").cloned().unwrap_or(Value::Null) } else { Value::Null },
                        "since": if owner_ok && name == "core" { d.get("activeWorkerSince").cloned().unwrap_or(Value::Null) } else { Value::Null },
                        "mode": if owner_ok && name == "core" { d.get("activeWorkerBuildMode").cloned().unwrap_or(Value::Null) } else { Value::Null },
                    },
                    "sourceRevision": Value::Null,
                    "loadedSourceRevision": Value::Null,
                    "sourceVersion": d.get("sourceVersion").cloned().unwrap_or(Value::Null),
                    "runtimeVersion": d.get("runtimeVersion").cloned().unwrap_or(Value::Null),
                },
                "code": code,
                "ready": code == "OWNER_BUILD_ATTESTED",
                "evidenceComplete": false,
                "mutationAuthorized": false,
                "releaseCertified": false,
                "nextStep": match code {
                    "OWNER_BUILD_ATTESTED" => "Verify installed native signer and runtime tests",
                    "SOURCE_CHANGED_NOT_LOADED" => "Obtain verified owner-approved reload plan",
                    "HOST_OWNER_UNVERIFIED" => "Verify process birth, listener and supervisor",
                    "NOT_RUNNING" => "Inspect managed owner; do not adopt legacy process",
                    _ => "Obtain exact source and loaded build digests",
                },
            })
        })
        .collect();
    let all_ready = !services.is_empty()
        && services
            .iter()
            .all(|x| x.get("ready") == Some(&Value::Bool(true)));
    serde_json::json!({
        "action": "owner_status",
        "readOnly": true,
        "observedAt": svc_now_ms(),
        "services": services,
        "evidenceComplete": false,
        "ready": all_ready,
        "note": "Read-only evidence. No raw paths, authorization, or build parity inferred from responsive HTTP or version.",
    })
}

fn svc_core_recycle_readiness(port: i64) -> Value {
    let mut cache: std::collections::HashMap<i64, Option<i64>> =
        std::collections::HashMap::new();
    let owner_pid = svc_owner(&mut cache, port);
    let supervisor_ok = core_supervisor_request("status", port, 2500, None, None)
        .map(|s| {
            s.get("supervisorPid").and_then(|v| v.as_i64()) == owner_pid
                && owner_pid.map(|p| p > 0).unwrap_or(false)
        })
        .unwrap_or(false);
    let mut blockers: Vec<String> = Vec::new();
    if !supervisor_ok {
        blockers.push("CORE_RECYCLE_OWNER_UNVERIFIED".to_string());
    }
    blockers.push("CORE_BUILD_STALE_OR_UNVERIFIED".to_string());
    let next_step = if blockers.contains(&"CORE_BUILD_STALE_OR_UNVERIFIED".to_string()) {
        "Build the installed SuperAgent package with bun run build, then recheck and request a fresh plan."
    } else {
        "Request a fresh recycle plan; execution still requires explicit confirmation."
    };
    serde_json::json!({
        "service": "core",
        "action": "recycle",
        "port": port,
        "ready": blockers.is_empty(),
        "owner": {"verified": supervisor_ok, "pid": if supervisor_ok { owner_pid.map(Value::from).unwrap_or(Value::Null) } else { Value::Null }},
        "build": {"fresh": false, "digestPrefix": Value::Null},
        "blockers": blockers,
        "nextStep": next_step,
    })
}

fn svc_validate(args: &Value) -> Result<(), String> {
    let Some(obj) = args.as_object() else {
        return Err("SERVICE_ARGUMENTS_OBJECT_REQUIRED".to_string());
    };
    const ALLOWED: &[&str] = &[
        "action", "service", "port", "targetAction", "confirm", "operationId",
        "expectedBuildDigest", "expectedOwnerPid", "expectedPublicUrl",
        "expectedInstanceId", "noPublicIngress", "corePort", "channelMode", "wsPort",
        "expectedLocalUrl", "allowPublicDisruption", "expectedSupervisorPid",
        "noCoreShutdown", "expectedWorkerPid", "expectedRunning", "noActiveJobs",
        "revision", "autoRecover", "startOnBoot", "failureThreshold",
        "maxRestartsPerHour", "intervalSeconds", "reviewed", "limit",
        "expectedReleaseRevision", "expectedCurrentDigest", "expectedProcessIdentity",
        "expectedLegacyCommandDigest", "clientMode", "expectedExecutablePath",
    ];
    if obj.keys().any(|k| !ALLOWED.contains(&k.as_str())) {
        return Err("SERVICE_UNEXPECTED_ARGUMENT".to_string());
    }
    let read_only = [
        "status", "inventory", "owner_status", "doctor", "health", "dashboard", "logs",
        "profile",
    ];
    let action_str = args.get("action").and_then(|v| v.as_str());
    let is_read_only = action_str.map(|a| read_only.contains(&a)).unwrap_or(false);
    if !is_read_only {
        let mutation = [
            "plan", "restart", "rollback", "drain", "reload", "start", "stop", "configure",
            "reconcile", "upgrade", "watchdog", "recycle",
        ];
        if !action_str.map(|a| mutation.contains(&a)).unwrap_or(false) {
            return Err("SERVICE_UNKNOWN_ACTION".to_string());
        }
    }
    if let Some(svc) = args.get("service") {
        let ok = svc.as_str().map(|s| {
            s == "all" || svc_names().contains(&s)
        });
        if ok != Some(true) {
            return Err("SERVICE_UNKNOWN_TARGET".to_string());
        }
    }
    svc_port_valid(args.get("port"))?;
    let get_str = |k: &str| args.get(k).and_then(|v| v.as_str()).map(|s| s.to_string());
    let get_bool = |k: &str| args.get(k).and_then(|v| v.as_bool());
    let get_int = |k: &str| args.get(k).and_then(|v| svc_int_of(v));
    if is_read_only {
        let keys_ok = obj.keys().all(|k| ["action", "service", "port", "limit"].contains(&k.as_str()));
        let limit_ok = match args.get("limit") {
            None => true,
            Some(v) => get_int("limit").map(|n| (1..=200).contains(&n)).unwrap_or(false),
        };
        if !keys_ok || !limit_ok {
            return Err("SERVICE_INVALID_INSPECTION_ARGUMENTS".to_string());
        }
        return Ok(());
    }
    if let Some(c) = args.get("confirm") {
        if c.as_bool().is_none() {
            return Err("SERVICE_INVALID_CONFIRM".to_string());
        }
    }
    if let Some(ta) = get_str("targetAction") {
        if !["restart", "rollback", "drain", "reload", "start", "stop", "upgrade", "recycle"]
            .contains(&ta.as_str())
        {
            return Err("SERVICE_INVALID_TARGET_ACTION".to_string());
        }
    } else if args.get("targetAction").is_some() {
        return Err("SERVICE_INVALID_TARGET_ACTION".to_string());
    }
    if let Some(v) = args.get("expectedOwnerPid") {
        if !get_int("expectedOwnerPid").map(|n| n >= 0).unwrap_or(false) {
            let _ = v;
            return Err("SERVICE_INVALID_OWNER_PID".to_string());
        }
    }
    if let Some(id) = get_str("expectedProcessIdentity") {
        let win_ok = id.starts_with("win:")
            && id[4..].len() >= 15
            && id[4..].len() <= 20
            && id[4..].bytes().all(|b| b.is_ascii_digit());
        let linux_ok = id.starts_with("linux:")
            && id[6..]
                .split_once(':')
                .map(|(uuid, num)| {
                    uuid.len() == 36
                        && uuid
                            .bytes()
                            .all(|b| b.is_ascii_hexdigit() || b == b'-')
                        && !num.is_empty()
                        && num.bytes().all(|b| b.is_ascii_digit())
                })
                .unwrap_or(false);
        if !win_ok && !linux_ok {
            return Err("SERVICE_INVALID_PROCESS_IDENTITY".to_string());
        }
    } else if args.get("expectedProcessIdentity").is_some() {
        return Err("SERVICE_INVALID_PROCESS_IDENTITY".to_string());
    }
    if let Some(d) = get_str("expectedLegacyCommandDigest") {
        if !svc_hex64(&d) {
            return Err("SERVICE_INVALID_LEGACY_COMMAND_DIGEST".to_string());
        }
    } else if args.get("expectedLegacyCommandDigest").is_some() {
        return Err("SERVICE_INVALID_LEGACY_COMMAND_DIGEST".to_string());
    }
    if let Some(m) = get_str("clientMode") {
        if !["tline", "chrome-extension"].contains(&m.as_str()) {
            return Err("SERVICE_INVALID_CLIENT_MODE".to_string());
        }
    } else if args.get("clientMode").is_some() {
        return Err("SERVICE_INVALID_CLIENT_MODE".to_string());
    }
    if let Some(iid) = get_str("expectedInstanceId") {
        let ok = iid == "absent"
            || (iid.len() == 32
                && iid.bytes().all(|b| {
                    b.is_ascii_hexdigit() && !(b >= b'A' && b <= b'F')
                }));
        if !ok {
            return Err("SERVICE_INVALID_INSTANCE_ID".to_string());
        }
    } else if args.get("expectedInstanceId").is_some() {
        return Err("SERVICE_INVALID_INSTANCE_ID".to_string());
    }
    for (key, err) in [
        ("noPublicIngress", "SERVICE_INVALID_INGRESS_GUARD"),
        ("noCoreShutdown", "SERVICE_INVALID_CORE_PROTECTION"),
        ("expectedRunning", "SERVICE_INVALID_RUNNING_EXPECTATION"),
        ("noActiveJobs", "SERVICE_INVALID_SCHEDULER_JOB_PROTECTION"),
        ("allowPublicDisruption", "SERVICE_INVALID_PUBLIC_DISRUPTION_ACK"),
    ] {
        if args.get(key).is_some() && get_bool(key).is_none() {
            return Err(err.to_string());
        }
    }
    if let Some(n) = args.get("expectedSupervisorPid") {
        if !get_int("expectedSupervisorPid").map(|x| x > 0).unwrap_or(false) {
            let _ = n;
            return Err("SERVICE_INVALID_SUPERVISOR_PID".to_string());
        }
    }
    if args.get("expectedWorkerPid").is_some()
        && !get_int("expectedWorkerPid").map(|x| x > 0).unwrap_or(false)
    {
        return Err("SERVICE_INVALID_WORKER_PID".to_string());
    }
    if let Some(u) = get_str("expectedLocalUrl") {
        let ok = u.len() <= 256
            && u.starts_with("http://127.0.0.1:")
            && u[16..]
                .split(['/', '\r', '\n'])
                .next()
                .map(|p| {
                    p.len() >= 4
                        && p.len() <= 5
                        && p.bytes().all(|b| b.is_ascii_digit())
                })
                .unwrap_or(false);
        if !ok {
            return Err("SERVICE_INVALID_LOCAL_TUNNEL_TARGET".to_string());
        }
    } else if args.get("expectedLocalUrl").is_some() {
        return Err("SERVICE_INVALID_LOCAL_TUNNEL_TARGET".to_string());
    }
    svc_port_valid(args.get("corePort"))?;
    svc_port_valid(args.get("wsPort"))?;
    if let Some(m) = get_str("channelMode") {
        if !["idle", "muse-ws", "telegram-fallback"].contains(&m.as_str()) {
            return Err("SERVICE_INVALID_CHANNEL_MODE".to_string());
        }
    } else if args.get("channelMode").is_some() {
        return Err("SERVICE_INVALID_CHANNEL_MODE".to_string());
    }
    if let Some(u) = get_str("expectedPublicUrl") {
        if !(u.starts_with("https://") && u.len() <= 1024 && !u.bytes().any(|b| b.is_ascii_whitespace())) {
            return Err("SERVICE_INVALID_PUBLIC_URL".to_string());
        }
    } else if args.get("expectedPublicUrl").is_some() {
        return Err("SERVICE_INVALID_PUBLIC_URL".to_string());
    }
    if let Some(d) = get_str("expectedBuildDigest") {
        if !svc_hex64(&d) {
            return Err("SERVICE_INVALID_BUILD_DIGEST".to_string());
        }
    } else if args.get("expectedBuildDigest").is_some() {
        return Err("SERVICE_INVALID_BUILD_DIGEST".to_string());
    }
    if let Some(id) = get_str("operationId") {
        core_validate_operation_id(&id)?;
    } else if args.get("operationId").is_some() {
        return Err("CORE_OPERATION_ID_REQUIRED: 16-128 URL-safe characters".to_string());
    }
    if let Some(r) = get_str("expectedReleaseRevision") {
        let ok = r.len() == 24
            && r.bytes()
                .all(|b| b.is_ascii_hexdigit() && !(b >= b'A' && b <= b'F'));
        if !ok {
            return Err("SERVICE_TRAY_RELEASE_REVISION_INVALID".to_string());
        }
    } else if args.get("expectedReleaseRevision").is_some() {
        return Err("SERVICE_TRAY_RELEASE_REVISION_INVALID".to_string());
    }
    match args.get("expectedCurrentDigest") {
        None | Some(Value::Null) => {}
        Some(v) => {
            let ok = v
                .as_str()
                .map(|s| svc_hex64(s))
                .unwrap_or(false);
            if !ok {
                return Err("SERVICE_TRAY_CURRENT_DIGEST_INVALID".to_string());
            }
        }
    }
    if let Some(r) = get_str("revision") {
        let ok = r == "default"
            || (r.len() == 24
                && r.bytes()
                    .all(|b| b.is_ascii_hexdigit() && !(b >= b'A' && b <= b'F')));
        if !ok {
            return Err("SERVICE_PROFILE_INVALID_REVISION".to_string());
        }
    } else if args.get("revision").is_some() {
        return Err("SERVICE_PROFILE_INVALID_REVISION".to_string());
    }
    for key in ["autoRecover", "startOnBoot", "reviewed"] {
        if args.get(key).is_some() && get_bool(key).is_none() {
            return Err("SERVICE_PROFILE_INVALID_BOOLEAN".to_string());
        }
    }
    for key in ["failureThreshold", "maxRestartsPerHour", "intervalSeconds", "limit"] {
        if args.get(key).is_some()
            && !get_int(key).map(|n| (0..=300).contains(&n)).unwrap_or(false)
        {
            return Err("SERVICE_PROFILE_INVALID_NUMERIC".to_string());
        }
    }
    let service_arg = get_str("service").unwrap_or_else(|| "all".to_string());
    let target = get_str("targetAction").unwrap_or_default();
    if (service_arg == "all") && action_str != Some("watchdog") && action_str != Some("recycle")
        && !(action_str == Some("plan") && target == "recycle")
        && action_str != Some("reconcile")
    {
        return Err("SERVICE_SINGLE_TARGET_REQUIRED".to_string());
    }
    Ok(())
}

fn svc_watchdog(execute: bool, service_filter: Option<&str>) -> Result<Value, String> {
    let (revision, _updated, profiles) = svc_profiles()?;
    let _ = revision;
    let states = svc_inspect_services("all", None);
    let by_name: std::collections::HashMap<String, Value> = states
        .iter()
        .filter_map(|s| {
            s.get("service")
                .and_then(|v| v.as_str())
                .map(|n| (n.to_string(), s.clone()))
        })
        .collect();
    // Failure entries from the watchdog state file (read-only approximation:
    // slice never persists watchdog attempts).
    let state_path =
        Path::new(&current_config().config_dir).join("lifecycle-watchdog-state.json");
    let wd_state = svc_read_json_file(&state_path);
    let watched = ["transport", "channel_host", "vision", "guardian", "tray"];
    let now = svc_now_ms();
    let mut reports: Vec<Value> = Vec::new();
    for profile in &profiles {
        let name = profile.get("service").and_then(|v| v.as_str()).unwrap_or("");
        if !watched.contains(&name) {
            continue;
        }
        if let Some(f) = service_filter {
            if f != "all" && f != name {
                continue;
            }
        }
        let current = by_name.get(name).cloned().unwrap_or(Value::Null);
        let state_str = current.get("state").and_then(|v| v.as_str()).unwrap_or("unknown");
        let entry = wd_state
            .as_ref()
            .and_then(|s| s.pointer(&format!("/entries/{}", name)))
            .cloned()
            .unwrap_or(Value::Null);
        if entry.get("pendingOperationHash").and_then(|v| v.as_str()).is_some() {
            reports.push(serde_json::json!({
                "service": name,
                "state": state_str,
                "action": "blocked_pending_operator_review",
                "failures": entry.get("failures").cloned().unwrap_or(Value::from(0)),
            }));
            continue;
        }
        let checked_at = entry.get("checkedAt").and_then(|v| v.as_i64()).unwrap_or(0);
        let interval = profile
            .get("intervalSeconds")
            .and_then(|v| svc_int_of(v))
            .unwrap_or(30);
        if checked_at > 0 && now - checked_at < interval * 1000 {
            reports.push(serde_json::json!({
                "service": name,
                "state": state_str,
                "action": "interval_not_elapsed",
            }));
            continue;
        }
        let missing = state_str == "inactive"
            && current.get("ownerPid").map(|v| v.is_null()).unwrap_or(true);
        let deps: Vec<String> = profile
            .get("dependsOn")
            .and_then(|v| v.as_array())
            .map(|a| {
                a.iter()
                    .filter_map(|x| x.as_str().map(|s| s.to_string()))
                    .collect()
            })
            .unwrap_or_default();
        let deps_ready = deps.iter().all(|dep| {
            by_name
                .get(dep)
                .map(|s| {
                    let st = s.get("state").and_then(|v| v.as_str()).unwrap_or("");
                    (st == "active" || st == "embedded")
                        && s.get("ownershipVerified") == Some(&Value::Bool(true))
                })
                .unwrap_or(false)
        });
        let failures = entry.get("failures").and_then(|v| v.as_i64()).unwrap_or(0);
        let threshold = profile
            .get("failureThreshold")
            .and_then(|v| svc_int_of(v))
            .unwrap_or(3);
        let auto_recover = profile.get("autoRecover") == Some(&Value::Bool(true));
        let start_on_boot = profile.get("startOnBoot") == Some(&Value::Bool(true));
        let can_recover = auto_recover && failures + 1 >= threshold;
        let permitted = missing && deps_ready && (start_on_boot || can_recover);
        if !execute {
            let reason = if !missing {
                "not_absent"
            } else if !deps_ready {
                "dependency_unready"
            } else if permitted {
                "requires_explicit_apply"
            } else {
                "policy_disabled_or_threshold"
            };
            reports.push(serde_json::json!({
                "service": name,
                "state": state_str,
                "candidate": permitted,
                "reason": reason,
            }));
        } else if !permitted {
            let new_failures = if missing {
                (failures + 1).min(1000)
            } else {
                failures
            };
            reports.push(serde_json::json!({
                "service": name,
                "state": state_str,
                "action": "observed_only",
                "failures": new_failures,
            }));
        } else {
            reports.push(serde_json::json!({
                "service": name,
                "action": "blocked_or_uncertain",
                "reason": "SERVICE_UNSUPPORTED_MUTATION: slice watchdog never starts services",
            }));
        }
    }
    Ok(serde_json::json!({
        "readOnly": !execute,
        "automatedStartOptIn": true,
        "checkedAt": now,
        "services": reports,
    }))
}

fn svc_internal(args: &Value) -> Result<Value, String> {
    let action = args
        .get("action")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let service = args
        .get("service")
        .and_then(|v| v.as_str())
        .unwrap_or("all")
        .to_string();
    let port_arg = svc_port_valid(args.get("port"))?;
    let port: Option<i64> = if service == "all" {
        None
    } else if port_arg.is_some() {
        port_arg
    } else if service == "mcp" {
        let mut cache = std::collections::HashMap::new();
        Some(svc_observed_mcp_port(&mut cache))
    } else {
        svc_default_port(&service)
    };
    let get_str = |k: &str| args.get(k).and_then(|v| v.as_str()).map(|s| s.to_string());
    let get_bool = |k: &str| args.get(k).and_then(|v| v.as_bool()).unwrap_or(false);
    let get_int = |k: &str| args.get(k).and_then(|v| svc_int_of(v));

    if action == "status" || action == "inventory" {
        return Ok(serde_json::json!({
            "action": action,
            "readOnly": true,
            "services": svc_inspect_services(&service, port),
            "note": "Owner-scoped status; no process/tunnel mutation.",
        }));
    }
    if action == "owner_status" {
        let states = svc_inspect_services(&service, port);
        return Ok(svc_summarize_owner_status(&states));
    }
    if action == "watchdog" {
        return svc_watchdog(
            get_bool("confirm"),
            if service == "all" {
                None
            } else {
                Some(service.as_str())
            },
        );
    }
    if action == "profile" {
        let (revision, updated_at, profiles) = svc_profiles()?;
        let order = svc_dependency_order(&profiles)?;
        let filtered: Vec<Value> = if service == "all" {
            profiles
        } else {
            profiles
                .into_iter()
                .filter(|p| p.get("service").and_then(|v| v.as_str()) == Some(service.as_str()))
                .collect()
        };
        return Ok(serde_json::json!({
            "action": action,
            "readOnly": true,
            "revision": revision,
            "updatedAt": updated_at,
            "order": order,
            "profiles": filtered,
        }));
    }
    if action == "logs" {
        let limit = get_int("limit").unwrap_or(50);
        let events = svc_read_events(
            if service == "all" {
                None
            } else {
                Some(service.as_str())
            },
            limit,
        )?;
        return Ok(serde_json::json!({
            "action": action,
            "readOnly": true,
            "events": events,
            "note": "Bounded metadata only: no tokens, user messages, prompts or raw operation IDs.",
        }));
    }
    if action == "health" || action == "doctor" || action == "dashboard" {
        let states = svc_inspect_services(&service, port);
        let (_rev, _upd, profiles) = svc_profiles()?;
        let all_states = if service == "all" {
            states.clone()
        } else {
            svc_inspect_services("all", None)
        };
        let by_name: std::collections::HashMap<String, Value> = all_states
            .iter()
            .filter_map(|s| {
                s.get("service")
                    .and_then(|v| v.as_str())
                    .map(|n| (n.to_string(), s.clone()))
            })
            .collect();
        let checks: Vec<Value> = states
            .iter()
            .map(|item| {
                let name = item.get("service").and_then(|v| v.as_str()).unwrap_or("");
                let state_str = item.get("state").and_then(|v| v.as_str()).unwrap_or("unknown");
                let verified = item.get("ownershipVerified") == Some(&Value::Bool(true));
                let profile = profiles
                    .iter()
                    .find(|p| p.get("service").and_then(|v| v.as_str()) == Some(name))
                    .cloned()
                    .unwrap_or(Value::Null);
                let deps_names: Vec<String> = profile
                    .get("dependsOn")
                    .and_then(|v| v.as_array())
                    .map(|a| {
                        a.iter()
                            .filter_map(|x| x.as_str().map(|s| s.to_string()))
                            .collect()
                    })
                    .unwrap_or_default();
                let deps: Vec<Value> = deps_names
                    .iter()
                    .map(|dep| {
                        let ds = by_name.get(dep);
                        serde_json::json!({
                            "service": dep,
                            "state": ds.and_then(|x| x.get("state")).cloned().unwrap_or(Value::String("unknown".to_string())),
                            "verified": ds.and_then(|x| x.get("ownershipVerified")).cloned().unwrap_or(Value::Bool(false)),
                        })
                    })
                    .collect();
                let blocked = deps.iter().any(|d| {
                    let st = d.get("state").and_then(|v| v.as_str()).unwrap_or("unknown");
                    st != "active" && st != "embedded"
                });
                let available =
                    state_str == "active" || state_str == "embedded" || state_str == "degraded";
                let model_loaded = item
                    .pointer("/details/modelLoaded")
                    == Some(&Value::Bool(true));
                let backend_ready = item
                    .pointer("/details/backendReady")
                    == Some(&Value::Bool(true));
                let ready = (state_str == "active" || state_str == "embedded")
                    && !blocked
                    && (verified || name == "process_supervisor")
                    && (name != "vision" || model_loaded)
                    && (name != "transport" || backend_ready);
                let owner_managed = if name == "core" && verified {
                    serde_json::json!({"enabled": true, "strategy": "verified_supervisor_rollback_monitor"})
                } else {
                    serde_json::json!({"enabled": false, "strategy": Value::Null})
                };
                let start_on_boot = profile.get("startOnBoot") == Some(&Value::Bool(true));
                let auto_recover = profile.get("autoRecover") == Some(&Value::Bool(true));
                let category = if ready {
                    "ready"
                } else if state_str == "unverified" {
                    "unverified"
                } else if state_str == "unknown" {
                    "failed"
                } else if blocked {
                    "blocked"
                } else if state_str == "degraded" || available {
                    "degraded"
                } else if state_str == "inactive" && !start_on_boot && !auto_recover {
                    "not_configured"
                } else if state_str == "inactive" && !start_on_boot {
                    "inactive"
                } else {
                    "failed"
                };
                serde_json::json!({
                    "service": name,
                    "state": state_str,
                    "category": category,
                    "ownerVerified": verified,
                    "alive": available,
                    "ready": ready,
                    "dependsOn": deps,
                    "dependencyBlocked": blocked,
                    "reason": item.get("reason").cloned().unwrap_or(Value::Null),
                    "recoveryPolicy": {
                        "enabled": auto_recover || owner_managed.get("enabled") == Some(&Value::Bool(true)),
                        "configuredWatchdog": auto_recover,
                        "ownerManaged": owner_managed,
                        "threshold": profile.get("failureThreshold").cloned().unwrap_or(Value::Null),
                        "maxPerHour": profile.get("maxRestartsPerHour").cloned().unwrap_or(Value::Null),
                    },
                })
            })
            .collect();
        let count_cat = |cat: &str| {
            checks
                .iter()
                .filter(|c| c.get("category").and_then(|v| v.as_str()) == Some(cat))
                .count()
        };
        let mut answer = serde_json::json!({
            "action": action,
            "readOnly": true,
            "observedAt": svc_now_ms(),
            "services": states,
            "checks": checks,
            "summary": {
                "total": count_cat("ready") + count_cat("degraded") + count_cat("unverified") + count_cat("not_configured") + count_cat("inactive") + count_cat("blocked") + count_cat("failed"),
                "ready": count_cat("ready"),
                "degraded": count_cat("degraded"),
                "unverified": count_cat("unverified"),
                "notConfigured": count_cat("not_configured"),
                "inactive": count_cat("inactive"),
                "blocked": count_cat("blocked"),
                "failed": count_cat("failed"),
                "unavailable": count_cat("failed") + count_cat("unverified"),
            },
            "note": "Monitoring is read-only; configuration does not grant permission to restart a process.",
        });
        if action == "doctor" && (service == "core" || service == "all") {
            let core_port = if service == "core" {
                port.unwrap_or(7888)
            } else {
                7888
            };
            answer["coreRecycleReadiness"] = svc_core_recycle_readiness(core_port);
        }
        if action == "dashboard" {
            answer["timeline"] =
                Value::Array(svc_read_events(None, get_int("limit").unwrap_or(30))?);
            answer["dependencyOrder"] =
                Value::Array(svc_dependency_order(&profiles)?.into_iter().map(Value::from).collect());
            answer["profileRevision"] = Value::from(_rev);
            answer["trayRelease"] = serde_json::json!({
                "installed": Value::Null,
                "active": Value::Null,
                "verified": false,
            });
            answer["safeLifecycle"] = serde_json::json!({
                "readOnly": true,
                "core": {"service": "core", "ready": false, "reasons": ["CORE_OWNER_UNVERIFIED"], "planAvailable": false},
                "tray": {"service": "tray", "ready": false, "reasons": ["TRAY_OWNER_UNVERIFIED"], "planAvailable": false},
            });
        }
        return Ok(answer);
    }
    if action == "configure" {
        if service == "all" || !get_bool("confirm") || args.get("revision").is_none() {
            return Err("SERVICE_PROFILE_REVISION_AND_CONFIRM_REQUIRED".to_string());
        }
        let (revision, _updated, mut profiles) = svc_profiles()?;
        let wanted = args.get("revision").and_then(|v| v.as_str()).unwrap_or("");
        if wanted != revision {
            return Err("SERVICE_PROFILE_REVISION_CONFLICT".to_string());
        }
        let auto_supported = ["transport", "channel_host", "vision", "guardian", "tray"];
        let Some(profile) = profiles
            .iter_mut()
            .find(|p| p.get("service").and_then(|v| v.as_str()) == Some(service.as_str()))
        else {
            return Err("SERVICE_UNKNOWN_TARGET".to_string());
        };
        if let Some(v) = args.get("startOnBoot").and_then(|x| x.as_bool()) {
            if v && (!auto_supported.contains(&service.as_str())
                || ["mcp", "rest_tunnel", "muse_tunnel"].contains(&service.as_str()))
            {
                return Err("LIFECYCLE_PROFILE_UNSAFE_SETTING".to_string());
            }
            profile["startOnBoot"] = Value::Bool(v);
        }
        if let Some(v) = args.get("autoRecover").and_then(|x| x.as_bool()) {
            if v && !auto_supported.contains(&service.as_str()) {
                return Err("LIFECYCLE_PROFILE_UNSAFE_SETTING".to_string());
            }
            profile["autoRecover"] = Value::Bool(v);
        }
        if let Some(n) = get_int("maxRestartsPerHour") {
            profile["maxRestartsPerHour"] = Value::from(n);
        }
        if let Some(n) = get_int("failureThreshold") {
            profile["failureThreshold"] = Value::from(n);
        }
        if let Some(n) = get_int("intervalSeconds") {
            profile["intervalSeconds"] = Value::from(n);
        }
        let new_revision: String = sa_uuid().replace('-', "").chars().take(24).collect();
        let updated_at = svc_now_ms();
        // Re-validate the exact TS ranges before persisting.
        let ft = profile.get("failureThreshold").and_then(|v| svc_int_of(v)).unwrap_or(-1);
        let mhr = profile.get("maxRestartsPerHour").and_then(|v| svc_int_of(v)).unwrap_or(-1);
        let isec = profile.get("intervalSeconds").and_then(|v| svc_int_of(v)).unwrap_or(-1);
        if !(2..=12).contains(&ft) || !(0..=6).contains(&mhr) || !(10..=300).contains(&isec) {
            return Err("LIFECYCLE_PROFILE_UNSAFE_SETTING".to_string());
        }
        let saved_profile = profile.clone();
        let settings = serde_json::json!({
            "version": 1,
            "revision": new_revision,
            "profiles": profiles,
            "updatedAt": updated_at,
        });
        let root = Path::new(&current_config().config_dir).to_path_buf();
        let _ = std::fs::create_dir_all(&root);
        let file = root.join("lifecycle-service-profiles.json");
        let tmp = root.join("lifecycle-service-profiles.json.tmp");
        let body = serde_json::to_string_pretty(&settings).unwrap_or_else(|_| "{}".to_string());
        std::fs::write(&tmp, body).map_err(|_| "LIFECYCLE_PROFILE_WRITE_FAILED".to_string())?;
        std::fs::rename(&tmp, &file)
            .map_err(|_| "LIFECYCLE_PROFILE_WRITE_FAILED".to_string())?;
        return Ok(serde_json::json!({
            "action": action,
            "service": service,
            "changed": true,
            "revision": new_revision,
            "profile": saved_profile,
        }));
    }
    if action == "reconcile" {
        if !get_bool("confirm") || !get_bool("reviewed") {
            return Err("SERVICE_RECONCILE_REQUIRES_EXPLICIT_OPERATOR_REVIEW".to_string());
        }
        if service == "tray" && args.get("operationId").is_none() {
            let target = get_str("targetAction").unwrap_or_default();
            if !["restart", "upgrade", "rollback"].contains(&target.as_str()) {
                return Err("SERVICE_TRAY_STALE_RECONCILE_TARGET_REQUIRED".to_string());
            }
            return Err("SERVICE_RECONCILE_REQUIRES_OPERATION_ID".to_string());
        }
        if args.get("operationId").is_none() {
            return Err("SERVICE_RECONCILE_REQUIRES_OPERATION_ID".to_string());
        }
        if service == "all" {
            return Err("SERVICE_GLOBAL_RECYCLE_PLAN_NOT_FOUND".to_string());
        }
        if ["core", "mcp", "process_supervisor", "rest_tunnel", "muse_tunnel"]
            .contains(&service.as_str())
        {
            return Err("SERVICE_RECONCILE_USE_OWNER_SPECIFIC_PROTOCOL".to_string());
        }
        let states = svc_inspect_services(&service, port);
        let state0 = states.into_iter().next().unwrap_or(Value::Null);
        if state0.get("state").and_then(|v| v.as_str()) != Some("inactive")
            || !state0.get("ownerPid").map(|v| v.is_null()).unwrap_or(true)
        {
            return Err("SERVICE_RECONCILE_OWNER_MUST_BE_VERIFIED_ABSENT".to_string());
        }
        if let Some(p) = port {
            let mut cache = std::collections::HashMap::new();
            if svc_owner(&mut cache, p).is_some() {
                return Err("SERVICE_RECONCILE_PORT_STILL_BOUND".to_string());
            }
        }
        if service == "muse" || service == "telegram" {
            return Err("SERVICE_RECONCILE_CHANNEL_ALIAS_REQUIRES_EXACT_CHANNEL_HOST_PORT".to_string());
        }
        if service == "tray" {
            let owner_path =
                Path::new(&current_config().config_dir).join("tray-lifecycle-owner.json");
            if owner_path.exists() {
                return Err("SERVICE_RECONCILE_TRAY_OWNER_RECORD_PRESENT".to_string());
            }
        }
        let operation_id = get_str("operationId").unwrap_or_default();
        return Ok(serde_json::json!({
            "service": service,
            "action": action,
            "changed": false,
            "reviewed": true,
            "operationHashPrefix": svc_op_hash_prefix(&operation_id),
            "note": "Absence reconciled after explicit operator review; no process was started or stopped.",
        }));
    }
    if action == "plan" {
        let target = get_str("targetAction").unwrap_or_default();
        if service == "all" && target == "recycle" {
            return Ok(serde_json::json!({
                "service": "all",
                "action": "plan",
                "targetAction": target,
                "ready": false,
                "blockers": ["GLOBAL_RECYCLE_UNVERIFIED"],
                "note": "Slice cannot plan a global recycle without verified owner ledgers; nothing was changed.",
            }));
        }
        if service == "core" && ["restart", "rollback", "drain"].contains(&target.as_str()) {
            let states = svc_inspect_services("core", port);
            let verified = states
                .first()
                .and_then(|s| s.get("ownershipVerified"))
                == Some(&Value::Bool(true));
            if cfg!(windows) && !verified {
                return Err("SERVICE_CORE_KERNEL_OWNER_UNVERIFIED".to_string());
            }
            let prep = core_prepare_lifecycle(&target, port.unwrap_or(7888))?;
            let mut out = serde_json::json!({"service": "core"});
            if let Some(obj) = prep.as_object() {
                for (k, v) in obj {
                    out[k] = v.clone();
                }
            }
            return Ok(out);
        }
        if service == "mcp" && target == "reload" {
            return Err("SERVICE_MCP_LEGACY_OR_UNVERIFIED: no URL-safe hot reload".to_string());
        }
        if service == "core" && target == "start" {
            return Ok(serde_json::json!({
                "service": "core",
                "action": "start",
                "port": port,
                "operationId": sa_uuid(),
                "ready": false,
                "note": "Slice never cold-starts a shared Core owner; no process was spawned.",
            }));
        }
        let states = svc_inspect_services(&service, port);
        let supported = states
            .first()
            .and_then(|s| s.get("actions").cloned())
            .unwrap_or(Value::Array(vec![]));
        return Ok(serde_json::json!({
            "service": service,
            "port": port,
            "action": "plan",
            "targetAction": if target.is_empty() { Value::Null } else { Value::String(target) },
            "allowed": false,
            "supportedActions": supported,
            "reason": "SERVICE_UNSUPPORTED_MUTATION: no authenticated remote lifecycle protocol; no PID kill or tunnel restart will be attempted",
        }));
    }
    // Mutations below require confirm (TS order: plan branch first).
    if !get_bool("confirm") {
        return Err("SERVICE_CONFIRM_REQUIRED".to_string());
    }
    let unsupported = |svc: &str, act: &str| {
        format!(
            "SERVICE_UNSUPPORTED_MUTATION: no verified owner-scoped control path for {} {}; processes and tunnels were not changed",
            svc, act
        )
    };
    if service == "tray" && (action == "upgrade" || action == "rollback") {
        if args.get("operationId").is_none()
            || args.get("expectedBuildDigest").is_none()
            || args.get("expectedReleaseRevision").is_none()
            || args.get("expectedCurrentDigest").is_none()
            || args.get("expectedOwnerPid").is_none()
            || args.get("expectedInstanceId").is_none()
            || !get_bool("noCoreShutdown")
        {
            return Err("SERVICE_TRAY_RELEASE_PLAN_REQUIRED".to_string());
        }
        return Err(unsupported(&service, &action));
    }
    if service == "tray" && ["start", "stop", "restart"].contains(&action.as_str()) {
        if args.get("operationId").is_none()
            || args.get("expectedOwnerPid").is_none()
            || args.get("expectedInstanceId").is_none()
            || args.get("expectedBuildDigest").is_none()
            || !get_bool("noCoreShutdown")
        {
            return Err("SERVICE_TRAY_PLAN_REQUIRED".to_string());
        }
        return Err(unsupported(&service, &action));
    }
    if service == "all" && action == "recycle" {
        if args.get("operationId").is_none() {
            return Err("SERVICE_GLOBAL_RECYCLE_PLAN_REQUIRED".to_string());
        }
        return Err(unsupported(&service, &action));
    }
    if service == "tray" && action == "recycle" {
        if args.get("operationId").is_none()
            || args.get("expectedOwnerPid").is_none()
            || args.get("expectedProcessIdentity").is_none()
            || args.get("expectedBuildDigest").is_none()
            || !get_bool("noCoreShutdown")
        {
            return Err("SERVICE_TRAY_RECYCLE_PLAN_REQUIRED".to_string());
        }
        return Err(unsupported(&service, &action));
    }
    if service == "vision" && action == "recycle" {
        if args.get("operationId").is_none()
            || args.get("expectedOwnerPid").is_none()
            || args.get("expectedProcessIdentity").is_none()
            || args.get("expectedBuildDigest").is_none()
            || !get_bool("noPublicIngress")
        {
            return Err("SERVICE_VISION_RECYCLE_PLAN_REQUIRED".to_string());
        }
        return Err(unsupported(&service, &action));
    }
    if service == "core" && action == "recycle" {
        if args.get("operationId").is_none()
            || args.get("expectedOwnerPid").is_none()
            || args.get("expectedProcessIdentity").is_none()
            || args.get("expectedLegacyCommandDigest").is_none()
            || args.get("expectedBuildDigest").is_none()
            || args.get("clientMode").is_none()
        {
            return Err("SERVICE_CORE_RECYCLE_PLAN_REQUIRED: call action=plan targetAction=recycle first".to_string());
        }
        return Err(unsupported(&service, &action));
    }
    if service == "core" && action == "start" {
        return Err(unsupported(&service, &action));
    }
    if service == "core" && ["restart", "rollback", "drain"].contains(&action.as_str()) {
        let expected_supervisor = get_int("expectedSupervisorPid");
        let expected_worker = get_int("expectedWorkerPid");
        if args.get("operationId").is_none()
            || args.get("expectedBuildDigest").is_none()
            || expected_supervisor.is_none()
            || expected_worker.is_none()
        {
            return Err("SERVICE_CORE_OWNER_BOUND_PLAN_REQUIRED: obtain a fresh owner-bound plan".to_string());
        }
        let states = svc_inspect_services("core", port);
        let verified = states
            .first()
            .and_then(|s| s.get("ownershipVerified"))
            == Some(&Value::Bool(true));
        if cfg!(windows) && !verified {
            return Err("SERVICE_CORE_KERNEL_OWNER_UNVERIFIED".to_string());
        }
        let status = core_supervisor_request("status", port.unwrap_or(7888), 2500, None, None)?;
        if status.get("supervisorPid").and_then(|v| v.as_i64()) != expected_supervisor
            || status.pointer("/active/pid").and_then(|v| v.as_i64()) != expected_worker
        {
            return Err("CORE_CONTROL_OWNER_CHANGED_OR_UNVERIFIED".to_string());
        }
        let operation_id = get_str("operationId").unwrap_or_default();
        let digest = get_str("expectedBuildDigest").unwrap_or_default();
        let result = core_control_lifecycle(
            &action,
            port.unwrap_or(7888),
            true,
            Some(&operation_id),
            Some(&digest),
        )?;
        let mut out = serde_json::json!({"service": "core"});
        if let Some(obj) = result.as_object() {
            for (k, v) in obj {
                out[k] = v.clone();
            }
        }
        return Ok(out);
    }
    if ["transport", "channel_host", "muse", "telegram"].contains(&service.as_str())
        && ["start", "stop", "restart"].contains(&action.as_str())
    {
        if args.get("operationId").is_none()
            || args.get("expectedOwnerPid").is_none()
            || args.get("expectedInstanceId").is_none()
            || !get_bool("noPublicIngress")
        {
            return Err("SERVICE_SIDECAR_PLAN_REQUIRED: run action=plan first".to_string());
        }
        return Err(unsupported(&service, &action));
    }
    if ["rest_tunnel", "muse_tunnel"].contains(&service.as_str()) && action == "stop" {
        if args.get("operationId").is_none()
            || get_int("expectedOwnerPid").map(|n| n == 0).unwrap_or(true)
            || args.get("expectedPublicUrl").is_none()
            || args.get("expectedLocalUrl").is_none()
            || !get_bool("allowPublicDisruption")
        {
            return Err("SERVICE_PUBLIC_TUNNEL_STOP_PLAN_AND_ACK_REQUIRED".to_string());
        }
        return Err(unsupported(&service, &action));
    }
    if service == "daemon" && ["start", "stop", "restart"].contains(&action.as_str()) {
        if args.get("operationId").is_none()
            || args.get("expectedSupervisorPid").is_none()
            || args.get("expectedWorkerPid").is_none()
            || args.get("expectedRunning").and_then(|v| v.as_bool()).is_none()
            || !get_bool("noActiveJobs")
        {
            return Err("SERVICE_DAEMON_PLAN_REQUIRED".to_string());
        }
        return Err(unsupported(&service, &action));
    }
    if service == "guardian" && ["start", "stop", "restart"].contains(&action.as_str()) {
        if args.get("operationId").is_none()
            || args.get("expectedOwnerPid").is_none()
            || args.get("expectedInstanceId").is_none()
            || args.get("expectedSupervisorPid").is_none()
            || !get_bool("noCoreShutdown")
        {
            return Err("SERVICE_GUARDIAN_PLAN_REQUIRED".to_string());
        }
        return Err(unsupported(&service, &action));
    }
    if service == "vision" && ["start", "stop", "restart"].contains(&action.as_str()) {
        if args.get("operationId").is_none()
            || args.get("expectedOwnerPid").is_none()
            || args.get("expectedInstanceId").is_none()
            || !get_bool("noPublicIngress")
        {
            return Err("SERVICE_VISION_PLAN_REQUIRED".to_string());
        }
        return Err(unsupported(&service, &action));
    }
    if service == "mcp" && action == "reload" {
        if args.get("operationId").is_none()
            || args.get("expectedPublicUrl").is_none()
            || args.get("expectedOwnerPid").is_none()
        {
            return Err("SERVICE_MCP_PLAN_REQUIRED: call action=plan targetAction=reload first".to_string());
        }
        let port = port.unwrap_or(8857);
        let file = svc_home_superagent_r().join(format!("mcp-{}.json", port));
        let state = svc_read_json_file(&file);
        let expected_pid = get_int("expectedOwnerPid");
        let expected_url = get_str("expectedPublicUrl").unwrap_or_default();
        let matches = state
            .as_ref()
            .map(|s| {
                s.get("pid").and_then(|v| v.as_i64()) == expected_pid
                    && s.get("publicUrl").and_then(|v| v.as_str()) == Some(expected_url.as_str())
            })
            .unwrap_or(false);
        if !matches {
            return Err("SERVICE_MCP_OWNER_OR_URL_CHANGED".to_string());
        }
        return Err("SERVICE_MCP_OWNER_NOT_RELOADABLE".to_string());
    }
    Err(unsupported(&service, &action))
}

pub(crate) fn execute_manage_services(args: &Value) -> (String, bool) {
    let work = (|| -> Result<Value, String> {
        svc_validate(args)?;
        let action = args
            .get("action")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let read_only = [
            "status", "inventory", "owner_status", "doctor", "health", "dashboard", "logs",
            "profile",
        ]
        .contains(&action.as_str())
            || (action == "watchdog"
                && args.get("confirm") != Some(&Value::Bool(true)));
        if read_only {
            return svc_internal(args);
        }
        let since = svc_now_ms();
        let service = args
            .get("service")
            .and_then(|v| v.as_str())
            .unwrap_or("all")
            .to_string();
        let audit_service = if service == "all" {
            "process_supervisor".to_string()
        } else {
            service.clone()
        };
        let operation_id = args
            .get("operationId")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string());
        let mut planned = serde_json::json!({
            "at": since,
            "service": audit_service,
            "action": action,
            "outcome": "planned",
        });
        if let Some(id) = &operation_id {
            planned["operationHashPrefix"] = Value::from(svc_op_hash_prefix(id));
        }
        if let Some(p) = args.get("port").and_then(|v| svc_int_of(v)) {
            planned["port"] = Value::from(p);
        }
        svc_audit_append(planned);
        match svc_internal(args) {
            Ok(result) => {
                let mut ev = serde_json::json!({
                    "at": svc_now_ms(),
                    "service": audit_service,
                    "action": action,
                    "durationMs": (svc_now_ms() - since).min(3_600_000),
                    "outcome": if result.get("replayed") == Some(&Value::Bool(true)) { "replayed" } else { "succeeded" },
                });
                if let Some(id) = &operation_id {
                    ev["operationHashPrefix"] = Value::from(svc_op_hash_prefix(id));
                }
                if let Some(pid) = result.get("ownerPid").and_then(|v| v.as_i64()).filter(|p| *p > 0) {
                    ev["ownerPid"] = Value::from(pid);
                }
                svc_audit_append(ev);
                Ok(result)
            }
            Err(e) => {
                let mut ev = serde_json::json!({
                    "at": svc_now_ms(),
                    "service": audit_service,
                    "action": action,
                    "durationMs": (svc_now_ms() - since).min(3_600_000),
                    "outcome": if e.contains("UNCERTAIN") || e.contains("PENDING") || e.contains("UNKNOWN") || e.contains("TIMEOUT") { "uncertain" } else { "blocked" },
                    "errorCode": e
                        .split(|c: char| !(c.is_ascii_uppercase() || c.is_ascii_digit() || c == '_'))
                        .find(|w| w.len() >= 3 && w.bytes().next().map(|b| b.is_ascii_uppercase()).unwrap_or(false))
                        .unwrap_or("SERVICE_FAILED"),
                });
                if let Some(id) = &operation_id {
                    ev["operationHashPrefix"] = Value::from(svc_op_hash_prefix(id));
                }
                svc_audit_append(ev);
                Err(e)
            }
        }
    })();
    match work {
        Ok(v) => (
            serde_json::to_string_pretty(&v).unwrap_or_else(|_| "{}".to_string()),
            false,
        ),
        Err(e) => (format!("Error: {}", e), false),
    }
}

