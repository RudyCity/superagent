/**
 * Atomic reload for plugin-contributed HTTP routes.
 *
 * `pluginHost.reload()` used to reset the route table before re-registering, so a
 * webhook that landed in that window answered 404. The registry now publishes a
 * new generation atomically: the previous one keeps matching for the whole
 * reload, the staged one only becomes visible on commit, and a reload that
 * throws leaves the previous generation live instead of emptying the table.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pluginHttpRegistry, type PluginHttpRouteDefinition } from "../../src/core/plugins/httpRoutes.js";
import { PLUGIN_SCHEMA_V2, readPluginManifest, type PluginManifest } from "../../src/core/plugins/manifest.js";
import { pluginHost } from "../../src/core/plugins/host.js";
import { setTrustOverride } from "../../src/core/plugins/trust.js";
import { clearModelConfigCache } from "../../src/core/config/jsonConfig.js";
import { resetPluginModules } from "../../src/core/plugins/inProcess.js";

const SRC_ROUTE = "/api/plugin/hook-src/push";
const EXTRA_ROUTE = "/api/plugin/hook-extra/push";

const HANDLER_SOURCE = [
  "export async function handleHook() {",
  "  return { status: 200, body: { ok: true } };",
  "}",
  "",
].join("\n");

let originalCwd: string;
let tempRoot: string;
let previousConfigDir: string | undefined;

function writePlugin(dirName: string, id: string, routes: Array<Record<string, unknown>>): void {
  const dir = path.join(tempRoot, "plugins", dirName);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "plugin.json"),
    JSON.stringify(
      {
        $schema: PLUGIN_SCHEMA_V2,
        id,
        name: id,
        version: "1.0.0",
        description: `HTTP reload fixture for ${id}.`,
        kind: ["http"],
        engine: { superagent: ">=1.0.0", runtime: "bun", entry: "index.mjs" },
        permissions: { fs: { read: ["workspace"], write: [] }, net: false, exec: [], env: { read: [] } },
        contributes: { http: routes },
      },
      null,
      2,
    ),
  );
  fs.writeFileSync(path.join(dir, "index.mjs"), HANDLER_SOURCE);
}

function readFixtureManifest(dirName: string): PluginManifest {
  const read = readPluginManifest(path.join(tempRoot, "plugins", dirName), dirName);
  if (!read.manifest) throw new Error(`invalid fixture manifest: ${JSON.stringify(read.issues)}`);
  expect(read.issues.filter((issue) => issue.severity === "error")).toEqual([]);
  return read.manifest;
}

function operatorRoute(routePath: string, id: string): Record<string, unknown> {
  return { id, method: "POST", path: routePath, auth: "operator", run: { import: "handleHook" } };
}

function definitionFor(manifest: PluginManifest, index = 0): PluginHttpRouteDefinition {
  const route = manifest.http[index];
  return {
    id: route.id,
    method: route.method,
    path: route.path,
    auth: route.auth,
    verify: route.verify,
    allowUnsignedLoopback: route.allowUnsignedLoopback,
    configKeys: route.configKeys,
    maxBodyBytes: route.maxBodyBytes,
    pluginId: manifest.id,
    dir: manifest.dir,
    manifest,
    run: route.run,
  };
}

function matchedId(routePath: string): string | undefined {
  return pluginHttpRegistry.match("POST", routePath)?.definition.id;
}

/** The registered (not necessarily published) set, as seen by `list()`. */
function registeredIds(): string[] {
  return pluginHttpRegistry.list().map((definition) => definition.id);
}

/** Which candidate routes the request path can actually dispatch to right now. */
function publishedRoutes(): string[] {
  return [SRC_ROUTE, EXTRA_ROUTE].filter((routePath) => pluginHttpRegistry.match("POST", routePath) !== undefined);
}

interface ReloadProbe {
  phase: "reset" | "register";
  published: string[];
}

/** Observe every registry mutation `pluginHost.reload()` performs. */
function observeReload(run: () => void): ReloadProbe[] {
  const probes: ReloadProbe[] = [];
  const originalReset = pluginHttpRegistry.reset;
  const originalRegister = pluginHttpRegistry.register;
  pluginHttpRegistry.reset = function patchedReset(): void {
    originalReset.call(pluginHttpRegistry);
    probes.push({ phase: "reset", published: publishedRoutes() });
  };
  pluginHttpRegistry.register = function patchedRegister(definition, issues) {
    const result = originalRegister.call(pluginHttpRegistry, definition, issues);
    probes.push({ phase: "register", published: publishedRoutes() });
    return result;
  };
  try {
    run();
  } finally {
    pluginHttpRegistry.reset = originalReset;
    pluginHttpRegistry.register = originalRegister;
  }
  return probes;
}

function statusOf(id: string): string | undefined {
  return pluginHost.getStatuses().find((status) => status.id === id)?.status;
}

describe("plugin HTTP route registry transactions", () => {
  beforeEach(() => {
    originalCwd = process.cwd();
    previousConfigDir = process.env.SUPERAGENT_CONFIG_DIR;
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "superagent-http-reload-"));
    process.env.SUPERAGENT_CONFIG_DIR = path.join(tempRoot, "config");
    clearModelConfigCache();
    process.chdir(tempRoot);
  });

  afterEach(() => {
    process.chdir(originalCwd);
    // Force-close any transaction a test deliberately left open, then clear.
    pluginHttpRegistry.endUpdate(false);
    pluginHttpRegistry.reset();
    resetPluginModules();
    if (previousConfigDir === undefined) delete process.env.SUPERAGENT_CONFIG_DIR;
    else process.env.SUPERAGENT_CONFIG_DIR = previousConfigDir;
    clearModelConfigCache();
    try {
      fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
    } catch {
      // Windows may keep a temp file mapped briefly; the temp dir is disposable.
    }
  });

  it("publishes a registration made outside a transaction immediately", () => {
    writePlugin("plain", "plain", [operatorRoute("plain", "plain-route")]);
    const manifest = readFixtureManifest("plain");

    expect(pluginHttpRegistry.register(definitionFor(manifest), [])).toEqual({ ok: true });
    expect(matchedId("/api/plugin/plain/plain")).toBe("plain-route");

    pluginHttpRegistry.reset();
    expect(pluginHttpRegistry.match("POST", "/api/plugin/plain/plain")).toBeUndefined();
    expect(registeredIds()).toEqual([]);
  });

  it("keeps the published generation matchable between beginUpdate() and endUpdate()", () => {
    writePlugin("old", "old", [operatorRoute("push", "old-push")]);
    writePlugin("next", "next", [operatorRoute("push", "next-push")]);
    const oldManifest = readFixtureManifest("old");
    const nextManifest = readFixtureManifest("next");
    pluginHttpRegistry.register(definitionFor(oldManifest), []);
    expect(matchedId("/api/plugin/old/push")).toBe("old-push");

    pluginHttpRegistry.beginUpdate();
    try {
      // The reload path resets the registry; only the staged generation is cleared.
      pluginHttpRegistry.reset();
      expect(matchedId("/api/plugin/old/push")).toBe("old-push");
      expect(registeredIds()).toEqual([]);

      expect(pluginHttpRegistry.register(definitionFor(nextManifest), [])).toEqual({ ok: true });
      // Staged routes are not dispatchable before the swap.
      expect(pluginHttpRegistry.match("POST", "/api/plugin/next/push")).toBeUndefined();
      expect(matchedId("/api/plugin/old/push")).toBe("old-push");
      expect(registeredIds()).toEqual(["next-push"]);
    } finally {
      pluginHttpRegistry.endUpdate();
    }

    expect(pluginHttpRegistry.match("POST", "/api/plugin/old/push")).toBeUndefined();
    expect(matchedId("/api/plugin/next/push")).toBe("next-push");
    expect(registeredIds()).toEqual(["next-push"]);
  });

  it("swaps exactly one generation: routes added and removed are only visible after the commit", () => {
    writePlugin("old", "old", [operatorRoute("push", "old-push")]);
    writePlugin("next", "next", [operatorRoute("push", "next-push")]);
    const oldManifest = readFixtureManifest("old");
    const nextManifest = readFixtureManifest("next");
    pluginHttpRegistry.register(definitionFor(oldManifest), []);

    pluginHttpRegistry.beginUpdate();
    pluginHttpRegistry.reset();
    pluginHttpRegistry.register(definitionFor(nextManifest), []);
    pluginHttpRegistry.endUpdate();

    expect(registeredIds()).toEqual(["next-push"]);
    expect(matchedId("/api/plugin/next/push")).toBe("next-push");
    expect(pluginHttpRegistry.match("POST", "/api/plugin/old/push")).toBeUndefined();
  });

  it("leaves the previous generation live when the transaction is discarded", () => {
    writePlugin("old", "old", [operatorRoute("push", "old-push")]);
    writePlugin("next", "next", [operatorRoute("push", "next-push")]);
    const oldManifest = readFixtureManifest("old");
    const nextManifest = readFixtureManifest("next");
    pluginHttpRegistry.register(definitionFor(oldManifest), []);

    pluginHttpRegistry.beginUpdate();
    pluginHttpRegistry.reset();
    pluginHttpRegistry.register(definitionFor(nextManifest), []);
    // The host's finally block calls this when the reload pass threw.
    pluginHttpRegistry.endUpdate(false);

    expect(matchedId("/api/plugin/old/push")).toBe("old-push");
    expect(pluginHttpRegistry.match("POST", "/api/plugin/next/push")).toBeUndefined();
    expect(registeredIds()).toEqual(["old-push"]);

    // The transaction is closed: plain registrations publish again.
    pluginHttpRegistry.register(definitionFor(nextManifest), []);
    expect(matchedId("/api/plugin/next/push")).toBe("next-push");
    expect(matchedId("/api/plugin/old/push")).toBe("old-push");
  });

  it("never publishes a staged generation when endUpdate() is not called", () => {
    writePlugin("old", "old", [operatorRoute("push", "old-push")]);
    writePlugin("next", "next", [operatorRoute("push", "next-push")]);
    const oldManifest = readFixtureManifest("old");
    const nextManifest = readFixtureManifest("next");
    pluginHttpRegistry.register(definitionFor(oldManifest), []);

    pluginHttpRegistry.beginUpdate();
    pluginHttpRegistry.reset();
    pluginHttpRegistry.register(definitionFor(nextManifest), []);

    // A reload that never commits (crash/exception before finally) must not
    // replace or empty the published table.
    expect(matchedId("/api/plugin/old/push")).toBe("old-push");
    expect(pluginHttpRegistry.match("POST", "/api/plugin/next/push")).toBeUndefined();
  });
});

describe("pluginHost.reload() route atomicity", () => {
  beforeEach(() => {
    originalCwd = process.cwd();
    previousConfigDir = process.env.SUPERAGENT_CONFIG_DIR;
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "superagent-http-reload-host-"));
    process.env.SUPERAGENT_CONFIG_DIR = path.join(tempRoot, "config");
    clearModelConfigCache();
    process.chdir(tempRoot);
  });

  afterEach(() => {
    process.chdir(originalCwd);
    pluginHttpRegistry.endUpdate(false);
    pluginHttpRegistry.reset();
    resetPluginModules();
    if (previousConfigDir === undefined) delete process.env.SUPERAGENT_CONFIG_DIR;
    else process.env.SUPERAGENT_CONFIG_DIR = previousConfigDir;
    clearModelConfigCache();
    try {
      fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
    } catch {
      // Windows may keep a temp file mapped briefly; the temp dir is disposable.
    }
  });

  it("keeps serving the old webhook while a second plugin is added", () => {
    writePlugin("hook-src", "hook-src", [operatorRoute("push", "hook-src-push")]);
    setTrustOverride("hook-src", "user");
    pluginHost.reload();
    expect(matchedId(SRC_ROUTE)).toBe("hook-src-push");
    expect(statusOf("hook-src")).toBe("loaded");

    writePlugin("hook-extra", "hook-extra", [operatorRoute("push", "hook-extra-push")]);
    setTrustOverride("hook-extra", "user");

    const probes = observeReload(() => pluginHost.reload());

    // The reset that used to open the 404 window ran while the old route was live.
    expect(probes.some((probe) => probe.phase === "reset")).toBe(true);
    for (const probe of probes) {
      expect(probe.published).toContain(SRC_ROUTE);
    }
    // The new route only becomes dispatchable with the atomic commit.
    const registerProbes = probes.filter((probe) => probe.phase === "register");
    expect(registerProbes.length).toBeGreaterThanOrEqual(2);
    for (const probe of registerProbes) {
      expect(probe.published).not.toContain(EXTRA_ROUTE);
    }

    expect(matchedId(SRC_ROUTE)).toBe("hook-src-push");
    expect(matchedId(EXTRA_ROUTE)).toBe("hook-extra-push");
    expect(statusOf("hook-src")).toBe("loaded");
    expect(statusOf("hook-extra")).toBe("loaded");
  });

  it("only drops a deleted plugin's route after the swap", () => {
    writePlugin("hook-src", "hook-src", [operatorRoute("push", "hook-src-push")]);
    writePlugin("hook-extra", "hook-extra", [operatorRoute("push", "hook-extra-push")]);
    setTrustOverride("hook-src", "user");
    setTrustOverride("hook-extra", "user");
    pluginHost.reload();
    expect(matchedId(SRC_ROUTE)).toBe("hook-src-push");
    expect(matchedId(EXTRA_ROUTE)).toBe("hook-extra-push");

    fs.rmSync(path.join(tempRoot, "plugins", "hook-src"), { recursive: true, force: true });

    const probes = observeReload(() => pluginHost.reload());

    // The removed plugin answered for the whole reload and only vanished after.
    for (const probe of probes) {
      expect(probe.published).toContain(SRC_ROUTE);
    }
    expect(pluginHttpRegistry.match("POST", SRC_ROUTE)).toBeUndefined();
    expect(matchedId(EXTRA_ROUTE)).toBe("hook-extra-push");
  });

  it("keeps the previous generation live when the reload pass throws", () => {
    writePlugin("hook-src", "hook-src", [operatorRoute("push", "hook-src-push")]);
    setTrustOverride("hook-src", "user");
    pluginHost.reload();
    expect(matchedId(SRC_ROUTE)).toBe("hook-src-push");

    // Fail the pass after `dispose()` already reset the staged generation.
    const originalRegister = pluginHttpRegistry.register;
    let failed = false;
    pluginHttpRegistry.register = function patchedRegister(definition, issues) {
      if (!failed) {
        failed = true;
        throw new Error("registration exploded");
      }
      return originalRegister.call(pluginHttpRegistry, definition, issues);
    };
    try {
      expect(() => pluginHost.reload()).toThrow("registration exploded");
    } finally {
      pluginHttpRegistry.register = originalRegister;
    }

    expect(matchedId(SRC_ROUTE)).toBe("hook-src-push");

    // The failed transaction is closed, so the next reload publishes normally.
    pluginHost.reload();
    expect(matchedId(SRC_ROUTE)).toBe("hook-src-push");
    expect(statusOf("hook-src")).toBe("loaded");
  });
});
