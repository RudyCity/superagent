/**
 * Plugin trust and static authoring analysis (M2).
 *
 * A plugin's trust level decides what it may do once activated: staged plugins
 * never load, agent-authored plugins may not use the network or veto events, and
 * user-installed plugins load normally.
 */

import fs from "fs";
import path from "path";
import { loadModelConfig, mutateModelConfig } from "../config/jsonConfig.js";
import type { ManifestIssue, PluginManifest, PluginTrust } from "./manifest.js";
import {
  PROVENANCE_FILE,
  hasVerifiedAgentProvenance,
  provenanceFilePath,
  readProvenance,
  verifyProvenance,
} from "./pluginProvenance.js";

export type TrustLevel = PluginTrust;

const MAX_ENTRY_BYTES = 200_000;

/**
 * Signals that an entrypoint can spawn a child process.
 *
 * `child_process` covers Node's API. `Bun.spawn` and `Bun.$` are the native Bun
 * equivalents, and this runtime runs on Bun, so omitting them would leave the
 * most likely path unguarded. `process.binding` reaches the same primitives
 * without importing anything at all.
 */
const SPAWN_PATTERN = /child_process|Bun\.spawn|Bun\.\$|process\.binding/;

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

/**
 * Drop the operator override for one plugin. Returns false when no override was
 * stored, so `/plugin trust <id> --clear` can say so instead of pretending.
 */
export function clearTrustOverride(pluginId: string): boolean {
  let removed = false;
  mutateModelConfig((config: any) => {
    const trust = config?.plugins?.trust;
    if (!trust || typeof trust !== "object" || !Object.hasOwn(trust, pluginId)) return;
    delete trust[pluginId];
    removed = true;
    if (Object.keys(trust).length === 0) delete config.plugins.trust;
  });
  return removed;
}

export function resolveTrustLevel(input: {
  staged: boolean;
  scope: "project" | "user" | "bundled";
  manifest: PluginManifest;
}): TrustLevel {
  if (input.staged) return "staged";
  const override = getTrustOverride(input.manifest.id);
  if (override) return override;
  if (input.scope === "bundled") return "bundled";
  if (input.scope === "user") return "user";
  // Project scope: a manifest that still says `author: "agent"` stays agent,
  // and a verified provenance record proves agent origin even after the
  // manifest field was removed or rewritten.
  if ((input.manifest as any).author === "agent") return "agent";
  if (hasVerifiedAgentProvenance(input.manifest.dir, input.manifest.id, input.manifest.version)) return "agent";
  return "user";
}

/**
 * Provenance integrity errors for one plugin directory.
 *
 * - No provenance file: no finding (pre-provenance plugins and hand-authored
 *   project plugins are handled by the operator-trust rule instead).
 * - File present but unreadable/invalid shape/bad HMAC: `provenance_invalid`.
 * - Valid record bound to a different id/version than the manifest:
 *   `provenance_mismatch`.
 */
export function provenanceFindings(manifest: PluginManifest): ManifestIssue[] {
  const dir = (manifest as any)?.dir;
  if (typeof dir !== "string" || dir.length === 0) return [];
  if (!fs.existsSync(provenanceFilePath(dir))) return [];

  const record = readProvenance(dir);
  if (!record) {
    return [
      {
        severity: "error",
        code: "provenance_invalid",
        message: `${PROVENANCE_FILE} exists but is not a valid agent provenance record`,
      },
    ];
  }
  if (!verifyProvenance(record, record.id, record.version)) {
    return [
      {
        severity: "error",
        code: "provenance_invalid",
        message: `${PROVENANCE_FILE} signature does not verify; the record was tampered with or signed by a different key`,
      },
    ];
  }
  if (record.id !== manifest.id || record.version !== manifest.version) {
    return [
      {
        severity: "error",
        code: "provenance_mismatch",
        message: `${PROVENANCE_FILE} records ${record.id}@${record.version} but the manifest is ${manifest.id}@${manifest.version}`,
      },
    ];
  }
  return [];
}

/** Runtime surfaces that execute plugin code or open network/UI entry points. */
export function hasRuntimeSurfaces(manifest: PluginManifest): boolean {
  const surfaceLists: unknown[] = [
    (manifest as any)?.providers,
    (manifest as any)?.channels,
    (manifest as any)?.http,
    (manifest as any)?.ui,
  ];
  if (surfaceLists.some((list) => Array.isArray(list) && list.length > 0)) return true;

  const contributions: unknown[] = [
    ...((manifest as any)?.tools || []),
    ...((manifest as any)?.commands || []),
    ...((manifest as any)?.events || []),
    ...((manifest as any)?.channels || []),
    ...((manifest as any)?.http || []),
    ...((manifest as any)?.providers || []),
  ];
  return contributions.some((contribution) => Boolean((contribution as any)?.run?.import));
}

const OPERATOR_APPROVAL_REQUIRED: ManifestIssue["code"] = "operator_trust_required";

/**
 * Tools that declare `risk: "exec"` are held to the same bar as runtime
 * surfaces: a project-scope plugin may not ship one without an explicit
 * operator grant. Without this the `risk` field is decorative and a manifest
 * claiming `read` is indistinguishable from one that spawns processes.
 *
 * Note: this deliberately keys off the *declared* risk, not `run.exec`. A
 * project-scope plugin contributing only tools is not operator-gated by design
 * (see `provenance.test.ts`), because tool invocation still passes through the
 * normal approval path. Broadening this to `run.exec` would gate every
 * command-style plugin and is a product decision, not a bug fix.
 */
function execRiskToolNames(manifest: PluginManifest): string[] {
  return (manifest.tools || [])
    .filter((tool) => tool.risk === "exec")
    .map((tool) => tool.name);
}

/** First whitespace-delimited token of a shell command, unquoted. */
function firstCommandToken(command: string): string {
  const match = command.trim().match(/^"([^"]+)"|^'([^']+)'|^(\S+)/);
  return (match?.[1] || match?.[2] || match?.[3] || "").trim();
}

/**
 * `permissions.exec` is an allowlist, so a declared list should cover the
 * binaries the plugin asks the host to run.
 *
 * An empty list is already handled by `undeclaredExecSpawn` and the
 * operator-trust gate. A non-empty list that does not cover `run.exec` is a
 * contradiction worth surfacing, but it is reported as a warning rather than an
 * error: existing manifests declare coarse allowlists (for example `echo`) while
 * running a different binary, so making this blocking would reject plugins that
 * load today. Tightening it to an error is a migration, not a bug fix.
 */
function unlistedExecBinaries(manifest: PluginManifest): string[] {
  const allowed = new Set((manifest.permissions?.exec || []).map((entry) => entry.bin));
  if (allowed.size === 0) return [];
  const contributions = [
    ...(manifest.tools || []),
    ...(manifest.commands || []),
    ...(manifest.events || []),
  ];
  const offenders = new Set<string>();
  for (const contribution of contributions) {
    const command = contribution.run?.exec;
    if (!command) continue;
    const bin = firstCommandToken(command);
    if (bin && !allowed.has(bin)) offenders.add(bin);
  }
  return [...offenders];
}

/**
 * A project-scope plugin lives in a directory the agent can write to, so its
 * runtime surfaces (providers/channels/http/ui or any in-process handler) and
 * any exec-risk tool need an explicit operator trust override in
 * `plugins.trust.<id>`. Without one the plugin never loads, even when the
 * manifest claims `author: "user"` or the provenance file was deleted.
 * User-scope and bundled plugins are installed by a human / shipped with the
 * package and are not gated here.
 */
export function operatorTrustFindings(input: {
  scope: "project" | "user" | "bundled";
  manifest: PluginManifest;
}): ManifestIssue[] {
  if (input.scope !== "project") return [];
  if (getTrustOverride(input.manifest.id)) return [];

  const findings: ManifestIssue[] = [];
  if (hasRuntimeSurfaces(input.manifest)) {
    findings.push({
      severity: "error",
      code: OPERATOR_APPROVAL_REQUIRED,
      message:
        `Project-scope plugin "${input.manifest.id}" contributes runtime surfaces ` +
        `(providers/channels/http/ui or in-process handlers) without an operator trust override; ` +
        `set plugins.trust.${input.manifest.id} to "user" to approve it`,
    });
  }

  const execRisk = execRiskToolNames(input.manifest);
  if (execRisk.length > 0) {
    findings.push({
      severity: "error",
      code: OPERATOR_APPROVAL_REQUIRED,
      message:
        `Project-scope plugin "${input.manifest.id}" declares exec-risk tools ` +
        `(${execRisk.join(", ")}) without an operator trust override; ` +
        `set plugins.trust.${input.manifest.id} to "user" to approve it`,
    });
  }

  return findings;
}

/** Trust policy that cannot be waived by the manifest itself. */
export function validateTrustPolicy(manifest: PluginManifest, trust: TrustLevel): StaticFindings {
  const findings: StaticFindings = { errors: [], warnings: [] };
  if (trust === "staged") {
    findings.errors.push("staged plugins are never loaded until they are promoted and activated");
  }
  if ((manifest.channels?.length || 0) > 0 && !manifest.permissions.net) {
    findings.errors.push("channel contributions require permissions.net");
  }
  // Load-time gate, not just an authoring warning: an entrypoint that spawns
  // child processes without declaring permissions.exec never activates.
  const undeclaredSpawn = undeclaredExecSpawn(manifest);
  if (undeclaredSpawn) {
    findings.errors.push(`${undeclaredSpawn}: spawns child processes but declares no permissions.exec`);
  }
  const unlisted = unlistedExecBinaries(manifest);
  if (unlisted.length > 0) {
    findings.warnings.push(
      `run.exec uses ${unlisted.join(", ")} but permissions.exec does not list ${unlisted.length > 1 ? "them" : "it"}`,
    );
  }
  if (trust === "agent") {
    if (manifest.permissions.net) {
      findings.errors.push("agent-authored plugins may not request network access");
    }
    if (manifest.events?.some((event) => event.canDeny)) {
      findings.errors.push("agent-authored plugins may not register veto-capable events");
    }
    const surfaces: Array<[string, number]> = [
      ["provider", manifest.providers?.length || 0],
      ["channel", manifest.channels?.length || 0],
      ["http", manifest.http?.length || 0],
      ["ui", manifest.ui?.length || 0],
    ];
    for (const [surface, count] of surfaces) {
      if (count > 0) findings.errors.push(`agent-authored plugins may not contribute ${surface} surfaces`);
    }
    const inProcess = [
      ...(manifest.tools || []),
      ...(manifest.commands || []),
      ...(manifest.events || []),
      ...(manifest.channels || []),
      ...(manifest.http || []),
    ].some((contribution) => Boolean(contribution.run?.import));
    if (inProcess) findings.errors.push("agent-authored plugins may not use in-process handlers");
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

/**
 * Entrypoint spawns child processes while `permissions.exec` is empty.
 *
 * Shared by the authoring analysis (advisory) and the load gate (blocking) so
 * the two can never drift apart.
 */
function undeclaredExecSpawn(manifest: PluginManifest): string | null {
  // Partial manifests (authoring previews, unit fixtures) may omit the fields
  // needed to locate the entrypoint; there is nothing to inspect in that case.
  if (!manifest?.engine || !manifest?.dir) return null;
  if (!manifest.permissions?.exec) return null;
  const source = readPluginEntry(manifest);
  if (!source) return null;
  if (!SPAWN_PATTERN.test(source.content)) return null;
  if (manifest.permissions.exec.length > 0) return null;
  return source.file;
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
  const undeclaredSpawn = undeclaredExecSpawn(manifest);
  if (undeclaredSpawn) {
    findings.errors.push(`${undeclaredSpawn}: spawns child processes but declares no permissions.exec`);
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
