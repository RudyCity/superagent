import { getHistoryDb } from "../src/core/storage/historyCore.js";

/**
 * Summarize TurnLoop TURN_END journal events from chat_event_journal.
 *
 * Every loop iteration journals one turn_end event (see TurnLoop.journalTurnEnd):
 * { type:"turn_end", iteration, finishReason, toolCalls, decision, ts }.
 * This report answers "how do loops end, and which sessions stopped
 * incomplete?" with a distribution instead of grepping logs one incident
 * at a time.
 *
 * Usage: bun scripts/loop-journal-report.ts [limit]
 */

export interface TurnEndRow {
  session_id: string;
  event_json: string;
  created_at?: number;
}

export interface TurnEndSummary {
  total: number;
  byDecision: Record<string, number>;
  sessions: number;
  incompleteSessions: string[];
  preambleSessions: string[];
}

function parseTurnEnd(row: TurnEndRow): { sessionId: string; decision: string } | null {
  try {
    const parsed = JSON.parse(row.event_json);
    if (parsed?.type !== "turn_end" || typeof parsed.decision !== "string") return null;
    return { sessionId: row.session_id, decision: parsed.decision };
  } catch {
    return null;
  }
}

export function summarizeTurnEndEvents(rows: TurnEndRow[]): TurnEndSummary {
  const byDecision: Record<string, number> = {};
  const sessionSet = new Set<string>();
  const incomplete = new Set<string>();
  const preamble = new Set<string>();
  let total = 0;
  for (const row of rows) {
    const parsed = parseTurnEnd(row);
    if (!parsed) continue;
    total++;
    byDecision[parsed.decision] = (byDecision[parsed.decision] ?? 0) + 1;
    sessionSet.add(parsed.sessionId);
    if (parsed.decision.startsWith("failIncomplete:") || parsed.decision.startsWith("loopStop:")) {
      incomplete.add(parsed.sessionId);
    }
    if (parsed.decision === "continue:preamble") {
      preamble.add(parsed.sessionId);
    }
  }
  return {
    total,
    byDecision,
    sessions: sessionSet.size,
    incompleteSessions: [...incomplete].sort(),
    preambleSessions: [...preamble].sort(),
  };
}

export function readTurnEndRows(limit = 5000): TurnEndRow[] {
  const db = getHistoryDb();
  return db.prepare(
    "SELECT session_id, event_json, created_at FROM chat_event_journal WHERE event_json LIKE '%\"turn_end\"%' ORDER BY id DESC LIMIT ?",
  ).all(limit) as TurnEndRow[];
}

if (import.meta.main) {
  const limit = Number(process.argv[2]);
  const rows = readTurnEndRows(Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 5000);
  const summary = summarizeTurnEndEvents(rows);
  console.log(`TurnLoop journal report (last ${rows.length} turn_end events, ${summary.total} parsed, ${summary.sessions} sessions)`);
  console.log("");
  console.log("Decisions:");
  for (const [decision, count] of Object.entries(summary.byDecision).sort((a, b) => b[1] - a[1])) {
    console.log(`  ${count}\t${decision}`);
  }
  console.log("");
  console.log(`Sessions with preamble continuations (${summary.preambleSessions.length}): ${summary.preambleSessions.join(", ") || "none"}`);
  console.log(`Sessions that stopped incomplete (${summary.incompleteSessions.length}): ${summary.incompleteSessions.join(", ") || "none"}`);
}
