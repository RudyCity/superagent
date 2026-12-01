#!/usr/bin/env bun
/**
 * Read-only advisor replay for periodic auditing.
 *
 * Replays recorded agent steps from the local session history through the current
 * RealtimeAdvisor and compares the read-loop guard with the previous cumulative
 * counter (which only reset on a write tool). The database is opened read-only:
 * this script never writes to history.db, never touches a live session, and never
 * edits model-config.json.
 *
 * Usage:
 *   bun scripts/advisor-replay.ts
 *   bun scripts/advisor-replay.ts --limit 800 --mode all
 *   bun scripts/advisor-replay.ts --db "D:/backups/history.db" --json
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Database } from "bun:sqlite";
import { RealtimeAdvisor } from "../src/core/advisor.js";
import { extractReadTargets, READ_TOOLS, WRITE_TOOLS } from "../src/core/advisorHelpers.js";

type Mode = "single" | "multi" | "all";

interface Options {
  limit: number;
  dbPath: string;
  mode: Mode;
  json: boolean;
}

interface Totals {
  newReadWarn: number;
  newReadPause: number;
  oldReadWarn: number;
  oldReadPause: number;
  both: number;
  oldOnly: number;
  newOnly: number;
  cycleWarn: number;
  cyclePause: number;
  sameCallWarn: number;
  sameCallPause: number;
  transient: number;
  consecutive: number;
  other: number;
}

const DEFAULTS: Options = {
  limit: 400,
  dbPath: path.join(os.homedir(), ".superagent-r", "history.db"),
  mode: "single",
  json: false,
};

function parseArgs(argv: string[]): Options {
  const options: Options = { ...DEFAULTS };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--json") {
      options.json = true;
    } else if (arg === "--limit") {
      const value = Number.parseInt(argv[++i] ?? "", 10);
      if (!Number.isFinite(value) || value <= 0) throw new Error("--limit expects a positive integer");
      options.limit = value;
    } else if (arg === "--db") {
      const value = argv[++i];
      if (!value) throw new Error("--db expects a path");
      options.dbPath = path.resolve(value);
    } else if (arg === "--mode") {
      const value = argv[++i];
      if (value !== "single" && value !== "multi" && value !== "all") {
        throw new Error("--mode expects single, multi or all");
      }
      options.mode = value;
    } else if (arg === "--help" || arg === "-h") {
      console.log(`Advisor replay (read-only)

  --limit <n>   most recent sessions to replay (default ${DEFAULTS.limit})
  --mode <m>    single | multi | all (default ${DEFAULTS.mode})
  --db <path>   history database (default ${DEFAULTS.dbPath})
  --json        machine-readable output
`);
      process.exit(0);
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return options;
}

function modeFilter(mode: Mode): string {
  if (mode === "all") return "";
  return ` AND s.file_path LIKE '%\\${mode}\\%'`;
}

function ratePct(value: number, total: number): number {
  if (total === 0) return 0;
  return Number(((value / total) * 100).toFixed(1));
}

function main(): void {
  const options = parseArgs(process.argv.slice(2));
  if (!fs.existsSync(options.dbPath)) {
    throw new Error(`history database not found: ${options.dbPath}`);
  }

  const db = new Database(options.dbPath, { readonly: true });
  try {
    const sessions = db
      .query(
        `SELECT m.session_id AS id
           FROM messages m
           JOIN sessions s ON s.id = m.session_id
          WHERE m.tool_calls IS NOT NULL${modeFilter(options.mode)}
          GROUP BY m.session_id
          ORDER BY MAX(m.timestamp) DESC
          LIMIT ${options.limit}`
      )
      .all() as Array<{ id: string }>;

    const stepQuery = db.query(
      `SELECT tool_calls, tool_results
         FROM messages
        WHERE session_id = ? AND tool_calls IS NOT NULL
        ORDER BY sequence_order`
    );

    const totals: Totals = {
      newReadWarn: 0, newReadPause: 0, oldReadWarn: 0, oldReadPause: 0,
      both: 0, oldOnly: 0, newOnly: 0,
      cycleWarn: 0, cyclePause: 0, sameCallWarn: 0, sameCallPause: 0,
      transient: 0, consecutive: 0, other: 0,
    };
    let steps = 0;
    let parseFailures = 0;

    for (const session of sessions) {
      const rows = stepQuery.all(session.id) as Array<{ tool_calls: string; tool_results: string | null }>;
      const advisor = new RealtimeAdvisor({ enableLogging: false, enablePatternMemory: false });
      const oldCounts = new Map<string, number>();

      for (const row of rows) {
        let calls: Array<{ name: string; args?: Record<string, unknown> }>;
        let results: Array<{ name: string; result?: string; isError?: boolean }>;
        try {
          calls = JSON.parse(row.tool_calls);
          results = row.tool_results ? JSON.parse(row.tool_results) : [];
        } catch {
          parseFailures++;
          continue;
        }
        if (!Array.isArray(calls) || calls.length === 0) continue;
        steps++;

        let oldReadFlag = false;
        if (calls.some(call => WRITE_TOOLS.has(String(call.name).toLowerCase()))) {
          oldCounts.clear();
        } else {
          for (const call of calls as any[]) {
            if (!READ_TOOLS.has(String(call.name).toLowerCase())) continue;
            for (const target of extractReadTargets(call)) {
              const key = `${target.filePath.trim().toLowerCase()}::${target.rangeKey}`;
              const next = (oldCounts.get(key) ?? 0) + 1;
              oldCounts.set(key, next);
              if (!oldReadFlag && next >= 5) { totals.oldReadPause++; oldReadFlag = true; }
              else if (!oldReadFlag && next >= 3) { totals.oldReadWarn++; oldReadFlag = true; }
            }
          }
        }

        const verdict = advisor.evaluateStep(calls as any, results as any, "replay");
        const message = String(verdict.message ?? "");
        const newReadFlag =
          verdict.action !== "pass" &&
          (message.includes("unprogressed read loop") || /read '.+' .* times without making any edits/.test(message));

        if (newReadFlag) {
          if (message.includes("unprogressed read loop")) totals.newReadPause++;
          else totals.newReadWarn++;
        }

        if (oldReadFlag && newReadFlag) totals.both++;
        else if (oldReadFlag) totals.oldOnly++;
        else if (newReadFlag) totals.newOnly++;

        if (verdict.action === "pass") continue;
        if (message.includes("alternating loop repeating")) totals.cyclePause++;
        else if (message.includes("cycling between repeated tool actions")) totals.cycleWarn++;
        else if (message.includes("infinite loop of executing the same tool calls")) totals.sameCallPause++;
        else if (message.includes("executed the exact same tool calls")) totals.sameCallWarn++;
        else if (message.includes("TRANSIENT ERROR")) totals.transient++;
        else if (message.includes("consecutive tool execution errors")) totals.consecutive++;
        else if (!newReadFlag) totals.other++;
      }
    }

    const report = {
      database: options.dbPath,
      mode: options.mode,
      sessions: sessions.length,
      steps,
      parseFailures,
      readGuard: {
        oldEvents: totals.oldReadWarn + totals.oldReadPause,
        newEvents: totals.newReadWarn + totals.newReadPause,
        oldRatePct: ratePct(totals.oldReadWarn + totals.oldReadPause, steps),
        newRatePct: ratePct(totals.newReadWarn + totals.newReadPause, steps),
        agreement: { both: totals.both, oldOnly: totals.oldOnly, newOnly: totals.newOnly },
      },
      otherFlags: {
        cycleWarn: totals.cycleWarn,
        cyclePause: totals.cyclePause,
        sameCallWarn: totals.sameCallWarn,
        sameCallPause: totals.sameCallPause,
        transient: totals.transient,
        consecutive: totals.consecutive,
        other: totals.other,
      },
    };

    if (options.json) {
      console.log(JSON.stringify(report, null, 2));
      return;
    }

    const pad = (label: string, value: string | number) => `  ${label.padEnd(34)} ${value}`;
    console.log("Advisor replay (read-only)");
    console.log(pad("Database", options.dbPath));
    console.log(pad("Mode / sessions / steps", `${options.mode} / ${sessions.length} / ${steps}`));
    if (parseFailures > 0) console.log(pad("Skipped unparsable rows", parseFailures));
    console.log("");
    console.log("Read-loop guard");
    console.log(pad("Previous cumulative counter", `${report.readGuard.oldEvents} events (${report.readGuard.oldRatePct}% of steps)`));
    console.log(pad("Current step-window guard", `${report.readGuard.newEvents} events (${report.readGuard.newRatePct}% of steps)`));
    console.log(pad("Agreement", `both ${totals.both} / old-only ${totals.oldOnly} / new-only ${totals.newOnly}`));
    console.log("");
    console.log("Other flags raised by the current build");
    console.log(pad("Alternating cycle warn / pause", `${totals.cycleWarn} / ${totals.cyclePause}`));
    console.log(pad("Same-call loop warn / pause", `${totals.sameCallWarn} / ${totals.sameCallPause}`));
    console.log(pad("Consecutive errors", totals.consecutive));
    console.log(pad("Transient backoff", totals.transient));
    if (totals.other > 0) console.log(pad("Other", totals.other));
  } finally {
    db.close();
  }
}

try {
  main();
} catch (error) {
  console.error(`advisor-replay: ${(error as Error).message}`);
  process.exit(1);
}
