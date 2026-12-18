# 02. Domain Models & Data Architecture

This document describes the data persistence models, SQLite database schemas, configuration schemas, and context window state machines in Superagent.

---

## 1. Entity-Relationship Diagram (Mermaid ERD)

<!-- DB_ERD_START -->
```mermaid
erDiagram
    %% ── Smart Seller Core Relationships ──
    TENANTS ||--o{ USERS : "has many"
    TENANTS ||--o{ ORDERS : "owns"
    TENANTS ||--o{ ASSISTANT_SESSIONS : "holds"
    TENANTS ||--o{ AUDIT_LOGS : "logs"
    ORDERS ||--|{ ORDER_ITEMS : "contains"
    ASSISTANT_SESSIONS ||--o{ ASSISTANT_MESSAGES : "contains"
    ASSISTANT_SESSIONS ||--o{ IMPLEMENTATION_PLANS : "proposes"

    TENANTS {
        string id PK
        string name
        string plan_tier
        string laris_user_id FK
        timestamp created_at
    }
    USERS {
        string id PK
        string tenant_id FK
        string email UK
        string role
    }
```
<!-- DB_ERD_END -->

---

## 2. SQLite Database Schema (`~/.superagent-r/history.db`)

SQLite is the **single source of truth** for all session transcripts, messages, and cross-session search indexing.

### `sessions` Table
Stores high-level metadata for every interaction session.

```sql
CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    mode TEXT NOT NULL,
    title TEXT NOT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    working_dir TEXT NOT NULL,
    git_branch TEXT,
    model_name TEXT NOT NULL,
    provider_id TEXT NOT NULL,
    total_tokens INTEGER DEFAULT 0
);
```

New sessions are always written with `mode = 'single'`. Sessions created by the retired multi-agent mode are mapped to `single` when loaded, so no session can re-enter the deleted 3-tier path.

### `messages` Table & FTS5 Index
Stores individual dialogue turns, tool calls, and compaction metadata.

```sql
CREATE TABLE IF NOT EXISTS messages (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    role TEXT NOT NULL,
    content TEXT,
    tool_calls TEXT,
    tool_results TEXT,
    token_count INTEGER DEFAULT 0,
    is_pinned INTEGER DEFAULT 0,
    is_compacted INTEGER DEFAULT 0,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- Full-Text Search Virtual Table
CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
    session_id UNINDEXED,
    content,
    tool_calls,
    tool_results,
    content='messages',
    content_rowid='rowid'
);
```

### `artifacts` Table
Stores structured session documents and verified output artifacts.

```sql
CREATE TABLE IF NOT EXISTS artifacts (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    file_path TEXT NOT NULL,
    artifact_type TEXT NOT NULL,
    content TEXT NOT NULL,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
```

---

## 3. Configuration Model (`~/.superagent-r/model-config.json`)

All runtime settings and provider configurations are strictly defined in `model-config.json`. There are **no** environment variable overrides (`process.env` is prohibited).

```json
{
  "providers": [
    {
      "id": "anthropic-primary",
      "name": "Anthropic Claude",
      "provider": "anthropic",
      "apiKey": "sk-ant-...",
      "baseUrl": "https://api.anthropic.com/v1"
    },
    {
      "id": "google-gemini",
      "name": "Google Gemini",
      "provider": "google",
      "apiKey": "AIzaSy...",
      "baseUrl": ""
    }
  ],
  "activePresetId": {
    "single": "default-single"
  },
  "presets": {
    "single": [
      {
        "id": "default-single",
        "name": "Default Single-Agent Setup",
        "models": {
          "superagent": {
            "providerProfileId": "anthropic-primary",
            "model": "claude-3-7-sonnet-20250219"
          },
          "subagentDefault": {
            "providerProfileId": "google-gemini",
            "model": "gemini-2.5-flash"
          },
          "subagentDetails": {
            "researcher": {
              "providerProfileId": "google-gemini",
              "model": "gemini-2.5-flash"
            },
            "coder": {
              "providerProfileId": "anthropic-primary",
              "model": "claude-3-7-sonnet-20250219"
            }
          }
        }
      }
    ]
  },
  "settings": {
    "concurrencyLimit": 0,
    "rateLimitRpm": 60,
    "disableStreaming": false,
    "contextWindowLimit": 0,
    "maxIterations": 500
  }
}
```

Model profiles live in the `presets.single` array. The active primary-agent model is `models.superagent`; a subagent type resolves its model from `models.subagentDetails[<type>]` first, then `models.subagentDefault`. Config files written by older versions may still contain `presets.multi` and `activePresetId.multi`; those legacy keys are accepted so existing files keep loading, but only the single-agent preset is used.

---

## 4. Context Engine State Machine

The context window manager (`src/core/context/ContextManager.ts`) tracks tokens and executes compaction strategies through a state machine:

```mermaid
stateDiagram-v2
    [*] --> Idle

    Idle --> Monitoring: User Prompt Received
    Monitoring --> Safe: Token Usage < 60% Context Limit
    Monitoring --> Warning: Token Usage between 60% and 80%
    Monitoring --> Critical: Token Usage > 80%

    Safe --> ReadyForInference: Pass Full Transcript
    Warning --> ReadyForInference: Log Token Advisory

    Critical --> CompactionPipeline: Trigger Auto-Compaction
    
    state CompactionPipeline {
        [*] --> PinningCheck: Identify is_pinned messages
        PinningCheck --> SemanticSummarization: Summarize intermediate dialogue
        SemanticSummarization --> EmergencyPruning: Prune old tool outputs (if needed)
        EmergencyPruning --> RecomputeTokens: Update token_count & SQLite
    }

    CompactionPipeline --> ReadyForInference: Resume LLM Loop with Compacted Context
    ReadyForInference --> Idle: Stream Completed & State Saved
```
