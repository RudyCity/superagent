#!/usr/bin/env bun
/**
 * Prune superseded SuperAgent Tray release binaries.
 *
 * The tray keeps one immutable release per build under `<config>/bin/tray-releases/`.
 * Old releases accumulate (98 binaries / ~1.75 GB on one machine) but deleting the
 * wrong file breaks rollback or the tray that is currently running.
 *
 * Safety rules, all mandatory:
 *   - the active release digest from tray-release-state.json is always kept
 *   - the previous digest (rollback target) is always kept
 *   - the executable of the running tray (tray-lifecycle-owner.json) is always kept
 *   - the newest `--keep` files are always kept
 *   - a corrupted or unreadable release manifest aborts the run (fail closed)
 *   - dry run by default; nothing is deleted without --apply
 *
 * Usage:
 *   bun scripts/prune-tray-releases.ts              # dry run, keep 2 extra newest
 *   bun scripts/prune-tray-releases.ts --keep 1
 *   bun scripts/prune-tray-releases.ts --apply
 */
import fs from "node:fs";
import path from "node:path";
import { getRootConfigDir } from "../src/core/config/paths.js";

interface ReleaseState {
  activeDigest?: string;
  previousDigest?: string;
}

interface LifecycleOwner {
  pid?: number;
  executablePath?: string;
}

const PREFIX = "superagent-tray-";
const SUFFIX = ".exe";

function readJson<T>(file: string): T | null {
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > 64 * 1024) return null;
    return JSON.parse(fs.readFileSync(file, "utf8")) as T;
  } catch {
    return null;
  }
}

function parseArgs(argv: string[]): { apply: boolean; keep: number; dir?: string } {
  let apply = false;
  let keep = 2;
  let dir: string | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--apply") apply = true;
    else if (arg === "--dry-run") apply = false;
    else if (arg === "--keep") {
      const value = Number(argv[i + 1]);
      if (!Number.isInteger(value) || value < 0) throw new Error("--keep requires a non-negative integer");
      keep = value;
      i += 1;
    } else if (arg === "--dir") {
      dir = argv[i + 1];
      if (!dir) throw new Error("--dir requires a path");
      i += 1;
    } else if (arg === "--help" || arg === "-h") {
      console.log("Usage: bun scripts/prune-tray-releases.ts [--keep N] [--apply] [--dir PATH]");
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { apply, keep, dir };
}

function releaseName(digest: string): string {
  return `${PREFIX}${digest}${SUFFIX}`;
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code !== "ESRCH";
  }
}

function main(): number {
  const args = parseArgs(process.argv.slice(2));
  const configDir = getRootConfigDir();
  const releaseDir = args.dir ? path.resolve(args.dir) : path.join(configDir, "bin", "tray-releases");

  if (!fs.existsSync(releaseDir)) {
    console.log(`No tray release directory at ${releaseDir}; nothing to prune.`);
    return 0;
  }

  const state = readJson<ReleaseState>(path.join(configDir, "tray-release-state.json"));
  if (!state || typeof state.activeDigest !== "string" || !state.activeDigest) {
    console.error(`Refusing to prune: ${path.join(configDir, "tray-release-state.json")} is missing or unreadable.`);
    console.error("A corrupted manifest must never be treated as permission to delete tray releases.");
    return 1;
  }

  const owner = readJson<LifecycleOwner>(path.join(configDir, "tray-lifecycle-owner.json"));
  const ownerExecutable = typeof owner?.executablePath === "string"
    ? path.win32.basename(owner.executablePath.replace(/^\\\\\?\\/, ""))
    : null;

  let entries: { name: string; size: number; mtimeMs: number }[] = [];
  try {
    entries = fs
      .readdirSync(releaseDir)
      .filter((name) => name.toLowerCase().startsWith(PREFIX) && name.toLowerCase().endsWith(SUFFIX))
      .map((name) => {
        const full = path.join(releaseDir, name);
        const stat = fs.lstatSync(full);
        if (!stat.isFile() || stat.isSymbolicLink()) return null;
        return { name, size: stat.size, mtimeMs: stat.mtimeMs };
      })
      .filter((entry): entry is { name: string; size: number; mtimeMs: number } => entry !== null);
  } catch (error) {
    console.error(`Cannot read ${releaseDir}: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }

  entries.sort((a, b) => b.mtimeMs - a.mtimeMs);

  const protectedReasons = new Map<string, string>();
  protectedReasons.set(releaseName(state.activeDigest), "active release");
  if (typeof state.previousDigest === "string" && state.previousDigest) {
    protectedReasons.set(releaseName(state.previousDigest), "rollback target");
  }
  if (ownerExecutable && !protectedReasons.has(ownerExecutable)) {
    const ownerAlive = typeof owner?.pid === "number" && isProcessAlive(owner.pid);
    protectedReasons.set(ownerExecutable, ownerAlive ? "running tray" : "last tray owner (now inactive)");
  }
  entries.slice(0, args.keep).forEach((entry) => {
    if (!protectedReasons.has(entry.name)) protectedReasons.set(entry.name, `newest ${args.keep}`);
  });

  const kept: string[] = [];
  const candidates: { name: string; size: number }[] = [];
  for (const entry of entries) {
    if (protectedReasons.has(entry.name)) kept.push(`${entry.name} — ${protectedReasons.get(entry.name)}`);
    else candidates.push({ name: entry.name, size: entry.size });
  }

  const reclaimable = candidates.reduce((total, entry) => total + entry.size, 0);
  console.log(`Tray release directory: ${releaseDir}`);
  console.log(`Installed: ${entries.length} | kept: ${kept.length} | prunable: ${candidates.length} (${(reclaimable / 1024 / 1024).toFixed(1)} MB)`);
  for (const line of kept) console.log(`  KEEP  ${line}`);

  if (candidates.length === 0) {
    console.log("Nothing to prune.");
    return 0;
  }

  if (!args.apply) {
    for (const entry of candidates) console.log(`  WOULD DELETE  ${entry.name} (${(entry.size / 1024 / 1024).toFixed(1)} MB)`);
    console.log("\nDry run only. Re-run with --apply to delete these files.");
    return 0;
  }

  let deleted = 0;
  let freed = 0;
  const skipped: string[] = [];
  for (const entry of candidates) {
    const full = path.join(releaseDir, entry.name);
    try {
      fs.rmSync(full, { force: false });
      deleted += 1;
      freed += entry.size;
      console.log(`  DELETED  ${entry.name} (${(entry.size / 1024 / 1024).toFixed(1)} MB)`);
    } catch (error) {
      skipped.push(`${entry.name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  console.log(`\nDeleted ${deleted} file(s), freed ${(freed / 1024 / 1024).toFixed(1)} MB.`);
  if (skipped.length > 0) {
    console.log(`Skipped ${skipped.length} locked or unremovable file(s):`);
    for (const line of skipped) console.log(`  SKIP  ${line}`);
  }
  return 0;
}

try {
  process.exit(main());
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
