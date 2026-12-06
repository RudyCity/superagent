#!/usr/bin/env bun
/**
 * test-affected.ts — run only the tests related to changed files.
 *
 * The full suite takes ~7 minutes. After a two-file change that is a poor use
 * of time, and it discourages running tests at all. This script maps changed
 * source files to the test files that reference them, so verification stays
 * fast without silently skipping coverage.
 *
 * Usage:
 *   bun scripts/test-affected.ts                 # vs HEAD (unstaged + staged)
 *   bun scripts/test-affected.ts --base main     # vs a branch
 *   bun scripts/test-affected.ts --dry-run       # print the selection only
 *   bun scripts/test-affected.ts --fallback-all  # run everything if no match
 *
 * Exit codes: 0 = tests passed (or nothing to run), 1 = tests failed.
 */

import { execFileSync, spawnSync } from "child_process";
import fs from "fs";
import path from "path";

const ROOT = process.cwd();
const TESTS_DIR = path.join(ROOT, "tests");

interface Options {
  base: string;
  dryRun: boolean;
  fallbackAll: boolean;
}

function parseArgs(argv: string[]): Options {
  const opts: Options = { base: "HEAD", dryRun: false, fallbackAll: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--base") opts.base = argv[++i] || "HEAD";
    else if (arg === "--dry-run") opts.dryRun = true;
    else if (arg === "--fallback-all") opts.fallbackAll = true;
  }
  return opts;
}

function git(args: string[]): string {
  try {
    return execFileSync("git", args, { cwd: ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  } catch {
    return "";
  }
}

/** Changed files vs the base ref, including staged and unstaged edits. */
function changedFiles(base: string): string[] {
  const out = new Set<string>();
  const collect = (raw: string) => {
    for (const line of raw.split(/\r?\n/)) {
      const file = line.trim();
      if (file) out.add(file.replace(/\\/g, "/"));
    }
  };
  // Committed diff against base.
  collect(git(["diff", "--name-only", base]));
  // Staged and unstaged working-tree changes.
  collect(git(["diff", "--name-only"]));
  collect(git(["diff", "--name-only", "--cached"]));
  // Untracked files.
  collect(git(["ls-files", "--others", "--exclude-standard"]));
  return [...out];
}

function listTestFiles(): string[] {
  if (!fs.existsSync(TESTS_DIR)) return [];
  return fs
    .readdirSync(TESTS_DIR, { withFileTypes: true })
    .filter((e) => e.isFile() && /\.test\.tsx?$/.test(e.name))
    .map((e) => `tests/${e.name}`);
}

/**
 * Build the import specifiers a test would use to reach a changed module.
 *
 * Matching on the bare stem is far too loose (`permissions` appears in dozens of
 * unrelated tests), so we match the actual specifier forms instead:
 *   src/core/tools/ansi.ts -> ansi.js, tools/ansi.js, core/tools/ansi.js, src/core/tools/ansi.js
 */
function importSpecifiers(file: string): string[] {
  const normalized = file.replace(/\\/g, "/");
  const withoutExt = normalized.replace(/\.(?:ts|tsx|js|jsx|mjs|cjs)$/, "");
  const specs = new Set<string>();

  // Every trailing path segment combination, with and without the .js suffix
  // that ESM TypeScript imports use. The bare basename is deliberately NOT
  // included: `"permissions"` matches unrelated string literals and inflates
  // the selection. A real import always carries at least one path separator.
  const parts = withoutExt.split("/");
  for (let i = 0; i < parts.length; i++) {
    const suffix = parts.slice(i).join("/");
    if (!suffix.includes("/")) continue;
    specs.add(suffix);
    specs.add(`${suffix}.js`);
  }
  return [...specs];
}

/**
 * A test is related when it imports the changed module. Changed test files
 * always run themselves.
 */
function relatedTests(changed: string[], tests: string[]): string[] {
  const specifiers = new Set<string>();
  const direct = new Set<string>();

  for (const file of changed) {
    if (/\.test\.tsx?$/.test(file)) {
      direct.add(file.replace(/\\/g, "/"));
      continue;
    }
    if (!/\.(?:ts|tsx|js|jsx|mjs|cjs)$/.test(file)) continue;
    for (const spec of importSpecifiers(file)) specifiers.add(spec);
  }

  const selected = new Set<string>();
  for (const test of tests) {
    if (direct.has(test)) {
      selected.add(test);
      continue;
    }
    let content = "";
    try {
      content = fs.readFileSync(path.join(ROOT, test), "utf8");
    } catch {
      continue;
    }
    for (const spec of specifiers) {
      // Require a quote or slash boundary so `ansi` does not match `ansiHtml`.
      const re = new RegExp(`["'/]${escapeRegExp(spec)}["']`);
      if (re.test(content)) {
        selected.add(test);
        break;
      }
    }
  }
  return [...selected].sort();
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function main(): number {
  const opts = parseArgs(process.argv.slice(2));
  const changed = changedFiles(opts.base);

  if (changed.length === 0) {
    console.log("No changed files detected; nothing to run.");
    return 0;
  }

  console.log(`Changed files (${changed.length}):`);
  for (const f of changed) console.log(`  ${f}`);

  const tests = listTestFiles();
  const selected = relatedTests(changed, tests);

  if (selected.length === 0) {
    console.log("\nNo related tests found.");
    if (!opts.fallbackAll) {
      console.log("Re-run with --fallback-all to execute the full suite.");
      return 0;
    }
    console.log("Falling back to the full suite.");
    return runTests([]);
  }

  console.log(`\nSelected ${selected.length} related test file(s):`);
  for (const t of selected) console.log(`  ${t}`);

  if (opts.dryRun) return 0;
  return runTests(selected);
}

function runTests(files: string[]): number {
  const args = files.length > 0 ? ["--bun", "x", "vitest", "run", ...files] : ["--bun", "x", "vitest", "run"];
  console.log(`\n$ bun ${args.join(" ")}\n`);
  const res = spawnSync("bun", args, { cwd: ROOT, stdio: "inherit" });
  return res.status ?? 1;
}

process.exit(main());
