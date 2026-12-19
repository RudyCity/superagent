# superagent-core (Rune + Rust host) — production Core

> **Status: SHIPPED (v1.30.0).** This is the only supported SuperAgent Core.
> It serves the REST+SSE contract, the SQLite history schema, and the
> `model-config.json` / `server-info-<port>.json` formats natively; the
> TypeScript serving path (`src/server.ts`, `src/serverRoutes.ts`) is deleted.
> The Ink TUI frontend stays TypeScript by design and talks to this Core
> through `src/core/remoteCoreAgent.ts`. The in-process TypeScript agent
> remains only as a deprecated fallback (`SUPERAGENT_TUI_BACKEND=ts` or an
> unreachable Core) and is scheduled for removal; see the status section of
> [`docs/plans/2026-12-12-core-rune-rust-rewrite.md`](../../docs/plans/2026-12-12-core-rune-rust-rewrite.md).

- Application logic lives in Rune (`src/core.rn`): routing, auth decisions,
  and response shaping.
- The Rust host (`src/main.rs`, `src/host.rs`) owns the HTTP socket, SQLite
  access (`db_query` native over rusqlite/bundled), filesystem reads, path
  resolution, and the `server-info-<port>.json` token bootstrap.
- Requests are dispatched serially into one embedded Rune VM (`rune::Vm` is
  `!Send`); streaming slices will move concurrency into the host.

## Served in slice 1

| Route | Contract |
|:---|:---|
| `GET /api/ping` | `{status:"ok", version, timestamp}` (matches TS Core) |
| `GET /api/history/sessions` | `{success, sessions, totalCount, hasMore}` with workspace subpath filtering, `mode=single`, `crossSession`, `limit`/`offset`, `firstChat`/`lastChat` fallbacks — ported from `listHistorySessionsPaginated`/`listSessionsFromDb` |
| `GET /api/history` | `{success, messages, totalCount, hasMore}` — stored-content decoding (`parseStoredHistoryContent` semantics), toolCalls/toolResults JSON decoding, workspace guard 403, active-session fallback by workspace/client mode when sessionId is absent, and validated visual `blocks` attached from chart/card/diagram/svg fences (U8/U9) |
| `GET /api/history/search` | `{success, results}` — FTS5 prefix search with LIKE fallback, then workspace filtering — ported from `searchMessagesInDb` + route filter |
| `GET /api/config` | `{settings, superagentVersion, providers, presets, activePresetId, activeProviderProfileId, trustedDirectories}` — `getSettings` defaults/derivations ported; providers masked after `enc:v1:` AES-256-GCM decryption (`sa_decrypt_secret` native) |
| `POST /api/init` | Session binding per `decideSessionBinding` (409 `SESSION_BOUND_ELSEWHERE`), capabilities descriptor deep-equal to TS |
| `POST /api/chat` | Ledger accept (digest/duplicate/conflict/queue), `!cmd` and `/goal` rewrites; turn executes on a per-session host thread |
| `GET /api/events` | SSE with session/workspace scoping, journaled frames (`id:`), `lastEventId` replay + gap frames, 15s keepalive |
| `POST /api/approve` / `POST /api/answer` | Session-owned prompt resolution (404 unknown / 403 wrong session / decision normalization), 5-minute fail-closed TTL |

Auth: `Authorization: Bearer <token>` or `x-auth-token`, token read from
`~/.superagent-r/server-info-<port>.json` (generated at boot when absent).
Ping is unauthenticated in this slice (unknown U2 in the handoff artifact).

Known slice limits: loopback HTTP/1.1 only, `content-length` request bodies
only (chunked → 411), workspace matching covers local paths and same-prefix
`ssh://` identifiers (active-chain nodes and mixed ssh/local matching remain
U5), unknown routes return `{error:"not found"}`.

## Run / test

```
cargo run --release -- --server 7888
cargo test
```

Measured slice-1 evidence: contract test green; live against the real
`history.db` the sessions route reproduced the TS Core exactly
(`totalCount=224`, same top-5 ids/order) at 16.6 MB WorkingSet, vs the
TypeScript Core's 136.1 MB idle.

Slice 2 (history + search) evidence: fixture contract test green (history
order/decoding/toolCalls/turnId, 403 guard, pagination, FTS + LIKE fallback,
workspace filtering); live TS-vs-Rune parity script passed all checks on the
real database (history first page deep-equal incl. verbatim `[RMemory]…`
content, guard 403 on both, search session-id sequence equal).

Slice 3 (`/api/config`) evidence: contract test green incl. decryption of a
Node-generated `enc:v1:` vector; live parity on the real config passed fully
(settings deep-equal, all 43 providers' masked keys equal, presets 37=37,
trustedDirectories 102=102).

Slice 4 (init/chat/SSE) evidence: fixture test drives init → binding 409 →
uninitialized-chat 400 → accept/duplicate/conflict → stub-provider stream
(running → text → done → completed, journal + DB rows). Live script vs the TS
Core: init keys and capabilities deep-equal, chat-accept shapes equal, and
the slice core completed a real provider turn (`"pong"`) persisted to
history with journal replay working.

Slice 5 (tools + prompts) evidence: fixture test drives a real
permission-gated `mkdir` (404 unknown / 403 wrong-session / 200 approve) and
an `ask_question` round-trip against a scripted stub provider; live script
showed identical 404 shapes on both cores and a real model tool call on the
slice core (permission auto-approved, side effect verified, `toolCalls`
persisted in history).

Slice 6 (agent context) evidence: fixture test seeds a long history and
proves compaction (summarize call, SUMMARY-TEXT in the main request,
`token_usage` event, `compaction_events` row) with AGENTS.md markers
reaching the provider in the system prompt; live script answered the
workspace marker word exactly through a real provider turn.

Slice 7 (interop) evidence: the Rune attach client drove the slice Core
over a real PTY (streamed marker answer, `/sessions`, `/resume` replay,
clean Ctrl+C exit) and rendered a live permission prompt from a slice
broadcast; no-init chat returns the identical 400 on both cores. Same-session
footprint: slice idle 12.5 MB WorkingSet / 2874 ms startup vs TS Core
136.6 MB / 3527 ms; binary 9.98 MB. Production cutover remains gated (see
handoff artifact runbook).

Slice 8 (supervised receipts + soak) evidence: fixture test drives the full
receipt gate ladder (create → restart 409 → history_missing → seeded resume
200 → turn checkpoint → corrupt 503); staging-profile soak (supervised,
fresh profile dir, dedicated port) passed setup and post-restart resume
with history intact. The tray launcher on this branch now prefers a native
`superagent-core` binary (`SUPERAGENT_CORE_BIN` or sibling) and falls back
to the TS path unchanged.

Slice 9 (permission policy) evidence: fixture test proves Full-YOLO
execution without prompts, protected-path prompting under Full YOLO with
denial preserving the file, and batch read/write forms; live staging run
executed a real model `mkdir` tool call with zero permission prompts.

Slice 10 (tool breadth + skill headers) evidence: fixture test drives
`ripgrep_search`, `list_directory`, and `git_action status` against a real
temp git workspace with no prompts for read-class calls; live run had the
model answer a workspace marker through `ripgrep_search` with file:line
evidence. Mandatory-skill headers reach the provider system prompt
(asserted in the compaction fixture).

Slice 11 (edit tools) evidence: fixture test chains
`replace_file_content` → `apply_patch` → `multi_replace_file_content` with
permission approvals and per-step file-content verification; live run had
the model execute a batch replace (approved), verify via
`ripgrep_search`, and reply with the new marker exactly.

Slice 12 (discovery + glob) evidence: fixture test drives `list_tools`
discovery and `glob` nested-file matching with no prompts; live run had
the model discover via `list_tools`, search via `ripgrep_search`, and
answer the workspace marker exactly.

Slice 13 (subagents) evidence: fixture test defines a researcher type,
delegates a nested search that reports back through the parent tool
result, and proves fileScope denial for an out-of-scope nested search;
live run had the model define `seeker`, invoke it synchronously, and
relay its marker report with file:line evidence.

Slice 14 (session/background tools) evidence: fixture test drives
inspect/search/fetch/background-spawn/log/kill against seeded DB rows and
a stub page; live run had the model find the slice-8 soak session id via
cross-session `search_history` on the staging profile database.

Slice 15 (MCP client) evidence: fixture test round-trips a bun stub MCP
server over stdio (list → connected status → call with permission);
live run had the model list then call `echo_marker` on the stub server
and relay its output exactly.

Slice 16 (plan approval + shared memory) evidence: fixture test drives
present_plan approve/reject through /api/plan/respond (403/404/400
shapes, plan_decided broadcast), empty-plan validation, and a
save→SQLite row→read round-trip in TS formats; live run had the model
present a plan approved over the route and relay a saved memory back
through read_shared_memory.

Slice 17 (file locks) evidence: fixture test seeds another session's
live lock and proves write_file is blocked with the file untouched,
stats/resolve/unlock/report flows in TS formats; live run had the real
model relay the verbatim [LOCK_CONFLICT] error, then write successfully
after the seeded row was removed.

Slice 18 (teams) evidence: fixture test drives the full board lifecycle
including a nested worker claim through invoke_subagent (auto-join) and
team-scope shared memory bound to the created team; live run had the
real model create/add/status/message/inbox/claim/update/done/close a
team on a staging profile with teamCoordination enabled.

Slice 19 (shared-memory injection) evidence: fixture test proves the
next turn's provider request carries TS-formatted global/project
sections with secret redaction and cross-workspace quarantine; live
run had the model recall the injected section verbatim with no tool
calls. Also fixed a latent plan_decided broadcast-order race.

Slice 20 (rmemory slice store) evidence: fixture test drives 16 rmemory
tools end to end (incl. question-confirmed revise/verify/delete chains
and DB assertions); live run had the real model save/search a fact,
revise it via preview/apply, and read ready diagnostics. Also corrected
the teamCoordination default (TS defaults true).

Slice 21 (browser CDP subset) evidence: fixture test drives a bun stub
CDP server (HTTP discovery + WebSocket JSON-RPC) through status/list/
navigate/evaluate/new_tab/screenshot; live run drove headless Chrome
159 end to end (healthy status, data-URL navigation, snapshot text,
evaluated title, PNG written to the workspace).

Slice 22 (document reading) evidence: fixture test extracts md/docx/
xlsx/pdf from hand-built fixtures through read_document and proves the
office_cli missing-binary guidance; live run had the real model relay
exact phrases from all four formats.

Slice 23 (PDF engine subset) evidence: fixture test inspects/extracts a
hand-built 5-object PDF, rotates it (output verified to carry
`/Rotate 90`), and splits it; live run had the real model run all four
tools in one turn with outputs verified on disk.

Slice 24 (media tools) evidence: fixture test inspects a generated 2×2
PNG, probes capabilities/plan, resizes to verified 4×4 and converts to
JPEG; live run had the real model run all five media calls in one turn
with outputs verified by ffprobe and on disk.

Slice 25 (selfdev lessons + synthesize) evidence: fixture test drives
list→approve→retire over a seeded lessons store with the evidence gate,
then synthesizes a candidate skill verified on disk; live run had the
real model list+approve the seeded lesson and synthesize ws-reconnect
with the artifact verified in the workspace. Also strips Windows
verbatim path prefixes from canonicalized outputs.

Slice 26 (CDP interactive) evidence: fixture test extends the bun CDP
stub with snapshot/read_page/click/type/wait/extract/select/check_form
marker responses; live run drove headless Chrome through snapshot →
index click (title side effect) → index type (value read-back) →
wait_for/extract_links/select_option/check_form with on-page proofs.

Slice 27 (prompt context) evidence: fixture test proves pinned/active-
lesson sections reach the captured provider request and the work-ledger
section appears after seeding; live run had the model recall all three
sections verbatim with zero tool calls.

Slice 28 (pinned-knowledge tools) evidence: fixture test proves the
wd-filtered BM25 search, TS transcript header with tool-role filtering,
SQLite fallback, and verbatim missing-query error; live run chained
search → load with the real provider against seeded DB rows + a real
transcript JSON file.

Slice 29 (installed skills) evidence: fixture test seeds frontmatter,
heading-only, and multi-mode skills and proves list/query/activate/gate/
missing flows; live run chained get_skills → use_skill with the real
provider on a seeded workspace skill.

Slice 30 (switch_mode) evidence: fixture test proves chained per-session
mode transitions and the verbatim invalid-mode error; live run chained
debug→ask switches with the real provider.

Slice 31 (web_search) evidence: fixture test against a local DDG-HTML stub
proves primary extraction + uddg decoding and the TS status-failure string;
live run returned a real rust-lang.org result block from DuckDuckGo.

Slice 32 (git_worktree) evidence: fixture test drives a real git repo
through list/add/list/remove/prune plus the Levenshtein unknown-action
suggestion; live run chained the same sequence with the real provider.

Slice 33 (schedule) evidence: fixture test proves wait/background/recurring
results and all three verbatim error paths; live run fired both timer
kinds with the real provider (trigger lines observed on server stderr).

Slice 34 (process inspection) evidence: fixture test against a real
listener + own PID proves busy/free/bad-port, find, free-on-free, and the
protected-PID refusal; live run identified the slice server's own PID and
command line via netstat + CIM.

Slice 35 (manage_background_process) evidence: fixture test drives a real
background echo through grep/tail/list/list_logs plus verbatim error
paths; live run chained run→list→grep by returned processId with the
real provider.

Slice 36 (tool evidence archives) evidence: fixture test proves the
archive store, evidence formatting with marker, schema bypass, and strip
keep-cycle behavior, plus a dispatch read; live run compacted a 3.3k read
result mid-turn and the model resolved the marker via read_tool_archive.

Slice 37 (search_journal) evidence: fixture test against a local
multi-provider stub proves auto grouping order, single-provider mode, and
the 503→warnings→DDG-fallback path; live run returned real OpenAlex and
Crossref results for a transformer query.

Slice 38 (CDP tail batch 1) evidence: extended cdp_tools_flow (18 turns)
proves pdf artifact bytes, emulate/reset strings, and drag result against
the bun stub; live run drove headless Chrome through a real HTML5 drop
(title side effect), mobile emulation, and a 19.5 KB PDF artifact.

Slice 39 (CDP cursor batch) evidence: extended cdp_tools_flow (25 turns)
proves all seven cursor commands against the bun stub; live run drove
headless Chrome hover→native-click with on-page mouseenter/click side
effects and consistent cursor-store reads.

Slice 40 (manage_mcp) evidence: fixture test drives list/add (config
persistence verified on disk)/call (metrics recorded)/stats/refresh/
remove/reload against the bun MCP stub; live run relayed verbatim empty
list+stats states from the staging profile.

Slice 41 (CDP batch 2) evidence: extended cdp_tools_flow (33 turns)
proves verify transitions, highlight lifecycle, AX/DOM-snapshot/frames
reads, and audit reports against the bun stub; live run detected a real
modal transition in headless Chrome.

Slice 42 (control_superagent_tray) evidence: fixture test seeds a config
tray executable + releases + owner record and proves status resolution,
spawn start, and unknown-action shape; live run relayed the fail-closed
status (no tray installed in staging profile).

Slice 43 (CDP media/upload batch) evidence: extended cdp_tools_flow
(39 turns) proves media inspect format, mock install, and the
list/upload/verify/arm file flows against the bun stub; live run
installed the display-media mock and landed a real file on the input in
headless Chrome (media inspection reproduces the upstream empty-result
quirk verbatim).

Slice 44 (PDF tail) evidence: fixture test renders a real PNG (magic
verified) and proves legacy OCR provenance + unsupported-engine failure;
live run rendered 612×792 verified and relayed partial OCR text.

Slice 45 (CDP dialogs) evidence: extended cdp_tools_flow (42 turns)
proves in-loop dialog interception with suffix/store/policy against the
bun stub; live run auto-dismissed a real Chrome alert mid-evaluate with
verbatim suffix and listing.

Slice 46 (pdf_redact_raster) evidence: fixture test binds redaction to
render preview hashes (source text absent from output bytes, scrubbed
producer label present, confirmation gate verbatim); live run verified
6,400 blackened pixels with full untouched-pixel parity.

Slice 47 (playwright_screenshot) evidence: fixture test captured a real
PNG through bunx playwright (auto-install path exercised on first run);
live run captured example.com at 800×600 with verbatim success relay.

Slice 48 (chrome profiles/process) evidence: fixture test proves Local
State profile listing, real running-Chrome scan, safe close refusals, and
launch-plan validation errors; live run enumerated the real browser +
profiles and launched an isolated headless debug Chrome.

Slice 49 (pdf sign/verify) evidence: fixture test generates a real P12
via openssl, signs incrementally, self-verifies, and gates on
confirmSign; live run signed and verified with verbatim relays.

Slice 50 (pdf vector/searchable) evidence: fixture test proves pikepdf
replace + extraction, redact confirmation gate, and searchable gates;
live run replaced exact text and ran real RapidOCR on an image-only page.

Slice 51 (chrome extras) evidence: fixture test proves seeded bookmarks
listing/filtering, stop refusal, and verbatim fail-fast messages; live
run launched an isolated headless Chrome and stopped it via cmdline-verified
ownership (port closed afterwards).

Slice 52 (CDP debug capture) evidence: fixture test with bun CDP stub
proves start/record/read/stop/clear; live run captured real console +
network events from headless Chrome with safe-URL stripping.

Slice 53 (CDP qualified frames) evidence: fixture test with bun CDP stub
proves tree inspection + all six frame actions; live run qualified a real
srcdoc iframe child via isolated world and executed read/snapshot/click/
type/scroll against it.

Slice 54 (rmemory extras) evidence: fixture test proves seeded legacy
migration, archive scan/apply with fingerprint, task-summary save; live
run repeated all five tools against the staging profile stores.

Slice 55 (bg aliases + remote status) evidence: fixture test seeds a live
ping process and proves list/detail/kill lifecycle plus remote-status
formatter; live run repeated the lifecycle via run_background_process.

Slice 56 (plugin authoring) evidence: fixture test proves scaffold files +
HMAC provenance, validate/test/diff, enable promotion; live run executed
the full lifecycle with node subprocess test in a temp workspace.

Slice 57 (CDP coordinator) evidence: fixture test with bun CDP stub runs
the full 15-step lease lifecycle; live run repeated it against real
headless Chrome (pause revision 1 → resume revision 2 → handover).

Slice 58 (CDP record/replay) evidence: fixture test with bun CDP stub
runs record→export→workflow→preview→cursor→prepare→execute→release;
live run recorded real move+click on a local page and replayed both.

Slice 59 (CDP terminal) evidence: fixture test with stateful bun stub
proves read/delta/write/list/execute-marker/watch/clear; live run read
real DOM terminal lines from headless Chrome and dispatched input.

Slice 60 (CDP session archive) evidence: fixture test with bun stub
proves start/status/stop + transcript/manifest on disk; live run encoded
a real 97-frame compact MP4 from headless Chrome screenshots (saved).

Slice 61 (discover + takeover gate) evidence: fixture test with bun HTTP
stub proves TLine hint detection + sanitized session status; live run
discovered real Chrome targets and hit the virtual-display gate verbatim.

Slice 62 (advanced chrome + macros) evidence: fixture test proves disk
scans, fail-fast texts, macro store lifecycle; live run scanned the real
Chrome profile + Downloads and round-tripped a saved macro dry-run.

Slice 63 (lan misc + core lifecycle + android) evidence: fixture test
proves lan gates, parent deny, ssh gate, manage_core unsupervised gates,
and real android_cli sdk list; live run relayed all gate texts.

Slice 64 (manage_services) evidence: fixture test covers 19 read/gate
turns; live inventory detected the real TS core listener on 7888 as
unverified and relayed doctor/watchdog/plan gate codes.

Slice 65 (vision family) evidence: fixture test covers status/setup/
DOM-actions over a stub CDP; live run perceived/clicked/verified/
audited a real data-URL page in headless Chrome and relayed the
weights-missing offer + vision_to_code failure.

Slice 66 (studio/motion + screenshot) evidence: fixture test covers
19 turns over a seeded project/job/mp4; live run drove the full
rev 3→6 lifecycle with real ffmpeg upscales and a desktop screenshot.

Slice 67 (cli_bridge core) evidence: fixture test covers 16 turns
over a bun-stub child; live run detected real claude+agy installs
and round-tripped delegate/job/session flows with tagged logs.

Slice 68 (desktop_ui) evidence: fixture test drove real UIA/PrintWindow
capture against a live desktop window; live run inspected the actual
OpenCode window (102 elements) through the approval/view-session flow.

Slice 69 (short-name aliases) evidence: fixture test covers all six
aliases; live run round-tripped write/read(offset)/edit/grep/bash/
write_to_file with FS-verified contents. TS tool inventory now fully
covered (remaining inventory names are enum values, not tools).

Slice 70 (full prompt port) evidence: fixture test asserts all ported
TS blocks in the captured provider request; live run showed batched
reads, file:line citations, and the structured completion conclusion.

Slice 71 (ask-mode gate) evidence: fixture tests prove the verbatim
block + ACTIVE MODE prompt guidance; live run showed ask-mode write
refusal (file absent) and implement-mode recovery (file written).

Slice 72 (read_workspace) evidence: fixture test covers unknown/
login/docs/sheets/pagination over a stub CDP; live run relayed the
verbatim unknown-app notice and login_required failure from real Chrome.

Slice 73 (compaction fidelity) evidence: unit tests pin threshold
reserve/anthropic math and heuristic enrichment; live run compacted a
seeded 401-message history 401→146 through the real provider summary.

Slice 74 (ContextBuilder injections) evidence: prompt_flow asserts
RUNTIME/SKILL DISCOVERY/dependencies/hint blocks in the captured
request; live run answered runtime/package-manager/deps/test from
file + prompt context.

Slice 75 (compaction watermark) evidence: fixture proves one summarize
call across two turns with stored-summary reuse; live run compacted a
401-row history once (through_seq=255) and reused it on turn two.

Slice 76 (subagent prompt blocks) evidence: fixture asserts the
injected blocks in the captured nested request; live seeker subagent
returned the SUBAGENT REPORT template with file:line evidence.

Slice 77 (compaction continuity) evidence: unit tests pin checkpoint/
preserve/validate semantics; live run compacted seeded decision/
blocker facts with quality_passed=1 score=100 recorded.

Slice 78 (Anthropic transport) evidence: fixture test drives a full
tool_use→tool_result round over Anthropic SSE; live run repeated it
against the release binary with a local Anthropic-shaped stub.

Slice 79 (Gemini transport) evidence: fixture test drives a full
functionCall→functionResponse round over Gemini SSE; live run
repeated it against the release binary with a local Gemini-shaped
stub. Suite note: `desk_flow` depends on a live actionable desktop
window and flakes with foreground churn (baseline HEAD reproduces
the same failure in the same desktop state); all other 69 tests
green.

Slice 80 (ContextBuilder remainder) evidence: fixture test creates the
brain manifest, injects the pdf task module on a keyword turn, then
proves scratchpad/resume-artifact/RUNNING PROCESSES notices on a
continuation turn and their persistence on a plain turn. Live run
(3 real turns against a capturing stub): turn 1 prompt carried
BRAIN_WORKSPACE + # PDF DOCUMENT WORKFLOW + EXECUTION AND STOP, turn 2
spawned a real background command, and turn 3 prompt carried
SCRATCHPAD-LIVE-80, RESUME-LIVE-80 and # RUNNING PROCESSES with that
live command. Suite: 70/70 green excluding the desk_flow env flake.

Slice 81 (time context) evidence: fixture test proves the turn position
advance, the measured elapsed clock, a request-body client zone
(Asia/Jakarta), invalid-zone dropping, and settings.timeContextEnabled=
false removing the block. Live run (4 real turns against a capturing
stub): init-supplied zone rendered, turn positions 1 -> 2, elapsed
measured, a per-request America/New_York zone applied, and the settings
flip removed the block. Suite: 71/71 green excluding the desk_flow env
flake.

Slice 82 (built-in subagent role prompts) evidence: fixture test invokes
the built-in researcher and coder without define_subagent and asserts
the verbatim rendered role body (EXECUTION CONTRACT + role rules) in the
nested provider request, exactly one DECISION RIGHTS/SUBAGENT REPORT
injection, no cross-role leakage, and the unchanged unknown-type error.
Live run (3 real turns) reproduced it over HTTP, including the ghost
rejection. Suite: 72/72 green excluding the desk_flow env flake.

Slice 83 (full background log service) evidence: fixture test drives
`inspect_background_log` over a real background process and asserts the
grep context block with `>` markers, the read-range header with the
next-chunk hint, tail/head windows, `list_logs` metadata, and the TS
missing/typo action errors. Live run reproduced the markers over HTTP.
Suite: 73/73 green excluding the desk_flow env flake.

Slice 84 (chrome extension surface prompt) evidence: fixture test boots a
chrome-extension session and a tline session on one engine; the chrome
prompt leads as the first message with role/guard/tool-map/precedence
markers, CLI identity and CLI rule blocks are absent, EXECUTION CONTRACT
appears once, and the tline prompt keeps the CLI blocks with no chrome
leak. Live run repeated both surfaces over HTTP. Suite: 74/74 green
excluding the desk_flow env flake (svc_flow had one load-related flake
that passed focused and on rerun).

Slice 85 (Studio editor agent profile) evidence: fixture test proves the
profile normalization, the STUDIO_SESSION_ID_REQUIRED gate (code and
verbatim text), unknown-profile binding as null, the leading studio
prompt with RULE PRECEDENCE and forced ASK->implement override, the
9-tool studio toolset with foreign tools rejected, and the ask-mode gate
bypass for the editor profile. Live run repeated the studio vs tline
surface split over HTTP. Suite: 75/75 green excluding the desk_flow env
flake (svc_flow/misc_flow event waits now 90 s to absorb suite load).

Slice 86 (capability-derived RUNTIME line) evidence: fixture test renders
tline, chrome-extension and studio prompts and asserts the capability
line per surface (studio: all disabled) plus the TS shell-disabled
notice only on the studio surface. Live run repeated the three surfaces
over HTTP. Suite: 76/76 green excluding the desk_flow env flake.

Slice 87 (domain-scoped prompt) evidence: fixture test drives writing,
engineering, research, casual and explicit no-execution turns and
asserts that only the engineering-only mandate lines are stripped for
the non-programming domains (identity, safety and batch rules stay).
Live run repeated writing/engineering/casual turns over HTTP. Suite:
77/77 green excluding the desk_flow env flake.

Slice 88 (per-role subagent RUNTIME line) evidence: fixture test invokes
the built-in researcher and coder and asserts each nested prompt carries
its own capability line (researcher shell/write/subagents disabled,
network enabled; coder shell/write/network enabled) plus the matching
shell-disabled notice, never the parent all-enabled line. Live run
repeated both roles over HTTP. Suite: 78/78 green excluding the
desk_flow env flake (team_coordination_flow wait now 90 s).

Slice 89 (modularization stage 1) evidence: assistant-domain routing moved
to `prompt_domain.rs` and capability derivation/nested-line replacement
to `prompt_capability.rs`, each self-registering its Rune natives; host.rs
imports the shared items. Focused tests and the full suite prove no
behavior change (78/78 green excluding desk_flow), and the live prompt
proof is unchanged.

Slice 90 (modularization stage 2) evidence: `background_logs.rs` (398
lines) and `time_context.rs` (197 lines) now own the log service and the
time-context state/formatting, with host accessors for the session zone
and snapshot maps; chrome/studio surface natives registered from their
own modules. host.rs drops ~550 lines. Focused 4/4 and the full suite
(78/78, desk_flow excluded) prove no behavior change.

Slice 91 (modularization stage 3) evidence: the process/port family moved
to `process_tools.rs` (inspect_port, find_process, free_port impls and
port helpers), with the permission-gated wrappers still in the host.
Focused `process_flow`, the full suite (78/78, desk_flow excluded) and a
live run (occupied-port inspection, bun process search, idle-port free)
prove no behavior change.

Slice 92 (modularization stage 3, git family) evidence: `git_action` and
`git_worktree` executors moved to `git_tools.rs`, with shared
action-suggestion/error formatting in `action_errors.rs`; the host
exposes the pub(crate) permission/path helpers. Focused
`git_worktree_flow`, the full suite (78/78, desk_flow excluded) and a
live run (status/log/worktree lifecycle + unknown-action suggestion over
HTTP) prove no behavior change.

Slice 93 (modularization stage 3, web family) evidence: `fetch_url`,
`web_search` and `search_journal` executors plus their HTML/DDG parsers
moved to `web_tools.rs`; transport helpers are now pub(crate) in the
host. Focused `web_search_flow`, the full suite (78/78, desk_flow
excluded) and a live run (local page fetch with script stripping and a
DDG-fixture search) prove no behavior change.

Slice 94 (modularization stage 3, document family) evidence: `read_document`
and `office_cli` executors plus ZIP/XML docx/xlsx extraction moved to
`document_tools.rs`; PDF authoring stays in the host on the shared
helpers. Focused document/PDF tests, the full suite (78/78, desk_flow
excluded) and a live run (text read, minimal docx read, officecli-missing
message) prove no behavior change.

Slice 95 (modularization stage 3, studio family) evidence: the
studio/motion project store and executors moved to `studio_tools.rs`;
host service/time helpers are pub(crate). Focused `studio_flow`, the
full suite (78/78, desk_flow excluded; one shared-memory load flake
passed focused and on rerun) and a live run (seeded project list/inspect,
desktop focus, generate validation) prove no behavior change.

Slice 96 (modularization stage 3, media family) evidence: media
inspect/capabilities/plan/transform/convert/batch executors and probe
helpers moved to `media_tools.rs` (~2,800 lines), on host pub(crate)
PDF/path helpers. Focused `media_tools_flow`, the full suite (78/78,
desk_flow excluded) and a live run (8x6 PNG inspect, ffmpeg
capabilities, resize output) prove no behavior change.

Slice 97 (modularization stage 3, desktop family) evidence: the
`desktop_ui` executor plus window discovery/UIA/capture/dispatch helpers
moved to `desktop_tools.rs` (~1,750 lines) with pub(crate) session
stores for the host tests. The full suite (78/78, desk_flow excluded)
and a live read-only run (probe, list_windows, list_monitors, unknown
command and raw-coordinate guards) prove no behavior change.

Slice 98 (modularization stage 3, services family) evidence: `svc_*`
inspection/validation/watchdog helpers and the `manage_services`
executor moved to `service_tools.rs` (~2,200 lines), with host
pub(crate) supervisor helpers and an mcp session-count accessor.
Focused `svc_flow`, the full suite (78/78, desk_flow excluded) and a
live read-only run (inventory/profile/doctor/unknown-target) prove no
behavior change.

Slice 99 (modularization stage 3, team family) evidence: the teams.db
store and team_* executors moved to `team_tools.rs` (~2,980 lines) with
host pub(crate) accessors for session-team binding and path/config
helpers. Focused `team_coordination_flow`, the full suite (78/78,
desk_flow excluded) and a live lifecycle run (create/add/status/message/
close over HTTP) prove no behavior change.

Slice 100 (modularization stage 3, rmemory family) evidence: the
slice-local RMemory store and all rmemory_* executors moved to
`rmemory_tools.rs` (~4,700 lines across two spans) on host pub(crate)
ISO/selfdev/path helpers. Focused rmemory tests, the full suite (78/78,
desk_flow excluded) and a live run (save, lexical search, stats, status
over HTTP) prove no behavior change.

Slice 101 (modularization stage 3, cli_bridge family) evidence: CLI
detection/profiles/delegate jobs and interactive sessions moved to
`cli_bridge_tools.rs` (~2,800 lines) on host pub(crate) process helpers.
Focused `cli_flow`, the full suite (78/78, desk_flow excluded) and a
live read-only run (list, profile.list, unknown action) prove no
behavior change.

Slice 102 (modularization stage 3, PDF family) evidence: the PDF parser
core and all pdf_* executors moved to `pdf_tools.rs` (~5,700 lines);
interleaved browser/selfdev items returned to the host. All five PDF
fixture suites, the full suite (78/78, desk_flow excluded) and a live
run (inspect/extract/verify on a generated PDF over HTTP) prove no
behavior change.

Slice 103 (modularization stage 3, selfdev family) evidence: the lesson
store, injection block and selfdev_review/synthesize_skill executors
moved to `selfdev_tools.rs` (~1,900 lines) on host pub(crate) helpers.
Focused `selfdev_tools_flow`, the full suite (78/78, desk_flow excluded)
and a live run (lesson list, skill synthesis over HTTP) prove no
behavior change.

Slice 104 (modularization stage 3, browser CDP family) evidence: the
managed-CDP core (client, page actions, frames, coordinator, recorder,
terminal, archive) moved to `browser_tools.rs` (~14,500 lines);
HostState dialog/snapshot/cursor fields are pub(crate). Focused CDP
suites (tools/coord/archive/extras), the full suite (78/78, desk_flow
excluded) and a live read-only run (runtime status, absent-bridge tabs,
closed-port error) prove no behavior change.

Slice 105 (modularization stage 3, browser remainder) evidence: Chrome
profile/process tools, Playwright screenshot, extension-bridge stubs,
macros, vision helpers/executor, vision_to_code, screenshot, bookmarks
and stop-runtime moved into `browser_tools.rs`. Focused chrome/playwright
tests, the full suite (78/78, desk_flow excluded) and a live read-only
run (running Chrome, profiles, extension status, vision status) prove
no behavior change.

Slice 106 (modularization stage 3, file/shell family) evidence: the
execute_tool arms for run_command/read/write/replace/multi-replace/
ripgrep/grep/list/glob became standalone executors in `file_tools.rs`,
together with apply_patch and its TextEdit helpers; interleaved
single-line arms stayed in the host dispatch. Focused tests, the full
suite (78/78, desk_flow excluded) and a live run (read/write/run/search
over HTTP) prove no behavior change.

Slice 107 (modularization stage 3, tool catalog) evidence: static tool
schemas, permission descriptions, catalog/describe text and subagent
role tables moved to `tool_schemas.rs` (~4,100 lines across three
spans); shell-policy helpers stay in the host. Focused tests, the full
suite (78/78, desk_flow excluded) and a live run (list_tools/describe_tool
over HTTP) prove no behavior change.

Slice 108 (test module extraction) evidence: the 15,067-line
`#[cfg(test)]` module moved verbatim to `host_tests.rs` via
`#[path = "host_tests.rs"] mod tests;`, halving production `host.rs`
(31,661 -> 16,594 lines). `cargo check --tests` is clean and the full
suite stays 78/78 green (desk_flow excluded); production code is
unchanged aside from the module declaration.

Slice 109 (modularization stage 3, plugin family) evidence: manifest
parse/trust/provenance and the scaffold/validate/test/diff/enable
executors moved to `plugin_tools.rs` (~2,300 lines). Focused
`plugin_flow`, the full suite (78/78, desk_flow excluded; one
shared-memory load flake passed on rerun) and a live run (scaffold +
validate over HTTP) prove no behavior change.

Slice 110 (modularization stage 3, skills family) evidence: skill scan,
get_skills/use_skill and switch_mode moved to `skill_tools.rs`, with
session mode writes through a host accessor. Focused skills/mode tests,
the full suite (78/78, desk_flow excluded) and a live run (seeded skill
list/activate, mode switch over HTTP) prove no behavior change.

Slice 111 (workspace split stage 4a) evidence: `apps/superagent-core` is
now a Cargo workspace — `crates/sa-core` (lib with all current modules)
and `crates/sa-bin` (thin HTTP binary). Profiles live in the workspace
root; the binary still lands in the same target dir. Workspace check
and the full suite (78/78, desk_flow excluded) pass, and the binary
boots and answers /api/ping.

Slice 112 (modularization stage 3, shared/locks/brain family) evidence:
the shared-memory store, lock store/executors, brain/context prompt
sections and present_plan moved to `shared_tools.rs` (~2,070 lines)
with their own Rune registrar. Focused lock/pinned/context/prompt
tests, the full suite (78/78, desk_flow excluded; one shared-memory
load flake passed on rerun) and a live run (save/read shared memory,
lock stats over HTTP) prove no behavior change.

Slice 113 (modularization stage 3, background family) evidence: BgProc,
spawn/poll/log resolution, tool-archive reads and the background
management/kill/view executors moved to `bg_tools.rs` (~1,500 lines);
shared hidden-process helpers are re-exported from the host. Focused
background tests, the full suite (78/78, desk_flow excluded) and a live
run (real background echo process start/tail/list over HTTP) prove no
behavior change.

Slice 114 (modularization stage 3, MCP family) evidence: MCP metrics/
session helpers and the stdio JSON-RPC transport plus manage/list/call
executors moved to `mcp_tools.rs` (~1,500 lines across two spans; tray
helpers between them stayed in the host). Focused MCP tests, the full
suite (78/78, desk_flow excluded; one shared-memory load flake passed
on rerun) and a live run against a bun stub MCP server prove no
behavior change.

Slice 115 (modularization stage 3, tray/core lifecycle family) evidence:
tray resolution/status and the supervised-core lifecycle client moved
to `lifecycle_tools.rs` (~1,400 lines across two spans), re-exported
from the host for service_tools. Focused tray/svc tests, the full suite
(78/78, desk_flow excluded) and a live read-only run (tray status, core
status, unknown action over HTTP) prove no behavior change.

Slice 116 (modularization stage 3, lan/android family) evidence: LAN
discovery/gates, parent-approval/SSH gates and android_cli moved to
`lan_tools.rs` (~530 lines). Focused misc/plan tests, the full suite
(78/78, desk_flow excluded; load flakes passed on rerun) and a live
read-only run (LAN discover/list, approval denial over HTTP) prove no
behavior change.

Slice 117 (modularization stage 3, subagent management family) evidence:
define/invoke/manage/send_message executors and nested prompt assembly
moved to `subagent_tools.rs` (~440 lines) on host pub(crate) turn
runner and state types. Focused subagent/team tests, the full suite
(78/78, desk_flow excluded) and a live run (built-in researcher/coder
invocations over HTTP) prove no behavior change.

Slice 118 (modularization stage 3, history/pinned family) evidence:
session inspection, history FTS search and pinned-knowledge
search/load moved to `history_tools.rs` (~590 lines). Focused
pinned/session tests, the full suite (78/78, desk_flow excluded) and a
live run (inspect current session, history search, pinned search over
HTTP) prove no behavior change.

Slice 119 (modularization stage 3, provider transport family) evidence:
the provider turn loop, OpenAI/Anthropic/Gemini HTTP+SSE transport,
TLS/chunked decoding and usage parsing moved to `provider.rs`
(~1,200 lines across two spans). Focused anthropic/gemini tests, the
full suite (78/78, desk_flow excluded) and a live run (Anthropic
Messages stub with tool relay over HTTP) prove no behavior change.

Slice 120 (modularization stage 3, compaction family) evidence:
thresholds, checkpoint building, heuristic/provider summarization,
tool-output archival and history loading moved to `compaction.rs`
(~1,250 lines), re-exported from the host. Focused compaction tests,
the full suite (78/78, desk_flow excluded; load flake passed on
rerun) and a live run (seeded oversized history -> provider summary +
compaction_events row over HTTP) prove no behavior change.

Slice 121 (modularization stage 3, policy/permission family) evidence:
yolo mode, file/shell policy, protected-path checks, permission
prompts, globbing and tool-schema filtering moved to `policy.rs`
(~530 lines), re-exported from the host. Focused policy/permission
tests, the full suite (78/78, desk_flow excluded) and a live run
(no-yolo profile: silent read allow, write prompt -> approve -> file
written over HTTP) prove no behavior change.

Slice 122 (modularization stage 3, http/schedule family) evidence:
redirect resolution, the HTTP GET client and the schedule tool moved
to `http_schedule.rs` (~260 lines). Focused schedule test, the full
suite (78/78, desk_flow excluded; load flake passed on rerun) and a
live run (waiting/background timers and the missing-duration error
over HTTP) prove no behavior change.

Slice 123 (modularization stage 3, journal/turn family) evidence:
journal insert/broadcast/subscribe/replay, turn queues and durable
persistence moved to `turn_journal.rs` (~550 lines), re-exported
from the host (public re-export for the bin SSE entry points).
Focused journal/stream/session tests, the full suite (78/78,
desk_flow excluded) and a live run (SSE turn, then lastEventId=0
replay of journal frames over HTTP) prove no behavior change.

Slice 124 (modularization stage 3, process helpers family) evidence:
process details/protection, taskkill/tree termination and the gated
kill/free-port wrappers moved to `proc_helpers.rs` (~290 lines),
re-exported from the host. Focused process test, the full suite
(78/78, desk_flow excluded) and a live read-only run (inspect busy
port, find_process, bad-port error over HTTP) prove no behavior change.

Slice 125 (modularization stage 3, exec helpers family) evidence:
path resolution, argv/shell running and workspace search moved to
`exec_helpers.rs` (~140 lines), re-exported from the host. Focused
search test, the full suite (78/78, desk_flow excluded; load flake
passed on rerun) and a live run (grep marker hit; bash echo relayed
over HTTP) prove no behavior change.

Slice 126 (modularization stage 3, misc tail family) evidence:
model-config loading, path/iso/sha helpers, plugin consts and the
remote-service/muse readiness probes moved to `misc_tools.rs`
(~370 lines), re-exported from the host. Focused plugin/misc tests,
the full suite (78/78, desk_flow excluded) and a live read-only run
(status + readiness probes over HTTP) prove no behavior change.

Slice 127 (modularization stage 3, Rune natives family) evidence:
all sa_* natives and the Rune module registration moved to
`rune_natives.rs` (~1,450 lines), re-exported from the host; host.rs
is now ~1,300 lines (config/state, schemas, engine, dispatch hub).
Focused chat/permission tests, the full suite (78/78, desk_flow
excluded) and a live run (plain + tool turns through the native
surface over HTTP) prove no behavior change.

Slice 128 (modularization stage 3, dispatch hub) evidence:
`execute_tool` moved to `dispatch.rs` (~355 lines) with its own
executor imports, re-exported from the host. Focused misc/chat
tests, the full suite (78/78, desk_flow excluded; load flake passed
on rerun) and a live run (unknown-tool error + grep alias over
HTTP) prove no behavior change. host.rs is now ~870 lines.

Slice 129 (stage 4b assessment + full release verification) evidence:
the measured module graph (44 modules; provider<->dispatch<->families
cycle via run_provider_turn_inner/execute_tool, heavy host-kernel
coupling) makes per-family crates infeasible without dependency
inversion, so the single sa-core lib crate with module-per-family
boundaries is retained. Full --release (LTO) build: 24.34 MB
(<= 50 MB gate); release binary smoke (plain + tool turns over
HTTP) passes.

Slice 130 (extended soak on the full-release binary) evidence:
60 alternating plain/tool turns against the --release binary all
completed (134 s); Working Set sampled every 10 s stayed flat at
21-25 MB (idle 21.3 MB) vs the ~136 MB TS Core idle baseline.

Slice 131 (multi-session soak) evidence: 6 simultaneous sessions
ran 5 interleaved plain/tool rounds each on the --release binary:
30/30 turns completed, Working Set ~22 MB, per-session journal/SSE
isolation intact.

Slice 132 (host import cleanup) evidence: ~190 unused-import names
pruned from host.rs (869 -> ~730 lines, zero unused-import warnings;
test-only names moved to a #[cfg(test)] block). Full suite 78/78
(desk_flow excluded) and a live smoke prove no behavior change.

Slice 133 (tray flip completion) evidence: tray GUI prefers the
native Core (SUPERAGENT_CORE_BIN / sibling superagent-core.exe)
before legacy TS paths; install script builds (--build) and stages
the Core in ~/.superagent-r/bin. Native POST /api/shutdown added
(auth-gated, TS-identical body, exit after 500 ms grace) — verified
tray-style over raw socket (200 + port freed). Launcher E2E: sibling
native and env override both spawn the native Core.

Slice 134 (TS serving severance) evidence: cli.tsx core-boot,
cliMain embedded 7888 server, and cloudflareTunnel now spawn the
native Core via nativeCoreSpawn.ts; registerCliAgent removed;
settings reads sessions over native HTTP. bun run build green.

Slice 135 (TS serving deletion) evidence: src/server.ts and
src/serverRoutes.ts deleted (+21 route test files); bun run build
green; flipped tray + staged native Core promoted into
~/.superagent-r/bin by postbuild auto-install.

Slice 142 (native MCP stdio server) evidence: new superagent-mcp
binary (Rune mcp.rn protocol + sa-core mcp_server host executing via
the shared dispatch). Catalog generated from the TS surface (257
definitions); tools/list parity 250 visible tools name-exact incl.
disabled filtering and annotation/_meta replication. Live stdio
proof: initialize, tools/list, read/write/exec/list_active calls,
gateway search/describe/execute, resources/prompts, ping, -32601.

Slice 143 (native tunnel anchor + manifest v2) evidence: new
mcp-tunnel-anchor binary (lease, probe incl. Windows birth check,
control routes status/shutdown/detach/plan/activate, ingress proxy,
quick-tunnel spawn, named/profile verification, observer). Live:
start-named lease + status (degraded/NAMED_CONNECTOR_UNVERIFIED) +
plan refusal + authenticated shutdown with lease cleanup. Build
script emits manifest v2 (native anchor exe + Bun owner js,
SHA-256 pinned); tray verifier accepts v1/v2; bundle tests 5/5.

Slice 144 (native MCP owner gateway) evidence: superagent-core
--mcp-owner serves /_internal/owner/* control routes and streamable
/mcp (bearer auth, sessions, safe-only gate, gateway exposure)
executing via shared dispatch. Live: status/lease/token, 401
challenge, initialize+session, tools/list 250, read_file call,
dangerous gate, drain 503, stop+exit+lease cleanup.

Slice 145 (native named-owner launcher) evidence: mcp-named-owner
binary ports the launcher entry (profile verify, anchor
probe/plan/activate, TS tunnel-owner child via stdio-line IPC
fallback, attestation, verified attach JSON) and manifest v3
(native anchor + native owner exes, SHA-256 pinned). Live full
lifecycle: anchor start-named -> owner verified attach -> drain ->
detach -> stop -> anchor shutdown. Bundle tests 5/5, tray check
clean.

Slice 146 (native OAuth gateway) evidence: durable HMAC OAuth store
(DPAPI/raw-test keys), discovery/register/authorize/token routes,
PKCE, refresh rotation, bootstrap rotate, scope-gated tools/list
and calls. Live: full OAuth flow + restart persistence; 26 checks.

Slice 147 (native owner spawn) evidence: mcp-named-owner now spawns
superagent-core --mcp-owner (oauth) directly; verified attach
lifecycle against the native anchor incl. drain/detach/stop/shutdown.
Manifest v3 regenerated (both exes), bundle tests 5/5.

Slice 148 (native ACP server) evidence: `superagent-acp` bin (Rust
host `acp_server.rs` + Rune `apps/superagent-acp/src/acp.rn`) serves
ACP over stdio and HTTP/SSE, executing turns against a live native
Core. Live: initialize/session/prompt/goal/cancel semantics and the
HTTP adapter verified end-to-end (17 checks); TS CLI `--acp`
delegates to the native binary with TS fallback.

Slice 149 (native daemon job CLI) evidence: `superagent-daemon`
bin + `daemon_jobs.rs` host (cron port, atomic jobs store with
backup recovery, TS-identical status/list/add/top/remove output).
Live: 21 checks incl. legacy-file interop and TS CLI delegation.
Scheduler execution (start/run/runs) remains the next tranche.

Slice 150 (native daemon scheduler) evidence: `daemon_exec.rs`
ports executeJob/tick + daemon_runs ledger (identical DDL),
headless Core execution with allowlist permissions, runs/
inspect-run with redaction, and full TS CLI delegation.
Live: 23 checks incl. TS-hash project_id parity and tick run.

Slice 151 (CLI --mcp delegation) evidence: TS CLI spawns the
native superagent-mcp binary (SUPERAGENT_MCP_BIN > staged > dev)
with TS fallback; install script stages superagent-mcp.exe.
Live: initialize/tools-list(250)/read/write calls through
bun src/cli.tsx --mcp all pass.

Slice 152 (CLI tunnel native owner) evidence: `mcp tunnel start
--anchor-port` spawns superagent-core --mcp-owner with lease
poll + identity verify + anchor plan/activate (TS fork fallback).
Also fixes run_hidden/run_hidden_full stdout-drain deadlock that
broke netstat listener checks on busy hosts. Live: CLI start/stop
against native anchor, owner pid is superagent-core.exe.

Slice 153 (TUI thin-client delegation) evidence: default TTY
launch hands off to the native attach client after trust
(SUPERAGENT_TUI_NATIVE=0 keeps Ink); attach lazy-inits its
session on first message (bug fix). Live PTY proof via
node-pty/ConPTY: banner on staging endpoint + chat reply.

Slice 154 (NSIS packaging) evidence: standalone Tauri installer
embeds all seven native release binaries beside the tray exe;
build-standalone-windows.ts prebuilds them fail-fast. Live:
80.33 MiB installer silent-installed, binaries verified + run,
clean uninstall.

Slice 155 (CLI quick-tunnel native owner) evidence: `mcp tunnel
start` (no anchor) spawns superagent-core --mcp-owner owning its
cloudflared quick tunnel; parent reads URL from native state.
Live: trycloudflare URL + native pid + clean stop. OpenAI path
remains TS fork.

Slice 156 (native pipe mode) evidence: non-TTY cliMain drives
turns over HTTP+SSE to the native Core with TS event formatting
and permission policies; TS Agent fallback preserved. Live:
one-shot + tool_call + readline round-trips through stub provider.

Slice 157 (tray first-run staging) evidence: tray mirrors
sibling native binaries into <config_dir>/bin on every launch
(before single-instance forwarding), so packaged installs
self-stage for CLI resolvers. Live: isolated-config launch
staged core/daemon/anchor with matching sizes.

Slice 158 (native daemon sweep) evidence: system-memory-
retention-sweep executes natively (export -> preview -> CAS
expire + history dry-run) instead of failing closed. Live:
seeded temporary row expired, durable/quarantined preserved.

Slice 159 (daemon pinned skill) evidence: resolve_pinned_skill
ports the TS candidate gates (integrity/status/approval/
evaluation/replay/active-file) and injects validated content
into the execution prompt. Live: seeded candidate executes,
unknown version refused pre-provider.

Slice 160 (daemon lock guard) evidence: write-capable daemon
jobs fail closed with DAEMON_FILE_LOCK_CONTENTION while active
file locks exist for the project; expired locks release the job.
Live: contention error then success after lock expiry, ledger-verified.

Slice 161 (daemon notifyGateway) evidence: native delivery via
telegram/discord/slack adapters with TS lifecycle semantics on
the ledger row. Live: discord webhook delivered, telegram bogus
token failed-not-fatal, disabled/opt-out states recorded.

Slice 162 (cooperative abort) evidence: POST /api/abort flags
the session; provider loop settles turns cancelled between
rounds/tools and pending prompts resolve denied. ACP
session/cancel now drives Core abort end-to-end. Live: direct
abort + ACP cancel both settle DB turns cancelled.

Slice 163 (native OpenAI tunnel owner) evidence: gateway
--mcp-skip-tunnel serves /mcp locally; CLI openai starts spawn
the native gateway and drive tunnel-client against it, falling
back cleanly with no orphan owner. Live: skip-tunnel initialize
+ credential-failure cleanup verified (registration itself is
credential-gated).

Slice 164 (TTY initial-prompt delegation) evidence: attach
--prompt flag + cliMain forwarding; PTY proof shows argv
prompt echoed and answered by the native attach UI. Setup
wizard and SSH launches remain Ink-only.

Slice 165 (final verification) evidence: full native suite
78/78 (desk_flow skipped), attach tests 6/6, bundle tests 5/5,
tray check clean, TS build green. All inventoried surfaces have
native Rune+Rust paths with live proof; residuals at that point
were Ink setup/SSH fallbacks and credential-gated OpenAI
registration. Superseded in part by slices 171/174/176-177:
setup wizard, skill replay, and SSH workspace launches now
have native Rune+Rust paths; TS remains only as fallback/
opt-out (plus the wizard OAuth browser flow).

Slice 166 (daemon skill metrics) evidence: pinned executions
persist TS-identical skill-stats.json (versioned counters,
background mode, run taskIds) after ledger finalize. Live:
success + timeout outcomes recorded; refusals record nothing.

Slice 167 (skill learning bridge) evidence: two consecutive
pinned failures create one quarantined advisory memory with
evidence run ids; further failures are idempotent. Live:
timeout jobs trigger advisory creation exactly once.

Slice 168 (external lifecycle tick) evidence: daemon start now
refreshes expired worker leases and schedules due workflow
runs in the shared external-lifecycle store (locked, atomic).
Live: seeded store transitions verified after tick.

Slice 169 (skill feedback bridge) evidence: native feedback
recording (versioned counters + read-back ids) and quarantined
negative-feedback advisory citing only the feedback id; TS CLI
`skill feedback` delegates to the daemon binary. Live: negative
+created, duplicate-safe, positive via CLI, unknown refused.

Slice 170 (CDP wake dispatch) evidence: daemon tick dispatches
wake notifications via the delegate bridge WS (hello auth,
list_tabs idle check, durable nudge reservation, send_message,
confirmed settle). Live: stub extension bridge observed the
exact protocol flow and persisted confirmed nudge.

Slice 171 (setup wizard) evidence: native superagent-wizard
(Rune flow + host upsert) writes TS-identical model-config
provider+activation; CLI setup/startup delegation wired.
Live: scripted save/merge/OAuth-refusal + PTY delegation banner.

Slice 172 (skill lifecycle) evidence: native daemon
skill-evaluate/skill-compare/skill-revise with TS-identical
records/seals and selfdev evidence verification; TS CLI
delegates natively-first. Live: TS-seeded candidates ->
native evaluate passed + TS seal readback, compare parity
(5 regressions), revise + TS interop, CLI delegation.

Slice 173 (skill lifecycle tranche 2) evidence: native
daemon skill-candidates/promote/rollback/disable/retire
with TTY exact-match confirmation and TS-identical gates.
Live PTY: promote->active, rollback->supersede, disable,
retire, cancel/no-TTY refusals, TS seal readbacks.

Slice 174 (skill replay) evidence: native sandbox engine
+ provider-loop executor restricted to the 5 replay tools.
Live vs scripted stub provider: passed replay with
json/js/ts syntax postconditions, TS seal readback,
negative/invalid fixture handling, sandbox cleanup.

Slice 175 (size trim) evidence: opt-level="s" release
profiles; core 20.25 MB, mcp 19.48, acp 19.20, wizard
18.99, daemon 4.92 MB (all <=25 MB). Bundle manifest
regenerated 5/5; tray staging installs trimmed binaries.

Slice 176 (SSH workspace) evidence: native parseSshTarget
+ OpenSSH-subprocess proxy with boundary enforcement;
tool routing for read/write/run/list/glob/grep and
transfer_ssh_file; cliMain --workspace-ssh delegates to
native attach. Live vs paramiko server (WSL bash exec):
init/read/write/run/boundary/list/transfer + PTY banner.
Also fixes Windows accepted-socket nonblocking race.

Slice 177 (SSH patch tools) evidence: replace_file_content,
multi_replace_file_content and apply_patch over SSH
workspaces via proxy read_bytes/write_bytes/delete_file,
reusing local apply logic. Live proof edits remote files
through Core chat + stub provider (diff/create/delete ok).

Slice 179 (shell delete guard) evidence: native
shell_delete_guard.rs ports TS shellDeleteGuard +
pathContainment (rm/Remove-Item/rmdir/robocopy classifier,
glob base, canonicalized containment incl. .git/gitdir/
commondir/volume root, JSONL audit). run_command (with TS
cwd arg now honored) and run_background_process block
dangerous recursive deletes pre-execution while SSH skips
local guard. Live Core chat proof: root/./.git/cwd-ancestor
and background commands blocked with marker intact, dist
delete allowed, dynamic target audited, 8/8 unit tests, full
native suite 86/86 (487s; flaky cdp_coord_flow passed on rerun);
release 3m18s core 21.99 MB, manifest regenerated, bundle tests
7/7, staged (production mcp exe locked/untouched).

Slice 178 (build speed) evidence: release profile now
lto=false + codegen-units=16 (core + attach); clean
core release 600s -> 308s, touch rebuild 165s, binaries
under 50 MB gate (core 21.96 MB); manifest regenerated,
bundle 5/5, staging installed, lib tests 79/79.
