/** MCP workspace identity reader. */
import { McpToolResult } from "../types.js";
import { getMcpWorkspacePath } from "./workspaceContext.js";
import type { ProjectWorkspaceInfo } from "../../project/providers/types.js";

export async function handleGetWorkspace(projectInfo?: ProjectWorkspaceInfo): Promise<McpToolResult> {
  const cwd = projectInfo?.workspace ?? getMcpWorkspacePath();
  let branch = projectInfo?.gitBranch ?? "unknown";
  if (!projectInfo) {
    try {
      const { execSync } = await import("child_process");
      branch = execSync("git rev-parse --abbrev-ref HEAD", { cwd, encoding: "utf-8", windowsHide: true }).trim();
    } catch {}
  }

  const lines = [
    `Current Workspace: ${cwd}`,
    `Git Branch: ${branch}`,
    ...(projectInfo ? [`Project Provider: ${projectInfo.providerKind}`, `Project Root: ${projectInfo.root}`] : []),
  ];
  return { content: [{ type: "text", text: lines.join("\n") }] };
}
