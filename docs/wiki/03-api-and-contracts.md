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
| `/clear` | `src/cli.tsx` | Reset session context window while preserving SQLite history |
| `/compact` | `src/core/context/ContextManager.ts` | Manually trigger LLM-driven context summarization and pruning |
| `/history` | `src/core/storage/historyDb.ts` | Search previous conversation transcripts using SQLite FTS5 |
| `/terminal [preset]` | `src/core/tools/systemTools.ts` | Run or initialize terminal automation presets |
| `/yolo [on\|off\|status]` | `src/core/commands/coreCommands.ts` | Toggle scoped YOLO mode (auto-approve actions within project & 1 parent level above) |

---

## 3. Toolset Contracts

Tools are defined in `src/core/tools/` and mapped to the primary agent and subagent roles in `src/core/tools/toolsets.ts`:

### Primary Agent Toolset (`superagentToolset`)

The single execution mode runs the primary agent with `superagentToolset`. Beyond shell, file, search, browser, and MCP tools, it exposes subagent lifecycle tools and explicit worktree operations:

| Tool Name | Parameters | Description |
|---|---|---|
| `invoke_subagent` | `{ typeName: string, role: string, prompt: string, wait?: boolean, mode?: 'inline' \| 'background', timeoutMs?: number, inheritContext?: boolean, fileScope?: string[], toolset?: string, enableWriteTools?: boolean }` | Spawns an ephemeral subagent instance; with `wait: true` or `mode: 'inline'` it returns the subagent's final report. |
| `define_subagent` | `{ name: string, description: string, systemPrompt: string, toolset?: string, baseType?: string, enableWriteTools?: boolean }` | Defines a reusable subagent type with its own prompt and toolset category. |
| `send_message` | `{ recipientId: string, message: string, wait?: boolean }` | Sends a follow-up instruction to an active subagent and optionally waits for its report. |
| `manage_subagents` | `{ action: 'list' \| 'status' \| 'logs' \| 'report' \| 'violations' \| 'kill' \| 'kill_all', conversationIds?: string[] }` | Lists subagent types and instances, reads status/logs/reports, or terminates subagents. |
| `git_worktree` | `{ action: 'list' \| 'add' \| 'remove' \| 'prune', path?: string, branch?: string, force?: boolean }` | Manages explicit Git worktrees for optional isolation; worktrees are no longer provisioned automatically per agent. |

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

- **`POST /api/chat`**: Dispatches a new user turn to the active session.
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

## Automated Route Inventory

<!-- API_CATALOG_START -->
### 🌐 Superagent (Interactive Terminal AI Coding Assistant)

| Method | Endpoint Route | Auth Guard | Description | Source File |
|:---|:---|:---|:---|:---|

### 🌐 t-line (Desktop Client for Superagent)

| Method | Endpoint Route | Auth Guard | Description | Source File |
|:---|:---|:---|:---|:---|

<!-- API_CATALOG_END -->

