//! `superagent-wizard`: native first-run setup wizard (slice 171).
//!
//! Rune script owns the flow; the sa-core wizard host owns TTY input
//! and config writes restricted to model-config.json (atomic, .bak).

use sa_core::host::{configure, CoreConfig};
use std::path::PathBuf;

const SCRIPT: &str = include_str!("../../../../../superagent-wizard/src/wizard.rn");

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
    if argv.iter().any(|a| a == "--version" || a == "-V") {
        println!("superagent-wizard {}", env!("CARGO_PKG_VERSION"));
        std::process::exit(0);
    }
    let config_dir = default_config_dir();
    configure(
        CoreConfig {
            config_dir: config_dir.to_string_lossy().replace('\\', "/"),
            db_path: config_dir.join("history.db").to_string_lossy().replace('\\', "/"),
            port: 0,
            version: env!("CARGO_PKG_VERSION").to_string(),
            default_client_mode: "tline".to_string(),
            supervised: false,
        },
        argv,
    );
    std::process::exit(sa_core::wizard::run_wizard(SCRIPT));
}
