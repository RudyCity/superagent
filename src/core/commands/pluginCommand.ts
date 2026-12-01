/**
 * `/plugin` — inspect and toggle plugin contributions.
 *
 * Plugins are the successor of internal hooks: one folder can contribute tools,
 * slash commands, event hooks, prompt slots and skills. `/ih` remains as the
 * legacy alias for scaffolding and development.
 */

import fs from "fs";
import { SlashCommand, SlashCommandContext } from "./types.js";
import { registry } from "./registry.js";
import { pluginHost, type PluginStatus } from "../plugins/host.js";
import {
  promoteStagedPlugin,
  setPluginActive,
  stagingDirFor,
  tailPluginLog,
} from "../plugins/lifecycle.js";
import { internalHooksCommand } from "./internalHooksCommand.js";

const USAGE = [
  "Usage:",
  "  /plugin list                 - List discovered and staged plugins",
  "  /plugin info <id|dir>        - Show contributions, trust, permissions and issues",
  "  /plugin doctor               - Runtime health: registrations, trust, diagnostics",
  "  /plugin logs [id] [lines]    - Tail plugins/hooks.log, optionally for one plugin",
  "  /plugin enable <id|dir>      - Activate (and promote) a plugin for this project",
  "  /plugin disable <id|dir>     - Deactivate a plugin for this project",
  "  /plugin discard <id>         - Delete a staged plugin folder (never loaded)",
  "  /plugin reload               - Re-read every manifest and rebuild registrations",
  "  /plugin migrate [id|--all]   - Convert legacy hook.json manifests to plugin.json",
  "  /plugin init <name>          - Scaffold a new plugin folder",
  "  /plugin dev <name>           - Set workspace focus and run the dev loop",
  "  /plugin active               - Interactive activation picker",
].join("\n");

function statusLabel(status: PluginStatus): string {
  if (status.status === "loaded") return status.active ? "active" : "inactive";
  return status.status;
}

function describeKinds(status: PluginStatus): string {
  const kinds: string[] = [];
  if (status.toolNames.length) kinds.push("tool");
  if (status.commandNames.length) kinds.push("command");
  if (status.eventNames.length) kinds.push("event");
  if (kinds.length === 0) kinds.push("no-contribution");
  return kinds.join(",");
}

function findStatus(pluginId: string): PluginStatus | undefined {
  const needle = pluginId.toLowerCase();
  return [...pluginHost.getStatuses(), ...pluginHost.getStagedStatuses()].find(
    (status) => status.id.toLowerCase() === needle || status.dirName.toLowerCase() === needle,
  );
}

async function reloadRuntime(): Promise<void> {
  try {
    const { refreshDynamicHooks } = await import("../tools/index.js");
    refreshDynamicHooks();
  } catch (error) {
    console.error("[Plugin Command] Failed to hot-reload plugins:", error);
  }
}

function renderList(ctx: SlashCommandContext): void {
  const statuses = [...pluginHost.getStatuses(), ...pluginHost.getStagedStatuses()];
  if (statuses.length === 0) {
    ctx.addLine({
      type: "system",
      content:
        "No plugins found. Create one with `/plugin init <name>` or place a folder under plugins/.",
      timestamp: Date.now(),
    });
    return;
  }

  const loaded = statuses.filter((status) => status.status === "loaded").length;
  const inactive = statuses.filter((status) => status.active && status.status !== "loaded").length;
  const quarantined = statuses.filter((status) => status.status === "quarantined").length;
  const staged = statuses.filter((status) => status.status === "staged").length;

  const lines = [
    `Plugins — ${loaded} loaded, ${inactive} inactive, ${staged} staged, ${quarantined} quarantined`,
    "",
  ];
  for (const status of statuses) {
    const legacy = status.legacy ? " [legacy hook.json]" : "";
    lines.push(
      `- ${status.id} (${status.dirName}) — ${statusLabel(status)}  kinds: ${describeKinds(status)}${legacy}`,
    );
    for (const issue of status.issues.filter((entry) => entry.severity === "error")) {
      lines.push(`    ! ${issue.code}: ${issue.message}`);
    }
  }

  const diagnostics = pluginHost.getDiagnostics();
  if (diagnostics.length > 0) {
    lines.push("", "Diagnostics:");
    for (const diagnostic of diagnostics) {
      lines.push(`- [${diagnostic.level}] ${diagnostic.code}: ${diagnostic.message}`);
    }
  }

  ctx.addLine({ type: "system", content: lines.join("\n"), timestamp: Date.now() });
}

function renderInfo(ctx: SlashCommandContext, pluginId: string): void {
  const status = findStatus(pluginId);
  if (!status) {
    ctx.addLine({
      type: "error",
      content: `Plugin "${pluginId}" not found. Run /plugin list to see discovered plugins.`,
      timestamp: Date.now(),
    });
    return;
  }

  const lines = [
    `Plugin: ${status.id}`,
    `Folder: ${status.dirName}${status.legacy ? " (legacy hook.json)" : ""}`,
    `Status: ${statusLabel(status)}`,
    `Manifest: ${status.sourceFile || "(none)"}`,
    `Trust: ${status.trust}`,
    `Permissions: net=${status.permissions.net ? "on" : "off"} | exec=[${status.permissions.exec.join(", ")}] | ` +
      `fsWrite=[${status.permissions.fsWrite.join(", ")}] | env=[${status.permissions.env.join(", ")}]`,
    `Tools: ${status.toolNames.join(", ") || "(none)"}`,
    `Commands: ${status.commandNames.map((name) => `/${name}`).join(", ") || "(none)"}`,
    `Events: ${status.eventNames.join(", ") || "(none)"}`,
    `Prompts: ${status.promptIds.join(", ") || "(none)"}`,
  ];
  if (status.issues.length > 0) {
    lines.push("Issues:");
    for (const issue of status.issues) lines.push(`- [${issue.severity}] ${issue.code}: ${issue.message}`);
  }
  ctx.addLine({ type: "system", content: lines.join("\n"), timestamp: Date.now() });
}

function renderDoctor(ctx: SlashCommandContext): void {
  const statuses = pluginHost.getStatuses();
  const diagnostics = pluginHost.getDiagnostics();
  const stats = pluginHost.getRuntimeStats();
  const byTrust = statuses.reduce<Record<string, number>>((accumulator, status) => {
    accumulator[status.trust] = (accumulator[status.trust] || 0) + 1;
    return accumulator;
  }, {});

  const lines = [
    `Plugins: ${statuses.filter((status) => status.status === "loaded").length} loaded, ` +
      `${statuses.filter((status) => status.status === "quarantined").length} quarantined, ` +
      `${statuses.filter((status) => status.active && status.status !== "loaded").length} inactive, ` +
      `${pluginHost.getStagedStatuses().length} staged`,
    `Registered — tools: ${stats.tools}, commands: ${stats.commands}, events: ${stats.events}, prompts: ${stats.prompts}`,
    `Trust — ${Object.entries(byTrust).map(([level, count]) => `${level}: ${count}`).join(", ") || "none"}`,
    `Legacy manifests: ${statuses.filter((status) => status.legacy).map((status) => status.id).join(", ") || "none"}`,
  ];

  const issues = statuses.flatMap((status) =>
    status.issues.map((issue) => `${status.id}: [${issue.severity}] ${issue.code} — ${issue.message}`),
  );
  if (issues.length) lines.push("Issues:", ...issues.map((issue) => `- ${issue}`));

  if (diagnostics.length) {
    lines.push("Diagnostics:", ...diagnostics.map((diagnostic) => `- [${diagnostic.level}] ${diagnostic.message}`));
  }
  if (issues.length === 0 && diagnostics.length === 0) lines.push("No issues detected.");
  ctx.addLine({ type: "system", content: lines.join("\n"), timestamp: Date.now() });
}

function renderLogs(ctx: SlashCommandContext, pluginId: string | undefined, requestedLines: string | undefined): void {
  const rawLines = pluginId && /^\d+$/.test(pluginId) ? pluginId : requestedLines;
  const lineCount = Math.max(1, Math.min(400, Number.parseInt(rawLines || "40", 10) || 40));
  const forPlugin = pluginId && !/^\d+$/.test(pluginId) ? pluginId : undefined;
  const result = tailPluginLog(forPlugin || "", lineCount);

  if (result.lines.length === 0) {
    ctx.addLine({
      type: "system",
      content: "No plugin log yet (plugins/hooks.log is created on first execution).",
      timestamp: Date.now(),
    });
    return;
  }

  const heading = forPlugin
    ? `${result.path} — entries for "${forPlugin}"${result.matched ? "" : " (none matched; showing the tail)"}`
    : result.path;
  ctx.addLine({
    type: "system",
    content: `${heading}\n\n${result.lines.join("\n")}`,
    timestamp: Date.now(),
  });
}

function setEnabled(ctx: SlashCommandContext, pluginId: string, enabled: boolean): void {
  let status = findStatus(pluginId);

  // A staged plugin is promoted only by an explicit human enable command.
  if (status?.status === "staged") {
    if (!enabled) {
      ctx.addLine({
        type: "error",
        content: `Plugin "${status.id}" is staged, not active. Use /plugin enable ${status.id} to promote it.`,
        timestamp: Date.now(),
      });
      return;
    }
    const promoted = promoteStagedPlugin(status.dirName);
    if (!promoted.ok) {
      ctx.addLine({ type: "error", content: promoted.error || "Promotion failed.", timestamp: Date.now() });
      return;
    }
    ctx.addLine({
      type: "system",
      content: `Promoted staged plugin "${promoted.id}" into ${promoted.dir}.`,
      timestamp: Date.now(),
    });
    status = findStatus(promoted.id);
  }

  if (!status) {
    ctx.addLine({
      type: "error",
      content: `Plugin "${pluginId}" not found. Run /plugin list to see discovered plugins.`,
      timestamp: Date.now(),
    });
    return;
  }
  if (enabled && status.status === "quarantined") {
    ctx.addLine({
      type: "error",
      content: `Plugin "${status.id}" is quarantined and cannot be enabled. Fix its manifest issues first.`,
      timestamp: Date.now(),
    });
    return;
  }

  const activation = setPluginActive(process.cwd(), status.dirName, enabled);
  void reloadRuntime();

  ctx.addLine({
    type: "system",
    content: `${enabled ? "Enabled" : "Disabled"} plugin "${status.id}" (trust: ${status.trust}). ` +
      `Permissions — net=${status.permissions.net ? "on" : "off"}, exec=[${status.permissions.exec.join(", ")}], ` +
      `fsWrite=[${status.permissions.fsWrite.join(", ")}]. ` +
      `Active plugins: ${activation.active.join(", ") || "none"}`,
    timestamp: Date.now(),
  });
}

function renderReload(ctx: SlashCommandContext): void {
  pluginHost.reload();
  void reloadRuntime();
  const stats = pluginHost.getRuntimeStats();
  ctx.addLine({
    type: "system",
    content: `Reloaded plugins — tools: ${stats.tools}, commands: ${stats.commands}, events: ${stats.events}, prompts: ${stats.prompts}.`,
    timestamp: Date.now(),
  });
}

function discardStaged(ctx: SlashCommandContext, pluginId: string): void {
  const status = pluginHost.getStagedStatuses().find(
    (entry) => entry.id.toLowerCase() === pluginId.toLowerCase() || entry.dirName.toLowerCase() === pluginId.toLowerCase(),
  );
  if (!status) {
    ctx.addLine({
      type: "error",
      content: `No staged plugin "${pluginId}". Only plugins under plugins/.staging/ can be discarded.`,
      timestamp: Date.now(),
    });
    return;
  }
  try {
    fs.rmSync(stagingDirFor(status.dirName), { recursive: true, force: true });
    pluginHost.reload();
    ctx.addLine({ type: "system", content: `Discarded staged plugin "${status.id}".`, timestamp: Date.now() });
  } catch (error: any) {
    ctx.addLine({ type: "error", content: `Failed to discard "${status.id}": ${error?.message || error}`, timestamp: Date.now() });
  }
}

export const pluginCommand: SlashCommand = {
  name: "plugin",
  aliases: ["plugins"],
  description: "List, inspect, enable, or disable plugins (tools, commands, event hooks, prompts, skills).",
  async execute(args: string, ctx: SlashCommandContext) {
    const parts = args.trim().split(/\s+/).filter(Boolean);
    const subCommand = (parts[0] || "list").toLowerCase();
    const target = parts[1];

    if (subCommand === "list" || subCommand === "ls" || subCommand === "status") {
      renderList(ctx);
      return;
    }

    if (subCommand === "info" || subCommand === "show") {
      if (!target) {
        ctx.addLine({ type: "error", content: "Usage: /plugin info <id|dir>", timestamp: Date.now() });
        return;
      }
      renderInfo(ctx, target);
      return;
    }

    if (subCommand === "doctor") {
      renderDoctor(ctx);
      return;
    }

    if (subCommand === "logs" || subCommand === "log") {
      renderLogs(ctx, target, parts[2]);
      return;
    }

    if (subCommand === "reload") {
      renderReload(ctx);
      return;
    }

    if (subCommand === "discard") {
      if (!target) {
        ctx.addLine({ type: "error", content: "Usage: /plugin discard <id>", timestamp: Date.now() });
        return;
      }
      discardStaged(ctx, target);
      return;
    }

    if (subCommand === "migrate") {
      const { migrateAllPlugins, migratePlugin } = await import("../plugins/migrate.js");
      const results = !target || target === "--all" ? migrateAllPlugins() : [migratePlugin(target)];
      if (results.length === 0) {
        ctx.addLine({ type: "system", content: "No legacy hook.json plugins found to migrate.", timestamp: Date.now() });
        return;
      }
      const lines = results.map((result) =>
        result.ok
          ? `- ${result.id}: migrated to plugin.json (backup: hook.json.bak)`
          : `- ${result.id}: ${result.error}`,
      );
      ctx.addLine({ type: "system", content: `Migration results:\n${lines.join("\n")}`, timestamp: Date.now() });
      return;
    }

    if (subCommand === "enable" || subCommand === "disable") {
      if (!target) {
        ctx.addLine({ type: "error", content: `Usage: /plugin ${subCommand} <id|dir>`, timestamp: Date.now() });
        return;
      }
      setEnabled(ctx, target, subCommand === "enable");
      return;
    }

    // Scaffolding, development focus and the interactive picker stay in the
    // legacy command until the M1 plugin scaffold lands.
    if (subCommand === "init" || subCommand === "dev" || subCommand === "active") {
      await internalHooksCommand.execute(args, ctx);
      return;
    }

    ctx.addLine({ type: "error", content: USAGE, timestamp: Date.now() });
  },
};

registry.register(pluginCommand);
