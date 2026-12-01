# Plugin System Guide

Superagent plugins extend the agent with tools, slash commands, event hooks,
prompt-slot guidance and packaged skills. `internal-hooks/` was the prototype;
`plugins/` is the canonical root today.

## Where plugins live

| Root | Scope | Notes |
|---|---|---|
| `<project>/plugins/<id>/` | project | canonical; created by `/plugin init` or `plugin_scaffold` |
| `<project>/plugins/.staging/<id>/` | project | staged by `plugin_scaffold`; **never loaded** until `/plugin enable` promotes it |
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
| `agent` | scaffolded by an agent (`author: "agent"`) | cannot request network, cannot register veto events (quarantined if it tries) |
| `staged` | `plugins/.staging/` | never loads; `/plugin enable` promotes it |
| `quarantined` | validation, engine or collision failure | never loads |

Executable plugin code runs with the user's OS privileges. There is no sandbox. Review a
plugin before enabling it; agent-authored plugins exist to be reviewed, not trusted blindly.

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

The primary agent has four tools (never exposed to subagents):

| Tool | What it does |
|---|---|
| `plugin_scaffold({id, description, kinds})` | creates `plugins/.staging/<id>/` with a v2 manifest, entrypoint, fixtures and docs |
| `plugin_validate({id})` | manifest schema, contribution conflicts, trust policy, static checks (eval, child_process, network, fs writes) |
| `plugin_test({id, payload})` | dry-runs a contribution in a restricted subprocess (sanitized env, 10 s timeout) |
| `plugin_diff({id})` | declared permissions versus detected needs and prompt slots |

Nothing here enables a plugin. A human runs `/plugin enable <id>` to promote it.

## Troubleshooting

1. `/plugin doctor` — registration counts, trust mix, diagnostics.
2. `/plugin info <id>` — the exact validation issue or quarantine reason.
3. `/plugin logs 80` — recent executions with duration and exit code.
4. Still stuck? `plugin_validate({id})` returns the same issue list as JSON.

## Related

- Agent-facing authoring skill: `.agents/skills/plugin-authoring/SKILL.md`
- Design and milestones: `docs/plans/2026-12-01-superagent-plugin-system-master-plan.md`
