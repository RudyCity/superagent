/**
 * Plugin authoring tools (M1).
 *
 * Scaffold, lint, dry-run and diff a plugin without activating it; `plugin_enable`
 * is the only tool that promotes and activates, and it enforces the validation
 * gate first. Every scaffold still starts staged under `plugins/.staging/`.
 */

import fs from "fs";
import os from "os";
import path from "path";
import type { Tool } from "./types.js";
import type { ManifestIssue, PluginManifest } from "../plugins/manifest.js";

const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{1,48}$/;
const TEST_TIMEOUT_MS = 10_000;
/** Version written into a freshly scaffolded manifest and its provenance record. */
const SCAFFOLD_VERSION = "0.1.0";

let cachedRuntime: typeof import("../plugins/runtime.js") | null = null;
async function loadRuntime(): Promise<typeof import("../plugins/runtime.js")> {
  cachedRuntime ??= await import("../plugins/runtime.js");
  return cachedRuntime;
}

let cachedPluginHost: typeof import("../plugins/host.js") | null = null;
async function loadPluginHost(): Promise<typeof import("../plugins/host.js")> {
  cachedPluginHost ??= await import("../plugins/host.js");
  return cachedPluginHost;
}

let cachedLifecycle: typeof import("../plugins/lifecycle.js") | null = null;
async function loadLifecycle(): Promise<typeof import("../plugins/lifecycle.js")> {
  cachedLifecycle ??= await import("../plugins/lifecycle.js");
  return cachedLifecycle;
}

let cachedTrust: typeof import("../plugins/trust.js") | null = null;
async function loadTrust(): Promise<typeof import("../plugins/trust.js")> {
  cachedTrust ??= await import("../plugins/trust.js");
  return cachedTrust;
}

let cachedProvenance: typeof import("../plugins/pluginProvenance.js") | null = null;
async function loadProvenance(): Promise<typeof import("../plugins/pluginProvenance.js")> {
  cachedProvenance ??= await import("../plugins/pluginProvenance.js");
  return cachedProvenance;
}

let cachedManifest: typeof import("../plugins/manifest.js") | null = null;
async function loadManifest(): Promise<typeof import("../plugins/manifest.js")> {
  cachedManifest ??= await import("../plugins/manifest.js");
  return cachedManifest;
}

interface ResolvedPlugin {
  dir: string;
  staged: boolean;
  manifest: PluginManifest;
  issues: ManifestIssue[];
}

/** The plugin workspace is the caller's cwd, not the process launch directory. */
function workspaceRoot(cwd?: string): string {
  return typeof cwd === "string" && cwd.trim() ? cwd : process.cwd();
}

function stagingRoot(root: string = process.cwd()): string {
  return path.join(root, "plugins", ".staging");
}

function hasManifest(dir: string): boolean {
  return fs.existsSync(path.join(dir, "plugin.json")) || fs.existsSync(path.join(dir, "hook.json"));
}

async function resolvePlugin(id: string, root: string = process.cwd()): Promise<ResolvedPlugin | null> {
  const slug = String(id || "").trim();
  if (!SLUG_PATTERN.test(slug)) return null;

  const candidates = [
    { dir: path.join(stagingRoot(root), slug), staged: true },
    { dir: path.join(root, "plugins", slug), staged: false },
    { dir: path.join(root, "internal-hooks", slug), staged: false },
  ];

  const { readPluginManifest } = await loadManifest();

  for (const candidate of candidates) {
    if (!fs.existsSync(candidate.dir) || !hasManifest(candidate.dir)) continue;
    const { manifest, issues } = readPluginManifest(candidate.dir, slug);
    if (!manifest) continue;
    return { dir: candidate.dir, staged: candidate.staged, manifest, issues };
  }
  return null;
}

async function renderScaffold(id: string, kinds: string[], description: string): Promise<Record<string, string>> {
  const { PLUGIN_SCHEMA_V2 } = await loadManifest();
  const kind = kinds.length ? kinds : ["tool"];
  const contributes: Record<string, unknown> = {};
  if (kind.includes("tool")) {
    contributes.tools = [
      {
        name: `${id.replace(/-/g, "_")}_run`,
        description: `Run the ${id} plugin.`,
        parameters: { type: "object", properties: {}, required: [] },
        tier: "primary",
        risk: "read",
        run: { exec: "node index.js", timeoutMs: 60000 },
      },
    ];
  }
  if (kind.includes("command")) {
    contributes.commands = [
      { name: id, description: `Run the ${id} plugin command.`, run: { exec: "node index.js --cmd" } },
    ];
  }
  if (kind.includes("event")) {
    contributes.events = [
      { event: "pre_tool", onTools: [], canDeny: false, run: { exec: "node index.js --event pre_tool" } },
    ];
  }
  if (kind.includes("prompt")) {
    contributes.prompts = [
      {
        id: `${id}.guidance`,
        slot: "task.guidance",
        when: { regex: id.replace(/-/g, "|") },
        path: "prompts/guidance.md",
        priority: 50,
        budgetTokens: 400,
      },
    ];
  }
  if (kind.includes("skill")) {
    contributes.skills = ["skills/"];
  }

  const manifest = {
    $schema: PLUGIN_SCHEMA_V2,
    id,
    name: id,
    version: SCAFFOLD_VERSION,
    description,
    kind,
    author: "agent",
    engine: { superagent: ">=1.14.0", runtime: "bun", entry: "index.js" },
    permissions: { fs: { read: ["workspace"], write: [] }, net: false, exec: [], env: { read: [] } },
    contributes,
  };

  const indexJs = `// ${id} plugin entrypoint. Reads one JSON request from stdin, prints a JSON result.
const chunks = [];
process.stdin.on("data", (chunk) => chunks.push(chunk));
process.stdin.on("end", () => {
  let request = {};
  try {
    request = JSON.parse(Buffer.concat(chunks).toString("utf-8") || "{}");
  } catch {
    request = {};
  }
  const args = request.args || request || {};
  console.log(JSON.stringify({ ok: true, display: { kind: "text", text: "${id} ok" }, data: { args } }));
});
`;

  const files: Record<string, string> = {
    "plugin.json": `${JSON.stringify(manifest, null, 2)}\n`,
    "index.js": indexJs,
    "README.md": `# ${id}\n\n${description}\n\n## Usage\n\n- Validate: \`plugin_validate({id:'${id}'})\`\n- Dry run: \`plugin_test({id:'${id}'})\`\n- Activate: \`plugin_enable({id:'${id}'})\`\n- Manual toggle: \`/plugin enable ${id}\` / \`/plugin disable ${id}\`\n`,
    "CHANGELOG.md": `# Changelog\n\n## [${SCAFFOLD_VERSION}] - ${new Date().toISOString().split("T")[0]}\n\n### Added\n- Initial scaffold.\n`,
    "test/fixtures/default.json": `${JSON.stringify({ args: {} }, null, 2)}\n`,
  };
  if (kind.includes("prompt")) {
    files["prompts/guidance.md"] = `- When the user works with ${id}, prefer its tools over ad-hoc shell commands.\n`;
  }
  if (kind.includes("skill")) {
    files["skills/README.md"] = `# ${id} skills\n\nAdd <name>/SKILL.md bundles here.\n`;
  }
  return files;
}

function scaffoldTool(): Tool {
  return {
    name: "plugin_scaffold",
    description: "Create a new plugin folder under plugins/.staging/ with a v2 manifest, entrypoint, fixtures and docs. Does not enable it.",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string", description: "Lowercase slug, e.g. 'wp-cli' (2-49 chars, a-z0-9-)." },
        description: { type: "string", description: "One-line description shown to the model." },
        kinds: {
          type: "array",
          items: { type: "string", enum: ["tool", "command", "event", "prompt", "skill"] },
          description: "Contribution kinds to scaffold. Defaults to ['tool'].",
        },
      },
      required: ["id", "description"],
    },
    async execute(args: Record<string, unknown>, cwd?: string) {
      const id = String(args.id || "").trim();
      const root = workspaceRoot(cwd);
      if (!SLUG_PATTERN.test(id)) {
        return JSON.stringify({ ok: false, error: "id must match ^[a-z0-9][a-z0-9-]{1,48}$" });
      }
      if (await resolvePlugin(id, root)) {
        return JSON.stringify({ ok: false, error: `plugin '${id}' already exists` });
      }

      const kinds = Array.isArray(args.kinds) ? args.kinds.map(String) : ["tool"];
      const invalid = kinds.filter((kind) => !["tool", "command", "event", "prompt", "skill"].includes(kind));
      if (invalid.length) {
        return JSON.stringify({ ok: false, error: `unknown kinds: ${invalid.join(", ")}` });
      }

      const dir = path.join(stagingRoot(root), id);
      const files = await renderScaffold(id, kinds, String(args.description || `Plugin ${id}.`));
      for (const [relative, content] of Object.entries(files)) {
        const target = path.join(dir, relative);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, content, "utf-8");
      }

      // Bind agent authorship to the scaffolded id+version with an HMAC. If this
      // fails the plugin must not stage: without the record a later manifest edit
      // would demote it to user trust.
      const { recordAgentProvenance, PROVENANCE_FILE } = await loadProvenance();
      const provenance = recordAgentProvenance(dir, { id, version: SCAFFOLD_VERSION });
      if (!provenance) {
        try {
          fs.rmSync(dir, { recursive: true, force: true });
        } catch {
          // Best-effort cleanup; the staged folder has no valid provenance.
        }
        return JSON.stringify({ ok: false, error: "failed to record agent provenance; the plugin was not staged" });
      }

      return JSON.stringify(
        {
          ok: true,
          id,
          dir: path.relative(root, dir).replace(/\\/g, "/"),
          staged: true,
          author: "agent",
          provenance: PROVENANCE_FILE,
          files: [...Object.keys(files), PROVENANCE_FILE],
          next: [`plugin_validate({id:'${id}'})`, `plugin_test({id:'${id}'})`, `plugin_enable({id:'${id}'})`],
        },
        null,
        2,
      );
    },
  };
}

function validateTool(): Tool {
  return {
    name: "plugin_validate",
    description: "Validate a staged or installed plugin: manifest schema, contribution conflicts, permission declarations and static entrypoint checks.",
    parameters: {
      type: "object",
      properties: { id: { type: "string", description: "Plugin id (folder name)." } },
      required: ["id"],
    },
    async execute(args: Record<string, unknown>, cwd?: string) {
      const resolved = await resolvePlugin(String(args.id || ""), workspaceRoot(cwd));
      if (!resolved) return JSON.stringify({ ok: false, error: "plugin not found" });

      const { analyzePluginEntry } = await loadTrust();
      const { manifest, issues } = resolved;
      const staticFindings = analyzePluginEntry(manifest);
      const errors = [
        ...issues.filter((issue) => issue.severity === "error").map((issue) => `${issue.code}: ${issue.message}`),
        ...staticFindings.errors,
      ];
      const warnings = [
        ...issues.filter((issue) => issue.severity === "warning").map((issue) => `${issue.code}: ${issue.message}`),
        ...staticFindings.warnings,
      ];

      return JSON.stringify(
        {
          ok: errors.length === 0,
          id: manifest.id,
          staged: resolved.staged,
          legacy: manifest.legacy,
          errors,
          warnings,
          permissions: manifest.permissions,
          contributions: {
            tools: manifest.tools.map((tool) => ({ name: tool.name, tier: tool.tier, risk: tool.risk })),
            commands: manifest.commands.map((command) => command.name),
            events: manifest.events.map((event) => event.event),
            prompts: manifest.prompts.map((prompt) => `${prompt.slot}:${prompt.id}`),
            skills: manifest.skills,
          },
        },
        null,
        2,
      );
    },
  };
}

function testTool(): Tool {
  return {
    name: "plugin_test",
    description: "Dry-run one plugin contribution in a restricted subprocess (sanitized env, 10s timeout, no activation).",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string", description: "Plugin id (folder name)." },
        contribution: { type: "string", description: "Tool name to run; defaults to the first tool." },
        payload: { type: "object", description: "Arguments passed to the contribution." },
      },
      required: ["id"],
    },
    async execute(args: Record<string, unknown>, cwd?: string) {
      const resolved = await resolvePlugin(String(args.id || ""), workspaceRoot(cwd));
      if (!resolved) return JSON.stringify({ ok: false, error: "plugin not found" });

      const contributionName = String(args.contribution || "");
      const root = workspaceRoot(cwd);
      const contribution = contributionName
        ? resolved.manifest.tools.find((tool) => tool.name === contributionName)
        : resolved.manifest.tools[0];
      if (!contribution) return JSON.stringify({ ok: false, error: "plugin has no tool contribution to test" });
      if (!contribution.run.exec) {
        return JSON.stringify({ ok: false, error: "in-process handlers are not executable in M1" });
      }

      const payload = typeof args.payload === "object" && args.payload !== null ? args.payload : {};
      const stdin = resolved.manifest.legacy
        ? JSON.stringify(payload)
        : JSON.stringify({
            api: 1,
            plugin: resolved.manifest.id,
            contribution: { type: "tool", id: contribution.name },
            args: payload,
            context: { cwd: root, dryRun: true },
            config: resolved.manifest.config.defaults,
          });

      const startedAt = Date.now();
      try {
        const { executeHookCommand } = await loadRuntime();
        const result = await executeHookCommand(
          contribution.run.exec,
          root,
          undefined,
          stdin,
          Math.min(contribution.run.timeoutMs || TEST_TIMEOUT_MS, TEST_TIMEOUT_MS),
          resolved.dir,
          undefined,
          undefined,
          { restrictEnv: true, envAllowlist: resolved.manifest.permissions.env.read },
        );
        return JSON.stringify(
          {
            ok: result.exitCode === 0,
            exitCode: result.exitCode,
            durationMs: Date.now() - startedAt,
            stdout: result.stdout,
            stderr: result.stderr,
          },
          null,
          2,
        );
      } catch (error: any) {
        return JSON.stringify(
          {
            ok: false,
            exitCode: typeof error?.exitCode === "number" ? error.exitCode : -1,
            durationMs: Date.now() - startedAt,
            error: error?.stderr || error?.message || String(error),
          },
          null,
          2,
        );
      }
    },
  };
}

function diffTool(): Tool {
  return {
    name: "plugin_diff",
    description: "Show what a plugin declares versus what its entrypoint appears to need: permissions, contributions and prompt slots.",
    parameters: {
      type: "object",
      properties: { id: { type: "string", description: "Plugin id (folder name)." } },
      required: ["id"],
    },
    async execute(args: Record<string, unknown>, cwd?: string) {
      const resolved = await resolvePlugin(String(args.id || ""), workspaceRoot(cwd));
      if (!resolved) return JSON.stringify({ ok: false, error: "plugin not found" });

      const { readPluginEntry } = await loadTrust();
      const source = readPluginEntry(resolved.manifest);
      const detected = {
        spawnsChildProcess: !!source && /child_process/.test(source.content),
        networkAccess: !!source && /(?:\bfetch\s*\(|[^.\w]https?\.request|net\.connect)/.test(source.content),
        filesystemWrites:
          !!source && /(?:writeFileSync|appendFileSync|mkdirSync|rmSync|unlinkSync|renameSync)/.test(source.content),
      };

      return JSON.stringify(
        {
          ok: true,
          id: resolved.manifest.id,
          staged: resolved.staged,
          declaredPermissions: resolved.manifest.permissions,
          detectedNeeds: detected,
          gaps: {
            exec: detected.spawnsChildProcess && resolved.manifest.permissions.exec.length === 0,
            net: detected.networkAccess && !resolved.manifest.permissions.net,
            fsWrite: detected.filesystemWrites && resolved.manifest.permissions.fs.write.length === 0,
          },
          promptSlots: resolved.manifest.prompts.map((prompt) => ({
            slot: prompt.slot,
            id: prompt.id,
            priority: prompt.priority,
            budgetTokens: prompt.budgetTokens,
          })),
        },
        null,
        2,
      );
    },
  };
}

/**
 * Provenance gate for agent-driven activation.
 *
 * A project-scope plugin directory is writable by the agent, so a scaffolded
 * plugin that loses its `.provenance.json` record (and its `author` field) would
 * otherwise be promoted to `user` trust by the host. The tool path therefore
 * requires either the signed record written at scaffold time or an explicit
 * operator override under `plugins.trust.<id>`. A human running `/plugin enable`
 * makes the trust decision directly and is not gated here.
 */
async function provenanceRequiredErrors(manifest: PluginManifest, dir: string): Promise<string[]> {
  const { readProvenance, PROVENANCE_FILE } = await loadProvenance();
  if (readProvenance(dir)) return [];
  const { getTrustOverride } = await loadTrust();
  if (getTrustOverride(manifest.id)) return [];
  return [
    `provenance_required: project-scope plugin "${manifest.id}" has no signed ${PROVENANCE_FILE} record; ` +
      `re-scaffold it with plugin_scaffold or grant operator trust via plugins.trust.${manifest.id}`,
  ];
}

function enableTool(): Tool {
  return {
    name: "plugin_enable",
    description:
      "Validate, promote and activate a staged plugin for this project, then hot-reload the runtime so its tools become callable in this session. Refuses plugins with validation errors.",
    parameters: {
      type: "object",
      properties: { id: { type: "string", description: "Plugin id (folder name)." } },
      required: ["id"],
    },
    async execute(args: Record<string, unknown>, cwd?: string) {
      const resolved = await resolvePlugin(String(args.id || ""), workspaceRoot(cwd));
      if (!resolved) return JSON.stringify({ ok: false, error: "plugin not found" });

      const {
        analyzePluginEntry,
        resolveTrustLevel,
        provenanceFindings,
        operatorTrustFindings,
        validateTrustPolicy,
        summarizePermissions,
      } = await loadTrust();
      const { manifest, issues } = resolved;
      const staticFindings = analyzePluginEntry(manifest);
      const expectedTrust = resolveTrustLevel({ staged: false, scope: "project", manifest });
      // Mirror the host gates so activation refuses up front instead of
      // promoting a plugin that the next reload would quarantine.
      const securityFindings = [
        ...provenanceFindings(manifest),
        ...operatorTrustFindings({ scope: "project", manifest }),
      ];
      const provenanceErrors = await provenanceRequiredErrors(manifest, resolved.dir);
      const errors = [
        ...issues.filter((issue) => issue.severity === "error").map((issue) => `${issue.code}: ${issue.message}`),
        ...staticFindings.errors,
        ...securityFindings.map((issue) => `${issue.code}: ${issue.message}`),
        ...validateTrustPolicy(manifest, expectedTrust).errors,
        ...provenanceErrors,
      ];
      if (errors.length > 0) {
        const onlyProvenance = provenanceErrors.length > 0 && errors.length === provenanceErrors.length;
        return JSON.stringify(
          {
            ok: false,
            error: onlyProvenance
              ? "plugin provenance is required before activation"
              : "plugin has validation errors; fix them before activation",
            id: manifest.id,
            errors,
          },
          null,
          2,
        );
      }

      const { pluginHost } = await loadPluginHost();
      const { promoteStagedPlugin, setPluginActive } = await loadLifecycle();

      const alreadyActive = !resolved.staged
        && pluginHost.getStatuses().some((status) => (status.id === manifest.id || status.dirName === manifest.id) && status.active);

      const root = workspaceRoot(cwd);
      let promotedDir = path.relative(root, resolved.dir).replace(/\\/g, "/");
      if (resolved.staged) {
        const promoted = promoteStagedPlugin(manifest.id, root);
        if (!promoted.ok) return JSON.stringify({ ok: false, error: promoted.error || "promotion failed" }, null, 2);
        promotedDir = promoted.dir || `plugins/${manifest.id}`;
      }

      const activation = alreadyActive
        ? { active: [manifest.id], changed: false }
        : setPluginActive(root, manifest.id, true);

      let reloaded = true;
      let reloadError: string | undefined;
      try {
        const { refreshDynamicHooks } = await import("./index.js");
        refreshDynamicHooks();
      } catch (error: any) {
        reloaded = false;
        reloadError = error?.message || String(error);
      }

      const status = pluginHost
        .getStatuses()
        .find((entry) => entry.id === manifest.id || entry.dirName === manifest.id);
      const tools = pluginHost
        .getToolEntries()
        .filter((entry) => entry.pluginId === manifest.id)
        .map((entry) => entry.tool.name);

      return JSON.stringify(
        {
          ok: reloaded,
          id: manifest.id,
          dir: promotedDir,
          promoted: resolved.staged,
          alreadyActive,
          active: status?.active ?? activation.active.includes(manifest.id),
          trust: status?.trust ?? expectedTrust,
          permissions: summarizePermissions(manifest),
          tools,
          reloaded,
          reloadError,
          next: tools.length
            ? [
                `describe_tool(names:${JSON.stringify(tools)}) if the schema is not exposed yet`,
                `call ${tools[0]}`,
                `/plugin logs ${manifest.id} for first-run output`,
              ]
            : ["/plugin info " + manifest.id],
          note: "Activation is per project and reversible with /plugin disable <id>.",
        },
        null,
        2,
      );
    },
  };
}

export const pluginScaffoldTool = scaffoldTool();
export const pluginValidateTool = validateTool();
export const pluginTestTool = testTool();
export const pluginDiffTool = diffTool();
export const pluginEnableTool = enableTool();

export const pluginAuthoringTools: Tool[] = [
  pluginScaffoldTool,
  pluginValidateTool,
  pluginTestTool,
  pluginDiffTool,
  pluginEnableTool,
];
