// Git action + worktree tool family. Permission gates and argv execution
// stay in the host via pub(crate) helpers.
use std::path::Path;

use serde_json::Value;

use crate::action_errors::format_unknown_action_error;
use crate::host::{
    ask_permission, inside_root, resolve_against_workspace, resolve_path, run_argv, scope_denied,
    session_granted, sub_scope_allows, yolo_mode, ToolCallAccum, TurnRequest,
};

pub(crate) fn execute_git_action(
    req: &TurnRequest,
    tc: &ToolCallAccum,
    args: &Value,
    description: &str,
) -> (String, bool) {
    let get_str = |key: &str| {
        args.get(key)
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string()
    };
    let action = get_str("action");
    let files: Vec<String> = args
        .get("files")
        .and_then(|v| v.as_array())
        .map(|items| {
            items
                .iter()
                .filter_map(|v| v.as_str().map(|s| s.to_string()))
                .collect()
        })
        .unwrap_or_default();
    if action == "log" {
        if let Some(limit) = args.get("limit").filter(|v| !v.is_null()) {
            let valid = limit
                .as_f64()
                .map(|f| f.fract() == 0.0 && (1..=50).contains(&(f as i64)))
                .unwrap_or(false);
            if !valid {
                return (
                    "Git action error: log limit must be an integer between 1 and 50.".to_string(),
                    true,
                );
            }
        }
    }
    let targeted = matches!(action.as_str(), "add" | "restore" | "clean");
    if targeted {
        let bad = files.is_empty()
            || files.len() > 50
            || files.iter().any(|f| {
                f.trim().is_empty()
                    || Path::new(f).is_absolute()
                    || f.contains(['*', '?', '[', ']', '!', ':'])
                    || f.split(['\\', '/'])
                        .any(|seg| matches!(seg.to_lowercase().as_str(), "." | ".." | ".git"))
            });
        if bad {
            return (
                "Git action error: explicit file paths are required for add/restore/clean."
                    .to_string(),
                true,
            );
        }
    }
    let message = get_str("message");
    if action == "commit" && message.trim().is_empty() {
        return ("Git action error: commit requires a message.".to_string(), true);
    }
    let readonly = matches!(action.as_str(), "status" | "diff" | "log");
    if !files.is_empty() {
        let resolved_files: Vec<String> = files
            .iter()
            .map(|f| resolve_against_workspace(&req.workspace, f))
            .collect();
        if !sub_scope_allows(req, &resolved_files) {
            return scope_denied();
        }
    }
    if !readonly && !matches!(action.as_str(), "commit" | "add" | "restore" | "clean") {
        return (format!("Git action error: unsupported action '{action}'."), true);
    }
    if !readonly {
        let mode = yolo_mode();
        let allowed = session_granted(&req.session_id) || mode == "full" || mode == "scoped";
        if !allowed && !ask_permission(req, tc, args, description, false) {
            return ("Permission denied by user".to_string(), true);
        }
    }
    let argv: Vec<String> = match action.as_str() {
        "status" => vec!["status".to_string(), "--short".to_string()],
        "diff" => vec!["diff".to_string()],
        "log" => {
            let n = args.get("limit").and_then(|v| v.as_i64()).unwrap_or(5);
            vec!["log".to_string(), "--oneline".to_string(), "-n".to_string(), n.to_string()]
        }
        "add" => {
            let mut a = vec!["add".to_string(), "--".to_string()];
            a.extend(files.iter().cloned());
            a
        }
        "restore" => {
            let mut a = vec!["restore".to_string(), "--".to_string()];
            a.extend(files.iter().cloned());
            a
        }
        "clean" => {
            let mut a = vec!["clean".to_string(), "-n".to_string(), "--".to_string()];
            a.extend(files.iter().cloned());
            a
        }
        "commit" => vec!["commit".to_string(), "-m".to_string(), message],
        _ => return (format!("Git action error: unsupported action '{action}'."), true),
    };
    run_argv(&req.workspace, "git", &argv)
}

fn git_worktree_run(workspace: &str, argv: &[String]) -> Result<String, String> {
    use std::process::Command;
    let output = Command::new("git")
        .args(argv)
        .current_dir(workspace)
        .stdin(std::process::Stdio::null())
        .output()
        .map_err(|e| e.to_string())?;
    if output.status.success() {
        Ok(String::from_utf8_lossy(&output.stdout).into_owned())
    } else {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
        Err(if !stderr.is_empty() {
            stderr
        } else if !stdout.is_empty() {
            stdout
        } else {
            format!("exit {}", output.status.code().unwrap_or(-1))
        })
    }
}

pub(crate) fn execute_git_worktree(
    req: &TurnRequest,
    tc: &ToolCallAccum,
    args: &Value,
    description: &str,
) -> (String, bool) {
    const VALID_ACTIONS: &[&str] = &["list", "add", "remove", "prune"];
    let action = match args.get("action") {
        Some(Value::String(s)) => s.clone(),
        _ => String::new(),
    };
    if !VALID_ACTIONS.contains(&action.as_str()) {
        return (format_unknown_action_error(&action, VALID_ACTIONS), true);
    }
    let get_str = |key: &str| {
        args.get(key)
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string()
    };
    let worktree_path = get_str("path");
    let branch = get_str("branch");
    let force = args.get("force") == Some(&Value::Bool(true));
    if action != "list" {
        let mode = yolo_mode();
        let allowed = session_granted(&req.session_id) || mode == "full" || mode == "scoped";
        if !allowed && !ask_permission(req, tc, args, description, false) {
            return ("Permission denied by user".to_string(), true);
        }
    }
    let trimmed = |s: String| s.trim_end_matches(['\r', '\n']).to_string();
    match action.as_str() {
        "list" => match git_worktree_run(&req.workspace, &["worktree".to_string(), "list".to_string()]) {
            Ok(stdout) => {
                let out = trimmed(stdout);
                if out.is_empty() {
                    ("No Git worktrees found.".to_string(), false)
                } else {
                    (out, false)
                }
            }
            Err(e) => (format!("Git worktree error: {e}"), true),
        },
        "prune" => match git_worktree_run(&req.workspace, &["worktree".to_string(), "prune".to_string()]) {
            Ok(stdout) => {
                let out = trimmed(stdout);
                if out.is_empty() {
                    ("Git worktrees pruned successfully.".to_string(), false)
                } else {
                    (out, false)
                }
            }
            Err(e) => (format!("Git worktree error: {e}"), true),
        },
        "add" => {
            if worktree_path.is_empty() {
                return (
                    "Error: path parameter is required to add a worktree.".to_string(),
                    true,
                );
            }
            let absolute_path = resolve_against_workspace(&req.workspace, &worktree_path);
            let mut argv: Vec<String> = vec![
                "worktree".to_string(),
                "add".to_string(),
                absolute_path.clone(),
            ];
            if !branch.is_empty() {
                argv.push(branch.clone());
            }
            match git_worktree_run(&req.workspace, &argv) {
                Ok(stdout) => {
                    let out = trimmed(stdout);
                    if out.is_empty() {
                        (format!("Worktree added at {absolute_path}"), false)
                    } else {
                        (out, false)
                    }
                }
                Err(e) => (format!("Git worktree error: {e}"), true),
            }
        }
        "remove" => {
            if worktree_path.is_empty() {
                return (
                    "Error: path parameter is required to remove a worktree.".to_string(),
                    true,
                );
            }
            let absolute_path = resolve_against_workspace(&req.workspace, &worktree_path);
            let mut argv: Vec<String> = vec![
                "worktree".to_string(),
                "remove".to_string(),
                absolute_path.clone(),
            ];
            if force {
                argv.push("--force".to_string());
            }
            let lower_contains = |msg: &str, needle: &str| msg.to_lowercase().contains(needle);
            match git_worktree_run(&req.workspace, &argv) {
                Ok(stdout) => {
                    let out = trimmed(stdout);
                    if out.is_empty() {
                        (
                            format!("Worktree at {absolute_path} removed successfully."),
                            false,
                        )
                    } else {
                        (out, false)
                    }
                }
                Err(e) => {
                    if force && lower_contains(&e, "not a working tree") {
                        match git_worktree_run(
                            &req.workspace,
                            &["worktree".to_string(), "prune".to_string()],
                        ) {
                            Ok(stdout) => {
                                let out = trimmed(stdout);
                                if out.is_empty() {
                                    (
                                        "Worktree metadata pruned after stale remove.".to_string(),
                                        false,
                                    )
                                } else {
                                    (
                                        format!(
                                            "Worktree metadata pruned after stale remove.\n{out}"
                                        ),
                                        false,
                                    )
                                }
                            }
                            Err(pe) => (format!("Git worktree error: {pe}"), true),
                        }
                    } else if force
                        && (lower_contains(&e, "filename too long")
                            || lower_contains(&e, "directory not empty")
                            || lower_contains(&e, "failed to delete"))
                    {
                        let resolved = resolve_path(&absolute_path);
                        if inside_root(&req.workspace, &resolved) {
                            let _ = std::fs::remove_dir_all(&resolved);
                        }
                        match git_worktree_run(
                            &req.workspace,
                            &["worktree".to_string(), "prune".to_string()],
                        ) {
                            Ok(stdout) => {
                                let out = trimmed(stdout);
                                if out.is_empty() {
                                    (
                                        format!(
                                            "Worktree directory removed with filesystem fallback: {absolute_path}"
                                        ),
                                        false,
                                    )
                                } else {
                                    (
                                        format!(
                                            "Worktree directory removed with filesystem fallback: {absolute_path}\n{out}"
                                        ),
                                        false,
                                    )
                                }
                            }
                            Err(pe) => (format!("Git worktree error: {pe}"), true),
                        }
                    } else {
                        (format!("Git worktree error: {e}"), true)
                    }
                }
            }
        }
        _ => (format!("Error: Unknown action \"{action}\""), true),
    }
}

