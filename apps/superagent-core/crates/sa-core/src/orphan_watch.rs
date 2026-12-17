//! Dependent-owner exit when the Core that serves this profile is gone.
//!
//! MCP, ACP and daemon owners are independent processes by design, so a Core
//! restart must never stop them. A Core that stays absent is different: the
//! owner can no longer do useful work, and a lingering process keeps ports,
//! leases and tool access alive for a runtime that no longer exists.
//!
//! The watch therefore arms only when this profile already registered a Core,
//! waits through a grace window (a restart is shorter than that), and then
//! exits the owner gracefully. It never signals another process, never adopts a
//! listener and never runs when `SUPERAGENT_ORPHAN_EXIT=0`.

use std::net::{SocketAddr, TcpStream};
use std::path::Path;
use std::time::{Duration, Instant};

pub const DEFAULT_PORT: u16 = 7888;
pub const DEFAULT_GRACE_SECONDS: u64 = 120;
const POLL: Duration = Duration::from_secs(5);
const PROBE_TIMEOUT: Duration = Duration::from_millis(400);

/// True once the owner has watched an absent Core for the whole grace window.
pub(crate) fn orphan_expired(elapsed: Duration, grace: Duration) -> bool {
    elapsed >= grace
}

fn env_disabled() -> bool {
    matches!(
        std::env::var("SUPERAGENT_ORPHAN_EXIT").ok().as_deref().map(str::trim),
        Some("0") | Some("false")
    )
}

fn grace_from_env() -> Duration {
    std::env::var("SUPERAGENT_ORPHAN_EXIT_GRACE_SECONDS")
        .ok()
        .and_then(|value| value.trim().parse::<u64>().ok())
        .map_or(Duration::from_secs(DEFAULT_GRACE_SECONDS), Duration::from_secs)
}

fn registered_port(dir: &Path) -> Option<u16> {
    if let Ok(value) = std::env::var("SUPERAGENT_CORE_PORT") {
        if let Ok(port) = value.trim().parse::<u16>() {
            if port != 0 {
                return Some(port);
            }
        }
    }
    let read_port = |name: &str| -> Option<u16> {
        let text = std::fs::read_to_string(dir.join(name)).ok()?;
        let value: serde_json::Value = serde_json::from_str(&text).ok()?;
        value.get("port").and_then(serde_json::Value::as_u64)?.try_into().ok()
    };
    if dir.join("server-info-7888.json").is_file() {
        return Some(DEFAULT_PORT);
    }
    if let Some(port) = read_port("server-info.json") {
        return Some(port);
    }
    let entries = std::fs::read_dir(dir).ok()?;
    for entry in entries.flatten().take(64) {
        let name = entry.file_name().to_string_lossy().to_string();
        if let Some(port) = name
            .strip_prefix("server-info-")
            .and_then(|rest| rest.strip_suffix(".json"))
            .and_then(|value| value.parse::<u16>().ok())
        {
            return Some(port);
        }
    }
    None
}

fn core_answers(port: u16) -> bool {
    let address = SocketAddr::from(([127, 0, 0, 1], port));
    TcpStream::connect_timeout(&address, PROBE_TIMEOUT).is_ok()
}

/// Arm the watch for this config profile. No-op when disabled, unregistered,
/// or already running inside a Core worker.
pub fn arm(config_dir: &Path) {
    if env_disabled() || std::env::var("SUPERAGENT_CORE_WORKER").as_deref() == Ok("1") {
        return;
    }
    let Some(port) = registered_port(config_dir) else {
        return;
    };
    let grace = grace_from_env();
    std::thread::Builder::new()
        .name("core-orphan-watch".to_string())
        .spawn(move || {
            let started = Instant::now();
            let mut last_alive = started;
            loop {
                std::thread::sleep(POLL);
                if core_answers(port) {
                    last_alive = Instant::now();
                    continue;
                }
                let elapsed = last_alive.elapsed();
                if orphan_expired(elapsed, grace) {
                    eprintln!(
                        "[orphan-watch] Core on port {} has been absent for {}s; exiting this owner without touching other processes.",
                        port,
                        started.elapsed().as_secs()
                    );
                    std::process::exit(0);
                }
            }
        })
        .ok();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn expires_only_after_the_whole_grace_window() {
        let grace = Duration::from_secs(120);
        assert!(!orphan_expired(Duration::from_secs(0), grace));
        assert!(!orphan_expired(Duration::from_secs(119), grace));
        assert!(orphan_expired(Duration::from_secs(120), grace));
        assert!(orphan_expired(Duration::from_secs(900), grace));
        assert!(orphan_expired(Duration::ZERO, Duration::ZERO));
    }

    #[test]
    fn unregistered_profile_never_arms() {
        let dir = std::env::temp_dir().join(format!(
            "sa-orphan-empty-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|value| value.as_nanos())
                .unwrap_or(0)
        ));
        std::fs::create_dir_all(&dir).expect("temp dir");
        let previous = std::env::var("SUPERAGENT_CORE_PORT").ok();
        std::env::remove_var("SUPERAGENT_CORE_PORT");
        assert_eq!(registered_port(&dir), None);
        if let Some(value) = previous {
            std::env::set_var("SUPERAGENT_CORE_PORT", value);
        }
        let _ = std::fs::remove_dir_all(dir);
    }
}
