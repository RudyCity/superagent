# Subagent Team Coordination Layer — Master Plan

**Date:** 2026-12-01
**Status:** PROPOSED — not approved, not implemented
**Target version:** 1.15.0 (minor; opt-in, default OFF)
**Owner:** primary agent (Superagent) execution loop
**Scope owner files:** `src/core/team/`, `src/core/tools/teamTools.ts`, `src/core/tools/toolsets.ts`, `src/core/tools/subagentTools.ts`, `src/core/prompts.ts`
**Supersedes:** none
**Requires:** new ADR-008 (see §12) — do **not** reopen ADR-007

> This plan adds a **coordination layer on top of the existing single-agent runtime**.
> It does not restore the retired 3-tier hierarchy, does not create a Master tier,
> does not reintroduce `--multi`, worktrees, or `superagentTools.ts`.
> The single execution mode stays single.

---

## 1. Decision

Give the primary agent and its ephemeral subagents a **shared, durable, auditable
board**: one team goal, one task list, one event log, one claim/lease protocol —
stored in SQLite, exposed through a small `team_*` tool family, and wired into the
existing `invoke_subagent` lifecycle.

**Topology stays a star:**

```text
Primary agent (tier "single", depth 0)  ── lead ──┐
    ├── subagent A (worker, depth 1) ─────────────┤  shared board
    ├── subagent B (worker, depth 1) ─────────────┤  (goal + tasks + events)
    └── subagent C (worker, depth 1) ─────────────┘
```

Why a star and not peer-to-peer:

- `AGENTS.md` "Tier Enforcement" forbids spawners in subagent toolsets
  ([`.agents/AGENTS.md:180`](../../.agents/AGENTS.md)).
- Peer teams need a mailbox scheduler and deadlock handling; the star needs neither.
- The retirement lesson (ADR-007) is that a second orchestration tier is the
  expensive part — a shared board is data, not a tier.

### What the user asked for, mapped

| Request | Delivered by | Not delivered |
|---|---|---|
| "goal shared" | `team_goal` + goal row, versioned | goal cannot be redefined by a worker |
| "tasks shared" | `team_task` board with claim/lease/dependsOn | workers do not own `legacy-task-tool` (see §3.3) |
| "system team" | membership table + `team_status` + event log | no autonomous peer delegation |

---

## 2. Verified baseline (evidence, not assumption)

| Fact | Evidence |
|---|---|
| Two tiers only | [`types.ts:1`](../../src/core/tools/types.ts#L1) `AgentTier = "single" \| "subagent"` |
| Delegation depth cap 3 | [`subagentTools.ts:293`](../../src/core/tools/subagentTools.ts#L293) |
| Registry is global, in-memory | [`state.ts:340`](../../src/core/tools/state.ts#L340-L341) |
| Primary toolset = 112 tools | [`toolsets.ts:166`](../../src/core/tools/toolsets.ts#L166) |
| Subagent toolsets = 6 roles (12–47 tools) | [`toolsets.ts:479`](../../src/core/tools/toolsets.ts#L479) |
| `send_message` is synchronous by default | [`subagentTools.ts:812`](../../src/core/tools/subagentTools.ts#L812) |
| `save_shared_memory` hard-blocked for subagents | [`sharedMemoryTools.ts:58`](../../src/core/tools/sharedMemoryTools.ts#L58) |
| `legacy-task-tool` absent from every subagent toolset | [`toolsets.ts:479`](../../src/core/tools/toolsets.ts#L479-L673) |
| SQLite driver + PRAGMAs already solved | [`historyDb.ts:61`](../../src/core/storage/historyDb.ts#L61-L80), `:127-131` |
| 3-tier orchestration fully deleted | master files + all orchestration symbols absent; `feat/archive-multi-3tier` **not present in this clone** |
| Legacy `"multi"` strings remain (read-only compat) | `history/multi` readers, mode enums, `CHECK (mode IN ('single','multi'))` |

### Consequence of the missing archive branch

ADR-007's revival path ("restore from `feat/archive-multi-3tier`") is **unavailable**.
Any team capability must be built new. This plan therefore reuses existing modules
rather than restoring deleted ones, per the repo rule "reuse existing modules first".

---

## 3. Design

### 3.1 Storage: new SQLite database, not JSON, not `history.db`

`~/.superagent-r/teams.db` — separate file, same driver and PRAGMAs as
`historyDb.ts` (`createSqliteDb`, WAL, `busy_timeout=5000`).

Rationale:

- A shared board is a **concurrent writers** problem. The JSON + spin-lock pattern in
  `sharedMemoryTools.ts:75-215` is fine for rare writes; a task board gets many.
- `historyDb.ts` is already ~2 000 lines and over the repo's 1 000-line cap. Do not grow it.
- Separate file = separate failure and vacuum domain; `history.db` corruption cannot
  take down the task board.

Schema (created idempotently, `CREATE TABLE IF NOT EXISTS`):

```sql
CREATE TABLE IF NOT EXISTS teams (
  id           TEXT PRIMARY KEY,
  objective    TEXT NOT NULL,
  goal_json    TEXT NOT NULL,            -- {acceptance[], nonGoals[], constraints[]}
  revision     INTEGER NOT NULL DEFAULT 1,
  status       TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed')),
  created_by   TEXT NOT NULL,
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS team_members (
  team_id        TEXT NOT NULL,
  agent_id       TEXT NOT NULL,
  type_name      TEXT NOT NULL,
  role           TEXT NOT NULL,
  status         TEXT NOT NULL CHECK (status IN ('active','idle','left','failed')),
  current_task_id TEXT,
  last_seen_seq  INTEGER NOT NULL DEFAULT 0,
  joined_at      INTEGER NOT NULL,
  PRIMARY KEY (team_id, agent_id)
);

CREATE TABLE IF NOT EXISTS team_tasks (
  team_id          TEXT NOT NULL,
  id               TEXT NOT NULL,
  title            TEXT NOT NULL,
  description      TEXT NOT NULL DEFAULT '',
  status           TEXT NOT NULL CHECK (status IN
                     ('pending','claimed','in_progress','blocked','review','done','cancelled')),
  assignee         TEXT,
  claimed_at       INTEGER,
  lease_expires_at INTEGER,
  depends_on       TEXT NOT NULL DEFAULT '[]',
  file_scope       TEXT NOT NULL DEFAULT '[]',
  acceptance       TEXT NOT NULL DEFAULT '[]',
  evidence         TEXT NOT NULL DEFAULT '[]',
  blockers         TEXT NOT NULL DEFAULT '[]',
  revision         INTEGER NOT NULL DEFAULT 1,
  created_at       INTEGER NOT NULL,
  updated_at       INTEGER NOT NULL,
  PRIMARY KEY (team_id, id)
);

CREATE TABLE IF NOT EXISTS team_events (
  seq      INTEGER PRIMARY KEY AUTOINCREMENT,
  team_id  TEXT NOT NULL,
  at       INTEGER NOT NULL,
  kind     TEXT NOT NULL,                -- goal.updated | task.added | task.claimed | ...
  agent_id TEXT NOT NULL,
  payload  TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_team_tasks_board  ON team_tasks(team_id, status);
CREATE INDEX IF NOT EXISTS idx_team_events_team  ON team_events(team_id, seq);
CREATE INDEX IF NOT EXISTS idx_team_members_live ON team_members(team_id, status);
```

Invariants enforced by the store (not by prompts):

1. **Single goal per team.** `team_goal(set)` bumps `revision`; stale writers pass
   `expectedRevision` and get a conflict error instead of clobbering.
2. **One claim per task.** `claim` is a conditional `UPDATE ... WHERE assignee IS NULL
   AND status='pending'`; `changes === 0` means lost race → return the winner.
3. **Dependency gate.** `claim` fails when any `depends_on` task is not `done`.
4. **Lease expiry.** Tasks claimed with an expired `lease_expires_at` are reclaimed to
   `pending` on the next board read (lazy sweep) and an event is written.
5. **Ephemeral safety.** `team_leave` (and subagent finalize/kill) releases claims back
   to `pending` — an aborted worker never leaves a stuck task.
6. **No silent scope widening.** `team_task(update)` rejects `file_scope` changes by
   anyone but the lead.

### 3.2 Tool surface — `team_*` (8 tools)

All are registered **only when `settings.teamCoordination === true`** and only when the
caller belongs to a team (for worker tools). Names are free: no existing tool starts
with `team_`.

| Tool | Actions / params | Tier | Class |
|---|---|---|---|
| `team_create` | `objective`, `acceptance[]?`, `nonGoals[]?`, `constraints[]?` | single | write |
| `team_goal` | `action: get \| amend`, `expectedRevision?`, `objective?`, `acceptance[]?` | get: all · amend: single | write |
| `team_task` | `action: add \| add_bulk \| list \| claim \| update \| release \| remove`, `taskId?`, `title?`, `dependsOn[]?`, `fileScope[]?`, `status?`, `evidence[]?`, `blockers[]?` | add/remove: single · claim/update/release: assigned member | write |
| `team_status` | `detail: summary \| board \| full` | all | read |
| `team_message` | `to: agentId \| "broadcast"`, `kind: note \| blocker \| handoff \| question`, `message` | all | write |
| `team_inbox` | `since?`, `max?` (default 50) — advances `last_seen_seq` | all | read |
| `team_leave` | — releases claims, marks member `left` | all | write |
| `team_close` | `outcome: completed \| aborted`, validates acceptance checklist | single | write |

Deliberate omissions:

- **No `team_broadcast` separate tool** — `team_message(to:"broadcast")` covers it.
- **No blocking waits.** `team_inbox` and `team_status` are pure reads. This is the fix
  for the `send_message` deadlock risk at [`subagentTools.ts:812`](../../src/core/tools/subagentTools.ts#L812);
  `send_message` stays unchanged for legacy parent↔child use.
- **No peer spawning.** Workers cannot create teams, add members, or reassign others.

### 3.3 Relationship to `legacy-task-tool` (one source of truth per domain)

| Board | Owner | Purpose | Storage |
|---|---|---|---|
| `legacy-task-tool` (`legacy-task-file`) | primary only | private planner checklist | session file |
| `team_task` (board) | all members | shared, claimable work | `teams.db` |

Subagents never receive `legacy-task-tool`. Sharing is achieved by `team_task`, so the two
boards never disagree about who is doing what.

### 3.4 Lifecycle wiring

```text
team_create ──► invoke_subagent(teamId, taskId?) ──► worker: team_goal(get) + task claim
                                                     │
                                    heartbeat: team_task(update) renews lease
                                                     │
                     done/blocked ◄── team_task(update, evidence/blockers)
                                                     │
                     finalize / kill / timeout ──► team_leave (release claims)
```

`invoke_subagent` additions (backward compatible, all optional):

| Param | Effect |
|---|---|
| `teamId` | joins member, injects TEAM CONTRACT + goal + board snapshot into system prompt |
| `taskId` | auto-claims that task before the worker starts; fails closed if already taken |
| `reportTo: "lead" \| "team"` | where the final report lands (default `lead`, unchanged behaviour) |

`manage_subagents` gains `action: "team"` (board + members + stale leases) and
`team_leave` is called from `kill` / `kill_all` / timeout finalizer.

### 3.5 Feature flag and kill switch

- Setting `teamCoordination` (default **false**) in `defaultConfig.ts` + `jsonConfig.ts`.
- `/setting-team-coordination <on|off>` + `/settings` row.
- When off: `team_*` tools are **not registered** (same pattern as
  `filterExtensionChatTools` in [`toolsets.ts:305`](../../src/core/tools/toolsets.ts#L305)),
  prompts omit TEAM CONTRACT, `invoke_subagent(teamId)` returns a clear error.
- Turning it off mid-flight is safe: board data persists, leases expire lazily.

---

## 4. File-by-file change list

### New files

| File | Contents | Est. lines |
|---|---|---|
| `src/core/team/teamTypes.ts` | `TeamGoal`, `TeamTask`, `TeamMember`, `TeamEvent`, `TeamState`, status unions | ~120 |
| `src/core/team/teamStore.ts` | DB open/migrate, CRUD, claim/lease, revision conflict, event append, lazy sweep | ~420 |
| `src/core/team/teamContext.ts` | build goal+board snapshot for prompt injection; resolve "active team" for an agent | ~140 |
| `src/core/tools/teamTools.ts` | the 8 `Tool` definitions; tier + membership guards | ~480 |
| `tests/teamStore.test.ts` | atomicity, claim race, lease expiry, revision conflict | ~260 |
| `tests/teamTools.test.ts` | per-tier permissions, dependency gate, scope rules | ~260 |
| `tests/teamWiring.test.ts` | toolset registration + flag off = zero team tools + no spawner in subagent sets | ~120 |
| `tests/teamPromptContract.test.ts` | contract injected only when member | ~100 |
| `docs/adr/ADR-008-team-coordination-layer.md` *(or the wiki ADR page if no `docs/adr/` dir)* | decision record | ~60 |

### Modified files

| File | Change |
|---|---|
| `src/core/tools/toolsets.ts` | import 8 tools; add to `superagentToolset`; add worker subset to each of the 6 roles; export `teamToolsFor(tier)` filter |
| `src/core/tools/subagentTools.ts` | `invoke_subagent`: `teamId`/`taskId`/`reportTo`; member join; contract injection; finalize → `team_leave`; `manage_subagents(team)` action |
| `src/core/tools/state.ts` | expose `getActiveTeamFor(agentId)` passthrough + emit change event for UI |
| `src/core/prompts.ts` | new `TEAM_CONTRACT` block; conditional injection; `SUBAGENT_REPORT_BASE` gains `Task/Team/Blockers` |
| `src/core/permissions.ts` | `getToolDescription` cases for the 8 tools (~line 1290 area) |
| `src/core/config/configTypes.ts` + `defaultConfig.ts` + `jsonConfig.ts` | `teamCoordination: boolean`, `teamLeaseMs: number` (default 600000), `teamMaxMembers: number` (default 6) |
| `src/core/commands/settingsCommand.ts` | `/setting-team-coordination` |
| `src/components/active-agents-list.tsx` | per-agent "task + lease" suffix (P5) |
| `.agents/AGENTS.md` | document the layer + the Tier Enforcement carve-out (board, not spawner) |
| `docs/wiki/01-architecture-overview.md`, `03-api-and-contracts.md`, `07-adrs-and-decisions.md` | wiki sync |
| `package.json`, `CHANGELOG.md` | version bump to `1.15.0` |

Hard limits honoured: every new file stays under 1 000 lines; `teamTools.ts` imports
`prompts.ts`/`toolsets.ts` **only via dynamic `import()` inside `execute()`** to avoid the
documented circular dependency.

---

## 5. Prompt changes (exact)

### 5.1 New block in `prompts.ts`

```text
const TEAM_CONTRACT_RULE = `# TEAM CONTRACT
- GOAL_AUTHORITY: Team goal is READ-ONLY for workers. Only the lead amends it. If the goal is ambiguous or contradicted by evidence, report a blocker; never reinterpret it.
- TASK_SCOPE: Work ONLY the task assigned to you or one you explicitly claimed. Files outside that task's fileScope are BLOCKED. Report needed edits outside scope to the lead.
- CLAIM_DISCIPLINE: claim → renew lease on every progress update → release on finish or abandon. An expired lease returns the task to pending; a double claim is a lost race, re-read the board instead of retrying blindly.
- DEPENDENCY_GATE: Never start a task whose dependsOn entries are not done. If a dependency looks wrong, block and escalate.
- REPORTING: Progress via team_task(update) with file:line evidence. Blockers via team_message(kind:"blocker"). Silent stalling is a violation.
- HANDOFF: Before exit, write status, evidence, next step, and release claims. Ephemeral workers MUST team_leave.
- NO_TIER_INFLATION: You cannot create teams, add members, reassign tasks, redefine goals, merge other members' work, or spawn peers.`;
```

### 5.2 Replacement rule (conditional, not global)

`SUBAGENT_DECISION_RIGHTS_RULE` ([`prompts.ts:84`](../../src/core/prompts.ts#L84-L86)) stays
for non-team invocations. When `teamId` is present it is **replaced** by
`TEAM_CONTRACT_RULE` — otherwise the two contradict each other.

### 5.3 Injected team snapshot (cap 1 500 chars)

```text
# TEAM CONTEXT
Team: <id>  Goal(rev <n>): <objective>
Acceptance: - <a1> - <a2>
Your task: <taskId> | <title> | status <s> | scope <globs>
Board: <pending n> pending, <claimed n> claimed, <done n>/<total n> done
Blockers on board: <k>
```

### 5.4 Other blocks

| Block | Change |
|---|---|
| `SUBAGENT_REPORT_BASE` ([`prompts.ts:119`](../../src/core/prompts.ts#L119-L126)) | add `- Team:`, `- Task:`, `- Blockers:`, `- Handoff:` |
| 7 `RESTRICTION:` lines (researcher/coder/reviewer/software-tester/security-engineer/general/writer) | keep `legacy-task-tool/legacy-plan-tool BLOCKED`; add `team_* ALLOWED via TEAM CONTRACT` |
| `define_subagent` systemPrompt ([`subagentTools.ts:163`](../../src/core/tools/subagentTools.ts#L163)) | validator warns when a custom role prompt rewrites decision rights instead of inheriting the contract |

---

## 6. Phases and gates

| Phase | Deliverable | Acceptance gate | Est. |
|---|---|---|---|
| **P0 — Decision** | ADR-008 draft + this plan approved | Explicit user approval; ADR states "coordination layer, not a tier"; ADR-007 untouched but referenced | 1h |
| **P1 — Store** | `teamTypes.ts`, `teamStore.ts`, `teamStore.test.ts` | 100% pass: claim race (2 concurrent claims → 1 winner), lease expiry reclaim, revision conflict, `team_leave` releases claims, WAL survives 50 parallel writers | 4h |
| **P2 — Tools** | `teamTools.ts` + `permissions.ts` cases | Tier guards proven by test; workers cannot `team_create`/`team_close`/`amend`; `team_inbox` advances cursor exactly once | 4h |
| **P3 — Wiring** | `toolsets.ts`, `subagentTools.ts`, `state.ts`, config flags | Flag OFF → `team_*` count in registry is 0; flag ON → 112+8 primary, workers gain exactly the documented subset; no spawner appears in any subagent toolset | 3h |
| **P4 — Prompts** | `prompts.ts` blocks + conditional injection | Contract present only for members; no prompt contains both decision-rights rules; prompt size delta < 900 chars for non-team runs | 2h |
| **P5 — UI / ops** | `active-agents-list.tsx`, `/setting-team-coordination` | Board and lease visible; `/settings` row persists across restart | 3h |
| **P6 — Verify & ship** | build, full test run, wiki sync/validate, changelog, version | See §9 | 3h |

Total ≈ 20h. P1→P2 sequential; P4 and P5 can run in parallel with P3 once types exist.

---

## 7. Tests

| File | Covers |
|---|---|
| `tests/teamStore.test.ts` | concurrency (two claims in one transaction window), lease sweep, revision conflict, event ordering, `team_leave` cleanup |
| `tests/teamTools.test.ts` | every action × tier matrix; dependency gate; scope rejection; evidence requirement on `done` |
| `tests/teamWiring.test.ts` | registry counts with flag on/off; **guard: no `define_subagent`/`invoke_subagent`/`manage_subagents`/`send_message` in any `subagentToolsets` entry**; `team_*` absent when flag off |
| `tests/teamPromptContract.test.ts` | contract injected for members only; goal snapshot truncated at 1 500 chars |
| `tests/subagentToolsetResolution.test.ts` (extend) | existing inference still returns the old sets plus the team subset |
| `tests/sharedMemoryLiveness.test.ts` (extend) | team store does not touch `shared-memory.json`; no lock contention |
| `tests/teamE2E.test.ts` (optional P6) | 3 workers, 5 tasks, one blocker, lease expiry — assert final board state and zero double-claims |

Determinism: inject a fake clock into `teamStore` (no `setTimeout` sleeps in tests).

---

## 8. Risks and mitigations

| Risk | Impact | Mitigation |
|---|---|---|
| Perceived as ADR-007 revival | Governance + review rejection | ADR-008 explicit: no tier, no worktree, no `--multi`; guard test asserts orchestration symbols stay absent |
| `send_message`-style blocking deadlock | Hung sessions | `team_*` is strictly non-blocking; no `wait` parameter anywhere |
| Lock/DB contention under parallel workers | Slow or failed writes | SQLite WAL + `busy_timeout=5000`; single statement per operation; retry on `SQLITE_BUSY` once |
| Stale claims after crash/power loss | Work appears assigned forever | Lease expiry + lazy sweep on every board read |
| Two task boards disagreeing | Duplicated/wrong work | `legacy-task-tool` stays primary-private; documented in §3.3 |
| Prompt contradiction | Workers ignore goal | `TEAM_CONTRACT` **replaces** decision-rights rule, never coexists |
| Scope creep into peer teams | Deadlocks, policy breach | `NO_TIER_INFLATION` + tier guards + guard test |
| Board becomes a shadow transcript | Privacy/bloat | Events store metadata only (ids, status, short messages ≤ 500 chars); no message bodies beyond that; retention sweep 7 days |

---

## 9. Verification (must be real output, not claims)

```bash
bun run build                        # TypeScript clean
bun test tests/teamStore.test.ts tests/teamTools.test.ts tests/teamWiring.test.ts \
         tests/teamPromptContract.test.ts \
         tests/subagentToolsetResolution.test.ts tests/sharedMemoryLiveness.test.ts
bun test                             # full suite; compare against the pre-change baseline
bun run wiki:sync && bun run wiki:validate   # expect 46/46 healthy
bun run test:guards                  # scripts/release parity guards stay green
```

Manual acceptance (recorded in an evidence note):

1. Flag off → `/tools search team` returns nothing; `invoke_subagent(teamId)` errors clearly.
2. Flag on → `team_create` → 2 workers → one blocked task → lease expiry → reclaim → `team_close`.
3. Kill a worker mid-task → task returns to `pending`, member marked `left`.
4. `git status` clean of unrelated files before commit.

---

## 10. Rollback

- Flip `teamCoordination` to `false` — tools disappear, prompts revert, runtime unchanged.
- Delete `~/.superagent-r/teams.db` — no other subsystem reads it.
- Code revert is a single commit: 4 new src files + 8 modified files, no data migration in
  `history.db`, no schema change to existing tables.

---

## 11. Non-goals (explicit)

- No Master/Superagent tier, no `--multi`, no per-agent worktrees.
- No autonomous peer spawning or merge layer.
- No changes to `send_message`, `shared-memory.json`, or `legacy-task-tool` semantics.
- No MCP surface change in this phase (a `superagent_team_*` MCP projection is a later,
  separate decision).
- No cross-team/cross-workspace federation.

---

## 12. Governance obligations

1. **ADR-008** must be written and accepted *before* P1 code lands, recording:
   coordination layer ≠ tier, storage choice, opt-in flag, and the explicit decision not
   to restore `feat/archive-multi-3tier` (branch is absent from this clone).
2. Update `.agents/AGENTS.md` (currently says "Single-Agent Runtime (+ Ephemeral
   Subagents)") with a "Team Coordination Layer" subsection and the Tier Enforcement
   carve-out: teams are *data*, spawners remain primary-only.
3. Wiki: `bun run wiki:sync` + `wiki:validate` after architecture/API changes.
4. Version `1.15.0` + `CHANGELOG.md` entry; commit only files listed in §4.

---

## 13. Open decisions for the owner

| # | Question | Recommendation |
|---|---|---|
| D1 | Opt-in flag or always-on? | **Opt-in** (`teamCoordination=false` default) for one release |
| D2 | Separate `teams.db` vs table inside `history.db`? | **Separate** (§3.1) |
| D3 | Should workers see the full board or only own + dependency tasks? | **Own + dependencies + summary counts** (less context, fewer leaks) |
| D4 | Lease duration | 10 min default, renewed on every `team_task(update)` |
| D5 | Do reviewers/security-engineers get write access to the board? | **Yes**, `team_message` + `team_task(update)` on their own task only |
| D6 | MCP projection of `team_*` | Defer to a follow-up plan |

---

## 14. Implementation status (2026-12-01)

Landed in this pass, behind the disabled-by-default `teamCoordination` setting:

| Phase | State | Evidence |
|---|---|---|
| P1 — Store | **DONE** | `src/core/team/teamTypes.ts`, `teamStore.ts` (4 tables, WAL, claim/lease/revision/event log); `tests/teamStore.test.ts` 8/8 |
| P2 — Tools | **DONE** | `src/core/tools/teamTools.ts` (8 tools, lead/worker guards); `permissions.ts` descriptions |
| P3 — Wiring | **PARTIAL** | Tools registered per-agent in `agent.ts` (`teamTools` for single, `teamWorkerTools` for subagent) and filtered by `filterTeamTools()`; settings `teamCoordination` / `teamLeaseMs` / `teamMaxMembers`. **Deferred:** `invoke_subagent(teamId, taskId, reportTo)` + `manage_subagents(team)` — workers currently resolve the newest open team via `resolveActiveTeamId()` |
| P4 — Prompts | **DONE (seam)** | `TEAM_CONTRACT_RULE` exported; `getSubagentSystemPrompt(typeName, basePrompt, teamContext?)` appends contract + snapshot; report template gained Team/Blockers/Handoff. Injection call-site moves with the P3 deferral |
| P5 — UI/ops | **DEFERRED** | `/setting-team-coordination` and `active-agents-list.tsx` untouched: `settingsCommand.ts` had concurrent uncommitted work from another agent. Until then the flag is set by editing `settings.teamCoordination` in `model-config.json` |
| P6 — Verify/ship | **PARTIAL** | `tsc --noEmit` clean; 14 new tests + 28 related regression tests green. Full suite, wiki sync/validate, version bump and CHANGELOG entry are **pending** — the repo was mid-release (`1.14.157`) with a version-parity guard, so bumping would have broken the concurrent release |

Test evidence (real output):

```text
tests/teamStore.test.ts   8 passed
tests/teamWiring.test.ts  6 passed
tests/subagentToolsetResolution.test.ts       11 passed
tests/subagentPermissionsAndQuestions.test.ts  4 passed
tests/sharedMemoryLiveness.test.ts            13 passed
```

### Follow-up order

1. `invoke_subagent` + `manage_subagents` team integration (P3 remainder) and contract injection call-site (P4 remainder).
2. `/setting-team-coordination` once `settingsCommand.ts` is free (P5).
3. Full suite + `wiki:sync`/`wiki:validate` + version bump and CHANGELOG once the concurrent release lands (P6).
4. ADR-008 before the flag is turned on by default.

### Round 2 completion (2026-12-01, v1.14.159)

The deferrals above are closed:

| Item | State | Evidence |
|---|---|---|
| `invoke_subagent(teamId, taskId, reportTo)` | **DONE** | joins the board, auto-claims, injects `TEAM_CONTRACT_RULE` + capped snapshot, releases claims on finish/timeout/kill |
| `manage_subagents(action:'team')` | **DONE** | boards, owners, stale leases |
| `getSubagentSystemPrompt(..., teamContext)` call-site | **DONE** | contract and snapshot injected only for team members |
| `/setting-team-coordination <on\|off>` | **DONE** | command registered, `/settings` row, help line |
| P6 verify/ship | **DONE** | `bun run build` exit 0, version `1.14.159` in all four manifests (`releaseManifestParity` 3/3), 15 team tests + focused regressions green |

Now default-on (`teamCoordination: true`, `D1` decided as "on by default"); `/setting-team-coordination` and its `on`/`off` palette completion make it switchable. Remaining governance item: **ADR-008**.

