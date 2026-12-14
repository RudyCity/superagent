// Policy/permission family: yolo mode, file/shell policy decisions,
// protected-path and destructive-command checks, permission prompts,
// glob matching and per-session tool-schema filtering.
use std::path::{Path, PathBuf};
use serde_json::Value;

use crate::host::{
    current_config, grant_session, is_readonly_command, request_permission,
    home_dir, resolve_against_workspace, resolve_path, session_granted, TurnRequest,
};
use crate::prompt_capability::STUDIO_TOOLSET_NAMES;
use crate::provider::ToolCallAccum;
use crate::team_tools::team_coordination_enabled;
use crate::tool_schemas::tool_schemas;

#[derive(Clone, Copy, PartialEq)]
pub(crate) enum Policy {
    Allow,
    Prompt,
}

pub(crate) fn yolo_mode() -> String {
    // Mirrors getYoloModeState: persisted file is the authority, missing or
    // corrupt state fails closed to "off".
    let text = std::fs::read_to_string(
        Path::new(&current_config().config_dir).join("yolo-mode.json"),
    )
    .unwrap_or_default();
    let mode = serde_json::from_str::<Value>(&text)
        .ok()
        .and_then(|v| v.get("mode").and_then(|m| m.as_str()).map(|s| s.to_string()))
        .unwrap_or_default();
    match mode.as_str() {
        "scoped" | "full" => mode,
        _ => "off".to_string(),
    }
}

pub(crate) fn normalize_cmp_path(p: &str) -> String {
    resolve_path(p).to_lowercase().trim_end_matches('/').to_string()
}

pub(crate) fn is_protected_config_path(resolved: &str) -> bool {
    // TS isProtectedConfigStatePath: the two config-state files under the
    // root config dir always require a human prompt.
    let root = normalize_cmp_path(&current_config().config_dir);
    let target = normalize_cmp_path(resolved);
    target == format!("{root}/model-config.json") || target == format!("{root}/yolo-mode.json")
}

fn is_sensitive_env_segment(path: &str) -> bool {
    // ENV_FILE_PATTERN on the final segment: .env[.suffix]
    let normalized = path.replace('\\', "/");
    let last = normalized.rsplit('/').next().unwrap_or("");
    let lower = last.to_lowercase();
    if !lower.starts_with(".env") {
        return false;
    }
    lower.len() == 4 || matches!(lower.as_bytes().get(4), Some(b'.') | Some(b'_') | Some(b'-'))
}

fn command_sensitive(command: &str) -> bool {
    command.split([' ', '\t', '"', '\'', '`', '=', ';', '&', '|']).any(is_sensitive_env_segment)
}

pub(crate) fn command_refs_protected(command: &str) -> bool {
    let lower = command.to_lowercase();
    lower.contains("model-config.json") || lower.contains("yolo-mode.json")
}

fn is_system_destructive(command: &str) -> bool {
    // Port of SYSTEM_DESTRUCTIVE_PATTERNS (destructiveCommandPatterns.ts) as
    // substring/token checks; documented approximation (U44).
    let lower = command.to_lowercase();
    let tokens: Vec<&str> = lower.split_whitespace().collect();
    let first = tokens.first().copied().unwrap_or("");
    if matches!(first, "shutdown" | "reboot" | "halt" | "poweroff") {
        return true;
    }
    if lower.contains("rm -rf /") || lower.contains("rm -rf ~") {
        return true;
    }
    if first == "rmdir" && tokens.get(1).is_some_and(|t| t.starts_with('/') || t.starts_with('~')) {
        return true;
    }
    if lower.contains("mkfs") || lower.contains("dd if=") || lower.contains("::{") {
        return true;
    }
    if lower.contains("chmod") && lower.contains("-r") && lower.contains("777") {
        return true;
    }
    if (lower.contains("curl") || lower.contains("wget"))
        && (lower.contains("| sh") || lower.contains("|sh") || lower.contains("| bash") || lower.contains("|bash"))
    {
        return true;
    }
    if lower.contains("eval(") {
        return true;
    }
    if lower.contains("base64")
        && (lower.contains("-decode") || lower.contains(" -d"))
        && (lower.contains("| sh") || lower.contains("|sh") || lower.contains("| bash"))
    {
        return true;
    }
    if lower.contains("invoke-expression") || tokens.contains(&"iex") || first == "iex" {
        return true;
    }
    if lower.contains("format-volume") || lower.contains("initialize-disk") || lower.contains("stop-computer") {
        return true;
    }
    if lower.contains("remove-item") && (lower.contains("-recurse") || lower.contains("-force")) {
        return true;
    }
    if lower.contains("stop-process") && lower.contains("-force") {
        return true;
    }
    if lower.contains("rmdir /s") && lower.contains("c:\\") {
        return true;
    }
    if lower.contains("del /f") && lower.contains("c:\\") {
        return true;
    }
    let runtimes = ["bun", "node", "deno", "python", "java", "go", "cargo", "rustc"];
    if lower.contains("taskkill")
        && (lower.contains("/im") || lower.contains("-im"))
        && runtimes.iter().any(|r| lower.contains(r))
    {
        return true;
    }
    if (lower.contains("killall") || lower.contains("pkill"))
        && runtimes.iter().any(|r| lower.contains(r))
    {
        return true;
    }
    if lower.contains("stop-process")
        && (lower.contains("-name") || lower.contains("-processname"))
        && runtimes.iter().any(|r| lower.contains(r))
    {
        return true;
    }
    false
}

pub(crate) fn inside_root(root: &str, resolved: &str) -> bool {
    let r = normalize_cmp_path(resolved);
    let rootn = normalize_cmp_path(root);
    r == rootn || r.starts_with(&format!("{rootn}/"))
}

fn parent_of_workspace(workspace: &str) -> String {
    let resolved = resolve_path(workspace);
    match resolved.rfind('/') {
        Some(0) | None => resolved,
        Some(idx) => resolved[..idx].to_string(),
    }
}

fn shell_within_scope(command: &str, workspace: &str, parent_root: &str) -> bool {
    if is_system_destructive(command) || command_refs_protected(command) {
        return false;
    }
    let home = normalize_cmp_path(&home_dir().to_string_lossy());
    let home_in_roots = inside_root(parent_root, &home);
    let lower = command.to_lowercase();
    if !home_in_roots
        && (lower.contains("~/")
            || lower.contains("~\\")
            || lower.split_whitespace().any(|t| t == "~")
            || lower.contains("$home")
            || lower.contains("%userprofile%")
            || lower.contains("userprofile"))
    {
        return false;
    }
    for token in command.split(|c: char| c.is_whitespace() || c == '"' || c == '\'' || c == '`' || c == '=') {
        if token.is_empty() {
            continue;
        }
        let cleaned = token.trim_matches(['"', '\'', ';', '&', '|']);
        if cleaned == ".." || cleaned.starts_with("../") || cleaned.starts_with("..\\") || cleaned.contains("/../") {
            let resolved = resolve_against_workspace(workspace, cleaned);
            if !inside_root(parent_root, &resolved) {
                return false;
            }
        }
        let bytes = cleaned.as_bytes();
        if bytes.len() >= 3
            && bytes[0].is_ascii_alphabetic()
            && bytes[1] == b':'
            && (bytes[2] == b'\\' || bytes[2] == b'/')
        {
            if !inside_root(parent_root, cleaned) {
                return false;
            }
        }
        if cleaned.starts_with('/') && cleaned.len() > 1 && !cleaned.starts_with("//") {
            // Unix absolute path: on win32 single-segment tokens are flags.
            if cfg!(windows) && !cleaned[1..].contains('/') {
                continue;
            }
            let normalized = cleaned.replace('\\', "/").to_lowercase();
            let rootn = normalize_cmp_path(parent_root);
            if !(normalized == rootn || normalized.starts_with(&format!("{rootn}/"))) {
                return false;
            }
        }
    }
    true
}

pub(crate) fn file_policy(req: &TurnRequest, resolved_paths: &[String], is_write: bool) -> Policy {
    if resolved_paths.iter().any(|p| is_protected_config_path(p)) {
        return Policy::Prompt;
    }
    let sensitive = resolved_paths.iter().any(|p| is_sensitive_env_segment(p));
    let granted = session_granted(&req.session_id);
    if sensitive && !granted {
        return Policy::Prompt;
    }
    if granted {
        return Policy::Allow;
    }
    match yolo_mode().as_str() {
        "full" => Policy::Allow,
        "scoped" => {
            let parent = parent_of_workspace(&req.workspace);
            if resolved_paths.iter().all(|p| inside_root(&parent, p)) {
                Policy::Allow
            } else {
                Policy::Prompt
            }
        }
        _ => {
            if !is_write && resolved_paths.iter().all(|p| inside_root(&req.workspace, p)) {
                Policy::Allow
            } else {
                Policy::Prompt
            }
        }
    }
}

pub(crate) fn shell_policy(req: &TurnRequest, command: &str) -> Policy {
    if command_refs_protected(command) {
        return Policy::Prompt;
    }
    let sensitive = command_sensitive(command);
    let granted = session_granted(&req.session_id);
    if sensitive && !granted {
        return Policy::Prompt;
    }
    if granted {
        return Policy::Allow;
    }
    match yolo_mode().as_str() {
        "full" => Policy::Allow,
        "scoped" => {
            let parent = parent_of_workspace(&req.workspace);
            if shell_within_scope(command, &req.workspace, &parent) {
                Policy::Allow
            } else {
                Policy::Prompt
            }
        }
        _ => {
            if is_readonly_command(command) {
                Policy::Allow
            } else {
                Policy::Prompt
            }
        }
    }
}

pub(crate) fn collect_read_paths(args: &Value) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    if let Some(items) = args.get("filePaths").and_then(|v| v.as_array()) {
        for item in items {
            if let Some(s) = item.as_str() {
                out.push(s.to_string());
            } else if let Some(s) = item
                .get("path")
                .or_else(|| item.get("filePath"))
                .and_then(|v| v.as_str())
            {
                out.push(s.to_string());
            }
        }
    }
    if out.is_empty() {
        for key in ["path", "filePath"] {
            if let Some(s) = args.get(key).and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
                out.push(s.to_string());
            }
        }
    }
    out
}

pub(crate) fn collect_writes(args: &Value) -> Vec<(String, String)> {
    let mut out: Vec<(String, String)> = Vec::new();
    if let Some(items) = args.get("files").and_then(|v| v.as_array()) {
        for item in items {
            let path = item
                .get("path")
                .or_else(|| item.get("filePath"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let content = item
                .get("content")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            out.push((path, content));
        }
    }
    if out.is_empty() {
        let path = args
            .get("path")
            .or_else(|| args.get("filePath"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let content = args
            .get("content")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        if !path.is_empty() {
            out.push((path, content));
        }
    }
    out
}

pub(crate) fn ask_permission(
    req: &TurnRequest,
    tc: &ToolCallAccum,
    args: &Value,
    description: &str,
    force_prompt: bool,
) -> bool {
    if !force_prompt && session_granted(&req.session_id) {
        return true;
    }
    let call = serde_json::json!({"id": tc.id, "name": tc.name, "args": args});
    let decision = request_permission(&req.session_id, &req.workspace, &call, description);
    if decision == "session" {
        grant_session(&req.session_id);
        true
    } else {
        decision == "true"
    }
}

fn glob_segment_match(pattern: &str, text: &str) -> bool {
    // Wildcard match within one path segment: * = any run, ? = single char.
    let p: Vec<char> = pattern.chars().collect();
    let t: Vec<char> = text.chars().collect();
    fn inner(p: &[char], t: &[char]) -> bool {
        if p.is_empty() {
            return t.is_empty();
        }
        match p[0] {
            '*' => {
                for skip in 0..=t.len() {
                    if inner(&p[1..], &t[skip..]) {
                        return true;
                    }
                }
                false
            }
            '?' => !t.is_empty() && inner(&p[1..], &t[1..]),
            c => !t.is_empty() && t[0] == c && inner(&p[1..], &t[1..]),
        }
    }
    inner(&p, &t)
}

pub(crate) fn glob_match(pattern: &str, path: &str) -> bool {
    let pat_segs: Vec<&str> = pattern.split('/').collect();
    let path_segs: Vec<&str> = path.split('/').collect();
    fn inner(pat: &[&str], path: &[&str]) -> bool {
        if pat.is_empty() {
            return path.is_empty();
        }
        if pat[0] == "**" {
            for skip in 0..=path.len() {
                if inner(&pat[1..], &path[skip..]) {
                    return true;
                }
            }
            return false;
        }
        if path.is_empty() {
            return false;
        }
        glob_segment_match(pat[0], path[0]) && inner(&pat[1..], &path[1..])
    }
    inner(&pat_segs, &path_segs)
}

pub(crate) fn glob_workspace(root: &str, pattern: &str) -> String {
    fn walk(dir: &str, root: &str, pattern: &str, out: &mut Vec<String>) {
        if out.len() >= 500 {
            return;
        }
        let Ok(entries) = std::fs::read_dir(dir) else {
            return;
        };
        let mut paths: Vec<PathBuf> = entries.filter_map(|e| e.ok().map(|e| e.path())).collect();
        paths.sort();
        for p in paths {
            let name = p.file_name().unwrap_or_default().to_string_lossy().into_owned();
            if p.is_dir() {
                if matches!(name.as_str(), ".git" | "node_modules" | "target") {
                    continue;
                }
                walk(&p.to_string_lossy(), root, pattern, out);
            } else if p.is_file() {
                let full = p.to_string_lossy().replace('\\', "/");
                let rel = full
                    .strip_prefix(&format!("{}/", root.trim_end_matches('/')))
                    .unwrap_or(&full)
                    .to_string();
                if glob_match(pattern, &rel) {
                    out.push(rel);
                }
            }
            if out.len() >= 500 {
                return;
            }
        }
    }
    let mut out: Vec<String> = Vec::new();
    walk(root, root, pattern, &mut out);
    if out.is_empty() {
        "No files matched.".to_string()
    } else {
        out.join("\n")
    }
}

pub(crate) fn tool_schemas_filtered(req: &TurnRequest) -> Value {
    let all = tool_schemas();
    if req.agent_profile == "studio" {
        if let Some(items) = all.as_array() {
            return Value::Array(
                items
                    .iter()
                    .filter(|item| {
                        let name = item
                            .pointer("/function/name")
                            .and_then(|v| v.as_str())
                            .unwrap_or("");
                        STUDIO_TOOLSET_NAMES.contains(&name)
                    })
                    .cloned()
                    .collect(),
            );
        }
        return all;
    }
    let team_enabled = team_coordination_enabled();
    let gate_team = |items: Vec<Value>| -> Vec<Value> {
        if team_enabled {
            items
        } else {
            items
                .into_iter()
                .filter(|item| {
                    let name = item
                        .pointer("/function/name")
                        .and_then(|v| v.as_str())
                        .unwrap_or("");
                    !name.starts_with("team_")
                })
                .collect()
        }
    };
    let Some(sub) = &req.subagent else {
        return match all.as_array() {
            Some(items) => Value::Array(gate_team(items.clone())),
            None => all,
        };
    };
    match all.as_array() {
        Some(items) => Value::Array(gate_team(
            items
                .iter()
                .filter(|item| {
                    let name = item
                        .pointer("/function/name")
                        .and_then(|v| v.as_str())
                        .unwrap_or("");
                    sub.allowed_tools.iter().any(|t| t == name)
                })
                .cloned()
                .collect(),
        )),
        None => all,
    }
}

pub(crate) fn sub_scope_allows(req: &TurnRequest, resolved_paths: &[String]) -> bool {
    let Some(sub) = &req.subagent else {
        return true;
    };
    if sub.file_scope.is_empty() {
        return true;
    }
    let ws_norm = normalize_cmp_path(&req.workspace);
    resolved_paths.iter().all(|p| {
        let normalized = normalize_cmp_path(p);
        let rel = normalized
            .strip_prefix(&format!("{ws_norm}/"))
            .unwrap_or(&normalized)
            .to_string();
        sub.file_scope.iter().any(|pat| {
            let patn = pat.replace('\\', "/");
            if patn.contains('*') {
                glob_match(&patn.to_lowercase(), &rel) || glob_match(&patn.to_lowercase(), &normalized)
            } else {
                let full = normalize_cmp_path(&resolve_against_workspace(&req.workspace, &patn));
                normalized == full || normalized.starts_with(&format!("{full}/"))
            }
        })
    })
}

pub(crate) fn scope_denied() -> (String, bool) {
    (
        "Error: Access denied by delegated fileScope. Operation touches files outside allowed scope."
            .to_string(),
        true,
    )
}

