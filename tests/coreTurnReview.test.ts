import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { afterEach, describe, expect, it } from "vitest";
import { auditCoreColdStart } from "../src/core/runtime/coreColdStartAudit.js";
import {
  auditCoreBlockers,
  autoResolveNeverStartedTurns,
  listBlockingTurns,
  resolveBlockedTurn,
} from "../src/core/runtime/coreTurnReview.js";

const require = createRequire(import.meta.url);
interface TestStatement {
  run(...params: unknown[]): { changes?: number };
  all(): unknown[];
  get(): unknown;
}
interface TestDatabase {
  exec(sql: string): void;
  query(sql: string): TestStatement;
  close(): void;
  [key: string]: unknown;
}
const { Database } = require("bun:sqlite") as { Database: new (file: string) => TestDatabase };

const CHAT_TURNS_DDL = `CREATE TABLE chat_turns (
  turn_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  workspace TEXT NOT NULL,
  client_mode TEXT NOT NULL,
  digest TEXT NOT NULL,
  message_json TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('accepted','queued','recoverable','running','completed','failed','cancelled','interrupted')),
  error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  started_at INTEGER,
  finished_at INTEGER
);`;

interface SeedTurn {
  id: string;
  state: string;
  text?: string;
  startedAt?: number | null;
  finishedAt?: number | null;
  error?: string | null;
}

function seed(db: TestDatabase, turn: SeedTurn): void {
  const now = Date.now();
  const message = JSON.stringify([{ type: "text", text: turn.text ?? "hello" }]);
  db.query(
    `INSERT INTO chat_turns
     (turn_id, session_id, workspace, client_mode, digest, message_json, state, error,
      created_at, updated_at, started_at, finished_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    turn.id,
    "sess_review_1",
    "D:\\work\\demo",
    "tline",
    crypto.createHash("sha256").update(message).digest("hex"),
    message,
    turn.state,
    turn.error ?? null,
    now,
    now,
    turn.startedAt ?? null,
    turn.finishedAt ?? null,
  );
}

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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sa-turn-review-"));
  dirs.push(root);
  process.env.SUPERAGENT_CONFIG_DIR = root;
  return root;
}

function withDb(root: string, write: (db: TestDatabase) => void): void {
  const db = new Database(path.join(root, "history.db"));
  try {
    db.exec("PRAGMA journal_mode=WAL;" + CHAT_TURNS_DDL);
    write(db);
  } finally {
    db.close();
  }
}

describe("Core boot operator review", () => {
  it("lists only unresolved turns and marks never-started ones auto-curable", () => {
    const root = stage();
    withDb(root, (db) => {
      seed(db, { id: "turn-completed-0001", state: "completed" });
      seed(db, {
        id: "turn-interrupted-01", state: "interrupted", text: "ada cdp delgte kah?",
        error: "Core restarted before a terminal result", finishedAt: Date.now(),
      });
      seed(db, { id: "turn-recoverable-01", state: "recoverable", text: "?///" });
      seed(db, { id: "turn-running-00001", state: "running", startedAt: Date.now() });
    });

    const turns = listBlockingTurns();
    expect(turns.map((turn) => turn.state)).toEqual(["interrupted", "recoverable", "running"]);
    const recoverable = turns.find((turn) => turn.state === "recoverable");
    expect(recoverable?.autoResolvable).toBe(true);
    expect(recoverable?.preview).toBe("?///");
    expect(turns.find((turn) => turn.state === "interrupted")?.autoResolvable).toBe(false);
    expect(turns.find((turn) => turn.state === "running")?.autoResolvable).toBe(false);
  });

  it("refuses resolution without confirmation or for a live turn", () => {
    const root = stage();
    withDb(root, (db) => {
      seed(db, { id: "turn-interrupted-02", state: "interrupted" });
      seed(db, { id: "turn-running-00002", state: "running", startedAt: Date.now() });
    });

    expect(() => resolveBlockedTurn({
      turnId: "turn-interrupted-02", as: "failed", reason: "reviewed", confirm: false,
    })).toThrow(/CONFIRM_REQUIRED/);
    expect(() => resolveBlockedTurn({
      turnId: "turn-running-00002", as: "failed", reason: "reviewed", confirm: true,
    })).toThrow(/STATE_NOT_REVIEWABLE/);
    expect(() => resolveBlockedTurn({
      turnId: "turn-missing-00001", as: "failed", reason: "reviewed", confirm: true,
    })).toThrow(/NOT_FOUND/);

    expect(listBlockingTurns().map((turn) => turn.state)).toContain("interrupted");
    expect(listBlockingTurns().map((turn) => turn.state)).toContain("running");
  });

  it("backs up, audits, clears the blocker and never replays the turn", async () => {
    const root = stage();
    const port = 59731;
    withDb(root, (db) => seed(db, {
      id: "turn-interrupted-03", state: "interrupted",
      text: "operator must never receive this twice", error: "Core restarted",
    }));

    const before = await auditCoreColdStart(port);
    expect(before.snapshot.ambiguousTurns).toBe(1);
    expect(before.assessment.decision).toBe("operator_review");

    const receipt = resolveBlockedTurn({
      turnId: "turn-interrupted-03",
      as: "failed",
      reason: "operator reviewed: no tool effects observed",
      confirm: true,
    });
    expect(receipt.previousState).toBe("interrupted");
    expect(receipt.newState).toBe("failed");
    expect(receipt.remainingUnresolvedTurns).toBe(0);
    expect(fs.existsSync(receipt.backupFile)).toBe(true);
    const backup = fs.readFileSync(receipt.backupFile, "utf8");
    expect(backup).toContain('"previousState": "interrupted"');
    expect(backup).not.toContain("operator must never receive this twice");
    expect(fs.readFileSync(receipt.auditLog, "utf8")).toContain('"action":"resolve_chat_turn"');

    const after = await auditCoreColdStart(port);
    expect(after.snapshot.ambiguousTurns).toBe(0);
    expect(after.assessment.decision).not.toBe("operator_review");

    expect(() => resolveBlockedTurn({
      turnId: "turn-interrupted-03", as: "cancelled", reason: "again", confirm: true,
    })).toThrow(/STATE_NOT_REVIEWABLE/);
  });

  it("auto-cure closes only recoverable turns that never started", () => {
    const root = stage();
    withDb(root, (db) => {
      seed(db, { id: "turn-autocure-0001", state: "recoverable" });
      seed(db, { id: "turn-recoverable-run", state: "recoverable", startedAt: Date.now() });
      seed(db, { id: "turn-interrupted-04", state: "interrupted" });
      seed(db, { id: "turn-running-00004", state: "running", startedAt: Date.now() });
    });

    const cured = autoResolveNeverStartedTurns();
    expect(cured.resolved).toEqual(["turn-autocure-0001"]);
    expect(cured.failures).toEqual([]);

    const remaining = Object.fromEntries(listBlockingTurns().map((turn) => [turn.turnId, turn.state]));
    expect(remaining["turn-autocure-0001"]).toBeUndefined();
    expect(remaining["turn-recoverable-run"]).toBe("recoverable");
    expect(remaining["turn-interrupted-04"]).toBe("interrupted");
    expect(remaining["turn-running-00004"]).toBe("running");
    expect(autoResolveNeverStartedTurns().resolved).toEqual([]);
  });

  it("writes an append-only audit receipt without copying the chat payload", () => {
    const root = stage();
    withDb(root, (db) => {
      seed(db, { id: "turn-audit-0001", state: "interrupted", text: "private payload alpha" });
      seed(db, { id: "turn-audit-0002", state: "interrupted", text: "private payload beta" });
    });

    const first = resolveBlockedTurn({
      turnId: "turn-audit-0001", as: "failed", reason: "reviewed one", confirm: true,
    });
    const second = resolveBlockedTurn({
      turnId: "turn-audit-0002", as: "cancelled", reason: "reviewed two", confirm: true,
    });

    const raw = fs.readFileSync(second.auditLog, "utf8");
    expect(raw).not.toContain("private payload alpha");
    expect(raw).not.toContain("private payload beta");

    const lines = raw.trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatchObject({
      version: 1,
      action: "resolve_chat_turn",
      turnId: "turn-audit-0001",
      previousState: "interrupted",
      newState: "failed",
      reason: "reviewed one",
      operator: "local-operator-cli",
    });
    expect(lines[1]).toMatchObject({ turnId: "turn-audit-0002", newState: "cancelled" });
    expect(typeof lines[0].reviewedAt).toBe("number");
    expect(lines[0].messageDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(first.backupFile).not.toBe(second.backupFile);
  });

  it("reports the blocker without writing recovery evidence", async () => {
    const root = stage();
    withDb(root, (db) => seed(db, {
      id: "turn-interrupted-05", state: "interrupted", text: "ada cdp delgte kah?",
    }));

    const report = await auditCoreBlockers(59732);
    expect(report.decision).toBe("operator_review");
    expect(report.reasons).toContain("UNRESOLVED_CHAT_TURNS");
    expect(report.automaticToolReplay).toBe(false);
    expect(report.note).toBe("READ_ONLY_NO_REPLAY_NO_FILE_CLEANUP");
    expect(report.turns[0].preview).toBe("ada cdp delgte kah?");
    expect(fs.existsSync(path.join(root, "recovery-evidence"))).toBe(false);
    expect(fs.existsSync(path.join(root, "core-review-audit.jsonl"))).toBe(false);
  });
});
