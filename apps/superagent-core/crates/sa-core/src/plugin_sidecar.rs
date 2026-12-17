//! JavaScript sidecar for `run.import` plugin contributions (design note P3).
//!
//! A plugin that exposes `activate`/`handle` cannot run inside the Rust host, so
//! one child process per plugin hosts the module and speaks NDJSON over
//! stdin/stdout:
//!
//! ```text
//! → {"type":"hello","plugin":"demo","dir":"...","entry":"index.js","config":{...}}
//! ← {"type":"ready","api":1,"plugin":"demo","handlers":["handle"],"pid":123}
//! → {"type":"call","id":"c1","export":"handle","envelope":{...}}
//! ← {"type":"result","id":"c1","ok":true,"value":"text"}
//! ```
//!
//! The child exits when its stdin closes, so a Core crash cannot leave an
//! orphan; a call timeout kills and evicts the process instead of hanging the
//! turn. This is not a sandbox: the plugin runs with the user's privileges,
//! exactly like the TypeScript in-process loader did.

use std::collections::HashMap;
use std::io::{BufRead as _, BufReader, Write as _};
use std::path::Path;
use std::sync::mpsc::{channel, Receiver, RecvTimeoutError};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde_json::Value;

use crate::host::{current_config, hidden_command};
use crate::plugin_tools::{pl_restricted_env, PlManifest};

/// Sidecar host script. Written next to the profile so a spawned child never
/// depends on the workspace, and rewritten whenever the content changes.
const HOST_SCRIPT: &str = r##"const readline = require("node:readline");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

let pluginModule = null;

function send(obj) { process.stdout.write(JSON.stringify(obj) + "\n"); }

function formatResult(result) {
  if (result === undefined || result === null) return "";
  if (typeof result === "string") return result;
  if (typeof result === "object" && "stdout" in result) {
    return typeof result.stdout === "string" ? result.stdout : JSON.stringify(result);
  }
  return JSON.stringify(result);
}

function resolveHandler(exportName) {
  if (!pluginModule) return undefined;
  if (exportName && typeof pluginModule[exportName] === "function") return pluginModule[exportName];
  if (typeof pluginModule.handle === "function") return pluginModule.handle;
  if (typeof pluginModule === "function") return pluginModule;
  return undefined;
}

const rl = readline.createInterface({ input: process.stdin });

rl.on("line", async (line) => {
  const text = line.trim();
  if (!text) return;
  let msg;
  try { msg = JSON.parse(text); } catch { send({ type: "error", error: "protocol: bad json" }); return; }

  if (msg.type === "hello") {
    try {
      const entry = path.resolve(msg.dir, msg.entry || "index.js");
      const imported = await import(pathToFileURL(entry).href);
      pluginModule = imported && imported.default ? imported.default : imported;
      if (pluginModule && typeof pluginModule.activate === "function") {
        await pluginModule.activate({
          pluginId: msg.plugin,
          dir: msg.dir,
          config: msg.config || {},
          log: (level, message) => process.stderr.write("[" + msg.plugin + "] " + level + " " + message + "\n"),
        });
      }
      const handlers = pluginModule ? Object.keys(pluginModule).filter((k) => typeof pluginModule[k] === "function") : [];
      send({ type: "ready", api: 1, plugin: msg.plugin, handlers, pid: process.pid });
    } catch (error) {
      send({ type: "ready-error", api: 1, error: String((error && error.message) || error) });
    }
    return;
  }

  if (msg.type === "call") {
    const handler = resolveHandler(msg.export);
    if (!handler) {
      send({ type: "result", id: msg.id, ok: false, error: 'plugin exports no callable handler for "' + (msg.export || "default") + '"' });
      return;
    }
    try {
      const value = await handler(msg.envelope);
      send({ type: "result", id: msg.id, ok: true, value: formatResult(value) });
    } catch (error) {
      send({ type: "result", id: msg.id, ok: false, error: String((error && error.message) || error) });
    }
    return;
  }

  if (msg.type === "dispose") {
    try {
      if (pluginModule && typeof pluginModule.dispose === "function") await pluginModule.dispose();
    } catch {}
    send({ type: "disposed" });
    process.exit(0);
  }

  if (msg.type === "ping") { send({ type: "pong" }); return; }
  send({ type: "error", error: "protocol: unknown type" });
});

process.stdin.on("end", () => process.exit(0));
"##;

struct Sidecar {
    child: std::process::Child,
    stdin: std::process::ChildStdin,
    rx: Receiver<String>,
    stderr_tail: Arc<Mutex<Vec<String>>>,
    pid: u32,
    next_id: u64,
    last_used: Instant,
}

static SIDECARS: OnceLock<Mutex<HashMap<String, Sidecar>>> = OnceLock::new();
static RESTARTS: OnceLock<Mutex<HashMap<String, (u32, Instant)>>> = OnceLock::new();

fn sidecars() -> &'static Mutex<HashMap<String, Sidecar>> {
    SIDECARS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn restart_state() -> &'static Mutex<HashMap<String, (u32, Instant)>> {
    RESTARTS.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Configured knobs (`plugins.sidecar.*`), with the documented defaults.
struct SidecarSettings {
    enabled: bool,
    node_path: String,
    start_timeout_ms: u64,
    max_line_bytes: u64,
    idle_unload_seconds: u64,
    max_sidecars: usize,
    max_restarts: u32,
}

fn settings() -> SidecarSettings {
    let config = crate::misc_tools::load_model_config_json();
    let sidecar = config.pointer("/plugins/sidecar");
    let get_u64 = |key: &str, default: u64| {
        sidecar
            .and_then(|s| s.get(key))
            .and_then(|v| v.as_u64())
            .unwrap_or(default)
    };
    SidecarSettings {
        enabled: sidecar
            .and_then(|s| s.get("enabled"))
            .and_then(|v| v.as_bool())
            .unwrap_or(true),
        node_path: sidecar
            .and_then(|s| s.get("nodePath"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string(),
        start_timeout_ms: get_u64("startTimeoutMs", 3000).max(1),
        max_line_bytes: get_u64("maxLineBytes", 8 * 1024 * 1024).max(1024),
        idle_unload_seconds: get_u64("idleUnloadSeconds", 300),
        max_sidecars: get_u64("maxSidecars", 8).max(1) as usize,
        max_restarts: get_u64("maxRestartsPer10Min", 3) as u32,
    }
}

/// First JavaScript runtime available on this host: the configured override,
/// then Bun (the repository runtime), then Node.
pub(crate) fn resolve_runtime() -> Option<String> {
    let configured = settings().node_path;
    if !configured.is_empty() {
        return Some(configured);
    }
    for candidate in ["bun", "node"] {
        let Ok(output) = hidden_command(candidate).arg("--version").output() else {
            continue;
        };
        if output.status.success() {
            return Some(candidate.to_string());
        }
    }
    None
}

fn host_script_path() -> std::path::PathBuf {
    Path::new(&current_config().config_dir)
        .join("plugin-sidecar")
        .join("host.js")
}

fn ensure_host_script() -> Result<String, String> {
    let path = host_script_path();
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("sidecar dir: {e}"))?;
    }
    let current = std::fs::read_to_string(&path).unwrap_or_default();
    if current != HOST_SCRIPT {
        std::fs::write(&path, HOST_SCRIPT).map_err(|e| format!("sidecar write: {e}"))?;
    }
    Ok(path.to_string_lossy().replace('\\', "/"))
}

fn spawn(manifest: &PlManifest, entry: &str) -> Result<Sidecar, String> {
    let start_timeout = settings().start_timeout_ms;
    let runtime = resolve_runtime()
        .ok_or_else(|| "unresolved_runtime: no Bun or Node executable found for run.import".to_string())?;
    let script = ensure_host_script()?;
    let mut cmd = hidden_command(&runtime);
    cmd.arg(&script)
        .current_dir(&manifest.dir)
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());
    if !manifest.legacy {
        cmd.env_clear();
        for (key, value) in pl_restricted_env(&manifest.permissions.env_read) {
            cmd.env(key, value);
        }
    }
    let mut child = cmd.spawn().map_err(|e| format!("sidecar spawn: {e}"))?;
    let pid = child.id();
    let mut stdin = child.stdin.take().ok_or("sidecar stdin unavailable")?;
    let stdout = child.stdout.take().ok_or("sidecar stdout unavailable")?;
    let stderr = child.stderr.take();

    let (tx, rx) = channel::<String>();
    std::thread::spawn(move || {
        let reader = BufReader::new(stdout);
        for line in reader.lines() {
            match line {
                Ok(text) => {
                    if tx.send(text).is_err() {
                        break;
                    }
                }
                Err(_) => break,
            }
        }
    });
    let stderr_tail = Arc::new(Mutex::new(Vec::<String>::new()));
    if let Some(stderr) = stderr {
        let tail = stderr_tail.clone();
        std::thread::spawn(move || {
            let reader = BufReader::new(stderr);
            for line in reader.lines().map_while(Result::ok) {
                let mut guard = tail.lock().unwrap();
                if guard.len() >= 50 {
                    guard.remove(0);
                }
                guard.push(line);
            }
        });
    }

    let hello = serde_json::json!({
        "type": "hello",
        "api": 1,
        "plugin": manifest.id,
        "dir": manifest.dir,
        "entry": entry,
        "config": manifest.config_defaults,
    })
    .to_string();
    writeln!(stdin, "{hello}").map_err(|e| format!("sidecar hello: {e}"))?;
    let _ = stdin.flush();

    let deadline = Instant::now() + Duration::from_millis(start_timeout);
    loop {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            let _ = child.kill();
            return Err(format!(
                "PLUGIN_SIDECAR_START_TIMEOUT: no ready within {start_timeout}ms"
            ));
        }
        match rx.recv_timeout(remaining) {
            Ok(line) => {
                let Ok(parsed) = serde_json::from_str::<Value>(&line) else {
                    continue;
                };
                match parsed.get("type").and_then(|v| v.as_str()) {
                    Some("ready") => break,
                    Some("ready-error") => {
                        let _ = child.kill();
                        return Err(format!(
                            "sidecar load failed: {}",
                            parsed.get("error").and_then(|v| v.as_str()).unwrap_or("unknown")
                        ));
                    }
                    _ => continue,
                }
            }
            Err(RecvTimeoutError::Timeout) => {
                let _ = child.kill();
                return Err(format!(
                    "PLUGIN_SIDECAR_START_TIMEOUT: no ready within {start_timeout}ms"
                ));
            }
            Err(RecvTimeoutError::Disconnected) => {
                let _ = child.kill();
                let tail = stderr_tail.lock().unwrap().join("\n");
                return Err(format!("PLUGIN_SIDECAR_CRASH: {tail}"));
            }
        }
    }

    Ok(Sidecar {
        child,
        stdin,
        rx,
        stderr_tail,
        pid,
        next_id: 1,
        last_used: Instant::now(),
    })
}

fn retire(sidecar: &mut Sidecar) {
    let _ = writeln!(sidecar.stdin, "{}", serde_json::json!({"type": "dispose"}));
    let _ = sidecar.stdin.flush();
    std::thread::sleep(Duration::from_millis(50));
    let _ = sidecar.child.kill();
    let _ = sidecar.child.wait();
}

fn evict(key: &str) {
    let mut guard = sidecars().lock().unwrap_or_else(|e| e.into_inner());
    if let Some(mut sidecar) = guard.remove(key) {
        retire(&mut sidecar);
    }
}

/// True when the plugin exhausted its restart budget; cleared by reload.
fn is_degraded(key: &str) -> bool {
    let guard = restart_state().lock().unwrap_or_else(|e| e.into_inner());
    guard
        .get(key)
        .map(|(count, _)| *count >= settings().max_restarts && *count > 0)
        .unwrap_or(false)
}

fn note_hard_failure(key: &str) {
    let mut guard = restart_state().lock().unwrap_or_else(|e| e.into_inner());
    let now = Instant::now();
    let entry = guard.entry(key.to_string()).or_insert((0, now));
    if now.duration_since(entry.1) > Duration::from_secs(600) {
        *entry = (0, now);
    }
    entry.0 += 1;
}

fn note_success(key: &str) {
    let mut guard = restart_state().lock().unwrap_or_else(|e| e.into_inner());
    guard.remove(key);
}

/// Call one `run.import` contribution. Spawns (and caches) the plugin's sidecar
/// on first use; a timeout or protocol violation kills it so the next call gets
/// a clean process.
pub(crate) fn call_import(
    manifest: &PlManifest,
    export_name: Option<&str>,
    kind: &str,
    id: &str,
    args: &Value,
    cwd: &str,
    timeout_ms: u64,
) -> Result<String, String> {
    let config = settings();
    if !config.enabled {
        return Err("sidecar_disabled: plugins.sidecar.enabled is false".to_string());
    }
    if is_degraded(&manifest.dir) {
        return Err(format!(
            "PLUGIN_SIDECAR_DEGRADED: plugin \"{}\" exhausted its restart budget; reload plugins to retry",
            manifest.id
        ));
    }
    let entry = manifest
        .engine_entry
        .clone()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "index.js".to_string());
    let envelope = serde_json::json!({
        "api": 1,
        "plugin": manifest.id,
        "contribution": {"type": kind, "id": id},
        "args": args,
        "context": {"cwd": cwd, "workspace": cwd},
        "config": manifest.config_defaults,
    });
    let key = manifest.dir.clone();
    let mut guard = sidecars().lock().unwrap_or_else(|e| e.into_inner());
    // Idle unload: no background sweeper thread; the next call does the work.
    if config.idle_unload_seconds > 0 {
        let now = Instant::now();
        let stale: Vec<String> = guard
            .iter()
            .filter(|(_, s)| {
                now.duration_since(s.last_used) > Duration::from_secs(config.idle_unload_seconds)
            })
            .map(|(k, _)| k.clone())
            .collect();
        for stale_key in stale {
            if let Some(mut sidecar) = guard.remove(&stale_key) {
                retire(&mut sidecar);
            }
        }
    }
    if !guard.contains_key(&key) {
        while guard.len() >= config.max_sidecars {
            let oldest = guard
                .iter()
                .min_by_key(|(_, s)| s.last_used)
                .map(|(k, _)| k.clone());
            match oldest {
                Some(oldest_key) => {
                    if let Some(mut sidecar) = guard.remove(&oldest_key) {
                        retire(&mut sidecar);
                    }
                }
                None => break,
            }
        }
        let sidecar = spawn(manifest, &entry)?;
        guard.insert(key.clone(), sidecar);
    }
    let sidecar = guard.get_mut(&key).expect("sidecar inserted");
    let call_id = format!("c{}", sidecar.next_id);
    sidecar.next_id += 1;
    let message = serde_json::json!({
        "type": "call",
        "id": call_id,
        "export": export_name.unwrap_or(""),
        "envelope": envelope,
    })
    .to_string();
    if writeln!(sidecar.stdin, "{message}").is_err() || sidecar.stdin.flush().is_err() {
        drop(guard);
        evict(&key);
        return Err("PLUGIN_SIDECAR_CRASH: stdin closed".to_string());
    }

    let deadline = Instant::now() + Duration::from_millis(timeout_ms);
    let outcome = loop {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            break Err(format!("PLUGIN_SIDECAR_TIMEOUT: no result within {timeout_ms}ms"));
        }
        match sidecar.rx.recv_timeout(remaining) {
            Ok(line) => {
                if line.len() as u64 > config.max_line_bytes {
                    break Err("PLUGIN_SIDECAR_PROTOCOL: line exceeds maxLineBytes".to_string());
                }
                let Ok(parsed) = serde_json::from_str::<Value>(&line) else {
                    break Err("PLUGIN_SIDECAR_PROTOCOL: non-JSON line".to_string());
                };
                if parsed.get("type").and_then(|v| v.as_str()) != Some("result") {
                    continue;
                }
                if parsed.get("id").and_then(|v| v.as_str()) != Some(call_id.as_str()) {
                    continue;
                }
                let ok = parsed.get("ok").and_then(|v| v.as_bool()).unwrap_or(false);
                if ok {
                    let value = parsed
                        .get("value")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string();
                    break Ok(value);
                }
                let error = parsed
                    .get("error")
                    .and_then(|v| v.as_str())
                    .unwrap_or("handler failed")
                    .to_string();
                break Err(format!("[Plugin Import Error] {error}"));
            }
            Err(RecvTimeoutError::Timeout) => {
                break Err(format!("PLUGIN_SIDECAR_TIMEOUT: no result within {timeout_ms}ms"))
            }
            Err(RecvTimeoutError::Disconnected) => {
                let tail = sidecar.stderr_tail.lock().unwrap().join("\n");
                break Err(format!("PLUGIN_SIDECAR_CRASH: {tail}"));
            }
        }
    };
    if let Some(sidecar) = guard.get_mut(&key) {
        sidecar.last_used = Instant::now();
    }
    drop(guard);
    // Only a hard failure (timeout, protocol, crash) retires the process; a
    // handler-level error returns the message and keeps the module loaded.
    if matches!(
        &outcome,
        Err(message)
            if message.starts_with("PLUGIN_SIDECAR_TIMEOUT")
                || message.starts_with("PLUGIN_SIDECAR_PROTOCOL")
                || message.starts_with("PLUGIN_SIDECAR_CRASH")
    ) {
        evict(&key);
        note_hard_failure(&key);
        if is_degraded(&key) {
            return Err(format!(
                "PLUGIN_SIDECAR_DEGRADED: plugin \"{}\" exhausted its restart budget; reload plugins to retry",
                manifest.id
            ));
        }
    } else if outcome.is_ok() {
        note_success(&key);
    }
    outcome
}

/// Live sidecar processes, for diagnostics.
pub(crate) fn live_pids() -> Vec<(String, u32)> {
    let guard = sidecars().lock().unwrap_or_else(|e| e.into_inner());
    guard.iter().map(|(k, v)| (k.clone(), v.pid)).collect()
}

/// Retire every sidecar (Core shutdown / plugin reload).
pub(crate) fn shutdown() {
    {
        let mut guard = sidecars().lock().unwrap_or_else(|e| e.into_inner());
        let keys: Vec<String> = guard.keys().cloned().collect();
        for key in keys {
            if let Some(mut sidecar) = guard.remove(&key) {
                retire(&mut sidecar);
            }
        }
    }
    restart_state()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clear();
}
