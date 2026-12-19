// File/shell tool family: read/write/edit/search/list/glob arms from
// execute_tool plus apply_patch, as standalone executors.
use std::path::{Path, PathBuf};

use serde_json::Value;

use crate::git_tools::{execute_git_action, execute_git_worktree};
use crate::shell_delete_guard::blocked_shell_delete_message;
use crate::host::{
    acquire_write_lock, ask_permission, collect_read_paths, collect_writes,
    command_refs_protected, execute_schedule, file_policy, glob_workspace,
    is_protected_config_path, release_write_lock, resolve_against_workspace, resolve_path,
    scope_denied, shell_policy, sub_scope_allows, Policy, ToolCallAccum,
    TurnRequest,
};
use crate::exec_helpers::{run_shell_command_with_timeout, search_workspace_page_from};

#[derive(Clone)]
struct TextEdit {
    file_path: String,
    target: String,
    replacement: String,
    start_line: Option<i64>,
    end_line: Option<i64>,
    allow_multiple: bool,
}

fn apply_text_replacement(
    content: &str,
    target: &str,
    replacement: &str,
    allow_multiple: bool,
) -> Result<String, String> {
    if target.is_empty() {
        return Err("targetContent must be non-empty".to_string());
    }
    let count = content.matches(target).count();
    if count == 0 {
        return Err("target content not found".to_string());
    }
    if count > 1 && !allow_multiple {
        return Err(format!(
            "target content occurs {count} times; narrow it or set allowMultiple"
        ));
    }
    Ok(if allow_multiple {
        content.replace(target, replacement)
    } else {
        content.replacen(target, replacement, 1)
    })
}

fn apply_edit_to_content(content: &str, edit: &TextEdit) -> Result<String, String> {
    if let (Some(start), Some(end)) = (edit.start_line, edit.end_line) {
        let mut lines: Vec<String> = content.split('\n').map(|s| s.to_string()).collect();
        let total = lines.len() as i64;
        if start < 1 || end < start || end > total {
            return Err(format!(
                "line range {start}-{end} out of bounds (file has {total} lines)"
            ));
        }
        if !edit.target.is_empty() {
            let slice = lines[(start - 1) as usize..end as usize].join("\n");
            let slice_norm = slice.replace("\r\n", "\n");
            let target_norm = edit.target.replace("\r\n", "\n");
            if !slice_norm.contains(&target_norm) {
                return Err(format!(
                    "target content not found in line range {start}-{end}"
                ));
            }
        }
        let replacement_lines: Vec<String> =
            edit.replacement.split('\n').map(|s| s.to_string()).collect();
        lines.splice((start - 1) as usize..end as usize, replacement_lines);
        return Ok(lines.join("\n"));
    }
    apply_text_replacement(content, &edit.target, &edit.replacement, edit.allow_multiple)
}

fn edits_written_present(written: &str, edits: &[TextEdit]) -> bool {
    edits
        .iter()
        .all(|edit| edit.replacement.is_empty() || written.contains(&edit.replacement))
}

fn edit_item_from_value(v: &Value, fallback_path: &str) -> TextEdit {
    let get = |key: &str| {
        v.get(key)
            .and_then(|x| x.as_str())
            .unwrap_or("")
            .to_string()
    };
    let mut file_path = get("filePath");
    if file_path.is_empty() {
        file_path = get("path");
    }
    if file_path.is_empty() {
        file_path = fallback_path.to_string();
    }
    TextEdit {
        file_path,
        target: get("targetContent"),
        replacement: get("replacementContent"),
        start_line: v.get("startLine").and_then(|x| x.as_i64()),
        end_line: v.get("endLine").and_then(|x| x.as_i64()),
        allow_multiple: v
            .get("allowMultiple")
            .and_then(|x| x.as_bool())
            .unwrap_or(false),
    }
}

/// SSH-workspace apply_patch branch (slice 177): same patch
/// application as the local executor, IO through the proxy.
fn apply_patch_ssh(
    req: &TurnRequest,
    proxy: &crate::ssh_proxy::SshProxy,
    patches: &[(String, String)],
) -> (String, bool) {
    let mut lines: Vec<String> = Vec::new();
    let mut any_error = false;
    for (fp, patch_content) in patches {
        if let Err(msg) = acquire_write_lock(req, fp) {
            any_error = true;
            lines.push(msg);
            continue;
        }
        let is_creation = patch_content.contains("--- /dev/null");
        let is_deletion = patch_content.contains("+++ /dev/null");
        let content = if is_creation {
            String::new()
        } else {
            match proxy
                .read_bytes(fp)
                .and_then(|bytes| String::from_utf8(bytes).map_err(|e| e.to_string()))
            {
                Ok(c) => c,
                Err(e) => {
                    any_error = true;
                    lines.push(format!("Error patching {fp}: {e}"));
                    release_write_lock(req, fp);
                    continue;
                }
            }
        };
        let applied = if patch_content.contains("<<<<<<< SEARCH") {
            apply_search_replace_blocks(&content, patch_content)
        } else {
            apply_unified_diff(&content, patch_content)
        };
        match applied {
            Ok(new_content) => {
                if is_deletion {
                    let _ = proxy.delete_file(fp);
                    lines.push(format!("Patched {fp} (deleted)"));
                } else {
                    match proxy.write_bytes(fp, new_content.as_bytes()) {
                        Ok(()) => lines.push(format!("Patched {fp}")),
                        Err(e) => {
                            any_error = true;
                            lines.push(format!("Error patching {fp}: {e}"));
                        }
                    }
                }
            }
            Err(e) => {
                any_error = true;
                lines.push(format!("Error patching {fp}: {e}"));
            }
        }
        release_write_lock(req, fp);
    }
    (lines.join("\n"), any_error)
}

/// SSH-workspace grouped-edits branch (slice 177): shared by
/// replace_file_content and multi_replace_file_content.
fn apply_edits_grouped_ssh(
    req: &TurnRequest,
    tc: &ToolCallAccum,
    args: &Value,
    description: &str,
    proxy: &crate::ssh_proxy::SshProxy,
    groups: Vec<(String, Vec<TextEdit>)>,
) -> (String, bool) {
    let remote_paths: Vec<String> = groups
        .iter()
        .map(|(p, _)| proxy.normalize_posix_path(p).unwrap_or_else(|_| p.clone()))
        .collect();
    if file_policy(req, &remote_paths, true) == Policy::Prompt
        && !ask_permission(
            req,
            tc,
            args,
            description,
            remote_paths.iter().any(|p| is_protected_config_path(p)),
        )
    {
        return ("Permission denied by user".to_string(), true);
    }
    let mut lines: Vec<String> = Vec::new();
    let mut any_error = false;
    for (display, edits) in &groups {
        if let Err(msg) = acquire_write_lock(req, display) {
            any_error = true;
            lines.push(msg);
            continue;
        }
        let content = match proxy
            .read_bytes(display)
            .and_then(|bytes| String::from_utf8(bytes).map_err(|e| e.to_string()))
        {
            Ok(c) => c,
            Err(e) => {
                any_error = true;
                lines.push(format!("Error editing {display}: {e}"));
                release_write_lock(req, display);
                continue;
            }
        };
        let mut current = content.clone();
        let mut failed: Option<String> = None;
        for edit in edits {
            match apply_edit_to_content(&current, edit) {
                Ok(next) => current = next,
                Err(e) => {
                    failed = Some(e);
                    break;
                }
            }
        }
        match failed {
            Some(e) => {
                any_error = true;
                lines.push(format!("Error editing {display}: {e}"));
            }
            None => match proxy.write_bytes(display, current.as_bytes()) {
                Ok(()) => {
                    let verified = proxy
                        .read_bytes(display)
                        .ok()
                        .and_then(|bytes| String::from_utf8(bytes).ok())
                        .map(|written| edits_written_present(&written, edits))
                        .unwrap_or(false);
                    if verified {
                        lines.push(format!("Edited {display}"));
                    } else {
                        let _ = proxy.write_bytes(display, content.as_bytes());
                        any_error = true;
                        lines.push(format!(
                            "Error editing {display}: Post-write verification failed for {display} (replacement not found after write). Changes rolled back."
                        ));
                    }
                }
                Err(e) => {
                    any_error = true;
                    lines.push(format!("Error editing {display}: {e}"));
                }
            },
        }
        release_write_lock(req, display);
    }
    (lines.join("\n"), any_error)
}

fn apply_edits_grouped(
    req: &TurnRequest,
    tc: &ToolCallAccum,
    args: &Value,
    description: &str,
    groups: Vec<(String, Vec<TextEdit>)>,
) -> (String, bool) {
    let resolved_paths: Vec<String> = groups
        .iter()
        .map(|(p, _)| resolve_against_workspace(&req.workspace, p))
        .collect();
    if !sub_scope_allows(req, &resolved_paths) {
        return scope_denied();
    }
    if file_policy(req, &resolved_paths, true) == Policy::Prompt
        && !ask_permission(
            req,
            tc,
            args,
            description,
            resolved_paths.iter().any(|p| is_protected_config_path(p)),
        )
    {
        return ("Permission denied by user".to_string(), true);
    }
    let mut lines: Vec<String> = Vec::new();
    let mut any_error = false;
    for (display, edits) in &groups {
        let resolved = resolve_against_workspace(&req.workspace, display);
        if let Err(msg) = acquire_write_lock(req, display) {
            any_error = true;
            lines.push(msg);
            continue;
        }
        let content = match std::fs::read_to_string(&resolved) {
            Ok(c) => c,
            Err(e) => {
                any_error = true;
                lines.push(format!("Error editing {display}: {e}"));
                release_write_lock(req, display);
                continue;
            }
        };
        let mut current = content.clone();
        let mut failed: Option<String> = None;
        for edit in edits {
            match apply_edit_to_content(&current, edit) {
                Ok(next) => current = next,
                Err(e) => {
                    failed = Some(e);
                    break;
                }
            }
        }
        match failed {
            Some(e) => {
                any_error = true;
                lines.push(format!("Error editing {display}: {e}"));
            }
            None => match std::fs::write(&resolved, &current) {
                Ok(()) => {
                    let verified = std::fs::read_to_string(&resolved)
                        .map(|written| edits_written_present(&written, edits))
                        .unwrap_or(false);
                    if verified {
                        lines.push(format!("Edited {display}"));
                    } else {
                        let _ = std::fs::write(&resolved, &content);
                        any_error = true;
                        lines.push(format!(
                            "Error editing {display}: Post-write verification failed for {display} (replacement not found after write). Changes rolled back."
                        ));
                    }
                }
                Err(e) => {
                    any_error = true;
                    lines.push(format!("Error editing {display}: {e}"));
                }
            },
        }
        release_write_lock(req, display);
    }
    (lines.join("\n"), any_error)
}

fn trim_one_newline(s: &str) -> &str {
    let s = s.strip_prefix("\r\n").unwrap_or(s);
    let s = if s.starts_with('\n') { &s[1..] } else { s };
    let s = s.strip_suffix("\r\n").unwrap_or(s);
    s.strip_suffix('\n').unwrap_or(s)
}

fn apply_search_replace_blocks(content: &str, patch: &str) -> Result<String, String> {
    let mut result = content.to_string();
    let mut rest = patch;
    let mut applied = 0usize;
    loop {
        let Some(start) = rest.find("<<<<<<< SEARCH") else {
            break;
        };
        let after = &rest[start + "<<<<<<< SEARCH".len()..];
        let Some(mid) = after.find("=======") else {
            return Err("malformed search-replace block: missing =======".to_string());
        };
        let search = trim_one_newline(&after[..mid]);
        let after2 = &after[mid + "=======".len()..];
        let Some(end) = after2.find(">>>>>>> REPLACE") else {
            return Err("malformed search-replace block: missing >>>>>>> REPLACE".to_string());
        };
        let replace = trim_one_newline(&after2[..end]);
        result = apply_text_replacement(&result, search, replace, false)?;
        applied += 1;
        rest = &after2[end + ">>>>>>> REPLACE".len()..];
    }
    if applied == 0 {
        return Err("no search-replace blocks found".to_string());
    }
    Ok(result)
}

fn apply_unified_diff(content: &str, patch: &str) -> Result<String, String> {
    struct Hunk {
        old_start: i64,
        lines: Vec<(char, String)>,
    }
    let mut hunks: Vec<Hunk> = Vec::new();
    for line in patch.lines() {
        if let Some(rest) = line.strip_prefix("@@") {
            let old_start = rest
                .split('-')
                .nth(1)
                .and_then(|s| s.split(|c: char| c == ',' || c == ' ').next())
                .and_then(|s| s.parse::<i64>().ok())
                .unwrap_or(0);
            hunks.push(Hunk {
                old_start,
                lines: Vec::new(),
            });
            continue;
        }
        if let Some(hunk) = hunks.last_mut() {
            let mut chars = line.chars();
            if let Some(kind) = chars.next() {
                let text = chars.collect::<String>();
                hunk.lines.push((kind, text));
            }
        }
    }
    if hunks.is_empty() {
        return Err("no hunks found in patch".to_string());
    }
    let trailing_nl = content.ends_with('\n') || content.is_empty();
    let mut result: Vec<String> = content.lines().map(|s| s.to_string()).collect();
    let mut delta: i64 = 0;
    for hunk in &hunks {
        let expected_old: Vec<String> = hunk
            .lines
            .iter()
            .filter(|(k, _)| *k == ' ' || *k == '-')
            .map(|(_, t)| t.clone())
            .collect();
        let expected_new: Vec<String> = hunk
            .lines
            .iter()
            .filter(|(k, _)| *k == ' ' || *k == '+')
            .map(|(_, t)| t.clone())
            .collect();
        let matches_at = |start: usize, lines: &Vec<String>| -> bool {
            start + expected_old.len() <= lines.len()
                && lines[start..start + expected_old.len()] == expected_old[..]
        };
        let mut pos = if hunk.old_start <= 0 {
            0usize
        } else {
            (hunk.old_start - 1 + delta).max(0) as usize
        };
        if !matches_at(pos, &result) {
            let mut found = None;
            let mut i = pos;
            while i + expected_old.len() <= result.len() {
                if matches_at(i, &result) {
                    found = Some(i);
                    break;
                }
                i += 1;
            }
            match found {
                Some(i) => pos = i,
                None => {
                    return Err(format!(
                        "hunk context not found near line {}",
                        hunk.old_start
                    ))
                }
            }
        }
        let old_len = expected_old.len();
        let new_len = expected_new.len();
        result.splice(pos..pos + old_len, expected_new.iter().cloned());
        delta += new_len as i64 - old_len as i64;
    }
    let mut out = result.join("\n");
    if trailing_nl && !out.is_empty() {
        out.push('\n');
    }
    Ok(out)
}

pub(crate) fn execute_apply_patch(
    req: &TurnRequest,
    tc: &ToolCallAccum,
    args: &Value,
    description: &str,
) -> (String, bool) {
    let mut patches: Vec<(String, String)> = Vec::new();
    if let Some(items) = args.get("patches").and_then(|v| v.as_array()) {
        for item in items {
            let fp = item
                .get("filePath")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let pc = item
                .get("patchContent")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            patches.push((fp, pc));
        }
    }
    if patches.is_empty() {
        let fp = args
            .get("filePath")
            .or_else(|| args.get("path"))
            .or_else(|| args.get("file"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let pc = args
            .get("patchContent")
            .or_else(|| args.get("patch"))
            .or_else(|| args.get("content"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        if !fp.trim().is_empty() && !pc.is_empty() {
            patches.push((fp, pc));
        }
    }
    if patches.is_empty() {
        return (
            "Error: Single-file patch invocation is disabled in both single and multi modes. Always pass patches as an array, including for one file: { patches: [{ filePath, patchContent }] }."
                .to_string(),
            true,
        );
    }
    if patches.len() > 50 {
        return (
            "Error: apply_patch accepts at most 50 patches per batch.".to_string(),
            true,
        );
    }
    let mut seen: Vec<String> = Vec::new();
    for (fp, pc) in &patches {
        if fp.trim().is_empty() || pc.is_empty() {
            return (
                "Error: Every patches[] item must include filePath and string patchContent."
                    .to_string(),
                true,
            );
        }
        let resolved = resolve_against_workspace(&req.workspace, fp);
        let key = resolved.to_lowercase();
        if seen.contains(&key) {
            return (
                format!(
                    "Error: Duplicate file in patches[]: {fp}. Each file may appear once per batch."
                ),
                true,
            );
        }
        seen.push(key);
    }
    let resolved_paths: Vec<String> = patches
        .iter()
        .map(|(fp, _)| resolve_against_workspace(&req.workspace, fp))
        .collect();
    if !sub_scope_allows(req, &resolved_paths) {
        return scope_denied();
    }
    if file_policy(req, &resolved_paths, true) == Policy::Prompt
        && !ask_permission(
            req,
            tc,
            args,
            description,
            resolved_paths.iter().any(|p| is_protected_config_path(p)),
        )
    {
        return ("Permission denied by user".to_string(), true);
    }
    if let Some(proxy) = crate::ssh_proxy::current_for_workspace(&req.workspace) {
        return apply_patch_ssh(req, &proxy, &patches);
    }
    let mut lines: Vec<String> = Vec::new();
    let mut any_error = false;
    for ((fp, patch_content), resolved) in patches.iter().zip(resolved_paths.iter()) {
        if let Err(msg) = acquire_write_lock(req, fp) {
            any_error = true;
            lines.push(msg);
            continue;
        }
        let is_creation = patch_content.contains("--- /dev/null");
        let is_deletion = patch_content.contains("+++ /dev/null");
        let content = if is_creation {
            String::new()
        } else {
            match std::fs::read_to_string(resolved) {
                Ok(c) => c,
                Err(e) => {
                    any_error = true;
                    lines.push(format!("Error patching {fp}: {e}"));
                    release_write_lock(req, fp);
                    continue;
                }
            }
        };
        let applied = if patch_content.contains("<<<<<<< SEARCH") {
            apply_search_replace_blocks(&content, patch_content)
        } else {
            apply_unified_diff(&content, patch_content)
        };
        match applied {
            Ok(new_content) => {
                if is_deletion {
                    let _ = std::fs::remove_file(resolved);
                    lines.push(format!("Patched {fp} (deleted)"));
                } else {
                    if let Some(parent) = Path::new(resolved).parent() {
                        let _ = std::fs::create_dir_all(parent);
                    }
                    match std::fs::write(resolved, &new_content) {
                        Ok(()) => lines.push(format!("Patched {fp}")),
                        Err(e) => {
                            any_error = true;
                            lines.push(format!("Error patching {fp}: {e}"));
                        }
                    }
                }
            }
            Err(e) => {
                any_error = true;
                lines.push(format!("Error patching {fp}: {e}"));
            }
        }
        release_write_lock(req, fp);
    }
    (lines.join("\n"), any_error)
}

fn command_timeout_ms(args: &Value) -> u64 {
    let parsed = match args.get("timeout") {
        Some(Value::Number(n)) => n.as_f64(),
        Some(Value::String(s)) => s.trim().parse::<f64>().ok(),
        Some(Value::Bool(b)) => Some(if *b { 1.0 } else { 0.0 }),
        _ => None,
    };
    match parsed.filter(|n| n.is_finite() && *n > 0.0) {
        Some(n) => n.floor().clamp(1000.0, 3_600_000.0) as u64,
        None => 120_000,
    }
}

pub(crate) fn execute_run_command(req: &TurnRequest, tc: &ToolCallAccum, args: &Value, description: &str) -> (String, bool) {
    let get_str = |key: &str| {
        args.get(key)
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string()
    };
    let mut command = get_str("command");
    if command.trim().is_empty() {
        command = get_str("cmd");
    }
    if command.trim().is_empty() {
        return ("Error: run_command requires a non-empty command".to_string(), true);
    }
    let timeout_ms = command_timeout_ms(args);
    let ssh_proxy = crate::ssh_proxy::current_for_workspace(&req.workspace);
    let cwd_arg = get_str("cwd");
    let target_cwd = if cwd_arg.trim().is_empty() {
        req.workspace.clone()
    } else {
        resolve_against_workspace(&req.workspace, &cwd_arg)
    };
    if ssh_proxy.is_none() {
        if let Some(blocked) = blocked_shell_delete_message(&command, &target_cwd, &req.workspace) {
            return (blocked, true);
        }
    }
    if shell_policy(req, &command) == Policy::Prompt
        && !ask_permission(req, tc, args, description, command_refs_protected(&command))
    {
        return ("Permission denied by user".to_string(), true);
    }
    if let Some(proxy) = ssh_proxy {
        return match proxy.exec(&command, Some("."), timeout_ms as i64) {
            Ok((stdout, stderr, code)) => {
                let mut text = stdout;
                if !stderr.is_empty() {
                    if !text.is_empty() && !text.ends_with('\n') {
                        text.push('\n');
                    }
                    text.push_str(&stderr);
                }
                (text.chars().take(100_000).collect(), code != 0)
            }
            Err(e) => (e, true),
        };
    }
    run_shell_command_with_timeout(&target_cwd, &command, timeout_ms)
}

pub(crate) fn execute_read_file(req: &TurnRequest, tc: &ToolCallAccum, args: &Value, description: &str) -> (String, bool) {
    let get_str = |key: &str| {
        args.get(key)
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string()
    };
    let paths = collect_read_paths(args);
    if paths.is_empty() {
        return ("Error: read_file requires filePaths".to_string(), true);
    }
    if let Some(proxy) = crate::ssh_proxy::current_for_workspace(&req.workspace) {
        return execute_read_file_ssh(req, tc, args, description, &proxy, &paths);
    }
    let resolved_paths: Vec<String> = paths
        .iter()
        .map(|p| resolve_against_workspace(&req.workspace, p))
        .collect();
    if !sub_scope_allows(req, &resolved_paths) {
        return scope_denied();
    }
    if file_policy(req, &resolved_paths, false) == Policy::Prompt
        && !ask_permission(
            req,
            tc,
            args,
            description,
            resolved_paths.iter().any(|p| is_protected_config_path(p)),
        )
    {
        return ("Permission denied by user".to_string(), true);
    }
    let global_offset = args
        .get("offset")
        .and_then(|v| v.as_f64())
        .filter(|n| *n >= 1.0)
        .map(|n| n as usize)
        .unwrap_or(1);
    let global_limit = args
        .get("limit")
        .and_then(|v| v.as_f64())
        .filter(|n| *n >= 1.0)
        .map(|n| (n as usize).min(5000))
        .unwrap_or(800);
    let mut per_file_ranges: std::collections::HashMap<String, (Option<usize>, Option<usize>)> =
        std::collections::HashMap::new();
    if let Some(items) = args.get("filePaths").and_then(|v| v.as_array()) {
        for item in items {
            if item.is_object() {
                if let Some(p) = item
                    .get("path")
                    .or_else(|| item.get("filePath"))
                    .and_then(|v| v.as_str())
                {
                    let off = item
                        .get("offset")
                        .and_then(|v| v.as_f64())
                        .filter(|n| *n >= 1.0)
                        .map(|n| n as usize);
                    let lim = item
                        .get("limit")
                        .and_then(|v| v.as_f64())
                        .filter(|n| *n >= 1.0)
                        .map(|n| n as usize);
                    if off.is_some() || lim.is_some() {
                        per_file_ranges.insert(p.to_string(), (off, lim));
                    }
                }
            }
        }
    }
    let mut sections: Vec<String> = Vec::new();
    let mut any_error = false;
    for (display, resolved) in paths.iter().zip(resolved_paths.iter()) {
        match std::fs::read(resolved) {
            Ok(bytes) => {
                let text = String::from_utf8_lossy(&bytes).into_owned();
                let range = per_file_ranges
                    .get(display)
                    .cloned()
                    .unwrap_or((None, None));
                let start = range.0.unwrap_or(global_offset).saturating_sub(1);
                let body: String = text
                    .lines()
                    .skip(start)
                    .take(range.1.unwrap_or(global_limit))
                    .collect::<Vec<_>>()
                    .join("\n");
                if paths.len() == 1 {
                    sections.push(body);
                } else {
                    sections.push(format!("--- {display} ---\n{body}"));
                }
            }
            Err(e) => {
                any_error = true;
                sections.push(format!("Error reading {display}: {e}"));
            }
        }
    }
    (sections.join("\n\n"), any_error)
}

/// SSH-workspace read_file branch (slice 176): reads through the
/// OpenSSH proxy with TS boundary + binary-text rules; range and
/// section formatting mirror the local executor.
fn execute_read_file_ssh(
    req: &TurnRequest,
    tc: &ToolCallAccum,
    args: &Value,
    description: &str,
    proxy: &crate::ssh_proxy::SshProxy,
    paths: &[String],
) -> (String, bool) {
    let remote_paths: Vec<String> = paths
        .iter()
        .map(|p| proxy.normalize_posix_path(p).unwrap_or_else(|_| p.clone()))
        .collect();
    if file_policy(req, &remote_paths, false) == Policy::Prompt
        && !ask_permission(
            req,
            tc,
            args,
            description,
            remote_paths.iter().any(|p| is_protected_config_path(p)),
        )
    {
        return ("Permission denied by user".to_string(), true);
    }
    let global_offset = args
        .get("offset")
        .and_then(|v| v.as_f64())
        .filter(|n| *n >= 1.0)
        .map(|n| n as usize)
        .unwrap_or(1);
    let global_limit = args
        .get("limit")
        .and_then(|v| v.as_f64())
        .filter(|n| *n >= 1.0)
        .map(|n| (n as usize).min(5000))
        .unwrap_or(800);
    let mut per_file_ranges: std::collections::HashMap<String, (Option<usize>, Option<usize>)> =
        std::collections::HashMap::new();
    if let Some(items) = args.get("filePaths").and_then(|v| v.as_array()) {
        for item in items {
            if let Some(p) = item
                .get("path")
                .or_else(|| item.get("filePath"))
                .and_then(|v| v.as_str())
            {
                let off = item
                    .get("offset")
                    .and_then(|v| v.as_f64())
                    .filter(|n| *n >= 1.0)
                    .map(|n| n as usize);
                let lim = item
                    .get("limit")
                    .and_then(|v| v.as_f64())
                    .filter(|n| *n >= 1.0)
                    .map(|n| n as usize);
                if off.is_some() || lim.is_some() {
                    per_file_ranges.insert(p.to_string(), (off, lim));
                }
            }
        }
    }
    let mut sections: Vec<String> = Vec::new();
    let mut any_error = false;
    for display in paths {
        match proxy.read_bytes(display) {
            Ok(bytes) => {
                let check_len = bytes.len().min(8192);
                if bytes[..check_len].contains(&0) {
                    any_error = true;
                    sections.push(format!(
                        "Error reading {display}: Cannot read binary file \"{display}\" over SSH as text"
                    ));
                    continue;
                }
                let text = String::from_utf8_lossy(&bytes).into_owned();
                let range = per_file_ranges
                    .get(display)
                    .cloned()
                    .unwrap_or((None, None));
                let start = range.0.unwrap_or(global_offset).saturating_sub(1);
                let body: String = text
                    .lines()
                    .skip(start)
                    .take(range.1.unwrap_or(global_limit))
                    .collect::<Vec<_>>()
                    .join("\n");
                if paths.len() == 1 {
                    sections.push(body);
                } else {
                    sections.push(format!("--- {display} ---\n{body}"));
                }
            }
            Err(e) => {
                any_error = true;
                sections.push(format!("Error reading {display}: {e}"));
            }
        }
    }
    (sections.join("\n\n"), any_error)
}

/// SSH-workspace write_file branch (slice 176).
fn execute_write_file_ssh(
    req: &TurnRequest,
    tc: &ToolCallAccum,
    args: &Value,
    description: &str,
    proxy: &crate::ssh_proxy::SshProxy,
    items: &[(String, String, bool)],
) -> (String, bool) {
    let remote_paths: Vec<String> = items
        .iter()
        .map(|(p, _, _)| proxy.normalize_posix_path(p).unwrap_or_else(|_| p.clone()))
        .collect();
    if file_policy(req, &remote_paths, true) == Policy::Prompt
        && !ask_permission(
            req,
            tc,
            args,
            description,
            remote_paths.iter().any(|p| is_protected_config_path(p)),
        )
    {
        return ("Permission denied by user".to_string(), true);
    }
    let mut lines: Vec<String> = Vec::new();
    let mut any_error = false;
    for (path, content, overwrite) in items {
        if let Err(msg) = acquire_write_lock(req, path) {
            any_error = true;
            lines.push(msg);
            continue;
        }
        if !*overwrite && proxy.stat(path).is_ok() {
            any_error = true;
            lines.push(format!(
                "Error: File already exists and overwrite was set to false for {path}"
            ));
            release_write_lock(req, path);
            continue;
        }
        match proxy.write_bytes(path, content.as_bytes()) {
            Ok(()) => lines.push(format!("Wrote {path} ({} bytes)", content.len())),
            Err(e) => {
                any_error = true;
                lines.push(format!("Error writing {path}: {e}"));
            }
        }
        release_write_lock(req, path);
    }
    (lines.join("\n"), any_error)
}

pub(crate) fn execute_write_file(req: &TurnRequest, tc: &ToolCallAccum, args: &Value, description: &str) -> (String, bool) {
    let get_str = |key: &str| {
        args.get(key)
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string()
    };
    let items = collect_writes(args);
    if items.is_empty() {
        return ("Error: write_file requires files".to_string(), true);
    }
    if let Some(proxy) = crate::ssh_proxy::current_for_workspace(&req.workspace) {
        return execute_write_file_ssh(req, tc, args, description, &proxy, &items);
    }
    let resolved_paths: Vec<String> = items
        .iter()
        .map(|(p, _, _)| resolve_against_workspace(&req.workspace, p))
        .collect();
    if !sub_scope_allows(req, &resolved_paths) {
        return scope_denied();
    }
    if file_policy(req, &resolved_paths, true) == Policy::Prompt
        && !ask_permission(
            req,
            tc,
            args,
            description,
            resolved_paths.iter().any(|p| is_protected_config_path(p)),
        )
    {
        return ("Permission denied by user".to_string(), true);
    }
    let mut lines: Vec<String> = Vec::new();
    let mut any_error = false;
    for ((path, content, overwrite), resolved) in items.iter().zip(resolved_paths.iter()) {
        if let Err(msg) = acquire_write_lock(req, path) {
            any_error = true;
            lines.push(msg);
            continue;
        }
        if !*overwrite && Path::new(resolved).exists() {
            any_error = true;
            lines.push(format!(
                "Error: File already exists and overwrite was set to false for {path}"
            ));
            release_write_lock(req, path);
            continue;
        }
        if let Some(parent) = Path::new(resolved).parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        match std::fs::write(resolved, content) {
            Ok(()) => lines.push(format!("Wrote {path} ({} bytes)", content.len())),
            Err(e) => {
                any_error = true;
                lines.push(format!("Error writing {path}: {e}"));
            }
        }
        release_write_lock(req, path);
    }
    (lines.join("\n"), any_error)
}

pub(crate) fn execute_ripgrep_search(req: &TurnRequest, tc: &ToolCallAccum, args: &Value, description: &str) -> (String, bool) {
    let get_str = |key: &str| {
        args.get(key)
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string()
    };
    let mut pattern = get_str("pattern");
    if pattern.is_empty() {
        pattern = get_str("query");
    }
    if pattern.is_empty() {
        return ("Error: ripgrep_search requires a pattern".to_string(), true);
    }
    let root_arg = get_str("path");
    let resolved_root = if root_arg.is_empty() {
        resolve_path(&req.workspace)
    } else {
        resolve_against_workspace(&req.workspace, &root_arg)
    };
    if !sub_scope_allows(req, std::slice::from_ref(&resolved_root)) {
        return scope_denied();
    }
    if file_policy(req, std::slice::from_ref(&resolved_root), false) == Policy::Prompt
        && !ask_permission(
            req,
            tc,
            args,
            description,
            is_protected_config_path(&resolved_root),
        )
    {
        return ("Permission denied by user".to_string(), true);
    }
    if let Some(proxy) = crate::ssh_proxy::current_for_workspace(&req.workspace) {
        let root_remote = match proxy.normalize_posix_path(if root_arg.is_empty() {
            "."
        } else {
            &root_arg
        }) {
            Ok(r) => r,
            Err(e) => return (format!("Error: {e}"), true),
        };
        let esc = crate::ssh_proxy::escape_shell_arg;
        let cmd = format!(
            "rg -F -n --no-heading -e {} -- {} 2>/dev/null || grep -rn -F -e {} -- {}",
            esc(&pattern),
            esc(&root_remote),
            esc(&pattern),
            esc(&root_remote)
        );
        let (offset, limit) = rg_pagination(args);
        return match proxy.exec(&cmd, Some("."), 120_000) {
            Ok((stdout, _stderr, _code)) => {
                let mut lines: Vec<String> = stdout
                    .lines()
                    .filter(|line| !line.trim().is_empty())
                    .map(|line| line.trim_end().to_string())
                    .collect();
                if lines.is_empty() {
                    return ("No matches found.".to_string(), false);
                }
                // Bound the collectable set so pagination stays predictable and
                // a huge remote match list cannot flood the turn.
                lines.truncate(2_000);
                (page_match_lines(&lines, offset, limit), false)
            }
            Err(e) => (format!("Error: {e}"), true),
        };
    }
    let (offset, limit) = rg_pagination(args);
    (
        search_workspace_page_from(&req.workspace, &resolved_root, &pattern, offset, limit),
        false,
    )
}

/// Zero-based offset and page size for `ripgrep_search` (limit 1..=200).
fn rg_pagination(args: &Value) -> (usize, usize) {
    let offset = args.get("offset").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
    let limit = args
        .get("limit")
        .and_then(|v| v.as_u64())
        .filter(|n| *n >= 1)
        .map(|n| n.min(200) as usize)
        .unwrap_or(200);
    (offset, limit)
}

/// Page a pre-collected match list and append the same next-offset hint the
/// local search emits, so remote and local `ripgrep_search` behave alike.
fn page_match_lines(lines: &[String], offset: usize, limit: usize) -> String {
    let limit = limit.clamp(1, 200);
    let total = lines.len();
    let start = offset.min(total);
    let end = (start + limit).min(total);
    let mut out = lines[start..end].join("\n");
    if end < total {
        out.push_str(&format!(
            "\n\nMore matches: {}. Next offset={}, limit={} (total {}).",
            total - end,
            end,
            limit,
            total
        ));
    }
    out
}

#[cfg(test)]
mod pagination_tests {
    use super::page_match_lines;

    #[test]
    fn pages_pre_collected_matches_with_next_offset_hint() {
        let lines: Vec<String> = (0..250)
            .map(|index| format!("src/f.rs:{}: hit {index}", index + 1))
            .collect();

        let first = page_match_lines(&lines, 0, 200);
        assert_eq!(first.matches("hit ").count(), 200);
        assert!(first.contains("Next offset=200"));

        let second = page_match_lines(&lines, 200, 200);
        assert_eq!(second.matches("hit ").count(), 50);
        assert!(!second.contains("Next offset="));
    }
}

pub(crate) fn execute_grep(req: &TurnRequest, tc: &ToolCallAccum, args: &Value, description: &str) -> (String, bool) {
    let get_str = |key: &str| {
        args.get(key)
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string()
    };
    let mut pattern = get_str("pattern");
    if pattern.is_empty() {
        pattern = get_str("query");
    }
    if pattern.is_empty() {
        return ("Error: grep pattern is required.".to_string(), true);
    }
    let is_regex = args.get("isRegex") != Some(&Value::Bool(false));
    let case_sensitive = args.get("caseSensitive") == Some(&Value::Bool(true));
    let pattern_owned = pattern.clone();
    let regex_text = if is_regex {
        if case_sensitive {
            pattern_owned.clone()
        } else {
            format!("(?i){}", pattern_owned)
        }
    } else if case_sensitive {
        regex::escape(&pattern_owned)
    } else {
        format!("(?i){}", regex::escape(&pattern_owned))
    };
    let compiled = match regex::Regex::new(&regex_text) {
        Ok(r) => r,
        Err(e) => return (format!("Error: {}", e), true),
    };
    let root_arg = get_str("path");
    let resolved_root = if root_arg.is_empty() {
        resolve_path(&req.workspace)
    } else {
        resolve_against_workspace(&req.workspace, &root_arg)
    };
    if !sub_scope_allows(req, std::slice::from_ref(&resolved_root)) {
        return scope_denied();
    }
    if file_policy(req, std::slice::from_ref(&resolved_root), false) == Policy::Prompt
        && !ask_permission(
            req,
            tc,
            args,
            description,
            is_protected_config_path(&resolved_root),
        )
    {
        return ("Permission denied by user".to_string(), true);
    }
    let include = get_str("include");
    if let Some(proxy) = crate::ssh_proxy::current_for_workspace(&req.workspace) {
        let root_remote = match proxy.normalize_posix_path(if root_arg.is_empty() {
            "."
        } else {
            &root_arg
        }) {
            Ok(r) => r,
            Err(e) => return (format!("Error: {e}"), true),
        };
        let esc = crate::ssh_proxy::escape_shell_arg;
        let rg_cmd = if !include.is_empty() && include != "*" {
            let pat = include.strip_prefix("**/").unwrap_or(&include);
            format!(
                "rg -n --no-heading -g {} -e {} -- {}",
                esc(pat),
                esc(&pattern_owned),
                esc(&root_remote)
            )
        } else {
            format!(
                "rg -n --no-heading -e {} -- {}",
                esc(&pattern_owned),
                esc(&root_remote)
            )
        };
        let cmd = format!(
            "{{ {rg_cmd} ; }} 2>/dev/null || grep -rn -e {} -- {}",
            esc(&pattern_owned),
            esc(&root_remote)
        );
        return match proxy.exec(&cmd, Some("."), 120_000) {
            Ok((stdout, _, _code)) => {
                (stdout.chars().take(100_000).collect::<String>(), false)
            }
            Err(e) => (format!("Error: {e}"), true),
        };
    }
    let include_matches = |name: &str| -> bool {
        if include.is_empty() || include == "*" {
            return true;
        }
        let pat = include.strip_prefix("**/").unwrap_or(&include);
        if let Some(suffix) = pat.strip_prefix('*') {
            name.ends_with(suffix)
        } else if pat.contains('*') {
            // Simple glob: split on '*', require ordered segments.
            let mut rest = name;
            for seg in pat.split('*') {
                if seg.is_empty() {
                    continue;
                }
                match rest.find(seg) {
                    Some(idx) => rest = &rest[idx + seg.len()..],
                    None => return false,
                }
            }
            true
        } else {
            name == pat || name.ends_with(&format!("/{}", pat))
        }
    };
    fn grep_collect(dir: &str, out: &mut Vec<PathBuf>, depth: usize) {
        if depth > 24 || out.len() >= 500 {
            return;
        }
        let Ok(entries) = std::fs::read_dir(dir) else {
            return;
        };
        let mut paths: Vec<PathBuf> =
            entries.filter_map(|e| e.ok().map(|e| e.path())).collect();
        paths.sort();
        for p in paths {
            let name = p.file_name().unwrap_or_default().to_string_lossy().into_owned();
            if p.is_dir() {
                if matches!(name.as_str(), ".git" | "node_modules" | "target") {
                    continue;
                }
                grep_collect(&p.to_string_lossy(), out, depth + 1);
            } else if p.is_file() {
                out.push(p);
                if out.len() >= 500 {
                    return;
                }
            }
        }
    }
    let is_file_root = Path::new(&resolved_root).is_file();
    let mut files: Vec<PathBuf> = Vec::new();
    if is_file_root {
        files.push(PathBuf::from(&resolved_root));
    } else {
        grep_collect(&resolved_root, &mut files, 0);
    }
    let root_norm = resolved_root.replace('\\', "/").trim_end_matches('/').to_string();
    let mut results: Vec<String> = Vec::new();
    for file in &files {
        let fname = file.file_name().unwrap_or_default().to_string_lossy().into_owned();
        if !include_matches(&fname) {
            continue;
        }
        let Ok(bytes) = std::fs::read(file) else {
            continue;
        };
        if bytes.len() > 1_000_000 || bytes.contains(&0) {
            continue;
        }
        let text = String::from_utf8_lossy(&bytes);
        let full = file.to_string_lossy().replace('\\', "/");
        let rel = if is_file_root {
            fname.clone()
        } else if let Some(stripped) = full.strip_prefix(&format!("{}/", root_norm)) {
            stripped.to_string()
        } else {
            full.clone()
        };
        for (i, line) in text.lines().enumerate() {
            if compiled.is_match(line) {
                results.push(format!("{}:{}: {}", rel, i + 1, line.trim()));
            }
        }
    }
    results.sort();
    let start = args
        .get("offset")
        .and_then(|v| v.as_f64())
        .map(|n| if n.is_finite() && n > 0.0 { n.floor() as usize } else { 0 })
        .unwrap_or(0);
    let limit = args
        .get("limit")
        .and_then(|v| v.as_f64())
        .map(|n| {
            if n.is_finite() && n >= 1.0 {
                (n.floor() as usize).min(200)
            } else if n.is_finite() {
                1
            } else {
                100
            }
        })
        .unwrap_or(100);
    if results.is_empty() {
        ("No matches found.".to_string(), false)
    } else {
        let page: Vec<&String> = results.iter().skip(start).take(limit).collect();
        let next_offset = start + page.len();
        let mut out_text = page
            .iter()
            .map(|s| s.as_str())
            .collect::<Vec<_>>()
            .join("\n");
        if next_offset < results.len() {
            out_text.push_str(&format!(
                "\n\nMore matches: {}. Next offset={}, limit={} (total {}).",
                results.len() - next_offset,
                next_offset,
                limit,
                results.len()
            ));
        }
        (out_text, false)
    }
}

pub(crate) fn execute_list_directory(req: &TurnRequest, tc: &ToolCallAccum, args: &Value, description: &str) -> (String, bool) {
    let get_str = |key: &str| {
        args.get(key)
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string()
    };
    let path_arg = get_str("path");
    if let Some(proxy) = crate::ssh_proxy::current_for_workspace(&req.workspace) {
        let remote = match proxy.normalize_posix_path(if path_arg.is_empty() {
            "."
        } else {
            &path_arg
        }) {
            Ok(r) => r,
            Err(e) => return (format!("Error listing directory: {e}"), true),
        };
        if file_policy(req, std::slice::from_ref(&remote), false) == Policy::Prompt
            && !ask_permission(req, tc, args, description, false)
        {
            return ("Permission denied by user".to_string(), true);
        }
        return match proxy.list_files(Some(if path_arg.is_empty() {
            "."
        } else {
            &path_arg
        })) {
            Ok(entries) => {
                let mut names: Vec<String> = entries
                    .into_iter()
                    .map(|(name, is_dir, _size)| {
                        if is_dir {
                            format!("{name}/")
                        } else {
                            name
                        }
                    })
                    .collect();
                names.sort();
                names.truncate(500);
                (names.join("\n"), false)
            }
            Err(e) => (format!("Error listing directory: {e}"), true),
        };
    }
    let resolved = if path_arg.is_empty() {
        resolve_path(&req.workspace)
    } else {
        resolve_against_workspace(&req.workspace, &path_arg)
    };
    if !sub_scope_allows(req, std::slice::from_ref(&resolved)) {
        return scope_denied();
    }
    if file_policy(req, std::slice::from_ref(&resolved), false) == Policy::Prompt
        && !ask_permission(
            req,
            tc,
            args,
            description,
            is_protected_config_path(&resolved),
        )
    {
        return ("Permission denied by user".to_string(), true);
    }
    match std::fs::read_dir(&resolved) {
        Ok(entries) => {
            let mut names: Vec<String> = entries
                .filter_map(|e| e.ok())
                .map(|e| {
                    let name = e.file_name().to_string_lossy().into_owned();
                    if e.file_type().map(|t| t.is_dir()).unwrap_or(false) {
                        format!("{name}/")
                    } else {
                        name
                    }
                })
                .collect();
            names.sort();
            names.truncate(500);
            (names.join("\n"), false)
        }
        Err(e) => (format!("Error listing directory: {e}"), true),
    }
}

pub(crate) fn execute_replace_file_content(req: &TurnRequest, tc: &ToolCallAccum, args: &Value, description: &str) -> (String, bool) {
    let get_str = |key: &str| {
        args.get(key)
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string()
    };
    let mut edits: Vec<TextEdit> = Vec::new();
    if let Some(items) = args.get("edits").and_then(|v| v.as_array()) {
        for item in items {
            edits.push(edit_item_from_value(item, ""));
        }
    }
    if edits.is_empty() {
        // Singular rescue, mirroring the TS tool's own wrapper.
        let single = edit_item_from_value(
            args,
            &args
                .get("path")
                .or_else(|| args.get("file"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string(),
        );
        if !single.file_path.is_empty() && !single.target.is_empty() {
            // targetContent may arrive under oldString/target aliases.
            let mut rescued = single;
            if rescued.target.is_empty() {
                rescued.target = get_str("oldString");
            }
            if rescued.target.is_empty() {
                rescued.target = get_str("target");
            }
            edits.push(rescued);
        }
    }
    if edits.is_empty() {
        return (
            "Error: replace_file_content requires edits:[...] with filePath, targetContent, and replacementContent."
                .to_string(),
            true,
        );
    }
    if edits.len() > 100 {
        return (
            "Error: replace_file_content accepts at most 100 edits per batch.".to_string(),
            true,
        );
    }
    let mut groups: Vec<(String, Vec<TextEdit>)> = Vec::new();
    for edit in edits {
        if let Some(existing) = groups.iter_mut().find(|(p, _)| *p == edit.file_path) {
            existing.1.push(edit);
        } else {
            groups.push((edit.file_path.clone(), vec![edit]));
        }
    }
    if let Some(proxy) = crate::ssh_proxy::current_for_workspace(&req.workspace) {
        return apply_edits_grouped_ssh(req, tc, args, description, &proxy, groups);
    }
    apply_edits_grouped(req, tc, args, description, groups)
}

pub(crate) fn execute_multi_replace_file_content(req: &TurnRequest, tc: &ToolCallAccum, args: &Value, description: &str) -> (String, bool) {
    let get_str = |key: &str| {
        args.get(key)
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string()
    };
    let mut groups: Vec<(String, Vec<TextEdit>)> = Vec::new();
    if let Some(items) = args.get("files").and_then(|v| v.as_array()) {
        for item in items {
            let fp = item
                .get("filePath")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let mut chunks: Vec<TextEdit> = Vec::new();
            if let Some(chunk_items) = item.get("chunks").and_then(|v| v.as_array()) {
                for chunk in chunk_items {
                    chunks.push(edit_item_from_value(chunk, &fp));
                }
            }
            groups.push((fp, chunks));
        }
    }
    if groups.is_empty() {
        let fp = get_str("filePath");
        if !fp.is_empty() {
            if let Some(chunk_items) = args.get("chunks").and_then(|v| v.as_array()) {
                let chunks: Vec<TextEdit> = chunk_items
                    .iter()
                    .map(|c| edit_item_from_value(c, &fp))
                    .collect();
                groups.push((fp, chunks));
            }
        }
    }
    if groups.is_empty() || groups.iter().any(|(p, c)| p.is_empty() || c.is_empty()) {
        return (
            "Error: multi_replace_file_content requires files:[...] with filePath and chunks."
                .to_string(),
            true,
        );
    }
    if groups.len() > 50 {
        return (
            "Error: multi_replace_file_content accepts at most 50 files per batch."
                .to_string(),
            true,
        );
    }
    if let Some(proxy) = crate::ssh_proxy::current_for_workspace(&req.workspace) {
        return apply_edits_grouped_ssh(req, tc, args, description, &proxy, groups);
    }
    apply_edits_grouped(req, tc, args, description, groups)
}
pub(crate) fn execute_glob(req: &TurnRequest, tc: &ToolCallAccum, args: &Value, description: &str) -> (String, bool) {
    let get_str = |key: &str| {
        args.get(key)
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string()
    };
    let pattern = get_str("pattern");
    if pattern.is_empty() {
        return ("Error: glob requires a pattern".to_string(), true);
    }
    let root_arg = get_str("path");
    let resolved_root = if root_arg.is_empty() {
        resolve_path(&req.workspace)
    } else {
        resolve_against_workspace(&req.workspace, &root_arg)
    };
    if !sub_scope_allows(req, std::slice::from_ref(&resolved_root)) {
        return scope_denied();
    }
    if file_policy(req, std::slice::from_ref(&resolved_root), false) == Policy::Prompt
        && !ask_permission(
            req,
            tc,
            args,
            description,
            is_protected_config_path(&resolved_root),
        )
    {
        return ("Permission denied by user".to_string(), true);
    }
    if let Some(proxy) = crate::ssh_proxy::current_for_workspace(&req.workspace) {
        let root_remote = match proxy.normalize_posix_path(if root_arg.is_empty() {
            "."
        } else {
            &root_arg
        }) {
            Ok(r) => r,
            Err(e) => return (format!("Error: {e}"), true),
        };
        let find_cmd = format!(
            "find {} \\( -name .git -o -name node_modules -o -name target \\) -prune -o -type f -print",
            crate::ssh_proxy::escape_shell_arg(&root_remote)
        );
        return match proxy.exec(&find_cmd, Some("."), 120_000) {
            Ok((stdout, _, code)) if code == 0 => {
                let prefix = format!("{}/", root_remote.trim_end_matches('/'));
                let mut out: Vec<String> = stdout
                    .lines()
                    .filter_map(|line| {
                        let rel = line.strip_prefix(&prefix).unwrap_or(line).to_string();
                        if crate::policy::glob_match(&pattern, &rel) {
                            Some(rel)
                        } else {
                            None
                        }
                    })
                    .collect();
                out.sort();
                out.truncate(500);
                if out.is_empty() {
                    ("No files matched.".to_string(), false)
                } else {
                    (out.join("\n"), false)
                }
            }
            Ok((_, stderr, code)) => {
                let detail = stderr.trim();
                (
                    if detail.is_empty() {
                        format!("Error: find failed (exit {code})")
                    } else {
                        format!("Error: {detail}")
                    },
                    true,
                )
            }
            Err(e) => (format!("Error: {e}"), true),
        };
    }
    (glob_workspace(&resolved_root, &pattern), false)
}

#[cfg(test)]
mod write_overwrite_tests {
    use super::{execute_read_file, execute_write_file};
    use crate::host::TurnRequest;
    use crate::provider::ToolCallAccum;
    use serde_json::json;

    fn request(workspace: &str) -> TurnRequest {
        TurnRequest {
            session_id: "sess_write_overwrite_test".to_string(),
            workspace: workspace.to_string(),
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
    fn overwrite_false_refuses_existing_file_and_true_overrides_top_level_false() {
        let root = std::env::temp_dir().join(format!(
            "sa-write-overwrite-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join("existing.txt"), "old").unwrap();

        let req = request(&root.to_string_lossy());
        crate::rune_natives::grant_session(&req.session_id);
        let tc = ToolCallAccum {
            id: "call_write_overwrite".to_string(),
            name: "write_to_file".to_string(),
            args_text: String::new(),
        };
        let (out, is_error) = execute_write_file(
            &req,
            &tc,
            &json!({"files": [{
                "filePath": "existing.txt",
                "content": "new",
                "overwrite": false
            }]}),
            "write",
        );
        assert!(is_error, "overwrite=false must be an error: {out}");
        assert!(out.contains("overwrite was set to false"));
        assert_eq!(
            std::fs::read_to_string(root.join("existing.txt")).unwrap(),
            "old"
        );

        let (out, is_error) = execute_write_file(
            &req,
            &tc,
            &json!({"files": [{"filePath": "existing.txt", "content": "new"}]}),
            "write",
        );
        assert!(!is_error, "the default must keep writing: {out}");
        assert_eq!(
            std::fs::read_to_string(root.join("existing.txt")).unwrap(),
            "new"
        );

        let (out, is_error) = execute_write_file(
            &req,
            &tc,
            &json!({"overwrite": false, "files": [{
                "filePath": "existing.txt",
                "content": "top-level false",
                "overwrite": true
            }]}),
            "write",
        );
        assert!(!is_error, "per-file overwrite=true must win: {out}");
        assert_eq!(
            std::fs::read_to_string(root.join("existing.txt")).unwrap(),
            "top-level false"
        );

        let (out, is_error) = execute_write_file(
            &req,
            &tc,
            &json!({"files": [{
                "filePath": "created.txt",
                "content": "fresh",
                "overwrite": false
            }]}),
            "write",
        );
        assert!(!is_error, "overwrite=false must allow a new file: {out}");
        assert_eq!(
            std::fs::read_to_string(root.join("created.txt")).unwrap(),
            "fresh"
        );

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn read_applies_ts_default_limit_and_offset() {
        let root = std::env::temp_dir().join(format!(
            "sa-read-default-limit-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        let body: String = (1..=900).map(|i| format!("line{i}\n")).collect();
        std::fs::write(root.join("big.txt"), body).unwrap();
        let req = request(&root.to_string_lossy());
        let tc = ToolCallAccum {
            id: "call_read_default".to_string(),
            name: "read".to_string(),
            args_text: String::new(),
        };
        let (out, is_error) = execute_read_file(
            &req,
            &tc,
            &json!({"filePaths": ["big.txt"]}),
            "read",
        );
        assert!(!is_error, "{out}");
        assert!(out.contains("line1\n"), "first line missing");
        assert!(out.contains("line800"), "line 800 missing");
        assert!(!out.contains("line801"), "default 800-line limit must apply");

        let (tail, is_error) = execute_read_file(
            &req,
            &tc,
            &json!({"filePaths": ["big.txt"], "offset": 801}),
            "read",
        );
        assert!(!is_error, "{tail}");
        assert_eq!(tail.lines().next(), Some("line801"));
        assert_eq!(tail.lines().count(), 100);
        assert!(!tail.contains("line800"));
        let _ = std::fs::remove_dir_all(&root);
    }
}

#[cfg(test)]
mod line_range_target_tests {
    use super::{apply_edit_to_content, TextEdit};

    fn edit(target: &str, start: i64, end: i64) -> TextEdit {
        TextEdit {
            file_path: "x.txt".to_string(),
            target: target.to_string(),
            replacement: "REPLACED".to_string(),
            start_line: Some(start),
            end_line: Some(end),
            allow_multiple: false,
        }
    }

    #[test]
    fn line_range_mode_verifies_target_content() {
        let content = "one\ntwo\nthree\n";
        let err = apply_edit_to_content(content, &edit("wrong", 2, 2)).unwrap_err();
        assert!(err.contains("target content not found in line range 2-2"), "{err}");
        assert_eq!(
            apply_edit_to_content(content, &edit("two", 2, 2)).unwrap(),
            "one\nREPLACED\nthree\n"
        );
        assert_eq!(
            apply_edit_to_content(content, &edit("two\nthree", 2, 3)).unwrap(),
            "one\nREPLACED\n"
        );
        assert!(apply_edit_to_content("one\r\ntwo\r\nthree\r\n", &edit("two\nthree", 2, 3)).is_ok());
    }
}

#[cfg(test)]
mod command_timeout_tests {
    use super::command_timeout_ms;
    use serde_json::json;

    #[test]
    fn matches_ts_shell_timeout_normalization() {
        assert_eq!(command_timeout_ms(&json!({})), 120_000);
        assert_eq!(command_timeout_ms(&json!({"timeout": 500})), 1_000);
        assert_eq!(command_timeout_ms(&json!({"timeout": 0})), 120_000);
        assert_eq!(command_timeout_ms(&json!({"timeout": "5000"})), 5_000);
        assert_eq!(command_timeout_ms(&json!({"timeout": 7_200_000})), 3_600_000);
    }
}

#[cfg(test)]
mod post_write_verify_tests {
    use super::{edits_written_present, TextEdit};

    fn edit(replacement: &str) -> TextEdit {
        TextEdit {
            file_path: "x.txt".to_string(),
            target: "original".to_string(),
            replacement: replacement.to_string(),
            start_line: None,
            end_line: None,
            allow_multiple: false,
        }
    }

    #[test]
    fn post_write_verification_requires_replacements_and_allows_deletions() {
        let replaced = edit("REPLACED");
        assert!(edits_written_present("before REPLACED after", &[replaced.clone()]));
        assert!(!edits_written_present("before original after", &[replaced]));
        assert!(edits_written_present("anything", &[edit("")]));
    }
}
