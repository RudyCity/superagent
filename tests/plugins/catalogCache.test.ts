/**
 * Catalog cache tests (remote index cache, TTL, stale fallback, refresh, caps).
 *
 * Every test runs against a throwaway config root under `os.tmpdir()` and a
 * loopback `node:http` listener bound to 127.0.0.1 — there is no real network
 * egress and the real `~/.superagent-r` is never touched.
 */

import { afterAll, beforeAll, beforeEach, afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo, Socket } from "node:net";
import {
  CATALOG_CACHE_FILE,
  DEFAULT_CATALOG_CACHE_TTL_MS,
  MAX_CACHED_CATALOG_SOURCES,
  MAX_CATALOG_CACHE_BYTES,
  catalogCachePath,
  describeCacheAge,
  getCached,
  invalidateCatalogCache,
  isCacheableCatalogSource,
  readCatalogCache,
  writeCatalogCache,
} from "../../src/core/plugins/catalogCache.js";
import { CATALOG_SCHEMA, loadCatalog, loadCatalogs } from "../../src/core/plugins/catalog.js";
import { clearModelConfigCache, mutateModelConfig } from "../../src/core/config/jsonConfig.js";

const served = new Map<string, string>();
const sockets = new Set<Socket>();
let server: http.Server | undefined;
let baseUrl = "";
let requestCount = 0;
let failMode = false;

let savedCwd = "";
let savedConfigDir: string | undefined;
let workspace = "";
let configDir = "";
let localIndex = "";

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function indexText(version: string, id = "widget"): string {
  return JSON.stringify(
    {
      schema: CATALOG_SCHEMA,
      source: "cache fixture",
      plugins: [
        {
          id,
          name: id,
          version,
          description: `${id} cache fixture`,
          tags: ["fixture"],
          source: { kind: "dir", path: path.join(workspace, "sources", id) },
        },
      ],
    },
    null,
    2,
  );
}

function configureSources(sources: string[]): void {
  mutateModelConfig((config: any) => {
    if (!config.plugins) config.plugins = {};
    if (!config.plugins.catalog) config.plugins.catalog = {};
    config.plugins.catalog.sources = sources;
  });
  clearModelConfigCache();
}

beforeAll(async () => {
  server = http.createServer((request, response) => {
    request.on("error", () => undefined);
    response.on("error", () => undefined);
    requestCount += 1;
    const pathname = (request.url || "/").split("?")[0];
    if (failMode) {
      response.writeHead(500, { "content-type": "text/plain" });
      response.end("upstream unavailable");
      return;
    }
    const text = served.get(pathname);
    if (text === undefined) {
      response.writeHead(404, { "content-type": "text/plain" });
      response.end("not found");
      return;
    }
    response.writeHead(200, { "content-type": "application/json", "content-length": String(Buffer.byteLength(text)) });
    response.end(text);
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

beforeEach(() => {
  savedCwd = process.cwd();
  savedConfigDir = process.env.SUPERAGENT_CONFIG_DIR;
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), "superagent-catalog-cache-"));
  configDir = path.join(workspace, "config");
  fs.mkdirSync(configDir, { recursive: true });
  process.env.SUPERAGENT_CONFIG_DIR = configDir;
  clearModelConfigCache();
  localIndex = path.join(workspace, "local-index.json");
  fs.writeFileSync(localIndex, indexText("0.9.0"), "utf-8");
  process.chdir(workspace);
  served.clear();
  requestCount = 0;
  failMode = false;
});

afterEach(() => {
  process.chdir(savedCwd);
  if (savedConfigDir === undefined) delete process.env.SUPERAGENT_CONFIG_DIR;
  else process.env.SUPERAGENT_CONFIG_DIR = savedConfigDir;
  clearModelConfigCache();
  fs.rmSync(workspace, { recursive: true, force: true });
});

describe("catalog cache module", () => {
  it("stores, reads and invalidates a cached URL inside the config root", () => {
    const url = `${baseUrl}/index.json`;
    const text = indexText("1.0.0");
    expect(catalogCachePath()).toBe(path.join(configDir, CATALOG_CACHE_FILE));
    expect(isCacheableCatalogSource(url)).toBe(true);
    expect(isCacheableCatalogSource(localIndex)).toBe(false);

    expect(writeCatalogCache(url, text)).toBe(true);
    expect(fs.existsSync(catalogCachePath())).toBe(true);
    expect(fs.existsSync(path.join(configDir, CATALOG_CACHE_FILE))).toBe(true);

    const cached = getCached(url);
    expect(cached).toMatchObject({ url, text, fresh: true });
    expect(cached!.ageMs).toBeGreaterThanOrEqual(0);

    expect(invalidateCatalogCache(url)).toBe(1);
    expect(getCached(url)).toBeUndefined();
    expect(invalidateCatalogCache(url)).toBe(0);
  });

  it("keeps a stale entry readable but not fresh", async () => {
    const url = `${baseUrl}/index.json`;
    writeCatalogCache(url, indexText("1.0.0"));
    await wait(15);
    const stale = getCached(url, 1);
    expect(stale).toBeDefined();
    expect(stale!.fresh).toBe(false);
    expect(stale!.text).toContain("1.0.0");
    expect(getCached(url, DEFAULT_CATALOG_CACHE_TTL_MS)!.fresh).toBe(true);
    expect(DEFAULT_CATALOG_CACHE_TTL_MS).toBe(60 * 60 * 1000);
  });

  it("refuses non-URL sources, empty text and oversized entries", () => {
    expect(writeCatalogCache(localIndex, indexText("1.0.0"))).toBe(false);
    expect(writeCatalogCache("file:///tmp/index.json", indexText("1.0.0"))).toBe(false);
    expect(writeCatalogCache(`${baseUrl}/index.json`, "")).toBe(false);
    const tooBig = "x".repeat(MAX_CATALOG_CACHE_BYTES + 1);
    expect(writeCatalogCache(`${baseUrl}/big.json`, tooBig)).toBe(false);
    expect(getCached(`${baseUrl}/big.json`)).toBeUndefined();
    expect(readCatalogCache().entries).toEqual([]);
  });

  it("caps the number of cached sources, evicting the oldest first", () => {
    for (let index = 0; index <= MAX_CACHED_CATALOG_SOURCES; index += 1) {
      expect(writeCatalogCache(`${baseUrl}/index-${index}.json`, indexText("1.0.0", `plugin-${index}`))).toBe(true);
    }
    const entries = readCatalogCache().entries;
    expect(entries).toHaveLength(MAX_CACHED_CATALOG_SOURCES);
    expect(entries.some((entry) => entry.url === `${baseUrl}/index-0.json`)).toBe(false);
    expect(entries.some((entry) => entry.url === `${baseUrl}/index-${MAX_CACHED_CATALOG_SOURCES}.json`)).toBe(true);
  });

  it("reads a corrupt cache file as an empty cache", () => {
    fs.writeFileSync(catalogCachePath(), "{not json", "utf-8");
    expect(readCatalogCache()).toEqual({ version: 1, entries: [] });
    expect(getCached(`${baseUrl}/index.json`)).toBeUndefined();
  });

  it("invalidates every entry when no URL is given", () => {
    writeCatalogCache(`${baseUrl}/a.json`, indexText("1.0.0", "alpha"));
    writeCatalogCache(`${baseUrl}/b.json`, indexText("1.0.0", "beta"));
    expect(readCatalogCache().entries).toHaveLength(2);
    expect(invalidateCatalogCache()).toBe(2);
    expect(readCatalogCache().entries).toEqual([]);
    expect(fs.existsSync(catalogCachePath())).toBe(false);
  });

  it("describes cache age for warnings", () => {
    expect(describeCacheAge(5_000)).toBe("5s old");
    expect(describeCacheAge(5 * 60_000)).toBe("5m old");
    expect(describeCacheAge(3 * 60 * 60_000)).toBe("3h old");
  });
});

describe("catalog loader: remote cache, stale fallback and refresh", () => {
  it("caches a remote index and serves it without a second fetch", async () => {
    served.set("/index.json", indexText("1.0.0"));
    const url = `${baseUrl}/index.json`;

    const first = await loadCatalog(url);
    expect(first.cached).toBe(false);
    expect(first.signature?.status).toBe("unsigned");
    expect(first.index?.plugins.map((entry) => `${entry.id}@${entry.version}`)).toEqual(["widget@1.0.0"]);
    expect(requestCount).toBe(1);
    expect(readCatalogCache().entries).toHaveLength(1);

    const second = await loadCatalog(url);
    expect(second.cached).toBe(true);
    expect(second.index?.plugins).toHaveLength(1);
    // A fresh cache entry never touches the network.
    expect(requestCount).toBe(1);
  });

  it("falls back to a stale cache with a warning when the fetch fails", async () => {
    served.set("/index.json", indexText("1.0.0"));
    const url = `${baseUrl}/index.json`;
    await loadCatalog(url);
    expect(getCached(url)).toBeDefined();

    failMode = true;
    const requestsBefore = requestCount;
    const stale = await loadCatalog(url, { cacheTtlMs: -1 });
    expect(requestCount).toBe(requestsBefore + 1);
    expect(stale.cached).toBe(true);
    expect(stale.index?.plugins.map((entry) => entry.version)).toEqual(["1.0.0"]);
    const warning = stale.issues.find((issue) => issue.code === "catalog_cache_stale");
    expect(warning).toMatchObject({ severity: "warning" });
    expect(warning?.message).toContain("fetch failed");
    expect(warning?.message).toContain("cached index");

    // Without any cached copy the failure is still a hard error.
    const other = await loadCatalog(`${baseUrl}/missing.json`);
    expect(other.index).toBeUndefined();
    expect(other.issues.some((issue) => issue.code === "catalog_unreadable")).toBe(true);
  });

  it("force refresh bypasses a fresh cache and updates it", async () => {
    served.set("/index.json", indexText("1.0.0"));
    const url = `${baseUrl}/index.json`;
    await loadCatalog(url);
    expect(getCached(url)?.text).toContain("1.0.0");

    served.set("/index.json", indexText("2.0.0"));
    const requestsBefore = requestCount;
    const refreshed = await loadCatalog(url, { refresh: true });
    expect(refreshed.cached).toBe(false);
    expect(requestCount).toBe(requestsBefore + 1);
    expect(refreshed.index?.plugins.map((entry) => entry.version)).toEqual(["2.0.0"]);
    expect(getCached(url)?.text).toContain("2.0.0");

    const cachedAgain = await loadCatalog(url);
    expect(cachedAgain.cached).toBe(true);
    expect(cachedAgain.index?.plugins.map((entry) => entry.version)).toEqual(["2.0.0"]);
  });

  it("never caches a local file index", async () => {
    const loaded = await loadCatalog(localIndex);
    expect(loaded.cached).toBe(false);
    expect(loaded.index?.plugins.map((entry) => entry.version)).toEqual(["0.9.0"]);
    expect(fs.existsSync(catalogCachePath())).toBe(false);
    expect(getCached(localIndex)).toBeUndefined();
  });

  it("reports a per-source breakdown with cached flags and later-source-wins entries", async () => {
    served.set("/index.json", indexText("1.0.0"));
    const url = `${baseUrl}/index.json`;
    configureSources([url, localIndex]);

    const first = await loadCatalogs();
    expect(first.sources).toHaveLength(2);
    expect(first.sources[0]).toMatchObject({ source: url, cached: false });
    expect(first.sources[1]).toMatchObject({ source: localIndex, cached: false });
    expect(first.sources[0].signature?.status).toBe("unsigned");
    // The local source comes later, so its 0.9.0 entry wins over the remote 1.0.0.
    expect(first.entries.map((entry) => `${entry.id}@${entry.version}`)).toEqual(["widget@0.9.0"]);
    expect(first.issues.some((issue) => issue.code === "catalog_duplicate_entry")).toBe(true);
    expect(requestCount).toBe(1);

    const second = await loadCatalogs();
    expect(second.sources[0].cached).toBe(true);
    expect(second.sources[1].cached).toBe(false);
    expect(requestCount).toBe(1);

    const requestsBefore = requestCount;
    const refreshed = await loadCatalogs({ refresh: url });
    expect(requestCount).toBe(requestsBefore + 1);
    expect(refreshed.sources[0].cached).toBe(false);
    // Refreshing one source leaves the local index on the fresh-read path.
    expect(refreshed.sources[1].cached).toBe(false);
  });
});
