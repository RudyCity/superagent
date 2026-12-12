//! `superagent-attach`: thin attach terminal for a running SuperAgent Core.
//!
//! All client logic lives in the Rune script `attach.rn` (embedded into this
//! binary); the Rust side is only the host: HTTP/SSE transport, raw terminal
//! mode, and the natives the script calls (`host.rs`).

mod client;
mod host;
mod rawmode;

const SCRIPT: &str = include_str!("attach.rn");

fn main() {
    let argv: Vec<String> = std::env::args().skip(1).collect();
    let code = match host::run_script(SCRIPT, argv) {
        Ok(code) => code,
        Err(error) => {
            eprintln!("superagent-attach: {error}");
            1
        }
    };
    host::restore_raw();
    std::process::exit(code as i32);
}
