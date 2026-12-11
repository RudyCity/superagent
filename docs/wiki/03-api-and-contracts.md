# 03. API & External Contracts

This document catalogs all user interfaces, CLI commands, tool interfaces, WebSocket bridge contracts, and external client integrations.

---

## Desktop Live Tray management (1.14.99)

Desktop Live is a session-management console in SuperAgent Tray for native OS windows, managed Chrome CDP tabs, and CDP Delegate tabs. Each entry has a verified exact handle and a scoped stop/takeover action that never closes the host application or browser tab. Authenticated agents use the owner-token-bound `superagent_desktop_ui` `live_inventory` and `live_stop` commands.

Native Tray uses allowlisted IPC to a Core local Bearer endpoint that rejects forwarded connections. The **separately enabled remote Tray management-only gateway** binds loopback on a dedicated origin and requires a separate hashed scrypt password, short-lived Secure/HttpOnly cookie and CSRF for mutations. It provides only inventory/stop/logout; **no** screenshot, frame, live video, VNC, input, Chrome debugger, native Tauri IPC, or Core bearer travels through the gateway. Password rotation closes the gateway and revokes existing sessions. Named mode uses an operator-controlled hostname; Quick mode launches a separate, explicitly approved cloudflared child and presents its temporary `*.trycloudflare.com` URL. Neither mode touches MCP ingress or exposes screen frames. External reachability is independently verified before deployment claims.

See [Desktop Live security contract](../guides/desktop-live-private-viewer-ui.md).


## Python MCP Client (external integration)

An installable Python 3.11+ client and local stdio bridge lives at [`integrations/python-mcp-client/`](../../integrations/python-mcp-client/README.md). It consumes an existing SuperAgent Streamable HTTP `/mcp` endpoint and exposes dynamically authorized tools, resources, and prompts through stdio for compatible host applications. OAuth PKCE and static Bearer credentials are supported; the bridge does not own or restart Core/MCP services. The endpoint URL, authorization scope and optional Bearer token are supplied by the client environment, separate from SuperAgent model configuration.

Both `superagent mcp tunnel start` and `/mcp tunnel start`, plus their `tunnel status` views, display the Python MCP package GitHub source URL and one-shot Git installation command separately from the live MCP endpoint URL, PowerShell OAuth login and stdio bridge instructions. The GitHub installation URL resolves the canonical `main` branch package in `integrations/python-mcp-client/` via a Git subdirectory selector, while the separate login command resolves the local packaged client when the SuperAgent checkout includes it. A private OpenAI tunnel ID is never treated as an HTTPS MCP endpoint; fallback URLs are loopback-only. Bootstrap and Bearer secrets are not embedded in the generated one-shot command.

## MCP OAuth Access Setup

`GET /oauth/authorize` renders the owner-consent page, and the form it posts carries `setup=1`. A valid one-time bootstrap code therefore moves the flow to `POST /oauth/authorize/setup` instead of redirecting immediately: that step grants project capabilities to the OAuth principal (`oauth:<client_id>`, resolved from the pending authorization request, never from a form field) through the existing project-access broker, and can queue pending active-rule requests for the selected project roots. It cannot write the native registry — `desktop-access-registry.json` stays native-Tray-only and still requires its attended dialog — so queued roots wait for one operator approval. Finishing the step approves the authorization, consumes the bootstrap code, and redirects to the client with `code` and `state`; denying it grants nothing. Omitting `setup` keeps the immediate redirect for other OAuth clients.

## 1. CLI Commands & Arguments

### Terminal Launch Flags

```powershell
# Default interactive mode (loads settings from model-config.json)
superagent

# Launch in Server Bridge Mode for Desktop Client (t-line)
superagent --server 3000 --client-mode tline
```

| Flag | Type | Description | Default |
|---|---|---|---|
| `--server [port]` | number | Starts Superagent as an IPC/WebSocket server | `3000` |
| `--client-mode [mode]` | string | External client adapter (`tline` \| `chrome-extension`) | none |
| `--version` / `-v` | boolean | Displays current version | - |
| `--help` / `-h` | boolean | Displays command-line help | - |

`--multi` and the `SUPERAGENT_MULTI` environment variable no longer exist. Single-agent execution is the only mode, so there is no launch switch for it; the preset CLI still accepts `--single` to target the single-agent preset (`superagent preset use <name> --single`, `superagent preset show <name> --single`).

---

## 2. Interactive Slash Commands

Superagent features built-in terminal wizard commands:

| Slash Command | Handler | Description |
|---|---|---|
| `/login` | `src/core/config/providers.ts` | Multi-provider credential wizard (add/switch Anthropic, Google, OpenAI, OpenRouter, Ollama) |
| `/model` | `src/core/config/providers.ts` | Configure presets, the primary-agent model, and subagent model assignments |
| `/settings` | `src/core/config/jsonConfig.ts` | Adjust concurrency, streaming, max iterations, and token thresholds |
| `/setting-fastpath-rules <0-300>` | `src/core/commands/guidelinesSettingsCommand.ts` | Cap the condensed `.agents/AGENTS.md` digest injected on the conversational fast path (`0` disables it; the full loop always injects the complete rules) |
| `/clear` | `src/cli.tsx` | Reset session context window while preserving SQLite history |
| `/compact` | `src/core/context/ContextManager.ts` | Manually trigger LLM-driven context summarization and pruning |
| `/context` | `src/core/commands/contextCommand.ts` | Show window, working set, compaction trigger, token calibration and the last compaction's chunk/total latency |
| `/setting-context-working <tokens>` | `src/core/commands/settingsCommand.ts` | Set the compaction working set (`0` = auto: 80% below 500k windows, 300k above) |
| `/history` | `src/core/storage/historyDb.ts` | Search previous conversation transcripts using SQLite FTS5 |
| `/terminal [preset]` | `src/core/tools/systemTools.ts` | Run or initialize terminal automation presets |
| `/yolo [on\|off\|status]` | `src/core/commands/coreCommands.ts` | Toggle scoped YOLO mode (auto-approve actions within project & 1 parent level above) |

**Project context inputs.** The full loop and the conversational fast path both read `.agents/AGENTS.md`; `design.md`/`DESIGN.md` (120-line cap) and `soul.md`/`SOUL.md` (80-line cap) are injected as `PROJECT DESIGN SYSTEM` / `AGENT PERSONA` when present, labelled by relative path, including per-app files under `apps/`, `packages/`, `services/`, `libs/` and `products/`. Editing any of them invalidates `~/.superagent-r/workspace-caches`. The fast path logs one `FastPath context:` line per turn (`chars`, `sections`, `rules budget`, injected markers) so the default digest budget can be calibrated from real sessions.

---

## 3. Toolset Contracts

Tools are defined in `src/core/tools/` and mapped to the primary agent and subagent roles in `src/core/tools/toolsets.ts`:

### Primary Agent Toolset (`superagentToolset`)

The single execution mode runs the primary agent with `superagentToolset`. Beyond shell, file, search, browser, and MCP tools, it exposes subagent lifecycle tools and explicit worktree operations:

| Tool Name | Parameters | Description |
|---|---|---|
| `invoke_subagent` | `{ typeName: string, role: string, prompt: string, wait?: boolean, mode?: 'inline' \| 'background', timeoutMs?: number, inheritContext?: boolean, fileScope?: string[], toolset?: string, enableWriteTools?: boolean }` | Spawns an ephemeral subagent instance; with `wait: true` or `mode: 'inline'` it returns the subagent's final report. `timeoutMs` is opt-in only: when omitted the worker runs until it reports, with no implicit ceiling. |
| `define_subagent` | `{ name: string, description: string, systemPrompt: string, toolset?: string, baseType?: string, enableWriteTools?: boolean }` | Defines a reusable subagent type with its own prompt and toolset category. |
| `send_message` | `{ recipientId: string, message: string, wait?: boolean }` | Sends a follow-up instruction to an active subagent and optionally waits for its report. |
| `manage_subagents` | `{ action: 'list' \| 'status' \| 'logs' \| 'report' \| 'violations' \| 'kill' \| 'kill_all', conversationIds?: string[] }` | Lists subagent types and instances, reads status/logs/reports, or terminates subagents. |
| `git_worktree` | `{ action: 'list' \| 'add' \| 'remove' \| 'prune', path?: string, branch?: string, force?: boolean }` | Manages explicit Git worktrees for optional isolation; worktrees are no longer provisioned automatically per agent. |

### Subagent Parent Approval (`request_parent_approval`)

Subagent-only tool (never in `superagentToolset`, never exposed to the main agent; filtered out of a subagent's catalog when no parent callback was injected at spawn). A delegated subagent blocked by its immutable `fileScope` or missing a tool pauses and asks its parent synchronously:

| Tool Name | Parameters | Description |
|---|---|---|
| `request_parent_approval` | `{ reason: string, requestedPaths?: string[], requestedTools?: string[], requestedShellPatterns?: string[], riskTier: 'read' \| 'shell' \| 'write' }` | Returns `{ decision: 'approved' \| 'denied' \| 'timeout', grantedPaths, grantedTools, grantedShellPatterns, requestId }`. Max 3 forwarded requests per subagent (identical repeats deduped); 120s default timeout (per-agent override); timeout/abort/missing callback/handler error are `denied`/`timeout` with zero grants. Child-side sanitization strips outside-workspace, `.env`/model-config, root-recursive `**`, metacharacter shell patterns, never-grantable tools (orchestration/lifecycle/memory writes), and tier-mismatched tools before the parent is asked, then intersects the parent's decision with the valid requested items. Grants live in session-only fields (`grantedFileScope`/`grantedTools`/`grantedShellPatterns`) checked as original-scope ∪ grants by `fileScopeGuard`; the spawn `fileScope` is never mutated and grants are not inherited by descendants. After approval the subagent retries its original call itself. This is a separate in-process channel from the MCP/Tray `superagent_request_project_access`, whose behavior is unchanged. |

### File, Shell & Search Tools

The primary agent and the subagents that are granted write access share the canonical file and shell tool contracts:

| Tool Name | Description |
|---|---|
| `read` | Reads text or code file contents, with an optional line range. |
| `write` / `write_to_file` | Creates or overwrites files in the workspace. |
| `edit` / `replace_file_content` | Performs surgical single-block replacements. |
| `multi_replace_file_content` | Applies multiple block replacements in one call. |
| `apply_patch` | Applies unified diff patches. |
| `glob` / `grep` | Finds files by pattern and searches file contents. |
| `run_command` / `bash` | Executes shell commands through `execa` in the session working directory. |

### Subagent Toolsets (`subagentToolsets`)

Subagents receive only the tools scoped to their type:

| Subagent type | Focus |
|---|---|
| `researcher` | Read-only codebase exploration and reporting. |
| `coder` | File writing, patching, and command execution. |
| `reviewer` | Code review and verification reads. |
| `software-tester` | Test execution and failure triage. |
| `security-engineer` | Security-focused review. |
| `chrome-agent` | Chrome/browser control; browser automation is isolated to this type. |

### Progressive Tool Schema Discovery

The primary agent and its subagents use progressive schema exposure. The authorized tool catalog remains complete inside the Agent, but the model initially receives only the canonical `list_tools` and `describe_tool` schemas.

- `list_tools` searches the current Agent's authorized catalog and returns concise names/descriptions. Listing a tool does not expose its argument schema.
- `describe_tool` returns full schemas only for names in that authorized catalog. Successfully described schemas are added to that Agent's model-visible set on the next model request.
- Discovered schemas remain available through the recognized continuation of the current task. An independent top-level task, mode switch, changed catalog fingerprint, or Agent disposal clears discovery state.
- The primary agent uses this behavior. Specialized Subagents retain their existing full, role-specific toolsets.
- Discovery is not authorization. The model-visible schema list is separate from the full execution catalog, and `ToolExecutor`/permission checks remain the authority for tool execution.
- Native tool calling and prompt/XML-based tool calling use the same model-visible schema projection. Runtime capability notices are derived from the authorized catalog so undiscovered shell/write/network tools are not incorrectly reported as disabled.
- `get_tools` and `describe_tools` are compatibility aliases resolved by the runtime. Model calls must use the canonical schema names actually advertised: `list_tools` and `describe_tool`.

Progressive discovery keeps the first request small: only the two discovery schemas are serialized instead of the full tool catalog. Any token figure for the full catalog is a serialized-schema estimate, not provider-billed usage, and runtime eligibility filters can lower the active tool counts. Historical measurements and implementation scope: `docs/plans/2026-10-14-dynamic-tool-discovery-single-multi-plan.md`.

---

## 4. MCP Independent Multi-Project Routing

The MCP gateway can select registered local projects and standalone SSH projects by stable project ID. Workspace Chains are optional and remain reserved for workflows that coordinate multiple nodes.

- Use project registry tools to list, inspect, register, update, and remove project metadata.
- Pass projectId to supported workspace-scoped operations to route a single tool call; a per-call target does not change the session default.
- Access grants are bound to the authenticated MCP identity and separated into read, write, execute, Git, worktree, planning, and chain capabilities. Project registry mutations and grant creation require locally enabled Full YOLO; registration does not imply access.
- Standalone SSH uses a separate connection per registered project and supports workspace inspection, exec, batched file reads/writes, listing/search, and Git. Unsupported operations fail closed instead of falling back to local files.
- The SSH project root guards supported file operations but does not sandbox shell commands. Execute capability runs with the SSH account's OS privileges. MCP SSH does not prompt interactively for passwords.

See [Independent MCP Projects](../mcp/independent-projects.md) for tool examples, access setup, routing rules, and security limitations.

---

## 5. Remote Chrome WebSocket Bridge API (Port 9223)

Superagent incorporates a serverless WebSocket server (`src/core/tools/remoteChromeBridge.ts`) listening on `ws://127.0.0.1:9223`. Lightweight Chrome extensions connect to this bridge to execute automated browser tasks.

### Message Envelope Specification

All WebSocket frames follow a JSON-RPC 2.0 styled contract:

```typescript
interface ChromeBridgeRequest {
  id: string;             // Unique message UUID
  action: ChromeAction;   // Action verb
  params: Record<string, any>;
}

interface ChromeBridgeResponse {
  id: string;
  success: boolean;
  data?: any;
  error?: string;
}
```

### Supported Actions

| Action | Parameters | Response Payload | Description |
|---|---|---|---|
| `get_tabs` | `{}` | `{ tabs: Array<{ id: number, url: string, title: string }> }` | Lists all active browser tabs. |
| `navigate` | `{ tabId: number, url: string }` | `{ status: 'loaded', url: string }` | Navigates a tab to target URL. |
| `get_dom` | `{ tabId: number, selector?: string }` | `{ html: string, text: string }` | Extracts serialized DOM or text content. |
| `click` | `{ tabId: number, selector: string }` | `{ clicked: true }` | Dispatches native click event to DOM element. |
| `type` | `{ tabId: number, selector: string, text: string }` | `{ typed: true }` | Fills input field with text value. |
| `screenshot` | `{ tabId: number, format?: 'png' \| 'jpeg' }` | `{ base64Image: string }` | Captures viewport screenshot. |
| `evaluate_js` | `{ tabId: number, script: string }` | `{ result: any }` | Evaluates arbitrary JavaScript in tab context. |

---

## 5. Desktop Bridge Protocol (`t-line`)

When Superagent is launched with `--server 3000 --client-mode tline`, it exposes HTTP endpoints and WebSocket streams for the desktop application:

- **`POST /api/chat`**: Dispatches a new user turn to the active session. Optional `browserTimeZone` (IANA zone, e.g. `Asia/Jakarta`): the client states the zone its user reads, and the per-step `time-context` block renders "now" in that zone with `Browser time zone for this request: <zone>`. The value is validated; an invalid or missing zone is ignored and the block falls back to the Core host zone (line becomes `Time zone in use: <host zone>`).
- **`POST /api/init`**: Creates or resumes the session. Accepts the same optional `browserTimeZone` and stores it on the session's agent, so a later turn that omits the field (older desktop build, queued retry) still renders "now" in the user's zone.
- **`GET /api/stream`**: Server-Sent Events (SSE) or WebSocket streaming LLM token chunks and tool status updates.
- **`GET /api/history`**: Retrieves session transcripts from SQLite.
- **`POST /api/models`**: Updates provider configurations and active presets in `model-config.json`.


## 6. MCP HTTP Tools & Muse Direct Chat Contract

Superagent exposes MCP over Streamable HTTP. This endpoint is distinct from the Muse WebSocket tunnel: an MCP client calls a registered Superagent tool, while Superagent uses its active authenticated Muse WebSocket watcher to relay direct chat.

### Remote-agent tool catalog

| Tool | Classification | Contract |
|---|---|---|
| `superagent_muse_chat_status` | Safe, read-only | Optional `port`; returns watcher state, transport type, connection state, `canChat`, and a readiness reason when unavailable. It does not send a message. |
| `superagent_muse_chat` | Dangerous, opt-in | Required `text` (max 12,000 characters), optional `port`, optional `timeoutMs` (1,000-120,000; default 30,000). Returns only after a correlated Muse reply. |
| `superagent_telegram_send_to_muse` | Dangerous, opt-in | Required `text`. Reports Telegram acceptance only, not that Muse processed or answered the message. |
| `superagent_muse_tunnel_start` | Dangerous, opt-in | Optional `port`; starts the verified Muse WebSocket watcher and tunnel without exposing the WebSocket token. |
| `superagent_muse_tunnel_restart` | Dangerous, opt-in | Optional `port`; restarts only the verified Muse tunnel, never the MCP HTTP server. |

The MCP tool registry and its permission classifications are the source of truth. Disabled tools are filtered from discovery independently of dangerous-tool opt-in. Tool counts must be derived from the list of tools actually exposed to the selected client, not maintained as numeric constants.

### Correlated chat envelope

Direct chat uses the existing chat envelope with two correlation fields:

```typescript
interface ChatEnvelope {
  v: 1;
  kind: "chat";
  id?: string;        // Unique ID for this outgoing or response message
  reply_to?: string;  // Request ID being answered
  text: string;
}
```

The request receives a unique ID. Muse must respond with a new unique `id` and `reply_to` equal to the request ID. The watcher resolves only the matching pending request. Timeout, send failure, or WebSocket disconnect returns an error; it must not be reported as a successful conversation. Chat requests are not task execution requests; use the existing task envelope workflow when asking Muse to perform project work.

See [Muse MCP workflow examples](../mcp/muse-chat-workflows.md) for readiness checks, tunnel management, Telegram delivery, and direct chat examples.

---

## 7. MCP Session Prompt Contract (Tray)

`GET` / `POST /api/desktop/mcp-agent-prompt` is a loopback-only, Core-authenticated Tray route. It stores one operator prompt per profile in `<config>/mcp-agent-prompt.json` (mode `0600`, 6000-character cap, control characters stripped, newest-first change history of the last 10 saves) and reports which running owners were reloaded.

- The saved text is appended to the canonical initialize instructions by `composeMcpSessionInstructions`, so an MCP client receives it at the start of every session. An explicit `McpServerOptions.instructions` value still replaces the whole string for that call site.
- `POST` reconfigures each verified reloadable managed owner with its existing tool mode and exposure, which closes its sessions. Busy, non-reloadable or unverifiable owners are returned in `skipped` and are never force-restarted.
- `POST /api/desktop/mcp-agent-prompt/preview` composes a candidate draft with the canonical protocol and returns `effective` plus lengths; it never persists or reloads anything.
- `history[]` keeps the full text of the last 10 saved versions, newest first, so the Tray can restore a version into the editor or diff it against the current draft. Restoring only fills the editor; nothing is applied to clients until an explicit save.
- The Tray labels the version equal to the active prompt as `current` (restore disabled for it), lets the operator diff against either the draft or the active saved prompt, and exports the active prompt plus all retained versions as Markdown.
- The prompt is guidance only. OAuth scopes, Security Approval grants, project grants and host file rules remain independent authorization gates.

---

## 8. Team Coordination Layer Contracts (MCP + T-Line)

The Team Coordination Layer (TCL) is a durable shared goal plus a claimable task board. Its write path is the agent's `team_*` tools or the MCP tools below; its desktop read path is one T-Line endpoint. `src/core/team/teamStore.ts` stays the single source of truth for claims, leases, dependencies, revisions and event cursors — both exposures are adapters over it and add no new board semantics.

### 8.1 MCP team tools

Eight tools live in `src/core/mcp/tools/teamMcpTools.ts` and are classified by `TEAM_MCP_TOOL_CLASSIFICATIONS`, which `mcpToolPolicy` merges into the global MCP classification.

| Tool | Class | Purpose | Key arguments |
|---|---|---|---|
| `superagent_team_status` | safe | Read the board: goal, members, task rows, per-status counts, and leases reclaimed by this call. | `teamId?`; `detail` = `summary`, `board` (default) or `full` |
| `superagent_team_inbox` | safe | Read board events after the caller's stored cursor and advance that cursor. Non-blocking. | `teamId?`; `since?`; `max?` (1–200, default 50); `all?` |
| `superagent_team_goal_get` | safe | Read the single shared goal: objective, acceptance, non-goals, constraints, revision. | `teamId?` |
| `superagent_team_task_list` | safe | List task rows with status, assignee, dependencies, file scope, acceptance, evidence, blockers, revision. | `teamId?`; `status?` |
| `superagent_team_create` | dangerous | Create a team with one goal and an empty board; the caller joins as its lead. | `objective` (required); `acceptance?`; `nonGoals?`; `constraints?` |
| `superagent_team_task` | dangerous | Board operations: `add`, `add_bulk`, `claim`, `update`, `release`, `remove`, `list`. | `action` (required); `teamId?`; `taskId?`; `title?`; `description?`; `tasks?`; `status?`; `evidence?`; `addEvidence?`; `blockers?`; `addBlockers?`; `dependsOn?`; `fileScope?`; `acceptance?`; `expectedRevision?` |
| `superagent_team_message` | dangerous | Post a note, blocker, handoff or question to the board log; joins the caller when needed. | `message` (required, at most 500 characters); `teamId?`; `to?`; `kind?` |
| `superagent_team_close` | dangerous | Close the board; `completed` requires every task to be done or cancelled. | `teamId?`; `outcome` = `completed` (default) or `aborted` |

- **No goal amendment exists.** `superagent_team_goal_amend` is not defined. The goal is read-only over MCP in this version; rewrites remain a local agent action behind the lead gate until an operator-approval path exists.
- **The existing gates apply unchanged.** The four `safe` tools need read scope. The four `dangerous` tools need the owner's `--allow-dangerous` opt-in **and** write scope; an explicit `allowedTools` allowlist is a hard ceiling that `--allow-dangerous` never widens. A safe-only owner (`lockSafeTools`) does not see the team tools at all.
- **Flag first, store second.** With `teamCoordination` off, every tool fails closed before any store lookup.
- **Actor identity.** A team MCP call acts as `mcp:<hash>`: `resolveTeamMcpActor` hashes the verified transport identity (mode plus OAuth subject or credential hash) together with the stable per-session key into a 16-hex-character id. The actor recorded in `team.createdBy` is the lead; every other client is a worker. The actor never comes from `agentLocalStorage` or chat YOLO.
- **Lead versus worker.** Only the lead (`team.createdBy` equals the caller's actor) may `add`/`add_bulk` or `remove` tasks and close the team. Workers claim, update their own task, release it, and post messages; updating someone else's task is rejected as forbidden.
- **Board semantics are the store's.** Claim is one conditional `BEGIN IMMEDIATE` update: a lost race returns the winner's assignee as an error, never a second assignment. A claim writes a lease (default 10 minutes, clamped between 30 seconds and the configured maximum) that expired-lease sweeps return to `pending`. Unfinished `dependsOn` entries block a claim. `expectedRevision` is an optimistic-concurrency guard and a mismatch is a conflict. `status` = `done` requires at least one evidence entry. Mutations are rejected once the team is closed.
- **The MCP path is not workspace-scoped yet.** A team MCP call resolves the board without a workspace key, so it cannot reject a `teamId` that belongs to another workspace; only the T-Line route below constrains which team it reads. Per-workspace boards need the workspace dimension in the store plus the adapters wiring it through.

### 8.2 T-Line read model: `GET /api/team/state`

The route is read-only and reuses the existing T-Line inspection gate (`resolveWorkspacePath` + `resolveSession`, both validated against trusted roots). It introduces no new auth scheme, and v1 has no mutation endpoint: writes stay in the agent tools or MCP.

| Condition | Result |
|---|---|
| Method other than `GET` | **405** `{ "success": false, "error": "Read-only endpoint." }` |
| No active session, `clientMode` is not `tline`, or the session workspace differs from the requested workspace | **403** fail closed |
| `teamId` given but not the active team | **403** validated, not looked up |
| `teamCoordination` off, no open team, or unreadable store | **200** with the empty payload, never 404 |
| Otherwise | **200** compact snapshot with `Cache-Control: no-store` |

`teamId` is *validated rather than looked up*: omitted means the newest open team and anything else fails closed, so a client cannot select an arbitrary board. An empty board is an empty payload (not an error), so an older desktop hides the panel instead of erroring.

`TeamStatePayload` — `blockers` is a count, and `counts.claimed` folds `in_progress` in, matching `team_status`:

```json
{
  "team": { "id": "team-...", "status": "open",
            "goal": { "objective": "...", "acceptance": ["..."], "revision": 1 } },
  "members": [{ "agentId": "...", "role": "lead", "status": "active", "currentTaskId": "t1" }],
  "tasks": [{ "id": "t1", "title": "...", "status": "claimed", "assignee": "...",
              "leaseExpiresAt": 1764600000000, "dependsOn": [], "blockers": 1 }],
  "counts": { "total": 1, "pending": 0, "claimed": 1, "done": 0 }
}
```

`team: null`, empty `members` and `tasks`, and zeroed `counts` form the empty board. `assignee`, `leaseExpiresAt` and `currentTaskId` are `null` when unset.

### 8.3 `team_state` capability

`TLINE_HTTP_ACTIONS` declares `{ id: "team_state", method: "GET", path: "/api/team/state", access: "read" }`, appended after the existing entries. It is an additive read action, so `TLINE_CAPABILITY_CONTRACT_VERSION` stays **1**: a desktop that does not know the id ignores it and keeps the panel hidden, and no existing action changes shape. `buildTlineCapabilityManifest` emits it in `httpActions`.

### 8.4 Task-runtime boundary

A T-Line task runs as a worker, never as the lead. `TASK_RUNTIME_TEAM_TOOL_NAMES` therefore holds exactly five names — `team_task`, `team_status`, `team_message`, `team_inbox`, `team_leave` — offered only in the `coding` domain and only while `teamCoordination` is on (`taskRuntimeTeamToolNames`). `filterTaskRuntimeTools` applies that same union to the model-facing catalog and the executor allowlist, so the two cannot drift. `team_create`, `team_close` and `team_goal` are absent: a task cannot create, close, or read/rewrite the shared goal.

---

## Automated Route Inventory

<!-- API_CATALOG_START -->
### 🌐 Superagent (Interactive Terminal AI Coding Assistant)

| Method | Endpoint Route | Auth Guard | Description | Source File |
|:---|:---|:---|:---|:---|

### 🌐 t-line (Desktop Client for Superagent)

| Method | Endpoint Route | Auth Guard | Description | Source File |
|:---|:---|:---|:---|:---|

<!-- API_CATALOG_END -->

