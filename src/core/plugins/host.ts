/**
 * Plugin host (M0).
 *
 * Discovers plugin folders, validates their manifests, resolves name
 * collisions through the PluginRegistry, and exposes tools, slash commands and
 * event hooks to the existing runtime. The legacy `internal-hooks/` root is
 * read through the same pipeline so behavior is preserved.
 *
 * Design constraints for M0:
 * - No behavior change for a valid legacy `hook.json`.
 * - Plugin tools default to the primary tier; they are never injected into
 *   subagent toolsets unless the manifest declares it.
 * - Invalid manifests are skipped with a structured diagnostic.
 */

import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import type { Tool } from "../tools/types.js";
import type { SlashCommand } from "../commands/types.js";
import { registry } from "../commands/registry.js";
import { loadModelConfig, mutateModelConfig } from "../config/jsonConfig.js";
import { getRootConfigDir } from "../config/paths.js";
import { resolveWindowsShell, formatCommandForPowerShell } from "../tools/helpers.js";
import { executeHookCommand, appendQuotedArgs, type HookExecutionOptions } from "./runtime.js";
import {
  operatorTrustFindings,
  provenanceFindings,
  resolveTrustLevel,
  validateTrustPolicy,
  summarizePermissions,
  type PermissionSummary,
  type TrustLevel,
} from "./trust.js";
import {
  PluginRegistry,
  PLUGIN_PRECEDENCE,
  type PluginToolEntry,
  type RegistryDiagnostic,
} from "./registry.js";
import {
  PLUGIN_SCHEMA_V2,
  readPluginManifest,
  satisfiesEngine,
  type ManifestIssue,
  type PluginManifest,
} from "./manifest.js";
import { promptRegistry, type PromptWhen } from "./promptRegistry.js";
import { callPluginHandler, disposePluginModules, formatHandlerResult } from "./inProcess.js";
import { registerPluginExtensions, resetPluginExtensions } from "./extensions.js";
import { pluginHttpRegistry } from "./httpRoutes.js";
import { resolvePluginConfig } from "./pluginConfig.js";
import type { PluginEnvelope } from "./sdk.js";

export interface HookMetadata {
  name: string;
  dirName: string;
  description: string;
  active: boolean;
}

export interface PluginStatus {
  id: string;
  dirName: string;
  dir: string;
  sourceFile?: string;
  legacy: boolean;
  trust: TrustLevel;
  active: boolean;
  status: "loaded" | "inactive" | "quarantined" | "staged";
  issues: ManifestIssue[];
  toolNames: string[];
  commandNames: string[];
  eventNames: string[];
  promptIds: string[];
  providerIds: string[];
  channelIds: string[];
  httpIds: string[];
  uiIds: string[];
  permissions: PermissionSummary;
}

interface DiscoveredPlugin {
  dir: string;
  dirName: string;
  scope: "project" | "user" | "bundled";
  legacyRoot: boolean;
  precedence: number;
}

const MANIFEST_FILES = ["plugin.json", "hook.json"];
const SKIP_DIRECTORIES = new Set(["node_modules", ".staging", ".git", "dist"]);

export interface EventDecision {
  denied: boolean;
  reason?: string;
  patch?: Record<string, unknown>;
  pluginId?: string;
}

const EVENT_ALIAS_GROUPS: string[][] = [
  ["pre_tool", "tool.pre"],
  ["post_tool", "tool.post"],
  ["pre_command", "command.pre"],
  ["post_command", "command.post"],
];

/** Canonical + alias names so `tool.pre` and `pre_tool` behave identically. */
function eventAliases(event: string): string[] {
  return EVENT_ALIAS_GROUPS.find((group) => group.includes(event)) || [event];
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`event hook timed out after ${timeoutMs}ms`)), timeoutMs);
    timer.unref?.();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

interface ParsedEventResponse {
  decision?: string;
  reason?: unknown;
  patch?: unknown;
}

function parseEventResponse(stdout: string): ParsedEventResponse | null {
  const trimmed = (stdout || "").trim();
  if (!trimmed.startsWith("{")) return null;
  try {
    const parsed = JSON.parse(trimmed);
    return typeof parsed === "object" && parsed !== null ? (parsed as ParsedEventResponse) : null;
  } catch {
    return null;
  }
}

let runningVersionCache: string | undefined;

/** Warn once per process about legacy manifests that still need migration. */
const warnedLegacyPlugins = new Set<string>();

function getRunningVersion(): string | undefined {
  if (runningVersionCache !== undefined) return runningVersionCache || undefined;
  try {
    const packageJsonPath = fileURLToPath(new URL("../../../package.json", import.meta.url));
    const parsed = JSON.parse(fs.readFileSync(packageJsonPath, "utf-8")) as { version?: unknown };
    runningVersionCache = typeof parsed.version === "string" ? parsed.version : "";
  } catch {
    runningVersionCache = "";
  }
  return runningVersionCache || undefined;
}

export function getActiveHooksForProject(projectPath: string): string[] | null {
  try {
    const config = loadModelConfig();
    const active = config.activeHooks?.[projectPath];
    if (Array.isArray(active)) return active;
  } catch (error) {
    console.error("[Plugin Host] Failed to read active hooks from model-config.json:", error);
  }
  return null;
}

export function saveActiveHooksForProject(projectPath: string, activeHooks: string[]): void {
  try {
    mutateModelConfig((config) => {
      if (!config.activeHooks) config.activeHooks = {};
      config.activeHooks[projectPath] = activeHooks;
    });
  } catch (error) {
    console.error("[Plugin Host] Failed to save active hooks to model-config.json:", error);
  }
}

function safeReadDir(root: string): fs.Dirent[] {
  try {
    return fs.readdirSync(root, { withFileTypes: true });
  } catch (error: any) {
    console.error(`[Plugin Host] Failed to read ${root}:`, error?.message || String(error));
    return [];
  }
}

function hasManifest(dir: string): boolean {
  return MANIFEST_FILES.some((fileName) => fs.existsSync(path.join(dir, fileName)));
}

/**
 * Bundled plugins live next to the compiled entrypoint. A source checkout must
 * never treat its own `plugins/` folder as bundled: that folder is project data.
 */
function getBundledPluginRoot(): string | null {
  const moduleUrl = import.meta.url;
  if (!moduleUrl.includes("/dist/") && !moduleUrl.includes("\\dist\\")) return null;
  return path.join(fileURLToPath(new URL("../../../", moduleUrl)), "plugins");
}

/** Roots scanned in precedence order (highest first). */
export function getPluginRoots(): DiscoveredPlugin[] {
  const discovered: DiscoveredPlugin[] = [];
  const projectPath = process.cwd();

  for (const rootName of ["plugins", "internal-hooks"]) {
    const root = path.join(projectPath, rootName);
    if (!fs.existsSync(root)) continue;
    for (const entry of safeReadDir(root)) {
      if (!entry.isDirectory()) continue;
      if (SKIP_DIRECTORIES.has(entry.name) || entry.name.startsWith(".")) continue;
      const dir = path.join(root, entry.name);
      if (!hasManifest(dir)) continue;
      discovered.push({
        dir,
        dirName: entry.name,
        scope: "project",
        legacyRoot: rootName === "internal-hooks",
        precedence: PLUGIN_PRECEDENCE.project,
      });
    }
  }

  const bundledRoot = getBundledPluginRoot();
  if (bundledRoot && fs.existsSync(bundledRoot) && path.resolve(bundledRoot) !== path.resolve(projectPath, "plugins")) {
    for (const entry of safeReadDir(bundledRoot)) {
      if (!entry.isDirectory()) continue;
      if (SKIP_DIRECTORIES.has(entry.name) || entry.name.startsWith(".")) continue;
      const dir = path.join(bundledRoot, entry.name);
      if (!hasManifest(dir)) continue;
      discovered.push({
        dir,
        dirName: entry.name,
        scope: "bundled",
        legacyRoot: false,
        precedence: PLUGIN_PRECEDENCE.bundled,
      });
    }
  }

  // The user scope follows the active profile (SUPERAGENT_CONFIG_DIR), the same
  // root install.ts and the lockfile use; a custom profile must see its plugins.
  const userRoot = path.join(getRootConfigDir(), "plugins");
  if (fs.existsSync(userRoot)) {
    for (const entry of safeReadDir(userRoot)) {
      if (!entry.isDirectory()) continue;
      if (SKIP_DIRECTORIES.has(entry.name) || entry.name.startsWith(".")) continue;
      const dir = path.join(userRoot, entry.name);
      if (!hasManifest(dir)) continue;
      discovered.push({
        dir,
        dirName: entry.name,
        scope: "user",
        legacyRoot: false,
        precedence: PLUGIN_PRECEDENCE.user,
      });
    }
  }

  return discovered;
}

function isActive(discovered: DiscoveredPlugin, activeHooks: string[] | null): boolean {
  return activeHooks === null || activeHooks.includes(discovered.dirName);
}

function logPath(): string {
  return path.join(process.cwd(), "plugins", "hooks.log");
}

function appendLog(entry: string): void {
  try {
    fs.mkdirSync(path.dirname(logPath()), { recursive: true });
    fs.appendFileSync(logPath(), entry, "utf-8");
  } catch {
    // Telemetry logging must never break execution.
  }
}

function errorMessageFrom(error: any): string {
  const stderr = error?.stderr ? String(error.stderr).trim() : "";
  const stdout = error?.stdout ? String(error.stdout).trim() : "";
  return stderr || stdout || error?.message || String(error);
}

/** Legacy hooks receive raw args JSON; v2 plugins receive the documented envelope. */
function buildStdin(manifest: PluginManifest, contributionId: string, args: Record<string, unknown>, cwd: string): string {
  if (manifest.schema !== PLUGIN_SCHEMA_V2) return JSON.stringify(args);
  return JSON.stringify({
    api: 1,
    plugin: manifest.id,
    contribution: { type: "tool", id: contributionId },
    args,
    context: { cwd },
    config: resolvePluginConfig(manifest),
  });
}

/** Envelope passed to in-process handlers; mirrors the subprocess contract. */
function pluginEnvelope(
  manifest: PluginManifest,
  type: PluginEnvelope["contribution"]["type"],
  id: string,
  args: Record<string, unknown>,
  cwd: string,
): PluginEnvelope {
  return {
    api: 1,
    plugin: manifest.id,
    contribution: { type, id },
    args,
    context: { cwd, workspace: cwd },
    config: resolvePluginConfig(manifest),
  };
}

async function executeToolContribution(
  entry: PluginToolEntry,
  args: Record<string, unknown>,
  cwd: string,
  signal?: AbortSignal,
): Promise<string> {
  const run = entry.run;
  if (run.import) {
    const startedAt = Date.now();
    try {
      const result = await callPluginHandler(
        entry.manifest,
        run.import,
        pluginEnvelope(entry.manifest, "tool", entry.tool.name, args, cwd),
      );
      const output = formatHandlerResult(result).trim();
      appendLog(
        `[${new Date().toISOString()}] [TOOL: ${entry.tool.name}] [PLUGIN: ${entry.pluginId}] [STATUS: SUCCESS] [MODE: import] [DURATION: ${Date.now() - startedAt}ms]\n` +
          `Stdout:\n${output || "(none)"}\n` +
          "--------------------------------------------------------------------------------\n",
      );
      return output;
    } catch (error: any) {
      appendLog(
        `[${new Date().toISOString()}] [TOOL: ${entry.tool.name}] [PLUGIN: ${entry.pluginId}] [STATUS: FAILED] [MODE: import] [DURATION: ${Date.now() - startedAt}ms]\n` +
          `Error: ${error?.message || String(error)}\n` +
          "--------------------------------------------------------------------------------\n",
      );
      throw new Error(`[Plugin Import Error] ${error?.message || String(error)}`);
    }
  }
  const execOptions: HookExecutionOptions | undefined = entry.manifest.legacy
    ? undefined
    : { restrictEnv: true, envAllowlist: entry.manifest.permissions.env.read };
  let finalCommand = run.exec || "";
  if (process.platform === "win32" && finalCommand) {
    const resolved = resolveWindowsShell();
    if (!resolved.isBash) finalCommand = formatCommandForPowerShell(finalCommand);
  }

  const argsJson = buildStdin(entry.manifest, entry.tool.name, args, cwd);
  const startedAt = Date.now();
  try {
    const result = await executeHookCommand(
      finalCommand,
      cwd,
      signal,
      argsJson,
      run.timeoutMs,
      entry.dir,
      undefined,
      entry.extraEnv,
      execOptions,
    );
    appendLog(
      `[${new Date().toISOString()}] [TOOL: ${entry.tool.name}] [PLUGIN: ${entry.pluginId}] [STATUS: SUCCESS] [DURATION: ${Date.now() - startedAt}ms]\n` +
        `Args: ${argsJson}\nStdout:\n${result.stdout || "(none)"}\nStderr:\n${result.stderr || "(none)"}\n` +
        "--------------------------------------------------------------------------------\n",
    );
    return result.stdout.trim();
  } catch (error: any) {
    const message = errorMessageFrom(error);
    appendLog(
      `[${new Date().toISOString()}] [TOOL: ${entry.tool.name}] [PLUGIN: ${entry.pluginId}] [STATUS: FAILED (exit code ${error?.exitCode || 1})] [DURATION: ${Date.now() - startedAt}ms]\n` +
        `Args: ${argsJson}\nError: ${message}\n` +
        "--------------------------------------------------------------------------------\n",
    );
    throw new Error(`[Hook Execution Error] ${message}`);
  }
}

export class PluginHost {
  private registry = new PluginRegistry();
  private registeredCommands: string[] = [];
  private statuses: PluginStatus[] = [];
  private loaded = false;

  /** Reload every contribution from disk. Safe to call repeatedly. */
  reload(): void {
    // Plugin HTTP routes are published atomically. The whole pass — including
    // `dispose()`'s reset — runs inside a registry transaction, so every route
    // from the previous generation keeps matching while the new one is being
    // discovered and registered (no webhook 404 window). A throw during the pass
    // discards the staged generation and leaves the previous routes live.
    pluginHttpRegistry.beginUpdate();
    let committed = false;
    try {
      this.loadContributions();
      committed = true;
    } finally {
      pluginHttpRegistry.endUpdate(committed);
    }
  }

  private loadContributions(): void {
    this.dispose();

    const projectPath = process.cwd();
    const activeHooks = getActiveHooksForProject(projectPath);
    const discovered = getPluginRoots().sort(
      (left, right) => right.precedence - left.precedence || left.dirName.localeCompare(right.dirName),
    );
    const runningVersion = getRunningVersion();

    const manifestCache = new Map<string, ReturnType<typeof readPluginManifest>>();
    const readManifest = (plugin: DiscoveredPlugin) => {
      const cached = manifestCache.get(plugin.dir);
      if (cached) return cached;
      const result = readPluginManifest(plugin.dir, plugin.dirName);
      manifestCache.set(plugin.dir, result);
      return result;
    };

    // Same-precedence tool-name collisions refuse every involved plugin before
    // anything registers, so a refused contribution never hides a live tool.
    const toolOwners = new Map<string, Array<{ id: string; precedence: number }>>();
    for (const plugin of discovered) {
      if (!isActive(plugin, activeHooks)) continue;
      const { manifest } = readManifest(plugin);
      if (!manifest) continue;
      for (const tool of manifest.tools) {
        const owners = toolOwners.get(tool.name) || [];
        owners.push({ id: manifest.id, precedence: plugin.precedence });
        toolOwners.set(tool.name, owners);
      }
    }
    const quarantined = new Map<string, string>();
    for (const [toolName, owners] of toolOwners) {
      const byPrecedence = new Map<number, string[]>();
      for (const owner of owners) {
        const ids = byPrecedence.get(owner.precedence) || [];
        ids.push(owner.id);
        byPrecedence.set(owner.precedence, ids);
      }
      for (const ids of byPrecedence.values()) {
        if (ids.length < 2) continue;
        const message = `Tool name "${toolName}" is contributed by ${ids.map((id) => `"${id}"`).join(" and ")} at the same precedence; both are refused`;
        for (const id of ids) quarantined.set(id, message);
      }
    }

    for (const plugin of discovered) {
      const active = isActive(plugin, activeHooks);
      const { manifest, issues, sourceFile } = readManifest(plugin);
      const status: PluginStatus = {
        id: manifest?.id || plugin.dirName,
        dirName: plugin.dirName,
        dir: plugin.dir,
        sourceFile,
        legacy: manifest?.legacy ?? plugin.legacyRoot,
        trust: "user",
        active,
        status: "inactive",
        issues: [...issues],
        toolNames: [],
        commandNames: [],
        eventNames: [],
        promptIds: [],
        providerIds: [],
        channelIds: [],
        httpIds: [],
        uiIds: [],
        permissions: { fsRead: [], fsWrite: [], net: false, exec: [], env: [] },
      };

      if (!manifest) {
        this.statuses.push(status);
        continue;
      }

      if (manifest.legacy && !warnedLegacyPlugins.has(manifest.id)) {
        warnedLegacyPlugins.add(manifest.id);
        console.warn(`[Plugin Host] "${manifest.id}" uses legacy hook.json. Run /plugin migrate ${manifest.id} to convert it.`);
      }

      const trust = resolveTrustLevel({ staged: false, scope: plugin.scope, manifest });
      status.trust = trust;
      status.permissions = summarizePermissions(manifest);
      // Signed provenance is checked before anything registers: a tampered,
      // modified or version-mismatched record quarantines the plugin instead of
      // silently demoting it to user trust.
      status.issues.push(...provenanceFindings(manifest));
      // Project-scope plugins need an explicit operator trust override before
      // they may contribute runtime surfaces or in-process handlers.
      status.issues.push(...operatorTrustFindings({ scope: plugin.scope, manifest }));
      const trustPolicy = validateTrustPolicy(manifest, trust);
      for (const message of trustPolicy.errors) {
        status.issues.push({ severity: "error", code: "trust_policy", message });
      }
      for (const message of trustPolicy.warnings) {
        status.issues.push({ severity: "warning", code: "trust_policy", message });
      }

      if (status.issues.some((issue) => issue.severity === "error")) {
        status.status = "quarantined";
        this.statuses.push(status);
        continue;
      }

      const collision = quarantined.get(manifest.id);
      if (collision) {
        status.status = "quarantined";
        status.issues.push({ severity: "error", code: "tool_collision", message: collision });
        this.registry.addDiagnostic({
          level: "error",
          code: "tool_collision",
          pluginId: manifest.id,
          message: collision,
        });
        this.statuses.push(status);
        continue;
      }

      if (satisfiesEngine(manifest.engine.superagent, runningVersion || "0.0.0") === false) {
        status.status = "quarantined";
        status.issues.push({
          severity: "error",
          code: "engine_mismatch",
          message: `Requires superagent ${manifest.engine.superagent}, running ${runningVersion}`,
        });
        this.statuses.push(status);
        continue;
      }

      if (!active) {
        this.statuses.push(status);
        continue;
      }

      const extensions = registerPluginExtensions(manifest);
      status.issues.push(...extensions.issues);
      if (extensions.issues.some((issue) => issue.severity === "error")) {
        status.status = "quarantined";
        this.statuses.push(status);
        continue;
      }
      status.providerIds.push(...extensions.providerIds);
      status.channelIds.push(...extensions.channelIds);
      status.httpIds.push(...extensions.httpIds);
      status.uiIds.push(...extensions.uiIds);

      this.registerTools(plugin, manifest, status);
      this.registerCommands(manifest, status);
      this.registerEvents(plugin, manifest, status);
      this.registerPrompts(plugin, manifest, status);
      status.status = "loaded";
      this.statuses.push(status);
    }

    this.loaded = true;
  }

  private registerTools(plugin: DiscoveredPlugin, manifest: PluginManifest, status: PluginStatus): void {
    for (const contribution of manifest.tools) {
      const pluginId = manifest.id;
      const tool: Tool = {
        name: contribution.name,
        description: contribution.description,
        parameters: contribution.parameters,
        execute: async (args, cwd, signal) => {
          const entry = this.registry.getTool(contribution.name);
          if (!entry) {
            throw new Error(`[Hook Execution Error] Plugin contribution "${contribution.name}" is no longer loaded`);
          }
          return executeToolContribution(entry, args as Record<string, unknown>, cwd, signal);
        },
      };

      const added = this.registry.addTool({
        pluginId,
        dirName: plugin.dirName,
        dir: plugin.dir,
        legacy: manifest.legacy,
        precedence: plugin.precedence,
        tool,
        tier: contribution.tier,
        risk: contribution.risk,
        toolsets: contribution.toolsets,
        manifest,
        run: contribution.run,
      });
      if (added) status.toolNames.push(contribution.name);
    }
  }

  private registerCommands(manifest: PluginManifest, status: PluginStatus): void {
    for (const contribution of manifest.commands) {
      const shadowedBy = registry.get(contribution.name);
      if (shadowedBy) {
        this.registry.addDiagnostic({
          level: "warning",
          code: "command_shadowed",
          pluginId: manifest.id,
          contribution: contribution.name,
          message: `Command "/${contribution.name}" from "${manifest.id}" is shadowed by an existing command`,
        });
        continue;
      }

      const pluginDir = status.dir;
      const commandExecOptions: HookExecutionOptions | undefined = manifest.legacy
        ? undefined
        : { restrictEnv: true, envAllowlist: manifest.permissions.env.read };
      const slashCommand: SlashCommand = {
        name: contribution.name,
        aliases: contribution.aliases,
        description: contribution.description,
        execute: async (args, ctx) => {
          if (contribution.run.import) {
            try {
              const result = await callPluginHandler(
                manifest,
                contribution.run.import,
                pluginEnvelope(manifest, "command", contribution.name, { args: args || "" }, process.cwd()),
              );
              const text = formatHandlerResult(result).trim();
              if (text) ctx.addLine({ type: "system", content: text, timestamp: Date.now() });
            } catch (error: any) {
              ctx.addLine({
                type: "error",
                content: `[Hook Command Error] ${error?.message || String(error)}`,
                timestamp: Date.now(),
              });
            }
            return;
          }
          const base = contribution.run.exec || "";
          if (!base) {
            ctx.addLine({
              type: "error",
              content: `[Hook Command Error] Plugin "${manifest.id}" declares no exec command`,
              timestamp: Date.now(),
            });
            return;
          }
          const finalCommand =
            manifest.schema === PLUGIN_SCHEMA_V2 ? appendQuotedArgs(base, args || "") : args ? `${base} ${args}` : base;

          let commandToRun = finalCommand;
          if (process.platform === "win32") {
            const resolved = resolveWindowsShell();
            if (!resolved.isBash) commandToRun = formatCommandForPowerShell(commandToRun);
          }

          ctx.addLine({ type: "system", content: `[Hook Command] Running: ${finalCommand}`, timestamp: Date.now() });
          const startedAt = Date.now();
          try {
            const result = await executeHookCommand(
              commandToRun,
              process.cwd(),
              undefined,
              undefined,
              contribution.run.timeoutMs,
              pluginDir,
              undefined,
              undefined,
              commandExecOptions,
            );
            appendLog(
              `[${new Date().toISOString()}] [COMMAND: /${contribution.name}] [HOOK: ${manifest.name}] [STATUS: SUCCESS] [DURATION: ${Date.now() - startedAt}ms]\n` +
                `Arguments: ${args || "(none)"}\nStdout:\n${result.stdout || "(none)"}\nStderr:\n${result.stderr || "(none)"}\n` +
                "--------------------------------------------------------------------------------\n",
            );
            if (result.stdout.trim()) {
              ctx.addLine({ type: "system", content: result.stdout.trim(), timestamp: Date.now() });
            }
          } catch (error: any) {
            const message = errorMessageFrom(error);
            appendLog(
              `[${new Date().toISOString()}] [COMMAND: /${contribution.name}] [HOOK: ${manifest.name}] [STATUS: FAILED (exit code ${error?.exitCode || 1})] [DURATION: ${Date.now() - startedAt}ms]\n` +
                `Arguments: ${args || "(none)"}\nError: ${message}\n` +
                "--------------------------------------------------------------------------------\n",
            );
            ctx.addLine({ type: "error", content: `[Hook Command Error] ${message}`, timestamp: Date.now() });
          }
        },
      };

      if (registry.registerIfAbsent(slashCommand)) {
        this.registeredCommands.push(contribution.name);
        status.commandNames.push(contribution.name);
      }
    }
  }

  private registerEvents(plugin: DiscoveredPlugin, manifest: PluginManifest, status: PluginStatus): void {
    const execOptions: HookExecutionOptions | undefined = manifest.legacy
      ? undefined
      : { restrictEnv: true, envAllowlist: manifest.permissions.env.read };
    for (const contribution of manifest.events) {
      this.registry.addEvent({
        pluginId: manifest.id,
        dirName: plugin.dirName,
        dir: plugin.dir,
        precedence: plugin.precedence,
        event: contribution.event,
        onTools: contribution.onTools,
        canDeny: contribution.canDeny,
        canPatch: contribution.canPatch,
        timeoutMs: Math.min(contribution.run.timeoutMs ?? 3000, 3000),
        execOptions,
        run: contribution.run,
        manifest,
      });
      status.eventNames.push(contribution.event);
    }
  }

  private registerPrompts(plugin: DiscoveredPlugin, manifest: PluginManifest, status: PluginStatus): void {
    const root = path.resolve(plugin.dir);
    for (const contribution of manifest.prompts) {
      const resolved = path.resolve(plugin.dir, contribution.path);
      if (resolved !== root && !resolved.startsWith(root + path.sep)) {
        status.issues.push({
          severity: "warning",
          code: "prompt_path_outside_plugin",
          message: `Prompt "${contribution.id}" path escapes the plugin folder`,
        });
        continue;
      }

      let content: string;
      try {
        const stat = fs.statSync(resolved);
        if (!stat.isFile()) throw new Error("not a regular file");
        if (stat.size > 200_000) throw new Error("file exceeds 200KB");
        content = fs.readFileSync(resolved, "utf-8");
      } catch (error: any) {
        status.issues.push({
          severity: "warning",
          code: "prompt_unreadable",
          message: `Prompt "${contribution.id}": ${error?.message || String(error)}`,
        });
        continue;
      }

      const raw = contribution.when;
      const when: PromptWhen = {
        regex: typeof raw.regex === "string" ? raw.regex : undefined,
        tier: raw.tier === "subagent" || raw.tier === "single" ? raw.tier : undefined,
        always: raw.always === true,
      };

      promptRegistry.register({
        pluginId: manifest.id,
        id: contribution.id,
        slot: contribution.slot,
        when,
        priority: contribution.priority,
        budgetTokens: contribution.budgetTokens,
        content,
        precedence: plugin.precedence,
      });
      status.promptIds.push(contribution.id);
    }
  }

  getToolEntries(): PluginToolEntry[] {
    if (!this.loaded) this.reload();
    return this.registry.getToolEntries();
  }

  getLoadedToolNames(): string[] {
    return this.getToolEntries().map((entry) => entry.tool.name);
  }

  /**
   * Fresh disk scan for listing surfaces. Does not reload or re-register
   * contributions, so calling it from `/ih list` never disturbs a live session.
   */
  scanAvailable(): HookMetadata[] {
    const activeHooks = getActiveHooksForProject(process.cwd());
    const available: HookMetadata[] = [];
    for (const plugin of getPluginRoots()) {
      const { manifest, issues } = readPluginManifest(plugin.dir, plugin.dirName);
      if (!manifest) continue;
      if (issues.some((issue) => issue.severity === "error")) continue;
      available.push({
        name: manifest.id,
        dirName: plugin.dirName,
        description: manifest.description,
        active: activeHooks === null || activeHooks.includes(plugin.dirName),
      });
    }
    return available;
  }

  getAvailable(): HookMetadata[] {
    return this.scanAvailable();
  }

  /**
   * Staged plugins live in `plugins/.staging/` and are never registered, but the
   * management surface lists them so a human can review and promote them.
   */
  getStagedStatuses(): PluginStatus[] {
    const root = path.join(process.cwd(), "plugins", ".staging");
    if (!fs.existsSync(root)) return [];
    const staged: PluginStatus[] = [];
    for (const entry of safeReadDir(root)) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      const dir = path.join(root, entry.name);
      const { manifest, issues, sourceFile } = readPluginManifest(dir, entry.name);
      if (!manifest) continue;
      staged.push({
        id: manifest.id,
        dirName: entry.name,
        dir,
        sourceFile,
        legacy: manifest.legacy,
        trust: "staged",
        active: false,
        status: "staged",
        issues: [...issues],
        toolNames: manifest.tools.map((tool) => tool.name),
        commandNames: manifest.commands.map((command) => command.name),
        eventNames: manifest.events.map((event) => event.event),
        promptIds: manifest.prompts.map((prompt) => prompt.id),
        providerIds: manifest.providers.map((provider) => provider.id),
        channelIds: manifest.channels.map((channel) => channel.id),
        httpIds: manifest.http.map((route) => route.id),
        uiIds: manifest.ui.map((view) => view.id),
        permissions: summarizePermissions(manifest),
      });
    }
    return staged;
  }

  getStatuses(): PluginStatus[] {
    if (!this.loaded) this.reload();
    return this.statuses;
  }

  getDiagnostics(): RegistryDiagnostic[] {
    if (!this.loaded) this.reload();
    const promptDiagnostics: RegistryDiagnostic[] = promptRegistry.getDiagnostics().map((message) => ({
      level: "warning",
      code: "prompt_skipped",
      pluginId: "plugin-prompts",
      message,
    }));
    return [...this.registry.getDiagnostics(), ...promptDiagnostics];
  }

  async runEventDecision(event: string, contextData: unknown): Promise<EventDecision | undefined> {
    if (!this.loaded) this.reload();
    let decision: EventDecision | undefined;

    for (const eventName of eventAliases(event)) {
      for (const entry of this.registry.getEventEntries(eventName)) {
        if (entry.onTools.length > 0) {
          const toolName = (contextData as any)?.toolName;
          if (typeof toolName !== "string" || !entry.onTools.includes(toolName)) continue;
        }

        if (entry.run.import) {
          try {
            const raw = await withTimeout(
              Promise.resolve(
                callPluginHandler(
                  entry.manifest,
                  entry.run.import,
                  pluginEnvelope(entry.manifest, "event", eventName, (contextData as Record<string, unknown>) || {}, process.cwd()),
                ),
              ),
              entry.timeoutMs,
            );
            const parsed =
              typeof raw === "object" && raw !== null
                ? (raw as ParsedEventResponse)
                : parseEventResponse(String(raw ?? ""));
            if (!parsed) continue;
            if (parsed.decision === "deny" && entry.canDeny) {
              return {
                denied: true,
                reason: typeof parsed.reason === "string" ? parsed.reason : `blocked by plugin ${entry.pluginId}`,
                pluginId: entry.pluginId,
              };
            }
            if (entry.canPatch && parsed.patch && typeof parsed.patch === "object") {
              decision = {
                denied: decision?.denied ?? false,
                patch: parsed.patch as Record<string, unknown>,
                pluginId: entry.pluginId,
              };
            }
          } catch (error: any) {
            console.warn(`[Plugin Host] Event hook "${eventName}" failed for ${entry.dirName}:`, errorMessageFrom(error));
          }
          continue;
        }

        let finalCommand = entry.run.exec || "";
        if (!finalCommand) continue;
        if (process.platform === "win32") {
          const resolved = resolveWindowsShell();
          if (!resolved.isBash) finalCommand = formatCommandForPowerShell(finalCommand);
        }

        const startedAt = Date.now();
        try {
          const result = await withTimeout(
            executeHookCommand(
              finalCommand,
              process.cwd(),
              undefined,
              JSON.stringify(contextData),
              entry.timeoutMs,
              entry.dir,
              eventName,
              undefined,
              entry.execOptions,
            ),
            entry.timeoutMs,
          );

          const status = result.exitCode !== 0 ? `FAILED (exit code ${result.exitCode})` : "SUCCESS";
          appendLog(
            `[${new Date().toISOString()}] [EVENT: ${eventName}] [HOOK: ${entry.dirName}] [STATUS: ${status}] [DURATION: ${Date.now() - startedAt}ms]\n` +
              `Command: ${finalCommand}\nStdout:\n${result.stdout || "(none)"}\nStderr:\n${result.stderr || "(none)"}\n` +
              "--------------------------------------------------------------------------------\n",
          );

          const parsed = parseEventResponse(result.stdout);
          if (!parsed) continue;
          if (parsed.decision === "deny" && entry.canDeny) {
            return {
              denied: true,
              reason: typeof parsed.reason === "string" ? parsed.reason : `blocked by plugin ${entry.pluginId}`,
              pluginId: entry.pluginId,
            };
          }
          if (entry.canPatch && parsed.patch && typeof parsed.patch === "object") {
            decision = {
              denied: decision?.denied ?? false,
              patch: parsed.patch as Record<string, unknown>,
              pluginId: entry.pluginId,
            };
          }
        } catch (error: any) {
          console.warn(`[Plugin Host] Event hook "${eventName}" failed for ${entry.dirName}:`, errorMessageFrom(error));
        }
      }
    }

    return decision;
  }

  async runEvent(event: string, contextData: unknown): Promise<void> {
    await this.runEventDecision(event, contextData);
  }

  /** Release every contribution. Safe to call before a reload or on shutdown. */
  dispose(): void {
    for (const commandName of this.registeredCommands) registry.unregister(commandName);
    this.registeredCommands = [];
    this.registry.reset();
    promptRegistry.reset();
    resetPluginExtensions();
    void disposePluginModules();
    this.statuses = [];
    this.loaded = false;
  }

  getRuntimeStats(): { tools: number; commands: number; events: number; prompts: number; loaded: boolean } {
    const statuses = this.getStatuses();
    return {
      tools: this.registry.getToolEntries().length,
      commands: this.registeredCommands.length,
      events: this.registry.getEventEntries().length,
      prompts: statuses.reduce((total, status) => total + status.promptIds.length, 0),
      loaded: statuses.some((status) => status.status === "loaded"),
    };
  }
}

export const pluginHost = new PluginHost();
