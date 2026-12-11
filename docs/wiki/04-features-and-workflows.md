# 04. Features & Core Workflows

This document provides detailed sequence diagrams and workflow logic for the primary capabilities of Superagent.

---

## 1. Single-Agent Execution & Subagent Delegation

Every request runs in the single execution mode: the primary agent plans, edits files, runs verification, and delegates atomic work to ephemeral subagents. There is no orchestrator tier and no per-agent worktree provisioning/merge cycle, so completed edits stay in the session working directory.

```mermaid
sequenceDiagram
    autonumber
    actor User as Developer / User
    participant CLI as Terminal / React Ink UI
    participant Agent as Superagent (Primary Agent)
    participant Context as Context Manager
    participant DB as SQLite history.db
    participant Sub as Ephemeral Subagent

    User->>CLI: "Implement user authentication with JWT"
    CLI->>DB: Save User Turn to SQLite
    CLI->>Agent: Process Turn with Active Provider
    Agent->>Context: Verify Token Budget
    Context-->>Agent: Token Count OK (12,400 / 200,000)

    Agent->>Agent: Read entrypoints & formulate plan
    Agent->>Sub: invoke_subagent(typeName: "researcher", prompt: "Locate auth entrypoints")
    Sub-->>Agent: Report: Found src/routes/auth.ts and src/core/auth/

    Agent->>Sub: invoke_subagent(typeName: "coder", prompt: "Add JWT signing middleware")
    Sub-->>Agent: Patch written to src/core/auth/jwt.ts

    Agent->>Agent: run_command("bun test tests/auth")
    Note over Agent: Tests pass; edits remain in the session working directory
    Agent->>DB: Save Assistant Summary & Artifacts
    Agent-->>CLI: Render Completion Card
    CLI-->>User: "JWT authentication implemented and verified."
```

---

## 2. Context Window Compaction & Semantic Pruning

Superagent monitors the live transcript against a **working set**, not a single fixed percentage. Windows below 500k trigger at 80% of the window (128k → 102,400; 200k → 160,000); larger windows use a 300,000-token working set so a 1M model is not compacted at ~12% of the capacity it paid for. The working set is tunable with `/setting-context-working <tokens>` and visible in the status bar (`Ctx: 31% (98k/300k cap · win 1M)`) and in `/context`.

When the threshold is reached, compaction keeps the pinned messages, retains as much recent raw history as the keep budget (60% of the budget) allows, and summarizes the rest with **map-reduce chunks** of 40k tokens each: every chunk is summarized and the partials are reduced into one structured summary, so the whole pruned history is represented instead of only its first 80k characters. Chunks run sequentially by default and in parallel when the concurrency setting is above 1. Token estimates are calibrated against the provider's `usage.promptTokens` (per model), which keeps the trigger honest for tokenizers that differ from `cl100k_base`.

The compaction log line carries the latency needed to tune this on slow providers: `Compaction completed: … messages; summary N chunk(s) <ms>, total <ms>`.

```mermaid
sequenceDiagram
    autonumber
    participant Engine as Execution Engine
    participant CM as ContextManager
    participant TT as TokenTracker (tiktoken)
    participant LLM as Provider Model
    participant DB as SQLite history.db

    Engine->>CM: preparePrompt(messages)
    CM->>TT: countTokens(messages)
    TT-->>CM: 168,000 tokens (>80% of 200k limit)

    Note over CM: Trigger Compaction Pipeline
    CM->>DB: Fetch is_pinned messages
    Note over CM: Pinned architectural specs and core constraints are preserved
    
    CM->>LLM: Request Semantic Summarization of unpinned dialogue
    LLM-->>CM: Condensed 500-token Structured Architecture Summary
    
    CM->>CM: Replace unpinned turns with Summary Marker
    CM->>DB: Flag original messages with is_compacted = 1
    CM->>DB: Store updated token counts
    
    CM->>TT: recomputeTokens(compactedMessages)
    TT-->>CM: New Token Count: 96,000 tokens (recent history + chunked summary)
    CM-->>Engine: Compacted Context Window Ready
```

---

## 3. Remote Browser Control via Serverless WebSocket Bridge

Superagent can inspect web applications, take screenshots, and interact with the DOM using any existing Chrome profile without launching automated browser processes like Puppeteer.

```mermaid
sequenceDiagram
    autonumber
    actor Dev as Developer
    participant Agent as Superagent / Chrome Subagent
    participant Bridge as WebSocket Bridge (Port 9223)
    participant Ext as Chrome Remote Extension (MV3)
    participant Chrome as Chrome Browser Tab

    Dev->>Agent: "Inspect login page at localhost:5173"
    Agent->>Bridge: Send Action: get_tabs
    Bridge->>Ext: Dispatch { action: "get_tabs" }
    Ext->>Chrome: chrome.tabs.query()
    Chrome-->>Ext: [{ id: 101, url: "http://localhost:5173/login" }]
    Ext-->>Bridge: Tabs List
    Bridge-->>Agent: Tab 101 Found

    Agent->>Bridge: Send Action: screenshot { tabId: 101 }
    Bridge->>Ext: Dispatch { action: "screenshot", tabId: 101 }
    Ext->>Chrome: chrome.tabs.captureVisibleTab()
    Chrome-->>Ext: Base64 PNG Image
    Ext-->>Bridge: Payload with screenshot
    Bridge-->>Agent: Render Visual Inspection Artifact
```

---

## 4. Session Persistence & Cross-Session Search

1. **SQLite Single Source of Truth**:
   - Every user input, assistant streaming block, and tool execution is atomically committed to `~/.superagent-r/history.db`.
   - The `.json` files in `~/.superagent-r/history/<mode>/<sessionId>/sess_*.json` act as structural key references and do not store transcript contents.
2. **FTS5 Full-Text Search**:
   - Running `/history <query>` executes a BM25-ranked full-text search across all past sessions.
   - Code snippets, error messages, and tool invocations from previous days or weeks can be loaded back into the active context window.

---

## 5. Skill Classification & Filtering

Superagent runs one execution mode, so skill classification no longer branches on execution mode. The multi-agent orchestration skill group (`master-agent-orchestration`, `dispatching-parallel-agents`, `subagent-driven-development`, `preventing-subagent-collisions`, `testing-skills-with-subagents`) is filtered out of the primary agent's `get_skills` results, prompt injections, and `/skills` listing. This keeps context token usage minimal and prevents the primary agent from picking up orchestration guidance for a retired execution mode.

---

## 6. Remote Cognitive Brain (Muse) & Cloudflare WebSocket Transport

Superagent can decouple high-level reasoning and planning to a remote assistant ("Muse") while retaining local execution of shell tools and file systems. Superagent supports both outbound Telegram polling and high-speed WebSocket transport secured behind Cloudflare Tunnel.

```mermaid
sequenceDiagram
    autonumber
    actor Dev as Developer / User
    participant Muse as Remote Brain (Muse)
    participant CF as Cloudflare Edge (Zero Trust)
    participant Server as WS Server (127.0.0.1:9225)
    participant Watcher as Muse Multi-Project Watcher
    participant RepoA as Project A (frontend)
    participant RepoB as Project B (backend)

    Note over Server: Bound to 127.0.0.1:9225 loopback<br/>cloudflared tunnel active
    Muse->>CF: Connect WSS /muse with Bearer & CF Access headers
    CF->>Server: HTTP Upgrade Handshake
    Server->>Server: Layer 1: Validate CF-Access-Client-Id & Secret
    Server->>Server: Layer 2: Constant-Time Bearer Auth (timingSafeEqual)
    Server->>Server: Layer 4: Singleton Session Lock (Reject Concurrent Code 4409)
    Server-->>Muse: 101 Switching Protocols (Authenticated)

    Dev->>Watcher: /muse watch ./frontend ./backend
    Note over Watcher: Monitored Workspaces: [frontend, backend]

    Muse->>Server: task_batch { workspace: "backend", calls: [run_command: "bun test"] }
    Server->>Server: Layer 3: Validate ts drift (±60s) & nonce uniqueness
    Server->>Watcher: Dispatch Batch
    Watcher->>RepoB: Route CWD to backend & execute "bun test"
    RepoB-->>Watcher: Execution Output (Tests Passed)
    Watcher->>Server: task_result envelope
    Server-->>Muse: Return batch results via WebSocket frame

    Muse->>Server: task_done { summary: "Backend test suite passing" }
    Server->>Watcher: Complete Task
    Watcher-->>Dev: Render Cyberpunk Completion Summary Card
```

### 5-Layer Defense-in-Depth Security
1. **Cloudflare Access Service Tokens**: Verified during WebSocket handshake via `CF-Access-Client-Id` and `CF-Access-Client-Secret`.
2. **Timing-Safe Pre-Shared Key**: Constant-time comparison (`crypto.timingSafeEqual`) with strict 5-second handshake window (`code 4401`).
3. **Replay & Clock Drift Validation**: Inbound envelopes are checked by `ReplayValidator` requiring monotonic nonces and timestamps within $\pm 60$s.
4. **Singleton Concurrency Lock**: Only one remote assistant connection is permitted at a time; competing sockets are disconnected (`code 4409`).
5. **Loopback Isolation & Ping-Pong Heartbeat**: Socket binds exclusively to `127.0.0.1:9225` with 30-second ping-pong monitoring. Destructive filesystem edits require interactive confirmation.

### Multi-Project Watch Coordination
- **Concurrent Project Monitoring**: Superagent can watch multiple directories simultaneously via `/muse watch <dir1> <dir2> ...` or `superagent muse watch --ws <dir1> <dir2>`.
- **Dynamic Directory Routing**: Incoming batches with `"workspace"` or `"project"` fields are resolved against watched roots by exact path, basename, or substring, dynamically re-targeting execution contexts.
- **Live Workspace Control**: Workspaces can be added or removed on the fly via `/muse watch add <dir>` and `/muse watch remove <dir>`.

### Zero-Downtime Token Refresh Handshake
- **Dual-Token Handover Grace Window**: Preserves the previous token for 5 minutes (`tokenGracePeriodMs: 300000`) after rotation, allowing reconnecting clients to transition seamlessly without authentication dropouts.
- **Bidirectional Handshake Envelopes**:
  - Client request: `token_refresh_request` $\rightarrow$ Server reply: `token_refresh_response` (new token + grace window).
  - Server push: `token_refresh` $\rightarrow$ Client acknowledgment: `token_ack`.
- **Management Commands**: `/muse config wsToken refresh`, `/muse config wsToken rotate`, `/muse config tokenTtl <sec>`, `/muse config autoTokenRefresh <on|off>`.

### Automatic Quick Ephemeral Tunnel
- **Native Tunnel Subcommands**: Automatically spawns and monitors `cloudflared` quick tunnels without manual shell commands via `/muse tunnel start`, `/muse tunnel stop`, `/muse tunnel status`, and `/muse tunnel list` (CLI: `superagent muse tunnel [list|start|stop|status]` or shortcut `superagent tunnel [list|start|stop|status]`).
- **Global & Per-Port Tunnel Inspection**: Inspect all active tunnels across all terminal sessions and ports via `/muse tunnel list`, `/tunnel list`, `/tunnel`, or `/tunnels`.
- **Batch Stop**: Stop all active tunnels across all ports at once using `/muse tunnel stop all` or `superagent tunnel stop all`.
- **One-Command Watch Daemon**: Supports `--tunnel` flag in watch mode (`/muse watch --tunnel` and `superagent muse watch --tunnel`) to initialize both the WebSocket listener and Cloudflare quick tunnel in a single unified command, capturing public `https://*.trycloudflare.com` URLs automatically.
- **Multi-Terminal Isolation**: Multiple tunnels can run concurrently across different terminals using `--port <number>` (e.g. `/muse tunnel start --port 9226`), storing isolated state in `~/.superagent-r/tunnel-<port>.json`.
- **Automated Process Cleanup**: Attaches synchronous `process.once("exit")` and `SIGINT`/`SIGTERM` handlers to forcefully terminate the `cloudflared` process tree upon exit or unexpected crash, preventing zombie background processes.

### Process Interruption & Operator Steering ("Menyanggah")
- **Emergency Tool Cancellation**: `Ctrl+C` immediately kills running shell processes (`taskkill /F /T /PID` or `pkill`) and tool execution without displaying the exit confirmation dialog when execution is active.
- **Immediate Abort Slash Command**: `/stop` (aliases `/cancel`, `/abort`, `/muse stop`, `/muse cancel`) halts running tools, subagents, and remote task batches cleanly.
- **Human-in-the-Loop Steering ("Menyanggah")**: `/steer` (aliases `/sanggah`, `/intervene`, `/muse steer <msg>`) aborts the hanging process and dispatches real-time counter-instructions to the agent or remote brain, redirecting exploration without dropping the session.
- **Stdin Isolation & Timeout Bounds**: Shell executions enforce `stdin: "ignore"` to eliminate infinite hangs when commands wait for pipe input, backed by a 120-second default timeout.

### Tunnel Context Optimization & Secret Scrubbing
- **Automated Secret Redaction**: All outbound task requests, conversation history context turns, and tool execution outputs are filtered through `contextSanitizer.ts`, redacting Anthropic/OpenAI/Google keys, GitHub/Slack/AWS tokens, private keys, database passwords, and `.env` credentials before transmission over public tunnels.
- **Smart Message Truncation**: Individual context messages are capped at 2,500 characters preserving head intent and tail conclusion, while the overall context is budgeted to 12,000 characters (~3,000 tokens) prioritized in reverse-chronological order.

### Scoped & Full YOLO Modes
- **Controlled Auto-Approval**: Activated via `--yolo` / `-y` (scoped) or `--yolo-full` (full) CLI flags, or the interactive `/yolo [on|full|off|status]` slash command. Automatically approves commands and file operations without prompting the user.
- **Strict 1-Parent Scope Boundary (Scoped Mode)**: `/yolo on` or `--yolo` limits auto-approval strictly to the current project workspace and exactly 1 parent level above (`path.dirname(workspace)`). Sibling packages under the same development root are auto-approved, while grandparent directories, root filesystem drives (`C:\` / `/`), and `model-config.json` require human confirmation.
- **Unrestricted System-Wide Mode (Full YOLO)**: `/yolo full` or `--yolo-full` enables complete auto-approval across the entire file system and shell command executions without boundary or prompt gates.
- **Visual Status Indicator**: Active YOLO mode is visibly badged in the interactive status bar as `🔥 YOLO` (scoped mode) or `⚡ YOLO FULL` (full mode).

---

## 7. MCP Remote Tools & Two-Way Muse Conversation

MCP clients connect to Superagent over Streamable HTTP. Direct Muse conversation requires a second, independently authenticated WebSocket session between Muse and Superagent. A working MCP endpoint does not imply that Muse is connected.

```mermaid
sequenceDiagram
    autonumber
    actor User as MCP Client / Developer
    participant MCP as Superagent MCP Server
    participant Readiness as Muse Chat Readiness
    participant Watcher as Muse WebSocket Watcher
    participant Muse as Remote Muse Agent

    User->>MCP: tools/call superagent_muse_chat_status
    MCP->>Readiness: Inspect watcher + transport state
    Readiness-->>MCP: canChat / reason
    MCP-->>User: Readiness response
    User->>MCP: tools/call superagent_muse_chat(text)
    MCP->>Watcher: requestChat(text, timeoutMs)
    Watcher->>Muse: chat { id: requestId, text }
    Muse-->>Watcher: chat { id: responseId, reply_to: requestId, text }
    Watcher-->>MCP: Correlated reply
    MCP-->>User: reply_received + reply text
```

### Tool selection

- `superagent_muse_chat_status`: safe readiness check. Reports whether the watcher is active, the transport is WebSocket, and Muse is connected. Does not send a message.
- `superagent_muse_chat`: dangerous/opt-in direct conversation. Sends one chat message and waits for a response with `reply_to` equal to the request ID. Default timeout is 30 seconds; timeout is configurable from 1 to 120 seconds.
- `superagent_telegram_send_to_muse`: dangerous/opt-in Telegram delivery path. A successful result means Telegram accepted the message, not that Muse replied.
- `superagent_muse_tunnel_start` and `superagent_muse_tunnel_restart`: dangerous/opt-in tunnel lifecycle actions. Restart manages only the verified Muse WebSocket tunnel and does not restart the MCP HTTP server.

### Failure and security behavior

1. Missing watcher, wrong transport, or disconnected WebSocket prevents a direct-chat send.
2. A response resolves a pending request only when its non-empty `reply_to` exactly matches that request's unique ID, and the response carries its own non-empty `id` distinct from the request ID.
3. Informational/legacy chat notes without `reply_to` remain valid but cannot satisfy an outstanding direct-chat request.
4. Timeout, failed send, watcher shutdown, and WebSocket disconnect reject the pending request and clear its timer.
4. The MCP HTTP tunnel and Muse WebSocket tunnel are separate services and have distinct readiness states.
5. The exposed MCP list and its classifications are the source of truth; tool counts must not be copied into hardcoded constants.

See [MCP contract details](./03-api-and-contracts.md) and the user-facing [Muse MCP examples](../mcp/muse-chat-workflows.md).

## 8. Terminal Status Line Animation

The row shown while the agent is thinking, the reasoning box's streaming row, and the busy row of the status bar all render one animated ASCII word instead of a rotating list of phrases.

- **Source of truth:** `src/components/common/thinking-word.ts` owns the frames and imports nothing, so the geometry is unit-testable without a renderer. `buildThinkingFrame(frame, width?)` returns exactly `width` cells, `renderThinkingFrame(frame)` returns that row as plain text, and `thinkingFrameAt(timestampMs)` derives the frame index from the clock.
- **Geometry:** an 8-frame loop at 240 ms per tick. `THINKING` occupies 8 of a fixed 12-column window and shifts one column per tick (`0,1,2,3,4,3,2,1`), passing under a stationary highlight column. The two cells just vacated carry an ASCII fade (`:` newest, `.` older); a cell the word has re-covered is absorbed rather than drawn over a letter.
- **The eight rows** (column 5 is the stationary highlight, `:` and `.` are the fade, trailing blanks trimmed):

  ```text
  THINKING:.
  :THINKING
  .:THINKING
   .:THINKING
    .:THINKING
     THINKING:
    THINKING:.
   THINKING:.
  ```
- **One row is a contract, not a preference:** `chat-area.tsx` slices a pre-built line array and maps terminal rows to mouse hit tests, so the row must never wrap. The component renders inside `wrap="truncate-end"` and is verified single-row at 20/40/80/120 columns and in the real `Box flexDirection="row"` call shape.
- **One renderer, three call sites:** the `[R] THINKING` loading row, the reasoning box's streaming row, and the status bar's busy label all render `ThinkingWord`. The phase comes from the clock rather than from mount time because `chat-area.tsx` rebuilds positional row keys while reasoning streams; a mount-time counter would snap the word back to frame 0 on every appended line.
- **Static labels do not animate:** `LoadingIndicator` still accepts a `text` override and starts no ticker in that mode.

Contract tests live in `tests/thinking-word.test.ts`.

---

## 9. Team Coordination Layer (MCP & T-Line Exposure)

The Team Coordination Layer gives one lead and its workers a durable shared goal plus a claimable task board, so work can be handed out, reclaimed and reported without copying the lead's context. It is controlled by the `teamCoordination` setting (default on) and keeps its board in the app-owned team SQLite database, separate from `history.db`; no caller path is ever opened for it.

| Surface | What it provides |
|---|---|
| Agent tools | Eight `team_*` tools in the primary toolset while the flag is on: `team_create`, `team_goal`, `team_task`, `team_status`, `team_message`, `team_inbox`, `team_leave`, `team_close`. The lead creates and closes the board; workers claim and report. |
| MCP | Eight `superagent_team_*` tools: four `safe` reads (`status`, `inbox`, `goal_get`, `task_list`) and four `dangerous` writes (`create`, `task`, `message`, `close`). The actor is `mcp:<hash>` derived from the verified transport identity; the client recorded in `team.createdBy` is the lead and every other client is a worker. There is no goal-amendment tool. |
| T-Line | One read-only endpoint, `GET /api/team/state`, plus the `team_state` capability, returning a compact board snapshot for a desktop panel. |
| T-Line task runtime | The five worker tools only, in the `coding` domain: a task can claim and report, never create or close. |
| Desktop panel | Implemented in the T-Line repository and verified field by field against the payload contract (1.15.5); this repository only serves the read model. |

```mermaid
sequenceDiagram
    autonumber
    actor Lead as MCP Lead Client
    participant MCP as MCP Server
    participant Board as Team Store (SQLite)
    participant Worker as T-Line Task Runtime
    participant Desktop as T-Line Desktop

    Lead->>MCP: superagent_team_create(objective)
    MCP->>Board: createTeam, caller joins as lead
    MCP-->>Lead: teamId and board snapshot
    Worker->>Board: team_task claim (lease)
    Board-->>Worker: task, or the current assignee
    Desktop->>MCP: GET /api/team/state
    MCP->>Board: newest open team
    MCP-->>Desktop: goal, members, tasks, counts
```

### Runtime rules for spawning and cancelling workers

- **A spawn always claims a task.** `invoke_subagent` inside a team claims the named `taskId` or the first ready pending task; a board with nothing claimable refuses the spawn instead of starting a worker that has no job. The oldest pending task is taken first, so two workers spawned from one turn split the board rather than colliding.
- **Only the store enforces capacity.** `joinTeam(teamId, member, now, maxMembers)` refuses a new member once `active + idle >= teamMaxMembers` (default 6), and every entry point — the model tools, MCP, and the spawn path — joins through it, so no surface can exceed the cap the others honour.
- **Overlapping write scopes cannot be claimed in parallel.** When a task declares `fileScope`, a claim is refused with `scope_conflict` (naming the holding task and path) while another in-progress task on the board declares an overlapping path. The matcher understands literal paths, directories, `*`, `**` and `?`, and is deliberately conservative: a false positive costs one refused claim, a false negative costs a lost edit.
- **A blocked worker asks its parent instead of dying blocked.** When a delegated `fileScope` or a missing tool stops a subagent mid-task, `request_parent_approval` pauses it on a synchronous parent decision (full / partial subset / deny, 120s timeout, max 3 requests, fail-closed). Grants are session-only unions on top of the immutable spawn scope — never mutations of it — and sensitive targets (`.env`, model-config, outside-workspace) are denied child-side even if a parent callback approved them. For team workers, write-tier paths conflicting with another in-flight task's scope are removed by the `teamScopeLock` check before the parent prompt, so an approval can never silently violate the board lock. After approval the worker retries its original call itself; denied/timeout stays blocked and is reported in the final report. Approval also arms a bounded continuation guard in the agent loop: if the worker tries to end its turn text-only instead of using the granted access, the loop nudges it back into the task (max 2x, cleared as soon as it resumes with tool calls), so granted access can never strand the work behind it.
- **A claim stays leased while its worker works.** The lease renews at every agent step, after every tool batch, and on a wall-clock heartbeat at half the lease, so a single long build cannot hand the task to a second worker mid-flight. Renewal never bumps the task revision, so it cannot invalidate the worker's own compare-and-set update.
- **Cancelling has one path.** Esc, Ctrl+C and `manage_subagents(kill | kill_all)` all call `cancelSubagent`, which aborts the worker, releases its claim synchronously, marks it `terminated` and drops the row — a late report cannot flip the status to `completed` or re-join the board.
- **A completed report closes its task.** When the worker leaves, a `completed` report is written back as `status: "done"` with the report excerpt as evidence; any other outcome records the reason as a blocker and lets `leaveTeam` return the task to `pending`.
- **The event log is bounded.** Each board keeps its newest 2,000 events; older rows are pruned on append, which is plenty for the inbox cursor and `team_status` (both cap a read at 200).

### Honest limits

- **Legacy boards stay profile-wide by design.** New boards carry a normalized `workspace`, and write and match share one normalizer, so `D:/proj/`, `d:\proj` and `D:\proj\` resolve to the same board. A `teamId` owned by another workspace is rejected (`getTeamForWorkspace` returns `undefined`), while rows created before the column existed are `NULL` and deliberately remain visible from any workspace.
- **Safe-only owners can read, never mutate.** `R1_OWNER_TOOLS` lists the four `safe` team tools (`_status`, `_inbox`, `_goal_get`, `_task_list`); the four mutating tools stay outside that allowlist, and an explicit `allowedTools` ceiling is never widened by `--allow-dangerous`.
- **Gateway mode advertises only the safe four.** The mutating four are not in the initial lean catalog; they are discovered with `superagent_tool_search` and called through `superagent_tool_execute`, like other non-eager tool families.
- **There is still no goal-amendment tool, deliberately.** Rewriting the shared objective over a tunnel needs an operator-approval path that does not exist yet.
- **A task a worker never completes returns to `pending`** when the worker leaves, with the reason recorded as a blocker; only a report classified as completed closes it. The lead should still read the report rather than trusting a status alone.

---

## 14. Plugin System

Internal hooks became first-class plugins. One folder under `plugins/<id>/` declares every
contribution through `plugin.json` v2 (`contributes.tools`, `commands`, `events`, `prompts`,
`skills`); the legacy `hook.json` shape is adapted in memory and can be converted with
`/plugin migrate`.

```mermaid
flowchart LR
    A[plugins/ + internal-hooks/ + ~/.superagent-r/plugins] --> B[manifest parse + validate]
    B -->|errors| Q[quarantine + diagnostic]
    B -->|ok| C[PluginRegistry]
    C --> D[toolsets by tier]
    C --> E[slash commands]
    C --> F[event bus]
    C --> G[PromptRegistry slots]
    B --> H[trust policy]
    H -->|agent| I[no net / no veto]
```

- **Tier containment**: a plugin tool defaults to the primary tier and is never injected into
  subagent toolsets unless the manifest declares `tier: "subagent"` or `"both"`.
- **Collisions are explicit**: same-precedence duplicate tool names quarantine both plugins;
  higher precedence shadows lower with a `shadowed` diagnostic.
- **Prompt slots**: `task.guidance`, `domain.scope`, `tools.hints` and `subagent.<type>` are
  gated by `when`, ordered by priority, capped by `budgetTokens`, and fenced with
  `[plugin:<id>/<prompt>]`. No active prompt plugin means an empty block.
- **Trust**: `plugins/.staging/` never loads; agent-authored plugins (`author: "agent"`) may
  not request network access or register veto events; `/plugin enable` promotes a staged
  plugin only on explicit human action.
- **Events with decisions**: `tool.pre`/`command.pre` aliases can return
  `{decision:"deny"}` or `{patch}`, timeout after 3 s, and a deny stops the tool before it runs.
- **Authoring by the agent**: `plugin_scaffold`, `plugin_validate`, `plugin_test` and
  `plugin_diff` (primary toolset only) create and lint `plugins/.staging/<id>/` without
  enabling it.
- **Observability**: `/plugin list|info|doctor|logs|migrate` and
  `GET /api/plugins`, `GET /api/plugins/:id`, `POST /api/plugins/active`.

See `docs/guides/plugins.md` for the full contract.

---

## 15. Conversational Fast Path & Project Context

A message the classifier marks as conversation with high confidence skips the agent loop
(tool loading, plan injection, rate/concurrency limiter) and answers through
`src/core/agent/FastPath.ts`. That path is not rule-blind any more:

- **Rules digest**: `.agents/AGENTS.md` is injected as a condensed digest capped by
  `settings.guidelines.fastPathRulesLines` (default 40, `0` disables, clamped 0–300),
  addressed as `PROJECT-SCOPED RULES (condensed — read the full <path> before any file change)`.
  The full loop always injects the complete file.
- **Mandatory skill headers**: `instruction-fidelity` and `karpathy-guidelines` are listed with their `SKILL.md` heading and absolute path —
  headers only, never the body.
- **Design and persona inputs**: `design.md`/`DESIGN.md` (120-line cap) and
  `soul.md`/`SOUL.md` (80-line cap) become `PROJECT DESIGN SYSTEM` / `AGENT PERSONA`,
  labelled by relative path so `apps/admin/design.md` differs from the root system.
- **Cache invalidation**: changing any of those files changes the workspace fingerprint, so
  `~/.superagent-r/workspace-caches/*.json` is rebuilt instead of serving a stale context.
- **Calibration telemetry**: each fast-path turn writes one `FastPath context:` line to
  `superagent.log` with `chars`, `sections`, the active `rules budget` and the markers that
  were actually injected. Measured on this repository: 9,257 chars at budget 40, 43,085 at 300,
  2,301 at 0 — the default is a cost/awareness trade-off tuned from those numbers.






