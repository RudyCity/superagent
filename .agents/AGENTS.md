# Project-Scoped Rules (Superagent Workspace)

## Pre-Flight Git Check & Concurrent Agent Safety

- **Mandatory Git Status Pre-Flight Check**: Always run `git status` before beginning any task, investigation, code modification, or test execution.
- **Concurrent Agent Detection**: If uncommitted modifications, staged changes, or untracked files are present that you did not introduce, assume another agent is actively performing repairs, tests, or feature implementations in the workspace.
- **Strict Non-Interference Rules**:
  - **Never Overwrite or Discard**: NEVER run `git restore`, `git checkout`, `git clean -fd`, or overwrite uncommitted files belonging to another agent.
  - **No Broad Staging**: NEVER use blanket staging commands like `git add .` or `git add -A`. Stage ONLY the exact files explicitly modified for your assigned task.
  - **Preserve Concurrent Work**: Do not refactor, auto-format, or touch files that another agent has modified or is actively working on.
  - **Worktree Isolation**: If your task requires extensive changes, clean builds, or test isolation while another agent is working on the main working tree, use isolated git worktrees (git worktree commands) to prevent collisions.

## Repository Safety & Backups (2026-12-09)

- **Recursive deletes are temp-only**: any `rm -rf`, `fs.rmSync(..., { recursive: true })`, `Remove-Item -Recurse`, or `git clean` MUST resolve inside an OS temp directory. Assert the resolved path starts with the temp root before deleting; never derive it from `process.cwd()`, `__dirname`, or an unset workspace/env fallback.
- **No full suite with shared state in the primary tree**: a full `vitest` run with `--isolate off` against the primary working tree can reach paths outside the test sandbox. Use an isolated worktree or a dedicated `TMPDIR`, and check `git status` before and after.
- **Back up before risky operations**: `pwsh scripts/backup-git-bundle.ps1` writes a verified `git bundle --all` snapshot to `~/git-backups`. Run it before long test sweeps, builds, agent batches, or any operation that rewrites the workspace.
- **Never junction `node_modules` into a disposable worktree**: `git worktree remove --force` (and any recursive delete) follows Windows junctions, so a `node_modules` junction from a worktree into the primary checkout deletes the primary's dependency tree (incident 2026-12-09). For isolated runs, copy dependencies or give the worktree its own `TMPDIR`/`node_modules` instead; after any such cleanup verify `git status` is clean, `bun.lock` is unchanged, and restore with `bun install --frozen-lockfile` if dependencies were lost.
- **Partial `.git` salvage archive**: the 2026-12-09 NTFS recovery (config, refs, 1,585 valid objects) is kept outside the repository at `C:\Users\USER\superagent-git-undelete-20261209`; do not delete it until the incident review closes.

## Language Policy (English Mandatory for Repo)

- **English is mandatory** for all repository content and public deliverables: source code, comments, documentation (`AGENTS.md`, `README.md`, guides, plans), commit messages, pull requests, issues, and release notes.
- Do not write new repository text in another language unless the operator explicitly asks for it.
- **Direct chat replies**: Match the user's language (Indonesian is fine when the user chats in Indonesian).

## Response Formatting

- **Readable & Structured Markdown Formatting**: Use clean GitHub-flavored markdown formatting (including headings `##`/`###`, bold highlights `**text**`, bullet points, code blocks, and tables where appropriate) to make responses well-structured, clear, and easy to read. Avoid plain, unformatted walls of text.
- **Display File Changes**: In every superagent process, if there are file changes (created, modified, or deleted files), they MUST always be displayed at the end of the response.
- **Project Completion Conclusion**: Every time a project, feature, or multi-step task is completed, the final response MUST include a clear conclusion/summary outlining the outcome, key changes, verification results, and next steps before listing changed files.

## Mandatory Skills

- **ALL TASKS — ALWAYS REQUIRED: Instruction Fidelity**: Every SuperAgent agent (Superagent, Subagent, AGY/CLI Bridge worker, and T-Line-connected agent working in this workspace) MUST read and apply `.agents/skills/instruction-fidelity/SKILL.md` at the start of every task, including investigation, implementation, testing, audits, delegation, and commits. Follow its intent-confirmation cycle: articulate the understood intent, scope and action plan at the start of the task → preflight → execute → verify → report. Explicit low-risk requests proceed directly; STOP and wait for user confirmation ('Lanjut') only when intent is materially ambiguous or the action is destructive, external, irreversible, costly, or touches shared owners/credentials. Preserve user constraints in delegated work and never claim success without evidence. This skill does not override project permissions, safety constraints or higher-priority instructions.
- **Design Tasks (r-ui v4.7.7)**: When building, designing, auditing, or refactoring user interfaces, layouts, components, desktop/web applications, or styling, you MUST treat the r-ui skill (.agents/skills/r-ui/SKILL.md) as a mandatory skill and read its instructions using the view_file tool before proceeding. Strictly enforce the 12 Anti-Slop Visual Laws (zero bloated/oversized buttons, strict button height harmony & optical precision, zero generic purple haze, asymmetric bento spans, anti-Inter monoculture, max 6-8px blur with crisp 1px borders, purposeful micro-interactions, realistic domain data, zero heavy muddy shadows, zero neon/cyberpunk glow rings, zero unstyled native forms, zero color hijacking/rogue hex, zero thick left borders/asymmetric accent strips on rounded cards), apply dual-layer theming (12 Canvas Themes + 12 Calibrated Color Themes, 144 pairings), calibrate the 4 Project-Adaptive Dials (Density, Radius, Motion, Contrast), leverage actionable notifications (toasts with one-click copy buttons and above-form contextual page alerts), and leverage the 9-Pillar (70+ Component) Dashboard Kit Architecture (incl. Law 13: no single-page CRUD — separate list and form pages). Reference the 5 Curated Design Standards: [jiro.build](https://jiro.build) (components/bento via MCP `jiro`), [designspells.com](https://designspells.com) (delight/micro-interactions), [styles.refero.design](https://styles.refero.design) (color/type pairings), [supahero.io](https://supahero.io) (hero architecture), and [mobbin.com](https://mobbin.com) (real app UX flows via MCP `mobbin`). On new layouts or UI flows, actively query MCP `jiro` for asymmetric bento blocks/sections and MCP `mobbin` for real-world interactive flows and screen transitions before writing markup. Follow the operational guide in [r-ui-mcp-workflow.md](.agents/skills/r-ui/references/r-ui-mcp-workflow.md).
- **Debugging Tasks**: When investigating bugs, runtime errors, failures, or diagnosing issues, you MUST treat the non-linear-debugging skill (.agents/skills/non-linear-debugging/SKILL.md) as a mandatory skill and read its instructions using the view_file tool before proceeding.
- **Rewrite / Big-Change Tasks (r-rewrite v3.11.0)**: When the user asks to rewrite, rebuild, overhaul, rombak total, bongkar pasang, write from scratch, replace a subsystem, or when repeated patches keep failing because the structure itself is the root cause, you MUST treat the r-rewrite skill (.agents/skills/r-rewrite/SKILL.md) as a mandatory skill and read its instructions before proceeding. Enforce its 8 Laws of Forced Betterment: no patch mentality when structure is the defect, baseline metrics captured before any edit, first-principles redesign instead of porting the old shape, delete-before-add with an explicit Kill List, exactly one implementation after a bounded migration (no permanent dual paths or shims), sacred external contract locked by characterization tests, a quantitative before/after proof gate (prove better or roll back), and completion only when all callers are migrated and the old code is deleted. Run the Rewrite-Justification Gate first — localized bugfixes and unjustified churn stay surgical and are explicitly rejected with stated reasoning. This skill never overrides repo safety invariants (backup before workspace-rewriting operations, temp-only recursive deletes, no bypassing shared-owner or R0-R7 gates).

# Project Specifications (agents.md) 

This file contains key information about the project for AI agents to study and align with when working on Superagent.

## Project Overview
- **Name**: Superagent
- **Description**: An interactive, terminal-based AI coding assistant featuring a cyberpunk style terminal UI, context token tracking, and a single-agent runtime with ephemeral subagents.
- **Technology Stack**: Node.js, TypeScript, React, Ink (Terminal UI Components), Vercel AI SDK, Execa, Vitest
- **Desktop Client Integration (t-line)**: Superagent integrates with [t-line](file:///D:/backup%20from%20pc%20asus/Documents%20Development/t-line), which is the desktop version of the superagent CLI. This is supported via a client/server bridge mode (`superagent --server [port] --client-mode tline`).

## Runtime Ownership and T-Line Integration (2026-10-26)

**Mandatory deployment contract for all new Core, MCP, OAuth, desktop and recovery work:**

- **ONE primary SuperAgent runtime stack** serves normal CLI and T-Line use. Its Core, MCP and OAuth services may have **separate authenticated OS process owners**; "one runtime" does **not** mean forcing them into one shared PID. Normal T-Line operation runs **ONE T-Line backend**, never an additional backend for staging.
- **Testing is temporary, not a second permanent environment**: use a fresh, existing private child profile beneath `~/.superagent-local-staging/` and separate loopback ports owned by the test run. Stop verified test-owned processes and release listeners after a bounded test; preserve evidence, and do not delete a profile while process/effect ownership is uncertain. Do not install persistent Windows tasks, tunnels, or alternate T-Line services as a test shortcut.
- **Startup-only T-Line target selection**: T-Line uses `TLINE_SUPERAGENT_RUNTIME=primary|testing`, `TLINE_SUPERAGENT_CORE_PORT`, `TLINE_SUPERAGENT_OWNER_MODE=supervised-external` (testing only), and a matching `SUPERAGENT_CONFIG_DIR`. This is a Core routing/bootstrap exception to the provider/model configuration policy below: model credentials and settings still belong in JSON, not environment variables.
- **No hot-switch or hidden fallback**: never reroute active chats, MCP sessions, approvals, WebSockets or external tool actions between primary and testing. The test Core must already exist and pass the private authenticated owner contract; if missing/unverifiable, fail closed without launching or taking over a new owner. Before changing runtime at startup, drain/finish active work and independently verify its target identity.
- **Protect existing listeners and owners**: 6759, 6789, 7888 and 9877 are known legacy/protected ports (not a complete permanent port list). Always inspect the current OS listener PID and process birth identity and authenticate private owner readiness. A PID file, an old snapshot, a responsive HTTP port or a missing listener does NOT grant adoption/kill permission. Never signal/restart/stop the shared production Core/MCP PID from a test or use PID-only termination.
- **MCP and OAuth isolation**: Core restarts must not implicitly restart the independent MCP owner; an MCP replacement must invalidate old in-memory sessions and require fresh initialization. No implicit POST/tool replay, legacy OAuth token import or session-ID reuse. Default tools remain safe-scoped and require permission checks at execution.
- **Chat YOLO and MCP permission isolation**: YOLO OFF/Scoped/Full is exclusively a Chat Agent / CLI execution policy. An MCP connection never reads YOLO mode to discover tools, grant filesystem access, or authorize write/execute. Every MCP operation must pass authenticated transport/OAuth scopes, explicit operator-issued Security Approval grants (project-scoped capabilities or the separate MCP Connection Controls execute grant for non-project actions), exact path/remote project boundaries, the native host file policy, and hard safety blocklists. Project registration is not permission. Revocation applies immediately. Safe-only MCP owners remain locked regardless of operator grants. Never let a chat YOLO setting elevate or revoke a connected MCP identity; never let an MCP project grant elevate Chat Agent privileges.
- **Python MCP package branch policy**: `main` is canonical for `integrations/python-mcp-client/`. Generate installation hints using `@main#subdirectory=integrations/python-mcp-client`. The unrelated-history `python-mcp-client` branch is an archival fallback only. Never force-merge unrelated Git roots or delete this backup without separate review and owner approval. Preserve bridge and YOLO access-control features.
- **Release gates stay enforced**: R0–R7 `blocked` means NO automatic production cutover. Public HTTPS/TLS, isolated OS keystore/ACL, installed native desktop E2E, Windows recovery, extended soak, rollback and explicit per-client PKCE reauthorization/operator approval require genuine evidence. Passing staging unit tests does not certify production.
- **Reuse existing modules/components first**: extend the existing Core supervisor, MCP owner lifecycle, T-Line routing and UI components rather than introducing duplicate registries, daemons, providers, state stores or selectors. Keep one source of truth per domain. Never stage/commit unrelated worktree changes from other agents.
- **Verification and commits**: for each change, run focused tests and `bun run build` when source changes; capture real OS evidence for lifecycle claims. Commit only explicitly related files; update version/changelog and evidence/plan documents as required by the repository policy. A passing build is not an installed-desktop certification.

**Canonical references:** `docs/guides/runtime-primary-and-temporary-test-profile.md`,
`docs/plans/2026-10-26-runtime-p1-p4-parallel-activation-e2e-release-execution-plan.md`,
`docs/guides/runtime-r0-r7-2026-10-26-evidence.md`.
T-Line implements the other side in `backend/src/superAgentRuntimeTarget.ts`,
`backend/src/superAgentCoreOwnership.ts` and
`docs/guides/single-superagent-runtime-target.md` in its own repository.

## Daemon Manager Registration Contract (Mandatory for Future Features)

**Every new SuperAgent daemon, background service, host, transport, companion binary, watcher, scheduler, or MCP/ACP server MUST be registered in the Tray Daemon Manager as part of its definition of done:**

1. **Detection (`apps/superagent-tray/src-tauri/src/runtime_detection.rs`)**:
   - Register exact executable basenames in `classify_companion_binary()` (for native/companion binaries such as `remember.exe`, `tline-backend-rs.exe`, `superagent-mcp.exe`, `superagent-acp.exe`, `superagent-daemon.exe`) or add an authenticated loopback probe in `detect_runtime()` / `remote_service_detection.rs`.
   - Never expose bearer tokens, secrets, or raw process command lines to the WebView.
   - Always verify process birth identity (`born_ms > 0` and matching OS start time) — never treat `start_time() == 0` or a recycled OS PID as a live owner.
2. **UI Display & Controls (`apps/superagent-tray/ui/daemon-manager.js`)**:
   - Map the new `kind` in `humanKind()` and `groupForKind()` so it appears in the unified **Daemon Manager** page (`#daemons`) with real PID, port (if listening), status pill, filter chip classification, and `Inspect` navigation target.
   - Deduplicate by PID/port so a single process is never listed twice across `preview`, `cores`, `remoteServices`, `processes`, and `companionDaemons`.
   - Keep `Shutdown Manager` retired — do not re-introduce a separate modal or tray menu item; any new safe stop/clean-stale action belongs inside `shutdown_manager.rs` (backend) and `Daemon Manager` (UI).
3. **Stale Cleanup & Verification**:
   - If the new feature writes ephemeral PID/port/lock JSON files under `~/.superagent-r/`, register its filename pattern in `is_stale_daemon_filename()` inside `shutdown_manager.rs` so **`Clean Stale`** can safely archive dead files (without touching live owners or canonical state).
   - Add unit tests covering binary/registry classification, non-matching system processes (e.g. `WUDFHost.exe`), and UI rendering/deduplication before completing the feature.

## Mandatory Release Incident Knowledge (2026-11-13)

**All release, installer, packaging, CI, and Chrome extension agents MUST read `docs/guides/release-incident-playbook.md` before diagnosing, changing, or publishing build artifacts.** This is the canonical incident ledger for the verified unified [`v1.14.83-rc.2`](https://github.com/RudyCity/superagent/releases/tag/v1.14.83-rc.2) prerelease (Windows x64, Linux x64 DEB/AppImage, macOS ARM64, Chrome extensions and LAN previews, 12 assets); verify current repository state before using historical versions or commands.

- **Diagnose from real failed job logs:** distinguish test, OS packaging, artifact collection, release publication, and actual production cutover. A green build or pushed tag is not a published release; a published prerelease is not an installed or production-certified Core/Tray/Delegate.
- **Linux x64 glibc AppImage:** frozen Bun dependencies can include incompatible musl native binaries. Do not delete source dependencies or disable tests. In *generated standalone staging only*, preserve GNU `sharp`/`libvips`, `@napi-rs/canvas-linux-x64-gnu`, and `tokenizers.linux-x64-gnu.node`; prune identified musl/non-target variants using `scripts/prune-linux-musl-sharp.ts`; run native smoke tests and inspect the actual AppImage/DEB.
- **CI/macOS discipline:** configure `NO_STRIP=true` and `APPIMAGE_EXTRACT_AND_RUN=1` in Linux-only steps, not `runner.os` expressions in job-level `env`; never pass `--bundles ""`; use the macOS `/private/var` canonical fixture path and serialized PDF regression tests without relaxing permissions.
- **Windows installation:** normal users use a verified prerelease NSIS installer without MSVC; source developers use `bun install --frozen-lockfile` and `bun run start`, not `bun install -g .`. A legacy Node `better-sqlite3`/node-gyp compile failure is not justification to install build tools on end-user PCs.
- **Extension and release integrity:** ship Delegate and SidePanel as separate manifest-pinned MV3 ZIPs with verified receipts. Never include historical cached ZIPs. Require Windows NSIS, Linux DEB **and** AppImage, macOS DMG, Chrome ZIPs/receipts, Windows LAN GUI, Android LAN APK/metadata, the versioned MCP backend bundle, Windows LAN portable archives, and SHA256SUMS (**15 public assets in the current release contract**) before marking a unified prerelease published. If only the publish gate fails after all six native/extension jobs succeed, use the strict `recover-unified-release.yml` path with immutable tag/SHA checks, never rebuild or mix artifacts arbitrarily. The legacy `publish-verified-unix.yml` recovery workflow lacks the newer AppImage gate; do not use it for full AppImage certification unless independently updated and tested.
- **Preserve concurrent ownership:** never reset or stage unrelated dirty files, create unnecessary branches/worktrees, restart active Core/MCP services, silently promote prereleases or change OAuth ownership while preparing a release. R0–R7 authorization still applies. Report real run IDs, tag/commit parity, released asset inventory, checksum evidence and remaining signing/production blockers.

## Single-Agent Runtime (+ Ephemeral Subagents)

Superagent has exactly one execution mode: a single primary agent that can spawn ephemeral subagents for atomic work. There is no Master Agent layer and no per-Superagent git worktree lifecycle.

```
Superagent  (primary agent: session loop, implementation, verification)
  └── Subagent  (atomic ops, ephemeral, role-scoped toolset)
```

### Responsibilities
| Agent | Role | Toolset | Isolation |
|-------|------|---------|-----------|
| **Superagent (primary)** | Session loop, planning, file edits, command execution, verification, subagent dispatch | `superagentToolset`: shell + file + search + browser/MCP tools + `define_subagent`, `invoke_subagent`, `send_message`, `manage_subagents`, `git_worktree` | Session working directory |
| **Subagent** | Ephemeral atomic work (e.g. `researcher`, `coder`, `reviewer`, `software-tester`, `security-engineer`, `chrome-agent`, `architect`, `docs-writer`, `devops-engineer`, `performance-engineer`, `data-analyst`). Chrome/browser control is isolated to `chrome-agent`. | Tools allowed per subagent type (`subagentToolsets`) | Ephemeral, session working directory; no worktree is provisioned |

### Key Files
- `src/core/agent.ts` — Primary agent loop and dispatcher
- `src/core/tools/types.ts` — Shared types: `SubagentInstance`, `ToolSet`
- `src/core/tools/toolsets.ts` — ToolSet definitions (`superagentToolset`, `subagentToolsets`, `delegateToolset`)
- `src/core/prompts.ts` — System prompts with dynamic context injection
- `src/core/tools/state.ts` — Shared subagent registry, instances map, event emitters
- `src/core/tools/subagentTools.ts` — Primary-agent tools: define/invoke/message/manage ephemeral Subagents
- `src/core/context/ContextManager.ts` — Central orchestrator for context window management (state machine, strategy selection, recovery)
- `src/core/context/TokenTracker.ts` — Model-specific token counting via tiktoken (includes tool calls/results)
- `src/core/context/CompactionStrategy.ts` — Pluggable strategy interface for compaction algorithms
- `src/core/context/strategies/SummarizationStrategy.ts` — LLM-only summarization (no heuristic fallback, pinning, or pruning strategies)
- `src/core/context/SemanticAnalyzer.ts` — Topic boundary detection, importance scoring, key point extraction
- `src/core/context/compactionThreshold.ts` — Pure compaction threshold math: 80% of the window below 500k, a 300k working set above
- `src/core/context/messageRetention.ts` — Budget-based recent-message retention during compaction
- `src/core/context/strategies/summarizeChunked.ts` — Map-reduce summarization that covers the whole pruned history
- `chrome-extension-delegate/` — Current ChatGPT Delegate Chrome Extension (Manifest V3) with opt-in CDP and authenticated loopback pairing at port 17341. This is separate from the direct sidepanel client.
- `chrome-extension/` — Full SuperAgent AI assistant Chrome Extension (Manifest V3) with sidepanel GUI, directly connected to its browser control client (`clientMode = "chrome-extension"`).
- `src/core/tools/remoteChromeBridge.ts` — Legacy serverless WebSocket backend (port 9223), retained temporarily for compatibility. Its standalone client extension has been retired and is no longer bundled. Delegate uses a separate transport; do not mix them.
- `src/core/gateway/` — Omnichannel Messaging Gateway supporting Telegram, Discord, Slack, and Webhooks with session routing and outbound chunking.
- `src/core/daemon/` — Autonomous Headless Daemon & Cron Scheduler (`daemonScheduler.ts`, `cronParser.ts`, `daemonCli.ts`) with 5-field cron parsing.
- `src/core/skills/` — Autonomous Skill Synthesizer (`synthesizer.ts`, `skillValidator.ts`, `trajectoryExtractor.ts`) and `synthesizeSkillTool.ts`.
- `src/core/config/systemCache.ts` — Persistent 24-hour system check cache (`~/.superagent-r/system-cache.json`) for binary resolution.
- `src/components/startup-checker.tsx` — Parallelized dependency validator with decoupled background model warming.
- `src/components/startup-prompt.tsx` — First-run interactive choice dialog when no AI provider is configured.

## Recent Features (v1.5.146-v1.13.87)

- **Legacy planning/task subsystem removed (v1.16.0)**: the old planning tool, task-list tool, plan-approval flow, per-session plan/task/walkthrough documents, the checklist UI, the related MCP tools, checkpoint fields, and the `plan` operational mode are deleted. Work is request → execute → verify without a plan gate; the Team Coordination board and selfdev evidence records are unchanged. The legacy database columns stay unused for backward-compatible reads; `1.16.1` stopped declaring them for new databases and schedules the physical drop of the orphan columns from existing databases (runbook: `docs/plans/2026-12-06-legacy-column-cleanup.md`, script: `scripts/migrate-drop-legacy-columns.ts`).
- **Windows Path Resilience, Missing Description Elimination & Multi-Read Priority (`permissions.ts`, `ToolExecutor.ts`, `fileReadTools.ts`, `advisorHelpers.ts`, v1.13.87)**:
  - Fixed Windows path backslash parsing inside stringified JSON arrays (e.g. `filePaths: "[\"C:\\Users\\...\"]"`), converting unescaped backslashes before quotes to avoid `JSON.parse` escape errors.
  - Added upfront batch argument normalization in `ToolExecutor.ts` before tool description generation and boundary checks, completely eliminating `(missing)` path indicators.
  - Added `multi_replace_file_content`, `superagent_replace_file_content`, and `superagent_apply_patch` to Advisor `WRITE_TOOLS` so successful edits reset the unmutated read counters and avoid repetitive Advisor loop penalties.
  - Enforced `MULTI READ PRIORITY` across `ContextBuilder.ts`, `base.ts`, and `prompts.ts` to instruct models to read all relevant files concurrently in a single turn.
- **Resilient Batch Parameter Normalization & Read Loop Prevention (`ToolExecutor.ts`, `fileReadTools.ts`, `fileEditTools.ts`, `ContextBuilder.ts`, v1.13.86)**:
  - Added auto-normalization for stringified JSON arrays (e.g. `filePaths: "[\"path\"]"`) and single entries across all batch operations (`filePaths`, `files`, `edits`, `patches`), preventing models from being blocked by false single-file invocation errors and Advisor loops.
  - Enhanced JSON schema for `filePaths` with explicit `items: { anyOf: [...] }` to prevent LLMs from generating ambiguous stringified representations.
  - Added BATCH ARGS FORMAT prompt directives in `ContextBuilder.ts` and `base.ts` to reinforce clean array syntax.
- **Optimized Tool Discovery & Direct Describe Fast Path (`ContextBuilder.ts`, `toolDiscoveryTools.ts`, `prompts.ts`, v1.13.85)**:
  - Added DIRECT DESCRIBE fast path to base prompt, instructing models to call `describe_tool` directly with batch `names: [...]` when needed tools are known, bypassing redundant `list_tools` calls.
  - Enforced EXPOSURE GATE in system prompt: explicitly warned models that invoking undescribed tools fails immediately, preventing direct invocation attempts before schema inspection.
  - Refined `runListTools` description scoring to use exact substring and keyword token boundaries rather than loose subsequence matching, eliminating false positive matches across the catalog for queries like `audit`.
  - Prohibited natural language questions and conversational task descriptions in `list_tools(query)`.
- **MCP Muse Two-Way Chat & Readiness (`src/core/mcp/tools/remoteAgentChatMcpTools.ts`, v1.13.75)**:
  - Added safe `superagent_muse_chat_status` to report whether the active watcher and authenticated WebSocket can support direct chat.
  - Added dangerous/opt-in `superagent_muse_chat`, which waits for a Muse `chat` reply whose `reply_to` matches the outgoing request ID. Timeout or disconnect is an error, not success.
  - Split remote-agent MCP code into shared, tunnel, Telegram, and chat modules, aggregated by `remoteAgentMcpTools.ts`.
  - Added user guidance in `docs/mcp/muse-chat-workflows.md` and the README.
- **Chrome Screen Sharing & Display Media Capture Automation** (`src/core/tools/chromeCdpMedia.ts`, `src/core/tools/chromeCdpTools.ts`, `scripts/chrome-debug.bat`, v1.13.53):
  - Added `mock_display_media` (aliases `mock_screen_share`, `bypass_screen_share`) to `control_chrome_cdp` to intercept `navigator.mediaDevices.getDisplayMedia` and return a synthetic stream without triggering native browser dialogs.
  - Added `handle_screen_share` (aliases `accept_screen_share`, `dismiss_screen_share`) to `control_chrome_cdp` to automate OS-level tab selection and confirmation on active Windows `DesktopMediaPicker` dialogs.
  - Added `--auto-select-desktop-capture-source="Entire screen"`, `--use-fake-ui-for-media-stream`, and `--enable-usermedia-screen-capturing` flags to `scripts/chrome-debug.bat` and `chromeCommon.ts`.
  - Added `displayCapture` to `Browser.grantPermissions` in `executeInspectMediaDevices`.
- **CDP Responsive Device Emulation & Kinematic Drag-and-Drop** (`src/core/tools/chromeCdpTools.ts`, v1.13.43):
  - Added `emulate_device` command to `control_chrome_cdp` supporting built-in presets (`mobile` / iPhone 14, `tablet` / iPad, `desktop` / 1920x1080, and `reset`) with metrics override, touch emulation, and optional user-agent overrides.
  - Added realistic `drag_and_drop` (alias `drag`) with Bezier trajectory interpolation, customizable duration and steps, and automated DOM drag/drop events.
  - Added explicit schema parameters (`preset`, `device`, `orientation`, `width`, `height`, `scale`, `touch`, `userAgent`) to `control_chrome_cdp` for full model visibility and `describe_tool` introspection.
- **Interactive Tool Discovery & Inspection** (`src/core/commands/coreCommands.ts`, `src/core/tools/toolDiscoveryTools.ts`, `src/core/tools/index.ts`, v1.13.43):
  - Added `/tools` slash command supporting interactive tool listing (`/tools [list]`), tool schema inspection (`/tools describe <name>`), and fuzzy tool search (`/tools search <query>`).
  - Added resilient tool aliases: `get_tools`, `describe_tools`, `get_tool`, `cdp`, `emulate_device`, `drag_and_drop` to prevent invocation errors when models use alternate phrasing.
  - Updated `/help` listing and system prompts across all agent configurations to enforce `TOOL_FIRST` discipline and responsive browser testing workflows.
- **Set-of-Mark (SoM) Vision & Layout Audit Engine** (`src/core/tools/chromeVisionTools.ts`, `scripts/vision_server.py`, v1.13.30+):
  - Unified vision stack exclusively on `racineai/UI-DETR-1` (~535MB RF-DETR Medium); completely eliminated legacy Microsoft OmniParser.
  - Implemented Set-of-Mark (SoM) perception (`perceive_page`): draws prominent numeric badge labels (`[1]`, `[2]`, `[3]...`) and color-coded bounding boxes on screenshots.
  - Added direct coordinate interaction (`click_id`, `type_id`) via native CDP input dispatch to element centers, bypassing brittle CSS selectors, shadow-DOM, and canvas barriers.
  - Added visual layout auditor (`audit_layout`): detects element collisions (>40%), touch-target defects (<24px), off-screen elements, and unlabeled interactive controls.
  - Added visual state verification (`verify_visual_state`): computes before/after screenshot pixel diffs via `/diff`.
  - Added interactive canvas and category filtering in Chrome Extension sidepanel (`chrome-extension/sidepanel-vision.js`).
- **Chrome process tools** (`src/core/tools/chromeProcessTools.ts`, v1.5.146): `list_running_chrome` (EnumWindows multi-window enumeration, profile display names from Local State, per-window tab lists via UI Automation) and `close_chrome_profile` (kills only the exact `--profile-directory` match). See README.
- **Tunnel chat + ESC menu** (v1.5.147): `ESC` at the main input while a tunnel is active opens a menu (stop tunnel / message Muse / continue); `/muse tunnel msg <text>` sends a `chat` envelope via the active WS socket. Muse side: `listener.py` writes to `bridges/<name>/chat_inbox/` and the `ws-chat-inbox` hook wakes an agent to reply.
- **MCP via tunnel** (`src/core/mcp/mcpHttpTransport.ts`, `src/core/mcp/superagentMcpServer.ts`, and `src/core/mcp/tools/remoteAgent*.ts`): `/muse tunnel start --mcp` serves MCP over Streamable HTTP on loopback through Cloudflare Tunnel. MCP HTTP and the Muse WebSocket tunnel are separate transports. Use the live `tools/list` result as the source of truth; do not hardcode exposed tool counts. Safe tools are exposed by default; dangerous operations require explicit opt-in. Calls are audit-logged. See `README.md`, `docs/mcp/muse-chat-workflows.md`, and `docs/wiki/03-api-and-contracts.md`.
- **Bridge kit** (`bridge/`): sanitized publishable copy of the Muse-side WS bridge (`listener.py`, `bridge.sh`, `hooks/`, `bridges.json.example`, `SETUP.md`). Keep in sync with the live instance (`~/workspace/ws-bridge/` on the Muse machine) — never copy it raw, it contains real URLs/tokens.

## Coding Guidelines & Constraints
- **Pre-Flight Git Check & Concurrent Agent Safety**: Always run `git status` before beginning any work. Uncommitted modifications, unstaged edits, or active untracked files indicate another agent is currently performing repairs or changes. Never revert (`git restore`/`git checkout`), overwrite, reformat, or bulk-stage (`git add .`) files modified by other agents.
- **Language — English Only**: All user-facing text strings, UI labels, log messages, comments, variable names, documentation, and any other text content MUST be written in English. No exceptions.
- **Shell Commands**: On Windows, the actual shell is auto-detected (Git Bash is preferred over PowerShell). If using PowerShell, use `;` to separate commands instead of `&&`. Git Bash supports `&&` normally. The system prompt reports the detected shell accurately.
- **Strict Naming Rules**: Do NOT mention proprietary brand names like "Claude Code" or generic "CLI" terms in user-facing documentation or UI descriptions. Refer to the project as a terminal-based AI coding assistant.
- **Workspace Isolation & Database**: Session history, metadata, and cross-session search are indexed using SQLite (`~/.superagent-r/history.db` via `src/core/storage/historyDb.ts`). **SQLite is the single source of truth for chat transcripts** — messages are stored in the `messages` table with FTS5 full-text search. Configuration (`model-config.json`) and logs (`superagent.log`) remain in `~/.superagent-r/`.
  - **IMPORTANT**: The `.json` file at `~/.superagent-r/history/single/<sessionId>/sess_*.json` is **NOT** a transcript storage file. It is a **0-byte placeholder** — its filePath is used only as a session key/identifier. **Do NOT read or write transcript data to/from the JSON file.** Always use SQLite (`loadSessionFromDb()` / `saveSessionToDb()` from `src/core/storage/historyDb.ts`) for chat transcript operations.
- **Model Config & Credentials — JSON ONLY, NO process.env**: All provider credentials, model configurations, active presets, model assignments, profiles, and system settings are stored exclusively in `~/.superagent-r/model-config.json`. There is **NO** use of `process.env` for model, provider, or settings data anywhere in production code. This is a hard rule with NO exceptions:
  - **Reading models**: Use helper functions from `src/core/config/providers.ts`:
    - `getEffectiveMasterModel(mode)` — returns the effective primary model name; `mode` accepts `"single"` or `"auto"` (both resolve to the single-agent preset)
    - Role overrides are resolved by the same helper group for the primary agent and for each subagent role (`"superagent"`, `"subagent"`, `"researcher"`, `"coder"`, `"reviewer"`, or any custom subagent name)
  - **Writing models**: Use the matching write helpers in `src/core/config/providers.ts` to set one role override, set every role at once, or clear a role override — all persisted to JSON.
  - **Provider info**: Use `getActiveProviderName()` and `getConfiguredProviders()` — both read from JSON, never from env vars.
  - **System settings** (concurrency, rate limit, streaming, context window, max iterations): Use `getSettings()` to read and `updateSettings()` to write — both from `src/core/config/jsonConfig.ts`. These functions read/write directly to `model-config.json`. **NEVER use `process.env` to read or write settings.**
  - `/login` (add provider wizard): use `addProvider()` to save to JSON, then `switchActiveProvider()` to activate.
  - `/model` (model/preset wizard): use `savePreset()`, `applyModelPreset()`, and the model write helpers — all JSON.
  - `/settings` (settings commands): use `getSettings()` to display and `updateSettings()` to persist — all JSON.
  - **NEVER read or write `process.env.MODEL`, `process.env.MODEL_*`, `process.env.ACTIVE_PROVIDER`, `process.env.ANTHROPIC_API_KEY`, `process.env.CUSTOM_BASE_URL`, `process.env.OPENAI_API_KEY`, `process.env.SUPERAGENT_MAX_CONCURRENCY`, `process.env.SUPERAGENT_RATE_LIMIT_*`, `process.env.DISABLE_STREAMING`, `process.env.CONTEXT_WINDOW_LIMIT`, or `process.env.MAX_ITERATIONS`** — all of these have been fully migrated to JSON config helpers (`getSettings()`, `getConfiguredProviders()`, etc.).
  - **`updateEnvFile()` has been removed** — it no longer exists. The file `src/core/config/env.ts` has been deleted. All config flows through `jsonConfig.ts` functions.
- **Interactive Prompts**: Ensure any executed shell command processes are monitored for interactive inputs (such as asking for yes/no confirmation) to alert the user rather than hanging in the background.
- **Test Location**: Always create and place all test files inside the `tests/` directory at the project root. Do not place test files under the `src/` directory.
- **Circular Dependency Prevention**: `toolsets.ts` and `prompts.ts` are imported by multiple tool files. Any tool file that needs to import from `toolsets.ts` or `prompts.ts` MUST use dynamic `import()` inside the `execute()` function body — never a top-level static import — to avoid circular module dependency errors.
- **Subagent Toolset Enforcement**: Do NOT add subagent spawners or other primary-agent orchestration tools to any subagent toolset. Each subagent role must only have the tools listed for it in `subagentToolsets` in `toolsets.ts`; the primary agent is the only caller of `define_subagent`, `invoke_subagent`, `send_message`, and `manage_subagents`.
- **Primary Agent Planning**: The primary agent owns implementation end to end: it plans the concrete edits, commands, and verification it will perform before acting. It may delegate atomic research or parallel file work to ephemeral subagents when that reduces context cost, but the primary agent remains responsible for the final diff and for verifying the result.
- **Commit, Versioning, and Changelog**: Every change, task, or completed feature must be staged and committed to the git repository. You must also bump the package version in `package.json` and document the changes in `CHANGELOG.md`.
- **Code Limits & Architecture**: Keep all code files strictly under 1000 lines to ensure readability. Always design with a single source of truth, focus on modularity, maintainability, scalability, optimization, and strictly adhere to industry best practices.
- **Best Practices, Maintainability, Scalability, and Modularity**: Follow industry best practices. Design codebase changes to be maintainable, scalable, and modular. Maintain separation of concerns, maximize code reuse, eliminate duplication, and document code effectively.
- **Exploration & Research**: When performing codebase exploration, investigation, or research, always spawn a subagent to handle the task.
- **Mandatory Skill Reading**: At the very start of the workflow to solve any user request (such as debugging, testing, QA, refactoring, new feature development, or any other task supported by our comprehensive skills), you MUST identify all relevant skills and read their `SKILL.md` instructions using the `view_file` tool before making plans or taking action.
- **Terminal Preset Names**: When creating or setting up terminal presets (e.g. via `/terminal init` or by writing to `terminal-presets.json`), preset names (keys in the JSON configuration) MUST be short, simple, lowercase, alphanumeric characters, and may use hyphens or underscores (e.g., `'dev'`, `'build'`, `'start'`, `'test'`). Emojis are strictly prohibited in preset names to ensure they are easy for users to type in the terminal when running `/terminal <preset_name>` or `/terminal preset <preset_name>`.
- **Chrome Extension Styling (chrome-extension/)**: The sidepanel GUI in `chrome-extension/` MUST adhere strictly to a clean, premium Material-inspired Design style (similar to modern cloud consoles) with light and dark theme options. This includes using modern styling: light theme with clean cool white/grey backgrounds (#ffffff, #f0f4f9, #f8f9fa), dark theme with dark grey/charcoal backgrounds (#1e1f20, #0f0f0f, #2d2f31), clean Material blue buttons/accents (#1a73e8 or #0b57d0 in light mode, #8ab4f8 or #a8c7fa in dark mode), Outfit or Product Sans/Roboto typography for UI elements (fallback to Inter/Segoe UI), and JetBrains Mono/Roboto Mono for terminal or code outputs. Interactive elements must use soft box-shadows, modern flat styles, and generous rounded corners (typically 8px to 16px, or rounded pills for buttons) to achieve a modern, premium look.
- **Startup Optimization & Fast-Path**: Startup time must remain sub-second. Binary checks must be cached using `systemCache.ts` (`getSystemCheckCache()` / `updateSystemCheckCache()`). Heavy native imports (e.g. `r-memory`, ONNX runtime, transformers) MUST NOT be loaded on the critical startup path; use lightweight disk package resolution (`createRequire`) and warm up ML models asynchronously in the background. Interactive startup progress UI is bypassed for one-shot prompts or when `--quick` / `-q` is provided.
- **Project Completion Conclusion**: System prompts across every agent configuration MUST mandate a structured completion conclusion whenever completing a project, feature, or multi-step task. The conclusion must summarize final outcomes, key implementation highlights, verification status, and next steps before listing changed files.

## System Prompt Guidelines (Concept A, B, and C)
All system prompts in the codebase (e.g., in [prompts.ts](file:///d:/backup%20from%20pc%20asus/Documents%20Development/superagent/src/core/prompts.ts)) must be designed and optimized using the following guidelines:
- **Concept A: Telegraphic English (Minified Prose)**
  - Remove conversational filler, pronouns, polite phrasing, and redundant verbs.
  - Use brief, direct imperative statements.
- **Concept B: Markdown Structure**
  - Organize rules, context, workflows, and rules under clear Markdown headers (e.g., `# ROLE`, `# CRITICAL RULES`, `# WORKFLOW`).
  - Use bullet points and lists to establish a clean hierarchy.
- **Concept C: Pseudocode & Logic Gates**
  - Structure conditional flows, decision gates, or self-verification routines using programming-like logic statements (e.g., `if decision_point: CALL ask_question()`).
  - Avoid verbose natural language paragraphs for branching paths.

## Operational Notes

- **Restart `/muse watch` after code changes**: the watch-mode process keeps old modules loaded; code delivered via the bridge only takes effect after the user Ctrl+C's and re-runs `/muse watch`. Never claim a feature is live before this restart plus a live probe.
- **`get_active_browser_tabs` can hang**: if the Chrome extension bridge is not connected, the tool has no effective timeout and blocks the entire sequential batch queue (observed 5+ min). Always check `chrome_extension_status` first; never send other batches until it returns.
- **MUSEBUS chunking**: wire format of the Telegram bridge. The WS transport gained reassembly in v1.5.148, but for WS just send plain JSON (16 MB limit — chunking not needed).
- **Network-exposed mode security checklist** (MCP via tunnel, and any future mode): (1) separate credential per mode (crypto-random, transient, never reused); (2) allowlist default-deny, destructive tools opt-in only; (3) audit-log every call; (4) bind 127.0.0.1, only the tunnel faces the network; (5) treat tunnel URLs as public, security from the credential, not obscurity.
- **MCP tool registry is the source of truth**: define tool schemas and permission classifications in the MCP registry/modules, keep disabled-tool filtering aligned with actual exposure, and derive counts from the exposed list rather than constants. Remote Muse tools live in `remoteAgentTunnelMcpTools.ts`, `remoteAgentTelegramMcpTools.ts`, and `remoteAgentChatMcpTools.ts`; keep `remoteAgentMcpTools.ts` as the aggregator/dispatcher.
- **Wiki maintenance**: after architecture, MCP contract, or workflow changes, update the relevant `docs/wiki/*.md` pages, then run `bun run wiki:sync` and `bun run wiki:validate`. Review the sync manifest and index log; do not claim wiki freshness if the scripts fail.

## Verification Checklist
- Run `bun test` to verify that all unit tests pass before committing.
- Build the project using `bun run build` to verify there are no TypeScript compilation errors.
- **Build After Changes**: Always run `bun run build` immediately after making any changes to the source files to ensure the compiled outputs in `dist/` are up to date and there are no compilation errors.
- After adding new tools, verify they are added to the correct toolset in `toolsets.ts` (primary agent vs. subagent role) and not to other roles.
- After modifying `subagentTools.ts`, check for circular dependency issues — imports of `toolsets.ts`/`prompts.ts` must be dynamic.

- **Chrome debug launcher** (`scripts/chrome-debug.bat`): Windows launcher that opens Chrome with `--remote-debugging-port=9222` for extension-free CDP automation via `control_chrome_cdp`. Warns (does not kill) if Chrome is already running. **Chrome singleton limitation**: the flag is silently ignored when any Chrome window is already running from the same user-data-dir — the browser must be fully closed first. Debug port is 127.0.0.1-only.
- **UI-DETR-1 Vision Service & Set-of-Mark (SoM) Engine** (`scripts/vision_server.py`): Local AI (RF-DETR Medium ~535MB) for vision-based UI automation via `control_chrome_vision` (port 8095) and Chrome Extension Vision panel (`/api/browser/detect-ui`). **Auto-started by the tool on demand** — spawns `python scripts/vision_server.py 8095` as a background process and polls `/health`. Fast single-pass detection for button, field, link, text, heading, etc. Service binds 127.0.0.1 only. Model weights cached automatically via HuggingFace Hub (`~/.cache/huggingface/hub/models--racineai--UI-DETR-1`). Powers Set-of-Mark perception (`perceive_page`), direct coordinate interaction (`click_id`, `type_id`), automated layout auditing (`audit_layout`), and before/after visual diff validation (`verify_visual_state`). Legacy OmniParser has been completely removed in favor of this single lightweight model. **Idle sleep**: with no requests for `SUPERAGENT_VISION_IDLE_UNLOAD_SECONDS` (default 300s) the daemon unloads the RF-DETR model; after `SUPERAGENT_VISION_IDLE_EXIT_SECONDS` (default 1800s) an unowned daemon exits so the Python/Torch footprint returns to the OS. A managed daemon (owner token) only unloads, never exits, because its owner record belongs to the service-manager lifecycle. `src/core/runtime/visionDaemonWake.ts` wakes it on demand with one coalesced spawn (`SUPERAGENT_VISION_AUTOSTART=0` disables) and is used by `control_chrome_vision`, `/api/browser/detect-ui` and the `detect_ui` macro action; `/health` reports `asleep`, `idle_seconds`, `idle_unload_seconds` and `idle_exit_seconds`. **CI proof**: `.github/workflows/vision-idle-sleep.yml` runs the real load→unload→reload test with a cached ~510 MB model (path-filtered PRs, nightly, dispatch); never let it fall back to the skip guard on a cold runner.
