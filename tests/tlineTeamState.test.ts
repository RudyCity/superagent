/**
 * T-Line team exposure: the read-only `/api/team/state` projection, its
 * capability declaration.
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

const WORKSPACE = "D:\\project-tline";
const WORKSPACE_A = "D:\\project-tline-alpha";
const WORKSPACE_B = "D:\\project-tline-beta";
const WORKSPACE_EMPTY = "D:\\project-tline-empty";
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

/** A T-Line session (and route context) bound to one specific workspace. */
function makeWorkspaceContext(workspace: string) {
  return makeTlineContext({ sessionId: `sess-${path.basename(workspace)}`, workspace, clientMode: "tline" }, workspace);
}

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

describe("GET /api/team/state workspace scope", () => {
  beforeEach(() => {
    freshConfigDir();
  });

  afterEach(() => {
    resetTeamStoreForTests();
    clearModelConfigCache();
    process.env.SUPERAGENT_CONFIG_DIR = BASE_CONFIG_DIR;
  });

  it("serves only the session workspace's board, never another workspace's", async () => {
    const alpha = createTeam({ objective: "Alpha board", createdBy: "lead", now: 1_000, workspace: WORKSPACE_A });
    const beta = createTeam({ objective: "Beta board", createdBy: "lead", now: 2_000, workspace: WORKSPACE_B });

    // Beta is the newest open board profile-wide, so a workspace-blind lookup
    // would hand Beta's board to an Alpha session. Both scopes now differ.
    expect(resolveActiveTeamId()).toBe(beta.id);
    expect(resolveActiveTeamId(undefined, WORKSPACE_A)).toBe(alpha.id);
    expect(resolveActiveTeamId(undefined, WORKSPACE_B)).toBe(beta.id);

    expect((await buildTeamStatePayload(undefined, WORKSPACE_A))!.team!.id).toBe(alpha.id);
    expect((await buildTeamStatePayload(undefined, WORKSPACE_B))!.team!.id).toBe(beta.id);
    expect(await buildTeamStatePayload(undefined, WORKSPACE_EMPTY)).toEqual(emptyTeamStatePayload());

    const a = makeWorkspaceContext(WORKSPACE_A);
    await callTeamState(a.ctx, "");
    expect(a.response.status).toBe(200);
    expect(a.response.data.team.id).toBe(alpha.id);
    expect(a.response.data.team.goal.objective).toBe("Alpha board");

    const b = makeWorkspaceContext(WORKSPACE_B);
    await callTeamState(b.ctx, "");
    expect(b.response.status).toBe(200);
    expect(b.response.data.team.id).toBe(beta.id);
    expect(b.response.data.team.goal.objective).toBe("Beta board");
  });

  it("keeps a legacy workspace-less board visible from any workspace", async () => {
    const legacy = createTeam({ objective: "Legacy profile-wide board", createdBy: "lead", now: 1_000 });
    const alpha = createTeam({ objective: "Alpha board", createdBy: "lead", now: 2_000, workspace: WORKSPACE_A });
    expect(legacy.workspace).toBeUndefined();

    // Alpha's own newer board wins there; a foreign workspace resolves the
    // legacy row. The NULL-workspace rule is the store's, not re-implemented.
    expect((await buildTeamStatePayload(undefined, WORKSPACE_A))!.team!.id).toBe(alpha.id);
    expect((await buildTeamStatePayload(undefined, WORKSPACE_B))!.team!.id).toBe(legacy.id);

    const b = makeWorkspaceContext(WORKSPACE_B);
    await callTeamState(b.ctx, "");
    expect(b.response.status).toBe(200);
    expect(b.response.data.team.id).toBe(legacy.id);

    // The legacy id may be polled explicitly from that workspace, but it fails
    // closed where it is not the active team (Alpha has its own newer board).
    await callTeamState(b.ctx, `?teamId=${encodeURIComponent(legacy.id)}`);
    expect(b.response.status).toBe(200);
    expect(await buildTeamStatePayload(legacy.id, WORKSPACE_A)).toBeNull();
  });

  it("fails closed when an explicit teamId is not the active team for that workspace", async () => {
    const alpha = createTeam({ objective: "Alpha board", createdBy: "lead", now: 1_000, workspace: WORKSPACE_A });
    const beta = createTeam({ objective: "Beta board", createdBy: "lead", now: 2_000, workspace: WORKSPACE_B });

    // "Validate, don't look up": another workspace's id is a mismatch, not a
    // board to serve, and the same workspace's id still polls normally.
    expect(await buildTeamStatePayload(alpha.id, WORKSPACE_B)).toBeNull();
    expect((await buildTeamStatePayload(beta.id, WORKSPACE_B))!.team!.id).toBe(beta.id);

    const b = makeWorkspaceContext(WORKSPACE_B);
    await callTeamState(b.ctx, `?teamId=${encodeURIComponent(alpha.id)}`);
    expect(b.response.status).toBe(403);
    expect(b.response.data).toEqual({
      success: false,
      error: "Requested team is not the active team for this workspace.",
    });
    await callTeamState(b.ctx, `?teamId=${encodeURIComponent(beta.id)}`);
    expect(b.response.status).toBe(200);
    expect(b.response.data.team.id).toBe(beta.id);
  });

  it("answers an empty 200 board for a workspace with no board, never another workspace's", async () => {
    const alpha = createTeam({ objective: "Alpha board", createdBy: "lead", now: 1_000, workspace: WORKSPACE_A });
    expect(await buildTeamStatePayload(undefined, WORKSPACE_EMPTY)).toEqual(emptyTeamStatePayload());

    const empty = makeWorkspaceContext(WORKSPACE_EMPTY);
    await callTeamState(empty.ctx, "");
    expect(empty.response.status).toBe(200);
    expect(empty.response.data).toEqual({
      team: null,
      members: [],
      tasks: [],
      counts: { total: 0, pending: 0, claimed: 0, done: 0 },
    });

    // No active board for this workspace short-circuits to the empty board
    // before the teamId comparison, so naming Alpha's board cannot surface it.
    await callTeamState(empty.ctx, `?teamId=${encodeURIComponent(alpha.id)}`);
    expect(empty.response.status).toBe(200);
    expect(empty.response.data).toEqual(emptyTeamStatePayload());
  });
});

describe("GET /api/team/state session scope", () => {
  beforeEach(() => {
    freshConfigDir();
  });

  afterEach(() => {
    resetTeamStoreForTests();
    clearModelConfigCache();
    process.env.SUPERAGENT_CONFIG_DIR = BASE_CONFIG_DIR;
  });

  it("serves each Core session its own board, never a newer board from another session", async () => {
    const alpha = createTeam({ objective: "Alpha session board", createdBy: "lead", now: 1_000, workspace: WORKSPACE_A, sessionId: "sess-alpha" });
    const beta = createTeam({ objective: "Beta session board", createdBy: "lead", now: 2_000, workspace: WORKSPACE_A, sessionId: "sess-beta" });

    // Beta is newest on this workspace; a session-blind lookup would hand it
    // to Alpha's chat. The route's session id now scopes the projection.
    expect((await buildTeamStatePayload(undefined, WORKSPACE_A, "sess-alpha"))!.team!.id).toBe(alpha.id);
    expect((await buildTeamStatePayload(undefined, WORKSPACE_A, "sess-beta"))!.team!.id).toBe(beta.id);
    expect(await buildTeamStatePayload(undefined, WORKSPACE_A, "sess-stranger")).toEqual(emptyTeamStatePayload());
    // Session-less callers keep the pre-session newest-open rule.
    expect((await buildTeamStatePayload(undefined, WORKSPACE_A))!.team!.id).toBe(beta.id);

    const a = makeTlineContext({ sessionId: "sess-alpha", workspace: WORKSPACE_A, clientMode: "tline" }, WORKSPACE_A);
    await callTeamState(a.ctx, "");
    expect(a.response.status).toBe(200);
    expect(a.response.data.team.id).toBe(alpha.id);

    const stranger = makeTlineContext({ sessionId: "sess-stranger", workspace: WORKSPACE_A, clientMode: "tline" }, WORKSPACE_A);
    await callTeamState(stranger.ctx, "");
    expect(stranger.response.status).toBe(200);
    expect(stranger.response.data).toEqual(emptyTeamStatePayload());

    // Polling the other session's board by id fails closed, like a foreign
    // workspace's id does.
    await callTeamState(a.ctx, `?teamId=${encodeURIComponent(beta.id)}`);
    expect(a.response.status).toBe(403);
  });

  it("keeps legacy session-less boards panel-visible behind the session's own board", async () => {
    const legacy = createTeam({ objective: "Legacy board", createdBy: "lead", now: 3_000 });
    createTeam({ objective: "Own board", createdBy: "lead", now: 2_000, workspace: WORKSPACE_A, sessionId: "sess-alpha" });

    // The session's own (older) board wins over the newer legacy fallback…
    const own = (await buildTeamStatePayload(undefined, WORKSPACE_A, "sess-alpha"))!.team!;
    expect(own.goal.objective).toBe("Own board");
    // …and a session with no board of its own still sees the legacy board,
    // which predates session scoping and is profile-wide by design.
    expect((await buildTeamStatePayload(undefined, WORKSPACE_A, "sess-stranger"))!.team!.id).toBe(legacy.id);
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

