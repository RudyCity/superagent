// Process helpers family: process details/protection checks,
// taskkill/tree termination and the permission-gated free_port
// and kill wrappers used by the dispatch hub.
use serde_json::Value;

use crate::bg_tools::{run_hidden, PROTECTED_PROCESS_NAMES};
#[cfg(not(windows))]
use crate::bg_tools::hidden_command;
use crate::host::{
    ask_permission, session_granted, state, yolo_mode, TurnRequest,
};
use crate::process_tools::{free_port_impl, port_arg};
use crate::provider::ToolCallAccum;

fn proc_parent_pid() -> Option<u32> {
    #[cfg(target_os = "linux")]
    {
        let stat = std::fs::read_to_string("/proc/self/stat").ok()?;
        let after = stat.rsplit(')').next()?;
        after.split_whitespace().nth(1)?.parse().ok()
    }
    #[cfg(not(target_os = "linux"))]
    {
        None
    }
}

pub(crate) fn is_protected_process(name: &str, pid: u32) -> bool {
    if pid <= 4 {
        return true;
    }
    if pid == std::process::id() {
        return true;
    }
    if proc_parent_pid() == Some(pid) {
        return true;
    }
    PROTECTED_PROCESS_NAMES.contains(&name.trim().to_lowercase().as_str())
}

#[derive(Clone)]
pub(crate) struct ProcDetails {
    pub(crate) name: String,
    pub(crate) command_line: String,
    pub(crate) cwd: Option<String>,
    pub(crate) is_task: bool,
    pub(crate) task_id: Option<String>,
}

pub(crate) fn get_process_details(pid: u32) -> ProcDetails {
    let task_id = {
        let guard = state().lock().unwrap();
        guard
            .background
            .iter()
            .find(|b| b.pid == pid)
            .map(|b| b.id.clone())
    };
    let mut details = ProcDetails {
        name: "unknown".to_string(),
        command_line: "unknown".to_string(),
        cwd: None,
        is_task: task_id.is_some(),
        task_id,
    };
    #[cfg(windows)]
    {
        let ps_cmd = format!(
            "Get-CimInstance Win32_Process -Filter \"ProcessId = {pid}\" | Select-Object ProcessId,Name,CommandLine | ConvertTo-Json -Compress"
        );
        if let Some((_, stdout)) = run_hidden(
            "powershell",
            &[
                "-NoProfile".to_string(),
                "-Command".to_string(),
                ps_cmd.clone(),
            ],
            3000,
        ) {
            let trimmed = stdout.trim();
            if trimmed.starts_with('{') {
                if let Ok(parsed) = serde_json::from_str::<Value>(trimmed) {
                    details.name = parsed
                        .get("Name")
                        .and_then(|v| v.as_str())
                        .unwrap_or("unknown")
                        .to_string();
                    let cmd = parsed
                        .get("CommandLine")
                        .and_then(|v| v.as_str())
                        .unwrap_or("");
                    details.command_line = if cmd.is_empty() {
                        details.name.clone()
                    } else {
                        cmd.to_string()
                    };
                    return details;
                }
            }
        }
        if let Some((_, stdout)) = run_hidden(
            "tasklist",
            &[
                "/FI".to_string(),
                format!("PID eq {pid}"),
                "/FO".to_string(),
                "CSV".to_string(),
                "/NH".to_string(),
            ],
            2000,
        ) {
            let lines: Vec<&str> = stdout.lines().filter(|l| !l.trim().is_empty()).collect();
            if let Some(first) = lines.first() {
                if !first.to_lowercase().contains("no tasks") {
                    let parts: Vec<String> = first
                        .split("\",\"")
                        .map(|s| s.trim_matches('"').to_string())
                        .collect();
                    if let Some(name) = parts.first() {
                        if !name.is_empty() {
                            details.name = name.clone();
                            details.command_line = name.clone();
                            return details;
                        }
                    }
                }
            }
        }
    }
    #[cfg(unix)]
    {
        let cmdline_path = format!("/proc/{pid}/cmdline");
        if let Ok(raw) = std::fs::read_to_string(&cmdline_path) {
            let cmd = raw.replace('\0', " ").trim().to_string();
            let comm = std::fs::read_to_string(format!("/proc/{pid}/comm"))
                .map(|s| s.trim().to_string())
                .unwrap_or_default();
            let cwd = std::fs::read_link(format!("/proc/{pid}/cwd"))
                .map(|p| p.to_string_lossy().into_owned())
                .ok();
            let name = if !comm.is_empty() {
                comm
            } else {
                cmd.split_whitespace().next().unwrap_or("unknown").to_string()
            };
            details.name = name;
            details.command_line = if cmd.is_empty() {
                details.name.clone()
            } else {
                cmd
            };
            details.cwd = cwd;
            return details;
        }
        if let Some((_, stdout)) = run_hidden(
            "ps",
            &["-p".to_string(), pid.to_string(), "-o".to_string(), "comm=,args=".to_string()],
            2000,
        ) {
            let line = stdout.trim().to_string();
            if !line.is_empty() {
                details.name = line
                    .split_whitespace()
                    .next()
                    .unwrap_or("unknown")
                    .to_string();
                details.command_line = line;
                return details;
            }
        }
    }
    details
}

pub(crate) fn remove_background_record(task_id: &str) {
    let mut guard = state().lock().unwrap();
    guard.background.retain(|b| b.id != task_id);
}

pub(crate) fn taskkill_sync(pid: u32, tree: bool, timeout_ms: u64) -> bool {
    #[cfg(windows)]
    {
        if pid == 0 {
            return false;
        }
        let args: Vec<String> = if tree {
            vec![
                "/F".to_string(),
                "/T".to_string(),
                "/PID".to_string(),
                pid.to_string(),
            ]
        } else {
            vec!["/F".to_string(), "/PID".to_string(), pid.to_string()]
        };
        match run_hidden("taskkill", &args, timeout_ms) {
            Some((success, _)) => success,
            None => false,
        }
    }
    #[cfg(not(windows))]
    {
        let _ = (pid, tree, timeout_ms);
        false
    }
}

pub(crate) fn kill_process_tree(pid: u32) -> Result<(), String> {
    if pid == 0 || pid == std::process::id() {
        return Ok(());
    }
    #[cfg(windows)]
    {
        if taskkill_sync(pid, true, 3000) {
            return Ok(());
        }
        if taskkill_sync(pid, false, 3000) {
            return Ok(());
        }
        return Err("taskkill failed".to_string());
    }
    #[cfg(unix)]
    {
        let _ = hidden_command("pkill")
            .args(["-P", &pid.to_string()])
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status();
        match std::process::Command::new("kill")
            .args(["-9", &pid.to_string()])
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
        {
            Ok(_) => Ok(()),
            Err(e) => {
                let _ = hidden_command("kill")
                    .args(["-9", &pid.to_string()])
                    .status();
                Err(e.to_string())
            }
        }
    }
}

pub(crate) fn kill_specific_process(pid: u32, force: bool) -> (String, bool) {
    let details = get_process_details(pid);
    if is_protected_process(&details.name, pid) {
        return (
            format!(
                "Cannot terminate protected process: {} (PID: {}).",
                details.name, pid
            ),
            true,
        );
    }
    if details.is_task {
        if let Some(task_id) = &details.task_id {
            remove_background_record(task_id);
        }
    }
    match kill_process_tree(pid) {
        Ok(()) => {
            #[cfg(windows)]
            if force {
                let _ = taskkill_sync(pid, false, 3000);
            }
            #[cfg(not(windows))]
            let _ = force;
            (
                format!(
                    "Successfully terminated process {} (PID: {}, Command: \"{}\").",
                    details.name, pid, details.command_line
                ),
                false,
            )
        }
        Err(e) => (
            format!("Failed to terminate process PID {pid}: {e}"),
            true,
        ),
    }
}

pub(crate) fn execute_free_port(
    req: &TurnRequest,
    tc: &ToolCallAccum,
    args: &Value,
    description: &str,
) -> (String, bool) {
    let port = match port_arg(args) {
        Ok(p) => p,
        Err(e) => return (e, true),
    };
    let force = args.get("force") != Some(&Value::Bool(false));
    let mode = yolo_mode();
    let allowed = session_granted(&req.session_id) || mode == "full" || mode == "scoped";
    if !allowed && !ask_permission(req, tc, args, description, false) {
        return ("Permission denied by user".to_string(), true);
    }
    let (success, message) = free_port_impl(port, force);
    (message, !success)
}

