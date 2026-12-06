// Project runtime detection for the RUNTIME prompt block.
//
// Superagent itself runs on Bun, but the *workspace* may be a Node project, a
// Bun project, or a pnpm/yarn workspace. Guessing wrong is expensive: running
// `npx vitest` in a Bun project produces a wall of false failures
// (`Bun is not defined`, `Cannot find module 'bun:sqlite'`) that look exactly
// like real regressions. Detecting the runner up front removes that trap.

import fs from "fs";
import path from "path";

export interface ProjectRuntimeInfo {
  /** Human-readable runtime label, e.g. "bun" or "node". */
  runtime: string;
  /** Package manager inferred from the lockfile, if any. */
  packageManager?: string;
  /** Suggested command prefix for running project scripts. */
  scriptRunner: string;
  /** Suggested command for running the test suite, when detectable. */
  testCommand?: string;
}

function exists(dir: string, name: string): boolean {
  try {
    return fs.existsSync(path.join(dir, name));
  } catch {
    return false;
  }
}

function readJson(file: string): any {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

/**
 * Inspect a workspace directory and report how its scripts should be run.
 * Returns null when the directory has no package.json (nothing to infer).
 */
export function detectProjectRuntime(workspaceDir: string): ProjectRuntimeInfo | null {
  if (!workspaceDir) return null;
  const pkgPath = path.join(workspaceDir, "package.json");
  if (!exists(workspaceDir, "package.json")) return null;

  const pkg = readJson(pkgPath) || {};
  const declaredManager: string | undefined =
    typeof pkg.packageManager === "string" ? pkg.packageManager.split("@")[0] : undefined;

  // Lockfile is the strongest signal; packageManager field is next.
  let packageManager = declaredManager;
  if (exists(workspaceDir, "bun.lock") || exists(workspaceDir, "bun.lockb")) packageManager = "bun";
  else if (exists(workspaceDir, "pnpm-lock.yaml")) packageManager = "pnpm";
  else if (exists(workspaceDir, "yarn.lock")) packageManager = "yarn";
  else if (exists(workspaceDir, "package-lock.json")) packageManager = "npm";

  // A Bun lockfile or a bun engine requirement means scripts must run on Bun.
  const engines = pkg.engines && typeof pkg.engines === "object" ? pkg.engines : {};
  const requiresBun = packageManager === "bun" || typeof engines.bun === "string";
  const runtime = requiresBun ? "bun" : "node";

  const scriptRunner = requiresBun ? "bun run" : packageManager === "pnpm" ? "pnpm run" : packageManager === "yarn" ? "yarn" : "npm run";

  // Prefer the project's own test script; it already encodes the right runner.
  const scripts = pkg.scripts && typeof pkg.scripts === "object" ? pkg.scripts : {};
  let testCommand: string | undefined;
  if (typeof scripts.test === "string") {
    testCommand = `${scriptRunner} test`;
  }

  return { runtime, packageManager, scriptRunner, testCommand };
}

/**
 * Render the runtime hint appended to the RUNTIME prompt block.
 * Returns an empty string when nothing could be detected.
 */
export function formatProjectRuntimeHint(workspaceDir: string): string {
  const info = detectProjectRuntime(workspaceDir);
  if (!info) return "";
  const parts = [`Project runtime: ${info.runtime}`];
  if (info.packageManager) parts.push(`package manager: ${info.packageManager}`);
  if (info.testCommand) parts.push(`tests: \`${info.testCommand}\``);
  return parts.join(" | ");
}
