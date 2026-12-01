/**
 * Plugin authoring tools (M1).
 *
 * These tools let the primary agent scaffold, lint, dry-run and diff a plugin
 * without enabling it. Nothing here activates a contribution: a scaffolded
 * plugin stays in `plugins/.staging/` until a human enables it.
 */

import fs from "fs";
import os from "os";
import path from "path";
import type { Tool } from "./types.js";
import { executeHookCommand } from "../plugins/runtime.js";
import { analyzePluginEntry, readPluginEntry } from "../plugins/trust.js";
import {
  PLUGIN_SCHEMA_V2,
  readPluginManifest,
  type ManifestIssue,
  type PluginManifest,
} from "../plugins/manifest.js";

const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{1,48}$/;
const TEST_TIMEOUT_MS = 10_000;

interface ResolvedPlugin {
  dir: string;
  staged: boolean;
  manifest: PluginManifest;
  issues: ManifestIssue[];
}

function stagingRoot(): string {
  return path.join(process.cwd(), "plugins", ".staging");
}

function hasManifest(dir: string): boolean {
  return fs.existsSync(path.join(dir, "plugin.json")) || fs.existsSync(path.join(dir, "hook.json"));
}

function resolvePlugin(id: string): ResolvedPlugin | null {
  const slug = String(id || "").trim();
  if (!SLUG_PATTERN.test(slug)) return null;

  const candidates = [
    { dir: path.join(stagingRoot(), slug), staged: true },
    { dir: path.join(process.cwd(), "plugins", slug), staged: false },
    { dir: path.join(process.cwd(), "internal-hooks", slug), staged: false },
  ];

  for (const candidate of candidates) {
    if (!fs.existsSync(candidate.dir) || !hasManifest(candidate.dir)) continue;
    const { manifest, issues } = readPluginManifest(candidate.dir, slug);
    if (!manifest) continue;
    return { dir: candidate.dir, staged: candidate.staged, manifest, issues };
  }
  return null;
}

function renderScaffold(id: string, kinds: string[], description: string): Record<string, string> {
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
    version: "0.1.0",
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
    "README.md": `# ${id}\n\n${description}\n\n## Usage\n\n- Validate: \`/plugin validate ${id}\`\n- Dry run: \`/plugin test ${id}\`\n- Enable after review: \`/plugin enable ${id}\`\n`,
    "CHANGELOG.md": `# Changelog\n\n## [0.1.0] - ${new Date().toISOString().split("T")[0]}\n\n### Added\n- Initial scaffold.\n`,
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
    async execute(args: Record<string, unknown>) {
      const id = String(args.id || "").trim();
      if (!SLUG_PATTERN.test(id)) {
        return JSON.stringify({ ok: false, error: "id must match ^[a-z0-9][a-z0-9-]{1,48}$" });
      }
      if (resolvePlugin(id)) {
        return JSON.stringify({ ok: false, error: `plugin '${id}' already exists` });
      }

      const kinds = Array.isArray(args.kinds) ? args.kinds.map(String) : ["tool"];
      const invalid = kinds.filter((kind) => !["tool", "command", "event", "prompt", "skill"].includes(kind));
      if (invalid.length) {
        return JSON.stringify({ ok: false, error: `unknown kinds: ${invalid.join(", ")}` });
      }

      const dir = path.join(stagingRoot(), id);
      const files = renderScaffold(id, kinds, String(args.description || `Plugin ${id}.`));
      for (const [relative, content] of Object.entries(files)) {
        const target = path.join(dir, relative);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, content, "utf-8");
      }

      return JSON.stringify(
        {
          ok: true,
          id,
          dir: path.relative(process.cwd(), dir).replace(/\\/g, "/"),
          staged: true,
          files: Object.keys(files),
          next: [`plugin_validate({id:'${id}'})`, `plugin_test({id:'${id}'})`, "plugin_enable requires human approval"],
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
    async execute(args: Record<string, unknown>) {
      const resolved = resolvePlugin(String(args.id || ""));
      if (!resolved) return JSON.stringify({ ok: false, error: "plugin not found" });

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
    async execute(args: Record<string, unknown>) {
      const resolved = resolvePlugin(String(args.id || ""));
      if (!resolved) return JSON.stringify({ ok: false, error: "plugin not found" });

      const contributionName = String(args.contribution || "");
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
            context: { cwd: process.cwd(), dryRun: true },
            config: resolved.manifest.config.defaults,
          });

      const startedAt = Date.now();
      try {
        const result = await executeHookCommand(
          contribution.run.exec,
          process.cwd(),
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
    async execute(args: Record<string, unknown>) {
      const resolved = resolvePlugin(String(args.id || ""));
      if (!resolved) return JSON.stringify({ ok: false, error: "plugin not found" });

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

export const pluginScaffoldTool = scaffoldTool();
export const pluginValidateTool = validateTool();
export const pluginTestTool = testTool();
export const pluginDiffTool = diffTool();

export const pluginAuthoringTools: Tool[] = [
  pluginScaffoldTool,
  pluginValidateTool,
  pluginTestTool,
  pluginDiffTool,
];
