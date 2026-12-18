// Misc host-tail family: model-config loading, path segments,
// project-path normalization, team binding, ISO-8601 helpers,
// plugin consts, remote-service/muse readiness probes and the
// no-browser-control stub executor.
use std::path::Path;

use serde_json::Value;

use crate::browser_tools::NO_BROWSER_CONTROL_CONNECTION_MSG;
use crate::host::{current_config, resolve_path, state, TurnRequest};
use crate::remember_tools::rm_arg_string;

pub(crate) fn load_model_config_json() -> Value {
    let text = std::fs::read_to_string(
        Path::new(&current_config().config_dir).join("model-config.json"),
    )
    .unwrap_or_default();
    serde_json::from_str(&text).unwrap_or(Value::Null)
}

pub(crate) fn path_parent_segment(path: &str) -> Option<String> {
    match path.rfind('/') {
        Some(idx) if idx > 0 => Some(path[..idx].to_string()),
        _ => None,
    }
}

pub(crate) fn path_last_segment(path: &str) -> String {
    path.rsplit('/')
        .next()
        .unwrap_or("")
        .to_string()
}

/// Port of getNormalizedProjectPath (helpers.ts): resolve git worktree paths
/// back to the main repository root; output is "/" separated.
fn normalized_project_path_slashed(cwd: &str) -> String {
    let target = resolve_path(cwd);
    let target = target.trim_end_matches('/').to_string();
    let target = if target.is_empty() { "/".to_string() } else { target };
    let mut current = target.clone();
    loop {
        let git_path = format!("{current}/.git");
        match std::fs::metadata(&git_path) {
            Ok(meta) if meta.is_dir() => {
                let segs: Vec<&str> = current.split('/').collect();
                if segs.len() >= 2 && segs[segs.len() - 2] == ".worktrees" {
                    return segs[..segs.len() - 2].join("/");
                }
                return current;
            }
            Ok(meta) if meta.is_file() => {
                if let Ok(content) = std::fs::read_to_string(&git_path) {
                    let lower = content.to_lowercase();
                    if let Some(pos) = lower.find("gitdir:") {
                        let raw = content[pos + "gitdir:".len()..]
                            .lines()
                            .next()
                            .unwrap_or("")
                            .trim()
                            .to_string();
                        let joined = if raw.starts_with('/')
                            || (raw.len() > 1 && raw.as_bytes()[1] == b':')
                        {
                            raw
                        } else {
                            format!("{current}/{raw}")
                        };
                        let git_dir = resolve_path(&joined);
                        if let Some(idx) = git_dir.find(".git/worktrees") {
                            let main_git = &git_dir[..idx + 5];
                            return path_parent_segment(main_git)
                                .unwrap_or_else(|| target.clone());
                        }
                    }
                }
                // File without a worktree link: keep walking up (TS semantics).
            }
            _ => {}
        }
        match path_parent_segment(&current) {
            Some(parent) if parent != current => current = parent,
            _ => return target,
        }
    }
}

/// TS `getNormalizedProjectPath` returns `path.resolve` output: OS-native
/// separators on Windows. Internal traversal stays slash-based; only the
/// public result is converted to match persisted TS project paths.
pub(crate) fn normalized_project_path(cwd: &str) -> String {
    let path = normalized_project_path_slashed(cwd);
    #[cfg(windows)]
    {
        path.replace('/', "\\")
    }
    #[cfg(not(windows))]
    {
        path
    }
}

pub(crate) fn session_team_binding(session_id: &str) -> Option<String> {
    state()
        .lock()
        .unwrap()
        .session_teams
        .iter()
        .find(|(s, _)| s == session_id)
        .map(|(_, t)| t.clone())
}

pub(crate) fn team_actor_session_team(req: &TurnRequest) -> Option<String> {
    match &req.subagent {
        Some(sub) => sub.team_id.clone(),
        None => session_team_binding(&req.session_id),
    }
}

// ─── Team Coordination Layer (teams.db) ─────────────────────────────────────

pub(crate) fn iso_from_ms(ms: i64) -> String {
    let days = ms.div_euclid(86_400_000);
    let rem = ms.rem_euclid(86_400_000);
    let (hour, minute, second) = (rem / 3_600_000, (rem % 3_600_000) / 60_000, (rem % 60_000) / 1000);
    let millis = rem % 1000;
    // civil_from_days (Hinnant)
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if m <= 2 { y + 1 } else { y };
    format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z",
        year, m, d, hour, minute, second, millis
    )
}

pub(crate) fn iso_parse_ms(s: &str) -> Option<i64> {
    let s = s.trim();
    let (date_part, time_part) = match s.find(['T', ' ']) {
        Some(idx) => (&s[..idx], Some(&s[idx + 1..])),
        None => (s, None),
    };
    let mut dparts = date_part.split('-');
    let year: i64 = dparts.next()?.parse().ok()?;
    let month: i64 = dparts.next()?.parse().ok()?;
    let day: i64 = dparts.next()?.parse().ok()?;
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }
    // days_from_civil (Hinnant)
    let y_adj = if month <= 2 { year - 1 } else { year };
    let era = if y_adj >= 0 { y_adj } else { y_adj - 399 } / 400;
    let yoe = y_adj - era * 400;
    let mp = if month > 2 { month - 3 } else { month + 9 };
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    let mut ms = days * 86_400_000;
    let mut offset_ms: i64 = 0;
    if let Some(tp) = time_part {
        if tp.len() < 5 {
            return None;
        }
        let digits_end = tp
            .find(['Z', 'z', '+', '-'])
            .unwrap_or(tp.len());
        let clock = &tp[..digits_end];
        let zone = &tp[digits_end..];
        let mut cparts = clock.split(':');
        let hh: i64 = cparts.next()?.parse().ok()?;
        let mm: i64 = cparts.next().unwrap_or("0").parse().ok()?;
        let sec_raw = cparts.next().unwrap_or("0");
        let (sec_s, frac_s) = match sec_raw.split_once('.') {
            Some((a, b)) => (a, b),
            None => (sec_raw, ""),
        };
        let ss: i64 = if sec_s.is_empty() { 0 } else { sec_s.parse().ok()? };
        let frac_ms: i64 = if frac_s.is_empty() {
            0
        } else {
            let mut digits: String = frac_s.chars().take(3).collect();
            while digits.len() < 3 {
                digits.push('0');
            }
            digits.parse().unwrap_or(0)
        };
        ms += ((hh * 60 + mm) * 60 + ss) * 1000 + frac_ms;
        if zone.starts_with('+') || zone.starts_with('-') {
            let sign = if zone.starts_with('-') { -1 } else { 1 };
            let zbody = &zone[1..];
            let (zh_s, zm_s) = match zbody.split_once(':') {
                Some((a, b)) => (a, b),
                None => {
                    if zbody.len() >= 4 {
                        (&zbody[..zbody.len() - 2], &zbody[zbody.len() - 2..])
                    } else {
                        (zbody, "0")
                    }
                }
            };
            let zh: i64 = zh_s.parse().unwrap_or(0);
            let zm: i64 = zm_s.parse().unwrap_or(0);
            offset_ms = sign * (zh * 60 + zm) * 60_000;
        }
    }
    Some(ms - offset_ms)
}

pub(crate) fn iso_canonical(s: &str) -> Option<String> {
    iso_parse_ms(s).map(iso_from_ms)
}

pub(crate) fn sha256_hex(text: &str) -> String {
    use sha2::{Digest, Sha256};
    let digest = Sha256::digest(text.as_bytes());
    digest.iter().map(|b| format!("{b:02x}")).collect()
}

pub(crate) fn execute_get_remote_service_status(args: &Value) -> (String, bool) {
    let service_raw = rm_arg_string(args, "service").to_lowercase();
    let service = match service_raw.trim() {
        "tunnel" => "tunnel",
        "mcp" => "mcp",
        "telegram" => "telegram",
        _ => "all",
    };
    let detailed = args.get("detailed") != Some(&Value::Bool(false));
    // Client MCP servers from live slice sessions (tunnel servers: none in slice).
    let client_servers: Vec<Value> = {
        let guard = state().lock().unwrap();
        guard
            .mcp_sessions
            .iter()
            .map(|arc| {
                let session = arc.lock().unwrap();
                let tool_names: Vec<Value> = session
                    .tools
                    .iter()
                    .filter_map(|t| t.get("name").and_then(|v| v.as_str()).map(|s| Value::String(s.to_string())))
                    .collect();
                serde_json::json!({
                    "name": session.name,
                    "status": "connected",
                    "toolCount": session.tools.len(),
                    "tools": tool_names,
                })
            })
            .collect()
    };
    let client_count = client_servers.len();
    let mcp_active = client_count > 0;
    let any_active = mcp_active;
    let include_tunnel = service == "all" || service == "tunnel";
    let include_mcp = service == "all" || service == "mcp";
    let include_telegram = service == "all" || service == "telegram";
    let mut lines: Vec<String> = Vec::new();
    lines.push("Remote Services Status Overview:".to_string());
    lines.push(format!(
        "Overall state: {}",
        if any_active {
            "ACTIVE (one or more services online)"
        } else {
            "INACTIVE (no active services)"
        }
    ));
    if include_tunnel {
        lines.push(String::new());
        lines.push("[1] Muse Tunnel (/muse tunnel):".to_string());
        lines.push("- Status: INACTIVE".to_string());
        lines.push("- Verified Muse tunnel process: INACTIVE".to_string());
        lines.push("- Endpoint protocol probe: NOT PERFORMED (non-invasive status check)".to_string());
        lines.push("- Muse authenticated session: NO".to_string());
        lines.push("- Running Muse WebSocket tunnels: 0".to_string());
        lines.push("- Muse Watcher: INACTIVE".to_string());
    }
    if include_mcp {
        lines.push(String::new());
        lines.push("[2] MCP (Model Context Protocol):".to_string());
        lines.push(format!(
            "- Status: {}",
            if mcp_active { "ACTIVE" } else { "INACTIVE" }
        ));
        lines.push("- Exposed MCP tunnel servers: 0".to_string());
        lines.push(format!(
            "- Connected client MCP servers: {}",
            client_count
        ));
        for cs in &client_servers {
            let name = cs.get("name").and_then(|v| v.as_str()).unwrap_or("");
            let status = cs.get("status").and_then(|v| v.as_str()).unwrap_or("");
            let tool_count = cs.get("toolCount").and_then(|v| v.as_i64()).unwrap_or(0);
            lines.push(format!(
                "  - Client [{}]: Status: {} ({} tools)",
                name, status, tool_count
            ));
            if detailed {
                if let Some(tools) = cs.get("tools").and_then(|v| v.as_array()) {
                    if !tools.is_empty() {
                        let joined = tools
                            .iter()
                            .filter_map(|t| t.as_str())
                            .collect::<Vec<_>>()
                            .join(", ");
                        lines.push(format!("    Tools: {}", joined));
                    }
                }
            }
        }
    }
    if include_telegram {
        lines.push(String::new());
        lines.push("[3] Telegram:".to_string());
        lines.push("- Status: INACTIVE".to_string());
        lines.push("- Muse Telegram Watcher: INACTIVE".to_string());
        lines.push("- Telegram Fallback Transport: INACTIVE".to_string());
        lines.push("- Gateway Telegram: DISABLED (Configured: NO)".to_string());
    }
    (lines.join("\n"), false)
}

pub(crate) fn execute_get_muse_direct_chat_readiness(args: &Value) -> (String, bool) {
    let detailed = args.get("detailed") != Some(&Value::Bool(false));
    let details: Vec<String> = vec![
        "Muse watcher is not running.".to_string(),
        "Active transport is unknown; direct chat requires websocket.".to_string(),
        "Muse websocket is not currently connected.".to_string(),
    ];
    let reason = details.first().cloned().unwrap_or_else(|| "not_ready".to_string());
    let mut payload = serde_json::json!({
        "ready": false,
        "reason": reason,
        "transport": Value::Null,
        "watcherActive": false,
        "watcherConnected": false,
        "replyCorrelationSupported": false,
    });
    if detailed {
        if let Some(obj) = payload.as_object_mut() {
            obj.insert(
                "details".to_string(),
                Value::Array(details.iter().cloned().map(Value::String).collect()),
            );
            obj.insert(
                "nextSteps".to_string(),
                Value::Array(
                    [
                        "Start the Muse watcher / tunnel.",
                        "Switch the watcher to the websocket transport.",
                        "Connect the Muse client to the websocket bridge.",
                    ]
                    .iter()
                    .map(|s| Value::String(s.to_string()))
                    .collect(),
                ),
            );
        }
    }
    (
        serde_json::to_string_pretty(&payload).unwrap_or_else(|_| "{}".to_string()),
        false,
    )
}

pub(crate) const PLUGIN_SCHEMA_V2: &str = "superagent.plugin/2";
pub(crate) const PLUGIN_DEFAULT_TIMEOUT_MS: i64 = 600_000;
pub(crate) const PLUGIN_KNOWN_EVENTS: &[&str] = &[
    "pre_tool", "post_tool", "pre_command", "post_command", "tool.pre", "tool.post",
    "command.pre", "command.post", "session.start", "turn.start", "turn.end",
    "subagent.spawn", "prompt.build",
];
pub(crate) const PLUGIN_KNOWN_PROMPT_SLOTS: &[&str] = &[
    "core.rules", "task.guidance", "domain.scope", "tools.hints", "subagent.*", "response.format",
];
pub(crate) const PLUGIN_KINDS: &[&str] = &[
    "tool", "command", "event", "prompt", "skill", "provider", "channel", "http", "ui",
];

pub(crate) fn execute_no_browser_control() -> (String, bool) {
    (
        NO_BROWSER_CONTROL_CONNECTION_MSG.to_string(),
        false,
    )
}
