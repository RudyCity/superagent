import path from "path";
import { getWorkspaceId } from "../config/paths.js";
import { getHistoryDb } from "./historyCore.js";

export function savePinnedKnowledgeToDb(entry: any): void {
  try {
    const db = getHistoryDb();
    const workspaceId = entry.workingDirectory ? getWorkspaceId(entry.workingDirectory) : null;
    if (workspaceId && entry.workingDirectory) {
      try {
        const resolvedPath = (entry.workingDirectory.startsWith("ssh:") || entry.workingDirectory.startsWith("ssh://") || entry.workingDirectory.startsWith("chain:"))
          ? entry.workingDirectory
          : path.resolve(entry.workingDirectory);
        db.prepare(`
          INSERT INTO workspaces (id, path, name, is_trusted)
          VALUES (?, ?, ?, 0)
          ON CONFLICT(id) DO NOTHING
        `).run(workspaceId, resolvedPath, path.basename(resolvedPath));
      } catch {}
    }

    db.prepare(`
      INSERT INTO pinned_knowledge (
        id, content, role, agent_tag, tag, source_session_path, working_directory,
        pinned_at, timestamp, preview, tool_calls, tool_results, workspace_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        content = excluded.content,
        role = excluded.role,
        agent_tag = excluded.agent_tag,
        tag = excluded.tag,
        source_session_path = excluded.source_session_path,
        working_directory = excluded.working_directory,
        pinned_at = excluded.pinned_at,
        timestamp = excluded.timestamp,
        preview = excluded.preview,
        tool_calls = excluded.tool_calls,
        tool_results = excluded.tool_results,
        workspace_id = excluded.workspace_id
    `).run(
      entry.id,
      entry.content,
      entry.role,
      entry.agentTag ? JSON.stringify(entry.agentTag) : null,
      entry.tag || null,
      entry.sourceSessionPath,
      entry.workingDirectory,
      entry.pinnedAt,
      entry.timestamp,
      entry.preview,
      entry.toolCalls ? JSON.stringify(entry.toolCalls) : null,
      entry.toolResults ? JSON.stringify(entry.toolResults) : null,
      workspaceId
    );
  } catch {}
}

export function deletePinnedKnowledgeFromDb(id: string): void {
  try {
    const db = getHistoryDb();
    db.prepare("DELETE FROM pinned_knowledge WHERE id = ?").run(id);
  } catch {}
}

export function deletePinnedKnowledgeByPinFromDb(sourceSessionPath: string, contentPreview: string): void {
  try {
    const db = getHistoryDb();
    const preview = contentPreview.substring(0, 200);
    db.prepare("DELETE FROM pinned_knowledge WHERE source_session_path = ? AND preview = ?").run(sourceSessionPath, preview);
  } catch {}
}

export function updatePinnedKnowledgeTagInDb(sourceSessionPath: string, contentPreview: string, tag: string): void {
  try {
    const db = getHistoryDb();
    const preview = contentPreview.substring(0, 200);
    db.prepare("UPDATE pinned_knowledge SET tag = ? WHERE source_session_path = ? AND preview = ?").run(tag || null, sourceSessionPath, preview);
  } catch {}
}

export function deleteSessionFromPinnedKnowledgeDb(sourceSessionPath: string): number {
  try {
    const db = getHistoryDb();
    const stmt = db.prepare("DELETE FROM pinned_knowledge WHERE source_session_path = ?");
    const info = stmt.run(sourceSessionPath);
    return info.changes || 0;
  } catch {
    return 0;
  }
}

export function getAllPinnedKnowledgeFromDb(): any[] {
  try {
    const db = getHistoryDb();
    const rows = db.prepare("SELECT * FROM pinned_knowledge").all() || [];
    return rows.map((row: any) => ({
      id: row.id,
      content: row.content,
      role: row.role,
      agentTag: row.agent_tag ? JSON.parse(row.agent_tag) : undefined,
      tag: row.tag || undefined,
      sourceSessionPath: row.source_session_path,
      workingDirectory: row.working_directory,
      pinnedAt: row.pinned_at,
      timestamp: row.timestamp,
      preview: row.preview,
      toolCalls: row.tool_calls ? JSON.parse(row.tool_calls) : undefined,
      toolResults: row.tool_results ? JSON.parse(row.tool_results) : undefined,
      workspaceId: row.workspace_id || undefined,
    }));
  } catch {
    return [];
  }
}
