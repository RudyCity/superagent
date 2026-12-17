# Plugin Runtime After TS Severance — Sidecar Design (`run.import` compatibility)

| Field | Value |
|---|---|
| Date | 2026-12-17 |
| Status | **P0–P6 implemented** (see §16 implementation ledger) |
| Scope | Native Rust/Rune Core: restoring the plugin *runtime* (contributions, events, prompt slots, surfaces) after the TypeScript in-process core is archived |
| Decision owner | Operator (R0–R7 gates unchanged; this note proposes no production flip) |
| Related | [Core Rune rewrite plan](2026-12-12-core-rune-rust-rewrite.md), [Plugin system master plan](2026-12-01-superagent-plugin-system-master-plan.md), [plugins guide](../guides/plugins.md), [Rune opportunities](../research/2026-12-03-rust-rune-superagent-opportunities.md) |

---

## 1. Problem

The native Core (Rust host + embedded Rune script) is the production engine since
`1.30.0`. It ships **plugin authoring only**:

- `plugin_scaffold` / `_validate` / `_test` / `_diff` / `_enable` are ported to
  `plugin_tools.rs` ([plugin_tools.rs](../../apps/superagent-core/crates/sa-core/src/plugin_tools.rs)).
- `plugin_enable` promotes the folder and writes `plugins/.active.json`, then
  returns verbatim:

  ```json
  { "reloaded": false,
    "reloadError": "slice host has no dynamic plugin runtime; restart the Core to load new plugin tools" }
  ```

  ([plugin_tools.rs:2417-2435](../../apps/superagent-core/crates/sa-core/src/plugin_tools.rs#L2417-L2435))

- The rewrite plan records the same gap as unknown **U171**: *"plugin enable
  promotes on disk and records `.active.json` but does not hot-load tools …
  enabled plugin tools are not callable in-session"*
  ([plan §U171](2026-12-12-core-rune-rust-rewrite.md#L1698)).
- Plugin prompt slots are unimplemented (*"slots stay empty (no plugin prompt
  registry yet)"*, [plan line 2380](2026-12-12-core-rune-rust-rewrite.md#L2380)).

Meanwhile the TypeScript core still owns the whole runtime: `PluginHost`,
`PluginRegistry`, event dispatch, prompt registry, provider/channel/http/ui
registries ([host.ts](../../src/core/plugins/host.ts),
[registry.ts](../../src/core/plugins/registry.ts)). The TS core remains reachable
via `SUPERAGENT_TUI_BACKEND=ts` and the Core-unavailable fallback, and its static
import closure is 761 files / 230,114 LOC — deletion is therefore blocked, and
plugin runtime loss is one of the reasons.

Additional concrete defects observed while characterising this:

| # | Finding | Evidence |
|---|---|---|
| D1 | `plugin_enable` returns `"ok": false` on a **successful** enable (promoted + active are `true`), so any caller treating `ok` as the success signal reports a failure — including the authoring guidance the agent follows | [plugin_tools.rs:2417-2432](../../apps/superagent-core/crates/sa-core/src/plugin_tools.rs#L2417-L2432) vs [shared_tools.rs:1028](../../apps/superagent-core/crates/sa-core/src/shared_tools.rs#L1028) |
| D2 | Activation state has two incompatible homes: Rust writes `<workspace>/plugins/.active.json` (`{"active":[dirName,…]}`), TS reads `model-config.json → activeHooks[<cwd>]` | [plugin_tools.rs:2267-2283](../../apps/superagent-core/crates/sa-core/src/plugin_tools.rs#L2267-L2283) vs [host.ts:164-184](../../src/core/plugins/host.ts#L164-L184) |
| D3 | `run.import` handlers cannot execute natively at all; `plugin_test` answers *"in-process handlers are not executable in M1"* | [plugin_tools.rs:2033](../../apps/superagent-core/crates/sa-core/src/plugin_tools.rs#L2033) |

`run.exec` contributions do not depend on any of this: the Rust host can already
spawn a child process and pipe the JSON envelope (`plugin_test` does exactly
that). The gap is the **in-process programming model**: `activate(ctx)` once,
module-level state, cached imports, handlers returning objects instead of stdout
text.

---

## 2. Goals / non-goals

### Goals

1. Restore the *contribution* runtime in native Core for **tool, command, event,
   prompt** — the four kinds the agent loop consumes.
2. Keep the existing plugin contract byte-compatible: `PluginEnvelope`
   ([sdk.ts](../../src/core/plugins/sdk.ts)), `activate(ctx)` / `handle(envelope)` /
   `dispose()`, `run.exec` **or** `run.import`. No plugin rewrite for existing
   owners.
3. Contain plugin failure: a hanging or crashing plugin must never take the Core
   down (today an in-process handler shares the Core process).
4. One source of truth for activation state (fixes D2).
5. Keep `agent`-trust restrictions intact: no network, no veto events, no
   runtime surfaces.

### Non-goals (explicit)

- No OS sandbox. A sidecar is a separate process with the user's privileges, not
  a jail; it does not make `run.exec` safer either. Sandboxing stays a separate
  proposal.
- No marketplace, no background install, no hot module replacement of a running
  sidecar.
- No change to the manifest schema (`superagent.plugin/2`) or to validation rules.
- No decision on `providers`/`channels`/`http`/`ui` beyond sequencing (Phase E);
  those surfaces are blocked behind R0–R7 and the HTTP host work.

---

## 3. Options

| Option | What it preserves | Cost | Verdict |
|---|---|---|---|
| **A. `run.exec` only** | language-agnostic plugins, fresh process per call | loses module state, `activate()` semantics, object returns; every existing `run.import` plugin breaks | Keep as the **universal** path for third-party plugins |
| **B. Rune plugin runtime** (`engine.runtime: "rune"`, `engine.entry: "plugin.rn"`) | safe, capability-scoped, no new process class | new authoring surface; existing JS plugins must be rewritten; proposal only, no code ([opportunities §Idea](../research/2026-12-03-rust-rune-superagent-opportunities.md)) | Keep as the **future default for `agent`-authored** plugins |
| **C. Sidecar host (Bun/Node)** | the existing `run.import` contract exactly | one extra long-lived process per plugin; new protocol + supervision | **Chosen for this design** — it is the only option that needs no plugin rewrite |

Selection rationale: A cannot preserve `activate()`/state, B requires rewriting
every plugin, C preserves the contract at the price of process supervision —
which the repository already does for the vision daemon and the MCP owner
binaries. C and B are not mutually exclusive; C unblocks the TS archival, B can
replace it later per trust class.

---

## 4. Architecture

```text
┌──────────────────────────────────────────────────────────────────────┐
│ superagent-core (Rust)                                                │
│                                                                       │
│  plugin_host.rs (new)          plugin_registry (new)                  │
│  ├─ discover/validate  ───────► tools / commands / events / prompts   │
│  ├─ activation state                                                   │
│  └─ runner selection                                                   │
│        │                                                               │
│        ├── exec runner   → spawn per call (exists)                     │
│        │                                                               │
│        └── import runner → PluginSidecar (new)                         │
│                              │ NDJSON over stdin/stdout                │
│                              ▼                                         │
│                     bun plugin-host.js   (one process per plugin)      │
│                     ├─ import(engine.entry)                            │
│                     ├─ activate(ctx) once                              │
│                     ├─ handle(envelope) per call                       │
│                     └─ dispose() on idle/unload/shutdown               │
└──────────────────────────────────────────────────────────────────────┘
```

Why a **separate** process per plugin instead of a shared host for all plugins:

- crash containment is per plugin (a shared host loses every plugin at once);
- `cwd`, env allowlist and `config` are per plugin anyway;
- memory can be reclaimed per plugin (idle unload);
- the failure blast radius matches today's `run.exec`.

Cost accepted: N processes and a cold start per plugin (mitigated by lazy spawn +
warm-on-enable, see §6).

The sidecar binary is the **existing Bun runtime**, not a new artifact: the
host script is a repository file (proposed `plugins/sidecar/host.ts`, shipped as
`dist/plugins/sidecar/host.js`), resolved the same way the tray resolves
`superagent-core.exe` (`SUPERAGENT_CORE_BIN`, else sibling binary).

---

## 5. Protocol

Framing: **NDJSON** (one JSON object per line, `\n` terminated, UTF-8). Chosen
over length-prefix because envelopes are already JSON, human-debuggable logs
matter for `/plugin logs`, and a partial line is detectable on both sides.
Hard cap per line: **8 MiB** (envelope in) and **8 MiB** (result out); exceeding
it is a protocol error, not a truncation.

Handshake:

```json
→ {"type":"hello","api":1,"plugin":"wp","dir":"D:/ws/plugins/wp","entry":"index.js",
   "config":{...},"env":["WP_*"],"module":"import","timeoutMs":30000}
← {"type":"ready","api":1,"plugin":"wp","handlers":["handle","onGithubPush"],"pid":1234}
← {"type":"ready-error","api":1,"error":"plugin \"wp\" has no importable entrypoint"}
```

Call:

```json
→ {"type":"call","id":"c1","envelope":{"api":1,"plugin":"wp",
     "contribution":{"type":"tool","id":"wp_run"},
     "args":{"command":"post list"},"context":{"cwd":"D:/ws","workspace":"D:/ws"},
     "config":{...}}}
← {"type":"result","id":"c1","ok":true,"value":{"text":"..."}}
← {"type":"result","id":"c1","ok":false,"error":"...[Plugin Import Error] ..."}
```

Control messages: `{"type":"ping"}` → `{"type":"pong"}` (heartbeat every 15 s,
3 misses ⇒ restart), `{"type":"dispose"}` → `{"type":"disposed"}`, and
`{"type":"shutdown"}` for Core exit.

Rules:

- `id` is unique per process; the host keeps at most **8** in flight and
  serialises per plugin beyond that (today's in-process call is sequential).
- Result `value` is serialised to text by the host (`formatHandlerResult`
  parity), so downstream tool output is unchanged.
- Any parse error, unknown `type`, oversized line, or missing `id` ⇒ the host
  kills and restarts the sidecar (fail closed, never silently drop).
- The sidecar never writes to stdout anything but protocol lines; plugin
  `console.*` is redirected to stderr and appended to `plugins/hooks.log` with
  the `[SIDECAR]` tag.

---

## 6. Lifecycle

| Event | Behaviour |
|---|---|
| Core start | No spawn. Manifests are read, activation resolved, contributions registered as **lazy** |
| First call to a contribution | Spawn sidecar, `hello`/`ready`, then the call. Cold start budget 3 s; exceeding it fails the call with `PLUGIN_SIDECAR_START_TIMEOUT` |
| `plugin_enable` | Promote, persist activation, **warm** the sidecar in the background so the first agent call is not cold; `reloaded:true` only after `ready` |
| Idle | No call for `plugins.sidecar.idleUnloadSeconds` (default 300) ⇒ `dispose` + exit, mirroring the vision daemon knobs |
| Crash / non-zero exit | Restart with backoff 250 ms → 1 s → 4 s, max 3 restarts per 10 min; then mark the plugin `degraded` and stop spawning until `/plugin reload` or explicit `plugin_enable` |
| Hang | Per-call timeout (`run.timeoutMs`, default 600 000 ms for tools, 3 000 ms hard cap for events). On timeout: kill process, fail the call, restart on next use |
| Core shutdown | `shutdown`, 500 ms grace, then kill. No orphan processes: the sidecar exits when stdin closes |
| Reload | `dispose` → kill → re-read manifest → lazy again |

Supervision uses the existing process supervisor (`dynamic_hook` component,
`ephemeral` lifecycle) so `/plugin doctor` and the background-process views keep
one source of truth.

---

## 7. Config and knobs

All read from `model-config.json → plugins.sidecar.*` (never `process.env` for
settings, per repository policy); mirror of the vision-daemon precedent for the
two timeouts.

| Key | Default | Meaning |
|---|---|---|
| `enabled` | `true` | Master switch; `false` forces every `run.import` plugin to be quarantined with `sidecar_disabled` |
| `idleUnloadSeconds` | `300` | Exit an idle sidecar |
| `startTimeoutMs` | `3000` | `hello` → `ready` budget |
| `maxInFlight` | `8` | Concurrent calls per plugin |
| `maxSidecars` | `8` | Live sidecar processes globally; coldest is evicted |
| `maxRestartsPer10Min` | `3` | Then `degraded` |
| `maxLineBytes` | `8388608` | Protocol frame cap |
| `nodePath` | auto | Bun/Node binary resolution; explicit override for locked-down hosts |

---

## 8. Security and trust

Honest statement first: **a sidecar is not a sandbox.** It runs plugin JavaScript
with the user's OS privileges; `permissions.fs/net/exec` remain *declarative*,
enforced only where the host mediates the action (http routes, channels, tools
the host spawns). This is no worse than today's in-process handler — and better
in exactly one dimension: a crash or `process.exit()` no longer kills the Core.

Therefore the existing trust policy is preserved verbatim:

| Trust | `run.import` today | After this design |
|---|---|---|
| `bundled` | allowed (in Core process) | allowed via sidecar |
| `user` | allowed (in Core process) | allowed via sidecar |
| `agent` | **forbidden** | **still forbidden** (`agent` plugins may not use in-process handlers → they use `run.exec`, or option B later) |
| `staged` / `quarantined` | never loads | unchanged |

Additional hard rules:

- Child env = OS baseline + `permissions.env.read` only (same allowlist builder
  as `runtime.rs`); no ambient secrets.
- `cwd` = plugin directory; the entry path must resolve inside the plugin folder
  (`inProcess.ts` confinement parity).
- A manifest declaring `run.import` **and** `permissions.net: false` is not
  blocked (the code cannot be proven not to use fetch), but `/plugin info` must
  print `sidecar_unenforced_net` so the operator sees the limit. Same for
  `fs.write` and `exec`.
- No `/api/plugin/*` route and no channel may be served by a sidecar in this
  phase (Phase E only), so webhook exposure does not widen.

---

## 9. Activation state unification (fixes D2)

Decision: **`model-config.json → activeHooks[<absolute workspace>]` stays
canonical.** Rationale: it is per profile (honours `SUPERAGENT_CONFIG_DIR`), it
already holds `plugins.trust` and `plugins.config`, and the Rust host already has
`sa_write_config` for atomic writes. `.active.json` becomes a **read-only
migration source**.

Migration:

1. Read `.active.json` if present; merge its `active[]` into `activeHooks[cwd]`
   (union, order-insensitive, compare by `dirName`).
2. Write the merged list to `model-config.json` once, via `sa_write_config`.
3. Rename `.active.json` → `.active.json.migrated` (never delete; no recursive
   op, in-workspace rename only).
4. After one release, stop reading it.

Compatibility window: while TS fallback is reachable, both readers must agree —
so the Core writes `activeHooks` **and** refreshes `.active.json` for one release
(dual write, config first). Remove the dual write when the TS reader is deleted.

---

## 10. Phased plan

Each phase is independently shippable and leaves the system consistent.

| Phase | Deliverable | Exit criteria |
|---|---|---|
| **P0 — Defects** | `plugin_enable` returns `ok: true` on success; `reloadError` replaced by `reloaded:false, reason:"runtime_not_wired"`; `/plugin info` prints sidecar permission warnings | `plugin_flow` test asserts `ok === true`; no consumer relies on the old `ok:false` |
| **P1 — State** | Activation unification §9 + `/plugin reload` reading config | Enable in Core ⇒ TS fallback sees the same active set; `.migrated` file present |
| **P2 — Registry (exec only)** | `plugin_host.rs` + `plugin_registry` in Rust; tools/commands from manifests reach the catalog and dispatch hub for `run.exec` | Plugin tool callable in-session without restart; `/plugin list` counts match; tier routing (`primary`/`subagent`/`both`) honoured; same-precedence collision quarantines both |
| **P3 — Sidecar** | `plugin-host.js` + supervision + `run.import` for tools/commands | Existing `run.import` fixture tool works unmodified; kill -9 test restarts; hang test fails the call only; Core stays up |
| **P4 — Events** | `pre_tool` deny/patch, `post_tool`, `pre_command`, `post_command`; 3 s cap; fail-open | Deny stops a tool before execution; patch merges; a throwing hook logs and the turn proceeds |
| **P5 — Prompt slots** | `promptRegistry` equivalent with `when`/`budgetTokens`/provenance fence | Zero-plugin prompt is byte-identical; a matching slot renders; budget truncation is reported |
| **P6 — Surfaces** | providers / channels / http / ui registrations | Blocked behind R0–R7 and the HTTP host; not part of this note's acceptance |

Ordering constraint: P3 depends on P2 (a sidecar with no registry to register
into is dead code); P4/P5 depend on P2 only.

---

## 11. Failure modes

| Code | Trigger | Caller sees |
|---|---|---|
| `PLUGIN_SIDECAR_START_TIMEOUT` | `ready` not received within `startTimeoutMs` | tool error string, plugin stays eager-retry |
| `PLUGIN_SIDECAR_PROTOCOL` | bad JSON, unknown type, oversized line, missing id | tool error, restart counted |
| `PLUGIN_SIDECAR_CRASH` | non-zero exit / signal while a call is in flight | in-flight calls fail, retry after backoff |
| `PLUGIN_SIDECAR_DEGRADED` | restart budget exhausted | every call fails fast until reload |
| `sidecar_disabled` (quarantine) | `plugins.sidecar.enabled=false` with `run.import` | manifest listed quarantined in `/plugin list` |
| `unresolved_runtime` | no Bun/Node binary resolvable | quarantine with install hint |

Event hooks never block a turn: timeout or crash is logged (`[EVENT] … FAILED`)
and the turn proceeds — the fail-open rule from the TS implementation.

---

## 12. Observability

- `plugins/hooks.log` gains `[MODE: import] … [PID: n] [RESTARTS: n]` blocks,
  same 80-dash separator so the existing tail parser keeps working.
- `GET /api/plugins` (when the host lands) exposes `runtime: "exec"|"import"`,
  `state: "cold"|"ready"|"degraded"`, `restarts`, `lastError`.
- `/plugin doctor` reports sidecar counts and any degraded plugin.
- A dev-only `--plugin-sidecar-trace` flag dumps every protocol line to
  `plugins/sidecar-trace.log` (never on by default: envelopes carry config).

---

## 13. Risks and rollback

| Risk | Mitigation |
|---|---|
| Process-per-plugin exhausts memory on plugin-heavy workspaces | idle unload (300 s) + hard cap of 8 concurrent sidecars globally, FIFO eviction of coldest |
| Bun availability on end-user machines (Windows NSIS must not require MSVC) | sidecar is optional: `run.exec` plugins never touch it; `unresolved_runtime` quarantines only `run.import` plugins with a clear hint. The installer must ensure the bundled runtime is used, not a system Bun |
| Contract drift between sidecar and `run.exec` envelopes | one shared envelope builder in Rust, one fixture plugin exercised by both runners in the parity test |
| Zombie processes after Core kill | sidecar exits on stdin EOF + Core shutdown grace; supervisor records PID for `/plugin doctor` |
| Two activation sources reappear | `.active.json` reader removed after one release; test asserts only one writer |

Rollback: set `plugins.sidecar.enabled=false`; the Core then quarantines
`run.import` plugins instead of executing them. No data migration is needed
beyond `.active.json.migrated`, which is reversible by rename.

---

## 14. Open questions (decisions needed before P3)

1. **Bun vs Node** for the sidecar: Bun matches the repo's runtime and startup
   budget; Node is what most third-party plugin authors test against. Current
   lean: Bun, with `plugins.sidecar.nodePath` as an escape hatch.
2. **Per-plugin vs per-trust-host**: a single sidecar for all `bundled` plugins
   would cut memory; it weakens crash containment. Current lean: per plugin.
3. **Does `run.exec` stay supported forever?** Proposed: yes, as the
   language-agnostic path; `run.import` becomes a compatibility mode.
4. **Should option B (Rune runtime) be attempted before P3?** It would make
   `run.import` unnecessary for new plugins but does nothing for existing ones.

---

## 15. References

- Authoring contract: [`docs/guides/plugins.md`](../guides/plugins.md)
- TS runtime to be replaced: [`host.ts`](../../src/core/plugins/host.ts),
  [`registry.ts`](../../src/core/plugins/registry.ts),
  [`inProcess.ts`](../../src/core/plugins/inProcess.ts),
  [`runtime.ts`](../../src/core/plugins/runtime.ts), [`sdk.ts`](../../src/core/plugins/sdk.ts)
- Native port so far: [`plugin_tools.rs`](../../apps/superagent-core/crates/sa-core/src/plugin_tools.rs)
- Core architecture: [`host.rs`](../../apps/superagent-core/crates/sa-core/src/host.rs),
  [`rune_natives.rs`](../../apps/superagent-core/crates/sa-core/src/rune_natives.rs),
  [`core.rn`](../../apps/superagent-core/crates/sa-core/src/core.rn)
- Rewrite status and U171: [`2026-12-12-core-rune-rust-rewrite.md`](2026-12-12-core-rune-rust-rewrite.md)
- Precedent for a supervised auxiliary runtime: vision daemon idle-sleep knobs in
  [`AGENTS.md`](../../.agents/AGENTS.md) and `src/core/runtime/visionDaemonWake.ts`

---

## 16. Implementation ledger (2026-12-17)

| Phase | Landed where | Verified by |
|---|---|---|
| **P0** enable returns `ok: true`, `reason: "runtime_not_wired"` replaced `reloadError`, `statePersisted` added | `plugin_tools.rs` (`execute_plugin_enable`) | `plugin_flow` |
| **P1** `model-config.json → activeHooks[<workspace>]` is canonical (`pl_active_state` / `pl_save_active_list`, workspace-key fan-out for `/` and `\` forms, `None` = every plugin active); `.active.json` kept as a dual-written migration source | `plugin_tools.rs` | `plugin_flow`, `plugin_runtime_host_flow` |
| **P2** `plugin_host.rs`: discovery (project/user/bundled precedence, `.staging` skipped), engine check, collision quarantine, registry of tools/events/prompts, `plugin_status` tool, catalog + `list_tools`/`describe_tool` injection, subagent tier routing | `plugin_host.rs`, `policy.rs`, `dispatch.rs`, `subagent_tools.rs`, `tool_schemas.rs` | `plugin_runtime_host_flow` |
| **P3** `plugin_sidecar.rs`: one NDJSON child per plugin, `hello`/`ready` handshake, `activate` once, cached module, timeout/crash eviction, host script generated under `<config dir>/plugin-sidecar/host.js` | `plugin_sidecar.rs`, `plugin_host.rs`, `plugin_tools.rs` (`plugin_test` now dry-runs import handlers) | `plugin_sidecar_import_flow` |
| **P4** `pre_tool` deny/patch and `post_tool` observation in the executor, 3 s hard cap, fail-open on timeout/crash, `onTools` narrowing, per-entry logging to `plugins/hooks.log`; commands registered with `pre_command` deny and `post_command` observation around `plugin_host::run_command` | `dispatch.rs`, `plugin_host.rs` | `plugin_runtime_host_flow` |
| **P5** prompt slots rendered into the system prompt per turn (`core.rules`, `task.guidance`, `domain.scope`, `tools.hints`, `response.format`), `when.always`/`when.regex`, per-entry token budget, `[plugin:<id>/<prompt-id>]` fence; empty block when no plugin matches | `provider.rs`, `plugin_host.rs` | `plugin_runtime_host_flow` |

### Follow-up landed the same day (items 1–3)

- **Command router wired.** `turn_journal::process_session_turns` now reads a
  queued turn's message after persisting it: if it is `/name args` and
  `plugin_host::run_command` claims the name (or an alias), the contribution
  runs, its output is persisted as the assistant message, broadcast as
  `agent_event.text` + `done`, the turn is marked `completed`, and the model
  provider is never called. Unknown names stay ordinary messages. Verified by
  `plugin_command_route_flow` (asserts `ROUTED-OK:hello world` and **zero**
  provider requests); `plugin_status` commands now report `"routed": true`.
- **Sidecar knobs wired.** `plugins.sidecar.idleUnloadSeconds` (swept by the
  next call, no background thread), `maxSidecars` (coldest evicted),
  `maxRestartsPer10Min` (hard failures counted per plugin; budget exhaustion
  returns `PLUGIN_SIDECAR_DEGRADED` until reload) and `maxLineBytes` (enforced)
  are read alongside `enabled`, `nodePath` and `startTimeoutMs`. With
  `enabled: false`, a plugin that uses `run.import` is quarantined with
  `sidecar_disabled` at load time.
- **Changelog recorded** under `## [Unreleased]` in
  [`CHANGELOG.md`](../../CHANGELOG.md). **No version bump**: `package.json` and
  the changelog carry another agent's uncommitted work in the same worktree;
  the entry is additive and stays in `[Unreleased]` for the release owner.

### P6 — surfaces landed (2026-12-17, same day)

`plugin_surfaces.rs` (new) registers the four remaining contribution groups and
hands each to the domain that owns it. Registration is two-phase per manifest: a
single invalid contribution refuses the whole plugin's surfaces (tools already
registered stay registered) and is reported through `plugin_status`.

| Surface | Native consumer | Behaviour |
|---|---|---|
| `providers` | `core.rn::resolve_provider` via `sa_plugin_provider(id)` | when the configured profile is missing or has an empty `baseUrl`, the plugin recipe supplies it; credential still comes from `model-config.json`. **Static `headers` are stored and reported but not yet applied** by the native transport |
| `channels` | `daemon_exec::notify_gateway` | a channel enabled in `gateway-config.json` with an allowed target receives the notification summary through its `send` handler; reserved ids (`telegram`, `discord`, `slack`, `webhook`) and `permissions.net` are enforced |
| `http` | `core.rn::handle_request` via `sa_plugin_http(req)` | `/api/plugin/<id>/<path>` with longest-prefix matching; `operator` routes reuse the bearer gate, `public` routes are POST webhooks verified with `sha256=<hex hmac(timestamp.rawBody)>`, ±5 min replay window, 60 req/min rate guard, `maxBodyBytes` 413, and a `{status, body}` shaped reply. **Unsigned loopback is refused** because the request envelope carries no peer address — signatures are mandatory |
| `ui` | `GET /api/plugins/<id>/ui` via `sa_plugin_ui(id)` | returns declarative panels (`id`, `slot`, `title`, `view`) as data; no plugin code runs in a client |

Verified by `plugin_surfaces_flow`: provider recipe, channel allow-list + send,
operator route 401/200, unsigned webhook 401 then signed 202, one UI panel, and
`plugin_status.surfaces` counts.

### Follow-up: provider headers + inbound channel contract (same day, items 1–2)

- **Provider headers now reach the wire.** `sa_plugin_provider` returns
  `headerLines` built by `plugin_surfaces::header_lines` (CR/LF stripped,
  malformed names dropped, credential headers such as `authorization`,
  `x-api-key`, `x-goog-api-key`, `host` and `content-length` never overridable).
  `core.rn::resolve_provider` carries them as `provider.headerLines`,
  `sa_start_turn` maps them into `TurnRequest.provider_headers`, and
  `provider.rs` appends them to the request head. Asserted by
  `plugin_surfaces_flow` (`header_lines(...) == ["X-Plugin: 1"]`).
- **Inbound channel contract.** `channel_start` / `channel_stop` / `channel_poll`
  / `channel_normalize` / `channel_drain` implement the adapter lifecycle
  (`start`, `stop`, `poll`, `normalize`) through the sidecar. `channel_drain`
  normalizes polled payloads and appends them to
  `<workspace>/plugins/gateway-inbound.jsonl`; session routing is deliberately
  still the caller's job because the native Core has no gateway session router.
  Covered by `plugin_surfaces_flow` (start → poll → normalize → one queued line).

### Follow-up: inbound routing and the native poller (items 2–3)

- **`plugin_gateway.rs` (new)** turns a normalized inbound message into a real
  chat turn: a stable session id (`gateway-<channel>-<12 hex of sha256>`), a
  `sessions` row, an `accepted` row in `chat_turns`, then the standard
  `turn_journal::start_turn` pipeline — so provider resolution, compaction,
  plugin prompt slots, tool execution and event broadcasting all apply, and any
  client subscribed to that session sees the answer.
  `plugins.channels.routeInbound` (default `true`) controls whether a message is
  routed or only queued; a routing failure is appended to the queue file as an
  `error` record instead of being lost.
- **Poller.** `plugin_gateway::poll_enabled_channels(workspace)` drains every
  channel enabled in `gateway-config.json`; `ensure_poller()` installs exactly
  one background loop per process (`plugins.channels.pollIntervalMs`, default
  15 s, minimum 1 s), started from `plugin_host::reload` and inert when no
  channel is enabled.
- Verified by `plugin_gateway_route_flow`: the poller entry point drains the one
  enabled channel, the normalized `"hello gateway"` lands as a persisted `user`
  message in `gateway-gatechan-…`, and a second poll returns 0.

### Follow-up: replay dedupe, per-sender sessions, JSON credentials

- **Replay dedupe.** `plugin_gateway` keeps a bounded (256 ids per channel)
  cursor in `<workspace>/plugins/gateway-cursors.json`, keyed by the adapter's
  own id (`id`/`messageId`/`eventId`/`ts`) or, when it supplies none, a digest of
  the payload. A replayed message returns an empty session id and creates no
  turn. `reset_cursor(workspace, channel)` clears one channel.
- **Per-sender sessions.** `gateway_session_id(channel, workspace, sender)` scopes
  the session by sender when `plugins.channels.sessionPerSender` is on (default),
  producing `gateway-<channel>-<sender hash>-<scope hash>`; turning it off
  restores one transcript per channel. Sender identity comes from
  `senderId`/`from`/`user`/`author` in the normalized message.
- **Credentials stay in JSON.** `envKeys` is treated as a *name list*, not an
  environment read: `plugin_surfaces::provider_api_key` looks each declared name
  up under `plugins.config.<pluginId>` then `plugins.config.<providerId>`, and
  `sa_plugin_provider` returns it as `apiKey`. `core.rn` prefers the profile key
  and falls back to the recipe key. Nothing reads `process.env`, per the
  repository rule.

### Deliberate scope limits at this point

- `envKeys` are recorded and shown by `plugin_status` but not resolved by the
  native provider transport (credentials stay in `model-config.json`, matching
  the repository rule).
- Dedupe relies on the adapter supplying a stable id. A payload without one is
  keyed by its digest, so byte-level variations of "the same" message still
  create separate turns.
- The cursor file is per workspace and not pruned over time beyond the 256-id
  window; a long-lived channel keeps only recent replay protection.
- Sidecars are serialized by one host-wide mutex, so two sessions calling
  different plugins at the same moment queue rather than run concurrently.
- `release-fast` was relinked into an isolated target directory
  (`apps/superagent-core/target/plugin-runtime-verify/release-fast/superagent-core.exe`,
  26.9 MB, built 2026-12-17 13:38) because a running Core held the default
  output path open. That proves the release profile links with the runtime;
  the default `target/release-fast/superagent-core.exe` still holds the old
  build until it is stopped. No running Core or installed production binary
  was stopped or restarted.
- Slash-route matching is exact and first-token only: `/name` or `/name args`.
  Built-ins handled by the client never reach the Core; `/goal` and `/loop` are
  rewritten by `core.rn` before the journal sees them.
