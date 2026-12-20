// Background process log inspection service (TS parity:
// src/core/tools/backgroundLogService.ts). Pure formatting/search/slice over a
// resolved log plus on-disk listing; the state-dependent resolver lives in the
// host module.
use std::path::Path;

pub(crate) struct ResolvedLog {
    pub task_id: Option<String>,
    pub pid: Option<u32>,
    pub command: String,
    pub log_path: Option<String>,
    pub lines: Vec<String>,
    pub total_lines: usize,
    pub file_size_bytes: usize,
    pub status_text: String,
}

pub(crate) struct LogMeta {
    pub id: String,
    pub command: String,
    pub pid: Option<u32>,
    pub status: String,
    pub log_path: String,
}

fn strip_ansi(s: &str) -> String {
    if !s.contains('\u{1b}') {
        return s.to_string();
    }
    let mut out = String::with_capacity(s.len());
    let chars: Vec<char> = s.chars().collect();
    let mut i = 0usize;
    while i < chars.len() {
        if chars[i] == '\u{1b}' && i + 1 < chars.len() && chars[i + 1] == '[' {
            let mut j = i + 2;
            while j < chars.len() && !(chars[j].is_ascii_alphabetic()) {
                j += 1;
            }
            i = (j + 1).min(chars.len());
            continue;
        }
        if chars[i] == '\u{1b}' && i + 1 < chars.len() && chars[i + 1] == ']' {
            let mut j = i + 2;
            while j < chars.len() && chars[j] != '\u{07}' && chars[j] != '\u{1b}' {
                j += 1;
            }
            if j < chars.len() && chars[j] == '\u{07}' {
                i = j + 1;
            } else if j + 1 < chars.len() && chars[j + 1] == '\\' {
                i = j + 2;
            } else {
                i = j;
            }
            continue;
        }
        out.push(chars[i]);
        i += 1;
    }
    out
}

fn format_bytes(bytes: u64) -> String {
    if bytes == 0 {
        return "0 B".to_string();
    }
    if bytes < 1024 {
        return format!("{bytes} B");
    }
    if bytes < 1024 * 1024 {
        return format!("{:.1} KB", bytes as f64 / 1024.0);
    }
    format!("{:.1} MB", bytes as f64 / (1024.0 * 1024.0))
}

fn format_time_ago(timestamp_ms: i64, now_ms: i64) -> String {
    let diff_sec = ((now_ms - timestamp_ms) / 1000).max(0);
    if diff_sec < 60 {
        return format!("{diff_sec}s ago");
    }
    let diff_min = diff_sec / 60;
    if diff_min < 60 {
        return format!("{diff_min}m ago");
    }
    let diff_hour = diff_min / 60;
    if diff_hour < 24 {
        return format!("{diff_hour}h ago");
    }
    format!("{}d ago", diff_hour / 24)
}

fn resolved_id_str(resolved: &ResolvedLog) -> String {
    if let Some(id) = &resolved.task_id {
        format!("process \"{id}\"")
    } else if let Some(lp) = &resolved.log_path {
        let base = lp.rsplit('/').next().unwrap_or(lp.as_str());
        format!("file \"{base}\"")
    } else {
        "log".to_string()
    }
}

fn resolved_pid_str(resolved: &ResolvedLog) -> String {
    match resolved.pid {
        Some(pid) if pid > 0 => format!("PID: {pid} | "),
        _ => String::new(),
    }
}

fn resolved_cmd_str(resolved: &ResolvedLog) -> String {
    if !resolved.command.is_empty() {
        format!(" | Command: {}", resolved.command)
    } else {
        String::new()
    }
}

pub(crate) fn perform_log_grep(
    resolved: &ResolvedLog,
    query: &str,
    is_regex: bool,
    case_sensitive: bool,
    context_lines: Option<f64>,
    limit: Option<f64>,
    offset: Option<f64>,
) -> String {
    let lines = &resolved.lines;
    let total_lines = resolved.total_lines;
    let log_path_disp = resolved.log_path.clone().unwrap_or_else(|| "in-memory".to_string());
    if query.is_empty() {
        return "Error: query or pattern parameter is required for grep/search action."
            .to_string();
    }
    let regex_obj: Option<regex::Regex> = if is_regex {
        match regex::RegexBuilder::new(query)
            .case_insensitive(!case_sensitive)
            .build()
        {
            Ok(r) => Some(r),
            Err(e) => {
                return format!(
                    "Error invalid regular expression query \"{query}\": {}",
                    js_regex_error_message(query, case_sensitive, &e)
                )
            }
        }
    } else {
        None
    };
    let query_lower = query.to_lowercase();
    let is_match = |line: &str| -> bool {
        let clean = strip_ansi(line);
        if let Some(r) = &regex_obj {
            r.is_match(&clean)
        } else if case_sensitive {
            clean.contains(query)
        } else {
            clean.to_lowercase().contains(&query_lower)
        }
    };
    let context = context_lines.unwrap_or(2.0).max(0.0) as usize;
    let max_matches = (limit.unwrap_or(50.0) as i64).max(1) as usize;
    let start_from = (((offset.unwrap_or(1.0)) as i64) - 1).max(0) as usize;
    let mut matched: Vec<usize> = Vec::new();
    let mut i = start_from;
    while i < lines.len() {
        if is_match(&lines[i]) {
            matched.push(i);
            if matched.len() >= max_matches {
                break;
            }
        }
        i += 1;
    }
    let pid_str = resolved_pid_str(resolved);
    let cmd_str = resolved_cmd_str(resolved);
    let id_str = resolved_id_str(resolved);
    if matched.is_empty() {
        return format!(
            "Search query: \"{query}\" in {id_str} ({pid_str}Status: {}{cmd_str})\nLog File: {log_path_disp}\nTotal lines searched: {total_lines}\n\nNo matching lines found.",
            resolved.status_text
        );
    }
    let mut blocks: Vec<(usize, usize)> = Vec::new();
    for &idx in &matched {
        let block_start = idx.saturating_sub(context);
        let block_end = (idx + context).min(lines.len() - 1);
        if let Some(last) = blocks.last_mut() {
            if block_start <= last.1 + 1 {
                if block_end > last.1 {
                    last.1 = block_end;
                }
                continue;
            }
        }
        blocks.push((block_start, block_end));
    }
    let match_set: std::collections::HashSet<usize> = matched.iter().copied().collect();
    let max_line_num = blocks.last().map(|b| b.1 + 1).unwrap_or(0);
    let pad_width = max_line_num.to_string().len().max(3);
    let mut sections: Vec<String> = Vec::new();
    for (start, end) in &blocks {
        let mut block_lines: Vec<String> = Vec::new();
        let mut li = *start;
        while li <= *end {
            let marker = if match_set.contains(&li) { ">" } else { " " };
            block_lines.push(format!(
                "{} {:>pad_width$} | {}",
                marker,
                li + 1,
                strip_ansi(&lines[li]),
                pad_width = pad_width
            ));
            li += 1;
        }
        sections.push(block_lines.join("\n"));
    }
    let capped_note = if matched.len() >= max_matches {
        format!(" (capped at {max_matches} matches)")
    } else {
        String::new()
    };
    format!(
        "Search query: \"{query}\" in {id_str} ({} matches found{}, total lines: {total_lines})\n{}Status: {}{}\nLog File: {log_path_disp}\n\n[Matches]:\n{}",
        matched.len(),
        capped_note,
        pid_str,
        resolved.status_text,
        cmd_str,
        sections.join("\n  ---\n")
    )
}

fn js_regex_error_message(query: &str, case_sensitive: bool, error: &regex::Error) -> String {
    let flags = if case_sensitive { "g" } else { "gi" };
    let lower = error.to_string().to_lowercase();
    let detail = if lower.contains("unclosed character class") {
        "Unterminated character class".to_string()
    } else if lower.contains("unclosed group") {
        "Unterminated group".to_string()
    } else if lower.contains("repetition operator missing expression") {
        "Nothing to repeat".to_string()
    } else if lower.contains("look-around")
        || lower.contains("look-ahead")
        || lower.contains("look-behind")
    {
        "Invalid group".to_string()
    } else if lower.contains("backreferences are not supported")
        || lower.contains("invalid escape sequence")
    {
        "Invalid escape".to_string()
    } else if lower.contains("invalid character class range") {
        "Range out of order in character class".to_string()
    } else if lower.contains("unclosed counted repetition")
        || lower.contains("repetition quantifier")
    {
        "Invalid quantifier".to_string()
    } else {
        "Invalid regular expression".to_string()
    };
    format!("Invalid regular expression: /{query}/{flags}: {detail}")
}

pub(crate) fn perform_log_slice(
    resolved: &ResolvedLog,
    offset: Option<f64>,
    limit: Option<f64>,
) -> String {
    let lines = &resolved.lines;
    let total_lines = resolved.total_lines;
    let log_path_disp = resolved.log_path.clone().unwrap_or_else(|| "in-memory".to_string());
    let pid_str = resolved_pid_str(resolved);
    let cmd_str = resolved_cmd_str(resolved);
    let id_str = resolved_id_str(resolved);
    if total_lines == 0 {
        return format!(
            "{id_str} ({pid_str}Status: {}{cmd_str})\nLog File: {log_path_disp}\nTotal lines: 0 (empty log).",
            resolved.status_text
        );
    }
    let offset_i: i64 = offset.map(|f| f.trunc() as i64).unwrap_or(1);
    let start_line: usize = if offset.is_some() && offset_i < 0 {
        ((total_lines as i64) + offset_i + 1).max(1) as usize
    } else {
        offset_i.max(1) as usize
    };
    let limit_num = (limit.unwrap_or(100.0) as i64).clamp(1, 1000) as usize;
    let end_line = total_lines.min(start_line + limit_num - 1);
    if start_line > total_lines {
        return format!(
            "Notice: Requested offset ({start_line}) is beyond total lines ({total_lines}).\nLog File: {log_path_disp}\nUse action: 'tail' to view recent lines."
        );
    }
    let pad_width = end_line.to_string().len().max(3);
    let mut formatted: Vec<String> = Vec::new();
    let mut li = start_line - 1;
    while li < end_line {
        formatted.push(format!(
            "  {:>pad_width$} | {}",
            li + 1,
            strip_ansi(&lines[li]),
            pad_width = pad_width
        ));
        li += 1;
    }
    let size_str = if resolved.file_size_bytes > 0 {
        format!(" ({})", format_bytes(resolved.file_size_bytes as u64))
    } else {
        String::new()
    };
    let remaining = total_lines - end_line;
    let nav_hint = if remaining > 0 {
        format!(
            "\n\n[Showing {} lines. Remaining: {} lines. Next chunk: offset={}, limit={}]",
            end_line - start_line + 1,
            remaining,
            end_line + 1,
            limit_num
        )
    } else {
        format!("\n\n[End of log ({total_lines} lines total)]")
    };
    format!(
        "Lines {start_line}-{end_line} of {total_lines}{size_str} from {id_str}\n{pid_str}Status: {}{cmd_str}\nLog File: {log_path_disp}\n\n{}{}",
        resolved.status_text,
        formatted.join("\n"),
        nav_hint
    )
}

pub(crate) fn perform_list_logs(
    limit: Option<f64>,
    log_dir: &Path,
    metas: &[LogMeta],
    now_ms: i64,
) -> String {
    if !log_dir.exists() {
        return "No background task logs directory found.".to_string();
    }
    let log_dir_disp = log_dir.to_string_lossy().replace('\\', "/");
    let Ok(rd) = std::fs::read_dir(log_dir) else {
        return "No background task logs directory found.".to_string();
    };
    let mut entries: Vec<std::path::PathBuf> = rd
        .filter_map(|e| e.ok())
        .map(|e| e.path())
        .filter(|p| p.extension().map(|x| x == "log").unwrap_or(false))
        .collect();
    for meta in metas {
        let log_path = meta.log_path.trim();
        if log_path.is_empty() {
            continue;
        }
        let path = std::path::Path::new(log_path);
        if !path.is_file() {
            continue;
        }
        let normalized = log_path.replace('\\', "/").to_lowercase();
        if !entries.iter().any(|entry| {
            entry.to_string_lossy().replace('\\', "/").to_lowercase() == normalized
        }) {
            entries.push(path.to_path_buf());
        }
    }
    if entries.is_empty() {
        return format!("No background process log files found in {log_dir_disp}.");
    }
    struct LogInfo {
        status: String,
        task_id: String,
        command: String,
        pid: Option<u32>,
        full_path: String,
        line_count: usize,
        size: u64,
        mtime_ms: i64,
    }
    let mut infos: Vec<LogInfo> = Vec::new();
    for path in entries.drain(..) {
        let Ok(meta) = std::fs::metadata(&path) else {
            continue;
        };
        let file_name = path
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_default();
        let task_id = file_name.strip_suffix(".log").unwrap_or(&file_name).to_string();
        let full_path = path.to_string_lossy().replace('\\', "/");
        let snap = metas.iter().find(|s| s.id == task_id || s.log_path == full_path);
        let (command, pid, status) = match snap {
            Some(s) => (s.command.clone(), s.pid, s.status.clone()),
            None => ("Unknown command".to_string(), None, "Completed".to_string()),
        };
        let mut line_count = 0usize;
        if let Ok(content) = std::fs::read(&path) {
            let text = String::from_utf8_lossy(&content);
            let split: Vec<&str> = text.lines().collect();
            line_count = split.len();
        }
        let mtime_ms = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0);
        infos.push(LogInfo {
            status,
            task_id,
            command,
            pid,
            full_path,
            line_count,
            size: meta.len(),
            mtime_ms,
        });
    }
    infos.sort_by(|a, b| b.mtime_ms.cmp(&a.mtime_ms));
    let total = infos.len();
    let max_items = (limit.unwrap_or(20.0) as i64).max(1) as usize;
    let format_int = |n: usize| -> String {
        let s = n.to_string();
        let mut out = String::new();
        for (i, c) in s.chars().enumerate() {
            if i > 0 && (s.len() - i) % 3 == 0 {
                out.push(',');
            }
            out.push(c);
        }
        out
    };
    let items: Vec<String> = infos
        .iter()
        .take(max_items)
        .map(|info| {
            let pid_str = match info.pid {
                Some(p) if p > 0 => format!(" | PID: {p}"),
                _ => String::new(),
            };
            format!(
                "- [{}] ID: {}{} | Command: \"{}\"\n  Log File: {} ({} lines, {}, updated {})",
                info.status,
                info.task_id,
                pid_str,
                info.command,
                info.full_path,
                format_int(info.line_count),
                format_bytes(info.size),
                format_time_ago(info.mtime_ms, now_ms)
            )
        })
        .collect();
    let more_notice = if total > max_items {
        format!("\n... and {} older log files.", total - max_items)
    } else {
        String::new()
    };
    format!(
        "Background Task Log Files ({total} total in {log_dir_disp}):\n{}{more_notice}\n\nTip: Use manage_background_process(action: 'grep', processId: '<id>', query: '<term>') to search, or (action: 'tail', processId: '<id>') to view recent output.",
        items.join("\n")
    )
}

#[cfg(test)]
mod regex_error_tests {
    use super::js_regex_error_message;

    #[test]
    fn common_regex_errors_use_js_style_messages() {
        let bad_class = regex::RegexBuilder::new("[").build().unwrap_err();
        assert_eq!(
            js_regex_error_message("[", false, &bad_class),
            "Invalid regular expression: /[/gi: Unterminated character class"
        );
        let bad_group = regex::RegexBuilder::new("(abc").build().unwrap_err();
        assert_eq!(
            js_regex_error_message("(abc", true, &bad_group),
            "Invalid regular expression: /(abc/g: Unterminated group"
        );
        let lookahead = regex::RegexBuilder::new("(?=a)").build().unwrap_err();
        let msg = js_regex_error_message("(?=a)", true, &lookahead);
        assert_eq!(msg, "Invalid regular expression: /(?=a)/g: Invalid group");
        assert!(!msg.contains("regex parse error"), "{msg}");
        let backref = regex::RegexBuilder::new(r"(a)\1").build().unwrap_err();
        let msg = js_regex_error_message(r"(a)\1", true, &backref);
        assert_eq!(
            msg,
            r"Invalid regular expression: /(a)\1/g: Invalid escape"
        );
        assert!(!msg.contains("regex parse error"), "{msg}");
    }
}
