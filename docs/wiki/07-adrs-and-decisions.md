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
