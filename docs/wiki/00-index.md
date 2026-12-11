# Superagent Technical Architecture Wiki

Welcome to the comprehensive technical architecture wiki and developer documentation for **Superagent**.

Superagent is an interactive, terminal-based AI coding assistant featuring a terminal UI, real-time context token tracking, and a single-agent execution runtime that can spawn ephemeral subagents for atomic work. It bridges local development with desktop clients ([t-line](file:///d:/backup%20from%20pc%20asus/Documents%20Development/t-line)), remote browser automation, and an MCP server with separately authenticated remote Muse WebSocket coordination.

---

## Architecture Quick Map

```mermaid
graph TD
    classDef core fill:#1e293b,stroke:#38bdf8,stroke-width:2px,color:#fff;
    classDef tools fill:#0f172a,stroke:#818cf8,stroke-width:2px,color:#fff;
    classDef sub fill:#111827,stroke:#34d399,stroke-width:2px,color:#fff;
    classDef ext fill:#1f2937,stroke:#fbbf24,stroke-width:2px,color:#fff;

    Client["💻 Terminal UI / t-line Client / Chrome Extension"]:::ext

    subgraph Runtime["Single-Agent Runtime"]
        AG["🤖 Superagent (Agent Loop & Dispatcher)"]:::core
        CM["🧠 Context Manager & Token Tracker"]:::core
        TOOLS["🧰 superagentToolset (shell, file, MCP tools)"]:::tools
        DB[("🗄️ SQLite History & FTS5")]:::core
    end

    subgraph Ephemeral["Ephemeral Subagents (Spawned On Demand)"]
        SUB1["🔍 Researcher Agent"]:::sub
        SUB2["⚡ Coder Agent"]:::sub
        SUB3["🧪 Tester Agent"]:::sub
        SUB4["🌐 Chrome Remote Agent"]:::sub
    end

    Client --> AG
    AG --> CM
    AG --> TOOLS
    AG --> DB
    TOOLS --> SUB1
    TOOLS --> SUB2
    TOOLS --> SUB3
    TOOLS --> SUB4
```

---

## Wiki Chapters

| Chapter | File | Core Content |
|---|---|---|
| **00** | [00-index.md](file:///d:/backup%20from%20pc%20asus/Documents%20Development/superagent/docs/wiki/00-index.md) | Table of contents, tech stack badges, system map, and key principles |
| **01** | [01-architecture-overview.md](file:///d:/backup%20from%20pc%20asus/Documents%20Development/superagent/docs/wiki/01-architecture-overview.md) | Single-agent runtime (+ ephemeral subagents), C4 context & container diagrams, execution loop, client bridge modes |
| **02** | [02-domain-models-and-data.md](file:///d:/backup%20from%20pc%20asus/Documents%20Development/superagent/docs/wiki/02-domain-models-and-data.md) | SQLite schema (`history.db`), `model-config.json` schema, context & token tracking models, state machines |
| **03** | [03-api-and-contracts.md](file:///d:/backup%20from%20pc%20asus/Documents%20Development/superagent/docs/wiki/03-api-and-contracts.md) | CLI commands, MCP tool schemas and permissions, independent multi-project routing (see [operations guide](../mcp/independent-projects.md)), Muse chat envelope contract, Team Coordination Layer MCP tools and T-Line team read model, Chrome WebSocket bridge, desktop bridge |
| **04** | [04-features-and-workflows.md](file:///d:/backup%20from%20pc%20asus/Documents%20Development/superagent/docs/wiki/04-features-and-workflows.md) | Single-agent execution and subagent delegation, context compaction, browser automation, Muse MCP readiness and two-way chat, Team Coordination Layer exposure |
| **05** | [05-infrastructure-and-devops.md](file:///d:/backup%20from%20pc%20asus/Documents%20Development/superagent/docs/wiki/05-infrastructure-and-devops.md) | Node/Bun runtime, TypeScript build pipeline, ~/.superagent-r/ storage layout, logging, error handling |
| **06** | [06-developer-onboarding.md](file:///d:/backup%20from%20pc%20asus/Documents%20Development/superagent/docs/wiki/06-developer-onboarding.md) | Setup instructions, development commands, testing guidelines, prompt authoring rules (Concepts A, B, C) |
| **07** | [07-adrs-and-decisions.md](file:///d:/backup%20from%20pc%20asus/Documents%20Development/superagent/docs/wiki/07-adrs-and-decisions.md) | Architecture Decision Records (ADRs), including the superseded 3-tier isolation design, SQLite transcripts, JSON config, WebSockets, and the Team Coordination Layer (ADR-008) |
| **08** | [08-skills-catalog.md](08-skills-catalog.md) | Generated skills library catalog: frontmatter contract, capability inventory, module topology reference, and the drift gate that keeps the page honest |

---

## Technology Stack

| Layer | Technology | Key Details |
|---|---|---|
| **Runtime & Execution** | Node.js (v20+ / v22+) & Bun | High-performance CLI runtime, TypeScript execution with `tsx` |
| **Terminal UI Framework** | React 18 & Ink | Cyberpunk terminal styling, ANSI styling, interactive widgets |
| **AI SDK & Model Providers** | Vercel AI SDK (`ai`), `@ai-sdk/*` | Multi-provider support: Anthropic Claude, Google Gemini, OpenAI, OpenRouter, DeepSeek, Ollama, Custom API |
| **Tokenization & Context** | `tiktoken`, `@anthropic-ai/tokenizer` | Model-specific context window tracking, compaction strategies, semantic analysis |
| **Storage & Persistence** | SQLite (`better-sqlite3` / raw SQL) | `~/.superagent-r/history.db` single source of truth, FTS5 full-text transcript search |
| **Configuration** | JSON-only (`model-config.json`) | Zero `process.env` pollution, profile switching, tiered model assignments |
| **Process & Worktrees** | Execa & Git Worktrees | Explicit worktree operations via the `git_worktree` tool; CLI-Bridge delegate jobs use `<repo>/.worktrees/` |
| **Remote Browser Bridge** | WebSocket (`ws`) | Port 9223 serverless bridge connecting CLI with Chrome extension |
| **Testing** | Vitest | Unit, integration, and anti-regression testing suite in `tests/` |

---

## Core Design Principles

1. **Single-Agent Runtime with Ephemeral Delegation**: One primary agent owns the session loop, context window, and file edits; ephemeral subagents perform atomic research, coding, review, and testing tasks and report back to it. There is no separate orchestration tier and no per-agent worktree lifecycle.
2. **Zero `process.env` Dependency**: All configurations, API keys, presets, and model assignments reside exclusively in `~/.superagent-r/model-config.json`.
3. **SQLite Single Source of Truth**: Chat transcripts, messages, and session metadata are stored and searched in SQLite (`history.db`) with FTS5. The historical `.json` files are 0-byte structural identifiers.
4. **Dynamic Context Engine**: Active token tracking prevents context window overflows through predictive summarization, pinning preservation, and semantic pruning.
5. **English-Only Standard**: All user-facing text, UI labels, log entries, comments, documentation, and prompt strings are strictly written in English.


## 🔄 Real-time Codebase Sync Status

<!-- RECENT_SYNC_LOG_START -->
### 🕒 Last Sync Event: 2026-12-11 02:09:07 UTC (Multi-Workspace: superagent, t-line)
| Modified Source File | Impacted Wiki Section | Change Trigger |
|:---|:---|:---|
| `.agents/AGENTS.md` | [06-developer-onboarding.md](./06-developer-onboarding.md) | AI-agent instructions or contributor workflow modified |
| `.agents/skills/r-rewrite/README.md` | [08-skills-catalog.md](./08-skills-catalog.md) | Skills library package or frontmatter modified |
| `.agents/skills/r-rewrite/SKILL.md` | [08-skills-catalog.md](./08-skills-catalog.md) | Skills library package or frontmatter modified |
| `.agents/skills/r-rewrite/evals/evals.json` | [08-skills-catalog.md](./08-skills-catalog.md) | Skills library package or frontmatter modified |
| `package.json` | [01-architecture-overview.md](./01-architecture-overview.md) | Dependencies or Workspace Structure modified |
| `src/core/agent/LoopIterationProcessor.ts` | [04-features-and-workflows.md](./04-features-and-workflows.md) | Business Domain Feature Logic modified |
| `src/core/agent/parentApproval.ts` | [04-features-and-workflows.md](./04-features-and-workflows.md) | Business Domain Feature Logic modified |
| `.agents/skills/r-rewrite/evals/fixture-multinode/` | [08-skills-catalog.md](./08-skills-catalog.md) | Skills library package or frontmatter modified |
| `.agents/skills/r-rewrite/evals/iteration-11-results.md` | [08-skills-catalog.md](./08-skills-catalog.md) | Skills library package or frontmatter modified |
| `.agents/skills/hundred-minds-collective/SKILL.md` | [08-skills-catalog.md](./08-skills-catalog.md) | Skills library package or frontmatter modified |
| `.agents/skills/non-linear-debugging/SKILL.md` | [08-skills-catalog.md](./08-skills-catalog.md) | Skills library package or frontmatter modified |
| `.agents/skills/pragmatic-minimalism/SKILL.md` | [08-skills-catalog.md](./08-skills-catalog.md) | Skills library package or frontmatter modified |
| `.agents/skills/single-agent-cognitive-scaleup/SKILL.md` | [08-skills-catalog.md](./08-skills-catalog.md) | Skills library package or frontmatter modified |
<!-- RECENT_SYNC_LOG_END -->
