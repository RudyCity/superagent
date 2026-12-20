// Shell delete guard: preflight check for recursive deletes before a shell
// command reaches cmd/sh. Port of src/core/tools/shellDeleteGuard.ts and
// pathContainment.ts (slice 179). Literal targets resolving to the workspace
// root, its ancestors, .git metadata or the volume root are refused; dynamic
// targets are audited; ordinary workspace deletes stay allowed.
use std::path::{Component, Path, PathBuf};

use serde_json::{json, Value};

use crate::host::current_config;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(crate) enum ShellDeleteAction {
    Allow,
    Audit,
    Block,
}

#[allow(dead_code)]
pub(crate) struct ShellDeleteAssessment {
    pub action: ShellDeleteAction,
    pub reason: Option<String>,
    pub targets: Vec<String>,
}

struct DestructiveSegment {
    targets: Vec<String>,
    dynamic: bool,
}

fn split_segments(command: &str) -> Vec<String> {
    let normalized = command.replace("\r\n", "\n");
    let chars: Vec<char> = normalized.chars().collect();
    let mut parts: Vec<String> = Vec::new();
    let mut current = String::new();
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        if c == '&' && i + 1 < chars.len() && chars[i + 1] == '&' {
            parts.push(std::mem::take(&mut current));
            i += 2;
            continue;
        }
        if c == '|' && i + 1 < chars.len() && chars[i + 1] == '|' {
            parts.push(std::mem::take(&mut current));
            i += 2;
            continue;
        }
        if c == ';' || c == '\n' {
            parts.push(std::mem::take(&mut current));
            i += 1;
            continue;
        }
        current.push(c);
        i += 1;
    }
    parts.push(current);
    let mut out = Vec::new();
    for part in parts {
        for sub in part.split('|') {
            out.push(sub.to_string());
        }
    }
    out
}

fn tokenize(segment: &str) -> Vec<String> {
    let mut tokens = Vec::new();
    let mut current = String::new();
    let mut quote: Option<char> = None;
    for ch in segment.chars() {
        if let Some(q) = quote {
            if ch == q {
                quote = None;
            } else {
                current.push(ch);
            }
            continue;
        }
        if ch == '"' || ch == '\'' {
            quote = Some(ch);
            continue;
        }
        if ch.is_whitespace() {
            if !current.is_empty() {
                tokens.push(std::mem::take(&mut current));
            }
            continue;
        }
        current.push(ch);
    }
    if !current.is_empty() {
        tokens.push(current);
    }
    tokens
}

fn is_dynamic_token(token: &str) -> bool {
    token
        .chars()
        .any(|c| matches!(c, '$' | '%' | '`' | '*' | '?' | '[' | ']'))
}

/// Strip a glob and keep the deepest literal directory prefix (`.tmp/*` -> `.tmp`).
fn literal_glob_base(token: &str) -> Option<String> {
    let meta_index = token
        .char_indices()
        .find(|(_, c)| matches!(c, '*' | '?' | '['))
        .map(|(i, _)| i);
    let Some(idx) = meta_index else {
        return Some(token.to_string());
    };
    let prefix = &token[..idx];
    if prefix.is_empty() || prefix == token {
        return None;
    }
    let trimmed = prefix.trim_end_matches(|c| c == '/' || c == '\\');
    if !trimmed.is_empty() {
        return Some(trimmed.to_string());
    }
    let root = Path::new(token)
        .components()
        .next()
        .map(|c| match c {
            Component::Prefix(p) => p.as_os_str().to_string_lossy().into_owned(),
            Component::RootDir => "/".to_string(),
            _ => String::new(),
        })
        .unwrap_or_default();
    if root.is_empty() {
        None
    } else {
        Some(root)
    }
}

fn executable_name(token: &str) -> String {
    let base = token
        .rsplit(|c| c == '/' || c == '\\')
        .next()
        .unwrap_or(token);
    let lower = base.to_ascii_lowercase();
    lower.strip_suffix(".exe").unwrap_or(&lower).to_string()
}

fn is_rm_recursive(token: &str) -> bool {
    let lower = token.to_ascii_lowercase();
    let Some(rest) = lower.strip_prefix('-') else {
        return false;
    };
    let rest = rest.strip_prefix('-').unwrap_or(rest);
    !rest.is_empty() && rest.chars().all(|c| c.is_ascii_alphabetic()) && rest.contains('r')
}

fn is_remove_item_recursive(token: &str) -> bool {
    let lower = token.to_ascii_lowercase();
    if let Some(rest) = lower.strip_prefix('-') {
        if rest == "r" {
            return true;
        }
        if let Some(after_rec) = rest.strip_prefix("rec") {
            return !after_rec.contains('-');
        }
        return false;
    }
    lower == "/s"
}

fn is_rmdir_recursive(token: &str) -> bool {
    let lower = token.to_ascii_lowercase();
    if let Some(rest) = lower.strip_prefix('-') {
        if rest == "r" {
            return true;
        }
        if let Some(after_rec) = rest.strip_prefix("rec") {
            return !after_rec.contains('-');
        }
        return false;
    }
    lower == "/s"
}

fn is_remove_item_flag(token: &str) -> bool {
    if token.starts_with('-') {
        return true;
    }
    let lower = token.to_ascii_lowercase();
    let Some(rest) = lower.strip_prefix('/') else {
        return false;
    };
    let mut chars = rest.chars();
    matches!(chars.next(), Some('s' | 'q' | 'f' | 'p' | 'a'))
        && match chars.next() {
            None => true,
            Some(':') => chars.next().is_none(),
            _ => false,
        }
}

fn is_rmdir_flag(token: &str) -> bool {
    if token.starts_with('-') {
        return true;
    }
    let lower = token.to_ascii_lowercase();
    lower == "/s" || lower == "/q"
}

fn collect_targets(flags: &[String], is_flag: &dyn Fn(&str) -> bool) -> (Vec<String>, bool) {
    let mut targets = Vec::new();
    let mut dynamic = false;
    for token in flags {
        if is_flag(token) {
            continue;
        }
        if is_dynamic_token(token) {
            dynamic = true;
            if let Some(base) = literal_glob_base(token) {
                targets.push(base);
            }
            continue;
        }
        targets.push(token.clone());
    }
    (targets, dynamic)
}

fn classify_segment(segment: &str) -> Option<DestructiveSegment> {
    let tokens = tokenize(segment.trim());
    if tokens.is_empty() {
        return None;
    }
    let executable = executable_name(&tokens[0]);
    let flags = &tokens[1..];

    if executable == "rm" {
        let recursive = flags.iter().any(|t| is_rm_recursive(t));
        if !recursive {
            return None;
        }
        let (targets, dynamic) = collect_targets(flags, &|t| t.starts_with('-'));
        return Some(DestructiveSegment { targets, dynamic });
    }

    if matches!(
        executable.as_str(),
        "remove-item" | "ri" | "del" | "erase"
    ) {
        let recursive = flags.iter().any(|t| is_remove_item_recursive(t));
        if !recursive {
            return None;
        }
        let (targets, dynamic) = collect_targets(flags, &is_remove_item_flag);
        return Some(DestructiveSegment { targets, dynamic });
    }

    if executable == "rmdir" || executable == "rd" {
        let recursive = flags.iter().any(|t| is_rmdir_recursive(t));
        if !recursive {
            return None;
        }
        let (targets, dynamic) = collect_targets(flags, &is_rmdir_flag);
        return Some(DestructiveSegment { targets, dynamic });
    }

    if executable == "robocopy" {
        let mirror = flags
            .iter()
            .any(|t| matches!(t.to_ascii_lowercase().as_str(), "/mir" | "/purge"));
        if !mirror {
            return None;
        }
        let (operands, _) = collect_targets(flags, &|t| t.starts_with('/'));
        let dynamic = operands.len() < 2;
        let targets = if operands.len() >= 2 {
            vec![operands[1].clone()]
        } else {
            Vec::new()
        };
        return Some(DestructiveSegment { targets, dynamic });
    }

    None
}

// ---------------------------------------------------------------------------
// Path containment (port of pathContainment.ts)
// ---------------------------------------------------------------------------

fn normalize_lexical(input: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for component in input.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

fn strip_verbatim(path: PathBuf) -> PathBuf {
    if cfg!(windows) {
        let text = path.to_string_lossy().into_owned();
        if let Some(rest) = text.strip_prefix(r"\\?\UNC\") {
            return PathBuf::from(format!(r"\\{rest}"));
        }
        if let Some(rest) = text.strip_prefix(r"\\?\") {
            return PathBuf::from(rest);
        }
    }
    path
}

fn absolute_lexical(input: &Path) -> PathBuf {
    if input.is_absolute() {
        normalize_lexical(input)
    } else {
        let cwd = std::env::current_dir().unwrap_or_default();
        normalize_lexical(&cwd.join(input))
    }
}

fn canonicalize_path(input: &Path) -> PathBuf {
    let resolved = absolute_lexical(input);
    let mut current = resolved.clone();
    let mut missing: Vec<std::ffi::OsString> = Vec::new();
    loop {
        match std::fs::canonicalize(&current) {
            Ok(real) => {
                let mut out = strip_verbatim(real);
                for part in missing.iter().rev() {
                    out.push(part);
                }
                return normalize_lexical(&out);
            }
            Err(_) => {
                let parent = current.parent().map(|p| p.to_path_buf());
                let name = current.file_name().map(|n| n.to_os_string());
                match (parent, name) {
                    (Some(parent), Some(name)) if parent != current => {
                        missing.push(name);
                        current = parent;
                    }
                    _ => return resolved,
                }
            }
        }
    }
}

fn path_key(path: &Path) -> String {
    let mut text = path.to_string_lossy().replace('\\', "/");
    if cfg!(windows) {
        text = text.to_ascii_lowercase();
    }
    while text.len() > 1 && text.ends_with('/') {
        text.pop();
    }
    text
}

fn is_same_path(a: &Path, b: &Path) -> bool {
    path_key(a) == path_key(b)
}

fn is_ancestor_or_same(candidate: &Path, target: &Path) -> bool {
    let c = path_key(candidate);
    let t = path_key(target);
    if c == t {
        return true;
    }
    if c == "/" {
        return t.starts_with('/');
    }
    t.starts_with(&format!("{c}/"))
}

fn resolve_git_directory(repo_root: &Path) -> Option<PathBuf> {
    let pointer = repo_root.join(".git");
    let meta = std::fs::metadata(&pointer).ok()?;
    if meta.is_dir() {
        return Some(canonicalize_path(&pointer));
    }
    if !meta.is_file() {
        return None;
    }
    let text = std::fs::read_to_string(&pointer).ok()?;
    for line in text.lines() {
        let trimmed = line.trim();
        let Some(prefix) = trimmed.get(..7) else {
            continue;
        };
        if !prefix.eq_ignore_ascii_case("gitdir:") {
            continue;
        }
        let rest = trimmed[7..].trim();
        if rest.is_empty() {
            continue;
        }
        let joined = if Path::new(rest).is_absolute() {
            PathBuf::from(rest)
        } else {
            repo_root.join(rest)
        };
        return Some(canonicalize_path(&joined));
    }
    None
}

fn resolve_git_common_directory(git_dir: Option<&Path>) -> Option<PathBuf> {
    let git_dir = git_dir?;
    match std::fs::read_to_string(git_dir.join("commondir")) {
        Ok(text) => {
            let common = text.trim();
            if common.is_empty() {
                Some(git_dir.to_path_buf())
            } else {
                let joined = if Path::new(common).is_absolute() {
                    PathBuf::from(common)
                } else {
                    git_dir.join(common)
                };
                Some(canonicalize_path(&joined))
            }
        }
        Err(_) => Some(git_dir.to_path_buf()),
    }
}

fn volume_root_for(path: &Path) -> PathBuf {
    let mut root = PathBuf::new();
    for component in path.components() {
        match component {
            Component::Prefix(_) | Component::RootDir => root.push(component.as_os_str()),
            _ => break,
        }
    }
    if root.as_os_str().is_empty() {
        root.push("/");
    }
    root
}

fn home_directory() -> PathBuf {
    crate::host::home_dir()
}

fn resolve_target_path(cwd: &str, target: &str) -> PathBuf {
    let home = home_directory();
    let expanded = if target == "~" {
        home.to_string_lossy().into_owned()
    } else if let Some(rest) = target.strip_prefix("~/") {
        home.join(rest).to_string_lossy().into_owned()
    } else if let Some(rest) = target.strip_prefix("~\\") {
        home.join(rest).to_string_lossy().into_owned()
    } else {
        target.to_string()
    };
    let candidate = Path::new(&expanded);
    if candidate.is_absolute() {
        normalize_lexical(candidate)
    } else {
        normalize_lexical(&Path::new(cwd).join(candidate))
    }
}

fn guarded_target(target: &str, cwd: &str, workspace_root: &str) -> Option<String> {
    let resolved = canonicalize_path(&resolve_target_path(cwd, target));
    let root = canonicalize_path(Path::new(workspace_root));
    let git_pointer = canonicalize_path(&root.join(".git"));
    let git_dir = resolve_git_directory(&root);
    let common_dir = resolve_git_common_directory(git_dir.as_deref());
    let volume_root = canonicalize_path(&volume_root_for(&root));
    let resolved_display = resolved.to_string_lossy();

    if is_same_path(&resolved, &volume_root) {
        return Some(format!(
            "Refusing to recursively delete the volume root: {resolved_display}"
        ));
    }
    if is_same_path(&resolved, &git_pointer)
        || git_dir
            .as_ref()
            .is_some_and(|dir| is_same_path(&resolved, dir))
    {
        return Some(format!(
            "Refusing to recursively delete the repository git metadata: {resolved_display}"
        ));
    }
    if common_dir
        .as_ref()
        .is_some_and(|dir| is_same_path(&resolved, dir))
    {
        return Some(format!(
            "Refusing to recursively delete the repository git metadata: {resolved_display}"
        ));
    }
    if is_ancestor_or_same(&resolved, &root) {
        return Some(format!(
            "Refusing to recursively delete \"{resolved_display}\": it contains the workspace at {}",
            root.to_string_lossy()
        ));
    }
    None
}

// ---------------------------------------------------------------------------
// Audit log
// ---------------------------------------------------------------------------

fn shell_delete_audit_path() -> PathBuf {
    let configured = std::env::var("SUPERAGENT_CONFIG_DIR")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let root = configured
        .map(PathBuf::from)
        .or_else(|| {
            let dir = current_config().config_dir;
            if dir.trim().is_empty() {
                None
            } else {
                Some(PathBuf::from(dir))
            }
        })
        .unwrap_or_else(|| home_directory().join(".superagent-r"));
    root.join("logs").join("shell-delete-audit.jsonl")
}

fn record_shell_delete(audit_path: &Path, entry: Value) {
    let mut object = serde_json::Map::new();
    object.insert(
        "time".to_string(),
        Value::String(
            chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
        ),
    );
    if let Value::Object(fields) = entry {
        for (key, value) in fields {
            object.insert(key, value);
        }
    }
    let line = format!("{}\n", Value::Object(object));
    if let Some(parent) = audit_path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    use std::io::Write;
    if let Ok(mut file) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(audit_path)
    {
        let _ = file.write_all(line.as_bytes());
    }
}

fn assess_inner(
    command: &str,
    cwd: &str,
    workspace_root: &str,
    audit_path: &Path,
) -> ShellDeleteAssessment {
    let segments = split_segments(command);
    let destructive: Vec<DestructiveSegment> = segments
        .iter()
        .filter_map(|segment| classify_segment(segment))
        .collect();
    if destructive.is_empty() {
        return ShellDeleteAssessment {
            action: ShellDeleteAction::Allow,
            reason: None,
            targets: Vec::new(),
        };
    }

    let targets: Vec<String> = destructive
        .iter()
        .flat_map(|segment| segment.targets.iter().cloned())
        .collect();
    for segment in &destructive {
        for target in &segment.targets {
            if let Some(reason) = guarded_target(target, cwd, workspace_root) {
                record_shell_delete(
                    audit_path,
                    json!({
                        "action": "block",
                        "command": command,
                        "cwd": cwd,
                        "target": target,
                        "reason": reason,
                    }),
                );
                return ShellDeleteAssessment {
                    action: ShellDeleteAction::Block,
                    reason: Some(reason),
                    targets,
                };
            }
        }
    }

    let dynamic = destructive.iter().any(|segment| segment.dynamic) || targets.is_empty();
    if dynamic {
        record_shell_delete(
            audit_path,
            json!({
                "action": "audit",
                "command": command,
                "cwd": cwd,
                "targets": targets,
                "reason": "dynamic or missing literal target",
            }),
        );
        return ShellDeleteAssessment {
            action: ShellDeleteAction::Audit,
            reason: Some(
                "destructive command with a dynamic target; resolved targets could not be proven safe"
                    .to_string(),
            ),
            targets,
        };
    }

    ShellDeleteAssessment {
        action: ShellDeleteAction::Allow,
        reason: None,
        targets,
    }
}

pub(crate) fn assess_shell_delete_command(
    command: &str,
    cwd: &str,
    workspace_root: &str,
) -> ShellDeleteAssessment {
    assess_inner(
        command,
        cwd,
        workspace_root,
        &shell_delete_audit_path(),
    )
}

/// Preflight a shell command for recursive deletes before execution.
/// Returns the user-facing block message when the command must not run.
pub(crate) fn blocked_shell_delete_message(
    command: &str,
    cwd: &str,
    workspace_root: &str,
) -> Option<String> {
    let assessment = assess_shell_delete_command(command, cwd, workspace_root);
    if assessment.action == ShellDeleteAction::Block {
        Some(format!(
            "Error: Blocked destructive command: {}",
            assessment.reason.unwrap_or_default()
        ))
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_root(label: &str) -> PathBuf {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "sa-shell-guard-{label}-{}-{nanos}",
            std::process::id()
        ));
        std::fs::create_dir_all(dir.join(".git")).unwrap();
        std::fs::create_dir_all(dir.join("node_modules")).unwrap();
        std::fs::create_dir_all(dir.join("dist")).unwrap();
        dir
    }

    fn assess(root: &Path, command: &str, cwd: Option<&Path>) -> ShellDeleteAssessment {
        let audit = root.join("config/logs/shell-delete-audit.jsonl");
        let cwd_text = cwd.unwrap_or(root).to_string_lossy().into_owned();
        let root_text = root.to_string_lossy().into_owned();
        assess_inner(command, &cwd_text, &root_text, &audit)
    }

    #[test]
    fn allows_ordinary_commands_and_workspace_deletes() {
        let root = temp_root("allow");
        let root_display = root.to_string_lossy();
        assert_eq!(assess(&root, "git status", None).action, ShellDeleteAction::Allow);
        assert_eq!(assess(&root, "bun run build", None).action, ShellDeleteAction::Allow);
        assert_eq!(assess(&root, "rm -rf node_modules", None).action, ShellDeleteAction::Allow);
        assert_eq!(
            assess(&root, "Remove-Item -Recurse -Force dist", None).action,
            ShellDeleteAction::Allow
        );
        let nested = root.join("node_modules");
        assert_eq!(
            assess(
                &root,
                &format!("rm -rf \"{}\"", nested.to_string_lossy()),
                None
            )
            .action,
            ShellDeleteAction::Allow
        );
        let _ = root_display;
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn blocks_workspace_root_deletes() {
        let root = temp_root("root");
        let root_display = root.to_string_lossy().into_owned();
        assert_eq!(
            assess(&root, &format!("rm -rf \"{root_display}\""), None).action,
            ShellDeleteAction::Block
        );
        assert_eq!(assess(&root, "rm -rf .", None).action, ShellDeleteAction::Block);
        assert_eq!(
            assess(&root, &format!("Remove-Item -Recurse -Force \"{root_display}\""), None).action,
            ShellDeleteAction::Block
        );
        assert_eq!(
            assess(&root, &format!("rmdir /s /q \"{root_display}\""), None).action,
            ShellDeleteAction::Block
        );
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn blocks_git_metadata_and_volume_root() {
        let root = temp_root("git");
        let git_display = root.join(".git").to_string_lossy().into_owned();
        assert_eq!(
            assess(&root, &format!("rm -rf \"{git_display}\""), None).action,
            ShellDeleteAction::Block
        );
        assert_eq!(
            assess(&root, &format!("Remove-Item -Recurse \"{git_display}\""), None).action,
            ShellDeleteAction::Block
        );
        let volume = volume_root_for(&canonicalize_path(&root));
        assert_eq!(
            assess(
                &root,
                &format!("rm -rf \"{}\"", volume.to_string_lossy()),
                None
            )
            .action,
            ShellDeleteAction::Block
        );
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn blocks_ancestor_of_workspace_from_subdirectory() {
        let root = temp_root("ancestor");
        let nested = root.join("dist");
        let root_display = root.to_string_lossy().into_owned();
        assert_eq!(
            assess(&root, &format!("rm -rf \"{root_display}\""), Some(&nested)).action,
            ShellDeleteAction::Block
        );
        assert_eq!(
            assess(&root, "rm -rf ..", Some(&nested)).action,
            ShellDeleteAction::Block
        );
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn blocks_wildcard_delete_whose_base_contains_workspace() {
        let root = temp_root("glob");
        let wildcard = root.join("*").to_string_lossy().into_owned();
        assert_eq!(
            assess(&root, &format!("rm -rf \"{wildcard}\""), None).action,
            ShellDeleteAction::Block
        );
        assert_eq!(
            assess(
                &root,
                &format!("Remove-Item -Recurse \"{wildcard}\""),
                None
            )
            .action,
            ShellDeleteAction::Block
        );
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn blocks_chained_destructive_segment() {
        let root = temp_root("chain");
        let root_display = root.to_string_lossy().into_owned();
        assert_eq!(
            assess(&root, &format!("echo ok; rm -rf \"{root_display}\""), None).action,
            ShellDeleteAction::Block
        );
        assert_eq!(
            assess(
                &root,
                &format!("git status && Remove-Item -Recurse -Force \"{root_display}\""),
                None
            )
            .action,
            ShellDeleteAction::Block
        );
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn audits_dynamic_targets() {
        let root = temp_root("dynamic");
        assert_eq!(assess(&root, "rm -rf $TARGET_DIR", None).action, ShellDeleteAction::Audit);
        assert_eq!(
            assess(&root, "Remove-Item -Recurse -Force $env:TEMP", None).action,
            ShellDeleteAction::Audit
        );
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn writes_block_entry_to_audit_log() {
        let root = temp_root("audit");
        let root_display = root.to_string_lossy().into_owned();
        assert_eq!(
            assess(&root, &format!("rm -rf \"{root_display}\""), None).action,
            ShellDeleteAction::Block
        );
        let audit_path = root.join("config/logs/shell-delete-audit.jsonl");
        let text = std::fs::read_to_string(&audit_path).unwrap();
        let last = text.trim().lines().last().unwrap();
        let entry: Value = serde_json::from_str(last).unwrap();
        assert_eq!(entry["action"], "block");
        assert!(entry["reason"].as_str().unwrap().to_lowercase().contains("workspace"));
        let _ = std::fs::remove_dir_all(&root);
    }
}
