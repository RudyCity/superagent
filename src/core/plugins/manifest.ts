/**
 * Plugin manifest parsing and normalization (M0).
 *
 * One folder = one plugin. The v2 manifest (`plugin.json`) declares every
 * contribution under `contributes.*`. The legacy `hook.json` shape (a single
 * tool schema plus `slash_commands` / `event_hooks` arrays) is adapted into
 * the same in-memory model, so the rest of the runtime never has to branch on
 * file format.
 *
 * This module is intentionally dependency-free: no zod, no config, no tools.
 */

import fs from "fs";
import path from "path";

export const PLUGIN_SCHEMA_V2 = "superagent.plugin/2";

export type PluginKind =
  | "tool"
  | "command"
  | "event"
  | "prompt"
  | "skill"
  | "provider"
  | "channel"
  | "http"
  | "ui";
export type PluginTier = "primary" | "subagent" | "both";
export type PluginRisk = "read" | "write" | "exec";
export type PluginTrust = "bundled" | "user" | "agent" | "staged" | "quarantined";

/** Events understood by the runtime. Expanded in M2 with decision-capable aliases. */
export const KNOWN_EVENTS = [
  "pre_tool",
  "post_tool",
  "pre_command",
  "post_command",
  "tool.pre",
  "tool.post",
  "command.pre",
  "command.post",
  "session.start",
  "turn.start",
  "turn.end",
  "subagent.spawn",
  "prompt.build",
] as const;
export type PluginEventName = (typeof KNOWN_EVENTS)[number];

/** Prompt slots understood by the runtime in M0 (composition lands in M1). */
export const KNOWN_PROMPT_SLOTS = [
  "core.rules",
  "task.guidance",
  "domain.scope",
  "tools.hints",
  "subagent.*",
  "response.format",
] as const;

export interface PluginRunSpec {
  /** Shell command executed in the plugin directory (subprocess mode). */
  exec?: string;
  /** Exported handler name (in-process mode; bundled trust only). */
  import?: string;
  timeoutMs?: number;
}

export interface PluginToolContribution {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  tier: PluginTier;
  risk: PluginRisk;
  toolsets: string[];
  run: PluginRunSpec;
}

export interface PluginCommandContribution {
  name: string;
  aliases: string[];
  description: string;
  run: PluginRunSpec;
}

export interface PluginEventContribution {
  event: string;
  onTools: string[];
  /** Reserved for M2; declared now so manifests do not change later. */
  canDeny: boolean;
  /** Allow the hook to rewrite tool arguments when it returns a patch. */
  canPatch: boolean;
  run: PluginRunSpec;
}

export interface PluginPromptContribution {
  id: string;
  slot: string;
  when: Record<string, unknown>;
  path: string;
  priority: number;
  budgetTokens: number;
}

/** OpenAI-compatible model provider contributed as configuration, not code. */
export interface PluginProviderContribution {
  id: string;
  label: string;
  description: string;
  baseUrl?: string;
  envKeys: string[];
  headers: Record<string, string>;
  run?: PluginRunSpec;
}

/** Gateway transport a plugin can receive from and send to. */
export interface PluginChannelContribution {
  id: string;
  label: string;
  allowAll: boolean;
  allowedUserIds: string[];
  run: PluginRunSpec;
}

/** HTTP route mounted under `/api/plugin/<pluginId>/<path>`. */
export interface PluginHttpContribution {
  id: string;
  method: string;
  path: string;
  auth: "operator" | "public";
  /** `core` verifies the SuperAgent HMAC; `plugin` delegates to the handler. */
  verify: "core" | "plugin";
  /**
   * Opt-in: accept an unsigned public webhook from a loopback peer. Off by
   * default because any header-transparent TCP forward also appears local.
   */
  allowUnsignedLoopback: boolean;
  /**
   * Operator config keys this route's handler may receive. Empty means only the
   * manifest's own `config.defaults`; operator overrides stay hidden.
   */
  configKeys: string[];
  maxBodyBytes: number;
  run: PluginRunSpec;
}

/** Declarative panel described as data so a client can render it safely. */
export interface PluginUiContribution {
  id: string;
  slot: string;
  title: string;
  view: Record<string, unknown>;
}

export interface PluginManifest {
  id: string;
  name: string;
  version: string;
  description: string;
  /** Provenance used by trust resolution: "agent" marks agent-authored code. */
  author?: string;
  schema: string;
  legacy: boolean;
  dirName: string;
  dir: string;
  sourceFile: string;
  kind: PluginKind[];
  engine: { superagent?: string; runtime?: string; entry?: string };
  config: { schema: Record<string, unknown> | null; defaults: Record<string, unknown> };
  permissions: {
    fs: { read: string[]; write: string[] };
    net: boolean;
    exec: { bin: string; scope?: string }[];
    env: { read: string[] };
  };
  tools: PluginToolContribution[];
  commands: PluginCommandContribution[];
  events: PluginEventContribution[];
  prompts: PluginPromptContribution[];
  skills: string[];
  providers: PluginProviderContribution[];
  channels: PluginChannelContribution[];
  http: PluginHttpContribution[];
  ui: PluginUiContribution[];
}

export interface ManifestIssue {
  severity: "error" | "warning";
  code: string;
  message: string;
}

export interface ManifestReadResult {
  manifest?: PluginManifest;
  issues: ManifestIssue[];
  sourceFile?: string;
}

const MANIFEST_FILE_ORDER = ["plugin.json", "hook.json"] as const;
const DEFAULT_TIMEOUT_MS = 600_000;

/** Public webhook body limit; GitHub payloads fit, oversized floods do not. */
export const DEFAULT_PLUGIN_HTTP_MAX_BODY_BYTES = 5 * 1024 * 1024;
export const MAX_PLUGIN_HTTP_MAX_BODY_BYTES = 25 * 1024 * 1024;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is string => typeof entry === "string");
}

function asNumber(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function normalizeTier(value: unknown): PluginTier {
  return value === "subagent" || value === "both" ? value : "primary";
}

function normalizeRisk(value: unknown): PluginRisk {
  return value === "read" || value === "exec" ? value : value === "write" ? "write" : "read";
}

function normalizeRun(raw: unknown, fallbackExec?: string): PluginRunSpec | undefined {
  const run: PluginRunSpec = {};
  if (isRecord(raw)) {
    const exec = asString(raw.exec);
    const imported = asString(raw.import) || asString(raw.handler);
    if (exec) run.exec = exec;
    if (imported) run.import = imported;
    if (typeof raw.timeoutMs === "number") run.timeoutMs = raw.timeoutMs;
  }
  if (!run.exec && !run.import && fallbackExec) run.exec = fallbackExec;
  if (run.timeoutMs === undefined) run.timeoutMs = DEFAULT_TIMEOUT_MS;
  return run.exec || run.import ? run : undefined;
}

function defaultParameters(): Record<string, unknown> {
  return { type: "object", properties: {}, required: [] };
}

function normalizePermissions(raw: unknown): PluginManifest["permissions"] {
  const permissions: PluginManifest["permissions"] = {
    fs: { read: [], write: [] },
    net: false,
    exec: [],
    env: { read: [] },
  };
  if (!isRecord(raw)) return permissions;

  if (isRecord(raw.fs)) {
    permissions.fs.read = asStringArray(raw.fs.read);
    permissions.fs.write = asStringArray(raw.fs.write);
  }
  permissions.net = raw.net === true;
  if (Array.isArray(raw.exec)) {
    for (const entry of raw.exec) {
      if (typeof entry === "string") {
        permissions.exec.push({ bin: entry });
      } else if (isRecord(entry) && typeof entry.bin === "string") {
        permissions.exec.push({ bin: entry.bin, scope: asString(entry.scope) || undefined });
      }
    }
  }
  if (isRecord(raw.env)) {
    permissions.env.read = asStringArray(raw.env.read);
  }
  return permissions;
}

function deriveKind(
  manifest: Pick<
    PluginManifest,
    "tools" | "commands" | "events" | "prompts" | "skills" | "providers" | "channels" | "http" | "ui"
  >,
): PluginKind[] {
  const kind: PluginKind[] = [];
  if (manifest.tools.length) kind.push("tool");
  if (manifest.commands.length) kind.push("command");
  if (manifest.events.length) kind.push("event");
  if (manifest.prompts.length) kind.push("prompt");
  if (manifest.skills.length) kind.push("skill");
  if (manifest.providers.length) kind.push("provider");
  if (manifest.channels.length) kind.push("channel");
  if (manifest.http.length) kind.push("http");
  if (manifest.ui.length) kind.push("ui");
  return kind;
}

function parseV2(
  raw: Record<string, unknown>,
  dir: string,
  dirName: string,
  sourceFile: string,
): ManifestReadResult {
  const issues: ManifestIssue[] = [];
  const contributes = isRecord(raw.contributes) ? raw.contributes : {};
  const engineRaw = isRecord(raw.engine) ? raw.engine : {};
  const entry = asString(engineRaw.entry);

  const tools: PluginToolContribution[] = [];
  const rawTools = Array.isArray(contributes.tools) ? contributes.tools : [];
  for (const item of rawTools) {
    if (!isRecord(item)) {
      issues.push({ severity: "error", code: "tool_not_object", message: "contributes.tools entries must be objects" });
      continue;
    }
    const name = asString(item.name).trim();
    const run = normalizeRun(item.run, entry ? `${entry} --tool ${name}` : undefined);
    if (!run) {
      issues.push({ severity: "error", code: "tool_run_missing", message: `Tool "${name || "(unnamed)"}" has no run.exec or run.import` });
      continue;
    }
    tools.push({
      name,
      description: asString(item.description),
      parameters: isRecord(item.parameters) ? item.parameters : defaultParameters(),
      tier: normalizeTier(item.tier),
      risk: normalizeRisk(item.risk),
      toolsets: asStringArray(item.toolsets),
      run,
    });
  }

  const commands: PluginCommandContribution[] = [];
  const rawCommands = Array.isArray(contributes.commands) ? contributes.commands : [];
  for (const item of rawCommands) {
    if (!isRecord(item)) {
      issues.push({ severity: "error", code: "command_not_object", message: "contributes.commands entries must be objects" });
      continue;
    }
    const name = asString(item.name).trim().replace(/^\//, "");
    const run = normalizeRun(item.run, entry);
    if (!run || !name) {
      issues.push({ severity: "error", code: "command_invalid", message: `Command "${name || "(unnamed)"}" needs a name and a run command` });
      continue;
    }
    commands.push({
      name,
      aliases: asStringArray(item.aliases),
      description: asString(item.description, `Custom command for plugin ${asString(raw.id)}`),
      run,
    });
  }

  const events: PluginEventContribution[] = [];
  const rawEvents = Array.isArray(contributes.events) ? contributes.events : [];
  for (const item of rawEvents) {
    if (!isRecord(item)) {
      issues.push({ severity: "error", code: "event_not_object", message: "contributes.events entries must be objects" });
      continue;
    }
    const event = asString(item.event).trim();
    const run = normalizeRun(item.run, entry);
    if (!event || !run) {
      issues.push({ severity: "error", code: "event_invalid", message: "Event contribution needs an event name and a run command" });
      continue;
    }
    if (!(KNOWN_EVENTS as readonly string[]).includes(event)) {
      issues.push({ severity: "warning", code: "event_unknown", message: `Event "${event}" is not a known M0 event and will not fire` });
    }
    events.push({
      event,
      onTools: asStringArray(item.onTools),
      canDeny: item.canDeny === true,
      canPatch: item.canPatch === true,
      run,
    });
  }

  const prompts: PluginPromptContribution[] = [];
  const rawPrompts = Array.isArray(contributes.prompts) ? contributes.prompts : [];
  for (const item of rawPrompts) {
    if (!isRecord(item)) {
      issues.push({ severity: "error", code: "prompt_not_object", message: "contributes.prompts entries must be objects" });
      continue;
    }
    const id = asString(item.id, asString(item.slot, "prompt")).trim();
    const slot = asString(item.slot).trim();
    const promptPath = asString(item.path).trim();
    if (!slot || !promptPath) {
      issues.push({ severity: "error", code: "prompt_invalid", message: "Prompt contribution needs slot and path" });
      continue;
    }
    const slotKnown = (KNOWN_PROMPT_SLOTS as readonly string[]).includes(slot) || slot.startsWith("subagent.");
    if (!slotKnown) {
      issues.push({ severity: "warning", code: "prompt_slot_unknown", message: `Prompt slot "${slot}" is not recognized` });
    }
    prompts.push({
      id,
      slot,
      when: isRecord(item.when) ? item.when : {},
      path: promptPath,
      priority: asNumber(item.priority, 0),
      budgetTokens: asNumber(item.budgetTokens, 600),
    });
  }

  const providers: PluginProviderContribution[] = [];
  const rawProviders = Array.isArray(contributes.providers) ? contributes.providers : [];
  for (const item of rawProviders) {
    if (!isRecord(item)) {
      issues.push({ severity: "error", code: "provider_not_object", message: "contributes.providers entries must be objects" });
      continue;
    }
    const id = asString(item.id).trim();
    if (!id) {
      issues.push({ severity: "error", code: "provider_invalid", message: "Provider contribution needs an id" });
      continue;
    }
    const headers: Record<string, string> = {};
    if (isRecord(item.headers)) {
      for (const [key, value] of Object.entries(item.headers)) {
        if (typeof value === "string") headers[key] = value;
      }
    }
    providers.push({
      id,
      label: asString(item.label, id),
      description: asString(item.description),
      baseUrl: asString(item.baseUrl) || undefined,
      envKeys: asStringArray(item.envKeys),
      headers,
      run: normalizeRun(item.run, entry ? `${entry} --provider ${id}` : undefined),
    });
  }

  const channels: PluginChannelContribution[] = [];
  const rawChannels = Array.isArray(contributes.channels) ? contributes.channels : [];
  for (const item of rawChannels) {
    if (!isRecord(item)) {
      issues.push({ severity: "error", code: "channel_not_object", message: "contributes.channels entries must be objects" });
      continue;
    }
    const id = asString(item.id).trim();
    const run = normalizeRun(item.run, entry ? `${entry} --channel ${id}` : undefined);
    if (!id || !run) {
      issues.push({ severity: "error", code: "channel_invalid", message: `Channel "${id || "(unnamed)"}" needs an id and a run handler` });
      continue;
    }
    channels.push({
      id,
      label: asString(item.label, id),
      allowAll: item.allowAll === true,
      allowedUserIds: asStringArray(item.allowedUserIds),
      run,
    });
  }

  const http: PluginHttpContribution[] = [];
  const rawHttp = Array.isArray(contributes.http) ? contributes.http : [];
  for (const item of rawHttp) {
    if (!isRecord(item)) {
      issues.push({ severity: "error", code: "http_not_object", message: "contributes.http entries must be objects" });
      continue;
    }
    const routePath = asString(item.path).trim().replace(/^\/+/, "");
    const method = (asString(item.method, "POST").trim() || "POST").toUpperCase();
    const run = normalizeRun(item.run, entry ? `${entry} --http ${routePath}` : undefined);
    if (!routePath || !run) {
      issues.push({ severity: "error", code: "http_invalid", message: `HTTP route "${routePath || "(unnamed)"}" needs a path and a run handler` });
      continue;
    }
    const requestedMaxBodyBytes = asNumber(item.maxBodyBytes, DEFAULT_PLUGIN_HTTP_MAX_BODY_BYTES);
    const configKeys: string[] = [];
    for (const key of asStringArray(item.configKeys)) {
      if (/^[A-Za-z0-9_.-]{1,64}$/.test(key)) configKeys.push(key);
      else issues.push({ severity: "warning", code: "http_config_key_invalid", message: `HTTP route "${routePath}" configKeys entry "${key}" was ignored` });
    }
    if (item.maxBodyBytes !== undefined && requestedMaxBodyBytes !== Math.max(1024, Math.min(MAX_PLUGIN_HTTP_MAX_BODY_BYTES, Math.floor(requestedMaxBodyBytes)))) {
      issues.push({
        severity: "warning",
        code: "http_max_body_bytes_clamped",
        message: `HTTP route "${routePath}" maxBodyBytes ${requestedMaxBodyBytes} was clamped to the supported range`,
      });
    }
    http.push({
      id: asString(item.id, `${method}:${routePath}`).trim(),
      method,
      path: routePath,
      auth: item.auth === "public" ? "public" : "operator",
      verify: item.verify === "plugin" ? "plugin" : "core",
      allowUnsignedLoopback: item.allowUnsignedLoopback === true,
      configKeys,
      maxBodyBytes: Math.max(
        1024,
        Math.min(
          MAX_PLUGIN_HTTP_MAX_BODY_BYTES,
          Math.floor(asNumber(item.maxBodyBytes, DEFAULT_PLUGIN_HTTP_MAX_BODY_BYTES)),
        ),
      ),
      run,
    });
  }

  const ui: PluginUiContribution[] = [];
  const rawUi = Array.isArray(contributes.ui) ? contributes.ui : [];
  for (const item of rawUi) {
    if (!isRecord(item)) {
      issues.push({ severity: "error", code: "ui_not_object", message: "contributes.ui entries must be objects" });
      continue;
    }
    const slot = asString(item.slot).trim();
    const id = asString(item.id, slot || "panel").trim();
    if (!slot) {
      issues.push({ severity: "error", code: "ui_slot_missing", message: `UI view "${id}" needs a slot` });
      continue;
    }
    ui.push({
      id,
      slot,
      title: asString(item.title, id),
      view: isRecord(item.view) ? item.view : {},
    });
  }

  const skills = Array.isArray(contributes.skills)
    ? contributes.skills.filter((entryValue): entryValue is string => typeof entryValue === "string")
    : [];

  const configRaw = isRecord(raw.config) ? raw.config : {};
  const manifest: PluginManifest = {
    id: asString(raw.id).trim(),
    name: asString(raw.name, asString(raw.id)).trim(),
    version: asString(raw.version, "0.0.0").trim(),
    description: asString(raw.description).trim(),
    author: asString(raw.author) || undefined,
    schema: PLUGIN_SCHEMA_V2,
    legacy: false,
    dirName,
    dir,
    sourceFile,
    kind: [],
    engine: {
      superagent: asString(engineRaw.superagent) || undefined,
      runtime: asString(engineRaw.runtime) || undefined,
      entry: entry || undefined,
    },
    config: {
      schema: isRecord(configRaw.schema) ? configRaw.schema : null,
      defaults: isRecord(configRaw.defaults) ? configRaw.defaults : {},
    },
    permissions: normalizePermissions(raw.permissions),
    tools,
    commands,
    events,
    prompts,
    skills,
    providers,
    channels,
    http,
    ui,
  };
  const declaredKind = asStringArray(raw.kind).filter((entryValue): entryValue is PluginKind =>
    ["tool", "command", "event", "prompt", "skill", "provider", "channel", "http", "ui"].includes(entryValue),
  );
  manifest.kind = declaredKind.length ? declaredKind : deriveKind(manifest);

  issues.push(...validateManifest(manifest));
  return { manifest, issues, sourceFile };
}

function parseLegacy(
  raw: Record<string, unknown>,
  dir: string,
  dirName: string,
  sourceFile: string,
): ManifestReadResult {
  const issues: ManifestIssue[] = [];
  const name = asString(raw.name).trim();
  const description = asString(raw.description).trim();
  const toolCommand = asString(raw.command, "bun index.js").trim() || "bun index.js";

  const tools: PluginToolContribution[] = [];
  if (name && description) {
    tools.push({
      name,
      description,
      parameters: isRecord(raw.parameters) ? raw.parameters : defaultParameters(),
      tier: "primary",
      // Legacy manifests cannot declare risk; treat them as write-capable so the
      // M0 tier gate keeps them out of subagent toolsets by default.
      risk: "write",
      toolsets: [],
      run: { exec: toolCommand, timeoutMs: DEFAULT_TIMEOUT_MS },
    });
  }

  const commands: PluginCommandContribution[] = [];
  const rawCommands = Array.isArray(raw.slash_commands) ? raw.slash_commands : Array.isArray(raw.slashCommands) ? raw.slashCommands : [];
  for (const item of rawCommands) {
    if (!isRecord(item)) continue;
    const commandName = asString(item.name).trim().replace(/^\//, "");
    if (!commandName) continue;
    commands.push({
      name: commandName,
      aliases: asStringArray(item.aliases),
      description: asString(item.description, `Custom slash command for hook ${name || dirName}`),
      run: { exec: asString(item.command, "bun index.js"), timeoutMs: DEFAULT_TIMEOUT_MS },
    });
  }

  const events: PluginEventContribution[] = [];
  const rawEvents = Array.isArray(raw.event_hooks) ? raw.event_hooks : Array.isArray(raw.hooks) ? raw.hooks : [];
  for (const item of rawEvents) {
    if (!isRecord(item)) continue;
    const event = asString(item.event).trim();
    const command = asString(item.command).trim();
    if (!event || !command) continue;
    events.push({ event, onTools: [], canDeny: false, canPatch: false, run: { exec: command, timeoutMs: DEFAULT_TIMEOUT_MS } });
  }

  const skills: string[] = [];
  for (const candidate of ["skills", path.join(".agents", "skills")]) {
    if (fs.existsSync(path.join(dir, candidate))) skills.push(candidate);
  }

  const manifest: PluginManifest = {
    id: dirName,
    name: name || dirName,
    version: asString(raw.version, "0.0.0"),
    description,
    schema: "superagent.hook/1",
    legacy: true,
    dirName,
    dir,
    sourceFile,
    kind: [],
    engine: {},
    config: { schema: null, defaults: {} },
    permissions: normalizePermissions(undefined),
    tools,
    commands,
    events,
    prompts: [],
    skills,
    providers: [],
    channels: [],
    http: [],
    ui: [],
  };
  manifest.kind = deriveKind(manifest);

  issues.push(...validateManifest(manifest));
  return { manifest, issues, sourceFile };
}

const ID_PATTERN = /^[a-z0-9][a-z0-9-]{1,48}$/;
const TOOL_NAME_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

export function validateManifest(manifest: PluginManifest): ManifestIssue[] {
  const issues: ManifestIssue[] = [];

  if (manifest.legacy) {
    if (!asString(manifest.tools[0]?.name).trim()) {
      issues.push({ severity: "error", code: "legacy_missing_name", message: "hook.json is missing a tool name" });
    }
    if (!manifest.description) {
      issues.push({ severity: "error", code: "legacy_missing_description", message: "hook.json is missing a description" });
    }
    return issues;
  }

  if (!ID_PATTERN.test(manifest.id)) {
    issues.push({ severity: "error", code: "id_invalid", message: `Plugin id "${manifest.id}" must be a lowercase slug (2-49 chars)` });
  }
  if (!/^\d+\.\d+\.\d+(?:[-+].*)?$/.test(manifest.version)) {
    issues.push({ severity: "warning", code: "version_invalid", message: `Plugin version "${manifest.version}" is not semver` });
  }
  if (!manifest.kind.length) {
    issues.push({ severity: "error", code: "kind_empty", message: "Plugin declares no contributions" });
  }

  const counts: Record<PluginKind, number> = {
    tool: manifest.tools.length,
    command: manifest.commands.length,
    event: manifest.events.length,
    prompt: manifest.prompts.length,
    skill: manifest.skills.length,
    provider: manifest.providers.length,
    channel: manifest.channels.length,
    http: manifest.http.length,
    ui: manifest.ui.length,
  };
  for (const declared of manifest.kind) {
    if (counts[declared] === 0) {
      issues.push({ severity: "error", code: "kind_mismatch", message: `kind declares "${declared}" but contributes none` });
    }
  }
  for (const [kindKey, count] of Object.entries(counts) as [PluginKind, number][]) {
    if (count > 0 && !manifest.kind.includes(kindKey)) {
      issues.push({ severity: "warning", code: "kind_undeclared", message: `contributes.${kindKey}s present but not listed in kind` });
    }
  }

  for (const tool of manifest.tools) {
    if (!TOOL_NAME_PATTERN.test(tool.name)) {
      issues.push({ severity: "error", code: "tool_name_invalid", message: `Tool name "${tool.name}" must match ${TOOL_NAME_PATTERN}` });
    }
    if (!tool.description.trim()) {
      issues.push({ severity: "error", code: "tool_description_missing", message: `Tool "${tool.name}" has no description` });
    }
    if (!tool.run.exec && !tool.run.import) {
      issues.push({ severity: "error", code: "tool_run_missing", message: `Tool "${tool.name}" has no executable run spec` });
    }
  }
  for (const command of manifest.commands) {
    if (!command.name) {
      issues.push({ severity: "error", code: "command_name_missing", message: "Command contribution has no name" });
    }
  }
  for (const provider of manifest.providers) {
    if (!ID_PATTERN.test(provider.id)) {
      issues.push({ severity: "error", code: "provider_id_invalid", message: `Provider id "${provider.id}" must be a lowercase slug (2-49 chars)` });
    }
    if (!provider.baseUrl && !provider.run) {
      issues.push({ severity: "error", code: "provider_base_url_missing", message: `Provider "${provider.id}" needs a baseUrl or an in-process run handler` });
    }
  }
  for (const channel of manifest.channels) {
    if (!channel.run.exec && !channel.run.import) {
      issues.push({ severity: "error", code: "channel_run_missing", message: `Channel "${channel.id}" has no run handler` });
    }
  }
  for (const route of manifest.http) {
    if (!route.path) {
      issues.push({ severity: "error", code: "http_path_missing", message: `HTTP route "${route.id}" has no path` });
    }
    if (!route.run.exec && !route.run.import) {
      issues.push({ severity: "error", code: "http_run_missing", message: `HTTP route "${route.id}" has no run handler` });
    }
    if (route.verify === "plugin" && route.auth !== "public") {
      issues.push({
        severity: "error",
        code: "http_verify_requires_public",
        message: `HTTP route "${route.id}" uses verify:"plugin" but is not a public webhook`,
      });
    }
    if (route.verify === "plugin") {
      issues.push({
        severity: "warning",
        code: "webhook_plugin_verified",
        message: `HTTP route "${route.id}" delegates signature verification to the plugin; keep the handler's compare constant-time`,
      });
    }
    if (route.allowUnsignedLoopback) {
      issues.push({
        severity: "warning",
        code: "webhook_unsigned_loopback",
        message: `HTTP route "${route.id}" accepts unsigned loopback callers; any TCP forward to localhost also looks local`,
      });
    }
  }
  for (const view of manifest.ui) {
    if (!view.slot) {
      issues.push({ severity: "error", code: "ui_slot_missing", message: `UI view "${view.id}" has no slot` });
    }
  }

  return issues;
}

/**
 * Minimal engine range check. Supports a single `>=x.y.z` comparator; any other
 * form is accepted with a warning from the caller so future semver syntax does
 * not silently quarantine valid plugins.
 */
export function engineRangeSupported(range: string | undefined): boolean {
  if (!range) return true;
  return /^>=\s*\d+\.\d+\.\d+$/.test(range.trim());
}

export function satisfiesEngine(range: string | undefined, runningVersion: string): boolean | null {
  if (!range) return true;
  const match = range.trim().match(/^>=\s*(\d+)\.(\d+)\.(\d+)$/);
  if (!match) return null;
  const required = match.slice(1, 4).map(Number);
  const current = runningVersion.split(".").map((part) => Number.parseInt(part, 10));
  for (let index = 0; index < 3; index += 1) {
    const have = Number.isFinite(current[index]) ? current[index] : 0;
    if (have > required[index]) return true;
    if (have < required[index]) return false;
  }
  return true;
}

/**
 * Read and normalize the manifest of a plugin directory.
 * Prefers `plugin.json`; falls back to legacy `hook.json`.
 */
export function readPluginManifest(dir: string, dirName: string): ManifestReadResult {
  for (const fileName of MANIFEST_FILE_ORDER) {
    const candidate = path.join(dir, fileName);
    if (!fs.existsSync(candidate)) continue;

    let raw: unknown;
    try {
      raw = JSON.parse(fs.readFileSync(candidate, "utf-8"));
    } catch (error: any) {
      return {
        issues: [{ severity: "error", code: "manifest_json_invalid", message: `${fileName}: ${error?.message || String(error)}` }],
        sourceFile: candidate,
      };
    }
    if (!isRecord(raw)) {
      return {
        issues: [{ severity: "error", code: "manifest_not_object", message: `${fileName} must contain a JSON object` }],
        sourceFile: candidate,
      };
    }
    if (fileName === "plugin.json" || raw.$schema === PLUGIN_SCHEMA_V2 || isRecord(raw.contributes)) {
      return parseV2(raw, dir, dirName, candidate);
    }
    return parseLegacy(raw, dir, dirName, candidate);
  }

  return { issues: [{ severity: "error", code: "manifest_missing", message: "No plugin.json or hook.json found" }] };
}
