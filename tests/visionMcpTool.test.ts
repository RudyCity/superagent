import { afterAll, beforeAll, describe, expect, it } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  createSuperagentMcpServer, MCP_TOOL_DEFINITIONS,
} from "../src/core/mcp/superagentMcpServer.js";
import { MCP_TOOL_CLASSIFICATION, getToolAnnotations } from "../src/core/mcp/mcpToolPolicy.js";
import { WORKSPACE_SCOPED_MCP_TOOLS } from "../src/core/mcp/mcpWorkspacePolicy.js";
import {
  VISION_MCP_TOOL_DEFS, VISION_MCP_TOOL_NAMES, dispatchVisionMcpTool,
} from "../src/core/mcp/tools/visionMcpTools.js";
import { getPermanentFileToolReadiness } from "../src/core/tools/registeredFileToolGate.js";
import { grantProjectAccess } from "../src/core/project/projectAccessPolicy.js";
import { registerProject, removeProject } from "../src/core/project/projectRegistry.js";

const fixtureProjectId = "vision-mcp-fixture";
const identity = { mode: "oauth" as const, subject: "vision-mcp-test-user", scopes: ["mcp:tools"] };
const TOOL = "superagent_vision_to_code";

type Mcp = ReturnType<typeof createSuperagentMcpServer>;
type RpcHandler = (request: unknown) => Promise<unknown>;

function handler(server: Mcp, method: string): RpcHandler {
  const internal = server as unknown as { _requestHandlers: Map<string, RpcHandler> };
  const found = internal._requestHandlers.get(method);
  if (!found) throw new Error("Missing handler: " + method);
  return found;
}

const listing = (server: Mcp) =>
  handler(server, "tools/list")({ method: "tools/list", params: {} }) as Promise<{
    tools: Array<{ name: string; annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean }; inputSchema?: Record<string, any> }>;
  }>;

const call = (server: Mcp, args: Record<string, unknown>) =>
  handler(server, "tools/call")({ method: "tools/call", params: { name: TOOL, arguments: args } }) as Promise<{
    content: Array<{ type: string; text: string }>;
    isError?: boolean;
  }>;

function payload(result: { content: Array<{ text: string }> }): Record<string, unknown> {
  return JSON.parse(result.content[0].text) as Record<string, unknown>;
}

let dir: string;
let previousConfigDir: string | undefined;

beforeAll(async () => {
  dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "superagent-vision-mcp-")));
  previousConfigDir = process.env.SUPERAGENT_CONFIG_DIR;
  // Isolate the host permanent file policy: an absent registry keeps the
  // execution gate inactive so the handler contract itself is exercised.
  process.env.SUPERAGENT_CONFIG_DIR = path.join(dir, "config");
  registerProject({ id: fixtureProjectId, name: "Vision MCP fixture", type: "local", root: dir });
  grantProjectAccess(identity, fixtureProjectId, ["read"]);
});

afterAll(async () => {
  removeProject(fixtureProjectId);
  if (previousConfigDir === undefined) delete process.env.SUPERAGENT_CONFIG_DIR;
  else process.env.SUPERAGENT_CONFIG_DIR = previousConfigDir;
  await fs.rm(dir, { recursive: true, force: true });
});

describe("superagent_vision_to_code MCP registration", () => {
  it("is registered exactly once as a safe read-only workspace tool", async () => {
    const definitions = MCP_TOOL_DEFINITIONS.filter((tool) => tool.name === TOOL);
    expect(definitions).toHaveLength(1);
    expect(VISION_MCP_TOOL_DEFS).toHaveLength(1);
    expect(VISION_MCP_TOOL_NAMES.has(TOOL)).toBe(true);
    expect(MCP_TOOL_CLASSIFICATION[TOOL]).toBe("safe");
    expect(getToolAnnotations(TOOL)?.readOnlyHint).toBe(true);
    expect(getToolAnnotations(TOOL)?.destructiveHint).toBe(false);
    expect(WORKSPACE_SCOPED_MCP_TOOLS.has(TOOL)).toBe(true);
    // File-policy classification must stay honest: the tool reads one explicit file.
    expect(getPermanentFileToolReadiness(TOOL)).toBe("requires_explicit_files");

    const schema = definitions[0].inputSchema as {
      type?: string;
      properties?: Record<string, any>;
      required?: string[];
    };
    expect(schema.type).toBe("object");
    expect(schema.properties?.imagePath).toMatchObject({ type: "string" });
    expect(schema.properties?.threshold).toMatchObject({ type: "number", minimum: 0.1, maximum: 0.9 });
    expect(schema.properties?.skipOcr).toMatchObject({ type: "boolean" });
    expect(schema.required).toEqual(["imagePath"]);

    const server = createSuperagentMcpServer({
      workspace: dir, toolExposure: "full", authMode: "oauth", getIdentity: () => identity,
    });
    try {
      const listed = (await listing(server)).tools;
      const tool = listed.find((entry) => entry.name === TOOL);
      expect(tool).toBeDefined();
      expect(tool!.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
      expect(tool!.inputSchema?.type).toBe("object");
      expect(tool!.inputSchema?.properties?.imagePath?.type).toBe("string");
    } finally {
      await server.close();
    }
  });

  it("returns a structured error for a missing image instead of throwing", async () => {
    const direct = await dispatchVisionMcpTool(TOOL, { imagePath: "missing.png" }, dir);
    expect(direct.isError).toBe(true);
    expect(payload(direct)).toMatchObject({ status: "failed", code: "image_missing" });

    const server = createSuperagentMcpServer({
      workspace: dir, toolExposure: "full", authMode: "oauth", getIdentity: () => identity,
    });
    try {
      const result = await call(server, { imagePath: "missing.png" });
      expect(result.isError).toBe(true);
      expect(payload(result)).toMatchObject({ status: "failed", code: "image_missing" });
    } finally {
      await server.close();
    }
  });

  it("rejects image paths that escape the authorized workspace", async () => {
    for (const imagePath of ["../outside.png", path.join(os.tmpdir(), "outside-vision.png")]) {
      const rejected = await dispatchVisionMcpTool(TOOL, { imagePath }, dir);
      expect(rejected.isError, imagePath).toBe(true);
      expect(payload(rejected)).toMatchObject({ status: "failed", code: "invalid_image_path" });
    }
  });

  it("rejects an out-of-range threshold before running the pipeline", async () => {
    const rejected = await dispatchVisionMcpTool(TOOL, { imagePath: "screen.png", threshold: 1.5 }, dir);
    expect(rejected.isError).toBe(true);
    expect(payload(rejected)).toMatchObject({ status: "failed", code: "invalid_threshold" });
  });

  it("audits every invocation through the central MCP onToolCall hook", async () => {
    const audits: Array<{ tool: string; ok: boolean }> = [];
    const server = createSuperagentMcpServer({
      workspace: dir, toolExposure: "full", authMode: "oauth", getIdentity: () => identity,
      onToolCall: (info) => audits.push({ tool: info.tool, ok: info.ok }),
    });
    try {
      await call(server, { imagePath: "missing.png" });
    } finally {
      await server.close();
    }
    expect(audits).toContainEqual({ tool: TOOL, ok: false });
  });
});
