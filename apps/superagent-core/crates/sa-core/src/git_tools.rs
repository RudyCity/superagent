// Git action + worktree tool family. Permission gates and argv execution
// stay in the host via pub(crate) helpers.
use std::path::Path;

use serde_json::Value;

use crate::action_errors::format_unknown_action_error;
use crate::host::{
    ask_permission, resolve_against_workspace, resolve_path, run_argv, scope_denied,
    session_granted, sub_scope_allows, yolo_mode, ToolCallAccum, TurnRequest,
};

fn windows_git_candidates(
    program_files: Option<&str>,
    program_files_x86: Option<&str>,
    local_appdata: Option<&str>,
) -> Vec<String> {
    let mut roots = vec![
        format!(
            r"{}\Git",
            program_files
                .unwrap_or(r"C:\Program Files")
                .trim_end_matches(['\\', '/'])
        ),
        format!(
            r"{}\Git",
            program_files_x86
                .unwrap_or(r"C:\Program Files (x86)")
                .trim_end_matches(['\\', '/'])
        ),
    ];
    if let Some(local) = local_appdata {
        roots.push(format!(r"{}\Programs\Git", local.trim_end_matches(['\\', '/'])));
    }
    let mut out = Vec::new();
    for root in roots {
        for location in ["cmd", "bin"] {
            out.push(format!(
                r"{}\{location}\git.exe",
                root.trim_end_matches(['\\', '/'])
            ));
        }
    }
    out
}

fn git_program() -> String {
    #[cfg(windows)]
    {
        let pf = std::env::var("ProgramFiles").ok();
        let pf86 = std::env::var("ProgramFiles(x86)").ok();
        let local = std::env::var("LOCALAPPDATA").ok();
        for candidate in windows_git_candidates(pf.as_deref(), pf86.as_deref(), local.as_deref()) {
            if Path::new(&candidate).is_file() {
                return candidate;
            }
        }
    }
    "git".to_string()
}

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
                    false,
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
                false,
            );
        }
    }
    let message = get_str("message");
    if action == "commit" && message.trim().is_empty() {
        return ("Git action error: commit requires a message.".to_string(), false);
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
        return (format!("Git action error: unsupported action '{action}'."), false);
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
            let mut a = vec!["clean".to_string(), "-f".to_string(), "--".to_string()];
            a.extend(files.iter().cloned());
            a
        }
        "commit" => vec!["commit".to_string(), "-m".to_string(), message],
        _ => return (format!("Git action error: unsupported action '{action}'."), false),
    };
    run_argv(&req.workspace, &git_program(), &argv)
}

fn git_worktree_run(workspace: &str, argv: &[String]) -> Result<String, String> {
    use std::process::Command;
    let output = crate::exec_helpers::hide_console(
        Command::new(git_program())
            .args(argv)
            .current_dir(workspace)
            .stdin(std::process::Stdio::null()),
    )
    .output()
        .map_err(|e| e.to_string())?;
    if output.status.success() {
        Ok(String::from_utf8_lossy(&output.stdout).into_owned())
    } else {
        let code = output.status.code().unwrap_or(-1);
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
        let detail = if !stderr.is_empty() {
            stderr
        } else if !stdout.is_empty() {
            stdout
        } else {
            format!("exit {code}")
        };
        Err(format!(
            "Command failed with exit code {code}: git {}\n{detail}",
            argv.join(" ")
        ))
    }
}

fn git_worktree_remote_target(
    proxy: &crate::ssh_proxy::SshProxy,
    worktree_path: &str,
) -> Result<String, String> {
    let base = proxy.config.remote_cwd.trim_end_matches('/');
    let mut candidate = format!("{}/{}", base, worktree_path.trim_start_matches('/'));
    while candidate.contains("//") {
        candidate = candidate.replace("//", "/");
    }
    proxy.normalize_posix_path(&candidate)
}

fn git_worktree_ssh(
    proxy: &crate::ssh_proxy::SshProxy,
    action: &str,
    worktree_path: &str,
    branch: &str,
    force: bool,
) -> (String, bool) {
    let run = |command: &str| -> Result<String, String> {
        match proxy.exec(command, Some("."), 120_000) {
            Ok((stdout, _, code)) if code == 0 => Ok(stdout),
            Ok((stdout, stderr, code)) => {
                let message = if !stderr.trim().is_empty() {
                    stderr.trim().to_string()
                } else if !stdout.trim().is_empty() {
                    stdout.trim().to_string()
                } else {
                    format!("exit {code}")
                };
                Err(message)
            }
            Err(e) => Err(e.to_string()),
        }
    };
    let err = |message: String| (format!("Git SSH worktree error: {message}"), true);
    match action {
        "list" => match run("git worktree list") {
            Ok(out) => {
                let out = out.trim_end_matches(['\r', '\n']).to_string();
                if out.is_empty() {
                    ("No Git worktrees found.".to_string(), false)
                } else {
                    (out, false)
                }
            }
            Err(e) => err(e),
        },
        "prune" => match run("git worktree prune") {
            Ok(out) => {
                let out = out.trim_end_matches(['\r', '\n']).to_string();
                if out.is_empty() {
                    ("Git worktrees pruned successfully.".to_string(), false)
                } else {
                    (out, false)
                }
            }
            Err(e) => err(e),
        },
        "add" => {
            if worktree_path.is_empty() {
                return (
                    "Error: path parameter is required to add a worktree.".to_string(),
                    true,
                );
            }
            let absolute = match git_worktree_remote_target(proxy, worktree_path) {
                Ok(path) => path,
                Err(e) => return err(e),
            };
            let mut command = format!(
                "git worktree add {}",
                crate::ssh_proxy::escape_shell_arg(&absolute)
            );
            if !branch.is_empty() {
                command.push(' ');
                command.push_str(&crate::ssh_proxy::escape_shell_arg(branch));
            }
            match run(&command) {
                Ok(out) => {
                    let out = out.trim_end_matches(['\r', '\n']).to_string();
                    if out.is_empty() {
                        (format!("Worktree added at {absolute}"), false)
                    } else {
                        (out, false)
                    }
                }
                Err(e) => err(e),
            }
        }
        "remove" => {
            if worktree_path.is_empty() {
                return (
                    "Error: path parameter is required to remove a worktree.".to_string(),
                    true,
                );
            }
            let absolute = match git_worktree_remote_target(proxy, worktree_path) {
                Ok(path) => path,
                Err(e) => return err(e),
            };
            let mut command = format!(
                "git worktree remove {}",
                crate::ssh_proxy::escape_shell_arg(&absolute)
            );
            if force {
                command.push_str(" --force");
            }
            match run(&command) {
                Ok(out) => {
                    let out = out.trim_end_matches(['\r', '\n']).to_string();
                    if out.is_empty() {
                        (format!("Worktree at {absolute} removed successfully."), false)
                    } else {
                        (out, false)
                    }
                }
                Err(e) if force && e.to_lowercase().contains("not a working tree") => {
                    match run("git worktree prune") {
                        Ok(out) => {
                            let out = out.trim_end_matches(['\r', '\n']).to_string();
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
                        Err(pe) => err(pe),
                    }
                }
                Err(e)
                    if force
                        && ["filename too long", "directory not empty", "failed to delete"]
                            .iter()
                            .any(|needle| e.to_lowercase().contains(needle)) =>
                {
                    if let Err(rm_err) = run(&format!(
                        "rm -rf {}",
                        crate::ssh_proxy::escape_shell_arg(&absolute)
                    )) {
                        return err(rm_err);
                    }
                    match run("git worktree prune") {
                        Ok(out) => {
                            let out = out.trim_end_matches(['\r', '\n']).to_string();
                            if out.is_empty() {
                                (
                                    format!(
                                        "Worktree directory removed with filesystem fallback: {absolute}"
                                    ),
                                    false,
                                )
                            } else {
                                (
                                    format!(
                                        "Worktree directory removed with filesystem fallback: {absolute}\n{out}"
                                    ),
                                    false,
                                )
                            }
                        }
                        Err(pe) => err(pe),
                    }
                }
                Err(e) => err(e),
            }
        }
        _ => (format!("Error: Unknown action \"{action}\""), true),
    }
}

#[cfg(test)]
mod git_validation_result_tests {
    use super::execute_git_action;
    use crate::host::TurnRequest;
    use crate::provider::ToolCallAccum;
    use serde_json::json;

    fn request() -> TurnRequest {
        TurnRequest {
            session_id: "sess_git_validation_test".to_string(),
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
    fn validation_errors_are_normal_results_like_ts() {
        let req = request();
        let tc = ToolCallAccum {
            id: "call_git_validation".to_string(),
            name: "git_action".to_string(),
            args_text: String::new(),
        };
        for args in [
            json!({"action": "log", "limit": 0}),
            json!({"action": "add"}),
            json!({"action": "commit"}),
            json!({"action": "bogus"}),
        ] {
            let (out, is_error) = execute_git_action(&req, &tc, &args, "Git action");
            assert!(!is_error, "validation must be a normal result: {out}");
            assert!(out.starts_with("Git action error:"), "{out}");
        }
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
    if let Some(proxy) = crate::ssh_proxy::current_for_workspace(&req.workspace) {
        return git_worktree_ssh(&proxy, &action, &worktree_path, &branch, force);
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
                        let _ = std::fs::remove_dir_all(&resolved);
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

#[cfg(test)]
mod git_clean_tests {
    use super::execute_git_action;
    use crate::host::TurnRequest;
    use crate::provider::ToolCallAccum;
    use serde_json::json;
    use std::process::Command;

    fn request(workspace: &str) -> TurnRequest {
        TurnRequest {
            session_id: "sess_git_clean_test".to_string(),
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
    fn clean_removes_only_the_explicit_untracked_file() {
        let root = std::env::temp_dir().join(format!("sa-git-clean-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        let init = Command::new("git")
            .args(["init", "--quiet"])
            .current_dir(&root)
            .status()
            .expect("git must be available for the git_action test");
        assert!(init.success(), "git init failed");
        std::fs::write(root.join("remove-me.txt"), "untracked").unwrap();
        std::fs::write(root.join("keep-me.txt"), "untracked too").unwrap();

        let req = request(&root.to_string_lossy());
        crate::rune_natives::grant_session(&req.session_id);
        let tc = ToolCallAccum {
            id: "call_git_clean".to_string(),
            name: "git_action".to_string(),
            args_text: String::new(),
        };
        let (out, is_error) = execute_git_action(
            &req,
            &tc,
            &json!({"action": "clean", "files": ["remove-me.txt"]}),
            "Git clean",
        );
        assert!(!is_error, "git clean should succeed: {out}");
        assert!(!root.join("remove-me.txt").exists(), "explicit target must be removed");
        assert!(root.join("keep-me.txt").exists(), "other untracked files must survive");

        let _ = std::fs::remove_dir_all(&root);
    }
}

#[cfg(test)]
mod git_worktree_ssh_tests {
    use super::{git_worktree_remote_target, git_worktree_run};
    use crate::ssh_proxy::{SshConfig, SshProxy};

    fn proxy(extra: Vec<&str>) -> SshProxy {
        SshProxy {
            config: SshConfig {
                host: "example.invalid".to_string(),
                port: 22,
                username: "tester".to_string(),
                private_key_path: None,
                remote_cwd: "/srv/project".to_string(),
                ready_timeout_ms: None,
                compression: false,
                agent_forward: false,
                proxy_jump: None,
                bandwidth_limit: None,
                additional_allowed_paths: extra.into_iter().map(str::to_string).collect(),
            },
        }
    }

    #[test]
    fn worktree_target_stays_inside_remote_workspace() {
        let p = proxy(vec![]);
        assert_eq!(
            git_worktree_remote_target(&p, "wt1").unwrap(),
            "/srv/project/wt1"
        );
        assert_eq!(
            git_worktree_remote_target(&p, "/wt2").unwrap(),
            "/srv/project/wt2"
        );
        assert!(git_worktree_remote_target(&p, "../outside").is_err());

        let p = proxy(vec!["/other"]);
        assert_eq!(
            git_worktree_remote_target(&p, "../../other/x").unwrap(),
            "/other/x"
        );
    }

    #[test]
    fn local_worktree_failure_uses_execa_style_message() {
        let dir = std::env::temp_dir().join(format!("sa-u147-git-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let err = git_worktree_run(
            &dir.to_string_lossy(),
            &[
                "worktree".to_string(),
                "remove".to_string(),
                "missing-path".to_string(),
            ],
        )
        .unwrap_err();
        assert!(
            err.starts_with("Command failed with exit code "),
            "{err}"
        );
        assert!(err.contains(": git worktree remove missing-path"), "{err}");
        let _ = std::fs::remove_dir_all(&dir);
    }
}

#[cfg(test)]
mod git_windows_candidates_tests {
    use super::windows_git_candidates;

    #[test]
    fn candidates_cover_program_files_x86_and_local_appdata() {
        let candidates = windows_git_candidates(
            Some(r"C:\Program Files"),
            Some(r"C:\Program Files (x86)"),
            Some(r"C:\Users\tester\AppData\Local"),
        );
        for expected in [
            r"C:\Program Files\Git\cmd\git.exe",
            r"C:\Program Files\Git\bin\git.exe",
            r"C:\Program Files (x86)\Git\cmd\git.exe",
            r"C:\Users\tester\AppData\Local\Programs\Git\cmd\git.exe",
        ] {
            assert!(candidates.iter().any(|c| c == expected), "missing {expected}: {candidates:?}");
        }
    }
}
