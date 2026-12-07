import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  computePluginDigest,
  installPlugin,
  listInstalled,
  PLUGIN_LOCK_VERSION,
  readPluginLock,
  removePlugin,
} from "../../src/core/plugins/install.js";
import { PLUGIN_SCHEMA_V2, readPluginManifest } from "../../src/core/plugins/manifest.js";

let tempDir: string;
let workspace: string;
let rootDir: string;
let lockPath: string;
let bundledRoot: string;
let sourceRoot: string;

function writePluginFolder(dir: string, overrides: Record<string, unknown> = {}): string {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "plugin.json"),
    JSON.stringify(
      {
        $schema: PLUGIN_SCHEMA_V2,
        id: "alpha",
        name: "Alpha",
        version: "1.2.3",
        description: "Alpha fixture plugin.",
        kind: ["tool"],
        engine: { entry: "index.js" },
        contributes: {
          tools: [
            {
              name: "alpha_tool",
              description: "Alpha fixture tool.",
              parameters: { type: "object", properties: {} },
              run: { exec: "node index.js" },
            },
          ],
        },
        ...overrides,
      },
      null,
      2,
    ),
  );
  fs.writeFileSync(path.join(dir, "index.js"), "export const tool = () => 'alpha';\n");
  return dir;
}

function readRawLock(): any {
  return JSON.parse(fs.readFileSync(lockPath, "utf-8"));
}

describe("plugin install bundles (P3)", () => {
  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "superagent-plugin-install-"));
    workspace = path.join(tempDir, "workspace");
    rootDir = path.join(workspace, "user-plugins");
    lockPath = path.join(workspace, "plugins.lock.json");
    bundledRoot = path.join(tempDir, "app", "plugins");
    sourceRoot = path.join(tempDir, "sources");
    fs.mkdirSync(sourceRoot, { recursive: true });
    fs.mkdirSync(bundledRoot, { recursive: true });
  });

  afterEach(() => {
    try {
      fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 120 });
    } catch {
      // Windows may hold a temp folder briefly.
    }
  });

  it("installs a bundle, copies its files and records a lockfile entry", () => {
    const source = writePluginFolder(path.join(sourceRoot, "alpha"));
    fs.writeFileSync(path.join(source, "README.md"), "# Alpha\n");
    fs.mkdirSync(path.join(source, "lib"), { recursive: true });
    fs.writeFileSync(path.join(source, "lib", "helper.js"), "export const helper = 1;\n");
    fs.mkdirSync(path.join(source, "node_modules", "dep"), { recursive: true });
    fs.writeFileSync(path.join(source, "node_modules", "dep", "index.js"), "module.exports = 1;\n");
    fs.mkdirSync(path.join(source, ".git"), { recursive: true });
    fs.writeFileSync(path.join(source, ".git", "config"), "[core]\n");
    fs.mkdirSync(path.join(source, ".staging"), { recursive: true });
    fs.writeFileSync(path.join(source, ".staging", "x.txt"), "x");

    const result = installPlugin({ sourceDir: source, rootDir, lockPath, bundledRootDir: bundledRoot });

    expect(result.ok).toBe(true);
    expect(result.id).toBe("alpha");
    expect(result.version).toBe("1.2.3");
    expect(result.dir).toBe(path.join(rootDir, "alpha"));
    expect(result.digest).toMatch(/^sha256:[0-9a-f]{64}$/);

    const installedDir = path.join(rootDir, "alpha");
    expect(fs.existsSync(path.join(installedDir, "plugin.json"))).toBe(true);
    expect(fs.existsSync(path.join(installedDir, "index.js"))).toBe(true);
    expect(fs.existsSync(path.join(installedDir, "README.md"))).toBe(true);
    expect(fs.existsSync(path.join(installedDir, "lib", "helper.js"))).toBe(true);
    expect(fs.existsSync(path.join(installedDir, "node_modules"))).toBe(false);
    expect(fs.existsSync(path.join(installedDir, ".git"))).toBe(false);
    expect(fs.existsSync(path.join(installedDir, ".staging"))).toBe(false);

    const lock = readRawLock();
    expect(lock.version).toBe(PLUGIN_LOCK_VERSION);
    const entry = lock.plugins.alpha;
    expect(entry.version).toBe("1.2.3");
    expect(entry.scope).toBe("user");
    expect(entry.source).toBe(path.resolve(source));
    expect(entry.digest).toBe(result.digest);
    expect(Number.isNaN(Date.parse(entry.installedAt))).toBe(false);

    const manifest = readPluginManifest(source, "alpha").manifest!;
    expect(result.digest).toBe(computePluginDigest(manifest));

    const installed = listInstalled({ lockPath, rootDir });
    expect(installed).toHaveLength(1);
    expect(installed[0]).toMatchObject({ id: "alpha", version: "1.2.3", scope: "user", present: true });
  });

  it("records project-scope installs", () => {
    const source = writePluginFolder(path.join(sourceRoot, "beta"), { id: "beta", name: "Beta" });
    const projectRoot = path.join(workspace, "project-plugins");

    const result = installPlugin({ sourceDir: source, scope: "project", rootDir: projectRoot, lockPath, bundledRootDir: bundledRoot });

    expect(result.ok).toBe(true);
    expect(fs.existsSync(path.join(projectRoot, "beta", "plugin.json"))).toBe(true);
    expect(readRawLock().plugins.beta.scope).toBe("project");
  });

  it("rejects a duplicate id unless force is set", () => {
    const source = writePluginFolder(path.join(sourceRoot, "alpha"));
    expect(installPlugin({ sourceDir: source, rootDir, lockPath, bundledRootDir: bundledRoot }).ok).toBe(true);

    const duplicate = installPlugin({ sourceDir: source, rootDir, lockPath, bundledRootDir: bundledRoot });
    expect(duplicate.ok).toBe(false);
    expect(duplicate.error).toContain("already installed");
    expect(Object.keys(readRawLock().plugins)).toEqual(["alpha"]);

    const forced = installPlugin({ sourceDir: source, rootDir, lockPath, bundledRootDir: bundledRoot, force: true });
    expect(forced.ok).toBe(true);
    expect(Object.keys(readRawLock().plugins)).toEqual(["alpha"]);
  });

  it("rejects an install when the target folder already exists", () => {
    fs.mkdirSync(path.join(rootDir, "alpha"), { recursive: true });
    fs.writeFileSync(path.join(rootDir, "alpha", "plugin.json"), "{}");

    const source = writePluginFolder(path.join(sourceRoot, "alpha"));
    const result = installPlugin({ sourceDir: source, rootDir, lockPath, bundledRootDir: bundledRoot });

    expect(result.ok).toBe(false);
    expect(result.error).toContain("already exists");
    expect(fs.existsSync(lockPath)).toBe(false);
  });

  it("rejects manifests with errors such as an invalid tool name", () => {
    const source = writePluginFolder(path.join(sourceRoot, "broken"), {
      id: "broken",
      name: "Broken",
      contributes: {
        tools: [
          {
            name: "bad tool!",
            description: "Invalid tool name.",
            parameters: { type: "object", properties: {} },
            run: { exec: "node index.js" },
          },
        ],
      },
    });

    const result = installPlugin({ sourceDir: source, rootDir, lockPath, bundledRootDir: bundledRoot });

    expect(result.ok).toBe(false);
    expect(result.error).toContain("tool_name_invalid");
    expect(result.issues?.some((issue) => issue.code === "tool_name_invalid" && issue.severity === "error")).toBe(true);
    expect(fs.existsSync(path.join(rootDir, "broken"))).toBe(false);
    expect(fs.existsSync(lockPath)).toBe(false);
  });

  it("rejects engine mismatches", () => {
    const source = writePluginFolder(path.join(sourceRoot, "future"), {
      id: "future",
      name: "Future",
      kind: ["tool"],
      engine: { superagent: ">=99.0.0", entry: "index.js" },
    });

    const rejected = installPlugin({
      sourceDir: source,
      rootDir,
      lockPath,
      bundledRootDir: bundledRoot,
      engineVersion: "1.16.8",
    });
    expect(rejected.ok).toBe(false);
    expect(rejected.error).toContain("requires superagent");

    const accepted = installPlugin({
      sourceDir: source,
      rootDir,
      lockPath,
      bundledRootDir: bundledRoot,
      engineVersion: "99.1.0",
    });
    expect(accepted.ok).toBe(true);
  });

  it("rejects reserved ids and folders without a manifest", () => {
    const reserved = writePluginFolder(path.join(sourceRoot, "core"), { id: "core", name: "Core" });
    const reservedResult = installPlugin({ sourceDir: reserved, rootDir, lockPath, bundledRootDir: bundledRoot });
    expect(reservedResult.ok).toBe(false);
    expect(reservedResult.error).toContain("reserved");

    const empty = path.join(sourceRoot, "empty");
    fs.mkdirSync(empty, { recursive: true });
    const emptyResult = installPlugin({ sourceDir: empty, rootDir, lockPath, bundledRootDir: bundledRoot });
    expect(emptyResult.ok).toBe(false);
    expect(emptyResult.error).toContain("invalid plugin");
  });

  it("removes the folder and the lockfile entry", () => {
    const source = writePluginFolder(path.join(sourceRoot, "alpha"));
    expect(installPlugin({ sourceDir: source, rootDir, lockPath, bundledRootDir: bundledRoot }).ok).toBe(true);

    const removed = removePlugin("alpha", { rootDir, lockPath, bundledRootDir: bundledRoot });

    expect(removed.ok).toBe(true);
    expect(fs.existsSync(path.join(rootDir, "alpha"))).toBe(false);
    expect(readRawLock().plugins).toEqual({});
    expect(listInstalled({ lockPath, rootDir })).toHaveLength(0);
  });

  it("refuses to remove an id without a lockfile entry or with an unsafe id", () => {
    const unknown = removePlugin("missing", { rootDir, lockPath, bundledRootDir: bundledRoot });
    expect(unknown.ok).toBe(false);
    expect(unknown.error).toContain("not installed");

    const escapeFile = path.join(tempDir, "escape.txt");
    fs.writeFileSync(escapeFile, "keep me");
    const traversal = removePlugin("../escape", { rootDir, lockPath, bundledRootDir: bundledRoot });
    expect(traversal.ok).toBe(false);
    expect(traversal.error).toContain("invalid plugin id");
    expect(fs.existsSync(escapeFile)).toBe(true);
  });

  it("refuses to remove a bundled plugin", () => {
    const source = writePluginFolder(path.join(sourceRoot, "shielded"), { id: "shielded", name: "Shielded" });
    expect(installPlugin({ sourceDir: source, rootDir, lockPath, bundledRootDir: bundledRoot }).ok).toBe(true);

    writePluginFolder(path.join(bundledRoot, "shielded"), { id: "shielded", name: "Shielded" });
    const removed = removePlugin("shielded", { rootDir, lockPath, bundledRootDir: bundledRoot });

    expect(removed.ok).toBe(false);
    expect(removed.error).toContain("bundled");
    expect(fs.existsSync(path.join(rootDir, "shielded", "plugin.json"))).toBe(true);
    expect(readPluginLock(lockPath).plugins.shielded).toBeDefined();
  });

  it("treats an unreadable lockfile as an error instead of overwriting it", () => {
    fs.mkdirSync(path.dirname(lockPath), { recursive: true });
    fs.writeFileSync(lockPath, "{ not json");
    const source = writePluginFolder(path.join(sourceRoot, "alpha"));

    const result = installPlugin({ sourceDir: source, rootDir, lockPath, bundledRootDir: bundledRoot });

    expect(result.ok).toBe(false);
    expect(result.error).toContain("not valid JSON");
    expect(fs.readFileSync(lockPath, "utf-8")).toBe("{ not json");
    expect(fs.existsSync(path.join(rootDir, "alpha"))).toBe(false);
  });
});
