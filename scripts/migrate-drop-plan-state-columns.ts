#!/usr/bin/env bun
/**
 * Drop the legacy plan/task/walkthrough columns from `~/.superagent-r/history.db`.
 *
 * These columns stopped being read or written in 1.16.0 when the
 * plan, task-checklist and walkthrough subsystems were removed. New databases no
 * longer create them (1.16.1); this script removes them from databases created
 * before that schema change.
 *
 * Safe by default: prints the plan and exits. `--apply` refuses to drop any
 * column that still holds meaningful legacy data unless `--force` is passed, and
 * it writes a timestamped backup before the transactional DROP.
 *
 * Usage:
 *   bun scripts/migrate-drop-plan-state-columns.ts [--db <path>] [--apply] [--force] [--json]
 *
 * Exit codes: 0 ok / dry-run, 1 error, 2 refused because legacy data exists.
 */
import { Database } from "bun:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

type Target = { table: "sessions" | "checkpoints"; column: string };

const TARGETS: Target[] = [
  { table: "sessions", column: "plan_state" },
  { table: "checkpoints", column: "plan_state" },
  { table: "checkpoints", column: "plan_file_content" },
  { table: "checkpoints", column: "task_file_content" },
  { table: "checkpoints", column: "task_history_file_content" },
  { table: "checkpoints", column: "walkthrough_file_content" },
];

const MIN_SQLITE = "3.35.0"; // ALTER TABLE ... DROP COLUMN support

function parseArgs(argv: string[]) {
  const out = { db: "", apply: false, force: false, json: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--apply") out.apply = true;
    else if (arg === "--force") out.force = true;
    else if (arg === "--json") out.json = true;
    else if (arg === "--db") out.db = String(argv[++i] || "");
    else if (arg.startsWith("--db=")) out.db = arg.slice("--db=".length);
    else if (arg === "--help" || arg === "-h") {
      console.log("Usage: bun scripts/migrate-drop-plan-state-columns.ts [--db <path>] [--apply] [--force] [--json]");
      process.exit(0);
    } else {
      console.error(`Unknown argument: ${arg}`);
      process.exit(1);
    }
  }
  return out;
}

function tableColumns(db: Database, table: string): string[] {
  try {
    return (db.query(`PRAGMA table_info("${table}")`).all() as Array<{ name?: unknown }>)
      .map((row) => String(row.name ?? ""));
  } catch {
    return [];
  }
}

function legacyRows(db: Database, table: Target["table"], columns: string[]): number {
  if (columns.length === 0) return 0;
  const noState = columns.length === 1 && columns[0] === "plan_state";
  const predicates = noState
    ? [`plan_state IS NOT NULL AND plan_state NOT IN ('', 'IDLE')`]
    : [
        `(plan_state IS NOT NULL AND plan_state NOT IN ('', 'IDLE'))`,
        ...columns
          .filter((column) => column !== "plan_state")
          .map((column) => `(${column} IS NOT NULL AND length(${column}) > 0)`),
      ];
  try {
    const row = db.query(`SELECT COUNT(*) AS n FROM ${table} WHERE ${predicates.join(" OR ")}`).get() as { n?: number } | null;
    return Number(row?.n ?? 0);
  } catch {
    return 0;
  }
}

function versionAtLeast(actual: string, minimum: string): boolean {
  const parse = (value: string) => value.split(".").map((part) => Number.parseInt(part, 10) || 0);
  const [aMajor, aMinor, aPatch] = parse(actual);
  const [mMajor, mMinor, mPatch] = parse(minimum);
  if (aMajor !== mMajor) return aMajor > mMajor;
  if (aMinor !== mMinor) return aMinor > mMinor;
  return aPatch >= mPatch;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const dbPath = args.db
    ? path.resolve(args.db)
    : path.join(os.homedir(), ".superagent-r", "history.db");

  const report: Record<string, unknown> = { db: dbPath, apply: args.apply, force: args.force };
  if (!fs.existsSync(dbPath)) {
    console.error(`Database not found: ${dbPath}`);
    process.exit(1);
  }

  const db = new Database(dbPath, { readonly: !args.apply });
  try {
    const versionRow = db.query("SELECT sqlite_version() AS v").get() as { v?: string } | null;
    const version = String(versionRow?.v ?? "");
    report.sqliteVersion = version;
    if (!versionAtLeast(version, MIN_SQLITE)) {
      console.error(`SQLite ${version} does not support DROP COLUMN (need >= ${MIN_SQLITE}).`);
      process.exit(1);
    }

    const present = TARGETS.filter((target) => tableColumns(db, target.table).includes(target.column));
    report.present = present.map((target) => `${target.table}.${target.column}`);
    if (present.length === 0) {
      console.log(JSON.stringify({ ...report, status: "already-clean" }, null, 2));
      process.exit(0);
    }

    const sessionLegacy = legacyRows(db, "sessions", ["plan_state"]);
    const checkpointLegacy = legacyRows(db, "checkpoints", [
      "plan_state",
      "plan_file_content",
      "task_file_content",
      "task_history_file_content",
      "walkthrough_file_content",
    ]);
    report.legacy = { sessions: sessionLegacy, checkpoints: checkpointLegacy };

    console.log(JSON.stringify({ ...report, status: args.apply ? "applying" : "dry-run" }, null, 2));
    if (!args.apply) return;

    if ((sessionLegacy > 0 || checkpointLegacy > 0) && !args.force) {
      console.error("Refusing to drop columns that still hold legacy plan/task/walkthrough data. Re-run with --force only if that history is intentionally discarded.");
      process.exit(2);
    }

    try {
      db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    } catch {}
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const backup = `${dbPath}.pre-plan-column-drop-${stamp}.bak`;
    fs.copyFileSync(dbPath, backup);
    report.backup = backup;

    db.exec("BEGIN IMMEDIATE;");
    try {
      for (const target of present) {
        db.exec(`ALTER TABLE "${target.table}" DROP COLUMN "${target.column}";`);
      }
      db.exec("COMMIT;");
    } catch (error) {
      try {
        db.exec("ROLLBACK;");
      } catch {}
      throw error;
    }

    const integrity = db.query("PRAGMA integrity_check").get() as Record<string, unknown> | null;
    report.integrity = integrity;
    report.remaining = TARGETS.filter((target) => tableColumns(db, target.table).includes(target.column))
      .map((target) => `${target.table}.${target.column}`);
    console.log(JSON.stringify({ ...report, status: report.remaining && (report.remaining as string[]).length ? "partial" : "dropped" }, null, 2));
    if ((report.remaining as string[]).length > 0) process.exit(1);
  } finally {
    db.close();
  }
}

try {
  main();
} catch (error) {
  console.error(error instanceof Error ? error.stack || error.message : String(error));
  process.exit(1);
}
