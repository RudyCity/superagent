import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";

/**
 * The retirement removed exported toolsets (e.g. `masterToolset`) from `src/`,
 * and `scripts/**` was not typechecked by any tsconfig, so two CI scripts kept
 * importing the deleted symbols and would crash at import time. This guard
 * checks every relative `src/` import a script makes against the exports the
 * target module actually declares, so a stale script fails here instead of in
 * a release job.
 */

const repoRoot = process.cwd();

function listScriptFiles(dir: string, acc: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) listScriptFiles(full, acc);
    else if (entry.isFile() && /\.(ts|mts)$/.test(entry.name)) acc.push(full);
  }
  return acc;
}

function exportedNames(file: string): Set<string> | null {
  const text = fs.readFileSync(file, "utf8");
  // A star re-export can expose anything; such modules are skipped rather
  // than reported with a false positive.
  if (/(^|\n)\s*export\s+\*\s+from\s+/.test(text)) return null;
  const names = new Set<string>();
  const patterns = [
    /export\s+(?:declare\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/g,
    /export\s+(?:declare\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/g,
    /export\s+(?:declare\s+)?const\s+([A-Za-z_$][\w$]*)/g,
    /export\s+(?:declare\s+)?let\s+([A-Za-z_$][\w$]*)/g,
    /export\s+(?:declare\s+)?var\s+([A-Za-z_$][\w$]*)/g,
    /export\s+(?:declare\s+)?interface\s+([A-Za-z_$][\w$]*)/g,
    /export\s+(?:declare\s+)?type\s+([A-Za-z_$][\w$]*)/g,
    /export\s+(?:declare\s+)?enum\s+([A-Za-z_$][\w$]*)/g,
  ];
  for (const pattern of patterns) {
    for (const match of text.matchAll(pattern)) names.add(match[1]);
  }
  // export { a, b as c } — record the *public* name (the alias when present).
  for (const match of text.matchAll(/export\s*\{([^}]+)\}/g)) {
    for (const clause of match[1].split(",")) {
      const part = clause.trim().replace(/^type\s+/, "");
      if (!part) continue;
      const alias = part.split(/\s+as\s+/);
      names.add((alias[1] ?? alias[0]).trim());
    }
  }
  return names;
}

function resolveTarget(fromFile: string, specifier: string): string | null {
  const base = path.resolve(path.dirname(fromFile), specifier);
  const candidates = [
    base.replace(/\.js$/, ".ts"),
    base.replace(/\.js$/, ".tsx"),
    path.join(base.replace(/\.js$/, ""), "index.ts"),
    base,
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
  }
  return null;
}

describe("scripts/ import parity with src/", () => {
  it("only imports names that the target src module actually exports", () => {
    const problems: string[] = [];
    const scripts = listScriptFiles(path.join(repoRoot, "scripts"));
    let checkedImports = 0;

    for (const script of scripts) {
      const text = fs.readFileSync(script, "utf8");
      const importRe = /import\s*(?:type\s*)?\{([^}]+)\}\s*from\s*["'](\.\.\/(?:\.\.\/)?src\/[^"']+)["']/g;
      for (const match of text.matchAll(importRe)) {
        checkedImports++;
        const specifier = match[2];
        const target = resolveTarget(script, specifier);
        if (!target) {
          problems.push(`${path.relative(repoRoot, script)}: cannot resolve ${specifier}`);
          continue;
        }
        const names = exportedNames(target);
        if (!names) continue; // star re-export: cannot verify cheaply
        for (const clause of match[1].split(",")) {
          const imported = clause.trim().replace(/^type\s+/, "").split(/\s+as\s+/)[0].trim();
          if (!imported) continue;
          if (!names.has(imported)) {
            problems.push(
              `${path.relative(repoRoot, script)}: imports "${imported}" from ${specifier}, `
              + `but ${path.relative(repoRoot, target)} does not export it`
            );
          }
        }
      }
    }

    // The guard is only meaningful if it actually inspected imports.
    expect(checkedImports).toBeGreaterThan(10);
    expect(problems).toEqual([]);
  });
});
