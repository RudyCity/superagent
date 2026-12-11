# 01. Architecture Overview

Superagent is designed around a single-agent runtime with ephemeral subagent delegation, strict filesystem boundaries, model-agnostic provider abstractions, and an interactive cyberpunk terminal user interface.

---

## External MCP Python Adapter

The optional Python client under [`integrations/python-mcp-client/`](../../integrations/python-mcp-client/README.md) connects to the already-owned SuperAgent Streamable HTTP MCP endpoint. Its stdio bridge presents live, authorized tools, resources and prompts to compatible host processes without cloning the MCP registry or creating another Core/MCP owner. Remote connections use the existing OAuth PKCE or Bearer policy. This is a client-side packaging boundary, not a new production service.

## 1. Single-Agent Runtime (+ Ephemeral Subagents)

Superagent has exactly one execution mode. A single primary agent owns the session: it plans, edits files, runs verification, and calls tools from `superagentToolset` in `src/core/tools/toolsets.ts`. For atomic work it can spawn short-lived subagents through the tools in `src/core/tools/subagentTools.ts`.

```
Superagent  (Primary Agent: session loop, planning, implementation, verification)
  └── Subagent  (Ephemeral worker: researcher, coder, reviewer, software-tester, security-engineer, chrome-agent)
```

### Responsibilities and Toolset Mapping

| Agent | Primary Role | Isolation Scope | Toolset (`src/core/tools/toolsets.ts`) |
|---|---|---|---|
| **Superagent (primary)** | Session loop, file edits, command execution, verification, browser automation, and subagent dispatching. | Session working directory | `superagentToolset`: shell, file read/write/patch, search, `git_worktree`, `list_tools`/`describe_tool`, MCP/browser tools, and `define_subagent` / `invoke_subagent` / `send_message` / `manage_subagents` |
| **Subagent** | Ephemeral, specialized atomic tasks (researching the codebase, writing targeted patches, code review, test verification, security review, browser automation). | Session working directory (ephemeral; no git worktree is provisioned) | Role-scoped toolsets from `subagentToolsets`, keyed by subagent type (`researcher`, `coder`, `reviewer`, `software-tester`, `security-engineer`, `chrome-agent`) |

The retired 3-tier hierarchy (Master Agent → Superagent → Subagent) and its per-Superagent worktree lifecycle are recorded in [the 2026-11-30 retirement record](../archive/2026-11-30-multi-3tier-retirement.md) and ADR-007.

---

## 2. C4 Architecture Diagrams

### C4 Level 1: System Context Diagram

```mermaid
graph TD
    classDef actor fill:#1e293b,stroke:#38bdf8,stroke-width:2px,color:#fff;
    classDef system fill:#0f172a,stroke:#818cf8,stroke-width:2px,color:#fff;
    classDef external fill:#1f2937,stroke:#fbbf24,stroke-width:2px,color:#fff;
    classDef db fill:#111827,stroke:#34d399,stroke-width:2px,color:#fff;

    Developer["👨‍💻 Developer / User"]:::actor
    Desktop["🖥️ Desktop Client (t-line)"]:::actor
    Browser["🌐 Web Browser (Chrome Profile)"]:::actor

    subgraph SuperagentEngine["Superagent Core Engine"]
        CLI["📟 Terminal CLI & Ink React UI"]:::system
        Agent["🤖 Superagent Agent Loop"]:::system
        ContextEngine["🧠 Context Manager & Token Tracker"]:::system
        Subagents["⚡ Ephemeral Subagents"]:::system
    end

    subgraph StorageLayer["Persistence & Workspaces"]
        SQLiteDB[("🗄️ SQLite Database (~/.superagent-r/history.db)")]:::db
        JSONConfig["⚙️ Model & Provider Config (~/.superagent-r/model-config.json)"]:::db
    end

    subgraph Providers["External AI Models & Bridges"]
        AIProviders["☁️ AI Providers (Anthropic / OpenAI / Gemini / Ollama / DeepSeek)"]:::external
        DelegateBridge["🔌 Authenticated Chrome Delegate (Port 17341)"]:::external
    end

    Developer -->|Interactive CLI Commands| CLI
    Desktop -->|HTTP / WebSocket Client Mode| CLI
    CLI --> Agent
    Agent --> ContextEngine
    Agent --> Subagents
    Agent --> SQLiteDB
    Agent --> JSONConfig
    Agent --> AIProviders
    Agent --> DelegateBridge
    DelegateBridge --> Browser
```

### C4 Level 2: Container & Subsystem Architecture

```mermaid
graph TB
    classDef core fill:#1e293b,stroke:#38bdf8,stroke-width:2px,color:#fff;
    classDef tool fill:#0f172a,stroke:#818cf8,stroke-width:2px,color:#fff;
    classDef store fill:#111827,stroke:#34d399,stroke-width:2px,color:#fff;

    subgraph CoreEngine["src/core/"]
        AgentLoop["agent.ts<br/>(Loop & Dispatcher)"]:::core
        ContextMgr["context/ContextManager.ts<br/>(Compaction & Token State)"]:::core
        TokenTracker["context/TokenTracker.ts<br/>(tiktoken Model Counters)"]:::core
        Prompts["prompts.ts<br/>(System Prompt Assembly)"]:::core
    end

    subgraph ToolEcosystem["src/core/tools/"]
        SubTools["subagentTools.ts<br/>(define/invoke/message/manage)"]:::tool
        FileTools["fileReadTools.ts & fileEditTools.ts<br/>(read, write, patch)"]:::tool
        ChromeBridge["browserTransport/router.ts<br/>(Managed + Delegate CDP)"]:::tool
        Toolsets["toolsets.ts<br/>(Agent & Subagent Toolsets)"]:::tool
    end

    subgraph StorageSubsystem["src/core/storage/ & config/"]
        HistoryDB["historyDb.ts<br/>(SQLite FTS5 Transcripts)"]:::store
        JsonConfig["config/jsonConfig.ts & providers.ts<br/>(Zero env config)"]:::store
    end

    AgentLoop --> ContextMgr
    ContextMgr --> TokenTracker
    AgentLoop --> Toolsets
    Toolsets --> SubTools
    Toolsets --> FileTools
    Toolsets --> ChromeBridge
    AgentLoop --> Prompts
    AgentLoop --> HistoryDB
    AgentLoop --> JsonConfig
```

---

## 3. Core Execution Lifecycle

1. **Initialization & Configuration Loading**:
   - `src/cli.tsx` bootstraps the application and reads configuration directly from `~/.superagent-r/model-config.json` through the typed helpers in `src/core/config/providers.ts` and `src/core/config/jsonConfig.ts`.
   - SQLite connection to `~/.superagent-r/history.db` initializes tables (`sessions`, `messages`, `messages_fts`, `artifacts`).
2. **Context Engine Initialization**:
   - `ContextManager` binds with the chosen model tokenizer (`tiktoken` for OpenAI/Gemini/Anthropic equivalents).
   - The system prompt is assembled from `src/core/prompts.ts` with dynamic project context and tool-discovery guidance.
3. **Execution Loop (`src/core/agent.ts`)**:
   - The user query is recorded to SQLite history.
   - The agent constructs the request, streams LLM output, and evaluates tool calls.
   - For atomic work it calls `invoke_subagent`; subagent reports return to the same agent loop as tool results.
   - File edits, command execution, and verification happen in the session working directory; there is no branch merge or worktree teardown step.
4. **Context Compaction & Token Maintenance**:
   - Before each iteration, `ContextManager` checks token consumption against the model limit.
   - If threshold is exceeded, pluggable compaction strategies (`SummarizationStrategy`, `PinningStrategy`, `PruningStrategy`) condense the transcript without data loss.

---

## 4. Workspace Boundaries

The single agent operates in the session working directory rather than a per-agent git worktree:
- Reads, writes, and test commands run against the current project; the permission layer enforces the configured workspace boundary.
- The `git_worktree` tool (`src/core/tools/otherTools.ts`) remains available for explicit isolation work (`list`, `add`, `remove`, `prune`).
- CLI-Bridge delegate jobs that request `worktree: true` receive isolated worktrees under `<repo>/.worktrees/` (`src/core/tools/cliBridgeWorktreeManager.ts`).
- No per-Superagent worktree lifecycle, branch merge, or worktree registry is part of the chat runtime.

---

## 5. Client Bridge Modes

Superagent supports multiple external integration modes:
1. **Desktop Client Bridge (`t-line`)**:
   - Superagent runs in server mode: `superagent --server 3000 --client-mode tline`.
   - Desktop frontend connects via HTTP/WebSocket protocol, rendering UI with terminal-grade performance.
2. **SuperAgent Delegate extension (`chrome-extension-delegate/`)**:
   - Authenticated and explicitly paired ChatGPT Delegate connection on `ws://127.0.0.1:17341`.
   - Opt-in Delegate-CDP provides scoped existing-profile browser control. The user selects an exact tab and enables the Chrome debugger capability; unsupported actions fail closed.
   - The older standalone remote extension was retired. Its port 9223 backend remains as legacy compatibility code and is not a fallback or substitute for Delegate-CDP.

---

## 6. MCP Server & Remote Muse Tool Modules

The MCP server is registered in `src/core/mcp/superagentMcpServer.ts` and exposed over Streamable HTTP by `src/core/mcp/mcpHttpTransport.ts`. Tool schemas and safe/dangerous classifications are registered together. Disabled tools are filtered from discovery. Exposed tool counts are derived from the catalog and filters rather than a fixed numeric constant.

Remote-agent MCP logic is split by responsibility:

| Module | Responsibility |
|---|---|
| `remoteAgentMcpShared.ts` | Shared limits, port validation, error redaction, and result helpers. |
| `remoteAgentTunnelMcpTools.ts` | Start and restart the verified Muse WebSocket watcher/tunnel. |
| `remoteAgentTelegramMcpTools.ts` | One-way Telegram group delivery, reporting Telegram acceptance only. |
| `remoteAgentChatMcpTools.ts` | Readiness status and correlated two-way direct chat. |
| `remoteAgentMcpTools.ts` | Compatibility exports and dispatcher aggregation. |

The transports remain intentionally separate: the client calls Superagent's MCP HTTP endpoint, while direct Muse conversation uses the independently authenticated Muse WebSocket session. `superagent_muse_chat_status` is safe/read-only; message delivery and tunnel lifecycle tools are dangerous/opt-in. The direct-chat handler returns only after a chat reply's `reply_to` matches the originating request ID.

---

<!-- MODULE_GRAPH_START -->
## Module Topology

Auto-generated from build manifests — **do not edit by hand**. Regenerate with `node .agents/skills/codebase-wiki-generator/scripts/extract-module-graph.cjs --update-wiki`.

Discovered **10 module(s)** across 4 stack(s) and **0 internal dependency edge(s)** at scan depth 3. Arrows point from a dependent module to the module it consumes.

## Module Inventory

| Module | Stack | Version | Path | Runtime Deps | Dev Deps |
|:---|:---|:---|:---|:---|:---|
| `superagent (root)` | node | 1.29.24 | `.` | 0 | 0 |
| `superagent (.worktrees/git-safety-hardening)` | node | 1.28.13 | `.worktrees/git-safety-hardening` | 0 | 0 |
| `Super Agent R - AI Autonomous your working. (.worktrees/git-safety-hardening/chrome-extension)` | browser-extension | 2.1.0 | `.worktrees/git-safety-hardening/chrome-extension` | 0 | 0 |
| `SuperAgent Delegate (.worktrees/git-safety-hardening/chrome-extension-delegate)` | browser-extension | 1.10.2 | `.worktrees/git-safety-hardening/chrome-extension-delegate` | 0 | 0 |
| `superagent-lan-windows` | rust | 0.2.2 | `apps/superagent-lan-windows/src-tauri` | 0 | 0 |
| `superagent (apps/superagent-tray/src-tauri)` | rust | 1.29.0 | `apps/superagent-tray/src-tauri` | 0 | 0 |
| `Super Agent R - AI Autonomous your working. (chrome-extension)` | browser-extension | 2.1.0 | `chrome-extension` | 0 | 0 |
| `SuperAgent Delegate (chrome-extension-delegate)` | browser-extension | 1.10.2 | `chrome-extension-delegate` | 0 | 0 |
| `superagent-mcp-client` | python | 0.1.0 | `integrations/python-mcp-client` | 0 | 0 |
| `wp-hook` | node | 1.0.0 | `plugins/wp` | 0 | 0 |

## Top-Level Directory Code Mass

Code mass is measured by footprint, not by intent: a large number is a hint that the area deserves deeper wiki coverage, not proof that it is architecturally important.

| Directory | Files | Code Files | Size (MB) | Code Files per 100 Files |
|:---|:---|:---|:---|:---|
| `tests/` | 1367 | 1333 | 13.16 | 98 |
| `integrations/` | 1676 | 1174 | 39.68 | 70 |
| `src/` | 1131 | 1115 | 14.00 | 99 |
| `scripts/` | 182 | 164 | 0.97 | 90 |
| `apps/` | 325 | 106 | 174.55 | 33 |
| `chrome-extension/` | 30 | 22 | 0.48 | 73 |
| `scratch/` | 130 | 14 | 12.23 | 11 |
| `native/` | 21 | 11 | 0.57 | 52 |
| `chrome-extension-delegate/` | 10 | 6 | 0.16 | 60 |
| `bridge/` | 5 | 3 | 0.01 | 60 |
| `muse-bridge-kit/` | 8 | 2 | 0.03 | 25 |
| `plugins/` | 14 | 2 | 0.02 | 14 |
| `models/` | 60 | 1 | 1110.89 | 2 |
| `tools/` | 1 | 1 | 0.01 | 100 |
| `assets/` | 1 | 0 | 0.15 | 0 |
| `docs/` | 429 | 0 | 4.27 | 0 |
| `patches/` | 3 | 0 | 0.00 | 0 |
| `screenshots/` | 1 | 0 | 0.04 | 0 |

<!-- MODULE_GRAPH_END -->
