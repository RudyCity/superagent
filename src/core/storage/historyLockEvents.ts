import { getHistoryDb } from "./historyCore.js";

export interface LockEventDetails {
  projectPath?: string;
  lineRange?: { startLine: number; endLine: number } | null;
  ttlMs?: number;
  isIntentSoftLock?: boolean;
  remoteNodeId?: string;
  lockedAt?: number;
  releasedAt?: number;
  forceUnlock?: boolean;
  details?: string;
}

export function recordLockEvent(
  filePath: string,
  sessionId: string,
  terminalType: string = "cli",
  eventType: "acquired" | "conflict_blocked" | "released" | "soft_locked" | "lock_updated" | "deadlock_recovered",
  opts: LockEventDetails = {}
) {
  try {
    const db = getHistoryDb();
    const now = Date.now();
    const lineRangeStr = opts.lineRange ? `${opts.lineRange.startLine}-${opts.lineRange.endLine}` : null;
    db.prepare(`
      INSERT INTO file_lock_events (
        file_path, session_id, terminal_type, event_type, created_at,
        project_path, line_range, ttl_ms, is_intent_soft_lock, remote_node_id,
        locked_at, released_at, force_unlock, details
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      filePath,
      sessionId,
      terminalType,
      eventType,
      now,
      opts.projectPath || null,
      lineRangeStr,
      opts.ttlMs ?? null,
      opts.isIntentSoftLock ? 1 : 0,
      opts.remoteNodeId || null,
      opts.lockedAt ?? null,
      opts.releasedAt ?? null,
      opts.forceUnlock ? 1 : 0,
      opts.details || null
    );
  } catch {}
}

/**
 * Batched version of `recordLockEvent`. Inserts all events in a
 * single transaction so a heartbeat tick (which produces N events
 * for N held locks) results in 1 SQLite write instead of N.
 *
 * `events` is an array of tuples matching the `recordLockEvent`
 * argument order. The function is a no-op for an empty array.
 */
export function recordLockEventBatch(
  events: Array<Parameters<typeof recordLockEvent>>
): void {
  if (events.length === 0) return;
  try {
    const db = getHistoryDb();
    const insert = db.prepare(`
      INSERT INTO file_lock_events (
        file_path, session_id, terminal_type, event_type, created_at,
        project_path, line_range, ttl_ms, is_intent_soft_lock,
        remote_node_id, locked_at, released_at, force_unlock, details
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const tx = db.transaction((rows: Array<Parameters<typeof recordLockEvent>>) => {
      const now = Date.now();
      for (const [filePath, sessionId, terminalType, eventType, opts] of rows) {
        const lineRangeStr = opts?.lineRange
          ? `${opts.lineRange.startLine}-${opts.lineRange.endLine}`
          : null;
        insert.run(
          filePath,
          sessionId,
          terminalType,
          eventType,
          now,
          opts?.projectPath || null,
          lineRangeStr,
          opts?.ttlMs ?? null,
          opts?.isIntentSoftLock ? 1 : 0,
          opts?.remoteNodeId || null,
          opts?.lockedAt ?? null,
          opts?.releasedAt ?? null,
          opts?.forceUnlock ? 1 : 0,
          opts?.details || null
        );
      }
    });
    tx(events);
  } catch { /* lock events are advisory; never crash callers */ }
}

export function getLockEventHistoryFromDb(limit: number = 100): Array<{
  id: number;
  filePath: string;
  sessionId: string;
  terminalType: string | null;
  eventType: string;
  createdAt: number;
  projectPath: string | null;
  lineRange: string | null;
  ttlMs: number | null;
  isIntentSoftLock: boolean;
  remoteNodeId: string | null;
  lockedAt: number | null;
  releasedAt: number | null;
  forceUnlock: boolean;
  details: string | null;
}> {
  try {
    const db = getHistoryDb();
    const rows = db.prepare(`
      SELECT id, file_path as filePath, session_id as sessionId, terminal_type as terminalType,
             event_type as eventType, created_at as createdAt, project_path as projectPath,
             line_range as lineRange, ttl_ms as ttlMs, is_intent_soft_lock as isIntentSoftLock,
             remote_node_id as remoteNodeId, locked_at as lockedAt, released_at as releasedAt,
             force_unlock as forceUnlock, details
      FROM file_lock_events ORDER BY id DESC LIMIT ?
    `).all(limit) || [];
    return rows.map((row: any) => ({
      id: row.id,
      filePath: row.filePath,
      sessionId: row.sessionId,
      terminalType: row.terminalType,
      eventType: row.eventType,
      createdAt: row.createdAt,
      projectPath: row.projectPath,
      lineRange: row.lineRange,
      ttlMs: row.ttlMs,
      isIntentSoftLock: row.isIntentSoftLock === 1,
      remoteNodeId: row.remoteNodeId,
      lockedAt: row.lockedAt,
      releasedAt: row.releasedAt,
      forceUnlock: row.forceUnlock === 1,
      details: row.details,
    }));
  } catch {
    return [];
  }
}
