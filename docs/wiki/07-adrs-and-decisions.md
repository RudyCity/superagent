# 07. Architecture Decision Records (ADRs)

This document records the foundational architectural decisions made in Superagent following the MADR (Markdown Architecture Decision Record) standard.

---

## ADR-001: 3-Tier Multi-Agent Hierarchy & Git Worktree Isolation

- **Status**: Superseded on 2026-11-30 by ADR-007
- **Date**: 2026-03-01
- **Deciders**: Architecture Core Team
- **Superseded because**: the 3-tier hierarchy and its per-Superagent worktree lifecycle were hard-retired in favour of one single-agent mode with ephemeral subagents. See [the 2026-11-30 retirement record](../archive/2026-11-30-multi-3tier-retirement.md).

> Historical record: the decision below was implemented and later superseded. Do not use it as current guidance.

### Context & Problem Statement
Direct LLM multi-file modifications in a single workspace often lead to file contention, broken intermediate builds, lost changes during rollback, and context window bloat when attempting complex features with multiple parallel roles.

### Decision
Implement a strict 3-tier hierarchy:
1. **Master Agent (Tier 1)**: Acts as the high-level planner and orchestrator in the main repository. Prohibited from editing files directly.
2. **Superagent (Tier 2)**: Allocated a dedicated Git worktree (`~/.superagent-r/worktrees/<name>`) and feature branch (`feature/<name>`) to build, run, and verify features in isolation.
3. **Subagent (Tier 3)**: Ephemeral agents (`researcher`, `coder`, `reviewer`, `tester`) that execute atomic sub-tasks inside the parent Superagent's worktree.

### Consequences
- **Positive**: Complete filesystem and git branch isolation between concurrent features. Zero risk of dirtying the main working tree.
- **Positive**: Clean context boundaries per tier.
- **Negative**: Requires Git 2.30+ worktree support on the host machine.

---

## ADR-002: SQLite as Single Source of Truth for Session Transcripts

- **Status**: Accepted & Implemented
- **Date**: 2026-04-15
- **Deciders**: Storage & Performance Team

### Context & Problem Statement
Storing conversation transcripts as large JSON files causes excessive disk I/O on every turn, makes cross-session full-text search inefficient, and risks data corruption on abrupt process exits.

### Decision
Migrate all chat transcripts, dialogue turns, tool calls, and execution metadata to SQLite (`~/.superagent-r/history.db`) with Write-Ahead Logging (WAL) and an FTS5 full-text search virtual table. Historical `.json` files are preserved as 0-byte markers solely for path resolution and artifact anchoring.

### Consequences
- **Positive**: ACID compliance prevents corrupted transcripts.
- **Positive**: Instant BM25 full-text search across millions of tokens via FTS5.
- **Positive**: Sub-millisecond turn persistence and indexing.

---

## ADR-003: Zero `process.env` Dependency for Configuration

- **Status**: Accepted & Implemented
- **Date**: 2026-05-10
- **Deciders**: Security & Runtime Team

### Context & Problem Statement
Relying on `.env` files and `process.env` variables created severe issues with credential leakage, multi-provider collision, tier model overrides, and background subagent state desynchronization.

### Decision
Completely eliminate `process.env` for all AI providers, API keys, presets, tier models, and system settings. Store all runtime configuration exclusively in `~/.superagent-r/model-config.json` accessed through typed helper functions in `src/core/config/jsonConfig.ts` and `src/core/config/providers.ts`.

### Consequences
- **Positive**: Clear multi-provider profiles with instant switching without restarting the process.
- **Positive**: Per-tier model assignments (e.g. Master uses Sonnet, Subagents use Haiku or Flash).
- **Positive**: Absolute security and isolation against accidental environment variable exposure.

---

## ADR-004: Serverless WebSocket Bridge for Remote Chrome Control

- **Status**: Superseded for new installations; original backend retained for compatibility
- **Date**: 2026-06-20
- **Deciders**: Integrations Team

**Historical decision superseded for new installations (11 November 2026):** the standalone Remote Chrome extension package referenced below was removed. Current supported paired browser automation uses `chrome-extension-delegate/` with an authenticated bridge on port 17341 and explicit CDP opt-in. The port 9223 backend is temporarily retained for legacy compatibility; this ADR records the original design, not current installation guidance.

### Context & Problem Statement
Automating browser tasks typically requires heavy Puppeteer or Playwright instances that consume gigabytes of RAM, cannot access existing user sessions/logins, and frequently encounter anti-bot bot-detection challenges.

### Decision
Implement a serverless WebSocket server (`src/core/tools/remoteChromeBridge.ts`) listening on `ws://127.0.0.1:9223`. Pair this with a lightweight Manifest V3 Chrome extension (`chrome-extension-remote/`) that developers install in their normal Chrome browser profile.

### Consequences
- **Positive**: Zero overhead; connects directly to the developer's active browser profile with pre-authenticated sessions.
- **Positive**: Fast DOM extraction, clicks, navigation, and screenshots without spawning headless processes.
- **Negative**: Requires the developer to have Chrome open with the remote extension installed when running browser tasks.

---

## ADR-005: Pluggable Context Window Compaction Architecture

- **Status**: Accepted & Implemented
- **Date**: 2026-07-12
- **Deciders**: Context Engine Team

### Context & Problem Statement
Long-running multi-agent coding sessions easily exceed 128k/200k token context limits. Uncontrolled truncation causes catastrophic loss of original user constraints and architectural plans.

### Decision
Build a centralized `ContextManager` with pluggable strategies:
1. **`PinningStrategy`**: Automatically detects and locks crucial architectural requirements and pinned items (`is_pinned = 1`).
2. **`SummarizationStrategy`**: Prompts the LLM (or uses heuristic fallback) to create structured semantic checkpoints for completed milestones.
3. **`PruningStrategy`**: Selectively strips large obsolete tool outputs while retaining summaries.

### Consequences
- **Positive**: Sessions can run indefinitely without hitting context limits or losing core instructions.
- **Positive**: Real-time token tracking calibrated to specific model tokenizers via `tiktoken`.

---

## ADR-006: MCP Tunnel Dual Auth Modes for ChatGPT Compatibility

- **Status**: Accepted & Implemented (v1.7.0)
- **Date**: 2026-10-06
- **Deciders**: Integrations Team

### Context & Problem Statement
The /muse tunnel start --mcp command exposes a Streamable HTTP MCP server through a public Cloudflare quick tunnel with a single static Bearer token. This works for generic MCP clients but is incompatible with ChatGPT remote MCP requirements: OAuth 2.1 authorization-code plus PKCE, protected-resource discovery, per-session lifecycle, and approval-gated tool access. Changing the default auth behavior would break existing static-Bearer clients.

### Decision
Support two explicit authentication modes on the MCP tunnel:

1. **static-bearer** (default): existing behavior preserved - one transient Bearer token, constant-time comparison, safe-tool allowlist. Backward compatibility is guaranteed; no silent behavior change.
2. **oauth**: OAuth 2.1 authorization-code plus PKCE flow for ChatGPT. Exposes public discovery endpoints:
   - GET /.well-known/oauth-protected-resource (protected-resource metadata)
   - GET /.well-known/oauth-authorization-server (authorization-server metadata)
   - Owner-consent authorization endpoint plus token endpoint (code exchange, refresh rotation).
   - Unauthenticated /mcp requests receive a standards-shaped WWW-Authenticate: Bearer challenge pointing at the protected-resource metadata URL.

/mcp remains the canonical MCP endpoint in both modes. OAuth metadata endpoints are public discovery endpoints and never require the MCP access token.

### Security Boundary
The Cloudflare tunnel URL is public. Authorization, session ownership, and tool authorization are enforced inside the MCP server - never by URL obscurity. The tunnel only provides transport.

### ChatGPT Acceptance Target
- OAuth 2.1 authorization-code plus PKCE (S256) completes end-to-end.
- Protected-resource and authorization-server metadata are discoverable.
- WWW-Authenticate challenges are returned for unauthenticated requests.
- Per-session transport isolation; reconnect with the same mcp-session-id works.
- Safe tools callable after approval; dangerous tools remain opt-in and gated.

### Consequences
- **Positive**: Generic MCP clients keep working unchanged (static-bearer default).
- **Positive**: ChatGPT can connect via standards-compliant OAuth without custom client work.
- **Negative**: OAuth mode adds operational surface (consent page, token lifecycle, session registry).
- **Negative**: Two auth paths must be maintained and tested; dangerous tools require OAuth mode for ChatGPT write access.

---

## ADR-007: Retire the 3-Tier Multi-Agent Orchestration

- **Status**: Accepted & Implemented
- **Date**: 2026-11-30
- **Deciders**: Architecture Core Team
- **Supersedes**: ADR-001

### Context & Problem Statement
ADR-001 introduced a Master Agent that planned and merged work, Superagents that owned isolated Git worktrees, and Subagents that ran atomic tasks. In practice the orchestration tier and the per-Superagent worktree lifecycle carried a second execution mode through every layer: the CLI flag, the model-preset schema, prompts, toolsets, server endpoints, and a dedicated dashboard. That surface was expensive to maintain and verify, it split model configuration and session behaviour into parallel branches, and the single-agent loop could already delegate atomic work to ephemeral subagents.

### Decision
Hard-retire the `--multi` 3-tier orchestration. Superagent keeps exactly one execution mode: a single primary agent that can still spawn ephemeral subagents through `invoke_subagent`, `define_subagent`, `send_message`, and `manage_subagents` in `src/core/tools/subagentTools.ts`. The primary agent runs `superagentToolset`; subagents run their role-scoped toolsets from `subagentToolsets`.

Removed files: `src/core/masterAgent.ts`, `src/core/tools/superagentTools.ts`, `src/core/tools/superagentRegistry.ts`, `src/core/workspaceIsolation.ts`, `src/core/config/executionMode.ts`, `src/components/multi-agent-dashboard.tsx`, `src/components/dashboard/`, `src/hooks/useDashboard*.ts`, and `src/utils/dashboardLogFormatter.tsx`.

Removed symbols include `masterToolset`, `ORCHESTRATION_TOOL_NAMES`, `MASTER_AGENT_SYSTEM_PROMPT`, `SUPERAGENT_SYSTEM_PROMPT`, `invokeSuperagentTool`, `awaitSuperagentsTool`, `mergeSuperagentsTool`, `manageSuperagentsTool`, `defineSuperagentTool`, `sendMessageToSuperagentTool`, `readPeerSuperagentFileTool`, `listPeerSuperagentsTool`, `MasterAgent`, `validatePostMerge`, `resolveFileConflicts`, `parseConflictHunks`, `detectPackageManager`, `setupWorkspaceForSession`, `pruneWorktrees`, `resolveModelExecutionMode`, the `--multi` CLI flag, and the `SUPERAGENT_MULTI` environment variable.

Removed server endpoints: `/api/superagents/message`, `/api/superagents/invoke`, and `/api/superagents/manage`. `/api/orchestration/*` belongs to the separate CLI-Bridge feature and is unaffected.

### Consequences
- **Positive**: One execution mode, one model-preset path, one toolset story, and no dashboard state to keep in sync.
- **Positive**: Subagent delegation stays available for atomic work, with per-subagent model overrides.
- **Negative**: No built-in branch-level isolation for parallel feature work; explicit `git_worktree` operations or CLI-Bridge delegate jobs are the remaining isolation mechanisms.
- **Negative**: Existing config files and sessions need the compatibility path documented in the archival record.
- **Neutral**: ADR-001 is retained as a historical record only.

### How to Revive
Revival is a new decision, not a flag flip. Restore the deleted files and symbols from the last commit before the retirement commit(s) on `feat/archive-multi-3tier`, re-add the CLI flag, preset schema, toolsets, prompts, dashboard and hooks, server endpoints, and `SUPERAGENT_MULTI` handling, then repeat the full verification suite and write a new ADR that supersedes ADR-007. Migration notes and evidence placeholders: [the 2026-11-30 retirement record](../archive/2026-11-30-multi-3tier-retirement.md).

---

## ADR-008: Team Coordination Layer: a shared goal and task board on the single-agent runtime

- **Status**: Accepted & Implemented (v1.14.159, extended by v1.15.1 and v1.15.3)
- **Date**: 2026-12-01
- **Deciders**: Architecture Core Team
- **Supersedes**: None — this ADR explicitly does **not** supersede ADR-007

> This ADR adds a **coordination layer on top of the single-agent runtime**. It does not restore the retired tier: no Master Agent, no per-agent worktrees, no `--multi`, no `superagentTools.ts`. The decision in ADR-007 remains in force unchanged.

### Context & Problem Statement
ADR-007 retired the 3-tier hierarchy on 2026-11-30 and left exactly one execution mode: a single primary agent that can spawn ephemeral subagents. That mode delegates atomic work well and parallel work badly. Subagents are ephemeral, their registry is a global in-memory map, and their only durable output is the report that returns to the parent. Two subagents started in the same turn therefore have no shared state: neither can see what the other was asked to do, who owns which file, or whether a prerequisite is finished. Coordination had to be relayed through the parent, which serializes it.

The existing messaging primitives do not close that gap. `send_message` is synchronous by default, so a worker that asks a peer a question and waits blocks its own turn and can deadlock two peers waiting on each other; subagents never receive `manage_tasks`, and `save_shared_memory` is hard-blocked for them. The result was the predictable failure mode of parallel delegation: duplicated work, contradictory edits, and no auditable record of who did what.

ADR-007's own "How to Revive" clause sets the governance bar: restoring multi-agent orchestration is "a new decision, not a flag flip" and needs a new ADR that supersedes ADR-007. Two facts made a straight revival the wrong answer. First, the expensive part of ADR-001 was never the sharing — it was the second execution tier carried through the CLI flag, the model-preset schema, prompts, toolsets, server endpoints and a dedicated dashboard. A durable board is **data**, not a tier, and it needs none of that surface. Second, ADR-007's revival path (restore the deleted files from `feat/archive-multi-3tier`) is unavailable in this clone — the branch is absent, so the choice was between building a layer or having no coordination at all. The retirement was therefore respected, not reversed: the coordination layer was built new on top of the one remaining execution mode.

### Decision
1. **One shared goal and one claimable board, in a dedicated store.** `~/.superagent-r/teams.db` is a separate SQLite file opened through the existing `createSqliteDb` driver with WAL, `synchronous=NORMAL`, `foreign_keys=ON` and `busy_timeout=5000`. It holds four tables (`teams`, `team_members`, `team_tasks`, `team_events`) created idempotently. A separate file was chosen over a table inside `history.db`: a shared board is a concurrent-writers problem that the JSON + spin-lock pattern cannot serve, `historyDb.ts` is already over the repo's 1 000-line cap, and an independent file keeps board corruption from taking down transcripts (and vice versa).

2. **The invariants live in the store, not in prompts.** `teamStore` enforces: a single goal per team, amended only with a matching `expectedRevision`; one claim per task via a conditional `UPDATE ... WHERE assignee IS NULL OR assignee = ?` (`changes === 0` is a lost race and returns the winner instead of double-assigning); a dependency gate that refuses a claim while any `dependsOn` task is not `done`; lease expiry (10 min default, clamped 30 s–60 min) with a lazy sweep on board read and on claim that returns abandoned work to `pending` and writes a `task.reclaimed` event; revision conflict detection on task updates; `status: "done"` rejected with zero evidence entries; and `team_leave` / kill / timeout / failure releasing every claim the member holds so an aborted worker never strands a task. Closing a team requires all tasks terminal unless the lead closes with `outcome: "aborted"`.

3. **Star topology, spawners stay primary-only.** The primary agent is the lead; ephemeral subagents are workers; there is no peer spawning and no merge tier. The `team_*` family has eight tools — `team_create`, `team_goal`, `team_task`, `team_status`, `team_message`, `team_inbox`, `team_leave`, `team_close`. The primary toolset gets all eight; subagents get six, with `team_create` and `team_close` withheld so a worker cannot reshape or dissolve the team. Guards check the caller's tier and membership, not the prompt. Messaging is an append-only event log with a per-member cursor (`team_inbox`), so nothing in the layer ever blocks on another agent — the deliberate fix for the `send_message` deadlock risk.

4. **`teamCoordination` defaults to on, with a kill switch.** `settings.teamCoordination` defaults to `true`; `/setting-team-coordination on|off` toggles it, and when off the tools are filtered out of the assembled toolset so the model never sees one it cannot use. Board data survives a toggle: leases expire lazily, and re-enabling resumes from the same state.

5. **The board is workspace-scoped.** The `teams` table carries a `workspace` column added by an idempotent `ALTER` migration with **no backfill** — pre-existing rows stay `NULL` and remain visible from every workspace, because guessing a workspace for an old board would silently move it. One normalizer serves both write and match: trim → absolute path → trailing separator stripped (a bare root such as `C:\` is kept intact), with `COLLATE NOCASE` on Windows. Every surface resolves the workspace itself rather than trusting a client argument: the agent tools derive the calling agent's `workingDirectory`, MCP reads the value the server already resolved for the dispatch, and the T-Line route uses the workspace its session gate validated.

6. **MCP exposure is 8 tools with a 4/4 split.** `superagent_team_status`, `_inbox`, `_goal_get` and `_task_list` are **safe** reads; `superagent_team_create`, `_task`, `_message` and `_close` are **dangerous** mutations that require the existing `--allow-dangerous` opt-in plus write scope. The actor is derived from the verified transport session, never from the ambient chat: `mcp:<sha256(transport identity + stable session key)[:16]>`. The client recorded in `team.createdBy` is the lead and may add/remove tasks and close the board; every other MCP client is a worker. `superagent_team_goal_amend` is deliberately **absent** in this version — rewriting the shared objective over a tunnel is the highest-risk mutation and has no operator-approval path yet. The flag is checked before any store call, so a disabled layer never creates or opens `teams.db`.

7. **T-Line gets a read path, not a second write path.** `GET /api/team/state` returns a compact board projection (goal, members, tasks, counts; `blockers` is a count) and reuses the existing T-Line inspection gate: no valid `tline` session bound to that workspace fails closed with 403, a non-GET is 405, and a known `teamId` other than the active team is rejected rather than served. A disabled layer or a missing board returns 200 with an empty payload so an older desktop hides the panel instead of erroring. There is **no** mutation endpoint: claiming and reporting stay in the agent (`team_task`) or MCP, so each surface has exactly one write path. The detached task runtime gains the five worker tools (`team_task`, `team_status`, `team_message`, `team_inbox`, `team_leave`); lead-only tools stay out because a T-Line task is a worker.

### Consequences
- **Positive**: Coordination is durable. The goal, the tasks, ownership, blockers and evidence survive process exit, restart and crash instead of living only in a prompt that disappears with the worker.
- **Positive**: Claims are auditable and races have one winner. The conditional claim plus the revision counter plus the event log leave a record of who claimed, changed and released each task, and a second claimant gets the winner's id instead of a silent double assignment.
- **Positive**: No second execution mode. There is no Master tier, no worktree lifecycle, no `--multi` flag, no `SUPERAGENT_MULTI`, and no parallel preset/toolset/dashboard branch — the single-agent model configuration path is untouched.
- **Positive**: Ephemeral safety by construction. A killed, timed-out or crashed worker releases its claims through `team_leave` or lease expiry, so aborted work returns to `pending` rather than appearing assigned forever.
- **Negative**: The board is a second store to keep healthy — its own file, schema, migration and retention story, outside the `history.db` backup and vacuum domain. A `teams.db` problem is a separate failure mode with its own recovery.
- **Negative**: Agents pay the tool-definition cost even when idle. With the layer on by default, every primary agent turn carries eight extra tool definitions and every subagent six, whether or not a team exists.
- **Negative (resolved in the same release)**: Cross-workspace enforcement landed at the store level: `getTeamForWorkspace(teamId, workspace)` returns `undefined` when a board belongs to a different workspace, and the agent tools, MCP dispatch and subagent team setup all resolve through it, so a caller that knows another workspace's board id is reported "not found for this workspace" instead of being served. Legacy rows (`workspace IS NULL`) remain visible from any workspace by design, because they predate the dimension and cannot be attributed.
- **Neutral**: `manage_tasks` stays a primary-private planner checklist and `team_task` is the shared board; workers still never receive `manage_tasks`, so the two boards cannot disagree about who is doing what.
- **Neutral / open**: The T-Line desktop panel is in the T-Line repository, not this one — only the server-side read model ships here. The MCP team dispatch is exercised in-process with an injected identity; the stateless HTTP/OAuth round trip is reasoned, not covered by an end-to-end test.

### Alternatives Considered
- **JSON + spin-lock store (the `sharedMemoryTools` pattern) — rejected.** It is adequate for rare writes and wrong for a task board: claims need an atomic conditional update across processes, and file-level locking plus JSON rewrite turns every claim, lease renewal and status change into a full-file race.
- **A `team_*` table family inside `history.db` — rejected.** `historyDb.ts` is already past the repo's file-size cap, and coupling the board to the transcript database merges two failure domains: a transcript corruption would take the board down with it, and vice versa.
- **Peer-to-peer teams with a mailbox scheduler — rejected.** It reintroduces exactly the cost ADR-007 removed: a scheduler, deadlock handling and worker-to-worker spawning. It also breaks the tier-enforcement rule that keeps spawners in the primary toolset only, and the star topology needs none of that machinery.
- **Restoring ADR-007's 3-tier hierarchy — rejected.** That is the ADR-007 revival path: a second execution mode carried through CLI flags, preset schema, prompts, toolsets, server endpoints and a dashboard, and its archive branch is not even present in this clone. It would require a new ADR superseding ADR-007, and it solves a bigger problem than the one observed.

### How to Change It
Any of the following is a new decision and needs its own ADR superseding ADR-008 (and, where it touches the retirement, explicitly arguing against ADR-007):
- Moving to a peer or mesh topology, allowing workers to spawn or message-block each other, or adding a mailbox scheduler.
- Adding a mutating T-Line endpoint (claim, complete or release from the desktop) — it would break the one-write-path-per-surface rule.
- Exposing goal rewriting over MCP (`superagent_team_goal_amend`), or any mutation whose blast radius spans the whole board. Enabling it before an operator-approval path exists is out of scope.
- Dropping or relaxing the workspace dimension (making boards profile-wide again), or relaxing the compensating rule that a foreign explicit `teamId` is reported as not-found — both are store-level changes that must be recorded with their migration and visibility rules.
- Changing the store's guarantees: moving the board into `history.db`, replacing SQLite with a service, or weakening the claim / lease / dependency / evidence invariants.
- Reintroducing a Master tier, per-agent worktrees or `--multi` for any reason — that is an ADR-007 revival and cannot be done through this layer.
