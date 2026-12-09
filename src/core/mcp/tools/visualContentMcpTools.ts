/** MCP read-only bridge for the visual content contract (v1). */
import type { McpToolResult } from "../types.js";
import { VISUAL_CONTENT_VERSION, describeVisualContentCapabilities, extractVisualBlocks } from "../../content/visualBlocks.js";

export const VISUAL_CONTENT_MCP_TOOL_CLASSIFICATIONS = {
  superagent_visual_blocks: "safe",
} as const;

export const VISUAL_CONTENT_MCP_TOOL_DEFS = [
  {
    name: "superagent_visual_blocks",
    description:
      "Parse agent markdown into portable visual-content blocks (chart/card/diagram/svg, contract v1). " +
      "Returns inert JSON only; the MCP host decides whether it can render a block, and the original fences stay in the text for hosts that cannot.",
    inputSchema: {
      type: "object",
      properties: {
        markdown: { type: "string", description: "Assistant markdown that may contain ```chart / ```card / ```mermaid / ```svg fences." },
        maxBlocks: { type: "number", minimum: 1, maximum: 50, description: "Maximum blocks to return (default 20)." },
      },
      required: ["markdown"],
    },
  },
] as const;

const MAX_MARKDOWN_CHARS = 400_000;

export async function handleVisualBlocks(args: Record<string, unknown>): Promise<McpToolResult> {
  const markdown = typeof args.markdown === "string" ? args.markdown : "";
  if (!markdown.trim()) {
    return { content: [{ type: "text", text: "No markdown supplied." }], isError: true };
  }
  if (markdown.length > MAX_MARKDOWN_CHARS) {
    return {
      content: [{ type: "text", text: `Markdown exceeds the ${MAX_MARKDOWN_CHARS}-character parse limit.` }],
      isError: true,
    };
  }

  const requested = Number(args.maxBlocks);
  const limit = Number.isFinite(requested) ? Math.max(1, Math.min(50, Math.floor(requested))) : 20;
  const { blocks, warnings } = extractVisualBlocks(markdown);

  return {
    content: [{
      type: "text",
      text: JSON.stringify({
        visualContent: VISUAL_CONTENT_VERSION,
        capabilities: describeVisualContentCapabilities(),
        blocks: blocks.slice(0, limit),
        warnings: warnings.slice(0, 20),
        truncated: blocks.length > limit,
        totalBlocks: blocks.length,
      }, null, 2),
    }],
  };
}
