//! `superagent-daemon`: native daemon job CLI (slice 149 tranche 1).
//!
//! Implements the job-management subcommands (status/top/list/add/
//! remove) over `daemon-jobs.json` in the config dir, mirroring
//! daemonCli.ts output. Scheduler execution subcommands
//! (start/stop/run/runs/inspect-run) remain with the TS runtime until
//! the native scheduler tranche lands; the TS CLI only delegates the
//! subcommands implemented here.

use sa_core::daemon_exec::{run_exec_subcommand, DaemonExecConfig};
use sa_core::daemon_jobs::run_daemon_cli;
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
    let mut db_path: Option<String> = None;
    let mut core_url: Option<String> = None;
    let mut core_token: Option<String> = None;
    let mut tick_ms: i64 = 30_000;
    let mut i = 0;
    while i < argv.len() {
        let arg = &argv[i];
        if arg == "--config-dir" {
            config_dir = argv.get(i + 1).cloned();
        } else if let Some(v) = arg.strip_prefix("--config-dir=") {
            config_dir = Some(v.to_string());
        } else if arg == "--db" {
            db_path = argv.get(i + 1).cloned();
        } else if let Some(v) = arg.strip_prefix("--db=") {
            db_path = Some(v.to_string());
        } else if arg == "--core-url" {
            core_url = argv.get(i + 1).cloned();
        } else if let Some(v) = arg.strip_prefix("--core-url=") {
            core_url = Some(v.to_string());
        } else if arg == "--core-token" {
            core_token = argv.get(i + 1).cloned();
        } else if let Some(v) = arg.strip_prefix("--core-token=") {
            core_token = Some(v.to_string());
        } else if arg == "--tick-ms" {
            tick_ms = argv.get(i + 1).and_then(|v| v.parse::<i64>().ok()).unwrap_or(tick_ms);
        } else if let Some(v) = arg.strip_prefix("--tick-ms=") {
            tick_ms = v.parse::<i64>().unwrap_or(tick_ms);
        } else if arg == "--version" || arg == "-V" {
            println!("superagent-daemon {}", env!("CARGO_PKG_VERSION"));
            std::process::exit(0);
        } else if arg == "--help" || arg == "-h" {
            println!("superagent-daemon (native daemon scheduler + job CLI)");
            println!("  subcommands: status | top | list | add | remove | start | stop | run | runs | inspect-run");
            println!("  --config-dir <p>  Config dir (default ~/.superagent-r or $SUPERAGENT_CONFIG_DIR)");
            println!("  --db <path>       history.db path override");
            println!("  --core-url <url>  Running Core base URL for execution (default: newest server-info)");
            println!("  --core-token <t>  Core auth token (default: $SUPERAGENT_CORE_TOKEN / server-info)");
            println!("  --tick-ms <n>     Scheduler tick interval for `start` (default 30000)");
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

    configure(
        CoreConfig {
            config_dir: config_dir.to_string_lossy().replace('\\', "/"),
            db_path: db_path.clone(),
            port: 0,
            version: env!("CARGO_PKG_VERSION").to_string(),
            default_client_mode: "tline".to_string(),
            supervised: false,
        },
        argv.clone(),
    );
    sa_core::orphan_watch::arm(&config_dir);

    // Strip bin-level flags so args[0] is the daemon subcommand.
    let mut cli_args: Vec<String> = Vec::new();
    let mut skip_next = false;
    for a in &argv {
        if skip_next {
            skip_next = false;
            continue;
        }
        if a == "--config-dir" || a == "--db" || a == "--core-url" || a == "--core-token" || a == "--tick-ms" {
            skip_next = true;
            continue;
        }
        if a.starts_with("--config-dir=")
            || a.starts_with("--db=")
            || a.starts_with("--core-url=")
            || a.starts_with("--core-token=")
            || a.starts_with("--tick-ms=")
        {
            continue;
        }
        cli_args.push(a.clone());
    }
    let sub = cli_args.first().map(|s| s.to_lowercase()).unwrap_or_default();
    let exec_subs = ["start", "stop", "run", "runs", "inspect-run", "skill-feedback", "skill-evaluate", "skill-compare", "skill-revise", "skill-candidates", "skill-promote", "skill-rollback", "skill-disable", "skill-retire", "skill-replay"];
    let code = if exec_subs.contains(&sub.as_str()) {
        let cfg = DaemonExecConfig {
            config_dir: config_dir.clone(),
            db_path,
            core_url,
            core_token,
            tick_ms,
        };
        run_exec_subcommand(&cli_args, &cfg)
    } else {
        run_daemon_cli(&cli_args, &config_dir)
    };
    sa_core::remember_tools::shutdown_remember_runtime();
    std::process::exit(code);
}
