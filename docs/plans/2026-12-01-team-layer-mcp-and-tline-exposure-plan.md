# Team Layer Exposure — MCP and T-Line Plan

**Date:** 2026-12-01
**Status:** PROPOSED — no code changed yet
**Depends on:** [Team Coordination Layer](2026-12-01-subagent-team-coordination-layer-master-plan.md) (shipped, `teamCoordination` default on)
**Scope:** expose the existing team goal/task board to MCP clients and to T-Line; do not change board semantics

---

## 1. Current state (verified, not assumed)

| Surface | Today | Evidence |
|---|---|---|
| Agent tools | 8 `team_*` tools available when `teamCoordination` is on | `src/core/tools/teamTools.ts` |
| MCP | **No team tools** | zero `team_` matches under `src/core/mcp/`; `MCP_TOOL_DEFINITIONS` is a curated `superagent_*` list |
| T-Line chat | Agent-side tools come from the Core agent assembly, so the flag governs it | `src/core/agent.ts` assembly; T-Line transport is a separate repo, not verified here |
| T-Line task runtime | **No team tools** | `assistantTaskRuntime.ts` filters `superagentToolset` by `domain.toolNames`, and no domain lists `team_*` |
| T-Line UI | **No board view** | `tlineAgentTimeline.ts` records tool events without args/results by design |

MCP infrastructure that this plan must respect:
`MCP_TOOL_DEFINITIONS` + dispatch switch (`superagentMcpServer.ts`), `MCP_TOOL_CLASSIFICATION` / `DISABLED_MCP_TOOLS` / `PRIVILEGED_MCP_TOOLS` (`mcpToolPolicy.ts`), the safe-only allowlist in `mcpHttpTransport.ts`, and per-call audit.

---

## 2. MCP track (M)

### 2.1 Tool surface

| MCP tool | Class | Why |
|---|---|---|
| `superagent_team_status` | **safe** | read board: goal, members, tasks, stale leases |
| `superagent_team_inbox` | **safe** | read events after a cursor (advances the caller's cursor) |
| `superagent_team_goal_get` | **safe** | read the shared objective + acceptance |
| `superagent_team_task_list` | **safe** | list tasks with owner/status (subset of status, kept for narrow clients) |
| `superagent_team_create` | **dangerous** | creates a team and a goal (mutates shared state) |
| `superagent_team_task` | **dangerous** | `add` / `claim` / `update` / `release` / `remove` |
| `superagent_team_message` | **dangerous** | posts a note/blocker/handoff to the board log |
| `superagent_team_close` | **dangerous** | closes the board |

Deliberate: **no** `superagent_team_goal_amend` in v1 (goal rewrites over a tunnel are the highest-risk mutation); add it only after an operator-approval path exists.

### 2.2 Invariants that must hold

1. **Per-call owner, not the ambient chat YOLO.** A team call derives its actor from the MCP session identity (`mcp:client:<id>` or an explicit `as_agent` bound to that session), never from `agentLocalStorage`.
2. **Safe-only owners stay safe.** A safe-only MCP owner lists only the four `safe` tools; dangerous team tools are never discoverable there.
3. **Allowlist is a hard ceiling.** An explicit `allowedTools` list is never widened by `--allow-dangerous`.
4. **Audit every attempt**, including allowlist-denied ones, with tool name + team id + task id (no message bodies beyond 500 chars, same cap as the agent tool).
5. **No cross-workspace board access.** `team_*` resolves the team of the requesting session's workspace; an explicit `teamId` from another workspace is rejected.
6. **Transport scopes unchanged.** Safe tools require read scope, dangerous require write scope, exactly as `mcpToolPolicy` already does for existing tools.

### 2.3 Files

| File | Change |
|---|---|
| `src/core/mcp/tools/teamMcpTools.ts` | **new** — definitions, `TEAM_MCP_TOOL_CLASSIFICATIONS`, dispatcher that maps MCP args → the existing store/tool logic |
| `src/core/mcp/superagentMcpServer.ts` | import the new definitions + dispatch cases |
| `src/core/mcp/mcpToolPolicy.ts` | merge `TEAM_MCP_TOOL_CLASSIFICATIONS`; decide `PRIVILEGED_MCP_TOOLS` membership (none planned) |
| `src/core/mcp/mcpCapabilityMatrix.ts` | scope mapping comes from classification; verify no hardcoded list needs the new names |
| `docs/wiki/03-api-and-contracts.md`, `05-features.md` | MCP contract + feature docs |

### 2.4 Tests

- `tests/mcpTeamTools.test.ts`: every definition has a classification (the existing parity guard pattern), safe list contains exactly the four read tools, dangerous list exactly the four mutating ones.
- Allowlist: a safe-only owner cannot list/call a dangerous team tool; an explicit allowlist denies a non-listed safe tool.
- Actor isolation: two MCP sessions on the same board claim different tasks; a lost claim returns the winner instead of double-assigning (reuses store guarantees).
- Redaction: audit record contains task ids but not full message bodies beyond the cap.
- Cross-workspace: `teamId` from another workspace is rejected.

---

## 3. T-Line track (T)

### 3.1 Read endpoint (new)

`GET /api/team/state?teamId=` → read-only snapshot:

```json
{ "team": { "id": "...", "goal": {...}, "status": "open" },
  "members": [{ "agentId": "...", "role": "coder", "status": "active" }],
  "tasks": [{ "id": "t1", "title": "...", "status": "claimed", "assignee": "...", "leaseExpiresAt": 0 }],
  "counts": { "pending": 0, "claimed": 1, "done": 3 } }
```

- Same owner-authentication gate as the existing T-Line HTTP surface (`TLINE_HTTP_ACTIONS` + session owner).
- Read-only: no mutation endpoint in v1. Mutations stay in the agent (`team_task`) or MCP, so there is exactly one write path per surface.
- Add a `team_state` action to `TLINE_HTTP_ACTIONS` and to `buildTlineCapabilityManifest` so an older desktop hides the panel instead of erroring.

### 3.2 Task-runtime domains

`assistantTaskRuntime.ts` filters `superagentToolset` by `domain.toolNames`. Add the worker subset (`team_task`, `team_status`, `team_message`, `team_inbox`, `team_leave`) to the domain(s) that already own implementation work, so a T-Line task can claim and report board tasks. Lead-only tools (`team_create`, `team_close`) are **not** added: a T-Line task is not the lead.

### 3.3 Desktop UI (separate repo)

1. Focused task from a board row → opens the same chat for that agent/task.
2. Board panel: goal line, progress, per-task owner + lease countdown, blocker badges.
3. Live refresh: poll `team_state` every 5 s while the panel is open (same rationale as the CLI: no `fs.watch`, no long-lived socket for a read model).
4. Explicit "no board" empty state when `teamCoordination` is off; no error toast.

### 3.4 Files

| File | Change |
|---|---|
| `src/serverRoutes.ts` | `GET /api/team/state` handler (workspace-scoped, owner-authenticated) |
| `src/core/channels/tlineCapabilities.ts` | `team_state` in `TLINE_HTTP_ACTIONS`, manifest version note |
| `src/core/assistant/assistantTaskRuntime.ts` | worker-subset team tools in the relevant `domain.toolNames` |
| T-Line repo | board panel + poller + empty state (separate repo, separate PR) |

### 3.5 Tests

- Route test: owner-authenticated read succeeds; unauthenticated/other-owner read fails closed.
- Route returns the same counts as `team_status` for the same board (single source of truth).
- Capability manifest includes `team_state`, and an older manifest without it still loads.
- Task runtime: a task-domain agent can call `team_task(claim)` and cannot call `team_create`.
- Empty board → `{ team: null }` (not 404), so the client renders an empty state.

---

## 4. Phases and gates

| Phase | Deliverable | Gate |
|---|---|---|
| **M1** | `teamMcpTools.ts` + classifications | parity test green: every definition classified exactly once |
| **M2** | dispatch wiring + audit | safe-only owner cannot see dangerous team tools; audit contains ids only |
| **M3** | allowlist/scope/workspace tests | all four deny paths proven; no YOLO elevation |
| **T1** | `GET /api/team/state` + capability entry | owner-auth test green; counts match `team_status` |
| **T2** | task-domain toolNames | lead-only tools absent from the domain; worker subset present |
| **T3** | T-Line UI (other repo) | panel renders live board, empty state, lease countdown |
| **R** | docs + release | wiki sync/validate, version bump, CHANGELOG |

M1–M3 and T1–T2 can run in parallel; T3 depends on T1 being deployed.

---

## 5. Risks

| Risk | Mitigation |
|---|---|
| MCP client rewrites the shared goal | no `goal_amend` in v1; lead-only tools are dangerous + opt-in |
| Two writers racing on one task over MCP | the store's conditional claim already returns the winner; surface it, never retry blindly |
| Safe-only owner widening | classification is per tool name; allowlist is a ceiling; tests prove it |
| T-Line panel leaking other workspaces | workspace-scoped resolution on the route, not client-supplied paths |
| Polling load | 5 s while the panel is open only; server returns a compact snapshot |

## 6. Rollback

- MCP: remove the `team_*` names from the definitions list; existing clients lose four read tools and four dangerous ones. No board data changes.
- T-Line: remove the `team_state` capability entry; the desktop hides the panel. The route can stay (read-only) with no client.

## 7. Verification commands

```bash
bun --bun x tsc --noEmit
bun run build
bun --bun x vitest run tests/mcpTeamTools.test.ts tests/mcp*.test.ts tests/tline*.test.ts
bun run wiki:sync && bun run wiki:validate
bun run test:guards
```

## 8. Decisions needed

| # | Question | Recommendation |
|---|---|---|
| D1 | Include `team_goal_amend` over MCP? | **No** for v1 |
| D2 | T-Line mutation endpoint (claim/complete from desktop)? | **No** for v1 — one write path (agent/MCP) |
| D3 | MCP actor identity | explicit `as_agent` bound to the session; default `mcp:<clientId>` |
| D4 | Board retention for closed teams | keep 30 days, prune with the transcript retention |

---

## 9. Implementation status (2026-12-01)

### MCP track — shipped

| Item | Evidence |
|---|---|
| `src/core/mcp/tools/teamMcpTools.ts` (new, 661 lines) | 8 definitions + `TEAM_MCP_TOOL_CLASSIFICATIONS` + `dispatchTeamMcpTool` |
| `superagentMcpServer.ts` | +13 lines: import, `...TEAM_MCP_TOOL_DEFS`, one dispatch fall-through case |
| `mcpToolPolicy.ts` | +2 lines: merge the classifications |
| `registeredFileToolGate.ts` | +8 names in `CERTIFIED_NON_FILE_TOOLS` (integration fix found by the MCP worker; the board is app-owned SQLite, never a caller path) |
| `tests/mcpTeamTools.test.ts` | 8 tests: schema presence, 4/4 split, no `goal_amend`, safe-only selection, flag-off error on both dispatcher and `tools/call`, status read, claim actor `mcp:<16 hex>`, lead lifecycle |
| Regression | `mcpServer` 23, `mcpToolGateway` 7, `mcpPolicyReadinessReport` 3, `mcpTrayToolInventory` 3, `mcpFilePolicyMatrix` 4, `mcpAllToolsContractE2E` 3 → **51/51 across 7 files** |

Actor identity: `mcp:<sha256(transport identity + stable connection key)>`; lead = the MCP actor recorded in `team.createdBy`; every other MCP client is a worker.

### Deviations from the original plan — status after the workspace wave

| # | Original deviation | Now |
|---|---|---|
| 1 | Workspace scoping not enforced | **Closed.** Store column + normalizer, and `getTeamForWorkspace(teamId, workspace?)` rejects a foreign explicit `teamId` (`undefined` → "not found for this workspace"); legacy `NULL` boards stay visible everywhere by design. Agent tools, subagent team context, MCP dispatch and the T-Line route all resolve through it. |
| 2 | Safe-only owners cannot see the four read tools | **Closed.** The four safe team tools are in `R1_OWNER_TOOLS`; the four dangerous ones stay excluded. **Caveat:** an R1 owner with *zero* project grants still hits the pre-existing `[PROJECT_GRANT_MISSING]` default-deny, because `_inbox` advances a durable cursor and is not stateless metadata. The R1 test grants a project capability, which is the normal R1 state. |
| 3 | Gateway does not eagerly advertise team tools | **Closed for the safe four.** They are in `MCP_GATEWAY_EAGER_CORE_TOOL_NAMES`; the dangerous four stay discoverable only through `superagent_tool_search`/`_execute`. |
| 4 | Audit content code-read, not asserted | **Closed.** `tests/mcpTeamPolicy.test.ts` asserts the real JSONL sink: tool name + `teamId`/`taskId` present, a 4 000-char message body absent, `args` bounded < 600 bytes. |
| 5 | HTTP/OAuth round-trip unproven | **Closed.** `tests/mcpTeamHttpRoundtrip.test.ts` starts the real transport on `127.0.0.1:0`, drives independent stateless POSTs with a production bearer token, and proves actor stability *behaviourally*: create records `createdBy = mcp:<16 hex>`, a later stateless request reads that board, and a lead-only `task add` succeeds — while a different token yields a different actor and a safe-only listener rejects `team_create`. Six consecutive green runs, no fixed port, no leaked listeners. |
| 6 | Desktop panel missing | **Closed in the T-Line repo** (commit `84df653`, pinned by conformance test `acd497f`): `SuperAgentTeamBoard.tsx` + `superAgentTeamState.ts` + a backend proxy, gated on the `team_state` capability. Verified contract-compatible field by field against `TeamStatePayload` (13 paths match; T-Line's validator is only laxer), T-Line team tests pass 41/41, and no file needed changing on either side. |
| 7 | POSIX workspace branch unexecuted | **Closed via CI.** `.github/workflows/quick-guards.yml` (already `ubuntu-24.04`) gained a `Team workspace scoping (POSIX branch)` step running the workspace suites on Linux, so the POSIX comparison path executes instead of being inspected on Windows only. The step's command was verified locally (16/16) and the workflow YAML parses under `yaml@2.9.1`. |


### Decision record

Governance closed: **ADR-008** ("Team Coordination Layer: a shared goal and task board on the single-agent runtime") in `docs/wiki/07-adrs-and-decisions.md`, `Supersedes: None — explicitly does not supersede ADR-007`.



### T-Line track — shipped (server side)

| Item | Evidence |
|---|---|
| `src/serverRoutes.ts` | `TeamStatePayload`, `emptyTeamStatePayload()`, `buildTeamStatePayload()` and `GET /api/team/state` (+123 lines). Auth reuses the T-Line inspection gate (`resolveWorkspacePath` + `resolveSession`, `clientMode==="tline"`, workspace must match) → **403** fail closed; non-GET → **405**; layer off / no board → **200** empty, never 404 |
| `src/core/channels/tlineCapabilities.ts` | `team_state` appended to `TLINE_HTTP_ACTIONS` (+6 lines); additive action, `schemaVersion` stays 1 |
| `src/core/assistant/assistantTaskRuntime.ts` | `TASK_RUNTIME_TEAM_TOOL_NAMES` (5 claim/report tools), flag-gated union into the catalog, pure `taskRuntimeTeamToolNames` / `filterTaskRuntimeTools` so the model catalog and executor allowlist agree (+51 lines) |
| `tests/tlineTeamState.test.ts` | 9 tests: payload/counts vs `listTasks`, empty store, flag off, foreign `teamId`, auth fail-closed (4 shapes), manifest entry, tool filter (5 present, `team_create`/`team_close`/`team_goal` absent) |
| `tests/tlineCapabilities.test.ts` | expected read-action list updated with `team_state` (the mandated additive change) |
| Regression | `tlineInspection` 5, `tlineTaskFeed` 5, `tlineTaskSnapshot` 5 → **77/77 across 12 MCP+T-Line files**; team/subagent set **78/78** |

`teamId` is *validated, not looked up* — omitted means the newest open team, anything else is 403, so a client cannot select an arbitrary board. The payload's `blockers` is a count and `counts.claimed` folds `in_progress`, matching `team_status`.

### T-Line deviations

1. **Desktop UI (T3) is not in this repo.** The panel, poller and empty state live in the T-Line repo; the server side is ready and capability-declared.
2. **No mutation endpoint**, per D2: claiming and reporting happen through the task runtime tools only, so there is still one write path per surface.
3. **No live socket test.** The route is exercised through the real `handleServerRoute` with a production-shaped `ctx`; the outer bearer gate is unchanged and was not re-tested.


