// Background process family: spawn/poll/logs/archive plus kill/view
// executors and the shared BgProc record (TS slice 14+ port).
use std::io::{Read as _, Write as _};
use std::path::Path;

use rusqlite::{Connection, OpenFlags};
use serde_json::Value;

use crate::action_errors::{format_unknown_action_error, format_unknown_action_error_note};
use crate::background_logs::{perform_list_logs, perform_log_grep, perform_log_slice, ResolvedLog};
use crate::remember_tools::rm_arg_string;
use crate::host::{
    ask_permission, command_refs_protected, current_config, kill_process_tree,
    kill_specific_process, now_ms_i64, rand_hex, read_archived_tool_output,
    open_rw, resolve_against_workspace, schedule_num_fmt, session_file_path, session_granted,
    shell_policy, state, yolo_mode, Policy, ToolCallAccum, TurnRequest,
};

pub(crate) struct BgProc {
    pub(crate) id: String,
    pub(crate) session_id: String,
    pub(crate) pid: u32,
    pub(crate) command: String,
    pub(crate) cwd: String,
    pub(crate) log_path: String,
    pub(crate) child: Option<std::process::Child>,
    pub(crate) stdin: Option<std::process::ChildStdin>,
    pub(crate) exit_code: Option<i32>,
    pub(crate) has_exited: bool,
    pub(crate) on_exit: Option<String>,
    pub(crate) restart_attempts: u32,
}

pub(crate) fn session_working_dir_public(session_id: &str) -> String {
    let Ok(conn) = Connection::open_with_flags(
        &current_config().db_path,
        OpenFlags::SQLITE_OPEN_READ_ONLY,
    ) else {
        return String::new();
    };
    conn.query_row(
        "SELECT working_directory FROM sessions WHERE id = ?1",
        rusqlite::params![session_id],
        |row| row.get::<_, Option<String>>(0),
    )
    .ok()
    .flatten()
    .unwrap_or_default()
}

fn background_started_message(id: &str) -> String {
    format!("Started background process. Process ID: {id}")
}

fn bg_spawn_child(
    command: &str,
    cwd: &str,
    log_file: &std::fs::File,
) -> std::io::Result<std::process::Child> {
    use std::process::{Command, Stdio};
    let mut cmd = if cfg!(windows) {
        let mut c = Command::new("cmd");
        c.arg("/C").arg(command);
        c
    } else {
        let mut c = Command::new("/bin/sh");
        c.arg("-c").arg(command);
        c
    };
    let stdout = log_file.try_clone()?;
    let stderr = log_file.try_clone()?;
    crate::exec_helpers::hide_console(&mut cmd);
    cmd.current_dir(cwd)
        .stdin(Stdio::piped())
        .stdout(Stdio::from(stdout))
        .stderr(Stdio::from(stderr));
    cmd.spawn()
}

fn bg_health_port_ok(port: u16) -> bool {
    let addr = std::net::SocketAddr::from(([127, 0, 0, 1], port));
    std::net::TcpStream::connect_timeout(&addr, std::time::Duration::from_millis(300)).is_ok()
}

fn bg_health_url_ok(url: &str) -> bool {
    let lower = url.to_lowercase();
    if !(lower.starts_with("http://") || lower.starts_with("https://")) {
        return false;
    }
    crate::http_schedule::http_get_full_with_timeout(
        url,
        &[],
        "Superagent/1.0",
        Some(std::time::Duration::from_millis(1000)),
    )
    .is_ok()
}

fn wait_bg_health(
    child: &mut std::process::Child,
    health_url: &str,
    health_port: Option<u16>,
) -> (bool, Option<i32>) {
    if health_url.is_empty() && health_port.is_none() {
        return (true, None);
    }
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(3);
    loop {
        let healthy = if !health_url.is_empty() {
            bg_health_url_ok(health_url)
        } else {
            health_port.map(bg_health_port_ok).unwrap_or(true)
        };
        if healthy {
            return (true, None);
        }
        if let Ok(Some(status)) = child.try_wait() {
            return (false, Some(status.code().unwrap_or(-1)));
        }
        if std::time::Instant::now() >= deadline {
            return (false, None);
        }
        std::thread::sleep(std::time::Duration::from_millis(100));
    }
}

pub(crate) fn execute_run_background(
    req: &TurnRequest,
    tc: &ToolCallAccum,
    args: &Value,
    description: &str,
) -> (String, bool) {
    let mut command = args
        .get("command")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    if command.trim().is_empty() {
        command = args
            .get("cmd")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
    }
    if command.trim().is_empty() {
        return (
            "Error: run_background_process requires a command".to_string(),
            true,
        );
    }
    let cwd_arg = args
        .get("cwd")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let cwd = if cwd_arg.trim().is_empty() {
        req.workspace.clone()
    } else {
        resolve_against_workspace(&req.workspace, &cwd_arg)
    };
    if let Some(blocked) = crate::shell_delete_guard::blocked_shell_delete_message(
        &command,
        &cwd,
        &req.workspace,
    ) {
        return (blocked, true);
    }
    if shell_policy(req, &command) == Policy::Prompt
        && !ask_permission(req, tc, args, description, command_refs_protected(&command))
    {
        return ("Permission denied by user".to_string(), true);
    }
    let id = format!("bg_{}", rand_hex(12));
    let logs_dir = bg_logs_dir_for(&req.workspace);
    if std::fs::create_dir_all(&logs_dir).is_err() {
        return ("Error: could not create logs directory".to_string(), true);
    }
    let log_path = logs_dir.join(format!("{id}.log"));
    let log_file = match std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&log_path)
    {
        Ok(f) => f,
        Err(e) => return (format!("Error opening log file: {e}"), true),
    };
    let auto_retry = args.get("autoRetry").and_then(|v| v.as_bool()).unwrap_or(false);
    let health_url = args
        .get("healthCheckUrl")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let health_port = args
        .get("healthCheckPort")
        .and_then(|v| v.as_f64())
        .filter(|p| *p >= 1.0 && *p <= 65535.0)
        .map(|p| p as u16);
    let on_exit = args
        .get("onExit")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let has_health = !health_url.is_empty() || health_port.is_some();
    let mut command_to_run = command.clone();
    let mut child = match bg_spawn_child(&command_to_run, &cwd, &log_file) {
        Ok(child) => child,
        Err(e) => return (format!("Failed to start background process: {e}"), true),
    };
    if has_health {
        let (mut healthy, mut exit_code) =
            wait_bg_health(&mut child, &health_url, health_port);
        let lower = command_to_run.trim().to_lowercase();
        let has_prefix = ["npx", "pnpm", "yarn", "bun"]
            .iter()
            .any(|p| lower.starts_with(p));
        if !healthy && exit_code.is_none() && auto_retry && !has_prefix {
            let _ = child.kill();
            let _ = child.wait();
            let fallback_prefix = if Path::new(&cwd).join("pnpm-lock.yaml").exists() {
                "pnpm dlx"
            } else if Path::new(&cwd).join("yarn.lock").exists() {
                "yarn dlx"
            } else {
                "bunx"
            };
            command_to_run = format!("{fallback_prefix} {command_to_run}");
            if let Ok(mut f) = std::fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(&log_path)
            {
                let _ = writeln!(
                    f,
                    "[System: Process failed health check. Retrying with '{}' prefix...]",
                    fallback_prefix
                );
            }
            match bg_spawn_child(&command_to_run, &cwd, &log_file) {
                Ok(retried) => {
                    child = retried;
                    let (h, e) = wait_bg_health(&mut child, &health_url, health_port);
                    healthy = h;
                    exit_code = e;
                }
                Err(e) => {
                    return (
                        format!("Failed to start background process: {e}"),
                        true,
                    )
                }
            }
        }
        if !healthy {
            if let Some(code) = exit_code {
                let logs = std::fs::read_to_string(&log_path).unwrap_or_default();
                let logs: String = logs.chars().take(4000).collect();
                return (
                    format!(
                        "Error: Background process failed health check (exited with code {code}).\nLogs:\n{logs}"
                    ),
                    true,
                );
            }
            let _ = child.kill();
            let _ = child.wait();
            return (
                "Error: Background process failed health check (did not become healthy on URL/port within 3s)."
                    .to_string(),
                true,
            );
        }
    }
    let pid = child.id();
    let stdin_handle = child.stdin.take();
    let log_display = log_path.to_string_lossy().replace('\\', "/");
    state().lock().unwrap().background.push(BgProc {
        id: id.clone(),
        session_id: req.session_id.clone(),
        pid,
        command: command_to_run,
        cwd: cwd.clone(),
        log_path: log_display,
        child: Some(child),
        stdin: stdin_handle,
        exit_code: None,
        has_exited: false,
        on_exit,
        restart_attempts: 0,
    });
    (background_started_message(&id), false)
}

pub(crate) fn bg_notify_session(session_id: &str, content: &str) {
    let Ok(conn) = open_rw() else {
        return;
    };
    let seq: i64 = conn
        .query_row(
            "SELECT COALESCE(MAX(sequence_order),-1)+1 FROM messages WHERE session_id = ?1",
            rusqlite::params![session_id],
            |r| r.get(0),
        )
        .unwrap_or(0);
    let _ = conn.execute(
        "INSERT INTO messages (session_id, role, content, timestamp, sequence_order) VALUES (?1,'system',?2,?3,?4)",
        rusqlite::params![session_id, content, now_ms_i64(), seq],
    );
}

fn bg_poll_record(b: &mut BgProc) {
    if b.has_exited {
        return;
    }
    let exit_status = if let Some(child) = &mut b.child {
        child.try_wait().ok().flatten()
    } else {
        None
    };
    if let Some(status) = exit_status {
        let code = status.code();
        b.exit_code = code;
        if matches!(code, Some(c) if c != 0)
            && b.on_exit.as_deref() == Some("restart")
            && b.restart_attempts < 5
        {
            let mut notified = false;
            b.restart_attempts += 1;
            b.child = None;
            if let Ok(mut log_file) = std::fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(&b.log_path)
            {
                let _ = writeln!(
                    log_file,
                    "\n[System: Restarting background process (attempt {}/5)...]",
                    b.restart_attempts
                );
            }
            if let Ok(mut log_file) = std::fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(&b.log_path)
            {
                match bg_spawn_child(&b.command, &b.cwd, &log_file) {
                    Ok(restarted) => {
                        b.pid = restarted.id();
                        b.child = Some(restarted);
                        b.has_exited = false;
                        b.exit_code = None;
                        return;
                    }
                    Err(e) => {
                        let _ = writeln!(
                            log_file,
                            "\n[System: Restart failed: {e}. Marking task as stopped.]"
                        );
                        bg_notify_session(
                            &b.session_id,
                            &format!(
                                "[NOTIFICATION] Background process \"{}\" ({}) could not be restarted after exit with code {}: {}. The task is marked stopped.",
                                b.id,
                                b.command,
                                code.unwrap_or(-1),
                                e
                            ),
                        );
                        notified = true;
                    }
                }
            }
            if notified {
                b.has_exited = true;
                return;
            }
        }
        if matches!(code, Some(c) if c != 0) && b.on_exit.as_deref() != Some("restart")
            || (matches!(code, Some(c) if c != 0) && b.restart_attempts >= 5)
        {
            bg_notify_session(
                &b.session_id,
                &format!(
                    "[NOTIFICATION] Background process \"{}\" ({}) exited unexpectedly with code {}.",
                    b.id,
                    b.command,
                    code.unwrap_or(-1)
                ),
            );
        }
        b.has_exited = true;
    }
}

pub(crate) fn bg_poll_all() {
    let mut guard = state().lock().unwrap();
    for b in guard.background.iter_mut() {
        bg_poll_record(b);
    }
}

#[derive(Clone)]
pub(crate) struct BgSnapshot {
    pub(crate) id: String,
    pub(crate) pid: u32,
    pub(crate) command: String,
    pub(crate) cwd: String,
    pub(crate) log_path: String,
    pub(crate) has_exited: bool,
    pub(crate) exit_code: Option<i32>,
}

pub(crate) fn bg_snapshot_of(b: &BgProc) -> BgSnapshot {
    BgSnapshot {
        id: b.id.clone(),
        pid: b.pid,
        command: b.command.clone(),
        cwd: b.cwd.clone(),
        log_path: b.log_path.clone(),
        has_exited: b.has_exited,
        exit_code: b.exit_code,
    }
}

pub(crate) fn bg_find_snapshot(process_id: &str) -> Option<BgSnapshot> {
    let mut guard = state().lock().unwrap();
    let idx = guard.background.iter().position(|b| b.id == process_id)?;
    bg_poll_record(&mut guard.background[idx]);
    Some(bg_snapshot_of(&guard.background[idx]))
}

pub(crate) fn bg_logs_dir_for(workspace: &str) -> std::path::PathBuf {
    Path::new(&current_config().config_dir)
        .join("workspaces")
        .join(crate::daemon_exec::workspace_id_for(workspace))
        .join("tasks")
}

fn bg_log_metas() -> Vec<crate::background_logs::LogMeta> {
    bg_poll_all();
    let guard = state().lock().unwrap();
    guard
        .background
        .iter()
        .map(|b| crate::background_logs::LogMeta {
            id: b.id.clone(),
            command: b.command.clone(),
            pid: Some(b.pid),
            status: if b.has_exited {
                format!("Exited ({})", b.exit_code.unwrap_or(0))
            } else {
                "Running".to_string()
            },
            log_path: b.log_path.clone(),
        })
        .collect()
}

pub(crate) fn bg_workspace_db_log_metas(workspace: &str) -> Vec<crate::background_logs::LogMeta> {
    let wsid = crate::daemon_exec::workspace_id_for(workspace);
    let Ok(conn) = Connection::open_with_flags(
        &current_config().db_path,
        OpenFlags::SQLITE_OPEN_READ_ONLY,
    ) else {
        return Vec::new();
    };
    let mut metas = Vec::new();
    let Ok(mut stmt) = conn.prepare(
        "SELECT task_id, command, pid, log_path, has_exited, exit_code FROM workspace_tasks WHERE workspace_id = ?1 AND is_hidden = 0",
    ) else {
        return Vec::new();
    };
    if let Ok(mut rows) = stmt.query(rusqlite::params![wsid]) {
        while let Ok(Some(row)) = rows.next() {
            let id: String = row.get::<_, Option<String>>(0).ok().flatten().unwrap_or_default();
            if id.is_empty() {
                continue;
            }
            let command = row.get::<_, Option<String>>(1).ok().flatten().unwrap_or_default();
            let pid = row.get::<_, Option<i64>>(2).ok().flatten().filter(|p| *p > 0).map(|p| p as u32);
            let log_path = row.get::<_, Option<String>>(3).ok().flatten().unwrap_or_default();
            let has_exited = row.get::<_, Option<i64>>(4).ok().flatten().unwrap_or(0) != 0;
            let exit_code = row.get::<_, Option<i64>>(5).ok().flatten().unwrap_or(0);
            metas.push(crate::background_logs::LogMeta {
                id,
                command,
                pid,
                status: if has_exited {
                    format!("Exited ({exit_code})")
                } else {
                    "Running".to_string()
                },
                log_path,
            });
        }
    }
    metas
}

fn bg_read_log_text(log_path: &str) -> String {
    match std::fs::read(log_path) {
        Ok(bytes) => String::from_utf8_lossy(&bytes).into_owned(),
        Err(_) => String::new(),
    }
}

pub(crate) fn format_and_truncate_output(output: &str, max_lines: usize, log_path: &str) -> String {
    let trimmed = output.trim();
    let lines: Vec<&str> = trimmed.lines().collect();
    if lines.len() > max_lines {
        let last = lines[lines.len() - max_lines..].join("\n");
        return format!(
            "{last}\n\n... (output truncated, full logs saved at: {log_path})"
        );
    }
    trimmed.to_string()
}

pub(crate) fn resolve_task_log_info(
    req: &TurnRequest,
    process_id: &str,
    log_path_arg: &str,
) -> Result<ResolvedLog, String> {
    let mut task: Option<BgSnapshot> = None;
    let mut resolved_log_path: Option<String> = None;
    if !log_path_arg.is_empty() {
        let candidate = resolve_against_workspace(&req.workspace, log_path_arg);
        if Path::new(&candidate).exists() {
            resolved_log_path = Some(candidate.clone());
            let guard = state().lock().unwrap();
            task = guard
                .background
                .iter()
                .find(|b| b.log_path == candidate)
                .map(|b| bg_snapshot_of(b));
        } else {
            return Err(format!("Error: Log file not found at path: {candidate}"));
        }
    }
    if resolved_log_path.is_none() && !process_id.is_empty() {
        if let Some(snap) = bg_find_snapshot(process_id) {
            resolved_log_path = Some(snap.log_path.clone());
            task = Some(snap);
        }
        if resolved_log_path.is_none() {
            let log_dir = bg_logs_dir_for(&req.workspace);
            for name in [format!("{process_id}.log"), format!("bg_{process_id}.log")] {
                let candidate = log_dir.join(&name);
                if candidate.exists() {
                    resolved_log_path = Some(candidate.to_string_lossy().replace('\\', "/"));
                    break;
                }
            }
        }
    }
    if resolved_log_path.is_none() && task.is_none() {
        bg_poll_all();
        let guard = state().lock().unwrap();
        if guard.background.len() == 1 {
            let only = &guard.background[0];
            task = Some(bg_snapshot_of(only));
            resolved_log_path = Some(only.log_path.clone());
        } else if guard.background.len() > 1 {
            let active_list = guard
                .background
                .iter()
                .map(|b| format!("  - ID: {} | Command: {}", b.id, b.command))
                .collect::<Vec<_>>()
                .join("\n");
            return Err(format!(
                "Error: Multiple active background processes found. Please specify processId. Available:\n{active_list}"
            ));
        } else {
            return Err(
                "Error: processId or logPath is required. Use action: 'list_logs' to see available log files, or 'run_background_process' to start a task."
                    .to_string(),
            );
        }
    }
    let status_text = match &task {
        Some(t) if t.has_exited => format!("Exited (code {})", t.exit_code.unwrap_or(0)),
        Some(_) => "Running".to_string(),
        None => "Unknown".to_string(),
    };
    let log_path_final = resolved_log_path
        .clone()
        .or_else(|| task.as_ref().map(|t| t.log_path.clone()));
    let mut lines: Vec<String> = Vec::new();
    let mut file_size_bytes: usize = 0;
    if let Some(lp) = &log_path_final {
        if Path::new(lp).exists() {
            if let Ok(meta) = std::fs::metadata(lp) {
                file_size_bytes = meta.len() as usize;
            }
            let content = bg_read_log_text(lp);
            lines = content.lines().map(|s| s.to_string()).collect();
            if lines.last().map(|l| l.is_empty()).unwrap_or(false) && !lines.is_empty() {
                lines.pop();
            }
        }
    }
    let total_lines = lines.len();
    let (task_id, task_pid, task_command) = match &task {
        Some(t) => (Some(t.id.clone()), Some(t.pid), t.command.clone()),
        None => (None, None, String::new()),
    };
    Ok(ResolvedLog {
        task_id,
        pid: task_pid,
        command: task_command,
        log_path: log_path_final,
        lines,
        total_lines,
        file_size_bytes,
        status_text,
    })
}

pub(crate) fn execute_read_tool_archive(req: &TurnRequest, args: &Value) -> (String, bool) {
    let id = args.get("id").and_then(|v| v.as_str()).unwrap_or("");
    if id.is_empty() {
        return ("Error: The 'id' parameter is required.".to_string(), true);
    }
    let offset: i64 = args
        .get("offset")
        .and_then(|v| v.as_f64())
        .map(|f| f.trunc() as i64)
        .unwrap_or(0);
    let page_size: i64 = args
        .get("pageSize")
        .and_then(|v| v.as_f64())
        .map(|f| f.trunc() as i64)
        .unwrap_or(3000);
    let Some(session_path) = session_file_path(req) else {
        return (
            "Error: No active session history path available.".to_string(),
            true,
        );
    };
    match read_archived_tool_output(&session_path, id, offset, page_size) {
        None => (
            format!("Error: Archived tool output \"{id}\" not found for this session."),
            true,
        ),
        Some((name, text, total_chars, next_offset)) => {
            let header = format!(
                "[tool archive {} | {} | chars {}-{} of {}{}]",
                id,
                name,
                offset.max(0),
                offset.max(0) + text.chars().count() as i64,
                total_chars,
                match next_offset {
                    Some(n) => format!(" | more available, next offset {n}"),
                    None => String::new(),
                }
            );
            (format!("{header}\n{text}"), false)
        }
    }
}

pub(crate) fn execute_manage_background(req: &TurnRequest, args: &Value) -> (String, bool) {
    let get_str = |key: &str| {
        args.get(key)
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string()
    };
    let get_f64 = |key: &str| {
        args.get(key)
            .and_then(|v| v.as_f64())
            .filter(|f| f.is_finite())
    };
    let action = get_str("action");
    let process_id = get_str("processId");
    let log_path_arg = get_str("logPath");
    let query_arg = {
        let q = get_str("query");
        if q.is_empty() {
            get_str("pattern")
        } else {
            q
        }
    };
    const REQUIRED_PID_ERR: &str =
        "Error: processId is required for status, send_input, kill, and wait actions.";
    let not_found = |id: &str| format!("Error: No background process found with ID \"{id}\"");
    match action.as_str() {
        "list" => {
            bg_poll_all();
            let guard = state().lock().unwrap();
            if guard.background.is_empty() {
                return ("No active background processes.".to_string(), false);
            }
            let lines: Vec<String> = guard
                .background
                .iter()
                .map(|b| {
                    let pid_str = if b.pid > 0 {
                        format!(" | PID: {}", b.pid)
                    } else {
                        String::new()
                    };
                    let status_str = if b.has_exited {
                        format!(" | Status: Exited ({})", b.exit_code.unwrap_or(0))
                    } else {
                        " | Status: Running".to_string()
                    };
                    let log_str = if b.log_path.is_empty() {
                        String::new()
                    } else {
                        format!(" | Log: {}", b.log_path)
                    };
                    format!(
                        "Process ID: {}{}{} | Command: {}{}",
                        b.id, pid_str, status_str, b.command, log_str
                    )
                })
                .collect();
            (lines.join("\n"), false)
        }
        "list_logs" => (
            {
                let mut metas = bg_log_metas();
                metas.extend(bg_workspace_db_log_metas(&req.workspace));
                perform_list_logs(
                    get_f64("limit"),
                    &bg_logs_dir_for(&req.workspace),
                    &metas,
                    now_ms_i64(),
                )
            },
            false,
        ),
        "grep" | "search" => match resolve_task_log_info(req, &process_id, &log_path_arg) {
            Ok(resolved) => (
                perform_log_grep(
                    &resolved,
                    &query_arg,
                    args.get("isRegex") == Some(&Value::Bool(true)),
                    args.get("caseSensitive") == Some(&Value::Bool(true)),
                    get_f64("contextLines"),
                    get_f64("limit"),
                    get_f64("offset"),
                ),
                false,
            ),
            Err(e) => (e, true),
        },
        "read" | "slice" => match resolve_task_log_info(req, &process_id, &log_path_arg) {
            Ok(resolved) => (
                perform_log_slice(&resolved, get_f64("offset"), get_f64("limit")),
                false,
            ),
            Err(e) => (e, true),
        },
        "tail" => match resolve_task_log_info(req, &process_id, &log_path_arg) {
            Ok(resolved) => {
                let count = get_f64("lines").or_else(|| get_f64("limit")).unwrap_or(50.0);
                let total = resolved.total_lines as f64;
                let count_i = (count as i64).clamp(1, i64::MAX);
                let start = ((total as i64) - count_i + 1).max(1) as f64;
                (
                    perform_log_slice(&resolved, Some(start), Some(count_i as f64)),
                    false,
                )
            }
            Err(e) => (e, true),
        },
        "head" => match resolve_task_log_info(req, &process_id, &log_path_arg) {
            Ok(resolved) => {
                let count = get_f64("lines").or_else(|| get_f64("limit")).unwrap_or(50.0);
                (
                    perform_log_slice(&resolved, Some(1.0), Some(count)),
                    false,
                )
            }
            Err(e) => (e, true),
        },
        "status" | "logs" | "log" => {
            if !query_arg.is_empty() {
                return match resolve_task_log_info(req, &process_id, &log_path_arg) {
                    Ok(resolved) => (
                        perform_log_grep(
                            &resolved,
                            &query_arg,
                            args.get("isRegex") == Some(&Value::Bool(true)),
                            args.get("caseSensitive") == Some(&Value::Bool(true)),
                            get_f64("contextLines"),
                            get_f64("limit"),
                            get_f64("offset"),
                        ),
                        false,
                    ),
                    Err(e) => (e, true),
                };
            }
            if args.get("offset").is_some()
                && !args.get("offset").map(|v| v.is_null()).unwrap_or(false)
                || (args.get("limit").is_some()
                    && !args.get("limit").map(|v| v.is_null()).unwrap_or(false)
                    && action != "status")
            {
                return match resolve_task_log_info(req, &process_id, &log_path_arg) {
                    Ok(resolved) => (
                        perform_log_slice(&resolved, get_f64("offset"), get_f64("limit")),
                        false,
                    ),
                    Err(e) => (e, true),
                };
            }
            if args.get("lines").is_some() && !args.get("lines").map(|v| v.is_null()).unwrap_or(false) {
                return match resolve_task_log_info(req, &process_id, &log_path_arg) {
                    Ok(resolved) => {
                        let count = get_f64("lines").unwrap_or(50.0);
                        let total = resolved.total_lines as i64;
                        let start = (total - (count as i64) + 1).max(1) as f64;
                        (
                            perform_log_slice(&resolved, Some(start), Some(count)),
                            false,
                        )
                    }
                    Err(e) => (e, true),
                };
            }
            if process_id.is_empty() {
                return (REQUIRED_PID_ERR.to_string(), true);
            }
            match bg_find_snapshot(&process_id) {
                None => (not_found(&process_id), true),
                Some(snap) => {
                    let full = bg_read_log_text(&snap.log_path);
                    let formatted =
                        format_and_truncate_output(&full, 50, &snap.log_path);
                    (
                        format!(
                            "Process: {}\nStatus: Running/Completed\nOutput:\n{}",
                            snap.command, formatted
                        ),
                        false,
                    )
                }
            }
        }
        "send_input" => {
            if process_id.is_empty() {
                return (REQUIRED_PID_ERR.to_string(), true);
            }
            let input_owned: Option<String> = match args.get("input") {
                Some(Value::String(s)) => Some(s.clone()),
                Some(Value::Null) | None => None,
                Some(other) => Some(other.to_string()),
            };
            let Some(input) = input_owned else {
                return ("Error: input is required for send_input action.".to_string(), true);
            };
            let mut guard = state().lock().unwrap();
            let Some(rec) = guard.background.iter_mut().find(|b| b.id == process_id) else {
                return (not_found(&process_id), true);
            };
            use std::io::Write as _;
            match &mut rec.stdin {
                Some(stdin) => match writeln!(stdin, "{}", input).and_then(|_| stdin.flush()) {
                    Ok(()) => (format!("Sent input to process \"{process_id}\"."), false),
                    Err(e) => (format!("Error sending input: {e}"), true),
                },
                None => (
                    format!("Error sending input: process stdin is not available"),
                    true,
                ),
            }
        }
        "kill" => {
            if process_id.is_empty() {
                return (REQUIRED_PID_ERR.to_string(), true);
            }
            let snap = bg_find_snapshot(&process_id);
            let Some(snap) = snap else {
                return (not_found(&process_id), true);
            };
            let _ = kill_process_tree(snap.pid);
            {
                let mut guard = state().lock().unwrap();
                guard.background.retain(|b| b.id != process_id);
            }
            (format!("Process \"{process_id}\" has been killed successfully."), false)
        }
        "wait" => {
            if process_id.is_empty() {
                return (REQUIRED_PID_ERR.to_string(), true);
            }
            let Some(mut snap) = bg_find_snapshot(&process_id) else {
                return (not_found(&process_id), true);
            };
            if snap.has_exited {
                let logs = bg_read_log_text(&snap.log_path);
                let formatted = format_and_truncate_output(&logs, 50, &snap.log_path);
                return (
                    format!(
                        "Process has completed with exit code {}.\nOutput:\n{}",
                        snap.exit_code.unwrap_or(0),
                        formatted
                    ),
                    false,
                );
            }
            let timeout_ms = get_f64("timeout").filter(|f| *f != 0.0).unwrap_or(600000.0);
            let deadline = std::time::Instant::now()
                + std::time::Duration::from_millis(timeout_ms.max(0.0) as u64);
            let final_code: Option<i32>;
            loop {
                match bg_find_snapshot(&process_id) {
                    Some(s) => {
                        snap = s.clone();
                        if s.has_exited {
                            final_code = Some(s.exit_code.unwrap_or(0));
                            break;
                        }
                    }
                    None => {
                        final_code = Some(-1);
                        break;
                    }
                }
                if std::time::Instant::now() >= deadline {
                    return (
                        format!(
                            "Error: Timeout of {}ms exceeded while waiting for background process \"{}\".",
                            schedule_num_fmt(timeout_ms),
                            process_id
                        ),
                        true,
                    );
                }
                std::thread::sleep(std::time::Duration::from_millis(50));
            }
            let logs = bg_read_log_text(&snap.log_path);
            let formatted = format_and_truncate_output(&logs, 50, &snap.log_path);
            (
                format!(
                    "Process completed with exit code {}.\nOutput:\n{}",
                    final_code.unwrap_or(0),
                    formatted
                ),
                false,
            )
        }
        "stream" => {
            if process_id.is_empty() {
                return (REQUIRED_PID_ERR.to_string(), true);
            }
            let Some(mut snap) = bg_find_snapshot(&process_id) else {
                return (not_found(&process_id), true);
            };
            if snap.has_exited {
                return (
                    format!(
                        "Process \"{process_id}\" has already exited with code {}. Use 'status' to read its final output.",
                        snap.exit_code.unwrap_or(0)
                    ),
                    false,
                );
            }
            let stream_ms = get_f64("timeout").filter(|f| *f > 0.0).unwrap_or(5000.0);
            let deadline = std::time::Instant::now()
                + std::time::Duration::from_millis(stream_ms as u64);
            while std::time::Instant::now() < deadline {
                match bg_find_snapshot(&process_id) {
                    Some(s) => {
                        let exited = s.has_exited;
                        snap = s;
                        if exited {
                            break;
                        }
                    }
                    None => break,
                }
                std::thread::sleep(std::time::Duration::from_millis(50));
            }
            let logs = bg_read_log_text(&snap.log_path);
            let formatted = format_and_truncate_output(&logs, 50, &snap.log_path);
            if snap.has_exited {
                (
                    format!(
                        "Process \"{process_id}\" completed with exit code {}.\nFull output:\n{}",
                        snap.exit_code.unwrap_or(0),
                        formatted
                    ),
                    false,
                )
            } else {
                (
                    format!(
                        "Streaming finished for process \"{process_id}\" ({}ms window; process is still running).\nRecent output:\n{}",
                        schedule_num_fmt(stream_ms),
                        formatted
                    ),
                    false,
                )
            }
        }
        _ => (
            format_unknown_action_error_note(
                &action,
                &[
                    "list", "status", "logs", "grep", "search", "tail", "head", "read", "slice",
                    "list_logs", "send_input", "kill", "wait", "stream",
                ],
                Some("Use 'list' to inspect active processes or 'list_logs' to see log files."),
            ),
            true,
        ),
    }
}

/// TS parity: inspect_background_log routes every log action to the shared
/// backgroundLogService equivalents (grep/slice/tail/head/list_logs), exactly
/// like manage_background_process; the older simplified reader is gone.
pub(crate) fn execute_inspect_background_log(req: &TurnRequest, args: &Value) -> (String, bool) {
    const VALID: [&str; 7] = ["grep", "search", "tail", "head", "read", "slice", "list_logs"];
    let action = args
        .get("action")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    match action.as_str() {
        "grep" | "search" | "tail" | "head" | "read" | "slice" | "list_logs" => {
            execute_manage_background(req, args)
        }
        _ => (format_unknown_action_error(&action, &VALID), true),
    }
}

pub(crate) fn execute_kill_process(
    req: &TurnRequest,
    tc: &ToolCallAccum,
    args: &Value,
    description: &str,
) -> (String, bool) {
    let pid_value = args.get("pid").cloned().unwrap_or(Value::Null);
    let process_id_arg = args
        .get("processId")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    if pid_value.is_null() && process_id_arg.is_empty() {
        return (
            "Error: Invalid process ID \"undefined\". Please provide a valid positive integer PID."
                .to_string(),
            true,
        );
    }
    let mut guard = state().lock().unwrap();
    let pid_num_outer: Option<i64>;
    let idx = {
        let pid_num = pid_value.as_i64().or_else(|| {
            pid_value
                .as_str()
                .and_then(|s| s.trim().parse::<i64>().ok())
        });
        pid_num_outer = pid_num;
        match pid_num {
            Some(pid) if pid > 0 => guard
                .background
                .iter()
                .position(|b| b.pid as i64 == pid && b.session_id == req.session_id),
            _ => {
                if pid_num.is_none() && !pid_value.is_null() {
                    let raw = match &pid_value {
                        Value::String(s) => s.clone(),
                        other => other.to_string(),
                    };
                    return (
                        format!(
                            "Error: Invalid process ID \"{raw}\". Please provide a valid positive integer PID."
                        ),
                        true,
                    );
                }
                guard
                    .background
                    .iter()
                    .position(|b| b.id == process_id_arg && b.session_id == req.session_id)
            }
        }
    };
    if let Some(idx) = idx {
        let mut proc_rec = guard.background.remove(idx);
        let pid = proc_rec.pid;
        let id = proc_rec.id.clone();
        if let Some(mut child) = proc_rec.child.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
        return (format!("Killed background process {id} (pid {pid})."), false);
    }
    // TS killSpecificProcess fallthrough for unmanaged PIDs (slice 34).
    if let Some(pid) = pid_num_outer.filter(|p| *p > 0) {
        drop(guard);
        let mode = yolo_mode();
        let allowed = session_granted(&req.session_id) || mode == "full" || mode == "scoped";
        if !allowed && !ask_permission(req, tc, args, description, false) {
            return ("Permission denied by user".to_string(), true);
        }
        let force = args.get("force") != Some(&Value::Bool(false));
        return kill_specific_process(pid as u32, force);
    }
    let raw = if pid_value.is_null() {
        if process_id_arg.is_empty() {
            "0".to_string()
        } else {
            process_id_arg.clone()
        }
    } else {
        pid_value.to_string()
    };
    (
        format!(
            "Error: process {raw} is not a managed background process; refusing to kill unmanaged PIDs."
        ),
        true,
    )
}

pub(crate) fn hidden_command(program: &str) -> std::process::Command {
    let mut cmd = std::process::Command::new(program);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    cmd.stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());
    cmd
}

pub(crate) fn run_hidden(program: &str, args: &[String], timeout_ms: u64) -> Option<(bool, String)> {
    let mut child = hidden_command(program).args(args).spawn().ok()?;
    // Drain stdout concurrently: reading only after exit deadlocks when
    // output exceeds the pipe buffer (e.g. netstat -ano on a busy host),
    // which previously made inspect_port time out and return nothing.
    let reader = child.stdout.take().map(|mut pipe| {
        std::thread::spawn(move || {
            let mut buf: Vec<u8> = Vec::new();
            let _ = pipe.read_to_end(&mut buf);
            buf
        })
    });
    let deadline = std::time::Instant::now() + std::time::Duration::from_millis(timeout_ms);
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) => {
                if std::time::Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    if let Some(reader) = reader {
                        let _ = reader.join();
                    }
                    return None;
                }
                std::thread::sleep(std::time::Duration::from_millis(10));
            }
            Err(_) => return None,
        }
    };
    let bytes = reader.and_then(|r| r.join().ok()).unwrap_or_default();
    Some((status.success(), String::from_utf8_lossy(&bytes).into_owned()))
}

pub(crate) const PROTECTED_PROCESS_NAMES: &[&str] = &[
    "system",
    "system idle process",
    "csrss.exe",
    "lsass.exe",
    "services.exe",
    "smss.exe",
    "wininit.exe",
    "winlogon.exe",
    "explorer.exe",
    "dwm.exe",
    "svchost.exe",
    "init",
    "systemd",
    "launchd",
    "kernel_task",
    "kthreadd",
];

pub(crate) fn execute_kill_background_process(args: &Value) -> (String, bool) {
    let process_id = rm_arg_string(args, "processId");
    let Some(snap) = bg_find_snapshot(&process_id) else {
        return (
            format!(
                "Error: No background process found with ID \"{}\"",
                process_id
            ),
            false,
        );
    };
    match kill_process_tree(snap.pid) {
        Ok(()) => {
            let mut guard = state().lock().unwrap();
            guard.background.retain(|b| b.id != process_id);
            (
                format!(
                    "Background process \"{}\" has been killed successfully.",
                    process_id
                ),
                false,
            )
        }
        Err(e) => (format!("Error killing background process: {}", e), false),
    }
}

pub(crate) fn execute_view_background_processes(args: &Value) -> (String, bool) {
    let process_id = rm_arg_string(args, "processId");
    if !process_id.is_empty() {
        let Some(snap) = bg_find_snapshot(&process_id) else {
            return (
                format!("No background process found with ID \"{}\"", process_id),
                false,
            );
        };
        let full = bg_read_log_text(&snap.log_path);
        let formatted = format_and_truncate_output(&full, 50, &snap.log_path);
        return (
            format!(
                "Process: {}\nStatus: Running/Completed\nOutput:\n{}",
                snap.command, formatted
            ),
            false,
        );
    }
    bg_poll_all();
    let snaps: Vec<BgSnapshot> = {
        let guard = state().lock().unwrap();
        guard.background.iter().map(bg_snapshot_of).collect()
    };
    if snaps.is_empty() {
        return ("No active background processes.".to_string(), false);
    }
    let mut lines: Vec<String> = Vec::new();
    for snap in &snaps {
        let mut line = format!("Process ID: {}", snap.id);
        if snap.pid != 0 {
            line.push_str(&format!(" | PID: {}", snap.pid));
        }
        if snap.has_exited {
            line.push_str(&format!(
                " | Status: Exited ({})",
                snap.exit_code.unwrap_or(0)
            ));
        } else {
            line.push_str(" | Status: Running");
        }
        line.push_str(&format!(" | Command: {}", snap.command));
        if !snap.log_path.is_empty() {
            line.push_str(&format!(" | Log: {}", snap.log_path));
        }
        lines.push(line);
    }
    (lines.join("\n"), false)
}

#[cfg(test)]
mod kill_process_pid_tests {
    use super::execute_kill_process;
    use crate::host::TurnRequest;
    use crate::provider::ToolCallAccum;
    use serde_json::json;

    #[test]
    fn kill_process_requires_pid_like_ts() {
        let req = TurnRequest {
            session_id: "sess_kill_process_pid_test".to_string(),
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
        };
        let tc = ToolCallAccum {
            id: "call_kill_process_pid".to_string(),
            name: "kill_process".to_string(),
            args_text: String::new(),
        };
        let (out, is_error) = execute_kill_process(&req, &tc, &json!({}), "Kill process");
        assert!(is_error, "{out}");
        assert_eq!(
            out,
            "Error: Invalid process ID \"undefined\". Please provide a valid positive integer PID."
        );
    }
}

#[cfg(test)]
mod spawn_text_tests {
    use super::{
        background_started_message, bg_health_port_ok, bg_health_url_ok, bg_poll_record,
        bg_spawn_child, BgProc,
    };

    #[test]
    fn background_started_message_matches_ts_text() {
        assert_eq!(
            background_started_message("abc123"),
            "Started background process. Process ID: abc123"
        );
    }

    #[test]
    fn healthcheck_helpers_probe_tcp_port_and_url() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = std::thread::spawn(move || {
            for _ in 0..2 {
                if let Ok((mut stream, _)) = listener.accept() {
                    use std::io::{Read as _, Write as _};
                    let mut buf = [0u8; 1024];
                    let _ = stream.read(&mut buf);
                    let _ = stream.write_all(
                        b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                    );
                }
            }
        });
        assert!(bg_health_port_ok(port));
        assert!(bg_health_url_ok(&format!("http://127.0.0.1:{port}/health")));
        let _ = server.join();
        assert!(!bg_health_port_ok(port));
    }

    #[test]
    fn on_exit_restart_spawns_next_attempt() {
        let dir = std::env::temp_dir().join(format!("sa-u65-restart-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let log_path = dir.join("restart.log");
        let log_file = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&log_path)
            .unwrap();
        let dir_s = dir.to_string_lossy().replace('\\', "/");
        let log_s = log_path.to_string_lossy().replace('\\', "/");
        let child = bg_spawn_child("exit 1", &dir_s, &log_file).unwrap();
        let mut proc = BgProc {
            id: "restart_test".to_string(),
            session_id: "sess_restart".to_string(),
            pid: child.id(),
            command: "exit 1".to_string(),
            cwd: dir_s,
            log_path: log_s,
            child: Some(child),
            stdin: None,
            exit_code: None,
            has_exited: false,
            on_exit: Some("restart".to_string()),
            restart_attempts: 0,
        };
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        while proc.restart_attempts == 0 && !proc.has_exited && std::time::Instant::now() < deadline {
            std::thread::sleep(std::time::Duration::from_millis(100));
            bg_poll_record(&mut proc);
        }
        assert!(proc.restart_attempts >= 1, "restart did not trigger");
        assert!(!proc.has_exited, "restarted process should be running");
        assert!(proc.child.is_some());
        if let Some(mut child) = proc.child.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
        let log = std::fs::read_to_string(&log_path).unwrap_or_default();
        assert!(log.contains("Restarting background process (attempt 1/5)"), "{log}");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
