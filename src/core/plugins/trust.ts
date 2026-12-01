/**
 * Plugin trust and static authoring analysis (M2).
 *
 * A plugin's trust level decides what it may do before a human enables it:
 * staged plugins never load, agent-authored plugins cannot self-enable and may
 * not use the network or veto events, and user-installed plugins load normally.
 */

import fs from "fs";
import path from "path";
import { loadModelConfig, mutateModelConfig } from "../config/jsonConfig.js";
import type { PluginManifest, PluginTrust } from "./manifest.js";

export type TrustLevel = PluginTrust;

const MAX_ENTRY_BYTES = 200_000;

export interface StaticFindings {
  errors: string[];
  warnings: string[];
}

export interface PermissionSummary {
  fsRead: string[];
  fsWrite: string[];
  net: boolean;
  exec: string[];
  env: string[];
}

export function summarizePermissions(manifest: PluginManifest): PermissionSummary {
  return {
    fsRead: manifest.permissions.fs.read,
    fsWrite: manifest.permissions.fs.write,
    net: manifest.permissions.net,
    exec: manifest.permissions.exec.map((entry) => entry.bin),
    env: manifest.permissions.env.read,
  };
}

/** Human/agent overrides persisted in model-config.json. */
export function getTrustOverride(pluginId: string): TrustLevel | undefined {
  try {
    const config = loadModelConfig() as any;
    const value = config?.plugins?.trust?.[pluginId];
    return value === "agent" || value === "user" || value === "bundled" ? value : undefined;
  } catch {
    return undefined;
  }
}

export function setTrustOverride(pluginId: string, level: TrustLevel): void {
  mutateModelConfig((config: any) => {
    if (!config.plugins) config.plugins = {};
    if (!config.plugins.trust) config.plugins.trust = {};
    config.plugins.trust[pluginId] = level;
  });
}

export function resolveTrustLevel(input: {
  staged: boolean;
  scope: "project" | "user";
  manifest: PluginManifest;
}): TrustLevel {
  if (input.staged) return "staged";
  const override = getTrustOverride(input.manifest.id);
  if (override) return override;
  if (input.scope === "user") return "user";
  if ((input.manifest as any).author === "agent") return "agent";
  return "user";
}

/** Trust policy that cannot be waived by the manifest itself. */
export function validateTrustPolicy(manifest: PluginManifest, trust: TrustLevel): StaticFindings {
  const findings: StaticFindings = { errors: [], warnings: [] };
  if (trust === "staged") {
    findings.errors.push("staged plugins are never loaded until a human enables them");
  }
  if (trust === "agent") {
    if (manifest.permissions.net) {
      findings.errors.push("agent-authored plugins may not request network access");
    }
    if (manifest.events.some((event) => event.canDeny)) {
      findings.errors.push("agent-authored plugins may not register veto-capable events");
    }
  }
  return findings;
}

/** Read the entrypoint once, bounded, without following paths outside the plugin. */
export function readPluginEntry(manifest: PluginManifest): { file: string; content: string } | null {
  const entry = manifest.engine.entry || "index.js";
  const root = path.resolve(manifest.dir);
  const resolved = path.resolve(manifest.dir, entry);
  if (resolved !== root && !resolved.startsWith(root + path.sep)) return null;
  try {
    const stat = fs.statSync(resolved);
    if (!stat.isFile() || stat.size > MAX_ENTRY_BYTES) return null;
    return { file: entry, content: fs.readFileSync(resolved, "utf-8") };
  } catch {
    return null;
  }
}

/** Static checks used by `plugin_validate` and by `/plugin doctor`. */
export function analyzePluginEntry(manifest: PluginManifest): StaticFindings {
  const findings: StaticFindings = { errors: [], warnings: [] };
  const source = readPluginEntry(manifest);
  if (!source) return findings;

  if (/\beval\s*\(/.test(source.content)) {
    findings.errors.push(`${source.file}: eval() is not allowed in a plugin entrypoint`);
  }
  if (/new\s+Function\s*\(/.test(source.content)) {
    findings.errors.push(`${source.file}: new Function() is not allowed in a plugin entrypoint`);
  }
  if (/child_process/.test(source.content) && manifest.permissions.exec.length === 0) {
    findings.errors.push(`${source.file}: spawns child processes but declares no permissions.exec`);
  }
  if (/(?:\bfetch\s*\(|[^.\w]https?\.request|net\.connect)/.test(source.content) && !manifest.permissions.net) {
    findings.warnings.push(`${source.file}: network access detected but permissions.net is false`);
  }
  if (/(?:writeFileSync|appendFileSync|mkdirSync|rmSync|unlinkSync|renameSync)/.test(source.content)
    && manifest.permissions.fs.write.length === 0) {
    findings.warnings.push(`${source.file}: filesystem writes detected but permissions.fs.write is empty`);
  }
  for (const required of ["README.md", "CHANGELOG.md"]) {
    if (!fs.existsSync(path.join(manifest.dir, required))) findings.warnings.push(`missing ${required}`);
  }
  return findings;
}
