/**
 * Legacy manifest migration (M3).
 *
 * Converts a `hook.json` plugin into a `plugin.json` v2 manifest without moving
 * the folder or changing its active state. The legacy file is kept as
 * `hook.json.bak` so the conversion is reversible.
 */

import fs from "fs";
import path from "path";
import { PLUGIN_SCHEMA_V2, readPluginManifest } from "./manifest.js";
import { pluginHost } from "./host.js";

const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{1,48}$/;

export interface MigrateResult {
  id: string;
  ok: boolean;
  dir?: string;
  backupPath?: string;
  error?: string;
}

function candidateRoots(): string[] {
  return ["plugins", "internal-hooks"].map((root) => path.join(process.cwd(), root));
}

/** Convert one legacy plugin directory in place. */
export function migratePlugin(id: string): MigrateResult {
  const slug = String(id || "").trim();
  if (!SLUG_PATTERN.test(slug)) {
    return { id: slug, ok: false, error: "id must match ^[a-z0-9][a-z0-9-]{1,48}$" };
  }

  let dir: string | undefined;
  for (const root of candidateRoots()) {
    const candidate = path.join(root, slug);
    if (fs.existsSync(path.join(candidate, "hook.json"))) {
      dir = candidate;
      break;
    }
  }
  if (!dir) {
    return { id: slug, ok: false, error: "no hook.json found for this plugin" };
  }
  if (fs.existsSync(path.join(dir, "plugin.json"))) {
    return { id: slug, ok: false, error: "plugin.json already exists; nothing to migrate" };
  }

  const { manifest, issues } = readPluginManifest(dir, slug);
  if (!manifest) {
    return { id: slug, ok: false, error: issues.map((issue) => issue.message).join("; ") || "manifest unreadable" };
  }

  const v2 = {
    $schema: PLUGIN_SCHEMA_V2,
    id: slug,
    name: manifest.name,
    version: manifest.version === "0.0.0" ? "1.0.0" : manifest.version,
    description: manifest.description,
    kind: manifest.kind.length ? manifest.kind : ["tool"],
    engine: { superagent: ">=1.14.0", runtime: "bun" },
    permissions: { fs: { read: ["workspace"], write: [] }, net: false, exec: [], env: { read: [] } },
    contributes: {
      tools: manifest.tools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
        tier: tool.tier,
        risk: tool.risk,
        run: { exec: tool.run.exec, timeoutMs: tool.run.timeoutMs },
      })),
      commands: manifest.commands.map((command) => ({
        name: command.name,
        aliases: command.aliases,
        description: command.description,
        run: { exec: command.run.exec, timeoutMs: command.run.timeoutMs },
      })),
      events: manifest.events.map((event) => ({
        event: event.event,
        onTools: event.onTools,
        canDeny: event.canDeny,
        canPatch: event.canPatch,
        run: { exec: event.run.exec, timeoutMs: event.run.timeoutMs },
      })),
      prompts: manifest.prompts.map((prompt) => ({
        id: prompt.id,
        slot: prompt.slot,
        when: prompt.when,
        path: prompt.path,
        priority: prompt.priority,
        budgetTokens: prompt.budgetTokens,
      })),
      skills: manifest.skills,
    },
  };

  const pluginJsonPath = path.join(dir, "plugin.json");
  const hookJsonPath = path.join(dir, "hook.json");
  const backupPath = path.join(dir, "hook.json.bak");

  fs.writeFileSync(pluginJsonPath, `${JSON.stringify(v2, null, 2)}\n`, "utf-8");
  try {
    fs.renameSync(hookJsonPath, backupPath);
  } catch (error: any) {
    fs.rmSync(pluginJsonPath, { force: true });
    return { id: slug, ok: false, error: `failed to archive hook.json: ${error?.message || error}` };
  }

  pluginHost.reload();
  return { id: slug, ok: true, dir: path.relative(process.cwd(), dir).replace(/\\/g, "/"), backupPath: "hook.json.bak" };
}

/** Migrate every legacy plugin found in the project roots. */
export function migrateAllPlugins(): MigrateResult[] {
  const results: MigrateResult[] = [];
  const seen = new Set<string>();

  for (const root of candidateRoots()) {
    if (!fs.existsSync(root)) continue;
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith(".") || seen.has(entry.name)) continue;
      if (!fs.existsSync(path.join(root, entry.name, "hook.json"))) continue;
      seen.add(entry.name);
      results.push(migratePlugin(entry.name));
    }
  }

  return results;
}
