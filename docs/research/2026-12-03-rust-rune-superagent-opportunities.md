# Rust and Rune for SuperAgent — opportunity assessment

- **Date:** 2026-12-03
- **Question:** what can SuperAgent actually use from Rust and from the Rune language?
- **Method:** read-only inspection of this workspace (Tauri apps, launcher, plugin host/runtime/manifest,
  installer scripts, token tracking, search and vision paths) plus the Rune evaluation in
  [2026-12-03-rune-rs-language-research.md](2026-12-03-rune-rs-language-research.md).
- **Status:** assessment only. No integration was implemented; effort figures are rough and unverified.

## Answer in one paragraph

Rust is already a first-class citizen here — two Tauri apps, a Rust `superagent` launcher binary, and a
`cargo build --release` step in the installer pipeline — so "adding Rust" is not a new toolchain, just a new
binary. The one place a new runtime would change the product's risk profile is **plugins**: they run as
arbitrary child processes with the user's OS privileges and the docs say plainly "there is no sandbox". A
Rune-embedded **capability-scoped plugin host** (`engine.runtime: "rune"`) is the only idea on this list that
turns a documented security gap into a feature. Everything else is either small (bundle `rg`, extend the
launcher) or better solved without Rust (Python-free vision via `onnxruntime-node`, which is already a
dependency). Rust is **not** worth adding for tokenization, git, or the agent loop.

## 1. What Rust already does here

| Component | Evidence | Note |
|---|---|---|
| Tray + daemon | `apps/superagent-tray/src-tauri/` (`tauri 2.12`, `tokio`, `sysinfo`, `reqwest`) | Owns tray, scheduler control, shutdown manager |
| LAN app | `apps/superagent-lan-windows/src-tauri/` | Second Tauri surface |
| CLI launcher | `src-tauri/src/cli_launcher.rs` (199 lines), `[[bin]] name = "superagent"` | Resolves `dist/cli.js` across install layouts, then spawns Bun |
| Release build | `package.json`: `installer:build` → `cargo build --release --bin superagent` | End users receive prebuilt Rust; no MSVC on their machines |

Consequence: a **new sidecar binary is cheap to ship** (CI already builds Rust for every release target), and a
**native addon is expensive** (MSVC/node-gyp on packaging, which the repo explicitly avoids). Rule of thumb
for this repo: *Rust as a separate executable, never as a Node native module.*

## 2. The extension surface — and its documented gap

Plugins are defined by a v2 manifest and executed by `src/core/plugins/runtime.ts`:

- Each contribution is `{ exec, timeoutMs }`; the child runs in the plugin directory, gets arguments as JSON on
  **stdin**, returns data on **stdout** (1 MB cap), with a per-contribution timeout.
- v2 plugins get a **restricted env** (OS baseline + `permissions.env.read` allowlist).
- Manifest already declares `engine.runtime` and `engine.entry`; `entry` is used to synthesize commands
  (`${entry} --tool ${name}`) — a new runtime can plug in **without touching core** on day one.
- Trust levels already distinguish `agent`-authored plugins (cannot request network, cannot register veto
  events).

But `docs/guides/plugins.md` states the limit directly:

> Executable plugin code runs with the user's OS privileges. There is no sandbox.

So today an agent-authored plugin is only as safe as the human review that promotes it. The trust model
(`agent` / `staged` / `quarantined`) is a *process* control, not a *runtime* control.

## 3. Opportunity 1 — Rune-backed plugin runtime (the one with real leverage)

**Idea.** Add a second plugin runtime: `engine.runtime: "rune"`, `engine.entry: "plugin.rn"`. A small Rust
binary (`superagent-plugin-host`) embeds Rune, reads the same stdin JSON envelope, installs **only** a
capability module (`host::tool`, `host::log`, `host::input`), and writes the same stdout JSON. The Rune script
cannot open files, spawn processes, or reach the network because those modules are simply not installed in the
`Context`.

**Why Rune and not QuickJS/WASM.** Both can work. Rune's advantage is that capability restriction is structural:
`Context` is the complete set of callable functions, and Rune ships no I/O/OS modules unless you add
`rune-modules`. There is no `require`, no `import` of host internals, no prototype chain to escape. A JS
sandbox needs a carefully policed import surface and a mature interrupt handler; Rune needs a short allowlist.

**Integration (phased).**

1. **Zero-core-change proof:** ship the host binary, document `engine.runtime: "rune"`, and let `plugin_scaffold`
   generate `plugin.rn`. Existing `run.timeoutMs`, restricted env, stdout cap, and trust levels apply unchanged.
2. **Native branch:** a `rune` runtime path in `host.ts` for better diagnostics (map Rune's spanned errors to
   plugin issues) and to enforce "agent-origin plugins must not be `runtime: shell`".
3. **Validation:** extend `plugin_validate` static checks to `.rn` (forbidden host calls, no `std::process`), and
   `plugin_test` to dry-run Rune contributions.

**Costs and risks.**

| Item | Assessment |
|---|---|
| Binary size | Rune 0.14 + core modules; expect roughly 10–25 MB release binary (unverified — measure first) |
| Build | Rust is already built per release; add one `[[bin]]`/crate. Cross-platform CI cost is small |
| Language churn | Rune is pre-1.0; pin an exact version and vendor it. 0.14 already rewrote the VM |
| Runtime limits | Rune has no in-VM fuel/timeout — but the existing child-process timeout kills it, which is exactly the boundary a plugin needs |
| Learning curve | Rust-like syntax; acceptable for plugin authors, and scaffolding + examples can hide most of it |
| Product complexity | Two plugin runtimes to document and test; mitigate by framing Rune as the *safe* default for `agent`-origin plugins |

**Acceptance criteria for a spike.** (a) hello-world tool plugin runs end-to-end through the existing host;
(b) a script calling `std::fs` fails at **compile** time, not runtime; (c) a `loop {}` plugin is killed by the
existing timeout and the turn continues; (d) no ambient env/network/fs observable from the script;
(e) binary size and cold-start measured on Windows, macOS, Linux.

## 4. Opportunity 2 — bundle ripgrep (smallest, certain win)

`ripgrep_search` (`src/core/tools/fileReadTools.ts:409`) shells out to `rg` and fails with "Make sure ripgrep
is installed" when absent; the fallback path is slower. Rust's `rg` is already the intended engine, just not
shipped — CI installs it for its own jobs (`.github/workflows/bun-runtime.yml`), but the end-user installers do
not. Bundling a prebuilt `rg` in the standalone installers (~2–4 MB compressed) makes search deterministic on
every machine and removes a documented failure mode.

Effort: hours, mostly installer plumbing and license/NOTICE. Risk: near zero. This is the best
effort-to-value Rust item in the repo.

## 5. Opportunity 3 — launcher fast-path (measure first)

The Rust launcher currently only locates `dist/cli.js` and spawns Bun. A native fast path for trivial
invocations (`--version`, tray IPC, doctor summary) would remove Bun + module-graph startup from those paths.
But the repo already treats startup as a hard budget and has `scripts/bench-bun-runtime.ts`; without a
measurement showing a real regression, this is speculative. **Do not build it before profiling** — duplicating
CLI behavior in Rust also creates drift.

## 6. Opportunity 4 — Python-free vision (do it, but not with Rust)

The vision stack (`scripts/vision_server.py`, venv setup via `scripts/setup-vision-venv.ts`) is the main
remaining Python dependency on the critical path. `onnxruntime-node` is already a dependency and already used
in `src/core/senopatiModernBert.ts` and `src/core/requestClassifier.ts`. Moving UI-DETR-1 to ONNX in Node
removes Python, the venv, and an entire setup failure class — **without Rust**. A Rust `ort` host would only be
justified if you need a single static binary or custom accelerator control.

## 7. What not to do

| Idea | Why not |
|---|---|
| Rust tokenizer/diff/JSON via native addon | `TokenTracker` already caches counts (LRU 500); `tiktoken` is WASM; a `.node` addon reintroduces MSVC packaging pain for no measured gain |
| Rust git (`gix`) sidecar | `git` CLI is required for commits/PRs anyway; replacing status/diff alone adds a second implementation of semantics |
| Rust HTTP/MCP/agent loop | The agent loop is network-bound; no CPU bottleneck to win |
| Rune as the general user scripting language | Users already know JS/TS; a niche pre-1.0 language plus a 10–25 MB sidecar for scripting outside the plugin sandbox is a net cost. If generic user scripting is the goal, a JS sandbox (e.g. QuickJS) is the cheaper path |
| In-process Rune for model-generated code | No fuel/timeout in the VM; one `loop {}` hangs Core (verified in the Rune research). Only ever run it as a disposable child process |

## 8. Effort / value matrix

| Item | Effort | Value | Decision |
|---|---|---|---|
| Bundle `rg` | S | Medium (deterministic search, removes failure) | **Do** |
| Rune plugin runtime spike | M–L | High (real capability sandbox for agent plugins) | **Spike, then decide** |
| Launcher fast path | S–M | Low until measured | Profile first |
| ONNX vision / drop Python | M | High (removes Python install class) | Do, independent of Rust |
| Rust native modules | M | Low | No |

## 9. Suggested sequence

1. Ship `rg` (one PR).
2. Profile startup; only then consider the launcher.
3. Run the Rune plugin-host spike behind a feature flag (`engine.runtime: "rune"` accepted but not advertised),
   with the five acceptance criteria above.
4. If the spike passes, make Rune the default runtime for `agent`-origin plugins and keep shell plugins for
   `user`/`bundled` trust.
5. In parallel, move vision to `onnxruntime-node` and delete the Python path.

## 10. Sources

- Local: `apps/superagent-tray/src-tauri/{Cargo.toml,src/cli_launcher.rs}`, `package.json` (scripts/deps),
  `src/core/plugins/{manifest.ts,runtime.ts,host.ts}`, `docs/guides/plugins.md` (trust/safety, "no sandbox"),
  `src/core/tools/fileReadTools.ts:409-541`, `src/core/context/TokenTracker.ts`,
  `src/core/senopatiModernBert.ts`, `src/core/requestClassifier.ts`
- Rune evaluation and measurements: [2026-12-03-rune-rs-language-research.md](2026-12-03-rune-rs-language-research.md)
- Rune upstream: [rune-rs.github.io](https://rune-rs.github.io/), [docs.rs/rune 0.14.2](https://docs.rs/rune/latest/rune/)

## 11. Limits

- No Rust or Rune integration was built; binary-size and build-time figures are estimates.
- The plugin-runtime design assumes the existing stdin/stdout contract and timeout behavior; a spike must
  confirm both under Windows process supervision.
- Value judgements are product judgements, not measured outcomes.
