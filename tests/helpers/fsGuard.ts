import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  canonicalizePath,
  isAncestorOrSame,
  isSamePath,
  resolveGitCommonDirectory,
  resolveGitDirectory,
} from "../../src/core/tools/pathContainment.js";

// Resolved once per worker process. Tests run from the repository root, so this
// is the tree the guard must never let a recursive delete touch.
const repoRoot = canonicalizePath(path.resolve(process.cwd()));
const repoGitPointer = canonicalizePath(path.join(repoRoot, ".git"));
const repoGitDir = resolveGitDirectory(repoRoot);
const repoGitCommonDir = resolveGitCommonDirectory(repoGitDir);
const volumeRoot = canonicalizePath(path.parse(repoRoot).root);
const guardFlag = Symbol.for("superagent.fsRecursiveDeleteGuard");

/** Every refused attempt is appended here with its stack, so the next incident names its culprit. */
export const FS_GUARD_AUDIT_PATH = path.join(os.tmpdir(), "superagent-fs-guard-audit.jsonl");

const resolveTarget = (target: string | Buffer | URL): string => {
  if (typeof target === "string") return canonicalizePath(target);
  if (Buffer.isBuffer(target)) return canonicalizePath(target.toString());
  return canonicalizePath(fileURLToPath(target));
};

function recordViolation(reason: string, target: string, resolved: string): void {
  const entry = {
    time: new Date().toISOString(),
    pid: process.pid,
    target,
    resolved,
    reason,
    stack: new Error(reason).stack?.split("\n").slice(1, 12).join("\n") ?? "",
  };
  try {
    fs.mkdirSync(path.dirname(FS_GUARD_AUDIT_PATH), { recursive: true });
    fs.appendFileSync(FS_GUARD_AUDIT_PATH, `${JSON.stringify(entry)}\n`, "utf8");
  } catch {
    // Auditing must never mask the refusal.
  }
}

function refusalReason(resolved: string): string | null {
  if (isSamePath(resolved, volumeRoot)) {
    return `Refusing a recursive delete of the volume root: ${resolved}`;
  }
  if (isSamePath(resolved, repoGitPointer) || (repoGitDir && isSamePath(resolved, repoGitDir))) {
    return `Refusing a recursive delete of the repository git metadata: ${resolved}`;
  }
  if (repoGitCommonDir && isSamePath(resolved, repoGitCommonDir)) {
    return `Refusing a recursive delete of the repository git metadata: ${resolved}`;
  }
  if (isAncestorOrSame(resolved, repoRoot)) {
    return `Refusing a recursive delete of "${resolved}": it contains the repository at ${repoRoot}`;
  }
  return null;
}

/**
 * Throws before a recursive delete that would destroy the repository itself:
 * the workspace root, its `.git` (or the linked worktree's git directory), the
 * volume root, or any ancestor of the workspace. Normal cleanup under a temp
 * directory (including temp git repos) stays allowed.
 */
export function assertSafeRecursiveDelete(target: string | Buffer | URL): void {
  if (typeof target === "string" && target.trim() === "") {
    const reason = "Refusing a recursive delete with an empty path.";
    recordViolation(reason, target, "");
    throw new Error(reason);
  }
  const resolved = resolveTarget(target);
  const reason = refusalReason(resolved);
  if (reason) {
    recordViolation(reason, typeof target === "string" ? target : resolved, resolved);
    throw new Error(reason);
  }
}

export function isFsDeleteGuardInstalled(): boolean {
  return Boolean((globalThis as Record<PropertyKey, unknown>)[guardFlag]);
}

function shouldCheckRecursive(options: unknown): boolean {
  return Boolean(options && typeof options === "object" && (options as { recursive?: boolean }).recursive);
}

/**
 * Wraps every in-process recursive delete helper so the guard cannot be bypassed
 * by choosing `fs.promises.rm` or the deprecated `rmdir` API. Shelled-out
 * deletes (`rm -rf`, `Remove-Item -Recurse`) are covered by the separate shell
 * preflight in `src/core/tools/shellDeleteGuard.ts`.
 */
export function installFsDeleteGuard(): void {
  const globalStore = globalThis as Record<PropertyKey, unknown>;
  if (globalStore[guardFlag]) return;
  globalStore[guardFlag] = true;

  const originalRmSync = fs.rmSync;
  fs.rmSync = function guardedRmSync(target, options) {
    if (shouldCheckRecursive(options)) assertSafeRecursiveDelete(target);
    return originalRmSync.call(fs, target, options);
  } as typeof fs.rmSync;

  const originalRoomSync = fs.rmdirSync;
  fs.rmdirSync = function guardedRmdirSync(target, options) {
    if (shouldCheckRecursive(options)) assertSafeRecursiveDelete(target);
    return originalRoomSync.call(fs, target, options);
  } as typeof fs.rmdirSync;

  const originalRm = fs.rm;
  fs.rm = function guardedRm(target, options, callback) {
    if (typeof options !== "function" && shouldCheckRecursive(options)) assertSafeRecursiveDelete(target);
    if (typeof options === "function") return originalRm.call(fs, target, options);
    return originalRm.call(fs, target, options, callback as never);
  } as typeof fs.rm;

  const promises = fs.promises as unknown as {
    rm: typeof fs.promises.rm;
    rmdir: typeof fs.promises.rmdir;
  };

  const originalPromisesRm = promises.rm;
  promises.rm = (async function guardedPromisesRm(target: Parameters<typeof fs.promises.rm>[0], options?: Parameters<typeof fs.promises.rm>[1]) {
    if (shouldCheckRecursive(options)) assertSafeRecursiveDelete(target);
    return originalPromisesRm(target, options);
  }) as typeof fs.promises.rm;

  const originalPromisesRmdir = promises.rmdir;
  promises.rmdir = (async function guardedPromisesRmdir(target: Parameters<typeof fs.promises.rmdir>[0], options?: Parameters<typeof fs.promises.rmdir>[1]) {
    if (shouldCheckRecursive(options)) assertSafeRecursiveDelete(target);
    return originalPromisesRmdir(target, options);
  }) as typeof fs.promises.rmdir;
}
