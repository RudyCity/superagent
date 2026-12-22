// Rune natives family: the sa_* host functions exposed to the Rune
// script (json/string helpers, db_query/exec, session/pending/
// question/plan ledgers, permission prompts and workspace receipts).
use std::io::{self, Write as _};
use std::net::{IpAddr, Ipv4Addr, SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use std::sync::mpsc;

use rune::Module;
use rusqlite::{params_from_iter, types::Value as SqlValue, Connection, OpenFlags};
use sha1::{Digest, Sha1};
use serde_json::{Map, Value};

use crate::host::{
    current_config, home_dir, resolve_path, state, LiveSession, PendingPermission,
    HostState, PendingPlan, PendingQuestion, TurnRequest,
};
use crate::turn_journal::{broadcast_event_json, new_uuid, start_turn};

#[rune::function(keep)]
pub(crate) fn sa_print(text: &str) {
    let mut stdout = io::stdout().lock();
    let _ = stdout.write_all(text.as_bytes());
    let _ = stdout.flush();
}

#[rune::function(keep)]
pub(crate) fn sa_eprint(text: &str) {
    let mut stderr = io::stderr().lock();
    let _ = stderr.write_all(text.as_bytes());
    let _ = stderr.flush();
}

#[rune::function(keep)]
pub(crate) fn sa_args() -> Vec<String> {
    state().lock().unwrap().args.clone()
}

#[rune::function(keep)]
pub(crate) fn sa_now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

#[rune::function(keep)]
pub(crate) fn sa_version() -> String {
    current_config().version
}

#[rune::function(keep)]
pub(crate) fn sa_port() -> i64 {
    current_config().port
}

#[rune::function(keep)]
pub(crate) fn sa_pid() -> i64 {
    std::process::id() as i64
}

/// Pid the supervisor recorded for this worker generation (the TS parent
/// process that spawned this binary via nativeCoreSpawn). Supervised daemon
/// lifecycle verification compares it against the checkpoint worker pid;
/// standalone launches fall back to this process's own pid.
#[rune::function(keep)]
pub(crate) fn sa_worker_pid() -> i64 {
    std::env::var("SUPERAGENT_CORE_WORKER_PID")
        .ok()
        .and_then(|v| v.parse::<i64>().ok())
        .filter(|p| *p > 0)
        .unwrap_or_else(|| i64::from(std::process::id()))
}

#[rune::function(keep)]
pub(crate) fn sa_server_auth_token() -> String {
    std::env::var("SUPERAGENT_SERVER_AUTH_TOKEN").unwrap_or_default()
}

#[rune::function(keep)]
pub(crate) fn sa_config_dir() -> String {
    current_config().config_dir
}

/// Wizard-safe config write (slice 171): atomic model-config.json
/// replacement with a .bak snapshot of the previous file.
#[rune::function(keep)]
pub(crate) fn sa_write_config(filename: &str, content: &str) -> bool {
    let name = std::path::Path::new(filename)
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_default();
    if !matches!(
        name.as_str(),
        "model-config.json" | "mcp-tool-exposure.json" | "mcp-connected-clients.json"
    ) {
        return false;
    }
    let dir = std::path::PathBuf::from(current_config().config_dir);
    let target = dir.join(&name);
    if std::fs::read_to_string(&target).is_ok() {
        let _ = std::fs::copy(&target, dir.join(format!("{name}.bak")));
    }
    let tmp = dir.join(format!(".{name}.{}.tmp", std::process::id()));
    if std::fs::write(&tmp, content).is_err() {
        return false;
    }
    std::fs::rename(&tmp, &target).is_ok()
}

/// Canonical SSH workspace URL for a target string (either
/// ssh://user@host:port/path or user@host[:port]:/path form), or
/// "" when the target does not parse as an SSH workspace.
#[rune::function(keep)]
pub(crate) fn sa_ssh_canonical_workspace(text: &str) -> String {
    match crate::ssh_proxy::parse_ssh_target(text) {
        Some(cfg) => crate::ssh_proxy::canonical_ssh_url(&cfg),
        None => String::new(),
    }
}

/// Configure the global SSH proxy for a workspace target and test
/// the connection. Returns "" on success or the error message.
#[rune::function(keep)]
pub(crate) fn sa_ssh_configure(target: &str) -> String {
    match crate::ssh_proxy::configure(target) {
        Ok(_canonical) => String::new(),
        Err(e) => e,
    }
}

fn mixed_ssh_paths_match(ssh_path: &str, plain_path: &str) -> bool {
    let s = ssh_path.trim_end_matches('/');
    let s = if s.is_empty() { "/" } else { s };
    let p = plain_path.replace('\\', "/");
    let p = p.trim_end_matches('/');
    let p = if p.is_empty() { "/" } else { p };
    s == p || s.starts_with(&format!("{p}/"))
}

#[rune::function(keep)]
pub(crate) fn sa_mixed_ssh_subpath(ssh_path: &str, plain_path: &str) -> bool {
    crate::ssh_proxy::current_any().is_some() && mixed_ssh_paths_match(ssh_path, plain_path)
}

#[rune::function(keep)]
pub(crate) fn sa_chain_node_matches(chain_ref: &str, phys_path: &str) -> bool {
    let chain_id = chain_ref.strip_prefix("chain:").unwrap_or(chain_ref);
    let cfg = crate::misc_tools::load_model_config_json();
    let Some(chains) = cfg.get("workspaceChains").and_then(|v| v.as_array()) else {
        return false;
    };
    let Some(chain) = chains
        .iter()
        .find(|c| c.get("id").and_then(|v| v.as_str()) == Some(chain_id))
    else {
        return false;
    };
    let Some(nodes) = chain.get("nodes").and_then(|v| v.as_array()) else {
        return false;
    };
    let phys = sa_resolve_path(phys_path)
        .replace('\\', "/")
        .trim_end_matches('/')
        .to_lowercase();
    nodes.iter().any(|node| {
        let Some(path) = node.get("path").and_then(|v| v.as_str()) else {
            return false;
        };
        let resolved = sa_resolve_path(path)
            .replace('\\', "/")
            .trim_end_matches('/')
            .to_lowercase();
        phys == resolved || phys.starts_with(&format!("{resolved}/"))
    })
}

pub(crate) fn workspace_chain_local_nodes(workspace: &str) -> Vec<(String, String)> {
    let cfg = crate::misc_tools::load_model_config_json();
    let normalized_key = crate::host::resolve_path(workspace)
        .replace('\\', "/")
        .trim_end_matches('/')
        .to_lowercase();
    let scoped_ids = cfg.get("activeWorkspaceChainIds").and_then(|v| v.as_object());
    let chain_id: Option<String> = match scoped_ids.and_then(|m| m.get(&normalized_key)) {
        Some(value) if value.is_null() => None,
        Some(value) => value.as_str().map(|s| s.to_string()),
        None => cfg
            .get("activeWorkspaceChainId")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string()),
    };
    let Some(chain_id) = chain_id else {
        return Vec::new();
    };
    let Some(chains) = cfg.get("workspaceChains").and_then(|v| v.as_array()) else {
        return Vec::new();
    };
    let Some(chain) = chains
        .iter()
        .find(|c| c.get("id").and_then(|v| v.as_str()) == Some(chain_id.as_str()))
    else {
        return Vec::new();
    };
    let Some(nodes) = chain.get("nodes").and_then(|v| v.as_array()) else {
        return Vec::new();
    };
    nodes
        .iter()
        .filter(|n| n.get("type").and_then(|v| v.as_str()) == Some("local"))
        .filter_map(|n| {
            let id = n.get("id").and_then(|v| v.as_str())?.trim().to_string();
            let path = n.get("path").and_then(|v| v.as_str())?.trim().to_string();
            if id.is_empty() || path.is_empty() {
                None
            } else {
                Some((id, path))
            }
        })
        .collect()
}

#[rune::function(keep)]
pub(crate) fn sa_active_dev_hook() -> String {
    crate::host::state()
        .lock()
        .unwrap()
        .active_dev_hook
        .clone()
        .unwrap_or_default()
}

#[rune::function(keep)]
pub(crate) fn sa_set_active_dev_hook(name: &str) {
    let trimmed = name.trim();
    let lower = trimmed.to_lowercase();
    let mut guard = crate::host::state().lock().unwrap();
    if trimmed.is_empty() || matches!(lower.as_str(), "off" | "stop" | "clear" | "none") {
        guard.active_dev_hook = None;
    } else {
        guard.active_dev_hook = Some(trimmed.to_string());
    }
}

#[rune::function(keep)]
pub(crate) fn sa_workspace_chain_notice(workspace: &str) -> String {
    let cfg = crate::misc_tools::load_model_config_json();
    let normalized_key = crate::host::resolve_path(workspace)
        .replace('\\', "/")
        .trim_end_matches('/')
        .to_lowercase();
    let scoped_ids = cfg.get("activeWorkspaceChainIds").and_then(|v| v.as_object());
    let chain_id: Option<String> = match scoped_ids.and_then(|m| m.get(&normalized_key)) {
        Some(value) if value.is_null() => None,
        Some(value) => value.as_str().map(|s| s.to_string()),
        None => cfg
            .get("activeWorkspaceChainId")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string()),
    };
    let Some(chain_id) = chain_id else {
        return String::new();
    };
    let Some(chains) = cfg.get("workspaceChains").and_then(|v| v.as_array()) else {
        return String::new();
    };
    let Some(chain) = chains
        .iter()
        .find(|c| c.get("id").and_then(|v| v.as_str()) == Some(chain_id.as_str()))
    else {
        return String::new();
    };
    let Some(nodes) = chain.get("nodes").and_then(|v| v.as_array()) else {
        return String::new();
    };
    let primary_id = chain
        .get("primaryNodeId")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let chain_name = chain
        .get("name")
        .and_then(|v| v.as_str())
        .unwrap_or(chain_id.as_str());
    let mut lines: Vec<String> = vec![format!("Chain: {chain_name} ({chain_id})")];
    if let Some(desc) = chain.get("description").and_then(|v| v.as_str()) {
        if !desc.is_empty() {
            lines.push(format!("Description: {desc}"));
        }
    }
    lines.push(String::new());
    lines.push("Nodes:".to_string());
    let mut active_node: Option<(String, String, String, String)> = None;
    for node in nodes {
        let id = node.get("id").and_then(|v| v.as_str()).unwrap_or("");
        let label = node.get("label").and_then(|v| v.as_str()).unwrap_or("");
        let role = node.get("role").and_then(|v| v.as_str()).unwrap_or("");
        let typ = node.get("type").and_then(|v| v.as_str()).unwrap_or("");
        let is_active = !id.is_empty() && id == primary_id;
        let is_primary = is_active;
        let mut markers: Vec<&str> = Vec::new();
        if is_active {
            markers.push("[ACTIVE]");
        }
        if is_primary {
            markers.push("[PRIMARY]");
        }
        let marker_str = markers.join(" ");
        let location = if typ == "ssh" {
            let ssh = node.get("sshConfig").cloned().unwrap_or(Value::Null);
            let username = ssh.get("username").and_then(|v| v.as_str()).unwrap_or("");
            let host = ssh.get("host").and_then(|v| v.as_str()).unwrap_or("");
            let port = ssh.get("port").and_then(|v| v.as_i64()).unwrap_or(22);
            let remote_cwd = ssh.get("remoteCwd").and_then(|v| v.as_str()).unwrap_or("");
            format!("{username}@{host}:{port}{remote_cwd}")
        } else {
            node.get("path")
                .and_then(|v| v.as_str())
                .unwrap_or("(no path)")
                .to_string()
        };
        let deps = node
            .get("dependsOn")
            .and_then(|v| v.as_array())
            .filter(|a| !a.is_empty())
            .map(|a| {
                format!(
                    " → depends: [{}]",
                    a.iter()
                        .filter_map(|v| v.as_str())
                        .collect::<Vec<_>>()
                        .join(", ")
                )
            })
            .unwrap_or_default();
        lines.push(format!("  - {id}: {label} ({role}) {marker_str}"));
        lines.push(format!("    Type: {typ} | Location: {location}{deps}"));
        if let Some(desc) = node.get("description").and_then(|v| v.as_str()) {
            if !desc.is_empty() {
                lines.push(format!("    Description: {desc}"));
            }
        }
        if is_active {
            active_node = Some((
                label.to_string(),
                id.to_string(),
                typ.to_string(),
                role.to_string(),
            ));
        }
    }
    let topology = lines.join("\n");
    let active_info = active_node
        .map(|(label, id, typ, role)| {
            format!("\n- ACTIVE NODE: {label} ({id}) — type={typ}, role={role}")
        })
        .unwrap_or_default();
    format!(
        "\n\n# WORKSPACE CHAIN ACTIVE\n{topology}{active_info}\n- **Execution**: If targeting the ACTIVE node (local or SSH), run standard tools (run_command, view_file, write_to_file, glob, grep, etc.) DIRECTLY. Standard tools automatically execute on the active node. Use 'cross_workspace_exec' (operation='exec') ONLY for executing on non-active/inactive nodes in the topology.\n- **Health & Metrics**: Use 'cross_workspace_exec' (operation='health') or 'manage_workspace_chain' (action='health') for real-time node latency, RAM, Disk, Uptime metrics.\n- **Cross-Node Diff**: Use 'cross_workspace_exec' (operation='diff', sourceNodeId, targetNodeId, filePath) to compare code/config across nodes.\n- **Cross-Node Sync**: Use 'cross_workspace_exec' (operation='sync', sourceNodeId, targetNodeId, filePath, targetPath?) to deploy/transfer files between nodes.\n- **Topology**: Use 'manage_workspace_chain' to manage graph nodes or switch active chain."
    )
}

/// TS addProvider + switchActiveProvider port (slice 171): upsert a
/// provider profile into model-config.json (atomic, .bak snapshot)
/// and activate it on all preset tiers. Returns "ok" or an error.
#[rune::function(keep)]
pub(crate) fn sa_upsert_provider(
    provider_id: &str,
    name: &str,
    ptype: &str,
    api_key: &str,
    base_url: &str,
) -> String {
    let dir = std::path::PathBuf::from(current_config().config_dir);
    let target = dir.join("model-config.json");
    let mut config: serde_json::Value = std::fs::read_to_string(&target)
        .ok()
        .and_then(|raw| serde_json::from_str::<serde_json::Value>(&raw).ok())
        .filter(|v: &serde_json::Value| v.is_object())
        .unwrap_or_else(|| serde_json::json!({}));
    let Some(config_obj) = config.as_object_mut() else {
        return "model-config.json is not an object; refusing wizard write.".to_string();
    };
    let mut base = base_url.trim().to_string();
    if !base.is_empty()
        && !base.to_lowercase().starts_with("http://")
        && !base.to_lowercase().starts_with("https://")
    {
        base = format!("https://{base}");
    }
    let mut profile = serde_json::json!({
        "id": provider_id,
        "name": name,
        "provider": ptype,
        "apiKey": api_key,
    });
    if !base.is_empty() {
        profile["baseUrl"] = serde_json::Value::String(base);
    }
    let providers = config_obj
        .entry("providers".to_string())
        .or_insert_with(|| serde_json::json!([]));
    let Some(providers) = providers.as_array_mut() else {
        return "providers array missing; refusing wizard write.".to_string();
    };
    let existing_idx = providers
        .iter()
        .position(|p: &serde_json::Value| p.get("id").and_then(|v: &serde_json::Value| v.as_str()) == Some(provider_id));
    if let Some(idx) = existing_idx {
        providers[idx] = profile;
    } else {
        providers.push(profile);
    }
    // Activate on the active single preset (all tiers), TS parity.
    let active_id = config_obj
        .get("activePresetId")
        .and_then(|v| v.get("single"))
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .unwrap_or("default-single")
        .to_string();
    let presets = config_obj
        .entry("presets".to_string())
        .or_insert_with(|| serde_json::json!({ "single": [] }));
    let Some(presets_obj) = presets.as_object_mut() else {
        return "presets is not an object; refusing wizard write.".to_string();
    };
    let single = presets_obj
        .entry("single".to_string())
        .or_insert_with(|| serde_json::json!([]));
    let Some(single_arr) = single.as_array_mut() else {
        return "presets.single is not an array; refusing wizard write.".to_string();
    };
    let mut found_preset = false;
    for preset in single_arr.iter_mut() {
        let preset_id = preset.get("id").and_then(|v| v.as_str()).unwrap_or("");
        let preset_name = preset.get("name").and_then(|v| v.as_str()).unwrap_or("");
        if preset_id == active_id || preset_name.eq_ignore_ascii_case(&active_id) {
            found_preset = true;
            if let Some(models) = preset.get_mut("models").and_then(|v| v.as_object_mut()) {
                for tier in ["superagent", "subagentDefault"] {
                    if let Some(tier_obj) = models.get_mut(tier).and_then(|v| v.as_object_mut()) {
                        tier_obj.insert(
                            "providerProfileId".to_string(),
                            serde_json::Value::String(provider_id.to_string()),
                        );
                    }
                }
                if let Some(details) = models.get_mut("subagentDetails").and_then(|v| v.as_object_mut()) {
                    for (_, tier_val) in details.iter_mut() {
                        if let Some(tier_obj) = tier_val.as_object_mut() {
                            tier_obj.insert(
                                "providerProfileId".to_string(),
                                serde_json::Value::String(provider_id.to_string()),
                            );
                        }
                    }
                }
            }
        }
    }
    if !found_preset {
        single_arr.push(serde_json::json!({
            "id": active_id,
            "name": active_id,
            "models": { "superagent": { "providerProfileId": provider_id, "model": "" } },
        }));
    }
    if let Ok(prev) = std::fs::read_to_string(&target) {
        let _ = std::fs::write(dir.join("model-config.json.bak"), prev);
    }
    let serialized = serde_json::to_string(&config).unwrap_or_default();
    let tmp = dir.join(format!(".model-config.json.{}.tmp", std::process::id()));
    if std::fs::write(&tmp, &serialized).is_err() {
        return "wizard write failed".to_string();
    }
    if std::fs::rename(&tmp, &target).is_err() {
        let _ = std::fs::remove_file(&tmp);
        return "wizard write failed".to_string();
    }
    "ok".to_string()
}

/// Wizard line input (slice 171): echo-enabled TTY read.
#[rune::function(keep)]
pub(crate) fn sa_read_line() -> String {
    let mut line = String::new();
    let _ = io::stdin().read_line(&mut line);
    line.trim().to_string()
}

/// Wizard secret input (slice 171): raw-mode read with no echo.
#[rune::function(keep)]
pub(crate) fn sa_read_line_secret() -> String {
    use std::io::IsTerminal as _;
    if !io::stdin().is_terminal() {
        let mut line = String::new();
        let _ = io::stdin().read_line(&mut line);
        return line.trim().to_string();
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        // PowerShell Read-Host -AsSecureString roundtrip keeps the key out
        // of the scrollback: echo is suppressed by the host console, and
        // only the decoded value is returned to the wizard in-process.
        let script = "$k = Read-Host -AsSecureString; $b = [System.Runtime.InteropServices.Marshal]::SecureStringToBSTR($k); [System.Runtime.InteropServices.Marshal]::PtrToStringAuto($b)";
        let out = std::process::Command::new("powershell")
            .args(["-NoProfile", "-NonInteractive", "-Command", script])
            .creation_flags(CREATE_NO_WINDOW)
            .stdin(std::process::Stdio::inherit())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::null())
            .output();
        if let Ok(o) = out {
            return String::from_utf8_lossy(&o.stdout).trim().to_string();
        }
        String::new()
    }
    #[cfg(not(windows))]
    {
        let out = std::process::Command::new("sh")
            .args([
                "-c",
                "trap 'stty echo 2>/dev/null' EXIT; stty -echo 2>/dev/null; IFS= read -r line; printf '%s' \"$line\"",
            ])
            .stdin(std::process::Stdio::inherit())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::null())
            .output();
        if let Ok(o) = out {
            return String::from_utf8_lossy(&o.stdout).trim().to_string();
        }
        String::new()
    }
}

#[rune::function(keep)]
pub(crate) fn sa_db_path() -> String {
    current_config().db_path
}

#[rune::function(keep)]
pub(crate) fn sa_home_dir() -> String {
    home_dir().to_string_lossy().replace('\\', "/")
}

#[rune::function(keep)]
pub(crate) fn sa_cwd() -> String {
    std::env::current_dir()
        .map(|p| p.to_string_lossy().replace('\\', "/"))
        .unwrap_or_default()
}

#[rune::function(keep)]
pub(crate) fn sa_read_file(path: &str) -> String {
    std::fs::read_to_string(path).unwrap_or_default()
}

#[rune::function(keep)]
pub(crate) fn sa_file_exists(path: &str) -> bool {
    std::path::Path::new(path).is_file()
}

#[rune::function(keep)]
pub(crate) fn sa_utf8_byte_len(text: &str) -> i64 {
    text.len() as i64
}

/// Visual content contract v1: validated chart/card/diagram/svg blocks for a
/// markdown string, serialized as a JSON array (empty when none are valid).
#[rune::function(keep)]
pub(crate) fn sa_visual_blocks(text: &str) -> String {
    serde_json::to_string(&crate::visual_blocks::extract_visual_blocks(text))
        .unwrap_or_else(|_| "[]".to_string())
}

#[rune::function(keep)]
pub(crate) fn sa_package_root() -> String {
    let manifest = std::path::Path::new(env!("CARGO_MANIFEST_DIR"));
    let root = manifest
        .ancestors()
        .nth(4)
        .unwrap_or(manifest)
        .to_string_lossy()
        .replace('\\', "/");
    root
}

#[rune::function(keep)]
pub(crate) fn sa_resolve_path(path: &str) -> String {
    resolve_path(path)
}

/// Run a read query against the history database.
/// `params_json` is a JSON array text. Returns an envelope:
/// `{"ok":bool,"rows":[...]|null,"error":"..."}` where each row is an
/// object keyed by column name.
#[rune::function(keep)]
pub(crate) fn db_query(sql: &str, params_json: &str) -> String {
    let envelope = run_db_query(sql, params_json);
    envelope.to_string()
}

pub(crate) fn open_rw() -> Result<Connection, String> {
    let conn = Connection::open(&current_config().db_path).map_err(|e| e.to_string())?;
    let _ = conn.busy_timeout(std::time::Duration::from_millis(5000));
    let _ = conn.execute_batch("PRAGMA foreign_keys=ON;");
    Ok(conn)
}

/// Execute a write statement. Returns `{"ok":bool,"error":"","changes":n,
/// "last_insert_rowid":n}`.
#[rune::function(keep)]
pub(crate) fn db_exec(sql: &str, params_json: &str) -> String {
    let fail = |message: String| {
        serde_json::json!({"ok": false, "error": message, "changes": 0, "last_insert_rowid": 0})
            .to_string()
    };
    let conn = match open_rw() {
        Ok(conn) => conn,
        Err(e) => return fail(e),
    };
    let params_value: Value = serde_json::from_str(params_json).unwrap_or(Value::Array(Vec::new()));
    let params: Vec<SqlValue> = match &params_value {
        Value::Array(items) => items.iter().map(json_to_sql).collect(),
        _ => Vec::new(),
    };
    match conn.execute(sql, params_from_iter(params.iter())) {
        Ok(changes) => serde_json::json!({
            "ok": true,
            "error": "",
            "changes": changes,
            "last_insert_rowid": conn.last_insert_rowid(),
        })
        .to_string(),
        Err(e) => fail(e.to_string()),
    }
}

/// `/api/init` side effects (U15): upsert the workspace as trusted and make it
/// a Git safe.directory. Failures are best-effort, matching the TS helpers.
#[rune::function(keep)]
pub(crate) fn sa_trust_workspace(workspace: &str) {
    let is_remote = workspace.starts_with("ssh:")
        || workspace.starts_with("ssh://")
        || workspace.starts_with("chain:");
    let stored_path = if is_remote {
        workspace.to_string()
    } else {
        resolve_path(workspace)
    };
    let workspace_id = if is_remote {
        let digest = Sha1::digest(stored_path.as_bytes());
        let hex: String = digest.iter().map(|b| format!("{b:02x}")).collect();
        hex[..12].to_string()
    } else {
        crate::daemon_exec::workspace_id_for(&stored_path)
    };
    let basename = Path::new(&stored_path)
        .file_name()
        .map(|name| name.to_string_lossy().to_string())
        .unwrap_or_default();
    if let Ok(conn) = open_rw() {
        let existing: Option<String> = conn
            .query_row(
                "SELECT name FROM workspaces WHERE id = ?1",
                rusqlite::params![workspace_id],
                |row| row.get::<_, Option<String>>(0),
            )
            .ok()
            .flatten();
        let name = existing.unwrap_or(basename);
        let _ = conn.execute(
            "INSERT INTO workspaces (id, path, name, is_trusted, updated_at) \
             VALUES (?1, ?2, ?3, 1, ?4) \
             ON CONFLICT(id) DO UPDATE SET \
               path = excluded.path, name = excluded.name, \
               is_trusted = excluded.is_trusted, updated_at = excluded.updated_at",
            rusqlite::params![workspace_id, stored_path, name, sa_now_ms()],
        );
    }
    if is_remote {
        return;
    }
    let cwd = std::env::current_dir()
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_else(|_| ".".to_string());
    let normalized = stored_path.replace('\\', "/");
    let (stdout, is_err) = crate::exec_helpers::run_argv_with_timeout(
        &cwd,
        "git",
        &[
            "config".to_string(),
            "--global".to_string(),
            "--get-all".to_string(),
            "--fixed-value".to_string(),
            "safe.directory".to_string(),
            normalized.clone(),
        ],
        5_000,
    );
    let already_safe = !is_err
        && stdout
            .lines()
            .map(|line| line.trim().replace('\\', "/"))
            .any(|line| line == normalized);
    if !already_safe {
        let _ = crate::exec_helpers::run_argv_with_timeout(
            &cwd,
            "git",
            &[
                "config".to_string(),
                "--global".to_string(),
                "--add".to_string(),
                "safe.directory".to_string(),
                normalized,
            ],
            5_000,
        );
    }
}

pub(crate) fn run_db_query(sql: &str, params_json: &str) -> Value {
    let config = current_config();
    let fail = |message: String| serde_json::json!({"ok": false, "rows": Value::Null, "error": message});
    let conn = match Connection::open_with_flags(&config.db_path, OpenFlags::SQLITE_OPEN_READ_ONLY) {
        Ok(conn) => conn,
        Err(e) => return fail(e.to_string()),
    };
    let params_value: Value = serde_json::from_str(params_json).unwrap_or(Value::Array(Vec::new()));
    let params: Vec<SqlValue> = match &params_value {
        Value::Array(items) => items.iter().map(json_to_sql).collect(),
        _ => Vec::new(),
    };
    let mut stmt = match conn.prepare(sql) {
        Ok(stmt) => stmt,
        Err(e) => return fail(e.to_string()),
    };
    let column_names: Vec<String> = stmt.column_names().into_iter().map(|s| s.to_string()).collect();
    let rows = match stmt.query(params_from_iter(params.iter())) {
        Ok(mut rows) => {
            let mut out = Vec::new();
            while let Ok(Some(row)) = rows.next() {
                let mut obj = Map::new();
                for (idx, name) in column_names.iter().enumerate() {
                    let value: SqlValue = row.get(idx).unwrap_or(SqlValue::Null);
                    obj.insert(name.clone(), sql_to_json(value));
                }
                out.push(Value::Object(obj));
            }
            out
        }
        Err(e) => return fail(e.to_string()),
    };
    serde_json::json!({"ok": true, "rows": rows, "error": ""})
}

pub(crate) fn json_to_sql(value: &Value) -> SqlValue {
    match value {
        Value::Null => SqlValue::Null,
        Value::Bool(b) => SqlValue::Integer(if *b { 1 } else { 0 }),
        Value::Number(n) => {
            if let Some(i) = n.as_i64() {
                SqlValue::Integer(i)
            } else if let Some(f) = n.as_f64() {
                SqlValue::Real(f)
            } else {
                SqlValue::Null
            }
        }
        Value::String(s) => SqlValue::Text(s.clone()),
        _ => SqlValue::Text(value.to_string()),
    }
}

pub(crate) fn sql_to_json(value: SqlValue) -> Value {
    match value {
        SqlValue::Null => Value::Null,
        SqlValue::Integer(i) => Value::Number(i.into()),
        SqlValue::Real(f) => serde_json::Number::from_f64(f).map(Value::Number).unwrap_or(Value::Null),
        SqlValue::Text(s) => Value::String(s),
        SqlValue::Blob(bytes) => Value::String(String::from_utf8_lossy(&bytes).into_owned()),
    }
}

// --- JSON helpers (operate on JSON text) ------------------------------------

fn with_parsed_json<R>(text: &str, f: impl FnOnce(&Value) -> R) -> R {
    // 4-slot thread-local MRU cache prevents a large array (e.g. /api/history/sessions)
    // from being evicted when jget() parses individual row objects inside the same loop.
    thread_local! {
        static CACHE: std::cell::RefCell<Vec<(String, Value)>> = const { std::cell::RefCell::new(Vec::new()) };
    }
    if text.len() >= 128 && text.len() <= 8 * 1024 * 1024 {
        return CACHE.with(|slot| {
            let mut entries = slot.borrow_mut();
            if let Some(pos) = entries.iter().position(|(prev, _)| prev == text) {
                if pos != 0 {
                    let item = entries.remove(pos);
                    entries.insert(0, item);
                }
                return f(&entries[0].1);
            }
            let parsed = serde_json::from_str(text).unwrap_or(Value::Null);
            if entries.len() >= 4 {
                entries.pop();
            }
            entries.insert(0, (text.to_owned(), parsed));
            f(&entries[0].1)
        });
    }
    let parsed = serde_json::from_str(text).unwrap_or(Value::Null);
    f(&parsed)
}

pub(crate) fn parse_json(text: &str) -> Value {
    serde_json::from_str(text).unwrap_or(Value::Null)
}

#[rune::function(keep)]
pub(crate) fn jget(json: &str, key: &str) -> String {
    with_parsed_json(json, |val| match val.get(key) {
        Some(v) => v.to_string(),
        None => "null".to_string(),
    })
}

#[rune::function(keep)]
pub(crate) fn js(json: &str) -> String {
    with_parsed_json(json, |val| match val {
        Value::String(s) => s.clone(),
        Value::Number(n) => n.to_string(),
        Value::Bool(b) => b.to_string(),
        _ => String::new(),
    })
}

#[rune::function(keep)]
pub(crate) fn ji(json: &str) -> i64 {
    with_parsed_json(json, |val| match val {
        Value::Number(n) => n.as_f64().map(|f| f as i64).unwrap_or(0),
        Value::String(s) => s.parse::<i64>().unwrap_or(0),
        _ => 0,
    })
}

#[rune::function(keep)]
pub(crate) fn jlen(json: &str) -> i64 {
    with_parsed_json(json, |val| match val {
        Value::Array(rows) => rows.len() as i64,
        _ => 0,
    })
}

#[rune::function(keep)]
pub(crate) fn jat(json: &str, index: i64) -> String {
    if index < 0 {
        return "null".to_string();
    }
    with_parsed_json(json, |val| match val.get(index as usize) {
        Some(v) => v.to_string(),
        None => "null".to_string(),
    })
}

#[rune::function(keep)]
pub(crate) fn jtype(json: &str) -> String {
    with_parsed_json(json, |val| match val {
        Value::Object(_) => "object",
        Value::Array(_) => "array",
        Value::String(_) => "string",
        Value::Number(_) => "number",
        Value::Bool(_) => "bool",
        Value::Null => "null",
    }
    .to_string())
}

#[rune::function(keep)]
pub(crate) fn jkeys(json: &str) -> Vec<String> {
    match parse_json(json) {
        Value::Object(map) => map.keys().cloned().collect(),
        _ => Vec::new(),
    }
}

/// JSON-quoted string literal for building response bodies safely.
#[rune::function(keep)]
pub(crate) fn jstr(text: &str) -> String {
    serde_json::to_string(text).unwrap_or_else(|_| "\"\"".to_string())
}

/// Decrypt a stored secret mirroring TS `decryptSecret` (secretStore.ts):
/// `enc:v1:<base64(iv|tag|ciphertext)>` AES-256-GCM under the 32-byte master
/// key in `<config-dir>/.secret-key` (base64). Plain values pass through;
/// any failure yields "" (never throws, never creates key material).
#[rune::function(keep)]
pub(crate) fn sa_decrypt_secret(stored: &str) -> String {
    use aes_gcm::{aead::{Aead, Payload}, Aes256Gcm, KeyInit, Nonce};
    use base64::{engine::general_purpose::STANDARD, Engine as _};

    if stored.is_empty() {
        return String::new();
    }
    let Some(b64) = stored.strip_prefix("enc:v1:") else {
        return stored.to_string();
    };
    let key_text = std::fs::read_to_string(
        Path::new(&current_config().config_dir).join(".secret-key"),
    )
    .unwrap_or_default();
    let Ok(key) = STANDARD.decode(key_text.trim()) else {
        return String::new();
    };
    if key.len() != 32 {
        return String::new();
    }
    let Ok(blob) = STANDARD.decode(b64) else {
        return String::new();
    };
    if blob.len() < 12 + 16 + 1 {
        return String::new();
    }
    let (iv, rest) = blob.split_at(12);
    let (tag, ciphertext) = rest.split_at(16);
    let mut payload = ciphertext.to_vec();
    payload.extend_from_slice(tag);
    let cipher = match Aes256Gcm::new_from_slice(&key) {
        Ok(cipher) => cipher,
        Err(_) => return String::new(),
    };
    match cipher.decrypt(Nonce::from_slice(iv), Payload { msg: &payload, aad: &[] }) {
        Ok(bytes) => String::from_utf8_lossy(&bytes).into_owned(),
        Err(_) => String::new(),
    }
}

/// JSON number as f64 (0 when not a number).
#[rune::function(keep)]
pub(crate) fn jf(json: &str) -> f64 {
    match parse_json(json) {
        Value::Number(n) => n.as_f64().unwrap_or(0.0),
        Value::String(s) => s.parse::<f64>().unwrap_or(0.0),
        _ => 0.0,
    }
}

pub(crate) fn parse_envelope(ok: bool, json: &str) -> String {
    serde_json::json!({"ok": ok, "json": json}).to_string()
}

/// Plain JSON.parse attempt. Envelope: `{"ok":bool,"json":"<decoded>"}`.
#[rune::function(keep)]
pub(crate) fn jparse_any(text: &str) -> String {
    match serde_json::from_str::<Value>(text) {
        Ok(v) => parse_envelope(true, &v.to_string()),
        Err(_) => parse_envelope(false, "null"),
    }
}

/// Mirror of TS `parseStoredHistoryContent`: decode only when the trimmed
/// text looks like a JSON object/array and actually parses to one.
#[rune::function(keep)]
pub(crate) fn jparse_obj(text: &str) -> String {
    let leading = text.trim_start();
    let looks_like_object = leading
        .strip_prefix('{')
        .map(|rest| {
            let rest = rest.trim_start();
            rest.starts_with('"') || rest.starts_with('}')
        })
        .unwrap_or(false);
    let looks_like_array = leading
        .strip_prefix('[')
        .map(|rest| {
            let rest = rest.trim_start();
            rest.starts_with('{')
                || rest.starts_with('[')
                || rest.starts_with('"')
                || rest.starts_with('-')
                || rest.chars().next().is_some_and(|c| c.is_ascii_digit())
                || rest.starts_with("true")
                || rest.starts_with("false")
                || rest.starts_with("null")
                || rest.starts_with(']')
        })
        .unwrap_or(false);
    if !looks_like_object && !looks_like_array {
        return parse_envelope(false, "null");
    }
    match serde_json::from_str::<Value>(leading) {
        Ok(v) if v.is_object() || v.is_array() => parse_envelope(true, &v.to_string()),
        _ => parse_envelope(false, "null"),
    }
}

// --- String helpers ----------------------------------------------------------

#[rune::function(keep)]
pub(crate) fn s_len(text: &str) -> i64 {
    text.encode_utf16().count() as i64
}

#[rune::function(keep)]
pub(crate) fn s_slice(text: &str, start: i64, len: i64) -> String {
    if start < 0 || len <= 0 {
        return String::new();
    }
    let skip = start as usize;
    let max_units = len as usize;
    let mut out = String::new();
    let mut units = 0usize;
    let mut out_units = 0usize;
    for ch in text.chars() {
        let n = ch.len_utf16();
        if units < skip {
            units += n;
            continue;
        }
        if out_units + n > max_units {
            break;
        }
        out.push(ch);
        out_units += n;
        units += n;
    }
    out
}

#[rune::function(keep)]
pub(crate) fn s_byte(text: &str, index: i64) -> i64 {
    if index < 0 {
        return -1;
    }
    text.as_bytes().get(index as usize).copied().map(|b| b as i64).unwrap_or(-1)
}

#[rune::function(keep)]
pub(crate) fn s_find(text: &str, needle: &str) -> i64 {
    // Byte index of the first match (callers search ASCII prefixes), -1 if absent.
    text.find(needle).map(|i| i as i64).unwrap_or(-1)
}

#[rune::function(keep)]
pub(crate) fn s_push(text: &str, ch: &str) -> String {
    format!("{text}{ch}")
}

#[rune::function(keep)]
pub(crate) fn s_pop(text: &str) -> String {
    let mut chars = text.chars();
    chars.next_back();
    chars.collect()
}

#[rune::function(keep)]
pub(crate) fn s_contains(text: &str, needle: &str) -> bool {
    text.contains(needle)
}

#[rune::function(keep)]
pub(crate) fn s_starts_with(text: &str, prefix: &str) -> bool {
    text.starts_with(prefix)
}

#[rune::function(keep)]
pub(crate) fn s_ends_with(text: &str, suffix: &str) -> bool {
    text.ends_with(suffix)
}

#[rune::function(keep)]
pub(crate) fn s_replace_all(text: &str, from: &str, to: &str) -> String {
    if from.is_empty() {
        return text.to_string();
    }
    text.replace(from, to)
}

#[rune::function(keep)]
pub(crate) fn s_trim(text: &str) -> String {
    text.trim().to_string()
}

#[rune::function(keep)]
pub(crate) fn s_lower(text: &str) -> String {
    text.to_lowercase()
}

#[rune::function(keep)]
pub(crate) fn s_split(text: &str, sep: &str) -> Vec<String> {
    if sep.is_empty() {
        return vec![text.to_string()];
    }
    text.split(sep).map(|s| s.to_string()).collect()
}

#[rune::function(keep)]
pub(crate) fn s_join(parts: Vec<String>, sep: &str) -> String {
    parts.join(sep)
}

#[rune::function(keep)]
pub(crate) fn s_parse_i64(text: &str) -> i64 {
    text.trim().parse::<i64>().unwrap_or(0)
}

#[rune::function(keep)]
pub(crate) fn s_is_digits(text: &str) -> bool {
    !text.is_empty() && text.chars().all(|c| c.is_ascii_digit())
}

#[rune::function(keep)]
pub(crate) fn s_words(text: &str) -> Vec<String> {
    text.split_whitespace().map(|s| s.to_string()).collect()
}

pub(crate) fn now_ms_i64() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub(crate) fn rand_bytes(n: usize) -> Vec<u8> {
    use std::sync::atomic::{AtomicU64, Ordering};
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let mut state = (now_ms_i64() as u64)
        ^ ((std::process::id() as u64) << 32)
        ^ COUNTER.fetch_add(0x9e3779b97f4a7c15, Ordering::SeqCst);
    let mut out = Vec::with_capacity(n);
    while out.len() < n {
        state ^= state << 13;
        state ^= state >> 7;
        state ^= state << 17;
        out.extend_from_slice(&state.wrapping_mul(0x2545f4914f6cdd1d).to_le_bytes());
    }
    out.truncate(n);
    out
}

#[rune::function(keep)]
pub(crate) fn sa_random_session_id() -> String {
    // Mirrors TS generateSessionId: sess_<epochMs>_<6 base36 chars>.
    let chars: &[u8] = b"0123456789abcdefghijklmnopqrstuvwxyz";
    let suffix: String = rand_bytes(6)
        .iter()
        .map(|b| chars[(*b as usize) % chars.len()] as char)
        .collect();
    let now = now_ms_i64();
    format!("sess_{now}_{suffix}")
}

#[rune::function(keep)]
pub(crate) fn sa_uuid() -> String {
    let mut b = rand_bytes(16);
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    let hex: Vec<String> = b.iter().map(|x| format!("{x:02x}")).collect();
    format!(
        "{}-{}-{}-{}-{}",
        hex[0..4].join(""),
        hex[4..6].join(""),
        hex[6..8].join(""),
        hex[8..10].join(""),
        hex[10..16].join("")
    )
}

#[rune::function(keep)]
pub(crate) fn sa_sha256_hex(text: &str) -> String {
    use sha2::{Digest, Sha256};
    let digest = Sha256::digest(text.as_bytes());
    digest.iter().map(|b| format!("{b:02x}")).collect()
}

#[rune::function(keep)]
pub(crate) fn sa_default_client_mode() -> String {
    current_config().default_client_mode
}

pub(crate) fn session_envelope(found: Option<&LiveSession>) -> String {
    match found {
        Some(s) => serde_json::json!({
            "found": true,
            "session": {
                "sessionId": s.session_id,
                "workspace": s.workspace,
                "clientMode": s.client_mode,
                "mode": s.mode,
                "agentProfile": s.agent_profile.clone().map(Value::String).unwrap_or(Value::Null),
            }
        })
        .to_string(),
        None => serde_json::json!({"found": false, "session": Value::Null}).to_string(),
    }
}

/// Stored session mode ("") when unset; set by switch_mode.
#[rune::function(keep)]
pub(crate) fn sa_session_mode(session_id: &str) -> String {
    state()
        .lock()
        .map(|g| {
            g.session_modes
                .iter()
                .find(|(sid, _)| sid == session_id)
                .map(|(_, m)| m.clone())
                .unwrap_or_default()
        })
        .unwrap_or_default()
}

/// resolveSession target-id branch: id + clientMode must match, and the
/// workspace must match when a non-empty one is supplied (case-insensitive).
#[rune::function(keep)]
pub(crate) fn sa_session_lookup(session_id: &str, client_mode: &str, workspace: &str) -> String {
    let guard = state().lock().unwrap();
    let found = guard.sessions.iter().find(|s| {
        s.session_id == session_id
            && s.client_mode == client_mode
            && (workspace.is_empty() || s.workspace.to_lowercase() == workspace.to_lowercase())
    });
    session_envelope(found)
}

/// resolveSession no-id branch: first live session for (clientMode, workspace).
#[rune::function(keep)]
pub(crate) fn sa_session_by_workspace(client_mode: &str, workspace: &str) -> String {
    let guard = state().lock().unwrap();
    let found = guard.sessions.iter().find(|s| {
        s.client_mode == client_mode && s.workspace.to_lowercase() == workspace.to_lowercase()
    });
    session_envelope(found)
}

/// Bind (create or touch) a live session. Returns the bound session envelope.
#[rune::function(keep)]
pub(crate) fn sa_session_bind(
    session_id: &str,
    workspace: &str,
    client_mode: &str,
    mode: &str,
    agent_profile: &str,
) -> String {
    let mut guard = state().lock().unwrap();
    let now = now_ms_i64();
    if let Some(existing) = guard
        .sessions
        .iter_mut()
        .find(|s| s.session_id == session_id && s.client_mode == client_mode)
    {
        existing.last_active_ms = now;
        let found = existing.clone();
        return session_envelope(Some(&found));
    }
    let session = LiveSession {
        session_id: session_id.to_string(),
        workspace: workspace.to_string(),
        client_mode: client_mode.to_string(),
        mode: mode.to_string(),
        agent_profile: if agent_profile.is_empty() {
            None
        } else {
            Some(agent_profile.to_string())
        },
        last_active_ms: now,
    };
    guard.sessions.push(session.clone());
    session_envelope(Some(&session))
}

#[rune::function(keep)]
pub(crate) fn sa_session_running(session_id: &str) -> bool {
    state()
        .lock()
        .unwrap()
        .running_sessions
        .iter()
        .any(|s| s == session_id)
}

/// Publish an event JSON text through the host journal + SSE fan-out.
#[rune::function(keep)]
pub(crate) fn sa_broadcast(event_json: &str) {
    broadcast_event_json(event_json);
}

/// Queue-driven turn processing for one session (spawned thread).
/// `req_json`: {sessionId, workspace, clientMode, provider:{baseUrl, apiKey,
/// model, type, error}}.
fn parse_turn_request(req_json: &str) -> Result<TurnRequest, String> {
    let parsed: Value = serde_json::from_str(req_json).unwrap_or(Value::Null);
    let get = |key: &str| {
        parsed
            .get(key)
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string()
    };
    let provider = parsed.get("provider").cloned().unwrap_or(Value::Null);
    let pget = |key: &str| {
        provider
            .get(key)
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string()
    };
    let req = TurnRequest {
        session_id: get("sessionId"),
        workspace: get("workspace"),
        client_mode: get("clientMode"),
        agent_profile: get("agentProfile"),
        provider_base_url: pget("baseUrl"),
        provider_api_key: pget("apiKey"),
        provider_model: pget("model"),
        provider_type: pget("type"),
        provider_error: pget("error"),
        provider_headers: parsed
            .pointer("/provider/headerLines")
            .and_then(|v| v.as_array())
            .map(|items| {
                items
                    .iter()
                    .filter_map(|v| v.as_str())
                    .map(|line| {
                        line.chars()
                            .filter(|c| *c != '\r' && *c != '\n')
                            .collect::<String>()
                    })
                    .filter(|line| !line.trim().is_empty())
                    .collect()
            })
            .unwrap_or_default(),
        system_prompt: get("systemPrompt"),
        model_limit: parsed.get("modelLimit").and_then(|v| v.as_i64()).unwrap_or(0),
        working_limit: parsed.get("workingLimit").and_then(|v| v.as_i64()).unwrap_or(0),
        subagent: None,
    };
    if req.session_id.is_empty() {
        return Err("missing sessionId".to_string());
    }
    Ok(req)
}

#[rune::function(keep)]
pub(crate) fn sa_stage_turn_request(turn_id: &str, req_json: &str) -> String {
    match parse_turn_request(req_json) {
        Ok(req) => {
            crate::turn_journal::stage_turn_request(turn_id, req);
            serde_json::json!({"ok": true, "error": ""}).to_string()
        }
        Err(error) => serde_json::json!({"ok": false, "error": error}).to_string(),
    }
}

#[rune::function(keep)]
pub(crate) fn sa_drop_turn_request(turn_id: &str) {
    crate::turn_journal::drop_staged_turn_request(turn_id);
}

#[rune::function(keep)]
pub(crate) fn sa_start_turn(req_json: &str) -> String {
    match parse_turn_request(req_json) {
        Ok(req) => {
            start_turn(req);
            serde_json::json!({"ok": true, "error": ""}).to_string()
        }
        Err(error) => serde_json::json!({"ok": false, "error": error}).to_string(),
    }
}

/// Mirror TS POST /api/shutdown: best-effort stop of background task
/// processes, then exit after a short grace period so the 200 response
/// reaches the tray's verified-shutdown caller first.
#[rune::function(keep)]
pub(crate) fn sa_shutdown() {
    {
        let mut guard = state().lock().unwrap();
        for proc in guard.background.iter_mut() {
            if let Some(child) = proc.child.as_mut() {
                let _ = child.kill();
            }
        }
    }
    std::thread::spawn(|| {
        std::thread::sleep(std::time::Duration::from_millis(500));
        std::process::exit(0);
    });
}

pub(crate) fn rand_hex(chars: usize) -> String {
    rand_bytes((chars + 1) / 2)
        .iter()
        .map(|b| format!("{b:02x}"))
        .take(chars)
        .collect::<Vec<_>>()
        .join("")
        .chars()
        .take(chars)
        .collect()
}

pub(crate) fn session_granted(session_id: &str) -> bool {
    state()
        .lock()
        .unwrap()
        .session_grants
        .iter()
        .any(|s| s == session_id)
}

pub(crate) fn grant_session(session_id: &str) {
    let mut guard = state().lock().unwrap();
    if !guard.session_grants.iter().any(|s| s == session_id) {
        guard.session_grants.push(session_id.to_string());
    }
}

fn session_flag_granted(flags: &[String], session_id: &str) -> bool {
    flags.iter().any(|s| s == session_id)
}

fn grant_session_flag(flags: &mut Vec<String>, session_id: &str) {
    if !flags.iter().any(|s| s == session_id) {
        flags.push(session_id.to_string());
    }
}

pub(crate) fn session_env_granted(session_id: &str) -> bool {
    session_flag_granted(&state().lock().unwrap().session_env_grants, session_id)
}

pub(crate) fn grant_session_env(session_id: &str) {
    grant_session_flag(&mut state().lock().unwrap().session_env_grants, session_id);
}

pub(crate) fn session_file_write_granted(session_id: &str) -> bool {
    session_flag_granted(
        &state().lock().unwrap().session_file_write_grants,
        session_id,
    )
}

pub(crate) fn grant_session_file_write(session_id: &str) {
    grant_session_flag(
        &mut state().lock().unwrap().session_file_write_grants,
        session_id,
    );
}

pub(crate) fn session_out_of_bounds_granted(session_id: &str) -> bool {
    session_flag_granted(
        &state().lock().unwrap().session_out_of_bounds_grants,
        session_id,
    )
}

pub(crate) fn grant_session_out_of_bounds(session_id: &str) {
    grant_session_flag(
        &mut state().lock().unwrap().session_out_of_bounds_grants,
        session_id,
    );
}

pub(crate) fn session_dangerous_granted(session_id: &str) -> bool {
    session_flag_granted(
        &state().lock().unwrap().session_dangerous_grants,
        session_id,
    )
}

pub(crate) fn grant_session_dangerous(session_id: &str) {
    grant_session_flag(
        &mut state().lock().unwrap().session_dangerous_grants,
        session_id,
    );
}

/// Broadcast permission_required and wait for the owning session's decision.
/// Mirrors PromptRegistry.requestPermission: 5-minute TTL, fail-closed.
pub(crate) fn request_permission(
    session_id: &str,
    workspace: &str,
    tool_call: &Value,
    description: &str,
) -> String {
    let permission_id = format!("perm_{}", rand_hex(16));
    let (tx, rx) = mpsc::channel::<String>();
    {
        let mut guard = state().lock().unwrap();
        guard.permissions.push(PendingPermission {
            id: permission_id.clone(),
            session_id: session_id.to_string(),
            workspace: workspace.to_string(),
            tx,
        });
    }
    broadcast_event_json(
        &serde_json::json!({
            "type": "permission_required",
            "permissionId": permission_id,
            "toolCall": tool_call,
            "description": description,
            "sessionId": session_id,
            "workspace": workspace,
        })
        .to_string(),
    );
    match rx.recv_timeout(std::time::Duration::from_secs(300)) {
        Ok(decision) => {
            state()
                .lock()
                .unwrap()
                .permissions
                .retain(|p| p.id != permission_id);
            decision
        }
        Err(_) => {
            state()
                .lock()
                .unwrap()
                .permissions
                .retain(|p| p.id != permission_id);
            broadcast_event_json(
                &serde_json::json!({
                    "type": "permission_expired",
                    "permissionId": permission_id,
                    "sessionId": session_id,
                    "workspace": workspace,
                })
                .to_string(),
            );
            "expired".to_string()
        }
    }
}

fn question_event_json(
    question_id: &str,
    session_id: &str,
    workspace: &str,
    question: &str,
    options: &[String],
    is_multi_select: bool,
    input_type: Option<&str>,
) -> Value {
    let resolved_input_type = match input_type {
        Some("text") => "text",
        Some("password") => "password",
        _ if options.is_empty() => "text",
        _ => "select",
    };
    let mut event = serde_json::json!({
        "type": "question_required",
        "questionId": question_id,
        "question": question,
        "isMultiSelect": is_multi_select,
        "initialCheckedIndices": [],
        "inputType": resolved_input_type,
        "sessionId": session_id,
        "workspace": workspace,
    });
    if !options.is_empty() {
        event["options"] = Value::Array(
            options
                .iter()
                .map(|o| Value::String(o.clone()))
                .collect(),
        );
    }
    event
}

/// Broadcast question_required and wait for the owning session's answer.
/// 5-minute TTL, fail-closed to None (mirrors the question broker default).
pub(crate) fn request_question(
    session_id: &str,
    workspace: &str,
    question: &str,
    options: &[String],
    is_multi_select: bool,
    input_type: Option<&str>,
) -> Option<String> {
    let question_id = format!("q_{}", rand_hex(16));
    let (tx, rx) = mpsc::channel::<String>();
    {
        let mut guard = state().lock().unwrap();
        guard.questions.push(PendingQuestion {
            id: question_id.clone(),
            session_id: session_id.to_string(),
            workspace: workspace.to_string(),
            tx,
        });
    }
    let event = question_event_json(
        &question_id,
        session_id,
        workspace,
        question,
        options,
        is_multi_select,
        input_type,
    );
    broadcast_event_json(&event.to_string());
    let remove = |guard: &mut HostState| {
        guard.questions.retain(|q| q.id != question_id);
    };
    match rx.recv_timeout(std::time::Duration::from_secs(300)) {
        Ok(answer_json) => {
            remove(&mut state().lock().unwrap());
            match serde_json::from_str::<Value>(&answer_json) {
                Ok(Value::String(s)) => Some(s),
                Ok(Value::Array(items)) => Some(
                    items
                        .iter()
                        .filter_map(|v| v.as_str())
                        .collect::<Vec<_>>()
                        .join(", "),
                ),
                _ => None,
            }
        }
        Err(_) => {
            remove(&mut state().lock().unwrap());
            broadcast_event_json(
                &serde_json::json!({
                    "type": "question_expired",
                    "questionId": question_id,
                    "sessionId": session_id,
                    "workspace": workspace,
                })
                .to_string(),
            );
            None
        }
    }
}

/// Broadcast plan_required and wait for the owning session's decision.
/// Mirrors PromptRegistry.requestPlan: 10-minute TTL, expiry resolves to
/// PLAN_EXPIRED {approved:false, feedback:"The plan request expired..."}.
pub(crate) fn request_plan(
    session_id: &str,
    workspace: &str,
    plan: &str,
    title: Option<&str>,
) -> (bool, Option<String>) {
    let plan_id = new_uuid();
    let (tx, rx) = mpsc::channel::<String>();
    {
        let mut guard = state().lock().unwrap();
        guard.plans.push(PendingPlan {
            id: plan_id.clone(),
            session_id: session_id.to_string(),
            workspace: workspace.to_string(),
            tx,
        });
    }
    let mut event = serde_json::json!({
        "type": "plan_required",
        "planId": plan_id,
        "plan": plan,
        "planState": "PLANNING_PENDING",
        "sessionId": session_id,
        "workspace": workspace,
    });
    if let Some(t) = title {
        event["title"] = Value::String(t.to_string());
    }
    broadcast_event_json(&event.to_string());
    let remove = |guard: &mut HostState| {
        guard.plans.retain(|p| p.id != plan_id);
    };
    match rx.recv_timeout(std::time::Duration::from_secs(600)) {
        Ok(decision_json) => {
            remove(&mut state().lock().unwrap());
            let decision: Value =
                serde_json::from_str(&decision_json).unwrap_or(Value::Null);
            let approved = decision
                .get("approved")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let feedback = decision
                .get("feedback")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string());
            (approved, feedback)
        }
        Err(_) => {
            remove(&mut state().lock().unwrap());
            broadcast_event_json(
                &serde_json::json!({
                    "type": "plan_expired",
                    "planId": plan_id,
                    "sessionId": session_id,
                    "workspace": workspace,
                })
                .to_string(),
            );
            (
                false,
                Some("The plan request expired without a decision.".to_string()),
            )
        }
    }
}

pub(crate) fn pending_envelope(found: Option<(&str, &str, &str)>) -> String {
    match found {
        Some((session_id, workspace, _)) => serde_json::json!({
            "found": true,
            "sessionId": session_id,
            "workspace": workspace,
        })
        .to_string(),
        None => serde_json::json!({"found": false, "sessionId": "", "workspace": ""}).to_string(),
    }
}

#[rune::function(keep)]
pub(crate) fn sa_pending_permission(permission_id: &str) -> String {
    let guard = state().lock().unwrap();
    let found = guard
        .permissions
        .iter()
        .find(|p| p.id == permission_id)
        .map(|p| {
            (
                p.session_id.clone(),
                p.workspace.clone(),
                permission_id.to_string(),
            )
        });
    let triple = found.as_ref().map(|(a, b, c)| (a.as_str(), b.as_str(), c.as_str()));
    pending_envelope(triple)
}

#[rune::function(keep)]
pub(crate) fn sa_resolve_permission(permission_id: &str, decision: &str) -> bool {
    let tx = {
        let mut guard = state().lock().unwrap();
        let pos = guard.permissions.iter().position(|p| p.id == permission_id);
        match pos {
            Some(idx) => Some(guard.permissions.remove(idx).tx),
            None => None,
        }
    };
    match tx {
        Some(sender) => sender.send(decision.to_string()).is_ok(),
        None => false,
    }
}

/// Flag a session for cooperative turn abort (slice 162). Returns true
/// when the session is known (live or running).
#[rune::function(keep)]
pub(crate) fn sa_request_abort(session_id: &str) -> bool {
    let known = {
        let guard = state().lock().unwrap();
        guard.sessions.iter().any(|s| s.session_id == session_id)
            || guard.running_sessions.iter().any(|s| s == session_id)
    };
    if known {
        crate::host::request_session_abort(session_id);
    }
    known
}

/// Flag every running session; returns JSON [{sessionId, workspace}].
#[rune::function(keep)]
pub(crate) fn sa_abort_all_sessions() -> String {
    let pairs = crate::host::abort_all_running_sessions();
    let items: Vec<Value> = pairs
        .into_iter()
        .map(|(session_id, workspace)| serde_json::json!({ "sessionId": session_id, "workspace": workspace }))
        .collect();
    Value::Array(items).to_string()
}

/// Resolve every pending prompt owned by a session as denied (slice
/// 162, TS prompts.cancelForSession): permissions false, questions
/// empty answer, plans reject. Returns resolved count.
#[rune::function(keep)]
pub(crate) fn sa_cancel_session_prompts(session_id: &str) -> i64 {
    let mut guard = state().lock().unwrap();
    let mut resolved: i64 = 0;
    let perm_txs: Vec<_> = guard
        .permissions
        .iter()
        .filter(|p| p.session_id == session_id)
        .map(|p| p.tx.clone())
        .collect();
    guard.permissions.retain(|p| p.session_id != session_id);
    for tx in perm_txs {
        let _ = tx.send("false".to_string());
        resolved += 1;
    }
    let question_txs: Vec<_> = guard
        .questions
        .iter()
        .filter(|q| q.session_id == session_id)
        .map(|q| q.tx.clone())
        .collect();
    guard.questions.retain(|q| q.session_id != session_id);
    for tx in question_txs {
        let _ = tx.send("\"\"".to_string());
        resolved += 1;
    }
    let plan_txs: Vec<_> = guard
        .plans
        .iter()
        .filter(|p| p.session_id == session_id)
        .map(|p| p.tx.clone())
        .collect();
    guard.plans.retain(|p| p.session_id != session_id);
    for tx in plan_txs {
        let _ = tx.send("reject".to_string());
        resolved += 1;
    }
    resolved
}

#[rune::function(keep)]
pub(crate) fn sa_pending_question(question_id: &str) -> String {
    let guard = state().lock().unwrap();
    let found = guard
        .questions
        .iter()
        .find(|q| q.id == question_id)
        .map(|q| (q.session_id.clone(), q.workspace.clone(), question_id.to_string()));
    let triple = found.as_ref().map(|(a, b, c)| (a.as_str(), b.as_str(), c.as_str()));
    pending_envelope(triple)
}

#[rune::function(keep)]
pub(crate) fn sa_resolve_question(question_id: &str, answer_json: &str) -> bool {
    let tx = {
        let mut guard = state().lock().unwrap();
        let pos = guard.questions.iter().position(|q| q.id == question_id);
        match pos {
            Some(idx) => Some(guard.questions.remove(idx).tx),
            None => None,
        }
    };
    match tx {
        Some(sender) => sender.send(answer_json.to_string()).is_ok(),
        None => false,
    }
}

#[rune::function(keep)]
pub(crate) fn sa_pending_plan(plan_id: &str) -> String {
    let guard = state().lock().unwrap();
    let found = guard
        .plans
        .iter()
        .find(|p| p.id == plan_id)
        .map(|p| (p.session_id.clone(), p.workspace.clone(), plan_id.to_string()));
    let triple = found.as_ref().map(|(a, b, c)| (a.as_str(), b.as_str(), c.as_str()));
    pending_envelope(triple)
}

/// JSON array of pending plan ids owned by one session (route single-candidate
/// resolution mirrors PromptRegistry.pendingPlanIds).
#[rune::function(keep)]
pub(crate) fn sa_pending_plan_ids(session_id: &str) -> String {
    let guard = state().lock().unwrap();
    let ids: Vec<String> = guard
        .plans
        .iter()
        .filter(|p| p.session_id == session_id)
        .map(|p| p.id.clone())
        .collect();
    Value::Array(
        ids.into_iter()
            .map(Value::String)
            .collect::<Vec<Value>>(),
    )
    .to_string()
}

/// Resolve a pending plan with decision_json {approved, feedback?}; feedback
/// is truncated to 4000 chars (route parity) and plan_decided is broadcast
/// like the TS /api/plan/respond route does after resolvePlan.
#[rune::function(keep)]
pub(crate) fn sa_resolve_plan(plan_id: &str, decision_json: &str) -> bool {
    let decision: Value = serde_json::from_str(decision_json).unwrap_or(Value::Null);
    let approved = decision
        .get("approved")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let feedback = decision
        .get("feedback")
        .and_then(|v| v.as_str())
        .map(|s| s.chars().take(4000).collect::<String>());
    let mut payload = serde_json::json!({"approved": approved});
    if let Some(fb) = &feedback {
        payload["feedback"] = Value::String(fb.clone());
    }
    let (tx, session_id, workspace) = {
        let mut guard = state().lock().unwrap();
        let pos = guard.plans.iter().position(|p| p.id == plan_id);
        match pos {
            Some(idx) => {
                let entry = guard.plans.remove(idx);
                (
                    Some(entry.tx),
                    entry.session_id.clone(),
                    entry.workspace.clone(),
                )
            }
            None => (None, String::new(), String::new()),
        }
    };
    match tx {
        Some(sender) => {
            // Broadcast before waking the turn thread so plan_decided can
            // never be overtaken by tool_end/completed on subscriber queues
            // (mirrors the TS route's resolve-then-broadcast ordering).
            broadcast_event_json(
                &serde_json::json!({
                    "type": "plan_decided",
                    "planId": plan_id,
                    "decision": if approved { "approve" } else { "reject" },
                    "sessionId": session_id,
                    "workspace": workspace,
                })
                .to_string(),
            );
            sender.send(payload.to_string()).is_ok()
        }
        None => false,
    }
}

#[rune::function(keep)]
pub(crate) fn sa_session_approved(session_id: &str) -> bool {
    session_granted(session_id)
}

pub(crate) fn receipt_session_valid(v: &str) -> bool {
    !v.is_empty()
        && v.len() <= 128
        && v.chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
}

pub(crate) fn receipt_path_for(session_id: &str) -> Option<PathBuf> {
    if !receipt_session_valid(session_id) {
        return None;
    }
    use sha2::{Digest, Sha256};
    let hash: String = Sha256::digest(session_id.as_bytes())
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    Some(
        Path::new(&current_config().config_dir)
            .join("core-session-receipts")
            .join(&hash[..2])
            .join(format!("{hash}.json")),
    )
}

pub(crate) fn receipt_dirs_ok(file: &Path) -> bool {
    let config = current_config();
    let config_dir = Path::new(&config.config_dir);
    let receipts_root = config_dir.join("core-session-receipts");
    let shard = file.parent().unwrap_or(Path::new(""));
    for dir in [config_dir, &receipts_root, shard] {
        match std::fs::symlink_metadata(dir) {
            Ok(meta) => {
                if !meta.is_dir() || meta.file_type().is_symlink() {
                    return false;
                }
            }
            Err(_) => return false,
        }
    }
    true
}

pub(crate) fn validate_receipt(value: &Value) -> bool {
    let Some(o) = value.as_object() else {
        return false;
    };
    if o.get("version").and_then(|v| v.as_i64()) != Some(1) {
        return false;
    }
    let sid = o.get("sessionId").and_then(|v| v.as_str()).unwrap_or("");
    if !receipt_session_valid(sid) {
        return false;
    }
    let ws = o.get("workspace").and_then(|v| v.as_str()).unwrap_or("");
    if ws.is_empty()
        || ws.chars().count() > 4096
        || ws.chars().any(|c| (c as u32) < 0x20 || (c as u32) == 0x7f)
    {
        return false;
    }
    if !matches!(
        o.get("mode").and_then(|v| v.as_str()),
        Some("single") | Some("multi")
    ) {
        return false;
    }
    if !matches!(
        o.get("clientMode").and_then(|v| v.as_str()),
        Some("tline") | Some("chrome-extension")
    ) {
        return false;
    }
    let created = o.get("createdAt").and_then(|v| v.as_i64()).unwrap_or(0);
    if created <= 0 {
        return false;
    }
    if let Some(t) = o.get("lastAcceptedTurnId") {
        if t.is_null() {
            return false;
        }
        let s = t.as_str().unwrap_or("");
        if s.len() < 8
            || s.len() > 128
            || !s.chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
        {
            return false;
        }
    }
    if let Some(t) = o.get("lastAcceptedTurnAt") {
        if t.is_null() || t.as_i64().map(|n| n < created).unwrap_or(true) {
            return false;
        }
    }
    true
}

pub(crate) fn read_receipt_inner(session_id: &str) -> Result<Option<Value>, String> {
    let Some(file) = receipt_path_for(session_id) else {
        return Err("Invalid session ID".to_string());
    };
    let stat = match std::fs::symlink_metadata(&file) {
        Ok(s) => s,
        Err(e) => {
            if e.kind() == io::ErrorKind::NotFound {
                return Ok(None);
            }
            return Err("Unable to read session checkpoint".to_string());
        }
    };
    if !receipt_dirs_ok(&file) {
        return Err("Unsafe session checkpoint directory".to_string());
    }
    if !stat.is_file() || stat.file_type().is_symlink() || stat.len() < 2 || stat.len() > 8192 {
        return Err("Unsafe session checkpoint".to_string());
    }
    let text =
        std::fs::read_to_string(&file).map_err(|_| "Corrupt session checkpoint".to_string())?;
    let value: Value =
        serde_json::from_str(&text).map_err(|_| "Corrupt session checkpoint".to_string())?;
    if !validate_receipt(&value) {
        return Err("Corrupt session checkpoint".to_string());
    }
    if value.get("sessionId").and_then(|v| v.as_str()) != Some(session_id) {
        return Err("Session checkpoint identity mismatch".to_string());
    }
    Ok(Some(value))
}

pub(crate) fn receipt_same_workspace(a: &str, b: &str) -> bool {
    let norm = |v: &str| {
        v.replace('\\', "/")
            .trim_end_matches('/')
            .to_lowercase()
    };
    norm(a) == norm(b)
}

pub(crate) fn atomic_write_receipt(file: &Path, value: &Value, create_only: bool) -> Result<(), String> {
    let dir = file.parent().ok_or("Invalid receipt path")?;
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    if !receipt_dirs_ok(file) {
        return Err("Unsafe session checkpoint directory".to_string());
    }
    let tmp = PathBuf::from(format!(
        "{}.{}.{}.tmp",
        file.to_string_lossy(),
        std::process::id(),
        rand_hex(8)
    ));
    let write_result = (|| -> Result<(), String> {
        let mut handle = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp)
            .map_err(|e| e.to_string())?;
        handle
            .write_all(value.to_string().as_bytes())
            .map_err(|e| e.to_string())?;
        handle.sync_all().map_err(|e| e.to_string())?;
        drop(handle);
        if create_only {
            std::fs::hard_link(&tmp, file).map_err(|e| e.to_string())?;
            let _ = std::fs::remove_file(&tmp);
        } else {
            std::fs::rename(&tmp, file).map_err(|e| e.to_string())?;
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(file, std::fs::Permissions::from_mode(0o600));
        }
        Ok(())
    })();
    if tmp.exists() {
        let _ = std::fs::remove_file(&tmp);
    }
    write_result
}

pub(crate) fn write_receipt_inner(
    session_id: &str,
    workspace: &str,
    client_mode: &str,
    mode: &str,
) -> Result<Value, String> {
    if let Some(existing) = read_receipt_inner(session_id)? {
        let ew = existing.get("workspace").and_then(|v| v.as_str()).unwrap_or("");
        let em = existing.get("mode").and_then(|v| v.as_str()).unwrap_or("");
        let ec = existing
            .get("clientMode")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        if !receipt_same_workspace(ew, workspace) || em != mode || ec != client_mode {
            return Err("Session checkpoint belongs to different workspace or mode".to_string());
        }
        return Ok(existing);
    }
    let value = serde_json::json!({
        "version": 1,
        "sessionId": session_id,
        "workspace": workspace,
        "mode": mode,
        "clientMode": client_mode,
        "createdAt": now_ms_i64(),
    });
    if !validate_receipt(&value) {
        return Err("Invalid durable session metadata".to_string());
    }
    let file = receipt_path_for(session_id).ok_or("Invalid session ID")?;
    if file.exists() {
        return Err("Session checkpoint already exists".to_string());
    }
    atomic_write_receipt(&file, &value, true)?;
    Ok(value)
}

#[rune::function(keep)]
pub(crate) fn sa_supervised() -> bool {
    current_config().supervised
}

#[rune::function(keep)]
pub(crate) fn sa_receipt_read(session_id: &str) -> String {
    match read_receipt_inner(session_id) {
        Ok(Some(v)) => serde_json::json!({"status": "ok", "receipt": v}).to_string(),
        Ok(None) => serde_json::json!({"status": "missing", "receipt": Value::Null}).to_string(),
        Err(_) => serde_json::json!({"status": "corrupt", "receipt": Value::Null}).to_string(),
    }
}

#[rune::function(keep)]
pub(crate) fn sa_receipt_write(session_id: &str, workspace: &str, client_mode: &str, mode: &str) -> String {
    match write_receipt_inner(session_id, workspace, client_mode, mode) {
        Ok(_) => serde_json::json!({"ok": true, "error": ""}).to_string(),
        Err(e) => serde_json::json!({"ok": false, "error": e}).to_string(),
    }
}

#[rune::function(keep)]
pub(crate) fn sa_receipt_note_turn(session_id: &str, turn_id: &str) -> String {
    let fail = |m: &str| serde_json::json!({"ok": false, "error": m}).to_string();
    if turn_id.len() < 8
        || turn_id.len() > 128
        || !turn_id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
    {
        return fail("Invalid turn ID");
    }
    let saved = match read_receipt_inner(session_id) {
        Ok(Some(v)) => v,
        Ok(None) => return fail("Durable session receipt missing; refusing execution"),
        Err(e) => return fail(&e),
    };
    let created = saved.get("createdAt").and_then(|v| v.as_i64()).unwrap_or(0);
    let mut updated = saved.clone();
    if let Some(obj) = updated.as_object_mut() {
        obj.insert(
            "lastAcceptedTurnId".to_string(),
            Value::String(turn_id.to_string()),
        );
        obj.insert(
            "lastAcceptedTurnAt".to_string(),
            Value::Number(now_ms_i64().max(created).into()),
        );
    }
    if !validate_receipt(&updated) {
        return fail("Invalid durable session metadata");
    }
    let Some(file) = receipt_path_for(session_id) else {
        return fail("Invalid session ID");
    };
    match atomic_write_receipt(&file, &updated, false) {
        Ok(()) => serde_json::json!({"ok": true, "error": ""}).to_string(),
        Err(e) => fail(&e),
    }
}

#[rune::function(keep)]
pub(crate) fn sa_platform() -> String {
    if cfg!(windows) {
        "windows".to_string()
    } else if cfg!(target_os = "macos") {
        "macos".to_string()
    } else {
        "linux".to_string()
    }
}

/// Plugin provider recipe by id (`""` when no plugin contributes it):
/// `{baseUrl, label, headers}`. The Rune layer falls back to it when the
/// configured profile has no baseUrl of its own.
#[rune::function(keep)]
pub(crate) fn sa_plugin_provider(id: &str) -> String {
    let workspace = crate::plugin_host::process_workspace();
    let lowered = id.to_lowercase();
    match crate::plugin_surfaces::surface_provider(&workspace, &lowered) {
        Some(provider) => serde_json::json!({
            "id": provider.id,
            "label": provider.label,
            "baseUrl": provider.base_url,
            "headers": provider.headers,
            "headerLines": crate::plugin_surfaces::header_lines(&provider.headers),
            "apiKey": crate::plugin_surfaces::provider_api_key(
                &provider.id,
                &provider.env_keys,
                &provider.plugin_id,
            ),
            "plugin": provider.plugin_id,
        })
        .to_string(),
        None => String::new(),
    }
}

/// Dispatch `/api/plugin/<id>/<path>`. Returns `""` when no plugin route
/// matches, otherwise `{status, body}` for the Rune layer to write out.
#[rune::function(keep)]
pub(crate) fn sa_plugin_http(req_json: &str) -> String {
    let parsed: serde_json::Value = serde_json::from_str(req_json).unwrap_or(serde_json::Value::Null);
    let method = parsed.get("method").and_then(|v| v.as_str()).unwrap_or("");
    let path = parsed.get("path").and_then(|v| v.as_str()).unwrap_or("");
    if !path.starts_with("/api/plugin/") {
        return String::new();
    }
    let headers = parsed
        .get("headers")
        .cloned()
        .unwrap_or(serde_json::Value::Null);
    let body = parsed.get("body").and_then(|v| v.as_str()).unwrap_or("");
    let operator = parsed
        .get("operatorAuthorized")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    match crate::plugin_surfaces::http_dispatch(
        method,
        path,
        &headers,
        body,
        operator,
        now_ms_i64(),
    ) {
        Some(response) => serde_json::json!({
            "status": response.status,
            "body": response.body,
        })
        .to_string(),
        None => String::new(),
    }
}

/// Declarative UI panels for one plugin (`[]` when none).
#[rune::function(keep)]
pub(crate) fn sa_plugin_ui(plugin_id: &str) -> String {
    let workspace = crate::plugin_host::process_workspace();
    crate::plugin_surfaces::ui_for_workspace(&workspace, plugin_id).to_string()
}

/// TS serverSecurity.ts: allow valid chrome-extension://<32 a-p chars> origins,
/// optionally constrained by SUPERAGENT_EXTENSION_ALLOWLIST (comma-separated).
pub fn extension_origin_allowed(origin: &str) -> bool {
    let trimmed = origin.trim();
    let Some(id) = trimmed.strip_prefix("chrome-extension://") else {
        return false;
    };
    let id = id.trim_end_matches('/');
    if id.len() != 32 || !id.bytes().all(|b| (b'a'..=b'p').contains(&b)) {
        return false;
    }
    let allowlist = std::env::var("SUPERAGENT_EXTENSION_ALLOWLIST").unwrap_or_default();
    let entries: Vec<&str> = allowlist
        .split(',')
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .collect();
    if entries.is_empty() {
        return true;
    }
    entries.iter().any(|e| {
        *e == id
            || e.strip_prefix("chrome-extension://")
                .map(|x| x.trim_end_matches('/'))
                == Some(id)
    })
}

pub(crate) fn core_daemon_cfg() -> crate::daemon_exec::DaemonExecConfig {
    let token = sa_server_auth_token();
    let port = sa_port();
    crate::daemon_exec::DaemonExecConfig {
        config_dir: PathBuf::from(sa_config_dir()),
        db_path: sa_db_path(),
        core_url: if port > 0 { Some(format!("http://127.0.0.1:{port}")) } else { None },
        core_token: if token.is_empty() { None } else { Some(token) },
        tick_ms: 15_000,
    }
}

#[rune::function(keep)]
fn sa_daemon_running() -> bool {
    crate::daemon_exec::scheduler_is_running()
}

#[rune::function(keep)]
fn sa_daemon_active_jobs() -> i64 {
    crate::daemon_exec::scheduler_active_jobs_count() as i64
}

fn tcp_loopback_open(port: u16) -> bool {
    if port == 0 {
        return false;
    }
    let addr = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), port);
    TcpStream::connect_timeout(&addr, Duration::from_millis(120)).is_ok()
}

fn read_json_file(dir: &Path, name: &str) -> Option<Value> {
    let bytes = std::fs::read(dir.join(name)).ok()?;
    serde_json::from_slice(&bytes).ok()
}

fn find_browser_available() -> bool {
    #[cfg(windows)]
    {
        let candidates = [
            r"C:\Program Files\Google\Chrome\Application\chrome.exe",
            r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
            r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
            r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
        ];
        if candidates.iter().any(|p| Path::new(p).is_file()) {
            return true;
        }
        if let Some(local) = std::env::var_os("LOCALAPPDATA") {
            let base = PathBuf::from(local);
            if base.join(r"Google\Chrome\Application\chrome.exe").is_file()
                || base.join(r"Chromium\Application\chrome.exe").is_file()
            {
                return true;
            }
        }
        false
    }
    #[cfg(not(windows))]
    {
        ["/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"]
            .iter()
            .any(|p| Path::new(p).is_file())
    }
}

#[rune::function(keep)]
fn sa_gateway_status_json() -> String {
    let dir = PathBuf::from(sa_config_dir());
    let Some(cfg) = read_json_file(&dir, "gateway-config.json") else {
        return serde_json::json!({
            "success": true,
            "configured": false,
            "enabled": false,
            "running": false,
            "channels": [],
            "mode": "native-core",
        })
        .to_string();
    };
    let enabled = cfg.get("enabled").and_then(Value::as_bool).unwrap_or(false);
    let default_mode = cfg.get("defaultMode").and_then(Value::as_str).unwrap_or("single");
    let mut channels = Vec::new();
    if let Some(map) = cfg.get("channels").and_then(Value::as_object) {
        for (name, val) in map {
            let ch_enabled = val.get("enabled").and_then(Value::as_bool).unwrap_or(false);
            let configured = val
                .get("token")
                .or_else(|| val.get("botToken"))
                .or_else(|| val.get("webhookUrl"))
                .and_then(Value::as_str)
                .is_some_and(|s| !s.trim().is_empty());
            channels.push(serde_json::json!({
                "name": name,
                "enabled": ch_enabled,
                "configured": configured,
            }));
        }
    }
    serde_json::json!({
        "success": true,
        "configured": true,
        "enabled": enabled,
        "running": false,
        "defaultMode": default_mode,
        "channels": channels,
        "mode": "native-core",
    })
    .to_string()
}

#[rune::function(keep)]
fn sa_delegate_status_json() -> String {
    let dir = PathBuf::from(sa_config_dir());
    let paired = dir.join("delegate-auth-token").is_file();
    let running = tcp_loopback_open(17341);
    serde_json::json!({
        "success": true,
        "running": running,
        "paired": paired,
        "port": 17341,
        "openSockets": 0,
        "activeProfiles": [],
        "tabs": [],
        "mode": "native-core",
    })
    .to_string()
}

#[rune::function(keep)]
fn sa_manual_compact_json(req_json: &str) -> String {
    let fail = |e: String| serde_json::json!({"success": false, "error": e}).to_string();
    match parse_turn_request(req_json) {
        Ok(req) => match crate::compaction::manual_compact_session(&req) {
            Ok(value) => value.to_string(),
            Err(error) => fail(error),
        },
        Err(error) => fail(error),
    }
}

#[rune::function(keep)]
fn sa_chrome_runtime_json() -> String {
    let running = tcp_loopback_open(9222);
    let available = running || find_browser_available();
    serde_json::json!({
        "success": true,
        "running": running,
        "available": available,
        "cdpPort": 9222,
        "mode": "native-core",
    })
    .to_string()
}

#[rune::function(keep)]
fn sa_desktop_lifecycle_inventory_json() -> String {
    let dir = PathBuf::from(sa_config_dir());
    let port = sa_port();
    let pid = sa_pid();
    let supervisor_exists = port >= 1024 && dir.join(format!("core-supervisor-{port}.json")).is_file();
    let guardian_exists = port >= 1024 && dir.join(format!("core-guardian-{port}.json")).is_file();
    let sched_running = crate::daemon_exec::scheduler_is_running();
    let sched_active_jobs = crate::daemon_exec::scheduler_active_jobs_count();
    let mut channel_host_port: Option<u16> = None;
    let mut transport_port: Option<u16> = None;
    if let Ok(entries) = std::fs::read_dir(&dir) {
        for entry in entries.flatten().take(512) {
            let name = entry.file_name().to_string_lossy().to_string();
            if channel_host_port.is_none() && name.starts_with("channel-host-") && name.ends_with(".json") {
                if let Some(p) = name
                    .strip_prefix("channel-host-")
                    .and_then(|s| s.strip_suffix(".json"))
                    .and_then(|s| s.parse::<u16>().ok())
                {
                    if tcp_loopback_open(p) {
                        channel_host_port = Some(p);
                    }
                }
            } else if transport_port.is_none() && name.starts_with("tline-host-") && name.ends_with(".json") {
                if let Some(p) = name
                    .strip_prefix("tline-host-")
                    .and_then(|s| s.strip_suffix(".json"))
                    .and_then(|s| s.parse::<u16>().ok())
                {
                    if tcp_loopback_open(p) {
                        transport_port = Some(p);
                    }
                }
            }
        }
    }
    let daemon_active = sched_running || sched_active_jobs > 0;
    let services = serde_json::json!([
        {
            "service": "core",
            "state": "active",
            "ownershipVerified": supervisor_exists,
            "port": port,
            "ownerPid": pid,
            "actions": [],
        },
        {
            "service": "guardian",
            "state": if guardian_exists { "unverified" } else { "inactive" },
            "ownershipVerified": false,
            "port": serde_json::Value::Null,
            "ownerPid": serde_json::Value::Null,
            "actions": [],
        },
        {
            "service": "daemon",
            "state": if daemon_active { "active" } else { "inactive" },
            "ownershipVerified": true,
            "port": if daemon_active { serde_json::json!(port) } else { serde_json::Value::Null },
            "ownerPid": if daemon_active { serde_json::json!(pid) } else { serde_json::Value::Null },
            "actions": if daemon_active { serde_json::json!(["stop"]) } else { serde_json::json!([]) },
            "details": { "activeJobs": sched_active_jobs },
        },
        {
            "service": "channel_host",
            "state": if channel_host_port.is_some() { "active" } else { "inactive" },
            "ownershipVerified": false,
            "port": channel_host_port.map(serde_json::Value::from).unwrap_or(serde_json::Value::Null),
            "ownerPid": serde_json::Value::Null,
            "actions": [],
        },
        {
            "service": "transport",
            "state": if transport_port.is_some() { "active" } else { "inactive" },
            "ownershipVerified": false,
            "port": transport_port.map(serde_json::Value::from).unwrap_or(serde_json::Value::Null),
            "ownerPid": serde_json::Value::Null,
            "actions": [],
        },
        {
            "service": "vision",
            "state": "inactive",
            "ownershipVerified": true,
            "port": serde_json::Value::Null,
            "ownerPid": serde_json::Value::Null,
            "actions": [],
            "details": { "activeRequests": 0 },
        },
    ]);
    serde_json::json!({
        "success": true,
        "data": {
            "services": services,
        },
    })
    .to_string()
}

#[rune::function(keep)]
fn sa_desktop_lifecycle_action_json(action: &str) -> String {
    let raw = sa_desktop_lifecycle_inventory_json();
    let Ok(mut val) = serde_json::from_str::<Value>(&raw) else {
        return raw;
    };
    if let Some(data) = val.get_mut("data").and_then(Value::as_object_mut) {
        data.insert("action".into(), serde_json::json!(action));
        data.insert("version".into(), serde_json::json!(sa_version()));
        data.insert("pid".into(), serde_json::json!(sa_pid()));
        data.insert("port".into(), serde_json::json!(sa_port()));
        data.insert("mode".into(), serde_json::json!("native-core"));
        if action == "doctor" || action == "watchdog" {
            data.insert("healthy".into(), serde_json::json!(true));
            data.insert("checks".into(), serde_json::json!([
                { "id": "core-http", "status": "ok", "message": "Native Core HTTP loop responding." },
                { "id": "scheduler", "status": if crate::daemon_exec::scheduler_is_running() { "ok" } else { "idle" }, "message": "In-process Cron & Reminder Scheduler." }
            ]));
        } else if action == "logs" {
            let lines: Vec<Value> = crate::desktop_api::collect_connection_logs_public(100)
                .into_iter()
                .map(|v| Value::String(v.to_string()))
                .collect();
            data.insert("lines".into(), serde_json::json!(lines));
        } else if action == "profile" {
            data.insert("configDir".into(), serde_json::json!(sa_config_dir()));
        }
    }
    val.to_string()
}

#[rune::function(keep)]
fn sa_configure_mcp_json(body_text: &str) -> String {
    let Ok(body) = serde_json::from_str::<Value>(body_text) else {
        return serde_json::json!({"success": false, "error": "INVALID_JSON"}).to_string();
    };
    let tool_exposure = body.get("toolExposure").and_then(Value::as_str).unwrap_or("gateway");
    let tool_mode = body.get("toolMode").and_then(Value::as_str).unwrap_or("safe");
    if !matches!(tool_exposure, "gateway" | "full") || !matches!(tool_mode, "safe" | "dangerous") {
        return serde_json::json!({"success": false, "error": "INVALID_MCP_CONFIG"}).to_string();
    }
    let payload = serde_json::json!({
        "version": 1,
        "mode": tool_exposure,
        "toolMode": tool_mode,
        "updatedAt": sa_now_ms(),
    });
    if !sa_write_config("mcp-tool-exposure.json", &payload.to_string()) {
        return serde_json::json!({"success": false, "error": "MCP_CONFIG_WRITE_FAILED"}).to_string();
    }
    serde_json::json!({
        "success": true,
        "toolExposure": tool_exposure,
        "toolMode": tool_mode,
        "message": "Saved MCP tool exposure setting to mcp-tool-exposure.json.",
    })
    .to_string()
}

#[rune::function(keep)]
fn sa_create_mcp_tunnel_json(body_text: &str) -> String {
    let Ok(body) = serde_json::from_str::<Value>(body_text) else {
        return serde_json::json!({"success": false, "error": "INVALID_JSON"}).to_string();
    };
    let port = body
        .get("port")
        .and_then(Value::as_u64)
        .and_then(|p| u16::try_from(p).ok())
        .unwrap_or(0);
    let provider = body
        .get("provider")
        .and_then(Value::as_str)
        .unwrap_or("cloudflare");
    let tool_exposure = body
        .get("toolExposure")
        .and_then(Value::as_str)
        .unwrap_or("gateway");
    let tool_mode = body
        .get("toolMode")
        .and_then(Value::as_str)
        .unwrap_or("safe");
    if port < 1024 || [7888, 7891, 7892].contains(&port) || i64::from(port) == sa_port() {
        return serde_json::json!({
            "success": false,
            "error": "INVALID_MCP_PORT",
            "message": format!("Port {port} is reserved or out of range (1024-65535)."),
        })
        .to_string();
    }
    if !matches!(tool_exposure, "gateway" | "full") || !matches!(tool_mode, "safe" | "dangerous") {
        return serde_json::json!({
            "success": false,
            "error": "INVALID_MCP_CONFIG",
            "message": "Invalid toolExposure or toolMode.",
        })
        .to_string();
    }
    if provider != "cloudflare" {
        return serde_json::json!({
            "success": false,
            "error": "NOT_SUPPORTED_IN_NATIVE_CORE",
            "message": format!("Provider '{provider}' tunnel provisioning is not yet implemented in the native Rust Core. Use Cloudflare."),
        })
        .to_string();
    }
    if std::net::TcpListener::bind(("127.0.0.1", port)).is_err() {
        return serde_json::json!({
            "success": false,
            "error": "MCP_PORT_IN_USE",
            "message": format!("Local port {port} is already in use."),
        })
        .to_string();
    }
    let exe = match std::env::current_exe() {
        Ok(p) => p,
        Err(e) => {
            return serde_json::json!({
                "success": false,
                "error": "MCP_BINARY_UNAVAILABLE",
                "message": format!("Failed to resolve superagent-core binary: {e}"),
            })
            .to_string();
        }
    };
    let dir = PathBuf::from(sa_config_dir());
    let nonce: String = rand_bytes(32).iter().map(|b| format!("{b:02x}")).collect();
    let spawn_log = dir.join(format!("mcp-owner-{port}-spawn.log"));
    let stderr_cfg = std::fs::File::create(&spawn_log)
        .map(std::process::Stdio::from)
        .unwrap_or_else(|_| std::process::Stdio::null());
    let mut cmd = std::process::Command::new(&exe);
    cmd.args([
        "--mcp-owner",
        "--port",
        &port.to_string(),
        "--config-dir",
        &dir.to_string_lossy(),
        "--mcp-auth-mode",
        "oauth",
        "--mcp-tool-exposure",
        tool_exposure,
        "--mcp-nonce",
        &nonce,
    ]);
    if tool_mode == "dangerous" {
        cmd.arg("--mcp-allow-dangerous");
    }
    cmd.stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(stderr_cfg);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // CREATE_NO_WINDOW | DETACHED_PROCESS
        cmd.creation_flags(0x0800_0000 | 0x0000_0008);
    }
    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            return serde_json::json!({
                "success": false,
                "error": "MCP_OWNER_SPAWN_FAILED",
                "message": format!("Failed to spawn native MCP owner: {e}"),
            })
            .to_string();
        }
    };
    let child_pid = child.id();
    let lease_file = dir.join(format!("mcp-owner-{port}.json"));
    let state_file = home_dir().join(".superagent-r").join(format!("mcp-{port}.json"));
    let bootstrap_file = dir.join(format!("mcp-owner-{port}.bootstrap"));
    let deadline = std::time::Instant::now() + Duration::from_secs(45);
    let mut ready_url: Option<String> = None;

    while std::time::Instant::now() < deadline {
        if let Ok(Some(status)) = child.try_wait() {
            let err_tail = std::fs::read_to_string(&spawn_log)
                .unwrap_or_default()
                .trim()
                .lines()
                .last()
                .unwrap_or("")
                .to_string();
            let _ = std::fs::remove_file(&spawn_log);
            return serde_json::json!({
                "success": false,
                "error": "MCP_OWNER_EXITED",
                "message": if err_tail.is_empty() {
                    format!("Native MCP owner exited early with status {status}.")
                } else {
                    err_tail
                },
            })
            .to_string();
        }
        let lease_ok = std::fs::read(&lease_file)
            .ok()
            .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
            .is_some_and(|v| v.get("pid").and_then(Value::as_u64) == Some(u64::from(child_pid)));
        if lease_ok {
            if let Some(st) = std::fs::read(&state_file)
                .ok()
                .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
            {
                let pid_match = st.get("pid").and_then(Value::as_u64) == Some(u64::from(child_pid));
                if let Some(url) = st.get("publicUrl").and_then(Value::as_str) {
                    if pid_match && url.starts_with("https://") {
                        ready_url = Some(url.to_string());
                        break;
                    }
                }
            }
        }
        std::thread::sleep(Duration::from_millis(250));
    }
    let _ = std::fs::remove_file(&spawn_log);
    let Some(endpoint) = ready_url else {
        let _ = child.kill();
        let _ = child.wait();
        return serde_json::json!({
            "success": false,
            "error": "MCP_TUNNEL_TIMEOUT",
            "message": format!("Timed out waiting for Cloudflare quick tunnel and MCP owner on port {port}."),
        })
        .to_string();
    };
    let bootstrap_code = std::fs::read_to_string(&bootstrap_file)
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    serde_json::json!({
        "success": true,
        "kind": "mcp-tunnel",
        "state": "running",
        "port": port,
        "pid": child_pid,
        "name": format!("MCP Tunnel (:{port})"),
        "endpoint": endpoint,
        "bootstrapCode": bootstrap_code,
        "toolExposure": tool_exposure,
        "toolMode": tool_mode,
        "message": "Native MCP owner started with Cloudflare quick tunnel and OAuth.",
    })
    .to_string()
}

#[rune::function(keep)]
fn sa_regenerate_mcp_token_json(body_text: &str) -> String {
    let Ok(body) = serde_json::from_str::<Value>(body_text) else {
        return serde_json::json!({"success": false, "error": "INVALID_JSON"}).to_string();
    };
    let kind = body.get("kind").and_then(Value::as_str).unwrap_or("");
    if kind != "mcp" {
        return serde_json::json!({
            "success": false,
            "error": "NOT_SUPPORTED_IN_NATIVE_CORE",
            "message": format!("Token rotation for '{kind}' is not yet implemented in the native Rust Core."),
        })
        .to_string();
    }
    let port = body
        .get("port")
        .and_then(Value::as_u64)
        .and_then(|p| u16::try_from(p).ok())
        .unwrap_or(0);
    let pid = body.get("pid").and_then(Value::as_u64).unwrap_or(0);
    if port < 1024 || pid == 0 {
        return serde_json::json!({"success": false, "error": "INVALID_MCP_TARGET"}).to_string();
    }
    let dir = PathBuf::from(sa_config_dir());
    let lease_path = dir.join(format!("mcp-owner-{port}.json"));
    let Some(lease) = std::fs::read(&lease_path)
        .ok()
        .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
    else {
        return serde_json::json!({
            "success": false,
            "error": "MCP_OWNER_LEASE_MISSING",
            "message": format!("No owner lease found for port {port}."),
        })
        .to_string();
    };
    if lease.get("pid").and_then(Value::as_u64) != Some(pid) {
        return serde_json::json!({
            "success": false,
            "error": "MCP_OWNER_PID_MISMATCH",
            "message": "MCP owner PID does not match the active lease.",
        })
        .to_string();
    }
    let Some(nonce) = lease.get("nonce").and_then(Value::as_str).filter(|s| !s.is_empty()) else {
        return serde_json::json!({
            "success": false,
            "error": "MCP_OWNER_NONCE_MISSING",
            "message": "MCP owner lease is missing its control nonce.",
        })
        .to_string();
    };
    match crate::mcp_anchor::http_loopback(
        port,
        "POST",
        "/_internal/owner/bootstrap/rotate",
        Some(nonce),
        Some("{}"),
        Duration::from_secs(5),
    ) {
        Ok((200, raw)) => {
            if let Ok(resp) = serde_json::from_str::<Value>(&raw) {
                serde_json::json!({
                    "success": true,
                    "kind": "mcp",
                    "action": "regenerate-token",
                    "port": port,
                    "pid": pid,
                    "endpoint": resp.get("url"),
                    "bootstrapCode": resp.get("code"),
                    "copied": false,
                    "message": "OAuth one-time bootstrap code rotated. Existing MCP URL unchanged.",
                })
                .to_string()
            } else {
                serde_json::json!({"success": false, "error": "MCP_ROTATE_BAD_RESPONSE"}).to_string()
            }
        }
        Ok((status, raw)) => serde_json::json!({
            "success": false,
            "error": format!("MCP_ROTATE_HTTP_{status}"),
            "message": raw,
        })
        .to_string(),
        Err(err) => serde_json::json!({
            "success": false,
            "error": "MCP_ROTATE_FAILED",
            "message": err,
        })
        .to_string(),
    }
}

#[rune::function(keep)]
fn sa_desktop_api_dispatch(method: &str, path: &str, query: &str, body_text: &str) -> String {
    match crate::desktop_api::dispatch(method, path, query, body_text) {
        Some((status, body)) => serde_json::json!({
            "matched": true,
            "status": status,
            "body": body,
        })
        .to_string(),
        None => serde_json::json!({ "matched": false }).to_string(),
    }
}

#[rune::function(keep)]
fn sa_create_mcp_client_json(body_text: &str) -> String {
    let Ok(body) = serde_json::from_str::<Value>(body_text) else {
        return serde_json::json!({"success": false, "error": "INVALID_JSON"}).to_string();
    };
    let name = body.get("name").and_then(Value::as_str).unwrap_or("").trim();
    let url = body.get("url").and_then(Value::as_str).unwrap_or("").trim();
    if name.is_empty() || name.len() > 80 || (!url.starts_with("http://") && !url.starts_with("https://")) {
        return serde_json::json!({"success": false, "error": "INVALID_MCP_CLIENT"}).to_string();
    }
    let dir = PathBuf::from(sa_config_dir());
    let mut store = read_json_file(&dir, "mcp-connected-clients.json")
        .unwrap_or_else(|| serde_json::json!({"connections": []}));
    if !store.get("connections").is_some_and(Value::is_array) {
        store["connections"] = serde_json::json!([]);
    }
    let id = format!("mcp_{}", sa_uuid());
    let entry = serde_json::json!({
        "id": id,
        "name": name,
        "url": url,
        "oauth": body.get("oauth").and_then(Value::as_bool).unwrap_or(false),
        "createdAt": sa_now_ms(),
        "source": "native-core",
    });
    if let Some(arr) = store.get_mut("connections").and_then(Value::as_array_mut) {
        arr.push(entry.clone());
    }
    if !sa_write_config("mcp-connected-clients.json", &store.to_string()) {
        return serde_json::json!({"success": false, "error": "MCP_CLIENT_WRITE_FAILED"}).to_string();
    }
    serde_json::json!({
        "success": true,
        "connection": entry,
    })
    .to_string()
}

#[rune::function(keep)]
fn sa_desktop_access_tools_json() -> String {
    let dir = PathBuf::from(sa_config_dir());
    let mode = read_json_file(&dir, "mcp-tool-exposure.json")
        .and_then(|v| v.get("mode").and_then(Value::as_str).map(str::to_owned))
        .unwrap_or_else(|| "gateway".to_string());
    let rule_count = read_json_file(&dir, "desktop-access-registry.json")
        .and_then(|v| v.get("rules").and_then(Value::as_array).map(|a| a.len()))
        .unwrap_or(0);
    serde_json::json!({
        "success": true,
        "mode": mode,
        "ruleCount": rule_count,
        "tools": [],
    })
    .to_string()
}

#[rune::function(keep)]
fn sa_desktop_instances_json() -> String {
    serde_json::json!({
        "success": true,
        "subagents": [],
        "superagents": [{
            "pid": sa_pid(),
            "port": sa_port(),
            "version": sa_version(),
            "mode": "native-core",
            "status": "online",
        }],
        "procs": [],
    })
    .to_string()
}

#[rune::function(keep)]
fn sa_runtime_services_json() -> String {
    let dir = PathBuf::from(sa_config_dir());
    let mcp_clients = read_json_file(&dir, "mcp-connected-clients.json")
        .and_then(|v| v.get("connections").and_then(Value::as_array).map(|a| a.len()))
        .unwrap_or(0);
    let tunnel_settings = read_json_file(&dir, "mcp-named-tunnel-settings.json");
    let mcp_owner_port = tunnel_settings
        .as_ref()
        .and_then(|v| v.get("ownerPort").and_then(Value::as_u64))
        .and_then(|p| u16::try_from(p).ok())
        .unwrap_or(0);
    let tunnel_anchor_port = tunnel_settings
        .as_ref()
        .and_then(|v| v.get("anchorPort").and_then(Value::as_u64))
        .and_then(|p| u16::try_from(p).ok())
        .unwrap_or(0);
    let mcp_active = if mcp_owner_port >= 1024 { tcp_loopback_open(mcp_owner_port) } else { false };
    let tunnel_active = if tunnel_anchor_port >= 1024 { tcp_loopback_open(tunnel_anchor_port) } else { false };
    let telegram_active = read_json_file(&dir, "gateway-config.json")
        .and_then(|v| {
            let enabled = v.get("enabled").and_then(Value::as_bool).unwrap_or(false);
            let tg = v.get("channels")?.get("telegram")?.get("enabled").and_then(Value::as_bool).unwrap_or(false);
            Some(enabled && tg)
        })
        .unwrap_or(false);
    let mut muse_owner = false;
    let mut muse_connected = false;
    let mut channel_hosts_live = 0u64;
    if let Ok(entries) = std::fs::read_dir(&dir) {
        for entry in entries.flatten().take(512) {
            let name = entry.file_name().to_string_lossy().to_string();
            if name.starts_with("muse-owner-") && name.ends_with(".json") {
                muse_owner = true;
                if let Some(val) = read_json_file(&dir, &name) {
                    if let Some(port) = val.get("controlPort").and_then(Value::as_u64).and_then(|p| u16::try_from(p).ok()) {
                        if tcp_loopback_open(port) {
                            muse_connected = true;
                        }
                    }
                }
            } else if name.starts_with("channel-host-") && name.ends_with(".json") {
                if let Some(port) = name
                    .strip_prefix("channel-host-")
                    .and_then(|s| s.strip_suffix(".json"))
                    .and_then(|s| s.parse::<u16>().ok())
                {
                    if tcp_loopback_open(port) {
                        channel_hosts_live += 1;
                    }
                }
            }
        }
    }
    let sched_running = crate::daemon_exec::scheduler_is_running();
    let sched_active_jobs = crate::daemon_exec::scheduler_active_jobs_count();
    let delegate_running = tcp_loopback_open(17341);
    serde_json::json!({
        "success": true,
        "mcp": { "active": mcp_active, "connectedClientCount": mcp_clients },
        "tunnel": { "active": tunnel_active },
        "muse": { "ownerPresent": muse_owner, "connected": muse_connected },
        "telegram": { "active": telegram_active },
        "channelHosts": { "verifiedCount": channel_hosts_live },
        "services": [
            { "id": "core", "status": "online", "port": sa_port(), "pid": sa_pid() },
            { "id": "daemon-scheduler", "status": if sched_running { "online" } else { "idle" }, "activeJobsCount": sched_active_jobs },
            { "id": "delegate-bridge", "status": if delegate_running { "online" } else { "offline" }, "port": 17341 },
        ],
    })
    .to_string()
}

#[rune::function(keep)]
fn sa_daemon_start() -> bool {
    crate::daemon_exec::scheduler_start(core_daemon_cfg())
}

#[rune::function(keep)]
fn sa_daemon_stop() -> bool {
    crate::daemon_exec::scheduler_stop()
}

#[rune::function(keep)]
fn sa_daemon_run_job(job_id: &str) -> String {
    let id = job_id.trim();
    if id.is_empty() {
        return serde_json::json!({"success": false, "error": "Missing jobId"}).to_string();
    }
    match crate::daemon_exec::scheduler_run_job(&core_daemon_cfg(), id) {
        Ok(val) => val.to_string(),
        Err(err) => serde_json::json!({"success": false, "error": err}).to_string(),
    }
}

#[rune::function(keep)]
fn sa_extension_origin_allowed(origin: &str) -> bool {
    extension_origin_allowed(origin)
}

/// Build the Rune `Module` holding every host native.
pub fn module() -> Result<Module, rune::ContextError> {
    let mut m = Module::new();
    m.function_meta(sa_print__meta)?;
    m.function_meta(sa_eprint__meta)?;
    m.function_meta(sa_args__meta)?;
    m.function_meta(sa_now_ms__meta)?;
    m.function_meta(sa_version__meta)?;
    m.function_meta(sa_port__meta)?;
    m.function_meta(sa_pid__meta)?;
    m.function_meta(sa_worker_pid__meta)?;
    m.function_meta(sa_server_auth_token__meta)?;
    m.function_meta(sa_config_dir__meta)?;
    m.function_meta(sa_daemon_running__meta)?;
    m.function_meta(sa_manual_compact_json__meta)?;
    m.function_meta(sa_daemon_active_jobs__meta)?;
    m.function_meta(sa_daemon_start__meta)?;
    m.function_meta(sa_daemon_stop__meta)?;
    m.function_meta(sa_daemon_run_job__meta)?;
    m.function_meta(sa_gateway_status_json__meta)?;
    m.function_meta(sa_delegate_status_json__meta)?;
    m.function_meta(sa_chrome_runtime_json__meta)?;
    m.function_meta(sa_desktop_access_tools_json__meta)?;
    m.function_meta(sa_desktop_lifecycle_inventory_json__meta)?;
    m.function_meta(sa_desktop_lifecycle_action_json__meta)?;
    m.function_meta(sa_configure_mcp_json__meta)?;
    m.function_meta(sa_create_mcp_client_json__meta)?;
    m.function_meta(sa_desktop_api_dispatch__meta)?;
    m.function_meta(sa_create_mcp_tunnel_json__meta)?;
    m.function_meta(sa_regenerate_mcp_token_json__meta)?;
    m.function_meta(sa_desktop_instances_json__meta)?;
    m.function_meta(sa_runtime_services_json__meta)?;
    m.function_meta(sa_extension_origin_allowed__meta)?;
    m.function_meta(sa_write_config__meta)?;
    m.function_meta(sa_upsert_provider__meta)?;
    m.function_meta(sa_ssh_canonical_workspace__meta)?;
    m.function_meta(sa_ssh_configure__meta)?;
    m.function_meta(sa_mixed_ssh_subpath__meta)?;
    m.function_meta(sa_chain_node_matches__meta)?;
    m.function_meta(sa_workspace_chain_notice__meta)?;
    m.function_meta(sa_active_dev_hook__meta)?;
    m.function_meta(sa_set_active_dev_hook__meta)?;
    m.function_meta(sa_read_line__meta)?;
    m.function_meta(sa_read_line_secret__meta)?;
    m.function_meta(sa_db_path__meta)?;
    m.function_meta(sa_home_dir__meta)?;
    m.function_meta(sa_cwd__meta)?;
    m.function_meta(sa_read_file__meta)?;
    m.function_meta(sa_file_exists__meta)?;
    m.function_meta(sa_utf8_byte_len__meta)?;
    m.function_meta(sa_package_root__meta)?;
    m.function_meta(sa_resolve_path__meta)?;
    m.function_meta(db_query__meta)?;
    m.function_meta(db_exec__meta)?;
    m.function_meta(sa_trust_workspace__meta)?;
    m.function_meta(sa_random_session_id__meta)?;
    m.function_meta(sa_uuid__meta)?;
    m.function_meta(sa_sha256_hex__meta)?;
    m.function_meta(sa_default_client_mode__meta)?;
    m.function_meta(sa_session_lookup__meta)?;
    m.function_meta(sa_session_mode__meta)?;
    m.function_meta(sa_session_bind__meta)?;
    m.function_meta(sa_session_by_workspace__meta)?;
    m.function_meta(sa_session_running__meta)?;
    m.function_meta(sa_broadcast__meta)?;
    m.function_meta(sa_stage_turn_request__meta)?;
    m.function_meta(sa_drop_turn_request__meta)?;
    m.function_meta(sa_start_turn__meta)?;
    m.function_meta(sa_shutdown__meta)?;
    m.function_meta(sa_pending_permission__meta)?;
    m.function_meta(sa_resolve_permission__meta)?;
    m.function_meta(sa_request_abort__meta)?;
    m.function_meta(sa_abort_all_sessions__meta)?;
    m.function_meta(sa_cancel_session_prompts__meta)?;
    m.function_meta(sa_pending_question__meta)?;
    m.function_meta(sa_resolve_question__meta)?;
    m.function_meta(sa_pending_plan__meta)?;
    m.function_meta(sa_pending_plan_ids__meta)?;
    m.function_meta(sa_resolve_plan__meta)?;
    crate::time_context::register(&mut m)?;
    crate::shared_tools::register(&mut m)?;
    crate::mcp_tools::register(&mut m)?;
    crate::chrome_surface_prompt::register(&mut m)?;
    crate::studio_surface_prompt::register(&mut m)?;
    crate::prompt_capability::register(&mut m)?;
    crate::prompt_domain::register(&mut m)?;
    crate::mode_router::register(&mut m)?;
    m.function_meta(sa_session_approved__meta)?;
    m.function_meta(sa_supervised__meta)?;
    m.function_meta(sa_receipt_read__meta)?;
    m.function_meta(sa_receipt_write__meta)?;
    m.function_meta(sa_receipt_note_turn__meta)?;
    m.function_meta(sa_platform__meta)?;
    m.function_meta(sa_plugin_provider__meta)?;
    m.function_meta(sa_plugin_http__meta)?;
    m.function_meta(sa_plugin_ui__meta)?;
    m.function_meta(jget__meta)?;
    m.function_meta(js__meta)?;
    m.function_meta(ji__meta)?;
    m.function_meta(jlen__meta)?;
    m.function_meta(jat__meta)?;
    m.function_meta(jtype__meta)?;
    m.function_meta(jkeys__meta)?;
    m.function_meta(jstr__meta)?;
    m.function_meta(sa_decrypt_secret__meta)?;
    m.function_meta(jf__meta)?;
    m.function_meta(jparse_any__meta)?;
    m.function_meta(jparse_obj__meta)?;
    m.function_meta(sa_visual_blocks__meta)?;
    m.function_meta(s_len__meta)?;
    m.function_meta(s_slice__meta)?;
    m.function_meta(s_byte__meta)?;
    m.function_meta(s_find__meta)?;
    m.function_meta(s_push__meta)?;
    m.function_meta(s_pop__meta)?;
    m.function_meta(s_contains__meta)?;
    m.function_meta(s_starts_with__meta)?;
    m.function_meta(s_ends_with__meta)?;
    m.function_meta(s_replace_all__meta)?;
    m.function_meta(s_trim__meta)?;
    m.function_meta(s_lower__meta)?;
    m.function_meta(s_split__meta)?;
    m.function_meta(s_join__meta)?;
    m.function_meta(s_parse_i64__meta)?;
    m.function_meta(s_is_digits__meta)?;
    m.function_meta(s_words__meta)?;
    Ok(m)
}

#[cfg(test)]
mod utf8_byte_len_tests {
    use super::sa_utf8_byte_len;

    #[test]
    fn counts_utf8_bytes_not_unicode_scalars() {
        assert_eq!(sa_utf8_byte_len("abc"), 3);
        assert_eq!(sa_utf8_byte_len("é"), 2);
        assert_eq!(sa_utf8_byte_len("😀"), 4);
        // 16,777,217 scalars would still be below 32M chars but UTF-8 is
        // 33,554,434 bytes, exceeding TS's 32 MiB Buffer.byteLength guard.
        assert!(sa_utf8_byte_len(&"é".repeat(16_777_217)) > 33_554_432);
    }
}

#[cfg(test)]
mod question_event_tests {
    use super::question_event_json;

    #[test]
    fn payload_uses_ts_question_fields() {
        let options = vec!["A".to_string(), "B".to_string()];
        let event = question_event_json(
            "q1",
            "sess",
            "ws",
            "pick",
            &options,
            true,
            Some("password"),
        );
        assert_eq!(event["isMultiSelect"], true);
        assert_eq!(event["inputType"], "password");
        assert!(event["initialCheckedIndices"].as_array().unwrap().is_empty());
        assert_eq!(event["options"][1], "B");
        let free = question_event_json("q2", "sess", "ws", "free", &[], false, None);
        assert_eq!(free["inputType"], "text");
        assert!(free.get("options").is_none());
        let select = question_event_json("q3", "sess", "ws", "pick", &options, false, None);
        assert_eq!(select["inputType"], "select");
        let bogus = question_event_json("q4", "sess", "ws", "pick", &options, false, Some("bogus"));
        assert_eq!(bogus["inputType"], "select");
    }
}

#[cfg(test)]
mod package_root_tests {
    use super::sa_package_root;

    #[test]
    fn package_root_exposes_repo_skill_dirs() {
        let root = std::path::PathBuf::from(sa_package_root());
        assert!(root.join(".agents/skills/instruction-fidelity/SKILL.md").is_file());
    }
}

#[cfg(test)]
mod utf16_string_helpers_tests {
    use super::{s_len, s_slice};

    #[test]
    fn string_helpers_use_utf16_units() {
        assert_eq!(s_len("abc"), 3);
        assert_eq!(s_len("😀"), 2);
        assert_eq!(s_slice("😀ab", 0, 3), "😀a");
        assert_eq!(s_slice("😀ab", 2, 2), "ab");
        assert_eq!(s_slice("a😀b", 1, 2), "😀");
        assert_eq!(s_slice("a😀b", 2, 3), "b");
    }
}

#[cfg(test)]
mod mixed_ssh_path_tests {
    use super::mixed_ssh_paths_match;

    #[test]
    fn mixed_ssh_comparison_normalizes_plain_separators_like_ts() {
        assert!(mixed_ssh_paths_match("/work/a", "/work/a"));
        assert!(mixed_ssh_paths_match("/work/a/b/", "/work/a"));
        assert!(mixed_ssh_paths_match("/work/a/b", "/work/a/"));
        assert!(!mixed_ssh_paths_match("/work/ab", "/work/a"));
        assert!(mixed_ssh_paths_match("/work/a", "/work"));
        assert!(!mixed_ssh_paths_match("/work", "/work/a"));
    }
}
