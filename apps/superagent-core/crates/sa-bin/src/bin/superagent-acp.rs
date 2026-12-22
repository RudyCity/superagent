//! `superagent-acp`: native ACP (Agent Client Protocol) server.
//!
//! Stdio JSON-RPC transport by default (stdout is protocol-only);
//! `--http <port>` serves POST /api/acp + GET /api/acp/stream instead.
//! Turns run against a live native Core resolved from --core-url /
//! $SUPERAGENT_CORE_TOKEN / the newest server-info file in the config
//! dir. Config resolution mirrors superagent-core (--config-dir /
//! $SUPERAGENT_CONFIG_DIR).

use sa_core::acp_server::{run_acp_http, run_acp_stdio, AcpConfig};
use sa_core::host::{configure, CoreConfig};
use std::path::PathBuf;

const SCRIPT: &str = include_str!("../../../../../superagent-acp/src/acp.rn");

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
    let mut core_url: Option<String> = None;
    let mut core_token: Option<String> = None;
    let mut http_port: Option<u16> = None;
    let mut http_host = "127.0.0.1".to_string();
    let mut i = 0;
    while i < argv.len() {
        let arg = &argv[i];
        let take = |i: usize, inline: Option<&str>| -> Option<String> {
            match inline {
                Some(v) => Some(v.to_string()),
                None => argv.get(i + 1).cloned(),
            }
        };
        if arg == "--config-dir" || arg.starts_with("--config-dir=") {
            config_dir = take(i, arg.strip_prefix("--config-dir="));
        } else if arg == "--db" || arg.starts_with("--db=") {
            db_path = take(i, arg.strip_prefix("--db="));
        } else if arg == "--workspace" || arg == "-w" || arg.starts_with("--workspace=") {
            workspace = take(i, arg.strip_prefix("--workspace="));
        } else if arg == "--core-url" || arg.starts_with("--core-url=") {
            core_url = take(i, arg.strip_prefix("--core-url="));
        } else if arg == "--core-token" || arg.starts_with("--core-token=") {
            core_token = take(i, arg.strip_prefix("--core-token="));
        } else if arg == "--http" || arg.starts_with("--http=") {
            let v = take(i, arg.strip_prefix("--http=")).unwrap_or_default();
            http_port = v.parse::<u16>().ok();
        } else if arg == "--http-host" || arg.starts_with("--http-host=") {
            if let Some(v) = take(i, arg.strip_prefix("--http-host=")) {
                http_host = v;
            }
        } else if arg == "--version" || arg == "-V" {
            println!("superagent-acp {}", env!("CARGO_PKG_VERSION"));
            std::process::exit(0);
        } else if arg == "--help" || arg == "-h" {
            println!("superagent-acp (native ACP server)");
            println!("  --config-dir <p>   Config dir (default ~/.superagent-r or $SUPERAGENT_CONFIG_DIR)");
            println!("  --db <path>        history.db path override");
            println!("  --workspace <p>    Default workspace (default cwd)");
            println!("  --core-url <url>   Running Core base URL (default: newest server-info)");
            println!("  --core-token <t>   Core auth token (default: $SUPERAGENT_CORE_TOKEN / server-info)");
            println!("  --http <port>      Serve POST /api/acp + GET /api/acp/stream instead of stdio");
            println!("  --http-host <h>    HTTP bind host (default 127.0.0.1)");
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
        .or_else(|| std::env::var("SUPERAGENT_ACP_WORKSPACE").ok().filter(|s| !s.is_empty()))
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

    let config = AcpConfig {
        workspace,
        agent_name: "superagent-acp-core".to_string(),
        // TS parity: AcpRuntime constructs AcpServer with `version: options?.version || "1.14.107"`.
        agent_version: "1.14.107".to_string(),
        core_url,
        core_token,
        http_port,
        http_host: http_host.clone(),
    };
    let code = match http_port {
        Some(port) => run_acp_http(SCRIPT, config, port, http_host),
        None => run_acp_stdio(SCRIPT, config),
    };
    sa_core::remember_tools::shutdown_remember_runtime();
    std::process::exit(code);
}
