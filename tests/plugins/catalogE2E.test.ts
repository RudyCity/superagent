/**
 * End-to-end catalog install tests (P4a).
 *
 * Flow: static `plugins/index.json` → `/plugin catalog|search|show|install|update`
 * → lockfile + install root → plugin host discovery → version bump → update.
 * A second block covers an integrity-pinned tarball entry served from a loopback
 * `node:http` listener, plus the wrong-sha256 rejection path.
 *
 * Every test runs in a throwaway workspace and a throwaway profile: the plugin
 * host resolves its user root through `os.homedir()` while install/list resolve
 * it through `getRootConfigDir()`. `redirectHomeTo()` points both at one
 * disposable `.superagent-r`, which mirrors the production layout (the config
 * dir is `~/.superagent-r`) and never reads or writes the real home.
 *
 * There is no real network egress: the only listener is bound to 127.0.0.1.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import { execFileSync, spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import type { AddressInfo, Socket } from "node:net";
import osDefault from "os";
import { pluginCommand } from "../../src/core/commands/pluginCommand.js";
import type { ChatLine, SlashCommandContext } from "../../src/core/commands/types.js";
import { clearModelConfigCache } from "../../src/core/config/jsonConfig.js";
import { _resetSecretStoreForTests } from "../../src/core/config/secretStore.js";
import { CATALOG_SCHEMA } from "../../src/core/plugins/catalog.js";
import { pluginHost } from "../../src/core/plugins/host.js";
import { listInstalled } from "../../src/core/plugins/install.js";
import { PLUGIN_SCHEMA_V2 } from "../../src/core/plugins/manifest.js";

const tarAvailable = toolAvailable("tar", ["--version"]);

function toolAvailable(command: string, args: string[]): boolean {
  try {
    return spawnSync(command, args, { stdio: "ignore", timeout: 5000, windowsHide: true }).status === 0;
  } catch {
    return false;
  }
}

let savedCwd = "";
let savedConfigDir: string | undefined;
let savedTestHome: string | undefined;
let tempRoot = "";
let homeDir = "";
let configDir = "";
let workspace = "";
let sourceDir = "";

const served = new Map<string, Buffer>();
const sockets = new Set<Socket>();
let server: http.Server | undefined;
let baseUrl = "";

function sha256(bytes: Buffer): string {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

function context(lines: ChatLine[]): SlashCommandContext {
  return {
    addLine: (line) => lines.push(line),
    exit: () => undefined,
    agent: null,
  };
}

function liveLine(lines: ChatLine[]): string {
  return lines.map((line) => line.content).join("\n");
}

function installedPluginDir(id: string): string {
  return path.join(configDir, "plugins", id);
}

function readLock(): any {
  return JSON.parse(fs.readFileSync(path.join(configDir, "plugins.lock.json"), "utf-8"));
}

const realHomedir = osDefault.homedir;

/**
 * The plugin host resolves its user install root from `os.homedir()`
 * (src/core/plugins/host.ts) while installPlugin/listInstalled resolve it from
 * `getRootConfigDir()`. Production keeps both at `~/.superagent-r`; this suites
 * points them at one disposable profile so the host discovers the install
 * without touching the real home. `node:os` exports are writable properties, so
 * this is restored after every test.
 */
function redirectHomeTo(home: string): void {
  (osDefault as { homedir: () => string }).homedir = () => home;
}

function restoreHome(): void {
  (osDefault as { homedir: () => string }).homedir = realHomedir;
}

function writePluginFixture(dir: string, plugin: { id: string; version: string; tool: string }): string {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "plugin.json"),
    JSON.stringify(
      {
        $schema: PLUGIN_SCHEMA_V2,
        id: plugin.id,
        name: plugin.id,
        version: plugin.version,
        description: `${plugin.id} catalog fixture.`,
        kind: ["tool"],
        engine: { entry: "index.js" },
        contributes: {
          tools: [
            {
              name: plugin.tool,
              description: `${plugin.tool} fixture tool.`,
              parameters: { type: "object", properties: {} },
              run: { exec: "bun index.js" },
            },
          ],
        },
      },
      null,
      2,
    ),
  );
  fs.writeFileSync(path.join(dir, "index.js"), `export const tool = () => "${plugin.id}";\n`);
  return dir;
}

function writeCatalogIndex(entries: unknown[]): void {
  fs.mkdirSync(path.join(workspace, "plugins"), { recursive: true });
  fs.writeFileSync(
    path.join(workspace, "plugins", "index.json"),
    JSON.stringify({ schema: CATALOG_SCHEMA, source: "e2e fixture index", plugins: entries }, null, 2),
  );
}

function dirEntry(version: string): unknown {
  return {
    id: "widget",
    name: "Widget",
    version,
    description: "Widget catalog fixture.",
    tags: ["fixture", "widget"],
    source: { kind: "dir", path: sourceDir },
  };
}

function tarballEntry(id: string, version: string, digest: string, pathname: string): unknown {
  return {
    id,
    name: id,
    version,
    description: `${id} catalog fixture.`,
    tags: ["tarball", "fixture"],
    source: { kind: "tarball", url: `${baseUrl}${pathname}`, sha256: digest },
  };
}

function buildTarballFixture(plugin: { id: string; version: string; tool: string }): {
  bytes: Buffer;
  digest: string;
  pathname: string;
} {
  const folderName = `${plugin.id}-${plugin.version}`;
  const staging = path.join(tempRoot, "tarball-staging");
  writePluginFixture(path.join(staging, folderName), plugin);
  const archive = path.join(tempRoot, `${folderName}.tgz`);
  // GNU tar reads `C:\...` as a remote host spec, so the archive is written
  // through a path relative to `cwd` and the folder is archived by name.
  execFileSync("tar", ["-czf", path.relative(staging, archive), folderName], {
    cwd: staging,
    stdio: "ignore",
    windowsHide: true,
  });
  const bytes = fs.readFileSync(archive);
  return { bytes, digest: sha256(bytes), pathname: `/${folderName}.tgz` };
}

function setupWorkspace(): void {
  savedCwd = process.cwd();
  savedConfigDir = process.env.SUPERAGENT_CONFIG_DIR;
  savedTestHome = process.env.SUPERAGENT_TEST_HOME_DIR;

  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "superagent-catalog-e2e-"));
  homeDir = path.join(tempRoot, "home");
  configDir = path.join(homeDir, ".superagent-r");
  workspace = path.join(tempRoot, "workspace");
  fs.mkdirSync(path.join(workspace, "plugins"), { recursive: true });
  fs.mkdirSync(configDir, { recursive: true });

  // The plugin host resolves the user plugin root from `os.homedir()` while
  // installPlugin/listInstalled use `getRootConfigDir()`. Point both at one
  // disposable `.superagent-r` so the host discovers the install and the real
  // home is never read or written.
  process.env.SUPERAGENT_TEST_HOME_DIR = homeDir;
  process.env.SUPERAGENT_CONFIG_DIR = configDir;
  redirectHomeTo(homeDir);
  clearModelConfigCache();
  _resetSecretStoreForTests();

  served.clear();
  sourceDir = path.join(tempRoot, "sources", "widget");
  writePluginFixture(sourceDir, { id: "widget", version: "1.0.0", tool: "widget_tool" });
  writeCatalogIndex([dirEntry("1.0.0")]);
  process.chdir(workspace);
  pluginHost.reload();
}

function teardownWorkspace(): void {
  try {
    process.chdir(savedCwd);
  } catch {
    // The saved cwd is the repo root; it only fails if the process is already gone.
  }
  try {
    pluginHost.dispose();
  } catch {
    // Teardown must not mask a real assertion failure.
  }

  if (savedConfigDir === undefined) delete process.env.SUPERAGENT_CONFIG_DIR;
  else process.env.SUPERAGENT_CONFIG_DIR = savedConfigDir;
  if (savedTestHome === undefined) delete process.env.SUPERAGENT_TEST_HOME_DIR;
  else process.env.SUPERAGENT_TEST_HOME_DIR = savedTestHome;
  restoreHome();
  clearModelConfigCache();
  _resetSecretStoreForTests();

  served.clear();
  try {
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
  } catch {
    // Windows may hold a freshly spawned process's file handles briefly.
  }
}

beforeAll(async () => {
  server = http.createServer((request, response) => {
    request.on("error", () => undefined);
    response.on("error", () => undefined);
    const pathname = (request.url || "/").split("?")[0];
    const bytes = served.get(pathname);
    if (!bytes) {
      response.writeHead(404, { "content-type": "text/plain" });
      response.end("not found");
      return;
    }
    response.writeHead(200, { "content-type": "application/gzip", "content-length": String(bytes.length) });
    response.end(bytes);
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("error", () => undefined);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve, reject) => {
    server!.once("error", reject);
    server!.listen(0, "127.0.0.1", () => resolve());
  });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  const active = server;
  server = undefined;
  if (!active) return;
  for (const socket of sockets) {
    try {
      socket.destroy();
    } catch {
      // Already closed.
    }
  }
  sockets.clear();
  await new Promise<void>((resolve) => {
    try {
      active.close(() => resolve());
    } catch {
      resolve();
    }
  });
});

describe("catalog install/update end to end", () => {
  beforeEach(setupWorkspace);
  afterEach(teardownWorkspace);

  it("installs a dir catalog entry, loads it in the host, then updates it", async () => {
    const catalogLines: ChatLine[] = [];
    await pluginCommand.execute("catalog", context(catalogLines));
    expect(liveLine(catalogLines)).toContain("widget@1.0.0");

    const searchBefore: ChatLine[] = [];
    await pluginCommand.execute("search widget", context(searchBefore));
    const beforeSearch = liveLine(searchBefore);
    expect(beforeSearch).toContain('1 match for "widget"');
    expect(beforeSearch).toContain("widget@1.0.0");
    expect(beforeSearch).toContain("(not installed)");

    const showBefore: ChatLine[] = [];
    await pluginCommand.execute("show widget", context(showBefore));
    expect(liveLine(showBefore)).toContain("Installed: no (not installed)");

    const installLines: ChatLine[] = [];
    await pluginCommand.execute("install widget", context(installLines));
    const installOutput = liveLine(installLines);
    expect(installOutput).toContain('Installed plugin "widget" v1.0.0 (user) from the catalog');
    expect(installOutput).toContain("Digest: sha256:");
    expect(installOutput).toContain("Catalog: widget@1.0.0 (dir ");

    const installDir = installedPluginDir("widget");
    expect(path.resolve(installDir)).toBe(path.resolve(configDir, "plugins", "widget"));
    expect(fs.existsSync(path.join(installDir, "plugin.json"))).toBe(true);
    expect(fs.existsSync(path.join(installDir, "index.js"))).toBe(true);
    // A user-scope install lands in the profile, never in the project workspace.
    expect(fs.existsSync(path.join(workspace, "plugins", "widget"))).toBe(false);

    const lock = readLock();
    expect(lock.version).toBe(1);
    expect(lock.plugins.widget).toMatchObject({ version: "1.0.0", scope: "user" });
    expect(lock.plugins.widget.digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(lock.plugins.widget.source).toBe(path.resolve(sourceDir));
    expect(typeof lock.plugins.widget.installedAt).toBe("string");
    const firstDigest: string = lock.plugins.widget.digest;

    const listed = listInstalled();
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ id: "widget", version: "1.0.0", scope: "user", present: true });
    expect(path.resolve(listed[0].dir)).toBe(path.resolve(installDir));

    pluginHost.reload();
    const loaded = pluginHost.getStatuses().find((status) => status.id === "widget");
    expect(loaded).toBeDefined();
    expect(loaded!.status).toBe("loaded");
    expect(loaded!.trust).toBe("user");
    expect(path.resolve(loaded!.dir)).toBe(path.resolve(installDir));
    expect(loaded!.toolNames).toContain("widget_tool");
    expect(pluginHost.getLoadedToolNames()).toContain("widget_tool");

    const searchInstalled: ChatLine[] = [];
    await pluginCommand.execute("search widget", context(searchInstalled));
    expect(liveLine(searchInstalled)).toContain("(installed)");
    const showInstalled: ChatLine[] = [];
    await pluginCommand.execute("show widget", context(showInstalled));
    expect(liveLine(showInstalled)).toContain("Installed: 1.0.0 (user, up to date)");

    // Bump the source plugin + catalog version, then check the CLI reports the update.
    writePluginFixture(sourceDir, { id: "widget", version: "1.1.0", tool: "widget_tool" });
    writeCatalogIndex([dirEntry("1.1.0")]);

    const showUpdateAvailable: ChatLine[] = [];
    await pluginCommand.execute("show widget", context(showUpdateAvailable));
    expect(liveLine(showUpdateAvailable)).toContain("update available → 1.1.0");
    const searchUpdateAvailable: ChatLine[] = [];
    await pluginCommand.execute("search widget", context(searchUpdateAvailable));
    expect(liveLine(searchUpdateAvailable)).toContain("(update 1.0.0 -> 1.1.0)");

    const updateLines: ChatLine[] = [];
    await pluginCommand.execute("update --all", context(updateLines));
    const updateOutput = liveLine(updateLines);
    expect(updateOutput).toContain("Catalog update — 1 checked: 1 updated, 0 up to date, 0 not in catalog");
    expect(updateOutput).toContain("widget: 1.0.0 → 1.1.0 (user)");

    const updatedLock = readLock();
    expect(updatedLock.plugins.widget.version).toBe("1.1.0");
    expect(updatedLock.plugins.widget.digest).not.toBe(firstDigest);
    const installedManifest = JSON.parse(fs.readFileSync(path.join(installDir, "plugin.json"), "utf-8"));
    expect(installedManifest.version).toBe("1.1.0");

    pluginHost.reload();
    const reloaded = pluginHost.getStatuses().find((status) => status.id === "widget");
    expect(reloaded).toBeDefined();
    expect(reloaded!.status).toBe("loaded");
    expect(reloaded!.toolNames).toContain("widget_tool");
    expect(pluginHost.getLoadedToolNames()).toContain("widget_tool");

    const upToDate: ChatLine[] = [];
    await pluginCommand.execute("update --all", context(upToDate));
    expect(liveLine(upToDate)).toContain("0 updated, 1 up to date");
  });

  it.skipIf(!tarAvailable)("installs an integrity-pinned tarball entry served over loopback", async () => {
    const fixture = buildTarballFixture({ id: "gizmo", version: "1.2.0", tool: "gizmo_tool" });
    served.set(fixture.pathname, fixture.bytes);
    writeCatalogIndex([
      dirEntry("1.0.0"),
      tarballEntry("gizmo", "1.2.0", fixture.digest, fixture.pathname),
    ]);

    const lines: ChatLine[] = [];
    await pluginCommand.execute("install gizmo", context(lines));
    const output = liveLine(lines);
    expect(output).toContain('Installed plugin "gizmo" v1.2.0 (user) from the catalog');
    expect(output).toContain(`Catalog: gizmo@1.2.0 (tarball ${baseUrl}${fixture.pathname} (sha256 ${fixture.digest}))`);

    const gizmoDir = installedPluginDir("gizmo");
    expect(fs.existsSync(path.join(gizmoDir, "plugin.json"))).toBe(true);
    const lock = readLock();
    expect(lock.plugins.gizmo).toMatchObject({ version: "1.2.0", scope: "user" });
    expect(lock.plugins.gizmo.digest).toMatch(/^sha256:[0-9a-f]{64}$/);

    pluginHost.reload();
    expect(pluginHost.getLoadedToolNames()).toContain("gizmo_tool");
  });

  it.skipIf(!tarAvailable)("rejects a tarball entry whose sha256 does not match", async () => {
    const fixture = buildTarballFixture({ id: "gadget", version: "1.2.0", tool: "gadget_tool" });
    served.set(fixture.pathname, fixture.bytes);
    // The bytes are real; the index pins the wrong digest on purpose.
    writeCatalogIndex([
      dirEntry("1.0.0"),
      tarballEntry("gadget", "1.2.0", "0".repeat(64), fixture.pathname),
    ]);

    const lines: ChatLine[] = [];
    await pluginCommand.execute("install gadget", context(lines));
    const output = liveLine(lines);
    expect(lines.some((line) => line.type === "error")).toBe(true);
    expect(output).toContain('Could not fetch catalog entry "gadget"');
    expect(output).toContain("failed sha256 verification");
    expect(output).toContain("nothing was unpacked");

    // Nothing may be installed or locked by a rejected fetch.
    expect(fs.existsSync(installedPluginDir("gadget"))).toBe(false);
    expect(fs.existsSync(path.join(configDir, "plugins.lock.json"))).toBe(false);
    const pluginsRoot = path.join(configDir, "plugins");
    const stagingLeftovers = fs.existsSync(pluginsRoot)
      ? fs.readdirSync(pluginsRoot).filter((name) => name.startsWith(".install-"))
      : [];
    expect(stagingLeftovers).toEqual([]);

    pluginHost.reload();
    expect(pluginHost.getLoadedToolNames()).not.toContain("gadget_tool");
  });
});
