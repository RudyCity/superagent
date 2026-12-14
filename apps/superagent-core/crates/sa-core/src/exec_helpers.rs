// Execution helpers family: workspace-relative path resolution,
// argv/shell command running with timeouts and workspace search.
use std::path::{Path, PathBuf};

use crate::host::resolve_path;

pub(crate) fn resolve_against_workspace(workspace: &str, path: &str) -> String {
    let candidate = Path::new(path);
    if candidate.is_absolute() {
        resolve_path(path)
    } else {
        resolve_path(&format!("{}/{}", workspace.trim_end_matches('/'), path))
    }
}

pub(crate) fn run_argv(workspace: &str, program: &str, argv: &[String]) -> (String, bool) {
    use std::process::{Command, Stdio};
    let mut cmd = Command::new(program);
    cmd.args(argv)
        .current_dir(workspace)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = match cmd.spawn() {
        Ok(child) => child,
        Err(e) => return (format!("Failed to start shell: {e}"), true),
    };
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(120);
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                let output = child.wait_with_output();
                let mut text = String::new();
                let is_error = !status.success();
                if let Ok(output) = output {
                    text.push_str(&String::from_utf8_lossy(&output.stdout));
                    if !output.stderr.is_empty() {
                        if !text.is_empty() && !text.ends_with('\n') {
                            text.push('\n');
                        }
                        text.push_str(&String::from_utf8_lossy(&output.stderr));
                    }
                }
                let truncated: String = text.chars().take(100_000).collect();
                return (truncated, is_error);
            }
            Ok(None) => {
                if std::time::Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return ("Command timed out after 120s".to_string(), true);
                }
                std::thread::sleep(std::time::Duration::from_millis(25));
            }
            Err(e) => return (format!("Failed waiting for command: {e}"), true),
        }
    }
}

pub(crate) fn run_shell_command(workspace: &str, command: &str) -> (String, bool) {
    if cfg!(windows) {
        run_argv(workspace, "cmd", &["/C".to_string(), command.to_string()])
    } else {
        run_argv(workspace, "/bin/sh", &["-c".to_string(), command.to_string()])
    }
}

pub(crate) fn search_workspace(root: &str, pattern: &str) -> String {
    fn walk(dir: &str, pattern: &str, lines: &mut Vec<String>, budget: &mut usize) {
        if *budget > 100_000 || lines.len() >= 200 {
            return;
        }
        let Ok(entries) = std::fs::read_dir(dir) else {
            return;
        };
        let mut paths: Vec<PathBuf> = entries.filter_map(|e| e.ok().map(|e| e.path())).collect();
        paths.sort();
        for p in paths {
            if *budget > 100_000 || lines.len() >= 200 {
                return;
            }
            let name = p.file_name().unwrap_or_default().to_string_lossy().into_owned();
            if p.is_dir() {
                if matches!(name.as_str(), ".git" | "node_modules" | "target") {
                    continue;
                }
                walk(&p.to_string_lossy(), pattern, lines, budget);
            } else if p.is_file() {
                if let Ok(bytes) = std::fs::read(&p) {
                    if bytes.len() > 1_000_000 {
                        continue;
                    }
                    let text = String::from_utf8_lossy(&bytes);
                    for (i, line) in text.lines().enumerate() {
                        if line.contains(pattern) {
                            let shown: String = line.chars().take(250).collect();
                            *budget += shown.len();
                            lines.push(format!(
                                "{}:{}: {}",
                                p.to_string_lossy().replace('\\', "/"),
                                i + 1,
                                shown
                            ));
                            if lines.len() >= 200 {
                                break;
                            }
                        }
                    }
                }
            }
        }
    }
    let mut lines: Vec<String> = Vec::new();
    let mut budget = 0usize;
    if Path::new(root).is_file() {
        if let Ok(bytes) = std::fs::read(root) {
            if bytes.len() <= 1_000_000 {
                let text = String::from_utf8_lossy(&bytes);
                for (i, line) in text.lines().enumerate() {
                    if line.contains(pattern) {
                        let shown: String = line.chars().take(250).collect();
                        budget += shown.len();
                        lines.push(format!(
                            "{}:{}: {}",
                            root.replace('\\', "/"),
                            i + 1,
                            shown
                        ));
                        if lines.len() >= 200 {
                            break;
                        }
                    }
                }
            }
        }
    } else {
        walk(root, pattern, &mut lines, &mut budget);
    }
    if lines.is_empty() {
        "No matches found.".to_string()
    } else {
        lines.join("\n")
    }
}

