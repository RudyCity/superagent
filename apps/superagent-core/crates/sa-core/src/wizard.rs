//! Native setup wizard host (slice 171): boots the Rune script and
//! delegates the whole first-run flow to it (`handle_line`).

use rune::{Context, Source, Sources, Vm};
use std::sync::Arc;

pub fn run_wizard(script: &str) -> i32 {
    let mut context = match Context::with_default_modules() {
        Ok(c) => c,
        Err(e) => {
            eprintln!("superagent-wizard: context error: {e}");
            return 1;
        }
    };
    let natives = match crate::rune_natives::module() {
        Ok(n) => n,
        Err(e) => {
            eprintln!("superagent-wizard: natives error: {e}");
            return 1;
        }
    };
    if let Err(e) = context.install(natives) {
        eprintln!("superagent-wizard: install error: {e}");
        return 1;
    }
    let runtime = match context.runtime() {
        Ok(r) => r,
        Err(e) => {
            eprintln!("superagent-wizard: runtime error: {e}");
            return 1;
        }
    };
    let mut sources = Sources::new();
    let source = match Source::memory(script) {
        Ok(s) => s,
        Err(e) => {
            eprintln!("superagent-wizard: source error: {e}");
            return 1;
        }
    };
    if let Err(e) = sources.insert(source) {
        eprintln!("superagent-wizard: source error: {e}");
        return 1;
    }
    let mut diagnostics = rune::Diagnostics::new();
    let prepared = rune::prepare(&mut sources)
        .with_context(&context)
        .with_diagnostics(&mut diagnostics)
        .build();
    let unit = match prepared {
        Ok(u) => u,
        Err(error) => {
            if !diagnostics.is_empty() {
                use rune::termcolor::{ColorChoice, StandardStream};
                let mut writer = StandardStream::stderr(ColorChoice::Never);
                let _ = diagnostics.emit(&mut writer, &sources);
            }
            eprintln!("superagent-wizard: script error: {error}");
            return 1;
        }
    };
    let mut vm = Vm::new(Arc::new(runtime), Arc::new(unit));
    let output = vm.call(["handle_line"], (r#"{"wizard_action":"run"}"#.to_string(),));
    let result: String = match output {
        Ok(o) => match rune::from_value(o) {
            Ok(s) => s,
            Err(e) => {
                eprintln!("superagent-wizard: result decode error: {e}");
                return 1;
            }
        },
        Err(e) => {
            eprintln!("superagent-wizard: run failed: {e}");
            return 1;
        }
    };
    if result.contains("\"status\":\"error\"") {
        return 1;
    }
    0
}
