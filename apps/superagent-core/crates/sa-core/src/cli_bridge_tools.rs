// CLI Bridge family: external AI CLI discovery, delegate jobs and
// interactive sessions (TS slice 67 port).
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

use serde_json::Value;
use crate::service_tools::svc_now_ms;
use crate::shared_tools::{take_utf16, utf16_len};
use crate::studio_tools::stu_normalize_path;

use crate::host::{
    current_config, hidden_command, ms_to_iso8601, run_hidden_full, sa_uuid, vis_home_dir,
    TurnRequest,
};

fn cli_strip_ansi(s: &str) -> String {
    static RE: OnceLock<regex::Regex> = OnceLock::new();
    let re = RE.get_or_init(|| {
        regex::Regex::new("\u{1b}\\[[0-9;?]*[ -/]*[@-~]|\u{1b}\\][^\u{7}\u{1b}]*(?:\u{7}|\u{1b}\\\\)|\u{1b}[()][0-9A-B]|\u{1b}[=>c]|\u{9b}[0-9;?]*[ -/]*[@-~]").unwrap()
    });
    re.replace_all(s, "").into_owned()
}

fn cli_redact(s: &str) -> String {
    static RES: OnceLock<Vec<(regex::Regex, String)>> = OnceLock::new();
    let res = RES.get_or_init(|| {
        vec![
            (
                regex::Regex::new(r#"(?i)(Authorization\s*:\s*Bearer\s+)[^\s"'<>]+"#).unwrap(),
                "$1[REDACTED]".to_string(),
            ),
            (
                regex::Regex::new(r"\b(sk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{14,})\b").unwrap(),
                "[REDACTED_API_KEY]".to_string(),
            ),
            (
                regex::Regex::new(r"\b(gh[pousr]_[A-Za-z0-9_]{16,})\b").unwrap(),
                "[REDACTED_TOKEN]".to_string(),
            ),
            (
                regex::Regex::new(r"\b(xox[baprs]-[A-Za-z0-9-]{12,})\b").unwrap(),
                "[REDACTED_TOKEN]".to_string(),
            ),
            (
                regex::Regex::new(r#"(?i)((?:API[_-]?KEY|ACCESS[_-]?TOKEN|SECRET|PASSWORD|PRIVATE[_-]?KEY|BOT[_-]?TOKEN)\s*[:=]\s*["']?)[^\s"'<>]+"#).unwrap(),
                "$1[REDACTED]".to_string(),
            ),
        ]
    });
    let mut out = s.to_string();
    for (re, rep) in res.iter() {
        out = re.replace_all(&out, rep.as_str()).into_owned();
    }
    out
}

fn cli_clean(s: &str) -> String {
    cli_redact(&cli_strip_ansi(s))
}

pub(crate) struct CliDesc {
    alias: String,
    binary: String,
    label: String,
    available: bool,
    install_hint: Option<String>,
    default_args: Vec<String>,
    prompt_sub: Vec<String>,
}

fn cli_known_descs() -> Vec<CliDesc> {
    let win = cfg!(windows);
    vec![
        CliDesc {
            alias: "codex".to_string(),
            binary: if win { "codex.cmd".to_string() } else { "codex".to_string() },
            label: "OpenAI Codex CLI".to_string(),
            available: false,
            install_hint: Some("Install: bun add -g @openai/codex".to_string()),
            default_args: vec!["exec".to_string(), "--skip-git-repo-check".to_string()],
            prompt_sub: vec!["exec".to_string()],
        },
        CliDesc {
            alias: "claude".to_string(),
            binary: if win { "claude.cmd".to_string() } else { "claude".to_string() },
            label: "Claude Code CLI".to_string(),
            available: false,
            install_hint: Some("Install: bun add -g @anthropic-ai/claude-code".to_string()),
            default_args: vec![],
            prompt_sub: vec!["--print".to_string()],
        },
        CliDesc {
            alias: "agy".to_string(),
            binary: if win { "agy.exe".to_string() } else { "agy".to_string() },
            label: "Antigravity CLI".to_string(),
            available: false,
            install_hint: Some("Visit https://antigravity.google for installation".to_string()),
            default_args: vec![],
            prompt_sub: vec!["-p".to_string()],
        },
    ]
}

fn cli_detect_one(desc: &mut CliDesc) {
    let win = cfg!(windows);
    let candidates: Vec<String> = if win {
        let mut v = vec![
            desc.binary.clone(),
            desc.alias.clone(),
            format!("{}.cmd", desc.alias),
            format!("{}.exe", desc.alias),
            format!("{}.bat", desc.alias),
        ];
        v.dedup();
        v
    } else {
        vec![desc.binary.clone(), desc.alias.clone()]
    };
    let mut found: Option<String> = None;
    for cand in &candidates {
        let (cmd, args): (&str, Vec<String>) = if win {
            ("where", vec![cand.clone()])
        } else {
            ("which", vec![cand.clone()])
        };
        if let Some((true, stdout, _)) = run_hidden_full(cmd, &args, 5000) {
            if let Some(line) = stdout.lines().map(|s| s.trim()).find(|s| !s.is_empty()) {
                found = Some(line.to_string());
                break;
            }
        }
    }
    if found.is_none() {
        let home = vis_home_dir();
        let local_app_data = std::env::var("LOCALAPPDATA")
            .unwrap_or_else(|_| format!("{}/AppData/Local", home));
        let app_data = std::env::var("APPDATA").unwrap_or_else(|_| format!("{}/AppData/Roaming", home));
        let mut fallbacks: Vec<String> = Vec::new();
        match desc.alias.as_str() {
            "agy" => {
                fallbacks.push(format!("{}/agy/bin/agy.exe", local_app_data.replace('\\', "/")));
                if !home.is_empty() {
                    fallbacks.push(format!("{}/.agy/bin/agy.exe", home.replace('\\', "/")));
                    fallbacks.push(format!("{}/.agy/bin/agy", home.replace('\\', "/")));
                }
                fallbacks.push("/usr/local/bin/agy".to_string());
                fallbacks.push("/opt/agy/bin/agy".to_string());
            }
            "claude" => {
                if !app_data.is_empty() {
                    fallbacks.push(format!("{}/npm/claude.cmd", app_data.replace('\\', "/")));
                }
                fallbacks.push("C:\\Program Files\\nodejs\\claude.cmd".to_string());
                fallbacks.push("/usr/local/bin/claude".to_string());
            }
            "codex" => {
                if !app_data.is_empty() {
                    fallbacks.push(format!("{}/npm/codex.cmd", app_data.replace('\\', "/")));
                }
            }
            _ => {}
        }
        // agy native install resolution (resolveWindowsDirectExecutable).
        if desc.alias == "agy" {
            fallbacks.insert(0, format!("{}/agy/bin/agy.exe", local_app_data.replace('\\', "/")));
        }
        for fb in fallbacks {
            if Path::new(&fb).exists() || Path::new(&fb.replace('/', "\\")).exists() {
                found = Some(fb);
                break;
            }
        }
    }
    if let Some(f) = found {
        desc.available = true;
        desc.binary = f;
    }
}

fn cli_detect_all() -> Vec<CliDesc> {
    let mut all = cli_known_descs();
    for d in all.iter_mut() {
        cli_detect_one(d);
    }
    all
}

fn cli_resolve_desc(alias: &str, custom_binary: Option<&Value>) -> Option<CliDesc> {
    let normalized = alias.trim().to_lowercase();
    if normalized == "custom" {
        let bin = custom_binary
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string();
        if bin.is_empty() {
            return None;
        }
        return Some(CliDesc {
            alias: "custom".to_string(),
            binary: bin,
            label: "Custom CLI".to_string(),
            available: true,
            install_hint: None,
            default_args: vec![],
            prompt_sub: vec![],
        });
    }
    let mut all = cli_known_descs();
    let Some(desc) = all.iter_mut().find(|d| d.alias == normalized) else {
        return None;
    };
    cli_detect_one(desc);
    if desc.available {
        // Move out by reconstructing (CliDesc is not Clone by design choice).
        Some(CliDesc {
            alias: desc.alias.clone(),
            binary: desc.binary.clone(),
            label: desc.label.clone(),
            available: desc.available,
            install_hint: desc.install_hint.clone(),
            default_args: desc.default_args.clone(),
            prompt_sub: desc.prompt_sub.clone(),
        })
    } else {
        None
    }
}

fn cli_builtin_profiles() -> Vec<Value> {
    let mk = |alias: &str, default_args: Vec<String>, resume_flag: &str, skills_arg: &str, repeatable: bool, interactive: Option<&str>, passthrough: Vec<String>, prompt_sub: Vec<String>| {
        serde_json::json!({
            "alias": alias,
            "defaultArgs": default_args,
            "resumeFlag": resume_flag,
            "resumeArgStyle": "value",
            "skillsArg": skills_arg,
            "skillsRepeatable": repeatable,
            "skillsRegistry": {},
            "autoDetect": true,
            "promptAsArg": true,
            "promptSubcommand": prompt_sub,
            "defaultPromptTemplate": "{system}\n\n{prompt}",
            "interactiveFlag": interactive,
            "envPassthrough": passthrough,
            "envAllowList": Value::Null,
            "schemaVersion": 2,
        })
    };
    vec![
        mk("codex", vec!["--skip-git-repo-check".to_string()], "resume", "cd", false, None, vec!["OPENAI_API_KEY".to_string(), "CODEX_HOME".to_string()], vec!["exec".to_string()]),
        mk("claude", vec![], "continue", "add-dir", true, None, vec!["ANTHROPIC_API_KEY".to_string(), "CLAUDE_CODE_USE_BEDROCK".to_string(), "CLAUDE_CODE_USE_VERTEX".to_string()], vec!["--print".to_string()]),
        mk("agy", vec!["--mode".to_string(), "accept-edits".to_string()], "continue", "add-dir", true, Some("i"), vec!["ANTIGRAVITY_API_KEY".to_string(), "AGY_HOME".to_string()], vec!["-p".to_string()]),
    ]
}

fn cli_profiles() -> Vec<Value> {
    let mut merged: Vec<Value> = cli_builtin_profiles();
    let override_path = Path::new(&current_config().config_dir).join("cli-bridge/profiles.json");
    let Ok(text) = std::fs::read_to_string(&override_path) else {
        return merged;
    };
    let Ok(parsed) = serde_json::from_str::<Value>(&text) else {
        return merged;
    };
    let Some(overrides) = parsed.as_object() else {
        return merged;
    };
    for (key, over) in overrides {
        if let Some(existing) = merged
            .iter_mut()
            .find(|p| p.get("alias").and_then(|v| v.as_str()) == Some(key.as_str()))
        {
            if let (Some(dst), Some(src)) = (existing.as_object_mut(), over.as_object()) {
                for (k, v) in src {
                    dst.insert(k.clone(), v.clone());
                }
            }
            if let Some(obj) = existing.as_object_mut() {
                obj.insert("alias".to_string(), Value::String(key.clone()));
                obj.insert("schemaVersion".to_string(), Value::from(2));
            }
        } else {
            let mut profile = serde_json::json!({
                "alias": key,
                "defaultArgs": [],
                "resumeFlag": Value::Null,
                "resumeArgStyle": "value",
                "skillsArg": Value::Null,
                "skillsRepeatable": false,
                "skillsRegistry": {},
                "autoDetect": true,
                "promptAsArg": true,
                "promptSubcommand": [],
                "defaultPromptTemplate": "{system}\n\n{prompt}",
                "interactiveFlag": Value::Null,
                "envPassthrough": [],
                "envAllowList": Value::Null,
                "schemaVersion": 2,
            });
            if let (Some(dst), Some(src)) = (profile.as_object_mut(), over.as_object()) {
                for (k, v) in src {
                    dst.insert(k.clone(), v.clone());
                }
            }
            merged.push(profile);
        }
    }
    merged
}

fn cli_profile(alias: &str) -> Option<Value> {
    let lower = alias.trim().to_lowercase();
    cli_profiles()
        .into_iter()
        .find(|p| p.get("alias").and_then(|v| v.as_str()) == Some(lower.as_str()))
}

fn cli_global_registry() -> Value {
    let path = Path::new(&current_config().config_dir).join("cli-bridge/skills.json");
    std::fs::read_to_string(&path)
        .ok()
        .and_then(|t| serde_json::from_str::<Value>(&t).ok())
        .filter(|v| v.is_object())
        .unwrap_or_else(|| serde_json::json!({}))
}

fn cli_resolve_skills(
    requested: &[String],
    profile_registry: &Value,
    auto_detect: bool,
    cwd: &str,
) -> (Vec<String>, Vec<String>) {
    let mut paths: Vec<String> = Vec::new();
    let mut unresolved: Vec<String> = Vec::new();
    let push = |p: &str, paths: &mut Vec<String>| {
        let norm = if Path::new(p).is_absolute() {
            p.replace('\\', "/")
        } else {
            format!("{}/{}", cwd.trim_end_matches(['/', '\\']), p.replace('\\', "/"))
        };
        if !paths.contains(&norm) {
            paths.push(norm);
        }
    };
    let looks_like_path = |s: &str| {
        s.contains('/')
            || s.contains('\\')
            || s.starts_with('~')
            || (s.len() >= 2 && s.as_bytes()[1] == b':')
    };
    let global = cli_global_registry();
    for item in requested {
        if looks_like_path(item) {
            push(item, &mut paths);
        } else if let Some(p) = profile_registry
            .get(item.as_str())
            .and_then(|e| e.get("path"))
            .and_then(|v| v.as_str())
        {
            push(p, &mut paths);
        } else if let Some(p) = global
            .get(item.as_str())
            .and_then(|e| e.get("path"))
            .and_then(|v| v.as_str())
        {
            push(p, &mut paths);
        } else {
            unresolved.push(item.clone());
        }
    }
    let autoload = |registry: &Value, paths: &mut Vec<String>| {
        if let Some(obj) = registry.as_object() {
            for (_, entry) in obj {
                if entry.get("autoLoad") == Some(&Value::Bool(true)) {
                    if let Some(p) = entry.get("path").and_then(|v| v.as_str()) {
                        push(p, paths);
                    }
                }
            }
        }
    };
    autoload(profile_registry, &mut paths);
    autoload(&global, &mut paths);
    if auto_detect {
        for name in [
            "AGENTS.md",
            "AGENTS.local.md",
            ".agents/AGENTS.md",
            ".agents/agents.md",
            "CLAUDE.md",
            "AGY.md",
            "CODEX.md",
        ] {
            let candidate = Path::new(cwd).join(name.replace('/', "\\"));
            if candidate.is_file() {
                push(&candidate.to_string_lossy(), &mut paths);
            }
        }
    }
    (paths, unresolved)
}

fn cli_apply_template(template: &str, system: &str, prompt: &str) -> String {
    let system_text = system.trim();
    let mut out = template.replace("{system}", system_text);
    out = out.replace("{prompt}", prompt);
    static RE: OnceLock<regex::Regex> = OnceLock::new();
    let re = RE.get_or_init(|| regex::Regex::new(r"\n{3,}").unwrap());
    out = re.replace_all(&out, "\n\n").into_owned();
    if system_text.is_empty() {
        out = out.trim_start_matches(|c| c == ' ' || c == '\t' || c == '\n' || c == '\r').to_string();
    }
    out
}

fn cli_canonical_ws(directory: &str) -> Result<String, String> {
    let canon = std::fs::canonicalize(directory).map_err(|e| {
        format!(
            "ENOENT: no such file or directory, realpath '{}' ({})",
            directory, e
        )
    })?;
    if !canon.is_dir() {
        return Err("CLI Bridge workspace is not a directory.".to_string());
    }
    Ok(stu_normalize_path(&canon.to_string_lossy()).to_lowercase())
}

fn cli_authorized_cwd(caller: &str, requested: Option<&str>) -> Result<String, String> {
    let owner = cli_canonical_ws(caller)?;
    let child_raw = match requested {
        Some(r) if !r.is_empty() => {
            if Path::new(r).is_absolute() {
                r.to_string()
            } else {
                format!("{}/{}", caller.trim_end_matches(['/', '\\']), r)
            }
        }
        _ => caller.to_string(),
    };
    let child = cli_canonical_ws(&child_raw)?;
    let inside = child == owner || child.starts_with(&format!("{}/", owner));
    if !inside {
        return Err("CLI Bridge delegation cwd is outside the authorized workspace.".to_string());
    }
    Ok(child)
}

fn cli_log_dir() -> PathBuf {
    let dir = Path::new(&current_config().config_dir).join("logs/cli-bridge");
    let _ = std::fs::create_dir_all(&dir);
    dir
}

fn cli_log_append(log_path: &str, prefix: &str, chunk: &str) {
    let clean = cli_clean(chunk);
    if clean.is_empty() {
        return;
    }
    let ts = ms_to_iso8601(svc_now_ms());
    let lines: Vec<&str> = clean.split('\n').collect();
    let mut tagged = String::new();
    for (i, line) in lines.iter().enumerate() {
        if i < lines.len() - 1 || !line.is_empty() {
            let line = line.strip_suffix('\r').unwrap_or(line);
            tagged.push_str(&format!("[{}] [{}] {}\n", ts, prefix.to_uppercase(), line));
        }
    }
    if tagged.is_empty() {
        return;
    }
    if let Ok(mut f) = std::fs::OpenOptions::new().append(true).open(log_path) {
        use std::io::Write as _;
        let _ = f.write_all(tagged.as_bytes());
    }
}

fn cli_summarized_prompt(prompt: &str) -> String {
    use sha2::{Digest, Sha256};
    let hash: String = Sha256::digest(prompt.as_bytes())
        .iter()
        .map(|b| format!("{:02x}", b))
        .collect();
    format!("promptLength={} sha256={}", utf16_len(prompt), hash)
}

fn cli_spawn(binary: &str, args: &[String], cwd: &str, envs: &[(String, String)], clear_env: bool) -> std::io::Result<std::process::Child> {
    let lower = binary.to_lowercase();
    let mut cmd = if cfg!(windows) && (lower.ends_with(".cmd") || lower.ends_with(".bat")) {
        let mut c = hidden_command("cmd.exe");
        c.arg("/d").arg("/s").arg("/c");
        c.arg(binary);
        c.args(args);
        c
    } else {
        let mut c = hidden_command(binary);
        c.args(args);
        c
    };
    cmd.current_dir(cwd);
    if clear_env {
        cmd.env_clear();
    }
    for (k, v) in envs {
        cmd.env(k, v);
    }
    cmd.stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
}

fn cli_kill_pid(pid: u32) {
    if pid == 0 {
        return;
    }
    #[cfg(windows)]
    {
        let _ = hidden_command("taskkill")
            .args(["/PID", &pid.to_string(), "/T", "/F"])
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status();
    }
    #[cfg(not(windows))]
    {
        let _ = hidden_command("kill")
            .args(["-TERM", &pid.to_string()])
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status();
    }
}

#[allow(dead_code)]
pub(crate) struct CliJobInner {
    job_id: String,
    cli_alias: String,
    binary: String,
    cwd: String,
    workspace_root: String,
    prompt: String,
    args: Vec<String>,
    status: String,
    exit_code: Option<i64>,
    started_at: i64,
    duration_ms: Option<i64>,
    timeout_ms: i64,
    timed_out: bool,
    log_path: String,
    pid: Option<u32>,
    output_tail: String,
    output_chars: usize,
    output_bytes: usize,
    error: Option<String>,
    completion_state: Option<String>,
    role_profile: Option<String>,
    priority: i64,
    resource_class: String,
    expected_artifacts: Vec<String>,
    idempotency_key: Option<String>,
    cancel_requested: bool,
    done: bool,
}

pub(crate) fn cli_jobs_store() -> &'static Mutex<std::collections::HashMap<String, std::sync::Arc<Mutex<CliJobInner>>>> {
    static STORE: OnceLock<Mutex<std::collections::HashMap<String, std::sync::Arc<Mutex<CliJobInner>>>>> = OnceLock::new();
    STORE.get_or_init(|| Mutex::new(std::collections::HashMap::new()))
}

fn cli_job_append(job: &std::sync::Arc<Mutex<CliJobInner>>, chunk: &str, log_prefix: &str) {
    let clean = cli_clean(chunk);
    if clean.is_empty() {
        return;
    }
    let log_path = {
        let mut g = job.lock().unwrap();
        g.output_chars += utf16_len(&clean);
        g.output_bytes += clean.len();
        g.output_tail.push_str(&clean);
        if g.output_tail.len() > 24_000 {
            let cut = g.output_tail.len() - 24_000;
            let cut = (cut..=g.output_tail.len())
                .find(|i| g.output_tail.is_char_boundary(*i))
                .unwrap_or(g.output_tail.len());
            g.output_tail.drain(..cut);
        }
        g.log_path.clone()
    };
    cli_log_append(&log_path, log_prefix, &clean);
}

fn cli_job_preview(job: &CliJobInner) -> String {
    if job.output_chars > utf16_len(&job.output_tail) {
        format!("[Earlier CLI output omitted from preview; full log saved at: {}]\n{}", job.log_path, job.output_tail.trim())
    } else {
        job.output_tail.trim().to_string()
    }
}

fn cli_spawn_job(
    desc: &CliDesc,
    prompt: &str,
    argv: &[String],
    cwd: &str,
    workspace_root: &str,
    timeout_ms: i64,
    role_profile: Option<String>,
    priority: i64,
    resource_class: &str,
    expected_artifacts: Vec<String>,
    idempotency_key: Option<String>,
) -> Result<std::sync::Arc<Mutex<CliJobInner>>, String> {
    // Idempotency: return existing job for the key.
    if let Some(key) = &idempotency_key {
        if let Ok(store) = cli_jobs_store().lock() {
            for job in store.values() {
                let g = job.lock().unwrap();
                if g.idempotency_key.as_deref() == Some(key.as_str()) {
                    return Err(format!("__EXISTING_JOB__{}", g.job_id));
                }
            }
        }
    }
    // Concurrency cap (default 16, env-configurable max 32).
    let limit: usize = std::env::var("SUPERAGENT_CLI_BRIDGE_MAX_JOBS")
        .ok()
        .and_then(|v| v.trim().parse::<usize>().ok())
        .unwrap_or(16)
        .min(32);
    {
        if let Ok(store) = cli_jobs_store().lock() {
            let running = store
                .values()
                .filter(|j| {
                    let g = j.lock().unwrap();
                    !g.done
                })
                .count();
            if running >= limit {
                return Err(format!(
                    "CLI Bridge delegation capacity reached ({} running jobs, limit {}); retry later or set queueIfBusy=true.",
                    running, limit
                ));
            }
        }
    }
    let started_at = svc_now_ms();
    let job_id = format!(
        "clj_{}_{}",
        started_at,
        sa_uuid().replace('-', "").chars().take(8).collect::<String>()
    );
    let log_path = cli_log_dir()
        .join(format!("delegate-{}-{}.log", started_at, sa_uuid().replace('-', "").chars().take(6).collect::<String>()))
        .to_string_lossy()
        .replace('\\', "/");
    let _ = std::fs::write(&log_path, "");
    cli_log_append(&log_path, "meta", &format!("cli={} binary={}\n", desc.alias, desc.binary));
    cli_log_append(&log_path, "meta", &format!("{}\n---\n", cli_summarized_prompt(prompt)));
    let mut child = cli_spawn(&desc.binary, argv, cwd, &[], false)
        .map_err(|e| format!("Failed to spawn \"{}\": {}", desc.binary, e))?;
    let pid = child.id();
    // Feed prompt on stdin (TS execa input behavior), then close.
    if let Some(mut stdin) = child.stdin.take() {
        use std::io::Write as _;
        let prompt_owned = prompt.to_string();
        std::thread::spawn(move || {
            let _ = stdin.write_all(prompt_owned.as_bytes());
        });
    }
    let inner = std::sync::Arc::new(Mutex::new(CliJobInner {
        job_id: job_id.clone(),
        cli_alias: desc.alias.clone(),
        binary: desc.binary.clone(),
        cwd: cwd.to_string(),
        workspace_root: workspace_root.to_string(),
        prompt: prompt.to_string(),
        args: argv.to_vec(),
        status: "running".to_string(),
        exit_code: None,
        started_at,
        duration_ms: None,
        timeout_ms,
        timed_out: false,
        log_path: log_path.clone(),
        pid: Some(pid),
        output_tail: String::new(),
        output_chars: 0,
        output_bytes: 0,
        error: None,
        completion_state: None,
        role_profile,
        priority,
        resource_class: resource_class.to_string(),
        expected_artifacts,
        idempotency_key,
        cancel_requested: false,
        done: false,
    }));
    if let Ok(mut store) = cli_jobs_store().lock() {
        store.insert(job_id.clone(), inner.clone());
    }
    let mut stdout = child.stdout.take();
    let mut stderr = child.stderr.take();
    let job_out = inner.clone();
    let job_err = inner.clone();
    let t1 = std::thread::spawn(move || {
        use std::io::{BufRead, BufReader};
        if let Some(out) = stdout.take() {
            let mut reader = BufReader::new(out);
            let mut line = Vec::new();
            loop {
                line.clear();
                match reader.read_until(b'\n', &mut line) {
                    Ok(0) | Err(_) => break,
                    Ok(_) => {
                        let text = String::from_utf8_lossy(&line).into_owned();
                        cli_job_append(&job_out, &text, "stdout");
                    }
                }
            }
        }
    });
    let t2 = std::thread::spawn(move || {
        use std::io::{BufRead, BufReader};
        if let Some(out) = stderr.take() {
            let mut reader = BufReader::new(out);
            let mut line = Vec::new();
            loop {
                line.clear();
                match reader.read_until(b'\n', &mut line) {
                    Ok(0) | Err(_) => break,
                    Ok(_) => {
                        let text = String::from_utf8_lossy(&line).into_owned();
                        cli_job_append(&job_err, &text, "stderr");
                    }
                }
            }
        }
    });
    let job_wait = inner.clone();
    std::thread::spawn(move || {
        let deadline = std::time::Instant::now() + std::time::Duration::from_millis(timeout_ms.max(1) as u64);
        let mut timed_out = false;
        let status_result = loop {
            match child.try_wait() {
                Ok(Some(status)) => break Ok(status),
                Ok(None) => {
                    let cancelled = job_wait.lock().map(|g| g.cancel_requested).unwrap_or(false);
                    if cancelled {
                        cli_kill_pid(pid);
                    }
                    if std::time::Instant::now() >= deadline {
                        timed_out = true;
                        cli_kill_pid(pid);
                    }
                    std::thread::sleep(std::time::Duration::from_millis(25));
                }
                Err(e) => break Err(e),
            }
        };
        let _ = t1.join();
        let _ = t2.join();
        let duration = svc_now_ms() - started_at;
        let mut g = job_wait.lock().unwrap();
        g.done = true;
        g.duration_ms = Some(duration);
        g.timed_out = timed_out;
        if g.cancel_requested {
            g.status = "cancelled".to_string();
            g.exit_code = None;
        } else {
            match &status_result {
                Ok(status) => {
                    g.exit_code = status.code().map(|c| c as i64);
                    g.status = if status.success() {
                        "succeeded".to_string()
                    } else {
                        "failed".to_string()
                    };
                    if status.success() && !g.expected_artifacts.is_empty() {
                        let all_exist = g.expected_artifacts.iter().all(|rel| {
                            let p = Path::new(&g.cwd).join(rel.replace('/', "\\"));
                            p.is_file()
                        });
                        g.completion_state = Some(
                            if all_exist {
                                "artifacts_verified".to_string()
                            } else {
                                "verification_failed".to_string()
                            },
                        );
                    }
                }
                Err(e) => {
                    g.status = "failed".to_string();
                    g.error = Some(e.to_string());
                }
            }
        }
        let log_path = g.log_path.clone();
        let exit_line = format!(
            "code={} duration={}ms timedOut={}",
            g.exit_code.map(|c| c.to_string()).unwrap_or_else(|| "?".to_string()),
            duration,
            timed_out
        );
        drop(g);
        cli_log_append(&log_path, "exit", &exit_line);
    });
    Ok(inner)
}

fn cli_job_visible(job: &CliJobInner, caller_ws: &str) -> bool {
    let Ok(owner) = cli_canonical_ws(caller_ws) else {
        return false;
    };
    job.workspace_root == owner
}

fn cli_task_outcome(g: &CliJobInner) -> String {
    let proof = g.completion_state.as_deref().unwrap_or("unverified");
    if proof == "verified" {
        return "VERIFIED".to_string();
    }
    if proof == "artifacts_verified" {
        return "ARTIFACTS_VERIFIED".to_string();
    }
    if proof == "permission_blocked" || g.status == "permission_blocked" {
        return "PERMISSION_BLOCKED".to_string();
    }
    if proof == "verification_failed" || proof == "artifact_verification_failed" || g.status == "verification_failed" {
        return "VERIFICATION_FAILED".to_string();
    }
    if g.status == "succeeded" && proof == "unverified" {
        return "PROCESS_OK / UNVERIFIED".to_string();
    }
    g.status.to_uppercase()
}

pub(crate) struct CliSessionInner {
    session_id: String,
    cli_alias: String,
    binary: String,
    pid: Option<u32>,
    cwd: String,
    profile_alias: Option<String>,
    system_prompt: Option<String>,
    skills: Vec<String>,
    unresolved_skills: Vec<String>,
    conversation_id: Option<String>,
    status: String,
    exit_code: Option<i64>,
    created_at: i64,
    last_output_at: i64,
    stdout_buffer: String,
    stderr_buffer: String,
    events: Vec<Value>,
    seq: i64,
    total_lines: i64,
    last_output_line: Option<String>,
    max_buffer_lines: usize,
    idle_timeout_ms: i64,
    detached: bool,
    log_path: String,
    stdin: Option<std::process::ChildStdin>,
}

pub(crate) fn cli_sessions_store() -> &'static Mutex<std::collections::HashMap<String, std::sync::Arc<Mutex<CliSessionInner>>>> {
    static STORE: OnceLock<Mutex<std::collections::HashMap<String, std::sync::Arc<Mutex<CliSessionInner>>>>> = OnceLock::new();
    STORE.get_or_init(|| Mutex::new(std::collections::HashMap::new()))
}

fn cli_detached_store() -> &'static Mutex<std::collections::HashMap<String, std::sync::Arc<Mutex<CliSessionInner>>>> {
    static STORE: OnceLock<Mutex<std::collections::HashMap<String, std::sync::Arc<Mutex<CliSessionInner>>>>> = OnceLock::new();
    STORE.get_or_init(|| Mutex::new(std::collections::HashMap::new()))
}

fn cli_append_lines(buffer: &str, chunk: &str, cap: usize) -> String {
    let merged = format!("{}{}", buffer, chunk);
    let lines: Vec<&str> = merged.split('\n').collect();
    if lines.len() > cap {
        lines[lines.len() - cap..].join("\n")
    } else {
        merged
    }
}

fn cli_session_on_chunk(sess: &std::sync::Arc<Mutex<CliSessionInner>>, chunk: &str, is_stderr: bool) {
    let clean = cli_strip_ansi(chunk);
    let mut g = sess.lock().unwrap();
    if is_stderr {
        let merged = cli_append_lines(&g.stderr_buffer.clone(), &clean, g.max_buffer_lines);
        g.stderr_buffer = merged;
    } else {
        let merged = cli_append_lines(&g.stdout_buffer.clone(), &clean, g.max_buffer_lines);
        g.stdout_buffer = merged;
    }
    g.last_output_at = svc_now_ms();
    let log_path = g.log_path.clone();
    drop(g);
    cli_log_append(&log_path, if is_stderr { "stderr" } else { "stdout" }, &clean);
    let mut g = sess.lock().unwrap();
    for segment in clean.split('\n') {
        if segment.trim().is_empty() {
            continue;
        }
        g.total_lines += 1;
        g.last_output_line = Some(segment.to_string());
        g.seq += 1;
        let ev = serde_json::json!({
            "seq": g.seq,
            "at": svc_now_ms(),
            "type": if is_stderr { "stderr" } else { "stdout" },
            "data": {"line": segment},
        });
        g.events.push(ev);
        if g.events.len() > 5000 {
            let excess = g.events.len() - 5000;
            g.events.drain(..excess);
        }
        if g.conversation_id.is_none() && !is_stderr {
            g.conversation_id = cli_extract_conversation(segment);
        }
    }
}

fn cli_extract_conversation(text: &str) -> Option<String> {
    let lower = text.to_lowercase();
    for marker in ["conversation id", "conversation_id", "conversation-id", "session id", "session_id", "session-id"] {
        if let Some(pos) = lower.find(marker) {
            let rest = &text[pos + marker.len()..];
            let token: String = rest
                .chars()
                .skip_while(|c| *c == ' ' || *c == ':' || *c == '=' || *c == '"' || *c == '\'')
                .take_while(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_' || *c == '.')
                .collect();
            if !token.is_empty() {
                return Some(token);
            }
        }
    }
    if let Some(pos) = text.find("sess_") {
        let token: String = text[pos..]
            .chars()
            .take_while(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
            .collect();
        if token.len() > 5 {
            return Some(token);
        }
    }
    None
}

fn cli_spawn_session(
    desc: &CliDesc,
    profile: Option<&Value>,
    argv: &[String],
    cwd: &str,
    system_prompt: Option<String>,
    skills: Vec<String>,
    unresolved: Vec<String>,
    conversation_id: Option<String>,
    max_buffer_lines: usize,
    idle_timeout_ms: i64,
) -> Result<std::sync::Arc<Mutex<CliSessionInner>>, String> {
    let session_id = format!(
        "clb_{}",
        sa_uuid().replace('-', "").chars().take(12).collect::<String>()
    );
    let log_path = cli_log_dir()
        .join(format!("session-{}.log", session_id))
        .to_string_lossy()
        .replace('\\', "/");
    let envs: Vec<(String, String)> = vec![];
    let clear_env = profile
        .and_then(|p| p.get("envAllowList"))
        .map(|v| v.is_array())
        .unwrap_or(false);
    let mut child = if clear_env {
        let mut env_list: Vec<(String, String)> = Vec::new();
        if let Some(p) = profile {
            if let Some(keys) = p.get("envPassthrough").and_then(|v| v.as_array()) {
                for k in keys.iter().filter_map(|v| v.as_str()) {
                    if let Ok(val) = std::env::var(k) {
                        env_list.push((k.to_string(), val));
                    }
                }
            }
        }
        cli_spawn(&desc.binary, argv, cwd, &env_list, true)
    } else {
        cli_spawn(&desc.binary, argv, cwd, &envs, false)
    }
    .map_err(|e| format!("Failed to spawn \"{}\": {}", desc.binary, e))?;
    let pid = child.id();
    let stdin = child.stdin.take();
    let mut stdout = child.stdout.take();
    let mut stderr = child.stderr.take();
    let inner = std::sync::Arc::new(Mutex::new(CliSessionInner {
        session_id: session_id.clone(),
        cli_alias: desc.alias.clone(),
        binary: desc.binary.clone(),
        pid: Some(pid),
        cwd: cwd.to_string(),
        profile_alias: profile.and_then(|p| p.get("alias").and_then(|v| v.as_str())).map(|s| s.to_string()),
        system_prompt,
        skills,
        unresolved_skills: unresolved,
        conversation_id,
        status: "starting".to_string(),
        exit_code: None,
        created_at: svc_now_ms(),
        last_output_at: svc_now_ms(),
        stdout_buffer: String::new(),
        stderr_buffer: String::new(),
        events: Vec::new(),
        seq: 0,
        total_lines: 0,
        last_output_line: None,
        max_buffer_lines,
        idle_timeout_ms,
        detached: false,
        log_path: log_path.clone(),
        stdin,
    }));
    cli_log_append(
        &log_path,
        "meta",
        &format!(
            "cli={} binary={} cwd={}\nargs={}\n---\n",
            desc.alias,
            desc.binary,
            cwd,
            serde_json::to_string(&argv).unwrap_or_default()
        ),
    );
    if let Ok(mut store) = cli_sessions_store().lock() {
        store.insert(session_id.clone(), inner.clone());
    }
    let sess_out = inner.clone();
    std::thread::spawn(move || {
        use std::io::{BufRead, BufReader};
        if let Some(out) = stdout.take() {
            let mut reader = BufReader::new(out);
            let mut chunk = Vec::new();
            loop {
                chunk.clear();
                match reader.read_until(b'\n', &mut chunk) {
                    Ok(0) | Err(_) => break,
                    Ok(_) => {
                        let text = String::from_utf8_lossy(&chunk).into_owned();
                        cli_session_on_chunk(&sess_out, &text, false);
                    }
                }
            }
        }
    });
    let sess_err = inner.clone();
    std::thread::spawn(move || {
        use std::io::{BufRead, BufReader};
        if let Some(out) = stderr.take() {
            let mut reader = BufReader::new(out);
            let mut chunk = Vec::new();
            loop {
                chunk.clear();
                match reader.read_until(b'\n', &mut chunk) {
                    Ok(0) | Err(_) => break,
                    Ok(_) => {
                        let text = String::from_utf8_lossy(&chunk).into_owned();
                        cli_session_on_chunk(&sess_err, &text, true);
                    }
                }
            }
        }
    });
    let sess_wait = inner.clone();
    std::thread::spawn(move || {
        let result = child.wait();
        let mut g = sess_wait.lock().unwrap();
        match result {
            Ok(status) => {
                g.exit_code = status.code().map(|c| c as i64);
                g.status = "exited".to_string();
            }
            Err(_) => {
                g.status = "errored".to_string();
            }
        }
        g.stdin = None;
    });
    // Mark ready shortly after spawn if the process is still alive.
    let sess_ready = inner.clone();
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(300));
        if let Ok(mut g) = sess_ready.lock() {
            if g.status == "starting" {
                g.status = "ready".to_string();
            }
        }
    });
    Ok(inner)
}

fn cli_session_any(id: &str) -> Option<std::sync::Arc<Mutex<CliSessionInner>>> {
    if let Ok(store) = cli_sessions_store().lock() {
        if let Some(s) = store.get(id) {
            return Some(s.clone());
        }
    }
    if let Ok(store) = cli_detached_store().lock() {
        if let Some(s) = store.get(id) {
            return Some(s.clone());
        }
    }
    None
}

fn cli_session_visible(sess: &CliSessionInner, caller_ws: &str) -> bool {
    cli_authorized_cwd(caller_ws, Some(&sess.cwd)).is_ok()
}

fn cli_format_age(ms: i64) -> String {
    if ms < 60_000 {
        format!("{}s", ms / 1000)
    } else if ms < 3_600_000 {
        format!("{}m", ms / 60_000)
    } else {
        format!("{}h", ms / 3_600_000)
    }
}

fn cli_session_send(
    sess: &std::sync::Arc<Mutex<CliSessionInner>>,
    message: &str,
    timeout_ms: i64,
) -> Result<(String, i64, bool, String), String> {
    let (session_id, capture_from, dead) = {
        let g = sess.lock().unwrap();
        (g.session_id.clone(), g.stdout_buffer.len(), g.status == "exited" || g.status == "errored")
    };
    if dead {
        let g = sess.lock().unwrap();
        return Err(format!(
            "Session {} is {} (exit={}).|SESSION_DEAD",
            session_id,
            g.status,
            g.exit_code.map(|c| c.to_string()).unwrap_or_else(|| "?".to_string())
        ));
    }
    {
        let mut g = sess.lock().unwrap();
        g.status = "busy".to_string();
    }
    cli_log_append(
        &sess.lock().unwrap().log_path.clone(),
        "user",
        &format!("\n>>> {}\n", message),
    );
    {
        let mut g = sess.lock().unwrap();
        let Some(stdin) = g.stdin.as_mut() else {
            return Err(format!("Session {} has no writable stdin (process exited or was killed).|SESSION_DEAD", session_id));
        };
        use std::io::Write as _;
        if let Err(e) = writeln!(stdin, "{}", message) {
            g.status = "errored".to_string();
            return Err(format!("Failed to write to session stdin: {}|STDIN_WRITE_FAILED", e));
        }
        let _ = stdin.flush();
    }
    let start = svc_now_ms();
    let deadline = start + timeout_ms;
    let mut last_len = capture_from;
    let mut last_change = svc_now_ms();
    let mut has_output = false;
    loop {
        std::thread::sleep(std::time::Duration::from_millis(50));
        let (len, status) = {
            let g = sess.lock().unwrap();
            (g.stdout_buffer.len(), g.status.clone())
        };
        let now = svc_now_ms();
        if status == "exited" || status == "errored" {
            let g = sess.lock().unwrap();
            let resp = slice_from(&g.stdout_buffer, capture_from).trim().to_string();
            return Ok((resp, now - start, false, status));
        }
        if len != last_len {
            has_output = true;
            last_len = len;
            last_change = now;
        }
        if has_output && now - last_change >= 300 {
            let mut g = sess.lock().unwrap();
            if g.status == "busy" {
                g.status = "ready".to_string();
            }
            let resp = slice_from(&g.stdout_buffer, capture_from).trim().to_string();
            let st = g.status.clone();
            return Ok((resp, now - start, false, st));
        }
        if now >= deadline {
            let g = sess.lock().unwrap();
            let resp = slice_from(&g.stdout_buffer, capture_from).trim().to_string();
            return Ok((resp, now - start, true, g.status.clone()));
        }
    }
}

fn slice_from(s: &str, from: usize) -> String {
    if from >= s.len() {
        return String::new();
    }
    let from = (from..=s.len()).find(|i| s.is_char_boundary(*i)).unwrap_or(s.len());
    s[from..].to_string()
}

fn cli_build_delegate_args(
    desc: &CliDesc,
    profile: Option<&Value>,
    args: &Value,
    cwd: &str,
    is_background: bool,
) -> Result<(Vec<String>, String), String> {
    // Returns (combinedArgs without prompt, composedPrompt).
    let prompt = args.get("prompt").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    let mode = args
        .get("permissionMode")
        .and_then(|v| v.as_str())
        .unwrap_or("accept-edits")
        .to_string();
    let extra_args: Vec<String> = args
        .get("args")
        .and_then(|v| v.as_array())
        .map(|a| a.iter().filter_map(|x| x.as_str().map(|s| s.to_string())).collect())
        .unwrap_or_default();
    let profile_of = |key: &str| -> Option<Value> {
        profile.and_then(|p| p.get(key).cloned())
    };
    let default_flags_raw: Vec<String> = profile_of("defaultArgs")
        .and_then(|v| v.as_array().cloned())
        .map(|a| a.iter().filter_map(|x| x.as_str().map(|s| s.to_string())).collect())
        .unwrap_or_else(|| desc.default_args.clone());
    let default_flags: Vec<String> = if desc.alias == "agy" {
        default_flags_raw
            .into_iter()
            .filter(|f| {
                !matches!(
                    f.as_str(),
                    "--dangerously-skip-permissions" | "--mode" | "accept-edits" | "plan" | "auto"
                )
            })
            .collect()
    } else {
        default_flags_raw
    };
    let auto_flags: Vec<String> = if desc.alias != "agy" {
        vec![]
    } else if mode == "full-auto" {
        vec!["--dangerously-skip-permissions".to_string()]
    } else {
        vec!["--mode".to_string(), mode.clone()]
    };
    let mut base_flags: Vec<String> = Vec::new();
    for f in default_flags.iter().chain(auto_flags.iter()) {
        if !base_flags.contains(f) {
            base_flags.push(f.clone());
        }
    }
    // Skills
    let requested: Vec<String> = args
        .get("skills")
        .and_then(|v| v.as_array())
        .map(|a| a.iter().filter_map(|x| x.as_str().map(|s| s.to_string())).collect())
        .unwrap_or_default();
    let auto_detect = args.get("skillAutoDetect") != Some(&Value::Bool(false));
    let registry = profile_of("skillsRegistry").unwrap_or_else(|| serde_json::json!({}));
    let (skill_paths, _unresolved) = cli_resolve_skills(&requested, &registry, auto_detect, cwd);
    let mut skills_args: Vec<String> = Vec::new();
    if !skill_paths.is_empty() {
        if let Some(skills_arg) = profile_of("skillsArg").and_then(|v| v.as_str().map(|s| s.to_string())) {
            if !skills_arg.is_empty() {
                let repeatable = profile_of("skillsRepeatable") == Some(Value::Bool(true));
                let dir_paths: Vec<String> = skill_paths
                    .iter()
                    .map(|p| {
                        let path = Path::new(p);
                        if path.is_dir() {
                            p.clone()
                        } else {
                            path.parent()
                                .map(|d| d.to_string_lossy().replace('\\', "/"))
                                .unwrap_or_else(|| p.clone())
                        }
                    })
                    .collect();
                let mut seen: Vec<String> = Vec::new();
                let mut uniq: Vec<String> = Vec::new();
                for d in dir_paths {
                    if !seen.contains(&d) {
                        seen.push(d.clone());
                        uniq.push(d);
                    }
                }
                if repeatable {
                    for p in &uniq {
                        skills_args.push(format!("--{}", skills_arg));
                        skills_args.push(p.clone());
                    }
                } else if let Some(first) = uniq.first() {
                    skills_args.push(format!("--{}", skills_arg));
                    skills_args.push(first.clone());
                }
            }
        }
    }
    let system = args.get("system").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let template = profile_of("defaultPromptTemplate")
        .and_then(|v| v.as_str().map(|s| s.to_string()))
        .unwrap_or_else(|| "{system}\n\n{prompt}".to_string());
    let composed = cli_apply_template(&template, &system, &prompt);
    let prompt_sub: Vec<String> = profile_of("promptSubcommand")
        .and_then(|v| v.as_array().cloned())
        .map(|a| a.iter().filter_map(|x| x.as_str().map(|s| s.to_string())).collect())
        .unwrap_or_else(|| desc.prompt_sub.clone());
    let output_flags: Vec<String> = if desc.alias == "agy" && is_background && !extra_args.iter().any(|a| a == "--output-format") {
        vec!["--output-format".to_string(), "stream-json".to_string()]
    } else {
        vec![]
    };
    let mut combined = base_flags;
    combined.extend(skills_args);
    combined.extend(extra_args);
    combined.extend(output_flags);
    combined.extend(prompt_sub);
    Ok((combined, composed))
}

fn cli_format_started(job: &CliJobInner) -> String {
    [
        format!("Started background CLI delegation: {}", job.job_id),
        format!("Status: {}", job.status),
        format!("Completion proof: {}", job.completion_state.as_deref().unwrap_or("unverified")),
        format!("Expected artifacts: {}", if job.expected_artifacts.is_empty() { "(none; exit 0 is not proof)".to_string() } else { job.expected_artifacts.join(", ") }),
        format!("Role profile: {}", job.role_profile.as_deref().unwrap_or("(none)")),
        "Worktree: none (in-place)".to_string(),
        format!("Priority: {}", job.priority),
        format!("Resource class: {}", job.resource_class),
        format!("CLI: {} | PID: {} | Timeout: {}ms", job.cli_alias, job.pid.map(|p| p.to_string()).unwrap_or_else(|| "starting".to_string()), job.timeout_ms),
        format!("Working directory: {}", job.cwd),
        format!("Prompt: {}{}", take_utf16(&job.prompt, 180), if utf16_len(&job.prompt) > 180 { "…" } else { "" }),
        format!("Log: {}", job.log_path),
        String::new(),
        format!("Poll with action=delegate.get, jobId={}.", job.job_id),
        format!("Read the log tail with action=delegate.tail, jobId={}.", job.job_id),
        format!("Cancel with action=delegate.cancel, jobId={}.", job.job_id),
        "Multiple delegate.start jobs can run concurrently (default configured limit: 16, maximum 32; effective slots depend on host resources).".to_string(),
    ]
    .join("\n")
}

pub(crate) fn execute_cli_bridge(req: &TurnRequest, args: &Value) -> (String, bool) {
    let actions = [
        "list", "delegate", "delegate.start", "delegate.jobs", "delegate.get", "delegate.tail",
        "delegate.read", "delegate.cancel", "delegate.claims", "delegate.agents", "delegate.recovery",
        "delegate.slots", "delegate.recover-slot", "delegate.retry", "delegate.health",
        "session.create", "session.send", "session.list", "session.kill", "session.get",
        "session.resume", "session.respond", "session.export", "session.config", "session.tail",
        "session.read", "session.detach", "profile.list", "role.list", "dag.create", "dag.start",
        "dag.get", "dag.list", "dag.cancel", "speculative.run", "consensus.review",
    ];
    let action = args.get("action").and_then(|v| v.as_str()).unwrap_or("").to_string();
    if action.is_empty() {
        return (
            format!("Action parameter is required. Use one of: {}.", actions.join(", ")),
            false,
        );
    }
    if !actions.contains(&action.as_str()) {
        let suggestion = actions
            .iter()
            .find(|a| a.starts_with(&action) || action.starts_with(**a))
            .map(|s| format!(" Use action \"{}\".", s))
            .unwrap_or_default();
        return (
            format!("Unknown action \"{}\".{} Use one of: {}.", action, suggestion, actions.join(", ")),
            false,
        );
    }
    let caller_ws = req.workspace.clone();
    let result: Result<String, String> = (|| {
        match action.as_str() {
            "list" => {
                let all = cli_detect_all();
                let available: Vec<&CliDesc> = all.iter().filter(|d| d.available).collect();
                let missing: Vec<&CliDesc> = all.iter().filter(|d| !d.available).collect();
                let mut lines: Vec<String> = vec![
                    format!("Detected {} of {} known AI CLIs on PATH:", available.len(), all.len()),
                    String::new(),
                ];
                if !available.is_empty() {
                    lines.push("Available:".to_string());
                    for d in &available {
                        lines.push(format!("  • {:<8} {}", d.alias, d.label).replace("•", "•"));
                        lines.push(format!("             binary: {}", d.binary));
                    }
                } else {
                    lines.push("Available: (none)".to_string());
                }
                lines.push(String::new());
                if !missing.is_empty() {
                    lines.push("Not installed:".to_string());
                    for d in &missing {
                        lines.push(format!("  • {:<8} {}", d.alias, d.label));
                        if let Some(hint) = &d.install_hint {
                            lines.push(format!("             {}", hint));
                        }
                    }
                    lines.push(String::new());
                    lines.push("Tip: you can still use cli='custom' with binary='<absolute path>' for any other CLI.".to_string());
                }
                lines.push(String::new());
                lines.push("JSON:".to_string());
                let json_descs: Vec<Value> = all
                    .iter()
                    .map(|d| {
                        serde_json::json!({
                            "alias": d.alias,
                            "label": d.label,
                            "binary": d.binary,
                            "available": d.available,
                            "installHint": d.install_hint,
                        })
                    })
                    .collect();
                lines.push(serde_json::to_string_pretty(&Value::Array(json_descs)).unwrap_or_default());
                Ok(lines.join("\n"))
            }
            "profile.list" => {
                let profiles = cli_profiles();
                let global = cli_global_registry();
                let mut lines: Vec<String> = vec![format!("Loaded {} CLI profile(s):", profiles.len()), String::new()];
                for p in &profiles {
                    let alias = p.get("alias").and_then(|v| v.as_str()).unwrap_or("");
                    lines.push(format!("  • {}", alias));
                    lines.push(format!("      default args:    {}", serde_json::to_string(&p.get("defaultArgs").cloned().unwrap_or(Value::Null)).unwrap_or_default()));
                    lines.push(format!("      resume flag:     {}", p.get("resumeFlag").and_then(|v| v.as_str()).map(|f| format!("--{}", f)).unwrap_or_else(|| "(none)".to_string())));
                    let skills_arg = p.get("skillsArg").and_then(|v| v.as_str()).unwrap_or("");
                    lines.push(format!("      skills:          {}", if skills_arg.is_empty() { "(none)".to_string() } else { format!("--{}{}", skills_arg, if p.get("skillsRepeatable") == Some(&Value::Bool(true)) { " (repeatable)" } else { "" }) }));
                    let registry = p.get("skillsRegistry").and_then(|v| v.as_object()).cloned().unwrap_or_default();
                    let names: Vec<String> = registry.keys().cloned().collect();
                    lines.push(format!("      named skills:    {} ({})", names.len(), if names.is_empty() { "(none)".to_string() } else { names.join(", ") }));
                    lines.push(format!("      auto-detect:     {}", p.get("autoDetect").cloned().unwrap_or(Value::Bool(true))));
                    lines.push(format!("      prompt template: {}", serde_json::to_string(&p.get("defaultPromptTemplate").cloned().unwrap_or(Value::Null)).unwrap_or_default()));
                    lines.push(format!("      interactive:     {}", p.get("interactiveFlag").and_then(|v| v.as_str()).map(|f| if f.len() == 1 { format!("-{}", f) } else { format!("--{}", f) }).unwrap_or_else(|| "(none)".to_string())));
                    lines.push(format!("      env passthrough: {}", serde_json::to_string(&p.get("envPassthrough").cloned().unwrap_or(Value::Null)).unwrap_or_default()));
                }
                lines.push(String::new());
                let global_names: Vec<String> = global.as_object().map(|o| o.keys().cloned().collect()).unwrap_or_default();
                lines.push(format!("Global skill registry: {} named skill(s) ({})", global_names.len(), if global_names.is_empty() { "(none)".to_string() } else { global_names.join(", ") }));
                lines.push(format!("Profile override file: {}/cli-bridge/profiles.json", current_config().config_dir.replace('\\', "/")));
                lines.push(format!("Global skills file:    {}/cli-bridge/skills.json", current_config().config_dir.replace('\\', "/")));
                lines.push(String::new());
                lines.push("Tip: drop a partial profile to override any field (deep-merged on top of defaults).".to_string());
                lines.push("Tip: register a named skill in skills.json to refer to it by name in any session.".to_string());
                Ok(lines.join("\n"))
            }
            "delegate" | "delegate.start" => {
                let is_background = action == "delegate.start" || args.get("wait") == Some(&Value::Bool(false));
                let prompt_raw = args.get("prompt").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
                if prompt_raw.is_empty() {
                    return Ok("Error: 'prompt' is required for action=delegate.".to_string());
                }
                let cli_alias = args.get("cli").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
                if cli_alias.is_empty() {
                    return Ok("Error: 'cli' is required for action=delegate (e.g. cli='agy', cli='codex', cli='claude', cli='custom').".to_string());
                }
                let Some(desc) = cli_resolve_desc(&cli_alias, args.get("binary")) else {
                    return Ok(format!("Error: CLI '{}' is not available. Run action=list to see what's installed.", cli_alias));
                };
                if args.get("args").is_some() {
                    let valid = args
                        .get("args")
                        .and_then(|v| v.as_array())
                        .map(|a| a.iter().all(|x| x.is_string()))
                        .unwrap_or(false);
                    if !valid {
                        return Ok("Error: args must be an array of CLI flag strings.".to_string());
                    }
                }
                let mode = args.get("permissionMode").and_then(|v| v.as_str()).unwrap_or("accept-edits").to_string();
                if !["accept-edits", "plan", "auto", "full-auto"].contains(&mode.as_str()) {
                    return Ok("Error: invalid permissionMode (accept-edits, plan, auto, full-auto).".to_string());
                }
                let extra_check: Vec<String> = args
                    .get("args")
                    .and_then(|v| v.as_array())
                    .map(|a| a.iter().filter_map(|x| x.as_str().map(|s| s.to_string())).collect())
                    .unwrap_or_default();
                if desc.alias == "agy"
                    && extra_check.iter().any(|a| {
                        a == "--dangerously-skip-permissions" || a == "--mode" || a.starts_with("--mode=")
                    })
                {
                    return Ok("Error: AGY permission flags must be selected through permissionMode.".to_string());
                }
                if args.get("expectedArtifacts").is_some() && !is_background {
                    return Ok("Error: expectedArtifacts currently requires action=delegate.start; blocking delegate has no artifact proof gate.".to_string());
                }
                let mut timeout_ms: i64 = if is_background { 3_600_000 } else { 300_000 };
                if let Some(tv) = args.get("timeoutMs").filter(|v| !v.is_null()) {
                    match tv.as_f64() {
                        Some(n) if n >= 1000.0 && n <= 43_200_000.0 => timeout_ms = n as i64,
                        _ => {
                            return Ok("Error: timeoutMs must be between 1000 and 43200000 (12 hours). Use action=delegate.start for long-running work that can be polled without keeping the MCP request open.".to_string())
                        }
                    }
                }
                if args.get("acceptanceContract").is_some()
                    && !args.get("acceptanceContract").unwrap().is_object()
                {
                    return Ok("Error: invalid acceptanceContract: acceptanceContract must be an object.".to_string());
                }
                let delegate_cwd = cli_authorized_cwd(&caller_ws, args.get("cwd").and_then(|v| v.as_str()))?;
                let workspace_root = cli_canonical_ws(&caller_ws)?;
                let profile = cli_profile(&desc.alias);
                let (combined_args, mut composed_prompt) =
                    cli_build_delegate_args(&desc, profile.as_ref(), args, &delegate_cwd, is_background)?;
                if let Some(role_id) = args.get("role").and_then(|v| v.as_str()) {
                    if let Some(role_instr) = cli_builtin_role_instructions(role_id) {
                        composed_prompt = format!("{role_instr}\n\n{composed_prompt}");
                    }
                }
                if is_background {
                    let priority: i64 = match args.get("priority") {
                        Some(Value::String(s)) => match s.as_str() {
                            "critical" => 100,
                            "high" => 75,
                            "normal" => 50,
                            "low" => 25,
                            _ => 50,
                        },
                        Some(v) => {
                            let n = v.as_f64().unwrap_or(50.0);
                            if n >= 80.0 { 100 } else if n >= 60.0 { 75 } else if n >= 30.0 { 50 } else { 25 }
                        }
                        None => 50,
                    };
                    let resource_class = args
                        .get("resourceClass")
                        .and_then(|v| v.as_str())
                        .unwrap_or("normal")
                        .to_string();
                    let expected_artifacts: Vec<String> = args
                        .get("expectedArtifacts")
                        .and_then(|v| v.as_array())
                        .map(|a| a.iter().filter_map(|x| x.as_str().map(|s| s.to_string())).collect())
                        .unwrap_or_default();
                    let idem = args
                        .get("idempotencyKey")
                        .and_then(|v| v.as_str())
                        .map(|s| s.to_string());
                    let mut argv_all = combined_args.clone();
                    argv_all.push(composed_prompt.clone());
                    let expected_for_spawn = expected_artifacts.clone();
                    match cli_spawn_job(
                        &desc,
                        &composed_prompt,
                        &argv_all,
                        &delegate_cwd,
                        &workspace_root,
                        timeout_ms,
                        args.get("role").and_then(|v| v.as_str()).map(|s| s.to_string()),
                        priority,
                        &resource_class,
                        expected_for_spawn,
                        idem,
                    ) {
                        Ok(job) => {
                            let g = job.lock().unwrap();
                            Ok(cli_format_started(&g))
                        }
                        Err(e) if e.starts_with("__EXISTING_JOB__") => {
                            let jid = e.trim_start_matches("__EXISTING_JOB__").to_string();
                            let job = cli_jobs_store().lock().unwrap().get(&jid).cloned();
                            match job {
                                Some(j) => {
                                    let g = j.lock().unwrap();
                                    Ok(cli_format_started(&g))
                                }
                                None => Err(e),
                            }
                        }
                        Err(e) => Err(e),
                    }
                } else {
                    // Synchronous delegate.
                    let started = svc_now_ms();
                    let log_path = cli_log_dir()
                        .join(format!(
                            "delegate-{}-{}.log",
                            started,
                            sa_uuid().replace('-', "").chars().take(6).collect::<String>()
                        ))
                        .to_string_lossy()
                        .replace('\\', "/");
                    let _ = std::fs::write(&log_path, "");
                    cli_log_append(&log_path, "meta", &format!("cli={} binary={}\n", desc.alias, desc.binary));
                    cli_log_append(&log_path, "meta", &format!("{}\n---\n", cli_summarized_prompt(&composed_prompt)));
                    let mut argv_all = combined_args.clone();
                    argv_all.push(composed_prompt.clone());
                    let mut child = match cli_spawn(&desc.binary, &argv_all, &delegate_cwd, &[], false) {
                        Ok(c) => c,
                        Err(e) => {
                            return Ok(format!(
                                "Delegated to {} (exit=-1, {}ms)\nPrompt ({} chars): {}\n\nOutput:\n(no stdout)\n\nStderr:\n{}\n\nFull log: {}",
                                desc.alias,
                                svc_now_ms() - started,
                                utf16_len(&composed_prompt),
                                take_utf16(&composed_prompt, 200),
                                cli_clean(&e.to_string()),
                                log_path
                            ));
                        }
                    };
                    if let Some(mut stdin) = child.stdin.take() {
                        use std::io::Write as _;
                        let p = composed_prompt.clone();
                        std::thread::spawn(move || {
                            let _ = stdin.write_all(p.as_bytes());
                        });
                    }
                    let collected = std::sync::Arc::new(Mutex::new((String::new(), 0usize)));
                    let mut handles = Vec::new();
                    let mut streams: Vec<std::process::ChildStdout> = Vec::new();
                    let mut errstreams: Vec<std::process::ChildStderr> = Vec::new();
                    if let Some(out) = child.stdout.take() {
                        streams.push(out);
                    }
                    if let Some(out) = child.stderr.take() {
                        errstreams.push(out);
                    }
                    for out in streams {
                        let coll = collected.clone();
                        let lp = log_path.clone();
                        handles.push(std::thread::spawn(move || {
                            use std::io::{BufRead, BufReader};
                            let mut reader = BufReader::new(out);
                            let mut line = Vec::new();
                            loop {
                                line.clear();
                                match reader.read_until(b'\n', &mut line) {
                                    Ok(0) | Err(_) => break,
                                    Ok(_) => {
                                        let text = cli_clean(&String::from_utf8_lossy(&line));
                                        let mut g = coll.lock().unwrap();
                                        g.1 += utf16_len(&text);
                                        g.0.push_str(&text);
                                        if g.0.len() > 24_000 {
                                            let cut = g.0.len() - 24_000;
                                            let cut = (cut..=g.0.len()).find(|i| g.0.is_char_boundary(*i)).unwrap_or(g.0.len());
                                            g.0.drain(..cut);
                                        }
                                        drop(g);
                                        cli_log_append(&lp, "stdout", &text);
                                    }
                                }
                            }
                        }));
                    }
                    for out in errstreams {
                        let coll = collected.clone();
                        let lp = log_path.clone();
                        handles.push(std::thread::spawn(move || {
                            use std::io::{BufRead, BufReader};
                            let mut reader = BufReader::new(out);
                            let mut line = Vec::new();
                            loop {
                                line.clear();
                                match reader.read_until(b'\n', &mut line) {
                                    Ok(0) | Err(_) => break,
                                    Ok(_) => {
                                        let text = cli_clean(&String::from_utf8_lossy(&line));
                                        let mut g = coll.lock().unwrap();
                                        g.1 += utf16_len(&text);
                                        g.0.push_str(&text);
                                        if g.0.len() > 24_000 {
                                            let cut = g.0.len() - 24_000;
                                            let cut = (cut..=g.0.len()).find(|i| g.0.is_char_boundary(*i)).unwrap_or(g.0.len());
                                            g.0.drain(..cut);
                                        }
                                        drop(g);
                                        cli_log_append(&lp, "stderr", &text);
                                    }
                                }
                            }
                        }));
                    }
                    let deadline = std::time::Instant::now() + std::time::Duration::from_millis(timeout_ms.max(1) as u64);
                    let mut timed_out = false;
                    let child_pid = child.id();
                    let wait_result = loop {
                        match child.try_wait() {
                            Ok(Some(status)) => break Ok(status),
                            Ok(None) => {
                                if std::time::Instant::now() >= deadline {
                                    timed_out = true;
                                    cli_kill_pid(child_pid);
                                    std::thread::sleep(std::time::Duration::from_millis(100));
                                    match child.try_wait() {
                                        Ok(Some(status)) => break Ok(status),
                                        Ok(None) => {
                                            let _ = child.kill();
                                            break child.wait();
                                        }
                                        Err(e) => break Err(e),
                                    }
                                }
                                std::thread::sleep(std::time::Duration::from_millis(15));
                            }
                            Err(e) => break Err(e),
                        }
                    };
                    for h in handles {
                        let _ = h.join();
                    }
                    let duration = svc_now_ms() - started;
                    let (tail, chars) = collected.lock().unwrap().clone();
                    let preview = if chars > utf16_len(&tail) {
                        format!("[Earlier CLI output omitted from preview; full log saved at: {}]\n{}", log_path, tail.trim())
                    } else {
                        tail.trim().to_string()
                    };
                    cli_log_append(&log_path, "exit", &format!("code={} duration={}ms timedOut={}", wait_result.as_ref().map(|s| s.code().map(|c| c.to_string()).unwrap_or_else(|| "?".to_string())).unwrap_or_else(|_| "?".to_string()), duration, timed_out));
                    let exit_code_str = match &wait_result {
                        Ok(s) => s.code().map(|c| c.to_string()).unwrap_or_else(|| "?".to_string()),
                        Err(_) => "-1".to_string(),
                    };
                    let mut lines: Vec<String> = vec![
                        format!("Delegated to {} (exit={}, {}ms{})", desc.alias, exit_code_str, duration, if timed_out { ", TIMED OUT" } else { "" }),
                    ];
                    if !combined_args.is_empty() {
                        lines.push(format!("Extra args: {}", serde_json::to_string(&combined_args).unwrap_or_default()));
                    }
                    lines.push(format!(
                        "Prompt ({} chars): {}{}",
                        utf16_len(&composed_prompt),
                        take_utf16(&composed_prompt, 200),
                        if utf16_len(&composed_prompt) > 200 { "…" } else { "" }
                    ));
                    lines.push(String::new());
                    lines.push("Output:".to_string());
                    lines.push(if preview.is_empty() { "(no stdout)".to_string() } else { preview });
                    lines.push(String::new());
                    lines.push(format!("Full log: {}", log_path));
                    Ok(lines.join("\n"))
                }
            }
            "delegate.jobs" => {
                let jobs: Vec<std::sync::Arc<Mutex<CliJobInner>>> = {
                    let store = cli_jobs_store().lock().unwrap();
                    let mut v: Vec<_> = store.values().cloned().collect();
                    v.sort_by_key(|j| j.lock().unwrap().started_at);
                    v
                };
                let visible: Vec<_> = jobs
                    .into_iter()
                    .filter(|j| cli_job_visible(&j.lock().unwrap(), &caller_ws))
                    .collect();
                if visible.is_empty() {
                    return Ok("No CLI Bridge background delegation jobs yet.".to_string());
                }
                let mut lines = vec![format!("CLI Bridge background jobs ({} retained):", visible.len())];
                for job in &visible {
                    let g = job.lock().unwrap();
                    let duration = g.duration_ms.unwrap_or(svc_now_ms() - g.started_at);
                    lines.push(format!(
                        "- {} | outcome={} | process={} | proof={} | cli={} | pid={} | exit={} | duration={}ms",
                        g.job_id,
                        cli_task_outcome(&g),
                        g.status,
                        g.completion_state.as_deref().unwrap_or("unverified"),
                        g.cli_alias,
                        g.pid.map(|p| p.to_string()).unwrap_or_else(|| "-".to_string()),
                        g.exit_code.map(|c| c.to_string()).unwrap_or_else(|| "-".to_string()),
                        duration
                    ));
                    lines.push(format!("  cwd: {}", g.cwd));
                    lines.push(format!("  log: {}", g.log_path));
                }
                Ok(lines.join("\n"))
            }
            "delegate.get" => {
                let job_id = args.get("jobId").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
                if job_id.is_empty() {
                    return Ok("Error: 'jobId' is required for action=delegate.get.".to_string());
                }
                let job = cli_jobs_store().lock().unwrap().get(&job_id).cloned();
                let Some(job) = job else {
                    return Ok("Error: delegation job not found in the authorized workspace.".to_string());
                };
                let g = job.lock().unwrap();
                if !cli_job_visible(&g, &caller_ws) {
                    return Ok("Error: delegation job not found in the authorized workspace.".to_string());
                }
                let duration = g.duration_ms.unwrap_or(svc_now_ms() - g.started_at);
                let unified = if g.status == "succeeded" { "completed" } else if g.done { "failed" } else { "running" };
                let mut lines: Vec<String> = vec![
                    format!("CLI Bridge job: {}", g.job_id),
                    format!("Status: {}", g.status),
                    format!("Task outcome: {}", cli_task_outcome(&g)),
                    format!("Process status: {}", g.status),
                    format!("Unified channel status: {}", unified),
                    format!("Completion proof: {}", g.completion_state.as_deref().unwrap_or("unverified")),
                    format!("Role profile: {}", g.role_profile.as_deref().unwrap_or("(none)")),
                    "Worktree: none (in-place)".to_string(),
                    format!("Priority: {}", g.priority),
                    format!("Resource class: {}", g.resource_class),
                    "Acceptance contract: (none)".to_string(),
                    "Verification state: (none)".to_string(),
                    "Artifact evidence: (none)".to_string(),
                    format!("CLI: {} | PID: {} | Exit: {}", g.cli_alias, g.pid.map(|p| p.to_string()).unwrap_or_else(|| "-".to_string()), g.exit_code.map(|c| c.to_string()).unwrap_or_else(|| "-".to_string())),
                    "Capacity slot: unknown".to_string(),
                    format!("Idempotency key: {}", g.idempotency_key.as_deref().unwrap_or("(none)")),
                    format!("Started: {}", ms_to_iso8601(g.started_at)),
                    format!("Duration: {}ms{}", duration, if g.timed_out { " (timed out)" } else { "" }),
                    format!("Timeout: {}ms", g.timeout_ms),
                    format!("Output bytes: {}", g.output_bytes),
                    "Current stage: (no structured progress yet)".to_string(),
                    "Active AGY tool: (none)".to_string(),
                    "Active tool age: n/a".to_string(),
                    "Progress events: 0".to_string(),
                    "Last progress: (none)".to_string(),
                    "Bridge heartbeat: (not recorded)".to_string(),
                    "Heartbeat age: unknown".to_string(),
                    "Last CLI output: (no output yet)".to_string(),
                    format!("Silent for: {}ms", svc_now_ms() - g.started_at),
                    format!("Working directory: {}", g.cwd),
                    format!("Log: {}", g.log_path),
                ];
                if let Some(err) = &g.error {
                    lines.push(format!("Error: {}", err));
                }
                lines.push(String::new());
                lines.push("Recent output:".to_string());
                let preview = cli_job_preview(&g);
                lines.push(if preview.trim().is_empty() { "(no output captured yet; use action=delegate.tail to read the log file)".to_string() } else { preview });
                Ok(lines.join("\n"))
            }
            "delegate.tail" => {
                let job_id = args.get("jobId").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
                if job_id.is_empty() {
                    return Ok("Error: 'jobId' is required for action=delegate.tail.".to_string());
                }
                let job = cli_jobs_store().lock().unwrap().get(&job_id).cloned();
                let Some(job) = job else {
                    return Ok("Error: delegation job not found in the authorized workspace.".to_string());
                };
                let g = job.lock().unwrap();
                if !cli_job_visible(&g, &caller_ws) {
                    return Ok("Error: delegation job not found in the authorized workspace.".to_string());
                }
                let limit = args.get("tailLimit").and_then(|v| v.as_f64()).unwrap_or(200.0) as usize;
                let text = std::fs::read_to_string(&g.log_path).unwrap_or_default();
                let cleaned = cli_clean(&text);
                let tail_text: String = cleaned
                    .lines()
                    .rev()
                    .take(limit.max(1).min(2000))
                    .collect::<Vec<_>>()
                    .into_iter()
                    .rev()
                    .collect::<Vec<_>>()
                    .join("\n");
                let bounded = tail_text.len() > 24_000;
                let preview = if bounded {
                    tail_text[tail_text.len() - 24_000..].to_string()
                } else {
                    tail_text
                };
                let mut lines: Vec<String> = vec![
                    format!("CLI Bridge job {} | status={} | proof={} | exit={}", g.job_id, g.status, g.completion_state.as_deref().unwrap_or("unverified"), g.exit_code.map(|c| c.to_string()).unwrap_or_else(|| "-".to_string())),
                    format!("Log: {}", g.log_path),
                ];
                if bounded {
                    lines.push(format!("Tail preview capped. Recover the full log with action=delegate.read, jobId={}, offsetBytes=0; repeat using nextOffsetBytes.", g.job_id));
                }
                lines.push(String::new());
                lines.push(preview);
                Ok(lines.join("\n"))
            }
            "delegate.read" | "session.read" => {
                let is_delegate = action == "delegate.read";
                let id = args
                    .get(if is_delegate { "jobId" } else { "sessionId" })
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .trim()
                    .to_string();
                if id.is_empty() {
                    return Ok(format!("Error: {} required.", if is_delegate { "jobId" } else { "sessionId" }));
                }
                let (log_path, status_line_id) = if is_delegate {
                    let job = cli_jobs_store().lock().unwrap().get(&id).cloned();
                    let Some(job) = job else {
                        return Ok("Error: log not found in authorized workspace.".to_string());
                    };
                    let g = job.lock().unwrap();
                    if !cli_job_visible(&g, &caller_ws) {
                        return Ok("Error: log not found in authorized workspace.".to_string());
                    }
                    (g.log_path.clone(), id.clone())
                } else {
                    let Some(sess) = cli_session_any(&id) else {
                        return Ok("Error: log not found in authorized workspace.".to_string());
                    };
                    let g = sess.lock().unwrap();
                    if !cli_session_visible(&g, &caller_ws) {
                        return Ok("Error: log not found in authorized workspace.".to_string());
                    }
                    (g.log_path.clone(), id.clone())
                };
                let offset = args.get("offsetBytes").and_then(|v| v.as_f64()).unwrap_or(0.0);
                if offset < 0.0 || offset.fract() != 0.0 {
                    return Err("offsetBytes must be a non-negative integer.".to_string());
                }
                let max_bytes_f = args.get("maxBytes").and_then(|v| v.as_f64()).unwrap_or(12000.0);
                if max_bytes_f < 256.0 {
                    return Err("maxBytes must be at least 256.".to_string());
                }
                let offset = offset as usize;
                let max_bytes = (max_bytes_f as usize).min(32_000);
                let data = std::fs::read(&log_path).unwrap_or_default();
                let total = data.len();
                let start = offset.min(total);
                let count = max_bytes.min(total - start);
                let page = cli_clean(&String::from_utf8_lossy(&data[start..start + count]));
                let next = start + count;
                Ok([
                    format!("CLI Bridge {} {}", if is_delegate { "delegate" } else { "session" }, status_line_id),
                    format!("Bytes: {}-{} / {}", start, next, total),
                    format!("Has more: {}", next < total),
                    format!("Next offsetBytes: {}", next),
                    String::new(),
                    page,
                ]
                .join("\n"))
            }
            "delegate.cancel" => {
                let job_id = args.get("jobId").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
                if job_id.is_empty() {
                    return Ok("Error: 'jobId' is required for action=delegate.cancel.".to_string());
                }
                let job = cli_jobs_store().lock().unwrap().get(&job_id).cloned();
                let Some(job) = job else {
                    return Ok("Error: delegation job not found in the authorized workspace.".to_string());
                };
                let (msg, status) = {
                    let mut g = job.lock().unwrap();
                    if !cli_job_visible(&g, &caller_ws) {
                        return Ok("Error: delegation job not found in the authorized workspace.".to_string());
                    }
                    if g.done {
                        (format!("Job {} already finished (status={}).", g.job_id, g.status), g.status.clone())
                    } else {
                        g.cancel_requested = true;
                        let pid = g.pid.unwrap_or(0);
                        drop(g);
                        cli_kill_pid(pid);
                        (format!("Cancellation requested for job {}.", job_id), "cancelling".to_string())
                    }
                };
                Ok(format!("{}\nCurrent status: {}", msg, status))
            }
            "delegate.claims" => {
                let selected_cwd = cli_authorized_cwd(&caller_ws, args.get("cwd").and_then(|v| v.as_str()))?;
                let files: Vec<String> = args
                    .get("expectedArtifacts")
                    .and_then(|v| v.as_array())
                    .map(|a| a.iter().filter_map(|x| x.as_str().map(|s| s.to_string())).collect())
                    .unwrap_or_default();
                if files.is_empty() || files.len() > 12 {
                    return Ok("Error: expectedArtifacts (1-12 relative paths) is required for delegate.claims.".to_string());
                }
                let mut lines = vec!["CLI Bridge output claims (read-only; never auto-recovered):".to_string()];
                for rel in &files {
                    let running_job = {
                        let store = cli_jobs_store().lock().unwrap();
                        store.values().find_map(|j| {
                            let g = j.lock().unwrap();
                            if !g.done && g.expected_artifacts.iter().any(|e| e == rel) {
                                Some((g.job_id.clone(), g.pid))
                            } else {
                                None
                            }
                        })
                    };
                    match running_job {
                        Some((jid, pid)) => lines.push(format!(
                            "- {} | LOCKED | job={} | ownerPid={} | manual recovery requires confirming all child writers stopped",
                            rel, jid, pid.map(|p| p.to_string()).unwrap_or_else(|| "unknown".to_string())
                        )),
                        None => lines.push(format!("- {} | available", rel)),
                    }
                }
                let _ = selected_cwd;
                Ok(lines.join("\n"))
            }
            "delegate.agents" => {
                let contains = cli_jobs_store().lock().unwrap().values().cloned().collect::<Vec<_>>();
                let visible: Vec<_> = contains
                    .into_iter()
                    .filter(|j| cli_job_visible(&j.lock().unwrap(), &caller_ws))
                    .collect();
                if visible.is_empty() {
                    return Ok("No CLI Bridge background delegation jobs yet.".to_string());
                }
                let mut by_agent: std::collections::HashMap<String, Vec<String>> = std::collections::HashMap::new();
                for job in &visible {
                    let g = job.lock().unwrap();
                    by_agent
                        .entry(format!("{}/{}", g.workspace_root, g.cli_alias))
                        .or_default()
                        .push(format!("{} ({})", g.job_id, g.status));
                }
                let mut lines = vec![format!("CLI Bridge agents ({} job(s)):", visible.len())];
                for (key, jobs) in &by_agent {
                    lines.push(format!("- {}: {} job(s): {}", key, jobs.len(), jobs.join(", ")));
                }
                Ok(lines.join("\n"))
            }
            "delegate.recovery" => {
                let job_id = args.get("jobId").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
                if job_id.is_empty() {
                    return Ok("Error: 'jobId' is required for action=delegate.recovery.".to_string());
                }
                let job = cli_jobs_store().lock().unwrap().get(&job_id).cloned();
                let Some(job) = job else {
                    return Ok("Error: delegation job not found in the authorized workspace.".to_string());
                };
                let g = job.lock().unwrap();
                if !cli_job_visible(&g, &caller_ws) {
                    return Ok("Error: delegation job not found in the authorized workspace.".to_string());
                }
                let owner_pid = std::process::id();
                let assessment = if g.done {
                    "terminal: recorded process already finished; no recovery action is available."
                } else {
                    "running: child process is tracked in-process; inspect with delegate.get before any manual action."
                };
                Ok([
                    format!("CLI Bridge recovery inspection (read-only): {}", job_id),
                    format!("Stored status: {}", g.status),
                    format!("Assessment: {}", assessment),
                    format!("SuperAgent owner PID: {} (current_process)", owner_pid),
                    format!("CLI child PID: {} ({})", g.pid.map(|p| p.to_string()).unwrap_or_else(|| "unknown".to_string()), if g.pid.is_some() { "recorded" } else { "unknown" }),
                    "Owner process start identity: unknown".to_string(),
                    "CLI child start identity: unknown".to_string(),
                    "Manual review: not indicated by this assessment".to_string(),
                    "PID presence does not establish original process identity. Do not auto-kill, reattach, or unlock based on this report.".to_string(),
                ]
                .join("\n"))
            }
            "delegate.slots" | "delegate.health" => {
                let limit: usize = std::env::var("SUPERAGENT_CLI_BRIDGE_MAX_JOBS")
                    .ok()
                    .and_then(|v| v.trim().parse::<usize>().ok())
                    .unwrap_or(16)
                    .min(32);
                let (running, total) = {
                    let store = cli_jobs_store().lock().unwrap();
                    (
                        store.values().filter(|j| !j.lock().unwrap().done).count(),
                        store.len(),
                    )
                };
                Ok(format!(
                    "CLI Bridge capacity: {} running job(s) of {} retained; effective limit {} (max 32).\nFree slots: {}",
                    running,
                    total,
                    limit,
                    limit.saturating_sub(running)
                ))
            }
            "session.create" => {
                let cli_alias = args.get("cli").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
                if cli_alias.is_empty() {
                    return Ok("Error: 'cli' is required for action=session.create.".to_string());
                }
                let Some(desc) = cli_resolve_desc(&cli_alias, args.get("binary")) else {
                    return Ok(format!("Error: CLI '{}' is not available. Run action=list to see what's installed.", cli_alias));
                };
                if args.get("args").is_some() {
                    let valid = args
                        .get("args")
                        .and_then(|v| v.as_array())
                        .map(|a| a.iter().all(|x| x.is_string()))
                        .unwrap_or(false);
                    if !valid {
                        return Ok("Error: session args must be an array of strings.".to_string());
                    }
                }
                let mode = args.get("permissionMode").and_then(|v| v.as_str()).unwrap_or("accept-edits").to_string();
                if !["accept-edits", "plan", "auto", "full-auto"].contains(&mode.as_str()) {
                    return Ok("Error: invalid permissionMode.".to_string());
                }
                let extra: Vec<String> = args
                    .get("args")
                    .and_then(|v| v.as_array())
                    .map(|a| a.iter().filter_map(|x| x.as_str().map(|s| s.to_string())).collect())
                    .unwrap_or_default();
                if desc.alias == "agy"
                    && extra.iter().any(|a| a == "--dangerously-skip-permissions" || a == "--mode" || a.starts_with("--mode="))
                {
                    return Ok("Error: AGY permission flags must be selected through permissionMode.".to_string());
                }
                let session_cwd = cli_authorized_cwd(&caller_ws, args.get("cwd").and_then(|v| v.as_str()))?;
                let profile = cli_profile(&desc.alias);
                let requested: Vec<String> = args
                    .get("skills")
                    .and_then(|v| v.as_array())
                    .map(|a| a.iter().filter_map(|x| x.as_str().map(|s| s.to_string())).collect())
                    .unwrap_or_default();
                let auto_detect = args.get("skillAutoDetect") != Some(&Value::Bool(false));
                let registry = profile
                    .as_ref()
                    .and_then(|p| p.get("skillsRegistry").cloned())
                    .unwrap_or_else(|| serde_json::json!({}));
                let (skill_paths, unresolved) = cli_resolve_skills(&requested, &registry, auto_detect, &session_cwd);
                let interactive = args.get("interactive") == Some(&Value::Bool(true));
                let mut argv: Vec<String> = Vec::new();
                if let Some(p) = &profile {
                    if let Some(da) = p.get("defaultArgs").and_then(|v| v.as_array()) {
                        for a in da.iter().filter_map(|x| x.as_str()) {
                            argv.push(a.to_string());
                        }
                    }
                    if interactive {
                        if let Some(flag) = p.get("interactiveFlag").and_then(|v| v.as_str()) {
                            if !flag.is_empty() {
                                argv.push(if flag.len() == 1 {
                                    format!("-{}", flag)
                                } else {
                                    format!("--{}", flag)
                                });
                            }
                        }
                    }
                    let skills_arg = p.get("skillsArg").and_then(|v| v.as_str()).unwrap_or("");
                    if !skills_arg.is_empty() && !skill_paths.is_empty() {
                        if p.get("skillsRepeatable") == Some(&Value::Bool(true)) {
                            for s in &skill_paths {
                                argv.push(format!("--{}", skills_arg));
                                argv.push(s.clone());
                            }
                        } else {
                            argv.push(format!("--{}", skills_arg));
                            argv.push(skill_paths[0].clone());
                        }
                    }
                }
                argv.extend(extra.clone());
                if desc.alias == "agy" {
                    argv.retain(|a| a != "--dangerously-skip-permissions" && a != "--mode" && !a.starts_with("--mode="));
                    if mode == "full-auto" {
                        argv.insert(0, "--dangerously-skip-permissions".to_string());
                    } else {
                        argv.insert(0, "--mode".to_string());
                        argv.insert(1, mode.clone());
                    }
                }
                // env overrides are applied by inheriting the process env in
                // cli_spawn (profile allow-lists are approximated).
                let max_buffer_lines: usize = match args.get("maxBufferLines").and_then(|v| v.as_f64()) {
                    Some(n) if n > 0.0 => (n as usize).min(10_000),
                    _ => 2000,
                };
                let idle_timeout_ms: i64 = match args.get("idleTimeoutMs").and_then(|v| v.as_f64()) {
                    Some(n) if n >= 0.0 => n as i64,
                    _ => 1_800_000,
                };
                let system_prompt = args.get("system").and_then(|v| v.as_str()).map(|s| s.to_string());
                let conversation_id = args
                    .get("conversationId")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string());
                let initial_message = args
                    .get("initialMessage")
                    .and_then(|v| v.as_str())
                    .or_else(|| args.get("message").and_then(|v| v.as_str()))
                    .map(|s| s.to_string());
                let auto_send = args.get("autoSendInitial") != Some(&Value::Bool(false)) && initial_message.is_some();
                match cli_spawn_session(
                    &desc,
                    profile.as_ref(),
                    &argv,
                    &session_cwd,
                    system_prompt.clone(),
                    skill_paths.clone(),
                    unresolved.clone(),
                    conversation_id,
                    max_buffer_lines,
                    idle_timeout_ms,
                ) {
                    Ok(sess) => {
                        let (session_id, pid_s, status_s, profile_alias, log_path, skills_json, unresolved_s) = {
                            let g = sess.lock().unwrap();
                            (
                                g.session_id.clone(),
                                g.pid.map(|p| p.to_string()).unwrap_or_else(|| "?".to_string()),
                                g.status.clone(),
                                g.profile_alias.clone(),
                                g.log_path.clone(),
                                serde_json::to_string(&g.skills).unwrap_or_else(|_| "[]".to_string()),
                                g.unresolved_skills.clone(),
                            )
                        };
                        if auto_send {
                            if let Some(initial) = initial_message.clone() {
                                let sess2 = sess.clone();
                                let profile_tpl = profile
                                    .as_ref()
                                    .and_then(|p| p.get("defaultPromptTemplate").and_then(|v| v.as_str()).map(|s| s.to_string()))
                                    .unwrap_or_else(|| "{system}\n\n{prompt}".to_string());
                                let sys = system_prompt.clone().unwrap_or_default();
                                std::thread::spawn(move || {
                                    std::thread::sleep(std::time::Duration::from_millis(400));
                                    let composed = cli_apply_template(&profile_tpl, &sys, &initial);
                                    let _ = cli_session_send(&sess2, &composed, 120_000);
                                });
                            }
                        }
                        let mut lines: Vec<String> = vec![
                            format!("Session created: {}", session_id),
                            format!("  cli:        {}", desc.alias),
                            format!("  binary:     {}", desc.binary),
                            format!("  pid:        {}", pid_s),
                            format!("  status:     {}", status_s),
                            format!("  profile:    {}", profile_alias.as_deref().unwrap_or("(none)")),
                            format!("  cwd:        {}", session_cwd),
                            format!("  skills:     {}", skills_json),
                            format!(
                                "  system:     {}",
                                match &system_prompt {
                                    Some(s) => format!("({} chars; redacted)", utf16_len(s)),
                                    None => "(none)".to_string(),
                                }
                            ),
                            format!("  log:        {}", log_path),
                        ];
                        if !unresolved_s.is_empty() {
                            lines.push(String::new());
                            lines.push(format!("⚠ Unresolved skill names: {}", unresolved_s.join(", ")));
                            lines.push("  (Not in the profile's skillsRegistry or ~/.superagent-r/cli-bridge/skills.json.".to_string());
                        }
                        lines.push(String::new());
                        lines.push("Use action=session.send to send messages, action=session.respond to answer prompts,".to_string());
                        lines.push("action=session.export to dump state, action=session.kill to terminate.".to_string());
                        if let Some(p) = &profile {
                            lines.push(String::new());
                            lines.push("Profile hints:".to_string());
                            lines.push(format!("  default args:    {}", serde_json::to_string(&p.get("defaultArgs").cloned().unwrap_or(Value::Null)).unwrap_or_default()));
                            let sa = p.get("skillsArg").and_then(|v| v.as_str()).unwrap_or("");
                            lines.push(format!("  skills arg:      {}", if sa.is_empty() { "(none)".to_string() } else { format!("--{}{}", sa, if p.get("skillsRepeatable") == Some(&Value::Bool(true)) { " (repeatable)" } else { "" }) }));
                            lines.push(format!("  resume flag:     {}", p.get("resumeFlag").and_then(|v| v.as_str()).map(|f| format!("--{}", f)).unwrap_or_else(|| "(none)".to_string())));
                            lines.push(format!("  interactive:     {}", p.get("interactiveFlag").and_then(|v| v.as_str()).map(|f| if f.len() == 1 { format!("-{}", f) } else { format!("--{}", f) }).unwrap_or_else(|| "(none)".to_string())));
                            lines.push(format!("  prompt template: {}", serde_json::to_string(&p.get("defaultPromptTemplate").cloned().unwrap_or(Value::Null)).unwrap_or_default()));
                            lines.push(format!("  auto-detect:     {}", p.get("autoDetect").cloned().unwrap_or(Value::Bool(true))));
                        }
                        if let Some(initial) = &initial_message {
                            lines.push(String::new());
                            lines.push(format!(
                                "Note: initial 'message' ({} chars) is recorded. v1.5.17 will {}auto-send it to the CLI as soon as the session becomes ready (using the profile's defaultPromptTemplate).",
                                utf16_len(initial),
                                if auto_send { "" } else { "NOT " }
                            ));
                        }
                        Ok(lines.join("\n"))
                    }
                    Err(e) => Err(e),
                }
            }
            "session.send" | "session.respond" => {
                let is_send = action == "session.send";
                let session_id = args.get("sessionId").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
                if session_id.is_empty() {
                    return Ok(format!("Error: 'sessionId' is required for action={}.", action));
                }
                let message = if is_send {
                    args.get("message").and_then(|v| v.as_str()).unwrap_or("").to_string()
                } else {
                    args.get("answer").and_then(|v| v.as_str()).unwrap_or("").to_string()
                };
                if message.is_empty() {
                    return Ok(format!(
                        "Error: '{}' is required for action={}.",
                        if is_send { "message" } else { "answer" },
                        action
                    ));
                }
                let Some(sess) = cli_session_any(&session_id) else {
                    return Ok(format!("Error: Session {} not found. (SESSION_NOT_FOUND)", session_id));
                };
                {
                    let g = sess.lock().unwrap();
                    if !cli_session_visible(&g, &caller_ws) {
                        return Ok("Error: CLI Bridge session not found in the authorized workspace.".to_string());
                    }
                    let detached = g.detached;
                    drop(g);
                    if detached {
                        return Ok(format!("Error: Session {} not found. (SESSION_NOT_FOUND)", session_id));
                    }
                }
                let composed = if is_send {
                    let sys = sess.lock().unwrap().system_prompt.clone();
                    if let Some(sys_text) = sys {
                        if args.get("skipSystem") != Some(&Value::Bool(true)) {
                            let alias = sess.lock().unwrap().profile_alias.clone();
                            let tpl = alias
                                .as_deref()
                                .and_then(|a| cli_profile(a))
                                .and_then(|p| p.get("defaultPromptTemplate").and_then(|v| v.as_str().map(|s| s.to_string())))
                                .unwrap_or_else(|| "{system}\n\n{prompt}".to_string());
                            cli_apply_template(&tpl, &sys_text, &message)
                        } else {
                            message.clone()
                        }
                    } else {
                        message.clone()
                    }
                } else {
                    message.clone()
                };
                let timeout_ms = args.get("timeoutMs").and_then(|v| v.as_f64()).map(|n| n as i64).unwrap_or(120_000);
                match cli_session_send(&sess, &composed, timeout_ms) {
                    Ok((response, duration, timed_out, status)) => Ok(format!(
                        "Session {} responded ({}ms{}, status={})\n\nResponse:\n{}",
                        session_id,
                        duration,
                        if timed_out { ", TIMED OUT (returning partial)" } else { "" },
                        status,
                        if response.is_empty() { "(empty)".to_string() } else { response }
                    )),
                    Err(e) => {
                        if let Some((msg, code)) = e.rsplit_once('|') {
                            Ok(format!("Error: {} ({})", msg, code))
                        } else {
                            Ok(format!("Error: {}", e))
                        }
                    }
                }
            }
            "session.list" => {
                let active: Vec<std::sync::Arc<Mutex<CliSessionInner>>> = {
                    let store = cli_sessions_store().lock().unwrap();
                    store.values().cloned().collect()
                };
                let visible: Vec<_> = active
                    .into_iter()
                    .filter(|s| cli_session_visible(&s.lock().unwrap(), &caller_ws))
                    .collect();
                let detached: Vec<std::sync::Arc<Mutex<CliSessionInner>>> = {
                    let store = cli_detached_store().lock().unwrap();
                    store
                        .values()
                        .cloned()
                        .filter(|s| cli_session_visible(&s.lock().unwrap(), &caller_ws))
                        .collect()
                };
                if visible.is_empty() && detached.is_empty() {
                    return Ok("No active sessions. Use action=session.create to start one.".to_string());
                }
                let mut lines = vec![format!("Active sessions: {} (detached: {})", visible.len(), detached.len()), String::new()];
                let mut json_all: Vec<Value> = Vec::new();
                for s in &visible {
                    let g = s.lock().unwrap();
                    lines.push(format!(
                        "  • {}  cli={}  pid={}  status={}  age={}  lastActive={} ago  lines={}",
                        g.session_id,
                        g.cli_alias,
                        g.pid.map(|p| p.to_string()).unwrap_or_else(|| "?".to_string()),
                        g.status,
                        cli_format_age(svc_now_ms() - g.created_at),
                        cli_format_age(svc_now_ms() - g.last_output_at),
                        g.total_lines
                    ));
                    json_all.push(serde_json::json!({
                        "sessionId": g.session_id, "cliAlias": g.cli_alias, "binary": g.binary,
                        "pid": g.pid, "status": g.status, "cwd": g.cwd,
                        "createdAt": g.created_at, "detached": g.detached,
                    }));
                }
                for s in &detached {
                    let g = s.lock().unwrap();
                    lines.push(format!(
                        "  · {}  cli={}  pid={}  status={}  (detached — process still alive, not auto-killed)",
                        g.session_id,
                        g.cli_alias,
                        g.pid.map(|p| p.to_string()).unwrap_or_else(|| "?".to_string()),
                        g.status
                    ));
                    json_all.push(serde_json::json!({
                        "sessionId": g.session_id, "cliAlias": g.cli_alias, "binary": g.binary,
                        "pid": g.pid, "status": g.status, "cwd": g.cwd,
                        "createdAt": g.created_at, "detached": true,
                    }));
                }
                lines.push(String::new());
                lines.push("JSON:".to_string());
                lines.push(serde_json::to_string_pretty(&Value::Array(json_all)).unwrap_or_default());
                Ok(lines.join("\n"))
            }
            "session.get" => {
                let session_id = args.get("sessionId").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
                if session_id.is_empty() {
                    return Ok("Error: 'sessionId' is required for action=session.get.".to_string());
                }
                let Some(sess) = cli_session_any(&session_id) else {
                    return Ok(format!("Error: Session '{}' not found.", session_id));
                };
                let g = sess.lock().unwrap();
                if !cli_session_visible(&g, &caller_ws) {
                    return Ok("Error: CLI Bridge session not found in the authorized workspace.".to_string());
                }
                let mut lines: Vec<String> = vec![
                    format!("Session {}", g.session_id),
                    format!("  cli:           {}", g.cli_alias),
                    format!("  binary:        {}", g.binary),
                    format!("  pid:           {}", g.pid.map(|p| p.to_string()).unwrap_or_else(|| "(not running)".to_string())),
                    format!("  status:        {}", g.status),
                    format!("  stage:         {}", g.status),
                    format!("  exitCode:      {}", g.exit_code.map(|c| c.to_string()).unwrap_or_else(|| "(running)".to_string())),
                    format!("  duration:      {} (started {})", cli_format_age(svc_now_ms() - g.created_at), ms_to_iso8601(g.created_at)),
                    format!("  lastActive:    {} ago ({})", cli_format_age(svc_now_ms() - g.last_output_at), ms_to_iso8601(g.last_output_at)),
                    format!("  linesEmitted:  {}", g.total_lines),
                    format!("  lastOutput:    {}", g.last_output_line.as_deref().map(|l| serde_json::to_string(l).unwrap_or_default()).unwrap_or_else(|| "(none)".to_string())),
                    format!("  profile:       {}", g.profile_alias.as_deref().unwrap_or("(none)")),
                    format!("  conversation:  {}", g.conversation_id.as_deref().unwrap_or("(none)")),
                    format!("  skills:        {}", serde_json::to_string(&g.skills).unwrap_or_default()),
                    format!("  system:        {}", g.system_prompt.as_deref().map(|s| serde_json::to_string(s).unwrap_or_default()).unwrap_or_else(|| "(none)".to_string())),
                    format!("  detached:      {}", g.detached),
                    format!("  maxBuffer:     {} lines", g.max_buffer_lines),
                    format!("  idleTimeout:   {}", if g.idle_timeout_ms == 0 { "disabled".to_string() } else { format!("{}s", g.idle_timeout_ms / 1000) }),
                    format!("  cwd:           {}", g.cwd),
                    format!("  log:           {}", g.log_path),
                ];
                if !g.unresolved_skills.is_empty() {
                    lines.push(format!("  unresolved:    {}", serde_json::to_string(&g.unresolved_skills).unwrap_or_default()));
                }
                let stdout_lines = if g.stdout_buffer.is_empty() { 0 } else { g.stdout_buffer.split('\n').count() };
                let stderr_lines = if g.stderr_buffer.is_empty() { 0 } else { g.stderr_buffer.split('\n').count() };
                lines.push(String::new());
                lines.push(format!("Stdout buffer (last {} lines):", stdout_lines));
                lines.push(if g.stdout_buffer.is_empty() { "(empty)".to_string() } else { g.stdout_buffer.clone() });
                lines.push(String::new());
                lines.push(format!("Stderr buffer (last {} lines):", stderr_lines));
                lines.push(if g.stderr_buffer.is_empty() { "(empty)".to_string() } else { g.stderr_buffer.clone() });
                Ok(lines.join("\n"))
            }
            "session.kill" => {
                let session_id = args.get("sessionId").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
                if session_id.is_empty() {
                    return Ok("Error: 'sessionId' is required for action=session.kill.".to_string());
                }
                let Some(sess) = cli_session_any(&session_id) else {
                    return Ok(format!("Error: Session {} not found. (SESSION_NOT_FOUND)", session_id));
                };
                let pid = {
                    let g = sess.lock().unwrap();
                    if !cli_session_visible(&g, &caller_ws) {
                        return Ok("Error: CLI Bridge session not found in the authorized workspace.".to_string());
                    }
                    g.pid.unwrap_or(0)
                };
                cli_kill_pid(pid);
                // Remove from stores.
                if let Ok(mut store) = cli_sessions_store().lock() {
                    store.remove(&session_id);
                }
                if let Ok(mut store) = cli_detached_store().lock() {
                    store.remove(&session_id);
                }
                Ok(format!("Session {} killed.", session_id))
            }
            "session.tail" => {
                let session_id = args.get("sessionId").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
                if session_id.is_empty() {
                    return Ok("Error: 'sessionId' is required for action=session.tail.".to_string());
                }
                let Some(sess) = cli_session_any(&session_id) else {
                    return Ok(format!("Error: session '{}' not found.", session_id));
                };
                let mut g = sess.lock().unwrap();
                if !cli_session_visible(&g, &caller_ws) {
                    return Ok("Error: CLI Bridge session not found in the authorized workspace.".to_string());
                }
                if let Some(ms_raw) = args.get("setIdleTimeoutMs") {
                    match ms_raw.as_f64() {
                        Some(n) if n >= 0.0 => {
                            g.idle_timeout_ms = n as i64;
                        }
                        _ => {
                            return Ok(format!(
                                "Error: setIdleTimeoutMs must be a non-negative number, got: {}",
                                ms_raw
                            ))
                        }
                    }
                }
                let since = args.get("since").and_then(|v| v.as_f64()).unwrap_or(0.0) as i64;
                let limit = args.get("tailLimit").and_then(|v| v.as_f64()).unwrap_or(200.0) as usize;
                let events: Vec<Value> = g
                    .events
                    .iter()
                    .filter(|e| e.get("seq").and_then(|v| v.as_i64()).unwrap_or(0) > since)
                    .take(limit.max(1).min(2000))
                    .cloned()
                    .collect();
                let last_seq = g.seq;
                let mut lines: Vec<String> = vec![
                    format!("Session {} ({}, stage={}, detached={})", g.session_id, g.status, g.status, g.detached),
                    format!("  idle:           {}s TTL", g.idle_timeout_ms / 1000),
                    format!("  lastActive:     {} ago", cli_format_age(svc_now_ms() - g.last_output_at)),
                    format!("  buffer cap:     {} lines", g.max_buffer_lines),
                    format!("  lastEventSeq:   {}", last_seq),
                    format!("  events returned: {} (since={}, limit={})", events.len(), since, limit),
                ];
                if !events.is_empty() {
                    lines.push(String::new());
                    for ev in &events {
                        let at = ev.get("at").and_then(|v| v.as_i64()).unwrap_or(0);
                        let time_str = ms_to_iso8601(at).get(11..23).unwrap_or("").to_string();
                        let ty = ev.get("type").and_then(|v| v.as_str()).unwrap_or("");
                        let payload = ev
                            .get("data")
                            .and_then(|d| d.get("line"))
                            .and_then(|v| v.as_str())
                            .unwrap_or("");
                        lines.push(format!(
                            "  [{}] #{} [{:<6}] {}",
                            time_str,
                            ev.get("seq").and_then(|v| v.as_i64()).unwrap_or(0),
                            ty,
                            payload
                        ));
                    }
                }
                let output = lines.join("\n");
                if output.len() <= 24_000 {
                    Ok(output)
                } else {
                    Ok(format!(
                        "Session {} | bounded event preview\nFull log: action=session.read, sessionId={}, offsetBytes=0; repeat using nextOffsetBytes.\nEvent feed can be resumed using since (event sequence number).\n\n{}",
                        session_id,
                        session_id,
                        &output[output.len() - 24_000..]
                    ))
                }
            }
            "session.detach" => {
                let session_id = args.get("sessionId").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
                if session_id.is_empty() {
                    return Ok("Error: 'sessionId' is required for action=session.detach.".to_string());
                }
                let Some(sess) = cli_sessions_store().lock().unwrap().get(&session_id).cloned() else {
                    return Ok(format!("Error: session not found: {}. Use session.list to see active sessions.", session_id));
                };
                let (cli_alias, pid_s, status_s) = {
                    let mut g = sess.lock().unwrap();
                    if !cli_session_visible(&g, &caller_ws) {
                        return Ok("Error: CLI Bridge session not found in the authorized workspace.".to_string());
                    }
                    if g.status == "exited" || g.status == "errored" {
                        return Ok(format!("Error: session {} is already {} — nothing to detach.", session_id, g.status));
                    }
                    g.detached = true;
                    (g.cli_alias.clone(), g.pid.map(|p| p.to_string()).unwrap_or_else(|| "?".to_string()), g.status.clone())
                };
                if let Ok(mut store) = cli_sessions_store().lock() {
                    store.remove(&session_id);
                }
                if let Ok(mut store) = cli_detached_store().lock() {
                    store.insert(session_id.clone(), sess);
                }
                Ok([
                    format!("Detached session {}.", session_id),
                    format!("  cli:           {}", cli_alias),
                    format!("  pid:           {}", pid_s),
                    format!("  status:        {}", status_s),
                    String::new(),
                    "The process is still running in the background. Use session.kill sessionId=".to_string()
                        + &session_id
                        + " to terminate it.",
                    "Detached sessions are NOT auto-killed by the idle TTL.".to_string(),
                ]
                .join("\n"))
            }
            "session.config" => {
                let session_id = args.get("sessionId").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
                if session_id.is_empty() {
                    return Ok("Error: 'sessionId' is required for action=session.config.".to_string());
                }
                let Some(sess) = cli_session_any(&session_id) else {
                    return Ok(format!("Error: session not_found: {}", session_id));
                };
                let alias = {
                    let g = sess.lock().unwrap();
                    if !cli_session_visible(&g, &caller_ws) {
                        return Ok("Error: CLI Bridge session not found in the authorized workspace.".to_string());
                    }
                    g.profile_alias.clone()
                };
                let Some(alias) = alias else {
                    return Ok(format!("Session {} has no profile (was created with custom binary).", session_id));
                };
                let Some(p) = cli_profile(&alias) else {
                    return Ok(format!("Session {} has no profile (was created with custom binary).", session_id));
                };
                let registry = p.get("skillsRegistry").and_then(|v| v.as_object()).cloned().unwrap_or_default();
                let names: Vec<String> = registry.keys().cloned().collect();
                Ok([
                    format!("Profile for session {}:", session_id),
                    format!("  alias:           {}", p.get("alias").and_then(|v| v.as_str()).unwrap_or("")),
                    format!("  default args:    {}", serde_json::to_string(&p.get("defaultArgs").cloned().unwrap_or(Value::Null)).unwrap_or_default()),
                    format!("  resume flag:     {}", p.get("resumeFlag").and_then(|v| v.as_str()).map(|f| format!("--{}", f)).unwrap_or_else(|| "(none)".to_string())),
                    format!("  resume style:    {}", p.get("resumeArgStyle").and_then(|v| v.as_str()).unwrap_or("value")),
                    format!("  skills arg:      {}", p.get("skillsArg").and_then(|v| v.as_str()).filter(|s| !s.is_empty()).map(|s| format!("--{}", s)).unwrap_or_else(|| "(none)".to_string())),
                    format!("  skills repeated: {}", p.get("skillsRepeatable").cloned().unwrap_or(Value::Bool(false))),
                    format!("  skills registry: {} named skill(s) [{}]", names.len(), if names.is_empty() { "(none)".to_string() } else { names.join(", ") }),
                    format!("  auto-detect:     {}", p.get("autoDetect").cloned().unwrap_or(Value::Bool(true))),
                    format!("  prompt as arg:   {}", p.get("promptAsArg").cloned().unwrap_or(Value::Bool(true))),
                    format!("  prompt subcmd:   {}", serde_json::to_string(&p.get("promptSubcommand").cloned().unwrap_or(Value::Null)).unwrap_or_default()),
                    format!("  prompt template: {}", serde_json::to_string(&p.get("defaultPromptTemplate").cloned().unwrap_or(Value::Null)).unwrap_or_default()),
                    format!("  interactive:     {}", p.get("interactiveFlag").and_then(|v| v.as_str()).map(|f| if f.len() == 1 { format!("-{}", f) } else { format!("--{}", f) }).unwrap_or_else(|| "(none)".to_string())),
                    format!("  env passthrough: {}", serde_json::to_string(&p.get("envPassthrough").cloned().unwrap_or(Value::Null)).unwrap_or_default()),
                    format!("  env allow-list:  {}", p.get("envAllowList").cloned().map(|v| serde_json::to_string(&v).unwrap_or_default()).unwrap_or_else(|| "(forward all)".to_string())),
                    format!("  schema version:  {}", p.get("schemaVersion").and_then(|v| v.as_i64()).unwrap_or(2)),
                ]
                .join("\n"))
            }
            "session.export" => {
                let session_id = args.get("sessionId").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
                if session_id.is_empty() {
                    return Ok("Error: 'sessionId' is required for action=session.export.".to_string());
                }
                let Some(sess) = cli_session_any(&session_id) else {
                    return Ok(format!("Error: session not_found: {}", session_id));
                };
                let g = sess.lock().unwrap();
                if !cli_session_visible(&g, &caller_ws) {
                    return Ok("Error: CLI Bridge session not found in the authorized workspace.".to_string());
                }
                let tail_lines = args.get("tailLines").and_then(|v| v.as_f64()).unwrap_or(200.0) as usize;
                let stdout_tail: Vec<&str> = g.stdout_buffer.lines().rev().take(tail_lines.max(1)).collect();
                let mut stdout_tail_r: Vec<&str> = stdout_tail;
                stdout_tail_r.reverse();
                let exp = serde_json::json!({
                    "sessionId": g.session_id,
                    "cliAlias": g.cli_alias,
                    "binary": g.binary,
                    "pid": g.pid,
                    "status": g.status,
                    "createdAt": g.created_at,
                    "lastActivityAt": g.last_output_at,
                    "conversationId": g.conversation_id,
                    "skills": g.skills,
                    "cwd": g.cwd,
                    "logPath": g.log_path,
                    "profileAlias": g.profile_alias,
                    "systemPrompt": g.system_prompt,
                    "exitCode": g.exit_code,
                    "detached": g.detached,
                    "pendingPrompt": Value::Null,
                    "stdoutTail": stdout_tail_r.join("\n"),
                    "stderrTail": g.stderr_buffer.lines().rev().take(tail_lines.max(1)).collect::<Vec<_>>().into_iter().rev().collect::<Vec<_>>().join("\n"),
                });
                Ok([
                    format!("Exported session {}:", g.session_id),
                    format!("  cli:           {} (binary: {})", g.cli_alias, g.binary),
                    format!("  profile:       {}", g.profile_alias.as_deref().unwrap_or("(none)")),
                    format!("  pid:           {}", g.pid.map(|p| p.to_string()).unwrap_or_else(|| "?".to_string())),
                    format!("  status:        {}", g.status),
                    format!("  created:       {}", ms_to_iso8601(g.created_at)),
                    format!("  last activity: {}", ms_to_iso8601(g.last_output_at)),
                    format!("  conversation:  {}", g.conversation_id.as_deref().unwrap_or("(none)")),
                    format!("  skills:        {}", serde_json::to_string(&g.skills).unwrap_or_default()),
                    format!("  cwd:           {}", g.cwd),
                    format!("  log:           {}", g.log_path),
                    "  pending:       (none)".to_string(),
                    String::new(),
                    "JSON:".to_string(),
                    serde_json::to_string_pretty(&exp).unwrap_or_default(),
                ]
                .join("\n"))
            }
            "session.resume" => {
                let session_id = args.get("sessionId").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
                let past = if session_id.is_empty() {
                    None
                } else {
                    cli_session_any(&session_id)
                };
                let mut cli_alias = args.get("cli").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
                if cli_alias.is_empty() {
                    if let Some(past_sess) = &past {
                        cli_alias = past_sess.lock().unwrap().cli_alias.clone();
                    }
                }
                if cli_alias.is_empty() {
                    return Ok("Error: 'cli' or 'sessionId' is required for action=session.resume.".to_string());
                }
                let past_binary = past.as_ref().map(|s| {
                    let g = s.lock().unwrap();
                    Value::String(g.binary.clone())
                });
                let binary_arg = args.get("binary").or(past_binary.as_ref());
                let Some(desc) = cli_resolve_desc(&cli_alias, binary_arg) else {
                    return Ok(format!("Error: CLI '{}' is not available. Run action=list to see what's installed.", cli_alias));
                };
                let Some(profile) = cli_profile(&desc.alias) else {
                    return Ok(format!("Error: No profile found for '{}'. Use action=profile.list to see available profiles.", cli_alias));
                };
                let resume_flag = profile.get("resumeFlag").and_then(|v| v.as_str()).unwrap_or("").to_string();
                if resume_flag.is_empty() {
                    return Ok(format!("Error: Profile '{}' has no resumeFlag defined. This CLI cannot be resumed.", cli_alias));
                }
                let conversation_id = args
                    .get("conversationId")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string())
                    .or_else(|| {
                        past.as_ref()
                            .and_then(|s| s.lock().unwrap().conversation_id.clone())
                    });
                let past_cwd = past
                    .as_ref()
                    .map(|s| s.lock().unwrap().cwd.clone())
                    .unwrap_or_else(|| caller_ws.clone());
                let session_cwd = cli_authorized_cwd(
                    &caller_ws,
                    args.get("cwd").and_then(|v| v.as_str()).or(Some(past_cwd.as_str())),
                )?;
                let mut argv: Vec<String> = vec![format!("--{}", resume_flag)];
                if let Some(conv) = &conversation_id {
                    if profile.get("resumeArgStyle").and_then(|v| v.as_str()) == Some("equals") {
                        argv[0] = format!("--{}={}", resume_flag, conv);
                    } else {
                        argv.push(conv.clone());
                    }
                }
                if let Some(da) = profile.get("defaultArgs").and_then(|v| v.as_array()) {
                    for a in da.iter().filter_map(|x| x.as_str()) {
                        argv.push(a.to_string());
                    }
                }
                if let Some(extra) = args.get("args").and_then(|v| v.as_array()) {
                    for a in extra.iter().filter_map(|x| x.as_str()) {
                        argv.push(a.to_string());
                    }
                }
                let skills: Vec<String> = args
                    .get("skills")
                    .and_then(|v| v.as_array())
                    .map(|a| a.iter().filter_map(|x| x.as_str().map(|s| s.to_string())).collect())
                    .or_else(|| past.as_ref().map(|s| s.lock().unwrap().skills.clone()))
                    .unwrap_or_default();
                let system_prompt = args
                    .get("system")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string())
                    .or_else(|| past.as_ref().and_then(|s| s.lock().unwrap().system_prompt.clone()));
                match cli_spawn_session(
                    &desc,
                    Some(&profile),
                    &argv,
                    &session_cwd,
                    system_prompt,
                    skills,
                    vec![],
                    conversation_id.clone(),
                    2000,
                    1_800_000,
                ) {
                    Ok(sess) => {
                        let g = sess.lock().unwrap();
                        Ok([
                            format!("Session resumed: {}", g.session_id),
                            format!("  cli:           {}", desc.alias),
                            format!("  profile:       {}", g.profile_alias.as_deref().unwrap_or("(none)")),
                            format!("  resume flag:   --{}", resume_flag),
                            format!("  conversation:  {}", g.conversation_id.as_deref().unwrap_or("(none)")),
                            format!("  pid:           {}", g.pid.map(|p| p.to_string()).unwrap_or_else(|| "?".to_string())),
                            format!("  status:        {}", g.status),
                            format!("  log:           {}", g.log_path),
                        ]
                        .join("\n"))
                    }
                    Err(e) => Err(e),
                }
            }
            "role.list" => Ok(cli_format_role_list()),
            "dag.create" => {
                // TS parity (cliBridgeTool): options = args.dag ?? args.
                let nodes_value = args
                    .get("nodes")
                    .or_else(|| args.get("dag").and_then(|d| d.get("nodes")));
                let Some(nodes) = nodes_value.and_then(|v| v.as_array()) else {
                    return Err("Error: 'nodes' array is required for action=dag.create.".to_string());
                };
                if nodes.is_empty() {
                    return Err("Error: 'nodes' must contain at least one task node.".to_string());
                }
                let order = validate_dag_nodes(nodes)?;
                Err(format!(
                    "Error: DAG validated ({} node(s), topological order: {}), but full DAG execution scheduler is not yet ported to sa-core.",
                    order.len(),
                    order.join(" -> ")
                ))
            }
            _ => Err(format!(
                "Error: action {} is not available in the slice host (orchestration not ported).",
                action
            )),
        }
    })();
    match result {
        Ok(s) => (s, false),
        Err(e) => (e, false),
    }
}

struct BuiltinRoleProfile {
    role_id: &'static str,
    title: &'static str,
    description: &'static str,
    cli_alias: &'static str,
    permission_mode: &'static str,
    resource_class: &'static str,
    timeout_ms: u64,
    worktree_policy: &'static str,
    system_instructions: &'static str,
}

const BUILTIN_ROLE_PROFILES: [BuiltinRoleProfile; 5] = [
    BuiltinRoleProfile {
        role_id: "architect",
        title: "System Architect",
        description: "Analyzes requirements, designs modular architectures, and formulates implementation plans.",
        cli_alias: "agy",
        permission_mode: "read-only",
        resource_class: "light",
        timeout_ms: 60_000,
        worktree_policy: "shared-read",
        system_instructions: "You are a Senior System Architect. Analyze codebase structures, invariants, and create rigorous, bite-sized implementation specs. Do not mutate files.",
    },
    BuiltinRoleProfile {
        role_id: "coder",
        title: "Software Engineer",
        description: "Implements features, bugfixes, and refactors within an isolated git worktree.",
        cli_alias: "agy",
        permission_mode: "git-write",
        resource_class: "normal",
        timeout_ms: 180_000,
        worktree_policy: "isolated",
        system_instructions: "You are a Precision Software Engineer. Implement exact, idiomatic changes within your designated workspace. Adhere strictly to project conventions and tests.",
    },
    BuiltinRoleProfile {
        role_id: "tester",
        title: "Test Automation Engineer",
        description: "Runs and develops unit, regression, and integration tests to verify implementation correctness.",
        cli_alias: "agy",
        permission_mode: "safe-shell",
        resource_class: "heavy",
        timeout_ms: 120_000,
        worktree_policy: "isolated",
        system_instructions: "You are a Rigorous Test Engineer. Execute test suites, assert concrete evidence, and report failing test cases with stack traces.",
    },
    BuiltinRoleProfile {
        role_id: "reviewer",
        title: "Code & Security Reviewer",
        description: "Evaluates patches and diffs against architectural requirements, security boundaries, and code health.",
        cli_alias: "agy",
        permission_mode: "read-only",
        resource_class: "light",
        timeout_ms: 60_000,
        worktree_policy: "shared-read",
        system_instructions: "You are a Critical Code Reviewer. Inspect proposed diffs and verification evidence. Return a structured verdict: approve, request_changes, or reject with precise reasons.",
    },
    BuiltinRoleProfile {
        role_id: "researcher",
        title: "Codebase Researcher",
        description: "Explores repositories, traces lineages, and gathers references without mutating workspace state.",
        cli_alias: "agy",
        permission_mode: "read-only",
        resource_class: "light",
        timeout_ms: 60_000,
        worktree_policy: "shared-read",
        system_instructions: "You are a Technical Researcher. Search documentation, identify existing patterns, and provide comprehensive citations.",
    },
];

fn cli_builtin_role_instructions(role_id: &str) -> Option<&'static str> {
    BUILTIN_ROLE_PROFILES
        .iter()
        .find(|p| p.role_id == role_id)
        .map(|p| p.system_instructions)
}

fn cli_format_role_list() -> String {
    let mut lines: Vec<String> = vec![format!(
        "Loaded {} CLI role profile(s):",
        BUILTIN_ROLE_PROFILES.len()
    )];
    for p in &BUILTIN_ROLE_PROFILES {
        lines.push(format!(
            "\n- {} ({})\n  {}\n  cli: {} | mode: {} | class: {} | worktree: {} | timeout: {}ms",
            p.role_id,
            p.title,
            p.description,
            p.cli_alias,
            p.permission_mode,
            p.resource_class,
            p.worktree_policy,
            p.timeout_ms
        ));
    }
    lines.join("\n")
}

fn validate_dag_nodes(nodes: &[Value]) -> Result<Vec<String>, String> {
    use std::collections::{HashMap, HashSet};
    let mut deps: HashMap<String, Vec<String>> = HashMap::new();
    let mut order: Vec<String> = Vec::new();
    for node in nodes {
        let id = node
            .get("id")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| "DAG node missing non-empty 'id'.".to_string())?
            .to_string();
        if deps.contains_key(&id) {
            return Err(format!("Duplicate DAG node id '{id}'."));
        }
        let dlist: Vec<String> = node
            .get("dependsOn")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|x| x.as_str().map(|s| s.trim().to_string()))
                    .filter(|s| !s.is_empty())
                    .collect()
            })
            .unwrap_or_default();
        deps.insert(id.clone(), dlist);
        order.push(id);
    }
    for (id, dlist) in &deps {
        for dep in dlist {
            if !deps.contains_key(dep) {
                return Err(format!("DAG node '{id}' depends on unknown node '{dep}'."));
            }
        }
    }
    let mut state_map: HashMap<String, u8> = HashMap::new();
    let mut sorted: Vec<String> = Vec::new();
    fn visit(
        id: &str,
        deps: &HashMap<String, Vec<String>>,
        state_map: &mut HashMap<String, u8>,
        sorted: &mut Vec<String>,
    ) -> Result<(), String> {
        match state_map.get(id).copied().unwrap_or(0) {
            2 => return Ok(()),
            1 => return Err(format!("Cycle detected in DAG involving node '{id}'.")),
            _ => {}
        }
        state_map.insert(id.to_string(), 1);
        if let Some(dlist) = deps.get(id) {
            for dep in dlist {
                visit(dep, deps, state_map, sorted)?;
            }
        }
        state_map.insert(id.to_string(), 2);
        sorted.push(id.to_string());
        Ok(())
    }
    let mut seen_check = HashSet::new();
    for id in &order {
        if seen_check.insert(id.clone()) {
            visit(id, &deps, &mut state_map, &mut sorted)?;
        }
    }
    Ok(sorted)
}

#[allow(dead_code)]
fn parse_cli_ndjson_event(line: &str) -> Option<(String, String)> {
    let trimmed = line.trim();
    if !trimmed.starts_with('{') || !trimmed.ends_with('}') {
        return None;
    }
    let val: Value = serde_json::from_str(trimmed).ok()?;
    let kind = val
        .get("type")
        .or_else(|| val.get("event"))
        .and_then(|v| v.as_str())
        .unwrap_or("event")
        .to_string();
    let msg = val
        .get("message")
        .or_else(|| val.get("text"))
        .or_else(|| val.get("content"))
        .or_else(|| val.get("error"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    Some((kind, msg))
}

#[cfg(test)]
mod utf16_cli_tests {
    use super::{
        cli_builtin_role_instructions, cli_format_role_list, parse_cli_ndjson_event, take_utf16,
        utf16_len, validate_dag_nodes,
    };

    #[test]
    fn role_profiles_list_all_five_builtins_and_return_instructions() {
        let out = cli_format_role_list();
        assert!(out.starts_with("Loaded 5 CLI role profile(s):"), "{out}");
        for role in ["architect", "coder", "tester", "reviewer", "researcher"] {
            assert!(out.contains(role), "missing {role} in {out}");
            assert!(
                cli_builtin_role_instructions(role)
                    .map(|s| !s.is_empty())
                    .unwrap_or(false),
                "missing instructions for {role}"
            );
        }
        assert!(cli_builtin_role_instructions("unknown").is_none());
    }

    #[test]
    fn prompt_caps_use_utf16_units_for_surrogate_pairs() {
        let s = "😀a😀";
        assert_eq!(utf16_len(s), 5);
        assert_eq!(take_utf16(s, 3), "😀a");
        assert_eq!(take_utf16(s, 1), "");
    }

    #[test]
    fn dag_validator_detects_cycles_and_ndjson_parser_extracts_events() {
        let valid = vec![
            serde_json::json!({"id": "build", "dependsOn": []}),
            serde_json::json!({"id": "test", "dependsOn": ["build"]}),
        ];
        assert_eq!(validate_dag_nodes(&valid).unwrap(), vec!["build", "test"]);
        let cyclic = vec![
            serde_json::json!({"id": "a", "dependsOn": ["b"]}),
            serde_json::json!({"id": "b", "dependsOn": ["a"]}),
        ];
        assert!(validate_dag_nodes(&cyclic).unwrap_err().contains("Cycle detected"));
        let missing = vec![serde_json::json!({"id": "a", "dependsOn": ["nope"]})];
        assert!(validate_dag_nodes(&missing).unwrap_err().contains("unknown node"));

        assert_eq!(
            parse_cli_ndjson_event(r#"{"type":"progress","message":"halfway"}"#),
            Some(("progress".to_string(), "halfway".to_string()))
        );
        assert!(parse_cli_ndjson_event("plain stdout line").is_none());
    }
}

