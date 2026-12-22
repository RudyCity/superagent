// LAN support, parent-approval/SSH gates and the android_cli executor.
use std::path::Path;
use std::sync::Mutex;
use serde_json::Value;

use crate::host::{
    cdp_coord_sha_hex, hidden_command, yolo_mode, TurnRequest,
};
#[cfg(windows)]
use crate::host::run_ps_encoded;
#[cfg(not(windows))]
use crate::host::run_hidden_full;
use crate::plugin_tools::pl_content_matches;
use crate::remember_tools::rm_arg_string;
use crate::plugin_tools::pl_split_shell_words;

fn lan_ipv4_value(s: &str) -> Option<u32> {
    let parts: Vec<&str> = s.split('.').collect();
    if parts.len() != 4 {
        return None;
    }
    let mut value: u32 = 0;
    for part in parts {
        if part.is_empty() || part.len() > 3 || !part.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        let n: u32 = part.parse().ok()?;
        if n > 255 {
            return None;
        }
        value = (value << 8) | n;
    }
    Some(value)
}

fn lan_private_v4(s: &str) -> bool {
    let Some(v) = lan_ipv4_value(s) else {
        return false;
    };
    let a = (v >> 24) & 0xff;
    let b = (v >> 16) & 0xff;
    a == 10 || (a == 172 && (16..=31).contains(&b)) || (a == 192 && b == 168)
}

fn lan_adapters() -> Vec<(String, String, String)> {
    // (address, netmask, broadcast)
    let mut out: Vec<(String, String, String)> = Vec::new();
    let push_adapter = |address: &str, prefix_len: i64, out: &mut Vec<(String, String, String)>| {
        if !(1..=31).contains(&prefix_len) {
            return;
        }
        let Some(ip) = lan_ipv4_value(address) else {
            return;
        };
        if !lan_private_v4(address) {
            return;
        }
        let mask: u32 = if prefix_len == 0 {
            0
        } else {
            u32::MAX << (32 - prefix_len)
        };
        if mask == 0 || mask == u32::MAX {
            return;
        }
        let broadcast = (ip & mask) | (!mask);
        let mask_s = format!(
            "{}.{}.{}.{}",
            (mask >> 24) & 0xff,
            (mask >> 16) & 0xff,
            (mask >> 8) & 0xff,
            mask & 0xff
        );
        let bcast_s = format!(
            "{}.{}.{}.{}",
            (broadcast >> 24) & 0xff,
            (broadcast >> 16) & 0xff,
            (broadcast >> 8) & 0xff,
            broadcast & 0xff
        );
        out.push((address.to_string(), mask_s, bcast_s));
    };
    #[cfg(windows)]
    {
        let script = "Get-NetIPAddress -AddressFamily IPv4 | Where-Object { $_.IPAddress -notlike '127.*' -and $_.PrefixLength -gt 0 -and $_.PrefixLength -lt 32 } | Select-Object IPAddress,PrefixLength | ConvertTo-Json -Compress";
        if let Ok(stdout) = run_ps_encoded(script, 15000) {
            if let Ok(parsed) = serde_json::from_str::<Value>(stdout.trim()) {
                let items: Vec<Value> = match parsed {
                    Value::Array(a) => a,
                    other => vec![other],
                };
                for item in &items {
                    let addr = item.get("IPAddress").and_then(|v| v.as_str()).unwrap_or("");
                    let prefix = item.get("PrefixLength").and_then(|v| v.as_i64()).unwrap_or(0);
                    push_adapter(addr, prefix, &mut out);
                }
            }
        }
    }
    #[cfg(not(windows))]
    {
        if let Some((_, stdout, _)) = run_hidden_full("ip", &["-4".to_string(), "-o".to_string(), "addr".to_string()], 10000) {
            for line in stdout.lines() {
                // ip -4 -o addr: "2: eth0 inet 192.168.1.5/24 ..."
                if let Some(pos) = line.find("inet ") {
                    let rest = &line[pos + 5..];
                    if let Some(slash) = rest.find('/') {
                        let addr = rest[..slash].trim();
                        let prefix: i64 = rest[slash + 1..]
                            .split_whitespace()
                            .next()
                            .and_then(|s| s.parse().ok())
                            .unwrap_or(0);
                        push_adapter(addr, prefix, &mut out);
                    }
                }
            }
        }
    }
    out
}

#[allow(dead_code)]
fn lan_on_link(adapters: &[(String, String, String)], peer: &str) -> bool {
    let Some(p) = lan_ipv4_value(peer) else {
        return false;
    };
    if !lan_private_v4(peer) {
        return false;
    }
    adapters.iter().any(|(addr, mask, _)| {
        let (Some(l), Some(m)) = (lan_ipv4_value(addr), lan_ipv4_value(mask)) else {
            return false;
        };
        (l & m) == (p & m)
    })
}

fn lan_private_intranet_peer(adapters: &[(String, String, String)], peer: &str) -> bool {
    let Some(p) = lan_ipv4_value(peer) else {
        return false;
    };
    if !lan_private_v4(peer) {
        return false;
    }
    adapters.iter().any(|(addr, _, _)| {
        lan_ipv4_value(addr)
            .map(|l| (l >> 16) == (p >> 16) && lan_private_v4(addr))
            .unwrap_or(false)
    })
}

fn lan_normalize_segment(raw: &str) -> Result<String, String> {
    let normalized = raw.trim().to_lowercase();
    let ok = normalized.chars().count() >= 3
        && normalized.chars().count() <= 32
        && normalized
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b' ' || b == b'_' || b == b'.' || b == b'-');
    if !ok {
        return Err(
            "Network segment must be 3-32 ASCII letters, digits, spaces, _, ., or -."
                .to_string(),
        );
    }
    Ok(normalized)
}

fn lan_discover(segment_raw: &str) -> Result<String, String> {
    let normalized = lan_normalize_segment(segment_raw)?;
    let tag = cdp_coord_sha_hex(&format!("superagent-lan-segment-v1:{}", normalized));
    let request = format!("SUPERAGENT_LAN_DISCOVER_2:{}", tag);
    let adapters = lan_adapters();
    let results: std::sync::Arc<Mutex<std::collections::HashMap<String, Value>>> =
        std::sync::Arc::new(Mutex::new(std::collections::HashMap::new()));
    let mut handles = Vec::new();
    for (address, netmask, broadcast) in &adapters {
        let results_c = results.clone();
        let tag_c = tag.clone();
        let request_c = request.clone();
        let addr_c = address.clone();
        let mask_c = netmask.clone();
        let bcast_c = broadcast.clone();
        handles.push(std::thread::spawn(move || {
            let socket = match std::net::UdpSocket::bind((addr_c.as_str(), 0)) {
                Ok(s) => s,
                Err(_) => return,
            };
            let _ = socket.set_broadcast(true);
            let _ = socket.set_read_timeout(Some(std::time::Duration::from_millis(200)));
            if socket
                .send_to(request_c.as_bytes(), (bcast_c.as_str(), 17846))
                .is_err()
            {
                return;
            }
            let deadline = std::time::Instant::now() + std::time::Duration::from_millis(1500);
            let mut buf = vec![0u8; 8192];
            while std::time::Instant::now() < deadline {
                let Ok((n, remote)) = socket.recv_from(&mut buf) else {
                    continue;
                };
                let remote_addr = remote.ip().to_string();
                // onLink: same subnet via this adapter mask + private peer.
                let Some(l) = lan_ipv4_value(&addr_c) else { continue };
                let Some(m) = lan_ipv4_value(&mask_c) else { continue };
                let Some(p) = lan_ipv4_value(&remote_addr) else { continue };
                if !lan_private_v4(&remote_addr) || (l & m) != (p & m) {
                    continue;
                }
                let text = String::from_utf8_lossy(&buf[..n]).into_owned();
                let Ok(value) = serde_json::from_str::<Value>(&text) else {
                    continue;
                };
                let valid = value.get("version").and_then(|v| v.as_i64()) == Some(2)
                    && value.get("segmentTag").and_then(|v| v.as_str()) == Some(tag_c.as_str())
                    && value.get("address").and_then(|v| v.as_str()) == Some(remote_addr.as_str())
                    && value
                        .get("port")
                        .and_then(|v| v.as_i64())
                        .map(|p| (1024..=65534).contains(&p))
                        .unwrap_or(false)
                    && value
                        .get("fingerprint")
                        .and_then(|v| v.as_str())
                        .map(|f| f.len() == 64 && f.bytes().all(|b| b.is_ascii_hexdigit() && !(b >= b'A' && b <= b'F')))
                        .unwrap_or(false)
                    && value
                        .get("name")
                        .and_then(|v| v.as_str())
                        .map(|s| s.chars().count() <= 60 && !s.chars().any(|c| (c as u32) < 0x20 || (c as u32) == 0x7f))
                        .unwrap_or(false)
                    && matches!(
                        value.get("platform").and_then(|v| v.as_str()),
                        Some("android" | "windows")
                    )
                    && value
                        .get("appVersion")
                        .map(|v| {
                            v.as_str()
                                .map(|s| {
                                    !s.is_empty()
                                        && s.chars().count() <= 48
                                        && s.bytes()
                                            .all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'+' || b == b'_' || b == b'-')
                                })
                                .unwrap_or(false)
                        })
                        .unwrap_or(true)
                    && value
                        .get("buildCode")
                        .map(|v| {
                            v.as_i64()
                                .map(|c| (1..=1_000_000_000).contains(&c))
                                .unwrap_or(false)
                        })
                        .unwrap_or(true);
                if !valid {
                    continue;
                }
                let mut result = serde_json::json!({
                    "address": remote_addr,
                    "port": value.get("port").cloned().unwrap_or(Value::Null),
                    "name": value.get("name").cloned().unwrap_or(Value::Null),
                    "fingerprint": value.get("fingerprint").cloned().unwrap_or(Value::Null),
                    "platform": value.get("platform").cloned().unwrap_or(Value::Null),
                    "segmentTag": tag_c,
                });
                if let Some(av) = value.get("appVersion").filter(|v| v.is_string()) {
                    result["appVersion"] = av.clone();
                }
                if let Some(bc) = value.get("buildCode").filter(|v| v.is_number()) {
                    result["buildCode"] = bc.clone();
                }
                let key = format!(
                    "{}:{}",
                    result
                        .get("address")
                        .and_then(|v| v.as_str())
                        .unwrap_or(""),
                    result
                        .get("port")
                        .and_then(|v| v.as_i64())
                        .unwrap_or(0)
                );
                results_c.lock().unwrap().insert(key, result);
            }
        }));
    }
    for h in handles {
        let _ = h.join();
    }
    let values: Vec<Value> = results.lock().unwrap().values().cloned().collect();
    Ok(serde_json::to_string_pretty(&Value::Array(values)).unwrap_or_else(|_| "[]".to_string()))
}

fn lan_is_destructive(command: &str) -> bool {
    if command.is_empty() {
        return false;
    }
    let patterns: &[&str] = &[
        r"(?i)rm\s+-rf\s+[\/~]",
        r"(?i)rmdir\s+[\/~]",
        r"(?i)mkfs",
        r"(?i)dd\s+if=",
        r":{ *:.+}",
        r"(?i)chmod\s+-R\s+777",
        r"(?i)(curl|wget).*\|\s*(ba)?sh",
        r"(?i)eval\(",
        r"(?i)base64\s+-(d|-decode).*\|\s*(ba)?sh",
        r"(?i)Invoke-Expression|iex",
        r"(?i)rmdir\s+\/[sS]\s+\/[qQ]\s+[cC]:\\",
        r"(?i)del\s+\/[fF]\s+\/[sS]\s+\/[qQ]\s+[cC]:\\",
        r"(?i)(shutdown|reboot|halt|poweroff)(\s|$)",
        r"(?i)Remove-Item\s+.*-(Recurse|Force)",
        r"(?i)Format-Volume",
        r"(?i)Initialize-Disk",
        r"(?i)Stop-Process\s+.*-Force",
        r"(?i)Stop-Computer",
        r"(?i)(?:^|[;&|`\n]\s*|\$\(\s*)taskkill(?:\.exe)?\s+.*[\/\-]+im\s+(?:bun|node|deno|python\d*|java|go|cargo|rustc)(?:\.exe)?\b",
        r"(?i)(?:^|[;&|`\n]\s*|\$\(\s*)(?:killall|pkill)\s+(?:-9\s+)?(?:-f\s+)?(?:bun|node|deno|python\d*|java|go|cargo|rustc)\b",
        r"(?i)(?:^|[;&|`\n]\s*|\$\(\s*)Stop-Process\s+.*-(?:Name|ProcessName)\s+(?:bun|node|deno|python\d*|java)\b",
    ];
    patterns.iter().any(|p| pl_content_matches(p, command))
}

fn lan_assert_host(host: &str, port: i64, fingerprint: &str) -> Result<(), String> {
    let adapters = lan_adapters();
    if !lan_private_intranet_peer(&adapters, host) {
        return Err(
            "Target must be private IPv4 within the physical adapter's /16 intranet allocation."
                .to_string(),
        );
    }
    if !(1024..=65534).contains(&port) {
        return Err("Invalid port.".to_string());
    }
    let fp_ok = fingerprint.len() == 64
        && fingerprint
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !(b >= b'A' && b <= b'F'));
    if !fp_ok {
        return Err(
            "Provide the complete 64-character fingerprint displayed on the target."
                .to_string(),
        );
    }
    Ok(())
}

pub(crate) fn execute_lan_support(args: &Value) -> (String, bool) {
    let action = rm_arg_string(args, "action");
    if action == "discover" {
        let segment_raw = match args.get("segment") {
            Some(Value::String(s)) => s.clone(),
            Some(Value::Number(n)) => n.to_string(),
            _ => String::new(),
        };
        return match lan_discover(&segment_raw) {
            Ok(json) => (json, false),
            Err(e) => (format!("Network segment discovery rejected: {}", e), false),
        };
    }
    if action == "list" {
        return (crate::lan_android::list(), false);
    }
    let exempt = matches!(
        action.as_str(),
        "close" | "revoke" | "terminal_stop" | "terminal_fleet_stop" | "terminal_fleet_close"
    );
    if yolo_mode() != "full" && !exempt {
        return (
            "Remote LAN support mutation denied: enable Full YOLO locally and obtain target approval."
                .to_string(),
            false,
        );
    }
    let unknown_handle = || "LAN operation rejected: Unknown LAN handle. Pair this laptop again.".to_string();
    let work = (|| -> Result<String, String> {
        match action.as_str() {
            "pair" => {
                let code = rm_arg_string(args, "code");
                if !(code.len() == 8 && code.bytes().all(|b| b.is_ascii_digit())) {
                    return Err("Expected an 8-digit pairing code.".to_string());
                }
                let host = rm_arg_string(args, "host");
                let mut port_invalid = false;
                let port: i64 = match args.get("port") {
                    None | Some(Value::Null) => 17845,
                    Some(Value::Number(n)) => match n.as_i64().filter(|_| n.as_f64().map(|f| f.fract() == 0.0).unwrap_or(false)) {
                        Some(i) => i,
                        None => {
                            port_invalid = true;
                            0
                        }
                    },
                    Some(_) => {
                        port_invalid = true;
                        0
                    }
                };
                if port_invalid {
                    return Err("Invalid port.".to_string());
                }
                let fingerprint = rm_arg_string(args, "fingerprint").to_lowercase();
                lan_assert_host(&host, port, &fingerprint)?;
                let controller = {
                    let value = rm_arg_string(args, "controller");
                    if value.trim().is_empty() {
                        "SuperAgent".to_string()
                    } else {
                        value
                    }
                };
                let segment_tag = match args.get("segment").and_then(|v| v.as_str()) {
                    Some(raw) if !raw.trim().is_empty() => {
                        let normalized = lan_normalize_segment(raw)?;
                        Some(cdp_coord_sha_hex(&format!(
                            "superagent-lan-segment-v1:{}",
                            normalized
                        )))
                    }
                    _ => None,
                };
                crate::lan_android::pair(
                    &host,
                    port as u16,
                    &code,
                    &fingerprint,
                    &controller,
                    segment_tag.as_deref(),
                )
            }
            "exec" => {
                let command = rm_arg_string(args, "command");
                if lan_is_destructive(&command) {
                    return Ok("Denied: potentially destructive remote system command.".to_string());
                }
                Err("Unknown LAN handle. Pair this laptop again.".to_string())
            }
            "terminal_start" => {
                let command = rm_arg_string(args, "command");
                if lan_is_destructive(&command) {
                    return Ok("Denied: potentially destructive remote terminal command.".to_string());
                }
                Err("Unknown LAN handle. Pair this laptop again.".to_string())
            }
            "terminal_input" => {
                let input = rm_arg_string(args, "text");
                if lan_is_destructive(&input) {
                    return Ok("Denied: potentially destructive remote terminal input.".to_string());
                }
                Err("Unknown LAN handle. Pair this laptop again.".to_string())
            }
            "android_shell" => {
                let command = rm_arg_string(args, "command");
                if lan_is_destructive(&command) {
                    return Ok("Denied: potentially destructive remote system command.".to_string());
                }
                Err("Unknown LAN handle. Pair this laptop again.".to_string())
            }
            "open" => crate::lan_android::open_session(&rm_arg_string(args, "deviceId")),
            "close" => crate::lan_android::close_session(&rm_arg_string(args, "deviceId")),
            "revoke" => Ok(crate::lan_android::revoke(&rm_arg_string(args, "deviceId"))),
            "screen" => crate::lan_android::screen(&rm_arg_string(args, "deviceId")),
            "schema" => {
                let known = args
                    .get("knownRevision")
                    .and_then(|v| v.as_i64())
                    .unwrap_or(0);
                crate::lan_android::schema(&rm_arg_string(args, "deviceId"), known)
            }
            "element" => {
                let revision = args
                    .get("revision")
                    .and_then(|v| v.as_i64())
                    .ok_or_else(|| "Invalid UI schema revision.".to_string())?;
                crate::lan_android::element_click(
                    &rm_arg_string(args, "deviceId"),
                    revision,
                    &rm_arg_string(args, "elementId"),
                )
            }
            "input" => crate::lan_android::input(&rm_arg_string(args, "deviceId"), args),
            "terminal_read" | "terminal_stop" => {
                Err("Unknown LAN handle. Pair this laptop again.".to_string())
            }
            "terminal_fleet_open" | "terminal_fleet_close" | "terminal_fleet_start"
            | "terminal_fleet_read" | "terminal_fleet_input" | "terminal_fleet_key"
            | "terminal_fleet_resize" | "terminal_fleet_stop" => {
                Err("Unknown LAN handle. Pair this laptop again.".to_string())
            }
            _ => Ok("Unknown LAN action.".to_string()),
        }
    })();
    match work {
        Ok(s) => (s, false),
        Err(e) => {
            let _ = unknown_handle;
            (format!("LAN operation rejected: {}", e), false)
        }
    }
}

pub(crate) fn execute_request_parent_approval() -> (String, bool) {
    (
        serde_json::json!({
            "decision": "denied",
            "grantedPaths": [],
            "grantedTools": [],
            "grantedShellPatterns": [],
            "requestId": "par_unavailable",
            "message": "No parent approval channel is connected for this execution context; DENIED (fail-closed).",
        })
        .to_string(),
        false,
    )
}

/// TS sshTransferTools.execute port (slice 176): upload/download
/// between the local config/session scratch area and the remote
/// SSH workspace through the native proxy.
pub(crate) fn execute_transfer_ssh_file(req: &TurnRequest, args: &Value) -> (String, bool) {
    let Some(proxy) = crate::ssh_proxy::current_for_workspace(&req.workspace)
        .or_else(crate::ssh_proxy::current_any)
    else {
        return (
            "Error: This tool is only available when connected to an SSH workspace.".to_string(),
            false,
        );
    };
    let action = rm_arg_string(args, "action");
    let raw_local = rm_arg_string(args, "localPath");
    let raw_remote = rm_arg_string(args, "remotePath");
    if raw_local.is_empty() || raw_remote.is_empty() {
        return (
            "Error: Missing required parameters: localPath and remotePath.".to_string(),
            false,
        );
    }
    // Resolve + validate local path (TS: ~ expansion, session dir or
    // cwd relative, must sit under config root or session dir, and
    // never model-config.json).
    let expanded_local = if let Some(rest) = raw_local.strip_prefix('~') {
        let home = crate::host::home_dir().to_string_lossy().replace('\\', "/");
        format!("{home}{}", rest.replace('\\', "/"))
    } else {
        raw_local.clone()
    };
    let session_dir: Option<String> = std::env::var("SUPERAGENT_SESSION_PATH")
        .ok()
        .and_then(|p| {
            let resolved = crate::host::resolve_path(&p);
            resolved.rsplit_once('/').map(|(dir, _)| dir.to_string())
        });
    let is_absolute = Path::new(&expanded_local).is_absolute()
        || expanded_local.starts_with('/')
        || (expanded_local.len() >= 2 && expanded_local.as_bytes()[1] == b':');
    let resolved_local = if is_absolute {
        crate::host::resolve_path(&expanded_local)
    } else if let Some(dir) = &session_dir {
        crate::host::resolve_path(&format!("{dir}/{}", expanded_local.replace('\\', "/")))
    } else {
        crate::host::resolve_path(&expanded_local)
    };
    let root_config = crate::host::current_config().config_dir.replace('\\', "/");
    let norm = |s: &str| s.replace('\\', "/").to_lowercase();
    let is_under_root = norm(&resolved_local).starts_with(&norm(&root_config));
    let is_under_session = session_dir
        .as_ref()
        .map(|dir| norm(&resolved_local).starts_with(&norm(dir)))
        .unwrap_or(false);
    let is_model_config =
        norm(&resolved_local) == norm(&format!("{root_config}/model-config.json"));
    if (!is_under_root && !is_under_session) || is_model_config {
        return (
            format!(
                "Error: Access denied. localPath must be within the local session history or scratch directory, and cannot target model-config.json. Got: {resolved_local}"
            ),
            false,
        );
    }
    let result: Result<String, String> = (|| {
        if action == "upload" {
            let bytes = std::fs::read(&resolved_local)
                .map_err(|_| format!("Local file does not exist at {resolved_local}"))?;
            proxy.write_bytes(&raw_remote, &bytes)?;
            Ok(format!(
                "Successfully uploaded local file {resolved_local} to remote {raw_remote}"
            ))
        } else {
            let bytes = proxy.read_bytes(&raw_remote)?;
            if let Some(parent) = Path::new(&resolved_local).parent() {
                std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
            }
            std::fs::write(&resolved_local, &bytes).map_err(|e| e.to_string())?;
            Ok(format!(
                "Successfully downloaded remote file {raw_remote} to local {resolved_local}"
            ))
        }
    })();
    match result {
        Ok(msg) => (msg, false),
        Err(e) => {
            if e.starts_with("Local file does not exist") {
                (format!("Error: {e}"), false)
            } else {
                (format!("Error transferring file: {e}"), false)
            }
        }
    }
}

pub(crate) fn execute_android_cli(req: &TurnRequest, args: &Value) -> (String, bool) {
    let sub = rm_arg_string(args, "command");
    let exe: String = if cfg!(windows) {
        let user_profile = std::env::var("USERPROFILE")
            .or_else(|_| std::env::var("HOMEPATH"))
            .unwrap_or_else(|_| "C:\\Users\\USER".to_string());
        let candidate = Path::new(&user_profile)
            .join("AppData")
            .join("AndroidCLI")
            .join("android.exe");
        if candidate.is_file() {
            candidate.to_string_lossy().replace('\\', "/")
        } else {
            "android".to_string()
        }
    } else {
        let home = std::env::var("HOME").unwrap_or_default();
        let candidate = Path::new(&home).join(".android-cli/bin/android");
        if candidate.is_file() {
            candidate.to_string_lossy().replace('\\', "/")
        } else {
            "android".to_string()
        }
    };
    let words = pl_split_shell_words(&sub);
    let mut cmd = hidden_command(&exe);
    cmd.args(&words)
        .current_dir(&req.workspace)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());
    match cmd.output() {
        Ok(out) => {
            let stdout_s = String::from_utf8_lossy(&out.stdout).into_owned();
            let stderr_s = String::from_utf8_lossy(&out.stderr).into_owned();
            let combined = format!("{}{}", stdout_s, stderr_s);
            if out.status.success() {
                let trimmed = combined.trim().to_string();
                if trimmed.is_empty() {
                    ("(no output)".to_string(), false)
                } else {
                    (trimmed, false)
                }
            } else {
                let code = out.status.code().unwrap_or(-1);
                let detail: String = stderr_s
                    .chars()
                    .rev()
                    .take(600)
                    .collect::<String>()
                    .chars()
                    .rev()
                    .collect();
                (
                    format!(
                        "Android CLI error: Command failed with exit code {}: {}",
                        code,
                        detail.trim()
                    ),
                    false,
                )
            }
        }
        Err(e) => (format!("Android CLI error: {}", e), false),
    }
}

