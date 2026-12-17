/**
 * Plugin lifecycle helpers shared by the CLI command and the HTTP surface (M4).
 *
 * Keeping promotion, activation and log reading here means `/plugin enable`,
 * `POST /api/plugins/:id/action` and the desktop panel cannot drift apart.
 */

import fs from "fs";
import path from "path";
import {
  getActiveHooksForProject,
  pluginHost,
  saveActiveHooksForProject,
} from "./host.js";

const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{1,48}$/;

export interface PromoteResult {
  ok: boolean;
  id: string;
  dir?: string;
  error?: string;
}

export interface ActivationResult {
  active: string[];
  changed: boolean;
}

export function stagingDirFor(id: string, root: string = process.cwd()): string {
  return path.join(root, "plugins", ".staging", String(id || "").trim());
}

export function hasManifest(dir: string): boolean {
  return fs.existsSync(path.join(dir, "plugin.json")) || fs.existsSync(path.join(dir, "hook.json"));
}

/** Move a reviewed staging folder into `plugins/<id>/` and reload. */
export function promoteStagedPlugin(id: string, root: string = process.cwd()): PromoteResult {
  const slug = String(id || "").trim();
  if (!SLUG_PATTERN.test(slug)) {
    return { ok: false, id: slug, error: "id must match ^[a-z0-9][a-z0-9-]{1,48}$" };
  }

  const stagedDir = stagingDirFor(slug, root);
  if (!hasManifest(stagedDir)) {
    return { ok: false, id: slug, error: `no staged plugin at plugins/.staging/${slug}` };
  }
  const targetDir = path.join(root, "plugins", slug);
  if (fs.existsSync(targetDir)) {
    return { ok: false, id: slug, error: `plugins/${slug} already exists` };
  }

  try {
    fs.renameSync(stagedDir, targetDir);
  } catch (error: any) {
    return { ok: false, id: slug, error: `promotion failed: ${error?.message || error}` };
  }

  pluginHost.reload();
  return { ok: true, id: slug, dir: `plugins/${slug}` };
}

/**
 * Active plugin directory names for a workspace. When no explicit list is stored
 * every non-quarantined, non-staged plugin counts as active — the same rule the
 * loader uses.
 */
export function activeDirNames(workspacePath: string): string[] {
  const stored = getActiveHooksForProject(workspacePath);
  if (stored !== null) return [...stored];
  return pluginHost
    .getStatuses()
    .filter((status) => status.status !== "quarantined" && status.status !== "staged")
    .map((status) => status.dirName);
}

/** Enable or disable one plugin for a workspace and persist the list. */
export function setPluginActive(workspacePath: string, idOrDir: string, enabled: boolean): ActivationResult {
  const status = pluginHost
    .getStatuses()
    .find((entry) => entry.id === idOrDir || entry.dirName === idOrDir);
  if (!status) {
    return { active: activeDirNames(workspacePath), changed: false };
  }

  const next = new Set(activeDirNames(workspacePath));
  const before = next.size;
  if (enabled) next.add(status.dirName);
  else next.delete(status.dirName);

  saveActiveHooksForProject(workspacePath, Array.from(next));
  pluginHost.reload();
  return { active: Array.from(next), changed: next.size !== before || enabled !== status.active };
}

export interface PluginLogResult {
  path: string;
  lines: string[];
  matched: boolean;
}

/**
 * Tail `plugins/hooks.log`, preferring blocks that mention the plugin. Blocks are
 * separated by the runner's dashed divider, which keeps multi-line output intact.
 */
export function tailPluginLog(pluginId: string, maxLines = 80): PluginLogResult {
  const logPath = path.join(process.cwd(), "plugins", "hooks.log");
  if (!fs.existsSync(logPath)) return { path: "plugins/hooks.log", lines: [], matched: false };

  let content = "";
  try {
    content = fs.readFileSync(logPath, "utf-8");
  } catch {
    return { path: "plugins/hooks.log", lines: [], matched: false };
  }

  const blocks = content
    .split(/-{20,}\r?\n?/)
    .map((block) => block.trim())
    .filter(Boolean);
  const needle = String(pluginId || "").trim();

  const matching = needle
    ? blocks.filter((block) => block.toLowerCase().includes(needle.toLowerCase()))
    : [];
  const selected = (matching.length ? matching : blocks).slice(-Math.max(1, maxLines));
  const lines = selected.join("\n--------------------------------------------------------------------------------\n").split(/\r?\n/);

  return {
    path: "plugins/hooks.log",
    lines: lines.slice(-Math.max(1, maxLines)),
    matched: matching.length > 0,
  };
}
