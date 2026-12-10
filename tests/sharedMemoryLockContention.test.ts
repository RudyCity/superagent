/**
 * sharedMemoryLockContention.test.ts — regression for CLI/Core processes
 * dying with "[FATAL ERROR]: Error: Failed to acquire lock".
 *
 * Root causes pinned here:
 * 1. `withLock` waited only 500ms and threw on timeout; under multi-process
 *    contention that throw escaped timer callbacks (the deadlock recovery
 *    daemon auto-starts in every process) as an uncaughtException and the
 *    host exited with code 1 — the window "closed by itself".
 * 2. Waiters stole the lock file purely on mtime > 2s, unlinking a live
 *    holder mid-critical-section and breaking mutual exclusion.
 *
 * After the fix: lockFile/releaseFile surface contention as
 * `{ success: false }`, the recovery daemon/heartbeat timers can never
 * throw out of their tick, and stale stealing is PID-aware.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { lockFile, releaseFile } from "../src/core/storage/sharedMemory.js";
import { getRootConfigDir } from "../src/core/config/paths.js";

const LOCK_FILE = path.join(getRootConfigDir(), "file-locks.json") + ".lock";
const SESSION = "lock-contention-test";
const testFile = path.join(os.tmpdir(), `superagent-lock-contention-${process.pid}.txt`);

function writeHolderLock(pid: number): void {
  fs.mkdirSync(path.dirname(LOCK_FILE), { recursive: true });
  fs.writeFileSync(LOCK_FILE, JSON.stringify({ pid, time: Date.now() }), { flag: "w" });
}

function removeHolderLock(): void {
  try { fs.unlinkSync(LOCK_FILE); } catch {}
}

async function deadPid(): Promise<number> {
  const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
  const pid = child.pid!;
  await new Promise<void>((resolve) => child.once("exit", () => resolve()));
  return pid;
}

afterEach(async () => {
  removeHolderLock();
  try { releaseFile(testFile, SESSION); } catch {}
});

describe("sharedMemory withLock contention", () => {
  it("returns { success: false } instead of throwing when a live holder keeps the lock", async () => {
    writeHolderLock(process.pid); // live holder (this process) — must never be stolen from
    const started = Date.now();
    const result = lockFile(testFile, SESSION, "cli", 30_000);
    const elapsed = Date.now() - started;
    expect(result.success).toBe(false);
    expect(result.message).toContain("contention");
    expect(elapsed).toBeGreaterThanOrEqual(1500); // waited (generous timeout), did not throw/hang
    expect(elapsed).toBeLessThan(15_000);
  }, 20_000);

  it("steals the lock file immediately when the holder PID is dead", async () => {
    writeHolderLock(await deadPid());
    const started = Date.now();
    const result = lockFile(testFile, SESSION, "cli", 30_000);
    expect(result.success).toBe(true);
    expect(Date.now() - started).toBeLessThan(1500);
  }, 20_000);
});
