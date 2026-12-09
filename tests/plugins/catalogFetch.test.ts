/**
 * Catalog source materialization tests (P4a).
 *
 * Every test runs against temp folders under `os.tmpdir()` and a throwaway
 * `node:http` listener bound to 127.0.0.1; there is no real network egress.
 * Tarball fixtures are real `.tgz` files produced by the system `tar`, git
 * fixtures are local `file://` repositories.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import { execFileSync, spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import type { AddressInfo, Socket } from "node:net";
import { pathToFileURL } from "node:url";
import { materializeCatalogSource, type CatalogFetchResult } from "../../src/core/plugins/catalogFetch.js";
import type { CatalogEntry, CatalogSource } from "../../src/core/plugins/catalog.js";
import { PLUGIN_SCHEMA_V2 } from "../../src/core/plugins/manifest.js";

const tarAvailable = toolAvailable("tar", ["--version"]);
const gitAvailable = toolAvailable("git", ["--version"]);

function toolAvailable(command: string, args: string[]): boolean {
  try {
    return spawnSync(command, args, { stdio: "ignore", timeout: 5000, windowsHide: true }).status === 0;
  } catch {
    return false;
  }
}

let workspace = "";
let fetchRoot = "";
let server: http.Server | undefined;
let baseUrl = "";
let tarballBytes: Buffer | undefined;
let tarballSha = "";
const sockets = new Set<Socket>();

function sha256(bytes: Buffer): string {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

function tempRootIsEmpty(root: string): boolean {
  return !fs.existsSync(root) || fs.readdirSync(root).length === 0;
}

function writeFixturePlugin(dir: string, id: string, version = "0.3.0"): string {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "plugin.json"),
    JSON.stringify(
      {
        $schema: PLUGIN_SCHEMA_V2,
        id,
        name: id,
        version,
        description: `${id} fixture plugin.`,
        kind: ["tool"],
        engine: { entry: "index.js" },
        contributes: {
          tools: [
            {
              name: `${id}_tool`,
              description: `${id} fixture tool.`,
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
  fs.writeFileSync(path.join(dir, "index.js"), `export const tool = () => "${id}";\n`);
  return dir;
}

function catalogEntry(source: CatalogSource, id = "echo"): CatalogEntry {
  return { id, name: id, version: "0.3.0", description: "fixture", tags: [], source };
}

function expectOk(result: CatalogFetchResult) {
  if (!result.ok) throw new Error(`expected a materialized directory, got: ${result.error}`);
  return result;
}

function expectFailure(result: CatalogFetchResult) {
  if (result.ok) throw new Error(`expected a failure, got directory ${result.dir}`);
  return result;
}

function runGit(cwd: string, args: string[]): string {
  return execFileSync(
    "git",
    ["-c", "user.name=SuperAgent Fixture", "-c", "user.email=fixture@example.invalid", ...args],
    { cwd, encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"] },
  ).trim();
}

function initGitFixture(repo: string): { url: string; commit: string } {
  writeFixturePlugin(repo, "echo");
  runGit(repo, ["init", "--quiet"]);
  runGit(repo, ["add", "-A"]);
  runGit(repo, ["commit", "--quiet", "-m", "fixture"]);
  return { url: gitFileUrl(repo), commit: runGit(repo, ["rev-parse", "HEAD"]) };
}

/**
 * Git for Windows rejects the `file:///C:/...` form that `pathToFileURL`
 * produces (it resolves to `/C:/...` and reports "does not appear to be a git
 * repository"); it accepts `file://C:/...`. POSIX keeps the standard form.
 */
function gitFileUrl(target: string): string {
  const href = pathToFileURL(target).href;
  return process.platform === "win32" ? href.replace(/^file:\/\/\//, "file://") : href;
}

beforeAll(async () => {
  server = http.createServer((request, response) => {
    request.on("error", () => undefined);
    response.on("error", () => undefined);
    try {
      const pathname = (request.url || "/").split("?")[0];
      const bytes = tarballBytes;
      if (pathname === "/echo.tgz") {
        if (!bytes) {
          response.writeHead(500, { "content-type": "text/plain" });
          response.end("fixture tarball is not built");
          return;
        }
        response.writeHead(200, { "content-type": "application/gzip", "content-length": String(bytes.length) });
        response.end(bytes);
        return;
      }
      if (pathname === "/huge.tgz") {
        const body = Buffer.alloc(8 * 1024, 0x61);
        response.writeHead(200, { "content-type": "application/gzip", "content-length": String(body.length) });
        response.end(body);
        return;
      }
      if (pathname === "/chunked-huge.tgz") {
        // No content-length: exercise the incremental cap while the body streams.
        response.writeHead(200, { "content-type": "application/gzip" });
        const chunk = Buffer.alloc(2048, 0x62);
        for (let index = 0; index < 8; index += 1) response.write(chunk);
        response.end();
        return;
      }
      response.writeHead(404, { "content-type": "text/plain" });
      response.end("not found");
    } catch {
      // The client may abort mid-response once a limit trips.
    }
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
  const address = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${address.port}`;
});

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), "superagent-catalog-fetch-"));
  fetchRoot = path.join(workspace, "fetch-root");
  tarballBytes = undefined;
  tarballSha = "";
  if (tarAvailable) {
    const staging = path.join(workspace, "tarball-src");
    writeFixturePlugin(path.join(staging, "echo-0.3.0"), "echo");
    const archive = path.join(workspace, "echo-0.3.0.tgz");
    // GNU tar reads `C:\...` as a remote host spec, so the archive is written
    // through a path relative to `cwd` and the folder is archived by name.
    execFileSync("tar", ["-czf", path.relative(staging, archive), "echo-0.3.0"], {
      cwd: staging,
      stdio: "ignore",
      windowsHide: true,
    });
    tarballBytes = fs.readFileSync(archive);
    tarballSha = sha256(tarballBytes);
  }
});

afterEach(() => {
  try {
    fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
  } catch {
    // Windows may hold a freshly spawned process's file handles briefly.
  }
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

describe("dir catalog sources", () => {
  it("resolves a flat plugin root and leaves it untouched on cleanup", async () => {
    const source = writeFixturePlugin(path.join(workspace, "sources", "flat"), "flat");
    const result = expectOk(await materializeCatalogSource(catalogEntry({ kind: "dir", path: source })));

    expect(result.dir).toBe(path.resolve(source));
    expect(fs.existsSync(path.join(result.dir, "plugin.json"))).toBe(true);

    result.cleanup();
    expect(fs.existsSync(path.join(source, "plugin.json"))).toBe(true);
  });

  it("resolves a plugin root nested one level down", async () => {
    const parent = path.join(workspace, "sources", "nested");
    const source = writeFixturePlugin(path.join(parent, "flat-nested"), "nested");
    const result = expectOk(await materializeCatalogSource(catalogEntry({ kind: "dir", path: parent })));

    expect(result.dir).toBe(path.resolve(source));
    expect(fs.existsSync(path.join(result.dir, "plugin.json"))).toBe(true);
  });

  it("resolves a cwd-relative path", async () => {
    writeFixturePlugin(path.join(workspace, "sources", "relative"), "relative");
    const previous = process.cwd();
    try {
      process.chdir(workspace);
      const result = expectOk(
        await materializeCatalogSource(catalogEntry({ kind: "dir", path: path.join("sources", "relative") })),
      );
      expect(result.dir).toBe(path.join(fs.realpathSync(workspace), "sources", "relative"));
    } finally {
      process.chdir(previous);
    }
  });

  it("rejects a folder without plugin.json", async () => {
    const empty = path.join(workspace, "sources", "empty");
    fs.mkdirSync(empty, { recursive: true });
    const failure = expectFailure(await materializeCatalogSource(catalogEntry({ kind: "dir", path: empty })));
    expect(failure.error).toMatch(/plugin\.json/i);
  });

  it("rejects a dir source that does not exist", async () => {
    const failure = expectFailure(
      await materializeCatalogSource(catalogEntry({ kind: "dir", path: path.join(workspace, "missing") })),
    );
    expect(failure.error).toMatch(/does not exist/i);
  });

  it("rejects a dir source that is a file", async () => {
    const file = path.join(workspace, "not-a-folder");
    fs.writeFileSync(file, "fixture");
    const failure = expectFailure(await materializeCatalogSource(catalogEntry({ kind: "dir", path: file })));
    expect(failure.error).toMatch(/not a folder/i);
  });

  it("rejects an ambiguous folder with two plugin roots", async () => {
    const parent = path.join(workspace, "sources", "ambiguous");
    writeFixturePlugin(path.join(parent, "alpha"), "alpha");
    writeFixturePlugin(path.join(parent, "beta"), "beta");
    const failure = expectFailure(await materializeCatalogSource(catalogEntry({ kind: "dir", path: parent })));
    expect(failure.error).toMatch(/exactly one|plugin roots/i);
  });
});

describe("tarball catalog sources", () => {
  it.skipIf(!tarAvailable)("verifies sha256, unpacks and returns the plugin root", async () => {
    const result = expectOk(
      await materializeCatalogSource(
        catalogEntry({ kind: "tarball", url: `${baseUrl}/echo.tgz`, sha256: tarballSha }),
        { tmpRoot: fetchRoot },
      ),
    );

    expect(path.resolve(result.dir).startsWith(path.resolve(fetchRoot) + path.sep)).toBe(true);
    const manifest = JSON.parse(fs.readFileSync(path.join(result.dir, "plugin.json"), "utf-8"));
    expect(manifest.id).toBe("echo");

    result.cleanup();
    expect(fs.existsSync(result.dir)).toBe(false);
    expect(tempRootIsEmpty(fetchRoot)).toBe(true);
  });

  it.skipIf(!tarAvailable)("rejects a sha256 mismatch before anything is unpacked", async () => {
    const failure = expectFailure(
      await materializeCatalogSource(
        catalogEntry({ kind: "tarball", url: `${baseUrl}/echo.tgz`, sha256: "0".repeat(64) }),
        { tmpRoot: fetchRoot },
      ),
    );

    expect(failure.error).toMatch(/sha256/i);
    expect(failure.error).toMatch(/nothing was unpacked/i);
    // A failed materialization must not leave the downloaded archive or files behind.
    expect(tempRootIsEmpty(fetchRoot)).toBe(true);
  });

  it.skipIf(!tarAvailable)("rejects a declared body larger than maxBytes", async () => {
    const failure = expectFailure(
      await materializeCatalogSource(
        catalogEntry({ kind: "tarball", url: `${baseUrl}/huge.tgz`, sha256: tarballSha }),
        { tmpRoot: fetchRoot, maxBytes: 4096 },
      ),
    );

    expect(failure.error).toMatch(/exceeds|limit/i);
    expect(tempRootIsEmpty(fetchRoot)).toBe(true);
  });

  it.skipIf(!tarAvailable)("rejects a streamed body larger than maxBytes", async () => {
    const failure = expectFailure(
      await materializeCatalogSource(
        catalogEntry({ kind: "tarball", url: `${baseUrl}/chunked-huge.tgz`, sha256: tarballSha }),
        { tmpRoot: fetchRoot, maxBytes: 4096 },
      ),
    );

    expect(failure.error).toMatch(/exceeds|limit/i);
    expect(tempRootIsEmpty(fetchRoot)).toBe(true);
  });

  it.skipIf(!tarAvailable)("rejects an HTTP error response", async () => {
    const failure = expectFailure(
      await materializeCatalogSource(
        catalogEntry({ kind: "tarball", url: `${baseUrl}/missing.tgz`, sha256: tarballSha }),
        { tmpRoot: fetchRoot },
      ),
    );

    expect(failure.error).toMatch(/HTTP 404/i);
    expect(tempRootIsEmpty(fetchRoot)).toBe(true);
  });

  it.skipIf(!tarAvailable)("rejects a malformed sha256 digest", async () => {
    const failure = expectFailure(
      await materializeCatalogSource(
        catalogEntry({ kind: "tarball", url: `${baseUrl}/echo.tgz`, sha256: "not-a-digest" }),
        { tmpRoot: fetchRoot },
      ),
    );

    expect(failure.error).toMatch(/sha256/i);
  });

  it.skipIf(!tarAvailable)("fails closed when tar is unavailable", async () => {
    const previousPath = process.env.PATH;
    const emptyPath = path.join(workspace, "empty-path");
    fs.mkdirSync(emptyPath, { recursive: true });
    try {
      process.env.PATH = emptyPath;
      const failure = expectFailure(
        await materializeCatalogSource(
          catalogEntry({ kind: "tarball", url: `${baseUrl}/echo.tgz`, sha256: tarballSha }),
          { tmpRoot: fetchRoot, timeoutMs: 5000 },
        ),
      );

      expect(failure.error).toMatch(/tar/i);
      expect(failure.error).toMatch(/not found on PATH/i);
      expect(tempRootIsEmpty(fetchRoot)).toBe(true);
    } finally {
      process.env.PATH = previousPath;
    }
  });
});

describe("git catalog sources", () => {
  it.skipIf(!gitAvailable)("clones a pinned commit from a file:// repo", async () => {
    const repo = path.join(workspace, "git-source");
    const fixture = initGitFixture(repo);
    const result = expectOk(
      await materializeCatalogSource(
        catalogEntry({ kind: "git", url: fixture.url, ref: fixture.commit }),
        { tmpRoot: fetchRoot, timeoutMs: 30_000 },
      ),
    );

    expect(fs.existsSync(path.join(result.dir, "plugin.json"))).toBe(true);
    expect(runGit(result.dir, ["rev-parse", "HEAD"])).toBe(fixture.commit);

    result.cleanup();
    expect(fs.existsSync(result.dir)).toBe(false);
    expect(tempRootIsEmpty(fetchRoot)).toBe(true);
  });

  it.skipIf(!gitAvailable)("clones a tag through the shallow --branch path", async () => {
    const repo = path.join(workspace, "git-tag-source");
    const fixture = initGitFixture(repo);
    runGit(repo, ["tag", "v0.3.0"]);
    const result = expectOk(
      await materializeCatalogSource(
        catalogEntry({ kind: "git", url: fixture.url, ref: "v0.3.0" }),
        { tmpRoot: fetchRoot, timeoutMs: 30_000 },
      ),
    );

    expect(fs.existsSync(path.join(result.dir, "plugin.json"))).toBe(true);
    result.cleanup();
    expect(tempRootIsEmpty(fetchRoot)).toBe(true);
  });

  it.skipIf(!gitAvailable)("rejects a ref that does not exist in the repo", async () => {
    const repo = path.join(workspace, "git-wrong-ref");
    const fixture = initGitFixture(repo);
    const failure = expectFailure(
      await materializeCatalogSource(
        catalogEntry({ kind: "git", url: fixture.url, ref: "deadbeef".repeat(5) }),
        { tmpRoot: fetchRoot, timeoutMs: 30_000 },
      ),
    );

    expect(failure.error).toMatch(/not available|git ref/i);
    expect(tempRootIsEmpty(fetchRoot)).toBe(true);
  });

  it("rejects an unsupported git URL scheme", async () => {
    const failure = expectFailure(
      await materializeCatalogSource(catalogEntry({ kind: "git", url: "ssh://example.invalid/repo.git", ref: "v1" })),
    );
    expect(failure.error).toMatch(/http\(s\) or file/i);
  });

  it("rejects a ref that could be mistaken for a git option", async () => {
    const failure = expectFailure(
      await materializeCatalogSource(
        catalogEntry({ kind: "git", url: "file:///tmp/example-repo", ref: "--upload-pack=evil" }),
      ),
    );
    expect(failure.error).toMatch(/not a usable ref/i);
  });

  it.skipIf(gitAvailable)("reports git as unavailable instead of guessing", async () => {
    const previousPath = process.env.PATH;
    const emptyPath = path.join(workspace, "empty-path");
    fs.mkdirSync(emptyPath, { recursive: true });
    try {
      process.env.PATH = emptyPath;
      const failure = expectFailure(
        await materializeCatalogSource(
          catalogEntry({ kind: "git", url: "file:///tmp/example-repo", ref: "v1" }),
          { tmpRoot: fetchRoot, timeoutMs: 5000 },
        ),
      );
      expect(failure.error).toMatch(/git/i);
      expect(failure.error).toMatch(/not found on PATH/i);
    } finally {
      process.env.PATH = previousPath;
    }
  });
});
