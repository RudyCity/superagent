// HTTP GET (redirect-following, chunked/gzip) and the schedule
// tool family (one-shot and cron-style jobs persisted to disk).
use std::io::{BufRead as _, BufReader, Read, Write as _};

use serde_json::Value;

use crate::provider::{connect_provider_io, parse_provider_url, ChunkedReaderG};

fn resolve_redirect(base: &str, location: &str) -> String {
    if location.starts_with("http://") || location.starts_with("https://") {
        return location.to_string();
    }
    let (https, host, port, prefix) = match parse_provider_url(base) {
        Ok(v) => v,
        Err(_) => return location.to_string(),
    };
    let scheme = if https { "https" } else { "http" };
    let authority = if (https && port == 443) || (!https && port == 80) {
        host.clone()
    } else {
        format!("{host}:{port}")
    };
    if let Some(rest) = location.strip_prefix('/') {
        return format!("{scheme}://{authority}/{rest}");
    }
    let dir = match prefix.rfind('/') {
        Some(idx) => &prefix[..=idx],
        None => "/",
    };
    format!("{scheme}://{authority}{dir}{location}")
}

/// Plain HTTP(S) GET with redirect following (max 5). Returns
/// (status, body_text, content_type).
const HTTP_DEFAULT_UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

pub(crate) fn http_get_text(url: &str) -> Result<(u32, String, String), String> {
    http_get_full(url, &[], HTTP_DEFAULT_UA).map(|(s, b, c, _)| (s, b, c))
}

pub(crate) fn http_get_full(
    url: &str,
    extra_headers: &[(&str, &str)],
    user_agent: &str,
) -> Result<(u32, String, String, Vec<(String, String)>), String> {
    http_get_full_with_timeout(url, extra_headers, user_agent, None)
}

struct DeadlineCancel(std::sync::Arc<std::sync::atomic::AtomicBool>);

impl Drop for DeadlineCancel {
    fn drop(&mut self) {
        self.0
            .store(true, std::sync::atomic::Ordering::SeqCst);
    }
}

fn spawn_deadline_shutdown(
    io: &crate::provider_pool::ProviderIo,
    deadline: Option<std::time::Instant>,
) -> Option<DeadlineCancel> {
    let deadline = deadline?;
    let sock = io.try_clone_stream().ok()?;
    let done = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let done_for_thread = done.clone();
    std::thread::spawn(move || {
        while !done_for_thread.load(std::sync::atomic::Ordering::SeqCst) {
            let now = std::time::Instant::now();
            if now >= deadline {
                let _ = sock.shutdown(std::net::Shutdown::Both);
                break;
            }
            let remaining = deadline.saturating_duration_since(now);
            std::thread::sleep(remaining.min(std::time::Duration::from_millis(25)));
        }
    });
    Some(DeadlineCancel(done))
}

pub(crate) fn http_get_full_with_timeout(
    url: &str,
    extra_headers: &[(&str, &str)],
    user_agent: &str,
    timeout: Option<std::time::Duration>,
) -> Result<(u32, String, String, Vec<(String, String)>), String> {
    let deadline = timeout.map(|t| std::time::Instant::now() + t);
    let mut current = url.to_string();
    for _ in 0..=5 {
        let (https, host, port, prefix) = parse_provider_url(&current)?;
        let path = if prefix.is_empty() {
            "/".to_string()
        } else {
            prefix.clone()
        };
        let host_header = if (https && port == 443) || (!https && port == 80) {
            host.clone()
        } else {
            format!("{host}:{port}")
        };
        let mut io = connect_provider_io(https, &host, port)?;
        let _deadline_guard = spawn_deadline_shutdown(&io, deadline);
        if let Some(deadline) = deadline {
            let remaining = deadline
                .checked_duration_since(std::time::Instant::now())
                .ok_or_else(|| "HTTP request timed out".to_string())?;
            io.set_read_timeout(Some(remaining));
            io.set_write_timeout(Some(remaining));
        }
        let extra_lines: String = extra_headers
            .iter()
            .map(|(k, v)| format!("{k}: {v}\r\n"))
            .collect();
        let head = format!(
            "GET {path} HTTP/1.1\r\nHost: {host_header}\r\nUser-Agent: {user_agent}\r\n{extra_lines}Accept: */*\r\nConnection: close\r\n\r\n"
        );
        io.write_all(head.as_bytes()).map_err(|e| e.to_string())?;
        io.flush().map_err(|e| e.to_string())?;
        let mut reader = BufReader::with_capacity(8192, io);
        let mut status_line = String::new();
        if reader.read_line(&mut status_line).map_err(|e| e.to_string())? == 0 {
            return Err("Empty response".to_string());
        }
        let status: u32 = status_line
            .split_whitespace()
            .nth(1)
            .and_then(|s| s.parse().ok())
            .unwrap_or(0);
        let mut chunked = false;
        let mut content_length: Option<u64> = None;
        let mut content_type = String::new();
        let mut location = String::new();
        let mut resp_headers: Vec<(String, String)> = Vec::new();
        loop {
            let mut line = String::new();
            let n = reader.read_line(&mut line).map_err(|e| e.to_string())?;
            if n == 0 || line == "\r\n" || line == "\n" {
                break;
            }
            if let Some((name, value)) = line.trim_end_matches(['\r', '\n']).split_once(':') {
                let name_l = name.trim().to_ascii_lowercase();
                let value = value.trim().to_string();
                resp_headers.push((name_l.clone(), value.clone()));
                match name_l.as_str() {
                    "transfer-encoding" => {
                        if value.to_ascii_lowercase().contains("chunked") {
                            chunked = true;
                        }
                    }
                    "content-length" => content_length = value.parse().ok(),
                    "content-type" => content_type = value,
                    "location" => location = value,
                    _ => {}
                }
            }
        }
        if matches!(status, 301 | 302 | 303 | 307 | 308) && !location.is_empty() {
            current = resolve_redirect(&current, &location);
            continue;
        }
        let mut body_reader: Box<dyn Read + Send> = if chunked {
            Box::new(ChunkedReaderG::new(reader))
        } else {
            Box::new(reader)
        };
        let cap = content_length.map(|n| n.min(1_000_000)).unwrap_or(1_000_000);
        let mut bytes: Vec<u8> = Vec::new();
        let read_result = body_reader.by_ref().take(cap).read_to_end(&mut bytes);
        if let Some(deadline) = deadline {
            if std::time::Instant::now() >= deadline {
                return Err("HTTP request timed out".to_string());
            }
            if let Err(e) = read_result {
                return Err(format!("HTTP read failed: {e}"));
            }
        }
        return Ok((
            status,
            String::from_utf8_lossy(&bytes).into_owned(),
            content_type,
            resp_headers,
        ));
    }
    Err("Too many redirects".to_string())
}

#[cfg(test)]
mod http_timeout_tests {
    use super::http_get_full_with_timeout;

    #[test]
    fn journal_http_timeout_errors_on_stalled_server() {
        use std::io::Read;
        use std::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            if let Ok((mut stream, _)) = listener.accept() {
                let mut one = [0u8; 1];
                let _ = stream.read(&mut one);
                std::thread::sleep(std::time::Duration::from_millis(400));
            }
        });
        let started = std::time::Instant::now();
        let result = http_get_full_with_timeout(
            &format!("http://{addr}/"),
            &[],
            "test-agent",
            Some(std::time::Duration::from_millis(150)),
        );
        let elapsed = started.elapsed();
        assert!(result.is_err(), "stalled server must produce a timeout error");
        assert!(
            elapsed < std::time::Duration::from_secs(2),
            "timeout must bound the request, elapsed={elapsed:?}"
        );
        let _ = server.join();
    }

    #[test]
    fn timeout_bounds_trickling_body_even_when_bytes_keep_arriving() {
        use std::io::{Read, Write};
        use std::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            if let Ok((mut stream, _)) = listener.accept() {
                let mut buf = [0u8; 512];
                let _ = stream.read(&mut buf);
                let _ = stream.write_all(
                    b"HTTP/1.1 200 OK\r\nContent-Length: 100\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\n",
                );
                for _ in 0..100 {
                    if stream.write_all(b"x").is_err() || stream.flush().is_err() {
                        break;
                    }
                    std::thread::sleep(std::time::Duration::from_millis(60));
                }
            }
        });
        let started = std::time::Instant::now();
        let result = http_get_full_with_timeout(
            &format!("http://{addr}/"),
            &[],
            "test-agent",
            Some(std::time::Duration::from_millis(300)),
        );
        let elapsed = started.elapsed();
        assert!(
            result.is_err(),
            "a body still streaming at the deadline must be aborted"
        );
        assert!(
            elapsed < std::time::Duration::from_millis(900),
            "total deadline must bound trickling responses, elapsed={elapsed:?}"
        );
        let _ = server.join();
    }
}

fn schedule_job_id() -> String {
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos() as u64)
        .unwrap_or(0);
    let mut x = nanos
        ^ COUNTER
            .fetch_add(0x9E3779B97F4A7C15, Ordering::Relaxed)
            .wrapping_mul(0x2545F4914F6CDD1D)
        ^ (std::process::id() as u64).rotate_left(17);
    let alphabet = b"0123456789abcdefghijklmnopqrstuvwxyz";
    let mut out = String::with_capacity(7);
    for _ in 0..7 {
        x ^= x >> 12;
        x ^= x << 25;
        x ^= x >> 27;
        let v = x.wrapping_mul(0x2545F4914F6CDD1D);
        out.push(alphabet[(v >> 32) as usize % 36] as char);
    }
    out
}

pub(crate) fn schedule_num_fmt(f: f64) -> String {
    if f.fract() == 0.0 && f.is_finite() && f.abs() < 9.0e15 {
        format!("{}", f as i64)
    } else {
        format!("{f}")
    }
}

pub(crate) fn execute_schedule(req: &crate::host::TurnRequest, args: &Value) -> (String, bool) {
    let prompt = match args.get("prompt") {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Null) | None => "undefined".to_string(),
        Some(other) => other.to_string(),
    };
    let duration_seconds: f64 = args
        .get("durationSeconds")
        .and_then(|v| v.as_f64())
        .filter(|f| f.is_finite())
        .unwrap_or(0.0);
    let cron_expression = args
        .get("cronExpression")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let wait = args.get("wait") == Some(&Value::Bool(true));
    let job_id = schedule_job_id();
    if duration_seconds == 0.0 && cron_expression.is_empty() {
        return (
            "Error: Either durationSeconds or cronExpression must be provided.".to_string(),
            true,
        );
    }
    if duration_seconds != 0.0 {
        let dur_fmt = schedule_num_fmt(duration_seconds);
        if wait {
            const MAX_WAIT_SECONDS: f64 = 300.0;
            if duration_seconds > MAX_WAIT_SECONDS {
                return (
                    format!(
                        "Error: Maximum blocking wait duration is {} seconds (requested: {}s). Use background scheduling (wait: false) for longer delays.",
                        schedule_num_fmt(MAX_WAIT_SECONDS),
                        dur_fmt
                    ),
                    true,
                );
            }
            if duration_seconds > 0.0 {
                let deadline = std::time::Instant::now()
                    + std::time::Duration::from_secs_f64(duration_seconds);
                let mut last_second: Option<i64> = None;
                loop {
                    if crate::host::session_abort_requested(&req.session_id) {
                        println!();
                        return ("Schedule wait aborted.".to_string(), true);
                    }
                    let remaining = deadline
                        .saturating_duration_since(std::time::Instant::now())
                        .as_secs_f64();
                    if remaining <= 0.0 {
                        break;
                    }
                    let display = remaining.ceil() as i64;
                    if last_second != Some(display) {
                        print!("\r⏳ Active waiting: {display}s remaining... ");
                        use std::io::Write as _;
                        let _ = std::io::stdout().flush();
                        last_second = Some(display);
                    }
                    std::thread::sleep(std::time::Duration::from_millis(
                        (remaining * 1000.0).min(100.0) as u64,
                    ));
                }
                println!("\r⏳ Active waiting: done!          ");
            }
            eprintln!("\n[Schedule Triggered (ID: {job_id})]: {prompt}");
            return (
                format!(
                    "One-shot timer ID: {job_id} triggered after waiting {dur_fmt} seconds. Prompt: {prompt}"
                ),
                false,
            );
        }
        let prompt_bg = prompt.clone();
        let job_bg = job_id.clone();
        let secs = duration_seconds.max(0.0);
        std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_secs_f64(secs));
            eprintln!("\n[Schedule Triggered (ID: {job_bg})]: {prompt_bg}");
        });
        return (
            format!("One-shot timer scheduled with ID: {job_id} (triggers in {dur_fmt} seconds)"),
            false,
        );
    }
    let parsed: Option<(u64, char)> = (|| {
        let bytes = cron_expression.as_bytes();
        if bytes.len() < 2 {
            return None;
        }
        let unit = bytes[bytes.len() - 1] as char;
        if !matches!(unit, 's' | 'm' | 'h') {
            return None;
        }
        let digits = &cron_expression[..cron_expression.len() - 1];
        if digits.is_empty() || !digits.chars().all(|c| c.is_ascii_digit()) {
            return None;
        }
        digits.parse::<u64>().ok().map(|v| (v, unit))
    })();
    let Some((value, unit)) = parsed else {
        return (
            "Error: cronExpression must be a simple interval like '10s', '5m', or '2h'."
                .to_string(),
            true,
        );
    };
    let mut secs = value as f64;
    if unit == 'm' {
        secs *= 60.0;
    } else if unit == 'h' {
        secs *= 3600.0;
    }
    let prompt_recur = prompt.clone();
    let job_recur = job_id.clone();
    std::thread::spawn(move || loop {
        std::thread::sleep(std::time::Duration::from_secs_f64(secs));
        eprintln!("\n[Recurring Schedule Triggered (ID: {job_recur})]: {prompt_recur}");
    });
    (
        format!(
            "Recurring schedule configured with ID: {job_id} (triggers every {cron_expression})"
        ),
        false,
    )
}

#[cfg(test)]
mod schedule_wait_tests {
    use super::execute_schedule;
    use crate::host::TurnRequest;
    use serde_json::json;

    #[test]
    fn wait_mode_honors_cooperative_abort() {
        let session_id = format!("sess_schedule_abort_{}", std::process::id());
        let req = TurnRequest {
            session_id: session_id.clone(),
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
        let abort_session = session_id.clone();
        let aborter = std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(150));
            crate::host::request_session_abort(&abort_session);
        });
        let started = std::time::Instant::now();
        let (out, is_error) = execute_schedule(
            &req,
            &json!({"prompt": "should not fire", "durationSeconds": 10, "wait": true}),
        );
        let _ = aborter.join();
        crate::host::clear_session_abort(&session_id);
        assert!(is_error, "{out}");
        assert!(out.contains("aborted"), "{out}");
        assert!(
            started.elapsed() < std::time::Duration::from_secs(3),
            "wait loop did not stop promptly after abort"
        );
    }
}
