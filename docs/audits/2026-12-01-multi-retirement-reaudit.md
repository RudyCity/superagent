# Re-audit: `--multi` 3-tier retirement (Superagent + T-Line)

- **Date**: 2026-12-01
- **Scope**: Superagent merge commit (branch `merge/archive-multi-3tier`) and T-Line branch `feat/retire-multi-mode`
- **Method**: read-only symbol/route/contract sweep, followed by targeted fixes for defects found
- **Verdict**: retirement is complete and consistent; the re-audit found **three real defects that the first pass missed**, all fixed here, plus four accepted vestiges documented below.

## What was checked

| Area | Check |
|---|---|
| Deleted modules | no remaining import or on-disk presence of `masterAgent`, `superagentTools`, `superagentRegistry`, `workspaceIsolation`, `config/executionMode`, `multi-agent-dashboard`, `dashboardLogFormatter` |
| Retired symbols | `masterToolset`, `ORCHESTRATION_TOOL_NAMES`, `MASTER_AGENT_SYSTEM_PROMPT`, `SUPERAGENT_SYSTEM_PROMPT`, the 7 superagent tools, `isMultiAgent`, `--multi`, `SUPERAGENT_MULTI` |
| Mode literals | every surviving `"multi"` classified as legacy-read tolerance, compatibility shim, or defect |
| MCP surface | removed tool definitions absent from the registry while policy lists keep inert names |
| HTTP surface | `/api/superagents/*` routes absent; no live caller left pointing at them |
| Cross-repo contract | T-Line's Core calls (`/api/init`, `/api/config`, `/api/config/preset*`, `/api/instances`) still exist and tolerate the single mode |
| Manifests | `package.json` / Tray `Cargo.toml` / `tauri.conf.json` / `Cargo.lock` parity, JSON and TOML parse |
| Scripts and integrations | `scripts/`, `apps/`, `chrome-extension*/`, `integrations/`, `docs/` swept for deleted symbols |
| T-Line | `--multi`, mode unions, removed endpoints, `masterAgent`/`superagentInstances`, version parity |

## Defects found and fixed

| ID | Severity | Finding | Fix |
|---|---|---|---|
| F1 | **High** | Merge resolution left **two `version` keys** in the `superagent-tray` block of `Cargo.lock` (`1.14.146` and `1.14.145`). Duplicate keys make the lock file invalid for Cargo; only the release-parity scripts would have caught it later. | Lock block normalized to a single `version = "1.14.147"`; `cargo metadata --offline` now parses and reports `superagent-tray 1.14.147`. |
| F2 | Medium | `handlePause` / `handleResume` in `src/core/mcp/tools/processTools.ts` still called the non-existent `/api/superagents/pause` and `/api/superagents/resume` (a dead call that predates the retirement) and looked up `superagentInstances`, which has no producer left. The tools could also report "paused" for a target they never reached. | Dead HTTP calls and instance branches removed; the handlers now act only on the active agent (`master`/`all`) or a live PID over the IPC mailbox, and fail explicitly when no target exists. |
| F3 | **High** | `scripts/verify-delegate-discovery.ts` (run by `bun run verify:delegate`, part of CI) and `scripts/benchmark-tool-discovery.ts` still imported the deleted `masterToolset` / `ORCHESTRATION_TOOL_NAMES`, so both crashed at import time. `tsconfig` only covers `src/**`, so the build gate never saw it. | Both scripts updated to the single/superagent toolset and now run: `verify-delegate-discovery.ts` exits 0 with both inspect passes, `benchmark-tool-discovery.ts` exits 0 (112 authorized tools, 31,168 full-catalog schema tokens). |
| F4 | Low | The generated-video artwork template in `src/core/motion/director/narrativeArc.ts` rendered promotional code calling `superagent.spawn({ mode: "multi", workers: 4, isolation: "worktree" })`, i.e. an API that no longer exists. | Snippet replaced with a single-agent start example. |

## Accepted vestiges (intentional, documented)

1. **Legacy read tolerance** for `mode: "multi"` in `processJournal`, `coreAgentSessionCheckpoint`, daemon jobs, gateway config, `history/multi` and `presets.multi`. These read old rows/config without ever writing multi back.
2. **Inert MCP policy names** (`superagent_send_message`, `superagent_invoke`, `superagent_await`, `superagent_merge`, `superagent_manage`) in `mcpToolPolicy.ts`. They are not defined or dispatched; the entries keep permission-boundary assertions stable.
3. **`enforceMasterWriteAllowlist`** survives as a no-op safety net (`tier !== "master"` can never match now). Kept deliberately: it is defense in depth for the write tools and removing it would rewrite four write paths and its unit suite.

## Follow-through landed after the audit

| Item | Change | Evidence |
|---|---|---|
| **Registry removal** | `superagentInstances`, `superagentChangeListeners`, `subscribeToSuperagents` and `notifySuperagentsChanged` deleted from `state.ts`; 12 consumers reduced to subagent-only behaviour (`executionTools`, `processTools`, `legacy-task-checklistMcpTools`, `taskResolver`, `workspaceTools`, `processJournal`, `resourcesAndPrompts`, `sharedMemoryTools`, `subagentTools`). Payload keys that clients parse (`superagents: []`, journal `activeSuperagents`) are preserved as explicit empty values. | `tsc --noEmit` exit 0; the six tests that populated the retired map were deleted or rewritten to the surviving subagent/journal paths (`mcpInstanceTask` 6 cases, `mcpServer` 2 steps, `abortScope`, `errorLogsHistory`, `activeSubagentLabels`). |
| **Tier narrowing** | `AgentTier` is now `"single" | "subagent"`; `SuperagentInstance` interface removed; dead `master`/`superagent` tier branches dropped in `HistoryManager`, `RequestProcessor`, `rmemoryTools`, `sharedMemoryTools`, `interactionTools`, `WorkspaceStateTracker`, `ContextBuilder`; rmemory provenance defaults `"master"` → `"single"`. | `tsc --noEmit` exit 0; memory/interaction/MCP suites pass. |
| **Scripts guard (root cause of F3)** | New `tests/scriptsImportParity.test.ts` walks `scripts/**/*.ts`, resolves every relative `../src/...` import and checks the named export exists in the target module, with a minimum-scanned assertion so the guard cannot pass vacuously. | `4/4` guard tests pass; would have failed on the pre-fix `masterToolset` import. |
| **Manifest guard (root cause of F1)** | New `tests/releaseManifestParity.test.ts` parses `package.json`, Tray `Cargo.toml`, `tauri.conf.json` and the `superagent-tray` block of `Cargo.lock`; it fails on a duplicated `version` key, a version mismatch, or any repeated key inside a lock package block. | `4/4` guard tests pass. |

## Integration log (main was moving during this work)

`main` advanced three times while the audit ran (`02744d9c` → `8c8ff2a3` → `9dd276df`) because several agents were committing to it concurrently. The retirement branch was re-integrated each time:

- `8c8ff2a3` carried the advisor read-repeat window with two in-flight lines in places that do not compile on their own: `advisorReadRepeatWindow: 4` outside the `settings` block in `defaultConfig.ts`, and a stray template element (plus its `Repeat Warns` counterpart) in `settingAdvisorCommand`. Integration put both values back inside their blocks/arrays so the merged tree typechecks; the author of that work may fold the same edits differently when it finishes, in which case the merge will simply keep their final form.
- `9dd276df` raised the package version to `1.14.149`, so the retirement takes `1.14.150` and its CHANGELOG entry was renumbered accordingly.
- Merge commits: `615a17a4` (first main integration) and `3cf005ec` (second), each a true two-parent merge.

Because `main` keeps moving, the branch is delivered merge-ready rather than force-merged: when the concurrent work settles, `git merge main` (or `--ff-only` if it is still linear) applies it. Nothing in the retirement depends on the agent work in flight.

## Evidence

```text
bun --bun x tsc --noEmit                           -> exit 0 (merged tree)
cargo metadata --no-deps --offline (tray)          -> exit 0, superagent-tray 1.14.147
bun scripts/verify-delegate-discovery.ts           -> exit 0 (2/2 PASS)
bun scripts/benchmark-tool-discovery.ts            -> exit 0
tests: processInspectionTools, mcpServer, coreLifecycleControl, server, server2,
       config, toolRegistryConsistency, slashCommands
                                                   -> 8 files, 271 passed | 3 skipped
T-Line: frontend + backend tsc                     -> exit 0
T-Line: frontend suite (after rebase onto main)     -> 112 files, 621 tests passed
T-Line: acceptance grep for --multi/3-tier         -> comments + regression guard only
docs sweep (wiki/README)                           -> only the explicit "no longer exists" note
```

## Residual risk

- Production cutover still depends on merging both branches into their `main` once the concurrent work in those working trees is committed; both merges are fast-forward ready.
- `superagentInstances` dead reads are the largest remaining cleanup; they are correct but wasteful, and they keep a retired concept alive in MCP payloads.
