# 02. Domain Models & Data Architecture

This document describes the data persistence models, SQLite database schemas, configuration schemas, and context window state machines in Superagent.

---

## 1. Entity-Relationship Diagram (Mermaid ERD)

```mermaid
erDiagram
    SESSIONS ||--o{ MESSAGES : "contains"
    SESSIONS ||--o{ ARTIFACTS : "generates"
    MESSAGES ||--o{ TOOL_CALLS : "executes"
    PROVIDERS ||--o{ PRESETS : "configures"

    SESSIONS {
        string id PK "Unique UUID session identifier"
        string mode "Execution mode marker; new sessions are always single"
        string title "Auto-generated session summary title"
        timestamp created_at "Session initialization timestamp"
        timestamp updated_at "Last interaction timestamp"
        string working_dir "Target codebase working directory"
        string git_branch "Target git branch at session creation"
        string model_name "Effective primary-agent model identifier"
        string provider_id "Active AI provider profile ID"
        integer total_tokens "Aggregated token consumption"
    }

    MESSAGES {
        string id PK "Message UUID"
        string session_id FK "References SESSIONS.id"
        string role "user | assistant | system | tool"
        string content "Textual prompt or completion content"
        json tool_calls "Serialized tool invocation objects"
        json tool_results "Serialized execution outputs"
        integer token_count "Calculated tiktoken token count"
        boolean is_pinned "Flag preventing compaction pruning"
        boolean is_compacted "Flag indicating summary replacement"
        timestamp created_at "Message creation timestamp"
    }

    ARTIFACTS {
        string id PK "Artifact UUID"
        string session_id FK "References SESSIONS.id"
        string file_path "Absolute path to artifact markdown"
        string artifact_type "plan | task | walkthrough | scratch"
        string content "Markdown body content"
        timestamp updated_at "Last modified timestamp"
    }

    PROVIDERS {
        string id PK "Provider profile identifier (e.g. anthropic-main)"
        string name "Human readable provider label"
        string type "anthropic | openai | google | openrouter | ollama | custom"
        string api_key "Encrypted / local API key credential"
        string base_url "Custom base endpoint URL"
    }

    PRESETS {
        string id PK "Preset identifier"
        json models "Primary and subagent model assignments (providerProfileId + model)"
        string superagent_model "Model string for the primary agent"
        string subagent_model "Default model string for ephemeral subagents"
        json subagent_details "Per-subagent-type model overrides"
    }
```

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
Stores structured design documents, implementation plans, and walkthrough reports.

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
