/**
 * subagentTeamScope.test.ts — the `invoke_subagent` team seam must resolve the
 * shared board from the caller's workspace, never from the profile-wide newest
 * board (which could belong to another workspace).
 *
 * The `invoke_subagent` cases below are tool-level: they call the real
 * `invokeSubagentTool.execute`, but request a task id that does not exist, so
 * the run stops at the board claim (which fails closed) before any Agent/model
 * turn is built. Only the model-spawning collaborators are stubbed.
 *
 * The `deriveTeamWorkspace` cases are helper-level: they assert the derivation
 * rule (agent working directory → tool cwd → process cwd, first non-blank,
 * trimmed) directly.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "fs";

vi.mock("../src/core/tools/toolsets.js", () => ({
  subagentToolsets: { researcher: {} },
  defaultSubagentToolset: {},
  resolveBaseTypeFromTypeName: () => "researcher",
  resolveSubagentToolset: () => [],
  resolveToolsetByName: () => undefined,
}));
vi.mock("../src/core/prompts.js", () => ({
  SUBAGENT_SYSTEM_PROMPTS: { researcher: "Collect project evidence." },
  getSubagentSystemPrompt: async () => "Collect project evidence.",
  TEAM_CONTRACT_RULE: "## TEAM CONTRACT",
  PARENT_APPROVAL_RULE: "# PARENT APPROVAL",
}));
vi.mock("../src/core/agent/promptOptimizer.js", () => ({
  PromptOptimizer: { loadOptimizedGuidelines: () => "" },
}));
// Only the model loop is replaced. The team context, store and the tool's own
// setup code stay real, and a real turn must never start here: the tests return
// at the failed claim, before an Agent would be constructed.
vi.mock("../src/core/agent.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/core/agent.js")>();
  return {
    ...actual,
    Agent: class {
      abortController = { abort: () => undefined };
      getCurrentHistoryFilePath() {
        return undefined;
      }
      getHistory() {
        return { getMessages: () => [] };
      }
      writeToLogFile() {}
      sendMessage() {
        // A spawned worker stays "running" for the duration of the test instead of
        // finishing and releasing its claim before the assertions can read it.
        return new Promise<never>(() => undefined);
      }
    },
  };
});

import { agentLocalStorage } from "../src/core/agent.js";
import { deriveTeamWorkspace, invokeSubagentTool, manageSubagentsTool } from "../src/core/tools/subagentTools.js";
import { subagentInstances, subagentTypes } from "../src/core/tools/state.js";
import { resolveActiveTeamId } from "../src/core/team/teamContext.js";
import {
  addTasks,
  createTeam,
  getTeam,
  getTeamDb,
  getTeamDbPath,
  listEvents,
  resetTeamStoreForTests,
} from "../src/core/team/teamStore.js";

const WS_A = "D:\\Proj";
const WS_B = "E:\\Other";
const SCOPE_TYPE = "scope-probe";

function freshDb(): void {
  resetTeamStoreForTests();
  const dbPath = getTeamDbPath();
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      fs.rmSync(`${dbPath}${suffix}`, { force: true });
    } catch {
      /* ignore */
    }
  }
  // On Windows bun:sqlite keeps the file locked after close, so the rmSync above
  // can no-op. Clearing the tables gives every test a clean board anyway.
  const db = getTeamDb();
  db.exec("DELETE FROM team_events; DELETE FROM team_tasks; DELETE FROM team_members; DELETE FROM teams;");
}

/** Bind a fake parent agent exactly as the real agent loop does. */
function asParent<T>(workingDirectory: string, fn: () => T): T {
  return agentLocalStorage.run(
    { workingDirectory, delegationDepth: 0, tier: "single", agentId: "lead-1" } as any,
    fn
  );
}

function hasProbeMember(teamId: string): boolean {
  return (getTeam(teamId)?.members ?? []).some((member) => member.typeName === SCOPE_TYPE);
}

/**
 * A refused spawn joins the board and leaves it again, so the board still proves
 * which workspace was targeted without keeping a member that never worked.
 */
function joinedThenLeft(teamId: string, agentType: string = SCOPE_TYPE): boolean {
  const events = listEvents(teamId, 0, 200);
  const joined = events.some((event) => event.kind === "member.joined");
  const left = events.some((event) => event.kind === "member.left");
  // Left rows stay in the store as history; only a live row would be a leak.
  const stray = (getTeam(teamId)?.members ?? []).some(
    (member) => member.typeName === agentType && member.status !== "left"
  );
  return joined && left && !stray;
}

/** A spawn call that always dies at the board claim, after the join. */
async function claimMissingTask(cwd: string): Promise<string> {
  return String(
    await invokeSubagentTool.execute(
      {
        typeName: SCOPE_TYPE,
        role: "Scope probe",
        prompt: "Probe the team seam",
        taskId: "t-does-not-exist",
      },
      cwd
    )
  );
}

beforeEach(() => {
  freshDb();
});

afterEach(() => {
  subagentInstances.clear();
  subagentTypes.delete(SCOPE_TYPE);
});

describe("board resolution contract the tool now relies on", () => {
  it("resolves a board from its own workspace and not from another workspace", () => {
    const boardA = createTeam({ objective: "Alpha board", createdBy: "lead", now: 1_000, workspace: WS_A });
    const boardB = createTeam({ objective: "Beta board", createdBy: "lead", now: 2_000, workspace: WS_B });

    expect(resolveActiveTeamId(undefined, WS_A)).toBe(boardA.id);
    expect(resolveActiveTeamId(undefined, WS_B)).toBe(boardB.id);
    expect(resolveActiveTeamId(undefined, "Z:\\Nowhere")).toBeUndefined();

    // An explicit teamId is an explicit lookup and still wins.
    expect(resolveActiveTeamId(boardB.id, WS_A)).toBe(boardB.id);

    // End-to-end seam: what the helper derives is what the resolver is given.
    expect(resolveActiveTeamId(undefined, deriveTeamWorkspace(WS_A, WS_B))).toBe(boardA.id);
  });
});

describe("deriveTeamWorkspace (helper-level)", () => {
  it("prefers the parent agent's working directory, trimmed", () => {
    expect(deriveTeamWorkspace("  D:\\AgentWs  ", "E:\\ToolCwd")).toBe("D:\\AgentWs");
  });

  it("falls back to the tool's cwd when the agent working directory is absent or blank", () => {
    expect(deriveTeamWorkspace(undefined, "  E:\\ToolCwd  ")).toBe("E:\\ToolCwd");
    expect(deriveTeamWorkspace("   ", "E:\\ToolCwd")).toBe("E:\\ToolCwd");
  });

  it("falls back to the process cwd when both are absent or blank", () => {
    expect(deriveTeamWorkspace()).toBe(process.cwd().trim());
    expect(deriveTeamWorkspace("  ", "\t")).toBe(process.cwd().trim());
  });
});

describe("invoke_subagent team seam (tool-level)", () => {
  it("joins the parent agent's workspace board, never the newer board from another workspace", async () => {
    const boardA = createTeam({ objective: "Alpha board", createdBy: "lead", now: 1_000, workspace: WS_A });
    // Newer board: without the workspace dimension this is the board the resolver
    // would pick when no explicit teamId is given.
    const boardB = createTeam({ objective: "Beta board", createdBy: "lead", now: 2_000, workspace: WS_B });

    // The agent says workspace A while the tool's cwd argument points at B; the
    // agent's own working directory must win.
    const result = await asParent(WS_A, () => claimMissingTask(WS_B));

    expect(result).toContain('cannot claim task "t-does-not-exist"');
    expect(result).toContain("not_found");
    expect(joinedThenLeft(boardA.id)).toBe(true);
    expect(getTeam(boardB.id)!.members).toHaveLength(0);
  });

  it("uses the tool cwd when no parent agent is bound, still ignoring the other workspace", async () => {
    const boardA = createTeam({ objective: "Alpha board", createdBy: "lead", now: 1_000, workspace: WS_A });
    const boardB = createTeam({ objective: "Beta board", createdBy: "lead", now: 2_000, workspace: WS_B });

    const result = await claimMissingTask(WS_A);

    expect(result).toContain('cannot claim task "t-does-not-exist"');
    expect(result).toContain("not_found");
    expect(joinedThenLeft(boardA.id)).toBe(true);
    expect(getTeam(boardB.id)!.members).toHaveLength(0);
  });
});

describe("team-first spawn (tool-level)", () => {
  it("claims the first ready board task when the lead omits taskId", async () => {
    const board = createTeam({ objective: "Audit board", createdBy: "lead", now: 1_000, workspace: WS_A });
    addTasks(board.id, [{ title: "Audit the store", description: "Check the CAS writes" }], "lead", 1_100);

    const result = String(
      await asParent(WS_A, () =>
        invokeSubagentTool.execute({ typeName: SCOPE_TYPE, role: "Scope probe", prompt: "Audit the board" }, WS_A)
      )
    );

    expect(result).toContain("Invoked subagent");
    const team = getTeam(board.id)!;
    const worker = team.members.find((member) => member.typeName === SCOPE_TYPE)!;
    expect(worker).toBeDefined();
    expect(worker.currentTaskId).toBe("t1");
    expect(team.tasks.find((task) => task.id === "t1")!.assignee).toBe(worker.agentId);
    expect(team.tasks.find((task) => task.id === "t1")!.status).toBe("claimed");
  });

  it("splits two ready tasks across two workers instead of giving both to one", async () => {
    const board = createTeam({ objective: "Audit board", createdBy: "lead", now: 1_000, workspace: WS_A });
    addTasks(
      board.id,
      [
        { title: "Audit the store", description: "Check the CAS writes" },
        { title: "Audit the tools", description: "Check the permission surface" },
      ],
      "lead",
      1_100
    );

    await asParent(WS_A, () =>
      invokeSubagentTool.execute({ typeName: SCOPE_TYPE, role: "Scope probe", prompt: "Audit A" }, WS_A)
    );
    await asParent(WS_A, () =>
      invokeSubagentTool.execute({ typeName: SCOPE_TYPE, role: "Scope probe", prompt: "Audit B" }, WS_A)
    );

    const tasks = getTeam(board.id)!.tasks;
    const owners = tasks.map((task) => task.assignee);
    expect(tasks.map((task) => task.status)).toEqual(["claimed", "claimed"]);
    expect(owners[0]).toBeTruthy();
    expect(owners[1]).toBeTruthy();
    expect(owners[0]).not.toBe(owners[1]);
  });

  it("refuses the spawn and leaves no member behind when the board has no ready task", async () => {
    const board = createTeam({ objective: "Empty board", createdBy: "lead", now: 1_000, workspace: WS_A });

    const result = String(
      await asParent(WS_A, () =>
        invokeSubagentTool.execute({ typeName: SCOPE_TYPE, role: "Scope probe", prompt: "Audit nothing" }, WS_A)
      )
    );

    expect(result).toMatch(/^Error: team /);
    expect(result).toContain("no pending task");
    expect(getTeam(board.id)!.members.filter((member) => member.status !== "left")).toHaveLength(0);
    expect(joinedThenLeft(board.id)).toBe(true);
    expect(subagentInstances.size).toBe(0);
  });
});

describe("manage_subagents team listing (tool-level)", () => {
  it("lists the caller workspace's boards plus legacy boards, never another workspace's", async () => {
    const boardA = createTeam({ objective: "Alpha board", createdBy: "lead", now: 1_000, workspace: WS_A });
    const boardB = createTeam({ objective: "Beta board", createdBy: "lead", now: 2_000, workspace: WS_B });
    const legacy = createTeam({ objective: "Legacy board", createdBy: "lead", now: 3_000 });

    // Parent agent says A while the cwd argument points at B; A must scope the listing.
    const listing = String(
      await asParent(WS_A, () => manageSubagentsTool.execute({ action: "team" }, WS_B))
    );

    expect(listing).toContain(boardA.id);
    expect(listing).toContain(legacy.id);
    expect(listing).not.toContain(boardB.id);
  });
});
