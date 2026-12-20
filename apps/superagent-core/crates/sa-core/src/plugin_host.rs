//! Plugin runtime host (design note P2–P5,
//! `docs/plans/2026-12-17-plugin-runtime-sidecar-design.md`).
//!
//! The authoring family in `plugin_tools.rs` writes and validates manifests; this
//! module loads the armed ones back into the surfaces the native agent loop
//! consumes:
//!
//! - tools        → `policy::tool_schemas_filtered` + `dispatch::execute_tool`
//! - event hooks  → `dispatch::execute_tool` (pre/post_tool)
//! - prompt slots → `provider::run_provider_turn_inner` system prompt
//!
//! Contributions run as child processes (`run.exec`) with the manifest envelope
//! on stdin and JSON on stdout, which is the contract `plugin_test` already
//! exercises. `run.import` handlers need a JavaScript process; they are reported
//! as `runtime_not_wired` until the sidecar lands, never silently dropped.

use std::io::{Read as _, Write as _};
use std::path::Path;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde_json::Value;

use crate::host::{current_config, hidden_command, TurnRequest};
use crate::plugin_tools::{
    pl_analyze_entry, pl_active_state, pl_operator_findings, pl_provenance_findings,
    pl_read_manifest, pl_resolve_trust, pl_restricted_env, pl_validate_trust_policy, PlManifest,
    PlPrompt, PlRun, PlTool,
};
use crate::misc_tools::PLUGIN_SCHEMA_V2;

#[derive(Clone)]
#[allow(dead_code)]
pub(crate) struct PluginToolEntry {
    pub(crate) plugin_id: String,
    pub(crate) dir_name: String,
    pub(crate) dir: String,
    pub(crate) legacy: bool,
    pub(crate) precedence: i64,
    pub(crate) tool: PlTool,
    pub(crate) manifest: PlManifest,
}

#[derive(Clone)]
pub(crate) struct PluginEventEntry {
    pub(crate) plugin_id: String,
    pub(crate) dir_name: String,
    pub(crate) dir: String,
    pub(crate) precedence: i64,
    pub(crate) event: String,
    pub(crate) on_tools: Vec<String>,
    pub(crate) can_deny: bool,
    pub(crate) can_patch: bool,
    pub(crate) timeout_ms: u64,
    pub(crate) run: PlRun,
    pub(crate) legacy: bool,
    pub(crate) env_read: Vec<String>,
}

#[derive(Clone)]
pub(crate) struct PluginPromptEntry {
    pub(crate) plugin_id: String,
    pub(crate) dir: String,
    pub(crate) precedence: i64,
    pub(crate) prompt: PlPrompt,
}

#[derive(Clone)]
pub(crate) struct PluginCommandEntry {
    pub(crate) plugin_id: String,
    pub(crate) dir: String,
    pub(crate) precedence: i64,
    pub(crate) name: String,
    pub(crate) aliases: Vec<String>,
    pub(crate) run: PlRun,
    pub(crate) legacy: bool,
    pub(crate) env_read: Vec<String>,
    pub(crate) manifest: PlManifest,
}

#[derive(Default)]
pub(crate) struct Registry {
    pub(crate) workspace: String,
    pub(crate) tools: Vec<PluginToolEntry>,
    pub(crate) commands: Vec<PluginCommandEntry>,
    pub(crate) events: Vec<PluginEventEntry>,
    pub(crate) prompts: Vec<PluginPromptEntry>,
    pub(crate) surfaces: crate::plugin_surfaces::SurfaceRegistry,
    pub(crate) diagnostics: Vec<String>,
}

static REGISTRY: OnceLock<Mutex<Option<Registry>>> = OnceLock::new();

fn registry_cell() -> &'static Mutex<Option<Registry>> {
    REGISTRY.get_or_init(|| Mutex::new(None))
}

#[derive(Clone, Default)]
pub(crate) struct EventDecision {
    pub(crate) denied: bool,
    pub(crate) reason: Option<String>,
    pub(crate) patch: Option<Value>,
    pub(crate) plugin_id: Option<String>,
}

fn event_aliases(event: &str) -> Vec<&'static str> {
    match event {
        "pre_tool" | "tool.pre" => vec!["pre_tool", "tool.pre"],
        "post_tool" | "tool.post" => vec!["post_tool", "tool.post"],
        "pre_command" | "command.pre" => vec!["pre_command", "command.pre"],
        "post_command" | "command.post" => vec!["post_command", "command.post"],
        _ => Vec::new(),
    }
}

/// Minimal `>=x.y.z` comparator, matching the TS `satisfiesEngine` subset.
fn engine_allows(requirement: &str, running: &str) -> bool {
    let req = requirement.trim();
    let Some(rest) = req.strip_prefix(">=") else {
        return true;
    };
    let parse = |text: &str| -> Vec<u64> {
        text.trim()
            .split('.')
            .map(|p| p.trim().parse::<u64>().unwrap_or(0))
            .collect()
    };
    let a = parse(rest);
    let b = parse(running);
    for i in 0..3 {
        let left = *a.get(i).unwrap_or(&0);
        let right = *b.get(i).unwrap_or(&0);
        if left != right {
            return right > left;
        }
    }
    true
}

fn manifest_uses_import(manifest: &PlManifest) -> bool {
    let any = |runs: Vec<&PlRun>| runs.into_iter().any(|r| r.import.is_some());
    any(manifest.tools.iter().map(|t| &t.run).collect())
        || any(manifest.commands.iter().map(|c| &c.run).collect())
        || any(manifest.events.iter().map(|e| &e.run).collect())
}

fn dir_names(root: &Path) -> Vec<(String, std::path::PathBuf)> {
    let Ok(entries) = std::fs::read_dir(root) else {
        return Vec::new();
    };
    let mut out: Vec<(String, std::path::PathBuf)> = entries
        .filter_map(|e| e.ok())
        .filter(|e| e.path().is_dir())
        .filter_map(|e| {
            let name = e.file_name().to_string_lossy().to_string();
            if name.starts_with('.')
                || matches!(name.as_str(), "node_modules" | ".staging" | "dist" | "target")
            {
                return None;
            }
            let path = e.path();
            let armed = path.join("plugin.json").is_file() || path.join("hook.json").is_file();
            armed.then_some((name, path))
        })
        .collect();
    out.sort_by(|a, b| a.0.cmp(&b.0));
    out
}

fn is_active(workspace: &str, dir_name: &str, plugin_id: &str) -> bool {
    match pl_active_state(workspace) {
        None => true,
        Some(list) => list.iter().any(|d| d == dir_name || d == plugin_id),
    }
}

fn plain_path(path: &Path) -> String {
    path.to_string_lossy().replace('\\', "/")
}

/// Rebuild every registration from disk. Safe to call repeatedly.
pub(crate) fn reload(workspace: &str) -> Registry {
    let mut registry = Registry {
        workspace: workspace.to_string(),
        ..Default::default()
    };
    let running_version = current_config().version;

    // (root, precedence, legacy root)
    let mut roots: Vec<(std::path::PathBuf, i64, bool)> = vec![
        (
            Path::new(workspace).join("plugins"),
            2,
            false,
        ),
        (Path::new(workspace).join("internal-hooks"), 2, true),
        (
            Path::new(&current_config().config_dir).join("plugins"),
            1,
            false,
        ),
    ];
    if let Ok(exe) = std::env::current_exe() {
        if let Some(parent) = exe.parent() {
            let bundled = parent.join("plugins");
            if bundled.is_dir() && plain_path(&bundled) != plain_path(&Path::new(workspace).join("plugins"))
            {
                roots.push((bundled, 0, false));
            }
        }
    }

    // Discover first so equal-precedence tool collisions can refuse both
    // plugins before anything registers.
    struct Candidate {
        dir: String,
        dir_name: String,
        precedence: i64,
        legacy_root: bool,
        manifest: PlManifest,
    }
    let mut candidates: Vec<Candidate> = Vec::new();
    for (root, precedence, legacy_root) in roots {
        for (dir_name, path) in dir_names(&root) {
            let dir = plain_path(&path);
            let (manifest, issues) = pl_read_manifest(&dir, &dir_name);
            let Some(manifest) = manifest else {
                for issue in issues.iter().filter(|i| i.severity == "error") {
                    registry
                        .diagnostics
                        .push(format!("{dir_name}: {}: {}", issue.code, issue.message));
                }
                continue;
            };
            if !is_active(workspace, &dir_name, &manifest.id) {
                continue;
            }
            let mut errors: Vec<String> = issues
                .iter()
                .filter(|i| i.severity == "error")
                .map(|i| format!("{}: {}", i.code, i.message))
                .collect();
            let trust = pl_resolve_trust(&manifest);
            errors.extend(
                pl_provenance_findings(&manifest)
                    .iter()
                    .map(|i| format!("{}: {}", i.code, i.message)),
            );
            // The operator grant gates project-scope plugins only. The Rust
            // reader sees every root, so scope is decided by containment in the
            // workspace instead of by directory name.
            let is_project_scope = Path::new(&dir)
                .to_string_lossy()
                .replace('\\', "/")
                .starts_with(&workspace.replace('\\', "/"));
            if is_project_scope {
                errors.extend(
                    pl_operator_findings(&manifest)
                        .iter()
                        .map(|i| format!("{}: {}", i.code, i.message)),
                );
            }
            let (policy_errors, _) = pl_validate_trust_policy(&manifest, &trust);
            errors.extend(policy_errors);
            let (static_errors, _) = pl_analyze_entry(&manifest);
            errors.extend(static_errors);
            if crate::misc_tools::load_model_config_json()
                .pointer("/plugins/sidecar/enabled")
                .and_then(|v| v.as_bool())
                == Some(false)
                && manifest_uses_import(&manifest)
            {
                errors.push(
                    "sidecar_disabled: plugins.sidecar.enabled is false and this plugin uses run.import"
                        .to_string(),
                );
            }
            if let Some(requirement) = &manifest.engine_superagent {
                if !engine_allows(requirement, &running_version) {
                    errors.push(format!(
                        "engine_mismatch: requires superagent {requirement}, running {running_version}"
                    ));
                }
            }
            if !errors.is_empty() {
                for error in errors {
                    registry
                        .diagnostics
                        .push(format!("{} [{}]: {}", manifest.id, dir_name, error));
                }
                continue;
            }
            candidates.push(Candidate {
                dir,
                dir_name,
                precedence,
                legacy_root,
                manifest,
            });
        }
    }
    candidates.sort_by(|a, b| b.precedence.cmp(&a.precedence).then(a.dir_name.cmp(&b.dir_name)));

    // Equal-precedence duplicate tool names quarantine every owner.
    let mut refused: Vec<String> = Vec::new();
    for (index, candidate) in candidates.iter().enumerate() {
        for tool in &candidate.manifest.tools {
            let owners: Vec<&Candidate> = candidates
                .iter()
                .filter(|other| {
                    other.precedence == candidate.precedence
                        && other.manifest.tools.iter().any(|t| t.name == tool.name)
                })
                .collect();
            if owners.len() > 1 {
                refused.push(format!(
                    "tool_collision: tool \"{}\" is contributed by {} at the same precedence; both are refused",
                    tool.name,
                    owners
                        .iter()
                        .map(|o| format!("\"{}\"", o.manifest.id))
                        .collect::<Vec<_>>()
                        .join(" and ")
                ));
            }
        }
        let _ = index;
    }

    for candidate in candidates {
        let manifest = candidate.manifest;
        if refused.iter().any(|m| m.contains(&format!("\"{}\"", manifest.id))) {
            for message in refused.iter().filter(|m| m.contains(&format!("\"{}\"", manifest.id))) {
                registry.diagnostics.push(format!("{}: {}", manifest.id, message));
            }
            continue;
        }
        for tool in &manifest.tools {
            registry.tools.push(PluginToolEntry {
                plugin_id: manifest.id.clone(),
                dir_name: candidate.dir_name.clone(),
                dir: candidate.dir.clone(),
                legacy: manifest.legacy,
                precedence: candidate.precedence,
                tool: tool.clone(),
                manifest: manifest.clone(),
            });
        }
        for event in &manifest.events {
            registry.events.push(PluginEventEntry {
                plugin_id: manifest.id.clone(),
                dir_name: candidate.dir_name.clone(),
                dir: candidate.dir.clone(),
                precedence: candidate.precedence,
                event: event.event.clone(),
                on_tools: event.on_tools.clone(),
                can_deny: event.can_deny,
                can_patch: event.can_patch,
                timeout_ms: event
                    .run
                    .timeout_ms
                    .unwrap_or(3000)
                    .clamp(1, 3000) as u64,
                run: event.run.clone(),
                legacy: manifest.legacy,
                env_read: manifest.permissions.env_read.clone(),
            });
        }
        for command in &manifest.commands {
            registry.commands.push(PluginCommandEntry {
                plugin_id: manifest.id.clone(),
                dir: candidate.dir.clone(),
                precedence: candidate.precedence,
                name: command.name.clone(),
                aliases: command.aliases.clone(),
                run: command.run.clone(),
                legacy: manifest.legacy,
                env_read: manifest.permissions.env_read.clone(),
                manifest: manifest.clone(),
            });
        }
        for prompt in &manifest.prompts {
            registry.prompts.push(PluginPromptEntry {
                plugin_id: manifest.id.clone(),
                dir: candidate.dir.clone(),
                precedence: candidate.precedence,
                prompt: prompt.clone(),
            });
        }
        // Providers / channels / http routes / ui panels. A failure here
        // refuses only the surfaces, never the tools the plugin already
        // registered, and is reported through /plugin doctor.
        crate::plugin_surfaces::register_manifest(
            &mut registry.surfaces,
            &manifest,
        );
        let _ = candidate.legacy_root;
    }

    // Deterministic order: precedence desc, then plugin id, then contribution.
    registry
        .events
        .sort_by(|a, b| b.precedence.cmp(&a.precedence).then(a.plugin_id.cmp(&b.plugin_id)));
    registry.prompts.sort_by(|a, b| {
        b.precedence
            .cmp(&a.precedence)
            .then(a.prompt.priority.partial_cmp(&b.prompt.priority).unwrap_or(std::cmp::Ordering::Equal))
            .then(a.plugin_id.cmp(&b.plugin_id))
            .then(a.prompt.id.cmp(&b.prompt.id))
    });
    // One background poller per process drains channels enabled in
    // gateway-config.json; it is inert when none are enabled.
    crate::plugin_gateway::ensure_poller();
    registry
}

fn with_registry<T>(workspace: &str, f: impl FnOnce(&Registry) -> T) -> T {
    let mut guard = registry_cell().lock().unwrap_or_else(|e| e.into_inner());
    let stale = guard
        .as_ref()
        .map(|r| r.workspace != workspace)
        .unwrap_or(true);
    if stale {
        *guard = Some(reload(workspace));
    }
    f(guard.as_ref().unwrap())
}

/// Drop the cached registry (called by `plugin_enable` so a freshly promoted
/// plugin is callable in the same session).
pub(crate) fn invalidate() {
    // A re-read must not keep a module loaded from the previous plugin folder.
    crate::plugin_sidecar::shutdown();
    crate::skill_tools::clear_skills_cache();
    let mut guard = registry_cell().lock().unwrap_or_else(|e| e.into_inner());
    *guard = None;
}

pub(crate) fn loaded(workspace: &str) -> Registry {
    with_registry(workspace, |r| Registry {
        workspace: r.workspace.clone(),
        tools: r.tools.clone(),
        commands: r.commands.clone(),
        events: r.events.clone(),
        prompts: r.prompts.clone(),
        surfaces: r.surfaces.clone(),
        diagnostics: r.diagnostics.clone(),
    })
}

/// Tool schemas contributed by armed plugins, shaped for the provider request.
pub(crate) fn tool_schemas(workspace: &str, for_subagent: bool) -> Vec<Value> {
    with_registry(workspace, |r| {
        r.tools
            .iter()
            .filter(|entry| {
                if for_subagent {
                    entry.tool.tier == "subagent" || entry.tool.tier == "both"
                } else {
                    entry.tool.tier != "subagent"
                }
            })
            .map(|entry| {
                serde_json::json!({
                    "type": "function",
                    "function": {
                        "name": entry.tool.name,
                        "description": entry.tool.description,
                        "parameters": entry.tool.parameters,
                    }
                })
            })
            .collect()
    })
}

pub(crate) fn find_tool(workspace: &str, name: &str) -> Option<PluginToolEntry> {
    with_registry(workspace, |r| {
        r.tools
            .iter()
            .filter(|e| e.tool.name == name)
            .max_by_key(|e| e.precedence)
            .cloned()
    })
}

/// Surfaces for the process workspace. `core.rn` dispatches `/api/plugin/*`
/// before its own routing table, so this must work without a turn request.
pub(crate) fn surfaces() -> crate::plugin_surfaces::SurfaceRegistry {
    surfaces_for(&process_workspace())
}

pub(crate) fn surfaces_for(workspace: &str) -> crate::plugin_surfaces::SurfaceRegistry {
    with_registry(workspace, |r| r.surfaces.clone())
}

/// The workspace a request belongs to. Plugin surfaces are per workspace, and
/// `/api/plugin/*` arrives without one, so the Core process workspace is used
/// (identical to the TS host's `process.cwd()` contract).
pub(crate) fn process_workspace() -> String {
    std::env::current_dir()
        .map(|p| p.to_string_lossy().replace('\\', "/"))
        .unwrap_or_default()
}

/// Spawn one contribution with the envelope on stdin and JSON on stdout.
fn run_exec(
    dir: &str,
    command: &str,
    legacy: bool,
    env_read: &[String],
    stdin_text: &str,
    timeout_ms: u64,
) -> Result<(String, String, i64), String> {
    let words = crate::plugin_tools::pl_split_shell_words(command);
    if words.is_empty() {
        return Err("empty command".to_string());
    }
    let mut cmd = hidden_command(&words[0]);
    cmd.args(&words[1..])
        .current_dir(dir)
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());
    if !legacy {
        cmd.env_clear();
        for (key, value) in pl_restricted_env(env_read) {
            cmd.env(key, value);
        }
    }
    let mut child = cmd.spawn().map_err(|e| format!("spawn: {e}"))?;
    let input = stdin_text.to_string();
    let mut stdin_handle = child.stdin.take();
    let writer = std::thread::spawn(move || {
        if let Some(mut pipe) = stdin_handle.take() {
            let _ = pipe.write_all(input.as_bytes());
        }
    });
    let out_buf = std::sync::Arc::new(Mutex::new(Vec::<u8>::new()));
    let err_buf = std::sync::Arc::new(Mutex::new(Vec::<u8>::new()));
    let mut stdout_handle = child.stdout.take();
    let out_reader = {
        let buf = out_buf.clone();
        std::thread::spawn(move || {
            if let Some(mut pipe) = stdout_handle.take() {
                let mut chunk = [0u8; 8192];
                loop {
                    match pipe.read(&mut chunk) {
                        Ok(0) | Err(_) => break,
                        Ok(n) => {
                            let mut guard = buf.lock().unwrap();
                            if guard.len() <= 1_048_576 {
                                guard.extend_from_slice(&chunk[..n]);
                            }
                        }
                    }
                }
            }
        })
    };
    let mut stderr_handle = child.stderr.take();
    let err_reader = {
        let buf = err_buf.clone();
        std::thread::spawn(move || {
            if let Some(mut pipe) = stderr_handle.take() {
                let mut chunk = [0u8; 8192];
                loop {
                    match pipe.read(&mut chunk) {
                        Ok(0) | Err(_) => break,
                        Ok(n) => {
                            let mut guard = buf.lock().unwrap();
                            if guard.len() <= 1_048_576 {
                                guard.extend_from_slice(&chunk[..n]);
                            }
                        }
                    }
                }
            }
        })
    };
    let deadline = Instant::now() + Duration::from_millis(timeout_ms);
    let mut timed_out = false;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Some(status),
            Ok(None) => {
                if Instant::now() >= deadline {
                    timed_out = true;
                    let _ = child.kill();
                    break None;
                }
                std::thread::sleep(Duration::from_millis(10));
            }
            Err(_) => break None,
        }
    };
    let _ = child.wait();
    let _ = writer.join();
    let _ = out_reader.join();
    let _ = err_reader.join();
    let stdout = String::from_utf8_lossy(&out_buf.lock().unwrap()).into_owned();
    let stderr = String::from_utf8_lossy(&err_buf.lock().unwrap()).into_owned();
    if timed_out {
        return Err(format!("timed out after {timeout_ms}ms"));
    }
    let code = status.and_then(|s| s.code()).map(|c| c as i64).unwrap_or(-1);
    Ok((stdout, stderr, code))
}

/// Envelope for one contribution call; legacy manifests still get raw args.
pub(crate) fn envelope(manifest: &PlManifest, kind: &str, id: &str, args: &Value, cwd: &str) -> String {
    if manifest.legacy || manifest.schema != PLUGIN_SCHEMA_V2 {
        return serde_json::to_string(args).unwrap_or_else(|_| "{}".to_string());
    }
    serde_json::json!({
        "api": 1,
        "plugin": manifest.id,
        "contribution": {"type": kind, "id": id},
        "args": args,
        "context": {"cwd": cwd, "workspace": cwd},
        "config": manifest.config_defaults,
    })
    .to_string()
}

/// Execute a plugin-contributed tool. `None` means "not a plugin tool".
pub(crate) fn execute_tool(
    req: &TurnRequest,
    name: &str,
    args: &Value,
) -> Option<(String, bool)> {
    let entry = find_tool(&req.workspace, name)?;
    let timeout_ms = entry
        .tool
        .run
        .timeout_ms
        .unwrap_or(600_000)
        .clamp(1, 600_000) as u64;
    let stdin_text = envelope(&entry.manifest, "tool", name, args, &req.workspace);
    let started = Instant::now();
    let mode;
    let outcome = match entry.tool.run.exec.clone() {
        Some(exec) => {
            mode = "exec";
            run_exec(
                &entry.dir,
                &exec,
                entry.legacy,
                &entry.manifest.permissions.env_read,
                &stdin_text,
                timeout_ms,
            )
        }
        None => {
            mode = "import";
            crate::plugin_sidecar::call_import(
                &entry.manifest,
                entry.tool.run.import.as_deref(),
                "tool",
                name,
                args,
                &req.workspace,
                timeout_ms,
            )
            .map(|value| (value, String::new(), 0i64))
        }
    };
    let duration = started.elapsed().as_millis();
    match outcome {
        Ok((stdout, stderr, code)) => {
            log_block(
                &req.workspace,
                &format!(
                    "[TOOL: {name}] [PLUGIN: {}] [STATUS: {}] [MODE: {mode}] [DURATION: {duration}ms]",
                    entry.plugin_id,
                    if code == 0 { "SUCCESS" } else { "FAILED" }
                ),
                &format!(
                    "Stdout:\n{}\nStderr:\n{}",
                    if stdout.trim().is_empty() { "(none)" } else { stdout.trim() },
                    if stderr.trim().is_empty() { "(none)" } else { stderr.trim() }
                ),
            );
            if code == 0 {
                Some((stdout.trim().to_string(), false))
            } else {
                let detail = if stderr.trim().is_empty() {
                    format!("exit code {code}")
                } else {
                    stderr.trim().to_string()
                };
                Some((format!("[Hook Execution Error] {detail}"), true))
            }
        }
        Err(error) => {
            log_block(
                &req.workspace,
                &format!(
                    "[TOOL: {name}] [PLUGIN: {}] [STATUS: FAILED] [MODE: {mode}]",
                    entry.plugin_id
                ),
                &format!("Error: {error}"),
            );
            let prefix = if error.starts_with('[') {
                String::new()
            } else {
                "[Hook Execution Error] ".to_string()
            };
            Some((format!("{prefix}{error}"), true))
        }
    }
}

/// Append one telemetry block to `<workspace>/plugins/hooks.log`.
fn log_block(workspace: &str, header: &str, body: &str) {
    let dir = Path::new(workspace).join("plugins");
    if std::fs::create_dir_all(&dir).is_err() {
        return;
    }
    let line = format!(
        "[{}] {header}\n{body}\n{}\n",
        chrono::Utc::now().to_rfc3339(),
        "-".repeat(80)
    );
    if let Ok(mut file) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(dir.join("hooks.log"))
    {
        let _ = file.write_all(line.as_bytes());
    }
}

/// Run every hook for one event and fold their decisions.
pub(crate) fn run_event_decision(
    workspace: &str,
    event: &str,
    context: &Value,
) -> Option<EventDecision> {
    let aliases = event_aliases(event);
    if aliases.is_empty() {
        return None;
    }
    let entries: Vec<PluginEventEntry> = with_registry(workspace, |r| {
        r.events
            .iter()
            .filter(|e| aliases.contains(&e.event.as_str()))
            .cloned()
            .collect()
    });
    if entries.is_empty() {
        return None;
    }
    let mut decision: Option<EventDecision> = None;
    let tool_name = context.get("toolName").and_then(|v| v.as_str()).unwrap_or("");
    for entry in entries {
        if !entry.on_tools.is_empty() && !entry.on_tools.iter().any(|t| t == tool_name) {
            continue;
        }
        let manifest_stub = PlManifest {
            id: entry.plugin_id.clone(),
            name: entry.plugin_id.clone(),
            version: String::new(),
            description: String::new(),
            author: None,
            schema: String::new(),
            legacy: entry.legacy,
            dir_name: entry.dir_name.clone(),
            dir: entry.dir.clone(),
            source_file: String::new(),
            kind: Vec::new(),
            engine_entry: None,
            engine_superagent: None,
            config_defaults: Value::Null,
            permissions: Default::default(),
            tools: Vec::new(),
            commands: Vec::new(),
            events: Vec::new(),
            prompts: Vec::new(),
            skills: Vec::new(),
            providers: Vec::new(),
            channels: Vec::new(),
            http: Vec::new(),
            ui: Vec::new(),
        };
        let stdin_text = envelope(&manifest_stub, "event", event, context, workspace);
        let started = Instant::now();
        let outcome = match entry.run.exec.clone() {
            Some(exec) => run_exec(
                &entry.dir,
                &exec,
                entry.legacy,
                &entry.env_read,
                &stdin_text,
                entry.timeout_ms,
            ),
            None => crate::plugin_sidecar::call_import(
                &manifest_stub,
                entry.run.import.as_deref(),
                "event",
                event,
                context,
                workspace,
                entry.timeout_ms,
            )
            .map(|value| (value, String::new(), 0i64)),
        };
        let duration = started.elapsed().as_millis();
        let Ok((stdout, stderr, code)) = outcome else {
            // Fail-open: a hook timeout or crash is logged, never fatal.
            log_block(
                workspace,
                &format!(
                    "[EVENT: {event}] [HOOK: {}] [STATUS: FAILED] [DURATION: {duration}ms]",
                    entry.plugin_id
                ),
                &format!("Error: {}", outcome.err().unwrap_or_default()),
            );
            continue;
        };
        log_block(
            workspace,
            &format!(
                "[EVENT: {event}] [HOOK: {}] [STATUS: {}] [DURATION: {duration}ms]",
                entry.plugin_id,
                if code == 0 { "SUCCESS" } else { "FAILED" }
            ),
            &format!(
                "Stdout:\n{}\nStderr:\n{}",
                if stdout.trim().is_empty() { "(none)" } else { stdout.trim() },
                if stderr.trim().is_empty() { "(none)" } else { stderr.trim() }
            ),
        );
        let trimmed = stdout.trim();
        if !trimmed.starts_with('{') {
            continue;
        }
        let Ok(parsed) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };
        if parsed.get("decision").and_then(|v| v.as_str()) == Some("deny") && entry.can_deny {
            let reason = parsed
                .get("reason")
                .and_then(|v| v.as_str())
                .unwrap_or("denied")
                .to_string();
            return Some(EventDecision {
                denied: true,
                reason: Some(reason),
                patch: None,
                plugin_id: Some(entry.plugin_id),
            });
        }
        if entry.can_patch {
            if let Some(patch) = parsed.get("patch").filter(|p| p.is_object()) {
                let current = decision.get_or_insert_with(EventDecision::default);
                current.patch = Some(patch.clone());
                current.plugin_id = Some(entry.plugin_id);
            }
        }
    }
    decision
}

/// Fire an event whose decision is not acted upon (post hooks, command hooks).
pub(crate) fn run_event(workspace: &str, event: &str, context: &Value) {
    let _ = run_event_decision(workspace, event, context);
}

/// Execute a plugin-contributed slash command, with `pre_command` /
/// `post_command` around it. Returns `None` when no plugin owns the name.
///
/// The native Core has no generic slash router yet, so this is the runtime
/// contract a router must call; the hooks below are the real implementations of
/// the two command events.
pub(crate) fn run_command(workspace: &str, name: &str, args: &str) -> Option<(String, bool)> {
    let entry: PluginCommandEntry = with_registry(workspace, |r| {
        r.commands
            .iter()
            .filter(|c| c.name == name || c.aliases.iter().any(|a| a == name))
            .max_by_key(|c| c.precedence)
            .cloned()
    })?;
    let command_line = if args.trim().is_empty() {
        format!("/{name}")
    } else {
        format!("/{name} {}", args.trim())
    };
    let context = serde_json::json!({"command": command_line, "name": name, "args": args});
    if let Some(decision) = run_event_decision(workspace, "pre_command", &context) {
        if decision.denied {
            return Some((
                format!(
                    "Error: Command \"{command_line}\" was blocked by plugin \"{}\": {}",
                    decision.plugin_id.clone().unwrap_or_else(|| "unknown".to_string()),
                    decision.reason.clone().unwrap_or_else(|| "denied".to_string())
                ),
                true,
            ));
        }
    }
    let timeout_ms = entry.run.timeout_ms.unwrap_or(600_000).clamp(1, 600_000) as u64;
    let args_value = serde_json::json!({"args": args});
    let started = Instant::now();
    let outcome = match entry.run.exec.clone() {
        Some(exec) => run_exec(
            &entry.dir,
            &exec,
            entry.legacy,
            &entry.env_read,
            &envelope(&entry.manifest, "command", name, &args_value, workspace),
            timeout_ms,
        )
        .map(|(stdout, _stderr, code)| (stdout, code)),
        None => crate::plugin_sidecar::call_import(
            &entry.manifest,
            entry.run.import.as_deref(),
            "command",
            name,
            &args_value,
            workspace,
            timeout_ms,
        )
        .map(|value| (value, 0i64)),
    };
    let duration = started.elapsed().as_millis();
    let (output, is_error) = match outcome {
        Ok((stdout, code)) if code == 0 => (stdout.trim().to_string(), false),
        Ok((stdout, code)) => (
            format!("[Hook Command Error] exit code {code}: {}", stdout.trim()),
            true,
        ),
        Err(error) => (format!("[Hook Command Error] {error}"), true),
    };
    log_block(
        workspace,
        &format!(
            "[COMMAND: {command_line}] [HOOK: {}] [STATUS: {}] [DURATION: {duration}ms]",
            entry.plugin_id,
            if is_error { "FAILED" } else { "SUCCESS" }
        ),
        &format!("Output:\n{output}"),
    );
    run_event(
        workspace,
        "post_command",
        &serde_json::json!({
            "command": command_line,
            "name": name,
            "args": args,
            "result": output,
        }),
    );
    Some((output, is_error))
}

pub(crate) use crate::plugin_prompts::prompt_block;

/// `/plugin` status text for the native Core.
pub(crate) fn status_text(workspace: &str) -> Value {
    let registry = loaded(workspace);
    serde_json::json!({
        "workspace": registry.workspace,
        "tools": registry.tools.iter().map(|t| serde_json::json!({
            "name": t.tool.name,
            "plugin": t.plugin_id,
            "tier": t.tool.tier,
            "risk": t.tool.risk,
            "runtime": if t.tool.run.exec.is_some() { "exec" } else { "import" },
        })).collect::<Vec<_>>(),
        "events": registry.events.iter().map(|e| serde_json::json!({
            "event": e.event,
            "plugin": e.plugin_id,
            "onTools": e.on_tools,
            "canDeny": e.can_deny,
            "canPatch": e.can_patch,
        })).collect::<Vec<_>>(),
        "prompts": registry.prompts.iter().map(|p| serde_json::json!({
            "id": p.prompt.id,
            "plugin": p.plugin_id,
            "slot": p.prompt.slot,
        })).collect::<Vec<_>>(),
        "commands": registry.commands.iter().map(|c| serde_json::json!({
            "name": c.name,
            "plugin": c.plugin_id,
            "runtime": if c.run.exec.is_some() { "exec" } else { "import" },
            "routed": true,
        })).collect::<Vec<_>>(),
        "sidecars": crate::plugin_sidecar::live_pids()
            .into_iter()
            .map(|(dir, pid)| serde_json::json!({"dir": dir, "pid": pid}))
            .collect::<Vec<_>>(),
        "surfaces": {
            "providers": registry.surfaces.providers.iter().map(|p| serde_json::json!({
                "id": p.id, "label": p.label, "baseUrl": p.base_url, "plugin": p.plugin_id,
            })).collect::<Vec<_>>(),
            "channels": registry.surfaces.channels.iter().map(|c| serde_json::json!({
                "id": c.id, "label": c.label, "allowAll": c.allow_all,
                "allowedUserIds": c.allowed_user_ids, "plugin": c.plugin_id,
            })).collect::<Vec<_>>(),
            "http": registry.surfaces.http.iter().map(|r| serde_json::json!({
                "id": r.id, "method": r.method, "path": r.path, "auth": r.auth,
                "verify": r.verify, "plugin": r.plugin_id,
            })).collect::<Vec<_>>(),
            "ui": registry.surfaces.ui.iter().map(|v| serde_json::json!({
                "id": v.id, "slot": v.slot, "title": v.title, "plugin": v.plugin_id,
            })).collect::<Vec<_>>(),
            "diagnostics": registry.surfaces.diagnostics,
        },
        "diagnostics": registry.diagnostics,
    })
}
