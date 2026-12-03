# Plugin System Guide

Superagent plugins extend the agent with tools, slash commands, event hooks,
prompt-slot guidance and packaged skills. `internal-hooks/` was the prototype;
`plugins/` is the canonical root today.

## Where plugins live

| Root | Scope | Notes |
|---|---|---|
| `<project>/plugins/<id>/` | project | canonical; created by `/plugin init` or `plugin_scaffold` |
| `<project>/plugins/.staging/<id>/` | project | staged by `plugin_scaffold`; **never loaded** until `plugin_enable` (or `/plugin enable`) promotes it |
| `<project>/internal-hooks/<id>/` | project | legacy root, still read; migrate with `/plugin migrate` |
| `~/.superagent-r/plugins/<id>/` | user-global | loaded for every project |

## Folder layout

```
plugins/<id>/
├── plugin.json          # manifest v2 (preferred)
│   or hook.json         # legacy single-tool manifest (still read, deprecated)
├── index.js             # entrypoint: stdin JSON in, stdout out
├── prompts/*.md         # prompt-slot fragments
├── skills/<name>/SKILL.md
├── test/fixtures/*.json
├── README.md · CHANGELOG.md
└── .git/
```

## Agent authoring flow

The primary agent creates plugins through tools; `/plugin init` remains the human path.

| Tool | Purpose |
|---|---|
| `plugin_scaffold` | Stage `plugins/.staging/<id>/` with manifest v2, entrypoint, fixtures and docs |
| `plugin_validate` | Manifest schema, contribution conflicts, permissions, static entrypoint checks |
| `plugin_test` | Restricted-subprocess dry run of one contribution |
| `plugin_diff` | Declared permissions vs detected `fs`/`net`/`exec` needs |
| `plugin_enable` | Validate, promote to `plugins/<id>/`, activate for the project, hot-reload |

`plugin_enable` runs the validation gate first and refuses plugins with errors. Activation
is persisted per project and hot-reloads the runtime, so the contributed tools become
callable in the same session. `/plugin disable <id>` reverses it.

## Manifest v2

```json
{
  "$schema": "superagent.plugin/2",
  "id": "wp-cli",
  "name": "WP-CLI",
  "version": "1.2.0",
  "description": "Run WP-CLI commands against registered sites.",
  "kind": ["tool", "command", "event", "prompt"],
  "engine": { "superagent": ">=1.14.0", "runtime": "bun", "entry": "index.js" },
  "permissions": {
    "fs": { "read": ["workspace"], "write": [] },
    "net": false,
    "exec": [{ "bin": "wp", "scope": "workspace" }],
    "env": { "read": ["WP_*"] }
  },
  "config": { "schema": { "type": "object" }, "defaults": {} },
  "contributes": {
    "tools": [
      {
        "name": "wp_run",
        "description": "Execute a WP-CLI command.",
        "parameters": { "type": "object", "properties": { "command": { "type": "string" } }, "required": ["command"] },
        "tier": "primary",
        "risk": "write",
        "run": { "exec": "node index.js --tool wp_run", "timeoutMs": 120000 }
      }
    ],
    "commands": [{ "name": "wp", "aliases": ["w"], "description": "Run WP-CLI.", "run": { "exec": "node index.js --cmd" } }],
    "events": [{ "event": "tool.pre", "onTools": ["bash"], "canDeny": true, "run": { "exec": "node index.js --event pre" } }],
    "prompts": [{ "id": "wp.guidance", "slot": "task.guidance", "when": { "regex": "wordpress" }, "path": "prompts/wp.md", "priority": 50, "budgetTokens": 400 }],
    "skills": ["skills/"]
  }
}
```

Rules that matter:

- `kind` must list exactly the contribution groups you provide; a mismatch fails validation.
- `tier` is `primary` (default), `subagent` or `both`. Plugin tools do **not** reach subagent
  toolsets unless you declare it — that is enforced by a test.
- `risk` is `read`, `write` or `exec`; declare the highest class you touch.
- Duplicate tool names at the same precedence quarantine **both** plugins. Rename instead.
- `engine.superagent` is checked against the running version; a mismatch quarantines the plugin.

## Prompt slots

Plugins extend the system prompt through slots, never by replacing core rules:

| Slot | Rendered when | Writable |
|---|---|---|
| `core.rules` | always | append-only |
| `task.guidance` | `when.regex` / `when.always` matches the current turn | yes |
| `domain.scope` | matches | yes |
| `tools.hints` | matches | yes |
| `subagent.<type>` | current tier is `subagent` and the role matches | yes |
| `response.format` | always | append-only |
| `core.identity`, `context.dynamic` | — | no |

Every fragment is rendered with a `[plugin:<id>/<prompt-id>]` provenance fence and capped
by its `budgetTokens`. With no active prompt plugins the block is empty, so the base prompt
is byte-identical to a plugin-free run.

## Commands

| Command | Purpose |
|---|---|
| `/plugin list` | status, contribution kinds, quarantine reasons |
| `/plugin info <id>` | trust, permissions, contributions, issues |
| `/plugin doctor` | registration counts, trust summary, diagnostics |
| `/plugin logs [id] [lines]` | tail `plugins/hooks.log`, optionally narrowed to one plugin |
| `/plugin enable <id>` | activate, and promote a staged plugin after review |
| `/plugin disable <id>` | deactivate for this project |
| `/plugin discard <id>` | delete a staged folder (installed plugins are never removed) |
| `/plugin reload` | re-read every manifest and rebuild registrations |
| `/plugin migrate <id\|--all>` | convert `hook.json` to `plugin.json` (keeps `hook.json.bak`) |
| `/plugin init <name>` / `dev` / `active` | scaffold, dev focus, interactive picker |

### HTTP surface

| Route | Purpose |
|---|---|
| `GET /api/plugins` | `plugins` (live), `staged` (`.staging/`), `diagnostics` |
| `GET /api/plugins/:id` | one plugin's status and issues |
| `GET /api/plugins/:id/logs?lines=N` | log lines for that plugin, plus `matched` |
| `POST /api/plugins/active` | replace the active list for the workspace |
| `POST /api/plugins/:id/action` | `enable`, `disable`, `promote`, `discard`, `reload`; 404 unknown, 409 not loadable |

`/ih` and `/internal-hooks` remain aliases.

## Trust and safety

| Trust | Origin | Behaviour |
|---|---|---|
| `bundled` | shipped in the package | auto-loads |
| `user` | human install | loads when active |
| `agent` | scaffolded by an agent (`author: "agent"`) | may activate on explicit user request; cannot request network or register veto events (quarantined if it tries) |
| `staged` | `plugins/.staging/` | never loads; `plugin_enable` or `/plugin enable` promotes it |
| `quarantined` | validation, engine or collision failure | never loads |

Executable plugin code runs with the user's OS privileges. There is no sandbox, so
validation is mandatory before activation. Agent-authored plugins are validated by
`plugin_enable`, which refuses on manifest, static or trust-policy errors; activation is
per project and reversible with `/plugin disable <id>`.

For v2 manifests the child process receives a restricted environment: a small OS baseline
plus only the variables declared in `permissions.env.read` (exact names or `PREFIX_*`).
Legacy `hook.json` plugins keep the ambient environment for compatibility.

## Event hooks

| Event | Can deny | Can patch |
|---|---|---|
| `tool.pre` (alias `pre_tool`) | yes | yes |
| `tool.post` (alias `post_tool`) | no | no |
| `command.pre` (alias `pre_command`) | yes | no |
| `command.post` (alias `post_command`) | no | no |
| `session.start`, `turn.start`, `turn.end`, `subagent.spawn`, `prompt.build` | no | no |

A hook returns JSON on stdout:

```json
{ "decision": "deny", "reason": "no bash here" }
{ "patch": { "dryRun": true } }
```

Hooks time out after 3 seconds; a timeout or crash is logged and never blocks the turn.
A `deny` from a `canDeny` hook stops the tool before it executes. `onTools` narrows a hook to
specific tool names.

## Authoring from the agent

The primary agent has five tools (never exposed to subagents). See
[Agent authoring flow](#agent-authoring-flow) for the order; `plugin_enable` promotes and
activates only after the validation gate passes.

## Troubleshooting

1. `/plugin doctor` — registration counts, trust mix, diagnostics.
2. `/plugin info <id>` — the exact validation issue or quarantine reason.
3. `/plugin logs 80` — recent executions with duration and exit code.
4. Still stuck? `plugin_validate({id})` returns the same issue list as JSON.

## Related

- Agent-facing authoring skill: `.agents/skills/plugin-authoring/SKILL.md`
- Design and milestones: `docs/plans/2026-12-01-superagent-plugin-system-master-plan.md`
