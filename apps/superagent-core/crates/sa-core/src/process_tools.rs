// Process/port inspection family (inspect_port, find_process and the
// port helpers used by free_port). Permission-gated kill/free wrappers stay
// in the host module.
use serde_json::Value;

use crate::host::{
    get_process_details, is_protected_process, kill_process_tree, remove_background_record,
    run_hidden,
};
#[cfg(windows)]
use crate::host::taskkill_sync;

#[derive(Clone)]
pub(crate) struct PortProcInfo {
    pub(crate) pid: u32,
    pub(crate) process_name: String,
    pub(crate) command_line: String,
    pub(crate) local_address: String,
    pub(crate) is_task: bool,
    pub(crate) task_id: Option<String>,
    pub(crate) cwd: Option<String>,
}

pub(crate) fn inspect_port_impl(port: u16) -> Vec<PortProcInfo> {
    let mut pids_with_addr: Vec<(u32, String)> = Vec::new();
    #[cfg(windows)]
    {
        if let Some((_, stdout)) = run_hidden(
            "netstat",
            &["-ano".to_string(), "-p".to_string(), "tcp".to_string()],
            5000,
        ) {
            for line in stdout.lines() {
                let parts: Vec<&str> = line.split_whitespace().collect();
                if parts.len() < 5 || !parts[0].eq_ignore_ascii_case("TCP") {
                    continue;
                }
                if !parts[3].eq_ignore_ascii_case("LISTENING") {
                    continue;
                }
                let local = parts[1];
                let local_port = local.rsplit(':').next().unwrap_or("");
                if local_port != port.to_string() {
                    continue;
                }
                if let Ok(pid) = parts[4].parse::<u32>() {
                    if pid > 0 && !pids_with_addr.iter().any(|(p, _)| *p == pid) {
                        pids_with_addr.push((pid, local.to_string()));
                    }
                }
            }
        }
        if pids_with_addr.is_empty() {
            let ps_cmd = format!(
                "Get-NetTCPConnection -LocalPort {port} -ErrorAction SilentlyContinue | Where-Object {{ $_.State -eq 'Listen' -or $_.State -eq 2 -or $null -eq $_.State }} | Select-Object -Property LocalAddress,LocalPort,OwningProcess | ConvertTo-Json"
            );
            if let Some((_, stdout)) = run_hidden(
                "powershell",
                &["-NoProfile".to_string(), "-Command".to_string(), ps_cmd],
                4000,
            ) {
                let trimmed = stdout.trim();
                if !trimmed.is_empty() {
                    if let Ok(raw) = serde_json::from_str::<Value>(trimmed) {
                        let items: Vec<Value> = match raw {
                            Value::Array(arr) => arr,
                            other => vec![other],
                        };
                        for item in &items {
                            if let Some(pid) = item.get("OwningProcess").and_then(|v| v.as_u64()) {
                                if pid > 0 && !pids_with_addr.iter().any(|(p, _)| *p as u64 == pid) {
                                    let addr = item
                                        .get("LocalAddress")
                                        .and_then(|v| v.as_str())
                                        .unwrap_or("0.0.0.0");
                                    pids_with_addr.push((pid as u32, format!("{addr}:{port}")));
                                }
                            }
                        }
                    }
                }
            }
        }
    }
    #[cfg(unix)]
    {
        if let Some((_, stdout)) = run_hidden(
            "lsof",
            &[
                format!("-iTCP:{port}"),
                "-sTCP:LISTEN".to_string(),
                "-n".to_string(),
                "-P".to_string(),
                "-Fp".to_string(),
            ],
            3000,
        ) {
            for line in stdout.lines() {
                if let Some(rest) = line.strip_prefix('p') {
                    if let Ok(pid) = rest.trim().parse::<u32>() {
                        if pid > 0 && !pids_with_addr.iter().any(|(p, _)| *p == pid) {
                            pids_with_addr.push((pid, format!("0.0.0.0:{port}")));
                        }
                    }
                }
            }
        }
        if pids_with_addr.is_empty() {
            if let Some((_, stdout)) = run_hidden(
                "ss",
                &["-lptn".to_string(), format!("sport = :{port}")],
                3000,
            ) {
                if let Some(pos) = stdout.find("pid=") {
                    let rest = &stdout[pos + 4..];
                    let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
                    if let Ok(pid) = digits.parse::<u32>() {
                        if pid > 0 {
                            pids_with_addr.push((pid, format!("0.0.0.0:{port}")));
                        }
                    }
                }
            }
        }
    }
    pids_with_addr
        .into_iter()
        .map(|(pid, local_address)| {
            let d = get_process_details(pid);
            PortProcInfo {
                pid,
                process_name: d.name,
                command_line: d.command_line,
                local_address,
                is_task: d.is_task,
                task_id: d.task_id,
                cwd: d.cwd,
            }
        })
        .collect()
}

pub(crate) fn free_port_impl(port: u16, force: bool) -> (bool, String) {
    let inspection = inspect_port_impl(port);
    if inspection.is_empty() {
        return (
            true,
            format!("Port {port} is already free (no active process listening)."),
        );
    }
    let mut killed: Vec<PortProcInfo> = Vec::new();
    let mut errors: Vec<String> = Vec::new();
    for proc_info in &inspection {
        if is_protected_process(&proc_info.process_name, proc_info.pid) {
            errors.push(format!(
                "Cannot kill protected process: {} (PID: {}). This process is vital to the system.",
                proc_info.process_name, proc_info.pid
            ));
            continue;
        }
        if proc_info.is_task {
            if let Some(task_id) = &proc_info.task_id {
                remove_background_record(task_id);
            }
        }
        match kill_process_tree(proc_info.pid) {
            Ok(()) => killed.push(proc_info.clone()),
            Err(e) => errors.push(format!(
                "Failed to terminate PID {}: {}",
                proc_info.pid, e
            )),
        }
    }
    let mut is_released = false;
    let start = std::time::Instant::now();
    while start.elapsed() < std::time::Duration::from_millis(3000) {
        std::thread::sleep(std::time::Duration::from_millis(200));
        if inspect_port_impl(port).is_empty() {
            is_released = true;
            break;
        }
    }
    #[cfg(windows)]
    if !is_released && force {
        for proc_info in &killed {
            let _ = taskkill_sync(proc_info.pid, false, 3000);
        }
        std::thread::sleep(std::time::Duration::from_millis(300));
        is_released = inspect_port_impl(port).is_empty();
    }
    #[cfg(not(windows))]
    let _ = force;
    if is_released {
        let list_str = killed
            .iter()
            .map(|p| {
                let task_tag = if p.is_task {
                    format!(", Superagent Task: {}", p.task_id.clone().unwrap_or_default())
                } else {
                    String::new()
                };
                format!(
                    "- {} (PID: {}{}): \"{}\"",
                    p.process_name, p.pid, task_tag, p.command_line
                )
            })
            .collect::<Vec<_>>()
            .join("\n");
        return (
            true,
            format!("Port {port} was successfully freed.\nTerminated processes:\n{list_str}"),
        );
    }
    let error_detail = if errors.is_empty() {
        String::new()
    } else {
        format!("\nErrors:\n{}", errors.join("\n"))
    };
    (
        false,
        format!(
            "Attempted to free port {port}, but port remains occupied.{error_detail}"
        ),
    )
}

pub(crate) fn port_arg(args: &Value) -> Result<u16, String> {
    let raw_value = args
        .get("port")
        .cloned()
        .filter(|v| !v.is_null())
        .or_else(|| args.get("portNumber").cloned().filter(|v| !v.is_null()));
    let raw_display = match &raw_value {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Number(n)) => n.to_string(),
        Some(Value::Bool(b)) => b.to_string(),
        _ => "undefined".to_string(),
    };
    let valid = raw_value
        .as_ref()
        .and_then(|v| v.as_f64())
        .filter(|f| f.is_finite() && f.fract() == 0.0 && *f >= 1.0 && *f <= 65535.0)
        .map(|f| f as u16);
    match valid {
        Some(p) => Ok(p),
        None => Err(format!(
            "Error: Invalid port number \"{raw_display}\". Please provide an integer port between 1 and 65535."
        )),
    }
}

pub(crate) fn execute_inspect_port(args: &Value) -> (String, bool) {
    let port = match port_arg(args) {
        Ok(p) => p,
        Err(e) => return (e, true),
    };
    let processes = inspect_port_impl(port);
    if processes.is_empty() {
        return (
            format!("Port {port} is FREE (no active process is listening on this port)."),
            false,
        );
    }
    let mut lines: Vec<String> = vec![format!(
        "Port {port} is currently OCCUPIED (LISTENING):"
    )];
    for p in &processes {
        let task_tag = if p.is_task {
            format!(" [Superagent Task: {}]", p.task_id.clone().unwrap_or_default())
        } else {
            String::new()
        };
        let cwd_tag = match &p.cwd {
            Some(cwd) => format!("\n  Working Directory: {cwd}"),
            None => String::new(),
        };
        lines.push(format!(
            "- PID: {}{}\n  Process: {}\n  Command Line: {}\n  Local Address: {}{}",
            p.pid, task_tag, p.process_name, p.command_line, p.local_address, cwd_tag
        ));
    }
    lines.push(format!(
        "\nRecommendation: To cleanly free this port without affecting unrelated processes, use free_port({{ port: {port} }})."
    ));
    (lines.join("\n"), false)
}

fn js_parse_int_prefix(s: &str) -> Option<i64> {
    let t = s.trim_start();
    let mut chars = t.chars().peekable();
    let mut sign: i64 = 1;
    if let Some(&c) = chars.peek() {
        if c == '-' {
            sign = -1;
            chars.next();
        } else if c == '+' {
            chars.next();
        }
    }
    let mut value: i64 = 0;
    let mut any = false;
    for c in chars {
        if let Some(d) = c.to_digit(10) {
            value = value * 10 + d as i64;
            any = true;
        } else {
            break;
        }
    }
    if any {
        Some(sign * value)
    } else {
        None
    }
}

#[derive(Clone)]
struct ProcessSearchHit {
    pid: u32,
    name: String,
    command_line: String,
    is_task: bool,
    task_id: Option<String>,
    cwd: Option<String>,
}

pub(crate) fn execute_find_process(args: &Value) -> (String, bool) {
    let query_owned: String = match args.get("query").filter(|v| !v.is_null()) {
        Some(Value::String(s)) => s.clone(),
        Some(other) => other.to_string(),
        None => match args.get("q") {
            Some(Value::String(s)) => s.clone(),
            Some(Value::Null) | None => String::new(),
            Some(other) => other.to_string(),
        },
    };
    let query = query_owned.trim().to_string();
    if query.is_empty() {
        return (
            "Error: Missing required parameter 'query'. Provide a port, process name, or command substring."
                .to_string(),
            true,
        );
    }
    let limit_num = args.get("limit").and_then(|v| v.as_f64()).filter(|f| f.is_finite() && *f != 0.0);
    let limit: usize = match limit_num {
        Some(f) => (f.trunc() as i64).clamp(1, 50) as usize,
        None => 10,
    };
    let mut results: Vec<ProcessSearchHit> = Vec::new();
    let mut seen: Vec<u32> = Vec::new();
    if let Some(parsed_port) = js_parse_int_prefix(&query) {
        if (1..=65535).contains(&parsed_port) {
            for p in inspect_port_impl(parsed_port as u16) {
                if !seen.contains(&p.pid) {
                    seen.push(p.pid);
                    results.push(ProcessSearchHit {
                        pid: p.pid,
                        name: p.process_name,
                        command_line: p.command_line,
                        is_task: p.is_task,
                        task_id: p.task_id,
                        cwd: p.cwd,
                    });
                }
            }
        }
    }
    let lower_query = query.to_lowercase();
    {
        let task_hits = crate::host::background_task_matches(&lower_query);
        for (task_id, pid) in task_hits {
            if pid > 0 && !seen.contains(&pid) {
                seen.push(pid);
                let d = get_process_details(pid);
                results.push(ProcessSearchHit {
                    pid,
                    name: d.name,
                    command_line: d.command_line,
                    is_task: true,
                    task_id: Some(task_id),
                    cwd: d.cwd,
                });
            }
        }
    }
    if results.len() < limit {
        #[cfg(windows)]
        {
            let escaped = query.replace('\'', "''").replace('`', "``");
            let ps_cmd = format!(
                "Get-CimInstance Win32_Process | Where-Object {{ $_.Name -like '*{escaped}*' -or $_.CommandLine -like '*{escaped}*' }} | Select-Object -First {limit} ProcessId,Name,CommandLine | ConvertTo-Json"
            );
            if let Some((_, stdout)) = run_hidden(
                "powershell",
                &["-NoProfile".to_string(), "-Command".to_string(), ps_cmd],
                4000,
            ) {
                let trimmed = stdout.trim();
                if !trimmed.is_empty() {
                    if let Ok(raw) = serde_json::from_str::<Value>(trimmed) {
                        let items: Vec<Value> = match raw {
                            Value::Array(arr) => arr,
                            other => vec![other],
                        };
                        for item in &items {
                            if results.len() >= limit {
                                break;
                            }
                            if let Some(pid) = item.get("ProcessId").and_then(|v| v.as_u64()) {
                                let pid = pid as u32;
                                if pid > 0 && !seen.contains(&pid) {
                                    seen.push(pid);
                                    let name = item
                                        .get("Name")
                                        .and_then(|v| v.as_str())
                                        .unwrap_or("unknown")
                                        .to_string();
                                    let cmd = item
                                        .get("CommandLine")
                                        .and_then(|v| v.as_str())
                                        .unwrap_or("");
                                    results.push(ProcessSearchHit {
                                        pid,
                                        name: name.clone(),
                                        command_line: if cmd.is_empty() {
                                            name
                                        } else {
                                            cmd.to_string()
                                        },
                                        is_task: false,
                                        task_id: None,
                                        cwd: None,
                                    });
                                }
                            }
                        }
                    }
                }
            }
        }
        #[cfg(unix)]
        {
            if let Some((_, stdout)) = run_hidden("ps", &["aux".to_string()], 3000) {
                for line in stdout.lines() {
                    if results.len() >= limit {
                        break;
                    }
                    if !line.to_lowercase().contains(lower_query.as_str()) || line.contains("ps aux") {
                        continue;
                    }
                    let parts: Vec<&str> = line.trim().split_whitespace().collect();
                    if parts.len() > 10 {
                        if let Ok(pid) = parts[1].parse::<u32>() {
                            if pid > 0 && !seen.contains(&pid) {
                                seen.push(pid);
                                results.push(ProcessSearchHit {
                                    pid,
                                    name: parts[10].to_string(),
                                    command_line: parts[10..].join(" "),
                                    is_task: false,
                                    task_id: None,
                                    cwd: None,
                                });
                            }
                        }
                    }
                }
            }
        }
    }
    results.truncate(limit);
    if results.is_empty() {
        return (
            format!("No active processes found matching query: \"{query}\"."),
            false,
        );
    }
    let mut lines: Vec<String> =
        vec![format!("Found {} active process(es) matching \"{}\":", results.len(), query)];
    for p in &results {
        let task_tag = if p.is_task {
            format!(" [Superagent Task: {}]", p.task_id.clone().unwrap_or_default())
        } else {
            String::new()
        };
        let cwd_tag = match &p.cwd {
            Some(cwd) => format!(" (cwd: {cwd})"),
            None => String::new(),
        };
        lines.push(format!(
            "- PID {}: {}{}{}\n  Command: {}",
            p.pid, p.name, task_tag, cwd_tag, p.command_line
        ));
    }
    (lines.join("\n"), false)
}

