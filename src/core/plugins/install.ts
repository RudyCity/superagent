/**
 * Plugin installation (P3).
 *
 * Turns a plugin folder into an installable bundle: validate the manifest,
 * copy the files into the install root, record a digest in a lockfile, and
 * support a reversible uninstall. The lockfile is the source of truth for
 * "which plugins were installed, from where, and at which content digest".
 *
 * Every path is injectable so tests can operate on temp directories; defaults
 * follow the host scan roots: `~/.superagent-r/plugins` for user scope and
 * `<cwd>/plugins` for project scope, with `~/.superagent-r/plugins.lock.json`
 * as the single lockfile.
 */

import crypto from "crypto";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { getRootConfigDir } from "../config/paths.js";
import {
  readPluginManifest,
  satisfiesEngine,
  type ManifestIssue,
  type PluginManifest,
} from "./manifest.js";
import { readPluginEntry } from "./trust.js";

export type PluginInstallScope = "user" | "project";

/** Lockfile schema version. Bump only with a migration path. */
export const PLUGIN_LOCK_VERSION = 1;

export const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{1,48}$/;

/**
 * Ids that would shadow the host itself or a reserved namespace. Bundled plugin
 * ids are refused separately by comparing against the bundled plugin root.
 */
export const RESERVED_PLUGIN_IDS = ["plugin", "plugins", "internal-hooks", "superagent", "core"] as const;

/** Folders that are never part of an installed bundle. */
const COPY_EXCLUDES = new Set([".git", "node_modules", ".staging"]);

export interface PluginLockEntry {
  version: string;
  scope: PluginInstallScope;
  /** Absolute source folder the bundle was installed from. */
  source: string;
  /** `sha256:<hex>` over plugin.json plus the declared entrypoint. */
  digest: string;
  /** ISO-8601 install timestamp. */
  installedAt: string;
}

export interface PluginLockFile {
  version: typeof PLUGIN_LOCK_VERSION;
  plugins: Record<string, PluginLockEntry>;
}

export interface InstalledPlugin extends PluginLockEntry {
  id: string;
  rootDir: string;
  dir: string;
  present: boolean;
}

export interface InstallPluginOptions {
  sourceDir: string;
  scope?: PluginInstallScope;
  rootDir?: string;
  lockPath?: string;
  /** Replace an existing installation of the same id. */
  force?: boolean;
  /** Running engine version for `engine.superagent`; defaults to package.json. */
  engineVersion?: string;
  /** Override the bundled plugin root (tests); defaults to `<package>/plugins`. */
  bundledRootDir?: string;
}

export interface RemovePluginOptions {
  rootDir?: string;
  lockPath?: string;
  /** Override the bundled plugin root (tests); defaults to `<package>/plugins`. */
  bundledRootDir?: string;
}

export interface ListInstalledOptions {
  lockPath?: string;
  rootDir?: string;
}

export interface PluginInstallResult {
  ok: boolean;
  id: string;
  version?: string;
  dir?: string;
  digest?: string;
  lockPath?: string;
  error?: string;
  issues?: ManifestIssue[];
}

export interface PluginRemoveResult {
  ok: boolean;
  id: string;
  dir?: string;
  lockPath?: string;
  error?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** `~/.superagent-r` — test-aware via the shared config path helper. */
export function pluginConfigDir(): string {
  return getRootConfigDir();
}

export function defaultPluginRoot(scope: PluginInstallScope = "user"): string {
  if (scope === "project") return path.join(process.cwd(), "plugins");
  return path.join(pluginConfigDir(), "plugins");
}

export function defaultPluginLockPath(): string {
  return path.join(pluginConfigDir(), "plugins.lock.json");
}

/** Bundled plugins ship in `<package>/plugins`, the same root the host scans. */
export function defaultBundledPluginRoot(): string {
  return path.join(fileURLToPath(new URL("../../../", import.meta.url)), "plugins");
}

function resolveRootForScope(scope: PluginInstallScope, rootDir?: string): string {
  return path.resolve(rootDir || defaultPluginRoot(scope));
}

function runningEngineVersion(): string {
  try {
    const packageJsonPath = path.join(fileURLToPath(new URL("../../../", import.meta.url)), "package.json");
    const parsed = JSON.parse(fs.readFileSync(packageJsonPath, "utf-8")) as { version?: unknown };
    return typeof parsed.version === "string" ? parsed.version : "0.0.0";
  } catch {
    return "0.0.0";
  }
}

function isInstallScope(value: unknown): value is PluginInstallScope {
  return value === "user" || value === "project";
}

/** Read and validate the lockfile. Throws on a malformed file so it is never clobbered. */
export function readPluginLock(lockPath: string): PluginLockFile {
  if (!fs.existsSync(lockPath)) return { version: PLUGIN_LOCK_VERSION, plugins: {} };

  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(lockPath, "utf-8"));
  } catch (error) {
    throw new Error(`lockfile ${lockPath} is not valid JSON: ${errorMessage(error)}`);
  }
  if (!isRecord(raw) || raw.version !== PLUGIN_LOCK_VERSION || !isRecord(raw.plugins)) {
    throw new Error(`lockfile ${lockPath} does not match { version: 1, plugins: { ... } }`);
  }

  const plugins: Record<string, PluginLockEntry> = {};
  for (const [id, value] of Object.entries(raw.plugins)) {
    if (!isRecord(value)) throw new Error(`lockfile entry "${id}" is not an object`);
    const version = asString(value.version);
    const scope = value.scope;
    const digest = asString(value.digest);
    const installedAt = asString(value.installedAt);
    if (!version || !isInstallScope(scope) || !digest || !installedAt) {
      throw new Error(`lockfile entry "${id}" is missing version, scope, digest or installedAt`);
    }
    plugins[id] = { version, scope, source: asString(value.source), digest, installedAt };
  }
  return { version: PLUGIN_LOCK_VERSION, plugins };
}

/** Write the lockfile atomically (temp file + rename, direct-write fallback). */
export function writePluginLock(lockPath: string, lock: PluginLockFile): void {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const payload = `${JSON.stringify(lock, null, 2)}\n`;
  const tempPath = `${lockPath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tempPath, payload, "utf-8");
  try {
    fs.renameSync(tempPath, lockPath);
  } catch {
    fs.writeFileSync(lockPath, payload, "utf-8");
    try {
      fs.unlinkSync(tempPath);
    } catch {
      // Best effort: the direct write already succeeded.
    }
  }
}

/**
 * Hook names are lower-case slugs; `id` is checked again here because legacy
 * `hook.json` manifests derive it from the folder name.
 */
function normalizePluginId(rawId: string): string {
  return String(rawId || "").trim();
}

function isValidPluginFolderName(id: string): boolean {
  return SLUG_PATTERN.test(id) && !id.startsWith(".");
}

function bundledPluginIds(bundledRootDir: string): Set<string> {
  const ids = new Set<string>();
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(bundledRootDir, { withFileTypes: true });
  } catch {
    return ids;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    const dir = path.join(bundledRootDir, entry.name);
    const { manifest } = readPluginManifest(dir, entry.name);
    ids.add(manifest?.id || entry.name);
    ids.add(entry.name);
  }
  return ids;
}

/**
 * Resolve a delete/overwrite target and refuse anything that is not strictly
 * inside the configured install root. Symlinked targets are refused so a plugin
 * folder can never be used to delete files outside the root.
 */
function assertInsideInstallRoot(rootDir: string, target: string): string {
  const resolvedRoot = path.resolve(rootDir);
  const resolvedTarget = path.resolve(target);
  if (resolvedTarget === resolvedRoot || !resolvedTarget.startsWith(resolvedRoot + path.sep)) {
    throw new Error(`refusing to modify "${resolvedTarget}": outside the plugin install root "${resolvedRoot}"`);
  }

  // Compare real paths when they exist so a symlinked root or parent cannot
  // redirect the delete outside the root.
  let realRoot = resolvedRoot;
  try {
    realRoot = fs.realpathSync(resolvedRoot);
  } catch {
    // Root may not exist yet (fresh install); the prefix check above applies.
  }
  const parent = path.dirname(resolvedTarget);
  let realParent = parent;
  try {
    realParent = fs.realpathSync(parent);
  } catch {
    // Parent missing: nothing exists at the target yet.
  }
  if (realParent !== realRoot && !realParent.startsWith(realRoot + path.sep)) {
    throw new Error(`refusing to modify "${resolvedTarget}": its parent resolves outside "${realRoot}"`);
  }

  let targetStat: fs.Stats | undefined;
  try {
    targetStat = fs.lstatSync(resolvedTarget);
  } catch {
    targetStat = undefined;
  }
  if (targetStat?.isSymbolicLink()) {
    throw new Error(`refusing to modify "${resolvedTarget}": target is a symbolic link`);
  }
  return resolvedTarget;
}

/** Copy a plugin folder, skipping VCS/dependency/staging folders and symlinks. */
function copyPluginTree(sourceDir: string, destDir: string): void {
  const sourceRoot = path.resolve(sourceDir);
  fs.mkdirSync(destDir, { recursive: true });
  for (const entry of fs.readdirSync(sourceRoot, { withFileTypes: true })) {
    if (COPY_EXCLUDES.has(entry.name)) continue;
    const from = path.join(sourceRoot, entry.name);
    const to = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      copyPluginTree(from, to);
    } else if (entry.isFile()) {
      fs.copyFileSync(from, to);
    }
    // Symlinks are intentionally skipped: a bundle must not smuggle files from
    // outside the plugin folder into the install root.
  }
}

/** `sha256:` digest over the manifest file plus the declared entrypoint. */
export function computePluginDigest(manifest: PluginManifest): string {
  const hash = crypto.createHash("sha256");
  try {
    hash.update(fs.readFileSync(manifest.sourceFile));
  } catch {
    hash.update(JSON.stringify({ id: manifest.id, version: manifest.version }));
  }
  const entry = readPluginEntry(manifest);
  if (entry) hash.update(entry.content);
  return `sha256:${hash.digest("hex")}`;
}

function failInstall(id: string, error: string, issues?: ManifestIssue[]): PluginInstallResult {
  return { ok: false, id, error, issues };
}

/**
 * Validate, copy and record a plugin folder.
 *
 * Refuses: missing/invalid manifests, any manifest error (including a bad tool
 * name), engine mismatches, reserved/duplicate ids, and escape attempts.
 */
export function installPlugin(options: InstallPluginOptions): PluginInstallResult {
  const scope: PluginInstallScope = options.scope === "project" ? "project" : "user";
  const lockPath = path.resolve(options.lockPath || defaultPluginLockPath());
  const rootDir = resolveRootForScope(scope, options.rootDir);
  const sourceDir = path.resolve(options.sourceDir || "");

  let sourceStat: fs.Stats;
  try {
    sourceStat = fs.statSync(sourceDir);
  } catch {
    return failInstall("", `source folder "${sourceDir}" does not exist`);
  }
  if (!sourceStat.isDirectory()) {
    return failInstall("", `source "${sourceDir}" is not a folder`);
  }

  const { manifest, issues } = readPluginManifest(sourceDir, path.basename(sourceDir));
  const errorIssues = issues.filter((issue) => issue.severity === "error");
  if (!manifest) {
    return failInstall("", `invalid plugin in "${sourceDir}": ${errorIssues.map((issue) => issue.message).join("; ") || "manifest missing"}`, issues);
  }
  if (errorIssues.length > 0) {
    return failInstall(manifest.id, `manifest has ${errorIssues.length} error(s): ${errorIssues.map((issue) => issue.code).join(", ")}`, issues);
  }

  const id = normalizePluginId(manifest.id);
  if (!isValidPluginFolderName(id)) {
    return failInstall(id, `plugin id "${id}" must be a lowercase slug (2-49 chars)`);
  }
  if ((RESERVED_PLUGIN_IDS as readonly string[]).includes(id)) {
    return failInstall(id, `plugin id "${id}" is reserved by the host`);
  }

  const runningVersion = options.engineVersion || runningEngineVersion();
  if (satisfiesEngine(manifest.engine.superagent, runningVersion) === false) {
    return failInstall(
      id,
      `plugin requires superagent ${manifest.engine.superagent}, running ${runningVersion}`,
    );
  }

  const bundledRoot = path.resolve(options.bundledRootDir || defaultBundledPluginRoot());
  if (bundledPluginIds(bundledRoot).has(id)) {
    return failInstall(id, `plugin id "${id}" is reserved by a bundled plugin`);
  }

  let lock: PluginLockFile;
  try {
    lock = readPluginLock(lockPath);
  } catch (error) {
    return failInstall(id, errorMessage(error));
  }

  const targetDir = path.join(rootDir, id);
  const existingLockEntry = lock.plugins[id];
  let targetExists = false;
  try {
    assertInsideInstallRoot(rootDir, targetDir);
    targetExists = fs.existsSync(targetDir);
  } catch (error) {
    return failInstall(id, errorMessage(error));
  }
  if (!options.force) {
    if (existingLockEntry) {
      return failInstall(id, `plugin "${id}" is already installed (${existingLockEntry.version}); re-run with force to replace it`);
    }
    if (targetExists) {
      return failInstall(id, `plugin folder "${targetDir}" already exists; re-run with force to replace it`);
    }
  }

  const digest = computePluginDigest(manifest);
  const stagingDir = path.join(
    rootDir,
    `.install-${id}-${process.pid}-${crypto.randomBytes(4).toString("hex")}`,
  );
  try {
    fs.mkdirSync(rootDir, { recursive: true });
    copyPluginTree(sourceDir, stagingDir);
    if (targetExists) {
      const verifiedTarget = assertInsideInstallRoot(rootDir, targetDir);
      fs.rmSync(verifiedTarget, { recursive: true, force: true });
    }
    fs.renameSync(stagingDir, targetDir);
  } catch (error) {
    try {
      const verifiedStaging = assertInsideInstallRoot(rootDir, stagingDir);
      fs.rmSync(verifiedStaging, { recursive: true, force: true });
    } catch {
      // Cleanup is best effort; the temp folder is hidden from discovery.
    }
    return failInstall(id, `failed to install into "${targetDir}": ${errorMessage(error)}`);
  }

  const entry: PluginLockEntry = {
    version: manifest.version,
    scope,
    source: sourceDir,
    digest,
    installedAt: new Date().toISOString(),
  };
  try {
    writePluginLock(lockPath, { version: PLUGIN_LOCK_VERSION, plugins: { ...lock.plugins, [id]: entry } });
  } catch (error) {
    return failInstall(id, `installed to "${targetDir}" but the lockfile update failed: ${errorMessage(error)}`);
  }

  return { ok: true, id, version: manifest.version, dir: targetDir, digest, lockPath };
}

function failRemove(id: string, error: string): PluginRemoveResult {
  return { ok: false, id, error };
}

/**
 * Delete an installed plugin folder and its lockfile entry.
 *
 * Refuses bundled plugins, ids without a lockfile entry, unsafe ids and any
 * target that resolves outside the install root.
 */
export function removePlugin(id: string, options: RemovePluginOptions = {}): PluginRemoveResult {
  const slug = normalizePluginId(id).toLowerCase();
  if (!isValidPluginFolderName(slug)) {
    return failRemove(String(id || ""), `invalid plugin id "${id}"`);
  }

  const lockPath = path.resolve(options.lockPath || defaultPluginLockPath());
  let lock: PluginLockFile;
  try {
    lock = readPluginLock(lockPath);
  } catch (error) {
    return failRemove(slug, errorMessage(error));
  }

  const entry = lock.plugins[slug];
  if (!entry) {
    return failRemove(slug, `plugin "${slug}" is not installed (no lockfile entry)`);
  }
  if (!isInstallScope(entry.scope)) {
    return failRemove(slug, `plugin "${slug}" has an unsupported scope "${String(entry.scope)}"`);
  }

  const bundledRoot = path.resolve(options.bundledRootDir || defaultBundledPluginRoot());
  if (bundledPluginIds(bundledRoot).has(slug)) {
    return failRemove(slug, `plugin "${slug}" is bundled with the app and cannot be removed`);
  }

  const rootDir = resolveRootForScope(entry.scope, options.rootDir);
  const targetDir = path.join(rootDir, slug);

  let verifiedTarget: string;
  try {
    verifiedTarget = assertInsideInstallRoot(rootDir, targetDir);
    if (fs.existsSync(verifiedTarget)) {
      fs.rmSync(verifiedTarget, { recursive: true, force: true });
    }
  } catch (error) {
    return failRemove(slug, errorMessage(error));
  }

  const plugins = { ...lock.plugins };
  delete plugins[slug];
  try {
    writePluginLock(lockPath, { version: PLUGIN_LOCK_VERSION, plugins });
  } catch (error) {
    return failRemove(slug, `folder removed but the lockfile update failed: ${errorMessage(error)}`);
  }

  return { ok: true, id: slug, dir: targetDir, lockPath };
}

/** Lockfile view of installed plugins, annotated with the resolved folder. */
export function listInstalled(options: ListInstalledOptions = {}): InstalledPlugin[] {
  const lockPath = path.resolve(options.lockPath || defaultPluginLockPath());
  const lock = readPluginLock(lockPath);
  return Object.entries(lock.plugins).map(([id, entry]) => {
    const scope: PluginInstallScope = entry.scope === "project" ? "project" : "user";
    const rootDir = path.resolve(options.rootDir || defaultPluginRoot(scope));
    const dir = path.join(rootDir, id);
    return { id, ...entry, rootDir, dir, present: fs.existsSync(dir) };
  });
}
