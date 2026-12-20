//! Native SSH workspace proxy (slice 176): parseSshTarget port +
//! OpenSSH-subprocess transport (system ssh client) mirroring the
//! TS sshProxy operation surface used by native tool routing:
//! exec / read / write / list / stat / realpath with remoteCwd
//! boundary enforcement. Host-key handling relies on OpenSSH
//! StrictHostKeyChecking=accept-new (TOFU, like TS known_hosts
//! save-on-first-connect); host aliases / ProxyJump / default keys
//! come from the system ssh client config natively. Password auth
//! is supported best-effort via SUPERAGENT_SSH_PASSWORD +
//! SSH_ASKPASS helper (documented tranche limit U282); the read
//! cache (TS 30s TTL) is not reproduced.

use std::io::Write;
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

#[derive(Clone, Debug)]
pub struct SshConfig {
    pub host: String,
    pub port: u16,
    pub username: String,
    pub private_key_path: Option<String>,
    pub remote_cwd: String,
    pub ready_timeout_ms: Option<i64>,
    pub compression: bool,
    pub agent_forward: bool,
    pub proxy_jump: Option<String>,
    pub bandwidth_limit: Option<i64>,
    pub additional_allowed_paths: Vec<String>,
}

impl SshConfig {
    fn signature(&self) -> (String, u16, String, String) {
        (
            self.host.clone(),
            self.port,
            self.username.clone(),
            self.remote_cwd.clone(),
        )
    }
}

fn parse_int_prefix(s: &str) -> Option<i64> {
    let mut end = 0usize;
    let bytes = s.as_bytes();
    if end < bytes.len() && (bytes[end] == b'-' || bytes[end] == b'+') {
        end += 1;
    }
    let digits_start = end;
    while end < bytes.len() && bytes[end].is_ascii_digit() {
        end += 1;
    }
    if end == digits_start {
        return None;
    }
    s[..end].parse::<i64>().ok()
}

fn url_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'+' => {
                out.push(b' ');
                i += 1;
            }
            b'%' if i + 2 < bytes.len() => {
                let hex = std::str::from_utf8(&bytes[i + 1..i + 3]).unwrap_or("");
                match u8::from_str_radix(hex, 16) {
                    Ok(v) => {
                        out.push(v);
                        i += 3;
                    }
                    Err(_) => {
                        out.push(bytes[i]);
                        i += 1;
                    }
                }
            }
            b => {
                out.push(b);
                i += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn url_encode(s: &str) -> String {
    let mut out = String::new();
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' | b'/' => {
                out.push(b as char)
            }
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

fn valid_host(host: &str) -> bool {
    // Port of TS hostname/ipv4/ipv6 regex trio.
    let is_ipv4 = {
        let parts: Vec<&str> = host.split('.').collect();
        parts.len() == 4
            && parts
                .iter()
                .all(|p| !p.is_empty() && p.len() <= 3 && p.bytes().all(|b| b.is_ascii_digit()))
    };
    if is_ipv4 {
        return true;
    }
    let bare = host.strip_prefix('[').and_then(|h| h.strip_suffix(']')).unwrap_or(host);
    if !bare.is_empty()
        && bare
            .chars()
            .all(|c| c.is_ascii_hexdigit() || c == ':')
        && bare.contains(':')
    {
        return true;
    }
    // hostname: ^[a-zA-Z0-9]([a-zA-Z0-9\-\.]*[a-zA-Z0-9])?$
    let chars: Vec<char> = host.chars().collect();
    if chars.is_empty() || !chars[0].is_ascii_alphanumeric() {
        return false;
    }
    if chars.len() == 1 {
        return true;
    }
    chars[chars.len() - 1].is_ascii_alphanumeric()
        && chars
            .iter()
            .all(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '.')
}

/// TS workspaceMode.parseSshTarget port.
pub fn parse_ssh_target(target: &str) -> Option<SshConfig> {
    // Guard: a Windows absolute path (C:/...) must never parse as an
    // SSH target ("C" would become the host). ssh:// URLs are safe
    // because their second byte is never ':'.
    let trimmed = target.trim();
    let tb = trimmed.as_bytes();
    if tb.len() >= 2
        && tb[1] == b':'
        && tb[0].is_ascii_alphabetic()
        && (tb.len() == 2 || tb[2] == b'/' || tb[2] == b'\\')
    {
        return None;
    }
    let mut clean = trimmed.to_string();
    if let Some(rest) = clean.strip_prefix("ssh://") {
        clean = rest.to_string();
    }
    let (user_host_port, mut remote_path) = if let Some(idx) = clean.find(":/") {
        (clean[..idx].to_string(), clean[idx + 1..].to_string())
    } else if let Some(idx) = clean.find('/') {
        (clean[..idx].to_string(), clean[idx..].to_string())
    } else {
        return None;
    };
    let mut username = "root".to_string();
    let mut host_port = user_host_port.clone();
    if let Some(at) = user_host_port.find('@') {
        username = user_host_port[..at].to_string();
        host_port = user_host_port[at + 1..].to_string();
    }
    let mut host = host_port.clone();
    let mut port: i64 = 22;
    if let Some(colon) = host_port.rfind(':') {
        host = host_port[..colon].to_string();
        port = parse_int_prefix(&host_port[colon + 1..]).unwrap_or(22);
    }
    let mut private_key_path: Option<String> = None;
    let mut ready_timeout: Option<i64> = None;
    let mut compression = false;
    let mut agent_forward = false;
    let mut proxy_jump: Option<String> = None;
    let mut bandwidth_limit: Option<i64> = None;
    let mut additional_allowed_paths: Vec<String> = Vec::new();
    if let Some(q_idx) = remote_path.find('?') {
        let query = remote_path[q_idx + 1..].to_string();
        remote_path = remote_path[..q_idx].to_string();
        let query_part = query.split('?').next().unwrap_or("").to_string();
        let mut params: Vec<(String, String)> = Vec::new();
        for pair in query_part.split('&') {
            if pair.is_empty() {
                continue;
            }
            let (k, v) = match pair.split_once('=') {
                Some((k, v)) => (url_decode(k), url_decode(v)),
                None => (url_decode(pair), String::new()),
            };
            params.push((k, v));
        }
        let get_param = |key: &str| {
            params
                .iter()
                .find(|(k, _)| k == key)
                .map(|(_, v)| v.clone())
        };
        if let Some(key) = get_param("key") {
            if !key.is_empty() {
                private_key_path = Some(key);
            }
        }
        if let Some(raw) = get_param("timeout") {
            if let Some(n) = parse_int_prefix(&raw) {
                if n > 0 {
                    ready_timeout = Some(n);
                }
            }
        }
        compression = get_param("compress").as_deref() == Some("yes");
        agent_forward = get_param("agentForward").as_deref() == Some("yes");
        if let Some(pj) = get_param("proxyJump") {
            if !pj.is_empty() {
                proxy_jump = Some(pj);
            }
        }
        if let Some(raw) = get_param("bwlimit") {
            if let Some(n) = parse_int_prefix(&raw) {
                if n >= 0 {
                    bandwidth_limit = Some(n);
                }
            }
        }
        if let Some(raw_allow) = get_param("allow") {
            additional_allowed_paths = raw_allow
                .split(',')
                .map(|p| p.trim().trim_end_matches('/').to_string())
                .filter(|p| p.starts_with('/'))
                .collect();
        }
    }
    if host.is_empty() || remote_path.is_empty() {
        return None;
    }
    if !valid_host(&host) {
        return None;
    }
    if !(1..=65535).contains(&port) {
        return None;
    }
    let normalized_remote = if remote_path.starts_with('/') {
        remote_path.clone()
    } else {
        format!("/{remote_path}")
    };
    if normalized_remote == "/" || normalized_remote.contains('\0') || normalized_remote.contains("//") {
        return None;
    }
    Some(SshConfig {
        host,
        port: port as u16,
        username: if username.is_empty() {
            "root".to_string()
        } else {
            username
        },
        private_key_path,
        remote_cwd: normalized_remote,
        ready_timeout_ms: ready_timeout,
        compression,
        agent_forward,
        proxy_jump,
        bandwidth_limit,
        additional_allowed_paths,
    })
}

pub fn canonical_ssh_url(cfg: &SshConfig) -> String {
    let mut url = format!(
        "ssh://{}@{}:{}{}",
        cfg.username, cfg.host, cfg.port, cfg.remote_cwd
    );
    let mut params: Vec<String> = Vec::new();
    if let Some(key) = &cfg.private_key_path {
        params.push(format!("key={}", url_encode(key)));
    }
    if let Some(timeout) = cfg.ready_timeout_ms {
        params.push(format!("timeout={timeout}"));
    }
    if cfg.compression {
        params.push("compress=yes".to_string());
    }
    if cfg.agent_forward {
        params.push("agentForward=yes".to_string());
    }
    if let Some(jump) = &cfg.proxy_jump {
        params.push(format!("proxyJump={}", url_encode(jump)));
    }
    if let Some(bw) = cfg.bandwidth_limit {
        params.push(format!("bwlimit={bw}"));
    }
    if !cfg.additional_allowed_paths.is_empty() {
        params.push(format!(
            "allow={}",
            url_encode(&cfg.additional_allowed_paths.join(","))
        ));
    }
    if !params.is_empty() {
        url.push('?');
        url.push_str(&params.join("&"));
    }
    url
}

pub fn escape_shell_arg(arg: &str) -> String {
    format!("'{}'", arg.replace('\'', "'\\''"))
}

pub struct SshStat {
    pub size: u64,
    pub mtime: i64,
    pub is_file: bool,
    pub is_dir: bool,
}

pub struct SshProxy {
    pub config: SshConfig,
}

fn askpass_helper() -> Option<std::path::PathBuf> {
    let dir = std::env::temp_dir().join("superagent-ssh");
    std::fs::create_dir_all(&dir).ok()?;
    #[cfg(windows)]
    let (name, body) = (
        "askpass.cmd",
        "@echo off\r\necho %SUPERAGENT_SSH_PASSWORD%\r\n",
    );
    #[cfg(not(windows))]
    let (name, body) = (
        "askpass.sh",
        "#!/bin/sh\nprintf %s \"$SUPERAGENT_SSH_PASSWORD\"\n",
    );
    let path = dir.join(name);
    if std::fs::write(&path, body).is_err() {
        return None;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o700));
    }
    Some(path)
}

impl SshProxy {
    fn program(&self) -> String {
        std::env::var("SUPERAGENT_SSH_BIN")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| "ssh".to_string())
    }

    fn build_args(&self, remote_command: &str) -> (Vec<String>, Vec<(String, String)>) {
        let mut args: Vec<String> = Vec::new();
        args.push("-p".to_string());
        args.push(self.config.port.to_string());
        if let Some(key) = &self.config.private_key_path {
            let expanded = if let Some(rest) = key.strip_prefix("~/") {
                let home = std::env::var("USERPROFILE")
                    .or_else(|_| std::env::var("HOME"))
                    .unwrap_or_default();
                format!("{}/{}", home.replace('\\', "/"), rest)
            } else {
                key.clone()
            };
            args.push("-i".to_string());
            args.push(expanded);
        }
        if let Some(jump) = &self.config.proxy_jump {
            args.push("-J".to_string());
            args.push(jump.clone());
        }
        let timeout_secs = (self.config.ready_timeout_ms.unwrap_or(15_000) / 1000).max(1);
        args.push("-o".to_string());
        args.push("StrictHostKeyChecking=accept-new".to_string());
        args.push("-o".to_string());
        args.push(format!("ConnectTimeout={timeout_secs}"));
        if self.config.compression {
            args.push("-o".to_string());
            args.push("Compression=yes".to_string());
        }
        if self.config.agent_forward {
            args.push("-o".to_string());
            args.push("ForwardAgent=yes".to_string());
        }
        let mut envs: Vec<(String, String)> = Vec::new();
        let has_password = std::env::var("SUPERAGENT_SSH_PASSWORD")
            .map(|v| !v.is_empty())
            .unwrap_or(false);
        if has_password {
            if let Some(helper) = askpass_helper() {
                envs.push((
                    "SSH_ASKPASS".to_string(),
                    helper.to_string_lossy().to_string(),
                ));
                envs.push(("SSH_ASKPASS_REQUIRE".to_string(), "force".to_string()));
            }
            args.push("-o".to_string());
            args.push("BatchMode=no".to_string());
            args.push("-o".to_string());
            args.push("NumberOfPasswordPrompts=1".to_string());
        } else {
            args.push("-o".to_string());
            args.push("BatchMode=yes".to_string());
        }
        args.push(format!("{}@{}", self.config.username, self.config.host));
        args.push(remote_command.to_string());
        (args, envs)
    }

    fn run_capture(
        &self,
        remote_command: &str,
        stdin_data: Option<&[u8]>,
        timeout_ms: i64,
    ) -> Result<(Vec<u8>, Vec<u8>, i32), String> {
        let (args, envs) = self.build_args(remote_command);
        let mut cmd = Command::new(self.program());
        crate::exec_helpers::hide_console(&mut cmd);
        cmd.args(&args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        for (k, v) in &envs {
            cmd.env(k, v);
        }
        let mut child = cmd
            .spawn()
            .map_err(|e| format!("Failed to start SSH client: {e}"))?;
        match stdin_data {
            Some(data) => {
                let mut sin = child.stdin.take().expect("stdin piped");
                let owned = data.to_vec();
                std::thread::spawn(move || {
                    let _ = sin.write_all(&owned);
                });
            }
            None => {
                drop(child.stdin.take());
            }
        }
        let deadline = Instant::now() + Duration::from_millis(timeout_ms.max(1) as u64);
        loop {
            match child.try_wait() {
                Ok(Some(_status)) => {
                    let output = child
                        .wait_with_output()
                        .map_err(|e| format!("SSH execution failed: {e}"))?;
                    let code = output.status.code().unwrap_or(-1);
                    return Ok((output.stdout, output.stderr, code));
                }
                Ok(None) => {
                    if Instant::now() >= deadline {
                        let _ = child.kill();
                        let _ = child.wait();
                        return Err(format!(
                            "SSH execution timed out after {timeout_ms}ms"
                        ));
                    }
                    std::thread::sleep(Duration::from_millis(10));
                }
                Err(e) => return Err(format!("SSH execution failed: {e}")),
            }
        }
    }

    pub fn connect_test(&self) -> Result<(), String> {
        let (stdout, stderr, code) =
            self.run_capture("true", None, self.config.ready_timeout_ms.unwrap_or(15_000))?;
        if code != 0 {
            let detail = String::from_utf8_lossy(&stderr).trim().to_string();
            let detail = if detail.is_empty() {
                String::from_utf8_lossy(&stdout).trim().to_string()
            } else {
                detail
            };
            return Err(format!(
                "SSH authentication/connection failed for {}@{}: {}",
                self.config.username, self.config.host, detail
            ));
        }
        Ok(())
    }

    /// TS normalizePosixPath port (boundary enforced, no prompt-expand).
    pub fn normalize_posix_path(&self, target_path: &str) -> Result<String, String> {
        let raw = if target_path.is_empty() { "." } else { target_path };
        let clean = raw.replace('\\', "/");
        let posix_base = self.config.remote_cwd.trim_end_matches('/').to_string();
        let posix_base = if posix_base.is_empty() {
            "/".to_string()
        } else {
            posix_base
        };
        let resolved = if clean.starts_with('/') {
            clean.clone()
        } else if posix_base == "/" {
            format!("/{clean}")
        } else {
            format!("{posix_base}/{clean}")
        };
        let mut parts: Vec<String> = Vec::new();
        for seg in resolved.split('/') {
            if seg == ".." {
                parts.pop();
            } else if !seg.is_empty() && seg != "." {
                parts.push(seg.to_string());
            }
        }
        let normalized = format!("/{}", parts.join("/"));
        let normalized_base = format!(
            "/{}",
            posix_base
                .split('/')
                .filter(|p| !p.is_empty() && *p != ".")
                .collect::<Vec<_>>()
                .join("/")
        );
        if normalized_base != "/"
            && normalized != normalized_base
            && !normalized.starts_with(&format!("{normalized_base}/"))
        {
            let is_under_extra = self.config.additional_allowed_paths.iter().any(|p| {
                let ep = p.trim_end_matches('/');
                !ep.is_empty() && (normalized == ep || normalized.starts_with(&format!("{ep}/")))
            });
            if !is_under_extra {
                return Err(format!(
                    "Access denied: Path \"{target_path}\" escapes remote workspace boundary \"{posix_base}\". Use /ssh expand <directory> to allow access to paths outside the workspace."
                ));
            }
        }
        Ok(normalized)
    }

    pub fn exec(
        &self,
        command: &str,
        cwd: Option<&str>,
        timeout_ms: i64,
    ) -> Result<(String, String, i32), String> {
        let working_dir = self.normalize_posix_path(cwd.unwrap_or("."))?;
        let full = format!("cd {} && {}", escape_shell_arg(&working_dir), command);
        let (stdout, stderr, code) = self.run_capture(&full, None, timeout_ms)?;
        Ok((
            String::from_utf8_lossy(&stdout).into_owned(),
            String::from_utf8_lossy(&stderr).into_owned(),
            code,
        ))
    }

    fn exec_capture(&self, command: &str, timeout_ms: i64) -> Result<(Vec<u8>, Vec<u8>, i32), String> {
        self.run_capture(command, None, timeout_ms)
    }

    fn op_timeout(&self) -> i64 {
        self.config.ready_timeout_ms.unwrap_or(15_000).max(5_000)
    }

    pub fn read_bytes(&self, remote_path: &str) -> Result<Vec<u8>, String> {
        let target = self.normalize_posix_path(remote_path)?;
        let command = format!("cat -- {}", escape_shell_arg(&target));
        let (stdout, stderr, code) = self.exec_capture(&command, self.op_timeout())?;
        if code != 0 {
            let detail = String::from_utf8_lossy(&stderr).trim().to_string();
            return Err(if detail.is_empty() {
                format!("cat failed for {remote_path} (exit {code})")
            } else {
                detail
            });
        }
        Ok(stdout)
    }

    pub fn write_bytes(&self, remote_path: &str, bytes: &[u8]) -> Result<(), String> {
        let target = self.normalize_posix_path(remote_path)?;
        let parent = target
            .rsplit_once('/')
            .map(|(p, _)| if p.is_empty() { "/".to_string() } else { p.to_string() })
            .unwrap_or_else(|| "/".to_string());
        let mkdir = format!("mkdir -p -- {}", escape_shell_arg(&parent));
        let (_o, err, code) = self.exec_capture(&mkdir, self.op_timeout())?;
        if code != 0 {
            return Err(String::from_utf8_lossy(&err).trim().to_string());
        }
        use base64::Engine;
        let encoded = base64::engine::general_purpose::STANDARD.encode(bytes);
        let command = format!(
            "printf %s {} | base64 -d > {}",
            escape_shell_arg(&encoded),
            escape_shell_arg(&target)
        );
        let (_o, err, code) = self.exec_capture(&command, self.op_timeout())?;
        if code != 0 {
            return Err(String::from_utf8_lossy(&err).trim().to_string());
        }
        Ok(())
    }

    pub fn list_files(
        &self,
        remote_dir: Option<&str>,
    ) -> Result<Vec<(String, bool, i64)>, String> {
        let target = self.normalize_posix_path(remote_dir.unwrap_or("."))?;
        let command = format!("ls -la -- {}", escape_shell_arg(&target));
        let (stdout, stderr, code) = self.exec_capture(&command, self.op_timeout())?;
        if code != 0 {
            return Err(String::from_utf8_lossy(&stderr).trim().to_string());
        }
        let text = String::from_utf8_lossy(&stdout);
        let mut out: Vec<(String, bool, i64)> = Vec::new();
        for line in text.lines().skip(1) {
            if line.len() < 10 {
                continue;
            }
            let is_dir = line.starts_with('d');
            // ls -la columns: perm links owner group size month day time name...
            // The 9th field onward is the basename (may contain spaces).
            let mut tokens: Vec<&str> = Vec::new();
            let mut remainder = line;
            for _ in 0..8 {
                let trimmed = remainder.trim_start();
                match trimmed.find(char::is_whitespace) {
                    Some(idx) => {
                        tokens.push(&trimmed[..idx]);
                        remainder = &trimmed[idx..];
                    }
                    None => {
                        tokens.push(trimmed);
                        remainder = "";
                        break;
                    }
                }
            }
            let size: i64 = tokens
                .get(4)
                .and_then(|s| s.parse().ok())
                .unwrap_or(0);
            let name = remainder.trim_start().to_string();
            if name.is_empty() || name == "." || name == ".." {
                continue;
            }
            out.push((name, is_dir, size));
        }
        Ok(out)
    }

    pub fn stat(&self, remote_path: &str) -> Result<SshStat, String> {
        let target = self.normalize_posix_path(remote_path)?;
        let command = format!(
            "stat -c '%s\t%Y\t%F' -- {} 2>/dev/null || stat -f '%z\t%m\t%HT' -- {}",
            escape_shell_arg(&target),
            escape_shell_arg(&target)
        );
        let (stdout, stderr, code) = self.exec_capture(&command, self.op_timeout())?;
        if code != 0 {
            return Err(String::from_utf8_lossy(&stderr).trim().to_string());
        }
        let text = String::from_utf8_lossy(&stdout).trim().to_string();
        let mut fields = text.split('\t');
        let size: u64 = fields.next().and_then(|s| s.trim().parse().ok()).unwrap_or(0);
        let mtime: i64 = fields.next().and_then(|s| s.trim().parse().ok()).unwrap_or(0);
        let kind = fields.next().unwrap_or("").trim().to_lowercase();
        Ok(SshStat {
            size,
            mtime,
            is_file: kind.contains("regular") || kind == "file",
            is_dir: kind.contains("directory") || kind.starts_with('d'),
        })
    }

    pub fn delete_file(&self, remote_path: &str) -> Result<(), String> {
        let target = self.normalize_posix_path(remote_path)?;
        let command = format!("rm -f -- {}", escape_shell_arg(&target));
        let (_o, err, code) = self.exec_capture(&command, self.op_timeout())?;
        if code != 0 {
            return Err(String::from_utf8_lossy(&err).trim().to_string());
        }
        Ok(())
    }

    pub fn realpath(&self, remote_path: &str) -> Result<String, String> {
        let target = self.normalize_posix_path(remote_path)?;
        let command = format!(
            "realpath -- {} 2>/dev/null || readlink -f -- {}",
            escape_shell_arg(&target),
            escape_shell_arg(&target)
        );
        let (stdout, stderr, code) = self.exec_capture(&command, self.op_timeout())?;
        if code != 0 {
            return Err(String::from_utf8_lossy(&stderr).trim().to_string());
        }
        Ok(String::from_utf8_lossy(&stdout).trim().to_string())
    }
}

static SSH_PROXY: OnceLock<Mutex<Option<Arc<SshProxy>>>> = OnceLock::new();

fn proxy_slot() -> &'static Mutex<Option<Arc<SshProxy>>> {
    SSH_PROXY.get_or_init(|| Mutex::new(None))
}

/// Configure (or reuse) the global SSH proxy for a target string.
/// Returns Ok(canonical workspace URL) or Err(message mirroring the
/// TS cliMain connect-failure wording).
pub fn configure(target: &str) -> Result<String, String> {
    let cfg = parse_ssh_target(target).ok_or_else(|| {
        "Invalid --workspace-ssh format. Use: user@host[:port]:/remote/path or ssh://user@host[:port]/path?key=key.pem"
            .to_string()
    })?;
    let canonical = canonical_ssh_url(&cfg);
    {
        let guard = proxy_slot().lock().unwrap();
        if let Some(existing) = guard.as_ref() {
            if existing.config.signature() == cfg.signature() {
                return Ok(canonical);
            }
        }
    }
    let proxy = Arc::new(SshProxy { config: cfg });
    proxy
        .connect_test()
        .map_err(|e| format!("Failed to connect to SSH target {target}: {e}"))?;
    let mut guard = proxy_slot().lock().unwrap();
    *guard = Some(proxy);
    Ok(canonical)
}

pub fn current_for_workspace(workspace: &str) -> Option<Arc<SshProxy>> {
    let cfg = parse_ssh_target(workspace)?;
    let guard = proxy_slot().lock().unwrap();
    guard.as_ref().and_then(|proxy| {
        if proxy.config.signature() == cfg.signature() {
            Some(proxy.clone())
        } else {
            None
        }
    })
}

pub fn current_any() -> Option<Arc<SshProxy>> {
    proxy_slot().lock().unwrap().clone()
}
