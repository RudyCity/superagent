import fs from "node:fs";
import path from "node:path";

/**
 * Lexical path comparison is not enough on Windows: junctions, symlinks, 8.3
 * short names and differently-cased drives all resolve to the same directory.
 * `canonicalizePath` resolves the deepest existing ancestor with the native
 * realpath implementation and re-appends the missing tail, so a delete target
 * that does not exist yet is still compared against its real location.
 */
export function canonicalizePath(target: string): string {
  const resolved = path.resolve(target);
  let current = resolved;
  const missing: string[] = [];
  for (;;) {
    try {
      const real = fs.realpathSync.native(current);
      return path.resolve(real, ...missing);
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return resolved;
      missing.unshift(path.basename(current));
      current = parent;
    }
  }
}

export function isSamePath(a: string, b: string): boolean {
  return process.platform === "win32"
    ? a.toLowerCase() === b.toLowerCase()
    : a === b;
}

/** True when `candidate` is `target` itself or one of its ancestors. */
export function isAncestorOrSame(candidate: string, target: string): boolean {
  const rel = path.relative(candidate, target);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/** Resolve the git directory behind a repository root (directory or worktree pointer). */
export function resolveGitDirectory(repoRoot: string): string | undefined {
  const pointer = path.join(repoRoot, ".git");
  try {
    const stat = fs.statSync(pointer);
    if (stat.isDirectory()) return canonicalizePath(pointer);
    if (!stat.isFile()) return undefined;
    const match = /^gitdir:\s*(.+)$/im.exec(fs.readFileSync(pointer, "utf8"));
    if (!match) return undefined;
    return canonicalizePath(path.resolve(repoRoot, match[1].trim()));
  } catch {
    return undefined;
  }
}

/** The shared object store a linked worktree points at, when one exists. */
export function resolveGitCommonDirectory(gitDir: string | undefined): string | undefined {
  if (!gitDir) return undefined;
  try {
    const common = fs.readFileSync(path.join(gitDir, "commondir"), "utf8").trim();
    return common ? canonicalizePath(path.resolve(gitDir, common)) : gitDir;
  } catch {
    return gitDir;
  }
}
