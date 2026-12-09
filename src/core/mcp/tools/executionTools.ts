/**
 * executionTools.ts — MCP execution handlers.
 *
 * The live execution path is the CLI bridge. The previous in-process agent
 * handlers (run_task / spawn_subagent) were removed: they were unreachable from
 * the MCP catalog and carried a blanket auto-approve permission handler.
 */

import type { McpToolResult } from "../types.js";
import { callServerApi } from "./processTools.js";
import { getMcpWorkspacePath } from "./workspaceContext.js";

/** Operator-only escalation; an MCP caller may never request it. */
const FORBIDDEN_PERMISSION_MODES = new Set(["full-auto"]);

export async function handleGetStatus(args: any): Promise<McpToolResult> {
  const rawIds = args.superagentIds ?? args.superagent_ids ?? args.id ?? args.superagentId;
  const ids = Array.isArray(rawIds) ? (rawIds as string[]) : rawIds ? [String(rawIds)] : [];

  const { loadActiveProcesses } = await import("../processJournal.js");
  const { subagentInstances } = await import("../../tools/state.js");
  const processes = loadActiveProcesses();

  if (ids.length > 0) {
    const lines: string[] = [];
    for (const id of ids) {
      const sub = subagentInstances.get(id);
      if (sub) {
        lines.push(
          `Status for SUBAGENT [${id}]:\n  Type: ${sub.typeName}\n  Role: ${sub.role}\n  Status: ${sub.status}\n  Task / Prompt: ${sub.prompt || "(none)"}`
        );
        continue;
      }
      const proc = processes.find((p) => p.sessionId === id || String(p.pid) === id);
      if (proc) {
        let block = `Status for PROCESS [${id}]:\n  Working Directory: ${proc.workingDirectory}\n  Status: ${proc.isAgentRunning ? "running" : "idle"}`;
        if (proc.currentStatus) block += ` (${proc.currentStatus})`;
        if (proc.currentTask) block += `\n  Current Task: ${proc.currentTask} (${(proc.currentTaskStatus || "pending").toUpperCase()})`;
        if (proc.currentTool) block += `\n  Active Tool: ${proc.currentTool}`;
        if (proc.model) block += `\n  Model: ${proc.model}`;
        lines.push(block);
        continue;
      }
      const serverRes = await callServerApi("/api/instances", "GET");
      if (serverRes.success && serverRes.data?.superagents) {
        const matched = serverRes.data.superagents.find((s: any) => s.id === id);
        if (matched) {
          lines.push(
            `Superagent ${matched.id} (${matched.role}):\n  Status: ${matched.status}\n  Task: ${matched.prompt || "(none)"}\n  Result: ${matched.result || "(no result yet)"}`
          );
          continue;
        }
      }
      lines.push(`Error: No active Superagent, Subagent, or process found with ID "${id}".`);
    }
    return { content: [{ type: "text", text: lines.join("\n\n") }] };
  }

  const lines: string[] = ["=== Subagent Instance Statuses ==="];

  if (subagentInstances.size === 0) {
    const { handleGetProcessStatus } = await import("./processTools.js");
    return await handleGetProcessStatus();
  }

  if (subagentInstances.size > 0) {
    lines.push("\nSubagents:");
    for (const [id, sub] of subagentInstances.entries()) {
      lines.push(
        `  - [${id}] ${sub.typeName} (${sub.role}) | Status: ${sub.status}\n    Task / Prompt: ${sub.prompt || "(none)"}`
      );
    }
  }

  return { content: [{ type: "text", text: lines.join("\n") }] };
}

export async function handleCliBridge(args: Record<string, unknown>): Promise<McpToolResult> {
  const requestedMode = typeof args.permissionMode === "string" ? args.permissionMode.toLowerCase() : "";
  if (FORBIDDEN_PERMISSION_MODES.has(requestedMode)) {
    return {
      content: [{
        type: "text",
        text: "[MCP_FULL_AUTO_FORBIDDEN] permissionMode 'full-auto' is operator-only and cannot be requested by an MCP client.",
      }],
      isError: true,
    };
  }

  const { cliBridgeTool } = await import("../../tools/cliBridgeTool.js");
  const result = await cliBridgeTool.execute(args, getMcpWorkspacePath());
  return { content: [{ type: "text", text: String(result) }] };
}
