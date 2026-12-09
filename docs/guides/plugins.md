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
| `<package>/plugins/<id>/` | bundled | shipped with an installed build; resolved only from compiled `dist/`, never from a source checkout |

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
    "skills": ["skills/"],
    "providers": [{ "id": "grok", "label": "Grok", "baseUrl": "https://api.x.ai/v1", "envKeys": ["XAI_API_KEY"] }],
    "channels": [{ "id": "echo", "label": "Echo", "allowAll": false, "allowedUserIds": ["123"], "run": { "import": "handle" } }],
    "http": [{ "id": "status", "method": "GET", "path": "status", "auth": "operator", "run": { "import": "handle" } }],
    "ui": [{ "id": "panel", "slot": "settings", "title": "Echo", "view": { "kind": "list", "items": [] } }]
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

## Runtime surfaces

Beyond tools, a plugin may contribute four runtime surfaces. These are separate
contribution groups (`contributes.providers`, `.channels`, `.http`, `.ui`) and are
registered only when the plugin loads.

| Group | What it contributes | Consumed by |
|---|---|---|
| `providers` | OpenAI-compatible model provider: `baseUrl`, `envKeys`, static `headers` | model creation (`/model` config uses the provider id) |
| `channels` | Gateway transport shim: `send`, sender allowlist, `normalize` | omnichannel gateway |
| `http` | Route mounted at `/api/plugin/<pluginId>/<path>` | Core HTTP server |
| `ui` | Declarative panel (`slot`, `title`, `view` data) — never React/HTML | T-Line settings panel, dashboards |

`channels` require `permissions.net`. `http` routes with `auth: "public"` are POST
webhooks only and never expose data; every other route is operator-authenticated.
A plugin cannot claim a built-in channel id (`telegram`, `discord`, `slack`, `webhook`).

### Public webhooks

A public route is reachable from the network only with the plugin's webhook secret.
Set one with `/plugin secret <id> --generate` (stored under `plugins.webhookSecrets`
in `model-config.json` as an AES-256-GCM `enc:v1:` envelope, never in the environment). Callers sign the raw body:

```text
x-superagent-timestamp: 1733670000000
x-superagent-signature: sha256=<hex hmac-sha256 of "<timestamp>.<rawBody>">
```

Rules enforced at dispatch:

- `POST` only; a browser `Origin`/`Referer` is always refused (DNS rebinding).
- Any non-loopback peer must present a valid HMAC signature (5-minute replay
  window); a missing secret fails closed. The plain `x-superagent-secret` header is
  accepted from **loopback only** because it has no replay protection.
- An unsigned loopback call is **opt-in per route** (`allowUnsignedLoopback: true`,
  default `false`). Any header-transparent TCP forward (`ssh -R`, `socat`) also
  appears local, so a tunnel or reverse proxy must never rely on this shortcut; sign
  those requests instead. The opt-in is reported as the `webhook_unsigned_loopback`
  warning.
- Rate limit: 60 requests/minute per plugin+peer, checked **before** the body is
  buffered, the audit log is written or the credential is verified.
- Request body cap: `maxBodyBytes` per route (default 5 MiB, hard maximum 25 MiB). The
  reader rejects as soon as the declared body crosses the cap, mid-stream, before the
  handler runs and without buffering toward the global 32 MiB limit; the caller gets
  `413 PLUGIN_WEBHOOK_BODY_TOO_LARGE`.
- Reloads are atomic for HTTP routes: the previous route generation stays matchable
  until the new one is published, so a webhook arriving during `/plugin reload` is not
  `404`.
- Every accepted or credential-rejected request is appended to
  `<config dir>/logs/plugin-webhooks.log` (rotated at 4 MiB, one `.1` generation)
  with plugin, route, verify mode, peer address, status, outcome and rejection reason.
  Audit is best-effort and never blocks delivery.

### `verify`: who checks the signature

Each `contributes.http` route declares `verify: "core" | "plugin"` (default `core`),
and the combination with `auth` decides who must accept the caller:

| `auth` | `verify` | Who authenticates | Accepted proof |
|---|---|---|---|
| `operator` | `core` (forced) | Core bearer gate | operator credential |
| `public` | `core` | Core | SuperAgent HMAC / `x-superagent-secret`, or the loopback shortcut |
| `public` | `plugin` | the plugin handler | the vendor's own scheme (GitHub, Stripe, ...) |

`verify: "plugin"` is only valid on a `public` POST route; any other combination is a
validation error. It exists so a vendor webhook (GitHub `X-Hub-Signature-256`,
Stripe `Stripe-Signature`) can be delivered to a plugin that speaks that vendor's
protocol, without Core inventing a second secret the vendor does not sign with.

Core still enforces everything above before the handler runs: POST-only,
browser-origin refusal, `maxBodyBytes` (`413`), rate limiting (`429`), and the
audit entry. What it does **not** do in `plugin` mode is authenticate the request —
that responsibility moves into the handler.

### Handler contract for `verify: "plugin"`

1. Verify before acting. Read the vendor signature header, recompute it, and return
   a non-2xx status (`401`/`403`) when it is missing or wrong. A `2xx` is a claim
   that the payload is authentic — Core trusts the status code.
2. Compare in constant time (`crypto.timingSafeEqual`), never with `===`.
3. Use `args.rawBody`, which is the byte-exact request body. Never re-serialize
   `args.body`: `JSON.parse` + `JSON.stringify` changes whitespace, key order and
   unicode escapes, and every vendor HMAC is over the exact bytes received.
4. Vendor replay windows, event-id dedupe and header names are the plugin's
   responsibility: GitHub signs the body with `sha256=`; Stripe signs `"<t>.<rawBody>"`
   and expects timestamps close to now.
5. `args.body` is still provided when the payload is valid JSON (`null` when it is
   not), so a plugin can parse it *after* the byte-exact signature check passes.

```json
"http": [
  {
    "id": "github",
    "method": "POST",
    "path": "github",
    "auth": "public",
    "verify": "plugin",
    "configKeys": ["vendorSecret"],
    "maxBodyBytes": 1048576,
    "run": { "import": "onGithubPush" }
  }
]
```

`/plugin info <id>` prints every public route with its `auth`, `verify` mode and
`maxBodyBytes`, and `/plugin webhooks [id] [lines]` tails the audit trail.

### Plugin configuration

Manifest `config.defaults` are the documented fallback; operators override single
keys in `model-config.json` under `plugins.config.<pluginId>` — never in the
environment. `/plugin config` is the operator surface for both:

```text
/plugin config <id>                      # resolved config, credential-like keys masked
/plugin config <id> <key>                # one resolved value (masked when credential-like)
/plugin config <id> <key> <value>        # set an operator override
/plugin config <id> <key> --clear        # remove one override (manifest default returns)
/plugin config <id> --clear              # remove every override for the plugin
```

A value that is a valid JSON number or boolean (`3`, `1.5`, `true`, `false`) is
stored as that scalar; anything else is stored as a string. String values are
encrypted at rest with the same AES-256-GCM secret store as provider API keys
(`enc:v1:` envelope). Legacy plaintext values are migrated eagerly on the first read,
so an upgraded profile stops holding plaintext secrets without waiting for a write.
Keys matching `secret|token|password|apikey|signature|private|key` are
always printed as `(set)`.

Webhook handlers do not receive the full operator config by default: a route's
`configKeys: ["vendorSecret"]` allowlist is the only way an operator override
reaches the unauthenticated envelope (manifest `config.defaults` always do).
`/plugin webhooks [id] [lines]` tails `<config dir>/logs/plugin-webhooks.log`, optionally narrowed to
one plugin id, and always prints the log path.

## Static catalog (read-only, no marketplace)

A catalog is a plain JSON index you host or keep on disk. SuperAgent only *reads* it:
there is no publish, login, upload, rating or curation service, and nothing installs
in the background.

```json
{
  "schema": "superagent.plugins.index/1",
  "plugins": [
    {
      "id": "wp",
      "name": "WP-CLI",
      "version": "1.2.0",
      "description": "Run WP-CLI against registered sites.",
      "tags": ["wordpress", "cli"],
      "source": { "kind": "git", "url": "https://example.com/wp-plugin.git", "ref": "3f2a1c9" },
      "minEngine": ">=1.20.0"
    },
    {
      "id": "echo",
      "name": "Echo",
      "version": "0.3.0",
      "description": "Echo webhook fixture.",
      "source": { "kind": "tarball", "url": "https://example.com/echo-0.3.0.tgz", "sha256": "<64 hex>" }
    }
  ]
}
```

- Sources: `dir` (local path), `tarball` (http(s) only, **sha256 required**, verified before
  extraction, 10 MiB cap), `git` (http(s)/file, **pinned ref required**).
- **Signed indexes**: an index may carry `"signature": { "algorithm": "ed25519", "keyId": "<id>", "value": "<base64 signature over the exact index bytes>" }`.
  Trusted keys live in `plugins.catalog.trustedKeys`; `plugins.catalog.signaturePolicy` is
  `if-signed` (default: a present signature must verify against a trusted key) or `require`
  (unsigned indexes are refused) or `off`. `/plugin catalog verify [source]` shows the
  decision, `/plugin catalog trust <keyId> <pem-file-or-inline>` /
  `/plugin catalog untrust <keyId>` manage the trust set. Keys and the cache stay inside the
  configured config root.
- **Signing workflow**: `/plugin catalog keygen <keyId> [--out <path>] [--trust] [--force] [--json]`
  writes an ed25519 private key (never printed) and prints the public key;
  `/plugin catalog sign <index-file> <keyId> <private-key-path> [--json]` embeds the signature
  in place without changing the signed bytes and verifies it before writing. `--json` emits one
  machine-readable line (key id, public key, path, trusted, signature/status) for CI pipelines;
  the private key is never included. Publish the public key alongside the index; consumers trust
  it with `/plugin catalog trust` and enforce with `signaturePolicy`.
- **Cache**: read-only HTTPS sources are cached for 60 minutes under
  `<config dir>/plugins.catalog-cache.json` (stale cache is used with a warning when the
  fetch fails); local `dir`/file indexes are always read fresh. `/plugin catalog refresh
  [source]` forces a refetch, and `/plugin catalog` lists per-source entry counts,
  signature status and whether the entry came from cache.
- Operator commands: `/plugin catalog` (sources + entries), `/plugin catalog add <path-or-url>`,
  `/plugin catalog remove <path>`, `/plugin search <query>`, `/plugin show <id>`,
  `/plugin install <id> [--project] [--force]`, `/plugin update [<id>|--all]`.
- Default source: `plugins/index.json` in the workspace; extra sources persist under
  `plugins.catalog.sources` in `model-config.json`.
- Installing never grants trust: a project-scope plugin with runtime surfaces still needs
  the operator grant, and tarball/git artifacts are unpacked into a temp dir, verified,
  then installed through the normal validation/digest/lockfile path.

## In-process handlers

`run.import` loads the manifest's `engine.entry` (default `index.js`) inside the Core
process instead of spawning a child. The module may export `activate(ctx)`, `handle(envelope)`
and `dispose()`; `activate` runs once before the first contribution call and `dispose` runs
on reload/shutdown. In-process handlers are allowed for `user` and `bundled` trust only —
`agent`-authored plugins may not use them, and may not contribute any runtime surface.

**Isolation boundary.** An in-process handler shares the Core process: it is not a sandbox.
It can read the same memory, environment and filesystem as the Core, and a thrown error or
an unhandled rejection can destabilise the host. `permissions` are declarative and are
enforced by the host for *contributed* surfaces (HTTP routes, channels, tools), not by a
runtime jail around arbitrary module code. Treat `user`/`bundled` in-process plugins as
fully trusted code, and prefer `run.exec` (child process) when you need a real boundary.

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
| `/plugin info <id>` | trust, permissions, contributions, issues, public route `verify`/body cap |
| `/plugin doctor` | registration counts, trust summary, diagnostics |
| `/plugin logs [id] [lines]` | tail `plugins/hooks.log`, optionally narrowed to one plugin |
| `/plugin webhooks [id] [lines]` | tail `<config dir>/logs/plugin-webhooks.log` (audit of every webhook request), optionally narrowed to one plugin |
| `/plugin enable <id>` | activate, and promote a staged plugin after review |
| `/plugin disable <id>` | deactivate for this project |
| `/plugin discard <id>` | delete a staged folder (installed plugins are never removed) |
| `/plugin reload` | re-read every manifest and rebuild registrations |
| `/plugin migrate <id\|--all>` | convert `hook.json` to `plugin.json` (keeps `hook.json.bak`) |
| `/plugin add <dir> [--project]` | validate + install a local bundle into the user (or project) root and record it |
| `/plugin remove <id>` | uninstall a recorded bundle (bundled plugins are refused) |
| `/plugin installed` | list installed bundles from the lockfile |
| `/plugin secret <id> [--generate\|--clear\|<value>]` | manage the HMAC secret for that plugin's public webhooks |
| `/plugin trust <id> [user\|agent\|bundled\|--clear]` | show or set the operator trust override (runtime-surface grant) |
| `/plugin provenance [verify] <id>` | inspect the signed `.provenance.json`, its signature and effective trust |
| `/plugin catalog [add\|remove <path-or-url>]` | read-only static catalog sources |
| `/plugin catalog verify [source]` / `trust <keyId> <pem>` / `untrust <keyId>` | inspect signature status and manage trusted signers |
| `/plugin catalog refresh [source]` | force a refetch of cached HTTPS indexes |
| `/plugin catalog keygen <keyId> [--out <path>] [--trust] [--force] [--json]` | generate an ed25519 signing keypair; private key file, public key printed |
| `/plugin catalog sign <index-file> <keyId> <private-key-path> [--json]` | sign an index in place, embedding the signature without changing signed bytes |
| `/plugin search <query>` / `/plugin show <id>` | browse catalog entries and installed state |
| `/plugin install <id> [--project] [--force]` | install one catalog entry (dir/tarball/git) |
| `/plugin update [<id>\|--all]` | reinstall installed entries whose catalog version changed |
| `/plugin config <id> [<key> [<value>\|--clear]]` | show resolved plugin config, set one operator override, or clear overrides |
| `/plugin init <name>` / `dev` / `active` | scaffold, dev focus, interactive picker |

### HTTP surface

| Route | Purpose |
|---|---|
| `GET /api/plugins` | `plugins` (live), `staged` (`.staging/`), `diagnostics` |
| `GET /api/plugins/:id` | one plugin's status and issues |
| `GET /api/plugins/:id/logs?lines=N` | log lines for that plugin, plus `matched` |
| `POST /api/plugins/active` | replace the active list for the workspace |
| `POST /api/plugins/:id/action` | `enable`, `disable`, `promote`, `discard`, `reload`; 404 unknown, 409 not loadable |
| `GET /api/plugins/:id/ui` | declarative UI views contributed by that plugin |
| `/api/plugin/:id/<path>` | plugin-contributed HTTP route (operator auth; `public` only for POST webhooks) |

`/ih` and `/internal-hooks` remain aliases.

## Trust and safety

| Trust | Origin | Behaviour |
|---|---|---|
| `bundled` | shipped in the package | auto-loads |
| `user` | human install | loads when active |
| `agent` | scaffolded by an agent (`author: "agent"`) | may activate on explicit user request; cannot request network, register veto events, use in-process handlers, or contribute provider/channel/http/ui surfaces (quarantined if it tries) |
| `staged` | `plugins/.staging/` | never loads; `plugin_enable` or `/plugin enable` promotes it |
| `quarantined` | validation, engine or collision failure | never loads |

Executable plugin code runs with the user's OS privileges. There is no sandbox, so
validation is mandatory before activation. Agent-authored plugins are validated by
`plugin_enable`, which refuses on manifest, static or trust-policy errors; activation is
per project and reversible with `/plugin disable <id>`.

### Provenance and operator approval

Agent-authored plugins are marked twice: the manifest field `author: "agent"` and a
signed `.provenance.json` written by `plugin_scaffold` (HMAC-SHA256 over
`<id>:<version>:agent` with the machine secret-store key). Removing `author` from the
manifest does **not** downgrade trust: a verified provenance record keeps the plugin at
`agent` trust, and an invalid/tampered record quarantines it with `provenance_invalid`.

A **project-scope** plugin that contributes runtime surfaces (`providers`, `channels`,
`http`, `ui`) or in-process handlers also requires an explicit operator grant, even when
its manifest claims to be human-authored:

```json
{ "plugins": { "trust": { "<plugin-id>": "user" } } }
```

Without it the plugin is quarantined with `operator_trust_required`, and
`/plugin enable` refuses to promote a staged plugin that would hit this gate. The
operator surface is `/plugin trust <id> [user|agent|bundled|--clear]`; `/plugin trust <id>`
prints the resolved trust plus whether the runtime-surface grant is set, and
`/plugin provenance [verify] <id>` shows the record, id/version match, signature validity
and effective trust. Deleting both the provenance file and the `author` field still cannot
open a webhook: the operator grant stays mandatory, and the agent `plugin_enable` path
refuses a project plugin whose `.provenance.json` is missing (`provenance_required`)
unless an operator trust grant exists. A staged folder is left untouched by that refusal.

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
