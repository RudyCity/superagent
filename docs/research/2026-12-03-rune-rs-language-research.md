# Rune (rune-rs) — embeddable scripting language for Rust: research note

- **Date:** 2026-12-03
- **Subject:** [Rune](https://rune-rs.github.io/) / [`rune-rs/rune`](https://github.com/rune-rs/rune) —
  the Rust-embedded dynamic scripting language (not the Claude Code plugin of the same name; see
  [2026-12-03-rune-plugin-claude-code-research.md](2026-12-03-rune-plugin-claude-code-research.md)).
- **Version examined:** `rune 0.14.2` (published 2026-05-22 on crates.io) for API/book facts, plus the
  **nightly Windows binary `git-5843462`** (2026-12-01) for hands-on smoke tests.
- **Method:** static reading of [the book](https://rune-rs.github.io/book/), [docs.rs/rune 0.14.2](https://docs.rs/rune/latest/rune/),
  the repository README and release notes, plus a verified run of the official nightly binary on this
  Windows machine (see §6). No Rust build was performed.

## TL;DR

Rune is a credible, well-engineered "Rust without types" for embedding in Rust applications: Rust-like syntax,
a fast-to-compile bytecode VM, reference-counted values, first-class async/`select`, generators, hot reloading,
and clean host interop via `Module` + `#[rune::function]`. It is still **pre-1.0** (0.14.2), single-maintainer,
and — critically for any untrusted-script use case — **the public `Vm` API has no instruction budget, timeout,
or memory quota** (confirmed by hand: a `loop {}` script was still running after 3 s and had to be killed). It
fits *trusted, user-authored extension scripts*; it does not fit *model-generated or otherwise untrusted code*
without process-level isolation. On the smoke test, cold start was ~40–65 ms and naive `fib(30)` was ~2.7×
slower than CPython 3.14 and ~8× slower than Node 24.

## 1. What it is

| Fact | Value |
|---|---|
| Crate | `rune` 0.14.2, MIT OR Apache-2.0 |
| Author | John-John Tedro (`udoprog`) |
| First release | 2018 (crate created 2018-07-12); 47 versions |
| Downloads | ~197.6k total, ~30.5k in the last 90 days (crates.io) |
| MSRV | Rust 1.88, edition 2021 |
| Size | ~2.77 MB crate, ~83k lines of Rust |
| Runtime | stack/slot-based bytecode VM ("Runestick" historically; slot-based rewrite in 0.14.0) |
| Platforms | Linux/macOS/Windows binaries in nightly releases (CLI + language server) |

Positioning, from the book's foreword: Rune started because embedding a Rust compiler was infeasible for a
Twitch-bot plugin system, and Rhai — while an inspiration — made different design trade-offs. The stated goals
were: performance comparable to Lua/Python (eventually LuaJIT via Cranelift), fast compilation, "Rust without
types", excellent async support with native `select`, Rhai-level Rust integration, C bindings, and a
minimalistic **single-threaded** stack-based runtime.

## 2. Architecture

```
source (.rn)
  → compiler (parse → AST → item tree → bytecode)
  → Unit            (compiled instructions + debug info; Send + Sync)
  → RuntimeContext  (installed modules/functions; Send + Sync, shareable via Arc)
  → Vm              (stack, call frames, globals; NOT Send/Sync)
  → call / execute / send_execute → Value
```

Key architectural facts, each with practical consequence:

- **`Unit` and `RuntimeContext` are shareable; `Vm` is not.** Compiling a `Unit` + building a
  `RuntimeContext` is expensive; constructing a `Vm` is "a cheap constant-time operation". Threads share
  `Arc<Unit>` + `Arc<RuntimeContext>` and build their own `Vm` (or pool machines and swap `unit_mut` /
  `context_mut`).
- **Values are reference counted.** Non-`Copy` values behave like `Shared<T>` ≈ `Rc<RefCell<T>>`; assignment
  creates another handle to the same instance, mutation is visible through both. Functions can *move* a value,
  after which the original is unreadable (`is_readable` / `is_writable` exist to test). No GC — cycles are not
  collected.
- **Call frames** isolate a stack subslice per call: instructions cannot reach outside their frame, and a
  frame must be empty on return. This is a *cheap miscompilation/stack-protection mechanism*; the book states
  explicitly it "can be circumvented by malicious code" and should not be mistaken for a sandbox.
- **Async is native.** `async fn`, `async` closures/blocks, `.await`, `select { ... }` over multiple futures,
  `future::join`, generators (`yield`) and streams. Futures are driven by the host runtime (the examples use
  Tokio); Rune ships the syntax and polling protocol, not the executor.
- **Hot reloading is a pattern, not a feature.** Recompile the changed script into a new `Unit`, keep the
  `RuntimeContext`, build a fresh cheap `Vm`; the book's example watches a directory with `notify`.
- **`Send` handoff.** `Vm::try_clone()?.send_execute(...)` returns a `Send` execution, requiring all captured
  arguments to be `ConstValue` (the thread-safe counterpart of `Value`). `Shared` statics are per-machine
  `Globals`; cross-thread state is achieved by putting an `Arc<Mutex<…>>` inside a host type.

## 3. Language tour

Rust-like syntax with dynamic semantics; a few deviations matter when writing or reviewing scripts:

```rune
// variables: all mutable, no `mut`, no lifetimes
let x = 5;
x = 6;

// strings, template literals, formatting
let name = "world";
println!("hello {name}");        // captured identifier
println!("sum: {}", 1 + 2);

// objects (anonymous) vs structs (known fields, compile-checked)
let obj = #{ field: 1 };
struct User { username, active }
impl User {
    pub const MAX = 255;
    fn describe(self) { println!("{} active={}", self.username, self.active); }
}

// pattern matching
match user {
    User { username: "setbac", .. } => println!("it's setbac"),
    User { username, .. } => println!("other: {username}"),
}

// errors: ? try operator, Result
fn parse(s) { s.parse::<i64>()? }

// async: select over futures, join
let a = http::get("https://example.com");
let b = time::sleep(time::Duration::from_secs(2));
let res = select { r = a => r?, _ = b => Err(Timeout) }?;

// closures, including async closures/blocks
let f = |v| v + 1;
let g = async || http::get("https://example.com").await;
```

Supported surface (per README, book and 0.14 release notes): 64-bit integers (`i64`/`u64`), `f64`, `bool`,
`char`, `byte`/`bytes`, strings, `Vec`, tuples, anonymous objects, `struct`/`enum` with `impl` and associated
constants, functions/closures, `Option`/`Result`, ranges, iterators, `Future`/`Generator`/`Stream`, `any`,
pattern matching, `try`, template literals, macros, and serde for the dynamic containers. 0.14 added a first
iteration of **traits** and **optional static typing** for functions and structs (both experimental), plus a
rewritten slot-based VM, closure environments, and formalized drop order.

Script mode (`Options::script(true)` + `with_args`) compiles an expression such as `calculate(value) / 2` into
an unnamed function addressed as `Hash::EMPTY` — useful for config expressions and REPL-style evaluation.

## 4. Embedding API

Minimal embedding (following the 0.14.2 docs; the README on `main` shows a newer `build_vm()` API — see the
API-drift note in §9):

```rust
use rune::{Context, Diagnostics, Source, Sources, Vm};
use std::sync::Arc;

let context = Context::with_default_modules()?;
let runtime = Arc::new(context.runtime()?);

let mut sources = Sources::new();
sources.insert(Source::memory("pub fn add(a, b) { a + b }")?);

let mut diagnostics = Diagnostics::new();
let unit = rune::prepare(&mut sources)
    .with_context(&context)
    .with_diagnostics(&mut diagnostics)
    .build()?;

let mut vm = Vm::new(runtime, Arc::new(unit));
let value = vm.call(["add"], (10i64, 20i64))?;
let out: i64 = rune::from_value(value)?;
```

Host functions and types:

```rust
#[rune::function]
fn calculate(value: i64) -> i64 { value + 10 }

fn module() -> Result<rune::Module, rune::ContextError> {
    let mut m = rune::Module::new();
    m.function_meta(calculate)?;   // registers the function + metadata/docs
    m.ty::<MyType>()?;             // register a host type
    Ok(m)
}
// context.install(module()?)?;
```

Other primitives: `Any` derive + `to_value`/`from_value` for host types, `Function::call` / `lookup_function`
(dynamic function handles), `Vm::execute(..., args)?.complete()` for deferred execution, `send_execute` for
cross-thread work, and `rune::cli` for building a custom CLI (the bundled `rune` binary also provides
`fmt`, `doc`, `lsp`, `test`/`bench` features).

## 5. Performance and resource model

- Compilation is designed to be fast and is the expensive step; calls are cheap, `Vm::new` is constant-time.
- 0.14.0 rewrote the VM to a **slot-based** design with several perf PRs ("Performance improvements", "More
  perf work", "Optimize value cloning"), so numbers from 0.13-era benchmarks do not carry over.
- The foreword targets Lua/Python-class performance, with Cranelift compilation as a *possible future* — not
  shipped.
- **No built-in fuel/quota.** The 0.14.2 `Vm` API exposes `call`, `execute`, `send_execute`, `complete`,
  `async_complete`, stack/call-frame access, `clear`, and `with` — no instruction budget, deadline, or memory
  cap. The `static_env!` macro mentions a "static budget" for single-threaded `no_std` environments, i.e. a
  compile-time hook, not a per-call runtime counter. A `loop {}` in a script does not self-terminate
  (verified — see §6).
- Memory is bounded only by the host process. Because values are `Rc`-like, reference cycles leak until the
  `Vm` is dropped/cleared.

## 6. Hands-on verification (Windows, 2026-12-03)

To avoid a documentation-only verdict, the official nightly Windows binary was downloaded from GitHub
Releases, hash-verified, and exercised locally.

**Setup.** Asset `rune-windows-x86_64.gz`, SHA-256 `6dacfee1…91e21` matched the digest published by the
GitHub API; gzip-decompressed to `rune.exe` (23,219,712 bytes). `--version` reports
`The Rune Language Interpreter git-5843462` (nightly of 2026-12-01), so this is *not* the 0.14.2 crate build.
Observed CLI subcommands: `check`, `doc`, `ace`, `test`, `bench`, `run`, `fmt`, `language-server`, `hash`.

**Language smoke test.** `struct User { username, active }` + `impl` + `println!("{} active={}", …)` +
`match` + recursive `fib` + string interpolation all produced correct output (`fib(15) = 610`, exit 0).
No compatibility surprises on Windows.

**Diagnostics.** Accessing a missing nested field (`u.b.c` on `#{ a: 1 }`) produced a spanned error with a
note and a backtrace, exit code 2:

```
error: Missing index by static string slot `0`
  ┌─ err.rn:3:20
  │     println!("{}", u.b.c);
  │                    ^^^
  │                    This corresponds to the field `b`
```

Readable and source-anchored, though the primary line leaks VM internals (`static string slot`) before the
human-readable explanation. `rune check` on the same file exits 0 — `check` validates compilation only, not
dynamic field access.

**Timing** (single machine, few runs each, process start included; indicative only):

| Workload | Rune nightly | CPython 3.14.0 | Node 24.13.0 |
|---|---:|---:|---:|
| Hello / script startup (`run`) | 42–65 ms | — | — |
| Compile-only (`check`) | 38–64 ms | — | — |
| Naive recursive `fib(30)` | 747–825 ms | 281–302 ms | 88–110 ms |

`check` costs about the same as process startup, so compilation of a small script is only a few milliseconds
— the "fast compilation" design goal holds. The recursion benchmark is the least favourable case for a
bytecode interpreter against V8's JIT; it does **not** support the "comparable to Lua/Python" goal as stated
for this workload, and 0.14's VM rewrite is recent enough that published benchmarks should be treated as
stale.

**Runaway script.** `pub fn main() { loop {} }` was started, was still running after 3 seconds, and had to be
killed by the host. This confirms at runtime what the API surface implies: no instruction budget, no
deadline, no preemption. Any embedding that accepts code it does not fully trust needs an external process
boundary and an OS-level timeout.

## 7. Security posture (the part that decides the use case)

| Layer | What Rune gives you | What it does not |
|---|---|---|
| Capability restriction | Only modules/functions installed in `Context` are reachable. Without `rune-modules` (std/io/http/process/time/json), a script cannot touch the OS. `disable-io` feature strips I/O. | No per-function capability scoping beyond what you install |
| Memory safety | Safe Rust guarantees inside the VM; no UB from scripts | No memory quota; cycles leak; allocation failure handling is partial |
| Execution bounds | Call-frame isolation (miscompilation guard) | No instruction budget, no wall-clock timeout, no cancellation API |
| Isolation | `Vm` is not `Send`; `Unit`/`RuntimeContext` are shareable | Not a sandbox — the book says call frames can be circumvented |

Practical consequence: **treat Rune like Lua, not like Wasm.** For untrusted code you need an OS boundary —
a child process (`rune run script.rn`) with a timeout, memory cap, and no ambient credentials — or a
long-lived worker process that is killed and restarted on budget exhaustion. In-process use is appropriate for
trusted, user-authored scripts where a hang is a bug, not an attack.

## 8. Comparison (embedding a script language in a Rust host)

| | Rune 0.14 | Rhai 1.x | mlua (Lua) | QuickJS / JS engines |
|---|---|---|---|---|
| Syntax | Rust-like | Rust/JS-like | Lua | JavaScript |
| Compile step | Explicit `Unit` (bytecode) | AST interpretation | Lua bytecode/chunks | Bytecode/JIT |
| Async | Native `async`/`await`/`select`/streams | Host-callback style | Coroutines + `async` feature | Promises on host loop |
| Execution limits | Not in VM API | `max_operations`, depth/size limits on `Engine` | Debug hook instruction counting | Interrupt handler + memory limit (engine-dependent) |
| Hot reload | Recompile `Unit`, keep context | Recompile AST | Reload chunk | Re-evaluate |
| Maturity | 0.x, single maintainer, nightly builds | 1.x, wide use | Battle-tested Lua | Broad production use |
| Ecosystem size | Small (~197k downloads) | Large | Very large | Very large |

Treat the non-Rune columns as orientation, not audit: limits and async support differ by feature flags and
version, and must be re-verified before a decision.

## 9. Status, risks, and drift

- **Pre-1.0 with breaking changes.** 0.14.0 alone rewrote the VM, changed value internals ("Hide internals of
  values"), moved ranges out of built-in types, reworked type information, and added traits — a large API
  delta from 0.13. Pin the exact version and read that version's docs.
- **Docs/API drift is visible today.** The repository README uses `prepare(...).build_vm()` and a
  `Vm::new` path that differ from the 0.14.2 docs.rs examples (`build()` then `Vm::new(runtime, Arc::new(unit))`).
  The README tracks `main` (unreleased), not the published crate. Copy-pasting README snippets against 0.14.2
  will not compile as-is.
- **Single-maintainer risk.** Release cadence: 0.13.0 (Oct 2023) → 0.13.4 (Jul 2024) → 0.14.0 (Apr 2025) →
  0.14.1 (Sep 2025) → 0.14.2 (May 2026), with automated nightly builds continuing (Windows/macOS/Linux CLI +
  language server). Bus-factor 1 is the main long-term risk.
- **Release discipline is good.** Each release ships changelogs, nightly cross-platform binaries, an LSP, a
  formatter, and a VS Code extension — unusually complete tooling for a 0.x language.
- **No Cranelift backend**, no GC, no preemption. The design is deliberate; plan around it.

## 10. Fit for this workspace (SuperAgent / DSH)

SuperAgent is Node/TypeScript (Bun, Vite, Ink) and Windows-first; the runtime policy already forbids requiring
MSVC/node-gyp on end-user machines. That shapes the integration options:

| Option | How | Verdict |
|---|---|---|
| Sidecar `rune` binary | Ship/invoke `rune.exe` (nightly or built in CI) via `child_process` with timeout + restricted cwd/env | **Best fit** for user-authored automation scripts; process boundary supplies the missing timeout/memory controls. Confirmed to run on this machine (~40–65 ms cold start, 23 MB binary) |
| napi-rs native addon | Link `rune` crate into a `.node` addon | Poor fit: Rust toolchain + MSVC in packaging, contradicts the repo's installer constraints |
| WASM build | `crates/rune-wasm` exists; run in Node | Worth a spike, unverified for 0.14.2 feature parity |
| JS/QuickJS sandbox | `quickjs-emscripten` / `isolated-vm` | Simpler if the goal is only user scripting: same language as the repo, no new toolchain |

Where a script layer could pay off: user-defined workflow steps / tool recipes for the daemon and gateway,
deterministic post-processing of agent output, config expressions (script mode), and hot-reloadable local
plugins. Where it must not be used: executing model-generated code in-process — with no fuel/timeout, one bad
`loop {}` hangs the Core, and the audit context in this repo already treats Core availability as critical.

Minimum due diligence before adopting (all unverified here): Windows build time and binary size; cold-start
latency for a sidecar invocation; error-message quality (the book advertises rich diagnostics via
`codespan`-style output); JSON/serde interop round-trip; module allowlisting; and behavior under a 1–2 s
timeout kill.

## 11. Sources

- Site: [rune-rs.github.io](https://rune-rs.github.io/) — book: [foreword](https://rune-rs.github.io/book/foreword.html),
  [introduction](https://rune-rs.github.io/book/introduction.html), [scripts](https://rune-rs.github.io/book/scripts.html),
  [variables](https://rune-rs.github.io/book/variables.html), [async](https://rune-rs.github.io/book/async.html),
  [multithreading](https://rune-rs.github.io/book/multithreading.html),
  [hot reloading](https://rune-rs.github.io/book/hot_reloading.html),
  [structs](https://rune-rs.github.io/book/structs.html), [call frames](https://rune-rs.github.io/book/call_frames.html)
- Repo: [rune-rs/rune](https://github.com/rune-rs/rune) — README, releases (`0.14.0`, `0.14.2`, `nightly`)
- API: [docs.rs/rune 0.14.2](https://docs.rs/rune/latest/rune/), [`Vm`](https://docs.rs/rune/latest/rune/runtime/struct.Vm.html),
  [`modules`](https://docs.rs/rune/latest/rune/modules/index.html)
- Metrics: [crates.io/crates/rune](https://crates.io/crates/rune) (0.14.2, 197,585 total / 30,461 recent downloads,
  MSRV 1.88, 47 versions)

## 12. Limits of this research

- No build, no benchmark, no script executed; performance/resource claims are from documentation and release notes.
- The comparison table's non-Rune columns were not re-verified against current versions.
- The workspace fit analysis is a proposal; no integration was implemented.
