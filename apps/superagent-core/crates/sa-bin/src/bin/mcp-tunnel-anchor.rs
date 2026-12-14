//! `mcp-tunnel-anchor`: standalone MCP tunnel anchor process.
//!
//! Commands mirror scripts/mcp-tunnel-anchor.ts:
//!   start PORT | start-named PORT SPEC_JSON --reviewed |
//!   start-profile PORT --reviewed | status PORT |
//!   plan PORT OWNER_PORT | activate PORT OWNER_PORT PLAN_ID PREV --reviewed

use sa_core::host::{configure, CoreConfig};
use std::path::PathBuf;

fn default_config_dir() -> PathBuf {
    if let Ok(dir) = std::env::var("SUPERAGENT_CONFIG_DIR") {
        if !dir.is_empty() {
            return PathBuf::from(dir);
        }
    }
    sa_core::host::home_dir().join(".superagent-r")
}

fn main() {
    let argv: Vec<String> = std::env::args().skip(1).collect();
    let mut config_dir: Option<String> = None;
    let filtered: Vec<String> = argv
        .iter()
        .filter(|a| {
            if a.starts_with("--config-dir") {
                if *a == "--config-dir" {
                    return false;
                }
                return !a.starts_with("--config-dir=");
            }
            true
        })
        .cloned()
        .collect();
    let mut i = 0;
    while i < argv.len() {
        let arg = &argv[i];
        if arg == "--config-dir" {
            config_dir = argv.get(i + 1).cloned();
            i += 1;
        } else if let Some(v) = arg.strip_prefix("--config-dir=") {
            config_dir = Some(v.to_string());
        }
        i += 1;
    }
    let config_dir = config_dir
        .as_ref()
        .map(PathBuf::from)
        .unwrap_or_else(default_config_dir);
    let db_path = config_dir
        .join("history.db")
        .to_string_lossy()
        .replace('\\', "/");
    configure(
        CoreConfig {
            config_dir: config_dir.to_string_lossy().replace('\\', "/"),
            db_path,
            port: 0,
            version: env!("CARGO_PKG_VERSION").to_string(),
            default_client_mode: "tline".to_string(),
            supervised: false,
        },
        argv.clone(),
    );
    std::process::exit(sa_core::mcp_anchor::run_anchor_cli(filtered));
}
