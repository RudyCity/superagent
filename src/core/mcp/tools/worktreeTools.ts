/** Workspace-scoped Git feature worktree management. */
import { McpToolResult } from "../types.js";
import { getMcpWorkspacePath } from "./workspaceContext.js";

export async function handleManageWorktrees(args: any): Promise<McpToolResult> {
  const action = String(args.action || "list");
  const targetWorkspace = String(args.workspace || getMcpWorkspacePath());
  if (/^(?:ssh:|chain:)/i.test(targetWorkspace)) {
    return { content: [{ type: "text", text: "Feature worktree management requires a local project workspace." }], isError: true };
  }

  const { gitWorktreeTool } = await import("../../tools/otherTools.js");

  if (action === "list") {
    const result = await gitWorktreeTool.execute({ action: "list" }, targetWorkspace);
    return { content: [{ type: "text", text: String(result) }] };
  }

  if (action === "remove" || action === "delete") {
    const id = String(args.id || args.superagentId || args.path || "");
    if (!id) {
      return { content: [{ type: "text", text: "Error: 'id' is required to remove a worktree." }], isError: true };
    }
    const result = await gitWorktreeTool.execute(
      { action: "remove", path: id, force: args.force === true },
      targetWorkspace
    );
    const text = String(result);
    const failed = /^Error/i.test(text.trim());
    return { content: [{ type: "text", text }], ...(failed ? { isError: true } : {}) };
  }

  return { content: [{ type: "text", text: `Unknown worktree action: ${action}` }], isError: true };
}
