# superagent-attach (Rune + Rust host)

Thin attach terminal for an already-running SuperAgent Core. The Core does
all agent work over HTTP REST + SSE; this process only renders the transcript
and forwards input, so each additional terminal costs a small process instead
of a full runtime.

- **Client logic is written in Rune** (`src/attach.rn`, embedded into the
  binary with `include_str!`): argument parsing, Core config/token
  resolution, SSE event reduction, session picker formatting, the terminal
  state machine, and local slash commands. It mirrors the behavior of
  `src/core/remote/thinTerminal.ts` + `thinClientCore.ts`.
- **The Rust host is transport + OS primitives only** (`src/host.rs`,
  `src/client.rs`, `src/rawmode.rs`): plain-socket HTTP/1.1 (chunked
  decoding), an SSE reader thread, Windows console raw mode / termios, and
  the `sa_*` / `j*` / `s_*` natives the script calls. Rune has no stdio
  networking, so the host owns the sockets; the script owns every decision.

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

Known limits: loopback `http://` URLs only (`https://` is rejected rather
than downgraded), no image attachments, reasoning events are not rendered,
single-line input editor, resumed transcripts collapse newlines to `⏎` and
cap at 400 chars per line.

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
| Stakeholder surface | `thinTerminal.ts` 569 + `thinClientCore.ts` 408 lines | 4 Rust modules | `attach.rn` ~1260 lines + 3 host modules |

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
