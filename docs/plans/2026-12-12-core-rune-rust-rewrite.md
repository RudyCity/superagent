# Core Rewrite — Rune Logic + Rust Host (Multi-Session Handoff Artifact)

Skill: `r-rewrite`. Branch: `rewrite/core-rust-rune`.
Worktree: `superagent-core-rune`. Backup bundle: `~/git-backups/superagent-20261212-191952.bundle`
(verified ok, 124.5 MB, taken before this branch was created).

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

- **U1** Shape/status of TS Core responses for unknown routes (404 body?).
  Slice 1 returns `{error:"not found"}`; parity claim excludes unknown routes.
- **U2** Whether `GET /api/ping` is behind auth middleware in TS. Slice 1
  leaves ping unauthenticated (health semantics); sessions require auth.
- **U3** TS behavior when no token file exists at boot (Core generates one at
  startup). Slice 1: host generates + writes `server-info-<port>.json` if
  absent; script allows requests when no expected token is readable.
- **U4** Case sensitivity of workspace subpath matching (TS lowercases only on
  win32). Slice 1 lowercases always; parity claim is win32-scoped.
- **U5** `ssh://` / `chain:` workspace identifier branches of
  `normalizeAndCheckSubpath` are not ported in slice 1 (local paths only).
- **U6** `dbScanLimit=1000` truncation interaction: >1000 newer sessions can
  hide older workspace sessions. Ported faithfully (same SQL LIMIT).
- **U7** Provider streaming, tool execution, MCP ownership, SSE replay
  semantics — future slices, each with its own characterization capture.
- **U8** `attachVisualBlocks` (chart/card/diagram extraction) is not ported;
  slice-2 messages never carry `blocks`. Parity claims exclude visual-block
  content.
- **U9** `/api/history` active-session fallback (in-memory newer messages)
  starts at slice 4 when chat sessions exist in the host.
- **U10** Search route's `lastActiveWorkspace` fallback (parts of TS state)
  is not ported; slice filters only by header/`?workspace`.
- **U11** TS `GET /api/config` has a write side effect
  (`syncPresetsToModelConfig()` + CLI-preset merge in `mergePresets`). Slice 3
  is read-only over config-file presets; live parity held on this install
  (37=37), but installs with un-materialized CLI presets will differ until
  slice 4+ ports preset sync.
- **U12** Live-agent preset resolution (`currentAgentPreset` /
  session-scoped presets) is not ported; active id/provider derive from the
  config file only.
- **U13** Corrupt/missing `model-config.json` recovery dance (backup +
  provider recovery in `loadModelConfig`) is not ported; slice serves
  defaults over an empty config.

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
System-level targets T1/T2/T5 are judged at S7 cutover.

## Cutover (Phase 6) - deletions, dead-ref sweep result, data migration evidence

Not started. No deletions on `main` until S7.

## Status - IN PROGRESS (phase N owner) | SHIP | REVERTED | BLOCKED(reason)

**IN PROGRESS — Phase 4, Slice 3 DONE (config read incl. enc:v1 decryption,
live parity vs TS Core proven on the real 43-provider config); next slice S4
(chat skeleton: init/chat/SSE + one streamed provider).**
U1–U13 open by name; parity claims exclude them.
