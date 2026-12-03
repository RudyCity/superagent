# Superagent Plugin System — Master Plan (Internal Hooks → Plugins)

**Date:** 2026-12-01
**Status:** M0–M3 SOURCE-COMPLETE — implemented and focused tests green; not yet released or installed. See §16 for the completion ledger.
**Baseline:** HEAD `e4bcd932` · `superagent@1.14.156`
**Target version:** 1.16.0 (P0 may land as a 1.15.x internal refactor with zero behavior change)
**Owner:** primary agent runtime — tool registry + prompt composition
**Scope owner files:** `src/core/plugins/` (new), `src/core/tools/dynamicHooks.ts`, `src/core/tools/index.ts`, `src/core/agent/ContextBuilder.ts`, `src/core/agent/TaskPromptModules.ts`, `src/core/agent/PromptContextBudget.ts`, `src/core/commands/internalHooksCommand.ts`, `src/core/commands/registry.ts`, `src/core/config/skills.ts`, `src/core/permissions.ts`, `src/core/slash-commands.ts`, `src/serverRoutes.ts`
**Supersedes:** `docs/plans/2026-06-24-internal-hooks.md`
**Coordinates with:** `docs/plans/2026-12-01-subagent-team-coordination-layer-master-plan.md` — both touch `toolsets.ts` / `prompts.ts`. This plan must **not** create a second tool registry or a second subagent topology.
**Requires:** new ADR — plugin execution & trust boundary (see §11). Does not reopen ADR-007.

> **One-line decision:** keep the working subprocess model, replace the flat `hook.json`
> tool-manifest with a declarative multi-contribution `plugin.json` v2, route every
> contribution through one `PluginRegistry`, and open the system prompt through
> bounded **prompt slots** — so plugins can be authored, validated, tested and enabled
> by agents without giving agent-authored code unchecked runtime authority.

---

## 1. Confirmed baseline (audited, not assumed)

| # | Fact | Evidence |
|---|------|----------|
| 1 | Hooks are discovered from `<cwd>/internal-hooks/<name>/hook.json` only. | [dynamicHooks.ts:160](../../src/core/tools/dynamicHooks.ts#L160) |
| 2 | `hook.json` **is a tool schema** (`name`/`description`/`parameters`) plus two side arrays (`slash_commands`, `event_hooks`). One hook = one tool. | [dynamicHooks.ts:238](../../src/core/tools/dynamicHooks.ts#L238) |
| 3 | Activation is binary and per absolute project path in `model-config.json.activeHooks[projectPath]`; `null` means "all active". | [dynamicHooks.ts:132](../../src/core/tools/dynamicHooks.ts#L132) |
| 4 | Execution is a shell command string run through `execa` in the hook directory; args arrive as stdin JSON; results are raw stdout text. | [dynamicHooks.ts:19](../../src/core/tools/dynamicHooks.ts#L19) |
| 5 | Slash-command arguments are concatenated into the command: `${finalCommand} ${args}`. | [dynamicHooks.ts:261](../../src/core/tools/dynamicHooks.ts#L261) |
| 6 | Event hooks cover only `pre_tool`, `post_tool`, `pre_command`, `post_command`, are fire-and-forget, and ignore results. | [dynamicHooks.ts:412](../../src/core/tools/dynamicHooks.ts#L412), [permissions.ts:1489](../../src/core/permissions.ts#L1489), [slash-commands.ts:24](../../src/core/slash-commands.ts#L24) |
| 7 | Every dynamic tool is pushed into `allTools`, `superagentToolset`, `chromeExtensionToolset`, `defaultSubagentToolset` **and every `subagentToolsets` entry**. | [index.ts:500](../../src/core/tools/index.ts#L500) |
| 8 | Command registration is last-wins `Map.set` with no collision reporting. | [registry.ts:7](../../src/core/commands/registry.ts#L7) |
| 9 | Hook skills are directories (`skills/`, `.agents/skills/`) appended to the skill search path. | [skills.ts:329](../../src/core/config/skills.ts#L329) |
| 10 | The system prompt is composed by `ContextBuilder` (custom prompt + skills + policy modules + budget), with **no plugin contribution point**. | [ContextBuilder.ts:46](../../src/core/agent/ContextBuilder.ts#L46) |
| 11 | `TaskPromptModules` already proves the "conditional, regex-gated guidance module" pattern this plan extends. | [TaskPromptModules.ts:56](../../src/core/agent/TaskPromptModules.ts#L56) |
| 12 | No plugin system exists elsewhere in `src/` (only `plugin_manager`-style prose and unrelated third-party paths). | `grep -r "\bplugins?\b" src` |

**Working-tree note (2026-12-01):** another agent has uncommitted work in `CHANGELOG.md`, `package.json`, `apps/superagent-tray/**`, `src/core/advisor.ts`, `src/core/team/**` and `tests/advisor*`. This plan must not touch, stage or revert any of it. P0 must be developed against a clean worktree or an isolated `git worktree`.

---

## 2. Problem statement

The current hook system is a **prototype plugin system with a rigid spine**. The rigidity is
not in the feature list (it already has tools, commands, events, skills) but in the fact that
the manifest *is* a single tool schema and the loader hardcodes every contribution type.

Consequences that block the requested feature set ("plugins authored by agents, prompts as
plugins, custom tools/devices as plugins"):

1. **No multi-contribution manifest** — a WordPress plugin needs `wp_run` + `wp_site_list` + prompt guidance in one package, today impossible.
2. **No prompt contribution** — prompts are closed; skills are passive reference text only.
3. **No configuration** — the `wp` hook compensates by searching `wp-sites.json` across seven candidate paths (`internal-hooks/wp/index.js`); that is a missing config layer, not a feature.
4. **No trust or staging** — any file dropped in `internal-hooks/` runs with full user privilege; an agent-authored plugin would therefore be an immediate RCE path.
5. **No lifecycle** — no version, dependency, health, quarantine, disable-per-contribution, rollback or upgrade.
6. **Tier violation** — dynamic tools leak into subagent toolsets, contradicting the repository's Tier Enforcement rule.
7. **Fragile I/O** — string-concatenated command arguments, text-only results, no structured errors/artifacts.

## 3. Decision

Adopt a **declarative plugin package** model with one host, one registry, and bounded
prompt slots:

```text
plugins/<id>/                     ← one folder = one plugin package
  plugin.json                     ← manifest v2 (contributes.*)
  index.js                        ← runtime entrypoint (optional for prompt/skill-only plugins)
  prompts/*.md                    ← prompt fragments referenced by slot
  skills/**/SKILL.md              ← passive knowledge
  config.schema.json              ← optional external schema
  README.md · CHANGELOG.md
  test/fixtures/*.json

PluginHost (src/core/plugins/)
  discover → validate → stage → enable → run → disable / quarantine → dispose
      │
      ├── ToolRegistry     → toolsets (tier-aware, no leakage)
      ├── CommandRegistry  → slash commands (collision-safe wrapper)
      ├── EventBus         → lifecycle events with bounded decisions
      ├── PromptRegistry   → slots, priority, `when`, token budget
      └── SkillIndex       → existing skill search path
```

**Principles**

1. **Additive only.** With zero plugins enabled, the composed system prompt, tool list and
   command list must be byte-identical to the current build. This is a guard test, not a promise.
2. **Declarative first.** New contribution types are manifest keys, not loader patches.
3. **Subprocess by default.** In-process handlers are opt-in and restricted to `bundled` trust.
4. **Flexible surface, rigid guardrails.** Plugin content may extend guidance; it may never
   relax safety rules, widen its own permissions, or self-enable.
5. **One source of truth.** Plugin state lives in `model-config.json` under `plugins`, with
   `activeHooks` read as a legacy view — never a second enable store.

## 4. Non-goals (explicitly out of scope)

- A public marketplace, remote registry, remote install or signing service (deferred; see §9 L4).
- Hot-swapping a *single* plugin while others keep running (full dispose + reload first).
- Restoring a multi-tier or peer-to-peer agent topology.
- Executing plugin code inside the Core process by default.
- Migrating MCP, OAuth or tray plugins into this system.
- Changing the existing skill format or the `.agents/skills` conventions.

---

## 5. Target architecture

### 5.1 Roots and precedence

| Root | Scope | Trust | Writable by agent |
|---|---|---|---|
| `<workspace>/plugins/` | project | `agent` or `user` depending on provenance | yes (staging first) |
| `<workspace>/internal-hooks/` | project (legacy read) | `user` | only via `/plugin migrate` |
| `<superagent config>/plugins/` (`~/.superagent-r/plugins/`) | user-global | `user` | no (human install) |
| `<package>/plugins/` | bundled | `bundled` | no |

Precedence: **project > user > bundled**. A duplicate contribution id at the same precedence
level is a hard error: the plugin is quarantined with a diagnostic, never silently last-wins.

### 5.2 Manifest v2

```jsonc
{
  "$schema": "superagent.plugin/2",
  "id": "wp-cli",
  "name": "WP-CLI",
  "version": "1.2.0",
  "description": "Run WP-CLI commands against registered WordPress sites.",
  "kind": ["tool", "command", "event", "prompt"],
  "engine": {
    "superagent": ">=1.16.0",
    "runtime": "bun",
    "entry": "index.js"
  },
  "permissions": {
    "fs":    { "read": ["workspace"], "write": [] },
    "net":   false,
    "exec":  [{ "bin": "wp", "scope": "workspace" }],
    "env":   { "read": ["WP_*"] },
    "process": { "longRunning": false }
  },
  "config": {
    "schema": {
      "type": "object",
      "properties": {
        "sites": {
          "type": "object",
          "additionalProperties": {
            "type": "object",
            "properties": { "path": { "type": "string" }, "url": { "type": "string" } }
          }
        }
      }
    },
    "defaults": { "sites": {} }
  },
  "contributes": {
    "tools": [
      {
        "name": "wp_run",
        "tier": "primary",
        "risk": "write",
        "description": "Execute a WP-CLI command. Do not include the 'wp' prefix.",
        "parameters": {
          "type": "object",
          "properties": {
            "command": { "type": "string" },
            "site":    { "type": "string", "description": "Named site from plugin config." }
          },
          "required": ["command"]
        },
        "run": { "exec": "node index.js --tool wp_run", "timeoutMs": 120000 }
      },
      {
        "name": "wp_site_list",
        "tier": "primary",
        "risk": "read",
        "description": "List configured WordPress sites.",
        "parameters": { "type": "object", "properties": {} },
        "run": { "exec": "node index.js --tool wp_site_list", "timeoutMs": 15000 }
      }
    ],
    "commands": [
      { "name": "wp", "aliases": ["w"], "description": "Run a WP-CLI command.", "run": { "exec": "node index.js --cmd" } }
    ],
    "events": [
      { "event": "tool.pre", "onTools": ["bash", "run_command"], "run": { "exec": "node index.js --event tool.pre" }, "canDeny": false, "timeoutMs": 3000 }
    ],
    "prompts": [
      {
        "id": "wp.guidance",
        "slot": "task.guidance",
        "when": { "regex": "(?i)\\b(wordpress|wp-cli|wp)\\b" },
        "path": "prompts/guidance.md",
        "priority": 50,
        "budgetTokens": 600
      }
    ],
    "skills": ["skills/"]
  },
  "lifecycle": {
    "healthcheck": { "exec": "node index.js --health", "timeoutMs": 5000 },
    "configChanged": { "exec": "node index.js --config-changed", "timeoutMs": 5000 }
  }
}
```

Rules:

- `id` is a stable slug (`^[a-z0-9][a-z0-9-]{1,48}$`); contribution names are globally unique
  per type and reported as `<plugin-id>:<contribution-name>` in diagnostics.
- `kind[]` must match the contribution groups actually present; mismatch fails validation.
- `engine.superagent` is compared against the running package version; mismatch quarantines
  with `engine_mismatch` (never silent).
- `run` accepts exactly one of `exec` (subprocess) or `import` (in-process, `bundled` trust only).
- Unknown top-level keys fail validation (forward compatibility via `$schema` + `x-` prefix only).

### 5.3 Contribution registry

`src/core/plugins/registry.ts` exposes typed registration with explicit metadata:

```ts
registerTool({ pluginId, name, tier, risk, description, parameters, execute })
registerCommand({ pluginId, name, aliases, description, execute })
registerEvent({ pluginId, event, onTools, canDeny, canPatch, handler })
registerPrompt({ pluginId, id, slot, when, priority, budgetTokens, render })
registerSkillDir({ pluginId, dir })
```

Deterministic resolution:

| Conflict | Policy |
|---|---|
| Same contribution name, different precedence | higher precedence wins; loser reported as `shadowed` |
| Same name, same precedence | both quarantined with `collision` — no silent overwrite |
| Command alias collides with a built-in command | built-in wins; plugin command shadowed and reported |
| Prompt ids duplicate | first by `(priority, id)` wins; duplicates logged |

`src/core/tools/index.ts` becomes a thin facade: `refreshDynamicHooks()` delegates to
`PluginHost.reload()`, and the array-push blocks are deleted.

### 5.4 Host lifecycle and states

```text
discovered → validated → staged → enabled → running
                    ↘ quarantine (validation/engine/trust/collision)
enabled/running → disabled → (dispose) → enabled
```

- **dispose contract:** every registered contribution releases resources; the host counts
  live handles (timers, child processes, watchers) and reports `leaks` in `/plugin doctor`.
- **Reload:** disable-all → reload-all (simple, predictable). Per-plugin swap is a later optimization.
- **Isolation:** a throwing plugin can only fail its own contribution; the host catches,
  logs to `plugins.log`, and marks the plugin `degraded` after N consecutive failures (N=3).

### 5.5 Configuration resolution

```text
manifest config.defaults
  → user config       model-config.json: plugins.config[<id>] (global)
  → project config    model-config.json: plugins.projects[<workspace>].config[<id>]
  → session override  in-memory only (not persisted)
```

- Validated against `config.schema`; invalid values fall back one level and emit a diagnostic.
- Secrets never go into `model-config.json`: declared secret keys resolve from the existing
  OS keystore path (same mechanism as provider credentials) and are injected **only** as the
  declared env names, at spawn time.
- Resolution replaces every ad-hoc file hunt such as the `wp-sites.json` search in
  `internal-hooks/wp/index.js`.

### 5.6 Execution modes and I/O envelope

| Mode | Default | Trust | Notes |
|---|---|---|---|
| `exec` | yes | any | subprocess; current `executeHookCommand` path, hardened |
| `import` | no | `bundled` only | in-process handler with `init(config, ctx)` / `dispose()` |
| `service` | deferred | — | long-running JSON-RPC over stdio (future, ≥1.17) |

Request (stdin, one JSON object):

```json
{
  "api": 1,
  "plugin": "wp-cli",
  "contribution": { "type": "tool", "id": "wp_run" },
  "args": { "command": "core version", "site": "main" },
  "context": { "cwd": "…", "sessionId": "…", "tier": "primary", "agent": "superagent" },
  "config": { "sites": { "main": { "path": "…" } } },
  "event": null
}
```

Response (stdout, last JSON object or whole output):

```json
{
  "ok": true,
  "data": { "stdout": "…", "exitCode": 0 },
  "display": { "kind": "text", "text": "WP-CLI 2.12.0" },
  "artifacts": [{ "path": "wp-report.json", "mediaType": "application/json" }],
  "warnings": []
}
```

Compatibility: if stdout is not a valid envelope, it is treated as plain-text success
(today's behavior). Legacy stdin shape (`args` only) stays readable for one minor version.

Hardening over the current path: no shell string concatenation for command arguments
(argv array or `exec` shell with escaped args), 10 s default timeout (per-contribution
override), 1 MB stdout cap, non-zero exit → structured `ok:false` with stderr, and every
spawn recorded in the existing process supervisor.

### 5.7 Event bus

Events are bounded, typed and decision-capable:

| Event | Payload | Can deny | Can patch |
|---|---|---|---|
| `session.start` | `{sessionId, workspace, model}` | no | no |
| `turn.start` / `turn.end` | `{sessionId, iteration, tokens}` | no | no |
| `tool.pre` | `{toolName, args, cwd}` | **yes** | args (if `canPatch`) |
| `tool.post` | `{toolName, args, result, error?}` | no | no |
| `command.pre` / `command.post` | `{name, args}` | **yes** (pre) | no |
| `prompt.build` | `{slots, tokenBudget}` | no | add-only sections |
| `subagent.spawn` | `{type, task}` | no | no |
| `plugin.enabled` / `plugin.disabled` | `{id, version}` | no | no |

Decision response: `{ "decision": "deny" | "allow", "reason"?: string, "patch"?: object }`.
`deny` short-circuits with a reason surfaced to the model. Timeout (default 3 s) means
`allow` + a `timeout` warning — never a hang. Events run sequentially in registration order,
isolated per plugin.

### 5.8 Prompt slots (prompt-as-plugin)

Composition order in `ContextBuilder.buildContext`:

```text
core prompt (immutable)
  → slot "core.rules"          (append-only, reviewed)
  → slot "task.guidance"       (when-gated, budgeted)
  → slot "domain.scope"        (when-gated)
  → slot "tools.hints"         (when-gated, ≤300 tokens)
  → slot "subagent.<type>"     (tier-scoped)
  → slot "response.format"     (append-only)
  → existing budget pass (PromptContextBudget)
```

| Slot | Source today | Plugin-writable |
|---|---|---|
| `core.identity` | `prompts.ts` | ❌ |
| `core.rules` | base prompts, `SystemPromptPolicy` | ⚠️ append-only |
| `task.guidance` | `TaskPromptModules` | ✅ |
| `domain.scope` | `PromptDomainScope` | ✅ |
| `tools.hints` | policy helpers | ✅ |
| `subagent.<type>` | `SUBAGENT_SYSTEM_PROMPTS` | ✅ |
| `response.format` | base prompt | ⚠️ append-only |
| `context.dynamic` | `ContextBuilder` | ❌ |

Rules:

- `when` supports `regex` (against the current user turn, same 6000-char window used by
  `taskPromptModules`), `toolset`, `command`, `tier`, and `always`.
- Each slot has a token budget; overflow truncates at a paragraph boundary with a visible
  `[truncated]` marker rather than silently cutting mid-sentence.
- Plugin text is rendered inside a fenced block with provenance:
  `[plugin:wp-cli/guidance]`, so it is visibly distinct from core rules.
- **Guard test:** rendering with zero enabled plugins produces a byte-identical prompt to
  baseline; `core.rules` prefix hash is asserted unchanged when any plugin is enabled.
- **Persona plugins:** a prompt-only plugin (`kind:["prompt"]`, `slot:"subagent.<type>"` plus
  toolset hints) registers an agent preset usable from `/model`. Pure data, no code path.

### 5.9 Toolset and tier binding

- `tier` (`primary` | `subagent` | `both`) and optional `toolsets[]` decide placement.
- Default is **`primary`** — fixes the current leak where plugin tools reach every subagent.
- Subagent exposure requires an explicit `tiers`/`toolsets` declaration plus `risk:"read"`
  unless the plugin is `bundled`. A `write`/`exec` tool declared for subagents is a validation
  warning requiring human confirmation.
- `toolsets[]` may reference existing sets by name (`superagentToolset`,
  `chromeExtensionToolset`) or declare a new `contributes.toolsets[]` group.

### 5.10 Trust model

| Trust | Origin | Enable | In-process | Net | Event deny |
|---|---|---|---|---|---|
| `bundled` | shipped in package | auto | allowed | declared | allowed |
| `user` | human install | confirm once per workspace | no | declared | allowed |
| `agent` | agent scaffolded | **human-only** enable | no | **denied by default** | **denied** |
| `staged` | `plugins/.staging/**` | never | no | no | no |
| `quarantined` | failed validation/engine/collision | no | no | no | no |

Provenance is recorded in `model-config.json.plugins.trust[<id>]` at scaffold time and is
immutable except by explicit human action (`/plugin trust <id> user`).

### 5.11 Threat model

| Threat | Vector | Control |
|---|---|---|
| Agent ships malicious plugin | scaffold → enable | quarantine + human enable gate + permission diff card |
| Prompt injection through plugin guidance | `task.guidance` | slot allowlist, token budget, provenance fence, `core.rules` immutability hash |
| Credential exfiltration | `env.read` abuse | declared env allowlist, all other vars scrubbed at spawn |
| Arbitrary command execution | shell string args | argv arrays / escaped args, per-plugin audit, `exec` allowlist |
| Supply-chain via plugin deps | `postinstall` scripts | no lifecycle scripts by default; per-plugin lockfile; install requires confirmation |
| Name squatting / hijack | duplicate ids | precedence + hard error + `shadowed` diagnostic |
| Reload resource leak | timers, child processes | dispose contract + handle counters + full-reload fallback |
| Silent breakage | invalid manifest | validation is mandatory; never `console.warn`-and-skip |

---

## 6. Agent authoring pipeline

Primary-agent tools (never in subagent toolsets):

| Tool | Behavior |
|---|---|
| `plugin_scaffold({id, kinds, language})` | creates `plugins/.staging/<id>/` from templates (manifest skeleton, entrypoint, fixtures, README, CHANGELOG). Not enabled. |
| `plugin_validate({id})` | schema, contribution collisions, `kind`↔contributions parity, engine range, permission diff, banned patterns (`eval`, `new Function`, undeclared `child_process`, writes outside workspace), required files. |
| `plugin_test({id, contribution, payload})` | dry-run in staging: sanitized env, timeout, output cap, network off unless declared. Returns envelope + duration. |
| `plugin_diff({id})` | prints declared permissions vs. detected static needs (fs/net/exec) and the prompt slots it would add. |
| `plugin_enable({id})` | **human gate**: refused for `agent` trust unless the user pre-approved with `--allow-agent-plugins`. On success: move staging → `plugins/`, reload, log first-run output. |
| `plugin_disable` / `plugin_remove` / `plugin_rollback` | lifecycle; rollback uses the plugin folder's own git tags (kept 3 deep). |

Slash-command mirror: `/plugin new|dev|validate|test|diff|enable|disable|remove|list|info|doctor|logs|migrate`.
`/ih` and `/internal-hooks` remain aliases for one minor release.

Authoring skill: `.agents/skills/plugin-authoring/SKILL.md` (replaces `internal-hooks/SKILL.md`
content, keeps the folder for one release) so any agent asked to "make a plugin" loads the
contract, the validator rules and the staging rules before writing code.

---

## 7. CLI and HTTP surface

| Surface | Today | After |
|---|---|---|
| Slash | `/ih init|dev|active|list|status` | `/plugin …` with `/ih` alias |
| HTTP | `GET /api/internal-hooks`, `POST /api/internal-hooks/active` | `GET /api/plugins`, `GET /api/plugins/:id`, `POST /api/plugins/:id/{enable,disable,reload}`, `GET /api/plugins/:id/logs` (legacy routes proxy for one release) |
| Desktop/T-Line | hook list panel | `/plugin` forwarded to Core with subcommand completions (implemented 2026-12-01); a native plugin panel waits for the M1 HTTP surface |
| Autocomplete | `/ih` command names | `/plugin` + contribution command names + staged-but-disabled entries marked |

---

## 8. Compatibility and migration

1. **Dual read.** `plugin.json` preferred; `hook.json` adapted in-memory:
   `name/description/parameters → contributes.tools[0]`, `slash_commands → contributes.commands`,
   `event_hooks → contributes.events`, `command → run.exec`. No file rewrite on load.
2. **Dual root.** `internal-hooks/` continues to be searched; plugins loaded from it are
   trust `user` and reported as `legacy`.
3. **State.** `plugins.enabled[projectPath]` wins; when absent, `activeHooks[projectPath]` is
   read and mirrored — never silently dropped.
4. **`/plugin migrate <id>`** writes `plugin.json`, keeps the old file as `hook.json.bak`,
   and prints a diff. Migration never auto-enables.
5. **Deprecation window.** Legacy manifest support remains for two minor releases after
   `plugin.json` ships, with a one-time warning in `/plugin list` and a startup log line.
6. **Rollback.** Feature flag `plugins.v2` in `model-config.json` (default on after P1).
   Setting it `false` restores the legacy loader path without data migration.

---

## 9. Milestones

| Milestone | Priority | Deliverable | Depends on | Acceptance gate |
|---|---|---|---|---|
| **M0 — Foundation** | P0 | `src/core/plugins/{manifest,registry,host,runtime,state}.ts`; manifest v2 parser + legacy adapter; registry replaces array pushes; tier fix | none | Zero behavior change: legacy hook tests green, zero-plugin prompt byte-identical, tool list identical |
| **M1 — Prompt plugins + surface** | P0 | `PromptRegistry`, slot composition in `ContextBuilder`, `/plugin` command family, `/api/plugins`, scaffold+validate+test tools | M0 | Plugin prompt appears only when `when` matches; budget enforced; 0-plugin snapshot unchanged |
| **M2 — Trust + events** | P0 | trust levels, staging gate, permission diff, quarantine; expanded event bus with deny/patch and timeouts | M1 | Deny test stops a tool; timeout never hangs; dispose leaks = 0 |
| **M3 — Migration + release** | P1 | `/plugin migrate`, deprecation warnings, `docs/guides/plugins.md`, wiki sync, version bump + changelog | M0–M2 | Migrated `wp` fixture behaves identically; `bun run build` + full test suite green |

**Suggested order:** M0 → M1 → M2 → M3. M0 is a pure refactor and must be independently
revertable. Do not start M2 before M0's parity tests exist.

---

## 10. Implementation checklist

### M0 — Foundation (no user-visible change)

- [ ] Create `src/core/plugins/manifest.ts`: parse/validate v2 + adapt legacy `hook.json` into the same in-memory shape; export `PluginManifest`, `PluginContribution`, `ValidationIssue`.
- [ ] Create `src/core/plugins/registry.ts`: typed registration for tools/commands/events/prompts/skills with collision policies from §5.3.
- [ ] Create `src/core/plugins/host.ts`: discover (4 roots, precedence), validate, stage, enable/disable, reload, dispose, diagnostics.
- [ ] Create `src/core/plugins/runtime.ts`: move `executeHookCommand` here, add argv escaping, env scrubbing, stdout cap, per-contribution timeout.
- [ ] Create `src/core/plugins/state.ts`: `plugins` section in `model-config.json`, legacy `activeHooks` read-through, trust map.
- [ ] Reduce `dynamicHooks.ts` to a compatibility facade (or delete after call sites migrate) — keep `runEventHooks` exported with the same signature for `permissions.ts` and `slash-commands.ts`.
- [ ] Replace array pushes in `tools/index.ts` with registry-driven toolset assembly; delete the `subagentToolsets` push.
- [ ] Add `tier` default `primary`; block subagent placement of `write`/`exec` tools without an explicit declaration.
- [ ] Add tests: `tests/plugins/manifest.test.ts`, `legacyAdapter.test.ts`, `registryCollision.test.ts`, `tierContainment.test.ts`.
- [ ] Capture a baseline prompt snapshot fixture for the guard test (see §11).

**DoD:** `bun run build` clean; `tests/internalHooks.test.ts` and `tests/dynamicHookDiscoveryRefresh.test.ts` pass **unmodified**; `bun test tests/plugins` green; prompt snapshot identical.

### M1 — Prompt plugins and surface

- [ ] Create `src/core/plugins/promptRegistry.ts`: slots, `when` matchers (`regex|toolset|command|tier|always`), priority ordering, token budgets, provenance fences.
- [ ] Wire composition into `ContextBuilder.buildContext` after `taskPromptModules(...)` and before `buildBudgetedPromptContext(...)`.
- [ ] Extend `PromptContextBudget` to report per-slot spend (diagnostics only, no behavior change).
- [ ] Implement `/plugin list|info|new|dev|validate|test|enable|disable|remove|doctor|logs`; keep `/ih` aliases.
- [ ] Implement `GET /api/plugins*`; make legacy `/api/internal-hooks*` proxy for one release.
- [ ] Add primary-agent tools `plugin_scaffold`, `plugin_validate`, `plugin_test`, `plugin_diff` in a new `src/core/tools/pluginTools.ts`; register in `superagentToolset` only.
- [ ] Add `.agents/skills/plugin-authoring/SKILL.md`; keep `internal-hooks/SKILL.md` as a pointer for one release.
- [ ] Tests: `promptSlotOrdering.test.ts`, `promptBudget.test.ts`, `zeroPluginSnapshot.test.ts`, `pluginCli.test.ts`.

**DoD:** a `prompt`-only fixture plugin adds guidance only on matching turns; disabling it restores the exact baseline prompt; `/plugin` e2e works from CLI.

### M2 — Trust, staging and events

- [ ] Implement trust resolution (`bundled|user|agent|staged|quarantined`) and the human enable gate; `agent` trust cannot self-enable.
- [ ] Implement staging move (`plugins/.staging/<id>` → `plugins/<id>`) with permission-diff card and first-run log capture.
- [ ] Implement event bus expansion (`session.start`, `turn.*`, `tool.pre|post`, `command.pre|post`, `prompt.build`, `subagent.spawn`, `plugin.*`) with deny/patch and timeouts.
- [ ] Surface `deny` reasons to the model as a normal blocked-tool error; never retry automatically.
- [ ] Implement dispose + handle counters; `/plugin doctor` reports leaks and degraded plugins.
- [ ] Tests: `eventDeny.test.ts`, `eventTimeout.test.ts`, `trustGate.test.ts`, `disposeNoLeak.test.ts`, `quarantine.test.ts`.

**DoD:** agent-authored fixture cannot enable itself, cannot use `net`, cannot register a deny-capable event; a timed-out event does not block the turn.

### M3 — Migration and release

- [ ] Implement `/plugin migrate <id>` with backup + diff output.
- [ ] Migrate the existing `wp` hook as the reference fixture; delete the `wp-sites.json` path hunt in favor of plugin config.
- [ ] Write `docs/guides/plugins.md` (authoring, trust, slots, troubleshooting) and update `docs/wiki/03-api-and-contracts.md` + `04-features-and-workflows.md`.
- [ ] Add deprecation warnings for `hook.json` and `/ih`.
- [ ] Bump version + `CHANGELOG.md`; run `bun run wiki:sync` and `bun run wiki:validate`.
- [ ] Release note: explicitly state plugin code runs as the user, `agent` trust requires human enable, and no marketplace exists.

**DoD:** migrated `wp` fixture passes its previous tests; docs links validate; release note published.

---

## 11. Test plan

| Layer | Test | Proves |
|---|---|---|
| Unit | `manifestValidation` (valid/invalid/unknown-key/engine-mismatch) | validation is mandatory |
| Unit | `legacyAdapterParity` (`hook.json` → contributions, field-for-field) | no behavior drift |
| Unit | `registryCollision` (same-level collision quarantines; cross-level shadows) | determinism |
| Unit | `tierContainment` (plugin tool absent from every subagent toolset unless declared) | fixes current leak |
| Unit | `configResolution` (defaults→user→project→session, invalid fallback) | predictable config |
| Unit | `promptSlotOrderingAndBudget` | composition correctness |
| Unit | `promptZeroPluginSnapshot` (byte-identical) | additive-only guarantee |
| Unit | `promptCoreRulesHash` (unchanged with plugins on) | guardrail immutability |
| Unit | `eventDenyAndTimeout` | decisions cannot hang a turn |
| Unit | `trustGate` (`agent` cannot enable/deny/net) | authoring safety |
| Unit | `disposeNoLeak` (handle counters return to zero) | reload hygiene |
| Integration | fixture plugin with tool+command+prompt+event+skill through `/plugin` e2e | end-to-end |
| Integration | one real agent turn with a prompt plugin enabled/disabled | prompt actually reaches the model |
| Guard | `bun run build`, `bun test tests/internalHooks*.test.ts`, `bun test tests/plugins`, `bun run wiki:validate` | regression |

Baseline prompt snapshot: capture from the current build **before** M0 (store under
`tests/fixtures/prompt-baseline/`), then assert equality in M0 and M1.

## 12. Risks and mitigations

| Risk | Impact | Mitigation |
|---|---|---|
| Prompt plugins degrade model behavior | wrong/verbose guidance | per-slot budgets, `when` gating, provenance fence, zero-plugin snapshot, easy disable |
| Agent-authored code = RCE path | high | staging + human enable + permission manifest + subprocess default + no net/deny for `agent` trust |
| Scope creep into a marketplace | schedule | explicit non-goal; L4 deferred; 6 contribution types max for v1 |
| Duplicate work with team-coordination plan (both touch `toolsets.ts`, `prompts.ts`) | merge conflicts | sequence M0 after that plan's toolset refactor, or land M0 in an isolated worktree; one registry only |
| 1000-line file cap | maintainability | `plugins/` split by concern from day one; no single "god host" file |
| Reload leaks | memory/dup tools | dispose contract, handle counters, full-reload fallback |
| Dirty worktree from concurrent agents | lost work | develop P0 in an isolated `git worktree`; stage only files this plan owns |

## 13. Rollout and rollback

- **Rollout:** M0 behind `plugins.v2=false` (legacy path), flip to `true` after parity tests;
  M1/M2 ship with the flag on for new installs, opt-in for existing profiles for one release.
- **Rollback:** set `plugins.v2=false` → legacy loader; plugin folders are inert data, no
  schema migration to undo. Staged plugins are never auto-promoted.
- **Data safety:** the only persisted state is `model-config.json.plugins`; `activeHooks` is
  never deleted during the migration window.

## 14. Decisions (resolved 2026-12-01)

1. **Renamed `internal-hooks/` → `plugins/`.** `plugins/` is canonical for discovery,
   logging (`plugins/hooks.log`), scaffolding and dev focus. `internal-hooks/` stays
   readable as a legacy root for one release so existing installations keep working;
   `/ih` and `/internal-hooks` remain command aliases.
2. **In-process handlers stay deferred to ≥1.17.** M0/M1 run subprocess only; `run.import`
   is parsed but rejected unless the plugin is `bundled`, which no plugin is yet.
3. Prompt-only plugins stay separate from the `/skills` list; they surface through
   `/plugin info` and the prompt-slot composition in M1.
4. Plugin secrets move to the OS keystore in M2; M1 accepts non-secret config only.
5. `prompt.build` (add-only) is deferred; `task.guidance` covers v1.

## 15. References

- Current loader and event hooks: [dynamicHooks.ts](../../src/core/tools/dynamicHooks.ts)
- Registration and reload facade: [tools/index.ts](../../src/core/tools/index.ts)
- Slash command registry: [commands/registry.ts](../../src/core/commands/registry.ts)
- Plugin authoring guide: [plugin-authoring SKILL.md](../../.agents/skills/plugin-authoring/SKILL.md)
- Legacy authoring guide (historical): `docs/plans/2026-06-24-internal-hooks.md`
- Prompt composition: [ContextBuilder.ts](../../src/core/agent/ContextBuilder.ts), [TaskPromptModules.ts](../../src/core/agent/TaskPromptModules.ts), [PromptContextBudget.ts](../../src/core/agent/PromptContextBudget.ts)
- Existing hook tests (must stay green): [internalHooks.test.ts](../../tests/internalHooks.test.ts), [dynamicHookDiscoveryRefresh.test.ts](../../tests/dynamicHookDiscoveryRefresh.test.ts)
- Related plan: [subagent team coordination layer](./2026-12-01-subagent-team-coordination-layer-master-plan.md)

## 16. M1–M3 completion ledger (2026-12-01)

| Milestone | Implemented | Evidence |
|---|---|---|
| M1a prompt slots | `src/core/plugins/promptRegistry.ts`: slots, `when` (regex/tier/always), priority ordering, per-fragment token budget with paragraph truncation, `[plugin:id/prompt]` fence, empty block when no plugin contributes; wired into `ContextBuilder` after `taskPromptModules` | `tests/plugins/promptRegistry.test.ts` (6) |
| M1b authoring tools | `src/core/tools/pluginTools.ts`: `plugin_scaffold`, `plugin_validate`, `plugin_test`, `plugin_diff`; primary toolset only, staging-first, restricted-env dry run | `tests/plugins/authoring.test.ts` (6), `toolRegistryConsistency` |
| M1c surface | `/plugin init` now writes `plugin.json` v2; `/plugin doctor`, `/plugin logs`; `GET /api/plugins/:id` | `tests/internalHooks.test.ts` (16), `tests/server2.test.ts` (77) |
| M2 trust | `src/core/plugins/trust.ts`: trust resolution (`bundled`/`user`/`agent`/`staged`/`quarantined`), agent policy (no net, no veto), static analysis shared with authoring tools; `/plugin enable` promotes staged plugins explicitly and prints permissions | `tests/plugins/trustAndEvents.test.ts` |
| M2 events | alias groups (`tool.pre`↔`pre_tool`, …), `canDeny`/`canPatch`, 3 s timeout wrapper, `deny` short-circuit, executor veto wired in `permissions.ts` | `trustAndEvents` deny/patch/timeout cases |
| M2 hygiene | `dispose()` + stable reload stats, v2 env scrubbing via `extendEnv:false` and `permissions.env.read`, `options.restrictEnv` | env-scrub and reload-stability cases |
| M3 migration | `src/core/plugins/migrate.ts` + `/plugin migrate <id\|--all>` with `hook.json.bak`; reference `wp` plugin migrated and still exposes `wp` | `tests/plugins/migrate.test.ts` (4), live probe |
| M3 docs/release | `docs/guides/plugins.md`, wiki §14 + `wiki:sync` + `wiki:validate`, `CHANGELOG` 1.15.0, version bump | wiki validate: 33 links, 100% healthy |
| M2 amendment (2026-12-03) | `plugin_enable` authoring tool: validation-gated promote + per-project activation + hot reload, so the agent can activate a plugin it just authored (the previous human-only gate is relaxed by operator request). `PluginManifest.author` is normalized so `author:"agent"` trust survives promotion; agent trust still forbids network and veto events. | `tests/plugins/authoring.test.ts` (9), live scaffold→enable→tool-call probe |

**Known limits (unchanged by design):** in-process handlers stay deferred to ≥1.17; plugin
secrets remain non-secret config until M2+ keystore work; there is no marketplace.

**Final verification (2026-12-01):** `tsc --noEmit` exit 0, `bun run build` exit 0
(1.15.0, 1,083 core files), 183 focused tests green across 16 files, and the full unit
suite reports 8,726 passed / 29 failed. Every failure is outside this work: `team_*` tools
and a `prompts.js` mock from the concurrent coordination-layer commits, two UI/mouse
suites, and three environment-dependent packaging suites (LAN build identity, portable
checksums, FFmpeg motion smoke). Version parity across `package.json`, `Cargo.toml`,
`tauri.conf.json` and `Cargo.lock` was fixed in this change and its three guard suites pass.

**`wp` sample decision (2026-12-01):** `plugins/wp` stays local user data and remains
gitignored. `wp-sites.json` holds real site paths, so committing it would leak
machine-specific data; the public reference is the manifest example in
`docs/guides/plugins.md`. A sanitized fixture can be added under `tests/fixtures/` if a
repo-level example is ever needed.

**Live surface check (2026-12-01):** `/plugin doctor` on the real workspace reports
`1 loaded, 0 quarantined, 0 inactive`, one tool, trust `user`, no legacy manifests and no
issues; `/plugin migrate --all` reports no remaining legacy manifests.

**T-Line panel (2026-12-01):** Settings → Plugins renders Core status through
`GET /api/superagent/plugins` (trust, status, contribution counts, permissions and
quarantine reasons). It is read-only by design; enable/disable stays in the console.

**Management surface (2026-12-01, follow-up):** staging is now visible (`staged` in
`GET /api/plugins`), and lifecycle actions are shared by CLI and HTTP through
`src/core/plugins/lifecycle.ts`. `POST /api/plugins/:id/action` supports `enable`,
`disable`, `promote`, `discard` (staged only) and `reload`; `GET /api/plugins/:id/logs`
tails one plugin. `/plugin` gained `reload`, `discard <id>` and `logs <id> [lines]`. The
T-Line panel now performs those actions with a two-step confirmation, expands details and
loads logs in place. Verification: 145 focused plugin/server tests, frontend+backend `tsc`
clean in both repos, builds green, release parity green at 1.15.7 / 1.3.800.


## 17. M0 verification evidence (2026-12-01)

Source implemented, **not committed, not released**.

| Check | Command | Result |
|---|---|---|
| Typecheck | `bun --bun x tsc --noEmit` | exit 0 |
| Build | `bun run build` | tsc + postbuild ran; emitted `dist/core/plugins/*.{js,d.ts}`. The final tray-install step exits 1 in this environment (pre-existing, unrelated to M0). |
| Legacy hook parity | `vitest run tests/internalHooks.test.ts tests/dynamicHookDiscoveryRefresh.test.ts tests/processSubprocessCoverageM1.test.ts` | 21/21 pass, hook tests unmodified |
| New M0 tests | `vitest run tests/plugins` | 11/11 pass |
| Toolset + skills | 6 files incl. `toolRegistryConsistency`, `tierToolsetResolution`, `skillsInjection` | 37/37 pass |
| Server/SSH/Windows/scaffolder | 4 files | 102 pass, 1 static-audit failure, fixed by re-pointing the audit at the moved spawn site; rerun 7/7 |
| Full unit suite | `bun run test:unit` (JSON report) | 8,669 pass / 21 fail / 92 skipped. Every failure is outside M0: `team_*` tools injected into subagent toolsets and `manage_subagents` gaining a `team` action (concurrent commits `c0ca2507`, `c8f9b8c3`), a `prompts.js` mock missing `TEAM_CONTRACT_RULE`, plus environment-dependent suites (`lanClientBuildIdentityUi`, `lanClientPortableBuild`, `motionReleaseSmoke`). |

**Two static-audit tests were re-pointed** from `src/core/tools/dynamicHooks.ts` to
`src/core/plugins/runtime.ts` because the spawn site moved; their assertions
(`getProcessSupervisor` + headless intent) are unchanged.

### M0 deviations from the target design (deliberate, documented)

1. **Env scrubbing deferred to M2.** Legacy hooks rely on the ambient environment
   (notably `PATH`); scrubbing before the permission model exists would break them.
2. **Bundled plugin root not scanned yet.** No bundled plugins exist; adding a
   package-root import now would couple the host to the build layout.
3. **10 s default timeout not applied.** Legacy default stays 600 s for parity;
   per-contribution `timeoutMs` is honored. Tighten in M1/M2 with the trust model.
4. **Decision-capable events, prompt composition and structured config resolution
   remain M1/M2.** M0 only parses and validates those contributions.

### Root rename evidence (2026-12-01)

- `internal-hooks/` was renamed to `plugins/` on disk. Canonical discovery, logging
  (`plugins/hooks.log`), scaffolding (`/plugin init`), dev focus and autocomplete all use
  the new root; `internal-hooks/` remains readable as a legacy root.
- `git mv` failed on Windows with a permission error while moving the folder, so the
  contents were moved explicitly and the empty root removed. The nested `wp` folder was
  verified byte-for-byte (`index.js` 3,357 bytes, `hook.json` name `wp`) and an empty
  duplicate `.git` artifact was removed.
- Live probe from the repository root: one root discovered (`plugins/wp`), one available
  plugin (`wp`), status `loaded`, tool `wp`.
- Regression: 37 plugin/hook/scaffolder tests plus 79 skills/server tests pass
  (`tests/internalHooks.test.ts`, `tests/plugins`, `tests/pluginCommand.test.ts`,
  `tests/projectScaffolder.test.ts`, `tests/dynamicHookDiscoveryRefresh.test.ts`,
  `tests/skillsInjection.test.ts`, `tests/server2.test.ts`).
- The authoring skill moved `.agents/skills/internal-hooks/` → `.agents/skills/plugin-authoring/`
  and now documents `plugin.json` v2, tier/risk, `/plugin` commands and the safety rules.
- `plugins/.gitignore` must be included in the commit so custom plugins stay private; the
  old `internal-hooks/.gitignore` deletion is the matching half of that rename.

### Cross-repo: T-Line alignment (2026-12-01)

- `/plugin` is in the T-Line command palette, its sub-command completions and the
  source-parity catalog (`frontend/src/generated/superagentCliCatalog.json`), with
  `/plugins` as the alias. `/internal-hooks` and `/ih` remain documented legacy aliases.
- T-Line still forwards the command to Core, the same model it uses for hooks. A native
  plugin panel is deferred until the M1 HTTP surface is consumed through the backend
  proxy; `GET /api/plugins` and `POST /api/plugins/active` exist but have no dedicated
  HTTP regression test yet.

