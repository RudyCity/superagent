// Execution helpers family: workspace-relative path resolution,
// argv/shell command running with timeouts and workspace search.
use std::path::Path;

use crate::host::resolve_path;

pub(crate) fn resolve_against_workspace(workspace: &str, path: &str) -> String {
    let candidate = Path::new(path);
    if candidate.is_absolute() {
        resolve_path(path)
    } else {
        resolve_path(&format!("{}/{}", workspace.trim_end_matches('/'), path))
    }
}

/// Suppress console window creation on Windows for headless background spawns.
#[cfg(windows)]
pub(crate) fn hide_console(cmd: &mut std::process::Command) -> &mut std::process::Command {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    cmd.creation_flags(CREATE_NO_WINDOW)
}

#[cfg(not(windows))]
pub(crate) fn hide_console(cmd: &mut std::process::Command) -> &mut std::process::Command {
    cmd
}

const DEFAULT_RUN_ARGV_CAPTURE_BYTES: usize = 512 * 1024;
const DEFAULT_RUN_ARGV_MAX_CHARS: usize = 100_000;

fn spawn_pipe_drainer<R: std::io::Read + Send + 'static>(
    mut reader: R,
    max_bytes: usize,
) -> std::thread::JoinHandle<Vec<u8>> {
    std::thread::spawn(move || {
        let mut kept = Vec::new();
        let mut buf = [0u8; 8192];
        loop {
            match reader.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    if kept.len() < max_bytes {
                        let remaining = max_bytes - kept.len();
                        let take = n.min(remaining);
                        kept.extend_from_slice(&buf[..take]);
                    }
                }
                Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(_) => break,
            }
        }
        kept
    })
}

pub(crate) fn run_argv(workspace: &str, program: &str, argv: &[String]) -> (String, bool) {
    run_argv_with_timeout(workspace, program, argv, 120_000)
}

pub(crate) fn run_argv_with_timeout(
    workspace: &str,
    program: &str,
    argv: &[String],
    timeout_ms: u64,
) -> (String, bool) {
    use std::process::{Command, Stdio};
    let mut cmd = Command::new(program);
    hide_console(&mut cmd);
    cmd.args(argv)
        .current_dir(workspace)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = match cmd.spawn() {
        Ok(child) => child,
        Err(e) => return (format!("Failed to start shell: {e}"), true),
    };
    // Drain stdout and stderr concurrently while waiting so children that emit
    // more than the OS pipe buffer (e.g. Windows anonymous pipe) cannot block
    // forever in WriteFile while we poll try_wait().
    let stdout_handle = child
        .stdout
        .take()
        .map(|pipe| spawn_pipe_drainer(pipe, DEFAULT_RUN_ARGV_CAPTURE_BYTES));
    let stderr_handle = child
        .stderr
        .take()
        .map(|pipe| spawn_pipe_drainer(pipe, DEFAULT_RUN_ARGV_CAPTURE_BYTES));
    let deadline = std::time::Instant::now() + std::time::Duration::from_millis(timeout_ms);
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                let stdout_bytes = stdout_handle
                    .and_then(|h| h.join().ok())
                    .unwrap_or_default();
                let stderr_bytes = stderr_handle
                    .and_then(|h| h.join().ok())
                    .unwrap_or_default();
                let mut text = String::new();
                let is_error = !status.success();
                text.push_str(&String::from_utf8_lossy(&stdout_bytes));
                if !stderr_bytes.is_empty() {
                    if !text.is_empty() && !text.ends_with('\n') {
                        text.push('\n');
                    }
                    text.push_str(&String::from_utf8_lossy(&stderr_bytes));
                }
                let truncated: String = text.chars().take(DEFAULT_RUN_ARGV_MAX_CHARS).collect();
                return (truncated, is_error);
            }
            Ok(None) => {
                if std::time::Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return (format!("Command timed out after {}s", timeout_ms / 1000), true);
                }
                std::thread::sleep(std::time::Duration::from_millis(25));
            }
            Err(e) => return (format!("Failed waiting for command: {e}"), true),
        }
    }
}

#[cfg(windows)]
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct WindowsShell {
    pub(crate) shell_path: String,
    pub(crate) is_bash: bool,
}

#[cfg(windows)]
fn resolve_windows_shell_from(
    common_paths: &[&str],
    where_bash: Option<String>,
) -> WindowsShell {
    for p in common_paths {
        if Path::new(p).exists() {
            return WindowsShell {
                shell_path: (*p).to_string(),
                is_bash: true,
            };
        }
    }
    if let Some(found) = where_bash {
        let first = found.lines().next().unwrap_or("").trim();
        if !first.is_empty() && Path::new(first).exists() {
            return WindowsShell {
                shell_path: first.to_string(),
                is_bash: true,
            };
        }
    }
    WindowsShell {
        shell_path: "powershell.exe".to_string(),
        is_bash: false,
    }
}

#[cfg(windows)]
pub(crate) fn resolve_windows_shell() -> WindowsShell {
    static CACHED: std::sync::OnceLock<WindowsShell> = std::sync::OnceLock::new();
    CACHED
        .get_or_init(|| {
            const COMMON_PATHS: [&str; 4] = [
                r"C:\Program Files\Git\bin\bash.exe",
                r"C:\Program Files\Git\usr\bin\bash.exe",
                r"C:\Program Files (x86)\Git\bin\bash.exe",
                r"C:\Program Files (x86)\Git\usr\bin\bash.exe",
            ];
            let where_bash = hide_console(
                std::process::Command::new("where")
                    .arg("bash")
                    .stdin(std::process::Stdio::null())
                    .stderr(std::process::Stdio::null()),
            )
            .output()
                .ok()
                .filter(|o| o.status.success())
                .map(|o| String::from_utf8_lossy(&o.stdout).to_string());
            resolve_windows_shell_from(&COMMON_PATHS, where_bash)
        })
        .clone()
}

pub(crate) fn run_shell_command_with_timeout(
    workspace: &str,
    command: &str,
    timeout_ms: u64,
) -> (String, bool) {
    #[cfg(windows)]
    {
        let resolved = resolve_windows_shell();
        if resolved.is_bash {
            run_argv_with_timeout(
                workspace,
                &resolved.shell_path,
                &["-c".to_string(), command.to_string()],
                timeout_ms,
            )
        } else {
            run_argv_with_timeout(
                workspace,
                &resolved.shell_path,
                &[
                    "-NoProfile".to_string(),
                    "-NonInteractive".to_string(),
                    "-Command".to_string(),
                    command.to_string(),
                ],
                timeout_ms,
            )
        }
    }
    #[cfg(not(windows))]
    {
        run_argv_with_timeout(
            workspace,
            "/bin/sh",
            &["-c".to_string(), command.to_string()],
            timeout_ms,
        )
    }
}

#[allow(dead_code)]
pub(crate) fn run_shell_command(workspace: &str, command: &str) -> (String, bool) {
    run_shell_command_with_timeout(workspace, command, 120_000)
}

/// First page (offset 0, 200 matches) of a workspace search. Kept for
/// callers that do not paginate.
#[allow(dead_code)]
pub(crate) fn search_workspace(root: &str, pattern: &str) -> String {
    search_workspace_page(root, pattern, 0, 200)
}

/// Search with the ripgrep engine crates (regex syntax, smart-case, ignore
/// files and hidden-file rules) and paginate the match list.
///
/// Paths are relative to the workspace root. `offset` is zero-based over the
/// match list and `limit` caps this page (clamped to 1..=200).
#[allow(dead_code)]
pub(crate) fn search_workspace_page(
    root: &str,
    pattern: &str,
    offset: usize,
    limit: usize,
) -> String {
    search_workspace_page_from(root, root, pattern, offset, limit)
}

/// Like `search_workspace_page`, but only `root` is searched while display
/// paths stay relative to `workspace` (matching TS ripgrep_search output).
pub(crate) fn search_workspace_page_from(
    workspace: &str,
    root: &str,
    pattern: &str,
    offset: usize,
    limit: usize,
) -> String {
    use grep_matcher::Matcher as _;
    use grep_regex::RegexMatcherBuilder;
    use grep_searcher::{sinks::UTF8, BinaryDetection, SearcherBuilder};
    use ignore::WalkBuilder;

    let matcher = match RegexMatcherBuilder::new()
        .case_smart(true)
        .line_terminator(Some(b'\n'))
        .build(pattern)
    {
        Ok(m) => m,
        Err(e) => return format!("Error: ripgrep error: {e}"),
    };
    let mut searcher = SearcherBuilder::new()
        .line_number(true)
        .binary_detection(BinaryDetection::quit(b'\0'))
        .build();
    let base = Path::new(workspace);
    let walker = WalkBuilder::new(Path::new(root))
        .hidden(true)
        .parents(true)
        .git_ignore(true)
        .git_exclude(true)
        .git_global(true)
        .follow_links(false)
        .sort_by_file_path(|a, b| a.cmp(b))
        .filter_entry(|entry| {
            if entry.depth() == 0 {
                return true;
            }
            let is_dir = entry.file_type().map(|ft| ft.is_dir()).unwrap_or(false);
            if !is_dir {
                return true;
            }
            !matches!(
                entry.file_name().to_str(),
                Some(".git" | "node_modules" | "dist")
            )
        })
        .build();
    let mut lines: Vec<String> = Vec::new();
    for entry in walker {
        let Ok(entry) = entry else { continue };
        if !entry.file_type().map(|ft| ft.is_file()).unwrap_or(false) {
            continue;
        }
        let path = entry.path();
        let display = path
            .strip_prefix(base)
            .unwrap_or(path)
            .to_string_lossy()
            .replace('\\', "/");
        let mut file_lines: Vec<String> = Vec::new();
        let result = searcher.search_path(
            &matcher,
            path,
            UTF8(|line_number, line| {
                let column = matcher
                    .find(line.as_bytes())
                    .ok()
                    .flatten()
                    .map(|m| m.start() + 1)
                    .unwrap_or(1);
                let text = line.trim_end_matches(['\r', '\n']);
                file_lines.push(format!("{}:{}:{}:{}", display, line_number, column, text));
                Ok(true)
            }),
        );
        if result.is_ok() {
            lines.extend(file_lines);
        }
    }
    if lines.is_empty() {
        return "No matches found.".to_string();
    }
    lines.sort();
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
mod tests {
    use super::search_workspace_page;

    #[test]
    fn paginates_ripregep_matches_with_next_offset_hint() {
        let root = std::env::temp_dir().join(format!("sa-search-page-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        let mut body = String::new();
        for index in 0..250 {
            body.push_str(&format!("needle line {index}\n"));
        }
        std::fs::write(root.join("a.txt"), body).unwrap();
        let root_str = root.to_string_lossy().replace('\\', "/");

        let first = search_workspace_page(&root_str, "needle", 0, 200);
        assert_eq!(first.lines().filter(|line| line.starts_with("a.txt:")).count(), 200);
        assert!(first.contains("Next offset=200"));

        let second = search_workspace_page(&root_str, "needle", 200, 200);
        assert_eq!(second.lines().filter(|line| line.starts_with("a.txt:")).count(), 50);
        assert!(!second.contains("Next offset="));

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn regex_smart_case_and_column_numbers() {
        let root = std::env::temp_dir().join(format!("sa-search-regex-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join("a.txt"), "Alpha foo\nbeta FOO\n").unwrap();
        let root_str = root.to_string_lossy().replace('\\', "/");

        let insensitive = search_workspace_page(&root_str, "foo", 0, 200);
        assert!(insensitive.contains("a.txt:1:7:Alpha foo"), "{insensitive}");
        assert!(insensitive.contains("a.txt:2:6:beta FOO"), "{insensitive}");

        let sensitive = search_workspace_page(&root_str, "FOO", 0, 200);
        assert!(!sensitive.contains("Alpha foo"), "{sensitive}");
        assert!(sensitive.contains("a.txt:2:6:beta FOO"), "{sensitive}");

        let regex = search_workspace_page(&root_str, "f[o]+", 0, 200);
        assert_eq!(regex.lines().count(), 2, "{regex}");

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn pagination_has_no_2000_match_collection_cap_like_ts() {
        let root = std::env::temp_dir().join(format!("sa-search-caplimit-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join("big.txt"), "needle\n".repeat(2100)).unwrap();
        let root_str = root.to_string_lossy().replace('\\', "/");

        let page = search_workspace_page(&root_str, "needle", 0, 200);
        assert!(page.contains("More matches: 1900."), "{page}");
        assert!(page.contains("(total 2100)."), "{page}");

        let tail = search_workspace_page(&root_str, "needle", 2000, 200);
        assert_eq!(tail.lines().count(), 100, "{tail}");
        assert!(
            tail.lines().all(|line| line.starts_with("big.txt:")),
            "offset 2000 must still return real matches: {tail}"
        );
        assert!(!tail.contains("Next offset="), "{tail}");
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn ignore_hidden_gitignore_and_default_excluded_dirs() {
        let root =
            std::env::temp_dir().join(format!("sa-search-ignore-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(root.join(".git")).unwrap();
        std::fs::create_dir_all(root.join("node_modules")).unwrap();
        std::fs::write(root.join(".gitignore"), "ignored.txt\n").unwrap();
        std::fs::write(root.join(".hidden.txt"), "needle").unwrap();
        std::fs::write(root.join("ignored.txt"), "needle").unwrap();
        std::fs::write(root.join("kept.txt"), "needle").unwrap();
        std::fs::write(root.join("node_modules/pkg.txt"), "needle").unwrap();
        let root_str = root.to_string_lossy().replace('\\', "/");

        let out = search_workspace_page(&root_str, "needle", 0, 200);
        assert!(out.contains("kept.txt:1:1:needle"), "{out}");
        assert!(!out.contains("ignored.txt"), "{out}");
        assert!(!out.contains(".hidden.txt"), "{out}");
        assert!(!out.contains("node_modules"), "{out}");

        let invalid = search_workspace_page(&root_str, "[", 0, 200);
        assert!(invalid.starts_with("Error: ripgrep error:"), "{invalid}");

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn run_argv_with_timeout_drains_large_stdout_without_deadlock() {
        #[cfg(windows)]
        let (program, args) = (
            "powershell.exe",
            vec![
                "-NoProfile".to_string(),
                "-NonInteractive".to_string(),
                "-Command".to_string(),
                "[Console]::Out.Write(('x' * 131072))".to_string(),
            ],
        );
        #[cfg(not(windows))]
        let (program, args) = (
            "sh",
            vec![
                "-c".to_string(),
                "head -c 131072 /dev/zero | tr '\\0' x".to_string(),
            ],
        );

        let started = std::time::Instant::now();
        let (out, is_error) = super::run_argv_with_timeout(".", program, &args, 5_000);
        assert!(!is_error, "large stdout should not fail or deadlock: {out}");
        assert_eq!(out.chars().count(), super::DEFAULT_RUN_ARGV_MAX_CHARS);
        assert!(
            started.elapsed() < std::time::Duration::from_secs(5),
            "large stdout should finish promptly without pipe deadlock"
        );
    }

    #[test]
    fn run_argv_with_timeout_kills_a_slow_child() {
        #[cfg(windows)]
        let (program, args) = (
            "cmd",
            vec![
                "/C".to_string(),
                "ping -n 6 127.0.0.1 >nul".to_string(),
            ],
        );
        #[cfg(not(windows))]
        let (program, args) = ("sh", vec!["-c".to_string(), "sleep 5".to_string()]);

        let started = std::time::Instant::now();
        let (out, is_error) =
            super::run_argv_with_timeout(".", program, &args, 200);
        assert!(is_error, "{out}");
        assert!(out.contains("timed out"), "{out}");
        assert!(
            started.elapsed() < std::time::Duration::from_secs(4),
            "timeout should kill the child promptly"
        );
    }

    #[test]
    fn run_shell_command_honors_timeout() {
        #[cfg(windows)]
        let command = if super::resolve_windows_shell().is_bash {
            "sleep 5"
        } else {
            "Start-Sleep -Seconds 5"
        };
        #[cfg(not(windows))]
        let command = "sleep 5";

        let started = std::time::Instant::now();
        let (out, is_error) = super::run_shell_command_with_timeout(".", command, 200);
        assert!(is_error, "{out}");
        assert!(out.contains("timed out"), "{out}");
        assert!(
            started.elapsed() < std::time::Duration::from_secs(4),
            "shell timeout should kill the child promptly"
        );
    }

    #[cfg(windows)]
    #[test]
    fn resolve_windows_shell_prefers_git_bash_then_where_then_powershell() {
        let missing = ["Z:\\__sa_nonexistent_git_bash__\\bash.exe"];
        let ps = super::resolve_windows_shell_from(&missing, None);
        assert!(!ps.is_bash);
        assert_eq!(ps.shell_path, "powershell.exe");

        let from_where = super::resolve_windows_shell_from(
            &missing,
            Some("Z:\\__sa_nonexistent_where__\\bash.exe\r\n".to_string()),
        );
        assert!(!from_where.is_bash);
        assert_eq!(from_where.shell_path, "powershell.exe");

        let existing = std::env::current_exe().unwrap();
        let existing_str = existing.to_string_lossy().to_string();
        let from_common = super::resolve_windows_shell_from(&[existing_str.as_str()], None);
        assert!(from_common.is_bash);
        assert_eq!(from_common.shell_path, existing_str);

        let from_where_ok = super::resolve_windows_shell_from(
            &missing,
            Some(format!("{existing_str}\r\nignored\r\n")),
        );
        assert!(from_where_ok.is_bash);
        assert_eq!(from_where_ok.shell_path, existing_str);
    }
}
