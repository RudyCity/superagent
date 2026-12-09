import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Resolved once per worker process. Tests run from the repository root, so this
// is the tree the guard must never let a recursive delete touch.
const repoRoot = path.resolve(process.cwd());
const repoGitDir = path.join(repoRoot, ".git");
const guardFlag = Symbol.for("superagent.fsRecursiveDeleteGuard");

const samePath = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

// True when `candidate` is `target` itself or one of its ancestors.
const isAncestorOrSame = (candidate: string, target: string): boolean => {
  const rel = path.relative(candidate, target);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
};

const resolveTarget = (target: string | Buffer | URL): string => {
  if (typeof target === "string") return path.resolve(target);
  if (Buffer.isBuffer(target)) return path.resolve(target.toString());
  return path.resolve(fileURLToPath(target));
};

/**
 * Throws before a recursive delete that would destroy the repository itself:
 * the workspace root, its `.git`, the volume root, or any ancestor of the
 * workspace. Normal cleanup under a temp directory (including temp git repos)
 * stays allowed.
 */
export function assertSafeRecursiveDelete(target: string | Buffer | URL): void {
  if (typeof target === "string" && target.trim() === "") {
    throw new Error("Refusing a recursive delete with an empty path.");
  }

  const resolved = resolveTarget(target);

  if (samePath(resolved, path.parse(resolved).root)) {
    throw new Error(`Refusing a recursive delete of the volume root: ${resolved}`);
  }
  if (samePath(resolved, repoGitDir)) {
    throw new Error(`Refusing a recursive delete of the repository git metadata: ${resolved}`);
  }
  if (isAncestorOrSame(resolved, repoRoot)) {
    throw new Error(
      `Refusing a recursive delete of "${resolved}": it contains the repository at ${repoRoot}`,
    );
  }
}

export function isFsDeleteGuardInstalled(): boolean {
  return Boolean((globalThis as Record<PropertyKey, unknown>)[guardFlag]);
}

/**
 * Wraps the in-process recursive delete helpers so every test file imported
 * after this setup call goes through `assertSafeRecursiveDelete`. Shelled-out
 * deletes (`rm -rf`, `Remove-Item`) are out of scope for this guard.
 */
export function installFsDeleteGuard(): void {
  const globalStore = globalThis as Record<PropertyKey, unknown>;
  if (globalStore[guardFlag]) return;
  globalStore[guardFlag] = true;

  const originalRmSync = fs.rmSync;
  fs.rmSync = function guardedRmSync(target, options) {
    if (options?.recursive) assertSafeRecursiveDelete(target);
    return originalRmSync.call(fs, target, options);
  } as typeof fs.rmSync;

  const originalRm = fs.rm;
  fs.rm = async function guardedRm(target, options) {
    if (options?.recursive) assertSafeRecursiveDelete(target);
    return originalRm.call(fs, target, options);
  } as typeof fs.rm;
}
