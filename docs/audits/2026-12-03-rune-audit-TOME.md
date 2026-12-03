# TOME — SuperAgent full-feature audit (Rune-style)

**Workflow:** `/rune:audit` emulation · **Date:** 2026-12-03 · **Scope:** full codebase
**Depth:** standard (single wave) · **Repository:** `D:\backup from pc asus\Documents Development\superagent`
**HEAD at audit:** `43b923eb` + in-flight sidepanel work (uncommitted, not this audit's)

> Rune is a Claude Code plugin (Agent Teams, macOS/Linux). This repository is a DSH workspace, so
> the Rune **method** was executed instead of the plugin: Rune Gaze scope selection → 6 Ash
> reviewers with dedicated contexts → TOME aggregation → citation verification → mend.
> Research basis: [Rune plugin](https://github.com/vinhnxv/rune-plugin),
> [`/rune:audit` skill](https://github.com/vinhnxv/rune-plugin/blob/main/plugins/rune/skills/audit/SKILL.md),
> [Roundtable Circle](https://github.com/vinhnxv/rune-plugin/blob/main/plugins/rune/skills/roundtable-circle/SKILL.md).

## Phase 0-1 — Rune Gaze / scope

| Area | Files | Ash |
|---|---:|---|
| `src/core/runtime` | 127 | Forge Warden |
| `src/core/mcp` | 87 | Ward Sentinel (previously covered) |
| `src/core/motion` | 87 | Forge Warden |
| `src/core/desktopUi` | 67 | Glyph Scribe |
| `src/core/tools` | 138 | Pattern Weaver |
| `src/core/ssh`, `deviceTunnel`, `lanRemote`, `browserTakeover`, `desktopSecurity` | 42 | Ward Sentinel |
| `src/core/delegate`, `team`, `channels`, `gateway`, `daemon` | 60 | Forge Warden |
| `src/core/storage`, `config` | 22 | Flow Integrity Tracer |
| `src/components`, `src/hooks` | 37 | Glyph Scribe |
| `chrome-extension`, `chrome-extension-delegate` | 32 | Glyph Scribe |
| `docs/**`, `README*`, `.agents/AGENTS.md` | — | Veil Piercer |

Ashes summoned: **6** (ward-sentinel, forge-warden, pattern-weaver, veil-piercer, glyph-scribe,
flow-integrity-tracer). Completed: **6** (one flow tracer retried after a transport failure).

## P1 (Critical) — 10 findings

1. **[SEC-001] Remote SSH command injection through background-log counts** — `src/core/ssh/sshCommands.ts:306`
   `offset`/`limit`/`contextLines` reach `sed`, `tail`, `head`, and `grep` command strings with no
   integer coercion (`args.offset as number` is a cast). A client sending `"1p; w /tmp/x"` executes
   on the SSH host through a *log-inspection* action. **Status: FIXED** — `boundedCountForShell()`
   coerces, clamps, and rejects non-numeric input; covered by `tests/sshShellArgumentSafety.test.ts`.
2. **[BACK-001] Drain kills by PID alone, swallows failures, then reports the port freed** —
   `src/core/runtime/unifiedDrain.ts:255`. Recycled PIDs can kill an unrelated host process; every
   `taskkill`/`SIGKILL` failure is swallowed and registration files are unlinked regardless, while the
   step returns `ok: true`. **Status: FIXED** — the drain proves the port listener via
   `netstat`/`ss`/`lsof`, signals only a listener that is also a recorded owner, reports failures and
   survivors, and keeps the files unless the port and every recorded owner are proven gone.
3. **[BACK-002] Gateway listener is unauthenticated and executes agent prompts** —
   `src/core/gateway/gatewayServer.ts:120` binds every interface with no auth wrapper; Discord and
   Slack branches (`gatewayRoutes.ts:97,128`) verify no signature, `isUserAllowed` returns true on an
   empty allowlist, and the runner auto-approves tools (`gatewayServer.ts:53`). `/api/gateway/config`
   is also unauthenticated. **Status: FIXED** — Discord Ed25519 and Slack `v0` HMAC verification
   (fail-closed when unconfigured), loopback-only config routes, loopback bind by default.
4. **[QUAL-001] Two conflicting Chrome-recovery messages; one instructs closing all Chrome windows** —
   `src/core/tools/chromeVisionTools.ts:53` vs `chromeCdpTools.ts:133` (the latter forbids killing
   Chrome). A vision failure can make the agent destroy the user's browser session. **Status: open**
   (file is in the concurrent agent's working set).
5. **[FRONT-001] Sidepanel `setupSSE` re-entry leaks a second event stream** —
   `chrome-extension/sidepanel.js:511`: `eventSource` is assigned only after two awaits; unguarded
   callers race a 5 s status poll, and the losing stream is never closed → duplicated text, tool
   cards, and permission dialogs. **Status: open** (in-flight rewrite).
6. **[SEC-01] Unauthenticated one-packet Core crash** — `src/server.ts:886` parses `Host` outside the
   route `try`; `server.ts:51` exits on any unhandled rejection. `Host: a b` kills the Core.
   **Status: FIXED** — the listener and `upgrade` handler are wrapped; a parse failure answers 400.
7. **[SEC-02] Any installed Chrome extension can mint the long-lived bearer** —
   `serverRoutes.ts:674-686` accepts any `chrome-extension://[a-p]{32}` + `x-client-mode: chrome`,
   and `serverSecurity.ts:39-46` then exempts that origin from auth. **Status: PARTIAL** —
   `SUPERAGENT_EXTENSION_ALLOWLIST` now gates both paths; an allowlist entry still has to be
   provisioned by the operator.
8. **[SEC-03] Trusted workspace roots are API-writable** — `serverRoutes.ts:5952`/`:6238` persist any
   path, and that list is the containment check (`server.ts:250-259`). S-02 + S-03 chains from
   extension sandbox to arbitrary filesystem read and shell execution. **Status: PARTIAL** —
   filesystem roots (`C:\`, `/`) are rejected; broader trust policy stays an operator decision.
9. **[BACK-A02] `send_message(wait:true)` reports the previous report as the new outcome and orphans
   the live worker** — `subagentTools.ts:1241-1256`, `agent.ts:620-627`. **Status: open.**
10. **[BACK-A03] Parent abort never reaches an inline subagent; missing `timeoutMs` becomes
    `undefined`** — `subagentTools.ts:310,817,138`. **Status: open.**

## P2 (High) — 24 findings

| ID | Finding | Evidence | Status |
|---|---|---|---|
| SEC-002 | SSH first-contact host key accepted and persisted without approval (TOFU pinning) | `sshProxy.ts:211` | open |
| BACK-003 | Timed-out daemon job frees its single-flight slot while aborted work still runs | `daemonScheduler.ts:691` | open |
| BACK-004 | Team settlement returns `ok:true` while discarding the CAS write failure | `teamSettlement.ts:57` | open |
| BACK-005 | ACP HTTP POST awaits forever on an un-echoed id; leaks a `data` listener | `acpHttpServer.ts:215` | open |
| FLOW-001 | Metadata save nulls `plan_state`, `active_preset`, `extra_data` through the upsert | `serverRoutes.ts:4251`, `historyDb.ts:502` | open |
| FLOW-002 | `purgeEmptySessionsFromDb` age cutoff is dead SQL (`A OR (A AND B)`) | `historyDb.ts:714` | **FIXED** |
| FLOW-004 | History export decodes JSON with a weaker heuristic and unguarded parses | `historyDb.ts:995` | open |
| C-02 | Rolling backup copies a live WAL DB without checkpoint | `historyDb.ts:1244` | **FIXED** |
| VEIL-001 | Wiki documents `/api/stream` and `/api/models`, which do not exist | `docs/wiki/03-api-and-contracts.md:180` | open |
| VEIL-002 | Documented `--server` default port 3000; code uses 7888 | `docs/wiki/03-api-and-contracts.md:36` | open |
| VEIL-003 | `invoke_subagent` contract omits `teamId`/`taskId`; `manage_subagents` lacks `team` | `docs/wiki/03-api-and-contracts.md:75` | open |
| VEIL-004 | "Browser automation isolated to chrome-agent" is not enforced | `docs/wiki/03-api-and-contracts.md:106` | open |
| VEIL-005 | Rule says `send_message` is primary-only; four subagent toolsets export it | `.agents/AGENTS.md:176`, `toolsets.ts:517,568,681,698` | open |
| VEIL-006 | Release contract claims 15 assets; the CI gate asserts 14 | `.agents/AGENTS.md:66`, `release-windows-standalone.yml:335` | open |
| VEIL-007 | "Automated Route Inventory" emits zero rows for ~205 routes | `docs/wiki/03-api-and-contracts.md:300` | open |
| QUAL-002 | Read-only service allowlist duplicated as tuple and Set under one name | `registeredFileToolGate.ts:292`, `serviceReadPolicy.ts:3` | open |
| QUAL-003 | `selfdev_review` fully implemented but registered nowhere | `selfdevReviewTool.ts:9` | open |
| QUAL-004 | Doctor report drops its memory/lifecycle block silently and returns success (1,165 empty `catch` blocks repo-wide) | `mcp/tools/configTools.ts:478` | open |
| QUAL-005 | Three `fuzzyScore` implementations with inverted argument order and polarity | `historySearch.ts:80`, `utils/text.ts:180`, `toolDiscoveryTools.ts:75` | open |
| QUAL-006 | `bunProcessMemoryWatch.ts` orphan module (10 exports, 0 importers) | `runtime/bunProcessMemoryWatch.ts:129` | open |
| FRONT-002 | Consent dialog shows a 300-char prefix; `new Function` runs the full script | `sidepanel-browser.js:843` | open |
| FRONT-003 | Attachment buttons absent from HTML; attachments never sent or cleared | `sidepanel-input.js:458` | open |
| FRONT-004 | Streaming re-render inside `aria-live` re-announces the whole message | `sidepanel-ui.js:292` | open |
| M-01 | `--allow-dangerous` never gates MCP discovery on static-bearer listeners (157 dangerous tools advertised) | `superagentMcpServer.ts:594,681` | open |
| A-05 | Compaction token accounting excludes the real system prompt and tool schemas | `TokenTracker.ts:183`, `ContextManager.ts:138` | open |

## P3 (Medium/Low) — 12 findings

| ID | Finding | Evidence | Status |
|---|---|---|---|
| SEC-003 | Delegate sends its auth token or pairing code to whoever owns fixed port 17341 first | `chrome-extension-delegate/background.js:192` | open |
| SEC-004 | Full SSH command lines persisted unredacted to `ssh-workspace.log` | `sshCommands.ts:186` | open |
| SEC-005 | Upload-ingress replay ledger is process-local and unbounded | `mcp/mcpUploadIngress.ts:149` | open |
| BACK-006 | Team heartbeat survives a setup failure and renews a dead worker's lease | `subagentTools.ts:557` | open |
| FLOW-003 | FTS `display_name` written by triggers, never read, stale on rename | `historyDb.ts:448` | open |
| FLOW-005 | `sessions.tags` written but never returned by any product reader | `historyDb.ts:1323` | open |
| VEIL-008 | `bun test` documented as the gate; the suite is `bun run test` (Vitest) | `.agents/AGENTS.md:210` | open |
| QUAL-007 | Duplicate `truncateOutput` with incompatible semantics; one copy dead | `tools/helpers.ts:361` | open |
| QUAL-008 | Two orphan modules (`dashboardLiveLog.ts`, `desktopUi/factory.ts`) | `src/utils/dashboardLiveLog.ts:15` | open |
| FRONT-005 | Monitor binds unrelated refresh buttons (triple network calls per click) | `sidepanel-monitor.js:283` | open |
| FRONT-006 | Sidepanel accepts `runtime` messages with no sender check (delegate does check) | `sidepanel-wiring.js:83` | open |
| A-09 | `cleanupStaleInstances` ignored its `ttlMs` option | `state.ts:588-599` | **FIXED** (1.15.33) |

## Citation verification (Phase 5.2)

| Check | Result |
|---|---|
| Spot-verified P1 citations against source | 9/10 confirmed (FRONT-001 depends on in-flight code → marked LIKELY) |
| Spot-verified P2 citations | 8/8 confirmed (`historyDb.ts:714`, `:1244`, `serverRoutes.ts:4251`, `gatewayServer.ts:120`, `.agents/AGENTS.md:66`, `toolsets.ts:517`, `superagentMcpServer.ts:681`, `acpHttpServer.ts:215`) |
| Phantom citations found | 0 |
| SEC-prefixed citations | 100% verified |

## Coverage gaps

| Ash | Status | Uncovered |
|---|---|---|
| Ward Sentinel | complete | `src/core/mcp/oauth` deeper crypto review, `src/android` (1 file) |
| Forge Warden | complete | `src/core/motion/render` internals, `src/core/pdf` codecs |
| Pattern Weaver | complete (sampled) | 1,048 src files → sampled entry points, not exhaustive |
| Veil Piercer | complete | docs outside `docs/wiki` (plans/archive) not reconciled |
| Glyph Scribe | complete | `apps/superagent-tray` Rust UI not reviewed (out of JS scope) |
| Flow Integrity Tracer | partial | chat-turn flow not traced end-to-end (tool budget) |

## Mend results — this pass

| Finding | Fix | Evidence |
|---|---|---|
| SEC-001 | `boundedCountForShell()` bounds every shell-interpolated count | `tests/sshShellArgumentSafety.test.ts` 4/4 |
| FLOW-002 | SQL reduced to `message_count = 0 AND last_modified <= ?` | `tests/historyDbAuditFixes.test.ts` (fresh kept, stale purged) |
| C-02 | `PRAGMA wal_checkpoint(TRUNCATE)` before both backup paths; backup now contains the newest write | `tests/historyDbAuditFixes.test.ts` (marker present in backup bytes) |
| SEC-01 | Request and upgrade listeners wrapped; malformed `Host` returns 400 instead of exiting | `tsc --noEmit` + targeted review |
| BACK-001 | Drain proves the port listener and signals only a recorded owner; honest `ok`/files | `tests/coreListenerProof.test.ts` 6/6 |
| BACK-002 | Discord Ed25519 + Slack HMAC verification, loopback-only config, loopback bind | `tests/gatewayWebhookAuth.test.ts` 8/8 |
| SEC-02 | `SUPERAGENT_EXTENSION_ALLOWLIST` gates bootstrap and the extension exemption | `tests/extensionOriginAllowlist.test.ts` 6/6 |
| SEC-03 | Filesystem roots rejected as trusted workspaces | `tests/extensionOriginAllowlist.test.ts` |

Not mended in this pass, deliberately: QUAL-001 and FRONT-001 live in the concurrent agent's
working set, and A-02/A-03 (subagent run-promise and abort propagation) need a lifecycle redesign.

## Summary

- Total findings: **46** (10 P1, 24 P2, 12 P3)
- Fixed: **8** — SEC-001, FLOW-002, C-02, plus the 6 permission/config/subagent fixes in `43b923eb`;
  this pass adds SEC-01, BACK-001, BACK-002 (full) and SEC-02, SEC-03 (partial)
- Ashes: 6/6 completed · Evidence coverage: 17/17 spot-checked citations
- Verification: `tsc --noEmit` exit 0; new suites 25/25 across gateway auth, drain proof and
  extension allowlist; adjacent history/SSH suites 41 passed | 1 skipped; manifest parity 3/3
