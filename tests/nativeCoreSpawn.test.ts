import { EventEmitter, once } from "node:events";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ensureNativeCoreForProfile, findAuthenticatedProfileCores, startNativeCoreServer,
} from "../src/core/runtime/nativeCoreSpawn.js";

const { spawn } = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock("node:child_process", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:child_process")>(), spawn,
}));

let profile: string;
let servers: http.Server[];
const token = "test-profile-token";

async function listen(port = 0, auth?: string): Promise<number> {
  const server = http.createServer((req, res) => {
    if (req.url === "/api/ping") return res.end(JSON.stringify({ status: "ok", version: "test" }));
    res.statusCode = req.headers.authorization === `Bearer ${auth}` ? 200 : 401;
    res.end("{}");
  });
  servers.push(server);
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("missing test port");
  return address.port;
}

async function freePort(): Promise<number> {
  const port = await listen();
  const server = servers.pop()!;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

function record(port: number, authToken = token): void {
  fs.writeFileSync(path.join(profile, `server-info-${port}.json`), JSON.stringify({ port, authToken }));
}

beforeEach(() => {
  servers = [];
  profile = fs.mkdtempSync(path.join(os.tmpdir(), "sa-core-start-test-"));
  vi.stubEnv("SUPERAGENT_CONFIG_DIR", profile);
  vi.stubEnv("SUPERAGENT_CORE_BIN", process.execPath);
  vi.stubEnv("SUPERAGENT_CORE_PORT", undefined);
  vi.stubEnv("SUPERAGENT_CORE_TOKEN", undefined);
  spawn.mockReset().mockImplementation(() => { throw new Error("unexpected Core spawn"); });
});

afterEach(async () => {
  await Promise.all(servers.map(server => new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  })));
  for (const entry of fs.readdirSync(profile, { withFileTypes: true })) {
    const target = path.join(profile, entry.name);
    if (entry.isDirectory()) fs.rmdirSync(target);
    else fs.unlinkSync(target);
  }
  fs.rmdirSync(profile);
  vi.unstubAllEnvs();
});

describe("native Core startup guard", () => {
  it("reuses an authenticated alternate port even if the preferred port is free", async () => {
    const active = await listen(0, token);
    const preferred = await freePort();
    record(active);
    await expect(ensureNativeCoreForProfile(preferred)).resolves.toBe(active);
    expect(spawn).not.toHaveBeenCalled();
  });

  it("does not spawn on a fallback port when the target rejects the profile", async () => {
    const occupied = await listen(0, "foreign");
    record(occupied);
    await expect(ensureNativeCoreForProfile(occupied)).rejects.toThrow(/unverified/i);
    expect(spawn).not.toHaveBeenCalled();
  });

  it("reuses the sole authenticated Core even when the preferred listener is foreign", async () => {
    const active = await listen(0, token);
    const occupied = await listen(0, "foreign");
    record(active);
    record(occupied);
    await expect(ensureNativeCoreForProfile(occupied)).resolves.toBe(active);
    expect(spawn).not.toHaveBeenCalled();
  });

  it("rejects multiple authenticated endpoints rather than selecting one", async () => {
    const first = await listen(0, token);
    record(first);
    record(await listen(0, token));
    await expect(ensureNativeCoreForProfile(first)).rejects.toThrow(/multiple native cores/i);
    expect(spawn).not.toHaveBeenCalled();
  });

  it("refuses an explicit different target without starting or switching Core", async () => {
    const active = await listen(0, token);
    const preferred = await freePort();
    record(active);
    vi.stubEnv("SUPERAGENT_CORE_PORT", String(preferred));
    await expect(ensureNativeCoreForProfile()).rejects.toThrow(/already running/i);
    await expect(startNativeCoreServer(preferred)).rejects.toThrow(/already running/i);
    expect(spawn).not.toHaveBeenCalled();
  });

  it("does not bypass the guard from worker environment variables alone", async () => {
    const active = await listen(0, token);
    const preferred = await freePort();
    record(active);
    vi.stubEnv("SUPERAGENT_CORE_WORKER", "1");
    vi.stubEnv("SUPERAGENT_CORE_PUBLIC_PORT", String(active));
    await expect(startNativeCoreServer(preferred)).rejects.toThrow(/already running/i);
    expect(spawn).not.toHaveBeenCalled();
  });

  it("serializes competing launchers and starts only one Core", async () => {
    const preferred = await freePort();
    spawn.mockImplementation(() => {
      const child = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null, unref: vi.fn(), kill: vi.fn() });
      record(preferred);
      void listen(preferred, token).catch((error) => child.emit("error", error));
      return child;
    });
    await expect(Promise.all([
      ensureNativeCoreForProfile(preferred), ensureNativeCoreForProfile(preferred),
    ])).resolves.toEqual([preferred, preferred]);
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  it("reports the authenticated profile endpoint and ignores foreign listeners", async () => {
    const active = await listen(0, token);
    const foreign = await listen(0, "other-profile");
    record(active);
    record(foreign);
    await expect(findAuthenticatedProfileCores(profile, active)).resolves.toEqual([active]);
  });

  it("ignores stale non-desired unverified records when the preferred port is free", async () => {
    const preferred = await freePort();
    const foreign = await listen(0, "other-process");
    record(foreign);
    spawn.mockImplementation(() => {
      const child = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null, unref: vi.fn(), kill: vi.fn() });
      record(preferred);
      void listen(preferred, token).catch((error) => child.emit("error", error));
      return child;
    });
    await expect(ensureNativeCoreForProfile(preferred)).resolves.toBe(preferred);
    expect(spawn).toHaveBeenCalledTimes(1);
  });
});
