import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { afterEach, describe, expect, it } from "vitest";
import { auditCoreColdStart } from "../src/core/runtime/coreColdStartAudit.js";
import {
  noteCoreAgentSessionTurn,
  writeCoreAgentSessionReceipt,
} from "../src/core/runtime/coreAgentSessionCheckpoint.js";

const require = createRequire(import.meta.url);
interface TestStatement {
  run(...params: unknown[]): unknown;
}
interface TestDatabase {
  exec(sql: string): void;
  query(sql: string): TestStatement;
  close(): void;
}
const { Database } = require("bun:sqlite") as { Database: new (file: string) => TestDatabase };

const CHAT_TURNS_DDL = `CREATE TABLE chat_turns (
  turn_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  workspace TEXT NOT NULL,
  client_mode TEXT NOT NULL,
  digest TEXT NOT NULL,
  message_json TEXT NOT NULL,
  state TEXT NOT NULL,
  error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  started_at INTEGER,
  finished_at INTEGER
);`;

const originalConfigDir = process.env.SUPERAGENT_CONFIG_DIR;
const dirs: string[] = [];
afterEach(() => {
  if (originalConfigDir === undefined) delete process.env.SUPERAGENT_CONFIG_DIR;
  else process.env.SUPERAGENT_CONFIG_DIR = originalConfigDir;
  for (const dir of dirs.splice(0)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 120 });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EBUSY" && code !== "EPERM" && code !== "ENOTEMPTY") throw error;
    }
  }
});

function stage(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sa-receipt-reconcile-"));
  dirs.push(root);
  process.env.SUPERAGENT_CONFIG_DIR = root;
  return root;
}

function withTurn(root: string, turnId: string, state: string): void {
  const db = new Database(path.join(root, "history.db"));
  try {
    db.exec("PRAGMA journal_mode=WAL;" + CHAT_TURNS_DDL);
    const now = Date.now();
    db.query(
      `INSERT INTO chat_turns
       (turn_id, session_id, workspace, client_mode, digest, message_json, state, error,
        created_at, updated_at, started_at, finished_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      turnId, "sess_receipt_fixture", "D:\\safe", "tline", "d".repeat(64),
      JSON.stringify([{ type: "text", text: "fixture" }]), state, null, now, now, null, null,
    );
  } finally {
    db.close();
  }
}

function stageReceipt(sessionId: string, turnId: string): void {
  writeCoreAgentSessionReceipt({
    sessionId, workspace: "D:\\safe", mode: "single", clientMode: "tline",
  });
  noteCoreAgentSessionTurn(sessionId, turnId);
}

describe("Cold-start session receipt reconciliation", () => {
  it("treats a receipt whose accepted turn is terminal as reconciled metadata", async () => {
    const root = stage();
    withTurn(root, "turn-completed-0101", "completed");
    stageReceipt("sess_passive_receipt_123", "turn-completed-0101");

    const report = await auditCoreColdStart(59750);
    expect(report.snapshot.persistedReceipts).toBe(1);
    expect(report.snapshot.receiptsWithAcceptedTurn).toBe(1);
    expect(report.snapshot.sessionReceiptsReconciled).toBe(true);
    expect(report.snapshot.externalEffectsReconciled).toBe(true);
    expect(report.assessment.decision).toBe("fresh_guard_allowed");
  });

  it("keeps a receipt whose accepted turn is still running unreconciled", async () => {
    const root = stage();
    withTurn(root, "turn-running-0101", "running");
    stageReceipt("sess_running_receipt_123", "turn-running-0101");

    const report = await auditCoreColdStart(59751);
    expect(report.snapshot.receiptsWithAcceptedTurn).toBe(1);
    expect(report.snapshot.sessionReceiptsReconciled).toBe(false);
    expect(report.assessment.decision).toBe("operator_review");
    expect(report.assessment.reasons).toContain("UNRESOLVED_CHAT_TURNS");
  });

  it("keeps a receipt whose accepted turn disappeared unreconciled", async () => {
    const root = stage();
    withTurn(root, "turn-completed-0102", "completed");
    stageReceipt("sess_missing_receipt_01", "turn-missing-00001");

    const report = await auditCoreColdStart(59752);
    expect(report.snapshot.ambiguousTurns).toBe(0);
    expect(report.snapshot.sessionReceiptsReconciled).toBe(false);
    expect(report.assessment.decision).toBe("operator_review");
    expect(report.assessment.reasons).toContain("SESSION_RECEIPTS_REQUIRE_RECONCILIATION");
  });
});
