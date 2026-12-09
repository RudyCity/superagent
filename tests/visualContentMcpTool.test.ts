import { describe, expect, it } from "vitest";
import { VISUAL_CONTENT_MCP_TOOL_DEFS, handleVisualBlocks } from "../src/core/mcp/tools/visualContentMcpTools.js";
import { MCP_TOOL_CLASSIFICATION } from "../src/core/mcp/mcpToolPolicy.js";

const markdown = [
  "Build is 12% faster.",
  "```chart",
  '{"v":1,"type":"bar","labels":["install","test"],"series":[{"name":"p50","values":[42,61]}]}',
  "```",
  "```card",
  '{"v":1,"type":"facts","items":[{"label":"owner","value":"platform"}]}',
  "```",
  "```chart",
  "{broken",
  "```",
].join("\n");

describe("superagent_visual_blocks MCP tool", () => {
  it("is registered as a safe, schema-backed tool", () => {
    const def = VISUAL_CONTENT_MCP_TOOL_DEFS.find(entry => entry.name === "superagent_visual_blocks");
    expect(def).toBeTruthy();
    expect(def?.inputSchema.required).toEqual(["markdown"]);
    expect(MCP_TOOL_CLASSIFICATION.superagent_visual_blocks).toBe("safe");
  });

  it("returns inert blocks plus warnings for the same markdown", async () => {
    const result = await handleVisualBlocks({ markdown });
    expect(result.isError).toBeUndefined();
    const payload = JSON.parse((result.content[0] as { type: "text"; text: string }).text);
    expect(payload.visualContent).toBe(1);
    expect(payload.blocks).toHaveLength(2);
    expect(payload.blocks[0].kind).toBe("chart");
    expect(payload.blocks[1].kind).toBe("card");
    expect(payload.warnings[0].code).toBe("invalid-spec");
    expect(payload.capabilities.limits.points).toBe(40);
  });

  it("honours maxBlocks and reports truncation", async () => {
    const result = await handleVisualBlocks({ markdown, maxBlocks: 1 });
    const payload = JSON.parse((result.content[0] as { type: "text"; text: string }).text);
    expect(payload.blocks).toHaveLength(1);
    expect(payload.truncated).toBe(true);
    expect(payload.totalBlocks).toBe(2);
  });

  it("fails closed for empty or oversized markdown", async () => {
    expect((await handleVisualBlocks({ markdown: "   " })).isError).toBe(true);
    expect((await handleVisualBlocks({ markdown: "x".repeat(400_001) })).isError).toBe(true);
  });
});
