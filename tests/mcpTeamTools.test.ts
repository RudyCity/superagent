import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CallToolRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import {
  MCP_TOOL_DEFINITIONS,
  createSuperagentMcpServer,
} from "../src/core/mcp/superagentMcpServer.js";
import { MCP_TOOL_CLASSIFICATION, getToolAnnotations } from "../src/core/mcp/mcpToolPolicy.js";
import {
  TEAM_MCP_TOOL_CLASSIFICATIONS,
  dispatchTeamMcpTool,
} from "../src/core/mcp/tools/teamMcpTools.js";
import {
  addTasks,
  createTeam,
  getTask,
  getTeam,
  getTeamDbPath,
  joinTeam,
  resetTeamStoreForTests,
} from "../src/core/team/teamStore.js";
import { clearModelConfigCache, updateSettings } from "../src/core/config/jsonConfig.js";
import { registerProject, removeProject } from "../src/core/project/projectRegistry.js";
import { grantProjectAccess } from "../src/core/project/projectAccessPolicy.js";
import { MCP_CONNECTION_PROJECT_ID } from "../src/core/project/projectAccessRequestStore.js";
import { setFullYoloMode } from "../src/core/permissions.js";

const TEAM_TOOL_NAMES = [
  "superagent_team_status",
  "superagent_team_inbox",
  "superagent_team_goal_get",
  "superagent_team_goal_amend",
  "superagent_team_task_list",
  "superagent_team_create",
  "superagent_team_task",
  "superagent_team_message",
  "superagent_team_leave",
  "superagent_team_close",
] as const;

const SAFE_TEAM_TOOLS = [
  "superagent_team_status",
  "superagent_team_inbox",
  "superagent_team_goal_get",
  "superagent_team_task_list",
] as const;

const DANGEROUS_TEAM_TOOLS = [
  "superagent_team_create",
  "superagent_team_goal_amend",
  "superagent_team_task",
  "superagent_team_message",
  "superagent_team_leave",
  "superagent_team_close",
] as const;

const identity = {
  mode: "oauth" as const,
  subject: "team-mcp-fixture-identity",
  scopes: ["mcp:tools", "mcp:tools:write"],
};

const projectId = "mcp-team-tools-fixture";

type McpServer = ReturnType<typeof createSuperagentMcpServer>;

let projectRoot: string;

function textOf(result: any): string {
  return result?.content?.[0]?.text ?? "";
}

function jsonOf(result: any): any {
  return JSON.parse(textOf(result));
}

function removeTeamDbFiles(): void {
  const dbPath = getTeamDbPath();
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      fs.rmSync(`${dbPath}${suffix}`, { force: true });
    } catch {
      /* ignore */
    }
  }
}

function freshTeamStore(): void {
  resetTeamStoreForTests();
  removeTeamDbFiles();
}

function seedTeam() {
  const team = createTeam({
    objective: "Ship MCP team exposure",
    acceptance: ["eight tools classified", "feature flag fails closed"],
    createdBy: "lead-agent",
    now: 1_000_000,
  });
  joinTeam(team.id, { agentId: "lead-agent", typeName: "single", role: "lead" }, 1_000_000);
  addTasks(
    team.id,
    [{ title: "Add team MCP definitions", fileScope: ["src/core/mcp/tools/teamMcpTools.ts"] }],
    "lead-agent",
    1_000_100,
  );
  return team;
}

function newServer(): McpServer {
  return createSuperagentMcpServer({
    workspace: projectRoot,
    authMode: "oauth",
    getIdentity: () => identity,
    toolExposure: "full",
  });
}

async function callTool(
  server: McpServer,
  name: string,
  args: Record<string, unknown> = {},
): Promise<any> {
  const handler = (server as any)._requestHandlers.get(CallToolRequestSchema.shape.method.value);
  return await handler({ method: "tools/call", params: { name, arguments: args } });
}

beforeEach(() => {
  setFullYoloMode(false);
  clearModelConfigCache();
  updateSettings({ teamCoordination: true });
  clearModelConfigCache();
  freshTeamStore();

  projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-team-tools-"));
  registerProject({ id: projectId, name: "MCP team tools fixture", type: "local", root: projectRoot });
  grantProjectAccess(identity, projectId, ["read", "write", "git", "planning", "execute"]);
  grantProjectAccess(identity, MCP_CONNECTION_PROJECT_ID, ["execute"]);
});

afterEach(() => {
  setFullYoloMode(false);
  freshTeamStore();
  try {
    removeProject(projectId);
  } catch {
    /* already removed */
  }
  try {
    fs.rmSync(projectRoot, { recursive: true, force: true });
  } catch {
    /* transient Windows handle */
  }
  updateSettings({ teamCoordination: true });
  clearModelConfigCache();
});

describe("team MCP exposure", () => {
  it("registers the ten team tools with accurate descriptions and JSON schemas", () => {
    const definitions = MCP_TOOL_DEFINITIONS.filter((definition) =>
      (TEAM_TOOL_NAMES as readonly string[]).includes(definition.name),
    );
    expect(definitions).toHaveLength(TEAM_TOOL_NAMES.length);
    expect(definitions.map((definition) => definition.name).sort()).toEqual(
      [...TEAM_TOOL_NAMES].sort(),
    );
    for (const definition of definitions) {
      expect(definition.description.trim().length, definition.name).toBeGreaterThan(0);
      expect(definition.inputSchema, definition.name).toMatchObject({ type: "object" });
      expect(typeof definition.inputSchema.properties, definition.name).toBe("object");
    }
    // Read tools are narrow; the mutating board tool carries the action enum.
    const taskTool = definitions.find((definition) => definition.name === "superagent_team_task");
    expect(taskTool!.inputSchema.properties.action).toMatchObject({
      type: "string",
      enum: ["add", "add_bulk", "claim", "update", "release", "remove", "list"],
    });
    const messageTool = definitions.find(
      (definition) => definition.name === "superagent_team_message",
    );
    expect(messageTool!.inputSchema.properties.message).toMatchObject({
      type: "string",
      maxLength: 500,
    });
  });

  it("classifies every team tool exactly once: four safe and six dangerous", () => {
    for (const name of TEAM_TOOL_NAMES) {
      expect(MCP_TOOL_CLASSIFICATION[name], name).toBe(TEAM_MCP_TOOL_CLASSIFICATIONS[name]);
    }
    const teamClassifications = Object.keys(MCP_TOOL_CLASSIFICATION).filter((name) =>
      (TEAM_TOOL_NAMES as readonly string[]).includes(name),
    );
    expect(teamClassifications.sort()).toEqual([...TEAM_TOOL_NAMES].sort());
    expect(teamClassifications.filter((name) => MCP_TOOL_CLASSIFICATION[name] === "safe").sort())
      .toEqual([...SAFE_TEAM_TOOLS].sort());
    expect(teamClassifications.filter((name) => MCP_TOOL_CLASSIFICATION[name] === "dangerous").sort())
      .toEqual([...DANGEROUS_TEAM_TOOLS].sort());

    // Annotations follow the classification, so MCP approval UIs cannot
    // misrepresent a mutating board tool as read-only.
    for (const name of SAFE_TEAM_TOOLS) {
      expect(getToolAnnotations(name)).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    }
    for (const name of DANGEROUS_TEAM_TOOLS) {
      expect(getToolAnnotations(name)).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    }
  });

  it("exposes goal amendment and member exit as dangerous tools", () => {
    const amend = MCP_TOOL_DEFINITIONS.find(
      (definition) => definition.name === "superagent_team_goal_amend",
    );
    const leave = MCP_TOOL_DEFINITIONS.find(
      (definition) => definition.name === "superagent_team_leave",
    );
    expect(amend?.inputSchema.required).toContain("expectedRevision");
    expect(leave).toBeDefined();
    expect(MCP_TOOL_CLASSIFICATION.superagent_team_goal_amend).toBe("dangerous");
    expect(MCP_TOOL_CLASSIFICATION.superagent_team_leave).toBe("dangerous");
    expect(getToolAnnotations("superagent_team_goal_amend")).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
    });
    expect(getToolAnnotations("superagent_team_leave")).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
    });
  });

  it("puts exactly the four read tools in a safe-only selection", () => {
    const safeOnly = MCP_TOOL_DEFINITIONS.filter(
      (definition) =>
        (TEAM_TOOL_NAMES as readonly string[]).includes(definition.name) &&
        MCP_TOOL_CLASSIFICATION[definition.name] === "safe",
    ).map((definition) => definition.name);
    expect(safeOnly.sort()).toEqual([...SAFE_TEAM_TOOLS].sort());
    expect(safeOnly).not.toContain("superagent_team_create");
    expect(safeOnly).not.toContain("superagent_team_task");
    expect(safeOnly).not.toContain("superagent_team_message");
    expect(safeOnly).not.toContain("superagent_team_close");
  });

  it("fails closed without touching the team store while the feature flag is disabled", async () => {
    updateSettings({ teamCoordination: false });
    clearModelConfigCache();

    const status = await dispatchTeamMcpTool(
      "superagent_team_status",
      {},
      { identity, sessionId: "disabled-session" },
    );
    expect(status?.isError).toBe(true);
    expect(textOf(status)).toMatch(/team coordination is disabled/i);

    const create = await dispatchTeamMcpTool(
      "superagent_team_create",
      { objective: "must not exist" },
      { identity, sessionId: "disabled-session" },
    );
    expect(create?.isError).toBe(true);
    expect(textOf(create)).toMatch(/team coordination is disabled/i);

    // The same gate holds on the real MCP handler path (dangerous tool with a
    // valid project grant would otherwise be allowed to mutate).
    const server = newServer();
    let viaHandler: any;
    try {
      viaHandler = await callTool(server, "superagent_team_create", { objective: "must not exist" });
    } finally {
      await server.close();
    }
    expect(viaHandler.isError).toBe(true);
    expect(textOf(viaHandler)).toMatch(/team coordination is disabled/i);

    // The gate ran before any store call, so no team database was created.
    expect(fs.existsSync(getTeamDbPath())).toBe(false);
  });

  it("reads a board snapshot over the MCP handler", async () => {
    const team = seedTeam();
    const server = newServer();
    let result: any;
    try {
      result = await callTool(server, "superagent_team_status", {
        teamId: team.id,
        detail: "board",
      });
    } finally {
      await server.close();
    }

    expect(result.isError).not.toBe(true);
    const payload = jsonOf(result);
    expect(payload.ok).toBe(true);
    expect(payload.team.id).toBe(team.id);
    expect(payload.team.status).toBe("open");
    expect(payload.team.goal.objective).toBe("Ship MCP team exposure");
    expect(payload.team.goal.revision).toBe(1);
    expect(payload.counts).toMatchObject({ total: 1, pending: 1, done: 0 });
    expect(payload.tasks.map((task: any) => task.id)).toContain("t1");
    expect(payload.members.map((member: any) => member.agentId)).toContain("lead-agent");
    expect(payload.staleLeases).toEqual([]);
  });

  it("claims a task through the MCP handler under the session actor", async () => {
    const team = seedTeam();
    const server = newServer();
    let result: any;
    try {
      result = await callTool(server, "superagent_team_task", {
        teamId: team.id,
        action: "claim",
        taskId: "t1",
      });
    } finally {
      await server.close();
    }

    expect(result.isError).not.toBe(true);
    const payload = jsonOf(result);
    expect(payload.ok).toBe(true);
    expect(payload.action).toBe("claim");
    expect(payload.task.id).toBe("t1");
    expect(payload.task.status).toBe("claimed");
    expect(payload.task.assignee).toMatch(/^mcp:[0-9a-f]{16}$/);

    const stored = getTask(team.id, "t1");
    expect(stored).toBeDefined();
    expect(stored!.status).toBe("claimed");
    expect(stored!.assignee).toBe(payload.task.assignee);
  });

  it("creates, adds to, messages and closes a team as the MCP lead", async () => {
    const server = newServer();
    try {
      const created = await callTool(server, "superagent_team_create", {
        objective: "Coordinate one file-scoped change",
        acceptance: ["board updated"],
        constraints: ["touch only src/core/mcp"],
      });
      expect(created.isError).not.toBe(true);
      const createdPayload = jsonOf(created);
      const teamId = createdPayload.teamId as string;
      expect(teamId).toBeTruthy();
      expect(createdPayload.team.createdBy).toMatch(/^mcp:[0-9a-f]{16}$/);
      expect(createdPayload.team.goal.constraints).toEqual(["touch only src/core/mcp"]);

      const added = await callTool(server, "superagent_team_task", {
        teamId,
        action: "add",
        title: "Implement the change",
        fileScope: ["src/core/mcp"],
      });
      expect(added.isError).not.toBe(true);
      expect(jsonOf(added).added[0]).toMatchObject({ id: "t1", status: "pending" });

      const message = await callTool(server, "superagent_team_message", {
        teamId,
        kind: "handoff",
        message: "Board is ready.",
      });
      expect(message.isError).not.toBe(true);
      expect(jsonOf(message)).toMatchObject({ ok: true, kind: "handoff", to: "broadcast" });

      const goal = await callTool(server, "superagent_team_goal_get", { teamId });
      expect(goal.isError).not.toBe(true);
      expect(jsonOf(goal)).toMatchObject({ revision: 1 });

      const amended = await callTool(server, "superagent_team_goal_amend", {
        teamId,
        expectedRevision: 1,
        objective: "Coordinate one reviewed change",
        constraints: ["touch only src/core/mcp", "cite file:line"],
      });
      expect(amended.isError).not.toBe(true);
      expect(jsonOf(amended)).toMatchObject({ ok: true, revision: 2 });
      expect(jsonOf(amended).goal.constraints).toContain("cite file:line");

      const staleAmend = await callTool(server, "superagent_team_goal_amend", {
        teamId,
        expectedRevision: 1,
        objective: "Stale write",
      });
      expect(staleAmend.isError).toBe(true);
      expect(textOf(staleAmend)).toContain("revision conflict");

      const closed = await callTool(server, "superagent_team_close", { teamId, outcome: "aborted" });
      expect(closed.isError).not.toBe(true);
      expect(jsonOf(closed)).toMatchObject({ ok: true, status: "closed", outcome: "aborted" });
      expect(getTeam(teamId)!.status).toBe("closed");
    } finally {
      await server.close();
    }
  });
});
