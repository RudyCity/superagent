# Retirement Record: 3-Tier Multi-Agent Orchestration (`--multi`)

- **Date**: 2026-11-30
- **Status**: Retired (hard removal, no compatibility execution mode)
- **Decision**: [ADR-007](../wiki/07-adrs-and-decisions.md) supersedes ADR-001
- **Supersedes**: ADR-001 "3-Tier Multi-Agent Hierarchy & Git Worktree Isolation"
- **Owner**: Architecture Core Team
- **Branch**: `feat/archive-multi-3tier`

This record is the archive for the retired `--multi` 3-tier orchestration
(Master Agent → Superagent → Subagent, with a per-Superagent git worktree
lifecycle). It describes the post-retirement runtime, the removed surface, the
compatibility path for existing installations, and what reviving the feature
would require.

## Decision

Hard-retire the `--multi` 3-tier orchestration. Superagent has exactly **one**
execution mode: a single primary agent that can still spawn ephemeral
subagents. There is no Master Agent tier, no per-Superagent git worktree, no
worktree registry, and no multi-agent dashboard.

The retained delegation contract is the ephemeral one:

- The primary agent runs `superagentToolset` from `src/core/tools/toolsets.ts`.
- Subagents are declared, spawned, messaged, and terminated by
  `define_subagent`, `invoke_subagent`, `send_message`, and `manage_subagents`
  from `src/core/tools/subagentTools.ts`.
- Subagents receive role-scoped toolsets from `subagentToolsets` in
  `src/core/tools/toolsets.ts` (`researcher`, `coder`, `reviewer`,
  `software-tester`, `security-engineer`, `chrome-agent`).
- Subagents run in the session working directory. They are ephemeral; no git
  worktree is provisioned for them.

## Removed Files

- `src/core/masterAgent.ts`
- `src/core/tools/superagentTools.ts`
- `src/core/tools/superagentRegistry.ts`
- `src/core/workspaceIsolation.ts`
- `src/core/config/executionMode.ts`
- `src/components/multi-agent-dashboard.tsx`
- `src/components/dashboard/` (the whole dashboard panel cluster)
- `src/hooks/useDashboard*.ts` (dashboard hooks)
- `src/utils/dashboardLogFormatter.tsx`

## Removed Symbols

`masterToolset`, `ORCHESTRATION_TOOL_NAMES`, `MASTER_AGENT_SYSTEM_PROMPT`,
`SUPERAGENT_SYSTEM_PROMPT`, `invokeSuperagentTool`, `awaitSuperagentsTool`,
`mergeSuperagentsTool`, `manageSuperagentsTool`, `defineSuperagentTool`,
`sendMessageToSuperagentTool`, `readPeerSuperagentFileTool`,
`listPeerSuperagentsTool`, `MasterAgent`, `validatePostMerge`,
`resolveFileConflicts`, `parseConflictHunks`, `detectPackageManager`,
`setupWorkspaceForSession`, `pruneWorktrees`, `resolveModelExecutionMode`,
`--multi` CLI flag, `SUPERAGENT_MULTI` environment variable.

## Removed Server Endpoints

- `POST /api/superagents/message`
- `POST /api/superagents/invoke`
- `POST /api/superagents/manage`

`/api/orchestration/*` is a different feature (CLI-Bridge delegate jobs and
DAG orchestration) and is **not** part of this retirement.

## What Remains

- One execution mode: the single primary agent (`superagentToolset`).
- Ephemeral subagents and their lifecycle tools (`invoke_subagent`,
  `define_subagent`, `send_message`, `manage_subagents`).
- `git_worktree` (`src/core/tools/otherTools.ts`) for explicit worktree
  operations. CLI-Bridge delegate jobs can still request an isolated worktree
  under `<repo>/.worktrees/` (`src/core/tools/cliBridgeWorktreeManager.ts`);
  this is unrelated to the retired per-Superagent lifecycle and
  `worktree-registry.json`.
- SQLite session history, FTS5 search, context compaction, Chrome/CDP and
  Delegate browser control, Muse MCP tools, and the independent
  MCP multi-project routing feature.

## Reason

Product simplification. The 3-tier orchestration required a second execution
mode in the CLI, configuration schema, prompts, toolsets, server routes, and UI.
It duplicated behaviour that the single-agent loop could already cover through
ephemeral subagents, and it multiplied the verification surface for every
change. Retiring it keeps one model path, one toolset path, and one session
model to maintain.

## Migration & Compatibility

1. **Configuration files**: existing `~/.superagent-r/model-config.json` files
   keep loading. Legacy `presets.multi` and `activePresetId.multi` keys are
   accepted when present so older files do not fail to parse; only the
   single-agent preset is used. A `master` model entry inside a legacy preset
   is ignored.
2. **Sessions**: sessions recorded by the retired mode are mapped to `single`
   when loaded. New sessions are always written with `mode = 'single'`. No
   session can re-enter the deleted 3-tier path.
3. **CLI and environment**: `superagent --multi` is no longer a supported flag.
   `SUPERAGENT_MULTI` is no longer read. `--single` remains the explicit
   single-agent launch flag.
4. **Artifacts**: session artifact directories move under
   `~/.superagent-r/history/single/<sessionId>/` (`plan.md`, `task.md`,
   `walkthrough.md`). Existing artifact directories are historical data, not a
   live worktree registry.
5. **MCP contracts**: no MCP tool contract was removed by this retirement. The
   MCP catalog keeps the Chrome/CDP, Delegate, worktree, and multi-project tool
   contracts. The removed routes above are desktop HTTP bridge endpoints, not
   MCP tools. `/api/orchestration/*` MCP-related routing is unchanged.
6. **UI**: the multi-agent dashboard and its panels/hooks/log formatter are
   gone; there is no replacement dashboard for a single-agent session.

## How to Revive

Revival is a new architecture decision, not a configuration switch.

1. Start from the last commit before the retirement commit(s) on
   `feat/archive-multi-3tier` (the deletions are recorded there and in
   `git log`).
2. Restore the deleted files and symbols listed above, the `--multi` flag, the
   `SUPERAGENT_MULTI` handling, the multi preset schema, the dashboard and its
   hooks, and the three `/api/superagents/*` routes.
3. Re-run the full verification suite (build, focused multi-agent tests, server
   route tests, dashboard tests) and capture the evidence below.
4. Write a new ADR that supersedes ADR-007 before shipping the revival.

## Verification Evidence

The code-side retirement is owned by the code agents; record their exact command
output here when it is available. Do not claim a check that has not been run.

| Check | Status | Evidence |
|---|---|---|
| Deleted files absent from the tree | Placeholder — code owner to record | Paste `Test-Path`/`git status` output. |
| Deleted symbols absent from `src/` | Placeholder — code owner to record | Paste the `grep`/`rg` output. |
| Removed routes absent from the server | Placeholder — code owner to record | Paste the route registry output. |
| `bun run build` after deletion | Placeholder — code owner to record | Paste the real exit status and output. |
| Focused test suites | Placeholder — code owner to record | Paste the run summary. |
| `bun run wiki:sync` | Passed in this change | Exit 0. API scan found 0 endpoints in both workspaces; 119 RAG chunks regenerated from 9 wiki files; sync manifest updated. |
| `bun run wiki:validate` | Passed in this change with a line-ending caveat | Exit 0: 9 wiki files, 46 links checked, "All internal wiki links, anchors, and file references are 100% HEALTHY". The validator does not parse CRLF headings, so `04-features-and-workflows.md` was normalized to LF in the working tree (no content change) before the run. |
| Docs no longer advertise `--multi` | Passed | Final grep: the only remaining mentions are this record, the superseded ADR-001 body, ADR-007 (which records the removal), and the explicit "no longer exist" note in `03-api-and-contracts.md`. |
