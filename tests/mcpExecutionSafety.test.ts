import { describe, expect, it } from "vitest";
import { handleCliBridge } from "../src/core/mcp/tools/executionTools.js";
import { MCP_TOOL_DEFINITIONS } from "../src/core/mcp/superagentMcpServer.js";

describe("MCP execution safety", () => {
  it("rejects a caller-requested full-auto permission mode before dispatch", async () => {
    const result = await handleCliBridge({ action: "list", permissionMode: "full-auto" });
    expect(result.isError).toBe(true);
    expect((result.content[0] as { type: "text"; text: string }).text)
      .toContain("MCP_FULL_AUTO_FORBIDDEN");
  });

  it("no longer advertises full-auto in the MCP tool schema", () => {
    const definition = MCP_TOOL_DEFINITIONS.find(tool => tool.name === "superagent_cli_bridge");
    expect(definition).toBeTruthy();
    const schema = definition?.inputSchema as { properties?: Record<string, { enum?: string[]; description?: string }> };
    expect(schema.properties?.permissionMode?.enum).not.toContain("full-auto");
    expect(schema.properties?.permissionMode?.description).toMatch(/operator-only/i);
  });
});
