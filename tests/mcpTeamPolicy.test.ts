import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CallToolRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import {
  MCP_TOOL_DEFINITIONS,
  createSuperagentMcpServer,
} from "../src/core/mcp/superagentMcpServer.js";
import {
  TEAM_MCP_TOOL_CLASSIFICATIONS,
  dispatchTeamMcpTool,
} from "../src/core/mcp/tools/teamMcpTools.js";
import { runWithMcpWorkspace } from "../src/core/mcp/tools/workspaceContext.js";
import {
  R1_OWNER_TOOLS,
  isR1OwnerToolCallAllowed,
} from "../src/core/mcp/mcpSafeOwnerPolicy.js";
import {
  MCP_GATEWAY_EAGER_CORE_TOOL_NAMES,
  isGatewayInitiallyAdvertisedTool,
} from "../src/core/mcp/mcpToolGateway.js";
import { createMcpAuditLogger } from "../src/core/mcp/mcpHttpTransport.js";
import {
  addTasks,
  createTeam,
  getTeam,
  getTeamDbPath,
  listEvents,
  listTeams,
  resetTeamStoreForTests,
} from "../src/core/team/teamStore.js";
import { MAX_MESSAGE_CHARS } from "../src/core/team/teamTypes.js";
import { clearModelConfigCache, updateSettings } from "../src/core/config/jsonConfig.js";
import { grantProjectAccess } from "../src/core/project/projectAccessPolicy.js";
import { registerProject, removeProject } from "../src/core/project/projectRegistry.js";

const TEAM_TOOL_NAMES = Object.keys(TEAM_MCP_TOOL_CLASSIFICATIONS);

const SAFE_TEAM_TOOLS = [
  "superagent_team_status",
  "superagent_team_inbox",
  "superagent_team_goal_get",
  "superagent_team_task_list",
] as const;

const DANGEROUS_TEAM_TOOLS = [
  "superagent_team_create",
  "superagent_team_task",
  "superagent_team_message",
  "superagent_team_close",
] as const;

const identity = {
  mode: "oauth" as const,
  subject: "mcp-team-policy-fixture-identity",
  scopes: ["mcp:tools", "mcp:tools:write"],
};

const readOnlyIdentity = {
  mode: "oauth" as const,
  subject: "mcp-team-policy-fixture-identity",
  scopes: ["mcp:tools"],
};

const projectId = "mcp-team-policy-fixture";
const workspaceSessionId = "mcp-team-policy-session";

type McpServer = ReturnType<typeof createSuperagentMcpServer>;

let workspaceRoot: string;
let isolatedConfigDir: string;
let priorConfigDir: string | undefined;

function textOf(result: any): string {
  return result?.content?.[0]?.text ?? "";
}

function jsonOf(result: any): any {
  return JSON.parse(textOf(result));
}

async function callTool(
  server: McpServer,
  name: string,
  args: Record<string, unknown> = {},
): Promise<any> {
  const handler = (server as any)._requestHandlers.get(CallToolRequestSchema.shape.method.value);
  return await handler({ method: "tools/call", params: { name, arguments: args } });
}

async function listTools(server: McpServer): Promise<string[]> {
  const handler = (server as any)._requestHandlers.get("tools/list");
  return (await handler({ method: "tools/list", params: {} })).tools.map(
    (tool: any) => tool.name as string,
  );
}

beforeEach(() => {
  // The Bun sqlite driver keeps the teams.db file handle after close(), so
  // deleting the db file in place is not a reliable reset on Windows. Each test
  // gets its own config directory instead: the store then opens a brand-new db.
  resetTeamStoreForTests();
  priorConfigDir = process.env.SUPERAGENT_CONFIG_DIR;
  isolatedConfigDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-team-policy-config-"));
  process.env.SUPERAGENT_CONFIG_DIR = isolatedConfigDir;
  clearModelConfigCache();
  updateSettings({ teamCoordination: true });
  clearModelConfigCache();

  workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-team-policy-"));
  registerProject({ id: projectId, name: "MCP team policy fixture", type: "local", root: workspaceRoot });
  grantProjectAccess(identity, projectId, ["read", "write", "git", "planning", "execute"]);
});

afterEach(() => {
  resetTeamStoreForTests();
  try {
    removeProject(projectId);
  } catch {
    /* already removed */
  }
  try {
    fs.rmSync(workspaceRoot, { recursive: true, force: true });
  } catch {
    /* transient Windows handle */
  }
  if (priorConfigDir === undefined) delete process.env.SUPERAGENT_CONFIG_DIR;
  else process.env.SUPERAGENT_CONFIG_DIR = priorConfigDir;
  clearModelConfigCache();
  try {
    fs.rmSync(isolatedConfigDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  } catch {
    /* the worker temp home is cleaned by the global setup */
  }
});

describe("A: team MCP workspace pass-through", () => {
  it("persists the workspace the MCP server resolved on a new board", async () => {
    const server = createSuperagentMcpServer({
      workspace: workspaceRoot,
      authMode: "oauth",
      getIdentity: () => identity,
      toolExposure: "full",
    });
    try {
      const created = await callTool(server, "superagent_team_create", {
        objective: "Board owned by the caller workspace",
      });
      expect(created.isError).not.toBe(true);
      const teamId = jsonOf(created).teamId as string;
      expect(getTeam(teamId)!.workspace).toBe(path.resolve(workspaceRoot));
      expect(listTeams(path.resolve(workspaceRoot)).map((team) => team.id)).toContain(teamId);
    } finally {
      await server.close();
    }
  });

  it("resolves the default board inside the caller workspace and keeps legacy NULL boards visible", async () => {
    const wsA = path.join(workspaceRoot, "workspace-a");
    const wsB = path.join(workspaceRoot, "workspace-b");
    const wsC = path.join(workspaceRoot, "workspace-c");
    for (const workspace of [wsA, wsB, wsC]) fs.mkdirSync(workspace, { recursive: true });

    // Legacy, profile-wide row (workspace IS NULL) created first, so it is the
    // oldest candidate everywhere and stays resolvable from a workspace with no
    // board of its own.
    const legacy = createTeam({
      objective: "legacy profile-wide board",
      createdBy: "legacy-agent",
      now: 1_000_000,
    });

    const createIn = (workspace: string, objective: string) =>
      runWithMcpWorkspace(workspace, () =>
        dispatchTeamMcpTool(
          "superagent_team_create",
          { objective },
          { identity, sessionId: workspaceSessionId },
        ),
      );

    // A is created first, B second: B is globally newest, so a workspace-less
    // default resolution would hand B's board to the A caller.
    const createdA = await createIn(wsA, "workspace A board");
    const createdB = await createIn(wsB, "workspace B board");
    expect(createdA?.isError).not.toBe(true);
    expect(createdB?.isError).not.toBe(true);
    const teamA = jsonOf(createdA).teamId as string;
    const teamB = jsonOf(createdB).teamId as string;
    expect(getTeam(teamA)!.workspace).toBe(wsA);
    expect(getTeam(teamB)!.workspace).toBe(wsB);

    const statusA = await runWithMcpWorkspace(wsA, () =>
      dispatchTeamMcpTool(
        "superagent_team_status",
        {},
        { identity, sessionId: workspaceSessionId },
      ),
    );
    expect(statusA?.isError).not.toBe(true);
    expect(jsonOf(statusA).team.id).toBe(teamA);

    const statusB = await runWithMcpWorkspace(wsB, () =>
      dispatchTeamMcpTool(
        "superagent_team_goal_get",
        {},
        { identity, sessionId: workspaceSessionId },
      ),
    );
    expect(statusB?.isError).not.toBe(true);
    expect(jsonOf(statusB).teamId).toBe(teamB);

    // A workspace with no board of its own still falls back to the legacy row.
    const legacyRead = await runWithMcpWorkspace(wsC, () =>
      dispatchTeamMcpTool(
        "superagent_team_task_list",
        {},
        { identity, sessionId: workspaceSessionId },
      ),
    );
    expect(legacyRead?.isError).not.toBe(true);
    expect(jsonOf(legacyRead).teamId).toBe(legacy.id);
  });
});

describe("B: explicit MCP owner allowlist is a hard ceiling for team tools", () => {
  it("denies and audits team tools outside the allowlist without touching the store, even with --allow-dangerous", async () => {
    const audits: any[] = [];
    const server = createSuperagentMcpServer({
      workspace: workspaceRoot,
      authMode: "oauth",
      getIdentity: () => identity,
      // The listener's legacy dangerous flag must never widen an explicit list.
      allowDangerous: true,
      toolExposure: "full",
      allowedTools: ["superagent_team_status"],
      onToolCall: (entry) => audits.push(entry),
    });
    try {
      const listed = await listTools(server);
      expect(listed).toContain("superagent_team_status");
      for (const name of DANGEROUS_TEAM_TOOLS) expect(listed).not.toContain(name);
      for (const name of SAFE_TEAM_TOOLS.filter((entry) => entry !== "superagent_team_status")) {
        expect(listed).not.toContain(name);
      }

      await expect(
        callTool(server, "superagent_team_create", { objective: "must not exist" }),
      ).rejects.toThrow(/allowlist/i);
      await expect(
        callTool(server, "superagent_team_task", { action: "add", title: "must not exist" }),
      ).rejects.toThrow(/allowlist/i);
      await expect(
        callTool(server, "superagent_team_task_list", { teamId: "team-not-in-list" }),
      ).rejects.toThrow(/allowlist/i);

      // Denial happens before dispatch: no team store was opened or mutated.
      expect(fs.existsSync(getTeamDbPath())).toBe(false);
      expect(listTeams()).toHaveLength(0);

      for (const name of ["superagent_team_create", "superagent_team_task", "superagent_team_task_list"]) {
        const denial = audits.find((entry) => entry.tool === name);
        expect(denial, name).toMatchObject({
          authorizationDecision: "denied",
          errorCode: "mcp_owner_allowlist_denied",
          args: {},
        });
      }
    } finally {
      await server.close();
    }
  });

  it("keeps the ceiling directional: a listed dangerous tool does not unlock the omitted safe read", async () => {
    const server = createSuperagentMcpServer({
      workspace: workspaceRoot,
      authMode: "oauth",
      getIdentity: () => identity,
      allowDangerous: true,
      toolExposure: "full",
      allowedTools: ["superagent_team_task"],
    });
    try {
      await expect(callTool(server, "superagent_team_status", {})).rejects.toThrow(/allowlist/i);
      // The explicitly listed tool remains visible even though its own
      // execution policy is untouched by this test.
      expect(await listTools(server)).toContain("superagent_team_task");
    } finally {
      await server.close();
    }
  });
});

describe("C: team MCP calls produce bounded audit records", () => {
  it("records tool name, teamId and taskId, and never stores the full long message body", async () => {
    const auditDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-team-audit-"));
    const auditPath = path.join(auditDir, "mcp-audit.jsonl");
    const audit = createMcpAuditLogger(auditPath);
    const server = createSuperagentMcpServer({
      workspace: workspaceRoot,
      authMode: "oauth",
      getIdentity: () => identity,
      allowDangerous: true,
      toolExposure: "full",
      onToolCall: audit,
    });
    try {
      const created = await callTool(server, "superagent_team_create", {
        objective: "Audit the shared board",
      });
      expect(created.isError).not.toBe(true);
      const teamId = jsonOf(created).teamId as string;

      const added = await callTool(server, "superagent_team_task", {
        teamId,
        action: "add",
        title: "Audit task row",
      });
      expect(added.isError).not.toBe(true);
      const taskId = jsonOf(added).added[0].id as string;

      const claimed = await callTool(server, "superagent_team_task", {
        teamId,
        action: "claim",
        taskId,
      });
      expect(claimed.isError).not.toBe(true);

      const sentinel = "AUDIT_LONG_BODY_TAIL_MUST_NOT_SURVIVE";
      const longMessage = `${"m".repeat(4_000)}${sentinel}`;
      const posted = await callTool(server, "superagent_team_message", {
        teamId,
        kind: "note",
        message: longMessage,
      });
      expect(posted.isError).not.toBe(true);

      // The stored board body is capped by the team store's own message limit.
      const messageEvent = listEvents(teamId, 0, 200).find((event) => event.kind === "message");
      expect(messageEvent).toBeDefined();
      expect(String(messageEvent!.payload.message)).toHaveLength(MAX_MESSAGE_CHARS);
      expect(String(messageEvent!.payload.message)).not.toContain(sentinel);

      const records = fs
        .readFileSync(auditPath, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));

      const createRecord = records.find((record) => record.tool === "superagent_team_create");
      expect(createRecord).toBeDefined();
      expect(String(createRecord.args)).toContain("Audit the shared board");

      const taskRecord = records.find(
        (record) => record.tool === "superagent_team_task"
          && String(record.args).includes(teamId)
          && String(record.args).includes(taskId),
      );
      expect(taskRecord, "audit record with teamId and taskId").toBeDefined();

      const messageRecord = records.filter(
        (record) => record.tool === "superagent_team_message",
      ).at(-1);
      expect(messageRecord).toBeDefined();
      expect(String(messageRecord.args)).toContain(teamId);
      // summarizeArgs() caps long strings: the 4k body is neither kept whole
      // nor reduced to an unbounded summary line.
      expect(String(messageRecord.args)).not.toContain(sentinel);
      expect(Buffer.byteLength(String(messageRecord.args), "utf8")).toBeLessThan(600);
      expect(fs.readFileSync(auditPath, "utf8")).not.toContain(sentinel);
    } finally {
      await server.close();
      fs.rmSync(auditDir, { recursive: true, force: true });
    }
  });
});

describe("D: safe-owner team read access", () => {
  it("lists exactly the four safe team tools in R1_OWNER_TOOLS and none of the dangerous four", () => {
    const teamEntries = R1_OWNER_TOOLS.filter((name) => TEAM_TOOL_NAMES.includes(name));
    expect(teamEntries.slice().sort()).toEqual([...SAFE_TEAM_TOOLS].sort());
    expect(teamEntries).toHaveLength(4);
    for (const name of DANGEROUS_TEAM_TOOLS) expect(R1_OWNER_TOOLS).not.toContain(name);

    for (const name of SAFE_TEAM_TOOLS) {
      expect(isR1OwnerToolCallAllowed(name, { teamId: "team-fixture" }, workspaceRoot), name).toBe(true);
    }
    for (const name of DANGEROUS_TEAM_TOOLS) {
      expect(isR1OwnerToolCallAllowed(name, { objective: "fixture" }, workspaceRoot), name).toBe(false);
    }
  });

  it("lets a safe-only owner dispatch a team read but rejects every team mutation", async () => {
    const board = createTeam({
      objective: "Safe owner read",
      createdBy: "lead-agent",
      workspace: path.resolve(workspaceRoot),
    });
    addTasks(board.id, [{ title: "Readable task" }], "lead-agent");

    const server = createSuperagentMcpServer({
      workspace: workspaceRoot,
      authMode: "oauth",
      getIdentity: () => readOnlyIdentity,
      allowDangerous: false,
      lockSafeTools: true,
      allowedTools: [...R1_OWNER_TOOLS],
      toolExposure: "full",
    });
    try {
      const listed = await listTools(server);
      for (const name of SAFE_TEAM_TOOLS) expect(listed).toContain(name);
      for (const name of DANGEROUS_TEAM_TOOLS) expect(listed).not.toContain(name);

      const read = await callTool(server, "superagent_team_task_list", { teamId: board.id });
      expect(read.isError).not.toBe(true);
      expect(jsonOf(read)).toMatchObject({ ok: true, teamId: board.id, count: 1 });

      for (const name of DANGEROUS_TEAM_TOOLS) {
        const args = name === "superagent_team_create" ? { objective: "must not exist" } : {};
        await expect(callTool(server, name, args), name).rejects.toThrow(/Safe-only/i);
      }
      // Only the seeded board exists; the safe-only owner cannot mutate it.
      expect(listTeams()).toHaveLength(1);
      expect(getTeam(board.id)!.tasks).toHaveLength(1);
    } finally {
      await server.close();
    }
  });
});

describe("E: gateway eager advertisement split", () => {
  it("eagerly advertises the four safe team tools and keeps the dangerous four search-only", async () => {
    for (const name of SAFE_TEAM_TOOLS) {
      expect(isGatewayInitiallyAdvertisedTool(name), name).toBe(true);
      expect(MCP_GATEWAY_EAGER_CORE_TOOL_NAMES, name).toContain(name);
    }
    for (const name of DANGEROUS_TEAM_TOOLS) {
      expect(isGatewayInitiallyAdvertisedTool(name), name).toBe(false);
    }
    expect(MCP_TOOL_DEFINITIONS.filter((tool) => TEAM_TOOL_NAMES.includes(tool.name)))
      .toHaveLength(TEAM_TOOL_NAMES.length);

    const server = createSuperagentMcpServer({
      workspace: workspaceRoot,
      toolExposure: "gateway",
      authMode: "oauth",
      getIdentity: () => identity,
      allowDangerous: true,
    });
    try {
      const listed = await listTools(server);
      for (const name of SAFE_TEAM_TOOLS) expect(listed).toContain(name);
      for (const name of DANGEROUS_TEAM_TOOLS) expect(listed).not.toContain(name);

      // The mutating team tools remain discoverable through gateway search.
      const search = jsonOf(await callTool(server, "superagent_tool_search", {
        query: "team",
        limit: 20,
      }));
      const found = search.tools.map((entry: any) => entry.name);
      for (const name of TEAM_TOOL_NAMES) expect(found, name).toContain(name);

      const described = await callTool(server, "superagent_tool_describe", {
        name: "superagent_team_create",
      });
      expect(described.isError).not.toBe(true);
      expect(jsonOf(described).name).toBe("superagent_team_create");
    } finally {
      await server.close();
    }
  });
});
