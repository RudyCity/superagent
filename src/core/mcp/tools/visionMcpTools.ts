/**
 * Read-only MCP bridge for the local vision-to-code pipeline.
 *
 * The tool never writes files: it resolves one screenshot inside the authorized
 * workspace, runs the offline UI-DETR-1 + PP-OCRv6 pipeline and returns the
 * textual UI brief plus the React/Tailwind scaffold. Audit logging and metrics
 * stay central in superagentMcpServer (every tools/call runs through emitAudit
 * and the McpServerOptions.onToolCall hook), so this module must not log twice.
 */
import path from "node:path";
import type { McpToolResult } from "../types.js";
import { imageToCode, VisionToCodeError } from "../../vision/toCode/index.js";

export const VISION_TO_CODE_MCP_NAME = "superagent_vision_to_code";

/** Mirrors the chat tool cap so one oversized scaffold cannot flood the transport. */
const MAX_RESULT_CHARS = 60_000;
const MAX_SCAFFOLD_CHARS = 40_000;
const MAX_BRIEF_CHARS = 15_000;
const MAX_AUDIT_CHARS = 6_000;
const MAX_THEME_CHARS = 4_000;

export const VISION_MCP_TOOL_DEFS = [
  {
    name: VISION_TO_CODE_MCP_NAME,
    description:
      "Convert one local rendered-UI screenshot into text a non-vision model can code from: measured UI brief, named design tokens (themeCss), an accessibility audit and a React+Tailwind scaffold. " +
      "Read-only and offline (UI-DETR-1 detection + pinned PP-OCRv6); never writes files, so no assets/theme files are produced here. " +
      "Use when the client cannot read pixels and the user asks for a component or page. The reply is evidence, not truth: token classes need the returned themeCss, audit errors must be fixed, and copy/radii/spacing are estimates.",
    inputSchema: {
      type: "object",
      properties: {
        imagePath: {
          type: "string",
          minLength: 1,
          maxLength: 2048,
          description: "Path to a png/jpg/jpeg/webp/bmp screenshot inside the authorized workspace. Relative paths resolve against it.",
        },
        threshold: {
          type: "number",
          minimum: 0.1,
          maximum: 0.9,
          description: "UI-DETR-1 confidence threshold. Default 0.3; raise it to drop noisy detections.",
        },
        skipOcr: {
          type: "boolean",
          description: "Skip text recognition for a faster colour-and-layout-only pass.",
        },
        projectId: {
          type: "string",
          description: "Optional registered local project ID; requires the applicable project access capability.",
        },
        workspace: {
          type: "string",
          description: "Optional workspace inside the currently authorized local project.",
        },
      },
      required: ["imagePath"],
    },
  },
];

export const VISION_MCP_TOOL_NAMES = new Set(VISION_MCP_TOOL_DEFS.map((tool) => tool.name));

export const VISION_MCP_TOOL_CLASSIFICATIONS: Record<string, "safe" | "dangerous"> = {
  [VISION_TO_CODE_MCP_NAME]: "safe",
};

function failed(code: string, message: string): McpToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify({ status: "failed", code, message: String(message).slice(0, 600) }) }],
    isError: true,
  };
}

/**
 * Resolve the screenshot strictly inside the authorized workspace. Traversal,
 * absolute escapes and the workspace root itself are rejected, mirroring the
 * other MCP file-reading tools.
 */
function resolveWorkspaceImage(imagePath: string, workspace: string): string | null {
  const root = path.resolve(workspace);
  const resolved = path.resolve(root, imagePath);
  const relative = path.relative(root, resolved);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) return null;
  return resolved;
}

function boundedPayload(payload: Record<string, unknown>): string {
  let text = JSON.stringify(payload);
  if (text.length > MAX_RESULT_CHARS) {
    const excess = text.length - MAX_RESULT_CHARS;
    const scaffold = String(payload.scaffold ?? "");
    payload.scaffold = scaffold.slice(0, Math.max(0, scaffold.length - excess - 120));
    payload.truncated = true;
    text = JSON.stringify(payload);
  }
  if (text.length > MAX_RESULT_CHARS) {
    payload.scaffold = "";
    payload.brief = String(payload.brief ?? "").slice(0, 8_000);
    payload.truncated = true;
    text = JSON.stringify(payload);
  }
  return text;
}

export async function dispatchVisionMcpTool(
  name: string,
  args: Record<string, unknown>,
  workspace: string,
  opts: { signal?: AbortSignal } = {},
): Promise<McpToolResult> {
  if (name !== VISION_TO_CODE_MCP_NAME) return failed("tool_not_found", `Unknown vision tool: ${name}`);

  const imagePath = typeof args.imagePath === "string" ? args.imagePath.trim() : "";
  if (!imagePath) return failed("invalid_input", "imagePath is required.");
  const resolved = resolveWorkspaceImage(imagePath, workspace);
  if (!resolved) return failed("invalid_image_path", "imagePath must resolve inside the authorized workspace.");

  const threshold = typeof args.threshold === "number" && Number.isFinite(args.threshold)
    ? args.threshold
    : undefined;
  if (threshold !== undefined && (threshold < 0.1 || threshold > 0.9)) {
    return failed("invalid_threshold", "threshold must be a number between 0.1 and 0.9.");
  }

  try {
    const result = await imageToCode(
      resolved,
      workspace,
      { threshold, skipOcr: args.skipOcr === true },
      opts.signal,
    );
    const { spec } = result;
    const scaffold = result.scaffold.length > MAX_SCAFFOLD_CHARS
      ? result.scaffold.slice(0, MAX_SCAFFOLD_CHARS)
      : result.scaffold;
    const brief = result.brief.length > MAX_BRIEF_CHARS ? result.brief.slice(0, MAX_BRIEF_CHARS) : result.brief;
    const audit = result.auditMarkdown.length > MAX_AUDIT_CHARS
      ? result.auditMarkdown.slice(0, MAX_AUDIT_CHARS)
      : result.auditMarkdown;
    // The scaffold uses role classes such as `bg-surface`, so remote clients
    // need the token block as well; the audit rides along with the brief.
    const themeCss = result.themeCss.length > MAX_THEME_CHARS ? result.themeCss.slice(0, MAX_THEME_CHARS) : result.themeCss;
    const payload: Record<string, unknown> = {
      status: "ok",
      readOnly: true,
      source: result.source,
      image: { width: spec.image.width, height: spec.image.height },
      engines: { detection: result.evidence.detectionEngine, text: result.evidence.ocrEngine },
      sections: spec.stats.sections,
      atoms: spec.stats.atoms,
      rows: spec.stats.rows,
      warnings: spec.warnings.slice(0, 12),
      brief,
      audit,
      themeCss,
      tokens: result.theme,
      auditSummary: result.audit.filter((finding) => finding.severity !== "info").length,
      scaffold,
      truncated:
        scaffold.length < result.scaffold.length ||
        brief.length < result.brief.length ||
        audit.length < result.auditMarkdown.length ||
        themeCss.length < result.themeCss.length,
    };
    const bounded = boundedPayload(payload);
    return { content: [{ type: "text", text: bounded }] };
  } catch (error) {
    const code = error instanceof VisionToCodeError ? error.code : "vision_to_code_failed";
    return failed(code, String((error as Error)?.message ?? error));
  }
}
