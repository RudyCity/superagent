# Rewrite Artifacts — History / Memory / R-Memory / Shared-to-Team-Subagent

Handoff contract (r-rewrite playbook §8): later sessions continue from this file alone.
Branch: `rewrite/history-memory-shared` (worktree `.worktrees/rewrite-history-memory`),
based on `75af6e63`. Backup before starting: `~/git-backups/superagent-20261211-102254.bundle` (124.3 MB, verified).

## Gate verdict (§2) + structural reason

**YES — rewrite warranted; execution started in isolated worktree (Dial 3).**
Structural evidence: 2,158-line god-file `historyDb.ts` (71 exports, 14 tables, 45 importers),
4 parallel history-search implementations, 3 memory stores with shadow-syncs, 2 divergent
recall pipelines, 4 scope vocabularies, dead HTTP-gateway veneer over a local index,
FTS5 defects C-07a/C-07b (see Characterization). Dirty main tree at audit time (concurrent
agent) → worktree isolation instead of touching main.

## Baseline (Phase 1) — verbatim

From `scripts/baseline.ps1` (PowerShell `-ExecutionPolicy Bypass`; `pwsh` absent on this host):

| Target | Files | LOC | Largest |
|:---|---:|---:|:---|
| `src/core/storage` (before) | 5 | 3,985 | `historyDb.ts` 2,159; `sharedMemory.ts` 1,284 |
| `src/core/context` | 18 | 4,062 | `ContextManager.ts` 741; `RMemoryStrategy.ts` 334 |
| `src/core/team` | 10 | 2,288 | `teamStore.ts` 1,225 |
| Memory core (18 files, subagent count) | 18 | ±5,882 | `rmemoryUtil.ts` ±1,938 |

Test subset baseline (vitest, 5 focused files): 47/47 pass, 4.84s.
T-Line verified read-only afterwards: backend is an HTTP proxy to Core :7888
(`presetUtils.ts:5`, `superAgentRoutes.ts:204`); zero direct `history.db`/`teams.db`/
`shared-memory.json`/`vectors.db` reads in `t-line/backend/src`. Coupling to preserve:
`/api/history*` + `/api/memory*` shapes, `SUPERAGENT_CONFIG_DIR` layout, single-owner 7888 lifecycle.

## Characterization (Phase 2) — findings

`tests/historyRewriteCharacterization.test.ts` + `tests/sharedVisibilityCharacterization.test.ts`
(11 tests). Against old code: 9/11 green (pins held), 2 red proving defects:

- **C-07a**: session rename not searchable — root cause proven by probe: FTS row *was*
  refreshed bySaveSessionToDb's upsert only when messages rewrite; and `searchMessagesInDb`
  built FTS5 query `` `*token*` `` which is an "unknown special query" error → always fell
  back to content-only LIKE. Fixed with valid `token*` prefix query + `sessions_display_name_au` trigger.
- **C-07b**: no FTS backfill on reopen for rows written while triggers absent. Fixed with
  count-guarded backfill in schema init.
- Pins that held: round-trip shapes/tool fields/turnId/pinned JSON, LIKE fallback,
  prune dry-run, delete cascade, export content-parse convention, shared-memory
  quarantine (read tool + HTTP), workspace-state withheld from subagent tier by design,
  `getRMemoryProjectId` = `p_<16hex>` win32-case-insensitive, team NULL-workspace legacy visibility.

## Unknowns U1..Un — resolution status

- U1 legacy row counts in real profile: **open** (needs read-only stats on user DB; not done to avoid touching live profile).
- U2 real `r-memory` package e2e behavior: **open** (existing tests mock it; unchanged by this branch).
- U3 FTS state of existing user DBs: mitigated — backfill now auto-heals on schema init.
- U4 subagent memory-write contract: **decided + implemented** (below).
- U5 T-Line consumers: **closed for backend** (HTTP-only, verified above); brain filesystem layout remains a preserve-don't-move coupling.
- U6 external writers of `persona.md`/`scene_blocks`: open, treated read-only legacy (unchanged).

## Design record (Phase 3)

- **Strategy**: Strangler, Dial 3 (system). Seams = existing exports behind `historyDb.ts` barrel.
- **U4 decision**: visibility matrix — `session`: owner RW; `team`: members RW (subagents write
  team-scoped shared memory with provenance `source`); `project`: primary RW, subagent read;
  `global`: primary RW, others read. Legacy unbound rows: quarantined everywhere (one rule,
  following `memoryRoutes.test.ts` anti-leak precedent) — the ContextBuilder injector was the
  one reader leaking them; fixed.
- **Kill List executed**: god-file `historyDb.ts` split into `historyCore/historySchema/
  historySessions/historyLegacy/historyCheckpoints/historyWorkspaces/historyPinnedKnowledge/
  historyCaches/historyLockEvents` (barrel re-export, expiry = Phase D caller sweep);
  `spawnRmemoryGateway` + `MemoryClient` gateway fields + gateway wording (target
  `src/gateway/server.ts` does not exist); machine-absolute Senopati model path;
  injector legacy leak; invalid FTS5 query wrap.
- **Keep List**: `history.db` schema/files, HTTP envelopes, CLI commands, 16 `rmemory_*` names,
  `teams.db` semantics (CAS/lease/dep gates), redact-before-embed, lazy r-memory init, package pin.
- **Targets**: T1 LOC ≤×0.70 surface; T2 search impls →1; T3 memory stores →1 kind-store;
  T4 exports ≤35; T5 parity 100% + wall ≤×1.1. Proof below — T1/T2/T3/T4 **partial** (see Proof).

## Build record (Phase 4) — slices shipped on this branch

1. **historyDb strangler split** (verbatim extraction script) + FTS query fix + rename trigger + backfill.
2. **Unified shared-memory visibility**: `storage/sharedMemoryVisibility.ts` single rule used by
   read tool, HTTP (`serverRoutes`), and ContextBuilder injector.
3. **Dead gateway removal**: `spawnRmemoryGateway`, settings import, `MemoryClient` fields,
   `localIndexUnavailable` rename; gateway config keys retained in stored settings (unconsumed).
4. **Senopati path**: cwd/config/module-root candidates instead of `D:\backup\...` absolute.
5. **Team-scoped subagent writes**: `scope:"team"` end-to-end (save guard, entry+teamId,
   visibility, read tool, injector TEAM section, curator toolsets + `full` superset invariant
   preserved by removing `save_shared_memory` from `SUBAGENT_FORBIDDEN_TOOL_NAMES`).

## Proof (Phase 5)

| Target | Baseline | After | Verdict |
|:---|:---|:---|:---|
| Characterization | 9/11 (2 red: C-07a/b) | **11/11** | parity + fixes ✓ |
| Largest history file | 2,159 LOC | 685 (`historySessions.ts`) | god-file gone ✓ |
| `src/core/storage` LOC | 3,985 (5 files) | 4,195 (15 files) | T1 ✗ (+210 = headers, backfill, trigger, visibility module) |
| Search implementations | 4 caller-facing | **1 service** (`historySearchService`): FTS + hybrid (semantic/BM25) + delegate backends; callers migrated (sessionCommands, otherTools, serverRoutes, configTools, delegateTools) | T2 ✓ at service boundary (delegate index storage remains its own DB behind the delegate backend) |
| Memory stores | 3 silos + shadow-syncs | **1 table** (`memory_records` kinds shared/pinned in history.db) via MemoryRepo; legacy JSON + pinned_knowledge imported idempotently; all shadow-syncs removed | T3 ✓ (legacy tables/files retained as import sources + rollback path, renamed `.migrated`) |
| Public exports (`historyDb`) | 71 in one file | barrel **deleted** (Phase D-1); exports live on per-concept modules, largest module 685 LOC | T4 ✓ (caller sweep complete) |
| Broad regression (85 files: history/memory/team/subagent) | — | **662/669 pass**; 7 failures proven pre-existing on unmodified HEAD `75af6e63` (activeSubagentLabels ×4, brainHistoryLifecycle ×1, teamWiring ×2 — identical on HEAD worktree) | parity ✓ (zero regressions) |
| Focused suites | 47/47 (4.84s) | characterization+history 50/50; slice2 65/65; slice3 rmemory 93/93; slice5 84/84; `bun run build` exit 0 every slice | ✓ |

## Cutover (Phase 6) — remaining, dated by slice

- **Phase D-1**: ✅ DONE (v1.29.32). All 78 importer files swept from the `historyDb.ts` barrel
  to per-concept modules (scripted grouping + 8 manual cases: sessionCommands startup namespace,
  taskEvidence/skillLifecycle Promise.all specs, 4× `vi.mock` retargets, perfHotPath namespaces).
  Barrel deleted; `git grep storage/historyDb.js` over src/tests/scripts = 0 references.
  `bun run build` exit 0; broad suite 696/703 with the same 7 pre-existing HEAD failures
  (activeSubagentLabels ×4, brainHistoryLifecycle, teamWiring ×2 — proven identical on 75af6e63).
  Storage after: 14 files / 4,082 LOC, largest history module 685.
- **Phase D-2**: ✅ DONE (v1.29.33). `src/core/historySearchService.ts` extraction:
  BM25/fuzzy/caches + hybrid body moved verbatim (`searchHybridImpl`); `HistorySearchService`
  exposes `searchFts` / `searchHybrid` / `search` / `searchDelegate` (dynamic import, no cycle).
  `historySearch.ts` is now a re-export shim + `syncAllHistoryToRMemory` (ingestion, not search).
  Callers migrated: sessionCommands, otherTools(search_history), serverRoutes(/api/history/search),
  MCP configTools, delegateTools(delegate search). New `tests/historySearchService.test.ts` pins
  backend parity. Build exit 0; broad suite 699/706, same 7 pre-existing HEAD failures.
  (Delegate index *storage* fold into history.db remains optional future work behind the backend.)
- **Phase D-3**: ✅ DONE (v1.29.34). `storage/memoryRepo.ts`: `memory_records` union table
  (kind shared/pinned, deterministic shared ids, seq-ordered, 7d TTL + 30-cap prune in one
  `BEGIN IMMEDIATE` tx replacing spin-lock/tmp-rename). Idempotent legacy import on first use:
  `shared-memory.json` → rows + file renamed `.migrated`; `pinned_knowledge` → pinned rows when
  repo empty (legacy table kept intact). All readers/writers migrated: sharedMemoryTools,
  ContextBuilder injector (turnCache entries), serverRoutes (upsert + 2 reads), pinnedKnowledge
  facade via historyPinnedKnowledge delegates. Shadow-syncs deleted everywhere (shared save/prune,
  pinned add/remove/tag/search-first, `syncAllPinnedToRMemory` + its sessionCommands caller).
  Tests rewritten to DB-backed contracts (dagAndMemoryCompaction, workspaceMemory, memoryRoutes,
  pinnedKnowledge) + new `memoryRepoCharacterization` (migration/rename/idempotency). Build exit 0;
  targeted 87/87; broad 701/708 with same 7 pre-existing HEAD failures.
- **Phase D-4**: ✅ DONE (v1.29.35). `src/core/recallService.ts`: one RecallService over the
  canonical `filterEligibleMemoryRecords` governance. Bootstrap (`HistoryCompactor.
  prepopulateRmemoryContext`) now calls `recallAtomic` (fetch+govern); compaction
  (`RMemoryStrategy`) calls `fetchAtomic` (raw, preserving its 60s settled-result cache) +
  `applyGovernance` per execute — the hand-copied scope/conflict/freshness subset in the
  strategy is deleted. Counts/status metadata map 1:1 from the canonical result
  (scoped/withheld/cross-scope/conflict/conflicting). New `tests/recallService.test.ts` pins
  governance parity vs the canonical filter + fetch+govern composition. Targeted 25/25;
  broad 703/710 with same 7 pre-existing HEAD failures. Build exit 0.
- Merge policy: branch merges to main only when main tree is clean of other agents' work;
  no hot-switch of Core/T-Line owners; roll back by discarding branch (DB schema changes are additive:
  one trigger + backfill only, backward compatible).

## Status

**SHIP (slices 1–5 + Phase D-1–D-4 on branch)** — all planned rewrite phases executed and proven:
barrel deleted, SearchService unified, MemoryRepo unified, RecallService unified. Remaining
operational step: merge `rewrite/history-memory-shared` to main when the main tree is clean of
other agents' work (no hot-switch of Core/T-Line owners), then smoke-test incl. T-Line panel
history/memory endpoints. Optional future work: delegate index storage fold, U1/U2 field evidence.
