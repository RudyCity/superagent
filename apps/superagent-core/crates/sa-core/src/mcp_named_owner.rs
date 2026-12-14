//! Native named-owner launcher (port of scripts/mcp-named-owner.ts).
//!
//! Short-lived private bootstrap: verifies the remote-managed profile,
//! probes the anchor, spawns the managed MCP owner process
//! (`superagent-core --mcp-owner` is NOT used here — the owner child is
//! the TS CLI `mcp tunnel-owner` via Bun until the native OAuth gateway
//! lands; this launcher speaks the stdio line protocol added for it),
//! attests the owner identity/status, then plans + activates the
//! anchor attachment. Never prints tokens/nonces.

use std::io::{BufRead, BufReader, Read};
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde_json::{json, Value};

use crate::mcp_anchor::{
    http_loopback, probe_anchor, probe_owner_status, read_anchor_lease,
    read_managed_lease, verify_managed_owner_identity, verify_remote_profile,
};

fn dbg_enabled() -> bool {
    std::env::var("SUPERAGENT_MCP_OWNER_DEBUG").map(|v| v == "1").unwrap_or(false)
}

macro_rules! dbg_step {
    ($($arg:tt)*) => {
        if dbg_enabled() {
            eprintln!("[mcp-named-owner] {}", format!($($arg)*));
        }
    };
}

fn blocked() -> i32 {
    eprintln!("MCP_NAMED_OWNER_START_BLOCKED_CHECK_PRIVATE_READINESS");
    1
}

fn require_bundle_file(file: &Path) -> Result<(), String> {
    let meta = std::fs::symlink_metadata(file).map_err(|_| "MCP_NAMED_OWNER_MISSING_VERIFIED_CLI".to_string())?;
    if !meta.file_type().is_file() || meta.file_type().is_symlink() || meta.len() < 1024 {
        return Err("MCP_NAMED_OWNER_MISSING_VERIFIED_CLI".to_string());
    }
    Ok(())
}

fn resolve_bun(exe_dir: &Path) -> Option<PathBuf> {
    if let Ok(explicit) = std::env::var("SUPERAGENT_BUN_BIN") {
        let p = PathBuf::from(&explicit);
        if p.exists() {
            return Some(p);
        }
    }
    let bun_name = if cfg!(windows) { "bun.exe" } else { "bun" };
    let sibling = exe_dir.join(bun_name);
    if sibling.exists() {
        return Some(sibling);
    }
    let home = crate::host::home_dir();
    let p = home.join(".bun").join("bin").join(bun_name);
    if p.exists() {
        return Some(p);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        if let Ok(out) = std::process::Command::new("where.exe")
            .arg("bun")
            .creation_flags(CREATE_NO_WINDOW)
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::null())
            .output()
        {
            let text = String::from_utf8_lossy(&out.stdout);
            for line in text.lines() {
                let candidate = line.trim();
                if !candidate.is_empty() && Path::new(candidate).exists() {
                    return Some(PathBuf::from(candidate));
                }
            }
        }
    }
    None
}

fn authenticated_anchor(
    port: u16,
    nonce: &str,
    operation: &str,
    body: &Value,
) -> Result<Value, String> {
    if nonce.len() != 64 || !nonce.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err("MCP_NAMED_OWNER_ANCHOR_NONCE_INVALID".to_string());
    }
    let (status, text) = http_loopback(
        port,
        "POST",
        &format!("/_internal/anchor/{operation}"),
        Some(nonce),
        Some(&body.to_string()),
        Duration::from_millis(8000),
    )?;
    if text.len() > 8192 {
        return Err("MCP_NAMED_OWNER_ANCHOR_RESPONSE_TOO_LARGE".to_string());
    }
    let record: Value = serde_json::from_str(&text).map_err(|_| "MCP_NAMED_OWNER_ANCHOR_RESPONSE_INVALID".to_string())?;
    if !record.is_object() {
        return Err("MCP_NAMED_OWNER_ANCHOR_RESPONSE_INVALID".to_string());
    }
    if status != 200 {
        return Err(format!("MCP_NAMED_OWNER_ANCHOR_{}_BLOCKED", operation.to_uppercase()));
    }
    Ok(record)
}

fn stop_owner_best_effort(lease: &crate::mcp_anchor::ManagedLease) {
    let _ = http_loopback(
        lease.port,
        "POST",
        "/_internal/owner/stop?force=1",
        Some(&lease.nonce),
        Some("{}"),
        Duration::from_millis(3000),
    );
}

fn start() -> Result<(), String> {
    let profile = verify_remote_profile()?;
    if profile.owner_port == 9227 || profile.anchor_port == 9227 || profile.owner_port == profile.anchor_port {
        return Err("MCP_NAMED_OWNER_PROTECTED_MCP_PORT".to_string());
    }
    if read_managed_lease(profile.owner_port)?.is_some() {
        return Err("MCP_NAMED_OWNER_PREEXISTING_LEASE".to_string());
    }
    let anchor = read_anchor_lease(profile.anchor_port)?
        .ok_or_else(|| "MCP_NAMED_OWNER_ANCHOR_LEASE_MISSING".to_string())?;
    let profile_url = format!("https://{}/mcp", profile.hostname);
    let before = probe_anchor(&anchor)?;
    let geti = |v: &Value, k: &str| v.get(k).and_then(|x| x.as_i64());
    if geti(&before, "pid") != Some(anchor.pid as i64)
        || before.get("publicUrl").and_then(|v| v.as_str()) != Some(profile_url.as_str())
        || before.get("tunnelMode").and_then(|v| v.as_str()) != Some("named-external")
        || !before.get("currentOwnerPid").map(|v| v.is_null()).unwrap_or(false)
        || !before.get("currentOwnerPort").map(|v| v.is_null()).unwrap_or(false)
        || geti(&before, "inFlightRequests") != Some(0)
        || before.get("switching").and_then(|v| v.as_bool()) != Some(false)
        || before.get("ready").and_then(|v| v.as_bool()) != Some(false)
    {
        return Err("MCP_NAMED_OWNER_ANCHOR_NOT_ISOLATED".to_string());
    }

    // Resolve home like the TS entry, walking up from the exe dir until a
    // package.json is found (source: repo/scripts/*.ts -> repo; packaged:
    // standalone/dist/scripts/*.js -> standalone root; native dev:
    // apps/superagent-core/target/release/*.exe -> repo root).
    let exe_path = std::env::current_exe().map_err(|e| e.to_string())?;
    let launcher_dir = exe_path.parent().ok_or("MCP_NAMED_OWNER_MISSING_VERIFIED_CLI")?.to_path_buf();
    let mut home: Option<PathBuf> = None;
    let mut cursor = launcher_dir.parent().map(|p| p.to_path_buf());
    for _ in 0..5 {
        let Some(dir) = cursor else { break };
        if dir.join("package.json").exists() {
            home = Some(dir);
            break;
        }
        cursor = dir.parent().map(|p| p.to_path_buf());
    }
    let home = home.ok_or("MCP_NAMED_OWNER_MISSING_VERIFIED_CLI")?;
    let cli = home.join("dist").join("cli.js");
    require_bundle_file(&cli)?;
    let bun = resolve_bun(&launcher_dir).ok_or("MCP_NAMED_OWNER_MISSING_VERIFIED_CLI".to_string())?;

    let mut cmd = std::process::Command::new(&bun);
    cmd.arg(&cli)
        .args([
            "mcp",
            "tunnel-owner",
            "--port",
            &profile.owner_port.to_string(),
            "--anchor-port",
            &profile.anchor_port.to_string(),
            "--provider",
            "cloudflare",
            "--mcp-auth",
            "oauth",
        ])
        .current_dir(&home)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .env("SUPERAGENT_MCP_TUNNEL_OWNER_CHILD", "1")
        .env("SUPERAGENT_MCP_NATIVE_LAUNCHER", "1");
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000 | 0x0000_0200);
    }
    let mut child = cmd.spawn().map_err(|e| format!("spawn failed: {e}"))?;
    let child_pid = child.id();
    let mut stdout = child.stdout.take().ok_or("MCP_NAMED_OWNER_SPAWN_FAILED")?;
    if let Some(mut stderr) = child.stderr.take() {
        std::thread::spawn(move || {
            let mut buf = [0u8; 8192];
            loop {
                match stderr.read(&mut buf) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        if dbg_enabled() {
                            eprint!("[owner-child] {}", String::from_utf8_lossy(&buf[..n]));
                        }
                    }
                }
            }
        });
    }
    dbg_step!("spawned owner child pid={child_pid} bun={} cli={}", bun.display(), cli.display());

    let mut spawned_port: Option<u16> = None;
    let result: Result<(), String> = (|| {
        // Wait for ready line on stdout (60s, mirrors START_TIMEOUT_MS).
        let (tx, rx) = std::sync::mpsc::channel::<String>();
        std::thread::spawn(move || {
            let mut reader = BufReader::new(stdout);
            let mut line = String::new();
            loop {
                line.clear();
                match reader.read_line(&mut line) {
                    Ok(0) | Err(_) => break,
                    Ok(_) => {
                        let _ = tx.send(line.clone());
                    }
                }
            }
        });
        let ready = rx.recv_timeout(Duration::from_secs(60)).map_err(|_| "MCP owner launcher did not report ready state within startup timeout".to_string())?;
        let ready_value: Value = serde_json::from_str(ready.trim()).map_err(|_| "MCP owner ready message invalid".to_string())?;
        if ready_value.get("type").and_then(|v| v.as_str()) != Some("mcp-tunnel-owner-ready") {
            return Err("MCP owner launcher exited before ready".to_string());
        }
        let spawned_pid = ready_value.get("pid").and_then(|v| v.as_i64()).unwrap_or(0) as u32;
        if spawned_pid == 0 {
            return Err("MCP owner ready PID invalid".to_string());
        }
        spawned_port = Some(profile.owner_port);

        dbg_step!("step: lease read");
        let owner = read_managed_lease(profile.owner_port)?
            .ok_or_else(|| "MCP_NAMED_OWNER_LEASE_MISSING_OR_MISMATCHED".to_string())?;
        if owner.pid != spawned_pid || owner.port != profile.owner_port {
            return Err("MCP_NAMED_OWNER_LEASE_MISSING_OR_MISMATCHED".to_string());
        }
        dbg_step!("step: identity verify");
        verify_managed_owner_identity(&owner)?;
        dbg_step!("step: attested probe");
        let attested = probe_owner_status(&owner)?;
        dbg_step!("attested: {}", attested.to_string().chars().take(600).collect::<String>());
        let attested_ok = attested.get("pid").and_then(|v| v.as_i64()) == Some(owner.pid as i64)
            && attested.get("publicUrl").and_then(|v| v.as_str()) == Some(profile_url.as_str())
            && attested.get("ingressMode").and_then(|v| v.as_str()) == Some("external-anchor")
            && attested.get("reloadable").and_then(|v| v.as_bool()) == Some(true)
            && attested.get("oauthEnabled").and_then(|v| v.as_bool()) == Some(true)
            && attested.get("oauthStatePersistent").and_then(|v| v.as_bool()) == Some(true)
            && attested.get("safeToolsOnly").and_then(|v| v.as_bool()) == Some(true)
            && attested.get("backendHealthy").and_then(|v| v.as_bool()) == Some(true)
            && attested.get("draining").and_then(|v| v.as_bool()) == Some(false)
            && attested.get("activeSessions").and_then(|v| v.as_i64()) == Some(0)
            && attested.get("inFlightRequests").and_then(|v| v.as_i64()) == Some(0);
        if !attested_ok {
            return Err("MCP_NAMED_OWNER_AUTH_OR_PERSISTENCE_NOT_VERIFIED".to_string());
        }
        dbg_step!("step: anchor re-probe");
        let latest = probe_anchor(&anchor)?;
        if geti(&latest, "pid") != geti(&before, "pid")
            || latest.get("publicUrl").and_then(|v| v.as_str()) != Some(profile_url.as_str())
            || !latest.get("currentOwnerPid").map(|v| v.is_null()).unwrap_or(false)
            || !latest.get("currentOwnerPort").map(|v| v.is_null()).unwrap_or(false)
            || geti(&latest, "inFlightRequests") != Some(0)
        {
            return Err("MCP_NAMED_OWNER_ANCHOR_CHANGED_DURING_START".to_string());
        }
        dbg_step!("step: anchor plan");
        let planned = authenticated_anchor(
            profile.anchor_port,
            &anchor.nonce,
            "plan",
            &json!({
                "target": { "port": owner.port, "pid": owner.pid, "nonce": owner.nonce, "startedAt": owner.created_at },
                "expectedAnchorPid": anchor.pid,
                "expectedPublicUrl": profile_url,
                "expectedPreviousPid": null,
            }),
        )?;
        let plan_id = planned.get("planId").and_then(|v| v.as_str()).unwrap_or("").to_string();
        let plan_ok = plan_id.len() == 32
            && plan_id.bytes().all(|b| b.is_ascii_hexdigit())
            && planned.get("expectedPreviousPid").map(|v| v.is_null()).unwrap_or(false)
            && planned.get("newOwnerPid").and_then(|v| v.as_i64()) == Some(owner.pid as i64)
            && planned.get("newOwnerPort").and_then(|v| v.as_i64()) == Some(owner.port as i64)
            && planned.get("requiresDrain").and_then(|v| v.as_bool()) == Some(false);
        if !plan_ok {
            return Err("MCP_NAMED_OWNER_UNSAFE_ANCHOR_PLAN".to_string());
        }
        dbg_step!("step: anchor activate");
        let activated = authenticated_anchor(
            profile.anchor_port,
            &anchor.nonce,
            "activate",
            &json!({
                "planId": plan_id,
                "reviewed": true,
                "expectedAnchorPid": anchor.pid,
                "expectedPublicUrl": profile_url,
                "expectedPreviousPid": null,
                "expectedNextOwnerPid": owner.pid,
                "expectedNextOwnerPort": owner.port,
            }),
        )?;
        let activated_ok = activated.get("success").and_then(|v| v.as_bool()) == Some(true)
            && activated.get("anchorPid").and_then(|v| v.as_i64()) == Some(anchor.pid as i64)
            && activated.get("ownerPid").and_then(|v| v.as_i64()) == Some(owner.pid as i64)
            && activated.get("publicUrl").and_then(|v| v.as_str()) == Some(profile_url.as_str())
            && activated.get("noTunnelRestart").and_then(|v| v.as_bool()) == Some(true)
            && activated.get("noImplicitReplay").and_then(|v| v.as_bool()) == Some(true);
        if !activated_ok {
            return Err("MCP_NAMED_OWNER_ANCHOR_ACTIVATION_UNVERIFIED".to_string());
        }
        dbg_step!("step: anchor attach probe");
        let attached = probe_anchor(&anchor)?;
        if geti(&attached, "pid") != Some(anchor.pid as i64)
            || attached.get("publicUrl").and_then(|v| v.as_str()) != Some(profile_url.as_str())
            || geti(&attached, "currentOwnerPid") != Some(owner.pid as i64)
            || geti(&attached, "currentOwnerPort") != Some(owner.port as i64)
            || attached.get("ready").and_then(|v| v.as_bool()) != Some(true)
        {
            return Err("MCP_NAMED_OWNER_ANCHOR_ATTACH_UNVERIFIED".to_string());
        }
        println!(
            "{}",
            json!({
                "status": "verified_named_owner_attached",
                "ownerPort": owner.port,
                "ownerPid": owner.pid,
                "anchorPort": profile.anchor_port,
                "publicUrl": profile_url,
                "oauthStatePersistent": true,
                "safeToolsOnly": true,
                "noQuickTunnelMutation": true,
                "clientCutoverApproved": false,
            })
        );
        spawned_port = None;
        Ok(())
    })();

    if let Err(e) = result {
        if spawned_port.is_some() {
            if let Ok(Some(lease)) = read_managed_lease(profile.owner_port) {
                stop_owner_best_effort(&lease);
            }
            let _ = child.kill();
        }
        return Err(e);
    }
    Ok(())
}

pub fn run_named_owner_cli(args: Vec<String>) -> i32 {
    if args.len() != 2 || args[0] != "start-profile" || args[1] != "--reviewed" {
        eprintln!("MCP_NAMED_OWNER_START_BLOCKED_CHECK_PRIVATE_READINESS");
        return 1;
    }
    match start() {
        Ok(()) => 0,
        Err(e) => {
            dbg_step!("start failed: {e}");
            blocked()
        }
    }
}
