//! Host natives exposed to the Rune attach script (`attach.rn`).
//!
//! The script owns all client logic; Rust provides only what Rune cannot do
//! itself: HTTP/SSE transport (via `client`), raw terminal mode, stdio, the
//! filesystem, the clock, and small string/JSON helpers. Host state lives in
//! one process-wide mutex because the attach client is single-terminal.

use crate::client::{url_encode_component, Client, ClientConfig, Subscription};
use crate::rawmode::RawModeGuard;
use rune::{Context, Module, Source, Sources, Vm};
use serde_json::Value;
use std::io::{self, IsTerminal, Read, Write};
use std::sync::{mpsc, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

struct HostState {
    args: Vec<String>,
    client: Option<Client>,
    key_rx: Option<mpsc::Receiver<Vec<u8>>>,
    sub: Option<Subscription>,
    raw: Option<RawModeGuard>,
    captured: String,
}

static STATE: OnceLock<Mutex<HostState>> = OnceLock::new();

fn state() -> &'static Mutex<HostState> {
    STATE.get_or_init(|| {
        Mutex::new(HostState {
            args: Vec::new(),
            client: None,
            key_rx: None,
            sub: None,
            raw: None,
            captured: String::new(),
        })
    })
}

#[cfg(test)]
pub fn take_captured() -> String {
    std::mem::take(&mut state().lock().unwrap().captured)
}

/// Restore the terminal if raw mode is still enabled (process exit path).
pub fn restore_raw() {
    let mut guard = state().lock().unwrap();
    drop(guard.raw.take());
}

fn home_dir() -> String {
    if let Ok(home) = std::env::var("HOME") {
        if !home.is_empty() {
            return home;
        }
    }
    if let Ok(profile) = std::env::var("USERPROFILE") {
        if !profile.is_empty() {
            return profile;
        }
    }
    String::new()
}

fn spawn_input_thread() {
    let (tx, rx) = mpsc::channel::<Vec<u8>>();
    std::thread::spawn(move || {
        let mut stdin = io::stdin().lock();
        let mut buf = [0u8; 8192];
        loop {
            match stdin.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    if tx.send(buf[..n].to_vec()).is_err() {
                        break;
                    }
                }
                Err(_) => break,
            }
        }
    });
    state().lock().unwrap().key_rx = Some(rx);
}

// ---------------------------------------------------------------------------
// Natives callable from Rune.
// ---------------------------------------------------------------------------

#[rune::function(keep)]
fn sa_print(text: &str) {
    let mut stdout = io::stdout().lock();
    let _ = stdout.write_all(text.as_bytes());
    let _ = stdout.flush();
    state().lock().unwrap().captured.push_str(text);
}

#[rune::function(keep)]
fn sa_eprint(text: &str) {
    let mut stderr = io::stderr().lock();
    let _ = stderr.write_all(text.as_bytes());
    let _ = stderr.flush();
}

#[rune::function(keep)]
fn sa_args() -> Vec<String> {
    state().lock().unwrap().args.clone()
}

#[rune::function(keep)]
fn sa_now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

#[rune::function(keep)]
fn sa_home_dir() -> String {
    home_dir()
}

#[rune::function(keep)]
fn sa_cwd() -> String {
    std::env::current_dir()
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_default()
}

#[rune::function(keep)]
fn sa_read_file(path: &str) -> String {
    std::fs::read_to_string(path).unwrap_or_default()
}

#[rune::function(keep)]
fn sa_is_tty() -> bool {
    io::stdin().is_terminal()
}

#[rune::function(keep)]
fn sa_set_raw(on: bool) {
    let mut guard = state().lock().unwrap();
    if on {
        if guard.raw.is_none() {
            guard.raw = Some(RawModeGuard::enable());
        }
        let needs_thread = guard.key_rx.is_none();
        drop(guard);
        if needs_thread {
            spawn_input_thread();
        }
    } else {
        drop(guard.raw.take());
    }
}

#[rune::function(keep)]
fn sa_configure(base_url: &str, port: i64, token: &str, cwd: &str) {
    let client = Client::new(
        ClientConfig {
            base_url: base_url.to_string(),
            port: if port > 0 { port as u32 } else { 7888 },
            token: token.to_string(),
        },
        cwd.to_string(),
    );
    state().lock().unwrap().client = Some(client);
}

#[rune::function(keep)]
fn sa_http_json(method: &str, path: &str, body: &str) -> String {
    let envelope = {
        let guard = state().lock().unwrap();
        match &guard.client {
            Some(client) => {
                let response = client.raw_request(method, path, if body.is_empty() { None } else { Some(body) });
                serde_json::json!({
                    "status": response.status,
                    "body": response.body_text,
                    "error": response.transport_error,
                })
            }
            None => serde_json::json!({
                "status": 0,
                "body": "",
                "error": "client not configured",
            }),
        }
    };
    envelope.to_string()
}

#[rune::function(keep)]
fn sa_subscribe(session_id: &str) {
    let mut guard = state().lock().unwrap();
    if let Some(old) = guard.sub.take() {
        old.close();
    }
    if let Some(client) = &guard.client {
        let sid = if session_id.is_empty() { None } else { Some(session_id) };
        guard.sub = Some(client.subscribe(sid));
    }
}

#[rune::function(keep)]
fn sa_unsubscribe() {
    let mut guard = state().lock().unwrap();
    if let Some(sub) = guard.sub.take() {
        sub.close();
    }
}

#[rune::function(keep)]
fn sa_next_input(timeout_ms: i64) -> String {
    let deadline = Instant::now() + Duration::from_millis(timeout_ms.max(0) as u64);
    let mut guard = state().lock().unwrap();
    loop {
        // Keys first: drain everything queued into one chunk, like a TTY read.
        let mut key_bytes: Vec<u8> = Vec::new();
        let mut key_eof = false;
        if let Some(rx) = &guard.key_rx {
            loop {
                match rx.try_recv() {
                    Ok(bytes) => key_bytes.extend_from_slice(&bytes),
                    Err(mpsc::TryRecvError::Empty) => break,
                    Err(mpsc::TryRecvError::Disconnected) => {
                        key_eof = true;
                        break;
                    }
                }
            }
        }
        if !key_bytes.is_empty() {
            let text = String::from_utf8_lossy(&key_bytes).into_owned();
            return serde_json::json!({"kind": "key", "data": text}).to_string();
        }
        if key_eof && guard.key_rx.is_some() {
            return serde_json::json!({"kind": "eof", "data": ""}).to_string();
        }
        if let Some(sub) = &guard.sub {
            match sub.rx.try_recv() {
                Ok(event) => {
                    return serde_json::json!({"kind": "event", "data": event.to_string()}).to_string();
                }
                Err(mpsc::TryRecvError::Disconnected) => {
                    // SSE stream ended; drop it so we do not spin on it. The
                    // TypeScript client likewise leaves reconnect to the caller.
                    guard.sub = None;
                }
                Err(mpsc::TryRecvError::Empty) => {}
            }
        }
        if Instant::now() >= deadline {
            return serde_json::json!({"kind": "timeout", "data": ""}).to_string();
        }
        drop(guard);
        std::thread::sleep(Duration::from_millis(5));
        guard = state().lock().unwrap();
    }
}

#[rune::function(keep)]
fn sa_url_encode(text: &str) -> String {
    url_encode_component(text)
}

#[rune::function(keep)]
fn sa_out_tty() -> bool {
    io::stdout().is_terminal()
}

#[cfg(windows)]
fn console_size() -> Option<(i64, i64)> {
    use std::ffi::c_void;
    #[repr(C)]
    struct Coord {
        x: i16,
        y: i16,
    }
    #[repr(C)]
    struct SmallRect {
        left: i16,
        top: i16,
        right: i16,
        bottom: i16,
    }
    #[repr(C)]
    struct ScreenBufferInfo {
        size: Coord,
        cursor_position: Coord,
        attributes: u16,
        window: SmallRect,
        maximum_window_size: Coord,
    }
    const STD_OUTPUT_HANDLE: u32 = (-11i32) as u32;
    extern "system" {
        fn GetStdHandle(handle: u32) -> *mut c_void;
        fn GetConsoleScreenBufferInfo(handle: *mut c_void, info: *mut ScreenBufferInfo) -> i32;
    }
    let handle = unsafe { GetStdHandle(STD_OUTPUT_HANDLE) };
    if handle.is_null() {
        return None;
    }
    let mut info = ScreenBufferInfo {
        size: Coord { x: 0, y: 0 },
        cursor_position: Coord { x: 0, y: 0 },
        attributes: 0,
        window: SmallRect { left: 0, top: 0, right: 0, bottom: 0 },
        maximum_window_size: Coord { x: 0, y: 0 },
    };
    if unsafe { GetConsoleScreenBufferInfo(handle, &mut info) } == 0 {
        return None;
    }
    let cols = (info.window.right - info.window.left + 1) as i64;
    let rows = (info.window.bottom - info.window.top + 1) as i64;
    if cols > 0 && rows > 0 {
        Some((cols, rows))
    } else {
        None
    }
}

#[cfg(unix)]
fn console_size() -> Option<(i64, i64)> {
    #[repr(C)]
    struct WinSize {
        row: u16,
        col: u16,
        xpixel: u16,
        ypixel: u16,
    }
    extern "C" {
        fn ioctl(fd: i32, request: u64, ...) -> i32;
    }
    #[cfg(target_os = "linux")]
    const TIOCGWINSZ: u64 = 0x5413;
    #[cfg(not(target_os = "linux"))]
    const TIOCGWINSZ: u64 = 0x4008_7468;
    let mut ws = WinSize { row: 0, col: 0, xpixel: 0, ypixel: 0 };
    let ok = unsafe { ioctl(1, TIOCGWINSZ, &mut ws) } == 0;
    if ok && ws.col > 0 && ws.row > 0 {
        Some((ws.col as i64, ws.row as i64))
    } else {
        None
    }
}

#[cfg(not(any(windows, unix)))]
fn console_size() -> Option<(i64, i64)> {
    None
}

fn env_dim(name: &str, fallback: i64) -> i64 {
    std::env::var(name)
        .ok()
        .and_then(|v| v.trim().parse::<i64>().ok())
        .filter(|n| *n > 0)
        .unwrap_or(fallback)
}

#[rune::function(keep)]
fn sa_term_width() -> i64 {
    match console_size() {
        Some((cols, _)) if cols > 0 => cols,
        _ => env_dim("COLUMNS", 100),
    }
}

#[rune::function(keep)]
fn sa_term_height() -> i64 {
    match console_size() {
        Some((_, rows)) if rows > 0 => rows,
        _ => env_dim("LINES", 30),
    }
}

fn read_git_dir(git_path: &std::path::Path) -> Option<std::path::PathBuf> {
    if git_path.is_dir() {
        return Some(git_path.to_path_buf());
    }
    let text = std::fs::read_to_string(git_path).ok()?;
    let rest = text.trim().strip_prefix("gitdir:")?.trim();
    let target = std::path::Path::new(rest);
    if target.is_absolute() {
        Some(target.to_path_buf())
    } else {
        git_path.parent().map(|p| p.join(target))
    }
}

/// Current branch name for `cwd` (works for worktrees via a `.git` file).
/// Returns an empty string when `cwd` is not inside a git repository.
#[rune::function(keep)]
fn sa_git_branch(cwd: &str) -> String {
    let start = if cwd.is_empty() {
        std::env::current_dir().unwrap_or_default()
    } else {
        std::path::PathBuf::from(cwd)
    };
    let mut dir: Option<&std::path::Path> = Some(start.as_path());
    let mut git_dir: Option<std::path::PathBuf> = None;
    while let Some(current) = dir {
        let candidate = current.join(".git");
        if candidate.exists() {
            git_dir = read_git_dir(&candidate);
            break;
        }
        dir = current.parent();
    }
    let Some(git_dir) = git_dir else {
        return String::new();
    };
    let Ok(head) = std::fs::read_to_string(git_dir.join("HEAD")) else {
        return String::new();
    };
    let head = head.trim();
    if let Some(reference) = head.strip_prefix("ref:") {
        let reference = reference.trim();
        reference
            .strip_prefix("refs/heads/")
            .unwrap_or(reference)
            .to_string()
    } else {
        head.chars().take(7).collect()
    }
}

// --- JSON helpers (operate on JSON text) ------------------------------------

fn parse_json(text: &str) -> Value {
    serde_json::from_str(text).unwrap_or(Value::Null)
}

#[rune::function(keep)]
fn jget(json: &str, key: &str) -> String {
    let value = parse_json(json);
    match value.get(key) {
        Some(v) => v.to_string(),
        None => "null".to_string(),
    }
}

#[rune::function(keep)]
fn js(json: &str) -> String {
    match parse_json(json) {
        Value::String(s) => s,
        Value::Number(n) => n.to_string(),
        Value::Bool(b) => b.to_string(),
        _ => String::new(),
    }
}

#[rune::function(keep)]
fn ji(json: &str) -> i64 {
    match parse_json(json) {
        Value::Number(n) => n.as_f64().map(|f| f as i64).unwrap_or(0),
        Value::String(s) => s.parse::<i64>().unwrap_or(0),
        _ => 0,
    }
}

#[rune::function(keep)]
fn jlen(json: &str) -> i64 {
    match parse_json(json) {
        Value::Array(rows) => rows.len() as i64,
        _ => 0,
    }
}

#[rune::function(keep)]
fn jat(json: &str, index: i64) -> String {
    let value = parse_json(json);
    if index < 0 {
        return "null".to_string();
    }
    match value.get(index as usize) {
        Some(v) => v.to_string(),
        None => "null".to_string(),
    }
}

#[rune::function(keep)]
fn jtype(json: &str) -> String {
    match parse_json(json) {
        Value::Object(_) => "object",
        Value::Array(_) => "array",
        Value::String(_) => "string",
        Value::Number(_) => "number",
        Value::Bool(_) => "bool",
        Value::Null => "null",
    }
        .to_string()
}

#[rune::function(keep)]
fn jkeys(json: &str) -> Vec<String> {
    match parse_json(json) {
        Value::Object(map) => map.keys().cloned().collect(),
        _ => Vec::new(),
    }
}

/// JSON-quoted string literal for building request bodies safely.
#[rune::function(keep)]
fn jstr(text: &str) -> String {
    serde_json::to_string(text).unwrap_or_else(|_| "\"\"".to_string())
}

// --- String helpers ----------------------------------------------------------

#[rune::function(keep)]
fn s_len(text: &str) -> i64 {
    text.chars().count() as i64
}

#[rune::function(keep)]
fn s_slice(text: &str, start: i64, len: i64) -> String {
    if start < 0 || len <= 0 {
        return String::new();
    }
    text.chars()
        .skip(start as usize)
        .take(len as usize)
        .collect()
}

#[rune::function(keep)]
fn s_byte(text: &str, index: i64) -> i64 {
    if index < 0 {
        return -1;
    }
    text.as_bytes().get(index as usize).copied().map(|b| b as i64).unwrap_or(-1)
}

#[rune::function(keep)]
fn s_push(text: &str, ch: &str) -> String {
    format!("{text}{ch}")
}

#[rune::function(keep)]
fn s_pop(text: &str) -> String {
    let mut chars = text.chars();
    chars.next_back();
    chars.collect()
}

#[rune::function(keep)]
fn s_contains(text: &str, needle: &str) -> bool {
    text.contains(needle)
}

#[rune::function(keep)]
fn s_starts_with(text: &str, prefix: &str) -> bool {
    text.starts_with(prefix)
}

#[rune::function(keep)]
fn s_ends_with(text: &str, suffix: &str) -> bool {
    text.ends_with(suffix)
}

#[rune::function(keep)]
fn s_replace_all(text: &str, from: &str, to: &str) -> String {
    if from.is_empty() {
        return text.to_string();
    }
    text.replace(from, to)
}

#[rune::function(keep)]
fn s_trim(text: &str) -> String {
    text.trim().to_string()
}

#[rune::function(keep)]
fn s_lower(text: &str) -> String {
    text.to_lowercase()
}

#[rune::function(keep)]
fn s_split(text: &str, sep: &str) -> Vec<String> {
    if sep.is_empty() {
        return vec![text.to_string()];
    }
    text.split(sep).map(|s| s.to_string()).collect()
}

#[rune::function(keep)]
fn s_join(parts: Vec<String>, sep: &str) -> String {
    parts.join(sep)
}

#[rune::function(keep)]
fn s_parse_i64(text: &str) -> i64 {
    text.trim().parse::<i64>().unwrap_or(0)
}

#[rune::function(keep)]
fn s_is_digits(text: &str) -> bool {
    !text.is_empty() && text.chars().all(|c| c.is_ascii_digit())
}

#[rune::function(keep)]
fn s_words(text: &str) -> Vec<String> {
    text.split_whitespace().map(|s| s.to_string()).collect()
}

#[rune::function(keep)]
fn s_find(text: &str, needle: &str) -> i64 {
    // Byte index of the first match (callers only search ASCII prefixes), -1 if absent.
    text.find(needle).map(|i| i as i64).unwrap_or(-1)
}

/// Character index of `needle` in `text` at or after char `start`, -1 if absent.
#[rune::function(keep)]
fn s_index_of(text: &str, needle: &str, start: i64) -> i64 {
    if needle.is_empty() {
        return if start >= 0 { start } else { 0 };
    }
    let mut char_idx = 0i64;
    for (byte_idx, _) in text.char_indices() {
        if char_idx >= start.max(0) && text[byte_idx..].starts_with(needle) {
            return char_idx;
        }
        char_idx += 1;
    }
    -1
}

/// Build the Rune `Module` holding every host native.
pub fn module() -> Result<Module, rune::ContextError> {
    let mut m = Module::new();
    m.function_meta(sa_print__meta)?;
    m.function_meta(sa_eprint__meta)?;
    m.function_meta(sa_args__meta)?;
    m.function_meta(sa_now_ms__meta)?;
    m.function_meta(sa_home_dir__meta)?;
    m.function_meta(sa_cwd__meta)?;
    m.function_meta(sa_read_file__meta)?;
    m.function_meta(sa_is_tty__meta)?;
    m.function_meta(sa_set_raw__meta)?;
    m.function_meta(sa_configure__meta)?;
    m.function_meta(sa_http_json__meta)?;
    m.function_meta(sa_subscribe__meta)?;
    m.function_meta(sa_unsubscribe__meta)?;
    m.function_meta(sa_next_input__meta)?;
    m.function_meta(sa_url_encode__meta)?;
    m.function_meta(sa_out_tty__meta)?;
    m.function_meta(sa_term_width__meta)?;
    m.function_meta(sa_term_height__meta)?;
    m.function_meta(sa_git_branch__meta)?;
    m.function_meta(jget__meta)?;
    m.function_meta(js__meta)?;
    m.function_meta(ji__meta)?;
    m.function_meta(jlen__meta)?;
    m.function_meta(jat__meta)?;
    m.function_meta(jtype__meta)?;
    m.function_meta(jkeys__meta)?;
    m.function_meta(jstr__meta)?;
    m.function_meta(s_len__meta)?;
    m.function_meta(s_slice__meta)?;
    m.function_meta(s_byte__meta)?;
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
    m.function_meta(s_find__meta)?;
    m.function_meta(s_index_of__meta)?;
    Ok(m)
}

/// Combined Rune source (kept in <1000-line fragments, concatenated at compile time).
pub const SCRIPT: &str = concat!(
    include_str!("attach.rn"),
    "\n",
    include_str!("attach_input.rn"),
    "\n",
    include_str!("attach_core.rn"),
    "\n",
    include_str!("attach_ui.rn"),
    "\n",
    include_str!("attach_chrome.rn"),
);

/// Compile and run a Rune script whose `main()` returns the exit code.
pub fn run_script(source_text: &str, argv: Vec<String>) -> Result<i64, String> {
    state().lock().unwrap().args = argv;

    let mut context = Context::with_default_modules().map_err(|e| e.to_string())?;
    context
        .install(module().map_err(|e| e.to_string())?)
        .map_err(|e| e.to_string())?;
    let runtime = std::sync::Arc::new(context.runtime().map_err(|e| e.to_string())?);

    let mut sources = Sources::new();
    sources
        .insert(Source::memory(source_text).map_err(|e| e.to_string())?)
        .map_err(|e| e.to_string())?;

    let mut diagnostics = rune::Diagnostics::new();
    let result = rune::prepare(&mut sources)
        .with_context(&context)
        .with_diagnostics(&mut diagnostics)
        .build();
    let unit = match result {
        Ok(unit) => unit,
        Err(error) => {
            if !diagnostics.is_empty() {
                use rune::termcolor::{ColorChoice, StandardStream};
                let mut writer = StandardStream::stderr(ColorChoice::Never);
                let _ = diagnostics.emit(&mut writer, &sources);
            }
            return Err(error.to_string());
        }
    };

    let mut vm = Vm::new(runtime, std::sync::Arc::new(unit));
    let output = vm.call(["main"], ()).map_err(|e| e.to_string())?;
    rune::from_value::<i64>(output).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    // The Rune host state (argv, captured output) is process-global, so the
    // script-running tests must not overlap.
    static RUN_LOCK: Mutex<()> = Mutex::new(());

    #[test]
    fn rune_spike_state_patterns() {
        let _guard = RUN_LOCK.lock().unwrap();
        let source = r#"
fn push_it(v, x) {
    v.push(x);
}
pub fn main() {
    let v = [1];
    push_it(v, 2);
    sa_print(format!("vec={}", v.len()));
    let n = 10;
    let bump = || {
        n = n + 5;
    };
    bump();
    sa_print(format!(" closure={}", n));
    let o = #{count: 1, name: "x"};
    o.count = 41;
    sa_print(format!(" obj={}", o.count));
    0
}
"#;
        let code = run_script(source, vec![]).expect("state spike");
        assert_eq!(code, 0);
        let captured = take_captured();
        sa_eprint(&format!("\nSPIKE2 captured: {captured}\n"));
        assert!(captured.contains("vec=2"), "captured: {captured}");
    }

    #[test]
    fn rune_spike_idioms() {
        let _guard = RUN_LOCK.lock().unwrap();
        let source = r#"
pub fn main() {
    let s = "ab";
    s = s + "cd";
    sa_print(format!("{}-{}!", s, 42));
    let v = s_split("a,b,c", ",");
    let out = "";
    for x in v {
        out = out + x;
    }
    sa_print(out);
    let i = 0;
    while i < 3 {
        i += 1;
    }
    sa_print(format!("i={}", i));
    jget("{\"a\":{\"b\":7}}", "a");
    sa_print(js(jget("{\"a\":\"hi\"}", "a")));
    0
}
"#;
        let code = run_script(source, vec![]).expect("spike script");
        assert_eq!(code, 0);
        let captured = take_captured();
        assert!(captured.contains("abcd-42!"), "captured: {captured}");
        assert!(captured.contains("abc"), "captured: {captured}");
        assert!(captured.contains("i=3"), "captured: {captured}");
        assert!(captured.contains("hi"), "captured: {captured}");
    }

    #[test]
    fn attach_script_compiles_and_prints_usage() {
        let _guard = RUN_LOCK.lock().unwrap();
        let script = SCRIPT;
        let code = run_script(script, vec!["--help".to_string()]).expect("attach script");
        assert_eq!(code, 0);
        let captured = take_captured();
        assert!(captured.contains("superagent-attach"), "captured: {captured}");
        assert!(captured.contains("--list-sessions"), "captured: {captured}");
    }
}
