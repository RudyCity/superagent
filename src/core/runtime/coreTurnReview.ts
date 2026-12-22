/**
 * Operator review for durable chat turns that block a fail-closed Core boot.
 *
 * Listing is read-only. Resolution is explicit, requires `--confirm`, backs up
 * the row under recovery-evidence, and appends a private audit receipt. It never
 * replays a turn, never removes history and never touches an unverified owner.
 */
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { getGlobalConfigDir, getRootConfigDir } from "../config/paths.js";
import { auditCoreColdStart } from "./coreColdStartAudit.js";
import {
  RESOLVED_CHAT_TURN_SQL,
  isActiveChatTurnState,
  type ActiveChatTurnState,
} from "./chatTurnStateContract.js";

const require = createRequire(import.meta.url);
const PREVIEW_LIMIT = 240;
const MAX_LISTED_TURNS = 200;
const REVIEWABLE_STATES = new Set(["interrupted", "recoverable"]);

interface SqliteStatement {
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
  run(...params: unknown[]): { changes?: number | bigint };
}
interface SqliteConnection {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
  close(): void;
}
type SqliteFactory = new (file: string, options?: { readonly?: boolean }) => SqliteConnection;
interface ChatTurnRow {
  turn_id: string;
  session_id: string;
  workspace: string;
  client_mode: string;
  state: string;
  digest: string;
  message_json: string;
  error: string | null;
  created_at: number;
  updated_at: number;
  started_at: number | null;
  finished_at: number | null;
}

export interface BlockedChatTurn {
  turnId: string;
  sessionId: string;
  workspace: string;
  clientMode: string;
  state: string;
  createdAt: number;
  updatedAt: number;
  startedAt: number | null;
  preview: string;
  error: string | null;
  /** True only when the turn provably never started and can be auto-cured. */
  autoResolvable: boolean;
}
export interface CoreBlockerReport {
  version: 1;
  port: number;
  decision: string;
  reasons: string[];
  mayArchiveStaleRuntime: boolean;
  automaticToolReplay: false;
  unresolvedTurns: number | null;
  turns: BlockedChatTurn[];
  runtime: {
    checkpoint: string;
    workers: string;
    discoveryPresent: boolean;
    discoveryStale: boolean;
    guardianLeasePresent: boolean;
    guardianLeaseStale: boolean;
  };
  note: "READ_ONLY_NO_REPLAY_NO_FILE_CLEANUP";
}
export interface ResolveBlockedTurnInput {
  turnId: string;
  as: "failed" | "cancelled";
  reason: string;
  confirm: boolean;
}
export interface ResolvedTurnReceipt {
  turnId: string;
  previousState: string;
  newState: "failed" | "cancelled";
  backupFile: string;
  auditLog: string;
  remainingUnresolvedTurns: number;
}
export interface AutoCureResult {
  resolved: string[];
  failures: Array<{ turnId: string; error: string }>;
  backupRoot: string | null;
  skippedReason?: string;
}
export interface ReclaimOrphanedTurnInput {
  turnId: string;
  port: number;
  reason: string;
  confirm: boolean;
}
export interface ReclaimedTurnReceipt {
  turnId: string;
  previousState: ActiveChatTurnState;
  newState: "interrupted";
  backupFile: string;
  auditLog: string;
  ownerEvidence: {
    decision: string;
    reasons: string[];
    workers: string;
    ownerOnline: boolean;
    foreignListenerDetected: boolean;
    discoveryStale: boolean;
    guardianLeaseStale: boolean;
  };
}
interface TurnReviewDecision {
  newState: string;
  kind: "core-turn-review" | "core-turn-reclaim";
  reason: string;
  reviewedAt: number;
  ownerEvidence?: Record<string, unknown>;
}

function historyDbPath(): string {
  // Mirror the cold-boot auditor so listing and policy always read the same DB.
  return path.join(getGlobalConfigDir(), "history.db");
}

/**
 * Opens the durable history DB without running migrations. Returns null when no
 * DB exists, which means there is nothing to review.
 */
function openConnection(readonly: boolean): SqliteConnection | null {
  const file = historyDbPath();
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(file);
  } catch {
    return null;
  }
  if (!stat.isFile() || stat.isSymbolicLink())
    throw new Error("Core turn review refuses a non-regular history.db");

  let factory: SqliteFactory | null = null;
  try {
    factory = (require("bun:sqlite") as { Database: SqliteFactory }).Database;
  } catch {
    factory = null;
  }
  if (factory) return new factory(file, readonly ? { readonly: true } : undefined);

  const { DatabaseSync } = require("node:sqlite") as {
    DatabaseSync: new (file: string, options?: { readOnly?: boolean }) => SqliteConnection;
  };
  return new DatabaseSync(file, readonly ? { readOnly: true } : undefined);
}

function messagePreview(raw: string): string {
  try {
    const value = JSON.parse(raw) as unknown;
    const parts = Array.isArray(value) ? value : [value];
    const text = parts
      .map((part) => {
        const record = part as { text?: unknown } | null;
        return typeof record?.text === "string" ? record.text : "";
      })
      .join(" ")
      .replace(/\s+/g, " ")
      .trim();
    if (!text) return "(non-text payload)";
    return text.length > PREVIEW_LIMIT ? text.slice(0, PREVIEW_LIMIT) + "..." : text;
  } catch {
    return "(unreadable payload)";
  }
}

function toBlockedTurn(row: ChatTurnRow): BlockedChatTurn {
  return {
    turnId: row.turn_id,
    sessionId: row.session_id,
    workspace: row.workspace,
    clientMode: row.client_mode,
    state: row.state,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    startedAt: row.started_at,
    preview: messagePreview(row.message_json),
    error: row.error,
    autoResolvable: row.state === "recoverable" && row.started_at === null,
  };
}

export function listBlockingTurns(limit = 50): BlockedChatTurn[] {
  const bounded = Math.min(MAX_LISTED_TURNS, Math.max(1, Math.trunc(limit)));
  const db = openConnection(true);
  if (!db) return [];
  try {
    const rows = db
      .prepare(
        "SELECT * FROM chat_turns WHERE NOT (" + RESOLVED_CHAT_TURN_SQL +
          ") ORDER BY created_at ASC, rowid ASC LIMIT ?",
      )
      .all(bounded) as ChatTurnRow[];
    return rows.map(toBlockedTurn);
  } catch {
    return [];
  } finally {
    db.close();
  }
}

export async function auditCoreBlockers(port: number): Promise<CoreBlockerReport> {
  const cold = await auditCoreColdStart(port);
  return {
    version: 1,
    port,
    decision: cold.assessment.decision,
    reasons: cold.assessment.reasons,
    mayArchiveStaleRuntime: cold.assessment.mayArchiveStaleRuntime,
    automaticToolReplay: false,
    unresolvedTurns: cold.snapshot.ambiguousTurns,
    turns: listBlockingTurns(),
    runtime: {
      checkpoint: cold.snapshot.checkpoint,
      workers: cold.snapshot.workers,
      discoveryPresent: cold.snapshot.discoveryPresent,
      discoveryStale: cold.snapshot.discoveryStale === true,
      guardianLeasePresent: cold.snapshot.guardianLeasePresent,
      guardianLeaseStale: cold.snapshot.guardianLeaseStale === true,
    },
    note: "READ_ONLY_NO_REPLAY_NO_FILE_CLEANUP",
  };
}

function evidenceRoot(): string {
  const base = path.join(getRootConfigDir(), "recovery-evidence");
  fs.mkdirSync(base, { recursive: true });
  const stat = fs.lstatSync(base);
  if (!stat.isDirectory() || stat.isSymbolicLink())
    throw new Error("Core turn review refuses an unsafe recovery-evidence directory");
  return base;
}

function writeTurnReviewBackup(row: ChatTurnRow, decision: TurnReviewDecision): string {
  const folder = path.join(
    evidenceRoot(),
    decision.kind + "-" + decision.reviewedAt + "-" + row.turn_id,
  );
  fs.mkdirSync(folder, { recursive: true });
  const file = path.join(folder, "turn.json");
  fs.writeFileSync(
    file,
    JSON.stringify({
      version: 1,
      kind: decision.kind,
      turnId: row.turn_id,
      sessionId: row.session_id,
      workspace: row.workspace,
      clientMode: row.client_mode,
      previousState: row.state,
      newState: decision.newState,
      reason: decision.reason,
      reviewedAt: decision.reviewedAt,
      messageDigest: row.digest,
      messageBytes: Buffer.byteLength(row.message_json, "utf8"),
      createdAt: row.created_at,
      startedAt: row.started_at,
      finishedAt: row.finished_at,
      ...(decision.ownerEvidence ? { ownerEvidence: decision.ownerEvidence } : {}),
      note: "The message payload stays in history.db; this backup never copies it.",
    }, null, 2),
    { mode: 0o600 },
  );
  return file;
}

function appendReviewAudit(entry: Record<string, unknown>): string {
  const logPath = path.join(getRootConfigDir(), "core-review-audit.jsonl");
  fs.appendFileSync(logPath, JSON.stringify({ version: 1, ...entry }) + "\n", { mode: 0o600 });
  return logPath;
}

export function resolveBlockedTurn(input: ResolveBlockedTurnInput): ResolvedTurnReceipt {
  if (!/^[A-Za-z0-9_-]{8,128}$/.test(input.turnId))
    throw new Error("CORE_TURN_REVIEW_INVALID_TURN_ID");
  if (input.as !== "failed" && input.as !== "cancelled")
    throw new Error("CORE_TURN_REVIEW_INVALID_STATE: use --as failed|cancelled");
  const reason = input.reason.trim();
  if (reason.length < 3 || reason.length > 500)
    throw new Error("CORE_TURN_REVIEW_REASON_REQUIRED: 3-500 characters");
  if (input.confirm !== true)
    throw new Error("CORE_TURN_REVIEW_CONFIRM_REQUIRED: pass --confirm after reviewing the turn");

  const db = openConnection(false);
  if (!db) throw new Error("CORE_TURN_REVIEW_NO_HISTORY_DB");
  const reviewedAt = Date.now();
  try {
    db.exec("BEGIN IMMEDIATE");
    let row: ChatTurnRow | undefined;
    try {
      row = db.prepare("SELECT * FROM chat_turns WHERE turn_id = ?").get(input.turnId) as
        | ChatTurnRow
        | undefined;
    } catch (error) {
      db.exec("ROLLBACK");
      throw new Error("CORE_TURN_REVIEW_NO_LEDGER: " + (error as Error).message);
    }
    if (!row) {
      db.exec("ROLLBACK");
      throw new Error("CORE_TURN_REVIEW_NOT_FOUND: " + input.turnId);
    }
    if (!REVIEWABLE_STATES.has(row.state)) {
      db.exec("ROLLBACK");
      throw new Error("CORE_TURN_REVIEW_STATE_NOT_REVIEWABLE: " + row.state);
    }
    const backupFile = writeTurnReviewBackup(row, {
      newState: input.as,
      kind: "core-turn-review",
      reason,
      reviewedAt,
    });
    const changes = Number(
      db
        .prepare(
          `UPDATE chat_turns SET state = ?, error = ?, updated_at = ?,
             finished_at = COALESCE(finished_at, ?)
           WHERE turn_id = ? AND state = ?`,
        )
        .run(input.as, reason, reviewedAt, reviewedAt, input.turnId, row.state).changes ?? 0,
    );
    if (changes !== 1) throw new Error("CORE_TURN_REVIEW_RACE: turn state changed while reviewing");
    db.exec("COMMIT");
    const auditLog = appendReviewAudit({
      action: "resolve_chat_turn",
      turnId: row.turn_id,
      sessionId: row.session_id,
      workspace: row.workspace,
      clientMode: row.client_mode,
      previousState: row.state,
      newState: input.as,
      reason,
      reviewedAt,
      messageDigest: row.digest,
      operator: "local-operator-cli",
    });
    return {
      turnId: row.turn_id,
      previousState: row.state,
      newState: input.as,
      backupFile,
      auditLog,
      remainingUnresolvedTurns: listBlockingTurns().length,
    };
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // The transaction may already be closed; the original error is the signal.
    }
    throw error;
  } finally {
    db.close();
  }
}

/**
 * Reclaims an orphaned pre-terminal turn (`accepted`, `queued` or `running`),
 * but only once the read-only cold-start audit proves that no verified owner,
 * supervisor discovery or guardian lease is alive on that port. An `accepted`
 * turn has no owner path of its own: the crash sweep that maps it to
 * `interrupted` has no production caller, so an orphaned one would otherwise
 * block every boot forever. The turn becomes `interrupted` — exactly the state
 * the crash sweep assigns — never a terminal result: the operator still has to
 * resolve it explicitly. The decision is backed up and audited before the row
 * changes, and nothing is replayed.
 */
export async function reclaimOrphanedRunningTurn(
  input: ReclaimOrphanedTurnInput,
): Promise<ReclaimedTurnReceipt> {
  if (!/^[A-Za-z0-9_-]{8,128}$/.test(input.turnId))
    throw new Error("CORE_TURN_RECLAIM_INVALID_TURN_ID");
  if (!Number.isInteger(input.port) || input.port < 1 || input.port > 65535)
    throw new Error("CORE_TURN_RECLAIM_INVALID_PORT");
  const reason = input.reason.trim();
  if (reason.length < 3 || reason.length > 500)
    throw new Error("CORE_TURN_RECLAIM_REASON_REQUIRED: 3-500 characters");
  if (input.confirm !== true)
    throw new Error("CORE_TURN_RECLAIM_CONFIRM_REQUIRED: pass --confirm after reviewing the owner evidence");

  const evidence = await auditCoreColdStart(input.port);
  const snapshot = evidence.snapshot;
  if (snapshot.ownerOnline)
    throw new Error("CORE_TURN_RECLAIM_OWNER_ONLINE: a verified Core owner is active on port " + input.port);
  if (snapshot.foreignListenerDetected)
    throw new Error("CORE_TURN_RECLAIM_UNKNOWN_LISTENER: port " + input.port +
      " is owned by an unverified process");
  if (snapshot.discoveryPresent && snapshot.discoveryStale !== true)
    throw new Error("CORE_TURN_RECLAIM_SUPERVISOR_EVIDENCE_LIVE: supervisor discovery is present and not proven stale");
  if (snapshot.guardianLeasePresent && snapshot.guardianLeaseStale !== true)
    throw new Error("CORE_TURN_RECLAIM_GUARDIAN_ACTIVE: a guardian lease is present and not proven stale");
  if (snapshot.workers === "verified_alive")
    throw new Error("CORE_TURN_RECLAIM_WORKERS_ALIVE: checkpoint workers are still alive");
  if (snapshot.workers === "unknown")
    throw new Error("CORE_TURN_RECLAIM_WORKER_EVIDENCE_UNKNOWN: worker ownership cannot be proven dead");

  const ownerEvidence = {
    decision: evidence.assessment.decision,
    reasons: evidence.assessment.reasons,
    workers: snapshot.workers,
    ownerOnline: snapshot.ownerOnline,
    foreignListenerDetected: snapshot.foreignListenerDetected,
    discoveryStale: snapshot.discoveryStale === true,
    guardianLeaseStale: snapshot.guardianLeaseStale === true,
  };

  const db = openConnection(false);
  if (!db) throw new Error("CORE_TURN_REVIEW_NO_HISTORY_DB");
  const reviewedAt = Date.now();
  try {
    db.exec("BEGIN IMMEDIATE");
    let row: ChatTurnRow | undefined;
    try {
      row = db.prepare("SELECT * FROM chat_turns WHERE turn_id = ?").get(input.turnId) as
        | ChatTurnRow
        | undefined;
    } catch (error) {
      db.exec("ROLLBACK");
      throw new Error("CORE_TURN_REVIEW_NO_LEDGER: " + (error as Error).message);
    }
    if (!row) {
      db.exec("ROLLBACK");
      throw new Error("CORE_TURN_REVIEW_NOT_FOUND: " + input.turnId);
    }
    if (!isActiveChatTurnState(row.state)) {
      db.exec("ROLLBACK");
      throw new Error("CORE_TURN_RECLAIM_STATE_NOT_RECLAIMABLE: " + row.state);
    }
    const backupFile = writeTurnReviewBackup(row, {
      newState: "interrupted",
      kind: "core-turn-reclaim",
      reason,
      reviewedAt,
      ownerEvidence,
    });
    const errorNote = ("Orphan reclaimed: no verified owner (" + reason + ")").slice(0, 500);
    const changes = Number(
      db
        .prepare(
          `UPDATE chat_turns SET state = 'interrupted', error = ?, updated_at = ?,
             finished_at = COALESCE(finished_at, ?)
           WHERE turn_id = ? AND state = ?`,
        )
        .run(errorNote, reviewedAt, reviewedAt, input.turnId, row.state).changes ?? 0,
    );
    if (changes !== 1) throw new Error("CORE_TURN_REVIEW_RACE: turn state changed while reclaiming");
    db.exec("COMMIT");
    const auditLog = appendReviewAudit({
      action: "reclaim_orphan_turn",
      turnId: row.turn_id,
      sessionId: row.session_id,
      workspace: row.workspace,
      clientMode: row.client_mode,
      previousState: row.state,
      newState: "interrupted",
      reason,
      reviewedAt,
      messageDigest: row.digest,
      operator: "local-operator-cli",
      ownerEvidence,
    });
    return {
      turnId: row.turn_id,
      previousState: row.state,
      newState: "interrupted",
      backupFile,
      auditLog,
      ownerEvidence,
    };
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // The transaction may already be closed; the original error is the signal.
    }
    throw error;
  } finally {
    db.close();
  }
}

function hasDeadOwnerGateError(snapshot: {
  ownerOnline: boolean;
  foreignListenerDetected: boolean;
  discoveryPresent: boolean;
  discoveryStale?: boolean;
  guardianLeasePresent: boolean;
  guardianLeaseStale?: boolean;
  workers: string;
}): string | null {
  if (snapshot.ownerOnline) return "OWNER_ONLINE";
  if (snapshot.foreignListenerDetected) return "UNKNOWN_LISTENER";
  if (snapshot.discoveryPresent && snapshot.discoveryStale !== true) return "SUPERVISOR_EVIDENCE_LIVE";
  if (snapshot.guardianLeasePresent && snapshot.guardianLeaseStale !== true) return "GUARDIAN_ACTIVE";
  if (snapshot.workers === "verified_alive") return "WORKERS_ALIVE";
  if (snapshot.workers === "unknown") return "WORKER_EVIDENCE_UNKNOWN";
  return null;
}

/**
 * Self-healing cold-boot reconciler: when the cold-start audit proves that no
 * Core owner, live supervisor, guardian lease, foreign listener, or checkpoint
 * worker is active on `port`, automatically closes orphaned turns without
 * replaying any tool or message:
 * - never-started `recoverable` (`started_at IS NULL`) -> `cancelled`
 * - all other orphaned states (`accepted|queued|recoverable|running|interrupted`) -> `failed`
 * Every row is backed up under `recovery-evidence` and recorded in the audit log.
 * Refuses to touch any row if ownership is live or uncertain.
 */
export async function autoReconcileColdBootTurns(
  port: number,
  reason = "auto-reconcile: Core stopped with no live owner; no work was replayed",
): Promise<AutoCureResult> {
  const evidence = await auditCoreColdStart(port);
  const gateError = hasDeadOwnerGateError(evidence.snapshot);
  if (gateError) {
    return { resolved: [], failures: [], backupRoot: null, skippedReason: gateError };
  }

  const ownerEvidence = {
    decision: evidence.assessment.decision,
    reasons: evidence.assessment.reasons,
    workers: evidence.snapshot.workers,
    ownerOnline: evidence.snapshot.ownerOnline,
    foreignListenerDetected: evidence.snapshot.foreignListenerDetected,
    discoveryStale: evidence.snapshot.discoveryStale === true,
    guardianLeaseStale: evidence.snapshot.guardianLeaseStale === true,
  };

  const db = openConnection(false);
  if (!db) return { resolved: [], failures: [], backupRoot: null };
  let rows: ChatTurnRow[] = [];
  try {
    rows = db
      .prepare(
        "SELECT * FROM chat_turns WHERE NOT (" + RESOLVED_CHAT_TURN_SQL +
          ") ORDER BY created_at ASC, rowid ASC LIMIT ?",
      )
      .all(MAX_LISTED_TURNS) as ChatTurnRow[];
  } catch {
    return { resolved: [], failures: [], backupRoot: null };
  } finally {
    db.close();
  }
  if (rows.length === 0) return { resolved: [], failures: [], backupRoot: null };

  const resolved: string[] = [];
  const failures: AutoCureResult["failures"] = [];
  for (const candidate of rows) {
    const newState: "cancelled" | "failed" =
      candidate.state === "recoverable" && candidate.started_at === null ? "cancelled" : "failed";
    const rowReason = newState === "cancelled"
      ? "auto-reconcile: recoverable turn never started; no execution evidence"
      : reason.trim().slice(0, 500) || "auto-reconcile: Core stopped with no live owner; no work was replayed";
    const conn = openConnection(false);
    if (!conn) {
      failures.push({ turnId: candidate.turn_id, error: "CORE_TURN_REVIEW_NO_HISTORY_DB" });
      continue;
    }
    const reviewedAt = Date.now();
    try {
      conn.exec("BEGIN IMMEDIATE");
      const current = conn.prepare("SELECT * FROM chat_turns WHERE turn_id = ?").get(candidate.turn_id) as
        | ChatTurnRow
        | undefined;
      if (!current || (current.state !== candidate.state)) {
        conn.exec("ROLLBACK");
        continue;
      }
      writeTurnReviewBackup(current, {
        newState,
        kind: "core-turn-reclaim",
        reason: rowReason,
        reviewedAt,
        ownerEvidence,
      });
      const errorNote = ("Auto-reconciled on cold boot (" + rowReason + ")").slice(0, 500);
      const changes = Number(
        conn
          .prepare(
            `UPDATE chat_turns SET state = ?, error = ?, updated_at = ?,
               finished_at = COALESCE(finished_at, ?)
             WHERE turn_id = ? AND state = ?`,
          )
          .run(newState, errorNote, reviewedAt, reviewedAt, current.turn_id, current.state).changes ?? 0,
      );
      if (changes !== 1) throw new Error("CORE_TURN_REVIEW_RACE");
      conn.exec("COMMIT");
      appendReviewAudit({
        action: "auto_reconcile_cold_boot",
        turnId: current.turn_id,
        sessionId: current.session_id,
        workspace: current.workspace,
        clientMode: current.client_mode,
        previousState: current.state,
        newState,
        reason: rowReason,
        reviewedAt,
        messageDigest: current.digest,
        operator: "auto-cold-boot",
        ownerEvidence,
      });
      resolved.push(current.turn_id);
    } catch (error) {
      try { conn.exec("ROLLBACK"); } catch {}
      failures.push({ turnId: candidate.turn_id, error: (error as Error).message });
    } finally {
      conn.close();
    }
  }
  return {
    resolved,
    failures,
    backupRoot: resolved.length > 0 ? path.join(getRootConfigDir(), "recovery-evidence") : null,
  };
}

/**
 * Legacy synchronous helper kept for explicit callers/tests: closes only
 * `recoverable` turns that never started. Prefer `autoReconcileColdBootTurns(port)`.
 */
export function autoResolveNeverStartedTurns(): AutoCureResult {
  const db = openConnection(false);
  if (!db) return { resolved: [], failures: [], backupRoot: null };
  let ids: string[] = [];
  try {
    ids = (
      db
        .prepare(
          `SELECT turn_id FROM chat_turns
           WHERE state = 'recoverable' AND started_at IS NULL
           ORDER BY created_at ASC, rowid ASC LIMIT ?`,
        )
        .all(MAX_LISTED_TURNS) as Array<{ turn_id: string }>
    ).map((row) => row.turn_id);
  } catch {
    return { resolved: [], failures: [], backupRoot: null };
  } finally {
    db.close();
  }

  const resolved: string[] = [];
  const failures: AutoCureResult["failures"] = [];
  for (const turnId of ids) {
    try {
      resolveBlockedTurn({
        turnId,
        as: "cancelled",
        reason: "auto-cure: recoverable turn never started; no execution evidence",
        confirm: true,
      });
      resolved.push(turnId);
    } catch (error) {
      failures.push({ turnId, error: (error as Error).message });
    }
  }
  return {
    resolved,
    failures,
    backupRoot: resolved.length > 0 ? path.join(getRootConfigDir(), "recovery-evidence") : null,
  };
}
