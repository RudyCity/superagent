import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";

/**
 * Coverage for src/core/rmemorySetup.ts.
 *
 * This module spawns detached background processes during CLI startup, so the
 * tests pin the *safety* contract rather than the happy path alone:
 *  - a disabled RMemory must never spawn anything
 *  - the history-sync lock must prevent duplicate children (live owner, fresh
 *    malformed lock, invalid pid)
 *  - a dead owner (ESRCH) or a stale malformed lock must NOT block recovery
 *  - the error log must be rotated before it can grow unbounded
 *  - spawn failures are swallowed and reported, never thrown into startup
 */

const spawnMock = vi.hoisted(() => vi.fn());

vi.mock("child_process", () => ({
  spawn: spawnMock,
  exec: vi.fn(),
  execSync: vi.fn(),
}));

const settingsState = vi.hoisted(() => ({ enableRmemory: true }));

vi.mock("../src/core/config.js", () => ({
  getSettings: () => settingsState,
  getEffectiveMasterModel: () => "test-model",
}));

vi.mock("../src/core/config/providers.js", () => ({
  getConfiguredProviders: () => ({}),
  getTierModelWithProvider: () => ({ model: "test-model", provider: "test" }),
}));

const { runRmemorySetup } = await import("../src/core/rmemorySetup.js");

const HOME = path.join(os.tmpdir(), "rmemory-setup-test-home");
const LOCK_PATH = path.join(HOME, ".superagent-r", "rmemory", "history-sync.lock");
const LOG_DIR = path.join(HOME, ".superagent-r", "logs");
const ERR_LOG = path.join(LOG_DIR, "rmemory-sync.err");
const OUT_LOG = path.join(LOG_DIR, "rmemory-sync.log");

const exists = new Set<string>();
let lockContent: string | null = null;
let lockMtimeMs = Date.now();
let errLogSize = 0;
let killImpl: (pid: number, signal: number) => void = () => undefined;

let child: { unref: ReturnType<typeof vi.fn>; pid: number };

beforeEach(() => {
  vi.clearAllMocks();
  exists.clear();
  lockContent = null;
  lockMtimeMs = Date.now();
  errLogSize = 0;
  killImpl = () => undefined;
  settingsState.enableRmemory = true;

  child = { unref: vi.fn(), pid: 4321 };
  spawnMock.mockReturnValue(child);

  vi.spyOn(os, "homedir").mockReturnValue(HOME);
  vi.spyOn(fs, "existsSync").mockImplementation((p: any) => exists.has(String(p)));
  vi.spyOn(fs, "readFileSync").mockImplementation((p: any) => {
    if (String(p) === LOCK_PATH && lockContent !== null) return lockContent as any;
    throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
  });
  vi.spyOn(fs, "statSync").mockImplementation((p: any) => {
    const key = String(p);
    if (key === LOCK_PATH) return { mtimeMs: lockMtimeMs } as any;
    if (key === ERR_LOG) return { size: errLogSize } as any;
    throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
  });
  vi.spyOn(fs, "mkdirSync").mockImplementation(() => undefined as any);
  vi.spyOn(fs, "openSync").mockReturnValue(3 as any);
  vi.spyOn(fs, "closeSync").mockImplementation(() => undefined as any);
  vi.spyOn(fs, "renameSync").mockImplementation(() => undefined as any);
  vi.spyOn(fs, "unlinkSync").mockImplementation(() => undefined as any);
  vi.spyOn(process, "kill").mockImplementation(((pid: number, signal: number) => {
    killImpl(pid, signal);
    return true;
  }) as any);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("runRmemorySetup", () => {
  it("does nothing when RMemory is disabled", async () => {
    settingsState.enableRmemory = false;

    await runRmemorySetup();

    expect(spawnMock).not.toHaveBeenCalled();
    expect(fs.existsSync).not.toHaveBeenCalled();
  });

  it("spawns a detached, unref'd history sync when no lock exists", async () => {
    await runRmemorySetup();

    expect(spawnMock).toHaveBeenCalledTimes(1);
    const [cmd, args, options] = spawnMock.mock.calls[0];
    expect(typeof cmd).toBe("string");
    expect(args[args.length - 1]).toBe("--sync-history-only");
    expect(options.detached).toBe(true);
    expect(options.shell).toBe(false);
    expect(options.windowsHide).toBe(true);
    expect(options.stdio[0]).toBe("ignore");
    expect(child.unref).toHaveBeenCalledTimes(1);
    // Both log descriptors must be released back to the parent.
    expect(fs.closeSync).toHaveBeenCalledTimes(2);
  });

  it("creates the log directory when it is missing", async () => {
    await runRmemorySetup();

    expect(fs.mkdirSync).toHaveBeenCalledWith(LOG_DIR, { recursive: true });
  });

  it("skips the spawn when a live owner holds the lock", async () => {
    exists.add(LOCK_PATH);
    lockContent = JSON.stringify({ pid: 4242 });
    killImpl = () => undefined; // process is alive

    await runRmemorySetup();

    expect(process.kill).toHaveBeenCalledWith(4242, 0);
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it("recovers when the lock owner is dead (ESRCH)", async () => {
    exists.add(LOCK_PATH);
    lockContent = JSON.stringify({ pid: 4242 });
    killImpl = () => {
      throw Object.assign(new Error("no such process"), { code: "ESRCH" });
    };

    await runRmemorySetup();

    expect(spawnMock).toHaveBeenCalledTimes(1);
  });

  it("stays conservative when the liveness probe fails for another reason", async () => {
    exists.add(LOCK_PATH);
    lockContent = JSON.stringify({ pid: 4242 });
    killImpl = () => {
      throw Object.assign(new Error("operation not permitted"), { code: "EPERM" });
    };

    await runRmemorySetup();

    expect(spawnMock).not.toHaveBeenCalled();
  });

  it("skips when the lock carries an invalid pid", async () => {
    exists.add(LOCK_PATH);
    lockContent = JSON.stringify({ pid: 0 });

    await runRmemorySetup();

    expect(spawnMock).not.toHaveBeenCalled();
  });

  it("skips when the lock is malformed but freshly written", async () => {
    exists.add(LOCK_PATH);
    lockContent = "{ not json";
    lockMtimeMs = Date.now() - 60 * 1000; // one minute old

    await runRmemorySetup();

    expect(spawnMock).not.toHaveBeenCalled();
  });

  it("recovers when the malformed lock is stale", async () => {
    exists.add(LOCK_PATH);
    lockContent = "{ not json";
    lockMtimeMs = Date.now() - 31 * 60 * 1000; // older than the 30 minute window

    await runRmemorySetup();

    expect(spawnMock).toHaveBeenCalledTimes(1);
  });

  it("rotates an oversized error log before opening it", async () => {
    exists.add(LOG_DIR);
    exists.add(ERR_LOG);
    errLogSize = 6 * 1024 * 1024; // above the 5 MB ceiling

    await runRmemorySetup();

    expect(fs.renameSync).toHaveBeenCalledWith(ERR_LOG, `${ERR_LOG}.1`);
  });

  it("leaves a small error log in place", async () => {
    exists.add(LOG_DIR);
    exists.add(ERR_LOG);
    errLogSize = 1024;

    await runRmemorySetup();

    expect(fs.renameSync).not.toHaveBeenCalled();
  });

  it("swallows spawn failures instead of breaking startup", async () => {
    spawnMock.mockImplementation(() => {
      throw new Error("spawn ENOENT");
    });

    await expect(runRmemorySetup()).resolves.toBeUndefined();
    expect(console.error).toHaveBeenCalled();
  });
});

// spawnRmemoryGateway removed in the history/memory rewrite: it spawned
// src/gateway/server.ts, which does not exist in this repo, and had no
// production callers. runRmemorySetup (history sync child) above is the
// only startup path that remains.
