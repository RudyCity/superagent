# superagent-attach (ARCHIVED)

> **Archived (slice 181).** The primary terminal client is now the Ink TUI
> talking to the Rust Core over HTTP + SSE (`src/core/remoteCoreAgent.ts`).
> This app is kept for reference only: it is no longer built, staged,
> embedded in installers, or delegated to by the `superagent` CLI.
>
# superagent-attach (Rune + Rust host)

Thin attach terminal for an already-running SuperAgent Core. The Core does
all agent work over HTTP REST + SSE; this process only renders the transcript
and forwards input, so each additional terminal costs a small process instead
of a full runtime.

- **Client logic is written in Rune** (embedded into the binary with
  `include_str!`): argument parsing, Core config/token resolution, SSE event
  reduction, session picker formatting, the terminal state machine, local
  slash commands, and the visual renderer. The script is split into
  five fragments under `src/` and concatenated at compile time so every file
  stays under the repository's 1000-line limit:
  - `attach.rn` — runtime state, SSE event reduction, command handling, main loop.
  - `attach_input.rn` — key/escape parsing and the line editor.
  - `attach_core.rn` — pure parsing/formatting, args, config/token, REST helpers.
  - `attach_ui.rn` — Ink-matching palette, wrapping, inline markdown and markdown blocks.
  - `attach_chrome.rn` — banner, status footer, input prompt, permission/question dialogs, live-region painter, transcript printers.
- **The Rust host is transport + OS primitives only** (`src/host.rs`,
  `src/client.rs`, `src/rawmode.rs`): plain-socket HTTP/1.1 (chunked
  decoding), an SSE reader thread, Windows console raw mode / termios,
  terminal dimensions (`sa_term_width` / `sa_term_height`), git branch
  discovery (`sa_git_branch`), and the `sa_*` / `j*` / `s_*` natives the
  script calls. Rune has no stdio networking, so the host owns the sockets;
  the script owns every decision.

## Usage

```
superagent-attach --attach [port|URL]        (default http://127.0.0.1:7888)
superagent-attach --attach-token <token>      (else read from ~/.superagent-r/server-info*.json)
superagent-attach --attach <port> --session <id>
superagent-attach --attach <port> --continue
superagent-attach --attach <port> --list-sessions
```

Slash commands handled locally: `/help`, `/sessions`, `/resume <n|id>`,
`/new`, `/clear`, `/quit`. Anything else is announced as Core-owned and
forwarded as a message (the Core has no generic slash executor).

Layout matches the Ink TUI: padded banner
`S U P E R  A G E N T  R ● v{version}` with the `/help` subtitle and a
non-git-repository warning, a two-line footer (`READY` or braille `RUNNING`
spinner, model, preset, git branch, compact token total, cache hit, speed;
`Turn/Step/Proc/Sub/Mem` and right-aligned `Ctx: pct% (used/limit)`), and the
`│ ❯` input prompt. Assistant replies render a markdown subset (headings,
bold, inline code, OSC8 links, bullets, numbered lists, fenced code frames);
reasoning streams as a live `[R]` thinking block and collapses to a preview
in history; tools show a live `SYSTEM_CALL: EXECUTING...` row and a compact
`↳ description ✓ done` result (errors show up to 8 output lines); permission
and question prompts render as selectable dialogs (arrows/Enter plus `y`/`n`/`s`
and digit shortcuts).

Known limits: loopback `http://` URLs only (`https://` is rejected rather
than downgraded), no image attachments, single-line input editor (with
cursor movement, Home/End/Delete, and Ctrl+A/E/K/U/W), no SSE auto-reconnect,
no transcript scrollback/expand toggle (tool output and history reasoning
stay collapsed), and resumed history preserves newlines but caps each message
at 12,000 characters.

## Build

```
cargo build --release   # single .exe, Rune VM embedded
cargo test              # transport unit tests + Rune script tests
```

## Rewrite record (branch `rewrite/rust-thin-attach`)

Gate: **YES** — the Bun attach client pays a ~46MB JSC import floor per
terminal, a structural cost no TypeScript-level optimization can cross.

Baseline (measured on this machine, same methodology for every row):

| Metric | Bun/TS attach (`--attach`) | Rust native (discarded intermediate) | Rune script + Rust host (this) |
|:---|:---|:---|:---|
| Live WorkingSet (PTY, median of 3) | 52.2 MB | 4.6 MB | **10.9 MB** (10.8/10.9/10.9) |
| Import-only RSS | 45.9–46.3 MB | n/a | n/a |
| Binary / footprint | node_modules tree | 0.5 MB exe | 6.54 MB exe (VM embedded) |
| Stakeholder surface | `thinTerminal.ts` 569 + `thinClientCore.ts` 408 lines | 4 Rust modules | 5 Rune fragments ~2,660 lines + 3 host modules |

Kill list (in this branch): the pure-Rust logic modules (`args.rs`,
`format.rs`, `reducer.rs`, `terminal.rs`) were deleted once the Rune script
covered them — exactly one implementation of the client logic remains.
The TypeScript client on `main` is untouched; cutover is a separate
decision after this proof.

Proof: `cargo test` 6/6 (SSE framing, URL encoding, Rune idiom/state
spikes, full script compile + `--help`); real-PTY smoke against a stub Core
(header → typed message → streamed reply → permission `y` →
`{"permissionId":"perm1","approval":true,"sessionId":"sess_stub"}` →
`/sessions` → `/resume 1` with `{"workspace":"…","resume":"sess_pty"}` →
history replay → `/new`); `--list-sessions` against a real Core printed the
same 5 stored sessions with the same formatting as the TypeScript client.

Honest tradeoff: the embedded Rune VM costs ~6 MB resident and ~6 MB binary
over the pure-Rust variant. What it buys is the client logic in a small
scripting language that can be edited without a recompile cycle — the
reason Rune was chosen over plain Rust for this rewrite.

### Slice 180 visual-parity port (Ink TUI → native attach)

`attach.rn` previously emitted plain single-style lines while the default
interactive `superagent` launch delegated to it. Slice 180 ports the Ink
layout into the Rune fragments above while keeping Rust limited to host
primitives (`sa_term_width` / `sa_term_height` via Windows console API /
Unix `TIOCGWINSZ` fallbacks, `sa_git_branch` reading `.git/HEAD` including
worktree gitdir files, and `s_index_of` for char-safe markdown parsing).
The Core's existing `GET /api/config` supplies the banner version, active
model/preset, and context window limit.

Evidence: `cargo test` 6/6; ConPTY live proof against a stub Core at
112x34 and 80x24 (banner/footer/prompt, line-editor cursor/backspace/Ctrl+U/K,
streamed markdown + reasoning + token/cache footer, live tool row, permission
dialog arrow+Enter → `{"approval":"session"}`, number question → `production`,
free-text question, `/help`/`/sessions`/`/resume` replay, Ctrl+C exit 0,
`--list-sessions`); isolated real-Core smoke on an ephemeral loopback port +
temp profile (real `/api/config` version/model/preset and git branch in the
footer, `/help` + `/sessions`, exit 0). No production listener or PID was
touched.
