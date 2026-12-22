//! `superagent-mcp`: stdio MCP server for the Rune MCP script.
//!
//! Speaks MCP JSON-RPC over stdin/stdout (stdout is protocol-only).
//! Workspace defaults to the process cwd; override with --workspace
//! or SUPERAGENT_MCP_WORKSPACE. Config/db resolution mirrors
//! superagent-core (--config-dir / $SUPERAGENT_CONFIG_DIR).

use sa_core::host::{configure, CoreConfig};
use std::path::PathBuf;

const SCRIPT: &str = include_str!("../../../../../superagent-mcp/src/mcp.rn");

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
    let mut db_path: Option<String> = None;
    let mut workspace: Option<String> = None;
    let mut i = 0;
    while i < argv.len() {
        let arg = &argv[i];
        let next = argv.get(i + 1);
        if arg == "--config-dir" {
            config_dir = next.cloned();
        } else if let Some(v) = arg.strip_prefix("--config-dir=") {
            config_dir = Some(v.to_string());
        } else if arg == "--db" {
            db_path = next.cloned();
        } else if let Some(v) = arg.strip_prefix("--db=") {
            db_path = Some(v.to_string());
        } else if arg == "--workspace" {
            workspace = next.cloned();
        } else if let Some(v) = arg.strip_prefix("--workspace=") {
            workspace = Some(v.to_string());
        } else if arg == "--version" || arg == "-V" {
            println!("superagent-mcp {}", env!("CARGO_PKG_VERSION"));
            std::process::exit(0);
        } else if arg == "--help" || arg == "-h" {
            println!("superagent-mcp (native MCP stdio server)");
            println!("  --config-dir <p>  Config dir (default ~/.superagent-r or $SUPERAGENT_CONFIG_DIR)");
            println!("  --db <path>       history.db path override");
            println!("  --workspace <p>   Initial workspace (default cwd or $SUPERAGENT_MCP_WORKSPACE)");
            std::process::exit(0);
        }
        i += 1;
    }

    let config_dir = config_dir
        .as_ref()
        .map(PathBuf::from)
        .unwrap_or_else(default_config_dir);
    let db_path = db_path
        .unwrap_or_else(|| config_dir.join("history.db").to_string_lossy().replace('\\', "/"));
    let workspace = workspace
        .or_else(|| std::env::var("SUPERAGENT_MCP_WORKSPACE").ok().filter(|s| !s.is_empty()))
        .unwrap_or_else(|| {
            std::env::current_dir()
                .map(|p| p.to_string_lossy().replace('\\', "/"))
                .unwrap_or_default()
        });

    configure(
        CoreConfig {
            config_dir: config_dir.to_string_lossy().replace('\\', "/"),
            db_path,
            port: 0,
            version: env!("CARGO_PKG_VERSION").to_string(),
            default_client_mode: "tline".to_string(),
            supervised: false,
        },
        argv,
    );
    sa_core::orphan_watch::arm(&config_dir);

    let code = sa_core::mcp_server::run_stdio_server(SCRIPT, workspace);
    sa_core::remember_tools::shutdown_remember_runtime();
    std::process::exit(code);
}
