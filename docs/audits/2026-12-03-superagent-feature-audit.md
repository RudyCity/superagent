# SuperAgent full-feature audit — 2026-12-03

- **Scope**: whole SuperAgent feature surface in this workspace: agent loop + context, tool
  registry/toolsets, HTTP server and routes, permissions/YOLO, config/storage/CLI commands, MCP
  registry + Core runtime ownership, Chrome extension contract, build/test health.
- **Method**: six parallel read-only audit lanes (one per surface) plus a rule-compliance sweep,
  then independent spot-verification of every finding that a change was made against. No
  production service was started or signalled; the pre-existing dirty working tree from the
  concurrent sidepanel agent was treated as read-only.
- **Verdict**: the architecture is coherent and the guard rails that exist (central `/api` bearer
  gate, timing-safe token compare, scoped YOLO roots, MCP classification map, JSON-only model
  config) are real. The audit still found **exploitable permission-escalation paths**, an
  **unauthenticated Core crash**, and several **silent-failure contracts**. High-severity items
  that could be fixed surgically in files untouched by the concurrent agent are fixed in this
  pass; the rest are recorded below with evidence.

> Note on "rune audit": no tool, script, skill or binary named `rune` exists in this repository,
> on `PATH`, or in the DSH profile. The audit was therefore run as a rule-driven
> (`.agents/AGENTS.md` + mandated skills) audit of the entire feature surface.

## Coverage

| Lane | Surface | Evidence produced |
|---|---|---|
| Agent loop & context | `agent.ts`, `agent/*`, `context/**`, subagent tools/state, prompts | 9 findings |
| Tool registry | `src/core/tools/**` (138 files), `toolsets.ts`, aliases, discovery | 157 tools counted, 8 findings |
| HTTP API | `server.ts`, `serverRoutes.ts` (7,007 lines), device tunnel | ~197 route patterns, 219 branches, 8 findings |
| Permissions & YOLO | `permissions.ts`, `registeredFileToolGate.ts` | 6 findings |
| Config, storage, CLI | `config/**`, `storage/historyDb.ts`, `commands/**`, startup path | 10 findings |
| MCP & runtime | `mcp/**` (87 files), `runtime/**` (128), `delegate/**` | 258 MCP tools, 7 findings |

## Verified findings

Severity is the exploit impact, not the size of the fix. "Fixed" means changed and regression-tested
in this pass; "Recorded" means evidence is in the file:line below and the fix is queued.

### Critical / High

| ID | Sev | Area | Finding | Evidence |
|---|---|---|---|---|
| P-01 | **High** | Permissions | Windows absolute paths written with forward slashes or UNC are invisible to the scoped-YOLO and out-of-bounds checks, so `C:/Users/…/.ssh/id_rsa` is auto-approved inside a project root. | `permissions.ts:544`, `permissions.ts:1087` — `[a-zA-Z]:\\` only |
| P-02 | **High** | Permissions | Every path under `~/.superagent-r` is auto-allowed except `model-config.json`. `yolo-mode.json` lives there, so a `write` tool call can persist `{"mode":"full"}` with no prompt and the next call runs Full YOLO (state is re-read per check). | `permissions.ts:486`, `:816`, `:820`, `:885` |
| P-03 | **High** | Permissions | Scoped-YOLO containment is lexical; there is no `realpath` in `checkToolCallWithinRoots`, so a junction/symlink inside the workspace escapes it. | `permissions.ts:1033` |
| S-01 | **High** | HTTP | `new URL()` on `req.headers.host` runs **outside** the route `try`; a request with `Host: a b` throws, and the global `unhandledRejection` handler calls `process.exit(1)` — one unauthenticated packet kills the Core. | `server.ts:886`, `server.ts:51-56`, `try` opens at `:1003` |
| S-02 | **High** | HTTP | Any installed Chrome extension (pattern `chrome-extension://[a-p]{32}`) can POST `/api/auth/extension-token` over loopback and receive the long-lived Core bearer; that origin is then permanently exempt from auth. Combined with S-03 this is extension-sandbox → native shell. | `serverRoutes.ts:674-686`, `serverSecurity.ts:39-46`, `:98` |
| S-03 | **High** | HTTP | Trusted workspace roots are API-writable: `POST /api/switch-workspace {"workspace":"C:\\"}` or `POST /api/config/trusted-directory` persists any path, and that list *is* the containment check. | `serverRoutes.ts:5952`, `:6238`; containment at `server.ts:250-259` |
| C-01 | **High** | Config | Corrupt-config recovery scans `.corrupt-*` only for settings/presets; the `.bak` of the last good write is ignored, so recovery falls back to `DEFAULT_CONFIG` and loses presets/providers. | `jsonConfig.ts:488-500` vs `.bak` written at `:638` |
| C-02 | **High** | Storage | Rolling backup copies a live WAL database without `wal_checkpoint`, so the `.db` copy can lag the WAL by arbitrary amounts and no checkpoint is captured. | `historyDb.ts:127`, `:1244` |
| A-01 | **High** | Agent loop | Runtime notices emitted for background subagent completion (`[SUBAGENT_COMPLETED]`, `[SUBAGENT_BLOCKED]`, `[ILLEGAL_OPERATION …]`) are dropped from the provider prompt because `isRuntimeNotice` does not match them; the parent never learns the worker finished. | `subagentTools.ts:900`, `:1147`; `MessageBuilder.ts:18-25`, `:463-469` |
| A-02 | **High** | Agent loop | `send_message(wait:true)` to a still-running subagent queues the message but reports the *previous* report as the outcome and clears `instance.agent`, orphaning a live worker from `manage_subagents kill`. | `subagentTools.ts:992`, `:1241-1256`; `agent.ts:620-627` |
| A-03 | **High** | Agent loop | Parent abort `signal` is accepted but never used by subagent tools, and an omitted `timeoutMs` returns `undefined`; stop does not stop an inline worker and a hung worker blocks the loop. | `subagentTools.ts:310`, `:817-821`, `:138-143` |
| T-01 | **High** | Tools | `send_message` is registered in four subagent toolsets, contradicting the explicit rule that only the primary agent may orchestrate. | `toolsets.ts:517`, `:568`, `:681`, `:698`; rule at `.agents/AGENTS.md:176` |
| M-01 | **High** | MCP | `--allow-dangerous` is never consulted by discovery: any static-bearer listener advertises all 157 dangerous tools (`allowDangerous` destructured then unused; gate is `authMode !== "oauth"`). Execution still needs an Execute grant, so this is exposure/contract drift, not RCE. | `superagentMcpServer.ts:594-596`, `:681`; `mcpHttpTransport.ts:69-73`, `:433` |

### Medium

| ID | Sev | Area | Finding | Evidence |
|---|---|---|---|---|
| P-04 | Med | Permissions | `superagent_exec_command` is certified by inspecting only `cwd`, never the command string; `$env:USERPROFILE` is absent from the home-directory regex. | `registeredFileToolGate.ts:787-792`; `permissions.ts:1066` |
| P-05 | Med | Permissions | `..` traversal check validates the resolved *cwd*, not the traversal target. | `permissions.ts:534-536` |
| P-06 | Med | Permissions | `.env` detection is anchored to end-of-command, so `cat .env && echo done`/`type .env > out.txt` slip through. | `permissions.ts:781`, `:805` |
| S-04 | Med | HTTP | The bearer is accepted from `?token=` on every route, not just SSE, so tokens leak into Referer/proxy logs. | `serverSecurity.ts:100-107` |
| S-05 | Med | HTTP | CORS reflects any `*.trycloudflare.com` origin, contradicting the module's own "a web page cannot reach this path" rationale. | `serverSecurity.ts:7`, `:20-23` |
| S-06 | Med | HTTP | Raw `err.message` (parser/absolute paths) returned as a 500 body; unguarded `JSON.parse` in several handlers. | `server.ts:1059`; `serverRoutes.ts:5132`, `:5943` |
| C-03 | Med | Config | Non-atomic `copyFileSync` fallback publishes in place, contradicting the lock-free read contract; no `fsync` before rename. | `jsonConfig.ts:641`, `:654`, `:160-170` |
| C-04 | Med | Config | Concurrent settings writes clobber each other: only `providers`/`presets` merge from disk, `settings` does not. | `jsonConfig.ts:693-698`, `:811-825` |
| C-05 | Med | Config | Lock eviction after a 5 s TTL can steal a live writer's lock; release unlinks without ownership check. | `jsonConfig.ts:65`, `:95`, `:144-147` |
| C-06 | Med | Config | Config dir/file, backups and `history.db` are created with default umask (0755/0644); secrets are 0600 but the rest is not. | `paths.ts:37-40`; `jsonConfig.ts:631` |
| C-07 | Med | Storage | FTS5 table is created but never backfilled, so pre-FTS transcripts are invisible to cross-session search. | `historyDb.ts:440`, `:447-459` |
| A-04 | Med | Agent loop | `define_subagent` with a built-in name silently discards the custom prompt and reports success. | `prompts.ts:385`; `subagentTools.ts:207-208` |
| A-05 | Med | Agent loop | Token accounting excludes the real system prompt and tool schemas, so compaction under-triggers. | `TokenTracker.ts:183-190`; `ContextManager.ts:138` |
| A-06 | Med | Agent loop | Role/type lookup returns the first match with no status filter, so it can resolve a dead instance. | `subagentTools.ts:155-160` |
| A-07 | Med | Agent loop | Tool authorization fails **open**: a catalog-resolution error skips the tier check and executes the global definition. | `permissions.ts:1489-1491` |
| T-02 | Med | Tools | Three Chrome tools are defined twice; the dead `chromeExtraTools.ts` copies fabricate success (`emptyFallback`). | `chromeExtraTools.ts:124/149/168` vs `chromeBrowserTools.ts:442`, `chromeAdvancedTools.ts:94/113` |
| T-03 | Med | Tools | Six tools are defined but imported nowhere (human takeover/stop runtime/selfdev review); 13 defined tools are in no toolset, including `unlock_file`/`resolve_lock_conflict`. | `chromeBrowserTools.ts:469-641`; `index.ts:288-348` |
| M-02 | Med | MCP | Three safe-classified tools persist or spawn: `superagent_get_workspace` (`execSync` git), `superagent_request_*_access` (`fs.writeFileSync`), `superagent_team_inbox` (SQLite cursor write). `superagent_web_search`/`fetch_url` are safe with `openWorldHint:false` and no host allowlist. | `workspaceStatusTools.ts:12`; `projectAccessRequestStore.ts:139`; `teamMcpTools.ts:486`; `networkTools.ts:162` |

### Low

| ID | Sev | Area | Finding | Evidence |
|---|---|---|---|---|
| P-07 | Low | Permissions | Takeover WebSocket proxy declares `isAuthorized` and never calls it; operator token remains the only gate. | `takeoverWebsocketProxy.ts:46`; `server.ts:1078` |
| C-08 | Low | Config | Session delete leaves `compaction_events` / `file_lock_events` rows orphaned. | `historyDb.ts:678-681` |
| C-09 | Low | Config | Motion settings read `process.env` fallbacks that duplicate JSON settings (JSON-only rule). | `motion/director/localVoiceover.ts:13-18`; `renderScheduler.ts:18`; `storageMaintenance.ts:35` |
| C-10 | Low | CLI | Exit codes are inconsistent (usage 2 vs 1, unhealthy 2). | `mcpCliHandler.ts:68/73`; `presetCliHandler.ts:81` |
| A-08 | Low | Agent loop | Listener notification loops are not per-listener isolated (one throw skips the rest). | `state.ts:275-277`, `:334-338` |
| A-09 | Low | Agent loop | `cleanupStaleInstances()` documents a `ttlMs` option but both loops compare against the module constant, so tests/callers cannot shorten retention. | `state.ts:588-599` |
| S-07 | Low | HTTP | Dead security parameter / duplicated host-origin idioms (12 variants) across the router. | `serverRoutes.ts` passim |

## Rule-compliance matrix

| Rule (`.agents/AGENTS.md`) | Result | Evidence |
|---|---|---|
| 1000-line file limit | **FAIL** | 39 source files over the limit; worst: `serverRoutes.ts` 7,007, `app.tsx` 3,599, `useKeyboardHandler.ts` 2,423, `chromeCdpTools.ts` 2,266, `fileEditTools.ts` 2,134 |
| JSON-only model/provider/settings | **FAIL (narrow)** | zero banned names; env fallbacks remain in `motion/director/localVoiceover.ts`, `renderScheduler.ts`, `storageMaintenance.ts`, and `CONTROL_PLANE_API_KEY` in `mcp/openaiTunnelClient.ts` |
| Tests live in `tests/` | PASS | 0 `*.test.ts` under `src/` |
| No static `toolsets`/`prompts` import in tool files | PASS | repo-wide grep, 0 hits |
| Subagent toolsets exclude orchestration tools | **FAIL** | `send_message` in 4 subagent toolsets (T-01) |
| No hardcoded secrets | PASS | only a `xoxb-...` documentation placeholder |
| Typecheck | PASS | `bun --bun x tsc --noEmit` exit 0 |
| Wiki integrity | PASS | `bun run wiki:validate`: 10 files, 39 links, "100% healthy" |
| Extension syntax | PASS | `bun scripts/verify-extension-js.mjs`: 26 files OK |
| Unit suite | **FAIL (pre-existing)** | `bun run test:unit`: 20 failed / 8,998 passed, 5 files. Failures cluster in `tests/promptToolGuidance.test.ts` and depend on the uncommitted `src/core/prompts.ts` edit from the concurrent sidepanel agent |
| Startup path (no heavy sync imports) | PASS | `onnxruntime-node`, `r-memory`, `bun:sqlite` are all behind `await import()`/`createRequire` |
| Config/version/changelog parity | PASS | `package.json` 1.15.32 matches the top `CHANGELOG.md` entry |

## Fixed in this pass

| ID | Fix |
|---|---|
| P-01 | Windows/UNC absolute-path detection now accepts forward slashes and `\\server\share` paths in both the out-of-bounds and scoped-YOLO checks. |
| P-02 | `yolo-mode.json` is now treated as a protected file next to `model-config.json`, so writing it requires an explicit approval. |
| P-04 | `$env:USERPROFILE`, `${env:USERPROFILE}` and `$HOME` forms added to the home-directory escape check. |
| C-01 | Full-config recovery now also considers `model-config.json.bak` (newest-first) before resetting to defaults. |
| A-01 | `[SUBAGENT_COMPLETED]`, `[SUBAGENT_BLOCKED]`, `[SUBAGENT_UNVERIFIED]` and `[ILLEGAL_OPERATION …]` are recognised runtime notices and reach the provider prompt. |
| A-09 | `cleanupStaleInstances` honours its documented `ttlMs` option for both subagents and background tasks. |
Deliberately **not** changed (blast radius or ownership): S-01/S-02/S-03 (server security and
trusted-root policy need an operator decision on extension allowlisting), C-02 (WAL checkpoint is
safe but needs a real restore test), C-03…C-06 (config durability redesign), T-01/T-02/T-03
(toolset contract change affects subagent orchestration), A-02/A-03 (subagent lifecycle needs a
run-promise), M-01 (MCP exposure policy).

## Evidence

```text
bun --bun x tsc --noEmit                      -> exit 0
bun run wiki:validate                         -> 10 files / 39 links / 100% healthy
bun scripts/verify-extension-js.mjs           -> Verified 26 extension JavaScript files
bun --bun x vitest run (permission/config/subagent set, 13 files)
                                              -> 161 passed, exit 0
  incl. tests/permissionConfigStateGuard.test.ts (new, 7/7)
        tests/advisorPromptInjection.test.ts     (7/7, new subagent-notice case)
bun run test:unit                             -> 1143 files: 20 failed | 8998 passed | 92 skipped
                                                 (pre-existing; failures trace to the uncommitted prompts.ts edit)
```

## Next steps

1. **Must-have**: S-01 crash guard and S-02 extension-ID allowlist before the next Core rollout;
   decide the trusted-root policy for S-03. Land the P-01/P-02 regression tests in CI.
2. **Good-to-have**: C-02 WAL checkpoint + restore test; A-02/A-03 subagent run-promise and
   abort propagation; T-01 remove `send_message` from subagent toolsets; split
   `serverRoutes.ts` behind one `withAuth` wrapper.
3. **Nice-to-have**: theme the 39 oversized modules down to the 1000-line limit; FTS backfill for
   pre-FTS history; unify CLI exit codes and motion settings to JSON-only.
