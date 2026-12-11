import fs from "fs";
import path from "path";
import { getGlobalConfigDir, getRootConfigDir, getWorkspaceId } from "../config/paths.js";
import { getHistoryDb } from "./historyCore.js";

export function saveInputHistoryToDb(workspaceId: string, command: string): void {
  const db = getHistoryDb();
  try {
    const stmt = db.prepare("INSERT INTO input_history (workspace_id, command, timestamp) VALUES (?, ?, ?)");
    stmt.run(workspaceId, command, Date.now());

    const pruneStmt = db.prepare(`
      DELETE FROM input_history WHERE id IN (
        SELECT id FROM input_history WHERE workspace_id = ? ORDER BY id DESC LIMIT -1 OFFSET 500
      )
    `);
    pruneStmt.run(workspaceId);
  } catch {}
}

export function getInputHistoryFromDb(workspaceId: string, limit: number = 100): string[] {
  const db = getHistoryDb();
  try {
    const stmt = db.prepare(`
      SELECT command FROM (
        SELECT id, command FROM input_history WHERE workspace_id = ? ORDER BY id DESC LIMIT ?
      ) ORDER BY id ASC
    `);
    const rows = stmt.all(workspaceId, limit) as Array<{ command: string }>;
    return rows.map((r) => r.command);
  } catch {
    return [];
  }
}

export function clearInputHistoryInDb(workspaceId: string): void {
  const db = getHistoryDb();
  try {
    db.prepare("DELETE FROM input_history WHERE workspace_id = ?").run(workspaceId);
  } catch {}
}

export function migrateLegacyInputHistoryToDb(): number {
  const configDir = getGlobalConfigDir();
  const workspacesDir = path.join(configDir, "workspaces");
  if (!fs.existsSync(workspacesDir)) return 0;

  let count = 0;
  try {
    const dirs = fs.readdirSync(workspacesDir);
    for (const wsId of dirs) {
      const historyFile = path.join(workspacesDir, wsId, "input-history.json");
      if (!fs.existsSync(historyFile)) continue;

      try {
        const raw = fs.readFileSync(historyFile, "utf-8");
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          const existing = getInputHistoryFromDb(wsId, 1);
          if (existing.length === 0) {
            for (const cmd of parsed) {
              if (typeof cmd === "string" && cmd.trim()) {
                saveInputHistoryToDb(wsId, cmd.trim());
                count++;
              }
            }
          }
        }
      } catch {}
    }
  } catch {}

  return count;
}

export function cleanLegacyInputHistoryFiles(): number {
  const configDir = getGlobalConfigDir();
  const workspacesDir = path.join(configDir, "workspaces");
  if (!fs.existsSync(workspacesDir)) return 0;

  migrateLegacyInputHistoryToDb();

  let cleaned = 0;
  try {
    const dirs = fs.readdirSync(workspacesDir);
    for (const wsId of dirs) {
      const historyFile = path.join(workspacesDir, wsId, "input-history.json");
      if (fs.existsSync(historyFile)) {
        try {
          fs.unlinkSync(historyFile);
          cleaned++;
        } catch {}
      }
    }
  } catch {}

  return cleaned;
}

export function saveWorkspaceTaskToDb(workspaceId: string, task: any): void {
  try {
    const db = getHistoryDb();
    db.prepare(`
      INSERT INTO workspace_tasks (
        workspace_id, task_id, command, pid, log_path, is_detached_window, window_label,
        auto_retry, on_exit, has_exited, exit_code, completed_at, is_hidden, cwd
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(workspace_id, task_id) DO UPDATE SET
        command = excluded.command,
        pid = excluded.pid,
        log_path = excluded.log_path,
        is_detached_window = excluded.is_detached_window,
        window_label = excluded.window_label,
        auto_retry = excluded.auto_retry,
        on_exit = excluded.on_exit,
        has_exited = excluded.has_exited,
        exit_code = excluded.exit_code,
        completed_at = excluded.completed_at,
        is_hidden = excluded.is_hidden,
        cwd = excluded.cwd
    `).run(
      workspaceId,
      task.id,
      task.command,
      task.pid,
      task.logPath || null,
      task.isDetachedWindow ? 1 : 0,
      task.windowLabel || null,
      task.autoRetry ? 1 : 0,
      task.onExit || null,
      task.hasExited ? 1 : 0,
      task.exitCode !== undefined ? task.exitCode : null,
      task.completedAt || null,
      task.isHidden ? 1 : 0,
      task.cwd || null
    );
  } catch {}
}

export function getWorkspaceTasksFromDb(workspaceId: string): any[] {
  try {
    const db = getHistoryDb();
    const rows = db.prepare("SELECT * FROM workspace_tasks WHERE workspace_id = ?").all(workspaceId) || [];
    return rows.map((row: any) => ({
      id: row.task_id,
      command: row.command,
      pid: row.pid,
      logPath: row.log_path || undefined,
      isDetachedWindow: row.is_detached_window === 1,
      windowLabel: row.window_label || undefined,
      autoRetry: row.auto_retry === 1,
      onExit: row.on_exit || undefined,
      hasExited: row.has_exited === 1,
      exitCode: row.exit_code !== null ? row.exit_code : undefined,
      completedAt: row.completed_at || undefined,
      isHidden: row.is_hidden === 1,
      cwd: row.cwd || undefined,
    }));
  } catch {
    return [];
  }
}

export function deleteWorkspaceTaskFromDb(workspaceId: string, taskId: string): void {
  try {
    const db = getHistoryDb();
    db.prepare("DELETE FROM workspace_tasks WHERE workspace_id = ? AND task_id = ?").run(workspaceId, taskId);
  } catch {}
}

export function pruneExitedWorkspaceTasksFromDb(workspaceId: string): number {
  try {
    const db = getHistoryDb();
    const result = db.prepare("DELETE FROM workspace_tasks WHERE workspace_id = ? AND (has_exited = 1 OR completed_at IS NOT NULL)").run(workspaceId);
    return Number(result.changes || 0);
  } catch {
    return 0;
  }
}

export function deleteWorkspaceDataFromDb(workspaceId: string): void {
  try {
    const db = getHistoryDb();
    db.prepare("DELETE FROM workspace_tasks WHERE workspace_id = ?").run(workspaceId);
    db.prepare("DELETE FROM input_history WHERE workspace_id = ?").run(workspaceId);
    db.prepare("DELETE FROM workspaces WHERE id = ?").run(workspaceId);

    try {
      const cachePath = path.join(getRootConfigDir(), "workspace-caches", `${workspaceId}.json`);
      if (fs.existsSync(cachePath)) {
        fs.rmSync(cachePath, { force: true });
      }
    } catch {}
  } catch {}
}

export interface WorkspaceRecord {
  id: string;
  path: string;
  name?: string;
  isTrusted: boolean;
  createdAt?: number;
  updatedAt?: number;
}

export function saveWorkspaceToDb(workspace: WorkspaceRecord): void {
  try {
    const db = getHistoryDb();
    const now = Date.now();
    
    // Determine the name to save:
    // 1. If explicitly provided, use it.
    // 2. If it already exists in the DB, preserve it.
    // 3. Otherwise, default to path.basename.
    let name = workspace.name;
    if (name === undefined) {
      try {
        const existing = db.prepare("SELECT name FROM workspaces WHERE id = ?").get(workspace.id);
        if (existing) {
          name = existing.name;
        }
      } catch {}
      if (name === undefined) {
        name = path.basename(workspace.path);
      }
    }

    db.prepare(`
      INSERT INTO workspaces (id, path, name, is_trusted, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        path = excluded.path,
        name = excluded.name,
        is_trusted = excluded.is_trusted,
        updated_at = excluded.updated_at
    `).run(workspace.id, workspace.path, name || null, workspace.isTrusted ? 1 : 0, now);
  } catch {}
}

export function getWorkspacesFromDb(customDb?: any): WorkspaceRecord[] {
  try {
    const db = customDb ?? getHistoryDb();
    const rows = db.prepare("SELECT * FROM workspaces").all() || [];
    return rows.map((row: any) => ({
      id: row.id,
      path: row.path,
      name: row.name || undefined,
      isTrusted: row.is_trusted === 1,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    }));
  } catch {
    return [];
  }
}

export function getWorkspaceFromDb(id: string, customDb?: any): WorkspaceRecord | null {
  try {
    const db = customDb ?? getHistoryDb();
    const row = db.prepare("SELECT * FROM workspaces WHERE id = ?").get(id);
    if (row) {
      return {
        id: row.id,
        path: row.path,
        name: row.name || undefined,
        isTrusted: row.is_trusted === 1,
        createdAt: row.created_at,
        updatedAt: row.updated_at
      };
    }
  } catch {}
  return null;
}

export function deleteWorkspaceFromDb(idOrPath: string): void {
  try {
    const db = getHistoryDb();
    const resolved = (idOrPath.startsWith("ssh:") || idOrPath.startsWith("ssh://") || idOrPath.startsWith("chain:")) ? idOrPath : path.resolve(idOrPath);
    const normalized = (process.platform === "win32" && !resolved.startsWith("ssh:") && !resolved.startsWith("ssh://") && !resolved.startsWith("chain:") && /^[a-z]:/i.test(resolved))
      ? resolved[0].toUpperCase() + resolved.slice(1)
      : resolved;
    const id = getWorkspaceId(normalized);

    if (process.platform === "win32") {
      db.prepare("DELETE FROM workspaces WHERE id = ? OR id = ? OR LOWER(path) = LOWER(?) OR LOWER(path) = LOWER(?)").run(id, idOrPath, normalized, idOrPath);
    } else {
      db.prepare("DELETE FROM workspaces WHERE id = ? OR id = ? OR path = ? OR path = ?").run(id, idOrPath, normalized, idOrPath);
    }
  } catch {}
}
