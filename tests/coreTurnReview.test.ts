import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { afterEach, describe, expect, it } from "vitest";
import { auditCoreColdStart } from "../src/core/runtime/coreColdStartAudit.js";
import {
  auditCoreBlockers,
  autoReconcileColdBootTurns,
  autoResolveNeverStartedTurns,
  listBlockingTurns,
  reclaimOrphanedRunningTurn,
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

describe("Orphaned running turn reclaim", () => {
  it("requires confirmation and refuses a turn that is not running", async () => {
    const root = stage();
    withDb(root, (db) => {
      seed(db, { id: "turn-running-reclaim1", state: "running", startedAt: Date.now() });
      seed(db, { id: "turn-interrupted-06", state: "interrupted" });
    });

    await expect(reclaimOrphanedRunningTurn({
      turnId: "turn-running-reclaim1", port: 59740, reason: "no owner", confirm: false,
    })).rejects.toThrow(/CONFIRM_REQUIRED/);
    await expect(reclaimOrphanedRunningTurn({
      turnId: "turn-interrupted-06", port: 59740, reason: "already terminal", confirm: true,
    })).rejects.toThrow(/STATE_NOT_RECLAIMABLE/);
    await expect(reclaimOrphanedRunningTurn({
      turnId: "turn-running-reclaim1", port: 0, reason: "bad port", confirm: true,
    })).rejects.toThrow(/INVALID_PORT/);

    expect(listBlockingTurns().find((turn) => turn.turnId === "turn-running-reclaim1")?.state)
      .toBe("running");
  });

  it("returns an orphan to interrupted with owner evidence, then the review path accepts it", async () => {
    const root = stage();
    withDb(root, (db) => seed(db, {
      id: "turn-running-reclaim2", state: "running", startedAt: Date.now(), text: "private payload gamma",
    }));

    const receipt = await reclaimOrphanedRunningTurn({
      turnId: "turn-running-reclaim2", port: 59741,
      reason: "no verified owner: all checkpoint workers dead", confirm: true,
    });
    expect(receipt.previousState).toBe("running");
    expect(receipt.newState).toBe("interrupted");
    expect(receipt.ownerEvidence.ownerOnline).toBe(false);
    expect(receipt.ownerEvidence.workers).not.toBe("verified_alive");
    expect(fs.existsSync(receipt.backupFile)).toBe(true);

    const backup = fs.readFileSync(receipt.backupFile, "utf8");
    expect(backup).toContain('"kind": "core-turn-reclaim"');
    expect(backup).toContain('"previousState": "running"');
    expect(backup).not.toContain("private payload gamma");

    const audit = fs.readFileSync(receipt.auditLog, "utf8");
    expect(audit).toContain('"action":"reclaim_orphan_turn"');
    expect(audit).not.toContain("private payload gamma");

    // Reclaim never fabricates a terminal result: it stays ambiguous until reviewed.
    const blocked = listBlockingTurns().find((turn) => turn.turnId === "turn-running-reclaim2");
    expect(blocked?.state).toBe("interrupted");
    await expect(reclaimOrphanedRunningTurn({
      turnId: "turn-running-reclaim2", port: 59741, reason: "again", confirm: true,
    })).rejects.toThrow(/STATE_NOT_RECLAIMABLE/);

    const resolved = resolveBlockedTurn({
      turnId: "turn-running-reclaim2", as: "cancelled", reason: "reviewed after reclaim", confirm: true,
    });
    expect(resolved.previousState).toBe("interrupted");
    expect(resolved.remainingUnresolvedTurns).toBe(0);
  });

  it("reclaims never-started accepted and queued orphans but refuses terminal states", async () => {
    const root = stage();
    withDb(root, (db) => {
      seed(db, { id: "turn-accepted-0001", state: "accepted", text: "non text payload" });
      seed(db, { id: "turn-queued-00001", state: "queued" });
      seed(db, { id: "turn-completed-02", state: "completed" });
    });

    await expect(reclaimOrphanedRunningTurn({
      turnId: "turn-completed-02", port: 59743, reason: "already terminal", confirm: true,
    })).rejects.toThrow(/STATE_NOT_RECLAIMABLE/);

    const accepted = await reclaimOrphanedRunningTurn({
      turnId: "turn-accepted-0001", port: 59743,
      reason: "no owner alive: accepted turn never started", confirm: true,
    });
    expect(accepted.previousState).toBe("accepted");
    expect(accepted.newState).toBe("interrupted");
    expect(accepted.ownerEvidence.ownerOnline).toBe(false);
    expect(fs.readFileSync(accepted.backupFile, "utf8"))
      .toContain('"previousState": "accepted"');
    const audit = fs.readFileSync(accepted.auditLog, "utf8");
    expect(audit).toContain('"action":"reclaim_orphan_turn"');
    expect(audit).toContain('"previousState":"accepted"');
    expect(audit).not.toContain("non text payload");

    const queued = await reclaimOrphanedRunningTurn({
      turnId: "turn-queued-00001", port: 59743,
      reason: "no owner alive: queued turn never started", confirm: true,
    });
    expect(queued.previousState).toBe("queued");

    const blocked = Object.fromEntries(
      listBlockingTurns().map((turn) => [turn.turnId, turn.state]),
    );
    expect(blocked["turn-accepted-0001"]).toBe("interrupted");
    expect(blocked["turn-queued-00001"]).toBe("interrupted");

    // Reclaim still never fabricates a terminal result: review closes it.
    const resolved = resolveBlockedTurn({
      turnId: "turn-accepted-0001", as: "cancelled",
      reason: "reviewed after reclaim", confirm: true,
    });
    expect(resolved.previousState).toBe("interrupted");
  });

  it("auto-reconciles dead orphaned turns on cold boot with backups and unblocks startup", async () => {
    const root = stage();
    const port = 59744;
    withDb(root, (db) => {
      seed(db, { id: "turn-auto-recov-1", state: "recoverable", startedAt: null });
      seed(db, { id: "turn-auto-run-001", state: "running", startedAt: Date.now() - 60_000 });
      seed(db, { id: "turn-auto-acc-001", state: "accepted" });
      seed(db, { id: "turn-auto-que-001", state: "queued" });
      seed(db, { id: "turn-auto-int-001", state: "interrupted", startedAt: Date.now() - 60_000 });
    });

    const result = await autoReconcileColdBootTurns(port);
    expect(result.skippedReason).toBeUndefined();
    expect(result.failures).toEqual([]);
    expect(result.resolved.sort()).toEqual([
      "turn-auto-acc-001",
      "turn-auto-int-001",
      "turn-auto-que-001",
      "turn-auto-recov-1",
      "turn-auto-run-001",
    ]);
    expect(listBlockingTurns()).toEqual([]);

    const after = await auditCoreColdStart(port);
    expect(after.snapshot.ambiguousTurns).toBe(0);
    expect(after.assessment.decision).toBe("fresh_guard_allowed");
    expect(after.assessment.automaticToolReplay).toBe(false);

    const db = new Database(path.join(root, "history.db"));
    try {
      const states = Object.fromEntries(
        (db.query("SELECT turn_id, state FROM chat_turns").all() as Array<{ turn_id: string; state: string }>)
          .map((row) => [row.turn_id, row.state]),
      );
      expect(states["turn-auto-recov-1"]).toBe("cancelled");
      expect(states["turn-auto-run-001"]).toBe("failed");
      expect(states["turn-auto-acc-001"]).toBe("failed");
      expect(states["turn-auto-que-001"]).toBe("failed");
      expect(states["turn-auto-int-001"]).toBe("failed");
    } finally {
      db.close();
    }
    expect(result.backupRoot).not.toBeNull();
    const auditFile = path.join(root, "core-review-audit.jsonl");
    expect(fs.readFileSync(auditFile, "utf8")).toContain('"action":"auto_reconcile_cold_boot"');
  });

  it("refuses auto-reconcile when a foreign listener occupies the port", async () => {
    const net = await import("node:net");
    const root = stage();
    const server = net.createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    try {
      withDb(root, (db) => {
        seed(db, { id: "turn-foreign-0001", state: "running", startedAt: Date.now() });
      });
      const result = await autoReconcileColdBootTurns(port);
      expect(result.resolved).toEqual([]);
      expect(result.skippedReason).toBe("UNKNOWN_LISTENER");
      expect(listBlockingTurns().map((t) => t.turnId)).toEqual(["turn-foreign-0001"]);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
