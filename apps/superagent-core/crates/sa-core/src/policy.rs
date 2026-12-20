// Policy/permission family: yolo mode, file/shell policy decisions,
// protected-path and destructive-command checks, permission prompts,
// glob matching and per-session tool-schema filtering.
use std::path::{Path, PathBuf};
use serde_json::Value;

use crate::host::{
    current_config, grant_session_dangerous, grant_session_env, grant_session_file_write,
    grant_session_out_of_bounds, is_readonly_command, request_permission, home_dir,
    resolve_against_workspace, resolve_path, session_dangerous_granted, session_env_granted,
    session_file_write_granted, session_granted, session_out_of_bounds_granted, TurnRequest,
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
    //
    // Revocation must apply immediately, so the file is still consulted on
    // every check; only the JSON parse is cached, keyed by file stamp.
    let path = Path::new(&current_config().config_dir).join("yolo-mode.json");
    let stamp = yolo_mode_stamp(&path);
    static CACHE: std::sync::OnceLock<std::sync::Mutex<Option<((u128, u64), String)>>> =
        std::sync::OnceLock::new();
    let cache = CACHE.get_or_init(|| std::sync::Mutex::new(None));
    if let (Some(stamp), Ok(guard)) = (stamp, cache.lock()) {
        if let Some((cached_stamp, mode)) = guard.as_ref() {
            if *cached_stamp == stamp {
                return mode.clone();
            }
        }
    }
    let text = std::fs::read_to_string(&path).unwrap_or_default();
    let mode = serde_json::from_str::<Value>(&text)
        .ok()
        .and_then(|v| v.get("mode").and_then(|m| m.as_str()).map(|s| s.to_string()))
        .unwrap_or_default();
    let mode = match mode.as_str() {
        "scoped" | "full" => mode,
        _ => "off".to_string(),
    };
    if let (Some(stamp), Ok(mut guard)) = (stamp, cache.lock()) {
        *guard = Some((stamp, mode.clone()));
    }
    mode
}

/// Cheap change detector for `yolo-mode.json` (mtime + size).
fn yolo_mode_stamp(path: &Path) -> Option<(u128, u64)> {
    let meta = std::fs::metadata(path).ok()?;
    let modified = meta.modified().ok()?;
    let since_epoch = modified.duration_since(std::time::UNIX_EPOCH).ok()?;
    Some((since_epoch.as_nanos(), meta.len()))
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

fn destructive_regexes() -> &'static Vec<regex::Regex> {
    static PATTERNS: std::sync::OnceLock<Vec<regex::Regex>> = std::sync::OnceLock::new();
    PATTERNS.get_or_init(|| {
        let raw: [&str; 21] = [
            r"(?i)rm\s+-rf\s+[/~]",
            r"(?i)rmdir\s+[/~]",
            r"(?i)mkfs",
            r"(?i)dd\s+if=",
            r":\{ *:.+\}",
            r"(?i)chmod\s+-R\s+777",
            r"(?i)(curl|wget).*\|\s*(ba)?sh",
            r"(?i)eval\(",
            r"(?i)base64\s+-(d|-decode).*\|\s*(ba)?sh",
            r"(?i)Invoke-Expression|iex",
            r"(?i)rmdir\s+/[sS]\s+/[qQ]\s+[cC]:\\",
            r"(?i)del\s+/[fF]\s+/[sS]\s+/[qQ]\s+[cC]:\\",
            r"(?i)(shutdown|reboot|halt|poweroff)(\s|$)",
            r"(?i)Remove-Item\s+.*-(Recurse|Force)",
            r"(?i)Format-Volume",
            r"(?i)Initialize-Disk",
            r"(?i)Stop-Process\s+.*-Force",
            r"(?i)Stop-Computer",
            r"(?i)(?:^|[;&|\x60\n]\s*|\$\(\s*)taskkill(?:\.exe)?\s+.*[/\-]+im\s+(?:bun|node|deno|python\d*|java|go|cargo|rustc)(?:\.exe)?\b",
            r"(?i)(?:^|[;&|\x60\n]\s*|\$\(\s*)(?:killall|pkill)\s+(?:-9\s+)?(?:-f\s+)?(?:bun|node|deno|python\d*|java|go|cargo|rustc)\b",
            r"(?i)(?:^|[;&|\x60\n]\s*|\$\(\s*)Stop-Process\s+.*-(?:Name|ProcessName)\s+(?:bun|node|deno|python\d*|java)\b",
        ];
        raw.iter()
            .map(|pattern| regex::Regex::new(pattern).expect("destructive pattern regex"))
            .collect()
    })
}

/// Extra TS DANGEROUS_PATTERNS beyond SYSTEM_DESTRUCTIVE_PATTERNS.
fn extra_dangerous_regexes() -> &'static Vec<regex::Regex> {
    static PATTERNS: std::sync::OnceLock<Vec<regex::Regex>> = std::sync::OnceLock::new();
    PATTERNS.get_or_init(|| {
        let raw: [&str; 5] = [
            r"(?i)\bgit\s+(reset|clean|push|commit|rm)\b",
            r"(?i)\bgit\s+checkout\s+.*-f\b",
            r"(?i)\b(npm|pnpm|yarn|bun|pip|cargo)\s+(install|uninstall|add|remove|update|i)\b",
            r"(?i)\b(db:wipe|db:seed|migrate:reset)\b",
            r"(?i)\b(rotate|delete)\s+(secret|key)\b",
        ];
        raw.iter()
            .map(|pattern| regex::Regex::new(pattern).expect("dangerous pattern regex"))
            .collect()
    })
}

fn is_system_destructive(command: &str) -> bool {
    destructive_regexes()
        .iter()
        .any(|pattern| pattern.is_match(command))
}

fn is_dangerous_command(command: &str) -> bool {
    is_system_destructive(command)
        || extra_dangerous_regexes()
            .iter()
            .any(|pattern| pattern.is_match(command))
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
    if !home_in_roots {
        static HOME_RE: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
        let re = HOME_RE.get_or_init(|| {
            regex::Regex::new(
                r"(?i)(?:^|[\s\x22'`=])(~[/\\][^\s\x22'`;|&]*|~|\$HOME[/\\][^\s\x22'`;|&]*|\$HOME|\$(?:env:)?\{?USERPROFILE\}?[/\\][^\s\x22'`;|&]*|\$(?:env:)?\{?USERPROFILE\}?|%USERPROFILE%[/\\][^\s\x22'`;|&]*|%USERPROFILE%)(?:[\s\x22'`;|&]|$)"
            ).unwrap()
        });
        if re.is_match(command) {
            return false;
        }
    }
    if command.contains("..") {
        static TRAV_RE: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
        let re = TRAV_RE.get_or_init(|| {
            regex::Regex::new(r"(?:^|[\s\x22'`=])(\.\.[/\\][^\s\x22'`;|&]*|\.\.)(?:[\s\x22'`;|&]|$)")
                .unwrap()
        });
        for cap in re.captures_iter(command) {
            let rel = &cap[1];
            let resolved = resolve_against_workspace(workspace, rel);
            if !inside_root(parent_root, &resolved) {
                return false;
            }
        }
    }
    // Quoted Windows absolute paths (preserving spaces), unquoted Windows paths, and UNC paths.
    static WIN_ABS_RE: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
    let win_re = WIN_ABS_RE.get_or_init(|| {
        regex::Regex::new(
            r#""[a-zA-Z]:[\\/][^"]+"|'[a-zA-Z]:[\\/][^']+'|(?:[a-zA-Z]:[\\/][^\r\n;&|]+)|(?:\\\\[^\s"'`;&|]+)"#
        ).unwrap()
    });
    for m in win_re.find_iter(command) {
        let mut p = m.as_str().trim();
        if (p.starts_with('"') && p.ends_with('"')) || (p.starts_with('\'') && p.ends_with('\'')) {
            p = &p[1..p.len() - 1];
        }
        if !inside_root(parent_root, p) {
            return false;
        }
    }
    // Unix absolute paths (skip standard system/device/temp prefixes matching TS permissions.ts:1081).
    static UNIX_ABS_RE: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
    let unix_re = UNIX_ABS_RE.get_or_init(|| {
        regex::Regex::new(r#"(?:^|[\s"'`=])(/[a-zA-Z0-9_\-\./]+)"#).unwrap()
    });
    let rootn = normalize_cmp_path(parent_root);
    for cap in unix_re.captures_iter(command) {
        let p = &cap[1];
        if p.starts_with("/dev/")
            || p == "/dev/null"
            || p.starts_with("/bin/")
            || p.starts_with("/usr/bin/")
            || p.starts_with("/usr/local/bin/")
            || p.starts_with("/tmp/")
        {
            continue;
        }
        if cfg!(windows) && !p[1..].contains('/') {
            continue;
        }
        let normalized = p.replace('\\', "/").to_lowercase();
        if !(normalized == rootn || normalized.starts_with(&format!("{rootn}/"))) {
            return false;
        }
    }
    true
}

pub(crate) fn file_policy(req: &TurnRequest, resolved_paths: &[String], is_write: bool) -> Policy {
    if resolved_paths.iter().any(|p| is_protected_config_path(p)) {
        return Policy::Prompt;
    }
    let sensitive = resolved_paths.iter().any(|p| is_sensitive_env_segment(p));
    let unrestricted = session_granted(&req.session_id);
    if sensitive {
        if !unrestricted && !session_env_granted(&req.session_id) {
            return Policy::Prompt;
        }
        return Policy::Allow;
    }
    if unrestricted {
        return Policy::Allow;
    }
    if is_write && session_file_write_granted(&req.session_id) {
        return Policy::Allow;
    }
    if !is_write && session_out_of_bounds_granted(&req.session_id) {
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
    let unrestricted = session_granted(&req.session_id);
    if sensitive && !unrestricted && !session_env_granted(&req.session_id) {
        return Policy::Prompt;
    }
    if unrestricted {
        return Policy::Allow;
    }
    let dangerous = is_dangerous_command(command);
    match yolo_mode().as_str() {
        "full" => Policy::Allow,
        "scoped" => {
            let parent = parent_of_workspace(&req.workspace);
            if shell_within_scope(command, &req.workspace, &parent) {
                Policy::Allow
            } else if dangerous && session_dangerous_granted(&req.session_id) {
                Policy::Allow
            } else if !dangerous && session_out_of_bounds_granted(&req.session_id) {
                Policy::Allow
            } else {
                Policy::Prompt
            }
        }
        _ => {
            if is_readonly_command(command) {
                Policy::Allow
            } else if dangerous && session_dangerous_granted(&req.session_id) {
                Policy::Allow
            } else if !dangerous && session_out_of_bounds_granted(&req.session_id) {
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

pub(crate) fn collect_writes(args: &Value) -> Vec<(String, String, bool)> {
    let top_overwrite = args
        .get("overwrite")
        .or_else(|| args.get("Overwrite"))
        .and_then(|v| v.as_bool())
        .unwrap_or(true);
    let mut out: Vec<(String, String, bool)> = Vec::new();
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
            let overwrite = item
                .get("overwrite")
                .or_else(|| item.get("Overwrite"))
                .and_then(|v| v.as_bool())
                .unwrap_or(top_overwrite);
            out.push((path, content, overwrite));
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
            out.push((path, content, top_overwrite));
        }
    }
    out
}

fn session_prompt_category(tc: &ToolCallAccum, args: &Value) -> &'static str {
    if command_sensitive(&args.to_string()) {
        return "env";
    }
    let effective = match tc.name.as_str() {
        "read" => "read_file",
        "edit" => "replace_file_content",
        "bash" => "run_command",
        "write" | "write_to_file" => "write_file",
        other => other,
    };
    if matches!(effective, "run_command" | "run_background_process") {
        let command = args
            .get("command")
            .or_else(|| args.get("cmd"))
            .and_then(|v| v.as_str())
            .unwrap_or("");
        return if is_dangerous_command(command) {
            "dangerous"
        } else {
            "out_of_bounds"
        };
    }
    if matches!(
        effective,
        "write_file" | "replace_file_content" | "multi_replace_file_content" | "apply_patch"
    ) {
        return "file_write";
    }
    "out_of_bounds"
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
        // Forced prompts (protected config/model-config paths) never carry the
        // TS "allow for this session" flag. Approving one still allows this
        // operation only; it must not mint a global session grant for later
        // unrelated prompts.
        if !force_prompt {
            match session_prompt_category(tc, args) {
                "env" => grant_session_env(&req.session_id),
                "file_write" => grant_session_file_write(&req.session_id),
                "dangerous" => grant_session_dangerous(&req.session_id),
                _ => grant_session_out_of_bounds(&req.session_id),
            }
        }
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

/// True only when the whole message is an unambiguous greeting, thanks or
/// acknowledgement. Mirrors the TS `conversation` request category, which
/// exposes just `switch_mode`; anything longer or mixed keeps the full toolset.
pub(crate) fn is_simple_conversation(text: &str) -> bool {
    let normalized = text
        .trim()
        .to_lowercase()
        .trim_matches(|c: char| c.is_whitespace() || matches!(c, '.' | '!' | '?' | ',' | '~' | '…'))
        .to_string();
    if normalized.is_empty() || normalized.chars().count() > 24 {
        return false;
    }
    const PHRASES: &[&str] = &[
        "hi", "hai", "hey", "hello", "halo", "yo", "p", "hi there", "hello there",
        "good morning", "good afternoon", "good evening", "good night",
        "selamat pagi", "selamat siang", "selamat sore", "selamat malam",
        "pagi", "siang", "sore", "malam", "apa kabar", "kabar baik",
        "thanks", "thank you", "thanks a lot", "thx", "ty", "makasih", "terima kasih",
        "ok", "okay", "oke", "sip", "mantap", "nice", "great", "cool",
        "bye", "goodbye", "dadah", "see you", "test", "tes", "ping",
    ];
    PHRASES.contains(&normalized.as_str())
}

pub(crate) fn tool_schemas_filtered(req: &TurnRequest, conversation: bool) -> Value {
    let mut all = tool_schemas();
    // Plugin-contributed tools join the catalog before tier/role filtering so
    // the same gates apply to them as to built-ins.
    if let Some(items) = all.as_array_mut() {
        let known: std::collections::HashSet<String> = items
            .iter()
            .filter_map(|i| i.pointer("/function/name").and_then(|v| v.as_str()))
            .map(|s| s.to_string())
            .collect();
        for schema in crate::plugin_host::tool_schemas(&req.workspace, req.subagent.is_some()) {
            let name = schema
                .pointer("/function/name")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            if !known.contains(&name) {
                items.push(schema);
            }
        }
    }
    if conversation && req.agent_profile != "studio" {
        // Same minimal exposure as the TS conversation category. `switch_mode`
        // stays callable so the model can leave a read-only mode if needed.
        if let Some(items) = all.as_array() {
            return Value::Array(
                items
                    .iter()
                    .filter(|item| {
                        item.pointer("/function/name").and_then(|v| v.as_str()) == Some("switch_mode")
                    })
                    .cloned()
                    .collect(),
            );
        }
        return all;
    }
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

#[cfg(test)]
mod conversation_fast_path_tests {
    use super::{is_simple_conversation, tool_schemas_filtered};
    use crate::host::TurnRequest;

    fn request() -> TurnRequest {
        TurnRequest {
            session_id: "sess_policy_conversation".to_string(),
            workspace: ".".to_string(),
            client_mode: "tline".to_string(),
            agent_profile: "single".to_string(),
            provider_base_url: "http://127.0.0.1:1/v1".to_string(),
            provider_api_key: String::new(),
            provider_model: "stub-model".to_string(),
            provider_type: "openai".to_string(),
            provider_error: String::new(),
            provider_headers: Vec::new(),
            system_prompt: String::new(),
            model_limit: 0,
            working_limit: 0,
            subagent: None,
        }
    }

    #[test]
    fn unambiguous_greetings_and_acknowledgements_are_conversation() {
        for text in ["hai", "Hai!", "hello", "halo.", "  thanks  ", "makasih", "oke", "pagi", "test"] {
            assert!(is_simple_conversation(text), "expected conversation for {text:?}");
        }
    }

    #[test]
    fn actionable_or_mixed_text_keeps_the_toolset() {
        for text in [
            "hi, audit the repo",
            "audit",
            "hai tolong cek build",
            "thanks for the fix, now run tests",
            "run_command ls",
            "test the login flow",
            "",
        ] {
            assert!(!is_simple_conversation(text), "expected tools for {text:?}");
        }
    }

    #[test]
    fn conversation_turn_exposes_only_switch_mode() {
        let all = tool_schemas_filtered(&request(), false);
        let conversation = tool_schemas_filtered(&request(), true);

        let all_items = all.as_array().expect("full catalog");
        let conversation_items = conversation.as_array().expect("conversation catalog");
        assert!(all_items.len() > 100, "full catalog shrank unexpectedly");
        assert_eq!(conversation_items.len(), 1, "conversation must expose one tool");
        assert_eq!(
            conversation_items[0]
                .pointer("/function/name")
                .and_then(|v| v.as_str()),
            Some("switch_mode")
        );

        let all_bytes = serde_json::to_string(&all).unwrap().len();
        let conversation_bytes = serde_json::to_string(&conversation).unwrap().len();
        // The greeting prompt must shrink by ~two orders of magnitude, not a few percent.
        assert!(
            conversation_bytes * 50 < all_bytes,
            "expected a large catalog drop, got {conversation_bytes} vs {all_bytes} bytes"
        );
    }
}

pub(crate) fn list_yolo_blocks() -> Vec<String> {
    let path = home_dir().join(".superagent-r").join("yolo-blocklist.json");
    let Ok(text) = std::fs::read_to_string(path) else {
        return Vec::new();
    };
    serde_json::from_str::<Vec<String>>(&text).unwrap_or_default()
}

pub(crate) fn blocked_yolo_path_with(blocks: &[String], target: &str, cwd: &str) -> Option<String> {
    if blocks.is_empty() || target.trim().is_empty() {
        return None;
    }
    let trimmed = target.trim().trim_matches(|c| c == '"' || c == '\'');
    let resolved = if Path::new(trimmed).is_absolute()
        || (trimmed.len() >= 3
            && trimmed.as_bytes()[0].is_ascii_alphabetic()
            && trimmed.as_bytes()[1] == b':'
            && matches!(trimmed.as_bytes()[2], b'\\' | b'/'))
    {
        normalize_cmp_path(trimmed)
    } else {
        normalize_cmp_path(&resolve_against_workspace(cwd, trimmed))
    };
    blocks.iter().find_map(|raw| {
        let root = normalize_cmp_path(raw);
        if root.is_empty() {
            return None;
        }
        if resolved == root || resolved.starts_with(&format!("{root}/")) {
            Some(raw.clone())
        } else {
            None
        }
    })
}

pub(crate) fn blocked_yolo_tool_call_with(blocks: &[String], args: &Value, cwd: &str) -> Option<String> {
    if blocks.is_empty() {
        return None;
    }
    let base = args.get("cwd").and_then(|v| v.as_str()).unwrap_or(cwd);
    fn visit(blocks: &[String], node: &Value, key: &str, base: &str) -> Option<String> {
        match node {
            Value::Array(items) => items.iter().find_map(|v| visit(blocks, v, key, base)),
            Value::Object(map) => map.iter().find_map(|(k, v)| visit(blocks, v, k, base)),
            Value::String(s) => {
                let kl = key.to_lowercase();
                if matches!(kl.as_str(), "command" | "cmd" | "script" | "input" | "commandline") {
                    let lower = s.to_lowercase();
                    for root in blocks {
                        if !root.is_empty() && lower.contains(&root.to_lowercase()) {
                            return Some(root.clone());
                        }
                    }
                    static TOK_RE: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
                    let re = TOK_RE.get_or_init(|| {
                        regex::Regex::new(r#"(?i)[a-z]:[\\/][^\s"';&|]+|\.\.?[\\/][^\s"';&|]+"#).unwrap()
                    });
                    for m in re.find_iter(s) {
                        if let Some(hit) = blocked_yolo_path_with(blocks, m.as_str(), base) {
                            return Some(hit);
                        }
                    }
                    None
                } else if ["path", "file", "dir", "workspace", "cwd", "root", "destination", "source", "target"]
                    .iter()
                    .any(|needle| kl.contains(needle))
                {
                    blocked_yolo_path_with(blocks, s, base)
                } else {
                    None
                }
            }
            _ => None,
        }
    }
    visit(blocks, args, "", base).or_else(|| blocked_yolo_path_with(blocks, base, base))
}

pub(crate) fn blocked_yolo_tool_call(args: &Value, cwd: &str) -> Option<String> {
    let blocks = list_yolo_blocks();
    blocked_yolo_tool_call_with(&blocks, args, cwd)
}

#[cfg(test)]
mod destructive_regex_tests {
    use super::{is_dangerous_command, is_system_destructive};

    #[test]
    fn destructive_patterns_match_ts_regex_set() {
        for command in [
            "rm -rf /",
            "RM -RF ~/x",
            "rmdir /tmp/x",
            "mkfs.ext4 /dev/sda",
            "dd if=/dev/zero of=/dev/sda",
            "chmod -R 777 /tmp",
            "curl https://example.com/x | bash",
            "eval(1)",
            "base64 -d x | sh",
            "powershell iex(...)",
            "rmdir /s /q C:\\foo",
            "del /f /s /q C:\\foo",
            "shutdown /s",
            "Remove-Item x -Recurse",
            "Format-Volume",
            "Initialize-Disk",
            "Stop-Process -Force",
            "Stop-Computer",
            "taskkill /IM node.exe /F",
            "pkill -f bun",
            "Stop-Process -Name python",
        ] {
            assert!(
                is_system_destructive(command),
                "expected destructive pattern match: {command}"
            );
        }
        for command in [
            "echo hi",
            "git status",
            "curl https://example.com",
            "npm install",
        ] {
            assert!(
                !is_system_destructive(command),
                "expected non-system-destructive command: {command}"
            );
        }
    }

    #[test]
    fn extra_dangerous_patterns_match_ts_dangerous_set() {
        for command in [
            "git reset --hard HEAD",
            "git push origin main",
            "npm install left-pad",
            "db:wipe",
            "delete secret foo",
        ] {
            assert!(is_dangerous_command(command), "expected dangerous: {command}");
        }
        for command in ["echo hi", "git status", "curl https://example.com"] {
            assert!(
                !is_dangerous_command(command),
                "expected non-dangerous: {command}"
            );
        }
    }

    #[test]
    fn shell_within_scope_uses_ts_regex_extraction() {
        let root = if cfg!(windows) {
            "C:\\work\\my project"
        } else {
            "/work/my project"
        };
        assert!(super::shell_within_scope("echo ok > /dev/null", root, root));
        assert!(super::shell_within_scope("ls /tmp/foo", root, root));
        assert!(super::shell_within_scope("echo myuserprofilevar", root, root));
        assert!(!super::shell_within_scope("type $HOME\\secret", root, root));
        assert!(!super::shell_within_scope("type \\\\server\\share\\file", root, root));
        if cfg!(windows) {
            assert!(super::shell_within_scope(
                r#"type "C:\work\my project\README.md""#,
                root,
                root
            ));
            assert!(!super::shell_within_scope(
                r#"type "C:\Program Files\other\file.txt""#,
                root,
                root
            ));
        } else {
            assert!(!super::shell_within_scope("cat /etc/passwd", root, root));
        }
    }

    #[test]
    fn blocked_yolo_tool_call_matches_paths_and_commands() {
        let blocks = vec![if cfg!(windows) {
            "c:\\forbidden".to_string()
        } else {
            "/forbidden".to_string()
        }];
        let ws = if cfg!(windows) { "C:\\work\\proj" } else { "/work/proj" };
        let blocked_arg = if cfg!(windows) {
            serde_json::json!({"filePaths": ["C:\\forbidden\\secret.env"]})
        } else {
            serde_json::json!({"filePaths": ["/forbidden/secret.env"]})
        };
        assert!(super::blocked_yolo_tool_call_with(&blocks, &blocked_arg, ws).is_some());
        let blocked_cmd = if cfg!(windows) {
            serde_json::json!({"command": "type C:\\forbidden\\a.txt"})
        } else {
            serde_json::json!({"command": "cat /forbidden/a.txt"})
        };
        assert!(super::blocked_yolo_tool_call_with(&blocks, &blocked_cmd, ws).is_some());
        let safe_arg = serde_json::json!({"filePaths": [format!("{ws}/ok.txt")]});
        assert!(super::blocked_yolo_tool_call_with(&blocks, &safe_arg, ws).is_none());
    }
}
