/**
 * `/plugin` — inspect and toggle plugin contributions.
 *
 * Plugins are the successor of internal hooks: one folder can contribute tools,
 * slash commands, event hooks, prompt slots and skills. `/ih` remains as the
 * legacy alias for scaffolding and development.
 */

import fs from "fs";
import path from "path";
import { SlashCommand, SlashCommandContext } from "./types.js";
import { registry } from "./registry.js";
import { getPluginRoots, pluginHost, type PluginStatus } from "../plugins/host.js";
import {
  promoteStagedPlugin,
  setPluginActive,
  stagingDirFor,
  tailPluginLog,
} from "../plugins/lifecycle.js";
import { internalHooksCommand } from "./internalHooksCommand.js";
import { generateWebhookSecret, getWebhookSecret, setWebhookSecret } from "../plugins/webhookAuth.js";
import {
  clearTrustOverride,
  getTrustOverride,
  hasRuntimeSurfaces,
  operatorTrustFindings,
  provenanceFindings,
  resolveTrustLevel,
  setTrustOverride,
  type TrustLevel,
} from "../plugins/trust.js";
import {
  provenanceFilePath,
  readProvenance,
  verifyProvenance,
} from "../plugins/pluginProvenance.js";
import { readPluginManifest, type PluginManifest } from "../plugins/manifest.js";
import {
  clearPluginConfig,
  deletePluginConfigValue,
  getPluginConfig,
  redactPluginConfig,
  resolvePluginConfig,
  setPluginConfigValue,
} from "../plugins/pluginConfig.js";
import { readWebhookAudit } from "../plugins/webhookAudit.js";
import {
  installPlugin,
  listInstalled,
  removePlugin,
  type InstalledPlugin,
  type PluginInstallResult,
  type PluginInstallScope,
} from "../plugins/install.js";
import {
  addCatalogSource,
  catalogEntrySummary,
  findCatalogEntry,
  getCatalogSources,
  loadCatalog,
  loadCatalogs,
  removeCatalogSource,
  searchCatalog,
  type CatalogLoadResult,
  type CatalogSource,
  type CatalogSourceLoad,
} from "../plugins/catalog.js";
import {
  addTrustedKey,
  applyCatalogSignature,
  catalogSignatureSummary,
  deriveCatalogPublicKey,
  evaluateCatalogSignature,
  generateCatalogSigningKeyPair,
  signCatalogText,
  verifyCatalogSignature,
  getSignaturePolicy,
  getTrustedKeys,
  removeTrustedKey,
  type CatalogSignaturePolicy,
  type CatalogSignatureStatus,
} from "../plugins/catalogSignature.js";
import { isCacheableCatalogSource } from "../plugins/catalogCache.js";

const USAGE = [
  "Usage:",
  "  /plugin list                 - List discovered and staged plugins",
  "  /plugin info <id|dir>        - Show contributions, trust, permissions and issues",
  "  /plugin add <dir> [--project] [--force] - Install a plugin bundle (user scope by default)",
  "  /plugin remove <id>          - Uninstall a plugin bundle and drop its lockfile entry",
  "  /plugin installed            - List installed bundles from the lockfile",
  "  /plugin catalog [add <path-or-url>|remove <path>|verify [source]|refresh [source]]",
  "                               - List sources/entries, check index signatures, refresh the cache",
  "  /plugin catalog trust <keyId> <pem-file-or-inline>",
  "                               - Trust one ed25519 signer of catalog indexes",
  "  /plugin catalog untrust <keyId>",
  "                               - Drop a trusted catalog signer",
  "  /plugin catalog keygen <keyId> [--out <path>] [--trust] [--force] [--json]",
  "                               - Generate an ed25519 signing keypair (private key file + public key)",
  "  /plugin catalog sign <index-file> <keyId> <private-key-path> [--json]",
  "                               - Sign an index in place and verify the signature immediately",
  "  /plugin search <query>       - Search catalog entries, including installed versions",
  "  /plugin show <id>            - Show one catalog entry: version, source, integrity pin",
  "  /plugin install <id> [--project] [--force]",
  "                               - Install a catalog entry (installing never grants trust)",
  "  /plugin update [<id>|--all] [--project]",
  "                               - Reinstall installed entries whose catalog version changed",
  "  /plugin doctor               - Runtime health: registrations, trust, diagnostics",
  "  /plugin logs [id] [lines]    - Tail plugins/hooks.log, optionally for one plugin",
  "  /plugin enable <id|dir>      - Activate (and promote) a plugin for this project",
  "  /plugin disable <id|dir>     - Deactivate a plugin for this project",
  "  /plugin discard <id>         - Delete a staged plugin folder (never loaded)",
  "  /plugin reload               - Re-read every manifest and rebuild registrations",
  "  /plugin migrate [id|--all]   - Convert legacy hook.json manifests to plugin.json",
  "  /plugin secret <id> [--generate|--clear|<value>]",
  "                               - Manage the HMAC secret for a plugin's public webhooks",
  "  /plugin config <id> [<key> [<value>|--clear]]",
  "                               - Show resolved config, set one key, or clear operator overrides",
  "  /plugin webhooks [id] [lines]",
  "                               - Tail the webhook audit trail (config dir: logs/plugin-webhooks.log)",
  "  /plugin trust <id> [user|agent|bundled|--clear]",
  "                               - Show, set or clear the operator trust override and runtime grant",
  "  /plugin provenance [verify] <id>",
  "                               - Inspect and verify the signed .provenance.json record",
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
  if (status.providerIds.length) kinds.push("provider");
  if (status.channelIds.length) kinds.push("channel");
  if (status.httpIds.length) kinds.push("http");
  if (status.uiIds.length) kinds.push("ui");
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

function readStatusManifest(status: PluginStatus): PluginManifest | undefined {
  try {
    return readPluginManifest(status.dir, status.dirName).manifest;
  } catch {
    return undefined;
  }
}

/** Discovery scope of a plugin; staged folders always belong to the project. */
function pluginScope(status: PluginStatus): "project" | "user" | "bundled" {
  if (status.status === "staged") return "project";
  const dir = path.resolve(status.dir);
  const found = getPluginRoots().find((entry) => path.resolve(entry.dir) === dir);
  return found?.scope || "project";
}

/**
 * Resolve trust from the current manifest instead of `status.trust`, so a just
 * written `plugins.trust.<id>` override is reflected without waiting for a
 * reload and legacy statuses without a manifest still fall back sanely.
 */
function currentTrust(status: PluginStatus): TrustLevel {
  const manifest = readStatusManifest(status);
  if (!manifest) return status.trust;
  return resolveTrustLevel({
    staged: status.status === "staged",
    scope: pluginScope(status),
    manifest,
  });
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

  // `PluginStatus` only carries http contribution ids, so the manifest is
  // re-read for the route-level `verify`/`maxBodyBytes` contract.
  const manifest = readStatusManifest(status);
  const httpIds = manifest?.http.length ? manifest.http.map((route) => route.id) : status.httpIds;
  const publicRoutes = (manifest?.http || []).filter((route) => route.auth === "public");
  const hasHttp = httpIds.length > 0 || status.httpIds.length > 0;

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
    `Providers: ${status.providerIds.join(", ") || "(none)"}`,
    `Channels: ${status.channelIds.join(", ") || "(none)"}`,
    `HTTP: ${httpIds.join(", ") || "(none)"}`,
    `UI: ${status.uiIds.join(", ") || "(none)"}`,
    `Webhook secret: ${hasHttp ? (getWebhookSecret(status.id) ? "set" : "not set") : "(no HTTP routes)"}`,
  ];
  if (publicRoutes.length > 0) {
    lines.push(`Public webhooks: ${publicRoutes.length}`);
    for (const route of publicRoutes) {
      lines.push(
        `- ${route.method} /api/plugin/${status.id}/${route.path} — auth=${route.auth}, verify=${route.verify}, ` +
          `maxBodyBytes=${route.maxBodyBytes}`,
      );
    }
  }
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

function handleSecret(ctx: SlashCommandContext, pluginId: string, action: string | undefined): void {
  const status = findStatus(pluginId);
  if (!status) {
    ctx.addLine({
      type: "error",
      content: `Plugin "${pluginId}" not found. Run /plugin list to see discovered plugins.`,
      timestamp: Date.now(),
    });
    return;
  }
  if (status.httpIds.length === 0) {
    ctx.addLine({
      type: "system",
      content: `Plugin "${status.id}" contributes no HTTP routes, so it needs no webhook secret.`,
      timestamp: Date.now(),
    });
    return;
  }

  if (!action) {
    const configured = getWebhookSecret(status.id);
    ctx.addLine({
      type: "system",
      content:
        `Webhook secret for "${status.id}": ${configured ? "set" : "not set"}. ` +
        `Use /plugin secret ${status.id} --generate to create one, --clear to remove it, or pass a value to set it.`,
      timestamp: Date.now(),
    });
    return;
  }

  if (action === "--clear") {
    setWebhookSecret(status.id, null);
    ctx.addLine({ type: "system", content: `Cleared webhook secret for "${status.id}".`, timestamp: Date.now() });
    return;
  }

  const secret = action === "--generate" ? generateWebhookSecret() : action;
  setWebhookSecret(status.id, secret);
  ctx.addLine({
    type: "system",
    content:
      `Webhook secret ${action === "--generate" ? "generated" : "saved"} for "${status.id}".\n` +
      `Secret (shown once): ${secret}\n` +
      `Sign with HMAC-SHA256 over "<timestamp>.<rawBody>" and send ` +
      `x-superagent-signature: sha256=<hex> plus x-superagent-timestamp: <ms>.`,
    timestamp: Date.now(),
  });
}

function parseConfigValue(raw: string): string | number | boolean {
  if (raw === "true") return true;
  if (raw === "false") return false;
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(raw)) {
    const numeric = Number(raw);
    if (Number.isFinite(numeric)) return numeric;
  }
  return raw;
}

function maskedConfigValue(key: string, value: unknown): string {
  return redactPluginConfig({ [key]: value })[key];
}

function handleConfig(
  ctx: SlashCommandContext,
  pluginId: string,
  key: string | undefined,
  value: string | undefined,
): void {
  const status = findStatus(pluginId);
  if (!status) {
    ctx.addLine({
      type: "error",
      content: `Plugin "${pluginId}" not found. Run /plugin list to see discovered plugins.`,
      timestamp: Date.now(),
    });
    return;
  }

  const manifest = readStatusManifest(status);
  const defaults = manifest ? Object.keys(manifest.config.defaults).length : 0;
  const resolved = manifest ? resolvePluginConfig(manifest) : getPluginConfig(status.id);

  if (key === "--clear") {
    if (value !== undefined) {
      ctx.addLine({
        type: "error",
        content: `Usage: /plugin config ${status.id} <key> [<value>|--clear]`,
        timestamp: Date.now(),
      });
      return;
    }
    try {
      const cleared = clearPluginConfig(status.id);
      ctx.addLine({
        type: "system",
        content: cleared
          ? `Cleared all operator overrides for "${status.id}"${defaults ? " (manifest defaults still apply)" : ""}.`
          : `No operator overrides to clear for "${status.id}".`,
        timestamp: Date.now(),
      });
    } catch (error: any) {
      ctx.addLine({
        type: "error",
        content: `Failed to clear config for "${status.id}": ${error?.message || error}`,
        timestamp: Date.now(),
      });
    }
    return;
  }

  if (!key) {
    const entries = Object.entries(redactPluginConfig(resolved));
    if (entries.length === 0) {
      ctx.addLine({
        type: "system",
        content:
          `Config for "${status.id}": none — the manifest declares no defaults and no operator ` +
          `overrides are set. Set one with /plugin config ${status.id} <key> <value>.`,
        timestamp: Date.now(),
      });
      return;
    }
    const lines = [`Config for "${status.id}" (manifest defaults overlaid by plugins.config.${status.id}):`];
    for (const [entryKey, entryValue] of entries) lines.push(`- ${entryKey} = ${entryValue}`);
    lines.push(`Set a value with /plugin config ${status.id} <key> <value>; clear one with --clear.`);
    ctx.addLine({ type: "system", content: lines.join("\n"), timestamp: Date.now() });
    return;
  }

  const present = Object.prototype.hasOwnProperty.call(resolved, key);
  if (value === undefined) {
    ctx.addLine({
      type: "system",
      content: present
        ? `Config "${status.id}.${key}" = ${maskedConfigValue(key, resolved[key])}`
        : `Config "${status.id}.${key}" is not set and has no manifest default.`,
      timestamp: Date.now(),
    });
    return;
  }

  if (value === "--clear") {
    try {
      const removed = deletePluginConfigValue(status.id, key);
      ctx.addLine({
        type: "system",
        content: removed
          ? `Cleared override "${status.id}.${key}"${defaults ? " (manifest default, if any, applies again)" : ""}.`
          : `No operator override for "${status.id}.${key}".`,
        timestamp: Date.now(),
      });
    } catch (error: any) {
      ctx.addLine({
        type: "error",
        content: `Failed to clear "${status.id}.${key}": ${error?.message || error}`,
        timestamp: Date.now(),
      });
    }
    return;
  }

  try {
    setPluginConfigValue(status.id, key, parseConfigValue(value));
    const stored = getPluginConfig(status.id);
    ctx.addLine({
      type: "system",
      content: `Set "${status.id}.${key}" = ${maskedConfigValue(key, stored[key])} (plugins.config.${status.id}).`,
      timestamp: Date.now(),
    });
  } catch (error: any) {
    ctx.addLine({
      type: "error",
      content: `Failed to set "${status.id}.${key}": ${error?.message || error}`,
      timestamp: Date.now(),
    });
  }
}

const TRUST_LEVELS: TrustLevel[] = ["user", "agent", "bundled"];

/**
 * `/plugin trust <id>` — inspect the effective trust. `/plugin trust <id>
 * <level>` writes the operator override that can also act as the runtime-surface
 * grant, and `--clear` drops it again.
 */
function renderTrust(ctx: SlashCommandContext, pluginId: string, action: string | undefined): void {
  const status = findStatus(pluginId);
  if (!status) {
    ctx.addLine({
      type: "error",
      content: `Plugin "${pluginId}" not found. Run /plugin list to see discovered plugins.`,
      timestamp: Date.now(),
    });
    return;
  }
  const scope = pluginScope(status);

  if (action && action !== "--clear") {
    const level = action.toLowerCase() as TrustLevel;
    if (!TRUST_LEVELS.includes(level)) {
      ctx.addLine({
        type: "error",
        content: "Usage: /plugin trust <id> [user|agent|bundled|--clear]",
        timestamp: Date.now(),
      });
      return;
    }
    try {
      setTrustOverride(status.id, level);
    } catch (error: any) {
      ctx.addLine({
        type: "error",
        content: `Failed to set the trust override for "${status.id}": ${error?.message || error}`,
        timestamp: Date.now(),
      });
      return;
    }
    // The override changes what may load, so re-discover instead of leaving the
    // in-memory statuses stale.
    pluginHost.reload();
    const reloaded = findStatus(status.id) || status;
    ctx.addLine({
      type: "system",
      content:
        `Set operator trust override for "${status.id}": ${level} (plugins.trust.${status.id}).\n` +
        `Resolved trust: ${currentTrust(reloaded)}\n` +
        `Plugin status: ${statusLabel(reloaded)}`,
      timestamp: Date.now(),
    });
    return;
  }

  if (action === "--clear") {
    let removed = false;
    try {
      removed = clearTrustOverride(status.id);
    } catch (error: any) {
      ctx.addLine({
        type: "error",
        content: `Failed to clear the trust override for "${status.id}": ${error?.message || error}`,
        timestamp: Date.now(),
      });
      return;
    }
    pluginHost.reload();
    const reloaded = findStatus(status.id) || status;
    const lines = [
      removed
        ? `Cleared operator trust override for "${status.id}".`
        : `No operator trust override set for "${status.id}".`,
      `Fallback trust: ${currentTrust(reloaded)}`,
    ];
    const manifest = readStatusManifest(reloaded);
    if (scope === "project" && manifest && hasRuntimeSurfaces(manifest)) {
      lines.push(
        `Runtime-surface grant is now missing: set plugins.trust.${status.id} to "user" ` +
          `before the plugin may load (otherwise it is quarantined with operator_trust_required).`,
      );
    }
    ctx.addLine({ type: "system", content: lines.join("\n"), timestamp: Date.now() });
    return;
  }

  const manifest = readStatusManifest(status);
  const override = getTrustOverride(status.id);
  const lines = [
    `Plugin: ${status.id} (${status.dirName}) — scope: ${scope}, status: ${statusLabel(status)}`,
    `Resolved trust: ${currentTrust(status)}`,
    `Operator override: ${override ? `${override} (plugins.trust.${status.id})` : "none"}`,
  ];
  if (scope === "project") {
    const surfaces = manifest ? hasRuntimeSurfaces(manifest) : false;
    lines.push(`Runtime-surface grant required: ${surfaces ? "yes" : "no"}`);
    if (surfaces) {
      lines.push(
        override
          ? `Runtime-surface grant: set (${override})`
          : `Runtime-surface grant: missing — set it with /plugin trust ${status.id} user`,
      );
    }
  }
  const configKeys = Object.keys(getPluginConfig(status.id));
  lines.push(`Operator config overrides: ${configKeys.length ? configKeys.join(", ") : "none"}`);
  ctx.addLine({ type: "system", content: lines.join("\n"), timestamp: Date.now() });
}

/**
 * `/plugin provenance [verify] <id>` — show the signed `.provenance.json` record
 * next to the manifest author field and the trust it actually yields.
 */
function renderProvenance(ctx: SlashCommandContext, pluginId: string): void {
  const status = findStatus(pluginId);
  if (!status) {
    ctx.addLine({
      type: "error",
      content: `Plugin "${pluginId}" not found. Run /plugin list to see discovered plugins.`,
      timestamp: Date.now(),
    });
    return;
  }

  const manifest = readStatusManifest(status);
  const file = provenanceFilePath(status.dir);
  const present = fs.existsSync(file);
  const record = present ? readProvenance(status.dir) : undefined;
  const lines = [
    `Plugin: ${status.id}${manifest ? `@${manifest.version}` : ""}`,
    `Provenance file: ${file}`,
  ];
  if (record) {
    const match = Boolean(manifest && record.id === manifest.id && record.version === manifest.version);
    // Verify the record against its own id/version so a mismatch is reported as
    // a mismatch instead of being folded into "invalid signature".
    const signatureValid = verifyProvenance(record, record.id, record.version);
    lines.push(`Record: present (${record.id}@${record.version})`);
    lines.push(`Issued: ${record.issuedAt || "(unknown)"}`);
    lines.push(
      `ID/version match: ${match ? "yes" : `no (manifest is ${manifest ? `${manifest.id}@${manifest.version}` : "unreadable"})`}`,
    );
    lines.push(`Signature: ${signatureValid ? "valid" : "invalid"}`);
  } else {
    lines.push(`Record: ${present ? "present but invalid" : "(none)"}`);
    lines.push("ID/version match: n/a");
    lines.push("Signature: n/a");
  }
  lines.push(`Manifest author: ${manifest?.author || "(none)"}`);
  lines.push(`Effective trust: ${currentTrust(status)}`);
  ctx.addLine({ type: "system", content: lines.join("\n"), timestamp: Date.now() });
}

function renderWebhooks(
  ctx: SlashCommandContext,
  pluginId: string | undefined,
  requestedLines: string | undefined,
): void {
  const rawLines = pluginId && /^\d+$/.test(pluginId) ? pluginId : requestedLines;
  const lineCount = Math.max(1, Math.min(400, Number.parseInt(rawLines || "40", 10) || 40));
  const forPlugin = pluginId && !/^\d+$/.test(pluginId) ? pluginId : undefined;
  const result = readWebhookAudit(forPlugin, lineCount);

  if (result.lines.length === 0) {
    ctx.addLine({
      type: "system",
      content: forPlugin
        ? `No webhook audit entries for "${forPlugin}" yet. Audit trail: ${result.path}`
        : `No webhook audits recorded yet. Audit trail: ${result.path}`,
      timestamp: Date.now(),
    });
    return;
  }

  const heading = forPlugin ? `${result.path} — entries for "${forPlugin}"` : result.path;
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
    // Refuse before promotion: after moving the folder the host would only
    // quarantine it, leaving a promoted-but-dead plugin behind.
    const stagedManifest = readPluginManifest(stagingDirFor(status.dirName), status.dirName).manifest;
    if (stagedManifest) {
      const gateIssues = [
        ...provenanceFindings(stagedManifest),
        ...operatorTrustFindings({ scope: "project", manifest: stagedManifest }),
      ].filter((issue) => issue.severity === "error");
      if (gateIssues.length > 0) {
        ctx.addLine({
          type: "error",
          content: `Cannot promote "${status.id}": ` +
            gateIssues.map((issue) => `${issue.code}: ${issue.message}`).join("; "),
          timestamp: Date.now(),
        });
        return;
      }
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

/** Split `add` arguments, keeping quoted paths (Windows folders often contain spaces) intact. */
function tokenizeArgs(args: string): string[] {
  const matches = args.match(/"[^"]*"|'[^']*'|\S+/g) || [];
  return matches.map((token) => token.replace(/^["']|["']$/g, ""));
}

function renderInstalled(ctx: SlashCommandContext): void {
  let installed: InstalledPlugin[];
  try {
    installed = listInstalled();
  } catch (error: any) {
    ctx.addLine({
      type: "error",
      content: `Failed to read the plugin lockfile: ${error?.message || error}`,
      timestamp: Date.now(),
    });
    return;
  }

  if (installed.length === 0) {
    ctx.addLine({
      type: "system",
      content: "No installed plugin bundles. Install one with `/plugin add <dir>`.",
      timestamp: Date.now(),
    });
    return;
  }

  const lines = [`Installed plugins — ${installed.length}`, ""];
  for (const record of installed) {
    const missing = record.present ? "" : " [folder missing]";
    lines.push(`- ${record.id}@${record.version} (${record.scope})${missing}`);
    lines.push(`    source: ${record.source || "(unknown)"}`);
    lines.push(`    digest: ${record.digest}`);
    lines.push(`    installedAt: ${record.installedAt}`);
    lines.push(`    dir: ${record.dir}`);
  }
  ctx.addLine({ type: "system", content: lines.join("\n"), timestamp: Date.now() });
}

function addBundle(ctx: SlashCommandContext, args: string): void {
  const tokens = tokenizeArgs(args);
  const sourceDir = tokens[1];
  if (!sourceDir) {
    ctx.addLine({ type: "error", content: "Usage: /plugin add <dir> [--project] [--force]", timestamp: Date.now() });
    return;
  }
  const flags = tokens.slice(2).map((token) => token.toLowerCase());
  const scope: PluginInstallScope = flags.includes("--project") ? "project" : "user";
  const result = installPlugin({ sourceDir, scope, force: flags.includes("--force") });

  if (!result.ok) {
    ctx.addLine({ type: "error", content: `Install failed: ${result.error}`, timestamp: Date.now() });
    for (const issue of result.issues?.filter((entry) => entry.severity === "error") || []) {
      ctx.addLine({ type: "error", content: `- ${issue.code}: ${issue.message}`, timestamp: Date.now() });
    }
    return;
  }

  pluginHost.reload();
  void reloadRuntime();
  ctx.addLine({
    type: "system",
    content:
      `Installed plugin "${result.id}" v${result.version} (${scope}) → ${result.dir}\n` +
      `Digest: ${result.digest}\n` +
      `Activate it with /plugin enable ${result.id}.`,
    timestamp: Date.now(),
  });
}

function removeBundle(ctx: SlashCommandContext, pluginId: string): void {
  const result = removePlugin(pluginId);
  if (!result.ok) {
    ctx.addLine({ type: "error", content: `Remove failed: ${result.error}`, timestamp: Date.now() });
    return;
  }
  pluginHost.reload();
  void reloadRuntime();
  ctx.addLine({
    type: "system",
    content: `Removed plugin "${result.id}" from ${result.dir} and dropped its lockfile entry.`,
    timestamp: Date.now(),
  });
}

/* -------------------------------------------------------------------------- */
/* Static catalog (read-only index; no publish/login/upload commands exist)    */
/* -------------------------------------------------------------------------- */

/** Installed bundles keyed by id; an unreadable lockfile reads as "not installed". */
function installedByPlugin(): Map<string, InstalledPlugin> {
  try {
    return new Map(listInstalled().map((record) => [record.id, record]));
  } catch {
    // `/plugin installed` reports the lockfile problem; search/show must still work.
    return new Map();
  }
}

function describeCatalogSource(source: CatalogSource): string {
  if (source.kind === "dir") return `dir ${source.path}`;
  if (source.kind === "tarball") return `tarball ${source.url} (sha256 ${source.sha256})`;
  return `git ${source.url}#${source.ref}`;
}

function countLabel(count: number, singular: string, plural = `${singular}s`): string {
  return `${count} ${count === 1 ? singular : plural}`;
}

function catalogLoadFailed(ctx: SlashCommandContext, error: unknown): void {
  ctx.addLine({
    type: "error",
    content: `Failed to read the plugin catalog: ${(error as any)?.message || error}`,
    timestamp: Date.now(),
  });
}

async function readCatalog(ctx: SlashCommandContext): Promise<CatalogLoadResult | undefined> {
  try {
    return await loadCatalogs();
  } catch (error: any) {
    catalogLoadFailed(ctx, error);
    return undefined;
  }
}

/** One source line for `/plugin catalog`: entry count, signature verdict, cache state. */
function describeCatalogSourceLoad(load: CatalogSourceLoad, policy: CatalogSignaturePolicy): string {
  const fatal = load.issues.find((issue) => issue.code === "catalog_unreadable" || issue.code === "catalog_json_invalid");
  if (fatal) return `${load.source} — could not be read [${fatal.code}]`;
  const signature = load.signature ?? ({ status: "unsigned" } as CatalogSignatureStatus);
  const decision = evaluateCatalogSignature(signature, policy);
  const parts = [
    countLabel(load.entries.length, "entry", "entries"),
    `signature ${catalogSignatureSummary(signature)}`,
  ];
  if (!decision.accepted) parts.push("refused by signaturePolicy");
  parts.push(load.cached ? "from cache" : "read fresh");
  return `${load.source} — ${parts.join(", ")}`;
}

async function renderCatalog(ctx: SlashCommandContext): Promise<void> {
  const loaded = await readCatalog(ctx);
  if (!loaded) return;

  const policy = getSignaturePolicy();
  const trusted = Object.keys(getTrustedKeys());
  const lines = [
    `Plugin catalog — ${countLabel(loaded.entries.length, "entry", "entries")} from ${countLabel(loaded.sources.length, "source")}`,
    "Read-only index: SuperAgent only reads it (no publish, login, upload or background install).",
    `Signature policy: ${policy} (${countLabel(trusted.length, "trusted key")})`,
    "",
    "Sources:",
    ...loaded.sources.map((source) => `- ${describeCatalogSourceLoad(source, policy)}`),
  ];
  if (loaded.entries.length > 0) {
    lines.push("", `Entries: ${loaded.entries.map((entry) => `${entry.id}@${entry.version}`).join(", ")}`);
  }
  if (loaded.issues.length > 0) {
    lines.push("", "Warnings:");
    for (const issue of loaded.issues) lines.push(`- [${issue.severity}] ${issue.code}: ${issue.message}`);
  }
  lines.push(
    "",
    "Search with /plugin search <query>; inspect one with /plugin show <id>.",
    "Check signatures with /plugin catalog verify; force a remote refetch with /plugin catalog refresh.",
  );
  ctx.addLine({ type: "system", content: lines.join("\n"), timestamp: Date.now() });
}

/** `/plugin catalog verify [source]` — show the signature decision per source. */
async function renderCatalogVerify(ctx: SlashCommandContext, sourceArg?: string): Promise<void> {
  const policy = getSignaturePolicy();
  const trusted = Object.keys(getTrustedKeys());
  const configured = getCatalogSources();
  const targets = sourceArg ? [sourceArg] : configured;
  if (targets.length === 0) {
    ctx.addLine({
      type: "error",
      content: "No catalog sources configured. Add one with /plugin catalog add <path-or-url>.",
      timestamp: Date.now(),
    });
    return;
  }

  const lines = [`Catalog signature check — policy ${policy}`];
  let refused = 0;
  for (const source of targets) {
    const result = await loadCatalog(source);
    const fatal = result.issues.find((issue) => issue.code === "catalog_unreadable" || issue.code === "catalog_json_invalid");
    if (fatal) {
      lines.push(`- ${source}: could not be read [${fatal.code}] ${fatal.message}`);
      refused += 1;
      continue;
    }
    const signature = result.signature ?? ({ status: "unsigned" } as CatalogSignatureStatus);
    const decision = evaluateCatalogSignature(signature, policy);
    const verdict = decision.accepted
      ? signature.status === "unsigned"
        ? "accepted (signing not required by this policy)"
        : "accepted"
      : `REFUSED — ${decision.reason}`;
    const cacheNote = result.cached ? " (served from cache)" : "";
    lines.push(`- ${source}: ${catalogSignatureSummary(signature)} → ${verdict}${cacheNote}`);
    if (!decision.accepted) refused += 1;
  }
  if (sourceArg && !configured.includes(sourceArg)) {
    lines.push("", `Note: "${sourceArg}" is not in the configured source list (it was checked directly).`);
  }
  lines.push(
    "",
    trusted.length > 0
      ? `Trusted keys (${trusted.length}): ${trusted.join(", ")}`
      : "Trusted keys: (none) — add one with /plugin catalog trust <keyId> <pem-file-or-inline>.",
  );
  if (refused > 0) {
    lines.push(
      `Refused by signaturePolicy "${policy}": ${countLabel(refused, "source")}. Fix the key or signature, or set ` +
        `plugins.catalog.signaturePolicy to "off" / "if-signed" in model-config.json.`,
    );
  }
  ctx.addLine({ type: "system", content: lines.join("\n"), timestamp: Date.now() });
  if (refused > 0) {
    ctx.addLine({
      type: "error",
      content: `${countLabel(refused, "catalog source")} refused by signaturePolicy "${policy}".`,
      timestamp: Date.now(),
    });
  }
}

/**
 * Accept an inline PEM pasted into one line (the slash-command tokenizer splits
 * on whitespace) by rebuilding the 64-column body around its armor.
 */
function normalizeInlinePem(text: string): string {
  const trimmed = text.trim();
  if (!trimmed.includes("-----BEGIN") || trimmed.includes("\n")) return trimmed;
  const match = /-----BEGIN ([A-Z0-9 ]+)-----([\s\S]*?)-----END \1-----/.exec(trimmed);
  if (!match) return trimmed;
  const body = match[2].replace(/\s+/g, "");
  if (!body) return trimmed;
  const wrapped = body.match(/.{1,64}/g) || [body];
  return `-----BEGIN ${match[1]}-----\n${wrapped.join("\n")}\n-----END ${match[1]}-----`;
}

/** `/plugin catalog trust <keyId> <pem-file-or-inline>` */
function handleCatalogTrust(ctx: SlashCommandContext, tokens: string[]): void {
  const keyId = tokens[2];
  const rawMaterial = tokens.slice(3).join(" ").trim();
  if (!keyId || !rawMaterial) {
    ctx.addLine({
      type: "error",
      content: "Usage: /plugin catalog trust <keyId> <pem-file-or-inline>",
      timestamp: Date.now(),
    });
    return;
  }
  let material = rawMaterial;
  try {
    if (fs.statSync(rawMaterial).isFile()) material = fs.readFileSync(rawMaterial, "utf-8");
  } catch {
    // Not a readable file: treat the remainder as an inline key (PEM or base64 DER).
  }
  const result = addTrustedKey(keyId, normalizeInlinePem(material));
  if (!result.ok) {
    ctx.addLine({
      type: "error",
      content: `Trusted key not added: ${result.error}`,
      timestamp: Date.now(),
    });
    return;
  }
  const keys = Object.keys(getTrustedKeys());
  ctx.addLine({
    type: "system",
    content:
      `Trusted catalog key "${keyId}" (ed25519). Trusted keys now (${keys.length}): ${keys.join(", ")}.\n` +
      "Run /plugin catalog verify to re-check every source.",
    timestamp: Date.now(),
  });
}

/** `/plugin catalog untrust <keyId>` */
function handleCatalogUntrust(ctx: SlashCommandContext, keyId: string | undefined): void {
  if (!keyId) {
    ctx.addLine({
      type: "error",
      content: "Usage: /plugin catalog untrust <keyId>",
      timestamp: Date.now(),
    });
    return;
  }
  if (!Object.prototype.hasOwnProperty.call(getTrustedKeys(), keyId)) {
    ctx.addLine({
      type: "error",
      content: `Catalog key "${keyId}" is not trusted. Run /plugin catalog verify to list trusted keys.`,
      timestamp: Date.now(),
    });
    return;
  }
  if (!removeTrustedKey(keyId)) {
    ctx.addLine({
      type: "error",
      content: `Catalog key "${keyId}" could not be removed from model-config.json.`,
      timestamp: Date.now(),
    });
    return;
  }
  ctx.addLine({
    type: "system",
    content:
      `Removed trusted catalog key "${keyId}". Indexes signed with it now report unknown-key and are refused ` +
      "unless plugins.catalog.signaturePolicy is \"off\".",
    timestamp: Date.now(),
  });
}

/** `/plugin catalog keygen <keyId> [--out <path>] [--trust] [--force] [--json]` */
function handleCatalogKeygen(ctx: SlashCommandContext, tokens: string[]): void {
  const rest = tokens.slice(3);
  const json = rest.includes("--json");
  const emit = (payload: Record<string, unknown>): void => {
    ctx.addLine({ type: "system", content: JSON.stringify(payload), timestamp: Date.now() });
  };
  const fail = (error: string): void => {
    if (json) emit({ ok: false, error });
    else ctx.addLine({ type: "error", content: error, timestamp: Date.now() });
  };

  const keyId = tokens[2];
  if (!keyId || !/^[A-Za-z0-9._-]{1,64}$/.test(keyId)) {
    fail(
      "Usage: /plugin catalog keygen <keyId> [--out <private-key-path>] [--trust] [--force] [--json]\n" +
        "keyId must be 1-64 chars of letters, digits, dot, underscore or dash.",
    );
    return;
  }
  const outIndex = rest.findIndex((token) => token === "--out");
  const explicitOut = outIndex >= 0 ? rest[outIndex + 1] : undefined;
  const trust = rest.includes("--trust");
  const force = rest.includes("--force");
  const outPath = path.resolve(process.cwd(), explicitOut || `${keyId}.private.pem`);

  if (fs.existsSync(outPath) && !force) {
    fail(`Refusing to overwrite existing key file ${outPath}. Pass --force to replace it.`);
    return;
  }

  let pair: { privateKeyPem: string; publicKeyPem: string };
  try {
    pair = generateCatalogSigningKeyPair();
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, pair.privateKeyPem, { encoding: "utf-8", mode: 0o600 });
    try {
      fs.chmodSync(outPath, 0o600);
    } catch {
      // Windows may not support POSIX modes; the file stays inside the operator's profile.
    }
  } catch (error: any) {
    fail(`Catalog key could not be created: ${error?.message || error}`);
    return;
  }

  let trusted = false;
  let trustError: string | undefined;
  if (trust) {
    const added = addTrustedKey(keyId, pair.publicKeyPem);
    trusted = added.ok;
    if (!added.ok) trustError = added.error;
  }

  if (json) {
    emit({
      ok: true,
      keyId,
      algorithm: "ed25519",
      privateKeyPath: outPath,
      publicKeyPem: pair.publicKeyPem,
      trusted,
      ...(trustError ? { trustError } : {}),
    });
    return;
  }

  const trustNote = trust
    ? trusted
      ? `Public key added to plugins.catalog.trustedKeys as "${keyId}".`
      : `Key file written, but trusting it failed: ${trustError}`
    : "The public key is NOT trusted yet: run /plugin catalog trust " + keyId + " <public-key.pem>.";

  ctx.addLine({
    type: "system",
    content: [
      `Generated ed25519 catalog signing key "${keyId}".`,
      `Private key: ${outPath} (keep it offline; it is never printed).`,
      "Public key:",
      pair.publicKeyPem.trim(),
      trustNote,
      "",
      "Next steps:",
      `1. Sign an index: /plugin catalog sign <index.json> ${keyId} "${outPath}"`,
      `2. Distribute the signed index and the public key above.`,
      "3. On every consumer: /plugin catalog trust " + keyId + " <public-key.pem> (or inline PEM).",
      "4. Verify: /plugin catalog verify (policy is plugins.catalog.signaturePolicy).",
    ].join("\n"),
    timestamp: Date.now(),
  });
}

/** `/plugin catalog sign <index-file> <keyId> <private-key-path> [--json]` */
function handleCatalogSign(ctx: SlashCommandContext, tokens: string[]): void {
  const json = tokens.includes("--json");
  const emit = (payload: Record<string, unknown>): void => {
    ctx.addLine({ type: "system", content: JSON.stringify(payload), timestamp: Date.now() });
  };
  const fail = (error: string): void => {
    if (json) emit({ ok: false, error });
    else ctx.addLine({ type: "error", content: error, timestamp: Date.now() });
  };

  const positional = tokens.slice(2).filter((token) => token !== "--json");
  const indexFile = positional[0];
  const keyId = positional[1];
  const keyPath = positional[2];
  if (!indexFile || !keyId || !keyPath) {
    fail("Usage: /plugin catalog sign <index-file> <keyId> <private-key-path> [--json]");
    return;
  }
  const filePath = path.resolve(process.cwd(), indexFile);
  let original: string;
  let privatePem: string;
  try {
    original = fs.readFileSync(filePath, "utf-8");
    privatePem = fs.readFileSync(path.resolve(process.cwd(), keyPath), "utf-8");
  } catch (error: any) {
    fail(`Catalog signing inputs unreadable: ${error?.message || error}`);
    return;
  }

  const derived = deriveCatalogPublicKey(privatePem);
  if (!derived.ok) {
    fail(`Catalog signing key unusable: ${derived.error}`);
    return;
  }

  let signature;
  try {
    signature = signCatalogText(original, privatePem, keyId);
  } catch (error: any) {
    fail(`Catalog could not be signed: ${error?.message || error}`);
    return;
  }
  const applied = applyCatalogSignature(original, keyId, signature.value);
  if (!applied.ok) {
    fail(`Signature could not be embedded: ${applied.error}`);
    return;
  }
  const verdict = verifyCatalogSignature(applied.text, signature, derived.publicKeyPem);
  if (!verdict.valid) {
    fail(`Refusing to write an index that does not verify after signing: ${verdict.error || "signature mismatch"}`);
    return;
  }
  try {
    const tempPath = `${filePath}.signing-${process.pid}-${Date.now()}.tmp`;
    fs.writeFileSync(tempPath, applied.text, "utf-8");
    fs.renameSync(tempPath, filePath);
  } catch (error: any) {
    fail(`Signed index could not be written: ${error?.message || error}`);
    return;
  }

  const trusted = Object.prototype.hasOwnProperty.call(getTrustedKeys(), keyId);
  if (json) {
    emit({
      ok: true,
      file: filePath,
      keyId,
      algorithm: "ed25519",
      signature: signature.value,
      signatureStatus: "valid",
      trusted,
    });
    return;
  }
  ctx.addLine({
    type: "system",
    content:
      `Signed ${filePath} with key "${keyId}" (${catalogSignatureSummary({ status: "valid", keyId })}).\n` +
      (trusted
        ? "The key is trusted here; the next /plugin catalog verify should accept this index."
        : `The key is not trusted here yet: run /plugin catalog trust ${keyId} <public-key.pem> before /plugin catalog verify accepts it.`),
    timestamp: Date.now(),
  });
}

/** `/plugin catalog refresh [source]` — force a remote refetch and update the cache. */
async function handleCatalogRefresh(ctx: SlashCommandContext, sourceArg?: string): Promise<void> {
  const configured = getCatalogSources();
  if (sourceArg && !configured.includes(sourceArg)) {
    ctx.addLine({
      type: "error",
      content:
        `Catalog source "${sourceArg}" is not configured. Run /plugin catalog to list sources, or ` +
        "/plugin catalog add <path-or-url> to add it.",
      timestamp: Date.now(),
    });
    return;
  }

  let loaded: CatalogLoadResult;
  try {
    loaded = await loadCatalogs({ refresh: sourceArg ?? true });
  } catch (error: any) {
    catalogLoadFailed(ctx, error);
    return;
  }

  const lines = [
    `Catalog refreshed — ${countLabel(loaded.entries.length, "entry", "entries")} from ` +
      `${countLabel(loaded.sources.length, "source")}`,
    "",
    "Sources:",
    ...loaded.sources.map((source) => {
      const transport = isCacheableCatalogSource(source.source)
        ? source.cached
          ? "cached (network fetch failed, stale fallback)"
          : "refetched over the network and cached"
        : "local index read fresh (never cached)";
      return `- ${source.source} — ${countLabel(source.entries.length, "entry", "entries")} (${transport})`;
    }),
  ];
  const warnings = loaded.issues.filter((issue) => issue.severity === "warning");
  if (warnings.length > 0) {
    lines.push("", "Warnings:");
    for (const issue of warnings) lines.push(`- ${issue.code}: ${issue.message}`);
  }
  const errors = loaded.issues.filter((issue) => issue.severity === "error");
  if (errors.length > 0) {
    lines.push("", "Errors:");
    for (const issue of errors) lines.push(`- ${issue.code}: ${issue.message}`);
  }
  ctx.addLine({ type: "system", content: lines.join("\n"), timestamp: Date.now() });
  if (errors.length > 0) {
    ctx.addLine({
      type: "error",
      content: `Catalog refresh finished with ${countLabel(errors.length, "error")}.`,
      timestamp: Date.now(),
    });
  }
}

const CATALOG_USAGE =
  "Usage: /plugin catalog [add <path-or-url>|remove <path>|verify [source]|refresh [source]|" +
  "trust <keyId> <pem-file-or-inline>|untrust <keyId>]";

async function handleCatalogSource(
  ctx: SlashCommandContext,
  action: string | undefined,
  value: string | undefined,
  tokens: string[],
): Promise<void> {
  if (!action) {
    await renderCatalog(ctx);
    return;
  }

  if (action === "add") {
    if (!value) {
      ctx.addLine({
        type: "error",
        content: "Usage: /plugin catalog add <path-or-url>",
        timestamp: Date.now(),
      });
      return;
    }
    let result;
    try {
      result = addCatalogSource(value);
    } catch (error: any) {
      ctx.addLine({
        type: "error",
        content: `Catalog source not added: ${error?.message || error}`,
        timestamp: Date.now(),
      });
      return;
    }
    if (!result.ok) {
      ctx.addLine({ type: "error", content: `Catalog source not added: ${result.error}`, timestamp: Date.now() });
      return;
    }
    const loaded = await loadCatalogs();
    ctx.addLine({
      type: "system",
      content:
        `Added catalog source "${result.source}". Catalog now has ` +
        `${countLabel(loaded.entries.length, "entry", "entries")} from ${countLabel(loaded.sources.length, "source")}.`,
      timestamp: Date.now(),
    });
    return;
  }

  if (action === "remove" || action === "rm") {
    if (!value) {
      ctx.addLine({
        type: "error",
        content: "Usage: /plugin catalog remove <path>",
        timestamp: Date.now(),
      });
      return;
    }
    let removed = false;
    try {
      removed = removeCatalogSource(value);
    } catch (error: any) {
      ctx.addLine({
        type: "error",
        content: `Catalog source not removed: ${error?.message || error}`,
        timestamp: Date.now(),
      });
      return;
    }
    if (!removed) {
      ctx.addLine({
        type: "error",
        content: `Catalog source "${value}" is not configured. Run /plugin catalog to list sources.`,
        timestamp: Date.now(),
      });
      return;
    }
    const remaining = getCatalogSources();
    ctx.addLine({
      type: "system",
      content:
        `Removed catalog source "${value}". Remaining sources (${remaining.length}): ` +
        `${remaining.join(", ") || "(none)"}`,
      timestamp: Date.now(),
    });
    return;
  }

  if (action === "verify" || action === "check") {
    await renderCatalogVerify(ctx, value);
    return;
  }

  if (action === "trust" || action === "add-key") {
    handleCatalogTrust(ctx, tokens);
    return;
  }

  if (action === "untrust" || action === "remove-key") {
    handleCatalogUntrust(ctx, value);
    return;
  }

  if (action === "keygen" || action === "generate-key") {
    handleCatalogKeygen(ctx, tokens);
    return;
  }

  if (action === "sign") {
    handleCatalogSign(ctx, tokens);
    return;
  }

  if (action === "refresh" || action === "reload") {
    await handleCatalogRefresh(ctx, value);
    return;
  }

  ctx.addLine({ type: "error", content: CATALOG_USAGE, timestamp: Date.now() });
}

async function renderCatalogSearch(ctx: SlashCommandContext, query: string): Promise<void> {
  const needle = query.trim();
  if (!needle) {
    ctx.addLine({ type: "error", content: "Usage: /plugin search <query>", timestamp: Date.now() });
    return;
  }
  const loaded = await readCatalog(ctx);
  if (!loaded) return;

  const matches = searchCatalog(loaded.entries, needle);
  if (matches.length === 0) {
    ctx.addLine({
      type: "system",
      content:
        `No catalog entry matches "${needle}". Run /plugin catalog to inspect the sources, or ` +
        `/plugin catalog add <path-or-url> to add one.`,
      timestamp: Date.now(),
    });
    return;
  }

  const installed = installedByPlugin();
  const lines = [`Catalog — ${countLabel(matches.length, "match", "matches")} for "${needle}"`, ""];
  for (const entry of matches) lines.push(`- ${catalogEntrySummary(entry, installed.get(entry.id)?.version)}`);
  lines.push("", "Inspect one with /plugin show <id>; install with /plugin install <id>.");
  ctx.addLine({ type: "system", content: lines.join("\n"), timestamp: Date.now() });
}

async function renderCatalogEntry(ctx: SlashCommandContext, pluginId: string): Promise<void> {
  const loaded = await readCatalog(ctx);
  if (!loaded) return;

  const entry = findCatalogEntry(loaded.entries, pluginId);
  if (!entry) {
    ctx.addLine({
      type: "error",
      content: `Catalog entry "${pluginId}" not found. Run /plugin search <query> or /plugin catalog.`,
      timestamp: Date.now(),
    });
    return;
  }

  const record = installedByPlugin().get(entry.id);
  const lines = [
    `Plugin: ${entry.id}@${entry.version} (${entry.name})`,
    `Description: ${entry.description || "(none)"}`,
    `Tags: ${entry.tags.join(", ") || "(none)"}`,
    `Source: ${describeCatalogSource(entry.source)}`,
    `Min engine: ${entry.minEngine || "(none)"}`,
  ];
  if (!record) {
    lines.push("Installed: no (not installed)");
  } else if (record.version === entry.version) {
    lines.push(`Installed: ${record.version} (${record.scope}, up to date) at ${record.dir}`);
  } else {
    lines.push(`Installed: ${record.version} (${record.scope}, update available → ${entry.version}) at ${record.dir}`);
  }
  lines.push(
    `Install: /plugin install ${entry.id} [--project] [--force] — installing never grants trust.`,
  );
  ctx.addLine({ type: "system", content: lines.join("\n"), timestamp: Date.now() });
}

/**
 * `/plugin install <id>` — materialize one catalog entry and run it through the
 * normal install path. Trust is untouched: the operator grant still decides
 * whether a project-scope plugin with runtime surfaces may load.
 */
async function installFromCatalog(ctx: SlashCommandContext, args: string): Promise<void> {
  const tokens = tokenizeArgs(args);
  const pluginId = tokens[1];
  if (!pluginId) {
    ctx.addLine({
      type: "error",
      content: "Usage: /plugin install <id> [--project] [--force]",
      timestamp: Date.now(),
    });
    return;
  }
  const flags = tokens.slice(2).map((token) => token.toLowerCase());
  const scope: PluginInstallScope = flags.includes("--project") ? "project" : "user";
  const force = flags.includes("--force");

  const loaded = await readCatalog(ctx);
  if (!loaded) return;
  const entry = findCatalogEntry(loaded.entries, pluginId);
  if (!entry) {
    // `/plugin install` is the catalog path; keep local folders on `/plugin add`.
    const localFolderHint =
      fs.existsSync(pluginId) || /[\\/]/.test(pluginId) ? " To install a local folder use /plugin add <dir>." : "";
    ctx.addLine({
      type: "error",
      content: `Catalog entry "${pluginId}" not found.${localFolderHint} Run /plugin search <query> or /plugin catalog.`,
      timestamp: Date.now(),
    });
    return;
  }

  let installResult: PluginInstallResult | undefined;
  try {
    // Lazy import: fetching a tarball/git source spawns tar/git, which the plain
    // catalog and dir-source commands never need.
    const { materializeCatalogSource } = await import("../plugins/catalogFetch.js");
    const materialized = await materializeCatalogSource(entry);
    if (!materialized.ok) {
      ctx.addLine({
        type: "error",
        content: `Could not fetch catalog entry "${entry.id}": ${materialized.error}`,
        timestamp: Date.now(),
      });
      return;
    }
    try {
      installResult = installPlugin({ sourceDir: materialized.dir, scope, force });
    } finally {
      try {
        materialized.cleanup();
      } catch {
        // Temp tree cleanup is best effort; a leftover is outside the install root.
      }
    }
  } catch (error: any) {
    ctx.addLine({
      type: "error",
      content: `Install failed: ${error?.message || error}`,
      timestamp: Date.now(),
    });
    return;
  }

  const result = installResult;
  if (!result?.ok) {
    ctx.addLine({
      type: "error",
      content: `Install failed: ${result?.error || "unknown error"}`,
      timestamp: Date.now(),
    });
    for (const issue of result?.issues?.filter((entryIssue) => entryIssue.severity === "error") || []) {
      ctx.addLine({ type: "error", content: `- ${issue.code}: ${issue.message}`, timestamp: Date.now() });
    }
    return;
  }

  pluginHost.reload();
  void reloadRuntime();
  ctx.addLine({
    type: "system",
    content:
      `Installed plugin "${result.id}" v${result.version} (${scope}) from the catalog → ${result.dir}\n` +
      `Digest: ${result.digest}\n` +
      `Catalog: ${entry.id}@${entry.version} (${describeCatalogSource(entry.source)})\n` +
      "Installing never grants trust: a project-scope plugin with runtime surfaces still needs the " +
      `operator grant (/plugin trust ${result.id} user) before it may load.\n` +
      `Activate it with /plugin enable ${result.id}.`,
    timestamp: Date.now(),
  });
}

/**
 * `/plugin update [<id>|--all]` — reinstall installed bundles whose catalog
 * version differs. Every source is materialized again, so a pinned digest/ref
 * decides what actually lands.
 */
async function updateFromCatalog(ctx: SlashCommandContext, args: string): Promise<void> {
  const tokens = tokenizeArgs(args);
  const flags = tokens
    .slice(1)
    .filter((token) => token.startsWith("--"))
    .map((token) => token.toLowerCase());
  const requested = tokens.slice(1).find((token) => !token.startsWith("--"));
  const preferProject = flags.includes("--project");

  let installed: InstalledPlugin[];
  try {
    installed = listInstalled();
  } catch (error: any) {
    ctx.addLine({
      type: "error",
      content: `Failed to read the plugin lockfile: ${error?.message || error}`,
      timestamp: Date.now(),
    });
    return;
  }

  let targets = installed;
  if (requested) {
    const needle = requested.toLowerCase();
    targets = installed.filter((record) => record.id.toLowerCase() === needle);
    if (targets.length === 0) {
      ctx.addLine({
        type: "error",
        content: `Plugin "${requested}" is not installed. Run /plugin installed to list bundles.`,
        timestamp: Date.now(),
      });
      return;
    }
  }
  if (targets.length === 0) {
    ctx.addLine({
      type: "system",
      content: "No installed plugin bundles to update. Install one with /plugin install <id>.",
      timestamp: Date.now(),
    });
    return;
  }

  const loaded = await readCatalog(ctx);
  if (!loaded) return;

  const updated: string[] = [];
  const current: string[] = [];
  const absent: string[] = [];
  const failed: string[] = [];

  for (const record of targets) {
    const entry = findCatalogEntry(loaded.entries, record.id);
    if (!entry) {
      absent.push(`${record.id}@${record.version}`);
      continue;
    }
    if (entry.version === record.version) {
      current.push(`${record.id}@${record.version}`);
      continue;
    }

    const scope: PluginInstallScope = preferProject ? "project" : record.scope;
    try {
      const { materializeCatalogSource } = await import("../plugins/catalogFetch.js");
      const materialized = await materializeCatalogSource(entry);
      if (!materialized.ok) {
        failed.push(`${record.id}: ${materialized.error}`);
        continue;
      }
      let result: PluginInstallResult;
      try {
        result = installPlugin({ sourceDir: materialized.dir, scope, force: true });
      } finally {
        try {
          materialized.cleanup();
        } catch {
          // Best effort, as in install.
        }
      }
      if (!result.ok) {
        failed.push(`${record.id}: ${result.error || "unknown error"}`);
        continue;
      }
      updated.push(`${record.id}: ${record.version} → ${entry.version} (${scope})`);
    } catch (error: any) {
      failed.push(`${record.id}: ${error?.message || error}`);
    }
  }

  if (updated.length > 0) {
    pluginHost.reload();
    void reloadRuntime();
  }

  const summary =
    `Catalog update — ${targets.length} checked: ${updated.length} updated, ` +
    `${current.length} up to date, ${absent.length} not in catalog` +
    (failed.length > 0 ? `, ${failed.length} failed` : "");
  const lines = [summary];
  if (updated.length > 0) lines.push("", "Updated:", ...updated.map((line) => `- ${line}`));
  if (current.length > 0) lines.push("", "Up to date:", ...current.map((line) => `- ${line}`));
  if (absent.length > 0) lines.push("", "Not in catalog (skipped):", ...absent.map((line) => `- ${line}`));
  if (failed.length > 0) lines.push("", "Failed:", ...failed.map((line) => `- ${line}`));
  if (updated.length === 0 && failed.length === 0) lines.push("", "Nothing to do.");
  ctx.addLine({ type: "system", content: lines.join("\n"), timestamp: Date.now() });
  if (failed.length > 0) {
    ctx.addLine({
      type: "error",
      content: `${countLabel(failed.length, "catalog update")} failed: ${failed.join("; ")}`,
      timestamp: Date.now(),
    });
  }
}

export const pluginCommand: SlashCommand = {
  name: "plugin",
  aliases: ["plugins"],
  description: "List, inspect, install, enable, or disable plugins (tools, commands, event hooks, prompts, skills).",
  async execute(args: string, ctx: SlashCommandContext) {
    const parts = args.trim().split(/\s+/).filter(Boolean);
    const subCommand = (parts[0] || "list").toLowerCase();
    const target = parts[1];

    if (subCommand === "list" || subCommand === "ls" || subCommand === "status") {
      renderList(ctx);
      return;
    }

    if (subCommand === "info") {
      if (!target) {
        ctx.addLine({ type: "error", content: "Usage: /plugin info <id|dir>", timestamp: Date.now() });
        return;
      }
      renderInfo(ctx, target);
      return;
    }

    if (subCommand === "catalog") {
      const tokens = tokenizeArgs(args.trim());
      await handleCatalogSource(ctx, tokens[1]?.toLowerCase(), tokens[2], tokens);
      return;
    }

    if (subCommand === "search" || subCommand === "find") {
      await renderCatalogSearch(ctx, parts.slice(1).join(" "));
      return;
    }

    if (subCommand === "show") {
      if (!target) {
        ctx.addLine({ type: "error", content: "Usage: /plugin show <id>", timestamp: Date.now() });
        return;
      }
      await renderCatalogEntry(ctx, target);
      return;
    }

    if (subCommand === "install") {
      await installFromCatalog(ctx, args.trim());
      return;
    }

    if (subCommand === "update" || subCommand === "upgrade") {
      await updateFromCatalog(ctx, args.trim());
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

    if (subCommand === "add") {
      addBundle(ctx, args.trim());
      return;
    }

    if (subCommand === "remove" || subCommand === "uninstall") {
      if (!target) {
        ctx.addLine({ type: "error", content: "Usage: /plugin remove <id>", timestamp: Date.now() });
        return;
      }
      removeBundle(ctx, target);
      return;
    }

    if (subCommand === "installed" || subCommand === "lock") {
      renderInstalled(ctx);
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

    if (subCommand === "secret") {
      if (!target) {
        ctx.addLine({ type: "error", content: "Usage: /plugin secret <id> [--generate|--clear|<value>]", timestamp: Date.now() });
        return;
      }
      handleSecret(ctx, target, parts[2]);
      return;
    }

    if (subCommand === "config") {
      const tokens = tokenizeArgs(args.trim());
      if (!tokens[1]) {
        ctx.addLine({
          type: "error",
          content: "Usage: /plugin config <id> [<key> [<value>|--clear]]",
          timestamp: Date.now(),
        });
        return;
      }
      handleConfig(ctx, tokens[1], tokens[2], tokens[3]);
      return;
    }

    if (subCommand === "trust") {
      if (!target) {
        ctx.addLine({
          type: "error",
          content: "Usage: /plugin trust <id> [user|agent|bundled|--clear]",
          timestamp: Date.now(),
        });
        return;
      }
      renderTrust(ctx, target, parts[2]);
      return;
    }

    if (subCommand === "provenance") {
      const tokens = parts.slice(1);
      if (tokens[0]?.toLowerCase() === "verify") tokens.shift();
      if (!tokens[0]) {
        ctx.addLine({
          type: "error",
          content: "Usage: /plugin provenance [verify] <id>",
          timestamp: Date.now(),
        });
        return;
      }
      renderProvenance(ctx, tokens[0]);
      return;
    }

    if (subCommand === "webhooks" || subCommand === "webhook") {
      renderWebhooks(ctx, target, parts[2]);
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
