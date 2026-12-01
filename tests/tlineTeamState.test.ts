/**
 * T-Line team exposure: the read-only `/api/team/state` projection, its
 * capability declaration, and the task-runtime worker tool subset.
 *
 * The route is a thin gate around `buildTeamStatePayload`, so the projection is
 * tested directly (same board data, no server needed) and the gate is tested
 * through `handleServerRoute` with injected session resolvers.
 *
 * Each test gets its own config dir because the team store and the model config
 * cache are keyed by path: deleting one shared `teams.db` is not enough when the
 * route module and the test module hold separate store connections.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "fs";
import path from "path";
import http from "http";
import { URL } from "url";
import {
  buildTeamStatePayload,
  emptyTeamStatePayload,
  handleServerRoute,
} from "../src/serverRoutes.js";
import {
  resetTeamStoreForTests,
  createTeam,
  joinTeam,
  addTasks,
  claimTask,
  updateTask,
  listTasks,
} from "../src/core/team/teamStore.js";
import { isTeamCoordinationEnabled, resolveActiveTeamId } from "../src/core/team/teamContext.js";
import {
  buildTlineCapabilityManifest,
  TLINE_HTTP_ACTIONS,
} from "../src/core/channels/tlineCapabilities.js";
import { clearModelConfigCache, updateSettings } from "../src/core/config/jsonConfig.js";
import { teamWorkerTools } from "../src/core/tools/teamTools.js";
import { getAssistantTaskDomain } from "../src/core/assistant/assistantTaskDomains.js";
import {
  TASK_RUNTIME_TEAM_TOOL_NAMES,
  taskRuntimeTeamToolNames,
  filterTaskRuntimeTools,
} from "../src/core/assistant/assistantTaskRuntime.js";

const WORKSPACE = "D:\\project-tline";
const BASE_CONFIG_DIR = process.env.SUPERAGENT_CONFIG_DIR || path.join(process.cwd(), "tests", `temp-team-state-${process.pid}`);
let configDirCounter = 0;
let activeConfigDir = "";

/** Point the store and settings at a never-used directory for this test. */
function freshConfigDir(): void {
  resetTeamStoreForTests();
  clearModelConfigCache();
  configDirCounter += 1;
  activeConfigDir = path.join(BASE_CONFIG_DIR, `team-state-${process.pid}-${configDirCounter}`);
  fs.mkdirSync(activeConfigDir, { recursive: true });
  process.env.SUPERAGENT_CONFIG_DIR = activeConfigDir;
  updateSettings({ teamCoordination: true });
}

/** t1 claimed by worker-1 (with two blockers), t2 waiting on t1, t3 done. */
function seedBoard() {
  const team = createTeam({
    objective: "Ship the T-Line team board",
    acceptance: ["counts match listTasks"],
    createdBy: "lead",
    now: 1_000_000,
  });
  joinTeam(team.id, { agentId: "lead", typeName: "primary", role: "lead" }, 1_000_000);
  joinTeam(team.id, { agentId: "worker-1", typeName: "coder", role: "coder" }, 1_000_100);
  addTasks(team.id, [
    { title: "Implement the route", fileScope: ["src/serverRoutes.ts"] },
    { title: "Write tests", dependsOn: ["t1"] },
    { title: "Document the payload" },
  ], "lead", 1_000_200);
  claimTask(team.id, "t1", "worker-1");
  updateTask(team.id, "t1", { addBlockers: ["needs fixture", "review pending"] }, "worker-1");
  updateTask(team.id, "t3", { status: "done", evidence: ["docs/wiki updated"] }, "lead", { isLead: true });
  return team;
}

function makeTlineContext(session: any, workspace: string = WORKSPACE) {
  const response = { status: 0, data: undefined as any };
  const ctx: any = {
    activeSessions: new Map(),
    lastActiveWorkspace: workspace,
    setLastActiveWorkspace: () => {},
    isBrowseDialogOpen: false,
    setIsBrowseDialogOpen: () => {},
    serverDefaultClientMode: "tline",
    sseClients: new Set(),
    sseClientContexts: new Map(),
    browserInstances: new Map(),
    pendingPermissions: new Map(),
    pendingQuestions: new Map(),
    pendingBrowserControls: new Map(),
    replaySessionEvents: () => {},
    resolveSession: () => session,
    resolveWorkspacePath: () => workspace,
    resolveClientMode: () => "tline",
    createAgentForMode: async () => { throw new Error("unused in team_state tests"); },
    broadcastEvent: () => {},
    sendJSON: (_res: any, status: number, data: any) => {
      response.status = status;
      response.data = data;
    },
    readBody: async () => "",
    executeBrowserControlOnClient: async () => "",
    killVisionServerProcess: () => {},
  };
  return { ctx, response };
}

function makeReq(method = "GET"): http.IncomingMessage {
  return {
    method,
    headers: { "x-workspace-path": WORKSPACE },
    url: "/api/team/state",
  } as unknown as http.IncomingMessage;
}

/** Minimal ServerResponse: only the headers are used by this route. */
function makeRes() {
  return { setHeader: () => {} } as unknown as http.ServerResponse;
}

async function callTeamState(ctx: any, query: string, method = "GET") {
  const url = new URL(`http://localhost/api/team/state${query}`);
  await handleServerRoute(makeReq(method), makeRes(), "/api/team/state", url, ctx);
}

const tlineSession = () => ({ sessionId: "sess-tline", workspace: WORKSPACE, clientMode: "tline" });

describe("GET /api/team/state read model", () => {
  beforeEach(() => {
    freshConfigDir();
  });

  afterEach(() => {
    resetTeamStoreForTests();
    clearModelConfigCache();
    process.env.SUPERAGENT_CONFIG_DIR = BASE_CONFIG_DIR;
  });

  it("returns the documented shape with counts that match listTasks for a seeded board", async () => {
    const team = seedBoard();
    const payload = await buildTeamStatePayload();
    expect(payload).not.toBeNull();
    const board = payload!;

    expect(Object.keys(board)).toEqual(["team", "members", "tasks", "counts"]);
    expect(board.team).toEqual({
      id: team.id,
      status: "open",
      goal: {
        objective: "Ship the T-Line team board",
        acceptance: ["counts match listTasks"],
        revision: 1,
      },
    });

    const worker = board.members.find((member) => member.agentId === "worker-1");
    expect(worker).toEqual({
      agentId: "worker-1",
      role: "coder",
      status: "active",
      currentTaskId: "t1",
    });
    expect(board.members.find((member) => member.agentId === "lead")?.currentTaskId).toBeNull();

    const t1 = board.tasks.find((task) => task.id === "t1")!;
    expect(t1.title).toBe("Implement the route");
    expect(t1.status).toBe("claimed");
    expect(t1.assignee).toBe("worker-1");
    expect(typeof t1.leaseExpiresAt).toBe("number");
    expect(t1.dependsOn).toEqual([]);
    // `blockers` is a count of the stored strings, not the strings themselves.
    expect(t1.blockers).toBe(2);

    const t2 = board.tasks.find((task) => task.id === "t2")!;
    expect(t2.status).toBe("pending");
    expect(t2.assignee).toBeNull();
    expect(t2.leaseExpiresAt).toBeNull();
    expect(t2.dependsOn).toEqual(["t1"]);

    expect(board.counts).toEqual({ total: 3, pending: 1, claimed: 1, done: 1 });

    // Same source of truth as the agent-facing board, never re-derived.
    const raw = listTasks(team.id);
    expect(raw).toHaveLength(3);
    expect(board.counts.total).toBe(raw.length);
    expect(board.counts.pending).toBe(raw.filter((task) => task.status === "pending").length);
    expect(board.counts.claimed).toBe(
      raw.filter((task) => task.status === "claimed" || task.status === "in_progress").length,
    );
    expect(board.counts.done).toBe(raw.filter((task) => task.status === "done").length);
    expect(board.tasks.map((task) => task.id)).toEqual(raw.map((task) => task.id));
  });

  it("returns an empty board (not an error) when the flag is off or no team exists", async () => {
    // No team at all.
    expect(await buildTeamStatePayload()).toEqual(emptyTeamStatePayload());

    // A real board, but the feature flag is off: hide everything, never throw.
    seedBoard();
    expect(resolveActiveTeamId()).toBeDefined();
    updateSettings({ teamCoordination: false });
    expect(isTeamCoordinationEnabled()).toBe(false);
    const off = await buildTeamStatePayload();
    expect(off).toEqual({
      team: null,
      members: [],
      tasks: [],
      counts: { total: 0, pending: 0, claimed: 0, done: 0 },
    });
    expect(off!.tasks).not.toContainEqual(expect.objectContaining({ id: "t1" }));
  });

  it("rejects a teamId that is not the active team instead of serving another board", async () => {
    const team = seedBoard();
    expect(await buildTeamStatePayload(team.id)).not.toBeNull();
    expect(await buildTeamStatePayload("team-someone-else")).toBeNull();
  });
});

describe("GET /api/team/state route gate", () => {
  beforeEach(() => {
    freshConfigDir();
  });

  afterEach(() => {
    resetTeamStoreForTests();
    clearModelConfigCache();
    process.env.SUPERAGENT_CONFIG_DIR = BASE_CONFIG_DIR;
  });

  it("serves the board to an active T-Line session for the resolved workspace", async () => {
    const team = seedBoard();
    const { ctx, response } = makeTlineContext(tlineSession());
    await callTeamState(ctx, "");
    expect(response.status).toBe(200);
    expect(response.data.team.id).toBe(team.id);
    expect(response.data.counts).toEqual({ total: 3, pending: 1, claimed: 1, done: 1 });

    // A client may poll with the active id, but cannot name a different board.
    await callTeamState(ctx, `?teamId=${encodeURIComponent(team.id)}`);
    expect(response.status).toBe(200);
    await callTeamState(ctx, "?teamId=team-someone-else");
    expect(response.status).toBe(403);
    expect(response.data.team).toBeUndefined();
  });

  it("fails closed without an active T-Line session or on a workspace mismatch", async () => {
    seedBoard();

    const unauthenticated = makeTlineContext(null);
    await callTeamState(unauthenticated.ctx, "");
    expect(unauthenticated.response.status).toBe(403);
    expect(unauthenticated.response.data.team).toBeUndefined();

    const wrongMode = makeTlineContext({ sessionId: "sess-1", workspace: WORKSPACE, clientMode: "single" });
    await callTeamState(wrongMode.ctx, "");
    expect(wrongMode.response.status).toBe(403);

    const otherWorkspace = makeTlineContext({ sessionId: "sess-1", workspace: "D:\\other-project", clientMode: "tline" });
    await callTeamState(otherWorkspace.ctx, "");
    expect(otherWorkspace.response.status).toBe(403);

    const post = makeTlineContext(tlineSession());
    await callTeamState(post.ctx, "", "POST");
    expect(post.response.status).toBe(405);
  });

  it("renders an empty 200 board, not a 404, when the layer is off", async () => {
    seedBoard();
    updateSettings({ teamCoordination: false });
    const { ctx, response } = makeTlineContext(tlineSession());
    await callTeamState(ctx, "");
    expect(response.status).toBe(200);
    expect(response.data).toEqual(emptyTeamStatePayload());
  });
});

describe("team_state capability manifest", () => {
  it("declares the read-only action and includes it in the manifest", () => {
    const action = TLINE_HTTP_ACTIONS.find((entry) => entry.id === "team_state");
    expect(action).toMatchObject({
      method: "GET",
      path: "/api/team/state",
      access: "read",
    });
    const manifest = buildTlineCapabilityManifest("1.0.0-test");
    expect(manifest.httpActions.find((entry) => entry.id === "team_state")).toBeDefined();
    // Additive action: the contract generation does not change.
    expect(manifest.schemaVersion).toBe(1);
  });
});

describe("T-Line task runtime team tools", () => {
  it("gives the implementation domain exactly the five worker tools", () => {
    const coding = getAssistantTaskDomain("coding");
    const names = taskRuntimeTeamToolNames(coding.id, true);
    expect(names).toHaveLength(5);
    expect(names).toEqual([...TASK_RUNTIME_TEAM_TOOL_NAMES]);
    expect(names).not.toContain("team_create");
    expect(names).not.toContain("team_close");
    expect(names).not.toContain("team_goal");

    // Non-implementation domains and a disabled layer get no team tools.
    expect(taskRuntimeTeamToolNames(getAssistantTaskDomain("analysis").id, true)).toEqual([]);
    expect(taskRuntimeTeamToolNames(getAssistantTaskDomain("coding").id, false)).toEqual([]);
  });

  it("filters the model catalog and the executor allowlist to those five tools", () => {
    const coding = getAssistantTaskDomain("coding");
    const teamToolNames = taskRuntimeTeamToolNames(coding.id, true);
    const catalog = [
      { name: "read" },
      { name: "write" },
      ...teamWorkerTools,
      { name: "team_create" },
      { name: "team_close" },
    ];
    const { tools, allowed } = filterTaskRuntimeTools(catalog, coding.toolNames, teamToolNames);
    const exposedTeamTools = tools
      .map((tool) => tool.name)
      .filter((name) => name.startsWith("team_"))
      .sort();
    expect(exposedTeamTools).toEqual([...TASK_RUNTIME_TEAM_TOOL_NAMES].sort());
    expect(allowed.has("team_create")).toBe(false);
    expect(allowed.has("team_close")).toBe(false);
    expect(allowed.has("team_goal")).toBe(false);
    for (const name of TASK_RUNTIME_TEAM_TOOL_NAMES) expect(allowed.has(name)).toBe(true);
    // The base domain allowlist is unchanged and still governs other tools.
    expect(tools.map((tool) => tool.name)).toContain("read");
    expect(tools.map((tool) => tool.name)).not.toContain("write");
  });
});
