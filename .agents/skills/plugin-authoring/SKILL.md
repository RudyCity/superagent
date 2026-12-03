---
name: Developing Plugins
description: Create, configure, and develop plugins under plugins/ — custom tools, slash commands, event hooks, prompt slots, and packaged skills
when_to_use: when creating, debugging, testing, or updating custom tools, slash commands, or event-driven lifecycles in Superagent
version: 2.0.0
languages: [typescript, javascript, python, shell]
---

# Developing Plugins

## Overview

A plugin is one folder under `plugins/` at the project root. It is discovered on startup
and can contribute five things:

1. **Agent tools** — callable by the primary agent (and optionally by subagents).
2. **Slash commands** — typed in the terminal CLI (e.g. `/demo-cmd`).
3. **Event hooks** — run before/after tool calls and slash commands.
4. **Prompt slots** — guidance injected into the system prompt (parser ready; composition lands in M1).
5. **Skills** — `skills/<name>/SKILL.md` bundles loaded as passive agent knowledge.

`internal-hooks/` is the legacy root and remains readable for one release. New work goes
in `plugins/`.

## Folder structure

```
plugins/<plugin-id>/
├── plugin.json          # Manifest v2 (preferred)
│   or hook.json         # Legacy single-tool manifest (accepted)
├── index.js             # Entrypoint: reads stdin JSON, prints stdout
├── test-payload.json    # Stdin fixture for local development
├── README.md            # Required documentation
├── CHANGELOG.md         # Required release notes
├── skills/              # Optional: <name>/SKILL.md
└── .git/                # Initialized by `/plugin init`
```

## Manifest v2

```json
{
  "$schema": "superagent.plugin/2",
  "id": "demo",
  "name": "Demo",
  "version": "1.0.0",
  "description": "Short, model-facing description of the plugin.",
  "kind": ["tool", "command", "event"],
  "engine": { "superagent": ">=1.16.0", "runtime": "bun", "entry": "index.js" },
  "permissions": { "fs": { "read": ["workspace"], "write": [] }, "net": false, "exec": [], "env": { "read": [] } },
  "contributes": {
    "tools": [
      {
        "name": "demo_run",
        "description": "What the tool does and when to call it.",
        "parameters": { "type": "object", "properties": { "value": { "type": "string" } }, "required": ["value"] },
        "tier": "primary",
        "risk": "read",
        "run": { "exec": "node index.js --tool demo_run", "timeoutMs": 60000 }
      }
    ],
    "commands": [
      { "name": "demo-cmd", "aliases": ["dc"], "description": "Run the demo command.", "run": { "exec": "node index.js --cmd" } }
    ],
    "events": [
      { "event": "pre_tool", "onTools": ["bash"], "canDeny": false, "run": { "exec": "node index.js --event pre_tool" } }
    ],
    "prompts": [
      { "id": "demo.guidance", "slot": "task.guidance", "when": { "regex": "demo" }, "path": "prompts/guidance.md", "priority": 50, "budgetTokens": 600 }
    ],
    "skills": ["skills/"]
  }
}
```

Rules:

- `id` is a lowercase slug (`^[a-z0-9][a-z0-9-]{1,48}$`).
- `kind` must list exactly the contribution groups you actually provide.
- `tier` is `primary` (default), `subagent`, or `both`. Plugin tools never reach subagent
  toolsets unless you declare `subagent`/`both`.
- `risk` is `read`, `write`, or `exec`; declare the higher class when unsure.
- `run` accepts `exec` (subprocess, default) or `import` (bundled plugins only).
- Duplicate tool names at the same precedence quarantine both plugins — rename instead.

## Legacy `hook.json`

```json
{
  "name": "demo_run",
  "description": "What the tool does.",
  "parameters": { "type": "object", "properties": {} },
  "command": "node index.js",
  "slash_commands": [{ "name": "demo-cmd", "aliases": ["dc"], "command": "node index.js --cmd" }],
  "event_hooks": [{ "event": "pre_tool", "command": "node index.js --event pre_tool" }]
}
```

One legacy manifest contributes exactly one tool plus its command/event arrays.

## Script contract

- **Tools**: stdin receives the parameter JSON (legacy) or the documented envelope
  (`api`, `plugin`, `contribution`, `args`, `context`, `config` for v2 manifests).
- **Commands**: typed arguments are appended to the command.
- **Events**: stdin receives event metadata as JSON.
  - `pre_tool` / `post_tool`: `{ toolName, args, result?, cwd }`
  - `pre_command` / `post_command`: `{ command, name, args }`
- Print results to **stdout**; print diagnostics to **stderr** and exit non-zero on failure.
- Never prompt interactively: plugins run headlessly.
- Environment: `SUPERAGENT_HOOK_DIR` (plugin folder), `SUPERAGENT_CWD`,
  `SUPERAGENT_WORKSPACE`, and `SUPERAGENT_EVENT` for event hooks.

## Authoring tools (primary agent)

Create plugins through the authoring tools, never by hand-writing a folder into
`plugins/<id>/`:

| Tool | Purpose |
|---|---|
| `plugin_scaffold` | Stage a plugin at `plugins/.staging/<id>/` with manifest v2, entrypoint, fixtures and docs |
| `plugin_validate` | Manifest schema, contribution conflicts, permission declarations, static entrypoint checks |
| `plugin_test` | Dry-run one contribution in a restricted subprocess (sanitized env, 10s cap) |
| `plugin_diff` | Declared permissions vs detected `fs`/`net`/`exec` needs and prompt slots |
| `plugin_enable` | Validate, promote staging to `plugins/<id>/`, activate for this project and hot-reload so the new tools are callable |

Order: `plugin_scaffold` → `plugin_validate` → `plugin_test` → `plugin_diff` →
`plugin_enable` → use the contributed tool (discover its schema first). Activation is
reversible with `/plugin disable <id>`; when validation fails, fix the plugin instead of
retrying activation.

## Commands

| Command | Purpose |
|---|---|
| `/plugin list` | Discovered plugins, status, contribution kinds, diagnostics |
| `/plugin info <id>` | Contributions, manifest issues, quarantined reasons |
| `/plugin enable <id>` / `disable <id>` | Toggle the plugin for this project |
| `/plugin init <name>` | Scaffold `plugins/<name>/` with README, CHANGELOG and git |
| `/plugin dev <name>` | Focus the workspace on the plugin and run its dev script |
| `/plugin active` | Interactive activation picker |

`/ih` and `/internal-hooks` remain legacy aliases.

## Activation

Plugins are active per project. The list is stored in `~/.superagent-r/model-config.json`
under `activeHooks[<absolute project path>]`. When it is absent, every discoverable plugin
is active. `/plugin enable|disable` updates that list and hot-reloads the runtime.

## Safety

- Plugin code runs with the same OS privileges as the user. There is no sandbox yet, so
  only enable plugins you have reviewed.
- Never store credentials in a manifest. Declare secrets in `permissions.env.read` and
  read them from the environment at runtime.
- A plugin that fails validation is quarantined, not silently skipped. Check
  `/plugin list` and `/plugin info <id>`.
- Agent-authored plugins (`author: "agent"`) still cannot request network access or
  veto-capable events after activation. Activation is per project and reversible with
  `/plugin disable <id>`.
