// Misc host-tail family: model-config loading, path segments,
// project-path normalization, team binding, ISO-8601 helpers,
// plugin consts, remote-service/muse readiness probes and the
// no-browser-control stub executor.
use std::path::{Path, PathBuf};

use serde_json::Value;

use crate::browser_tools::NO_BROWSER_CONTROL_CONNECTION_MSG;
use crate::host::{current_config, now_ms_i64, resolve_path, state, TurnRequest};
use crate::remember_tools::rm_arg_string;

fn config_backup_paths(config_path: &Path) -> Vec<PathBuf> {
    let Some(dir) = config_path.parent() else {
        return Vec::new();
    };
    let Some(base) = config_path.file_name().and_then(|n| n.to_str()) else {
        return Vec::new();
    };
    let corrupt_prefix = format!("{base}.corrupt-");
    let bak_name = format!("{base}.bak");
    let Ok(rd) = std::fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut candidates: Vec<(u128, PathBuf)> = rd
        .filter_map(|entry| entry.ok())
        .filter_map(|entry| {
            let name = entry.file_name().to_string_lossy().to_string();
            if !name.starts_with(&corrupt_prefix) && name != bak_name {
                return None;
            }
            let mtime = entry
                .metadata()
                .ok()
                .and_then(|m| m.modified().ok())
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_nanos())
                .unwrap_or(0);
            Some((mtime, entry.path()))
        })
        .collect();
    candidates.sort_by(|a, b| b.0.cmp(&a.0));
    candidates.into_iter().map(|(_, path)| path).collect()
}

fn read_json_config(path: &Path) -> Option<Value> {
    let raw = std::fs::read_to_string(path).ok()?;
    let cleaned = raw.strip_prefix('\u{feff}').unwrap_or(&raw);
    serde_json::from_str::<Value>(cleaned).ok()
}

fn recover_config_from_backups(config_path: &Path) -> Option<Value> {
    for candidate in config_backup_paths(config_path) {
        let Some(parsed) = read_json_config(&candidate) else {
            continue;
        };
        if parsed
            .get("providers")
            .and_then(|v| v.as_array())
            .map(|arr| !arr.is_empty())
            .unwrap_or(false)
        {
            return Some(parsed);
        }
    }
    None
}

fn recover_providers_from_backups(config_path: &Path) -> Option<Vec<Value>> {
    for candidate in config_backup_paths(config_path) {
        let Some(parsed) = read_json_config(&candidate) else {
            continue;
        };
        let Some(providers) = parsed.get("providers").and_then(|v| v.as_array()) else {
            continue;
        };
        if providers.is_empty() {
            continue;
        }
        let has_key = providers.iter().any(|p| {
            p.get("apiKey")
                .and_then(|v| v.as_str())
                .map(|s| !s.trim().is_empty())
                .unwrap_or(false)
        });
        if has_key {
            return Some(providers.clone());
        }
    }
    None
}

fn prune_corrupt_config_backups(config_path: &Path, max_keep: usize) {
    let Some(dir) = config_path.parent() else {
        return;
    };
    let Some(base) = config_path.file_name().and_then(|n| n.to_str()) else {
        return;
    };
    let corrupt_prefix = format!("{base}.corrupt-");
    let Ok(rd) = std::fs::read_dir(dir) else {
        return;
    };
    let mut corrupt: Vec<(u128, PathBuf)> = rd
        .filter_map(|entry| entry.ok())
        .filter_map(|entry| {
            let name = entry.file_name().to_string_lossy().to_string();
            if !name.starts_with(&corrupt_prefix) {
                return None;
            }
            let mtime = entry
                .metadata()
                .ok()
                .and_then(|m| m.modified().ok())
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_nanos())
                .unwrap_or(0);
            Some((mtime, entry.path()))
        })
        .collect();
    corrupt.sort_by(|a, b| b.0.cmp(&a.0));
    for (_, path) in corrupt.into_iter().skip(max_keep) {
        let _ = std::fs::remove_file(path);
    }
}

fn backup_corrupt_config(config_path: &Path, raw: &str) {
    let Some(dir) = config_path.parent() else {
        return;
    };
    let Some(base) = config_path.file_name().and_then(|n| n.to_str()) else {
        return;
    };
    let _ = std::fs::create_dir_all(dir);
    let stamp = now_ms_i64();
    let mut backup = dir.join(format!("{base}.corrupt-{stamp}"));
    let mut suffix = 0usize;
    while backup.exists() {
        suffix += 1;
        backup = dir.join(format!("{base}.corrupt-{stamp}-{suffix}"));
    }
    if std::fs::write(&backup, raw).is_ok() {
        prune_corrupt_config_backups(config_path, 5);
    }
}

fn ensure_protocol(url: &str) -> String {
    let trimmed = url.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    if let Some(pos) = trimmed.find("://") {
        let scheme = &trimmed[..pos];
        if !scheme.is_empty()
            && scheme.chars().next().map(|c| c.is_ascii_alphabetic()).unwrap_or(false)
            && scheme
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '.' | '-'))
        {
            return trimmed.to_string();
        }
    }
    let lower = trimmed.to_lowercase();
    let is_local = ["localhost", "127.0.0.1", "0.0.0.0"].iter().any(|host| {
        lower == *host
            || lower
                .strip_prefix(host)
                .map(|rest| {
                    rest.starts_with('/')
                        || (rest.starts_with(':') && {
                            let digits = rest[1..].trim_start_matches(|c: char| c.is_ascii_digit());
                            let had_digits = digits.len() < rest.len() - 1;
                            had_digits && (digits.is_empty() || digits.starts_with('/'))
                        })
                })
                .unwrap_or(false)
    });
    if is_local {
        format!("http://{trimmed}")
    } else {
        format!("https://{trimmed}")
    }
}

fn restore_empty_provider_keys(config_path: &Path, cfg: &mut Value) -> bool {
    let Some(providers) = cfg.get("providers").and_then(|v| v.as_array()) else {
        return false;
    };
    if providers.is_empty() {
        return false;
    }
    let has_any_key = providers.iter().any(|p| {
        p.get("apiKey")
            .and_then(|v| v.as_str())
            .map(|s| !s.trim().is_empty())
            .unwrap_or(false)
    });
    if has_any_key {
        return false;
    }
    let Some(recovered) = recover_providers_from_backups(config_path) else {
        return false;
    };
    let keys: std::collections::HashMap<String, String> = recovered
        .iter()
        .filter_map(|p| {
            let id = p.get("id").and_then(|v| v.as_str())?.to_string();
            let key = p.get("apiKey").and_then(|v| v.as_str())?;
            if key.trim().is_empty() || key.starts_with("enc:v1:") {
                return None;
            }
            Some((id, key.to_string()))
        })
        .collect();
    if keys.is_empty() {
        return false;
    }
    let mut restored = 0usize;
    if let Some(arr) = cfg.get_mut("providers").and_then(|v| v.as_array_mut()) {
        for p in arr {
            let id = p.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string();
            let empty = p
                .get("apiKey")
                .and_then(|v| v.as_str())
                .map(|s| s.trim().is_empty())
                .unwrap_or(true);
            if empty {
                if let Some(key) = keys.get(&id) {
                    if let Some(obj) = p.as_object_mut() {
                        obj.insert("apiKey".to_string(), Value::String(key.clone()));
                        restored += 1;
                    }
                }
            }
        }
    }
    restored > 0
}

fn repair_provider_base_urls(cfg: &mut Value) -> bool {
    let Some(providers) = cfg.get_mut("providers").and_then(|v| v.as_array_mut()) else {
        return false;
    };
    let mut repaired = false;
    for p in providers {
        let Some(url) = p.get("baseUrl").and_then(|v| v.as_str()).map(|s| s.to_string()) else {
            continue;
        };
        if url.trim().is_empty() {
            continue;
        }
        let normalized = ensure_protocol(&url);
        if normalized != url {
            if let Some(obj) = p.as_object_mut() {
                obj.insert("baseUrl".to_string(), Value::String(normalized));
                repaired = true;
            }
        }
    }
    repaired
}

fn default_model_config() -> Value {
    serde_json::json!({
        "settings": {
            "concurrencyLimit": 0,
            "rateLimitRpm": 60,
            "rateLimitCapacity": 60,
            "disableStreaming": false,
            "contextWindowLimit": 0,
            "contextWorkingLimit": 0,
            "promptContextBudget": 8000,
            "timeContextEnabled": true,
            "rememberAutoRecall": true,
            "rememberAutoRecallMaxEntries": 4,
            "rememberAutoRecallMaxChars": 2400,
            "rememberAutoSummarize": true,
            "maxIterations": 0,
            "simpleTaskFileThreshold": 3,
            "simpleTaskKeywords": ["lanjut", "coba", "go ahead", "proceed", "try", "run", "execute", "ok", "yes", "y"],
            "maxProcsVisible": 3,
            "maxSubagentsVisible": 3,
            "forcePromptBasedToolCalling": false,
            "hideTimeline": true,
            "hideMcpActivity": true,
            "teamCoordination": true,
            "teamLeaseMs": 600000,
            "teamMaxMembers": 6,
            "enableAdvisor": true,
            "advisorWarningThreshold": 3,
            "advisorPauseThreshold": 5,
            "advisorErrorThreshold": 5,
            "advisorAdaptiveScaling": true,
            "advisorPatternMemory": true,
            "advisorReadRepeatWindow": 4,
            "skipStartupPrompt": false
        },
        "trustedDirectories": [],
        "providers": [
            {"id": "default-anthropic", "name": "Default Anthropic", "provider": "anthropic", "apiKey": "", "baseUrl": ""},
            {"id": "default-openai", "name": "Default OpenAI", "provider": "openai", "apiKey": "", "baseUrl": ""}
        ],
        "presets": {
            "single": [{
                "id": "default-single",
                "name": "Default Single-Agent Setup",
                "description": "Standard single-agent setup using Claude Sonnet and GPT-4o-mini",
                "rememberLLMConsolidation": true,
                "models": {
                    "superagent": {"providerProfileId": "default-anthropic", "model": "claude-3-5-sonnet-20241022"},
                    "subagentDefault": {"providerProfileId": "default-openai", "model": "gpt-4o-mini"},
                    "subagentDetails": {}
                }
            }]
        },
        "activePresetId": {"single": "default-single"}
    })
}

fn repair_model_config_schema(cfg: &mut Value) -> bool {
    let mut repaired = false;
    // Fold legacy presets.multi into presets.single and drop the retired key.
    if let Some(presets) = cfg.get_mut("presets").and_then(|v| v.as_object_mut()) {
        let legacy = presets.remove("multi");
        if legacy.is_some() {
            repaired = true;
        }
        let has_single = presets
            .get("single")
            .and_then(|v| v.as_array())
            .map(|a| !a.is_empty())
            .unwrap_or(false);
        if !has_single {
            if let Some(legacy_arr) = legacy.as_ref().and_then(|v| v.as_array()) {
                if !legacy_arr.is_empty() {
                    let mapped: Vec<Value> = legacy_arr
                        .iter()
                        .map(|preset| {
                            let models = preset.get("models").cloned().unwrap_or_else(|| serde_json::json!({}));
                            let main = models
                                .get("superagent")
                                .cloned()
                                .or_else(|| models.get("master").cloned())
                                .unwrap_or_else(|| serde_json::json!({}));
                            let sub_default = models
                                .get("subagentDefault")
                                .cloned()
                                .unwrap_or_else(|| serde_json::json!({}));
                            let sub_details = models
                                .get("subagentDetails")
                                .cloned()
                                .unwrap_or_else(|| serde_json::json!({}));
                            serde_json::json!({
                                "id": preset.get("id").cloned().unwrap_or(Value::Null),
                                "name": preset.get("name").cloned().unwrap_or(Value::Null),
                                "description": preset.get("description").cloned().unwrap_or(Value::Null),
                                "models": {
                                    "superagent": main,
                                    "subagentDefault": sub_default,
                                    "subagentDetails": sub_details
                                }
                            })
                        })
                        .collect();
                    presets.insert("single".to_string(), Value::Array(mapped));
                    repaired = true;
                }
            }
        }
    }
    let default_presets = default_model_config()["presets"].clone();
    let has_single = cfg
        .pointer("/presets/single")
        .and_then(|v| v.as_array())
        .map(|a| !a.is_empty())
        .unwrap_or(false);
    if !has_single {
        if let Some(obj) = cfg.as_object_mut() {
            obj.insert("presets".to_string(), default_presets);
            repaired = true;
        }
    }
    // Normalize activePresetId (legacy string / multi key) and ensure single.
    let active = cfg.get("activePresetId").cloned();
    match active {
        Some(Value::String(s)) => {
            if let Some(obj) = cfg.as_object_mut() {
                obj.insert("activePresetId".to_string(), serde_json::json!({"single": s}));
                repaired = true;
            }
        }
        Some(Value::Object(mut obj)) => {
            let legacy_multi = obj.remove("multi");
            let mut changed = legacy_multi.is_some();
            if !obj.get("single").map(|v| v.is_string()).unwrap_or(false) {
                if let Some(s) = legacy_multi.as_ref().and_then(|v| v.as_str()) {
                    obj.insert("single".to_string(), serde_json::json!(s));
                    changed = true;
                }
            }
            if changed {
                if let Some(top) = cfg.as_object_mut() {
                    top.insert("activePresetId".to_string(), Value::Object(obj));
                    repaired = true;
                }
            }
        }
        _ => {}
    }
    let has_active = cfg
        .pointer("/activePresetId/single")
        .and_then(|v| v.as_str())
        .map(|s| !s.is_empty())
        .unwrap_or(false);
    if !has_active {
        if let Some(obj) = cfg.as_object_mut() {
            obj.insert(
                "activePresetId".to_string(),
                default_model_config()["activePresetId"].clone(),
            );
            repaired = true;
        }
    }
    // Repair stale providerProfileId references in single presets.
    let provider_ids: Vec<String> = cfg
        .get("providers")
        .and_then(|v| v.as_array())
        .map(|a| {
            a.iter()
                .filter_map(|p| p.get("id").and_then(|v| v.as_str()).map(str::to_string))
                .collect()
        })
        .unwrap_or_default();
    let fallback_id: Option<String> = cfg
        .get("providers")
        .and_then(|v| v.as_array())
        .and_then(|a| {
            a.iter()
                .find(|p| {
                    p.get("apiKey")
                        .and_then(|v| v.as_str())
                        .map(|s| !s.trim().is_empty())
                        .unwrap_or(false)
                })
                .or_else(|| a.first())
        })
        .and_then(|p| p.get("id").and_then(|v| v.as_str()).map(str::to_string));
    if let (Some(fallback), Some(presets)) = (
        fallback_id,
        cfg.get_mut("presets")
            .and_then(|v| v.get_mut("single"))
            .and_then(|v| v.as_array_mut()),
    ) {
        for preset in presets {
            let Some(models) = preset.get_mut("models").and_then(|v| v.as_object_mut()) else {
                continue;
            };
            for tier in ["superagent", "subagentDefault"] {
                if let Some(entry) = models.get_mut(tier).and_then(|v| v.as_object_mut()) {
                    let invalid = entry
                        .get("providerProfileId")
                        .and_then(|v| v.as_str())
                        .map(|id| !provider_ids.contains(&id.to_string()))
                        .unwrap_or(false);
                    if invalid {
                        entry.insert(
                            "providerProfileId".to_string(),
                            Value::String(fallback.clone()),
                        );
                        repaired = true;
                    }
                }
            }
            if let Some(details) = models.get_mut("subagentDetails").and_then(|v| v.as_object_mut()) {
                for (_, entry) in details.iter_mut() {
                    if let Some(entry) = entry.as_object_mut() {
                        let invalid = entry
                            .get("providerProfileId")
                            .and_then(|v| v.as_str())
                            .map(|id| !provider_ids.contains(&id.to_string()))
                            .unwrap_or(false);
                        if invalid {
                            entry.insert(
                                "providerProfileId".to_string(),
                                Value::String(fallback.clone()),
                            );
                            repaired = true;
                        }
                    }
                }
            }
        }
    }
    repaired
}

pub(crate) fn load_model_config_json() -> Value {
    let config_path = Path::new(&current_config().config_dir).join("model-config.json");
    let write_pretty = |value: &Value| {
        if let Some(parent) = config_path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        if let Ok(text) = serde_json::to_string_pretty(value) {
            let _ = std::fs::write(&config_path, format!("{text}\n"));
        }
    };
    let Ok(raw) = std::fs::read_to_string(&config_path) else {
        if let Some(recovered) = recover_config_from_backups(&config_path) {
            return recovered;
        }
        let default = default_model_config();
        write_pretty(&default);
        return default;
    };
    let cleaned = raw.strip_prefix('\u{feff}').unwrap_or(&raw);
    let parsed = serde_json::from_str::<Value>(cleaned).ok();
    match parsed {
        Some(mut parsed) if parsed.is_object() => {
            if parsed.get("providers").map(|v| v.is_array()).unwrap_or(false) {
                let restored = restore_empty_provider_keys(&config_path, &mut parsed);
                let repaired = repair_provider_base_urls(&mut parsed);
                let schema_repaired = repair_model_config_schema(&mut parsed);
                if restored || repaired || schema_repaired {
                    write_pretty(&parsed);
                }
                return parsed;
            }
            backup_corrupt_config(&config_path, &raw);
            let mut fallback = default_model_config();
            if let Some(obj) = fallback.as_object_mut() {
                if let Some(parsed_obj) = parsed.as_object() {
                    for (key, value) in parsed_obj {
                        if key != "providers" {
                            obj.insert(key.clone(), value.clone());
                        }
                    }
                }
            }
            if let Some(providers) = recover_providers_from_backups(&config_path) {
                if let Some(obj) = fallback.as_object_mut() {
                    obj.insert("providers".to_string(), Value::Array(providers));
                }
            }
            repair_model_config_schema(&mut fallback);
            write_pretty(&fallback);
            fallback
        }
        _ => {
            backup_corrupt_config(&config_path, &raw);
            if let Some(recovered) = recover_config_from_backups(&config_path) {
                return recovered;
            }
            let default = default_model_config();
            write_pretty(&default);
            default
        }
    }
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

#[allow(dead_code)]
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

#[allow(dead_code)]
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
    let tunnel_servers = crate::mcp_anchor::active_tunnel_servers();
    let tunnel_count = tunnel_servers.len();
    let mcp_active = client_count > 0 || tunnel_count > 0;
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
        lines.push(format!("- Exposed MCP tunnel servers: {tunnel_count}"));
        for ts in &tunnel_servers {
            lines.push(format!(
                "  - Tunnel [port {}]: {} (PID {})",
                ts.get("port").and_then(|v| v.as_i64()).unwrap_or(0),
                ts.get("publicUrl").and_then(|v| v.as_str()).unwrap_or(""),
                ts.get("pid").and_then(|v| v.as_i64()).unwrap_or(0)
            ));
        }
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
