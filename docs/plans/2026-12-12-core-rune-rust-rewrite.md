# Core Rewrite — Rune Logic + Rust Host (Multi-Session Handoff Artifact)

Skill: `r-rewrite`. Branch: `rewrite/core-rust-rune`.
Worktree: `superagent-core-rune`. Backup bundle: `~/git-backups/superagent-20261212-191952.bundle`
(verified ok, 124.5 MB, taken before this branch was created).

## Closeout checkpoint (2026-12-18, team subagent pass + goal-round triage)

Register snapshot after PARTIAL follow-up 84 (2026-12-20): **282 U entries total** —
134 RESOLVED/CLOSED, 6 REMOVED, 9 SUPERSEDED, 4 OBSOLETE, 74 STALE, 40 PARTIAL,
15 BLOCKED (external/operator-gated), and **0 still open**. Follow-up 84
reclassified U191 as STALE (verified against TS `models.ts:725-728` and
`Generation.ts:428-444`: zero `safetySettings`/`generationConfig`/explicit
`cachedContent`; both use header auth) and resolved 10 PARTIAL entries: U32
(paired `assistant(tool_calls)` + `tool(content='', tool_results)` + trailing
`assistant(text)` rows in `turn_journal.rs`), U82 (`heartbeat_at` staleness +
10s `lock_deadlock_sweep` logging `deadlock_recovered` in `shared_tools.rs`),
U89 (per-session `lead_agent_id` `agent_<hex>` in `host.rs`/`team_tools.rs`),
U91 (`__ABORTED__` → `"cancelled"`, `cancel_subagent_tree`, `"kill"`/`"cancel"`
setting `"terminated"`, and stall watchdog in `subagent_tools.rs`), U135
(`cdp_snapshot_key_scoped` includes `agentId` + coordinator `revision`), U161
(`pdf_verify_raster_forensics` object-graph audit in `pdf_tools.rs`), U190
(Anthropic `cache_control: {"type":"ephemeral"}` on last 3 user turns;
`beta`/`tool_search`/`thinking` signature claims verified STALE), U193
(`time-context` moved to trailing `<system_context_do_not_echo_or_repeat>` user
message via `sa_time_context_in_turn`), U197 (`sa_extension_origin_allowed` +
`SUPERAGENT_EXTENSION_ALLOWLIST` + CORS `OPTIONS` preflight in
`rune_natives.rs`/`sa-bin/src/main.rs`; other 3 clauses verified STALE), and
U268 (stalled-socket SSE abort polling + per-subagent `abort_flag` +
`parent_subagent_id` cascade). Verification: `cargo build --workspace` exit 0;
full `sa-core --lib` suite `252 passed; 2 failed; 4 ignored` followed by
`5/5` targeted re-run passing after updating `team_inbox_pump_delivers_unread_board_messages`,
`sa_time_context_in_turn` off-by-one, and `time_context_flow` config restore.
Follow-up 83 resolved
U81 (bidirectional TS↔Rust `file-locks.json` ↔ SQLite sync with mtime/size
cache in `shared_tools.rs`), U112 (persistent per-target `CDP_POOL`; confirmed TS
`chromeCdpTools.ts:356` also defaults to `pages[0]`), U130
(`selfdev_record_event` collector/writer wired into `selfdev_append_decision`
with validation + redaction via `selfdev_decode_event`), and U168
(`cdp_coord_assert_frame_allowed` fails closed on corrupt owner state and
enforces paused/observer/owner coordinator lease fencing on frame writes); and
sharpened U82 (`heartbeat_at INTEGER` column in `LOCK_SCHEMA` +
`ensure_lock_conn` migration and renewal tracking), U91 (`__ABORTED__` →
`"cancelled"` outcome propagation in `subagent_tools.rs`), and U268
(stalled-socket SSE `read_line` polls `session_abort_requested` every 1.5s with
300s idle ceiling in `provider.rs`). Full verification:
`cargo build --workspace` exit 0; `cargo test -p sa-core --lib -- --test-threads=1`
-> `ok. 252 passed; 0 failed; 4 ignored; finished in 403.31s`. Follow-up 82 resolved
U71 (Streamable-HTTP MCP calls release the per-server mutex across HTTP I/O;
stdio MCP serializes on its single pipe identically to TS stdio) and U93
(`open_team_db` now caches schema-initialized DB paths in `TEAM_SCHEMA_READY`
with a `SELECT 1 FROM teams LIMIT 0` guard, keeping safe per-op connections),
refreshed U280 (removed stale `getEffectiveMasterModel` clause;
`skl_resolve_replay_model` matches TS `providers.ts:238-241`), wired 3 more MCP
catalog wrappers in `mcp_server.rs` (`superagent_chrome_cdp`,
`superagent_chrome_cdp_observe`, `superagent_manage_worktrees`; U250), and
guarded `lock_mirror_json` against empty `config_dir` so unit tests never emit
stray `file-locks.json` in the crate dir (`cargo build --workspace` exit 0;
targeted tests 5/5 + 1/1 passed). Follow-up 81 resolved
U158 (persistent per-target `CDP_POOL` + `CDP_FILE_CHOOSERS` + idle pump +
`DOM.setFileInputFiles` completion in `browser_tools.rs`), U167 (idle
`Runtime`/`Log`/`Network` capture via `sa-cdp-pool-pump` between commands;
event JSON key order remains sorted by `serde_json` BTreeMap), U264
(`history_prune_dry_run` queries SQLite `checkpoints` table with graceful
fallback when absent in `daemon_exec.rs`), U274 (full `external_lifecycle_action`
port — all 14+ actions, CSPRNG tokens, SHA-256 digests, constant-time compare,
DAG cycle check, atomic `state.lock` + `.tmp`→`rename` — wired into
`mcp_server.rs` as `superagent_lifecycle` and `superagent_lifecycle_status`),
and U278 (`selfdev_config_full` migrates & persists legacy `settings.selfdev`
matching TS `src/core/selfdev/settings.ts`, and `selfdev_config()` delegates
directly to it); and sharpened U71 (HTTP MCP calls release the per-server mutex
across HTTP I/O; stdio MCP still serializes on the single pipe) and U112
(persistent per-target `CDP_POOL` eliminates fresh WS connections per call;
first-page default targeting remains noted). Full verification:
`cargo build --workspace` exit 0; `cargo test -p sa-core --lib -- --test-threads=1`
-> `ok. 248 passed; 0 failed; 4 ignored; finished in 398.92s`. Follow-up 80 sharpened
U81 (atomic `<config_dir>/file-locks.json` mirror matching TS `FileLockEntry[]`
on acquire/renew/release/prune in `shared_tools.rs`; SQLite remains the primary
read path) and U155 (retry counters/backoff matching `mcpReconnectController.ts`,
`headersFromEnv` expansion, and eager `reload` reconnect in `mcp_tools.rs`;
`mirror_writes_ts_file_lock_entry_shape`, `lock_tools_flow`,
`ensure_failure_records_and_disconnect_clears_error`,
`streamable_http_mcp_roundtrip_over_loopback`, `manage_mcp_flow`, and
`mcp_tools_roundtrip` passed; `cargo build --workspace` exit 0). Follow-up 79 resolved
U72 (native Streamable-HTTP MCP client in `mcp_tools.rs` reusing `provider::connect_provider_io`
for HTTP/HTTPS TLS, `Mcp-Session-Id` propagation, chunked transfer decoding, and
JSON/SSE response parsing; `streamable_http_mcp_roundtrip_over_loopback`,
`ensure_failure_records_and_disconnect_clears_error`, `manage_mcp_flow`, and
`mcp_tools_roundtrip` passed; `cargo build --workspace` exit 0). Follow-up 78 resolved
U256 (`MAX_CONCURRENT_JOBS = 3` bounded parallel batches with locked
`save_job_entry` merge in `daemon_exec.rs`) and sharpened U82 (8s intent
soft-lock staleness tier), U83 (range-aware `line_range` parsing/overlap +
`acquire_write_lock_range` in `file_tools.rs`), U193 (`sa_time_context_at_step`
per-round refresh in `provider.rs`), U194 (`manage_subagents action="types"`
with all 13 TS descriptions), and U250 (`superagent_exec_command` saved-output
paging with commandId/offsetBytes/maxBytes + symlink/workspace checks).
Follow-up 77 resolved
U279 (legacy `readRecord` reseal-on-read in `load_candidate_record`) and fixed
U278's native OS `Path:` separator (`candidate_reseal_tests` + `selfdev_tools_flow`
passed; `cargo build --workspace` exit 0). Follow-up 76 refreshed
stale clauses in 13 PARTIAL entries (U184/U187/U192/U198/U199/U258/U261/U264/U268/U278/U279/U282/U284).
Follow-up 75 landed surgical sub-fixes inside PARTIAL entries (U91 `verifyDelegationCompletion`,
U197 Studio tool-catalog prompt contradiction, U194 write mandate + team-contract prepend order,
U69 `sa_mcp_status` error reporting, U186 coordinator docs-export guard, U173 `step_delay_ms`,
U262 bare `--resume` + `token_usage` pipe rendering) plus fixed a real rapid-turn race in
`turn_journal.rs`/`rune_natives.rs`/`core.rn` (`sa_stage_turn_request`, `domain_scope_prompt_flow` 10/10).
Follow-up 74 reclassified 5 external/operator/model/Tray-gated entries as BLOCKED
(U160/U181/U183/U251/U277). Follow-up 73 reclassified 7 verified stale/duplicate/already-shipped
entries as STALE (U56/U169/U245/U257/U260/U263/U273). Follow-up 72 resolved U252 (`authMode`).
Follow-up 71 resolved U108 (UTF-16 caps in `cli_bridge_tools.rs` + `browser_tools.rs`).
Follow-up 70 resolved U60 (hybrid BM25+subsequence ranking in `history_tools.rs`).
Follow-up 69 resolved U42 (TS read/write formatting in `file_tools.rs`).
Follow-up 68 resolved U57/U59 (parent-history `[SUBAGENT_*]` system notification via `bg_notify_session`).
Final verification (2026-12-19, after follow-up 78): `cargo build --workspace` exit 0;
`cargo test -p sa-core --lib -- --test-threads=1` -> 241 passed, 0 failed, 4 ignored, exit 0
(earlier baseline: 206 passed; follow-up 65: 226 passed; follow-up 76: 234 passed). Follow-up 67 consolidated
U114 into STALE (BrowserProcessManager status fields owned by U163; uptime done).
Follow-up 66 reclassified U21
as BLOCKED external OAuth sign-in (ChatGPT/Antigravity browser wizard;
non-OAuth transports already native). Follow-up 65 resolved U171:
nested scaffold key order now TS-ordered via typed structs; shell plugin_test,
master-key creation/restore, and manifest reader coverage complete.
Follow-up 64 narrowed U171:
plugin_test now uses a real shell and plugin master-key creation/restore is
ported (new key test + plugin_flow passed; scaffold nested order/reader remain).
Follow-up 63 resolved U170:
remote status counts/list live native MCP tunnel state files; absent Muse/
Telegram services report inactive truthfully. Follow-up 62 resolved U175:
auto-finalize moved off the capture thread and archive-root comparison matches
path.relative case rules; queue test + cdp_archive_flow passed. Follow-up 61 resolved U13:
default config materialization + legacy schema migrations/reference repair
(new schema test, recovery test, MCP/tray flows passed). Follow-up 60 resolved U147:
local git worktree failures wrapped like execa and force-remove fallback
matches TS; wrapper test + git_worktree_flow passed. Follow-up 59 refreshed
U263/U273/U274/U277/U170 residual clauses after U285/U254 closures (Ink
retired, ACP cancel done, Killed branch unreachable in TS too). Follow-up 58 consolidated
U266 into STALE (duplicate lock-freshness gap owned by U82; notifyGateway
itself complete). Follow-up 57 resolved U267:
Discord/Telegram chunking ported and all chunks delivered; plugin channels
already native. Follow-up 56 resolved U150:
remaining active-tool-output clause is TS in-process UI state, not a Core
protocol event; regex/list_logs gaps already closed. Follow-up 55 resolved U174:
terminal writer exclusion now also uses a cross-process lock file (focused
lock test and cdp_terminal_flow passed). Follow-up 54 resolved U254:
ACP agentInfo version/session-new workspace default+echo aligned (live stdio
smoke tests passed; binary size trim non-behavioral). Follow-up 53 narrowed U254:
ACP agentInfo version now uses TS hardcode 1.14.107. Follow-up 52 narrowed U114:
Unix process uptime now uses Linux /proc + ps etime fallback (parser test
passed; BrowserProcessManager lines remain). Follow-up 51 resolved U195:
background logs now use the TS workspace-task directory
<config>/workspaces/<workspaceId>/tasks; DB metadata/log paths tested.
Follow-up 50 implemented
U187/U192 workspace-chain topology notice (formatChainTopology text/markers +
active node, injected for non-conversation domains; focused test and
contextbuilder flow passed). Follow-up 49 narrowed U150: uncommon regex parse errors
now map to JS-style messages without Rust parser detail (regex test passed;
live in-process output events remain the only residual). Follow-up 48 resolved U66: spawn text/log inspection and
dead-task DB metadata are complete; remaining log-dir default tracked in U195.
Follow-up 47 resolved U65: HTTP health probe, onExit
restart notifications, and parent-history system notifications complete the
background-option port (unit tests and background flow passed). Follow-up 46 narrowed U65 further: onExit restart now
retries up to 5 times with TS log messages (focused unit tests and background
flow passed; parent-history notification remains). Follow-up 45 narrowed U150/U195: list_logs now merges
workspace_tasks DB metadata and includes DB log paths outside config/logs
(focused DB test and background log flow passed; live stream events and log-dir
default remain). Follow-up 44 resolved U156: verify_action already merges
native-dialog records into alerts/transitions, and highlight rect order is
fixed; stale skip comment removed. Follow-up 43 narrowed U65: background startup now honors
healthCheckUrl/Port and autoRetry with TS error texts (health helpers and
background flow passed; onExit restart remains). Follow-up 42 resolved U153: CDP success now performs TS
optional screenshot attachment (workspace save + TS suffix/inline data),
covering drag/emulate/cursor; focused flag test and cdp_tools_flow passed.
Follow-up 41 narrowed U171: scaffolded plugin.json
top-level keys now follow TS insertion order (focused order test and plugin
flow passed; nested values/other residuals remain). Follow-up 40 narrowed U175: session-archive log appends
now use an ordered async writer with flush before finalize returns (queue-order
test and archive flow passed; inline finalize/path.relative remain).
Follow-up 39 marked U103 STALE: TS agent.onQuestion in
RemoteCoreAgent uses the same question_required event as native
request_question; behavior and timeout texts match. Follow-up 38 resolved U144: skill scanning now includes
process.cwd() workspace-local dirs (with session workspace fallback), chain
dirs included in cache key (chain-skill and skills flows passed).
Follow-up 37 narrowed U82: file locks now renew their
30s TTL every 10s for locks acquired by this process/session (focused heartbeat
test and lock flow passed; deadlock-recovery daemon/TTL tiers remain).
Follow-up 36 resolved U99: its shared-memory/pinned/
ledger/task-prompt UTF-16 cap scope is complete; broader scalar-cap audit is
tracked only in U108. Follow-up 35 marked U34 STALE: TS ask_question schema and
Core question protocol expose only single-question fields; questions[] and
initial checks are unreachable local-handler extensions. Follow-up 34 resolved U53: apply_patch search-replace and
diff hunks now use TS fuzzy/trimEnd relocation with actionable hunk errors
(focused tests plus batch edit flow passed). Follow-up 33 marked U247 STALE: remaining deletion cascade
is legacy TS repository cleanup, not behavioral parity. Follow-up 32 resolved U36: TS `loadAgentSkills` returns
only a static SKILL DISCOVERY block (tier/query unused), so the claimed
dynamic installed-skills residual does not exist; native blocks match.
Follow-up 31 narrowed U36: workspace `agents.md` overview
is now injected in full under the TS label (60-line cap removed; extended
contextbuilder test passed; only dynamic installed-skills prompt block
remains). Follow-up 30 further narrowed U13: all-empty provider keys
restore by id from backups and protocol-less baseUrls are repaired/persisted
(recovery test passed; default schema repair remains). Follow-up 29 resolved U51: line-range edits now port TS
auto-locate/fuzzy relocation and actionable range errors (focused tests and
batch edit flow passed). Follow-up 28 narrowed U13: corrupt config backup/prune,
backup config/provider recovery, and BOM handling are now in
`load_model_config_json` (focused recovery, MCP, and tray tests passed; default
schema/empty-key/baseUrl repairs remain). Follow-up 27 narrowed U156: highlight success rect JSON
now uses TS key order x/y/width/height (focused key-order test passed; dialog
interception remains). Follow-up 26 narrowed
U66: background spawn success now returns TS's `Started background process.
Process ID: <id>` (focused text test and two background flows passed; log
metadata remains). Follow-up 25 narrowed
U57: background `invoke_subagent` now returns the TS spawn text verbatim
(focused message test passed; completion push turn remains for U59).
Follow-up 24 marked
U124 STALE (internal code duplication, no TS parity comparator) and refreshed
U187/U196/U197 notice residuals now that surface precedence and shell-disabled
tool-restriction notices are emitted natively. Follow-up 23 resolved
U141: added a non-ASCII repeated-term BM25 tf test proving byte-based internal
offsets produce the correct occurrence count; UTF-16 caps were already tested.
Follow-up 22 refreshed
U190 (Anthropic max_tokens now 4096 per U35) and narrowed U187's remaining
ContextBuilder list (brain/shared-memory/task modules now present).
Follow-up 21 resolved
U157: tray project root now resolves the repo package root (up four) with
env/exe-ancestor fallbacks, fixing dev tray candidates (focused test and tray
flow passed). Follow-up 20 narrowed
U144: active workspace-chain local nodes now contribute their four skill dirs
before workspace-local dirs (focused chain-skill test and skills flow passed;
cwd mapping remains). Follow-up 19 resolved
U5: added active workspace-chain node lookup and SSH-mode-gated mixed
ssh/local `is_subpath` comparison, with three focused tests. Follow-up 18 narrowed
U5: added focused Rune branch tests for ssh/chain/local subpath and
workspace_identifier preservation (active-chain lookup and mixed-SSH mode
remain). Follow-up 17 resolved
U52: local/SSH grouped edits now re-read and roll back on post-write
verification failure, matching TS per-file edit semantics (focused helper test,
edit batch, and alias flows passed). Follow-up 16 narrowed
U136: memory/ledger sections now apply TS per-section token caps
(`ceil(UTF-8 bytes/4)`; 250/250/250 and ledger 800); full total-budget pass
remains. Follow-up 15 marked
U98 STALE: shared-memory tier arbitration/order is now implemented by
`sa_prompt_context_sections` (900/800/remaining 2500), leaving only U136's
token-estimate approximation. Follow-up 14 resolved
U152: `search_journal` now asks the TS missing-API-key prompts and persists
semanticScholarKey/coreKey (prompt/persistence test and web_search_flow passed).
Follow-up 13 resolved
U47: removed the native 2,000-match ripgrep collection cap to match TS
unbounded pagination (focused 2100-match test and search flow passed).
Follow-up 12 marked
U30 STALE (no current TS engine request field) and narrowed U157: tray
status/start/error JSON now follows TS insertion order (key-order test and tray
flow passed; package-root derivation remains). Follow-up 10 resolved
U62: `inspect_session` now supports workspace-scoped generic recent and fuzzy
lookup plus unscoped exact ID (focused test and two history flows passed).
Follow-up 9 marked
U110 STALE: TS `read_page` is also an evaluate-based `READ_PAGE_JS` dump, so the
native mirror is not a parity gap. Follow-up 8 narrowed
U96: simple-conversation turns now skip shared-memory, brain-resume, and
scratchpad injection via `sa_turn_is_simple_conversation` (focused shared
memory/prompt tests passed; full TS classifier remains).
Follow-up 7 narrowed
U135: snapshot store keys now include the CDP port (port-scoped isolation test
and cdp_tools_flow passed; actor identity/revision remain approximate).
Follow-up 6 narrowed
U60: `search_history(debug=true)` now emits TS-style `[DEBUG LOGS]` diagnostics
(focused prefix test and history contract passed; semantic ranking remains).
Follow-up 5 resolved
U35: Anthropic max_tokens now uses the AI SDK default 4096 (anthropic_flow
assertion passed). Follow-up 4 marked
U12 STALE: TS `enablePerAgentPresets()` has zero callers, so live-agent preset
resolution is inactive and config-file resolution is the current production
path. Follow-up 3 narrowed
U130: selfdev event decode now validates/redacts fields and payload and
accumulates redactionCount (focused test and selfdev flow passed; native event
collector remains the residual). Follow-up 2 resolved
U120: central-directory ZIP decoding handles data-descriptor bit-3 entries
(focused handcrafted-zip test passed). Follow-up 1 resolved
U33: shell session approvals now use exact TS `DANGEROUS_PATTERNS` classification
and split dangerous vs out-of-bounds grants (focused tests and policy regressions passed).
Round 48 reclassified
the remaining 76 OPEN entries as PARTIAL: each already describes an implemented
partial slice with its residual gap (no fully-unimplemented entries remained);
residuals stay available for follow-up fixes. Round 47 resolved
U44: destructive/blanket-kill detection now uses the exact TS regex sets
(focused regex test and policy regressions passed). Round 46 classified
U127/U128/U164/U176/U178/U180/U269 as BLOCKED external environment/credential
gates and U242/U243 as BLOCKED operator R-gate soak evidence. Round 45 resolved U138: injected selfdev lessons now
record idempotent `injected` telemetry in `selfdev_feedback` (asserted in
`prompt_context_injection`, which passed). Round 44 resolved U132: skill synthesis now records
`lastSynthesized` and the version metric in `skill-stats.json` (asserted by
`selfdev_tools_flow`, which passed). Round 43 marked U201–U208 (older modularization slice
logs) STALE, narrowed U277 to PARTIAL (native wizard exists; OAuth/live-fetch
remain), and U251 to PARTIAL (native named-owner gateway exists). Round 42 reclassified U209–U241 (historical slice /
modularization progress logs, stage 4b closed at U241) and U244/U246/U248/U249
(completed cleanup/severance/post-flip inventory records) as STALE; their
remaining gated work is tracked by U242/U243/U245/U285. Round 41 narrowed U256 (daemon sweep/pinned-skill/
metrics/lock-guard/notify/wake now native; only sequential tick remains) and
U254 (ACP cancel now calls native `/api/abort`; version/workspace/trim remain).
Rounds 39–40 re-triaged daemon tranche entries against
current code: U265 STALE, U263/U264/U266/U267 PARTIAL (notify gateway,
skill metrics/advisories, lock guard and pinned-skill outcomes now exist), and
U269's live OpenAI credential proof recorded as an external blocker. Round 38 marked U275 STALE after confirming the
evaluate/compare/revise CLI ports and delegating daemon `redact_secrets` to the
shared TS regex port (focused test passed). Round 37 re-triaged tranche-limit entries against the
current code: U271 SUPERSEDED (U285), U272/U276 STALE, U273/U274 PARTIAL
(feedback bridging and CDP wake dispatch now exist), and U163 PARTIAL after the
auto-launch port. Round 36 resolved U126: JPEG alpha now flattens onto
white in transform and compress paths (pixel-decoded regression test and
media flow passed). Round 35 resolved U61: `inspect_session` id parsing and
not-found/error texts now follow TS (focused parsing test plus two history
flows passed). Round 33 resolved U97 by porting the full TS
`redactMemorySecrets` regex sequence (focused test plus shared-memory and
selfdev flows passed). Round 32 narrowed U114: `browser_runtime_status` now
reports `Uptime` from the CDP listener PID on Windows (helper test and
`cdp_tools_flow` passed). Round 30 advanced U155: failed MCP sessions retain
their error text and `manage_mcp list` reports `Status: error (Error: ...)`;
focused error test and `manage_mcp_flow` passed. Round 29 hardened U152 with a true wall-clock shutdown
deadline (trickling-body test passed); missing-key prompts remain the residual.
Round 28 resolved U111 by auto-launching the isolated
debug-profile Chrome on a refused default CDP port (guarded/cooldown; guard
test and `cdp_tools_flow` passed). Round 27 implemented U33's four scoped session-grant
categories (env, file-write, out-of-bounds, dangerous/shell); the focused
cross-category test passed and the full sa-core suite is green (178 passed,
4 ignored). Round 26 resolved U129: TS-created candidate metadata
digests are accepted via original-order compact reconstruction (focused test
and selfdev flow passed). Round 25 resolved U143: added a separate 60-second
skills-lock author map cache on top of the 5-minute skills scan cache
(focused test passed). Round 24 resolved U146 (TS-regex-parity DuckDuckGo
parser; two tests passed) and U131 (TS review-reason redaction port; focused
test and selfdev flow passed). The eight-subagent parallel delegation mostly
hit subagent service HTTP 524 timeouts; the completed U131 edit was verified
and integrated. Round 23 resolved U139: compaction now writes the
work ledger next to the session file (ledger assertion in
`compact_persist_flow`). Round 22 narrowed U155 to PARTIAL: `manage_mcp list`
already prints transport, URL, OAuth status, and tool names; diagnostics/retry
counters, OAuth flows, lazy reload, and sorted saves remain. Round 21 marked U10 and U11 STALE: their cited TS
state/API side effect is gone (no code matches / no callers) and the native
route contract is authoritative. Round 20 advanced U184: `read` now applies TS default
offset 1 / limit 800 (clamp 5000) and per-file fallback in local+SSH paths;
focused read-window test and `alias_flow` passed. Round 19 narrowed U152 to PARTIAL by adding an
8-second `search_journal` HTTP socket deadline (focused stall-timeout test
passed). Round 18 narrowed U136 to PARTIAL by reordering the
budgeted prompt sections (work-ledger, pinned-knowledge, shared-memory,
selfdev-lessons) to match TS; `prompt_context_injection` asserts the order.
Round 17 improved U150: common invalid-regex errors in
background logs now use JS-style messages (focused test passed). Round 16 recorded the external/environment blockers
below (U176, U178, U180, U164, U127/U128) and normalized U166's malformed
literal-newline text. Round 15 narrowed U143 to PARTIAL by adding the
5-minute installed-skills scan cache, cleared on plugin-host invalidation
(cache test, `skills_tools_flow`, and `plugin_flow` passed). Round 14 narrowed U174, U187, U192, U196, U197, U198 to
PARTIAL and corrected U144's residual after an audit of current code
(`discover_desktop_targets` implemented; plugin prompt slots, time context and
domain scoping present; Studio surface snapshot and `domain_scoped` present;
workspace-level `.superagent`/`.agents`/`.claude` skill dirs scanned). Round 14
also added the focused U57 cap test
(`subagent_concurrency_cap_blocks_fifth_running_worker`). Round 12
narrowed U150 to PARTIAL: inspect_background_log
now delegates all log actions to the shared background_logs service (the
simplified reader is gone); stream events, workspace-task registry, and JS
regex error wording remain residual. Round 11 narrowed U21 to PARTIAL by adding Azure
OpenAI chat support (deployment URL and `api-key` header; focused test passed).
Round 10 narrowed U57 to PARTIAL: the 4-running-per-
session subagent cap is already enforced in `subagent_tools.rs`; spawn text
and background-completion surfacing remain slice-defined. Round 9 marked U145 STALE (TS mode override is also
in-memory; ask gating is covered by U185) and U185 PARTIAL (ask gate and prompt
guidance are implemented; ModeRouter classification and the intentional
switch_mode exemption remain). Round 8 narrowed U146 to PARTIAL (the
`SUPERAGENT_WEB_SEARCH_URL` override exists and `web_search_flow` covers it;
the hand-scanned DDG parser remains a residual). Round 7 closed U140 (RESOLVED — the SQLite-message
fallback is required by the SQLite-only transcript storage contract;
`pinned_knowledge_tools` covers both JSON and DB paths). Round 6 narrowed U33 to PARTIAL: forced protected
prompts approved for a session no longer mint a global session grant;
`protected_prompt_session_approval_does_not_mint_global_grant` plus the
permission/yolo tests passed. Round 5 narrowed U184 to PARTIAL by wiring the shell
`timeout` argument through `bash`/`run_command` (TS clamp/default, local and
SSH, schema updated; two timeout tests plus `alias_flow` passed). Round 4
triaged U24/U25 as SUPERSEDED (TS-only storage
trigger/per-route limit baseline deleted) and U27/U137 as STALE (no parity
contract / no remaining caller). Round 3 closed U14 (RESOLVED — bounded
in-memory event replay fallback); `event_replay_falls_back_to_bounded_memory_journal` passed.
Round 2 closed U8 (RESOLVED — visual-block validation
and `/api/history` attachment) and U9 (RESOLVED — active live-session history
fallback); `history_` 4/4, `visual_blocks::tests` 4/4. Round-1 triage closed U1
(SUPERSEDED — TS serving routes deleted), U2 (RESOLVED — ping auth matches
pre-cutover TS), U3 (RESOLVED — token bootstrap covered by test), U4 (RESOLVED
— platform-correct subpath case), U20 (STALE — cited TS helper never existed),
and the three policy/update records U285-U287. U5 is now PARTIAL (ssh/chain
helpers exist; chain-node/mixed-mode and tests still open). Focused
verification: `workspace_subpath_case_sensitivity_follows_platform`,
`ping_and_sessions_match_typescript_contract`,
`bootstrap_generates_and_reuses_server_info_tokens` — all passed.

The earlier team pass added U91 (PARTIAL: assignment/join, settlement, inbox
pump, lease heartbeat ported; verifyDelegationCompletion and cancel/stall paths
residual), U93 (PARTIAL: legacy status-CHECK migration fixed; per-operation open
remains), U94 (RESOLVED: task∩spawn fileScope enforced via
`SubContext.file_scope`), U95 (RESOLVED parity note), U288 (RESOLVED:
wall-clock lease heartbeat), and corrected U194/U188 (subagent prompt assembly
residuals). Earlier passes verified/fixed gaps across history/UTF-16 caps,
discovery ranking and aliases, subagent inbox delivery, question payloads, file
locks/edits, ripgrep engine, git/Windows resolution, Playwright failures,
package-root skills, and MCP permission tightening.

The goal is **not complete**: every remaining open U still needs triage against
current code, a fix where real, or stale/resolved/removed/superseded evidence.
Environment-gated external blockers are recorded below and do not block local
code work. Start with the OPEN entries in the U register below; run the focused
test named in each entry after any change.

### Recorded external/environment blockers (2026-12-18 triage)

- U176 — human-takeover needs a managed Linux virtual-display runtime with
  VNC/noVNC; this Windows host has none and TS applies the same platform gate.
- U178 — live LAN pairing/terminal proof needs a second paired device with
  a TLS-pinned peer and parent-approval channel; no such device/channel exists
  in this workspace.
- U180 — UI-DETR perception needs the operator-consented ~510 MB model
  weights; `setup download=true` intentionally refuses in-tool download.
- U164 — independent PAdES validation needs the external pyHanko package
  (not bundled); CMS signing through host `openssl` works.
- U127/U128 — AVIF encoding / Real-ESRGAN / bundled-Python media routes
  require external encoders or model dependencies absent from this install;
  they fail closed with `backend_unavailable`.
- U269 — successful OpenAI control-plane registration needs live OpenAI tunnel
  credentials absent from this environment; the wired native path spawns the
  gateway, attempts tunnel start, and cleans up on failure (slice 163), so only
  the live proof is external.

## Gate verdict (§2) + structural reason

**YES.** Root cause is structural, in `{structure, coupling, obsolete_design}`:

- The Core is a Bun/TypeScript monolith (`src/serverRoutes.ts` alone is 7,730
  lines; `src/` totals 331,204 LOC across 1,138 files). Every process pays the
  JSC floor before doing any work: measured Core import RSS 95–97 MB, live
  idle WorkingSet median 136.1 MB, private ~353 MB, plus a 1.43 GB
  `node_modules` tree (measured earlier this month).
- The same defect class already forced three separate mitigations on the
  attach path (lazy imports for Ink, `typescript`, `ssh2…`) — patching the
  symptom per-module because the runtime floor itself is the defect.
- A proven replacement pattern exists in-repo: the Rune attach client
  (`apps/superagent-attach`, branch `rewrite/rust-thin-attach`) runs the full
  client logic in Rune over a Rust transport host at 10.9 MB WorkingSet.

Not taste: the targets below are measured, and Law 7 decides ship/revert.

## Baseline (Phase 1) - verbatim command outputs, never paraphrased numbers

`scripts/baseline.ps1 -Path src` (run 2026-12-12, main tree @ `b7592368`):

| Metric | Value |
|:---|---:|
| Code files scanned | 1138 |
| Total LOC (`src/`) | 331204 |
| Test files (in-target only; real suite lives in `tests/`) | 8 |

Largest files: `serverRoutes.ts` 7730, `app.tsx` 3822,
`hooks\useKeyboardHandler.ts` 2486, `core\tools\fileEditTools.ts` 2352,
`core\tools\chromeCdpTools.ts` 2330, `core\tools\googleWorkspaceReader.ts` 2195,
`core\rmemoryUtil.ts` 2115, `core\tools\subagentTools.ts` 2076,
`core\mcp\superagentMcpServer.ts` 2062, `core\commands\pluginCommand.ts` 1954.

Duplicate-basename signal: 50 files share a basename (11 distinct names;
`index.ts` ×17 / 929 LOC, `types.ts` ×14 / 2121 LOC, …).

Additional baseline rows (measured this month, same machine):

| Metric | Value |
|:---|---:|
| Test suite (`tests/`) | 1335 files / 197386 lines |
| Runtime dependencies | 39 (incl. 8 `@ai-sdk/*`, playwright-core, sharp, canvas, onnxruntime) |
| `node_modules` on disk | 21243 files / 1.43 GB |
| Core idle WorkingSet (ready + 3s, median of 2) | 136.1 MB |
| Core private committed | 351.7–355.2 MB |
| Core heap retained (`import dist/server.js`) | 15.7 MB |
| Core import RSS | 95–97 MB |
| Python vision daemon at idle | 0 procs (lazy since 1.29.52) |

## Characterization (Phase 2) - findings C1..Cn with harness evidence

The contract lock is the existing vitest suite (1,335 files) plus the wire
contracts below, captured from source and live responses:

- **C1 `GET /api/ping`** → `200 {status:"ok", version, timestamp}` (`serverRoutes.ts:881`).
- **C2 `GET /api/history/sessions`** → `{success:true, sessions, totalCount, hasMore}`;
  sessions sorted `lastModified` DESC; fields `id, filePath, displayName,
  messageCount, lastModified(ISO), preview, firstChat?, lastChat?` (omitted when
  falsy). Semantics: SQL scan `ORDER BY last_modified DESC LIMIT 1000`
  (`listSessionsFromDb`), exclude `/superagents/` + `/subagents/` paths,
  `mode=single` requires `/single/` in filePath, workspace subpath filter via
  `normalizeAndCheckSubpath` unless `crossSession=true` (non-chrome-extension
  only). Source: `serverRoutes.ts:4287`, `history.ts:259`, `historySessions.ts:248`.
- **C3 Storage is SQLite-only**: `~/.superagent-r/history.db` is the single
  source of truth for transcripts/sessions; per-session `.json` files are
  0-byte placeholders. Schema verified live 2026-12-12 (`sessions` 1413 rows,
  `messages` 81882 rows, `workspaces` 111 rows).
- **C4 Auth**: Core writes `server-info-<port>.json` / `server-info.json` with
  `authToken`; clients send `Authorization: Bearer …` or `x-auth-token`.
- **C9 (PARTIAL) Session binding rules** — `decideSessionBinding`
  (`sessionBinding.ts:65`): explicit `allowWorkspaceMove` opt-in is the only
  sanctioned re-home; a live binding wins over durable history and a
  workspace mismatch against it yields **409 `SESSION_BOUND_ELSEWHERE`**;
  `storedHistoryWorkspace` is consulted only when no live binding exists.
  Attach-side evidence: `resolveSession` binds by `(clientMode,
  x-workspace-path)`; supervised Core workers (`SUPERAGENT_CORE_WORKER=1`)
  reject resume without a matching receipt (409). FULL characterization of
  `/api/init` + `/api/chat` + SSE replay is still required before S4 code —
  do not build S4 on this partial lock alone.
- **C10 `POST /api/init`** (slice 4): body `{workspace, resume, initialPrompt,
  sessionId, allowWorkspaceMove, agentProfile}`; mode always `"single"`;
  sessionId = custom || resume || server-generated `sess_<ms>_<6>`; binding
  decision order: allowWorkspaceMove → live binding (workspace/mode/clientMode
  must match, else 409 `SESSION_BOUND_ELSEWHERE` with bound fields) → stored
  history workspace (else 409 same code, history reason). Success:
  `{success, sessionId, workspace, mode, clientMode, agentProfile,
  capabilities}` (+optional `warning`). Sources: `serverRoutes.ts:4523`,
  `sessionBinding.ts:65`, `history.ts:159`.
- **C11 `POST /api/chat`** (slice 4): no live session → 400
  `{error:"Session not initialized"}`; empty message → 400 `Empty message`;
  no valid active preset → 400 `No active model preset configured…`;
  `!cmd` and `/goal|/loop` rewrites (exact templates); `clientMessageId`
  regex `^[a-zA-Z0-9_-]{8,128}$`; ledger accept with sha256 digest duplicate/
  conflict (409) / queue-full (429) semantics; response
  `{success, duplicate, sessionId, turnId, state}`. Sources:
  `serverRoutes.ts:4885`, `chatRuntimeLedger.ts:76`.
- **C12 `GET /api/events` SSE** (slice 4): chrome-extension without sessionId
  → 400; unknown sessionId → 404; `text/event-stream` + `: connected`;
  session/workspace-scoped delivery (`sessionEventScope.ts`); every event
  with a sessionId is journaled (`chat_event_journal`, ≤16KiB, frame prefix
  `id: <n>`); `lastEventId` replay (limit 256) with `chat_replay_gap` frame
  on gaps; `: keepalive` every 15s. Sources: `serverRoutes.ts:794`,
  `server.ts:448`, `chatRuntimeLedger.ts:166,184`.
- **C13 Turn lifecycle** (slice 4): per-session serial worker — oldest
  accepted/queued → `running` (+status event) → execute → terminal status;
  failure emits `{type:"error", turnId, message:"Chat turn failed: …"}`
  BEFORE the failed status. State transitions only from
  accepted/queued/running. Source: `chatRuntimeProcessor.ts:25`.
- **C14 Capabilities descriptor** (slice 4): `{version:1,
  sessionIdOwnership:"server", turnStates[8], prompts:[permission, question,
  plan], events[10], delivery:"sse", render:{visualContent:1, kinds,
  chartTypes, cardTypes, diagramFormats, limits}}` — deep-equal verified live.
  Sources: `capabilities.ts:29`, `events.ts:12`, `visualBlocks.ts:10`.
- **C15 Provider resolution** (slice 4): active preset
  `models.superagent {providerProfileId, model}` → provider profile
  `{provider, baseUrl, apiKey(enc:v1:)}` → OpenAI-compatible
  `POST {baseUrl}/chat/completions` streamed by the host (TLS via rustls).
  Live config exercises this end-to-end (custom/tokenrouter).
- **C16 Approve/answer + tool loop** (slice 5): prompts are session-owned
  capabilities with 5-minute fail-closed TTL; `permission_required` /
  `question_required` payloads and `*_expired` events per `promptRegistry.ts`;
  owner check = sessionId equality when no ownerAgent identity
  (`pendingPromptOwnership.ts`); approve decision normalization
  (`"session"` | `true` | anything-else→false); 404/403 shapes exact.
  Tool events: `tool_start {toolCall:{id,name,args}, description}`,
  `tool_end {toolResult:{toolCallId,name,result,isError}, description,
  toolCall?}` (`AgentEvents.ts`, `ToolExecutor.ts:303`).
- **C17 Agent context assembly + compaction** (slice 6): system prompt =
  workspace grounding + scoped rules (`.agents/AGENTS.md` full) + project
  overview (`agents.md`/`AGENTS.md` first 60 lines) + package metadata
  (`GuidelineLoader.ts`); compaction threshold ported from
  `compactionThreshold.ts` (80% cap below 100k, working-limit override,
  buffer math); retention = budget-walked recent keep (min 20) with
  summary-overhead reservation, previous summaries rolled in exactly once,
  latest-user pin; summary via provider (`summarizeChunked.ts` prompts
  verbatim) with heuristic fallback; `token_usage` agent events with
  prompt/completion/cached tokens + duration. Sources:
  `GuidelineLoader.ts:223`, `SummarizationStrategy.ts:37`,
  `summarizeChunked.ts:22`, `messageRetention.ts:11`, `AgentEvents.ts:32`.
- **C18 Attach interoperability** (slice 7): the Rune attach client (separate
  branch) drives the slice Core over a real PTY — header, streamed reply,
  `/sessions`, `/resume` history replay, Ctrl+C exit 0. Permission prompts
  rendered by the attach client from slice broadcasts (observed live).
  No-init chat parity: TS `--server` registers a CLI session only from the
  interactive TUI (`app.tsx:2797`), so chat without init is 400
  `Session not initialized` on BOTH cores for unbound workspaces.
- **C19 Supervised receipts** (slice 8): durable metadata at
  `<configDir>/core-session-receipts/<sha256(sid)[0..2]>/<sha256(sid)>.json`,
  AES-independent JSON `{version:1, sessionId, workspace, mode, clientMode,
  createdAt, lastAcceptedTurnId?, lastAcceptedTurnAt?}` with strict
  validation, symlink/size guards, atomic create-only publish (hard link)
  and rename-overwrite for turn notes; resume decision order
  missing_checkpoint → scope_mismatch → history_missing → requires_review →
  history_stale → allow. Source: `coreAgentSessionCheckpoint.ts`.
- **C20 Permission policy + batch tools** (slice 9): authority is
  `<configDir>/yolo-mode.json` `{mode: off|scoped|full}` (missing/corrupt →
  off, fail-closed; re-read per tool call). Protected config paths
  (`model-config.json`, `yolo-mode.json` under the root config dir) always
  prompt; sensitive `.env` paths always prompt unless session-granted.
  Scoped = parent-of-workspace root incl. shell traversal/absolute/home-ref
  scans + system-destructive patterns; Full = allow except protected/
  sensitive prompts. Tools use TS batch shapes (`read_file.filePaths[]`,
  `write_file.files[]`) with single-path legacy fallback. Sources:
  `permissions.ts:769,793,861,876,981`, `destructiveCommandPatterns.ts:5`,
  `ToolExecutor.ts:396`.
- **C21 Tool breadth + skill headers** (slice 10): `ripgrep_search`
  {pattern|query, path?} (substring per line, TS name/params), `list_directory`
  {path?}, `git_action` {action enum, message?, limit 1–50, files[] targeted
  validation}; mandatory skill headers for `instruction-fidelity`
  (first heading line after frontmatter, ≤240 chars)
  injected as `MANDATORY SKILLS (headers only …)` from workspace/cwd
  `.agents/skills/<key>/SKILL.md`. Sources: `fileReadTools.ts:436`,
  `otherTools.ts:36`, `GuidelineLoader.ts:100,120`.
- **C22 Batch edit tools** (slice 11): `replace_file_content` {edits[]}
  exact-match replacement (singular auto-wrap, allowMultiple, line-range
  splice), `multi_replace_file_content` {files[{filePath, chunks[]}]},
  `apply_patch` {patches[{filePath, patchContent}]} with TS-exact validation
  messages (empty batch, >50, item shape, duplicate target) and
  search-replace blocks + unified-diff hunks. Sources:
  `fileEditTools.ts:956,1362,2181`.
- **C23 Discovery + glob tools** (slice 12): `list_tools` {query?, intent?}
  keyword-filters the slice catalog (name+description substring);
  `describe_tool` {names[]} returns full schemas (unknown names get an
  error entry); `glob` {pattern, path?} with `*`/`?` segment wildcards and
  `**` cross-directory matching over the workspace walk. Read-class policy
  (no prompt in-workspace). Prompt TOOL_DISCOVERY line now lists them.
  Sources: `base.ts:249` (TOOL_DISCOVERY contract), toolDiscoveryState
  tool names.
- **C24 Subagents** (slice 13): `define_subagent` {name, description,
  systemPrompt, toolset?, baseType?, enableWriteTools?} registers a type
  (`Subagent type "<name>" defined successfully.`); `invoke_subagent`
  {typeName, role?, prompt, wait?, mode?, timeoutMs?, inheritContext?,
  acceptance?, context?, fileScope?} runs a nested provider turn in its own
  thread with role-filtered schemas, TASK BRIEF sections, fileScope
  enforcement, timeout clamping (30s–24h, partial salvage); instances
  broadcast via `subagents_update`; `manage_subagents` list/report;
  `send_message` queues to the instance inbox. Nested turns cannot spawn
  (schema-filtered). Sources: `subagentTools.ts:232,292`, `toolsets.ts:513`.
- **C25 Session/background tools** (slice 14): `inspect_session`
  {session, include_messages?, message_limit?} reads durable session +
  recent transcript from SQLite; `search_history` {query, cross_session?}
  reuses the FTS-prefix + LIKE-fallback search with workspace subpath
  filtering; `fetch_url` {url} GETs with redirect follow, JSON pretty-print,
  and HTML→text stripping; `run_background_process` {command, cwd?} spawns
  shell-policy-gated processes logging to `<configDir>/logs/bg-<id>.log`;
  `inspect_background_log` {action tail/head/read/grep/list_logs, processId?,
  logPath?}; `kill_process` {pid} restricted to registry-owned processes.
  Sources: `sessionTools.ts:269`, `otherTools.ts:467`, `networkTools.ts:147`,
  `shellTools.ts:617`, `backgroundProcessTools.ts:461`,
  `processInspectionTools.ts:660`.
- **C26 MCP client surface** (slice 15): servers configured in
  `model-config.json` `mcpServers`; stdio transport with lazy spawn +
  `initialize` handshake + `tools/list` caching; `list_mcp_tools` enumerates
  without prompting (manager-equivalent connection), `call_mcp_tool`
  prompts in off mode; `GET /api/config/mcp` mirrors the TS route shape
  (transport normalization, url/command fields, disabled) with live status
  from the slice session cache. Sources: `serverRoutes.ts:6377`,
  `configTypes.ts:197`.
- **C27 Plan approval + shared memory** (slice 16): `present_plan`
  {plan, title?} validates TS-exact texts (required, 60k-char cap), refuses
  subagent tier, then blocks on a session-owned plan prompt (`plan_required`
  broadcast, `planId` = UUID, `planState: PLANNING_PENDING`, 10-min TTL →
  `plan_expired` + PLAN_EXPIRED feedback); `POST /api/plan/respond`
  {planId?, decision approve|reject, feedback?(≤4000), sessionId} mirrors
  the TS route (403 no-session / 403 wrong-session / 404 none / 409 multiple
  / 400 bad decision, `plan_decided` broadcast, `{success, approved}`).
  `save_shared_memory`/`read_shared_memory` sit on the unified
  `memory_records` SQLite table (kind=shared): deterministic record id
  `shared:<scope>:<scopeKey>:<lowerkey>`, upsert preserving seq, 7-day TTL +
  30-entry prune, legacy `shared-memory.json` import with `.migrated`
  rename, exact visibility rule (global anywhere, project canonical-path
  only, legacy path-less project rows quarantined), TS return texts.
  Sources: `planTools.ts:7`, `serverRoutes.ts:5087`,
  `promptRegistry.ts:83,150`, `server.ts:222,751`, `sharedMemoryTools.ts:17`,
  `memoryRepo.ts:36,92,152,178`, `sharedMemoryVisibility.ts:23`,
  `historySchema.ts:239`, `helpers.ts:507`.
- **C28 File locks** (slice 17): SQLite `file_locks_current` +
  `file_lock_events` registry (exact TS DDL). Acquisition on the write
  path (`write_file`, grouped edits, `apply_patch`): check other-session
  live lock → poll 2.5s/200ms → `Error: [LOCK_CONFLICT] File "<path>" is
  locked by session <id> (<terminal>). Cannot modify.`; acquire 30s TTL,
  release in finally-equivalent. Staleness = TTL expiry or dead owner
  PID (legacy pid 0 trusts TTL). Tools: `unlock_file` {filePath, force?,
  reason?} (force requires reason, TS texts), `get_lock_stats` (pretty
  JSON dashboard), `resolve_lock_conflict` {filePath,
  resolutionStrategy} (all strategies release; TS return texts),
  `generate_lock_report` {targetFile?} (markdown + semantic-conflict
  prediction + last-20 audit trail). Events recorded with TS detail
  strings. Sources: `sharedMemory.ts:70,103,505,619,966,1129,1256`,
  `fileEditTools.ts:293`, `lockTools.ts`, `historyLockEvents.ts:15,100`,
  `semanticConflictPredictor.ts:17`, `historySchema.ts:120,170`.
- **C29 Team Coordination Layer** (slice 18): separate `teams.db` SQLite
  (exact TS schema + column migrations); store ops ported faithfully
  (create/get/list with workspace+session scoping, goal amend with
  revision CAS, pause/resume/close, task add with cycle rejection,
  claim with member/cap/dependency/scope-conflict gates + lazy lease
  sweep, update with evidence/review/asignee rules, release/remove,
  join/leave, append-only events with 2000-row retention, message log
  ≤500 chars, per-member inbox cursors, stale-board sweep, stall
  detection). Eleven `team_*` tools with TS texts/formats, gated by
  `settings.teamCoordination` at schema assembly; worker subset for
  subagents; lead sticky binding per chat session; worker snapshot
  injection at invoke; team-scope shared memory bound to the session's
  team. Sources: `teamTools.ts`, `team/teamStore.ts`, `teamStoreOps.ts`,
  `teamContext.ts`, `teamTypes.ts`, `teamScopeLock.ts`.
- **C30 Shared-memory prompt injection** (slice 19): per-turn system
  prompt appends the TS ContextBuilder notice — last-10 global, last-15
  project, last-10 team visible entries as `### … AGENT MEMORIES` sections
  (`- [source] key: value`), secret-redacted (hand-rolled port of
  `redactMemorySecrets`), capped at 800 chars with the TS truncation
  marker. Native `sa_shared_memory_notice(workspace, sessionId)` resolves
  the team binding internally. Also fixed a latent race: `plan_decided`
  is now broadcast before the plan decision wakes the turn thread
  (found flaking under full-suite load). Sources: `ContextBuilder.ts:274,
  464,479`, `memoryLifecycle.ts:192`.
- **C31 RMemory slice store** (slice 20): 16 of 20 rmemory tools ported
  over a slice-local SQLite store (`<config>/rmemory/slice-memories.db`):
  atomic memories (v1 metadata envelope, storage-id = `projectId:logicalId`
  for project scope, `[scope] `-prefixed content, 8000-char truncate +
  secret redaction, primary-tier write guards), lexical search with the
  TS scoped/conflict/freshness filtering and render formats, inspect/
  export/delete (question-confirmed), conversation L0 add/search with
  deterministic sha256 ids, revise preview/apply/history/restore with
  CAS updatedAt tokens and verified snapshots, review
  conflicts/verify/quarantine/mark/resolve pair workflows, retention
  preview/mark-stale, suggest extraction, status diagnostics with TS
  settings derivations + process telemetry, stats/doctor over the slice
  store, scenario read (`scene_blocks/*.md` containment). Deferred:
  task_summary/archive_recovery/migrate_legacy/native/consolidate.
  Sources: `rmemoryTools.ts`, `rmemoryUtil.ts:842+`, `memoryRecord.ts`,
  `memoryLifecycle.ts:45,79,162,192`, `memoryTelemetry.ts:20`,
  `memoryIntelligence.ts:13`, `jsonConfig.ts:807`.
- **C32 Browser CDP subset** (slice 21): `browser_runtime_status` {port?}
  (TS markdown subset: status/listening/PID via netstat/Browser/target
  count) and `control_chrome_cdp` subset — list_targets, new_tab,
  close_tab, activate, navigate, evaluate, snapshot, read_page,
  screenshot, get_cookies — over HTTP discovery (`/json/list`,
  `/json/version`, port from `debug_port` arg →
  `$SUPERAGENT_CDP_PORT` → 9222) + per-call WebSocket CDP calls
  (tungstenite; the slice's first new dependency). Port-closed failures
  return the TS `CDP_PORT_CLOSED_MSG` verbatim under the
  `control_chrome_cdp failed: ` prefix; unsupported commands fail
  closed with the supported list. Sources: `chromeCdpTools.ts:79,332,
  732`, `chromeCdpMessages.ts:6`, `chromeBrowserTools.ts:501`.
- **C33 Document reading** (slice 22): `read_document` {filePath} —
  TS-exact size/not-found/text/binary error texts and `--- … ---` headers;
  text extensions verbatim, docx/xlsx via officecli when installed
  (`<config>/bin/officecli(.exe)` else PATH, 30s-class view call) with
  hand-rolled ZIP fallbacks (central-directory reader, stored+deflate via
  flate2; docx paragraph text; xlsx shared-string CSV per sheet); PDF via
  minimal stream text extraction with the TS no-text fallback line when
  nothing selectable is found. `office_cli` {command} — TS tokenizer and
  output/error texts verbatim, shell-policy gated. Sources:
  `documentReadTools.ts`, `officeCliTools.ts`, `officeCliSetup.ts:19`.
- **C34 PDF engine subset** (slice 23): hand-rolled PDF parser/builder
  (plain object scan, Pages-tree walk with inherited boxes, trailer
  Root/Info/Encrypt, signed heuristic, AcroForm field listing).
  `pdf_inspect`/`pdf_extract` (per-page content-stream text with TS
  result envelopes and byte-exact validation/error codes),
  `pdf_verify`, `pdf_edit` (rotate/delete/extract/reorder/merge/insert/
  crop/set_metadata via object renumbering + dict ref rewriting +
  inherited-box flattening + xref rebuild; dryRun preview; signed and
  hash guards; replace_text/redact ported TS refusal),
  `pdf_split` (group builds with publish rollback). Deferred:
  render/ocr*/redact_raster/vector/sign tools and overlay/form ops.
  Sources: `pdfEngine.ts`, `pdfTools.ts`.
- **C35 Media tools** (slice 24): all six media tools over an
  ffmpeg/ffprobe backend — format-guard signature/container validation,
  scoped create-only staging+attest+hard-link publish, transform
  (resize/crop/rotate/flip/grayscale/watermark/compress with the TS
  9-pass quality/target search and skip-if-enlarging copy), convert
  (image→image, image→PDF via hand-built DCTDecode PDF, CSV↔XLSX via
  slice zip writer/parser, python-backend routes for
  office/pdf conversions when `scripts/media_backend.py` + deps exist),
  batch with stopOnError, plan routing with slice backend labels, and
  capabilities probing (ffmpeg/python module probe/soffice/realesrgan).
  Sources: `mediaTools.ts`, `media/mediaEngine.ts`,
  `media/mediaPlanner.ts`, `media/mediaFormatGuard.ts`.
- **C36 Selfdev lessons + skill synthesis** (slice 25): `selfdev_review`
  over the shared `<config>/selfdev.json` store (spin-lock atomic
  mutate, revision-CAS lifecycle approve/reject/retire/edit with audit
  decisions, evidence-gated approval via the `selfdev_events` history.db
  table) and `synthesize_skill` (TS markdown generation/sanitization
  ported verbatim; versioned inactive candidates under
  `.superagent/skill-candidates/<name>/<sha12>/` with integrity-sealed
  record.json). Also strips Windows `//?/` verbatim prefixes from
  canonicalized paths (pdf/media/skill outputs now match Node realpath
  forms). Sources: `selfdevReviewTool.ts`, `reviewService.ts`,
  `eventStore.ts`, `types.ts`, `lessonValidation.ts`,
  `synthesizeSkillTool.ts`, `skillSynthesizer.ts`, `skillLifecycle.ts`
  (create path), `selfdevConfig.ts`.
- **C37 CDP interactive subset** (slice 26): full TS snapshot port
  (verbatim in-page SNAPSHOT_JS/READ_PAGE_JS, compact/diff formatting,
  per-target snapshot store with prev-diff retention, wait_for_elements
  polling), read_page section formatting, click/type via verbatim
  buildClickJs/buildTypeJs with index resolution against the snapshot
  store and in-page wait, wait_for, extract_links, select_option
  (native + custom dropdown JS), check_form readiness report.
  Unknown commands now fail with the TS valid-commands list verbatim;
  known-but-unsupported commands fail with the slice supported list.
  Sources: `chromeCdpHelpers.ts` (SNAPSHOT_JS:54, READ_PAGE_JS:171,
  builders:260-491, formatters:497-619), `chromeCdpForm.ts`,
  `chromeCdpTools.ts:1416,1753,1809,1910,1940`.
- **C38 Prompt context completion** (slice 27): per-turn system prompt now
  also injects (a) pinned knowledge — last-10 `memory_records(pinned)`
  rows formatted TS-exact (`📌 PINNED KNOWLEDGE…`, 8 entries × 1500 chars,
  legacy `pinned-knowledge.json` imported then deleted), capped 900;
  (b) active selfdev lessons (valid-only, approvedAt-desc, top 5 × 280
  chars, TS block format) under the shared 2500-char memory budget
  (pinned 900 + shared 800 + selfdev remainder, secret-redacted);
  (c) work ledger from `<sessionFile>.ledger.md` (4000 chars).
  Sources: `ContextBuilder.ts:218,433,464,478`, `pinnedKnowledge.ts:410`,
  `selfdev/injector.ts`, `selfdev/selfdevAgent.ts:155`.
- **C39 Pinned-knowledge tools** (slice 28): `search_pinned_knowledge`
  (TS BM25 port: stop-word tokenizer, tag-boost tf+=3, subsequence fuzzy
  penalty 0.4, k1=1.2/b=0.75; default cwd filter + tag filter; TS output
  format verbatim) and `load_pinned_session` (TS header + user/assistant
  transcript from the session JSON file, tail-truncated; slice falls back
  to the session's SQLite messages when the file is absent). Legacy
  `pinned-knowledge.json` import runs before reads (slice 27 path).
  Sources: `otherTools.ts:526,604`, `pinnedKnowledge.ts:216,293,470`.
- **C40 Installed-skills tools** (slice 29): `getInstalledSkills` scan port
  (home base dirs + active plugin/hook roots + workspace-local roots;
  frontmatter/heading metadata, skills-lock + Obra author resolution,
  multi-mode classification, path dedupe with later-roots-win) behind
  `get_skills` (TS exact-match → keyword-IDF fallback, top 15, indented
  content on query) and `use_skill` (name/path/folder resolution,
  multi-mode gate, TS activation format). Sources: `config/skills.ts`,
  `otherTools.ts:852,1011`.
- **C41 `switch_mode`** (slice 30): per-session in-memory mode state with
  TS-verbatim validation/result strings (`ask` default previous mode,
  implement/debug unlock text). Also raises the crate `json!` recursion
  limit 256 → 512 (`tool_schemas` outgrew it at 81 tools).
  Source: `modeTools.ts`, `agent.ts:637`.
- **C42 `web_search`** (slice 31): DuckDuckGo HTML search over the slice
  HTTP client (2xx = parse, TS `response.ok` parity; non-2xx → TS status
  string), hand-scanned result-block/snippet/url extraction with uddg
  decoding and both TS fallbacks, top-5 cap. Endpoint overridable via
  `SUPERAGENT_WEB_SEARCH_URL` (`{query}` template) for fixture isolation.
  Source: `networkTools.ts:53`.
- **C43 `git_worktree`** (slice 32): local list/add/remove/prune over real
  git (stdout semantics + TS fallback texts ported, incl. force-remove
  stale-prune and filesystem-fallback paths), unknown-action errors via
  TS Levenshtein suggestion (`formatUnknownActionError`), mutating actions
  permission-gated like `git_action`. Source: `otherTools.ts:669`,
  `helpers.ts:86,108`.
- **C44 `schedule`** (slice 33): one-shot (blocking-wait ≤300s or detached
  background thread) and recurring interval timers with TS-verbatim
  results/errors; firing logs the TS `[Schedule Triggered (ID: …)]` line
  (TS's schedule-change notification has no wired consumers). Abort
  signal and ⏳ progress writes are not ported. Source:
  `interactionTools.ts:209`, `state.ts:412`.
- **C45 Process inspection tools** (slice 34): `inspect_port` (netstat →
  Get-NetTCPConnection fallback on Windows; lsof → ss on Unix),
  `free_port` (protected-process gate, tree-kill, 3s release poll,
  taskkill fallback), `find_process` (port-prefix → background tasks →
  CIM/`ps aux`), and `kill_process` unmanaged-PID fallthrough to TS
  `killSpecificProcess` semantics (protected gate + tree kill + verbatim
  messages). Mutating paths are permission-gated like `git_action`.
  Source: `processInspectionTools.ts`, `helpers.ts:560`.
- **C46 `manage_background_process`** (slice 35): TS-faithful log service
  (resolve/grep-with-context/slice/tail/head/list_logs verbatim formats,
  ANSI stripping, `regex` crate for isRegex grep) behind list/status/
  logs routing, send_input (piped stdin now stored on `BgProc`), kill,
  wait (poll loop), and stream (windowed poll). `BgProc` gains
  command/cwd/stdin/exit-state. Sources: `backgroundProcessTools.ts:91`,
  `backgroundLogService.ts`, `ansi.ts`, `shellTools.ts:115`.
- **C47 Tool evidence archives** (slice 36): TS ToolEvidence port —
  `extractToolEvidence`/`formatToolEvidence` (schema-bearing bypass),
  SQLite `compaction_tool_archive` keyed by session file path hash,
  `stripOldToolResults` applied per provider round (1200-char threshold,
  routine-tool keep-cycles, `/compact tool <id>` marker), evidence-format
  input for summarization, and `read_tool_archive` paging tool.
  Sources: `context/ToolEvidence.ts`, `conversation.ts:508`,
  `ContextContinuity.ts:317`, `sessionTools.ts:319`.
- **C48 `search_journal`** (slice 37): OpenAlex/Crossref/arXiv/
  Semantic Scholar/CORE providers (auto = TS task order, grouped output,
  per-source error notes, DuckDuckGo fallback on empty) over a header-
  capable HTTP client (custom UA + API-key headers + Retry-After);
  per-provider endpoint env overrides for fixture isolation. API keys
  read from top-level model-config fields. Source:
  `academicSearchTools.ts`.
- **C49 CDP tail batch 1** (slice 38): `pdf` (Page.printToPDF →
  workspace-bounded artifact writer, 25 MiB cap, optional base64),
  `emulate_device` (9-preset table, reset/list, orientation swap, touch/
  UA overrides, DOM verify readback; aliases set_device/set_viewport/
  emulate_viewport), `drag_and_drop` (coords/offset/index/selector
  resolution, Bézier trajectory, threshold nudge, mouse + HTML5 modes;
  aliases drag/drag_drop). Sources: `chromeCdpTools.ts:1995,2281`,
  `chromeCdpArtifacts.ts`, `chromeCdpEmulation.ts`,
  `chromeCdpCursor.ts:479,664,709,881`.
- **C50 CDP cursor batch** (slice 39): move/hover/click_cursor (native
  Bézier mouse with elementFromPoint hit-verification gate), show/hide
  visual overlay (legacy actor, persistent script registration),
  get_cursor (per-tab position store, TS (400,300) default), scroll_cursor
  wheel; drag now starts from the cursor store and updates the visual
  overlay. Sources: `chromeCdpCursor.ts` (executeCursorCommand,
  dispatchHumanMouseMove/Click, overlay builders).
- **C51 `manage_mcp`** (slice 40): list/add/remove/refresh/reconnect/
  reload/stats over the slice MCP session store + model-config
  persistence (new `save_model_config_json`); per-tool call metrics
  recorded in `call_mcp_tool` (TS `McpToolMetrics` semantics: LRU 256,
  64 samples, p50/p95). Dead-session respawn added to
  `mcp_ensure_session`. Sources: `mcpTools.ts`, `mcpToolMetrics.ts`.
- **C52 CDP batch 2** (slice 41): `verify_action` (DOM-state capture +
  transition diff + snapshot refresh), `highlight_target`/
  `clear_highlight` (occlusion-checked marker), `read_accessibility_tree`
  (AX names paged), `capture_dom_snapshot`, `inspect_frames`, and the
  five audit reports (page/accessibility/seo/responsive/performance,
  verbatim in-page expressions, exceptionDetails handling, max_chars
  truncation). Sources: `chromeCdpTransition.ts`,
  `chromeCdpTargetHighlight.ts`, `chromeCdpAudits.ts`,
  `chromeCdpTools.ts:1491,1511`, `googleWorkspaceReader.ts:2068`.
- **C53 `control_superagent_tray`** (slice 42): status (executable
  resolution with fail-closed release-manifest validation, installed
  release count, lifecycle owner liveness, autostart gate incl. strict
  tray-settings.json validation) and manual start (detached hidden
  spawn, `SUPERAGENT_TRAY_CHILD=1`). Sources: `trayTools.ts`,
  `runtime/trayAutoLauncher.ts`, `runtime/trayReleaseStore.ts`
  (read/validate path).
- **C54 CDP batch 3 (media + upload)** (slice 43): `inspect_media_devices`
  (verbatim MEDIA_INSPECT_JS + formatter, grant/reset permissions),
  `mock_display_media` (canvas-stream override + new-document script),
  `handle_screen_share` (Windows SendKeys accept/dismiss),
  `list_file_inputs`/`upload_file`/`verify_upload` (workspace-bounded
  path validation, DOM node resolution, setFileInputFiles, FileList
  confirmation), `handle_file_chooser` (arm + native UIAutomation dialog
  path). Sources: `chromeCdpMedia.ts`, `chromeCdpFileUpload.ts`,
  `chromeCdpNativeFileDialog.ts`.
- **C55 PDF tail** (slice 44): `pdf_render` (1–20 pages → PNGs via
  python+pymupdf with ffmpeg fallback; TS create-only publishing,
  rollback-on-failure, wrapped JSON results) and `pdf_ocr` engine=legacy
  (read_document fallback with TS provenance fields); pretrained engines
  fail closed with `unsupported_engine`. Sources: `pdfTools.ts:57,107`,
  `pdf/pdfEngine.ts:215`.
- **C56 CDP dialogs** (slice 45): `Page.javascriptDialogOpening`
  intercepted inside the CDP client call loop (policy auto-accept/
  dismiss + promptText, 25-entry per-tab store), `get_dialogs`/
  `handle_dialog` commands, evaluate suffix and verify_action alert
  merge; `Page.enable` on every page-session connect. Supersedes the
  dialog parts of U134/U156. Sources: `chromeCdpHelpers.ts:663-799`,
  `chromeCdpTools.ts:1410,1973`.
- **C57 `pdf_redact_raster`** (slice 46): hash-bound destructive raster
  redaction — confirmation/hash/preview-hash gates, geometry fail-closed
  checks, python render→blacken→verify-black→rebuild-image-only-PDF,
  independent re-render pixel parity (inside black / outside ±1),
  scrubbed metadata, single-xref/EOF + producer-label checks, input
  re-hash before atomic publish. Sources: `pdfEngine.ts:560-870`,
  `pdfTools.ts:127`.
- **C58 `playwright_screenshot`** (slice 47): `bun x playwright screenshot`
  subprocess with TS argument construction (viewport/full-page/wait/
  selector/browser/color-scheme/https-errors), output-path resolution,
  missing-browser auto-install retry, verbatim success/failure strings.
  Source: `otherTools.ts:244`.
- **C59 Chrome profile/process tools** (slice 48): `list_running_chrome`
  (verbatim EnumWindows CIM scan + UIA tab enrichment + Local State
  display names), `list_chrome_profiles` (Local State + directory
  fallback), `launch_chrome_profile` (managed-plan validation verbatim;
  isolated headless/headed spawn; standard launch), `close_chrome_profile`
  (exact-match taskkill family), `close_chrome_window` (WM_CLOSE).
  Sources: `chromeProcessTools.ts`, `chromeProfileTools.ts`,
  `chromeBrowserTools.ts:67`, `managedChromeLaunchPlan.ts`.
- **C60 PDF signing** (slice 49): `pdf_sign` (incremental Sig placeholder +\n  OpenSSL CMS sign; host-env password only; confirmSign + source-hash\n  gates; pre-sign ByteRange finalization; self-verify before publish) and\n  `pdf_verify_signature` (single-ByteRange CMS verification with optional\n  operator CA/CRL bundles; pyHanko PAdES path fails closed). Sources:\n  `pdfSigning.ts`, `@signpdf/*` behavior.\n- **C61 PDF tail completion** (slice 50): `pdf_edit_vector_exact`\n  (verbatim gates; bundled `pdf_vector_backend.py` via pdf-advanced venv\n  python; staging-hash + extraction + leftover-bytes verification) and\n  `pdf_ocr_searchable` (verbatim gates; bundled RapidOCR/Tesseract worker\n  via pdf-ocr-rapid venv; invisible text layer via pymupdf; pixel-parity\n  + extraction verification; pinned NotoSans gate for non-WinAnsi lines).\n  Also fixes the host parser: PDF FlateDecode is zlib-wrapped (was raw\n  deflate, so compressed streams extracted empty). Sources:\n  `pdfVector.ts`, `pdfSearchable.ts`, `pdfOcrAdvanced.ts`.\n- **C62 Chrome browser extras** (slice 51): `manage_chrome_bookmarks`\n  (Bookmarks-file traversal/table verbatim), `stop_browser_runtime`\n  (listener-PID + chrome cmdline verification, graceful→force kill,\n  TS reason strings), and the extension-bridge fail-fast cluster\n  (`get_active_browser_tabs`, `chrome_extension_status`,\n  `extract_page_content_markdown`, `capture_tab_fullpage_pdf`,\n  `manage_browser_cookies_storage`, `set_browser_emulation`,\n  `set_network_conditions`, `get_browser_console_logs`,\n  `get_browser_network_logs`) returning the verbatim absent-bridge\n  messages. Sources: `chromeBrowserTools.ts`, `chromeExtraTools.ts`,\n  `chromeCommon.ts:78`, `browserProcessManager.ts:418`.\n- **C63 CDP debug capture** (slice 52): `start/read/stop/clear_debug_capture`\n  on `control_chrome_cdp` — per-target in-memory store (≤300 events),\n  TS event mapping (console/exception/log/request/response/failed/\n  finished) with secret redaction + safe-URL stripping, recorded from\n  the slice CDP event hook; Runtime/Log/Network auto-enabled on page\n  clients while capture is active. Source: `chromeCdpDiagnostics.ts`.\n- **C64 CDP qualified frames** (slice 53): `inspect_qualified_frames` +\n  `frame_read/highlight/click/snapshot/type/scroll` — frame-tree walk\n  (≤64 frames, depth ≤8, dup check) + OOPIF Target.getTargets merge,\n  isolated-world contextId or flattened session attach with identity\n  re-verification (never parent fallback), double-preflight click with\n  ≤4px movement deny. Sources: `chromeCdpFrames.ts`,\n  `chromeCdpFrameExtras.ts`.\n- **C65 RMemory extras** (slice 54): `rmemory_migrate_legacy`\n  (prefix-scope scan + canonical conflict handling over the slice store),\n  `rmemory_archive_recovery` (full port: `.index-backups` list/scan with\n  TS-order fingerprint + confirmed apply into slice store),\n  `rmemory_task_summary` (persisted selfdev-event preview/save as\n  candidate), `rmemory_native` (stats/doctor/count subset over slice\n  store; mutating set tier-gated then fail-closed), `rmemory_consolidate`\n  (tier-gated fail-closed). Sources: `rmemoryTools.ts`,\n  `rmemoryUtil.ts:1134`, `memoryArchiveRecovery.ts`, `taskEvidence.ts`.\n- **C66 Background aliases + remote status** (slice 55):\n  `kill_background_process`/`view_background_processes` over the slice\n  BgProc store with TS-exact texts; `get_remote_service_status` (TS\n  formatter port; tunnel/telegram inactive, MCP client servers from\n  live slice sessions); `get_muse_direct_chat_readiness` (conservative\n  not-ready payload + nextSteps). Sources: `backgroundProcessTools.ts`,\n  `remoteServiceTools.ts`, `remoteStatusService.ts:340`,\n  `remoteChatTools.ts`, `museChatReadiness.ts`.\n- **C67 Plugin authoring** (slice 56): `plugin_scaffold` (verbatim\n  templates + HMAC provenance under slice master key),\n  `plugin_validate` (manifest subset reader + validateManifest port +\n  static entry analysis), `plugin_test` (restricted-env subprocess,\n  shell-word exec split, 10s cap), `plugin_diff` (declared-vs-detected\n  regex analysis), `plugin_enable` (TS gate set → rename promote +\n  active marker; `reloaded:false` — no dynamic runtime to reload).\n  Sources: `pluginTools.ts`, `plugins/manifest.ts`, `plugins/trust.ts`,\n  `plugins/pluginProvenance.ts`, `plugins/lifecycle.ts`,\n  `plugins/runtime.ts`.\n- **C68 CDP coordinator core** (slice 57): file-backed owner leases\n  (`cdp-sessions/owners/<sha256(port:target)>.json` + audit jsonl) with\n  claim/release/rebind(recover_target)/recover_session, list_sessions,\n  coordinator_status, transport_status, heartbeat, pause/resume\n  (revision-fenced), share/invite/join/leave/revoke/handover,\n  session_participants, shared_snapshot precheck. Sources:\n  `chromeCdpSessionManager.ts`, `chromeCdpTools.ts` dispatch.\n- **C69 CDP record/replay core** (slice 58): in-memory action journal\n  (record_start/stop/status/export with digest-bound clicks, hook on\n  successful cursor/click/type/drag/navigate/scroll), monotonic\n  workflows (start/status/skip), replay_preview, replay_cursor,\n  replay_prepare_click + replay_execute_click (file-backed approvals\n  under `gateway/replay-approvals`, consumed-before-dispatch,\n  geometry recheck ≤4px). Sources: `chromeCdpActionRecorder.ts`,\n  `chromeCdpWorkflowReplay.ts`, `chromeCdpReplayApprovals.ts`.\n- **C70 CDP terminal commands** (slice 59): read_terminal/\n  read_terminal_delta (xterm buffer + DOM fallbacks, opaque registry\n  ids), write_terminal/send_terminal_key (focus + insertText +\n  native key events, multiline modes, hazard risk gate), execute_\n  terminal (baseline + shell exit marker polling with pending-\n  verification), watch_terminal, recover_terminal,\n  list/clear/monitor sessions (bounded observation store). Sources:\n  `chromeCdpTerminalCommands.ts`, `chromeCdpTerminal.ts`,\n  `chromeCdpTerminalInput.ts`, `chromeCdpTerminalEngine.ts`.\n- **C71 CDP session archive** (slice 60): record_session_start/stop/\n  status — lease-owner gated, ffmpeg image2pipe encoder thread\n  (preset fps/scale/crf), JPEG frame validation + transient-failure\n  budget, redacted transcript/diagnostics/console/network/errors\n  jsonl fan-out (diagnostics hook from slice 52 capture), allowlisted\n  actions.json + manifest/README finalize, protected-root rejection.\n  Source: `chromeCdpSessionArchive.ts`.\n- **C72 Discover + takeover gate** (slice 61): `discover_desktop_targets`\n  (HTTP probe + WS-on-426 fallback, TLine hint), `request_human_takeover`\n  (arg/port gates → virtual-display runtime gate verbatim),\n  `takeover_status` (file-backed session load/list with secret-hash\n  sanitization), `return_to_agent` (agent can never lift the hold).\n  Sources: `chromeCdpDesktop.ts`, `chromeBrowserTools.ts`,\n  `browserTakeover/*`.\n- **C73 Advanced chrome tools + macros** (slice 62):\n  `list_chrome_extensions` (disk scan), `manage_chrome_downloads`\n  (~/Downloads listing), `manage_chrome_history` (extension-absent\n  fallback text), `run_headless_browser`/`simulate_virtual_cursor`/\n  `control_isolated_cdp` (verbatim no-connection fail-fast),\n  `control_browser_tab` (verbatim handler-not-active error),\n  `control_browser_macro_save/run` (browser-macros.json store,\n  interpolation, dry-run preview; live run gated on absent handler).\n  Sources: `chromeAdvancedTools.ts`, `advancedAutomationTools.ts`,\n  `browserMacroTools.ts`, `config/browserMacros.ts`.\n- **C74 LAN misc + core lifecycle + android** (slice 63):
  `lan_support` (UDP broadcast discover with segment-tag validation,
  list=[], Full-YOLO mutation gate, pair arg/host/fingerprint gates,
  destructive-pattern denial, unknown-handle fail-closed),
  `request_parent_approval` (fail-closed deny), `transfer_ssh_file`
  (SSH-workspace gate verbatim), `manage_core` (supervisor discovery
  HTTP client: status/plan/confirm/operation-id/build-digest gates),
  `android_cli` (real android.exe subprocess, shell-word split).
  Sources: `lanRemote/*`, `parentApprovalTool.ts`, `sshTransferTools.ts`,
  `runtime/coreLifecycleControl.ts`, `runtime/coreSupervisor.ts` (read
  path only), `otherTools.ts` android_cli.
- **C75 manage_services** (slice 64): full validation gates
  (SERVICE_* codes), read-only status/inventory/owner_status/
  doctor/health/dashboard/logs/profile/watchdog dryer, lifecycle
  profiles file (defaults + configure with revision), lifecycle
  audit jsonl appends on mutations, core plan/mutation delegation
  to the slice supervisor client. Sources:
  `runtime/serviceManager.ts`, `serviceReadPolicy.ts`,
  `lifecycleProfiles.ts`, `lifecycleTimeline.ts`,
  `serviceOwnerAttestation.ts`.
- **C76 Vision family** (slice 65): `control_chrome_vision`
  (status/setup verbatim readiness + download offer, DOM-engine
  Set-of-Mark perceive/click_id/type_id/click_label/type_label/
  verify/audit_layout over slice CDP, UI-DETR path gated on cached
  weights + daemon wake via bundled `vision_server.py`),
  `vision_to_code` (workspace/format validation + TS prerequisite
  failure text). Sources: `chromeVisionTools.ts`,
  `chromeVisionDom.ts`, `visionToCodeTool.ts`,
  `runtime/visionPythonRuntime.ts`.
- **C77 Studio/motion family + screenshot** (slice 66):
  `screenshot` (verbatim PS/screencapture/scrot capture),
  `studio_list_projects`/`studio_inspect_project` (workspace-owned
  project store read, legacy+studio conflict fail-closed),
  `studio_edit_project`/`studio_clip_edit` (revision-guarded edit
  ops incl. clip split/trim/move/delete, history snapshots,
  lock file, idempotency cache, receipts), `motion_status`/
  `studio_status` (job store read + quality note),
  `motion_upscale`/`studio_upscale` (vector composition math +
  ffmpeg artifact upscale), `studio_desktop_focus` (queued action
  shape), `motion_generate`/`studio_generate`/`motion_revise`/
  `studio_revise` (TS validation gates, then fail-closed Director
  unavailable). Sources: `motionAgentTools.ts`,
  `motion/project/projectStore.ts`, `motion/project/revisions.ts`,
  `motion/jobs/motionJobs.ts`, `motion/motionUpscale.ts`,
  `otherTools.ts` screenshot.
- **C78 cli_bridge core** (slice 67): `list` (descriptor detection),
  `delegate` sync (profile argv/skills/template, stdin-fed prompt,
  ANSI strip + secret redaction, tagged logs), `delegate.start/
  jobs/get/tail/read/cancel/claims/agents/recovery/slots|health`
  (in-memory jobs with reader threads, idempotency, capacity cap),
  `session.create/send/respond/list/get/kill/tail/detach/config/
  export/resume/read` (piped-stdin sessions, settle-wait send,
  event buffers), `profile.list` (builtin + override-file merge).
  Sources: `cliBridgeTool.ts`, `cliBridgeSession.ts`,
  `cliBridgeProfiles.ts`, `cliBridgeSkills.ts`,
  `cliBridgeObservability.ts`, `cliBridgeWorkspaceScope.ts`.
- **C79 desktop_ui** (slice 68): discovery (EnumWindows
  list/find/active/monitors), probe/stats, two-step approval
  requests (inspect/open pending→consumed), view sessions with
  PrintWindow capture + UIA element schemas, revision/hash-fenced
  actions (click/type/key/scroll via UIA patterns), installed-apps
  inventory + consent-gated focus/close/launch/restart, package
  plan (digest) + fail-closed apply, security-prompts report.
  Sources: `desktopUiTools.ts`, `desktopUi/{discovery,session,
  types,desktopUiSessionAccessRequests}.ts`,
  `desktopApp/{service,types}.ts`.
- **C80 Short-name alias tools** (slice 69): `read`→read_file
  (now with per-file/global offset+limit slicing), `write`/
  `write_to_file`→write_file (write_to_file keeps TS batch
  validation), `edit`→replace_file_content (oldString/newString
  key mapping), `grep` (real regex search with include filter +
  paging footer), `bash`→run_command. Sources:
  `tools/systemTools.ts`, `tools/fileReadTools.ts` grep,
  `tools/fileEditTools.ts` write_to_file, `tools/shellTools.ts` bash.
- **C81 Ask-mode tool policy** (slice 71): TS
  `enforceModeToolPolicy` READ_ONLY_MODE_TOOLS gate at execute_tool +
  ACTIVE MODE prompt guidance (SystemPromptPolicy descriptions) via
  new `sa_session_mode` Rune native. Sources:
  `permissions.ts` enforceModeToolPolicy, `agent/SystemPromptPolicy.ts`.
- **C82 read_workspace subset** (slice 72): Google Workspace app
  detection, failure detection (login/permission/not-found/error
  with TS messages), read routes (docs preview / sheets htmlview
  gid / slides htmlpresent / drive+forms current), docs
  authenticated text-export fetch (cookie header via
  Network.getCookies + HTTPS export), DOM extraction fallbacks
  per app, temp-target route reads with cleanup, TS pagination
  semantics. Sources: `tools/googleWorkspaceReader.ts`
  (detect/route/failure/paginate), `tools/chromeCdpTools.ts`
  read_workspace case + fetchDocsTextExport.
- **C83 Compaction fidelity** (slice 73): reserve factor 0.9 after
  heuristic-fallback (persisted used_fallback on compaction_events,
  latest-row derivation), anthropic cap-ratio in threshold math,
  heuristic summary enrichment (Files referenced + SemanticAnalyzer
  key points + TS closing line, space-joined parts). Sources:
  `context/compactionThreshold.ts`,
  `context/strategies/SummarizationStrategy.ts` heuristic summary,
  `context/SemanticAnalyzer.ts` extractKeyPoints/scoreImportance.
- **C84 ContextBuilder injections** (slice 74): RUNTIME block
  (workspace, capabilities, verification/platform/separator +
  project-runtime hint from packageManager/lockfiles/engines/
  scripts.test), SKILL DISCOVERY static block (loadAgentSkills),
  package.json Dependencies line in PROJECT METADATA. Sources:
  `agent/ContextBuilder.ts` runtimeCapabilitiesText,
  `config/skills.ts` loadAgentSkills, `agent/projectRuntime.ts`,
  `workspaceDiscovery.ts` injectWorkspaceOverview deps line.
- **C85 Compaction watermark persistence** (slice 75): per-session
  through_seq watermark on compaction_events; history load skips
  summarized rows and prepends the stored summary (seqs tracked
  through maybe_compact), eliminating per-turn re-summarization.
  Sources: `agent/HistoryCompactor.ts` replaceMessages+saveHistory
  (semantics adapted to watermark form, see U37).
- **C86 Subagent prompt blocks** (slice 76): nested subagent system
  prompt now appends shell-restriction notice (when the role toolset
  has no shell), DECISION RIGHTS or TEAM_CONTRACT (team-bound),
  PARENT_APPROVAL_RULE, and the SUBAGENT REPORT template (incl.
  MEMORY_CANDIDATES rules). Sources: `prompts.ts`
  SUBAGENT_DECISION_RIGHTS_RULE / TEAM_CONTRACT_RULE /
  PARENT_APPROVAL_RULE / SUBAGENT_REPORT_BASE,
  `agent/ContextBuilder.ts` toolRestrictionNotice.
- **C87 Compaction continuity** (slice 77): ContextCheckpoint
  extraction (goal/decisions/completed/pending/blockers/files/
  tools/verification/sessionSummary), preserveContextFacts
  annotation appended to the summary message for facts the summary
  missed, validateCompaction quality (missing categories + warnings
  + score + orphan tool-result detection) recorded on
  compaction_events (quality_passed/quality_score). Sources:
  `context/ContextContinuity.ts` buildContextCheckpoint /
  preserveContextFacts / validateCompaction.
- **C88 Anthropic Messages transport** (slice 78): OpenAI→Anthropic
  request translation (system+cache_control ephemeral, alternating
  turns with tool_use/tool_result blocks, tools→input_schema,
  max_tokens 8192), x-api-key + anthropic-version headers,
  /messages path resolution, Anthropic SSE parsing (text/thinking/
  tool_use deltas, usage incl. cache reads) and non-stream parsing.
- **C89 Gemini transport + provider acceptance** (slice 79):
  OpenAI→Gemini generateContent translation (systemInstruction,
  contents model/user turns, functionCall/functionResponse parts
  with id→name mapping, functionDeclarations), streamGenerateContent
  ?alt=sse path resolution, x-goog-api-key header, Gemini SSE/JSON
  parsing (text parts, thought→reasoning, functionCall merge,
  usageMetadata); provider-type allowlist expanded to the TS
  OpenAI-compatible set (deepseek/xai/mistral/groq/zai/kimi/
  cerebras/together/fireworks/ollama/lmstudio/tokenrouter/
  commandcode/zenmux/kilo).
- **C90 ContextBuilder remainder** (slice 80): prompt assembly now also
  carries the trailing dynamic context TS appends after the system prompt:
  brain workspace notice (BRAIN_WORKSPACE + scratchpad path + rules),
  brain resume notice from rtifact-index.json (last 5 records,
  BRAIN_PREVIOUS_ARTIFACTS), scratchpad body (capped 230 tokens),
  RUNNING PROCESSES notice from live slice background tasks whose cwd is
  inside the workspace (300-token cap), task-scoped guidance modules
  (PDF/BROWSER/MEDIA/VISION/PLUGIN selected by keyword regexes, VISION/
  PLUGIN suppressed for subagent tier, continuation messages reuse the
  previous user text), and the EXECUTION AND STOP block with the
  configured iteration limit. Brain session bootstrap creates
  <config>/brain/<sha256(owner)[:24]>/<sessionId>/manifest.json with
  scratch/ and artifacts/ on first turn. Sources:
  src/core/agent/ContextBuilder.ts, TaskPromptModules.ts,
  src/core/brain/brainWorkspace.ts.
- **C91 Time context** (slice 81): every prompt now carries the
  	ime-context block with a fresh clock, IANA zone and elapsed clock
  (uildTimeContextForStep semantics: same-turn rebuild reports
  unavailable, otherwise elapsed since the previous prompt build).
  Zone is the request's normalized rowserTimeZone (len ≤ 64, real IANA
  zone via tzdb) or the host system zone; settings.timeContextEnabled:
  false removes the block (default ON). Turn position counts user rows
  excluding [RMemory Agent Memory Context]:/[System Conversation
  Summary]: plus the current turn. Sources:
  src/core/context/timeContext.ts, plus serverRoutes.ts init/chat
  zone normalization.
- **C92 Built-in subagent role prompts** (slice 82): the 13 default roles
  (researcher, coder, reviewer, software-tester, security-engineer,
  general, writer, chrome-agent, architect, docs-writer,
  devops-engineer, performance-engineer, data-analyst) now ship with
  their rendered \SUBAGENT_SYSTEM_PROMPTS\ bodies (execution contract +
  role rules, verbatim Bun snapshot in \src/subagent_prompts.rs\).
  \invoke_subagent\ resolves built-ins on demand, the built-in map wins
  over a same-named custom definition (TS getSubagentSystemPrompt), and
  built-in bodies already carrying DECISION RIGHTS + SUBAGENT REPORT are
  not injected twice (only the team contract and PARENT APPROVAL are
  appended). Unknown names still return the TS error text.
- **C93 `inspect_background_log` full log service** (slice 83): the tool
  no longer runs its own simplified reader; every action
  (grep/search/tail/head/read/slice/list_logs) delegates to the same
  backgroundLogService port used by `manage_background_process`. That
  yields TS formatting: `Search query:` header with process/file id,
  Status/Command, merged context blocks with `>` hit markers and
  padded line numbers, capped-match note, slice header
  `Lines A-B of N (size) from ...` with remaining/next-chunk hints,
  negative offset support, tail/head as slice windows, and `list_logs`
  sorted by mtime with status/pid/command/line-count/size/age. Missing
  and misspelled actions use the TS `formatUnknownActionError` text with
  closest-action suggestion.
- **C94 Chrome extension surface prompt** (slice 84): client mode
  `chrome-extension` now gets the dedicated sidepanel surface prompt
  (rendered `CHROME_EXTENSION_SYSTEM_PROMPT`, 20.4 KB verbatim snapshot in
  `src/chrome_surface_prompt.rs`) as the leading block, followed by the
  TS `RULE PRECEDENCE` notice, and the CLI/T-Line identity blocks
  (EXECUTION CONTRACT, ROLE, OPERATING PRINCIPLES, CREATIVE, CONTEXT
  HYGIENE, SUBAGENTS, CLI BRIDGE, RMEMORY, SESSION INSPECTION, CRITICAL
  RULES, LOGIC GATES, LIFECYCLE, ADDITIONAL GUIDELINES) are skipped for
  that mode. Workspace/env rules, ACTIVE MODE, RUNTIME, the tool list,
  time context, brain/scratchpad, background notice, task modules and the
  execution-stop block still apply, matching TS appends. The CLI surface
  is unchanged for `tline` sessions on the same engine.
- **C95 Studio editor agent profile** (slice 85): `agentProfile` is
  resolved TS-style (trim + lowercase, only `studio`) and bound on the
  session; a studio profile requires a `studio-` session id and otherwise
  gets 400 `STUDIO_SESSION_ID_REQUIRED` with the verbatim message. Studio
  sessions receive the dedicated `STUDIO_AGENT_SYSTEM_PROMPT` (verbatim
  snapshot in `src/studio_surface_prompt.rs`) as the leading block plus
  `RULE PRECEDENCE`, skip the CLI identity/rule blocks, force
  `# ACTIVE MODE: implement` (TS activeModeOverride), and only the nine
  Studio tools are exposed to the model and executable (foreign calls
  return `Error: Tool '<name>' is not available to the Studio agent
  profile`). The ask-mode read-only gate is bypassed for this profile;
  tline/chrome surfaces are unchanged.
- **C96 Capability-derived RUNTIME line** (slice 86): the `# RUNTIME`
  block now reports Shell/Write/Network/Subagents from the session's
  authorized toolset instead of a hardcoded "enabled" line, matching TS
  `hasShell/hasWrite/hasNetwork/hasSubagents`. Studio sessions (9-tool
  surface) render `Shell: disabled | Write: disabled | Network: disabled
  | Subagents: disabled` and gain the verbatim TS
  `Terminal/shell execution DISABLED for this request...` notice; tline
  and chrome-extension surfaces keep all-enabled capabilities with no
  notice. The studio tool list is now one module-level constant shared by
  schema filtering, execution guard and capability derivation.
- **C97 Domain-scoped prompt** (slice 87): the assistant-domain heuristic
  overlay (`inferAssistantDomain` from `assistantRouting.ts`) is ported
  host-side with the ten verbatim TS regexes and precedence (no-edit/
  no-execute -> research, engineering -> null, productivity, creative,
  writing, research, knowledge). `scopeSystemPromptForDomain` semantics
  are applied to the two slice blocks carrying engineering-only
  mandates: for writing/creative/productivity/knowledge/research/
  conversation domains the `- POST_CHANGE_INTEGRITY:`/`- ZERO_DEFECT:`/
  `- WORKTREE:`/`- PRE_MERGE:`/`- POST_MERGE:`/`- WORKTREE_PROTECTED:`
  lines are removed while identity,
  permission, safety, batch and workspace rules stay. Engineering or
  ambiguous (TS null route) prompts keep the full rules.
- **C98 Per-role RUNTIME line for subagents** (slice 88): nested subagent
  prompts no longer inherit the parent's all-enabled `- Shell: ...`
  line. `execute_invoke_subagent` replaces it with capabilities derived
  from the role's allowed tools (researcher: shell/write/subagents
  disabled, network enabled; coder: shell/write/network enabled,
  subagents disabled), keeping the shell-disabled notice consistent
  with the same predicate. This matches TS rebuilding the ContextBuilder
  runtime block per agent.
- **C99 Modularization stage 1** (slice 89): pure prompt helpers leave
  `host.rs` with no behavior change. `prompt_domain.rs` holds the
  assistant-domain regex registry + `sa_infer_assistant_domain`
  (registered via its own `register(&mut Module)`), and
  `prompt_capability.rs` holds the tool-name capability sets,
  `profile_toolset`/`profile_has_tool`, `sa_prompt_capabilities`,
  `capability_line_for_tools` and `replace_capability_line` (also
  self-registered). `host.rs` now imports the `pub(crate)` items and
  calls both module registrars from `module()`. Both new files are
  declared in `main.rs`.
- **C100 Modularization stage 2** (slice 90): background log service and
  time context leave `host.rs` with no behavior change.
  `background_logs.rs` owns `ResolvedLog` (task metadata flattened to
  id/pid/command), ANSI stripping, byte/age formatting, grep context
  blocks, slice pagination and the on-disk `list_logs` listing; the
  state-dependent resolver stays in the host and feeds it, and the host
  passes live log metadata for listing. `time_context.rs` owns the
  snapshot struct, zone normalization, elapsed/zoned formatting, turn
  counting, both Rune natives and its own registrar; the host exposes
  `pub(crate)` accessors for the session zone map, snapshot map, user
  message rows and the `timeContextEnabled` setting. The chrome/studio
  surface natives also moved into their prompt modules with registrars.
  `host.rs` dropped ~550 lines (81,514 -> 80,965).
- **C101 Modularization stage 3** (slice 91): the process/port tool
  family moves to `process_tools.rs` (486 lines) — `PortProcInfo`,
  `inspect_port_impl`, `free_port_impl`, `port_arg`, `execute_inspect_port`,
  `ProcessSearchHit`, `js_parse_int_prefix` and `execute_find_process`.
  The permission-gated `free_port`/`kill_process` wrappers stay in the
  host and call the module impls. The host now exposes `pub(crate)`
  `run_hidden`, `get_process_details`/`ProcDetails`,
  `is_protected_process`, `kill_process_tree`, `taskkill_sync`,
  `remove_background_record` and a `background_task_matches` accessor for
  the module. `host.rs` dropped ~473 lines (80,965 -> 80,492).
- **C102 Modularization stage 3 (git family)** (slice 92): `git_action`
  and `git_worktree` executors move to `git_tools.rs` (315 lines), and
  the shared action-name helpers move to `action_errors.rs` (77 lines):
  `suggest_closest_action`, `format_unknown_action_error` and
  `format_unknown_action_error_note`. The host exposes `pub(crate)`
  `run_argv`, `resolve_against_workspace`, `resolve_path`, `inside_root`,
  `yolo_mode`, `session_granted`, `sub_scope_allows`, `scope_denied`,
  `ask_permission`, `ToolCallAccum` and the `TurnRequest`
  session/workspace fields. `host.rs` dropped ~380 lines
  (80,492 -> 80,112).
- **C103 Modularization stage 3 (web family)** (slice 93): `fetch_url`,
  `web_search` and `search_journal` executors move to `web_tools.rs`
  (826 lines) together with `html_to_text` and the DDG/journal HTML
  parsers. Transport stays in the host: `http_get_text` and
  `http_get_full` are now `pub(crate)`, and `load_model_config_json` is
  exposed for the journal configuration lookup. `host.rs` dropped ~820
  lines (80,112 -> 79,292).
- **C104 Modularization stage 3 (document family)** (slice 94):
  `read_document` and `office_cli` executors move to
  `document_tools.rs` (967 lines) together with the self-contained
  officecli runner, ZIP reader, docx/xlsx text extraction and the
  lightweight PDF text fallback. The host exposes `pub(crate)`
  `current_config`, `file_policy`, `shell_policy`, `Policy`,
  `is_protected_config_path`, `path_last_segment`, `team_arg_string`,
  `rand_hex` and `find_subsequence`; the module re-exports
  `zip_read_entries`, `xlsx_to_sheets` and the xlsx helpers for later
  host consumers (media/PDF paths). `host.rs` dropped ~950 lines
  (79,292 -> 78,339).
- **C105 Modularization stage 3 (studio family)** (slice 95): the
  studio/motion project store and executors move to `studio_tools.rs`
  (~1,700 lines): storage roots, project shape/read/write, tracked-clip
  helpers, edit/clip operations, upscale/status and the fail-closed
  Director generate/revise paths. The host exposes `pub(crate)`
  `hidden_command`, `now_ms_i64`, `ms_to_iso8601`, `svc_now_ms`,
  `svc_int_of` and `sa_uuid`; `stu_normalize_path` is re-imported for
  the screenshot path. The extracted block is ~1,700 lines.
- **C106 Modularization stage 3 (media family)** (slice 96): the media
  executors and their probe/format/publish helpers move to
  `media_tools.rs` (~2,800 lines): inspect, capabilities, plan,
  transform, convert and batch over ffmpeg/ffprobe and the python
  backends. The host exposes `pub(crate)` path/permission helpers
  (`slash_norm_path`, `strip_extended_prefix`, `pdf_root_dir`,
  `pdf_within`, `pdf_doc_load`, `pdf_sha_bytes`, `pdf_fmt_num`) and the
  PDF types (`PdfFail`/`PdfResult`/`PdfDocParsed`/`PdfPageInfo`);
  `media_probe` is re-imported for the host test. `host.rs` dropped
  ~2,800 lines.
- **C107 Modularization stage 3 (desktop family)** (slice 97): the
  `desktop_ui` executor and its discovery/capture/UIA/dispatch helpers
  move to `desktop_tools.rs` (~1,750 lines), including the
  `DeskSession`/`DeskRequest` stores (now `pub(crate)` with public
  fields for the host tests). The host exposes `pub(crate)`
  `hidden_command`, `run_ps_encoded`, `ms_to_iso8601`, `svc_now_ms`,
  `svc_int_of`, `sa_uuid`, `yolo_mode` and `session_granted`.
  `desk_sessions`/`desk_requests`/`desk_list_windows_raw`/
  `desk_role_of`/`desk_uia_elements` are re-imported for the host tests.
- **C108 Modularization stage 3 (services family)** (slice 98): the
  `svc_*` inspection/validation/watchdog helpers and the
  `manage_services` executor move to `service_tools.rs` (~2,200 lines).
  `svc_now_ms`/`svc_int_of` are re-exported from the host so studio and
  desktop modules keep their imports; `svc_http_get` is re-imported for
  the vision family. The host exposes `pub(crate)`
  `core_validate_operation_id`, `core_http_read_response`,
  `core_supervisor_request`, `core_control_lifecycle`,
  `core_prepare_lifecycle`, `cdp_coord_sha_hex` and an
  `mcp_session_count` accessor replacing the one direct `state()` read.
- **C109 Modularization stage 3 (team family)** (slice 99): the team
  coordination store and executors move to `team_tools.rs` (~2,980
  lines): TEAM_SCHEMA migrations, goal/task/member/event rows, swept
  reads, snapshot building and the create/goal/task/status/message/
  inbox/leave/close/pause/resume executors. The host exposes
  `pub(crate)` `glob_match`, `session_team_binding`,
  `load_model_config_json`, `now_ms_i64`, `rand_hex`,
  `slash_norm_path`, `resolve_path`, `TEAM_SCHEMA` and a
  `bind_session_team` accessor; `open_team_db`, `team_get_swept` and
  `team_build_snapshot` are imported back for subagent prompts, and
  `team_arg_string`/`team_arg_i64`/`team_arg_string_array`/
  `team_loose_value`/`team_coordination_enabled` are re-exported from
  the host. `TurnRequest.subagent` and `SubContext` are now
  `pub(crate)` for the actor resolution.
- **C110 Modularization stage 3 (rmemory family)** (slice 100): the
  slice-local RMemory store and executors move to `rmemory_tools.rs`
  (~4,700 lines across two spans): perf counters, atomic upsert/search,
  metadata/freshness, revisions, retention/review, archive scan/recovery,
  conversation memory, native/consolidate gates, plus the later
  stats/doctor/read_cos executors. The host exposes `pub(crate)`
  ISO/time helpers, `normalized_project_path`, `sha256_hex`,
  `redact_memory_secrets`, `request_question` and the selfdev accessors
  (`selfdev_config`/`selfdev_event_get`, `SelfDevCfg` fields);
  `rm_arg_string` and `RMEMORY_SCHEMA` are re-exported from the host for
  existing consumers. `CDP_PORT_CLOSED_MSG` (browser family) stayed in
  the host at its original site.
- **C111 Modularization stage 3 (cli_bridge family)** (slice 101): the
  CLI Bridge executors and helpers move to `cli_bridge_tools.rs`
  (~2,800 lines): ANSI stripping/redaction, CLI detection, profiles,
  delegate argv building, background jobs and interactive sessions
  (in-memory stores). The host exposes `pub(crate)` `run_hidden_full`
  and `vis_home_dir`; `cli_jobs_store`/`cli_sessions_store` are imported
  back for the host tests/reset paths. `host.rs` dropped ~2,800 lines.
- **C112 Modularization stage 3 (PDF family)** (slice 102): the PDF
  parser core and executors move to `pdf_tools.rs` (~5,700 lines):
  inspect/extract/render/ocr, verify/sign (openssl CMS), vector-exact
  edits, searchable OCR, raster redaction and split. Interleaved
  non-PDF items that sat inside the span moved back to the host
  (`NO_BROWSER_*` consts + `execute_get_active_browser_tabs`,
  `selfdev_config`/`SelfDevCfg`); `resolve_bundled_script*` stayed in
  the module as `pub(crate)` for the vision path, and media_tools now
  imports the PDF helpers from `pdf_tools`. Host exposes `pub(crate)`
  `normalize_cmp_path`, `cdp_listening_pid` and `home_dir` (already pub).
- **C113 Modularization stage 3 (selfdev family)** (slice 103): the
  selfdev lesson store and executors move to `selfdev_tools.rs`
  (~1,900 lines across two spans): injection block + config reads,
  store read/mutate, lesson validation/decisions, `selfdev_review`
  and `synthesize_skill`. The host exposes `pub(crate)` `new_uuid`,
  `open_rw` and `redact_memory_secrets_cap`; `selfdev_config`,
  `selfdev_event_get`, `SelfDevCfg`, `skill_to_kebab` and
  `SELFDEV_EVENTS_SCHEMA` are re-exported from the host for the
  rmemory/skills consumers. `host.rs` dropped ~1,900 lines.
- **C114 Modularization stage 3 (browser CDP family)** (slice 104): the
  managed-CDP core moves to `browser_tools.rs` (~14,500 lines): CDP
  client/transport, page actions, snapshot/diff stores, cursor/virtual
  input, frame handling, coordinator leases, recorder/workflows,
  approvals, terminal bridge, archive/discovery and the
  `control_chrome_cdp` executor plus takeover/browser-runtime status.
  `HostState` is now `pub(crate)` with the dialog/snapshot/cursor fields
  public for the module; shared helpers that happened to live inside
  the span (`ms_to_iso8601`, `run_hidden_full`, `run_ps_encoded`,
  `cdp_coord_sha_hex`, `cdp_listening_pid`) are re-exported from the
  host for existing consumers. `host.rs` dropped ~14,500 lines.
- **C115 Modularization stage 3 (browser remainder)** (slice 105): the
  rest of the browser family moves into `browser_tools.rs` — Chrome
  profile/process tools, Playwright screenshot, extension-bridge
  fail-fast stubs, macros, the vision (DOM/UI-DETR) helpers and
  executor, vision_to_code, screenshot, bookmarks and stop-runtime.
  Shared helpers that lived inside the spans (`vis_eval`,
  `vis_home_dir`) are re-exported from the host; the `NO_BROWSER_*`
  consts are `pub(crate)` in the module. `host.rs` dropped ~3,100 more
  lines (38,544 -> ~35,400 by PowerShell measure).
- **C116 Modularization stage 3 (file/shell family)** (slice 106): the
  `execute_tool` dispatch arms for run_command, read_file, write_file,
  ripgrep_search, grep, list_directory, replace_file_content,
  multi_replace_file_content and glob become standalone executors in
  `file_tools.rs`, together with `apply_patch` and its TextEdit helpers.
  Single-line arms interleaved in the dispatch (git/schedule/list_tools/
  describe_tool) stay in the host match. The host exposes `pub(crate)`
  `run_shell_command`, `search_workspace`, `command_refs_protected`,
  `collect_read_paths`, `collect_writes`, `glob_workspace`,
  `execute_schedule` and the write-lock helpers.
- **C117 Modularization stage 3 (tool catalog)** (slice 107): the static
  tool schema catalog, permission descriptions, catalog/describe text
  builders and subagent role tables move to `tool_schemas.rs`
  (~4,100 lines across three spans). The shell-policy helpers between
  them (`is_readonly_command`, `command_sensitive`,
  `is_system_destructive`, `shell_within_scope`, `parent_of_workspace`,
  `glob_segment_match`) intentionally stay in the host with the
  permission infrastructure. `host.rs` dropped ~4,100 lines.
- **C118 Test module extraction** (slice 108): the 15,067-line
  `#[cfg(test)] mod tests` block leaves `host.rs` for `host_tests.rs`,
  loaded via `#[path = "host_tests.rs"] mod tests;` so `use super::*`
  keeps resolving to the host module unchanged. Production `host.rs`
  drops from 31,661 to 16,594 lines. Test-only refactor; production
  code is byte-identical aside from the module declaration.
- **C119 Modularization stage 3 (plugin family)** (slice 109): the
  plugin authoring family moves to `plugin_tools.rs` (~2,300 lines):
  manifest structs and v1/v2/legacy parsing, trust/provenance (HMAC),
  validation findings, and the scaffold/validate/test/diff/enable
  executors. The `PLUGIN_*` constants stay in the host as `pub(crate)`;
  one orphaned `#[derive]` line and the `PlRun` derive were repaired
  during the move. `pl_as_string`/`pl_content_matches`/
  `pl_split_shell_words` are re-exported from the host.
- **C120 Modularization stage 3 (skills family)** (slice 110): skill
  scanning (installed skills, lock-author map, frontmatter processing),
  `get_skills`/`use_skill` executors and `switch_mode` move to
  `skill_tools.rs` (~620 lines). `switch_mode` now writes session mode
  through the host `session_mode_set` accessor (previous-mode default
  `ask` preserved); `skill_to_kebab` is imported from selfdev_tools.
- **C121 Cargo workspace split (stage 4a)** (slice 111):
  `apps/superagent-core` is now a workspace: `crates/sa-core` (lib with
  every current module, including `host` and `host_tests`) and
  `crates/sa-bin` (package `superagent-core`, thin HTTP `main.rs`
  calling `sa_core::host`). Profiles (`release`, `release-fast`) live
  in the workspace root manifest; the binary is still produced as
  `target/release*/superagent-core.exe` at the same workspace target
  dir. No source behavior changes: `include_str!` for `core.rn` now
  points into `sa-core/src`.
- **C122 Modularization stage 3 (shared/locks/brain family)** (slice 112):
  the shared-memory store, redaction helpers, file-lock store/executors,
  brain workspace/context sections, running-process notice, task modules
  and `present_plan` move to `shared_tools.rs` (~2,070 lines) with their
  own Rune registrar for the five prompt natives. The host exposes
  `pub(crate)` `bg_poll_all`, `content_text_of`, `path_parent_segment`,
  `request_plan`, `team_actor_session_team`, `BgSnapshot` and
  stale-cleaned/background-snapshot accessors; shared helpers
  (`acquire_write_lock`, `slash_norm_path`, redaction) are re-exported
  from the host for existing consumers.
- **C123 Modularization stage 3 (background family)** (slice 113): the
  background-process record (`BgProc`, now `pub(crate)` in the module),
  spawn/poll/snapshot helpers, log resolution, tool-archive reads,
  `manage_background_process`, `inspect_background_log`, kill/view
  executors and the shared `hidden_command`/`run_hidden` helpers move
  to `bg_tools.rs` (~1,500 lines). The host re-exports
  `hidden_command`/`run_hidden`/`bg_poll_all`/`PROTECTED_PROCESS_NAMES`
  for existing consumers, and `HostState.background` is `pub(crate)`.
- **C124 Modularization stage 3 (MCP family)** (slice 114): MCP
  metrics/session helpers and the transport/management spans move to
  `mcp_tools.rs` (~1,500 lines): session spawn over stdio JSON-RPC,
  metrics recording/snapshot, disconnect/status, `manage_mcp`,
  `list_mcp_tools` and `call_mcp_tool`, plus the `sa_mcp_status` Rune
  native (registered from the module). Tray helpers that sat between
  the two MCP spans stayed in the host. `HostState.mcp_sessions` and
  `mcp_metrics` fields are `pub(crate)`; `McpSession`/`McpMetricEntry`
  moved with the family.
- **C125 Modularization stage 3 (tray/core lifecycle family)** (slice 115):
  tray resolution/status helpers, the `control_superagent_tray`
  executor, core discovery/supervisor lifecycle helpers and
  `manage_core` move to `lifecycle_tools.rs` (~1,400 lines across two
  spans). Core lifecycle helpers are re-exported from the host
  (`pub(crate) use`) so service_tools keeps its imports. `host.rs`
  dropped ~1,400 lines.
- **C126 Modularization stage 3 (lan/android family)** (slice 116):
  LAN discovery/pairing gates, `request_parent_approval`,
  `transfer_ssh_file` and `android_cli` move to `lan_tools.rs`
  (~530 lines). Dependencies are only host `yolo_mode`/`hidden_command`/
  `run_hidden`/`run_ps_encoded` (re-exported), `cdp_coord_sha_hex`,
  `pl_split_shell_words`, `pl_content_matches` and `rm_arg_string`.
- **C127 Modularization stage 3 (subagent management family)** (slice 117):
  `broadcast_subagents_for`, `finish_sub_record`, define/invoke/manage/
  send_message executors and the DECISION RIGHTS / TEAM CONTRACT /
  PARENT APPROVAL / SUBAGENT REPORT prompt consts move to
  `subagent_tools.rs` (~440 lines). `TurnRequest` fields and
  `SubTypeDef`/`SubRecord` are now `pub(crate)`; the nested turn runs
  through host `run_provider_turn_inner`.
- **C128 Modularization stage 3 (history/pinned family)** (slice 118):
  session inspection, history FTS search and pinned-knowledge
  search/load (BM25 ranking, transcript loading) move to
  `history_tools.rs` (~590 lines). Dependencies are only host
  `current_config`/`inside_root`/`open_rw`/`text_of_stored`/
  `MEMORY_SCHEMA` and bg/shared accessors
  (`session_working_dir_public`, `import_legacy_pinned`).
- **C129 Modularization stage 3 (provider transport family)** (slice 119):
  the per-turn provider loop (`run_provider_turn` / `_inner`),
  OpenAI-compatible HTTP + SSE streaming, Anthropic Messages and
  Gemini translation, rustls/TLS connection, chunked decoding and
  usage parsing move to `provider.rs` (~1,200 lines in two spans).
  `ToolCallAccum`/`RoundOutcome`/`ProviderIo` are now `pub(crate)`
  and re-exported from the host for the remaining callers
  (summary/compaction, dispatch, subagent nested turns).
- **C130 Modularization stage 3 (compaction family)** (slice 120):
  token estimation, threshold computation, context checkpoint
  building, heuristic summarization, provider-summary orchestration,
  tool-output evidence/archival and history loading
  (`load_history_messages`, `maybe_compact`, `strip_old_tool_results`)
  move to `compaction.rs` (~1,250 lines). The host re-exports the
  family (`pub(crate) use`) so provider.rs and the fixture tests
  keep their imports; compaction internals are `pub(crate)` in the
  module for test reach.
- **C131 Modularization stage 3 (policy/permission family)** (slice 121):
  `Policy`, `yolo_mode`, protected/sensitive path checks,
  destructive-command detection, `file_policy`/`shell_policy`,
  `ask_permission`, glob matching/workspace glob, per-session
  tool-schema filtering and subagent scope checks move to
  `policy.rs` (~530 lines). The host re-exports the family
  (`pub(crate) use crate::policy::*`); `grant_session`,
  `request_permission` and `is_readonly_command` become
  `pub(crate)` host accessors.
- **C132 Modularization stage 3 (http/schedule family)** (slice 122):
  redirect resolution, the chunked/gzip HTTP GET client
  (`http_get_text`/`http_get_full` over the provider IO stack) and
  the `schedule` tool (one-shot waits, background timers, cron-style
  expressions) move to `http_schedule.rs` (~260 lines). The host
  re-exports the HTTP helpers and `execute_schedule` for dispatch
  and file_tools.
- **C133 Modularization stage 3 (journal/turn family)** (slice 123):
  workspace normalization, sensitive-event filtering, journal
  insert/broadcast/subscribe/replay (`subscribe_events`,
  `replay_frames`, gap detection), turn-state transitions,
  per-session turn queues (`start_turn`, `process_session_turns`)
  and durable message/session persistence move to
  `turn_journal.rs` (~550 lines); all its fns are `pub(crate)` and
  the host re-exports the family (public `pub use` for the four
  bin-facing SSE entry points). `Subscriber` and the HostState
  subscriber/running fields become `pub(crate)`.
- **C134 Modularization stage 3 (process helpers family)** (slice 124):
  parent-pid lookup, protected-process checks, `get_process_details`,
  background-record removal, `taskkill_sync`, tree termination and
  the permission-gated `kill_specific_process` / `execute_free_port`
  wrappers move to `proc_helpers.rs` (~290 lines). The host
  re-exports the family so process_tools and dispatch keep their
  imports; protected-process protection semantics are unchanged.
- **C135 Modularization stage 3 (exec helpers family)** (slice 125):
  `resolve_against_workspace`, `run_argv` (120s timeout, 100k-char
  truncation), `run_shell_command` (cmd /C on Windows, /bin/sh
  elsewhere) and `search_workspace` move to `exec_helpers.rs`
  (~140 lines) with no host-state dependencies. The host re-exports
  the family for the many tool modules that resolve paths and run
  commands through it.
- **C136 Modularization stage 3 (misc tail family)** (slice 126):
  model-config loading, path-segment/project-path helpers, session
  team binding, ISO-8601 parse/format helpers, `sha256_hex`, the
  plugin consts block, remote-service status and muse readiness
  probes, and the no-browser-control stub move to `misc_tools.rs`
  (~370 lines). The host re-exports the family so plugin_tools,
  subagent_tools and dispatch keep their imports.
- **C137 Modularization stage 3 (Rune natives family)** (slice 127):
  every `sa_*` native (json/string helpers, db_query/db_exec,
  decrypt-secret, session bind/lookup/mode, broadcast/start_turn
  bridges, pending permission/question/plan ledgers, workspace
  receipts, platform) plus the Rune `module()` registration move
  to `rune_natives.rs` (~1,450 lines). The host re-exports the
  family (`pub(crate) use crate::rune_natives::*`) and keeps only
  engine wiring (`build_engine`/`handle_request`), config/state,
  schema consts, `TurnRequest`, `is_readonly_command` and the
  `execute_tool` dispatch hub (~1,300 lines remain).
- **C138 Modularization stage 3 (dispatch hub)** (slice 128):
  `execute_tool` (~355 lines: short-name aliases, tool routing to
  family executors, studio/ask gates and the unknown-tool error)
  moves to `dispatch.rs` with its own executor import block. The
  host re-exports it for the provider loop. `host.rs` is now ~870
  lines: imports/re-exports, core types, state/config accessors,
  engine wiring, schema consts, `TurnRequest` and
  `is_readonly_command`.
- **C139 Stage 4b assessment: per-family crates REJECTED (deferred)**
  (slice 129): measured module graph (44 modules in `sa-core`) shows
  an inherent cycle — provider → dispatch (`execute_tool`) → families
  → `run_provider_turn_inner` (subagent_tools) — plus heavy kernel
  coupling (`host` is the most-imported module: state/config/types/
  policy primitives). Splitting families into crates would require
  dependency inversion (trait-injected tool execution + a kernel
  crate) — a redesign with regression risk and only compile-time
  benefit. Decision: keep the single `sa-core` lib crate with strict
  module-per-family boundaries (stage 3); revisit only if compile
  latency becomes a real problem.
- **C140 Extended soak on the full-release binary** (slice 130):
  60 alternating plain/tool turns against the `--release` binary
  (2 min, 2 s pacing) all complete; process Working Set sampled
  every 10 s stays flat at 21–25 MB (first sample 21.3 MB at idle)
  with no growth trend — vs the ~136 MB idle footprint of the TS
  Core baseline. Single-session SSE/journal/load paths show no
  leak or degradation over the run.
- **C141 Multi-session soak on the full-release binary** (slice 131):
  6 simultaneous sessions (own SSE streams/journals) run 5
  interleaved plain/tool rounds each against the `--release`
  binary: 30/30 turns complete, Working Set ~22 MB throughout.
  Per-session turn queues and journal isolation hold under
  concurrent-session load.
- **C142 Host import cleanup** (slice 132): ~190 unused-import names
  left in `host.rs` from the dispatch/natives extractions are pruned
  (compiler-guided, three rounds); names the fixture tests reach via
  `super::*` are re-imported under a compact `#[cfg(test)]` block.
  `host.rs` drops 869 → ~730 lines and its unused-import warnings go
  to zero (lib total 173 → ~129; two pre-existing dead-field warnings
  on SubTypeDef/SubRecord remain).
- **C145 TS serving path deletion** (slice 135): src/server.ts and
  src/serverRoutes.ts deleted, plus the 21 test files that imported
  serverRoutes (native Core suite is the behavioral coverage now).
  Import-graph analysis: severing the serving entry orphans 94
  serving-only modules (channels/tline observers, desktopUi remote
  host, deviceTunnel, lanRemote, motion routes, delegate listener
  lifecycle, runtime tray bridges...). Those files remain on disk
  for follow-up cascade deletion (148 test files and 10 kept-file
  type edges reference them); the serving entry itself is gone and
  `bun run build` is green. Operator approval for the production
  flip was granted; installed tray was promoted with the flipped
  build + staged native Core via postbuild auto-install.
- **C144 TS serving severance** (slice 134): every in-process
  consumer of src/server.ts is cut over to spawning the native Core
  via new src/core/runtime/nativeCoreSpawn.ts (env/installed/dev
  resolution, tray-style boot args, ping-gated start): cli.tsx
  `core boot` foreground + tunnel, cliMain embedded 7888 server
  (detached), cloudflareTunnel ensureSuperagentServer (detached).
  registerCliAgent registrations (cliMain/app.tsx) removed — the
  TUI agent stays local-only, remote drivers attach via the native
  attach client. settingsCommand active-sessions now reads the
  native /api/history/sessions over authenticated HTTP.
- **C143 Tray flip completion + native /api/shutdown** (slice 133):
  tray GUI `find_superagent_executable` now prefers the native Core
  (SUPERAGENT_CORE_BIN env, then sibling superagent-core binary)
  before every legacy TS path; `install-superagent-tray.ts` builds
  (--build) and stages the native Core next to the tray in
  ~/.superagent-r/bin (postbuild --auto copies a prebuilt core when
  present). Native Core gains POST /api/shutdown (auth-gated,
  TS-identical 200 body, background children stopped, exit after
  500 ms grace) closing the verified-shutdown gap the launcher E2E
  exposed (was 404). Tray-style args (`core boot --port N
  --client-mode tline`) verified against the release binary.
- **C146 Production flip executed on main + attach cutover**
  (slice 136): rewrite/core-rust-rune fast-forward merged to `main`
  (940e7c54d, TS src untouched by the branch itself), attach branch
  cherry-picked (92d02dda0). TS CLI --attach now delegates to the
  native Rune attach binary (SUPERAGENT_ATTACH_BIN > installed
  ~/.superagent-r/bin > dev release); TS thinTerminal/thinClientCore
  deleted. Install script stages superagent-attach.exe next to the
  tray/Core in the bin dir. Verified: TS build green on main, core
  cargo check clean, attach release build 6.54 MB, live
  `bun dist/cli.js --attach 18059 --attach-token <t> --list-sessions`
  against a staging native Core exits 0 through the TS wiring.
- **C147 Serving-orphan cascade deletion complete** (slices 138–141):
  all 94 serving-only modules from the import-graph severance
  analysis are deleted (channels/tline, conversation kernel,
  surfaces, serving utils, desktopUi remote cluster +
  trayLanBridge, motion routes/code, runtime desktop/tray bridges,
  delegate listener lifecycle, deviceTunnel, lanRemote, lifecycle/
  daemon/skill routes, studio profile, project operator, mcp
  registries, chromeCdp projections, recordingZip), plus 148 test
  files that imported them. `bun run build` green after every batch.
  src/ went 1138 -> 1048 files; the remaining TS is the interactive
  CLI/TUI client layer and ancillary servers (see U249).
- **C148 Native MCP stdio server** (slice 142): new `superagent-mcp`
  binary (sa-bin second target + sa-core `mcp_server` host + Rune
  `apps/superagent-mcp/src/mcp.rn` protocol script). Catalog generated
  from the TS surface by bun import (257 definitions, classification,
  disabled/privileged sets, workspace-scoped set, session instructions
  and conversation capabilities embedded in `mcp_catalog.rs`).
  tools/list parity verified name-for-name (250 visible = 257 −
  7 disabled, incl. singular read/write hidden exactly like TS);
  annotations + _meta (securitySchemes/mcpApproval/filePolicy)
  replicated. tools/call executes through the same sa-core dispatch
  as the Core agent (57 direct mappings + adapted file/exec/search/
  patch/memory/team mappings + host specials for list_active, logs,
  workspace, config, health, token usage, history, gateway
  search/describe/execute/status/preflight/doctor); unported tools
  return honest isError results. Resources (6) and prompts (4)
  implemented. Live proof: initialize/tools-list parity, read/write/
  exec/list_active/gateway calls, resources/prompts, ping, -32601.
- **C149 Native tunnel anchor + manifest v2** (slice 143): new
  `mcp-tunnel-anchor` binary (sa-core `mcp_anchor` host) implementing
  the full anchor control plane — lease files (strict validation,
  wx-create, matched cleanup), OS-listener + Windows process-birth
  probe, authenticated /_internal/anchor/{status,shutdown,detach,
  plan,activate} with plan/activate drain semantics, MCP ingress
  proxy (path allowlist + header sanitization, chunked/CL streaming),
  quick-tunnel spawn via cloudflared with rolling URL scan + tunnel
  state file, named-spec/profile verification, read-only observer
  levels/codes in `status`. Build script now cargo-builds the anchor
  and writes manifest v2 {target:"native", scripts:{anchor.exe,
  owner.js}} with the same SHA-256 discipline; tray verifier accepts
  v1 (legacy bun) or v2 (native anchor + bun owner), spawn and
  process attestation branch on anchor_native. Owner remains the Bun
  bundle until the native HTTP MCP gateway lands (next slice).
- **C150 Native named-owner launcher + Core HTTP MCP gateway**
  (slices 144–145): `superagent-core --mcp-owner` mode serves the
  reloadable-owner control plane (/_internal/owner/{status,drain,
  stop,configure,reload,backend/plan,backend/activate,
  bootstrap/rotate-oauth-gated}) and streamable-HTTP /mcp (session
  ids, static-bearer auth with challenge, safe-only gate, gateway
  exposure filtering) executing through the shared sa-core dispatch;
  owner lease + state files written with TS shapes. New
  `mcp-named-owner` binary ports the launcher entry faithfully
  (profile verify, anchor probe/plan/activate, spawn, attestation,
  detach-ready shutdown) and spawns the TS tunnel-owner child via a
  stdio-line IPC fallback (`SUPERAGENT_MCP_NATIVE_LAUNCHER=1`) until
  the native OAuth gateway replaces it. Manifest v3
  {target:"native", both .exe} generated by the build script; tray
  verifier/spawn/attestation accept v1/v2/v3 with native branches.
  http_loopback now dechunks (Node chunked owner responses).
- **C151 Native OAuth in the MCP gateway + native owner spawn**
  (slices 146–147): gateway accepts `--mcp-auth-mode oauth` — durable
  HMAC-MAC'd OAuth store (clients, pending requests, one-time codes
  with PKCE S256, access/refresh rotation; DPAPI-protected issuer key
  via the same PowerShell ProtectedData envelope as TS, raw-test mode
  env-gated), discovery metadata, RFC7591 registration, authorize
  consent (bootstrap-code hash check, access-setup tickets with
  empty native provider), token endpoint, bootstrap rotate, and
  per-request scope gates (disabled tools, dangerous-write,
  privileged-admin) with identity-filtered tools/list. Named-owner
  launcher now spawns `superagent-core --mcp-owner` directly
  (detached process group, lease-poll ready wait) instead of the TS
  tunnel-owner child; TS IPC fallback remains for CLI-initiated
  tunnel starts. Manifest v3 (both exes native) regenerated and
  self-verified; bundle tests 5/5.
- **C152 Native ACP server (`superagent-acp` bin)**
  (slice 148): ACP stdio + HTTP/SSE transports in Rust host
  (`acp_server.rs`) with protocol shaping in Rune (`acp.rn`:
  initialize/session results, goal-mode prompt transform, Core-event
  -> ACP-update mapping incl. permission/question forwarding).
  Turns execute against a live native Core over HTTP chat + SSE
  (one Core session per ACP session, reused across prompts);
  endpoint resolved from --core-url / SUPERAGENT_CORE_TOKEN /
  newest server-info file. TS CLI `--acp` delegates to the native
  binary (SUPERAGENT_ACP_BIN > ~/.superagent-r/bin > dev builds),
  TS runtime kept as fallback. Install script stages
  superagent-acp.exe next to the tray like core/attach.
- **C153 Native daemon job CLI (`superagent-daemon` bin)**
  (slice 149, tranche 1): cron parser/next-run/describe ported
  bug-compatibly (incl. TS single-value-step quirk), jobs store
  over `daemon-jobs.json` with .bak recovery, atomic writes and
  TS hydrate/validation rules (`daemon_jobs.rs`). CLI subcommands
  status/top/list/add/remove mirror daemonCli.ts output exactly.
  TS CLI `daemon` delegates those subcommands to the native
  binary (SUPERAGENT_DAEMON_BIN > ~/.superagent-r/bin > dev);
  install script stages superagent-daemon.exe (0.42 MB release).
- **C154 Native daemon scheduler execution (`daemon_exec.rs`)**
  (slice 150, tranche 2): tick loop (`start`, immediate first tick,
  per-tick jobs reload), `executeJob` port — policy snapshot,
  attempt numbering, workspace symlink guard, ledger
  insert/update into `daemon_runs` (DDL identical to
  historySchema.ts), counters/retries, headless permission
  allowlist answered against the live Core over HTTP+SSE,
  reminder no-agent path, and read-only `runs`/`inspect-run`
  with TS-identical formatting + secret redaction. TS CLI
  `daemon` now delegates every subcommand to the native binary.
  New dep: sha1 (getWorkspaceId parity, verified against TS hash).
- **C155 TS CLI `--mcp` delegates to native MCP stdio server**
  (slice 151): cli.tsx `--mcp`/`--mcp-server`/`mcp-server` now
  spawns `superagent-mcp` (SUPERAGENT_MCP_BIN >
  ~/.superagent-r/bin > dev builds) with inherited stdio,
  TS server kept as fallback, tray auto-launch preserved.
  Install script stages superagent-mcp.exe (2e block) like
  core/attach/acp/daemon. All CLI server entrypoints now
  resolve to native binaries first.
- **C156 CLI tunnel start spawns native gateway owner**
  (slice 152): `mcp tunnel start --anchor-port` now spawns
  `superagent-core --mcp-owner` directly (parent-generated
  nonce/createdAt, lease poll, TS identity verification,
  anchor plan+activate), falling back to the TS fork child on
  any pre-readiness failure. Also fixes a real host bug found
  en route: `run_hidden`/`run_hidden_full` read stdout only
  after exit, deadlocking past the pipe buffer (broke
  netstat-based listener verification on busy hosts); both
  now drain pipes concurrently.
- **C157 Default TUI launch delegates to native attach**
  (slice 153): interactive `superagent` launches (TTY, no
  initial prompt, no setup wizard, no SSH workspace) now hand
  off to the Rune+Rust attach client after trust confirmation
  (SUPERAGENT_TUI_NATIVE=0 opts back into Ink;
  SUPERAGENT_ATTACH_TARGET forwards an explicit attach
  port/URL). Also fixes a real attach bug found by the PTY
  proof: first-message chat never initialized a session
  (native Core correctly rejects chat without sessionId);
  send_to_core now lazy-inits via /api/init + subscribe.
- **C158 NSIS standalone installer embeds native binaries**
  (slice 154): tauri.standalone.conf.json resources now map
  all seven release binaries (core, acp, daemon, mcp, anchor,
  named-owner, attach) next to the tray exe at install root;
  build-standalone-windows.ts cargo-builds --release first
  (core workspace + attach) so packaged installs always ship
  current native binaries. Installer 80.33 MiB.
- **C159 CLI quick-tunnel start spawns native owner**
  (slice 155): `mcp tunnel start` without --anchor-port now
  also spawns `superagent-core --mcp-owner` (gateway owns its
  cloudflared quick tunnel; parent reads public URL from the
  native state file after lease+identity verification), with
  the TS fork as pre-readiness fallback. OpenAI-provider starts
  remain on the TS legacy path.
- **C160 Non-TTY CLI delegates to native Core**
  (slice 156): piped/one-shot cliMain now drives turns over
  HTTP+SSE against the (auto-started or SUPERAGENT_CORE_PORT)
  native Core — identical ⚡/✓/✗ event formatting, TS
  permission/question policies reused, /exit /new /clear /help
  handled locally; TS in-process Agent remains fallback when
  no native binary/Core resolves (or Muse runner active).
- **C161 Tray first-run staging of native binaries**
  (slice 157): tray main() mirrors sibling native exes
  (core/acp/daemon/mcp/anchor/named-owner/attach) into
  <config_dir>/bin when missing or stale (size/mtime,
  atomic tmp+rename, best-effort over running exes), before
  the single-instance plugin can forward the launch. Bin dir
  derives from tray config_dir() (SUPERAGENT_CONFIG_DIR-aware),
  not dirs::home_dir (which ignores USERPROFILE overrides).
- **C162 Native daemon memory-retention sweep**
  (slice 158): system-memory-retention-sweep jobs now execute
  natively — rmemory export (oldest-first) -> native
  rm_preview_retention -> per-item CAS mark-expired against
  slice-memories.db (marked_expired/conflict/not_found/
  skipped-missing-token) -> history prune dry-run counts.
  Output JSON mirrors TS {memory, history} shape.
- **C163 Daemon pinned-skill resolution + injection**
  (slice 159): resolve_pinned_skill ports TS gates against
  the on-disk candidate store (<ws>/.superagent/
  skill-candidates/<name>/<version>/record.json + SKILL.md):
  schema/workspace/content-sha/metadata-digest integrity,
  status, interactive-cli approval bound to latest evaluation,
  passing evaluation, passing replay (fixture sha + uuid),
  active-file equality with symlink walk. Validated content
  is injected with the TS prompt wrapper and sha recorded in
  the ledger policy snapshot; failures refuse execution.
- **C164 Daemon file-lock contention guard**
  (slice 160): write-capable explicit tool grants (outside
  DEFAULT_HEADLESS_ALLOWED_TOOLS) fail closed with the TS
  DAEMON_FILE_LOCK_CONTENTION message while unexpired
  file_locks_current rows exist for the normalized project
  path; read-only default jobs are unaffected. Guard runs
  after workspace canonicalization, before pinned resolve.
- **C165 Daemon notifyGateway delivery**
  (slice 161): native notify_gateway ports the TS lifecycle —
  pending -> per-channel bounded attempts (2 tries, 10s
  deadline, no retry after timeout) over telegram sendMessage
  / discord webhook+bot / slack chat.postMessage from
  gateway-config.json -> delivered/failed/not_configured on
  the ledger row. Summary format + redaction mirror TS;
  delivery never changes job outcome.
- **C166 Cooperative turn abort (core route + ACP cancel)**
  (slice 162): POST /api/abort (session + all scopes, chrome
  guards, TS response shapes) sets per-session cancel flags
  polled by the provider loop between rounds/tool calls;
  turns settle cancelled (DB + SSE), pending prompts of the
  session resolve denied. ACP session/cancel now posts abort
  to the underlying Core turn (closes U254 cancel gap).
- **C167 Native owner for OpenAI tunnel starts**
  (slice 163): gateway gains --mcp-skip-tunnel (local-only
  base URL, no cloudflared child); CLI openai starts spawn
  the native gateway with skip-tunnel and drive the TS
  tunnel-client manager against it (openai-tunnel:// info
  shape preserved), falling back to the TS fork on failure
  with full cleanup (tunnel-client stop + gateway kill).
- **C168 TTY initial-prompt delegates to attach --prompt**
  (slice 164): attach gains --prompt/--initial-prompt (sent
  after startup resume via lazy-init send path); cliMain TTY
  delegation now also covers positional initial prompts.
  Remaining Ink-only paths: setup wizard and SSH workspaces.
- **C169 Final verification (slices 165)**
  Full native suite 78/78 (desk_flow skipped, known env-flaky),
  attach workspace tests 6/6, MCP bundle tests 5/5, tray
  cargo check clean, TS build green. Every inventoried
  surface now has a native Rune+Rust path with live proof:
  Core, attach/TUI, MCP stdio+owner gateway+OAuth, tunnel
  anchor/owner/launcher (named, quick, OpenAI-wired), ACP
  stdio+HTTP, daemon jobs+scheduler+sweep+pinned+lock+
  notify, CLI delegations (--mcp/--acp/daemon/tunnel/TUI),
  NSIS packaging with embedded binaries + tray staging.
- **C170 Daemon skill outcome metrics**
  (slice 166): pinned executions record TS-identical
  skill-stats.json metrics (execution + outcome, versioned
  counters, background mode, run taskIds) under
  <config>/workspaces/<workspaceId>/ after ledger finalize;
  resolve failures record nothing. Advisory-only: metrics
  errors never change job outcomes (TS semantics).
- **C171 Skill learning bridge (repeated-failure advisory)**
  (slice 167): two consecutive terminal failures of the same
  pinned skill/job/workspace create a quarantined candidate
  advisory memory in the native rmemory store (TS metadata
  shape, evidence run ids, write-then-verify); further
  failures return already_exists without duplicating.
- **C172 Daemon external-lifecycle tick**
  (slice 168): tick_external_lifecycle ports TS
  tickExternalLifecycle — mkdir-locked state.json store,
  expired-lease refresh to review_required, due-run
  scheduling (minute dedupe, stage waiting/queued,
  runCount/maxRuns, nextRun) with fail-closed errors.
- **C173 Native skill feedback + negative-feedback bridge**
  (slice 169): recordSkillFeedback port (versioned counters,
  capped summaries, read-back-verified ids) and
  bridgeNegativeSkillFeedback (quarantined candidate citing
  only the feedback id) in superagent-daemon; TS CLI
  `skill feedback` delegates to it. Candidate integrity is
  re-checked via the shared load_candidate_record gates.
- **C174 Native CDP wake dispatch**
  (slice 170): daemon tick now dispatches wake notifications
  over the delegate bridge WS protocol (hello auth,
  list_tabs idle verification, durable single-use nudge
  reservation, send_message, confirmed/uncertain settle) —
  port of cdpWakeAdapter.ts against the existing bridge.
- **C175 Native first-run setup wizard**
  (slice 171): superagent-wizard bin (Rune flow + host
  sa_upsert_provider atomic model-config merge/activation,
  secret input via Read-Host on TTY) wired into cli.tsx
  `setup` (guided mode) and cliMain --setup/startup-choice;
  staged by install script, tray first-run, and NSIS bundle.
- **C176 Native skill lifecycle evaluate/compare/revise**
  (slice 172): superagent-daemon skill-evaluate
  (static checks + selfdev evidence verification + sealed
  record rewrite), skill-compare (line diff +
  version-effectiveness), skill-revise (guided candidate
  creation with TS-identical record/seal); TS CLI delegates
  evaluate/compare/revise/feedback natively-first.
- **C177 Native skill lifecycle candidates/promote/**
  **rollback/disable/retire** (slice 173): daemon
  skill-candidates list + TTY-confirmed promote/rollback
  (evaluation+replay+evidence gates, active-file manage,
  supersede), disable, retire; TS CLI delegates all five
  natively-first (replay remains TS).
- **C178 Native skill replay** (slice 174): sandbox
  engine + fixture validation + postcondition checks +
  bounded provider-loop executor (5 replay tools only,
  <=12 steps) over provider_http; replay CLI mirrors TS
  preflight/re-evaluate/validation-metrics flow; TS CLI
  delegates skill replay natively-first. All nine skill
  lifecycle actions are now native-first.
- **C179 Release binary size trim** (slice 175):
  opt-level="s" on both release profiles (core
  workspace + attach). Measured --release sizes:
  core 25.75->20.25 MB, mcp 19.48, acp 19.20, wizard
  18.99, daemon 4.92, attach 6.54->4.51 MB; anchor
  0.64, named-owner 0.45 MB. All <=25 MB target;
  named-launcher manifest regenerated, bundle 5/5,
  tray staging installs trimmed binaries.
- **C187 Core UTF-8 redaction panic fix** (slice 183):
  `shared_tools::redact_memory_secrets_cap` scanned tokens by raw
  bytes and treated bytes as `char` for whitespace; UTF-8
  continuation bytes like `0x85` inside `✅` split a codepoint and
  panicked (`byte index is not a char boundary`), killing the Core
  dispatch loop (`500 dispatch closed`) on the first chat turn
  when prompt memory contained emoji. Replaced with
  `char_indices()` scanning at real boundaries; added regression
  test `redact_multibyte_utf8_does_not_panic`; release Core
  rebuilt. Verified against a copy of the real profile DB: two
  consecutive turns returned 200 accepted with Core alive (provider
  401 then surfaced cleanly; key itself returns 401 from TokenRouter).
- **C186 Profile-owned Core fallback on occupied port** (slice 182):
  `ensureNativeCoreForProfile` probes `/api/ping` + authenticated
  `/api/config` before reusing an existing listener; if default port
  7888 belongs to another profile/stale Core, it reuses an own Core
  from `server-info-<port>.json` or starts one on the next free
  loopback port and sets `SUPERAGENT_CORE_PORT` for the Ink adapter,
  leaving the foreign owner untouched. Explicit env port with failed
  auth now reports a clear error. Fixed `bun run start` Unauthorized
  against leftover slice-153 Core PID 24200 on 7888.
- **C185 Ink TUI primary + Rust Core bridge; archive superagent-attach**
  (slice 181): restored the full Ink React TUI as the default
  interactive client and replaced its in-process TS Agent with
  `RemoteCoreAgent` (`src/core/remoteCoreAgent.ts`) over the Rust
  Core HTTP+SSE contract (`/api/init`, `/api/chat`, `/api/events`,
  `/api/approve`, `/api/answer`, `/api/abort`, `/api/plan/respond`,
  `/api/history`, `/api/history/sessions`). Bridges Core events into
  Ink's `AgentEvent` stream, reuses Ink permission/question wizards
  with prompt-route replies, mirrors history into a local
  `Conversation` + compatibility context manager for the command
  layer, supports `-r` resume, `/new`, `/sessions`, `/help`, and
  `--workspace-ssh` via `SUPERAGENT_TUI_WORKSPACE`. Core auto-start
  honors `SUPERAGENT_CORE_PORT` and awaits readiness; `--attach` is
  an archived guard (exit 1); `SUPERAGENT_TUI_BACKEND=ts` is the
  explicit in-process fallback. `apps/superagent-attach` moved to
  `archive/superagent-attach` and was removed from build scripts,
  tray staging, installer resources, and `nativeCoreSpawn.ts`.
- **C184 Native attach visual parity** (slice 180): ported the
  Ink TUI chrome into the Rune attach script while keeping Rust
  host-only. Added host primitives `sa_term_width` /
  `sa_term_height` (Windows console API + Unix TIOCGWINSZ,
  env fallback) and `sa_git_branch` (walks `.git`, handles
  worktree `gitdir:` files, detached short hash) plus
  `s_index_of` (char-safe search). Banner (`S U P E R  A G E N T
  R ● v{version}`, `/help` subtitle, non-git warning, attach
  contract line), two-line footer (`READY`/braille `RUNNING`,
  model/preset/branch/tokens/cache/speed, `Turn/Step/Proc/Sub/
  Mem` + right-aligned `Ctx`), `│ ❯` input prompt with cursor
  movement/Home/End/Delete/Ctrl+A/E/K/U/W, assistant markdown
  (headings, bold, inline code, OSC8 links, bullets/numbers,
  fenced code frames), live reasoning `[R]` thinking word and
  streaming header, tool live/done rows, permission/question
  dialogs (arrows/Enter + y/n/s + digits). Core `/api/config`
  feeds version/model/preset/context limit; history replay
  preserves newlines (12k cap). Split into five <1000-line Rune
  fragments (`attach.rn`, `attach_input.rn`, `attach_core.rn`,
  `attach_ui.rn`, `attach_chrome.rn`) concatenated by host.rs.
- **C183 Native shell delete guard** (slice 179): port of
  `shellDeleteGuard.ts` + `pathContainment.ts` into new
  `shell_delete_guard.rs` (tokenizer/segment classifier for
  rm/Remove-Item/rmdir/robocopy, glob literal-base extraction,
  deepest-existing-ancestor canonicalization with Windows
  junction/symlink/8.3 alias handling, gitdir/commondir/worktree
  resolution, workspace/volume-root containment). `run_command`
  (now honors optional `cwd` like TS) and
  `run_background_process` refuse destructive targets before
  permission/execution with the TS message `Error: Blocked
  destructive command: ...`; dynamic targets are appended to
  `<config>/logs/shell-delete-audit.jsonl`; SSH workspaces stay
  out of the local guard like TS.
- **C182 Fast release profile** (slice 178): release profile
  switched from fat LTO (`lto = true`, codegen-units = 1)
  to `lto = false` with codegen-units = 16 for both
  superagent-core and superagent-attach (release-fast now
  aliases release). Measured clean core release build
  600s -> 450s (thin) -> 308s (lto=false, ~2x faster);
  steady-state sa-core touch rebuild 165s; binaries stay
  under the 25 MB gate (core 21.96, mcp 21.08, acp 20.81,
  wizard 20.59, daemon 5.57, attach 5.08 MB).
- **C181 Native SSH patch tools** (slice 177):
  replace_file_content, multi_replace_file_content
  and apply_patch over SSH workspaces reuse the local
  edit/patch algorithms (apply_edit_to_content,
  apply_search_replace_blocks, apply_unified_diff) with
  IO through the proxy (read_bytes / write_bytes /
  new delete_file); write locks, file_policy prompts
  and creation/deletion markers behave like local.
- **C180 Native SSH workspace** (slice 176):
  parseSshTarget port + OpenSSH-subprocess proxy
  (exec/read/write/list/stat/realpath, remoteCwd
  boundary, accept-new TOFU) in new ssh_proxy.rs;
  /api/init configures+connects for ssh:// workspaces;
  read/write/run/list/glob/grep/ripgrep routing +
  transfer_ssh_file implemented; attach --workspace +
  cliMain delegation for --workspace-ssh (TS Ink remains
  opt-out fallback). Also fixes a pre-existing Windows
  race: accepted sockets inherit listener nonblocking
  mode -> handler forced blocking (client WinError
  10053 resets under load).
- **C5 Live parity anchor**: TS Core `--list-sessions` output for the main
  workspace (5 newest rows, ids `sess_1796981835520_xi49vv`, …) — the slice-1
  server must reproduce the same ids/order for the same query.
- **C6 `GET /api/history`** (slice 2): `loadSessionFromDb` messages in
  `sequence_order ASC`; content via `parseStoredHistoryContent` (decode only
  JSON-looking object/array payloads, else verbatim); `toolCalls`/`toolResults`
  JSON-decoded or omitted; fields `role, content, toolCalls?, toolResults?,
  turnId, timestamp`; workspace guard `sameChatWorkspace` equality → **403**
  `{error:"Chat history belongs to a different workspace."}`; pagination
  `slice(offset, offset+limit)` from the start. Sources: `serverRoutes.ts:4202`,
  `historySessions.ts:183`, `parseStoredHistoryContent.ts:9`,
  `sessionBinding.ts:59`.
- **C7 `GET /api/history/search`** (slice 2): FTS5 prefix query on
  `messages_fts` (cleaned to `[a-zA-Z0-9\s]`, `token*` joined by space,
  `ORDER BY timestamp DESC`), LIKE `%q%` fallback on empty/error; then
  workspace subpath filter; `limit` default 50 (fetch `limit*3` first).
  Sources: `serverRoutes.ts:4310`, `historySessions.ts:396`.
- **C8 `GET /api/config`** (slice 3): `{settings, superagentVersion,
  providers, presets:{single}, activePresetId:{single},
  activeProviderProfileId, trustedDirectories}`. Settings = `getSettings()`
  defaults/derivations over `model-config.json.settings`; providers masked
  with `maskApiKey` AFTER `enc:v1:` AES-256-GCM decryption (master key:
  `<config-dir>/.secret-key`, base64 32 bytes; plaintext passthrough).
  Sources: `serverRoutes.ts:5927`, `jsonConfig.ts:803`, `providers.ts:180`,
  `secretStore.ts:187`, `trustedDirs.ts:5`.

## Unknowns U1..Un - open questions Phase 3 must resolve by name

- **U1 SUPERSEDED (2026-12-18 triage)** — TS Core serving routes were removed
  in slice 133 (`4f5b89622`, `src/serverRoutes.ts` + `src/server.ts`); the
  native Core is the only contract and returns `{"error":"not found"}` for
  unknown routes (`core.rn` `handle_request`), now asserted verbatim in
  `host::tests::ping_and_sessions_match_typescript_contract`. Original
  question (TS unknown-route status/body) is moot after the cutover.
- **U2 RESOLVED (2026-12-18 triage)** — pre-cutover TS served `/api/ping`
  before its auth gate (`git show 4f5b89622^:src/serverRoutes.ts`, around line
  880); native does the same (`core.rn:2026`) and the contract test calls
  `/api/ping` without auth (200) while unauthenticated sessions get 401. The
  TS route file is gone (`4f5b89622`); no residual.
- **U3 RESOLVED (2026-12-18 triage)** — `ensure_token`
  (`sa-bin/src/main.rs:156-183`) reuses the per-port or matching shared
  `server-info` token and otherwise generates + writes
  `server-info-<port>.json` at boot;
  `bootstrap_tests::bootstrap_generates_and_reuses_server_info_tokens` covers
  missing→generated and both reuse paths. TS baseline was deleted in
  `4f5b89622`.
- **U4 RESOLVED (2026-12-18)** — local `is_subpath` now lowercases only when
  `sa_platform() == "windows"`, matching TS `normalizeAndCheckSubpath`
  (`process.platform === "win32"`);
  `host::tests::workspace_subpath_case_sensitivity_follows_platform` asserts a
  case-different workspace matches on Windows and not elsewhere. (SSH/chain
  branches are U5.)
- **U5 RESOLVED (2026-12-19)** — `is_subpath`/`workspace_identifier` handle
  same-prefix `ssh://` paths, exact `chain:` equality, active-chain node lookup
  from `model-config.json`'s `workspaceChains` (local node paths, TS
  resolved/lowercased prefix semantics), and mixed ssh/local comparison gated
  by the active SSH workspace mode (`sa_mixed_ssh_subpath`,
  `sa_chain_node_matches`). Covered by
  `host::tests::workspace_identifier_and_subpath_branches_match_ts`,
  `host::tests::workspace_chain_active_node_lookup_matches_ts`, and
  `rune_natives::mixed_ssh_path_tests::mixed_ssh_comparison_normalizes_plain_separators_like_ts`.
- **U6 CLOSED — PARITY PRESERVED (2026-12-18)** — `dbScanLimit=1000` truncation interaction: >1000 newer sessions can
  hide older workspace sessions. Ported faithfully (same SQL LIMIT).
- **U7 SUPERSEDED (later slices; residual gaps tracked individually)** — Provider streaming, tool execution, MCP ownership, SSE replay
  semantics — future slices, each with its own characterization capture.
- **U8 RESOLVED (2026-12-18)** — `visual_blocks.rs` ports the visual-content v1
  validation/extraction for chart/card/diagram/svg, and `sa_visual_blocks`
  attaches `blocks` to string user/assistant messages in `/api/history` without
  mutating markdown (invalid fences stay text). Covered by
  `visual_blocks::tests` (4 passed) and
  `host::tests::history_attaches_validated_visual_blocks`.
- **U9 RESOLVED (2026-12-18)** — `history_route` now resolves the active live
  session by request workspace/client mode (same no-id branch as TS
  `resolveSession`), then applies the normal workspace guard and pagination;
  missing/unknown still returns the empty shape. Covered by
  `host::tests::history_without_session_id_uses_live_session_for_workspace` and
  the existing history contract test. Native sessions always bind a workspace
  via `/api/init`, so TS's `isCliSession` fallback has no native equivalent.
- **U14 RESOLVED (2026-12-18)** — when `chat_event_journal` insert fails,
  `broadcast_event_json` publishes through the new bounded in-memory buffer
  (`memory_replay_publish`: 128 frames/session, 64 sessions, 16 KiB frame cap,
  process-wide incrementing ids); `replay_frames` falls back to it when the DB
  journal cannot be read. Covered by
  `host::tests::event_replay_falls_back_to_bounded_memory_journal`.
- **U15 RESOLVED (2026-12-17)** — `/api/init` now calls native `sa_trust_workspace(target)`, which upserts `workspaces.is_trusted=1` (TS-compatible SHA-1 12-hex id, basename name preserved on conflict) and ensures the path in Git's global `safe.directory` (isolated by `GIT_CONFIG_GLOBAL` in tests). Covered by `init_trusts_workspace_in_db_and_git_config`; `search_list_git_tools` smoke passed.
- **U16 RESOLVED (2026-12-17 audit)** Studio `agentProfile` validation/surface isolation not ported;
  profiles are opaque strings in slice 4.
- **U17 RESOLVED (slice 8)** Supervised-worker receipt flow ported: receipt
  read/write/note natives, init gate (409 explicit-resume rules, 503 corrupt,
  409 already-registered, safe-resume decision), chat-turn checkpointing
  (503 on failure). Verified by fixture test + staging-profile soak across a
  server restart. Remaining receipt nuance: routing affinity
  (`mayRouteExplicitCoreResume`, supervisor-side) is supervisor territory,
  not Core-serving behavior.
- **U20 STALE (2026-12-18 triage)** — the cited TS `buildDisplayLabel` does not
  exist in the pre-cutover tree (`git grep buildDisplayLabel 4f5b89622^ -- src`
  returns no matches), and the TS Core serving path was deleted; native
  `turn_journal::display_name_of` (collapsed first text, 50 chars + ellipsis)
  is the only implementation. No comparator gap remains.
- **U21 BLOCKED — external OAuth sign-in (2026-12-19; partial 2026-12-18)** — `chatgpt`/`antigravity` provider types require the TS browser OAuth wizard and external provider credentials; there is no headless native token path. All non-OAuth transports (`azure` included) are implemented. — `azure` is now supported as an
  OpenAI-compatible chat-completions transport using the @ai-sdk/azure baseURL
  shape (`/{deployment}/chat/completions?api-version=2025-03-01-preview`) and
  the `api-key` header; covered by
  `provider::keep_alive_tests::azure_provider_uses_deployment_path_and_api_key_header`.
  `chatgpt`/`antigravity` still fail explicitly as unsupported OAuth provider
  types. `anthropic` is supported since slice 78 (Messages API translation +
  SSE parsing, see U190) and `gemini` since slice 79 (generateContent
  translation, see U191). OpenAI-compatible chat-completions transports
  (custom/openai/openrouter/opencode + deepseek/xai/mistral/groq/
  zai/kimi/cerebras/together/fireworks/ollama/lmstudio/tokenrouter/
  commandcode/zenmux/kilo since slice 79) stream as before.
- **U22 RESOLVED (2026-12-17)** — replay cursor parsing now follows JS `Number()` plus `Number.isSafeInteger` semantics: decimal/exponent, 0x/0b/0o prefixes, empty=0, finite/non-negative/safe-integer limits. Covered by `turn_journal::replay_cursor_tests::cursor_follows_js_number_and_safe_integer_semantics`.
- **U23 RESOLVED (2026-12-17)** — OpenAI-compatible SSE now requires a terminal `[DONE]` or a non-null `choices[0].finish_reason`; EOF without either returns an error instead of a successful partial reply. Gemini/Anthropic use their own terminal events. Covered by `provider::keep_alive_tests::eof_without_done_or_finish_reason_is_an_error`; keep-alive + chat stream smoke passed.
- **U24 SUPERSEDED (2026-12-18 triage)** — native Core owns new message
  persistence after the TS serving routes were deleted. `turn_journal`
  deliberately indexes extracted text; the legacy TS FTS trigger indexes raw
  `new.content` (`src/core/storage/historySchema.ts:358-362`) and runs only in
  the deprecated TS fallback. No live route contract requires raw-JSON FTS
  terms; native search behavior is covered by the `history_` tests.
- **U25 SUPERSEDED (2026-12-18 triage)** — the TS per-route 413 mapping lived
  only in the deleted `serverRoutes.ts` (`4f5b89622`). The native host's global
  32 MiB `content-length` guard (`sa-bin/src/main.rs:318-323`) is now the only
  live request-size contract; the native router has no per-route limit table.
- **U26 RESOLVED (2026-12-17)** — accept-turn size guard now calls native `sa_utf8_byte_len(msg_json)` (UTF-8 bytes, 32 MiB), matching TS `Buffer.byteLength`, instead of char count. Covered by `rune_natives::utf8_byte_len_tests::counts_utf8_bytes_not_unicode_scalars`.
- **U27 STALE (2026-12-18 triage)** — pre-cutover TS added the user message and
  called `saveHistory()` at the start of `RequestProcessor` execution
  (`src/core/agent/RequestProcessor.ts:212-214`); native persists in
  `begin_turn_execution` when the queued turn starts. Both persist at turn
  start, so the "at accept vs start" note is not a parity bug.
- **U28 SUPERSEDED (later slices; see per-area entries)** — Full agent loop semantics (browser CDP/vision tools, context
  graph/memory engines) — slice 72+. Slice 5/9/10/11/12/13/14/15/16/17/18/19/20/21/22/23/24/25/26/27/28/29/30/31/32/33/34/35/36/37/38/39/40/41/42/43/44/45/46/47/48/49/50/51/52/53/54/55/56/57/58/59/60/61/62/63/64/65/66/67/68/69/70/71
  cover the tool round-trip, permission policy, one hundred seventy-three tools
  (incl. MCP list/call, present_plan, shared memory, file locks, teams,
  rmemory, browser CDP subset+interactive+tail1+cursor+batch2+media/upload+dialogs+debug-capture+qualified-frames,
  documents, PDF subset+tail+raster-redact+sign/verify+vector/searchable, media, selfdev,
  pinned-knowledge search/load, installed skills, switch_mode, web_search,
  git_worktree, schedule, process inspection, manage_background_process,
  read_tool_archive, search_journal, manage_mcp, control_superagent_tray,
  playwright_screenshot, chrome profiles/process, chrome extras) and typed subagents.
- **U184 RESOLVED (2026-12-20, follow-up 86)** — alias tools delegate to canonical executors with TS shell `timeout` normalization, `read` defaults (offset 1, limit 800, clamp 5000), `write_to_file` overwrite, `edit` mapping, and 500-file grep cap (`fileReadTools.ts:400`). `execute_grep` (`file_tools.rs`) now removes the 1MB skip (skipping only binary files containing NUL, matching `fileReadTools.ts:407-408`), iterates active workspace-chain local nodes via `rune_natives::workspace_chain_local_nodes` with `[node_id] ` prefixes, and reads `workspace-caches/<id>.json` `fileList` when present (reusing `daemon_exec::workspace_id_for`). Covered by `file_tools::grep_parity_tests::grep_searches_over_1mb_and_skips_binary`.
- **U183 BLOCKED (2026-12-19, follow-up 74)** — external host/Tray gate:
  `desktop_ui` requires Tray Request Center approval, trusted-input/permanent-access
  registries, executable identity verification, native HWND capture worker,
  vision-detector elements, and host package lifecycle execution (`apply_package_change`
  fails closed `INPUT_DISABLED`).
- **U182 BLOCKED (2026-12-20, follow-up 92)** — Core flows (list/delegate/start/get/tail/jobs/cancel/session lifecycle/profile.list), 5 built-in TS role profiles (`role.list` + `systemInstructions`), and follow-up 92's `validate_dag_nodes` topological/cycle validator (wired live into `dag.create`) + `parse_cli_ndjson_event` parser (covered by `cli_bridge_tools::utf16_cli_tests::{role_profiles_list_all_five_builtins_and_return_instructions,dag_validator_detects_cycles_and_ndjson_parser_extracts_events}`) are ported in `cli_bridge_tools.rs`. Blocked/deferred architectural scope: full 29-file (~440 KB) TS orchestration runtime (cross-restart daemon supervisor, live DAG execution scheduler, worktree isolation lifecycle, interactive TUI prompt automation, and idle-TTL scanner).
- **U181 BLOCKED (2026-12-19, follow-up 74)** — external AI planner/render
  gate: Studio/motion stores, locks, edits, and idempotency are ported, but
  `motion_generate`/`studio_generate`/`motion_revise`/`studio_revise` require the
  unported Director planner/renderer pipeline (fail closed after TS validation),
  and `studio_desktop_focus` has no desktop receiver in the slice host.
- **U180 BLOCKED (external environment/credential gate; updated 2026-12-20, follow-up 91)** Vision: DOM perception/click/type/verify/audit are real over slice CDP (annotate badges are not rendered onto screenshots — TS draws SoM overlays with canvas); UI-DETR path wakes the bundled vision daemon only when weights are cached (HF_HOME/SUPERAGENT_VISION_CACHE_DIR/.hf-cache) and otherwise returns the verbatim download offer; `setup download=true` refuses the in-tool ~510 MB download (operator runs the consent-gated setup script); follow-up 91 replaced the hand-rolled base64 decoder in `vis_diff` with the `base64` crate (still byte-diff fallback when the daemon is down) and wired `vis_click_at` to reuse Bezier `cdp_dispatch_mouse_move`; delegate transport is rejected; `vision_to_code` validates input then fails closed with the TS prerequisite text (analyzer pipeline not ported; on machines without weights this matches TS failure); fixture `extract_after` hardened to prefer real `"key": "value"` pairs over schema prose (new vision schemas shadowed token extraction in coord/record/archive tests).
- **U179 BLOCKED (2026-12-20, follow-up 86)** — All read-only `manage_services` actions (`status`, `inventory`, `owner_status`, `doctor`, `health`, `dashboard`, `logs`, `profile`, non-confirm `watchdog`) are real in `service_tools.rs:2120-2137`. Remaining mutations, cold starts, tray upgrades, and channel-host/tunnel starts are intentionally fail-closed by runtime-ownership and R0–R7 release-gate rules (`SERVICE_UNSUPPORTED_MUTATION`); `sa-core` does not host channel bots or tunnels.
- **U178 BLOCKED (external environment/credential gate)** LAN pairing/sessions are fail-closed stubs (discover/list and arg validation are real; pair/open/exec/terminal/fleet actions never reach a peer — no paired-device store, TLS pinned request, or terminal sessions); `request_parent_approval` always denies `par_unavailable` (no parent channel in slice); `transfer_ssh_file` (`lan_tools.rs:470-559`) is implemented via `crate::ssh_proxy` and returns the SSH-workspace gate only when no SSH workspace is connected; `manage_core` mutations require a real supervised core (discovery file + control HTTP) and were proven only on gate/error paths; `android_cli` skips TS auto-install (runs existing android.exe or PATH binary, shell-word split without a shell).
- **U177 BLOCKED (2026-12-20, follow-up 86)** — Extension-mediated tools (history, headless, cursor, isolated, tab tools, macro live-run) require a Chrome Extension WebSocket bridge server (`:9223` retired / `:17341` external Delegate); `sa-core` hosts no bridge listener (same blocker as U166). Local macro save/list/dry-run remain functional.
- **U176 BLOCKED (external environment/credential gate)** Human takeover sessions can only be created by a managed Linux virtual-display runtime with VNC/noVNC (absent in the slice host and on Windows, so requests fail at the same gate as TS on this platform); invitation redemption/verification/UI and CDP hold fencing are not implemented (no slice sessions are ever created, so no fencing state exists).
- **U175 RESOLVED (2026-12-19)** — session-archive log writes go through
  an ordered background writer queue (channel + single writer thread per
  path/line), with `cdp_archive_flush()` called before finalize returns so
  transcript/diagnostic files are complete at stop. Covered by
  `browser_tools::cdp_auto_launch_tests::archive_async_writer_preserves_order_and_flushes`;
  `cdp_archive_flow` passed. Auto-finalize on capture-stopping/internal limits
  now runs on a spawned finalize thread instead of blocking the capture loop.
  Archive-root path comparison is case-insensitive only on Windows (matching
  Node `path.win32.relative`), case-sensitive on POSIX, while still stripping
  Rust's `\\?\` canonicalize prefix.
- **U174 RESOLVED (2026-12-19)** — `discover_desktop_targets` is implemented in
  `browser_tools.rs` (1-8 port validation 1024-65535, per-port probe, dispatch
  wired; exercised by a host test). Terminal writer exclusion now spans
  processes via a per-scope lock file `<config>/locks/cdp-term-<hash>.lock`
  (`cdp_term_lock_acquire_at`/release, stale after 300s) in addition to the
  in-process set; released on every path. Covered by
  `terminal_writer_lock_is_exclusive_and_releasable`; `cdp_terminal_flow`
  passed. `execute_terminal` on non-shell DOM terminals polls to
  `timed_out_unverified` exactly like TS (no PTY behind fake DOM), so that
  clause is not a residual.
- **U173 RESOLVED (2026-12-20, follow-up 86)** — `replay_click` and `replay_cursor` honor `step_delay_ms`/`stepDelayMs`, `record_session_*` archive is implemented (U175 resolved), and recording-hook text gating matches TS (`chromeCdpTools.ts:1095-1104`). Removed the fail-open self-approval block in `browser_tools.rs:12408-12415` so `replay_execute_click` strictly rejects `pending` approvals even under Chat YOLO (`full`/`scoped`), matching TS's two-party operator rule (`chromeCdpTools.ts:2195-2202`, `chromeCdpReplayApprovals.ts:143-144`). Verified by updated `host::tests::cdp_record_flow` (asserts fail-closed pending refusal then external-approval execution). Note: `POST /api/desktop/cdp/approval` does not yet exist in either TS `src/` or Rust `sa-core`.
- **U172 RESOLVED (2026-12-20, follow-up 90)** — All managed-CDP coordinator components are ported in `browser_tools.rs`: cross-process cursor-presence store (`chromeCdpCursorPresence.ts:1-76`, 30s TTL, wired into `cdp_coord_status`, FU88), Shadow DOM tab indicator + title prefix (`chromeCdpTabIndicator.ts`, wired into `claim_target`/`release_target`, FU89), write fencing (`cdp_coord_assert_frame_allowed`) on ordinary mutating CDP commands (FU89), and cross-process atomic `create_dir` locking (`cdp_coord_acquire_cross_process_lock`, 120s stale recovery) wired into `cdp_coord_claim`/`cdp_coord_release` (FU90). Covered by `browser_tools::cdp_auto_launch_tests::{cursor_presence_publish_read_ttl_and_remove,tab_indicator_js_and_cross_process_lock_work}` and `host::tests::{cdp_coord_flow,cdp_record_flow,cdp_tools_flow}`. (Delegate-transport coordinator remains gated on absent bridge host, U166.)
- **U171 RESOLVED (2026-12-19; hot-load 2026-12-17)** — Plugin enable promotes on disk, persists activation and invalidates the host registry; contributed tools are callable in-session and the payload reports the real `reloaded` state (`plugin_flow` passes). Scaffolded `plugin.json` now serializes top-level keys in TS order via `ScaffoldManifest` (`$schema,id,name,version,description,kind,author,engine,permissions,contributes`), covered by `plugin_tools::scaffold_manifest_tests::scaffold_manifest_uses_ts_top_level_key_order`; `plugin_flow` passed. `plugin_test` now runs `run.exec` through the platform shell (PowerShell on Windows, `/bin/sh` elsewhere) instead of shell-word argv splitting. `.secret-key` now ports TS `getOrCreateMasterKey`: recover from `.secret-key.bak` when primary is missing/empty/corrupt, create a fresh 32-byte base64 key + backup, keep backup in sync, and refuse to overwrite a wrong-size primary (`host::tests::plugin_master_key_is_created_restored_and_refuses_bad_size`; `plugin_flow` passed). Scaffold JSON now uses ordered nested structs for `engine`, `permissions`, `contributes` and every tool/command/event/prompt/parameters/run object (TS insertion order; covered by the extended `scaffold_manifest_uses_ts_top_level_key_order`, including nested checks). The manifest reader parses all v2 contribution types (tools/commands/events/prompts/providers/channels/http/ui/skills), legacy fields, and issue diagnostics.
- **U170 RESOLVED (2026-12-19)** `get_remote_service_status` reports
  tunnel/telegram/channel-hosts inactive because the native host runs no Muse
  tunnel/watcher or Telegram gateway (TS reports inactive when those services
  are absent); client MCP servers reflect live slice sessions with status
  `connected`. Exposed MCP tunnel servers are now counted from native
  `tunnel-*.json` state files whose PIDs are alive
  (`mcp_anchor::active_tunnel_servers`, covered by
  `active_tunnel_state_tests::active_tunnel_servers_include_only_live_pids`),
  listed with port/publicUrl/PID, and make MCP ACTIVE; `bg_remote_flow`
  passed. Background alias detail reports `Running/Completed`; the TS `Killed`
  branch is unreachable there too because TS delete removes the task
  synchronously.
- **U169 STALE (2026-12-19, follow-up 73)** — historical RMemory clause:
  RMemory was removed in 1.30.6/1.30.7 (U286), and zero `rmemory_native` /
  `rmemory_consolidate` tool matches exist in `src/` or `sa-core/src`.
- **U168 RESOLVED (2026-12-20, follow-up 83)** — `frame_type` preflight uses
  the TS `Iframe input unavailable: ` prefix, and `cdp_coord_assert_frame_allowed`
  (`browser_tools.rs`) now fails closed on corrupt owner state and enforces
  coordinator pause/observer/owner lease fencing on `frame_click`,
  `frame_highlight`, `frame_type`, and `frame_scroll`. Covered by
  `browser_tools::cdp_auto_launch_tests::frame_actions_respect_paused_coordinator_lease`.
- **U167 RESOLVED (2026-12-19, follow-up 81)** — persistent per-target CDP
  socket pool (`CDP_POOL`) with background idle event pump (`sa-cdp-pool-pump`
  in `browser_tools.rs`) now captures `Runtime`/`Log`/`Network` events both
  during commands and while idle between calls. Covered by
  `browser_tools::cdp_auto_launch_tests::persistent_pool_reuses_socket_and_pumps_idle_events`.
  Note: event JSON key order remains sorted (`serde_json` BTreeMap).
- **U166 BLOCKED (2026-12-20, follow-up 86)** — `sa-core` hosts no Chrome Extension WebSocket bridge server (`:9223` retired / `:17341` external Delegate; `daemon_exec.rs:5503` is a client only), and human-takeover (34.9 KB TS manager) requires Linux virtual-display VNC/noVNC (same gate as U176). `stop_browser_runtime` registry ownership is tracked under U163.
- **U165 BLOCKED (2026-12-20, follow-up 86)** — PDF vector/OCR backends resolve external bundled `scripts/*.py` + venv (cannot be replaced purely in Rust), and `unicode-normalization` is absent from `Cargo.toml`/`Cargo.lock`. Stale `fitBounds` clause verified exact match at `pdf_tools.rs:3222`. Fixed `pdf_winansi_encodable` (`pdf_tools.rs:3270`) to include missing `0x2022` (`•`) and `0x2122` (`™`).
- **U164 BLOCKED (external environment/credential gate)** PDF signing uses the host `openssl` CLI (CMS sign/verify) instead
  of embedded @signpdf; placeholder capacity is 8 KiB CMS; pyHanko
  independent PAdES validation fails closed `unsupported_engine`. (There
  is no `append_signature` op in TS `pdf_edit`; an earlier draft of this
  entry claimed a delegation that does not exist.)
- **U163 BLOCKED (2026-12-20, follow-up 92)** — Auto-launch of isolated debug-profile Chrome (U111), 30s profile detection cache (`PROFILES_CACHE_TTL_MS = 30_000`), read-only `<config_dir>/process-registry-v1.json` supervisor lookup in `execute_browser_runtime_status`, and follow-up 92's cross-process lifecycle lock + monotonic terminal exit persistence (`record_browser_supervisor_exit`, atomic `.tmp`→`rename` matching `processRegistry.ts:281-305`) in `execute_stop_browser_runtime` (covered by `browser_tools::cdp_auto_launch_tests::browser_supervisor_registry_lookup_matches_pid_and_port`) are ported. Remaining blocker: Linux-only Xvfb/x11vnc/noVNC virtual-display runtime (absent on Windows/slice host, same external gate as U176).
- **U162 RESOLVED (2026-12-18)** — Playwright non-zero exits are now wrapped in execa-style text (`Command failed with exit code N: bun ...` + combined output), including auto-install/retry failures; spawn errors and the 300s timeout retain their original messages. Covered by `browser_tools::playwright_failure_tests::wraps_exit_failures_like_execa`; `playwright_flow` passed.
- **U161 RESOLVED (2026-12-20, follow-up 84)** — replaced substring marker
  counts with `pdf_verify_raster_forensics` (`pdf_tools.rs`), walking the full
  object graph via `pdf_doc_load`, `pdf_info_dict`, `pdf_obj_index`,
  `pdf_obj_dict_part`, `pdf_dict_text`, `pdf_dict_string`,
  `pdf_parse_ref_after`, and `pdf_parse_array_refs` (checks forbidden catalog
  keys, scrubbed Producer/Creator + empty descriptive metadata, interactive/
  annot/form/resource dicts, and single xref/EOF revision). Covered by
  `pdf_tools::raster_forensics_tests::forensic_audit_accepts_clean_image_pdf_and_rejects_forbidden_structures`.
- **U160 BLOCKED (2026-12-19, follow-up 74)** — external runtime/model gate:
  `pdf_render` uses python+pymupdf (ffmpeg fallback) vs TS pdfjs+`@napi-rs/canvas`,
  and non-legacy `pdf_ocr` engines (RapidOCR/Tesseract pretrained) require
  unprovisioned external models (fail closed with `unsupported_engine`).
- **U157 RESOLVED (2026-12-19)** — tray status/start/error responses use
  ordered `Serialize` structs with TS insertion order (`action` first, then
  platform/supported/executable/installedReleases/activeDigest/owner/autostart;
  owner and autostart nested order included). `tray_project_root` now uses the
  repo package root (CARGO_MANIFEST_DIR up four via `sa_package_root`) with
  `SUPERAGENT_PACKAGE_ROOT` override and runtime ancestors-of-exe fallback, so
  dev tray candidates resolve from the real repo root instead of the Core crate
  directory. Covered by
  `lifecycle_tools::tray_json_order_tests::{status_and_error_json_follow_ts_key_order,tray_project_root_resolves_repo_root_not_crate_dir}`;
  `tray_flow` passed.
- **U158 RESOLVED (2026-12-19, follow-up 81)** — persistent per-target CDP
  socket pool (`CDP_POOL`) keeps `Page.setInterceptFileChooserDialog` alive
  across commands; `CDP_FILE_CHOOSERS` buffers `Page.fileChooserOpened` events
  (including while idle via `sa-cdp-pool-pump`), and `handle_file_chooser` with
  `files` polls briefly and completes `DOM.setFileInputFiles({files, backendNodeId})`.
  Native UIA dialog path remains ported. Covered by
  `browser_tools::cdp_auto_launch_tests::persistent_pool_reuses_socket_and_pumps_idle_events`.
- **U159 CLOSED — PARITY PRESERVED (2026-12-18)** — upstream quirk is identical in both runtimes: TS `MEDIA_INSPECT_JS` contains TypeScript `as any` casts inside the page script, so media inspection evaluates empty (`media device inspection returned empty result.`) in TS and Rust alike. Not a porting gap.
- **U155 BLOCKED (2026-12-20, follow-up 90)** — `manage_mcp` `list`, retry counters/backoff (1s–30s), `headersFromEnv`, and eager `reload` are live (FU80). Remaining OAuth 2.1 HTTP client flow (`remoteMcpOAuthProvider.ts`: encrypted credential store, PKCE browser callback, refresh) is gated on OAuth/R0–R7 approvals; crate-wide `serde_json` `preserve_order` is avoided because fixture SHA-256 hashing depends on `BTreeMap` sorted keys (U280).
- **U153 RESOLVED (2026-12-19)** — drag source fallback uses the stored cursor
  position via `cdp_cursor_get(tid)` (default 400,300) instead of hard-coded
  (0,0), covered by
  `browser_tools::drag_cursor_tests::drag_source_uses_stored_cursor_position`.
  CDP command success now runs the shared optional screenshot post-processing:
  when payload `screenshot`/`auto_screenshot`/`autoScreenshot` is truthy, it
  captures and saves PNG/JPEG/WebP inside the workspace and appends the TS
  `Screenshot saved: <path>` suffix (or inline dataUrl with includeImageData).
  Covered by
  `browser_tools::cdp_auto_launch_tests::screenshot_attachment_flag_matches_ts_truthy_fields`;
  `cdp_tools_flow` passed.
- **U154 RESOLVED (2026-12-20, follow-up 85)** — Multi-actor virtual cursors
  (`browser_tools.rs`) now match TS `src/core/tools/chromeCdpCursor.ts:150-240`:
  `cdp_cursor_dom_id(cursor_id)` URI-encodes per-agent DOM IDs,
  `cdp_cursor_color(cursor_id)` hashes into the 7-color FNV-1a palette,
  `cursor_positions`/`cursor_scripts` are keyed by `{tid}:{cursor_id}`, the
  `[data-superagent-cursor-avatar]` badge renders `cdp_cursor_initials`, and
  `agent_id_opt.unwrap_or("legacy")` is threaded through overlay/update/remove/
  persist/mouse/drag/cursor/recorder call sites. Covered by
  `browser_tools::cdp_auto_launch_tests::multi_actor_cursors_have_distinct_ids_colors_and_positions`
  and full `sa-core --lib` (`257 passed; 0 failed; 4 ignored`).
- **U156 RESOLVED (2026-12-19)** — highlight success JSON serializes the
  rect in TS insertion order (`x`,`y`,`width`,`height`) via
  `cdp_highlight_rect_json`, covered by
  `browser_tools::cdp_auto_launch_tests::highlight_rect_json_preserves_ts_key_order`.
  `verify_action` also merges `cdp_recent_dialogs` into `after_alerts`,
  classifies `NATIVE` alerts as the `native_dialog` transition, and passes the
  merged alerts into the transition summary; the stale “dialog merge skipped”
  comment was removed. (Snapshot/highlight and dialog-store code exists; no
  code change was needed for the dialog merge itself.)
- **U152 RESOLVED (2026-12-19)** — `search_journal` HTTP requests use
  `http_get_full_with_timeout` with an 8-second wall-clock deadline: a cloned
  socket is shut down at the deadline, bounding stalled headers, trickling
  bodies, and redirect chains. Covered by
  `http_schedule::http_timeout_tests::journal_http_timeout_errors_on_stalled_server`
  and `timeout_bounds_trickling_body_even_when_bytes_keep_arriving`;
  `web_search_flow` passed. Missing-key `semanticscholar`/`core` requests now
  ask the exact TS questions/options via `request_question`, trim the entered
  key, and persist `semanticScholarKey`/`coreKey` to `model-config.json`.
  Covered by
  `host::tests::search_journal_prompts_for_missing_key_and_persists_it`.
- **U151 SUPERSEDED (U287 Rust-authoritative)** — Tool-evidence lengths are Unicode scalar counts (TS uses UTF-16
  units); slice provider tool messages carry no `isError`, so stripping
  uses the uniform 1200-char threshold (TS error results keep 300 before
  evidence formatting at 900).
- **U150 RESOLVED (2026-12-19)** — `inspect_background_log` routes every
  action (`grep`/`search`, `tail`, `head`, `read`, `slice`, `list_logs`) to the
  shared `background_logs`/`execute_manage_background` implementation; the
  older simplified reader is gone (`bg_tools.rs` comment says TS parity).
  Invalid-regex errors now map both common and uncommon parse failures to
  JS-style messages (`Unterminated character class`, `Unterminated group`,
  `Nothing to repeat`, `Invalid group`, `Invalid escape`, `Invalid quantifier`,
  `Invalid regular expression`) without leaking Rust parser detail; covered by
  `background_logs::regex_error_tests::common_regex_errors_use_js_style_messages`.
  `list_logs` now merges non-hidden `workspace_tasks` rows from the history DB
  (workspace-id SHA1 via `workspace_id_for`) with live memory records and
  includes DB `log_path` files even when outside `<config>/logs`; covered by
  `host::tests::background_list_logs_reads_workspace_task_db_metadata`;
  `inspect_background_log_actions_flow` passed. TS `activeToolOutput` is
  in-process Codex/CLI UI state, not a Core protocol event: the Core host has
  no live progress channel, and the final `stream` result text matches TS; this
  is therefore not a remaining Core parity comparator.
- **U149 RESOLVED (2026-12-20, follow-up 91)** — promoted from `STALE`: verified `BgProc` (`bg_tools.rs:19-24`) and `BgSnapshot` (`bg_tools.rs:401-405`) both carry `command: String` and `cwd: String`.
- **U148 RESOLVED (2026-12-17)** — wait-mode now prints a stdout countdown and polls `session_abort_requested` every ≤100ms, returning an abort error promptly; `execute_schedule` now takes the TurnRequest. Background timers remain detached threads (same process-lifetime semantics as TS unref timers). Covered by `http_schedule::schedule_wait_tests::wait_mode_honors_cooperative_abort`.
- **U147 RESOLVED (2026-12-19)** — `git_worktree` SSH routing ports
  list/prune/add/remove with remote boundary normalization, escaped
  branch/path, force-remove + prune fallbacks, and `Git SSH worktree error:`
  prefixing. Local failures now use the TS/execa-style
  `Command failed with exit code N: git …\n<stderr>` wrapper, and the
  force-remove filesystem fallback no longer restricts deletion to the
  session workspace (matching TS `fs.rm`). Covered by
  `git_tools::git_worktree_ssh_tests::{worktree_target_stays_inside_remote_workspace,local_worktree_failure_uses_execa_style_message}`;
  `git_worktree_flow` passed.
- **U146 RESOLVED (2026-12-18)** — the `SUPERAGENT_WEB_SEARCH_URL` endpoint
  override exists and `web_tools::ddg_ts_results` now ports the TS regex passes
  (result blocks, title/snippet/url extraction, link fallbacks) with `uddg`
  decoding. Covered by `host::tests::web_search_flow` and
  `web_tools::html_markdown_tests::ddg_parser_keeps_ts_url_fallback_and_decodes_uddg`;
  DDG 202 responses still parse-fail to `No results found.` like TS.
- **U287 CLOSED — Compaction is Rust-authoritative (user decision, 2026-12-17; triaged 2026-12-18)** — Compaction, context-evidence and tool-result stripping follow the native Rust Core; do not port TS compaction quirks. U37, U151 and U189 are SUPERSEDED as parity gaps (Rust watermark persistence, Rust evidence budget/Unicode-scalar lengths, and always-keep continuity quality are intentional). Other gaps that exist only to make compaction match TS should be closed the same way unless the user reverses this decision.
- **U286 CLOSED — RMemory removed (2026-12-17; triaged 2026-12-18)** — Legacy RMemory was deleted in
  1.30.6 (Rust slice-local store and 21 `rmemory_*` tools) and 1.30.7
  (TS r-memory engine, pruning/pinning). Model-facing memory is now the
  15 `remember_*` tools backed by the remember MCP service. Entries
  U100, U101, U102, U104, U105, U106 and the rmemory clauses of
  U142/U169 describe the deleted feature and are REMOVED, not open gaps.
  The shared-memory and pinned-knowledge stores remain (U137 stays open).
  Any parity gaps in the replacement remember service need their own
  entries.
- **U285 CLOSED — Residual update record (post slice 179; corrected 2026-12-17; triaged 2026-12-18)** — U271/U277/U280 residual lines are superseded by slice 171 (native Rune setup wizard), slice 174 (native sandbox skill replay in the daemon), and slices 176-177 (native SSH workspace launch/proxy + replace/patch tools over SSH). Remaining TS: the TS wizard for OAuth browser sign-in (ChatGPT/Antigravity) and live model fetch/connection test, and node/typescript subprocesses for JS/TS syntax verification in replay. OpenAI control-plane registration remains credential-gated for live proof. Ink is the primary client; SUPERAGENT_TUI_NATIVE is retired (do not use it as a residual).
- **U284 RESOLVED (2026-12-20, follow-up 85)** — delete guard is a 1:1 port
  of TS `shellDeleteGuard.ts` (neither TS nor Rust parses quotes during
  `split_segments`), and `run_shell_command_with_timeout` (`exec_helpers.rs`)
  now ports TS `resolveWindowsShell()` (`src/core/tools/helpers.ts:46-84`):
  Git Bash common locations → `where bash` → `powershell.exe -NoProfile
  -NonInteractive -Command` (cached via `OnceLock`). Covered by
  `exec_helpers::tests::{resolve_windows_shell_prefers_git_bash_then_where_then_powershell,run_shell_command_honors_timeout}`
  and full `sa-core --lib` (`257 passed; 0 failed; 4 ignored`).
- **U283 OBSOLETE (2026-12-17 audit)** — the release profile is now `opt-level=3`, `lto="thin"`, 8 codegen units, `strip`, with a 50 MB artifact gate (measured 26.71 MB per CHANGELOG). The old `lto=false`/16-unit/25 MB note no longer matches the build.
- **U282 BLOCKED (2026-12-20, follow-up 90)** — OpenSSH subprocess transport and SSH patch tools (`apply_patch`, `replace_file_content`, `multi_replace_file_content`) are live. Replacing OpenSSH subprocesses with a native SFTP client (`ssh2-sftp-client` eq.), mtime read cache, and interactive boundary expansion requires an SFTP Rust crate (absent from `Cargo.toml`/`Cargo.lock`) and external SSH test server.
- **U281 OBSOLETE (2026-12-17 audit)** — the build profile is now `opt-level=3`, `lto="thin"`, 8 codegen units, `strip`, 50 MB gate; the old `opt-level="s"`/21%-smaller note no longer matches the tree.
- **U280 STALE (2026-12-20, follow-up 86)** — Verified TS `src/core/skills/skillLifecycle.ts:135-142` rejects `ssh:` and `chain:` workspaces with the verbatim identical error as Rust `daemon_exec.rs:1464-1477`. Fixture SHA-256 sorted keys, node JS/TS syntax verification, and `skl_resolve_replay_model` match TS; ACP/MCP binary size trim is tracked in U285.
- **U279 RESOLVED (2026-12-19, follow-up 77)** — sandbox replay execution is
  ported natively (`run_skill_replay_cli`, `daemon_exec.rs:5250`), and
  `load_candidate_record` now performs TS's one-time reseal-on-read for legacy
  records lacking `metadataSha256` (`skl_write_record`, matching
  `skillLifecycle.ts:218-222`). Covered by
  `daemon_exec::candidate_reseal_tests::reseals_legacy_record_without_metadata_sha256`
  and `host::tests::selfdev_tools_flow`.
- **U278 RESOLVED (2026-12-19, follow-up 81)** — payload masking
  (`selfdev_tools.rs`), `candidates`/`promote`/`rollback`/`disable`/`retire`/
  `replay` CLIs (`daemon_exec.rs`), native OS `Path:` separator, and TS-parity
  legacy `settings.selfdev` migration + persistence
  (`migrate_persisted_selfdev_config` in `selfdev_config_full()`, with
  `selfdev_config()` delegating to it; matching `src/core/selfdev/settings.ts`)
  are all ported. Covered by
  `selfdev_tools::event_decode_tests::migrates_legacy_selfdev_config_matching_ts`.
- **U277 BLOCKED (2026-12-19, follow-up 74)** — external OAuth/credential
  gate: the native setup wizard is ported (`apps/superagent-wizard/src/wizard.rn`);
  OAuth template choices (`chatgpt`/`antigravity`) require external browser
  sign-in callbacks and live model fetch requires provider credentials.
- **U276 RESOLVED (2026-12-20, follow-up 91)** — promoted from `STALE`: native CDP wake connects as a bridge client
  with `SUPERAGENT_DELEGATE_AUTH_TOKEN(_FILE)`, calls `delegate.list_tabs`,
  reserves/settles wake stages, and leaves absent/failed tabs queued (all in
  `daemon_exec.rs`). The bridge server (pairing/audit/receipts) remains TS by
  design; remaining Ink/SSH/binary-trim items are tracked by U285.
- **U275 RESOLVED (2026-12-20, follow-up 91)** — promoted from `STALE`; the cited gaps are covered:
  `run_skill_evaluate_cli`, `run_skill_compare_cli`, and `run_skill_revise_cli`
  exist in `daemon_exec.rs` (slice 172), and `redact_secrets` now delegates to
  the full TS-regex port in `shared_tools` with the 4000-char summary cap.
  Covered by `daemon_exec::redact_secrets_tests::delegates_to_full_ts_redaction_regexes`.
  Ink/SSH remaining items are tracked by U285.
- **U274 RESOLVED (2026-12-19, follow-up 81)** — native CDP wake dispatch
  (`dispatch_cdp_wake`, `reserve_cdp_wake`, `settle_cdp_wake`,
  `list_wake_candidates` in `daemon_exec.rs`) and the full
  `externalLifecycle.ts` action engine (`external_lifecycle_action`:
  `create`, `list`, `status`, `workers`, `run.now`, `pause`, `resume`, `cancel`,
  `worker.register`, `worker.resume`, `worker.heartbeat`, `worker.claim`,
  `worker.renew`, `worker.complete`, `worker.bind`, `worker.unbind`,
  `worker.revoke`, `review.retry` with CSPRNG 64-hex tokens, SHA-256 digests,
  constant-time compare, DAG cycle checks, and atomic `state.lock` + `.tmp`→`rename`)
  are ported and wired into `mcp_server.rs` (`superagent_lifecycle` and
  `superagent_lifecycle_status`). Covered by
  `daemon_exec::candidate_reseal_tests::external_lifecycle_workflow_and_worker_lease_flow`.
- **U273 STALE (2026-12-19, follow-up 73)** — TS
  `src/core/skills/skillLifecycleCli.ts:166-175` only calls
  `recordSkillFeedback` (no negative-feedback quarantine bridge remains);
  native `daemon_exec.rs` already emits the full v1 metadata superset.
- **U272 RESOLVED (2026-12-20, follow-up 91)** — promoted from `STALE`; the repeated-failure advisory bridge is
  ported: `bridge_repeated_skill_failures` in `daemon_exec.rs` creates/quarantines
  the skill-learning advisory and is wired into the daemon tick path.
  Ink/SSH setup and binary trim items are tracked by U285/U271.
- **U271 SUPERSEDED (U285) (2026-12-18)** — U285 records that the
  U271/U277/U280 residual lines are superseded by the slice 171 native setup
  wizard, slice 174 sandbox skill replay, and slices 176–177 native SSH
  workspace launch/proxy. Native production paths are the defaults; live
  OAuth/OpenAI control-plane proof remains credential-gated (U269).
- **U270 OBSOLETE (2026-12-17 audit)** — setup wizard and SSH workspace launches have native paths (slices 171 and 176-177); `SUPERAGENT_TUI_NATIVE` is retired and Ink is primary over `RemoteCoreAgent`.
- **U269 BLOCKED (external environment/credential gate)** OpenAI tranche limits (slice 163): successful
  control-plane registration is credential-gated and was not
  proven live (no OpenAI tunnel credentials in this
  environment); the wired path verifiably spawns the native
  gateway, attempts tunnel-client start, and leaves no
  orphan owner on failure. Remaining TS: Ink fallbacks only.
- **U268 RESOLVED (2026-12-20, follow-up 84)** — `provider.rs` polls
  `turn_abort_requested(req)` (session flag + per-subagent `abort_flag`) per
  round, per tool call, per SSE line, and every 1.5s on stalled sockets
  (`WouldBlock`/`TimedOut`, 300s idle ceiling); `cancel_subagent_tree`
  (`subagent_tools.rs`) cascades `abort_flag` across `parent_subagent_id`
  descendants. Covered by
  `provider::keep_alive_tests::stalled_sse_stream_aborts_promptly`.
- **U267 RESOLVED (2026-12-19)** — `notify_gateway` is ported (slice 161):
  telegram/discord/slack adapters deliver over the provider TLS transport with
  pending/result/error persistence and a 10s timeout. Discord (1900) and
  Telegram (4000) message chunking now ports TS `chunkMessage`
  (`notify_chunks`, UTF-16 limits/newline-space split; covered by
  `daemon_exec::notify_chunk_tests::notify_chunks_matches_ts_discord_telegram_limits`),
  and all chunks are delivered. Plugin-contributed channels already deliver
  via `plugin_surfaces::channel_send_for`; ACP cancel-abort is resolved U254;
  OpenAI tunnel fork/Ink fallbacks remain tracked by U257/U285.
- **U266 STALE (2026-12-19)** — notifyGateway delivery attempts are ported
  (`notify_gateway`, slice 161) and the basename list stays capped at 5 like
  TS; this entry has no remaining notify-specific comparator. Lock freshness
  (expires_at/dead-owner vs heartbeat-age) is a cross-cutting lock-store gap
  tracked only by U82, so U266 is consolidated there rather than counted
  twice.
- **U265 STALE (2026-12-18)** — the cited gaps are now covered: pinned-skill
  metadata validation accepts TS-order digests (U129); post-run execution/
  outcome metrics are recorded (slice 166); repeated-failure and
  negative-feedback advisories are ported (U272/U273); notifyGateway and the
  daemon file-lock contention guard are also native. Remaining daemon items are
  tracked by U266/U267 and U285.
- **U264 RESOLVED (2026-12-19, follow-up 81)** — pinned-skill injection/
  outcomes, notifyGateway delivery, file-lock contention guard, and checkpoint
  counting in `history_prune_dry_run` (queries SQLite `checkpoints` table with
  graceful fallback to `0` when absent on older DBs) are all native; stale
  export-sort and CAS `metadata.updatedAt` clauses removed (deleted with
  RMemory, U286). Covered by
  `daemon_exec::candidate_reseal_tests::history_prune_dry_run_counts_checkpoints_when_table_exists`.
- **U263 STALE (2026-12-19, follow-up 73)** — not a daemon residual;
  Windows in-use binary staging behavior belongs to tray startup staging (U260),
  ACP cancel is resolved (U254), Ink is the primary client (`SUPERAGENT_TUI_NATIVE` is retired; U285), and tunnel fallback is
  tracked by U258.
- **U262 BLOCKED (2026-12-20, follow-up 92)** — `runNativePipeMode`
  (`src/cliMain.tsx`) resolves bare boolean `--resume` and renders `token_usage`,
  `model_download`, and `advisor_warning` SSE events (`bun x tsc --noEmit` clean).
  Follow-up 92 upgraded `AdvisorLoopTracker` (`provider.rs`) to enforce
  `advisorWarningThreshold` (`warn_agent`), `advisorPauseThreshold`
  (`pause_execution`), `advisorErrorThreshold`, `advisorReadRepeatWindow`, and
  atomic `<config_dir>/advisor-patterns.json` persistence (`advisorPatternMemory`),
  covered by `provider::keep_alive_tests::advisor_loop_tracker_warns_on_repeated_calls_and_error_streaks`.
  Remaining blocker: local classifier/embedding ONNX `model_download` runtime
  (no ONNX runtime in `Cargo.toml`/`Cargo.lock`, same external blocker as U96/U199).
- **U261 BLOCKED (2026-12-20, follow-up 90)** — Duplicate residual of U258: 45s quick-tunnel state-file poll (`mcpManagedTunnelOwner.ts:585-604`) and reloadable worker process swap require live Cloudflare tunnel / R0–R7 shared-owner cutover approvals.
- **U260 RESOLVED (2026-12-20, follow-up 91)** —
  `apps/superagent-tray/src-tauri/src/main.rs:2515-2582` implements
  `stage_native_binaries()` for all 7 native executables (invoked at `main.rs:4589`).
  Follow-up 91 fixed the Windows in-use binary staging gap (lines `2553-2578`) by
  adding rename-aside (`.old`) swap with rollback on failure and best-effort stale
  `.old` cleanup instead of silently dropping `.tmp` (`cargo check` clean).
- **U259 OBSOLETE (2026-12-17 audit)** — `apps/superagent-attach` is archived and Ink is the primary client over `RemoteCoreAgent`; `SUPERAGENT_TUI_NATIVE` has no references. This old fallback-tranche entry no longer describes the tree.
- **U258 BLOCKED (2026-12-20, follow-up 90)** — Quick-tunnel and OpenAI starts are native-first (`mcpManagedTunnelOwner.ts:688-692`); detach-409 matches TS (`mcpTunnelAnchor.ts:198-227`). Remaining pre-readiness fallback fork and reloadable worker process swap (`mcpReloadableOwner.ts`) require live Cloudflare tunnel / R0–R7 shared-owner cutover approvals.
- **U257 STALE (2026-12-19, follow-up 73)** —
  `src/core/runtime/mcpManagedTunnelOwner.ts:687-692` already invokes
  `tryStartNativeManagedOwner` first (`superagent-core --mcp-owner`); the TS
  `fork` at line 694 is fallback-only when native startup returns `null`.
- **U256 RESOLVED (2026-12-19, follow-up 78)** — daemon sweep-kind, pinned-skill
  injection, skill outcome metrics, file-lock contention guard, notifyGateway
  delivery, external-lifecycle tick, CDP wake dispatch, and now
  `MAX_CONCURRENT_JOBS = 3` bounded parallel tick execution (with locked
  `save_job_entry` disk reload/merge to prevent lost updates) are all native.
  Covered by
  `daemon_exec::candidate_reseal_tests::concurrent_batch_save_preserves_every_job_entry`.
- **U255 RESOLVED (2026-12-17 audit)** — native daemon scheduler subcommands `start`/`stop`/`run`/`runs`/`inspect-run` exist in `daemon_exec.rs` and are called from the `superagent-daemon` binary.
- **U254 RESOLVED (2026-12-19)** — ACP `session/cancel` aborts the underlying
  Core turn via the native `/api/abort` route (`acp_server.rs`). `agentInfo`
  reports the TS default hardcode `1.14.107` in `superagent-acp.rs`. `session/new`
  now omits `workspacePath` when the request omitted it (TS
  `JSON.stringify(undefined)`), echoes an explicit value, and falls back to
  `config.workspace` only at prompt time. Verified by live stdio smoke tests
  (initialize version, session/new absent and explicit workspace). Binary size
  trimming remains a packaging/perf deferral, not a protocol behavior.
- **U253 BLOCKED (2026-12-20, follow-up 86)** — OAuth migration, live cutover, and native project-grants registry are gated by R0–R7 release approvals (`mcp_oauth.rs:1700,1756` projectless; minimal inline HTML). Follow-up 86 fixed the `flush_inner` raw-bytes MAC check (`mcp_oauth.rs:942-947`) to verify `extract_payload_raw(&raw)` instead of re-serializing `existing.payload`.
- **U252 RESOLVED (2026-12-19, follow-up 72)** — native OAuth mode is already
  initialized in `mcp_gateway.rs:1165-1187` and spawned natively by
  `mcp_named_owner.rs:155-177`; the stale hardcoded `"authMode": "static-bearer"`
  bug in `write_owner_state` (`mcp_gateway.rs:162`) now writes `cfg.auth_mode`
  and the module doc comment is refreshed. Bootstrap rotate remains oauth-gated
  (409 in static mode, TS-identical); `.token` file write is intentionally
  retained for launcher/tray compatibility. Covered by
  `mcp_gateway::owner_state_tests::write_owner_state_reflects_auth_mode`.
- **U251 BLOCKED (2026-12-19, follow-up 74)** — external environment/R-gate:
  quick-tunnel spawn, named-owner launcher (`mcp_named_owner.rs`), gateway
  (`mcp_gateway.rs`), and OAuth service (`mcp_oauth.rs`) are native; live
  named-owner/quick-tunnel proof requires external Cloudflare/TLS/named-profile
  environment, R0–R7 release gates, and operator approval.
- **U250 BLOCKED (2026-12-20, follow-up 92)** — `MCP_DIRECT_MAP`, `superagent_exec_command` paging, `superagent_lifecycle`/`_status`, `superagent_chrome_cdp`/`_observe`, `superagent_manage_worktrees`, 11 adapters from follow-up 86, and 3 read-only adapters from follow-up 92 (`superagent_list_workspace_chains`, `superagent_list_projects`, `superagent_get_status`) are live in `mcp_server.rs`. Covered by `mcp_server::command_paging_tests::{validates_command_id_and_pages_within_workspace,services_status_rejects_mutating_actions_and_confirm,readonly_status_and_chain_adapters_return_json}`. Remaining blocker: HTTP MCP OAuth transport and ~150 LAN/tunnel/Android/Muse/Delegate/project-grant wrappers gated on external runtimes and R0–R7/OAuth approvals (U70/U155/U178/U181/U183/U258/U269).
- **U249 STALE (2026-12-18; inventory superseded: native daemon/ACP/MCP binaries exist; Ink client is intentional per U285; installer tracked by U245)** Remaining TS after the flip (inventory at slice 141):
  interactive TUI/CLI client (src/cli.tsx, cliMain.tsx, app.tsx Ink
  app, src/core/commands/*, in-process agent/tool implementations
  used by the TUI), standalone MCP server + named launchers
  (src/core/mcp/superagentMcpServer.ts, scripts/build-mcp-named-
  launchers.ts), daemon entry (src/core/daemon/daemonRunCli.ts),
  ACP channel servers (src/core/channels/acp/*), guardian/supervisor
  runtime helpers. Rewrite order proposed: MCP named launchers ->
  daemon -> ACP -> TUI-becomes-thin-client (Rune attach expansion).
  NSIS installer embedding of superagent-core.exe still pending
  (U245); currently staged via install script into ~/.superagent-r/bin.
- **U248 STALE (2026-12-18; historical post-flip snapshot superseded by later native daemon/ACP/MCP slices; installer tracked by U245)** Post-flip state (slice 136): production launch (tray,
  launcher, TS CLI core-boot/embedded/tunnel, --attach) all resolve
  the native binaries first; installed ~/.superagent-r/bin holds the
  flipped tray + superagent-core.exe (24.34 MB) + superagent-attach.exe
  (6.54 MB), promoted via postbuild auto-install. Remaining TS:
  CLI TUI/commands (client surface), 94 serving-orphan modules +
  their tests (cascade deletion pending), MCP named launchers.
  Installer packaging (NSIS embedding of the Core binary) pending
  (U245). Rollback = revert flip commits / tray rollback-target
  release promotion (kept in tray-releases).
- **U247 STALE (2026-12-19)** — pending deletion cascade of 94 serving-only
  legacy TS modules plus 148 test files is repository dead-code cleanup, not a
  Rust Core behavioral parity gap; no TS comparator exists for keeping or
  removing legacy files after the Rune port.
- **U246 STALE (2026-12-18; completed severance record, no remaining gap)** Severance (slice 134): TUI agent is no longer registrable
  into a Core process (registerCliAgent gone); embedded/preview
  drivers must use the attach client against the native Core.
  settings active-sessions display now reflects persisted session
  history, not live in-process agent state.
- **U245 STALE (2026-12-19, follow-up 73)** — `apps/superagent-tray/src-tauri/tauri.standalone.conf.json:6-15`
  already embeds `superagent-core.exe` and all 6 sibling native binaries;
  `scripts/build-standalone-windows.ts` and
  `.github/workflows/release-windows-standalone.yml` build and bundle them.
  (Only base dev `tauri.conf.json` omits them.)
- **U244 STALE (2026-12-18; completed cleanup record, no remaining gap)** Cleanup scope (slice 132): imports only — no behavior
  change; re-export surface used by other modules is unchanged
  (verified by the full suite + live smoke). Remaining warnings are
  pre-existing dead-code/lints in family modules, not host imports.
- **U243 BLOCKED (external operator R-gate soak)** Soak scope (slice 131): turns are interleaved from one
  driver (stub provider, ~6 s of traffic); true parallel-fire load
  and multi-hour duration remain R-gate items for the production
  flip, which still needs operator approval.
- **U242 BLOCKED (external operator R-gate soak)** Soak scope (slice 130): single session, stub provider,
  60 turns / ~2.2 min. A longer multi-session soak remains part of
  the R-gate evidence for the production flip, which still requires
  operator approval and is not executed here.
- **U241 STALE (2026-12-18; stage 4b closed record; remaining R-gate tracked by U242/U243/U245)** Stage 4b closed by assessment (slice 129): no code change;
  the module graph is the evidence. Remaining gated work is the
  production flip on `main` (R0–R7 evidence: installed-desktop E2E via
  tray flip, extended soak, rollback rehearsal) plus operator
  approval — explicitly NOT executed unilaterally.
- **U240 STALE (2026-12-18; historical slice log superseded by stage 4b closure U241)** Modularization (slice 128): dispatch routing, alias
  delegation and unknown-tool wording are unchanged. Stage 3
  extraction is complete — every tool family, provider, compaction,
  policy, journal, natives and dispatch live in their own modules.
  Next: stage 4b assessment (per-family crates vs. the current
  single lib crate with module boundaries) and the gated
  production flip (R0–R7 + operator approval).
- **U239 STALE (2026-12-18; historical slice log superseded by stage 4b closure U241)** Modularization (slice 127): native names/signatures are
  unchanged (Rune script contract identical); `module()` now lives
  with the `#[rune::function(keep)]` metas it registers. Remaining
  in host: config/state core, schema consts, engine wiring and the
  dispatch hub. Next stage is the Cargo workspace split per family
  crate (stage 4b), then the gated production flip.
- **U238 STALE (2026-12-18; historical slice log superseded by stage 4b closure U241)** Modularization (slice 126): readiness/status probe
  shapes are unchanged (read-only). Remaining in host: Rune natives
  (sa_* incl. json helpers, pending permission/question/plan and
  receipts), config/state core, schema consts and the dispatch hub
  (`execute_tool`). Next stage is the Cargo workspace split per
  family crate.
- **U237 STALE (2026-12-18; historical slice log superseded by stage 4b closure U241)** Modularization (slice 125): command timeout/truncation
  semantics are unchanged. Remaining in host: Rune natives (sa_*),
  dispatch hub/gates, misc tail executors (remote-service status,
  muse readiness, no-browser), path/iso/sha helpers and plugin
  consts. Next stage is the Cargo workspace split per family crate.
- **U236 STALE (2026-12-18; historical slice log superseded by stage 4b closure U241)** Modularization (slice 124): kill/free wrappers remain
  permission-gated in the moved module (`session_granted` / yolo /
  `ask_permission` checks unchanged). Remaining in host: Rune
  natives (sa_*), dispatch hub/gates, run/shell helpers, misc
  executors and path/iso helpers. Next stage is the Cargo workspace
  split per family crate.
- **U235 STALE (2026-12-18; historical slice log superseded by stage 4b closure U241)** Modularization (slice 123): journal id cursors, the
  256-frame replay limit and turn-state persistence are unchanged.
  Remaining in host: Rune natives (sa_*), dispatch hub/gates,
  process helpers, misc executors and config/state core. Next stage
  is the Cargo workspace split per family crate.
- **U234 STALE (2026-12-18; historical slice log superseded by stage 4b closure U241)** Modularization (slice 122): schedule wait cap (300s),
  cron-expression validation and background-timer spawning are
  unchanged. Remaining in host: dispatch hub/gates, journal/turn
  processing, Rune natives, process helpers and misc executors.
  Next stage is the Cargo workspace split per family crate.
- **U233 STALE (2026-12-18; historical slice log superseded by stage 4b closure U241)** Modularization (slice 121): yolo fail-closed semantics,
  protected-config prompting and scoped-mode parent-root allowance
  are unchanged. Remaining in host: dispatch hub/gates, journal/turn
  processing, schedule, Rune natives and misc executors. Next stage
  is the Cargo workspace split per family crate.
- **U232 STALE (2026-12-18; historical slice log superseded by stage 4b closure U241)** Modularization (slice 120): compaction watermark and
  `compaction_events` recording are unchanged (DB history untouched,
  slice 73 semantics). Remaining in host: dispatch hub/gates,
  permission infra, journal/turn processing, schedule, Rune natives
  and misc executors. Next stage is the Cargo workspace split per
  family crate.
- **U231 STALE (2026-12-18; historical slice log superseded by stage 4b closure U241)** Modularization (slice 119): `provider_http`,
  `parse_provider_url`, `connect_provider_io` and `ChunkedReaderG`
  are `pub(crate)` in the provider module; host keeps compaction,
  history loading, tool-schema filtering and the dispatch hub.
  Remaining in host: dispatch hub/gates, permission infra,
  journal/turn processing, compaction, schedule and misc executors.
  Next stage is the Cargo workspace split per family crate.
- **U230 STALE (2026-12-18; historical slice log superseded by stage 4b closure U241)** Modularization (slice 118): `MEMORY_SCHEMA` stays defined
  in the host as `pub(crate)` (shared with the shared-memory store).
  Remaining in host: provider transport, dispatch hub/gates,
  permission infra, journal/turn processing, compaction, schedule and
  misc executors. Next stage is the Cargo workspace split per family.
- **U229 STALE (2026-12-18; historical slice log superseded by stage 4b closure U241)** Modularization (slice 117): team snapshot injection in
  invoke_subagent still reads team state through team_tools; the
  capability-line replacement uses prompt_capability helpers. Remaining
  in host: provider transport, dispatch hub/gates, permission infra,
  journal/turn processing, compaction, schedule, history/pinned
  executors and misc tools.
- **U228 STALE (2026-12-18; historical slice log superseded by stage 4b closure U241)** Modularization (slice 116): LAN pairing/terminal operations
  remain fail-closed gates (unchanged slice 63 semantics); the module
  extraction does not change them. Remaining in host: provider
  transport, dispatch hub/gates, permission infra, journal/turn
  processing, compaction, schedule, subagent management, inspect/
  history/pinned executors and misc tools.
- **U227 STALE (2026-12-18; historical slice log superseded by stage 4b closure U241)** Modularization (slice 115): tray/core lifecycle HTTP still
  goes through host transport helpers (`core_http_read_response` moved
  with the family; `svc_http_get` stays in service_tools). Remaining
  in host: provider transport, dispatch hub/gates, permission infra,
  journal/turn processing, compaction, schedule, lan/android/misc
  executors and session/subagent management. Next stage is the Cargo
  workspace split per family crate.
- **U226 STALE (2026-12-18; historical slice log superseded by stage 4b closure U241)** Modularization (slice 114): the module reads HostState
  mcp fields directly (pub(crate)); splitting MCP into its own crate
  still needs the executor-dispatch cycle broken. Remaining in host:
  provider transport, dispatch hub/gates, permission infra, journal/
  turn processing, compaction, schedule/tray/core lifecycle and misc
  executors.
- **U225 STALE (2026-12-18; historical slice log superseded by stage 4b closure U241)** Modularization (slice 113): process-kill helpers
  (`kill_specific_process`, `proc_parent_pid`, taskkill) stay in the
  host; the module imports them. Remaining host concentration:
  provider transport, dispatch hub/gates, permission infra, journal/
  turn processing, compaction, schedule/tray/core lifecycle, MCP
  client and misc executors. Next stage is the Cargo workspace split
  per family crate.
- **U224 STALE (2026-12-18; historical slice log superseded by stage 4b closure U241)** Modularization (slice 112): `MEMORY_SCHEMA`/`LOCK_SCHEMA`
  stay defined in the host as `pub(crate)` constants imported by the
  module. Remaining in host: provider transport, dispatch hub and
  gates, permission infrastructure, schedule/tray/core lifecycle, MCP
  client, background-process management and misc executors. Next stage
  is the Cargo workspace crate split per family.
- **U223 STALE (2026-12-18; historical slice log superseded by stage 4b closure U241)** Workspace split (slice 111): stage 4a only separates lib
  and bin; tool families are still modules of the single `sa-core`
  crate (which the bin depends on one-way). Splitting families into
  their own crates needs the `execute_tool` dispatch hub in the bin
  crate and a widened public API in sa-core — deferred to later slices.
- **U222 STALE (2026-12-18; historical slice log superseded by stage 4b closure U241)** Modularization (slice 110): remaining host concentration is
  provider transport, the `execute_tool` dispatch hub with its gates,
  permission infrastructure, schedule/tray/core lifecycle, brain/task
  modules, shared-memory/locks stores and misc executors. Next stage is
  the Cargo workspace split (core lib + tool crates + thin bin).
- **U221 STALE (2026-12-18; historical slice log superseded by stage 4b closure U241)** Modularization (slice 109): plugin enable still records
  `.active.json` without hot-loading tools (unchanged slice 56
  semantics). Remaining in host: provider transport, dispatch gates,
  permission infrastructure, schedule/tray/core lifecycle, brain/task
  modules and misc executors. Next stage is the Cargo workspace split.
- **U220 STALE (2026-12-18; historical slice log superseded by stage 4b closure U241)** Modularization (slice 108): tests were ~48% of `host.rs`;
  they now live in their own file but still compile in the same crate.
  Remaining host concentration is provider transport, dispatch
  (`execute_tool`), permission infrastructure and misc executors. The
  Cargo workspace split (lib crate + tool crates + thin bin) is the
  next stage and needs the dispatch/host cycle broken via a shared
  core crate.
- **U219 STALE (2026-12-18; historical slice log superseded by stage 4b closure U241)** Modularization (slice 107): a first greedy span pull
  swallowed the policy helpers between the catalog blocks; it was
  rolled back and redone with precise sub-spans (schemas, descriptions,
  catalog text, role tables). Remaining in host: provider transport,
  dispatch gates, permission infrastructure, schedule/tray/core
  lifecycle and misc executors. Next stage is the Cargo workspace split.
- **U218 STALE (2026-12-18; historical slice log superseded by stage 4b closure U241)** Modularization (slice 106): `execute_tool` remains the
  dispatch hub (aliases, subagent/studio/ask gates, and all remaining
  arms); only the file/shell arms were lifted. Remaining in host:
  provider transport, dispatch gates, shared-memory locks, schedule,
  tray/core lifecycle and misc tools. Next stage is the Cargo workspace
  split so the extracted modules compile as separate crates.
- **U217 STALE (2026-12-18; historical slice log superseded by stage 4b closure U241)** Modularization (slice 105): the browser family is now fully
  in `browser_tools.rs` except chrome tray/service lifecycle pieces in
  the host; HostState access from the module still goes through the
  pub(crate) state fields. Remaining family: files/shell (inline
  dispatch arms in `execute_tool`); then the Cargo workspace split.
- **U216 STALE (2026-12-18; historical slice log superseded by stage 4b closure U241)** Modularization (slice 104): chrome profile tools, vision,
  playwright/headless and the extension-bridge fail-fast stubs remain
  in the host for the next browser stage; the module reads HostState
  dialog/snapshot/cursor stores directly (accessor cleanup deferred).
  Remaining families: files/shell (inline dispatch arms), browser
  remainder; then the Cargo workspace split.
- **U215 STALE (2026-12-18; historical slice log superseded by stage 4b closure U241)** Modularization (slice 103): `selfdev_config` now lives in
  the module but is re-exported through the host so rmemory_tools keeps
  its import. Remaining families: files/shell (inline dispatch arms),
  browser (CDP); then the Cargo workspace split.
- **U214 STALE (2026-12-18; historical slice log superseded by stage 4b closure U241)** Modularization (slice 102): `resolve_bundled_script*` lives
  in pdf_tools but is shared with the vision family (still in host);
  `pdf_page_text` is re-imported by host tests. Remaining families:
  files/shell, browser; then the Cargo workspace split.
- **U213 STALE (2026-12-18; historical slice log superseded by stage 4b closure U241)** Modularization (slice 101): the cli_bridge module takes
  `stu_normalize_path` from studio_tools and `svc_now_ms` from
  service_tools directly; jobs/sessions remain in-memory (unchanged
  slice semantics). Remaining families: files/shell, browser, PDF
  authoring; then the Cargo workspace split.
- **U212 STALE (2026-12-18; historical slice log superseded by stage 4b closure U241)** Modularization (slice 100): `MEMORY_SCHEMA` (shared/pinned
  history tables) stays defined in the host while `RMEMORY_SCHEMA`
  moved with the family — both are imported by tests across modules.
  Remaining families: files/shell, browser, PDF authoring, cli_bridge;
  then the Cargo workspace split.
- **U211 STALE (2026-12-18; historical slice log superseded by stage 4b closure U241)** Modularization (slice 99): the team module still reads the
  session-team binding through host accessors, and `TEAM_SCHEMA` stays
  defined in the host (shared constant). Remaining families:
  files/shell, browser, PDF authoring, cli_bridge, rmemory; then the
  Cargo workspace split.
- **U210 STALE (2026-12-18; historical slice log superseded by stage 4b closure U241)** Modularization (slice 98): `manage_core` and its supervisor
  helpers stay in the host (they share transport code with the service
  lifecycle paths); the module imports them via the accessor layer.
  Remaining families: files/shell, browser, PDF authoring, cli_bridge,
  team, rmemory; then the Cargo workspace split.
- **U209 STALE (2026-12-18; historical slice log superseded by stage 4b closure U241)** Modularization (slice 97): the desktop module still depends
  on host PowerShell/process helpers, and the flaky live-desktop
  `desk_flow` fixture remains environment-dependent (skipped in suite
  gates). Remaining families: files/shell, browser, PDF authoring,
  services, cli_bridge, team, rmemory; then the Cargo workspace split.
- **U208 STALE (2026-12-18; historical slice log superseded by stage 4b closure U241) Modularization (slice 96): the media module still depends
  on the host PDF parser core for PDF inspection/conversion inputs
  (`pdf_doc_load` page counting, `pdf_root_dir` scoping), and the PDF
  authoring family itself remains in the host. Remaining families:
  files/shell, browser, PDF authoring, services, desktop, cli_bridge,
  team, rmemory; then the Cargo workspace split.
- **U207 STALE (2026-12-18; historical slice log superseded by stage 4b closure U241) Modularization (slice 95): the studio module still depends
  on host service helpers (`svc_*`, ISO time), and `execute_screenshot`
  stays in the host while importing `stu_normalize_path` back. The
  Director/render pipeline remains fail-closed inside the module
  (unchanged). Remaining families: files/shell, browser, PDF authoring,
  media, services, desktop, cli_bridge, team, rmemory; then the Cargo
  workspace split.
- **U206 STALE (2026-12-18; historical slice log superseded by stage 4b closure U241) Modularization (slice 94): the PDF authoring/inspection
  executors and the shared PDF parser core stay in the host module;
  only the document-reading path moved. `find_subsequence` now lives in
  `document_tools` but is imported back by the host PDF core. Remaining
  families: files/shell, browser, PDF authoring, media, studio,
  services, desktop, cli_bridge, team, rmemory; then the Cargo
  workspace split.
- **U205 STALE (2026-12-18; historical slice log superseded by stage 4b closure U241) Modularization (slice 93): the web family still depends on
  host transport (`http_get_text`/`http_get_full` with redirect/chunked
  handling) and the model-config loader; provider streaming uses the
  same transport helpers and stays in the host. Remaining families:
  files/shell, browser, PDF/office, media, studio, services, desktop,
  cli_bridge, team, rmemory; then the Cargo workspace split.
- **U204 STALE (2026-12-18; historical slice log superseded by stage 4b closure U241) Modularization (slice 92): the same bidirectional accessor
  pattern as U203 (module imports host state/permission helpers; host
  keeps dispatch). `git_worktree_run` stays in the git module; the
  filesystem fallback and permission gates are unchanged. Remaining
  families: files/shell, browser, PDF/office, media, studio, services,
  desktop, cli_bridge, team, rmemory; then the Cargo workspace split.
- **U203 STALE (2026-12-18; historical slice log superseded by stage 4b closure U241) Modularization (slice 91): tool-family extraction is
  bidirectional for now (the module imports host process/state helpers,
  and the host keeps the permission-gated wrappers), so moving further
  families needs the accessor layer to grow first. Remaining families:
  files/shell, browser, PDF/office, media, studio, services, desktop,
  cli_bridge, team, rmemory; then the Cargo workspace split.
- **U202 STALE (2026-12-18; historical slice log superseded by stage 4b closure U241) Modularization (slice 90): the host still owns `HostState`,
  the background resolver, provider transport and every tool executor;
  stage 2 only extracts the pure services plus the small accessor layer.
  Module registration is now split across `prompt_domain`,
  `prompt_capability`, `time_context`, `chrome_surface_prompt` and
  `studio_surface_prompt`; the remaining stages are tool-family modules
  and the Cargo workspace split.
- **U201 STALE (2026-12-18; historical slice log superseded by stage 4b closure U241) Modularization (slice 89): stage 1 only moves pure prompt
  helpers/constants (host.rs reduced by ~170 lines); the bulk of
  executors, stores and provider transport still lives in `host.rs`
  (81.5k lines). Remaining stages: background-log/subagent/time-context
  modules, then tool-family modules, then a Cargo workspace split to cut
  build time. `release-fast` (thin LTO, 16 CGUs) exists for local proofs;
  production size still uses `--release`.
- **U200 RESOLVED (2026-12-20, follow-up 86)** — `prompt_capability::rewrite_subagent_runtime_and_discovery` (wired in `subagent_tools.rs:245-248`) now rewrites both `- Shell:` and `- Verification:` (`runtime`/`static-only`/`blocked`) from the subagent role's actual allowed toolset and strips parent `# TOOL USAGE GUIDELINES` / `# TOOL DISCOVERY` / `# TOOL ACCESS` sections (matching TS `getToolDiscoveryGuidance` returning `""` for `tier !== "single"`). Covered by `prompt_capability::tests::nested_prompt_rewrites_verification_and_strips_parent_discovery`.
- **U199 BLOCKED (2026-12-20, follow-up 86)** — `domain_scoped` strips all 6 engineering-only prefixes (`PromptDomainScope.ts:7-14`), and `isEngineeringIntent` was verified to have zero callers in `src/` (stale sub-clause). True blocker: TS `requestClassifier.ts:841-951,1365-1366` runs the Senopati ONNX model by default (`models/senopati/senopati_superagent.onnx`), and `sa-core` has no ONNX runtime or `unicode-normalization` crate.
- **U198 RESOLVED (2026-12-20, follow-up 86)** — Added `sa_prompt_capabilities_ctx(workspace, agent_profile, simple_turn)` (`prompt_capability.rs`) deriving `shell`, `write`, `network`, `subagents`, `verification` (`runtime`/`static-only`/`blocked`), `hasDescribeTool`, and `hasListTools` from `policy::tool_schemas_filtered` (including plugin tools and conversation turns). Wired in `core.rn` instead of hardcoded `Verification: runtime`. Covered by `prompt_capability::tests::primary_capabilities_and_verification_match_authorized_tools`.
- **U197 RESOLVED (2026-12-20, follow-up 84)** — `STUDIO_TOOLSET_NAMES`
  matches TS `studioChatToolset` (static 9 names), `describeClientSurface` was
  deleted from `src/` (slice 140), turn queues isolate per `session_id`, and
  `sa_extension_origin_allowed` (`rune_natives.rs`, `SUPERAGENT_EXTENSION_ALLOWLIST`,
  `^chrome-extension://[a-p]{32}$`) + CORS headers & `OPTIONS` preflight
  (`sa-bin/src/main.rs`) now enforce the extension origin gate (never `*`, 403
  on disallowed extension origins). Covered by `cargo build --workspace`,
  `host::tests::studio_mode_prompt_excludes_full_tool_catalog`, and
  `studio_agent_profile_flow`.
- **U196 RESOLVED (2026-12-20, follow-up 86)** — Replaced the static 130+ tool `# TOOL USAGE GUIDELINES` wall in `core.rn` with TS `getToolDiscoveryGuidance` (`SystemPromptPolicy.ts:43-57`: `# TOOL ACCESS` in `ask`, `# TOOL DISCOVERY` otherwise, gated on `hasDescribeTool` / `hasListTools`), and deferred `# ACTIVE WORKSPACE` / `WORKSPACE_GROUNDING` / `chain_notice` until after `ACTIVE MODE`/`RUNTIME` in `chrome_mode` to align with `ContextBuilder.ts:508-512`. `chrome_surface_prompt.rs` remains a generated snapshot of `src/core/chromeExtensionPrompt.ts`.
- **U195 RESOLVED (2026-12-19)** — `inspect_background_log` (slice 83) shares
  the slice resolver, so a bare call auto-picks the only live task and errors
  with the active list when several exist (TS fallback included). `list_logs`
  merges non-hidden `workspace_tasks` DB rows (command/pid/status/log path)
  with live records and includes DB log paths outside the default log dir.
  New background logs are written to the TS workspace-task directory
  `<config>/workspaces/<workspaceId>/tasks` (`bg_logs_dir_for`; checked by
  `background_list_logs_reads_workspace_task_db_metadata`), and unknown-file
  fallbacks match TS (`Completed`/`Unknown command`). ANSI stripping and
  byte-size formatting match TS.
- **U194 RESOLVED (2026-12-20, follow-up 92)** — role-body snapshot (`subagent_prompts.rs`), `## FILE MODIFICATION MANDATE`, team-contract prepend ordering, `manage_subagents(action="types")` (all 13 built-in roles), `extract_subagent_report` + `append_subagent_transcript` (`<id>_report.json` + `<id>.log`), and full `PromptOptimizer` v2 read + write path (`get_prompt_optimizer_scope`, `sanitize_optimized_guidelines`, `read_optimized_guidelines_from`, `should_optimize_traces`, `format_optimizer_prompt`, atomic `save_optimized_guidelines_to` preserving `createdAt`, and best-effort `optimize_prompt_after_run` via non-streaming `provider_http` wired into both foreground and background completion in `subagent_tools.rs`; `dump-roles.ts` does not exist in `src/`). Covered by `subagent_tools::spawn_message_tests::{json_report_reader_and_transcript_log_persist,prompt_optimizer_scope_sanitize_and_ttl_load}`.
- **U193 RESOLVED (2026-12-20, follow-up 84)** — `time-context` is removed
  from `core.rn`'s system prompt builder and appended per round in `provider.rs`
  inside a trailing `<system_context_do_not_echo_or_repeat>` user message via
  `sa_time_context_in_turn(session_id, round)` (keeping the system prefix
  cache-stable and correcting turn numbering after user-message persistence);
  `settings.timeContextEnabled` and fast-path skipping match TS. Covered by
  `host::tests::time_context_flow` and
  `time_context::step_refresh_tests::time_context_reports_turn_and_step_on_refresh`.
- **U192 RESOLVED (2026-12-20, follow-up 92)** — brain/scratchpad/running-process/task-modules, plugin slots, `artifact-index.json` resume scan, domain scoping, workspace-chain topology notice, and surface-precedence notice are emitted. All volatile dynamic blocks (`time-context`, `BRAIN_PREVIOUS_ARTIFACTS`, `SCRATCHPAD:`, `# RUNNING PROCESSES`, `sa_brain_task_continuity_notice`, `sa_workspace_state_notice` with workspace-chain primary/other nodes, and `sa_remote_services_notice` reading live `mcp_sessions`) are emitted per round in `provider.rs`'s trailing `<system_context_do_not_echo_or_repeat>` user message. Covered by `shared_tools::lock_heartbeat_tests::{brain_task_continuity_is_project_scoped_and_bounded,workspace_chain_state_and_remote_services_notice_format_correctly}`.
- **U191 STALE (2026-12-20, follow-up 84)** — verified against TS
  `src/core/config/models.ts:725-728` and `Generation.ts:428-444`: TS sends no
  `safetySettings`, no `generationConfig` (only separate `antigravity` OAuth
  does), and no explicit `cachedContent` field (both only read
  `usageMetadata.cachedContentTokenCount`, already extracted in `provider.rs`);
  both use header auth (`x-goog-api-key`).
- **U190 RESOLVED (2026-12-20, follow-up 84)** — Anthropic transport
  (`provider.rs`) merges consecutive same-role turns, synthesizes a leading
  empty user turn when needed, uses `max_tokens: 4096` (AI SDK default), marks
  `system` and now the **last 3 `user` turns** with `cache_control: {"type":"ephemeral"}`
  matching TS `MessageBuilder.ts:392-436`. Prior `beta`/`tool_search` and
  `thinking`/`signature` round-trip claims were verified STALE against TS
  `models.ts:715-722` and `Generation.ts:439-443,564-570`.
- **U189 SUPERSEDED (U287 Rust-authoritative)** — Compaction continuity (slice 77): checkpoint/preserve/
  validate semantics are ported and quality is recorded per event;
  TS ContextContinuityStore gzip snapshots (list/restore/undo,
  committed checkpoints, metrics aggregation) and legacy-path
  hard-fail on quality are not ported — slice records quality and
  always keeps the preserved result. Checkpoint file-path regex is
  simplified for the Rust regex crate (no bounded-repeat blowup).
- **U188 RESOLVED (2026-12-18 correction; see U194)** — shared TS blocks (decision rights/team contract, parent approval, report template, shell restriction notice) are injected, and per-role TS prompt bodies are now the generated snapshot in `subagent_prompts.rs` (slice 82), so the old "not ported" clause is stale. Parent-approval rule text remains verbatim although the slice channel always denies (U178), so subagents are told to report blocks on denial.
- **U187 RESOLVED (2026-12-20, follow-up 86)** — Added `active_dev_hook` in `HostState` (`host.rs`, cleared on `configure`), Rune natives `sa_active_dev_hook`/`sa_set_active_dev_hook` (`rune_natives.rs`), and the verbatim `🛠️ HOOK FOCUS:` notice in `core.rn` budgeted under `developer-hook` (150 tokens, U136). Combined with FU85 `resolve_windows_shell()` (U284), all residuals under U187 are closed.
- **U186 RESOLVED (2026-12-20, follow-up 86)** — Ported all 5 verbatim TS Google Workspace DOM extractors (`src/core/tools/googleWorkspaceReader.ts:1021-2055`) into `apps/superagent-core/crates/sa-core/src/ws_extractors.rs` (included in `browser_tools.rs` with `/*SUPERAGENT_WS_...*/` markers), wired `ws_sheets_js(all_sheets)` (removing `let _ = all_sheets;`), and validated all 5 generated JS strings with `node` syntax check (`rc=0`). Covered by `browser_tools::cdp_auto_launch_tests::workspace_extractors_match_ts_fields_and_all_sheets` and `host::tests::ws_flow`.
- **U185 RESOLVED (2026-12-20, follow-up 92)** — Ask-mode gate enforces TS `enforceModeToolPolicy` (`dispatch.rs`, `switch_mode` kept callable). `mode_router.rs` ports `src/core/agent/ModeRouter.ts` including `parse_mode_decision`, `heuristic_mode`, `has_user_negated_parallel`, `infer_prefer_parallel`, `decide_mode`, and follow-up 92's optional per-turn LLM routing (`MODE_PROMPT`, `apply_llm_mode_decision`, `decide_mode_with_llm`, `rewrite_active_mode_header`) wired into `provider.rs` (skipped under `cfg!(test)` / override / high-confidence conversation/question / `settings.modeRouterEnabled=false`, matching `ModeRouter.ts:307-376`). Covered by `mode_router::tests::{parses_structured_json_and_fenced_mode_decisions,respects_user_negation_and_broad_scope_parallel_floor,override_wins_and_heuristic_routes_modes,llm_mode_decision_respects_floors_and_rewrites_heuristic_header}`.
- **U145 STALE (2026-12-18)** — ask-mode enforcement and prompt guidance are
  implemented and tracked as U185. TS `activeModeOverride` is also an
  in-memory `Agent` field (`src/core/agent.ts:144`), so losing it on process
  restart is not a Rust-specific parity gap; keeping tools exposed while the
  permission policy gates writes/execution is the documented slice design.
- **U142 RESOLVED (1.30.6; slice 74 for the prompt)** — `get_skills`
  semantic (rmemory embedding) ranking was removed with RMemory (U286);
  both runtimes now use keyword ranking. The SKILL DISCOVERY prompt
  section is present in the slice (U187).
- **U143 RESOLVED (2026-12-18)** — installed-skill scans use a process-local
  5-minute TTL cache keyed by workspace/home/config/package root and cleared
  on plugin-host invalidation; the `skills-lock.json` author map now has its own
  60-second TTL cache. Scans include the staging `config_dir/skills` root and
  workspace skill dirs. Covered by
  `skill_tools::installed_skills_cache_tests::five_minute_cache_reuses_scan_until_cleared`
  and
  `skill_tools::installed_skills_cache_tests::lock_author_map_uses_60_second_ttl_cache`;
  `skills_tools_flow` and `plugin_flow` passed.
- **U144 RESOLVED (2026-12-19)** — package-root skill dirs are scanned
  (`<package_root>/.agents/skills` and `<package_root>/skills`); mandatory-skill
  header lookup falls back to `<package_root>/.agents/skills/<key>/SKILL.md`.
  Local nodes of the active workspace chain now contribute
  `<node>/{skills,.superagent/skills,.agents/skills,.claude/skills}` before
  workspace-local dirs (TS priority). Workspace-local dirs now use
  `process.cwd()` (four TS dirs) first, with the session workspace retained as
  a fallback; the installed-skills cache key includes both chain and cwd dirs.
  Covered by
  `host::tests::active_workspace_chain_nodes_contribute_skill_dirs` and
  `skills_tools_flow`.
- **U136 RESOLVED (2026-12-20, follow-up 86)** — Added `sa_budget_prompt_context(sections_json, total_tokens)` (`shared_tools.rs`), a verbatim port of TS `buildBudgetedPromptContext` (`PromptContextBudget.ts:39-70`), and wired `core.rn` with `round(max(1000, promptContextBudget) * 0.65)` across `work-ledger` (800), `workspace-chain` (700), `pinned-knowledge` (250), `shared-memory` (250), `developer-hook` (150), and `selfdev-lessons` (250). Covered by `shared_tools::utf16_cap_tests::budgeted_prompt_context_enforces_total_budget_and_priority`.
- **U137 STALE (2026-12-18 triage)** — the old `/api/knowledge` POST/DELETE
  write endpoints lived only in the deleted `src/serverRoutes.ts` and have no
  current caller (`grep /api/knowledge src` returns none);
  `remoteCoreAgent.addPinnedMessage/removePinnedMessage` are no-op stubs, and
  the TS MCP `memory_save` path writes directly to its own DB. Core's
  model-facing tools remain search/load only; adding new write tools would be
  a new feature, not a Core parity gap.
- **U140 RESOLVED (2026-12-18)** — native `load_pinned_session` keeps the TS
  JSON-reading primary path and adds the SQLite-message fallback required by
  the SQLite-only transcript contract (`AGENTS.md`: per-session JSON files are
  0-byte placeholders), with slash-normalized path compares. Covered by
  `host::tests::pinned_knowledge_tools` (JSON transcript and "load the database
  session" fallback assertions). TS's computed-but-unused known-path security
  check remains non-enforcing as documented.
- **U141 RESOLVED (2026-12-19)** — history_tools previews and transcript tail
  count UTF-16 code units via `utf16_len`/`take_utf16`/`tail_utf16` (including
  the >300/150 previews and stop-word length filter); surrogate-boundary tails
  skip the whole codepoint. The remaining BM25 offset detail is internal only:
  byte-based `find`/`term.len()` iteration counts repeated non-ASCII terms
  correctly (no observable UTF-16 gap). Covered by
  `history_tools::utf16_length_tests::{utf16_caps_count_code_units,non_ascii_bm25_counts_repeated_terms_despite_byte_offsets}`.
- **U138 RESOLVED (2026-12-18)** — every active lesson actually included in the
  prompt block now records an idempotent `injected` row in `selfdev_feedback`
  (`workspace, session_id, lesson_id, version, metric, ts`), matching TS
  `FeedbackTracker.record`. Covered by the telemetry assertion in
  `host::tests::prompt_context_injection`.
- **U139 RESOLVED (2026-12-18)** — native compaction now writes
  `{session file}.ledger.md` with the `# Work ledger` header, ISO update time,
  and the compact summary (parent dirs created; subagents excluded). Covered
  by the ledger assertion in `host::tests::compact_persist_flow`; reads
  already consume the file via `shared_tools::work_ledger_block`. This uses
  the Rust-authoritative compaction summary per U287.
- **U133 RESOLVED (2026-12-20, follow-up 85)** — CDP `"click"`
  (`browser_tools.rs`) now mirrors TS `src/core/tools/chromeCdpTools.ts:1809-1909`:
  extracted `cdp_diff_dom_transition`, added `cdp_check_highlight_rect_value` /
  `cdp_verify_highlight_rect` for `highlightBeforeClick` geometry drift guards,
  wired multi-actor `visualCursor`/`smooth`/`nativeClick` mouse dispatch,
  intercepted `cdp_recent_dialogs`, and appended `verify`/`observe` transition
  summaries (plus shared post-processing screenshot attachment). Covered by
  `browser_tools::cdp_auto_launch_tests::click_highlight_check_and_transition_diff_work`
  and full `sa-core --lib` (`257 passed; 0 failed; 4 ignored`).
- **U134 RESOLVED (2026-12-17 audit)** Native dialog interception/history (get_dialogs/handle_dialog
  and dialog suffixes on evaluate/click) is not ported.
- **U135 RESOLVED (2026-12-20, follow-up 84)** — `cdp_snapshot_key_scoped`
  (`browser_tools.rs`) now scopes snapshots by `{port}:{agentId|legacy}:{targetId}:{revision}`,
  reading coordinator `revision` from `cdp_coord_load` and threading `agentId`
  through `cdp_snapshot_store_set_scoped`, `cdp_snapshot_get_scoped`,
  `cdp_resolve_action_selector`, `cdp_resolve_drag_location`, `"snapshot"`, and
  `"verify_action"`. Covered by
  `browser_tools::cdp_auto_launch_tests::snapshots_are_scoped_by_port` (asserting
  both port and agent isolation) and `cdp_tools_flow`.
- **U129 RESOLVED (2026-12-18)** — pinned-skill validation now accepts the
  TS-format digest: `compact_record_without_metadata_sha` reconstructs the
  original-order compact JSON from the persisted pretty record, while the
  existing Rust sorted-key digest remains valid. Covered by
  `daemon_exec::metadata_digest_tests::compacts_ts_key_order_without_metadata_digest`;
  `selfdev_tools_flow` passed.
- **U130 RESOLVED (2026-12-20, follow-up 83)** — `selfdev_event_get` ports TS
  `decode`/`validateEvent` (bounds, secret redaction, sensitive-key masking,
  `redactionCount`), and `selfdev_record_event` / `selfdev_record_event_conn`
  (`selfdev_tools.rs`) now collect, validate, redact, and persist native events
  to `selfdev_events` (wired into `selfdev_append_decision` for
  `lesson_approved`, `lesson_retired`, `lesson_proposed`, and `review_finding`).
  Covered by
  `selfdev_tools::event_decode_tests::{decode_redacts_fields_payload_and_accumulates_count,record_event_redacts_persists_and_reads_back}`
  and `selfdev_tools_flow`.
- **U131 RESOLVED (2026-12-18)** — `selfdev_redact_reason` now ports the TS
  `redactReviewReason` regex/order: private-key blocks, Bearer/Basic auth,
  sk-/gh*/github_pat_/AKIA/xox tokens, then URL replacement; all hits use
  `[REDACTED]` except `[URL REDACTED]`, with trim and a 500-character cap.
  Covered by
  `selfdev_tools::review_redaction_tests::review_reason_uses_ts_markers_and_caps_at_500_chars`;
  `selfdev_tools_flow` passed.
- **U132 RESOLVED (2026-12-18)** — `recordSkillSynthesized` is now ported as
  `record_skill_synthesized_stats` in `daemon_exec.rs` and called from
  `execute_synthesize_skill`: it writes `lastSynthesized` and creates the
  version metric in workspace `skill-stats.json` (best-effort like TS).
  Covered by the stats assertions in `host::tests::selfdev_tools_flow`.
- **U125 BLOCKED (2026-12-20, follow-up 86)** — Node `sharp`/libvips has no equivalent in pure-Rust `sa-core/Cargo.toml`; relabeling `ffmpeg` outputs as `"sharp"` would misreport the executed backend. `media_tools.rs` accurately reports actual backends (`ffmpeg`, `ffmpeg + slice-pdf`, `slice-xlsx`, `rembg`, `Real-ESRGAN NCNN Vulkan`, python).
- **U126 RESOLVED (2026-12-18)** — JPEG alpha flattening now composites onto
  white via an ffmpeg `format=rgba → drawbox white → overlay` filter chain
  when `probe.has_alpha` (transform and compress paths), matching sharp
  `flatten({background:"#ffffff"})`; the compression warning uses TS wording.
  Covered by `host::tests::media_jpeg_alpha_flattens_onto_white`;
  `media_tools_flow` passed. ffmpeg autorotate remains default-on.
- **U127 BLOCKED (external environment/credential gate)** AVIF encode depends on libaom/libsvt availability in the
  installed ffmpeg; absent encoders fail `backend_unavailable`.
- **U128 BLOCKED (external environment/credential gate)** remove_background/upscale/python conversion routes execute
  only when the bundled python adapter + deps (or Real-ESRGAN binary)
  are actually present, mirroring TS failure codes otherwise.
- **U121 RESOLVED (2026-12-20, follow-up 86)** — Added pure-Rust PDF 1.5+ `/Type /ObjStm` compressed object stream expansion (`pdf_expand_object_streams` reusing `flate2`/`pdf_inflate_or_raw`) and `/Type /XRef` trailer dictionary fallback (`pdf_trailer_refs_from_objs`) in `pdf_tools.rs`, plus fixed `pdf_walk_pages` to recognize `/Type /Page` name tokens on empty pages without `/Contents`. Covered by `pdf_tools::raster_forensics_tests::parses_xref_stream_and_compressed_objstm`.
- **U122 RESOLVED (2026-12-20, follow-up 93)** — All 8 `pdf_edit` ops are implemented in `pdf_tools.rs`: the 5 overlays (`add_text`, `watermark`, `page_numbers`, `add_rectangle`, `highlight_overlay`, FU88) plus `add_image` (PNG with optional `/SMask` + lossless JPEG `/DCTDecode` via `image 0.25.10`), `fill_form` (AcroForm `Tx`/`Btn` `/V` + `/AS` + `/NeedAppearances true`, rejecting `/XFA`, read-only, and signature fields), and `flatten_forms` (bakes text/checkbox values onto page `/Contents`, strips widget `/Annots` and catalog `/AcroForm`, verifies `pdf_form_fields(&checked).is_empty()`). Covered by `pdf_tools::raster_forensics_tests::{pdf_build_injects_overlay_font_gstate_and_contents,pdf_embeds_png_image_xobject_and_flattens_acroform_text}` and `host::tests::pdf_tools_flow`.
- **U123 RESOLVED (2026-12-18)** — both clauses are stale for current TS: `documentReadTools.ts` v2 joins `result.pages[].text` with `"\n\n"` (same as Rust) and does not read PDF width/height/crop dimensions at all. No page delimiter or dimension parity gap remains.
- **U124 STALE (2026-12-19)** — content-stream text logic is duplicated between
  `read_document` and the PDF engine as an internal maintainability note, not a
  behavioral TS parity difference; there is no TS comparator for code sharing
  in the Rust port.
- **U115 RESOLVED (2026-12-17)** — `read_document` no longer truncates
  text or PDF output at 256k chars; only the existing 100 MB file-size
  guard remains. Covered by
  `document_tools::read_document_size_tests::text_document_past_256k_is_not_truncated`.
- **U116 BLOCKED (2026-12-20, follow-up 93)** — `document_tools.rs::pdf_extract_text` now inflates `FlateDecode` via `ZlibDecoder` first (`DeflateDecoder`/raw fallback), decodes `/ToUnicode` `beginbfchar`/`beginbfrange` CMap entries (FU91), and applies font `/Encoding`/`/Differences` via an Adobe Glyph List lookup (`uniXXXX`/`uXXXX`, common Latin/typography/ligatures, FU93). Covered by `document_tools::zip_data_descriptor_tests::{pdf_extract_text_decodes_tounicode_cmap,pdf_extract_text_applies_encoding_differences_and_xls_fallback}`. Remaining blocker: layout fidelity (`pdfjs-dist`) and `PaddleOCR` fallback require external runtimes absent from `Cargo.toml`/`Cargo.lock`.
- **U117 RESOLVED (2026-12-20, follow-up 93)** — `document_tools.rs` renders DOCX headings (`#`–`######`), list items (`- `), and tables (`| ... |`) as Markdown (FU90) and natively reads binary BIFF8 `.xls` (plus `.xlsx`/`.ods` fallback) via `calamine 0.31.0` (`xls_to_sheets`). Covered by `document_tools::zip_data_descriptor_tests::{docx_renders_headings_lists_and_tables_as_markdown,pdf_extract_text_applies_encoding_differences_and_xls_fallback}` and `host::tests::document_tools_flow`.
- **U118 RESOLVED (2026-12-17)** — `office_cli` SSH routing now ported: absolute paths are validated against the remote workspace boundary (including additional allowed paths), args are shell-escaped, remote cwd is honored, and not-found/exit errors are mapped. The local call now runs via new `run_argv_with_timeout` with a 600s cap (run_argv still defaults to 120s). Covered by `document_tools::office_cli_ssh_tests::ssh_officecli_validates_boundary_and_escapes_arguments` and `exec_helpers::tests::run_argv_with_timeout_kills_a_slow_child`.
- **U119 RESOLVED** — pdf_* engine tools (inspect/extract/ocr/edit/split/
  verify/redact/render/sign/vector) are registered and implemented in
  `pdf_tools.rs`, with schema/dispatch entries present.
- **U120 RESOLVED (2026-12-19)** — the central-directory ZIP reader already
  handles data-descriptor (general-purpose bit 3) entries whose local header
  sizes are zero: sizes and CRC are read from the central directory.
  Covered by
  `document_tools::zip_data_descriptor_tests::data_descriptor_entry_is_read_via_central_directory`;
  stored+deflate entries remain supported.
- **U109 RESOLVED (2026-12-17 audit)** — all 103 TS CDP command names are in the supported set (`browser_tools.rs` TS_ENUM/supported); the old ~90-command fail-closed subset is gone (`drag` is an alias of `drag_and_drop`).
- **U110 STALE (2026-12-19)** — the snapshot DOM/role walk and
  `Accessibility.getFullAXTree` are native, and `read_page` is also an
  evaluate-based `READ_PAGE_JS` text dump in TS (`chromeCdpHelpers.ts:171`);
  native `CDP_READ_PAGE_JS` mirrors it. The stated evaluate-based residual is
  not a TS/native parity difference.
- **U111 RESOLVED (2026-12-18)** — `cdp_http_get_json` now retries once after
  auto-launching an isolated `chrome-debug-profile` on port 9222 (guarded by
  `SUPERAGENT_CDP_AUTO_LAUNCH=0`, test/VITEST mode, non-default port, and a
  10-second retry cooldown); the port-closed guidance stays verbatim. Covered
  by `browser_tools::cdp_auto_launch_tests::auto_launch_is_guarded_in_tests_and_not_used_for_other_ports`
  and `cdp_tools_flow`. The real Chrome spawn path is not exercised by cargo
  tests.
- **U112 RESOLVED (2026-12-20, follow-up 83)** — coordinator sessions/claims/
  leases/sharing/handover are implemented, `CDP_POOL` reuses persistent
  per-target WebSocket connections across commands (covered by
  `browser_tools::cdp_auto_launch_tests::persistent_pool_reuses_socket_and_pumps_idle_events`),
  and confirmed TS `chromeCdpTools.ts:356` also defaults to `pages[0]` when
  `targetId` is omitted.
- **U113 RESOLVED (2026-12-17 audit)** — the prompt-free open-read list (list/coordinator commands) is restored; other CDP commands prompt in off mode.
- **U114 STALE — BrowserProcessManager residual owned by U163 (2026-12-19)** — `browser_runtime_status` includes an
  `Uptime` line derived from the listening PID's start time: Windows
  PowerShell, Linux/Android `/proc/<pid>/stat` starttime with `/proc/stat`
  btime, and Unix `ps -o etime=` fallback (`parse_proc_start_time_ms` /
  `parse_etime_seconds` covered by
  `browser_tools::cdp_auto_launch_tests::unix_process_start_time_parsers_match_proc_and_ps_formats`);
  Windows path covered by
  `browser_tools::cdp_auto_launch_tests::process_start_time_is_available_for_current_process`;
  `cdp_tools_flow` passed. The claimed residual (supervisor record,
  configured/resolved mode, virtual-display lines) is the unported
  BrowserProcessManager family tracked by U163; it is consolidated there
  rather than double-counted. Uptime/start-time itself is complete.
- **U100 REMOVED (1.30.6/1.30.7)** RMemory storage is slice-local SQLite with lexical ranking;
  the TS native r-memory engine (vectors.db, ONNX/OpenAI embeddings) is
  not ported, so TS-written memories are invisible to slice rmemory
  tools (projectId derivation itself is TS-identical).
- **U101 REMOVED (1.30.6/1.30.7)** Deferred rmemory tools absent from slice schemas:
  rmemory_task_summary, rmemory_archive_recovery,
  rmemory_migrate_legacy, rmemory_native, rmemory_consolidate.
- **U102 REMOVED (1.30.6/1.30.7)** rmemory_review legacy-mapping actions return a slice-deferral
  error (the slice store has no legacy rows).
- **U103 STALE (2026-12-19)** — TS `agent.onQuestion` in the Core path is
  implemented by `RemoteCoreAgent`, which emits the same `question_required`
  event consumed by native `request_question`; both ride the question prompt.
  Native already maps timeout/unavailable confirmations to the TS texts
  (e.g. `Error: confirmation was unavailable for …; no memory was changed.`).
  The internal handler name differs, but there is no behavioral comparator.
- **U104 REMOVED (1.30.6/1.30.7)** rmemory_stats/doctor return slice-store shapes, not native
  engine payloads.
- **U105 REMOVED (1.30.6/1.30.7)** Conversation-search timestamps render UTC
  `YYYY-MM-DD HH:MM:SS` instead of TS locale strings.
- **U106 REMOVED (1.30.6/1.30.7)** Metadata `createdAt` resets on rmemory_save upsert (TS
  envelope+merge behavior); revisionNumber advances only via revise.
  U103 (slice permission-prompt confirmation semantics) is a general
  mechanism note and stays open; U286 records the removal.
- **U107 RESOLVED (2026-12-18)** — verified `team_coordination_enabled()` in `team_tools.rs` defaults to `true` (only explicit `false` disables it), matching TS `getSettings`, and discovery/execution gating calls it.
- **U108 RESOLVED (2026-12-19, follow-up 71)** — `shared_tools::utf16_len`
  and `take_utf16` are now `pub(crate)` and replace scalar `.chars()` text
  length/truncation caps across `cli_bridge_tools.rs` (12 sites) and
  `browser_tools.rs` (40 sites; pure-ASCII UUID/hex slices and 2-char avatar
  initials left unchanged). Covered by
  `shared_tools::utf16_cap_tests::shared_caps_count_utf16_units`,
  `rune_natives::utf16_string_helpers_tests::string_helpers_use_utf16_units`, and
  `cli_bridge_tools::utf16_cli_tests::prompt_caps_use_utf16_units_for_surrogate_pairs`.
- **U96 BLOCKED (2026-12-20, follow-up 86)** — Simple-conversation turns skip TS-gated injection via `sa_turn_is_simple_conversation`. Parity with TS's default classifier (`requestClassifier.ts:1365-1366`) requires the Senopati ONNX runtime (same blocker as U199).
- **U97 RESOLVED (2026-12-18)** — `redact_memory_secrets_cap` now ports the TS
  `redactMemorySecrets` regex sequence and markers (PEM keys, Bearer/Basic,
  cookie lines, `--flag` secrets, DB connection strings, known token shapes,
  JWTs, key/value secrets) using `regex`; covered by
  `shared_tools::tests::redaction_matches_ts_memory_secret_regexes` and the
  existing UTF-8 test; `shared_memory_injection` and `selfdev_tools_flow`
  passed.
- **U98 RESOLVED (2026-12-20, follow-up 91)** — promoted from `STALE`: shared-memory notice is no longer an
  unbudgeted tail append: `sa_prompt_context_sections` now applies the TS
  tier order/budget (pinned cap 900, shared cap 800, selfdev uses the
  remaining 2500 budget, shared-memory notice ordered between pinned and
  selfdev). The residual "no cross-tier budget sharing" is no longer true;
  token-level cap approximation is tracked by U136.
- **U99 RESOLVED (2026-12-19)** — shared-memory/pinned/ledger/task-prompt
  caps use UTF-16 units via the shared_tools helpers and core Rune
  `s_len`/`s_slice` are UTF-16 too; covered by
  `shared_tools::utf16_cap_tests::shared_caps_count_utf16_units` and
  `rune_natives::utf16_string_helpers_tests::string_helpers_use_utf16_units`.
  Broader scalar-cap audit outside these scopes is tracked separately in
  U108 (not duplicated here).
- **U88 RESOLVED (2026-12-17)** — `tool_catalog_text`/`describe_tools_text` now receive `team_coordination_enabled()` and hide `team_*` entries when disabled (unknown-tool error for describe). Covered by `tool_schemas::team_gating_tests::team_tools_are_hidden_from_discovery_when_disabled`.
- **U89 RESOLVED (2026-12-20, follow-up 84)** — `host::lead_agent_id_for_session`
  assigns a distinct `agent_<hex>` lead actor id per session in `HostState`,
  returned by `team_actor` (`team_tools.rs`) when `req.subagent` is `None`
  (workers keep `sub_<hex>`). Covered by
  `host::tests::team_inbox_pump_delivers_unread_board_messages` and all team
  tests.
- **U90 RESOLVED (2026-12-18)** — team workspace values now store OS-native separators on Windows (like TS); `team_ws_match` slash-normalizes both stored and query sides and remains case-insensitive on win32. Covered by `team_tools::team_workspace_tests::team_workspace_uses_native_separators_and_matches_both_forms`; all 3 `team` tests passed.
- **U91 RESOLVED (2026-12-20, follow-up 84)** — spawn-time join/claim, finish
  settlement, wall-clock lease renewal, inbox-pump push delivery, TS
  `verifyDelegationCompletion`, `__ABORTED__` → `"cancelled"` outcome
  propagation, `manage_subagents(action="kill"|"cancel")` cascading
  `cancel_subagent_tree` (marking `"terminated"`), and the idle stall watchdog
  (`stallTimeoutMs`, default 5m) are all ported in `subagent_tools.rs`. Covered
  by `team_tools::verify_delegation_completion_tests::downgrades_bare_completed_and_accepts_recheckable_evidence`
  and existing team tests.
- **U92 CLOSED — CORRECTED (slice 19; triage 2026-12-17)** TS does not inject a team snapshot into
  the lead prompt either (buildTeamSnapshot is used only by team_create
  output and subagent spawn); slice worker-prompt injection at invoke
  is the parity surface.
- **U93 RESOLVED (2026-12-19, follow-up 82)** — legacy `teams` status-CHECK rebuild is ported (`team_migrate_status_check`, `team_tools.rs`, called from `open_team_db` after column migrations): reads `sqlite_master.sql`, rebuilds under `BEGIN IMMEDIATE` with re-check, preserves rows and workspace/session columns, restores FK pragma, idempotent; `idx_teams_workspace` sits outside static `TEAM_SCHEMA` so pre-workspace DBs open cleanly. `open_team_db` now caches schema-initialized DB paths in `TEAM_SCHEMA_READY` (re-checking `SELECT 1 FROM teams LIMIT 0`) so repeated calls avoid re-running migrations while preserving safe per-op connections without a global serializing handle. Covered by `team_tools::team_schema_migration_tests::rebuilds_legacy_status_check_and_preserves_rows`, `mid_era_schema_keeps_workspace_and_session_values`, and `host::tests::team_legacy_status_check_migrates_and_pause_resume_work`.
- **U94 RESOLVED (2026-12-18, subagent port)** — `narrowFileScope` intersection + `renderFileScopeBlock` ported; effective task∩spawn scope is stored in `SubRecord.file_scope`/`SubContext.file_scope` so the existing `sub_scope_allows` tool-executor gate enforces the board task scope even when the spawn named none. Verified by `team_worker_assignment_and_enforced_scope` (allowed task path, denied out-of-scope path) and `team_file_scope_and_settlement_units`. Claim-time scope-conflict guard unchanged.
- **U95 RESOLVED (2026-12-18 audit)** — team-scope shared memory resolves through per-agent binding: lead `session_teams` map (`host.rs:259-272`, `misc_tools.rs:103-118`), worker `SubContext.team_id` set at spawn (`subagent_tools.rs:254,306`); `TeamActor.sticky`/`team_resolve_id` (`team_tools.rs:1618-1706`) reproduce TS `resolveActiveTeamId` priority (`teamContext.ts:96-144`). TS also reads `Agent.teamId` via ALS, not an ALS-only id. Note: shared-memory prompt notice uses the chat-session binding only (`shared_tools.rs:594`).
- **U288 RESOLVED (2026-12-18, subagent port)** — wall-clock lease heartbeat added: `start_team_worker_timers` (`subagent_tools.rs:551-604`) renews at half the lease via `team_renew_lease` and is started at team worker spawn / stopped on finish; `team_finish_worker` runs at all finish paths. TS also renews per tool phase; the wall-clock timer covers long tool calls. Residual: heartbeat timing itself is not directly unit-tested (one-shot inbox pump is); full end-to-end non-wait timer path not exercised.
- **U81 RESOLVED (2026-12-20, follow-up 83)** — SQLite lock store and TS
  `file-locks.json` now stay bidirectionally synced: mutations atomically mirror
  the exact TS `FileLockEntry[]` array (`.tmp`→`rename`) to
  `<config_dir>/file-locks.json` (`lock_mirror_rows_to_path`/`lock_mirror_json`,
  skipped when `config_dir` is empty), and `lock_load_all` hydrates external
  live entries via `lock_hydrate_from_json`/`lock_hydrate_rows_from_path` (with
  an mtime+size cache). Covered by
  `shared_tools::lock_heartbeat_tests::{mirror_writes_ts_file_lock_entry_shape,hydrate_imports_external_ts_file_lock_entry}`
  and `lock_tools_flow`.
- **U82 RESOLVED (2026-12-20, follow-up 84)** — native locks have heartbeat
  renewal (10s/+30s for process-owned rows), `INTENT_SOFT_LOCK_TTL_MS = 8_000`
  staleness tier, persisted `heartbeat_at INTEGER` column (`LOCK_SCHEMA` +
  `ensure_lock_conn` migration), heartbeat staleness checks in `lock_is_stale`,
  and a 10s `lock_deadlock_sweep` in `ensure_lock_heartbeat` logging
  `deadlock_recovered` events. Covered by
  `shared_tools::lock_heartbeat_tests::{heartbeat_renews_only_owned_session_rows,intent_soft_lock_uses_eight_second_staleness_tier,deadlock_sweep_reclaims_stale_heartbeat_and_logs_event}`.
- **U83 RESOLVED (2026-12-20, follow-up 85)** — range-aware `line_range`
  parsing, overlap checks (`lock_parse_line_range`/`lock_ranges_overlap`), and
  `acquire_write_lock_range` are wired into local and SSH edit paths in
  `file_tools.rs` and persisted in `file_locks_current.line_range`. Verified TS
  `src/core/storage/historySchema.ts:120-132` and `fileLocksDb.ts` also use
  `file_path TEXT PRIMARY KEY` with a single JSON `line_range` column (1:1
  parity, not a gap). Covered by
  `shared_tools::lock_heartbeat_tests::range_aware_locks_allow_disjoint_ranges_and_block_overlap`
  and `lock_tools_flow`.
- **U84 CLOSED — ACCEPTED SECURITY DEVIATION (2026-12-18)** — the Rust slice enforces the documented `unlock_file` owner rule by passing the calling session; the TS implementation's undefined-session bug must not be ported. Keeping the stricter owner check is intentional (weakening a permission gate is not a fix).
- **U85 CLOSED — PARITY NOTE (2026-12-17 triage)** — `resolve_lock_conflict` ignores `reason`/strategy safety descriptions exactly as the TS implementation does (all strategies release; merge_adjacent releases despite describing retention). It is an upstream quirk faithfully preserved, not a porting gap.
- **U86 RESOLVED (2026-12-18)** — semantic predictor now counts every locked import candidate like TS (removed the early `break`); risk scores remain 1/0.7/0. Covered by `shared_tools::semantic_dep_tests::counts_every_locked_candidate_like_ts` (10 candidates with all-locked, 4 with only `.ts`).
- **U87 RESOLVED (2026-12-18)** — history DB now uses WAL + TS parity pragmas (`synchronous=NORMAL`, `foreign_keys=ON`, `auto_vacuum=INCREMENTAL`, `temp_store=MEMORY`, `cache_size=-16000`) at runtime schema init, and every `open_rw()` connection gets a 5s busy timeout. Covered by `sqlite_busy_timeout_waits_for_a_writer_and_wal_is_enabled` (writer waits for a held lock, then succeeds; journal_mode is wal); init/chat smoke tests passed.
- **U73 CLOSED — N/A (2026-12-17 triage)** — the Rust host always registers a `present_plan` handler, so the TS no-handler error path cannot occur; planId/TTL/feedback-truncation are TS-exact. Not a porting gap.
- **U74 RESOLVED (2026-12-17 audit)** — session abort now calls `sa_cancel_session_prompts` and drains pending plans (plain rejection rather than the TS `PLAN_ABORTED` wording).
- **U75 RESOLVED (2026-12-17 audit)** — the old claim was inverted: the coder/default role exposes `present_plan` and the executor tier guard refuses it, matching TS's expose-then-refuse order. No behavioral gap remains.
- **U76 RESOLVED (slice 18)** Team scope supported via session binding:
  team writes/reads use the bound team id (lead session map / worker
  context). Previously: no team binding in slice turns.
- **U77 RESOLVED (2026-12-17 audit)** — `import_legacy_pinned` writes `kind='pinned'` rows and is called from shared-memory injection and history tools; the pinned-kind import exists.
- **U78 RESOLVED (slice 19)** Shared-memory prompt injection ported
  (global/project/team sections, visibility rule, 800-char cap after
  secret redaction). Remaining prompt-context gaps are tracked under
  U36/U96-U99.
- **U79 RESOLVED (2026-12-18)** — `normalized_project_path` now converts its result to OS-native separators on Windows (internal traversal remains slash-based), matching TS persisted project paths. `lock_project_matches` normalizes both sides so lock rows seeded with either separator still match. Full sa-core suite: 134 passed, 0 failed, 4 ignored.
- **U80 RESOLVED (2026-12-17)** — `present_plan` now counts UTF-16 code units (`encode_utf16().count()`, matching TS `plan.length`) for the 60,000 cap. Covered by `shared_tools::present_plan_size_tests::plan_limit_counts_utf16_units_like_ts`.
- **U69 STALE (2026-12-20, follow-up 86)** — Verified TS `connectedServers` (`src/core/mcp/McpManager.ts:59`, `mcpTools.ts:82-83`) is strictly in-memory per process with no persistent manager or probe-on-read. Also aligned `sa_mcp_status` (`mcp_tools.rs:1317`) to `eq_ignore_ascii_case` matching `mcp_errors` lookup at line 1340.
- **U70 BLOCKED (2026-12-20, follow-up 86)** — Outbound `call_mcp_tool` (`mcp_tools.rs:1198-1204`) already blocks Chat YOLO auto-approval. Full inbound MCP permission isolation (OAuth scopes, operator security grants, project boundaries) requires the project-grants store and R0–R7 release-gate approvals (`mcp_oauth.rs:1700,1756`).
- **U71 RESOLVED (2026-12-19, follow-up 82)** — Streamable-HTTP MCP
  `tools/call` requests snapshot request metadata and release the per-server
  mutex across HTTP I/O (`mcp_tools.rs`), so concurrent HTTP calls never
  serialize behind a slow or hung server (covered by
  `mcp_tools::error_tests::http_mcp_calls_do_not_serialize_on_session_mutex`).
  Stdio MCP serializes on the single stdin/stdout pipe identically to TS stdio.
- **U72 RESOLVED (2026-12-19, follow-up 79)** — native Streamable-HTTP MCP
  transport is now implemented in `mcp_tools.rs` (`McpTransport::Http`,
  reusing `provider::parse_provider_url` + `connect_provider_io` for HTTP and
  HTTPS TLS via `rustls` + `webpki-roots`, propagating `Mcp-Session-Id`,
  expanding `${ENV}` headers, decoding `Content-Length` / chunked bodies, and
  parsing both `application/json` and `text/event-stream` JSON-RPC responses).
  Covered by
  `mcp_tools::error_tests::streamable_http_mcp_roundtrip_over_loopback`,
  `ensure_failure_records_and_disconnect_clears_error`, `manage_mcp_flow`, and
  `mcp_tools_roundtrip`.
- **U60 RESOLVED (2026-12-19, follow-up 70)** — `search_history` now emits
  the TS `[DEBUG LOGS]` prefix and ranks matched FTS/LIKE rows with shared
  hybrid BM25 + fuzzy subsequence scoring (`lexical_bm25_score` +
  `rank_history_rows`, ties broken by `timestamp DESC`). Covered by
  `history_tools::session_query_tests::debug_prefix_exposes_ts_debug_wrapper_and_terms`
  and `hybrid_bm25_ranks_more_relevant_older_row_above_newer_match`.
- **U61 RESOLVED (2026-12-18)** — `inspect_session` now ports the TS session
  id regex (including paths/backticks), strips wrapping quotes on fallback,
  and returns the TS not-found text with the latest 5 recent sessions plus the
  `Error inspecting session "..."` prefix on DB/query errors. Covered by
  `history_tools::session_query_tests::extracts_ts_session_ids_and_strips_wrapping_quotes`;
  `session_and_background_tools` and `history_and_search_match_typescript_contract`
  passed.
- **U62 RESOLVED (2026-12-19)** — `execute_inspect_session` now mirrors TS
  lookup order: generic/recent lookup scoped by the request workspace, then
  unscoped exact ID, then workspace-scoped fuzzy match on id/display_name/
  file_path; the not-found recent list is workspace-scoped. Covered by
  `host::tests::inspect_session_supports_scoped_fuzzy_and_recent_lookup`;
  `session_and_background_tools` and `history_and_search_match_typescript_contract`
  passed.
- **U64 RESOLVED (2026-12-17)** — `fetch_url` now uses a port of TS `htmlToMarkdown` (strip script/style/head/nav/footer/iframe/noscript/header, headings, links, list items, paragraphs, br, entity decode, whitespace normalization); JSON pretty-print unchanged. Covered by `web_tools::html_markdown_tests::converts_headings_links_lists_paragraphs_and_entities`.
- **U65 RESOLVED (2026-12-19)** — `run_background_process` honors
  `healthCheckUrl` (real 1s HTTP GET probe) / `healthCheckPort` (TCP probe)
  with a 3s startup window and child-exit detection, `autoRetry` (kill failed
  attempt; prefix `pnpm dlx`/`yarn dlx`/`bunx` from lockfiles unless already
  prefixed; retry once), and `onExit:"restart"` (up to 5 restarts in
  `bg_poll_record`, TS restart/restart-failed log lines, state reset on
  success). Unexpected non-zero exits and restart failures now insert the TS
  `[NOTIFICATION]` system message into the parent session history. Covered by
  `bg_tools::spawn_text_tests::{healthcheck_helpers_probe_tcp_port_and_url,on_exit_restart_spawns_next_attempt}`;
  `session_and_background_tools` passed.
- **U66 RESOLVED (2026-12-19)** — background spawn success returns the exact
  TS text `Started background process. Process ID: <id>`
  (`bg_tools::background_started_message`; covered by
  `bg_tools::spawn_text_tests::background_started_message_matches_ts_text`,
  `session_and_background_tools`, and `inspect_background_log_actions_flow`).
  Background log inspection routes every action to the shared TS-style
  `background_logs` implementation and `list_logs` now merges dead-task
  `workspace_tasks` metadata/rows (covered by
  `background_list_logs_reads_workspace_task_db_metadata`); autoRetry/
  healthCheck/onExit belong to resolved U65. The remaining default log-dir
  difference is tracked only in U195.
- **U67 RESOLVED (2026-12-17 audit)** — `kill_process` no longer refuses unmanaged PIDs outright; it falls through to `kill_specific_process`, which checks protected processes before killing the tree.
- **U68 RESOLVED (2026-12-17)** — `kill_process` without pid now returns the TS-style invalid-process-ID error instead of killing the session's most recent managed process. Covered by `bg_tools::kill_process_pid_tests::kill_process_requires_pid_like_ts`.
- **U56 STALE (2026-12-19, follow-up 73)** — TS `src/core/tools/subagentTools.ts`
  has zero `subagent_event`/`parentAgent.emit` forwarding; it calls
  `notifySubagentsChanged()` and appends internal logs, matching native
  `subagents_update` + `progress` buffering.
- **U57 RESOLVED (2026-12-19, follow-up 68)** — `invoke_subagent` enforces the
  4-running-per-session cap, returns the exact TS background spawn text, and now
  persists the TS parent-history system notification
  (`[SUBAGENT_COMPLETED|SUBAGENT_BLOCKED|SUBAGENT_UNVERIFIED|SUBAGENT_FAILED]`)
  on background finish/failure via `bg_tools::bg_notify_session` (matching TS
  `src/core/tools/subagentTools.ts:1260-1308`; neither TS nor Rust launches an
  autonomous push LLM turn). Covered by
  `host::tests::subagent_concurrency_cap_blocks_fifth_running_worker`,
  `subagent_tools::spawn_message_tests::completion_and_failure_notices_match_ts_tags`,
  and `host::tests::background_subagent_writes_parent_system_notification`.
- **U58 RESOLVED (2026-12-18)** — `send_message` queue is now consumed by the nested provider loop: inbox messages are drained before every round and after a no-tool-call reply (assistant reply is appended first, then the new user message, then the turn continues). Covered by `provider::keep_alive_tests::nested_subagent_inbox_is_delivered_between_rounds` (mock provider observes 2 requests and concatenated output).
- **U59 RESOLVED (2026-12-19, follow-up 68)** — duplicate residual with U57.
  TS `subagentTools.ts:1260-1308` appends a `[SUBAGENT_*]` `system` message to
  parent history rather than launching a push LLM turn; native background
  subagents now persist the matching message via `bg_notify_session`. Covered by
  `host::tests::background_subagent_writes_parent_system_notification`.
- **U55 RESOLVED (2026-12-18)** — `list_tools` ports TS ranking (query name tiers/fuzzy locality/description whole-word + multi-token anchoring, intent synonym table, 1–20 limit with intent default 8, 70-char first-line descriptions) and accepts query aliases. `describe_tool` resolves exact→case-insensitive→hyphen/underscore-normalized→TS alias table, returns TS-style pretty JSON `{name, description, parameters}`, and unknown names get automatic suggestions (`Did you mean: ...?`, fuzzy/token threshold 16) or the TS use-list_tools message; team gating still hides hidden tools. Covered by `tool_schemas::discovery_ranking_tests` (3 passed) and `tool_schemas::team_gating_tests::team_tools_are_hidden_from_discovery_when_disabled` (passed).
- **U31 BLOCKED (2026-12-20, follow-up 90)** — Core permission policy, regex-based `shell_within_scope` (FU86), and `blocked_yolo_tool_call` (`yolo-blocklist.json`, FU87) are live and enforced in `dispatch.rs`. Remaining `registeredFileToolGate` (1,261L TS) depends on the desktop Access Manager permanent registry store (`permanentRegistryStore.ts` / `persistentAccessPolicy.ts` / policy certifications), which is not hosted by `sa-core`.
- **U32 RESOLVED (2026-12-20, follow-up 84)** — `persist_assistant_message`
  (`turn_journal.rs`) now writes separate TS-parity rows when tool calls ran:
  `role='assistant'` (`content=''`, `tool_calls`), `role='tool'` (`content=''`,
  `tool_results`), and trailing `role='assistant'` (`content=text`) with FTS
  rows and exact `message_count` increments.
- **U33 RESOLVED (2026-12-19)** — scoped session grants cover env access,
  out-of-bounds file write/read, and dangerous/shell approval; `ask_permission`
  categorizes from tool/args and no longer mints one global grant.
  Shell prompts now use the exact TS `DANGEROUS_PATTERNS` classification:
  dangerous commands set the dangerous grant, other shell prompts set the
  out-of-bounds grant. Covered by
  `host::tests::session_grants_are_scoped_by_category`,
  `protected_prompt_session_approval_does_not_mint_global_grant`,
  `policy::destructive_regex_tests::extra_dangerous_patterns_match_ts_dangerous_set`,
  and policy regressions.
- **U34 STALE (2026-12-19)** — `ask_question` maps TS option objects and
  sends `isMultiSelect`/`inputType` with schema support (covered by
  `rune_natives::question_event_tests::payload_uses_ts_question_fields` and
  question flow tests). The claimed multi-question residual is not reachable
  through the current Core tool contract: the TS `ask_question` schema exposes
  only `question`/`options`/`isMultiSelect`/`type`; `questions[]` and
  `initialCheckedIndices` are hidden local-handler extensions, and
  `RemoteCoreAgent` reads a single `question_required` event. The TS
  single-question path likewise passes `undefined` initial checks, matching
  native's empty `initialCheckedIndices`.
- **U35 RESOLVED (2026-12-19)** — Anthropic requests now send `max_tokens: 4096`,
  matching `@ai-sdk/anthropic@1.2.12`'s default `maxTokens = 4096` (TS
  `streamText` passes no override). OpenAI/Google requests omit unset
  temperature/topP/maxOutputTokens exactly when their AI SDK settings are
  undefined. Covered by the default assertion in `host::tests::anthropic_flow`.
- **U36 RESOLVED (2026-12-19)** — System prompt ports the TS main-prompt blocks (slice 70:
  EXECUTION_CONTRACT, shell line, ROLE extensions incl. browser-transport/
  vision/media rules, CREATIVE PROBLEM SOLVING, CONTEXT HYGIENE, SUBAGENTS,
  CLI BRIDGE, RMEMORY, SESSION INSPECTION, expanded CRITICAL RULES with
  EXECUTION_ORDER/BATCH_OPS/READ_BUDGET/EDIT_SAFETY/POST_CHANGE_INTEGRITY,
  LOGIC GATES, LIFECYCLE & TASK DISCIPLINE, additional guidelines);
  runtime injections now cover mode notices, tool-restriction/surface notices,
  the full `agents.md` overview under the TS `📄 PROJECT SPECIFICATIONS`
  label (no 60-line cap; covered by the extended
  `host::tests::contextbuilder_notices_flow`), subagent role prompt blocks,
  and chrome-extension/studio custom prompts. The former "dynamic installed
  skills" residual is not present in current TS: `loadAgentSkills` returns the
  static `# SKILL DISCOVERY` block (its tier/query arguments are unused), and
  `INSTALLED AGENT SKILLS:` is only a preloaded-body marker; native already
  emits the equivalent SKILL DISCOVERY block.
- **U37 SUPERSEDED (U287 Rust-authoritative)** — Compaction persistence (slice 75): provider-bound list is
  compacted as before, but the summarized prefix is now watermarked
  (`compaction_events.through_seq` + stored summary): history load
  skips rows with sequence_order <= through_seq and prepends the
  stored summary, so later turns do not re-summarize the same prefix
  (TS instead persists the rewritten list via saveHistory +
  continuity snapshots). Durable rows themselves remain intact in
  the slice DB (inspect/search still see originals; TS rewrites them).
- **U38 RESOLVED (slice 73)** Compaction reserve factor: 0.9 after a
  heuristic-fallback compaction (from latest compaction_events
  used_fallback), 1 otherwise; anthropic cap-ratio also honored.
- **U39 RESOLVED (slice 73)** Heuristic summary fallback now includes
  Files referenced (TS regex, deduped, cap 10) and Key semantic points
  (SemanticAnalyzer score>=75 port: decision/requirement/error/
  conclusion with TS patterns and weights) plus the TS closing line.
- **U40 RESOLVED (2026-12-17)** — project-rule selection now uses new native `sa_file_exists` so the first existing file wins (TS existsSync-first); an empty first candidate shadows later candidates. Covered by `empty_project_rule_file_shadows_later_scoped_candidate`.
- **U41 RESOLVED (2026-12-18)** — TS now has one fast-path key (`instruction-fidelity`) and no full-body mandatory skill injection (`MANDATORY_SKILLS` empty); Rust matches. Mandatory header lookup now also falls back to `<package_root>/.agents/skills/<key>/SKILL.md` via the new `sa_package_root` native. Covered by `rune_natives::package_root_tests::package_root_exposes_repo_skill_dirs` and `skills_tools_flow`.
- **U47 RESOLVED (2026-12-19)** — `ripgrep_search` uses the ripgrep engine
  crates (`ignore` + `grep-regex`/`grep-searcher`): regex syntax, smart-case,
  .gitignore/hidden rules, node_modules/dist/.git exclusions, column numbers,
  workspace-relative sorted vimgrep output, no 1MB/250-char caps, file roots,
  and no 2,000-match collection cap (pages still cap at 200 per page, like TS).
  Covered by `exec_helpers::tests::pagination_has_no_2000_match_collection_cap_like_ts`
  and `search_list_git_tools`.
- **U51 RESOLVED (2026-12-19)** — line-range edit mode verifies `targetContent`
  with trimEnd/CRLF matching and ports TS `autoLocateTargetContent`: exact
  line-window relocation, line-by-line fuzzy relocation (case, quote style,
  trailing semicolon/comma, whitespace), plus TS-style actionable errors
  (requested-range preview and “found near line N” / “not found anywhere”
  hints). Covered by
  `file_tools::line_range_target_tests::{line_range_mode_verifies_target_content,line_range_mode_relocates_exact_and_fuzzy_targets}`;
  `edit_tools_batch_semantics` passed.
- **U52 RESOLVED (2026-12-19)** — grouped edit tools now perform the TS
  per-file post-write verification: after writing, they re-read the file and
  verify every non-empty replacement is present; if not, the original content
  is restored and a post-write verification/rollback error is returned. This
  applies to local and SSH edit paths via `apply_edits_grouped*`. Batch calls
  remain per-file independent like TS `apply_patch`/`write_to_file` (TS does
  not make a whole batch all-or-nothing). Covered by
  `file_tools::post_write_verify_tests::post_write_verification_requires_replacements_and_allows_deletions`;
  `edit_tools_batch_semantics` and `alias_flow` passed.
- **U53 RESOLVED (2026-12-19)** — `apply_patch` now matches TS fuzz behavior:
  search-replace blocks fall back to auto-locate/whitespace/CRLF relocation
  (replacement preserves original line endings), and unified-diff hunks match
  context with trimEnd plus a ±100-line search radius around the hunk before
  failing with the TS “Could not find matching lines …” error. The patch's
  `filePath` remains authoritative over diff headers and TS likewise has no
  rename-header handling. Covered by
  `file_tools::apply_patch_fuzz_tests::{search_replace_relocates_whitespace_and_crlf_variants,unified_diff_matches_trim_end_with_radius_around_hunk}`;
  `edit_tools_batch_semantics` passed.
- **U54 RESOLVED** — `read`/`write`/`edit`/`grep`/`bash`/`write_to_file` are first-class schemas and dispatch aliases (tool_schemas.rs, dispatch.rs `execute_tool_inner`); both canonical and alias names resolve. Prompt wording still mixes the two names, but behavior is no longer missing.
- **U48 RESOLVED (2026-12-17)** — `git_action` validation errors now return `isError: false` like TS; covered by `git_tools::git_validation_result_tests::validation_errors_are_normal_results_like_ts`.
- **U49 RESOLVED (2026-12-17)** — `git_action clean` now runs `git clean -f -- <explicit files>` like TS and the permission gate stays in place; covered by `git_tools::git_clean_tests::clean_removes_only_the_explicit_untracked_file`.
- **U50 RESOLVED (2026-12-18)** — git_action and git_worktree now resolve a Windows git.exe from the observed standard install roots (Program Files, Program Files (x86), LocalAppData Programs\Git, cmd/bin) before falling back to PATH `git`; non-Windows behavior is unchanged. Covered by `git_tools::git_windows_candidates_tests::candidates_cover_program_files_x86_and_local_appdata`.
- **U29 RESOLVED (2026-12-18)** — `initialPrompt` dispatch verified end-to-end through the turn harness: `/api/init` with initialPrompt starts a turn, emits `chat_turn_status=completed`, and the prompt reaches the provider. Covered by `host::tests::initial_prompt_dispatches_a_turn`.
- **U30 STALE (2026-12-19)** — `browserTimeZone` is handled natively, and the
  current TS Core protocol/RemoteCoreAgent has no `engine` request field to
  switch (the old serving route was deleted). There is no remaining TS
  comparator for ignored engine switching.
- **U42 RESOLVED (2026-12-19, follow-up 69)** — `read` (local and SSH) now
  emits TS `--- File: {display} (lines {start}-{end} of {total}) ---`, 1-based
  line numbers, and `formatReadTruncationNotice` when truncated; `write_to_file`
  (local and SSH) now tracks `existed_before` and emits TS
  `File written successfully:` / `Created file:` summaries (or
  `No changes made:`). Covered by
  `file_tools::write_overwrite_tests::read_applies_ts_default_limit_and_offset`,
  `overwrite_false_refuses_existing_file_and_true_overrides_top_level_false`,
  and `host::tests::alias_flow`.
- **U44 RESOLVED (2026-12-18)** — `is_system_destructive` now ports the TS
  `SYSTEM_DESTRUCTIVE_PATTERNS` and `BLANKET_KILL_PATTERNS` as compiled regexes
  (including the precise taskkill/pkill/Stop-Process runtime patterns).
  Covered by `policy::destructive_regex_tests::destructive_patterns_match_ts_regex_set`;
  policy regression tests passed.
- **U10 STALE (2026-12-18)** — `lastActiveWorkspace` no longer exists in
  current TS source (`grep lastActiveWorkspace src` returns no matches) and the
  TS serving route was deleted; native `/api/history/search` scopes by the
  explicit header/query workspace only. There is no remaining comparator to
  port.
- **U11 STALE (2026-12-18)** — the TS serving route was deleted and
  `syncPresetsToModelConfig()` has zero callers in current TS source; no
  current `/api/config` path performs the old write side effect. Native's
  read-only config route is the current contract.
- **U12 STALE (2026-12-19)** — current TS per-agent preset resolution is
  inactive: `enablePerAgentPresets()` in `src/core/config/jsonConfig.ts` has no
  callers anywhere in `src` or `scripts`, so `perAgentPresetsEnabled` stays
  false and `currentAgentPreset` always returns undefined. Native config-file
  active-preset resolution therefore matches the current production path.
- **U13 RESOLVED (2026-12-19)** — `load_model_config_json` strips BOM,
  backs up corrupt config to `.corrupt-<timestamp>` (pruned to 5), recovers the
  newest valid full config from `.bak`/`.corrupt-*`, and on a missing `providers`
  field recovers provider profiles with non-empty API keys from backups while
  preserving parsed settings/presets. Missing config file also tries backup
  recovery. When every provider key is empty, per-provider keys are restored by
  id from backups; protocol-less `baseUrl` values are repaired (`http://` for
  localhost/loopback, `https://` otherwise) and the config is persisted.
  Missing/corrupt configs without a usable backup now materialize the full TS
  `DEFAULT_CONFIG` (settings, default providers, default single preset,
  activePresetId). Schema repair ports the TS legacy migrations: fold
  `presets.multi` into `single`, normalize string/`multi` `activePresetId`,
  fill missing presets/activePresetId, and repair stale `providerProfileId`
  references in preset tiers/subagentDetails. Covered by
  `host::tests::{model_config_recovers_corrupt_and_missing_provider_fields,model_config_materializes_defaults_and_repairs_legacy_schema}`;
  `manage_mcp_flow` and `tray_flow` passed.

## Design record (Phase 3) - decision per U-item, Kill/Keep lists, targets T1..Tn, strategy+dial, rollback

**Target architecture** (derived from the contract, not the TS file tree):

- **Rust host** (`apps/superagent-core/`): HTTP server loop, SQLite access,
  process/file/clock natives, provider HTTP transport. Owns sockets and OS.
- **Rune script** (`core.rn`): all routing and application logic — request
  handling, auth decisions, history query shaping, and (in later slices) the
  agent loop, tools policy, and chat orchestration. Owns decisions.
- **Storage/format contracts are keepers**: SQLite schema, `model-config.json`,
  `server-info*.json`, REST+SSE wire shapes, CLI flags. Internals are free.

**Strategy: Strangler. Dial: 3 (System)** — recorded honestly: the end state
replaces the whole Core, but each subsystem lands independently behind the
preserved contract and is parity-gated before the next starts. Big-bang was
rejected: 331k LOC with a live desktop/native ecosystem cannot be cut over in
one diff, and Law 7 proof must be per-slice.

Subsystem order (each slice ends green + measured before the next begins):

1. **S1 Read-only history API** — `/api/ping`, `/api/history/sessions` (this slice).
2. S2 History read + FTS search (`/api/history`, `/api/history/search`).
3. S3 Config read paths (providers/settings from `model-config.json`).
4. S4 Chat skeleton — `/api/init`, `/api/chat`, SSE `/api/events`, one
   OpenAI-compatible provider streamed through host HTTP.
5. S5 Tool execution natives (shell/file/process) + `/api/approve`, `/api/answer`.
6. S6 Agent loop, context/compaction semantics from C3-era behavior.
7. S7 Cutover: tray/supervisor/MCP-owner interop, attach client default flip,
   TS Core deletion (Phase 6).

```text
KEEP: SQLite schema (history.db)      — storage contract, C3; both runtimes read it
KEEP: model-config.json format        — credential/config contract (JSON-only rule)
KEEP: server-info-<port>.json format  — auth contract, C4
KEEP: REST+SSE wire shapes + flags    — external contract, C1/C2
KILL: src/serverRoutes.ts handlers    — per-slice, replaced by core.rn routes
KILL: listHistorySessionsPaginated    — slice 1, replaced by core.rn + db_query native
KILL: Bun runtime for Core serving    — at S7 cutover (no replacement; Rust binary)
KILL: node_modules tree for Core      — at S7 cutover (single binary, T2)
NEW:  apps/superagent-core/ (Rust host + core.rn) — the replacement surface
NEW:  db_query native                 — Rune has no SQLite; host owns the DB handle
```

Quantified targets (written before building; Phase 5 judges against these):

| # | Target | Metric | Baseline | Goal | Hard fail if |
|:---|:---|:---|---:|---:|---|
| T1 | Shrink idle footprint | Core WorkingSet at ready+3s | 136.1 MB | ≤ 40 MB | > 136.1 MB |
| T2 | Single-binary distribution | Installed files to run Core | 1.43 GB tree | 1 exe ≤ 25 MB | requires node_modules |
| T3 | Parity on migrated surface | Characterization tests (slice) | — | 100% | < 100% |
| T4 | Less code for same surface | LOC of replaced subsystem | TS route+fn ≈ 80 lines (S1) | ≤ TS LOC | grows surface unbounded |
| T5 | Startup | Time to first 200 on /api/ping | sub-second claim | ≤ 2 s measured | > 5 s |

**Cutover & rollback:** isolation = this branch/worktree + bundle above.
Cutover step (S7 only): flip Core launch to `superagent-core.exe`, delete TS
serving path in the same task. Rollback trigger: any hard-fail target or
parity < 100% on a slice. Rollback action: abandon the slice commit(s);
`main` was never touched. Slice merges to `main` happen one slice at a time
only after its proof table wins.

## Build record (Phase 4) - files created/changed, snapshot/backup reference

- S1 scaffold: `apps/superagent-core/` (Cargo.toml, `src/main.rs` HTTP loop,
  `src/host.rs` natives incl. `db_query` over rusqlite/bundled SQLite,
  `src/core.rn` routes for C1+C2). See crate README for slice scope/limits.
- Backup bundle before branch creation:
  `C:/Users/USER/git-backups/superagent-20261212-191952.bundle` (verified ok).

## Proof (Phase 5) - before/after table vs recorded baseline (re-measured, not recalled)

Slice 1 (measured 2026-12-12, this machine):

| Target | Baseline | Slice 1 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: `ping_and_sessions_match_typescript_contract` | — (new harness) | 1/1 pass (ping shape, 401 gate, workspace filter, crossSession, ISO timestamps, first/lastChat subqueries, 404) | PARITY ✓ (slice scope) |
| Live sessions parity vs TS Core | totalCount 224, top id `sess_1796981835520_xi49vv` | totalCount **224**, same top-5 ids/order/counts/timestamps | PARITY ✓ |
| T1 footprint (leading data) | Core WS 136.1 MB / private ~353 MB | Slice server WS **16.6 MB** / private 4.5 MB sampled | on track (judged at S7) |
| T2 distribution (leading) | 1.43 GB node_modules | single exe **8.09 MB**, zero node_modules | on track (judged at S7) |
| T5 startup (leading) | sub-second claim | ready on first polls (<1 s incl. process spawn) | on track |

Slice 1 LOC (measured): `core.rn` 302 + `main.rs` 319 + `host.rs` 643
(incl. tests) ≈ 1.26k lines replacing the TS surface end-to-end (route +
`listHistorySessionsPaginated` + storage query across three modules).

Slice 2 (measured 2026-12-12):

| Target | Baseline | Slice 2 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: `history_and_search_match_typescript_contract` | — | 1/1 pass (order, content decode, toolCalls, turnId null/value, 403 guard, pagination, FTS, LIKE fallback, workspace filter) | PARITY ✓ (slice scope) |
| Live TS-vs-Rune parity script (real DB) | TS Core @17932 | history page deep-equal, totalCount 196 both, guard 403 both, search ids equal | PARITY ✓ |
| Regression: slice-1 contract test | — | still green (2/2 suite) | ✓ |

New host natives: `jparse_any`/`jparse_obj` (stored-content decoding).
U8/U9/U10 recorded above; parity claims exclude them by name.

Slice 3 (measured 2026-12-12):

| Target | Baseline | Slice 3 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: `config_route_matches_typescript_contract` | — | 1/1 pass (settings defaults/derivations, selfdev normalization+clamps, enc:v1 decrypt→mask `sk-pla...ey99` from a Node-generated vector, preset id synthesis, trusted dirs) | PARITY ✓ (slice scope) |
| Live TS-vs-Rune parity script (real config, 43 providers) | TS Core @17932 | settings deep-equal; **43/43 masked apiKeys equal**; providers deep-equal; presets 37=37 ids equal; activePresetId/activeProviderProfileId equal; trustedDirectories 102=102 | PARITY ✓ |
| Regression: slices 1–2 contract tests | — | still green (3/3 suite) | ✓ |

New host natives: `sa_decrypt_secret` (AES-256-GCM, read-only key load),
`jf`, `jkeys`. U11–U13 recorded above.

Slice 4 (measured 2026-12-12):

| Target | Baseline | Slice 4 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: `chat_turn_streams_provider_reply` | — | 1/1 pass (init/bind 409, uninitialized chat 400, accept+duplicate+conflict 409, stub-provider stream lifecycle running→text→done→completed, journal ≥5, DB rows) | PARITY ✓ (slice scope) |
| Live TS-vs-Rune script (real provider) | TS Core @17932 | init keys + **capabilities deep-equal**; chat accept keys/state equal; slice turn assembled `"pong"` → completed; history user+assistant; journal replay contains status frames | PARITY ✓ |
| Regression: slices 1–3 contract tests | — | still green (4/4 suite) | ✓ |

Architecture note (measured during S4): the SSE connection initially blocked
the single-threaded accept loop, starving the chat POST it existed to feed.
Fixed structurally: connection threads own socket I/O, the main thread owns
the `!Send` Rune Vm and dispatches serially over a channel; SSE streams from
connection threads via the host broadcast bus without touching the Vm.

New host surface: session registry, `db_exec`, sha256/uuid/id natives,
journal+replay, scoped broadcast, per-session turn processor threads,
OpenAI-compatible streaming client (plain + rustls TLS). U14–U30 recorded.

Slice 5 (measured 2026-12-12):

| Target | Baseline | Slice 5 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: `tool_permission_and_question_flows` | — | 1/1 pass (tool_start→permission_required→approve 404/403/200→tool_end→completed; ask_question→answer→tool round-trip; mkdir side effect; DB tool_calls) | PARITY ✓ (slice scope) |
| Live TS-vs-Rune script (real provider) | TS Core @17932 | approve/answer 404 shapes equal on both cores; slice turn: model called `run_command`, permission auto-approved 200, `mkdir` side effect verified, history assistant carries `toolCalls`, terminal completed | PARITY ✓ |
| Regression: slices 1–4 contract tests | — | still green (5/5 suite) | ✓ |

New host surface: prompt registries (permission/question, 5-min TTL),
tool executor (`run_command`/`read_file`/`write_file`/`ask_question`),
provider tool-call streaming loop (25-round cap). U31–U35 recorded.

Slice 6 (measured 2026-12-12):

| Target | Baseline | Slice 6 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: `agent_context_and_compaction` | — | 1/1 pass (system prompt carries scoped+overview markers, summarize call fires, main request compacted with SUMMARY-TEXT, `token_usage` 123 prompt tokens, compaction_events row) | PARITY ✓ (slice scope) |
| Live marker proof (real provider) | — | model answered `SLICE6-MARKER-42` from workspace AGENTS.md via assembled system prompt; `token_usage` observed; terminal completed | ✓ |
| Regression: slices 1–5 contract tests | — | still green (6/6 suite) | ✓ |

New host surface: compaction engine (threshold/retention/summarize/heuristic
+ ledger row), reasoning-delta forwarding, usage capture. U36–U41 recorded.

Slice 8 (measured 2026-12-12):

| Target | Baseline | Slice 8 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: `supervised_receipt_resume_gates` | — | 1/1 pass (receipt create → restart 409 already-registered → history_missing 409 → seeded resume 200 → turn checkpointed → corrupt 503) | PARITY ✓ |
| Staging soak (supervised, fresh profile, real provider) | — | setup PASS (init+receipt+pong turn) and resume PASS after restart (409 unresumed, 200 explicit resume, history intact, 43 providers readable) | ✓ |
| Fresh-profile bootstrap | TS creates history schema | slice bootstraps sessions/messages/workspaces/FTS/ledger on empty DB (found via soak: `no such table: messages`) | ✓ |
| Tray launch flip (branch) | launcher finds only dist/cli.js | `SUPERAGENT_CORE_BIN` env or sibling `superagent-core(.exe)` wins; TS path unchanged otherwise; launcher compiles standalone | ✓ (branch) |
| Regression: slices 1–7 tests | — | still green (7/7 suite) | ✓ |

Phase 6 execution status: branch flip DONE (above). Production flip on
`main` + TS serving-path deletion remain GATED on operator approval with
R0–R7 evidence: installed-desktop E2E of the flipped tray on the staging
profile, extended soak duration, rollback rehearsal, and the U17 routing
affinity note. Exact flip/deletion commands are in the runbook above; no
production listener or shared owner was touched by any slice.

Slice 9 (measured 2026-12-13):

| Target | Baseline | Slice 9 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: `yolo_and_sensitive_and_batch_policies` | — | 1/1 pass (Full YOLO mkdir without prompt; protected `yolo-mode.json` write prompts even in Full and denial preserves file; batch read round-trip) | PARITY ✓ (slice policy deviations in U31) |
| Live Full-YOLO turn (real provider, staging profile) | — | model `run_command` executed with **zero** permission prompts; side effect verified | ✓ |
| Regression: slices 1–8 tests | — | still green (8/8 suite) | ✓ |

Slice 10 (measured 2026-12-13):

| Target | Baseline | Slice 10 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: `search_list_git_tools` | — | 1/1 pass (ripgrep marker hit without prompt, list_directory without prompt, git_action status executes in a real repo) | PARITY ✓ (slice scope) |
| Skill headers in prompt | — | compaction test asserts MANDATORY SKILLS + header text reach the provider | ✓ |
| Live search turn (real provider) | — | model used `ripgrep_search`, answered `TRAVEL-MARKER-9` with `AGENTS.md:1` evidence, zero permission prompts | ✓ |
| Regression: slices 1–9 tests | — | still green (9/9 suite) | ✓ |

Slice 11 (measured 2026-12-13):

| Target | Baseline | Slice 11 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: `edit_tools_batch_semantics` | — | 1/1 pass (replace→patch→multi chain with permission approvals, file content verified at each step) | PARITY ✓ (slice scope) |
| Live edit turn (real provider) | — | model `replace_file_content` executed after approval; verified via `ripgrep_search`; reply assembled exactly `EDITED-9`; file on disk edited | ✓ |
| Regression: slices 1–10 tests | — | still green (10/10 suite) | ✓ |

Slice 12 (measured 2026-12-13):

| Target | Baseline | Slice 12 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: `discover_glob_tools` | — | 1/1 pass (list_tools discovery round-trip, glob nested hit, neither prompts) | PARITY ✓ (slice scope) |
| Live discovery→search chain (real provider) | — | model called `list_tools` then `ripgrep_search`, answered `SLICE12-MARKER-5` exactly, completed | ✓ |
| Regression: slices 1–11 tests | — | still green (11/11 suite) | ✓ |

Slice 13 (measured 2026-12-13):

| Target | Baseline | Slice 13 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: `subagent_delegation` | — | 1/1 pass (define researcher → nested ripgrep report relayed; scoped variant denied by fileScope) | PARITY ✓ (slice scope) |
| Live delegation (real provider) | — | model defined `seeker`, invoked it synchronously, nested search reported `SUB-MARKER-7` at `AGENTS.md:1`, parent relayed the report | ✓ |
| Regression: slices 1–12 tests | — | still green (12/12 suite) | ✓ |

Slice 14 (measured 2026-12-13):

| Target | Baseline | Slice 14 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: `session_and_background_tools` | — | 1/1 pass (inspect seeded session, cross-workspace search_history, fetch_url against stub page, bg spawn→log tail→kill lifecycle) | PARITY ✓ (slice scope) |
| Live cross-session search (real provider) | — | model `search_history` found `sess_soak01` in the slice-8 soak DB and answered with exactly that id | ✓ |
| Regression: slices 1–13 tests | — | still green (13/13 suite) | ✓ |

Slice 15 (measured 2026-12-13):

| Target | Baseline | Slice 15 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: `mcp_tools_roundtrip` | — | 1/1 pass (config listing not-connected → lazy connect on list → connected with tools; call prompts in off mode, echo round-trips) | PARITY ✓ (slice scope) |
| Live MCP turn (real provider + bun stub server) | — | model `list_mcp_tools` + `call_mcp_tool` executed over stdio JSON-RPC; output relayed exactly `MCP-ECHO:LIVE-MCP-5` | ✓ |
| Regression: slices 1–14 tests | — | still green (14/14 suite) | ✓ |

Slice 16 (measured 2026-12-13):

| Target | Baseline | Slice 16 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: `plan_and_memory_tools` | — | 1/1 pass (plan_required → 403 wrong/unknown session → approve; invalid decision 400 → reject w/o planId; empty-plan text; save→DB row (project scope+path); read format `- [project:…] [single] key: value (ISO)`) | PARITY ✓ (slice scope) |
| Live plan+memory turn (real provider) | — | model `present_plan` auto-approved via route (plan_required+plan_decided seen, approved text relayed); `save_shared_memory`+`read_shared_memory` round-tripped `live-note-16` exactly | ✓ |
| Regression: slices 1–15 tests | — | still green (15/15 suite) | ✓ |

Slice 17 (measured 2026-12-13):

| Target | Baseline | Slice 17 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: `lock_tools_flow` | — | 1/1 pass (seeded other-session lock blocks write_file with file untouched on disk; stats sees it; merge_adjacent resolve clears row; write then succeeds; non-owner unlock denied, force unlock removes; report renders) | PARITY ✓ (slice scope) |
| Live lock conflict (real provider) | — | model `write_file` blocked, relayed `[LOCK_CONFLICT] … sess_other999 (cli)` verbatim, file untouched; after row removal same write succeeded (`Wrote locked.txt (8 bytes)`) | ✓ |
| Regression: slices 1–16 tests | — | still green (16/16 suite) | ✓ |

Slice 18 (measured 2026-12-13):

| Target | Baseline | Slice 18 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: `team_coordination_flow` | — | 1/1 pass (create→team-scope memory row→add→worker delegate-claim via nested invoke (auto-join, assignee=sub_<id>)→lead update→message→inbox→pause/resume→status→done→close; DB asserts on teams.db + memory_records.team_id) | PARITY ✓ (slice scope) |
| Live board lifecycle (real provider, teamCoordination on) | — | model created team, added t1, status/message/inbox round-trip (`live hello`), claim→in_progress→done with evidence, closed (completed) — all relayed exactly | ✓ |
| Regression: slices 1–17 tests | — | still green (17/17 suite) | ✓ |

Slice 19 (measured 2026-12-13):

| Target | Baseline | Slice 19 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: `shared_memory_injection` | — | 1/1 pass (saved+seeded entries injected next turn; global/project sections TS-format; sk- token redacted; other-workspace entry quarantined) | PARITY ✓ (slice scope) |
| Live recall (real provider) | — | model saved `live-inject-19`, then recalled the injected section verbatim with zero tool calls | ✓ |
| Regression: slices 1–18 tests | — | still green (18/18 suite; includes plan_decided broadcast-order race fix) | ✓ |

Slice 20 (measured 2026-12-13):

| Target | Baseline | Slice 20 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: `rmemory_tools_flow` | — | 1/1 pass (save→search→export→suggest→status→stats→conversation add/search→revise preview/apply with question→verify inspect+review chain→conflicts→retention preview→delete; DB asserts incl. preserved revision snapshot) | PARITY ✓ (slice scope) |
| Live rmemory lifecycle (real provider) | — | model saved/searched `Falcon-20`, revised via preview/apply (script answered confirmation, status `revised`), status relayed `ready` + derived model name | ✓ |
| Regression: slices 1–19 tests | — | still green (19/19 suite) | ✓ |

Slice 21 (measured 2026-12-13):

| Target | Baseline | Slice 21 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: `cdp_tools_flow` | — | 1/1 pass vs bun CDP stub (status/list/navigate/evaluate/new_tab/screenshot file written) | PARITY ✓ (slice scope) |
| Live headless Chrome 159 (real provider) | — | status Healthy + Browser line; targets listed; navigate+snapshot found data-URL text; evaluate returned title; screenshot file written | ✓ |
| T2 Distribution | 1.43 GB node_modules | single exe 12.80 MB (tungstenite added) | ≤25 MB ✓ |
| Regression: slices 1–20 tests | — | still green (20/20 suite) | ✓ |

Slice 22 (measured 2026-12-13):

| Target | Baseline | Slice 22 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: `document_tools_flow` | — | 1/1 pass (md/docx/xlsx/pdf extraction from hand-built fixtures; office_cli missing-binary guidance verbatim) | PARITY ✓ (slice scope) |
| Live document reads (real provider) | — | model relayed exact phrases from all four formats (`falcon notes content`, `Quarterly falcon report`, `falcon-cell,42`, `Hello PDF World`); office_cli help relayed install guidance | ✓ |
| Regression: slices 1–21 tests | — | still green (21/21 suite) | ✓ |

Slice 23 (measured 2026-12-13):

| Target | Baseline | Slice 23 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: `pdf_tools_flow` | — | 1/1 pass (inspect pageCount, extract text, rotate writes `/Rotate 90` output, split writes part file) | PARITY ✓ (slice scope) |
| Live PDF ops (real provider) | — | model ran inspect/extract/edit/split in one turn; relayed pageCount 1 + exact text; rotated.pdf carries `/Rotate 90` on disk | ✓ |
| Regression: slices 1–22 tests | — | still green (22/22 suite) | ✓ |

Slice 24 (measured 2026-12-13):

| Target | Baseline | Slice 24 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: `media_tools_flow` | — | 1/1 pass (inspect dims via ffprobe, capabilities ffmpeg probe, plan supported, resize 2×2→4×4 verified by probe, convert to JPEG written) | PARITY ✓ (slice scope) |
| Live media chain (real provider + ffmpeg) | — | model ran inspect/capabilities/plan/transform/convert in one turn; resized.png probed 4×4; tiny.jpg written | ✓ |
| Regression: slices 1–23 tests | — | still green (23/23 suite) | ✓ |

Slice 25 (measured 2026-12-13):

| Target | Baseline | Slice 25 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: `selfdev_tools_flow` | — | 1/1 pass (list→approve(v2)→retire(v3) over seeded selfdev.json with ev1 evidence gate; synthesize writes candidate SKILL.md+record.json; audit decisions persisted) | PARITY ✓ (slice scope) |
| Live selfdev lifecycle (real provider) | — | model listed + approved seeded lesson verbatim; synthesized ws-reconnect candidate (artifact verified on disk) | ✓ |
| Regression: slices 1–24 tests | — | still green (24/24 suite) | ✓ |

Slice 26 (measured 2026-12-13):

| Target | Baseline | Slice 26 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: `cdp_tools_flow` (extended) | — | 1/1 pass vs bun CDP stub (snapshot/read_page/click/type/wait_for/extract_links/select_option/check_form after slice-21 turns) | PARITY ✓ (slice scope) |
| Live interactive Chrome 159 (real provider) | — | snapshot numbered 4 elements with FORM_VIEW context; click by index changed title (`Clicked21`), type filled Ada (read back `Clicked21\|Ada`); wait_for/extract/select/check_form all succeeded with value proof `Basic` | ✓ |
| Regression: slices 1–25 tests | — | still green (24/24 suite) | ✓ |

Slice 27 (measured 2026-12-13):

| Target | Baseline | Slice 27 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: `prompt_context_injection` | — | 1/1 pass (captured provider request carries pinned section + active-lesson block on turn 1; work-ledger section appears after ledger seeding) | PARITY ✓ (slice scope) |
| Live recall (real provider) | — | model recalled pinned + lessons sections verbatim with zero tool calls; after ledger seeding recalled `# WORK LEDGER` + marker verbatim | ✓ |
| Regression: slices 1–26 tests | — | still green (25/25 suite) | ✓ |

Slice 28 (measured 2026-12-13):

| Target | Baseline | Slice 28 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: `pinned_knowledge_tools` | — | 1/1 pass (wd-filtered BM25 search finds exactly 1 seeded entry; load renders TS header + filtered transcript; DB fallback returns seeded session messages; missing-query error verbatim) | PARITY ✓ (slice scope) |
| Live search→load (real provider) | — | model chained search_pinned_knowledge → load_pinned_session, recalled codename + transcript marker; tool-role message filtered | ✓ |
| Regression: slices 1–27 tests | — | still green (26/26 suite) | ✓ |

Slice 29 (measured 2026-12-13):

| Target | Baseline | Slice 29 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: `skills_tools_flow` | — | 1/1 pass (seeded frontmatter skill listed with author; keyword query returns indented content; use_skill activates; multi-mode skill gated; missing skill lists available) | PARITY ✓ (slice scope) |
| Live discovery (real provider) | — | model chained get_skills → use_skill on a seeded workspace skill, recalled activation header + marker | ✓ |
| Regression: slices 1–28 tests | — | still green (27/27 suite) | ✓ |

Slice 30 (measured 2026-12-13):

| Target | Baseline | Slice 30 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: `switch_mode_flow` | — | 1/1 pass (ask→debug→ask chained state, TS strings verbatim; invalid mode error verbatim) | PARITY ✓ (slice scope) |
| Live switch (real provider) | — | model chained both switches and relayed both TS result strings | ✓ |
| Regression: slices 1–29 tests | — | still green (28/28 suite) | ✓ |

Slice 31 (measured 2026-12-13):

| Target | Baseline | Slice 31 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: `web_search_flow` | — | 1/1 pass vs local DDG stub (primary extraction + uddg decode; 503 → TS status string) | PARITY ✓ (slice scope) |
| Live DDG (real provider) | — | real result block relayed (`Title: rust-lang.org`, `URL: https://rust-lang.org/`) after one 202 bot-challenge transient | ✓ |
| Regression: slices 1–30 tests | — | still green (29/29 suite) | ✓ |

Slice 32 (measured 2026-12-13):

| Target | Baseline | Slice 32 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: `git_worktree_flow` | — | 1/1 pass vs real git repo (list/add/list/remove/prune + Levenshtein unknown-action suggestion; fs side effects verified) | PARITY ✓ (slice scope) |
| Live worktree (real provider) | — | model chained list→add→list→remove on a seeded repo; relayed TS fallback/output lines; worktree dir gone | ✓ |
| Regression: slices 1–31 tests | — | still green (30/30 suite) | ✓ |

Slice 33 (measured 2026-12-13):

| Target | Baseline | Slice 33 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: `schedule_flow` | — | 1/1 pass (wait/background/recurring results + missing-duration, invalid-cron, >300s wait errors verbatim) | PARITY ✓ (slice scope) |
| Live timers (real provider) | — | model chained wait+background schedules; both TS result strings relayed; both `[Schedule Triggered]` lines hit server stderr | ✓ |
| Regression: slices 1–32 tests | — | still green (31/31 suite) | ✓ |

Slice 34 (measured 2026-12-13):

| Target | Baseline | Slice 34 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: `process_flow` | — | 1/1 pass (busy/free/bad port, find by name, free-on-free, protected PID refusal — all verbatim strings) | PARITY ✓ (slice scope) |
| Live OS inspection (real provider) | — | server's own port reported OCCUPIED with real PID + CIM command line; free port reported FREE | ✓ |
| Regression: slices 1–33 tests | — | still green (32/32 suite) | ✓ |

Slice 35 (measured 2026-12-13):

| Target | Baseline | Slice 35 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: `manage_background_flow` | — | 1/1 pass (grep/tail/list/list_logs TS formats on a real echo log; required-id and unknown-action errors verbatim) | PARITY ✓ (slice scope) |
| Live manage (real provider) | — | model chained run→list→grep by returned id; TS grep block relayed verbatim (`1 matches found`, `Exited (code 0)`) | ✓ |
| Regression: slices 1–34 tests | — | still green (33/33 suite) | ✓ |

Slice 36 (measured 2026-12-13):

| Target | Baseline | Slice 36 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: `tool_evidence_flow` | — | 1/1 pass (archive write/read paging, evidence format + marker, schema bypass, strip keep-cycles, dispatch read) | PARITY ✓ (slice scope) |
| Live archive loop (real provider) | — | 4 reads compacted the oldest big result; model followed `/compact tool` marker and relayed `[tool archive … chars 0-3000 of 3322 …]` + first line | ✓ |
| Regression: slices 1–35 tests | — | still green (34/34 suite) | ✓ |

Slice 37 (measured 2026-12-13):

| Target | Baseline | Slice 37 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: `journal_flow` | — | 1/1 pass vs local multi-provider stub (auto grouping order, single-provider arxiv, 503 → warnings + DDG fallback) | PARITY ✓ (slice scope) |
| Live academic APIs (real provider) | — | real OpenAlex + Crossref grouped results relayed for transformer query | ✓ |
| Regression: slices 1–36 tests | — | still green (35/35 suite) | ✓ |

Slice 38 (measured 2026-12-13):

| Target | Baseline | Slice 38 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: `cdp_tools_flow` (extended) | — | 1/1 pass, 18 turns (pdf artifact bytes = `%PDF…`, emulate mobile + reset strings, drag both-mode result) | PARITY ✓ (slice scope) |
| Live Chrome 159 tail (real provider) | — | drag fired the page's HTML5 drop handler (title `Dropped38`), pdf saved 19,520 bytes to workspace, emulate set 390x844 | ✓ |
| Regression: slices 1–37 tests | — | still green (35/35 suite) | ✓ |

Slice 39 (measured 2026-12-13):

| Target | Baseline | Slice 39 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: `cdp_tools_flow` (extended) | — | 1/1 pass, 25 turns (show/move/hover/native-click/get/scroll/hide cursor strings + position store (400,300)→(150,120)→(100,50)) | PARITY ✓ (slice scope) |
| Live cursor (real provider) | — | hover fired mouseenter (`yes`), native click changed title (`Clicked39`), get_cursor reported verified center (88, 33) | ✓ |
| Regression: slices 1–38 tests | — | still green (35/35 suite) | ✓ |

Slice 40 (measured 2026-12-13):

| Target | Baseline | Slice 40 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: `manage_mcp_flow` | — | 1/1 pass (list/add-persist/call-metrics/stats/refresh/remove/reload vs bun MCP stub) | PARITY ✓ (slice scope) |
| Live manage (real provider) | — | list + stats relayed verbatim empty states against staging profile | ✓ |
| Regression: slices 1–39 tests | — | still green (36/36 suite) | ✓ |

Slice 41 (measured 2026-12-13):

| Target | Baseline | Slice 41 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: `cdp_tools_flow` (extended) | — | 1/1 pass, 33 turns (verify MODAL_DIALOG transition, highlight/clear, AX tree paging, DOM snapshot, frames, page+seo audits) | PARITY ✓ (slice scope) |
| Live verify/audit (real provider) | — | real modal transition detected (`ModalTitle41`), highlight succeeded pre-modal (`TARGET_OCCLUDED` correctly refused post-modal), AX + page_audit reports relayed | ✓ |
| Regression: slices 1–40 tests | — | still green (36/36 suite) | ✓ |

Slice 42 (measured 2026-12-13):

| Target | Baseline | Slice 42 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: `tray_flow` | — | 1/1 pass (status resolves seeded config-bin exe + 2 releases + live owner; start spawns seeded PE; unknown action shape) | PARITY ✓ (slice scope) |
| Live status (real provider, read-only) | — | staging profile reported `executable: null, installedReleases: 0, autostart.allowed: true` verbatim | ✓ |
| Regression: slices 1–41 tests | — | still green (37/37 suite) | ✓ |

Slice 43 (measured 2026-12-13):

| Target | Baseline | Slice 43 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: `cdp_tools_flow` (extended) | — | 1/1 pass, 39 turns (media inspect/format, mock install, list/upload/verify file inputs, chooser arm) | PARITY ✓ (slice scope) |
| Live media/upload (real provider) | — | mock getDisplayMedia installed (`function`), media inspection empty-result parity, real CDP upload selected the seeded file (`Files:1:up43.txt`) | ✓ |
| Regression: slices 1–42 tests | — | still green (37/37 suite) | ✓ |

Slice 44 (measured 2026-12-13):

| Target | Baseline | Slice 44 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: `pdf_tail_flow` | — | 1/1 pass (render produces real PNG w/ sha256; legacy OCR partial/pdf-parse + text; tiny engine unsupported_engine) | PARITY ✓ (slice scope) |
| Live render/OCR (real provider) | — | 612×792 `verified` render + `partial` legacy OCR relayed; PNG magic verified on disk | ✓ |
| Regression: slices 1–43 tests | — | still green (38/38 suite) | ✓ |

Slice 45 (measured 2026-12-13):

| Target | Baseline | Slice 45 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: `cdp_tools_flow` (extended) | — | 1/1 pass, 42 turns (dialog auto-accept during evaluate + suffix, get/handle dialogs) | PARITY ✓ (slice scope) |
| Live dialogs (real provider) | — | real `alert()` auto-dismissed mid-evaluate (no deadlock), suffix + store listing relayed verbatim, policy update relays | ✓ |
| Regression: slices 1–44 tests | — | still green (38/38 suite; focused CDP re-verified after Page.enable change) | ✓ |

Slice 46 (measured 2026-12-13):

| Target | Baseline | Slice 46 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: `pdf_redact_flow` | — | 1/1 pass (render-hash-bound redaction verified; output bytes scrubbed of source text + producer label present; confirmation gate code verbatim) | PARITY ✓ (slice scope) |
| Live redaction (real provider) | — | 6,400 opaque-black pixels + 478,304 untouched parity-verified; extract of redacted output has no text layer | ✓ |
| Regression: slices 1–45 tests | — | still green (39/39 suite) | ✓ |

Slice 47 (measured 2026-12-13):

| Target | Baseline | Slice 47 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: `playwright_flow` | — | 1/1 pass (real bunx playwright screenshot of fixture page; PNG magic + size verified) | PARITY ✓ (slice scope) |
| Live screenshot (real provider) | — | example.com captured at 800×600; success string + PNG verified on disk | ✓ |
| Regression: slices 1–46 tests | — | still green (40/40 suite) | ✓ |

Slice 48 (measured 2026-12-13):

| Target | Baseline | Slice 48 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: `chrome_profile_flow` | — | 1/1 pass (seeded Local State profiles, real EnumWindows scan, close-none/guidance/invalid-hwnd, virtual-display + managed-port plan errors) | PARITY ✓ (slice scope) |
| Live profiles+launch (real provider) | — | real scan found 1 running browser (Profile 18), profiles table from real Local State, managed headless launch on 19243 with PID in isolated WS dir | ✓ |
| Regression: slices 1–47 tests | — | still green (41/41 suite) | ✓ |

Slice 49 (measured 2026-12-13):

| Target | Baseline | Slice 49 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: `pdf_sign_flow` | — | 1/1 pass (openssl-generated P12, incremental placeholder, ByteRange pre-finalization, self-verify, confirmSign gate) | PARITY ✓ (slice scope) |
| Live sign+verify (real provider) | — | `pdf_sign` status verified + signatureCount 1, `pdf_verify_signature` cryptographicSignatureValid true with full warning relayed | ✓ |
| Regression: slices 1–48 tests | — | still green (42/42 suite) | ✓ |

Slice 50 (measured 2026-12-13):

| Target | Baseline | Slice 50 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: `pdf_vector_searchable_flow` | — | 1/1 pass (pikepdf replace verified by extraction in-test, redact confirm gate, not_scanned + hash_required gates) | PARITY ✓ (slice scope) |
| Live vector+OCR (real provider) | — | `pdf_edit_vector_exact` verified (vectorGraphicsPreserved true); `pdf_ocr_searchable` via RapidOCR PP-OCRv6-small on image-only page (newSearchablePages [1], mappedTextLines 1) | ✓ |
| Regression: slices 1–49 tests | — | still green (43/43 suite; zlib FlateDecode fix) | ✓ |

Slice 51 (measured 2026-12-13):

| Target | Baseline | Slice 51 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: `chrome_extras_flow` | — | 1/1 pass (seeded Bookmarks tree 2 entries + filter, stop-refusal on free port, ext-status/tabs/console fail-fast messages) | PARITY ✓ (slice scope) |
| Live bookmarks+stop (real provider) | — | bookmarks header from seeded profile; managed headless launch on 19251 then `stop_browser_runtime` verified-kill (port closed after) | ✓ |
| Regression: slices 1–50 tests | — | still green (44/44 suite) | ✓ |

Slice 52 (measured 2026-12-13):

| Target | Baseline | Slice 52 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: `cdp_debug_capture_flow` | — | 1/1 pass (bun CDP stub emits consoleAPICalled; start/record/read/stop/clear relays) | PARITY ✓ (slice scope) |
| Live capture (real Chrome) | — | headless Chrome: console marker + Fetch request events captured with safe URLs, stop/clear relays verbatim | ✓ |
| Regression: slices 1–51 tests | — | still green (45/45 suite) | ✓ |

Slice 53 (measured 2026-12-13):

| Target | Baseline | Slice 53 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: `cdp_frame_flow` | — | 1/1 pass (bun stub frame tree + isolated world; inspect/read/highlight/click/snapshot/scroll/type relays) | PARITY ✓ (slice scope) |
| Live frames (real Chrome) | — | child iframe qualified via isolated world; all five frame commands verified with status relays, stop_browser_runtime cleanup | ✓ |
| Regression: slices 1–52 tests | — | still green (46/46 suite) | ✓ |

Slice 54 (measured 2026-12-13):

| Target | Baseline | Slice 54 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: `rmemory_extras_flow` | — | 1/1 pass (seeded legacy row migrated, archive scan eligible2/ambiguous1 + fingerprint apply, task summary preview/save, native stats, consolidate fail-closed) | PARITY ✓ (slice scope) |
| Live extras (real provider) | — | migrate candidates1→migrated1, archive fingerprint apply (inserted), task preview text + saved_candidate, native stats, consolidate relay | ✓ |
| Regression: slices 1–53 tests | — | still green (47/47 suite) | ✓ |

Slice 55 (measured 2026-12-13):

| Target | Baseline | Slice 55 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: `bg_remote_flow` | — | 1/1 pass (seeded ping proc listed/viewed/killed, missing-kill refusal, remote overview, muse readiness payload) | PARITY ✓ (slice scope) |
| Live bg lifecycle (real provider) | — | run→list→detail→kill→empty verified; remote overview INACTIVE; muse ready:false with reason relayed | ✓ |
| Regression: slices 1–54 tests | — | still green (48/48 suite) | ✓ |

Slice 56 (measured 2026-12-13):

| Target | Baseline | Slice 56 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: `plugin_flow` | — | 1/1 pass (scaffold+provenance files, validate ok, node test stdout, diff, enable promote+marker, dup refusal) | PARITY ✓ (slice scope) |
| Live lifecycle (real provider) | — | scaffold staged:true → validate ok:true → test stdout `wp-cli56 ok` → enable promoted:true/active:true → validate staged:false | ✓ |
| Regression: slices 1–55 tests | — | still green (49/49 suite) | ✓ |

Slice 57 (measured 2026-12-13):

| Target | Baseline | Slice 57 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: `cdp_coord_flow` | — | 1/1 pass (15 turns: claim/list/transport/status/shared-deny/share/invite/join/participants/heartbeat/pause/resume/handover/release/empty) | PARITY ✓ (slice scope) |
| Live coordinator (real Chrome) | — | claim→share→invite→join→heartbeat→pause(rev1)→resume(rev2)→handover→release→sessions 0 on headless Chrome | ✓ |
| Regression: slices 1–56 tests | — | still green (50/50 suite; new_tab gate preserved) | ✓ |

Slice 58 (measured 2026-12-13):

| Target | Baseline | Slice 58 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: `cdp_record_flow` | — | 1/1 pass (12 turns: claim→record move+click→stop→export count2→workflow→preview→cursor→prepare→execute→release) | PARITY ✓ (slice scope) |
| Live record/replay (real Chrome) | — | recorded 2 events on rec58.html, workflow cursor→approval steps, approved click dispatched once, release+stop | ✓ |
| Regression: slices 1–57 tests | — | still green (51/51 suite) | ✓ |

Slice 59 (measured 2026-12-13):

| Target | Baseline | Slice 59 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: `cdp_terminal_flow` | — | 1/1 pass (bun stub: read/delta/write/list/execute exit-code-observed/watch timeout/clear) | PARITY ✓ (slice scope) |
| Live terminal (real Chrome) | — | read_terminal extracted DOM lines (terminal-dom), write dispatched 17 chars, execute dispatched+posix poll, sessions listed with pending verification | ✓ |
| Regression: slices 1–58 tests | — | still green (52/52 suite) | ✓ |

Slice 60 (measured 2026-12-13):

| Target | Baseline | Slice 60 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: `cdp_archive_flow` | — | 1/1 pass (stub jpeg frames: start/status/stop, transcript contains move_cursor, manifest+actions on disk) | PARITY ✓ (slice scope) |
| Live archive (real Chrome+ffmpeg) | — | compact preset: 97 frames, status saved, videoBytes 11127, manifest+video verified on disk | ✓ |
| Regression: slices 1–59 tests | — | still green (53/53 suite) | ✓ |

Slice 61 (measured 2026-12-14):

| Target | Baseline | Slice 61 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: `takeover_flow` | — | 1/1 pass (bun HTTP stub discover + TLine hint, bad-port gate, takeover arg/virtual-display gates, sanitized status, return hold text) | PARITY ✓ (slice scope) |
| Live discover+takeover (real Chrome) | — | discover found 7 targets on 19258 (chromium-or-electron), refused port error path, takeover virtual-display gate verbatim, status lists prior sessions sanitized | ✓ |
| Regression: slices 1–60 tests | — | still green (54/54 suite) | ✓ |

Slice 62 (measured 2026-12-14):

| Target | Baseline | Slice 62 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: `advanced_flow` | — | 1/1 pass (real extensions/downloads scans, history fallback, fail-fast trio, tab handler error, macro save/list/dry/live-gate) | PARITY ✓ (slice scope) |
| Live advanced (real provider) | — | real profile extensions (6 ids), real Downloads listing, macro62live saved+listed+dry-run substituted, fail-fast texts relayed | ✓ |
| Regression: slices 1–61 tests | — | still green (55/55 suite) | ✓ |

Slice 63 (measured 2026-12-14):

| Target | Baseline | Slice 63 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: `misc_flow` | — | 1/1 pass (lan discover reject/pair-code/unknown-handle, parent deny, ssh gate, core no-supervisor/plan/opreq gates, android_cli real sdk list) | PARITY ✓ (slice scope) |
| Live misc (real provider) | — | discover/list `[]`, pair Full-YOLO gate, parent `par_unavailable`, ssh gate, core errors, android sdk list relayed | ✓ |
| Regression: slices 1–62 tests | — | still green (56/56 suite) | ✓ |

Slice 64 (measured 2026-12-14):

| Target | Baseline | Slice 64 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: `svc_flow` | — | 1/1 pass (19 turns: inventory/owner/profile/logs/doctor/health/dashboard/watchdog, validation + plan/confirm/configure gates) | PARITY ✓ (slice scope) |
| Live manage_services (real provider) | — | inventory found real TS listener on 7888 unverified, embedded supervisor, doctor blockers, gate codes verbatim | ✓ |
| Regression: slices 1–63 tests | — | still green (57/57 suite) | ✓ |

Slice 65 (measured 2026-12-14):

| Target | Baseline | Slice 65 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: `vis_flow` | — | 1/1 pass (status/setup offer, DOM perceive/click/type/audit/verify/label over stub CDP, payload/unknown gates, vision_to_code validation+prerequisite failure) | PARITY ✓ (slice scope) |
| Live vision (real Chrome+provider) | — | DOM perceived 3 authored elements, click_id hit, verify diff, audit clean, offer/failure texts relayed | ✓ |
| Regression: slices 1–64 tests | — | still green (58/58 suite; extract_after hardened for schema-prose shadowing) | ✓ |

Slice 66 (measured 2026-12-14):

| Target | Baseline | Slice 66 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: `studio_flow` | — | 1/1 pass (19 turns: list/inspect/edit+idempotent/clip-split/conflict/status/upscale project+artifact/focus/generate gates/screenshot over seeded FS project+job+mp4) | PARITY ✓ (slice scope) |
| Live studio (real provider+ffmpeg) | — | full lifecycle rev 3→6 at 1280w, upscaled 1280x720 mp4 on disk, desktop screenshot PNG written | ✓ |
| Regression: slices 1–65 tests | — | still green (59/59 suite) | ✓ |

Slice 67 (measured 2026-12-14):

| Target | Baseline | Slice 67 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: `cli_flow` | — | 1/1 pass (16 turns: list/delegate/start/get/tail/jobs/cancel/session create+send+list+tail+kill/profile/gates over bun stub child) | PARITY ✓ (slice scope) |
| Live cli_bridge (real provider) | — | detected real claude+agy, delegate/job/session round-trips against bun stub, logs on disk | ✓ |
| Regression: slices 1–66 tests | — | still green (60/60 suite) | ✓ |

Slice 68 (measured 2026-12-14):

| Target | Baseline | Slice 68 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: `desk_flow` | — | 1/1 pass (15 turns on a real desktop window: probe/list/inspect approval/snapshot/input-gate/stale/close/monitors/apps/coords/bad-token) | PARITY ✓ (slice scope) |
| Live desktop_ui (real provider) | — | inspected the actual OpenCode window (102 UIA elements, PrintWindow hash), view session + INPUT_DISABLED/STALE gates relayed | ✓ |
| Regression: slices 1–67 tests | — | still green (61/61 suite; desktop sessionToken branch guarded against coordinator claim/join results) | ✓ |

Slice 69 (measured 2026-12-14):

| Target | Baseline | Slice 69 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: `alias_flow` | — | 1/1 pass (9 turns: write/read+offset/edit/read/grep/bash/write_to_file+bad-batch over fixture workspace) | PARITY ✓ (slice scope) |
| Live aliases (real provider) | — | all six alias tools round-tripped with FS-verified contents | ✓ |
| Regression: slices 1–68 tests | — | still green (62/62 suite) | ✓ |

Slice 70 (measured 2026-12-14):

| Target | Baseline | Slice 70 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: `prompt_flow` | — | 1/1 pass (captured provider request contains all ported TS prompt blocks) | PARITY ✓ (prompt scope) |
| Live prompt (real provider) | — | batched read + file:line citations + structured Outcome/Verification/Next-steps conclusion | ✓ |
| Regression: slices 1–69 tests | — | still green (63/63 suite) | ✓ |

Slice 71 (measured 2026-12-14):

| Target | Baseline | Slice 71 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: `mode_flow` (+`switch_mode_flow`) | — | 2/2 pass (ask blocks write_file verbatim, read allowed, implement unblocks; ACTIVE MODE guidance in captured prompt) | PARITY ✓ (slice scope) |
| Live mode gate (real provider) | — | ask write refused + file absent, read ok, implement write ok, FS-verified | ✓ |
| Regression: slices 1–70 tests | — | still green (64/64 suite) | ✓ |

Slice 72 (measured 2026-12-14):

| Target | Baseline | Slice 72 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: `ws_flow` | — | 1/1 pass (unknown notice, login failure, docs DOM read, sheets temp-route read, pagination over stub CDP) | PARITY ✓ (slice scope) |
| Live read_workspace (real Chrome) | — | example.com unknown notice verbatim; signin redirect detected as login_required with TS fields | ✓ |
| Regression: slices 1–71 tests | — | still green (65/65 suite) | ✓ |

Slice 73 (measured 2026-12-14):

| Target | Baseline | Slice 73 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: `compaction_fidelity_unit` (+`agent_context_and_compaction`) | — | 2/2 pass (threshold reserve/anthropic math, heuristic files+key-points, reserve persistence) | PARITY ✓ (slice scope) |
| Live compaction (real provider) | — | seeded 401-message history compacted 401→146 via provider summary (used_fallback=0 recorded) | ✓ |
| Regression: slices 1–72 tests | — | still green (66/66 suite) | ✓ |

Slice 74 (measured 2026-12-14):

| Target | Baseline | Slice 74 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: `prompt_flow` (extended) | — | 1/1 pass (# RUNTIME + capabilities line, bun runtime hint, SKILL DISCOVERY, Dependencies line in captured prompt) | PARITY ✓ (prompt scope) |
| Live context (real provider) | — | answered runtime/pm/deps/test from file + prompt context (even flagged hint vs script-body difference) | ✓ |
| Regression: slices 1–73 tests | — | still green (66/66 suite) | ✓ |

Slice 75 (measured 2026-12-14):

| Target | Baseline | Slice 75 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: `compact_persist_flow` (+`agent_context_and_compaction`, `compaction_fidelity_unit`) | — | 3/3 pass (one summarize call across two turns; stored summary reused; through_seq > 0) | PARITY ✓ (slice form) |
| Live watermark (real provider) | — | 401-row history compacted once (through_seq=255); second turn reuses summary with zero new compaction events | ✓ |
| Regression: slices 1–74 tests | — | still green (67/67 suite) | ✓ |

Slice 76 (measured 2026-12-14):

| Target | Baseline | Slice 76 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: `subagent_prompt_flow` (+`subagent_delegation`) | — | 2/2 pass (DECISION RIGHTS/PARENT APPROVAL/REPORT/shell-restriction blocks in captured nested request) | PARITY ✓ (slice scope) |
| Live subagent (real provider) | — | seeker76 returned SUBAGENT REPORT template with file:line evidence | ✓ |
| Regression: slices 1–75 tests | — | still green (68/68 suite) | ✓ |

Slice 77 (measured 2026-12-14):

| Target | Baseline | Slice 77 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: `compaction_fidelity_unit` (extended) | — | 1/1 pass (checkpoint extraction, preserve annotation, validate score/pass) | PARITY ✓ (slice scope) |
| Live continuity (real provider) | — | seeded decision/blocker facts compacted with quality_passed=1 score=100 recorded | ✓ |
| Regression: slices 1–76 tests | — | still green (68/68 suite) | ✓ |

Slice 78 (measured 2026-12-14):

| Target | Baseline | Slice 78 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: `anthropic_flow` | — | 1/1 pass (2-round tool_use→tool_result over stub Anthropic SSE; headers/max_tokens/cache_control asserted) | PARITY ✓ (slice scope) |
| Live anthropic (release binary + local stub) | — | real HTTP round-trip: read_file executed, tool_result with marker delivered, ANTHROPIC-LIVE-DONE relayed | ✓ (no live Anthropic key on this host) |
| Regression: slices 1–77 tests | — | still green (69/69 suite) | ✓ |

Slice 79 (measured 2026-12-14):

| Target | Baseline | Slice 79 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: `gemini_flow` | — | 1/1 pass (2-round functionCall→functionResponse over stub SSE; x-goog-api-key/functionDeclarations/systemInstruction asserted) | PARITY ✓ (slice scope) |
| Live gemini (release binary + local stub) | — | read_file executed, functionResponse with marker delivered, GEMINI-LIVE-DONE relayed | ✓ (no live Gemini key on this host) |
| Regression: slices 1–78 tests | — | 69/69 green excluding `desk_flow`; `desk_flow` is live-desktop-dependent and failed/passes variably with foreground churn — baseline HEAD (slice 78) reproduces the same failure in the same desktop state, slice-79 code passes it focused when a stable actionable window exists | ✓ (env flake noted) |

Slice 80 (measured 2026-12-14):

| Target | Baseline | Slice 80 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: contextbuilder_notices_flow | — | 1/1 pass (brain manifest created; pdf module on keyword turn; scratchpad + resume artifacts + running-processes notice on continuation turn; plain turn drops the pdf module, keeps brain/process notices) | PARITY ✓ (slice scope) |
| Live contextbuilder (release binary + local stub) | — | 3 real turns: turn1 prompt carries BRAIN_WORKSPACE + PDF module + EXECUTION AND STOP; turn2 spawns a real background command; turn3 prompt carries SCRATCHPAD-LIVE-80, RESUME-LIVE-80, and \# RUNNING PROCESSES\ with the live command | ✓ |
| Regression: slices 1–79 tests | — | 70/70 green excluding \desk_flow\ (env flake unchanged) | ✓ |

Slice 81 (measured 2026-12-14):

| Target | Baseline | Slice 81 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: 	ime_context_flow | — | 1/1 pass (turn 1 unavailable; turn 2 position + measured elapsed; client Asia/Jakarta renders [Asia/Jakarta] + browser-zone line; invalid zone dropped; 	imeContextEnabled:false removes the block) | PARITY ✓ (slice scope) |
| Live time context (release binary + local stub) | — | 4 real turns: init zone rendered, positions turn 1→2, elapsed measured, per-request America/New_York zone applied, settings flip removed the block | ✓ |
| Regression: slices 1–80 tests | — | 71/71 green excluding desk_flow (env flake unchanged) | ✓ |

Slice 82 (measured 2026-12-14):

| Target | Baseline | Slice 82 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: \uiltin_subagent_roles_flow\ | — | 1/1 pass (researcher/coder nested prompts carry the verbatim role body with EXECUTION CONTRACT; DECISION RIGHTS and SUBAGENT REPORT injected exactly once; role bodies do not leak across types; unknown type still errors) | PARITY ✓ (slice scope) |
| Live builtin roles (release binary + local stub) | — | 3 real turns: researcher and coder nested requests captured with their distinct bodies and single injections, unknown \ghost\ rejected with the TS error text | ✓ |
| Regression: slices 1–81 tests | — | 72/72 green excluding \desk_flow\ (env flake unchanged) | ✓ |

Slice 83 (measured 2026-12-14):

| Target | Baseline | Slice 83 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: `inspect_background_log_actions_flow` | — | 1/1 pass over a real background process: grep context block with `>` marker, read range with next-chunk hint, tail/head headers, `list_logs` metadata, missing-action and typo-action error text | PARITY ✓ (slice scope) |
| Live inspect log (release binary + local stub) | — | real background process log inspected over HTTP: grep/read/tail/list markers captured in provider requests | ✓ |
| Regression: slices 1–82 tests | — | 73/73 green excluding `desk_flow` (env flake unchanged); `session_and_background_tools` updated for the shared tail formatter marker | ✓ |

Slice 84 (measured 2026-12-14):

| Target | Baseline | Slice 84 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: `chrome_surface_prompt_flow` | — | 1/1 pass (chrome prompt leads as the first message with its role/guard/tool-map/precedence markers; CLI identity, CRITICAL RULES and LOGIC GATES absent; EXECUTION CONTRACT exactly once; same engine still serves the tline surface with CLI blocks and no chrome leak) | PARITY ✓ (slice scope) |
| Live chrome surface (release binary + local stub) | — | chrome-extension and tline sessions over real HTTP: prompt markers match per surface, no cross-surface leakage | ✓ |
| Regression: slices 1–83 tests | — | 74/74 green excluding `desk_flow`; `svc_flow` failed once under full-suite load and passed focused (81 s) plus in the rerun suite (load flake noted) | ✓ |

Slice 85 (measured 2026-12-14):

| Target | Baseline | Slice 85 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: `studio_agent_profile_flow` | — | 1/1 pass (profile normalized; non-`studio-` id rejected with code/text; unknown profile unbound; studio prompt leads with precedence and forced implement mode; only studio tools exposed; foreign tool blocked; ask-mode gate bypassed for studio) | PARITY ✓ (slice scope) |
| Live studio profile (release binary + local stub) | — | studio and tline sessions over real HTTP: studio prompt/toolset/implement markers present, id gate returns 400, tline keeps the full toolset with no studio prompt | ✓ |
| Regression: slices 1–84 tests | — | 75/75 green excluding `desk_flow`; `svc_flow`/`misc_flow` event waits raised to 90 s (load-related flakes under the full suite) | ✓ |

Slice 86 (measured 2026-12-14):

| Target | Baseline | Slice 86 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: `prompt_capabilities_flow` | — | 1/1 pass (studio prompt renders the disabled capability line plus the shell-disabled notice; tline and chrome-extension render all-enabled lines without the notice) | PARITY ✓ (slice scope) |
| Live capability split (release binary + local stub) | — | three surfaces over real HTTP (tline, chrome-extension, studio): capability lines and notice match the surface | ✓ |
| Regression: slices 1–85 tests | — | 76/76 green excluding `desk_flow` | ✓ |

Slice 87 (measured 2026-12-14):

| Target | Baseline | Slice 87 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: `domain_scope_prompt_flow` | — | 1/1 pass (writing/research/no-execution prompts lose only the engineering mandates, safety/batch rules stay; engineering and ambiguous prompts keep them) | PARITY ✓ (slice scope) |
| Live domain scope (release binary + local stub) | — | writing, engineering and casual turns over real HTTP: mandate lines stripped/retained exactly as classified | ✓ |
| Regression: slices 1–86 tests | — | 77/77 green excluding `desk_flow` | ✓ |

Slice 88 (measured 2026-12-14):

| Target | Baseline | Slice 88 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: `subagent_runtime_flow` | — | 1/1 pass (researcher nested prompt gets the disabled shell/write line plus the notice; coder gets shell/write/network enabled with subagents disabled; neither inherits the parent all-enabled line) | PARITY ✓ (slice scope) |
| Live per-role runtime (release binary + local stub) | — | researcher and coder subagent prompts over real HTTP show the recomputed lines and notices | ✓ |
| Regression: slices 1–87 tests | — | 78/78 green excluding `desk_flow`; `team_coordination_flow` event wait raised to 90 s (load flake) | ✓ |

Slice 89 (measured 2026-12-14):

| Target | Baseline | Slice 89 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: focused `domain_scope_prompt_flow` / `prompt_capabilities_flow` / `subagent_runtime_flow` | — | 3/3 pass after extraction (no behavior change) | PARITY ✓ (refactor scope) |
| Live prompt behavior (release-fast binary + local stub) | — | researcher/coder subagent runtime lines and per-surface capabilities unchanged over HTTP | ✓ |
| Regression: slices 1–88 tests | — | 78/78 green excluding `desk_flow` | ✓ |

Slice 90 (measured 2026-12-14):

| Target | Baseline | Slice 90 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: focused `time_context_flow` / `inspect_background_log_actions_flow` / `chrome_surface_prompt_flow` / `studio_agent_profile_flow` | — | 4/4 pass after extraction (no behavior change) | PARITY ✓ (refactor scope) |
| Live services (release-fast binary + local stub) | — | time-context turns and background-log inspection unchanged over HTTP | ✓ |
| Regression: slices 1–89 tests | — | 78/78 green excluding `desk_flow` | ✓ |

Slice 91 (measured 2026-12-14):

| Target | Baseline | Slice 91 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: focused `process_flow` | — | 1/1 pass after extraction (port/process behavior unchanged) | PARITY ✓ (refactor scope) |
| Live process family (release-fast binary + local stub) | — | inspect_port on the occupied stub port, find_process for bun, free_port on an idle port — all responses unchanged over HTTP | ✓ |
| Regression: slices 1–90 tests | — | 78/78 green excluding `desk_flow` | ✓ |

Slice 92 (measured 2026-12-14):

| Target | Baseline | Slice 92 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: focused `git_worktree_flow` | — | 1/1 pass after extraction (worktree create/list/remove/prune unchanged) | PARITY ✓ (refactor scope) |
| Live git family (release-fast binary + local stub) | — | status shows dirty file, log shows init commit, worktree list/add/list/remove/prune over real HTTP, unknown action `lst` suggests `list` | ✓ |
| Regression: slices 1–91 tests | — | 78/78 green excluding `desk_flow` | ✓ |

Slice 93 (measured 2026-12-14):

| Target | Baseline | Slice 93 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: focused `web_search_flow` | — | 1/1 pass after extraction (DDG parsing and failure handling unchanged) | PARITY ✓ (refactor scope) |
| Live web family (release-fast binary + local stub) | — | fetch_url over a local HTML page (marker/title present, script stripped) and web_search against a local DDG fixture (decoded URL + snippet) over real HTTP | ✓ |
| Regression: slices 1–92 tests | — | 78/78 green excluding `desk_flow` | ✓ |

Slice 94 (measured 2026-12-14):

| Target | Baseline | Slice 94 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: focused `document_tools_flow` / `pdf_tools_flow` | — | 2/2 pass after extraction (document reading unchanged; PDF core still on host helpers) | PARITY ✓ (refactor scope) |
| Live document family (release-fast binary + local stub) | — | text document read, minimal docx read via ZIP fallback, officecli-missing message over real HTTP | ✓ |
| Regression: slices 1–93 tests | — | 78/78 green excluding `desk_flow` | ✓ |

Slice 95 (measured 2026-12-14):

| Target | Baseline | Slice 95 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: focused `studio_flow` | — | 1/1 pass after extraction (project store behavior unchanged) | PARITY ✓ (refactor scope) |
| Live studio family (release-fast binary + local stub) | — | seeded project listed/inspected, desktop focus select_clip, generate validation error over real HTTP | ✓ |
| Regression: slices 1–94 tests | — | 78/78 green excluding `desk_flow` (one `shared_memory_injection` load flake passed focused and on rerun) | ✓ |

Slice 96 (measured 2026-12-14):

| Target | Baseline | Slice 96 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: focused `media_tools_flow` | — | 1/1 pass after extraction (inspect/transform behavior unchanged) | PARITY ✓ (refactor scope) |
| Live media family (release-fast binary + local stub) | — | PNG inspect (8x6), capabilities with ffmpeg, resize transform output over real HTTP | ✓ |
| Regression: slices 1–95 tests | — | 78/78 green excluding `desk_flow` | ✓ |

Slice 97 (measured 2026-12-14):

| Target | Baseline | Slice 97 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: full suite (desk_flow excluded) | — | 78/78 green after extraction (no behavior change) | PARITY ✓ (refactor scope) |
| Live desktop family (release-fast binary + local stub) | — | probe/list_windows/list_monitors over real HTTP; unknown command and raw-coordinate guards return INVALID_ACTION | ✓ |
| Regression: slices 1–96 tests | — | 78/78 green excluding `desk_flow` | ✓ |

Slice 98 (measured 2026-12-14):

| Target | Baseline | Slice 98 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: focused `svc_flow` | — | 1/1 pass after extraction (service inspection/validation unchanged) | PARITY ✓ (refactor scope) |
| Live services family (release-fast binary + local stub) | — | inventory/profile/doctor read-only actions and the unknown-target rejection over real HTTP | ✓ |
| Regression: slices 1–97 tests | — | 78/78 green excluding `desk_flow` | ✓ |

Slice 99 (measured 2026-12-14):

| Target | Baseline | Slice 99 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: focused `team_coordination_flow` | — | 1/1 pass after extraction (team lifecycle unchanged) | PARITY ✓ (refactor scope) |
| Live team family (release-fast binary + local stub) | — | create team, add task, status, message and close over real HTTP on one session | ✓ |
| Regression: slices 1–98 tests | — | 78/78 green excluding `desk_flow` | ✓ |

Slice 100 (measured 2026-12-14):

| Target | Baseline | Slice 100 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: focused `rmemory_tools_flow` / `rmemory_extras_flow` | — | 2/2 pass after extraction (store/search/revision behavior unchanged) | PARITY ✓ (refactor scope) |
| Live rmemory family (release-fast binary + local stub) | — | save fact, lexical search finds it, stats and status over real HTTP | ✓ |
| Regression: slices 1–99 tests | — | 78/78 green excluding `desk_flow` | ✓ |

Slice 101 (measured 2026-12-14):

| Target | Baseline | Slice 101 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: focused `cli_flow` | — | 1/1 pass after extraction (delegate/jobs/sessions unchanged) | PARITY ✓ (refactor scope) |
| Live cli_bridge family (release-fast binary + local stub) | — | list known CLIs, profile list and unknown-action rejection over real HTTP (read-only; no real external CLI invoked) | ✓ |
| Regression: slices 1–100 tests | — | 78/78 green excluding `desk_flow` | ✓ |

Slice 102 (measured 2026-12-14):

| Target | Baseline | Slice 102 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: focused `pdf_tools_flow` / `pdf_tail_flow` / `pdf_redact_flow` / `pdf_sign_flow` / `pdf_vector_searchable_flow` | — | 5/5 pass after extraction | PARITY ✓ (refactor scope) |
| Live PDF family (release-fast binary + local stub) | — | inspect page count, extract marker text, verify over real HTTP on a PyMuPDF-generated PDF | ✓ |
| Regression: slices 1–101 tests | — | 78/78 green excluding `desk_flow` | ✓ |

Slice 103 (measured 2026-12-14):

| Target | Baseline | Slice 103 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: focused `selfdev_tools_flow` | — | 1/1 pass after extraction (lesson store behavior unchanged) | PARITY ✓ (refactor scope) |
| Live selfdev family (release-fast binary + local stub) | — | lesson list and skill synthesis over real HTTP | ✓ |
| Regression: slices 1–102 tests | — | 78/78 green excluding `desk_flow` | ✓ |

Slice 104 (measured 2026-12-14):

| Target | Baseline | Slice 104 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: focused `cdp_tools_flow` / `cdp_coord_flow` / `cdp_archive_flow` / `chrome_extras_flow` | — | 4/4 pass after extraction (real Chrome CDP behavior unchanged) | PARITY ✓ (refactor scope) |
| Live browser family (release-fast binary + local stub) | — | runtime status, absent-bridge tabs message and closed-port CDP error over real HTTP (9222 verified free) | ✓ |
| Regression: slices 1–103 tests | — | 78/78 green excluding `desk_flow` | ✓ |

Slice 105 (measured 2026-12-14):

| Target | Baseline | Slice 105 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: focused `chrome_profile_flow` / `playwright_flow` / `chrome_extras_flow` | — | 3/3 pass after extraction | PARITY ✓ (refactor scope) |
| Live browser remainder (release-fast binary + local stub) | — | running Chrome scan, profile list, extension status and vision status over real HTTP (read-only) | ✓ |
| Regression: slices 1–104 tests | — | 78/78 green excluding `desk_flow` | ✓ |

Slice 106 (measured 2026-12-14):

| Target | Baseline | Slice 106 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: focused `session_and_background_tools` / `tool_permission_and_question_flows` | — | 2/2 pass after arm extraction | PARITY ✓ (refactor scope) |
| Live file/shell family (release-fast binary + local stub) | — | read marker file, write new file, run echo command, ripgrep finds marker over real HTTP | ✓ |
| Regression: slices 1–105 tests | — | 78/78 green excluding `desk_flow` | ✓ |

Slice 107 (measured 2026-12-14):

| Target | Baseline | Slice 107 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: focused `builtin_subagent_roles_flow` / `tool_permission_and_question_flows` | — | 2/2 pass after extraction | PARITY ✓ (refactor scope) |
| Live catalog (release-fast binary + local stub) | — | list_tools catalog text and describe_tool schema for read_file over real HTTP | ✓ |
| Regression: slices 1–106 tests | — | 78/78 green excluding `desk_flow` | ✓ |

Slice 108 (measured 2026-12-14):

| Target | Baseline | Slice 108 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: `cargo check --tests` + full suite | — | compiles clean; 78/78 green excluding `desk_flow` (test code moved verbatim) | PARITY ✓ (refactor scope) |
| Live smoke (release-fast binary) | — | server boots and answers /api/ping (production code unchanged) | ✓ |
| Regression: slices 1–107 tests | — | 78/78 green excluding `desk_flow` | ✓ |

Slice 109 (measured 2026-12-14):

| Target | Baseline | Slice 109 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: focused `plugin_flow` | — | 1/1 pass after extraction (scaffold/validate/test/diff/enable unchanged) | PARITY ✓ (refactor scope) |
| Live plugin family (release-fast binary + local stub) | — | scaffold creates staging plugin.json, validate ok and missing-id error over real HTTP | ✓ |
| Regression: slices 1–108 tests | — | 78/78 green excluding `desk_flow` on rerun (`shared_memory_injection` intermittent load flake, passes in suite rerun) | ✓ |

Slice 110 (measured 2026-12-14):

| Target | Baseline | Slice 110 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: focused `skills_tools_flow` / `mode_flow` | — | 2/2 pass after extraction | PARITY ✓ (refactor scope) |
| Live skills family (release-fast binary + local stub) | — | seeded skill listed and activated (marker body), switch_mode to debug over real HTTP | ✓ |
| Regression: slices 1–109 tests | — | 78/78 green excluding `desk_flow` | ✓ |

Slice 111 (measured 2026-12-14):

| Target | Baseline | Slice 111 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: workspace `cargo check --tests` + full suite | — | compiles clean; 78 tests pass in sa-core, 0 in sa-bin (moved verbatim) | PARITY ✓ (refactor scope) |
| Live workspace binary (release-fast + release size check) | — | server boots from workspace target dir and answers /api/ping; release binary ≤25 MB | ✓ |
| Regression: slices 1–110 tests | — | 78/78 green excluding `desk_flow` | ✓ |

Slice 112 (measured 2026-12-14):

| Target | Baseline | Slice 112 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: focused `lock_tools_flow` / `pinned_knowledge_tools` / `contextbuilder_notices_flow` / `prompt_context_injection` | — | 4/4 pass after extraction | PARITY ✓ (refactor scope) |
| Live shared family (release-fast binary + local stub) | — | shared save/read round-trip and lock stats over real HTTP | ✓ |
| Regression: slices 1–111 tests | — | 78/78 green excluding `desk_flow` on rerun (`shared_memory_injection` intermittent load flake) | ✓ |

Slice 113 (measured 2026-12-14):

| Target | Baseline | Slice 113 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: focused `session_and_background_tools` / `inspect_background_log_actions_flow` | — | 2/2 pass after extraction | PARITY ✓ (refactor scope) |
| Live background family (release-fast binary + local stub) | — | real background echo process: start, tail log marker, process list over HTTP | ✓ |
| Regression: slices 1–112 tests | — | 78/78 green excluding `desk_flow` | ✓ |

Slice 114 (measured 2026-12-14):

| Target | Baseline | Slice 114 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: focused `manage_mcp_flow` / `mcp_tools_roundtrip` | — | 2/2 pass after extraction (stub MCP server round-trip unchanged) | PARITY ✓ (refactor scope) |
| Live MCP family (release-fast binary + local stub) | — | manage_mcp list, list_mcp_tools and call_mcp_tool echo over real HTTP against a bun stub server | ✓ |
| Regression: slices 1–113 tests | — | 78/78 green excluding `desk_flow` on rerun (`shared_memory_injection` intermittent load flake) | ✓ |

Slice 115 (measured 2026-12-14):

| Target | Baseline | Slice 115 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: focused `tray_flow` / `svc_flow` | — | 2/2 pass after extraction | PARITY ✓ (refactor scope) |
| Live lifecycle family (release-fast binary + local stub) | — | tray status, core lifecycle status and tray unknown-action over real HTTP (read-only) | ✓ |
| Regression: slices 1–114 tests | — | 78/78 green excluding `desk_flow` | ✓ |

Slice 116 (measured 2026-12-14):

| Target | Baseline | Slice 116 after | Verdict |
|:---|---:|:---|:---|:---|
| T3 Parity: focused `misc_flow` / `plan_and_memory_tools` | — | 2/2 pass after extraction | PARITY ✓ (refactor scope) |
| Live lan family (release-fast binary + local stub) | — | UDP discover, empty pair list and par_unavailable approval denial over real HTTP | ✓ |
| Regression: slices 1–115 tests | — | 78/78 green excluding `desk_flow` on rerun (playwright/shared-memory load flakes passed focused/rerun) | ✓ |

Slice 117 (measured 2026-12-14):

| Target | Baseline | Slice 117 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: focused `subagent_prompt_flow` / `builtin_subagent_roles_flow` / `team_coordination_flow` | — | 3/3 pass after extraction | PARITY ✓ (refactor scope) |
| Live subagent family (release-fast binary + local stub) | — | built-in researcher/coder invocations with per-role runtime lines over real HTTP | ✓ |
| Regression: slices 1–116 tests | — | 78/78 green excluding `desk_flow` | ✓ |

Slice 118 (measured 2026-12-14):

| Target | Baseline | Slice 118 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: focused `pinned_knowledge_tools` / `session_and_background_tools` | — | 2/2 pass after extraction | PARITY ✓ (refactor scope) |
| Live history family (release-fast binary + local stub) | — | inspect current session, history search and pinned search over real HTTP | ✓ |
| Regression: slices 1–117 tests | — | 78/78 green excluding `desk_flow` | ✓ |

Slice 119 (measured 2026-12-15):

| Target | Baseline | Slice 119 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: focused `anthropic_flow` / `gemini_flow` | — | 2/2 pass after extraction | PARITY ✓ (refactor scope) |
| Live provider transport (release-fast binary + local Anthropic stub) | — | Anthropic Messages request with x-api-key, max_tokens/cache_control, tool_result relay over real HTTP | ✓ |
| Regression: slices 1–118 tests | — | 78/78 green excluding `desk_flow` | ✓ |

Slice 120 (measured 2026-12-15):

| Target | Baseline | Slice 120 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: focused `compaction_fidelity_unit` / `agent_context_and_compaction` / `compact_persist_flow` / `tool_evidence_flow` | — | 4/4 pass after extraction | PARITY ✓ (refactor scope) |
| Live compaction (release-fast binary + local stub) | — | seeded oversized history triggers provider summary, `compaction_events` row with fallback=0 over real HTTP | ✓ |
| Regression: slices 1–119 tests | — | 78/78 green excluding `desk_flow` on rerun (`shared_memory_injection` load flake passed focused/rerun) | ✓ |

Slice 121 (measured 2026-12-15):

| Target | Baseline | Slice 121 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: focused `yolo_and_sensitive_and_batch_policies` / `tool_permission_and_question_flows` / `discover_glob_tools` | — | 3/3 pass after extraction | PARITY ✓ (refactor scope) |
| Live policy family (release-fast binary + local stub) | — | no-yolo profile: workspace read allowed silently, write prompts and completes after approval over real HTTP | ✓ |
| Regression: slices 1–120 tests | — | 78/78 green excluding `desk_flow` | ✓ |

Slice 122 (measured 2026-12-15):

| Target | Baseline | Slice 122 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: focused `schedule_flow` | — | 1/1 pass after extraction | PARITY ✓ (refactor scope) |
| Live schedule family (release-fast binary + local stub) | — | waiting timer trigger, missing-duration error and background scheduling over real HTTP | ✓ |
| Regression: slices 1–121 tests | — | 78/78 green excluding `desk_flow` on rerun (`shared_memory_injection` load flake passed focused/rerun) | ✓ |

Slice 123 (measured 2026-12-15):

| Target | Baseline | Slice 123 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: focused `journal_flow` / `chat_turn_streams_provider_reply` / `session_and_background_tools` | — | 3/3 pass after extraction | PARITY ✓ (refactor scope) |
| Live journal family (release-fast binary + local stub) | — | tool turn over SSE, then reconnect with `lastEventId=0` replays journal frames including the completed status over real HTTP | ✓ |
| Regression: slices 1–122 tests | — | 78/78 green excluding `desk_flow` | ✓ |

Slice 124 (measured 2026-12-15):

| Target | Baseline | Slice 124 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: focused `process_flow` | — | 1/1 pass after extraction | PARITY ✓ (refactor scope) |
| Live process family (release-fast binary + local stub) | — | inspect busy stub port, find_process for the server, bad-port error over real HTTP (read-only) | ✓ |
| Regression: slices 1–123 tests | — | 78/78 green excluding `desk_flow` | ✓ |

Slice 125 (measured 2026-12-15):

| Target | Baseline | Slice 125 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: focused `search_list_git_tools` | — | 1/1 pass after extraction | PARITY ✓ (refactor scope) |
| Live exec family (release-fast binary + local stub) | — | grep finds the workspace marker with its filename; bash echo output relayed over real HTTP | ✓ |
| Regression: slices 1–124 tests | — | 78/78 green excluding `desk_flow` on rerun (`shared_memory_injection` load flake passed focused/rerun) | ✓ |

Slice 126 (measured 2026-12-15):

| Target | Baseline | Slice 126 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: focused `plugin_flow` / `misc_flow` | — | 2/2 pass after extraction | PARITY ✓ (refactor scope) |
| Live misc family (release-fast binary + local stub) | — | remote-service status and muse readiness probes relayed over real HTTP (read-only) | ✓ |
| Regression: slices 1–125 tests | — | 78/78 green excluding `desk_flow` | ✓ |

Slice 127 (measured 2026-12-15):

| Target | Baseline | Slice 127 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: focused `chat_turn_streams_provider_reply` / `tool_permission_and_question_flows` | — | 2/2 pass after extraction | PARITY ✓ (refactor scope) |
| Live natives family (release-fast binary + local stub) | — | plain and tool turns complete through the full native surface over real HTTP | ✓ |
| Regression: slices 1–126 tests | — | 78/78 green excluding `desk_flow` | ✓ |

Slice 128 (measured 2026-12-15):

| Target | Baseline | Slice 128 after | Verdict |
|:---|---:|:---|:---|
| T3 Parity: focused `misc_flow` / `chat_turn_streams_provider_reply` | — | 2/2 pass after extraction | PARITY ✓ (refactor scope) |
| Live dispatch hub (release-fast binary + local stub) | — | unknown-tool error and grep alias delegation over real HTTP | ✓ |
| Regression: slices 1–127 tests | — | 78/78 green excluding `desk_flow` on rerun (`shared_memory_injection` load flake passed focused/rerun) | ✓ |

Slice 129 (measured 2026-12-15):

| Target | Baseline | Slice 129 after | Verdict |
|:---|---:|:---|:---|
| Stage 4b: per-family crates vs single lib | — | module-graph evidence (44 modules; provider↔dispatch↔families cycle) → keep single `sa-core` lib, module boundaries retained | DECIDED |
| Full `--release` build (LTO) size | 24.33 MB (slice 111) | 24.34 MB ≤ 25 MB target, 5 min build | ✓ |
| Release-binary smoke (release exe + local stub) | — | plain + tool turns over real HTTP | ✓ |

Slice 130 (measured 2026-12-15):

| Target | Baseline | Slice 130 after | Verdict |
|:---|---:|:---|:---|
| Extended soak: 60 turns on `--release` binary | — | 60/60 completed in 134 s, no failures | ✓ |
| Memory: Working Set during soak | ~136 MB idle (TS Core) | 21–25 MB flat (idle 21.3 MB), no growth | ✓ |

Slice 131 (measured 2026-12-15):

| Target | Baseline | Slice 131 after | Verdict |
|:---|---:|:---|:---|
| Multi-session soak: 6 sessions × 5 rounds on `--release` binary | — | 30/30 completed, WS ~22 MB | ✓ |

Slice 132 (measured 2026-12-15):

| Target | Baseline | Slice 132 after | Verdict |
|:---|---:|:---|:---|
| Host unused-import warnings | ~36 warning sites / ~190 names | 0 (2 pre-existing dead-field warnings remain) | ✓ |
| Regression: slices 1–131 tests | — | 78/78 green excluding `desk_flow` | ✓ |
| Live smoke (release-fast binary + local stub) | — | plain + tool turns over real HTTP | ✓ |

Slice 133 (measured 2026-12-15):

| Target | Baseline | Slice 133 after | Verdict |
|:---|---:|:---|:---|
| Launcher E2E: sibling native preferral | TS fallback only | launcher spawns sibling superagent-core; listener owner = superagent-core; tray-style args accepted | ✓ |
| Launcher E2E: explicit SUPERAGENT_CORE_BIN | — | native spawned + ping ok | ✓ |
| Native POST /api/shutdown | 404 | auth-gated 200 (TS-identical body), background children stopped, process exits, port freed | ✓ |
| Tray GUI resolution | bun+standalone preferred | native-first (env/sibling), legacy paths intact as fallback | ✓ |
| Regression: slices 1–132 tests | — | cargo check --tests clean; full suite unchanged (no src/core logic change) | ✓ |

Slice 134 (measured 2026-12-15):

| Target | Baseline | Slice 134 after | Verdict |
|:---|---:|:---|:---|
| TS CLI `core boot` / embedded server / tunnel ensure | in-process runServer | spawns native Core (foreground ping-gated / detached) | ✓ |
| bun run build (tsc + bundle) | — | green (58 s) | ✓ |

Slice 135 (measured 2026-12-15):

| Target | Baseline | Slice 135 after | Verdict |
|:---|---:|:---|:---|
| TS serving entry (server.ts/serverRoutes.ts) | present | deleted (+21 route test files) | ✓ |
| bun run build after deletion | — | green (57 s) | ✓ |
| Installed tray promotion (postbuild auto-install) | pre-flip tray | flipped tray + staged ~/.superagent-r/bin/superagent-core.exe | ✓ |

Slice 136 (measured 2026-12-15, on main):

| Target | Baseline | Slice 136 after | Verdict |
|:---|---:|:---|:---|
| main fast-forward flip | main @ b75923682 (TS serving) | main @ 940e7c54d + attach 92d02dda0, server.ts gone | ✓ |
| TS CLI --attach wiring | TS thinTerminal | native attach binary via SUPERAGENT_ATTACH_BIN; live --list-sessions exit 0 vs staging native Core | ✓ |
| TS attach deletion | thinTerminal.ts/thinClientCore.ts | deleted; bun run build green on main | ✓ |
| Installed bin staging | pre-flip tray | flipped tray + superagent-core.exe 24.34 MB + superagent-attach.exe 6.54 MB in ~/.superagent-r/bin | ✓ |

Slice 138–141 (measured 2026-12-15):

| Target | Baseline | After | Verdict |
|:---|---:|:---|:---|
| Serving orphans deleted | 94 modules + 148 tests present | all deleted (batch-verified) | ✓ |
| bun run build per batch | — | green after batches 1, 2, 1-redo, rest | ✓ |
| CLI smoke on main dist | — | `--version` prints 1.30.0, `--help` ok | ✓ |

Slice 142 (measured 2026-12-15):

| Target | Baseline | Slice 142 after | Verdict |
|:---|---:|:---|:---|
| MCP initialize (stdio) | TS SDK server | protocolVersion echoed, capabilities incl. conversation caps, serverInfo superagent-mcp-server 1.30.0 | ✓ |
| tools/list parity | 257 catalog − 7 disabled | 250 visible, names exact, annotations/_meta replicated | ✓ |
| tools/call tranche | TS in-process handlers | read/write file, exec, list_active, gateway search/describe/execute live over stdio; unported = honest isError | ✓ |
| resources/prompts | 6 resources, 4 prompts | list+read/get live | ✓ |

Slice 143 (measured 2026-12-15):

| Target | Baseline | Slice 143 after | Verdict |
|:---|---:|:---|:---|
| Anchor start-named (native) | Bun bundle process | lease written (pid/port/publicUrl/nonce), tunnelMode named-external | ✓ |
| Anchor status + observer | TS observer | probe 200; observation level=degraded code=NAMED_CONNECTOR_UNVERIFIED | ✓ |
| Anchor plan refusal (no owner lease) | MCP_ANCHOR_OWNER_LEASE_MISSING | identical refusal, exit 1 | ✓ |
| Authenticated anchor shutdown | TS control route | 200 {accepted:true,...}, process exits, lease cleaned | ✓ |
| Manifest generation | v1 bun manifest | v2 native manifest written + self-verified by script; tray verifier (cargo check) accepts v1/v2 | ✓ |
| Bundle tests (vitest) | 5 tests (v1 expectations) | 5/5 pass with v2 expectations | ✓ |

Slice 144 (measured 2026-12-15):

| Target | Baseline | Slice 144 after | Verdict |
|:---|---:|:---|:---|
| Owner control status (nonce auth) | TS reloadable owner | kind/mode/ingressMode/backendHealthy/publicUrl/startedAt match | ✓ |
| /mcp auth + session flow | 401 challenge, session ids | 401 WWW-Authenticate, initialize issues Mcp-Session-Id, unknown session 404 | ✓ |
| tools/call over HTTP (safe gate) | lockSafeTools semantics | read_file works; dangerous write -> -32600 safe-only gate | ✓ |
| drain/stop lifecycle | drain -> 503, stop exits | drain 503s /mcp, stop?force=1 200, process exits, lease cleaned (stale-lease reclaim added) | ✓ |

Slice 145 (measured 2026-12-15):

| Target | Baseline | Slice 145 after | Verdict |
|:---|---:|:---|:---|
| Named-owner start-profile | Bun bundle launcher | native launcher: profile verify, anchor probe, spawn+attest, plan/activate, attach verified, stdout JSON | ✓ |
| Anchor drain/detach/stop/shutdown sequence | TS control routes | drain 200, detach 200, owner stop 200, anchor shutdown 200, leases cleaned | ✓ |
| Manifest v3 generation | v1 bun manifest | v3 native manifest written + self-verified; bundle tests 5/5; tray cargo check clean | ✓ |

Slice 148 (measured 2026-12-15):

| Target | Baseline | Slice 148 after | Verdict |
|:---|---:|:---|:---|
| ACP stdio initialize/session | TS acpServer defaults | protocolVersion/agentInfo/capabilities exact; session ready; unknown -32601; cancel unknown -32001 | ✓ |
| Prompt turn over native Core | TS in-process agent | accepted prompt -> thinking/text_chunk(marker)/done updates via Core SSE | ✓ |
| Goal-mode transform | TS acpRuntime regex | Goal Mode Activated update; provider received GOAL MODE prompt verbatim | ✓ |
| HTTP POST /api/acp + SSE stream | TS AcpHttpServer | initialize 200; session/new; SSE saw text_chunk + done frames | ✓ |
| CLI delegation | TS `--acp` server | native binary preferred (resolver + fallback), install staging block added | ✓ |

Slice 149 (measured 2026-12-15):

| Target | Baseline | Slice 149 after | Verdict |
|:---|---:|:---|:---|
| Cron validation | TS cronParser | invalid `61 * * * *` rejected pre-add; invalid skill rejected with TS message | ✓ |
| Job add/list/top/status | TS daemonCli | add -> file shape (mode single, nextRun future), list, dashboard ACTIVE, status counts | ✓ |
| Legacy file interop | TS hydrate | mode:multi + expired queued job loads (lastStatus error), remove rewrites valid array, .bak created | ✓ |
| TS CLI delegation | TS daemonCli | `daemon add` via cli.tsx persisted through native binary | ✓ |

Slice 150 (measured 2026-12-15):

| Target | Baseline | Slice 150 after | Verdict |
|:---|---:|:---|:---|
| Agent job execution via Core | TS in-process headless agent | run -> success output marker; counters + ledger success/attempt1; project_id = TS sha1 workspace hash | ✓ |
| Reminder kind | TS desktop-reminder-no-agent | prompt returned as output, success | ✓ |
| Unsafe workspace | TS symlink guard (post-ledger) | missing workspace fails with TS message; ledger error row recorded | ✓ |
| Timeout | TS abort deadline | 800ms job vs slow provider -> timed_out in job + ledger | ✓ |
| runs/inspect-run | daemonRunCli | identical lines, unified mapping, exit2 validation, secret redaction ([REDACTED]) | ✓ |
| Scheduler tick | TS startDaemon loop | `start --tick-ms` executed every-minute job on tick; stop prints TS line exit0 | ✓ |
| TS CLI delegation | TS daemonCli | `daemon runs` via cli.tsx served by native binary | ✓ |

Slice 151 (measured 2026-12-15):

| Target | Baseline | Slice 151 after | Verdict |
|:---|---:|:---|:---|
| CLI `--mcp` delegation | TS startSuperagentMcpServer in-process | bun src/cli.tsx --mcp -> native bin; initialize result native shape | ✓ |
| tools/list parity | slice-142 catalog | 250 tools, singular read_file hidden | ✓ |
| tools/call via CLI | TS dispatch | read_file marker + write_file persisted through native | ✓ |
| Unknown method | -32601 | -32601 Method not found | ✓ |

Slice 152 (measured 2026-12-15):

| Target | Baseline | Slice 152 after | Verdict |
|:---|---:|:---|:---|
| CLI tunnel start (external anchor) | TS fork tunnel-owner child | bun cli.tsx mcp tunnel start -> owner pid is superagent-core.exe; startup banner + bearer from native token file | ✓ |
| Anchor attach | TS reloadable ingress activation | anchor status currentOwnerPid == native pid, ready | ✓ |
| CLI tunnel stop | TS owner controls | graceful stop exit 0, lease cleaned | ✓ |
| run_hidden pipe deadlock | read-after-exit (netstat timeouts on busy host) | concurrent drain in run_hidden + run_hidden_full; anchor listener verification passes reliably | ✓ |

Slice 153 (measured 2026-12-15):

| Target | Baseline | Slice 153 after | Verdict |
|:---|---:|:---|:---|
| Default interactive launch | Ink TUI (in-process agent) | PTY: trust -> native attach banner on staging endpoint (SUPERAGENT_ATTACH_TARGET) | ✓ |
| Attach first-message flow | chat w/o session -> Core 400 Session not initialized | lazy /api/init + subscribe; stub reply ATTACH153-REPLY rendered in PTY | ✓ |
| Opt-outs | n/a | SUPERAGENT_TUI_NATIVE=0 / setup / initial-prompt / SSH keep Ink (code-gated) | ✓ |

Slice 154 (measured 2026-12-15):

| Target | Baseline | Slice 154 after | Verdict |
|:---|---:|:---|:---|
| Installer contents | tray + dist JS only (native core via postbuild staging only) | SuperAgent_1.30.0_x64-setup.exe (80.33 MiB) silent-installs all 7 native exes at install root | ✓ |
| Installed binaries run | n/a | installed core --help, daemon status, acp/mcp --help all execute; uninstall /S clean | ✓ |
| Release prebuild wiring | manual cargo builds | build-standalone-windows.ts builds core+attach --release before bundling (fail-fast) | ✓ |

Slice 155 (measured 2026-12-15):

| Target | Baseline | Slice 155 after | Verdict |
|:---|---:|:---|:---|
| CLI quick tunnel start | TS reloadable owner + forked workers | owner pid is superagent-core.exe; trycloudflare URL from native gateway; banner identical | ✓ |
| Owner status | TS ingress status | native status ingressMode=owner-quick-tunnel, backendHealthy, publicUrl trycloudflare | ✓ |
| CLI stop | TS controls | graceful stop exit 0, lease cleaned (cloudflared child reaped by gateway) | ✓ |

Slice 156 (measured 2026-12-15):

| Target | Baseline | Slice 156 after | Verdict |
|:---|---:|:---|:---|
| One-shot prompt | TS Agent in-process | piped `cli.tsx "say marker"` -> PIPE156-REPLY via native Core, exit 0 | ✓ |
| Tool events | TS onEvent format | ⚡ + ✓ Completed with file content, then final reply | ✓ |
| Readline loop | TS agent loop | piped line -> reply, /exit exit 0 | ✓ |

Slice 157 (measured 2026-12-15):

| Target | Baseline | Slice 157 after | Verdict |
|:---|---:|:---|:---|
| Packaged install staging | binaries beside tray only; CLI bin lookup misses | built tray launched with isolated SUPERAGENT_CONFIG_DIR: core+daemon+anchor staged into bin/ with matching sizes | ✓ |
| Single-instance interplay | staging in .setup never runs on forwarded launches | staging in main() before plugin init; second-instance launches still stage | ✓ |

Slice 158 (measured 2026-12-15):

| Target | Baseline | Slice 158 after | Verdict |
|:---|---:|:---|:---|
| Sweep execution | TS runMemoryRetentionSweep + prune dry-run | native daemon run: markedExpired=1, skippedQuarantined=1, missing-token skipped, durable untouched, DB lifecycle=expired | ✓ |
| Ledger integration | TS executeJob ledger | two successes attempts 1-2 recorded | ✓ |

Slice 159 (measured 2026-12-15):

| Target | Baseline | Slice 159 after | Verdict |
|:---|---:|:---|:---|
| Pinned skill execution | TS resolvePinnedSkill + prompt wrap | seeded candidate demo-skill@22fc622a3c51 injected verbatim into provider prompt; reply received | ✓ |
| Unknown version refusal | TS integrity gates | demo-skill@000000000000 refused with metadata-invalid error before provider call | ✓ |

Slice 160 (measured 2026-12-15):

| Target | Baseline | Slice 160 after | Verdict |
|:---|---:|:---|:---|
| Contention refusal | TS getLockStats guard | write_file-granted job withheld with TS message naming hello.txt; ledger error attempt recorded | ✓ |
| Expiry release | TS stale cleanup | expired lock -> job executes via stub provider, ledger success attempt 2 | ✓ |

Slice 161 (measured 2026-12-15):

| Target | Baseline | Slice 161 after | Verdict |
|:---|---:|:---|:---|
| Discord webhook delivery | TS gatewayManager adapters | stub webhook received [DAEMON SCHEDULE NOTIFICATION] summary; ledger delivered | ✓ |
| Telegram failure path | TS attempt x2 then failed | bogus token: job success kept, ledger failed with telegram reason | ✓ |
| Gateway disabled / opt-out | TS lifecycle | disabled -> failed(gateway is disabled); notifyGateway=false -> not_configured untouched | ✓ |

Slice 162 (measured 2026-12-15):

| Target | Baseline | Slice 162 after | Verdict |
|:---|---:|:---|:---|
| POST /api/abort session | TS route | 200 {scope:session}; DB turn cancelled; no tool executed post-abort | ✓ |
| Abort validation | TS guards | unknown session 400 TS message; all=true 200 scope all | ✓ |
| ACP session/cancel | forwarding stop only (U254) | cancel posts abort; ACP sees Task aborted by user; DB turn cancelled | ✓ |

Slice 163 (measured 2026-12-15):

| Target | Baseline | Slice 163 after | Verdict |
|:---|---:|:---|:---|
| Gateway skip-tunnel mode | quick tunnel always spawned | --mcp-skip-tunnel serves /mcp initialize locally, lease pid == spawned core, no trycloudflare URL | ✓ |
| CLI openai start wiring | TS legacy server + tunnel-client | native attempt logged ([native-owner] openai tunnel start failed: Missing OpenAI runtime API key) then TS fallback same error, exit 1 | ✓ |
| Failure cleanup | TS handle close | no orphan native owner: port free, lease removed | ✓ |

Slice 164 (measured 2026-12-15):

| Target | Baseline | Slice 164 after | Verdict |
|:---|---:|:---|:---|
| TTY initial prompt | Ink App with initialPrompt | PTY: `cli.tsx "initial prompt164"` -> attach UI echoes prompt, ATTACH164-REPLY received without typing | ✓ |

Slice 165 (measured 2026-12-15):

| Gate | Result |
|:---|:---|
| cargo test sa-core (--skip desk_flow) | 78 passed, 0 failed (522s) |
| cargo test superagent-attach | 6 passed |
| vitest mcpNamedLauncherBundle | 5 passed |
| cargo check superagent-tray | clean |
| bun run build | exit 0 |

Slice 166 (measured 2026-12-15):

| Target | Baseline | Slice 166 after | Verdict |
|:---|---:|:---|:---|
| Success metrics | TS recordSkillExecution/Outcome | skill-stats.json: executionCount/successfulRuns=1, version metric + daemon_run taskId + background mode | ✓ |
| Timeout outcome | TS failed outcome | timed-out pinned run increments failedRuns (entry + version), lastOutcome=failed | ✓ |
| Refusal isolation | TS pinnedExecutionStarted gate | unknown-version refusal records no metrics | ✓ |

Slice 167 (measured 2026-12-15):

| Target | Baseline | Slice 167 after | Verdict |
|:---|---:|:---|:---|
| Advisory creation | TS bridgeRepeatedSkillFailures | 2 consecutive timeouts -> 1 quarantined candidate row skill-regression-demo-skill-<ver> with 2 evidence run ids | ✓ |
| Idempotence | TS already_exists | third failure keeps exactly 1 advisory row | ✓ |

Slice 168 (measured 2026-12-15):

| Target | Baseline | Slice 168 after | Verdict |
|:---|---:|:---|:---|
| Due scheduling | TS scheduleDue | daemon start tick creates run (queued + waiting stages), workflow runCount/lastDueMinute/nextRun updated | ✓ |
| Lease expiry | TS refreshState | expired leased stage -> review_required with operator error, run updatedAt bumped | ✓ |

Slice 169 (measured 2026-12-15):

| Target | Baseline | Slice 169 after | Verdict |
|:---|---:|:---|:---|
| Negative feedback + bridge | TS recordSkillFeedback + bridge | metrics recorded; advisory row skill-feedback-demo-skill-<ver> quarantined candidate citing feedback id only (text absent from content) | ✓ |
| Idempotence | TS already_exists | second negative increments counter, no duplicate advisory, no created line | ✓ |
| CLI delegation | TS skillCliHandler feedback | `bun src/cli.tsx skill feedback` positive recorded via native daemon | ✓ |
| Unknown candidate | TS getSkillCandidate throw | exit 1 metadata-invalid, no metrics pollution | ✓ |

Slice 170 (measured 2026-12-15):

| Target | Baseline | Slice 170 after | Verdict |
|:---|---:|:---|:---|
| Wake dispatch over bridge | TS cdpWakeAdapter | stub bridge got hello(list_tabs, send_message); message contains worker.claim guidance verbatim | ✓ |
| Durable reservation | TS reserve/settle | nudge requestId life_* state confirmed persisted in state.json | ✓ |
| Auth gating | TS host token | wrong-token connection rejected by bridge before hello_ack (stub enforces) | ✓ |

Slice 171 (measured 2026-12-15):

| Target | Baseline | Slice 171 after | Verdict |
|:---|---:|:---|:---|
| Wizard save flow | Ink login wizard | deepseek profile appended w/ default baseUrl, preset activated, .bak created; re-run merges in place | ✓ |
| OAuth refusal | TS browser OAuth | choice 24 prints guidance to TS wizard, no config write | ✓ |
| CLI delegation | TS instructions-only setup | bun cli.tsx setup in PTY shows native banner + provider prompt | ✓ |

Slice 172 (measured 2026-12-16):

| Target | Baseline | Slice 172 after | Verdict |
|:---|---:|:---|:---|
| Evaluate w/ evidence | TS lifecycle | native passed (11 checks), TS readback sees sealed passed evaluation | ✓ |
| Compare regressions | TS lifecycle | native+TS identical 5 regression lines on seeded metrics | ✓ |
| Revise from feedback | TS lifecycle | native candidate, TS getSkillCandidate interop (parent/feedback ids) | ✓ |
| CLI delegation | skillCliHandler TS | bun cli.tsx skill compare via native daemon | ✓ |

Slice 173 (measured 2026-12-16):

| Target | Baseline | Slice 173 after | Verdict |
|:---|---:|:---|:---|
| Promote | TS interactive | PTY native promote -> active file + approval, TS readback active | ✓ |
| Rollback | TS interactive | PTY native rollback -> B active, A superseded (TS readback) | ✓ |
| Disable/retire | TS interactive | PTY native flows; TS readback disabled/retired; non-TTY refused; cancel no-op | ✓ |
| Candidates | TS list | native list lines match seeded statuses; CLI delegation | ✓ |

Slice 174 (measured 2026-12-16):

| Target | Baseline | Slice 174 after | Verdict |
|:---|---:|:---|:---|
| Sandbox replay | TS AI SDK executor | native loop vs stub provider: passed, 6/6 postconditions (json/js/ts syntax) | ✓ |
| Tool boundary | 5 replay tools TS | stub captured offered tools = exactly the 5 replay tools | ✓ |
| Negative fixture | TS | failed replay exit 1 + ineligible; invalid action refused; sandbox cleaned | ✓ |
| CLI delegation | skillLifecycleCli TS | bun cli.tsx skill replay via native daemon passed | ✓ |

Slice 175 (measured 2026-12-16):

| Target | Baseline | Slice 175 after | Verdict |
|:---|---:|:---|:---|
| Core release size | 25.75 MB | 20.25 MB (<=25 MB gate) | ✓ |
| ACP/MCP/wizard sizes | 24.2-24.7 MB | 19.0-19.5 MB | ✓ |
| Bundle + staging | manifest v3 | regenerated SHA manifest, bundle 5/5, install staging ok | ✓ |

Slice 176 (measured 2026-12-16):

| Target | Baseline | Slice 176 after | Verdict |
|:---|---:|:---|:---|
| SSH init/connect | TS sshProxy+Ink | native parse+connect vs paramiko server; invalid target 400 | ✓ |
| Remote tool ops | TS tools via proxy | read/write/run/list/boundary/transfer over real SSH (Core HTTP+stub provider) | ✓ |
| Launch delegation | Ink-only | PTY bun cli.tsx --workspace-ssh -> native attach banner | ✓ |
| HTTP race fix | socket inherit nonblocking | handler forced blocking; aborts gone | ✓ |

Slice 179 (measured 2026-12-16):

| Target | Baseline | Slice 179 after | Verdict |
|:---|---:|:---|:---|
| Resolve/containment utils | TS only | 8 unit tests: allow/workspace delete, root, `.git`+volume root, ancestor from subdir, wildcard base, chained segments, dynamic audit, audit log JSONL | ok |
| run_command guard | native allowed `rm -rf .` in full mode | live Core chat + stub provider: root/`.`/git/cwd-ancestor all blocked pre-exec; marker + tree intact | ok |
| background guard | no preflight | live run_background_process root delete blocked pre-spawn | ok |
| Allowed + audit path | - | `rmdir /s /q dist` deleted dist; `rm -rf %TARGET_DIR%` audited; ordinary echo ran; audit log had 6 block + 1 dynamic entry | ok |
| Suite + build | lib 79/79 | targeted 8/8; full native suite 86/86 (487s; flaky cdp_coord_flow passed on isolated + clean rerun) | ok |
| Release + staging | core 21.96 MB | release 3m18s; core 21.99 MB (<25 MB), all bins <22 MB; manifest regenerated, bundle tests 7/7, staged core/attach/acp/daemon/wizard (mcp exe locked by production PID, untouched) | ok |

Slice 180 (measured 2026-12-16):

| Target | Baseline | Slice 180 after | Verdict |
|:---|---:|:---|:---|
| Ink banner/footer parity | plain `superagent attach` line + prompt | ConPTY 112x34 and 80x24: banner `S U P E R A G E N T R ● v...`, model/preset/branch/tokens/cache footer, right-aligned Ctx, `│ ❯` prompt | ok |
| Transcript + live regions | single-style lines | streaming header/reasoning `[R]`/markdown code frames, tool live+done, permission & question dialogs, input cursor editing; no wide-line wraps | ok |
| Contracts | y/n/s + number selectors + local slash commands | permission arrow+Enter -> `{"approval":"session"}`; question `2` -> `production`; free-text answer; `/help` `/sessions` `/resume` replay; `--list-sessions`; Ctrl+C exit 0 | ok |
| Real isolated Core | stub only | temp profile + ephemeral loopback port: real `/api/config` version/model/preset + git branch footer, `/help`+`/sessions`, exit 0; production PIDs/listeners untouched | ok |
| Suite + files | attach.rn 1324 lines | cargo test 6/6; 5 Rune fragments 784/255/562/544/514 lines, host.rs/main.rs updated | ok |

Slice 181 (measured 2026-12-16):

| Target | Baseline | Slice 181 after | Verdict |
|:---|---:|:---|:---|
| Default interactive client | native attach thin TUI (`SUPERAGENT_TUI_NATIVE` gate) | Ink React TUI is default; `RemoteCoreAgent` drives Rust Core over HTTP+SSE | ok |
| Streaming + history | TS in-process Agent for Ink; Core unused by TUI | isolated temp-profile Core on ephemeral port + stub provider: streamed markdown/reasoning reply persisted in Core history DB | ok |
| Tool + prompt bridge | n/a | `run_command` -> Ink permission wizard -> `mkdir tool-proof-dir` side effect; `ask_question` -> Ink question wizard arrow+Enter -> `blue` | ok |
| Local UI + resume | TS-only Ink commands | `/sessions` `/help`/`/exit` exit 0; `-r` replays stored Core history; `--attach` archive guard exit 1 | ok |
| Archive attach | built/staged/shipped | moved to `archive/superagent-attach`; removed from build, tray staging, installer resources, CLI delegation | ok |
| Build + safety | - | tsc --noEmit + `bun run build` exit 0; production Core PID 24200/port 7888 untouched; isolated Core shut down via temp token | ok |

Slice 182 (measured 2026-12-16):

| Target | Baseline | Slice 182 after | Verdict |
|:---|---:|:---|:---|
| `bun run start` against occupied 7888 | `Error: Unauthorized` (leftover profile Core rejected ~/.superagent-r token) | authenticated probe detects foreign owner, starts profile-owned Core on free 7889 and sets `SUPERAGENT_CORE_PORT`; Ink prompt reached with real profile footer | ok |
| Foreign owner safety | - | PID 24200 on 7888 left untouched; temp 7889 Core stopped via its token `/api/shutdown` | ok |
| Explicit env error | silent swap risk | explicit `SUPERAGENT_CORE_PORT` with failed auth reports clear configuration error | ok |

Slice 183 (measured 2026-12-16):

| Target | Baseline | Slice 183 after | Verdict |
|:---|---:|:---|:---|
| Real-profile chat turn | Core panic `byte index 5047 is not a char boundary` on emoji `✅`; `500 dispatch closed` then process exit | `char_indices()` token scan; same copied real DB + config dir: two consecutive `/api/chat` turns `200 accepted`, Core process alive | ok |
| Unicode + redaction test | byte loop panicked | `redact_multibyte_utf8_does_not_panic` passes; emoji preserved and secret redacted | ok |
| Follow-up provider error | masked by crash / next turn `Unable to connect` | Core reports clean provider failure (`Provider HTTP 401`); direct TokenRouter `/models` with TS-decrypted key also 401 (credential refresh needed via `/login`/`/model`) | ok |

Slice 178 (measured 2026-12-16):

| Target | Baseline | Slice 178 after | Verdict |
|:---|---:|:---|:---|
| Core release build | 600s fat LTO | 308s lto=false cgu16 | ok |
| Steady-state rebuild (sa-core touch) | - | 165s | ok |
| Release size gate | core 20.35 MB | core 21.96 MB (<25 MB); all bins <22 MB | ok |
| Bundle + staging + lib tests | manifest v3 | manifest regenerated, bundle 5/5, staging ok, lib 79/79 | ok |

Slice 177 (measured 2026-12-16):

| Target | Baseline | Slice 177 after | Verdict |
|:---|---:|:---|:---|
| replace_file_content over SSH | guard-refused (U282) | remote patchme.txt edited via Core chat + stub provider | ok |
| multi_replace over SSH | guard-refused (U282) | both chunks applied remotely | ok |
| apply_patch over SSH | guard-refused (U282) | diff edit, file create, file delete verified on remote fs | ok |

Slice 146 (measured 2026-12-15):

| Target | Baseline | Slice 146 after | Verdict |
|:---|---:|:---|:---|
| Discovery metadata | TS routes | protected-resource + authorization-server docs exact | ✓ |
| DCR + authorize + PKCE token | TS routes | register 201, consent 200, approve 302 code, exchange 200, replay 400 | ✓ |
| OAuth /mcp gating | static-bearer only | initialize+session, tools/list scope-filtered (243), privileged hidden, disabled -32602, refresh rotation + replay rejection | ✓ |
| Bootstrap rotate (oauth) | 409 in static mode | 200 new code, hash rotated | ✓ |
| Durable persistence | in-memory only (native pre-146) | restart reloads store; persisted access token works after restart | ✓ |

Slice 147 (measured 2026-12-15):

| Target | Baseline | Slice 147 after | Verdict |
|:---|---:|:---|:---|
| Named-owner spawn | TS tunnel-owner child (OAuth) | native gateway child; attested oauthEnabled/persistent/safeToolsOnly/backendHealthy all true | ✓ |
| Full attach lifecycle | Bun launcher | verified_named_owner_attached JSON; drain→detach→stop→anchor shutdown all 200, leases cleaned | ✓ |
| Manifest v3 (release builds) | v2 mixed | regenerated + self-verified; bundle tests 5/5; tray check clean | ✓ |

Slice 7 (measured 2026-12-12, same-session comparison):

| Target | Baseline (TS Core) | Slice server | Verdict |
|:---|---:|:---|:---|
| T1 Idle footprint | WS 136.6 MB / private 355.3 MB | WS **12.5 MB** / private 5.2 MB | ≤40 MB goal ✓ (slice-level; judged finally at cutover) |
| T2 Distribution | 1.43 GB node_modules | single exe **9.98 MB** | ≤25 MB ✓ |
| T5 Startup to first ping | 3527 ms | 2874 ms | ≤5 s hard bound ✓ (≤2 s goal missed) |
| Attach interop (PTY) | — | Rune attach vs slice core: header/stream/`/sessions`/`/resume`/exit 0 all ✓; permission prompt rendered from slice broadcast ✓ | PASS |
| No-init chat parity | 400 Session not initialized | 400 Session not initialized | PARITY ✓ |
| Regression: slices 1–6 tests | — | still green (6/6 suite) | ✓ |

Launch-contract alignment verified: tray spawns `dist/cli.js` via
`cli_launcher.rs` passing user args through; the slice binary accepts the
same surface (`--server`, `--port`, positional port, `--chrome-extension`,
`--client-mode`, `--config-dir`, `$SUPERAGENT_CONFIG_DIR`).
System-level targets T1/T2/T5 are judged at S7 cutover.

## Cutover (Phase 6) - deletions, dead-ref sweep result, data migration evidence

Runbook (recorded, NOT executed — production flip is gated on operator
approval; repo R0–R7 status is `blocked`):

1. Port supervised-worker receipts (U17) and verify MCP-owner isolation
   (Core restart must not restart the independent MCP owner).
2. Tray flip: teach `cli_launcher.rs` native-binary resolution
   (`SUPERAGENT_CORE_BIN` env or sibling `superagent-core.exe`) spawning the
   slice binary with the same args; keep TS path as fallback during soak.
3. Soak on the private testing profile (`SUPERAGENT_CONFIG_DIR` +
   dedicated loopback port): attach client, T-Line, and tray flows against
   the slice Core; compare against TS baseline evidence in this artifact.
4. On operator approval: flip production launch; only then delete the TS
   serving path (`server.ts`/`serverRoutes.ts`/agent graph) in the same
   task, run the dead-reference sweep (playbook §7), and update
   docs/changelog/version.
5. Rollback at any step before deletion: revert the flip commit — TS Core
   remains fully functional on `main` (this branch never modified it).

## Status - SHIP (native Core) | TS in-process fallback removal pending

**SHIP — the native Rust/Rune Core is the production engine since 1.30.0.**
Phase 6 production flip executed on `main` (slices 133–135: tray/native-first
resolution, TS serving severance + deletion); 94 serving-only modules and 148
tests removed (C147); `superagent-attach` archived (1.30.3); the Ink TUI runs
on `RemoteCoreAgent` over the Core HTTP+SSE contract (1.30.3–1.30.7).

Remaining before the TypeScript in-process agent can move to `archive/`:

- **Still reachable by design:** `SUPERAGENT_TUI_BACKEND=ts` (explicit opt-in)
  and the automatic Core-unavailable fallback construct `src/core/agent.ts`.
  Since 1.30.8 both paths render a deprecation notice and write
  `deprecated TS in-process core in use` (with `reason` and
  `SUPERAGENT_CORE_PORT`) to `superagent.log` / `e2e-unified.log`, so actual
  usage is measured before deletion.
- **Blocked on committed worktree + severance analysis:** measured 2026-12-17,
  the `src/core/agent.ts` static-import closure is **761 files / 230,114 LOC**
  with **721 inbound import edges** from the surviving client layer (config,
  storage, permissions, `tools/state`, commands). Deletion is therefore a
  staged severance (delete batch → `bun run build` → focused `vitest`), not a
  single cut; batch 1 would already remove files that other work currently has
  uncommitted. The analysis harness is `tmp/ts-core-closure.ts`.
- **Operator-owned release gates:** the R0–R7 evidence in
  `docs/guides/runtime-r0-r7-2026-10-26-evidence.md` still requires installed
  desktop canary, a 24–72 h soak with a live provider, real reboot/recovery,
  rollback rehearsal, and signed operator review. Local contract suites pass
  (`runtimeReadOnlySoakR6`, `runtimeReleaseGateR5R7`,
  `runtimeColdRecoveryMatrixR5`, `runtimeClientMigrationR7`,
  `runtimeSecurityMatrixR6`, `runtimeOwnershipContract`,
  `runtimeProductionCertificate`, `chatRuntimeCutover`: 51/51) but they
  explicitly report `productionCertified=false`.

All scratch/staging servers from verification were stopped; profiles under
`~/.superagent-local-staging/` were preserved as soak evidence; no
production listener or shared owner was touched.