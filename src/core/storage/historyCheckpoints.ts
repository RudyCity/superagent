import fs from "fs";
import path from "path";
import { getGlobalConfigDir } from "../config/paths.js";
import { getHistoryDb } from "./historyCore.js";

export interface DbCheckpointRecord {
  id: string;
  name: string;
  sessionId: string;
  sessionFilePath: string;
  timestamp: number;
  messagesJson: string;
  gitSha?: string;
}

export function saveCheckpointToDb(cp: DbCheckpointRecord): void {
  const db = getHistoryDb();

  try {
    const sessionStmt = db.prepare(`
      INSERT INTO sessions (id, file_path, display_name, message_count, last_modified)
      VALUES (?, ?, ?, 0, ?)
      ON CONFLICT(id) DO NOTHING
    `);
    sessionStmt.run(cp.sessionId, cp.sessionFilePath, cp.sessionId, cp.timestamp);
  } catch {}

  const stmt = db.prepare(`
    INSERT INTO checkpoints (
      id, name, session_id, session_file_path, timestamp, messages_json, git_sha
    ) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      name = excluded.name,
      session_id = excluded.session_id,
      session_file_path = excluded.session_file_path,
      timestamp = excluded.timestamp,
      messages_json = excluded.messages_json,
      git_sha = excluded.git_sha
  `);
  stmt.run(
    cp.id,
    cp.name,
    cp.sessionId,
    cp.sessionFilePath,
    cp.timestamp,
    cp.messagesJson,
    cp.gitSha || null
  );

  // Keep max 5 checkpoints per session in SQLite. Each checkpoint stores a full
  // messages_json snapshot, so the cap directly bounds per-session growth.
  try {
    const pruneStmt = db.prepare(`
      DELETE FROM checkpoints WHERE id IN (
        SELECT id FROM checkpoints WHERE session_id = ? ORDER BY timestamp DESC LIMIT -1 OFFSET 5
      )
    `);
    pruneStmt.run(cp.sessionId);
  } catch {}
}

export function loadCheckpointFromDb(id: string): DbCheckpointRecord | null {
  const db = getHistoryDb();
  const stmt = db.prepare(`
    SELECT id, name, session_id as sessionId, session_file_path as sessionFilePath,
           timestamp, messages_json as messagesJson,
           git_sha as gitSha
    FROM checkpoints WHERE id = ?
  `);
  const row = stmt.get(id) as DbCheckpointRecord | undefined;
  return row || null;
}

export function listCheckpointsFromDb(sessionId: string, limit: number = 50): DbCheckpointRecord[] {
  const db = getHistoryDb();
  const stmt = db.prepare(`
    SELECT id, name, session_id as sessionId, session_file_path as sessionFilePath,
           timestamp, messages_json as messagesJson,
           git_sha as gitSha
    FROM checkpoints WHERE session_id = ? ORDER BY timestamp DESC LIMIT ?
  `);
  return (stmt.all(sessionId, limit) || []) as DbCheckpointRecord[];
}

export function deleteCheckpointFromDb(id: string): boolean {
  const db = getHistoryDb();
  const res = db.prepare("DELETE FROM checkpoints WHERE id = ?").run(id);
  return res && res.changes > 0;
}

export function deleteAllCheckpointsFromDb(sessionId: string): void {
  const db = getHistoryDb();
  db.prepare("DELETE FROM checkpoints WHERE session_id = ?").run(sessionId);
}

export function migrateLegacyCheckpointsToDb(): number {
  const configDir = getGlobalConfigDir();
  const historyBase = path.join(configDir, "history");
  if (!fs.existsSync(historyBase)) return 0;

  let importedCount = 0;
  const modes = ["single", "multi"];

  for (const mode of modes) {
    const modeDir = path.join(historyBase, mode);
    if (!fs.existsSync(modeDir)) continue;

    try {
      const dirs = fs.readdirSync(modeDir);
      for (const d of dirs) {
        const checkpointsDir = path.join(modeDir, d, "checkpoints");
        if (!fs.existsSync(checkpointsDir)) continue;

        try {
          const files = fs.readdirSync(checkpointsDir).filter(f => f.startsWith("checkpoint_") && f.endsWith(".json"));
          for (const f of files) {
            const filePath = path.join(checkpointsDir, f);
            try {
              const raw = fs.readFileSync(filePath, "utf-8");
              const parsed = JSON.parse(raw);
              if (!parsed || !parsed.id) continue;

              const existing = loadCheckpointFromDb(parsed.id);
              if (existing) continue;

              saveCheckpointToDb({
                id: parsed.id,
                name: parsed.name || parsed.id,
                sessionId: d,
                sessionFilePath: parsed.sessionFilePath || path.join(modeDir, d, `${d}.json`),
                timestamp: parsed.timestamp || Date.now(),
                messagesJson: JSON.stringify(parsed.messages || []),
                gitSha: parsed.gitSha,
              });
              importedCount++;
            } catch {}
          }
        } catch {}
      }
    } catch {}
  }

  return importedCount;
}

export function cleanLegacyCheckpointsFiles(): number {
  const configDir = getGlobalConfigDir();
  const historyBase = path.join(configDir, "history");
  if (!fs.existsSync(historyBase)) return 0;

  migrateLegacyCheckpointsToDb();

  let cleanedCount = 0;
  const modes = ["single", "multi"];

  for (const mode of modes) {
    const modeDir = path.join(historyBase, mode);
    if (!fs.existsSync(modeDir)) continue;

    try {
      const dirs = fs.readdirSync(modeDir);
      for (const d of dirs) {
        const checkpointsDir = path.join(modeDir, d, "checkpoints");
        if (!fs.existsSync(checkpointsDir)) continue;

        try {
          const files = fs.readdirSync(checkpointsDir);
          for (const f of files) {
            const filePath = path.join(checkpointsDir, f);
            try {
              fs.unlinkSync(filePath);
              cleanedCount++;
            } catch {}
          }
          try { fs.rmdirSync(checkpointsDir); } catch {}
        } catch {}
      }
    } catch {}
  }

  return cleanedCount;
}
