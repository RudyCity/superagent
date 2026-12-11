/**
 * teamIdWorkspaceBoundary.test.ts — an explicit `teamId` must never reach a
 * board that belongs to another workspace.
 *
 * The store owns the rule (`getTeamForWorkspace`): a board is reachable only
 * from its own workspace, except legacy NULL-workspace boards which stay
 * profile-wide, and a caller with no workspace keeps the plain `getTeam`
 * lookup. The tool, MCP and subagent seams are asserted on top of that rule so a
 * foreign id becomes a clear, non-leaking error instead of another board.
 *
 * The subagent case mirrors the mock conventions in subagentTeamScope.test.ts:
 * only the model loop and prompt/toolset collaborators are stubbed, and the
 * invoke stops at the team setup error before an Agent could be constructed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "fs";
import path from "path";
import { agentLocalStorage } from "../src/core/agent.js";
import { clearModelConfigCache, updateSettings } from "../src/core/config/jsonConfig.js";
import { dispatchTeamMcpTool } from "../src/core/mcp/tools/teamMcpTools.js";
import { runWithMcpWorkspace } from "../src/core/mcp/tools/workspaceContext.js";
import {
  addTasks,
  createTeam,
  getTeam,
  getTeamDb,
  getTeamDbPath,
  getTeamForWorkspace,
  resetTeamStoreForTests,
} from "../src/core/team/teamStore.js";
import { teamTaskTool } from "../src/core/tools/teamTools.js";
import { invokeSubagentTool } from "../src/core/tools/subagentTools.js";
import { subagentInstances, subagentTypes } from "../src/core/tools/state.js";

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
// Only the model loop is replaced: the team context and store stay real, and a
// real turn must never start — the foreign-id tests return before an Agent.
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
        throw new Error("model loop must not start in a team-boundary test");
      }
    },
  };
});

const IS_WINDOWS = process.platform === "win32";
const WS_A = IS_WINDOWS ? "D:\\Proj" : "/tmp/proj-a";
const WS_B = IS_WINDOWS ? "E:\\Other" : "/tmp/proj-b";
const SCOPE_TYPE = "boundary-probe";

const identity = { mode: "oauth" as const, subject: "teamid-boundary-identity" };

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
  // can no-op. Clearing the tables gives every test a clean board regardless.
  const db = getTeamDb();
  db.exec("DELETE FROM team_events; DELETE FROM team_tasks; DELETE FROM team_members; DELETE FROM teams;");
}

function textOf(result: any): string {
  return result?.content?.[0]?.text ?? "";
}

function asParent<T>(workingDirectory: string, fn: () => T): T {
  return agentLocalStorage.run(
    { workingDirectory, delegationDepth: 0, tier: "single", agentId: "lead-1" } as any,
    fn
  );
}

/** One foreign board with content no error string may ever surface. */
function seedBoards() {
  const boardA = createTeam({
    objective: "Alpha objective",
    createdBy: "lead",
    now: 1_000,
    workspace: WS_A,
  });
  const boardB = createTeam({
    objective: "Beta foreign objective",
    createdBy: "lead",
    now: 2_000,
    workspace: WS_B,
  });
  return { boardA, boardB };
}

beforeEach(() => {
  freshDb();
  updateSettings({ teamCoordination: true });
  clearModelConfigCache();
});

afterEach(() => {
  subagentInstances.clear();
  subagentTypes.delete(SCOPE_TYPE);
  updateSettings({ teamCoordination: true });
  clearModelConfigCache();
});

describe("getTeamForWorkspace (store-level rule)", () => {
  it("returns a board only from its own workspace while getTeam stays an id lookup", () => {
    const boardA = createTeam({ objective: "Alpha board", createdBy: "lead", now: 1_000, workspace: WS_A });
    createTeam({ objective: "Beta board", createdBy: "lead", now: 2_000, workspace: WS_B });

    expect(getTeamForWorkspace(boardA.id, WS_A)?.id).toBe(boardA.id);
    expect(getTeamForWorkspace(boardA.id, WS_B)).toBeUndefined();
    // Internal, pre-workspace callers keep the plain lookup.
    expect(getTeam(boardA.id)?.id).toBe(boardA.id);
    // Omitted/blank workspace is exactly getTeam.
    expect(getTeamForWorkspace(boardA.id)?.id).toBe(boardA.id);
    expect(getTeamForWorkspace(boardA.id, "   ")?.id).toBe(boardA.id);
    // Unknown ids stay undefined.
    expect(getTeamForWorkspace("team-does-not-exist", WS_A)).toBeUndefined();
  });

  it("normalizes separators and applies the store's case rule (NOCASE on Windows, exact on POSIX)", () => {
    const board = createTeam({ objective: "Normalized board", createdBy: "lead", now: 1_000, workspace: WS_A });

    // Trailing separator is normalized away by the same helper used on write.
    expect(getTeamForWorkspace(board.id, `${WS_A}${path.sep}`)?.id).toBe(board.id);

    if (IS_WINDOWS) {
      // Windows directory identity is case-insensitive (SQL COLLATE NOCASE).
      expect(getTeamForWorkspace(board.id, WS_A.toLowerCase())?.id).toBe(board.id);
      expect(getTeamForWorkspace(board.id, WS_A.toUpperCase())?.id).toBe(board.id);
    } else {
      // POSIX is case-sensitive: a differently cased path is a different workspace.
      expect(getTeamForWorkspace(board.id, WS_A.toUpperCase())).toBeUndefined();
    }
  });

  it("keeps a legacy NULL-workspace board visible from any workspace and from no workspace", () => {
    const legacy = createTeam({ objective: "Legacy board", createdBy: "lead", now: 1_000 });
    expect(legacy.workspace).toBeUndefined();

    expect(getTeamForWorkspace(legacy.id, WS_A)?.id).toBe(legacy.id);
    expect(getTeamForWorkspace(legacy.id, WS_B)?.id).toBe(legacy.id);
    expect(getTeamForWorkspace(legacy.id, "Z:\\Nowhere")?.id).toBe(legacy.id);
    expect(getTeamForWorkspace(legacy.id)?.id).toBe(legacy.id);

    // A blank workspace on create is the same legacy marker.
    const blank = createTeam({ objective: "Blank workspace board", createdBy: "lead", now: 2_000, workspace: "   " });
    expect(blank.workspace).toBeUndefined();
    expect(getTeamForWorkspace(blank.id, WS_A)?.id).toBe(blank.id);
  });
});

describe("team_task tool (agent tool level)", () => {
  it("returns a non-leaking error for a foreign explicit teamId", async () => {
    const { boardA, boardB } = seedBoards();

    const foreign = String(
      await asParent(WS_A, () =>
        teamTaskTool.execute({ action: "list", teamId: boardB.id }, process.cwd())
      )
    );
    expect(foreign).toMatch(/^Error:/);
    expect(foreign).toMatch(/not found/i);
    expect(foreign).toMatch(/workspace/i);
    // No foreign board content may leak, not even its objective or task rows.
    expect(foreign).not.toContain("Beta foreign objective");
    expect(foreign).not.toContain(boardA.id);

    // The same workspace's board (and a legacy board) still opens by id.
    const own = String(
      await asParent(WS_A, () =>
        teamTaskTool.execute({ action: "list", teamId: boardA.id }, process.cwd())
      )
    );
    expect(own).toContain(`Team ${boardA.id}`);
    expect(own).toContain("Alpha objective");
  });

  it("keeps a foreign board untouched: no join, no claim, no mutation", async () => {
    const { boardB } = seedBoards();
    // A pending task exists on the foreign board, so a leaked lookup would be
    // able to join and claim it — the assertions below would then notice.
    addTasks(boardB.id, [{ title: "Foreign task" }], "lead", 2_100);
    const before = getTeam(boardB.id)!.tasks[0];

    const result = String(
      await asParent(WS_A, () =>
        teamTaskTool.execute({ action: "claim", teamId: boardB.id, taskId: "t1" }, process.cwd())
      )
    );
    expect(result).toMatch(/^Error:/);
    expect(result).toMatch(/not found for this workspace/i);
    expect(getTeam(boardB.id)!.members).toHaveLength(0);
    const after = getTeam(boardB.id)!.tasks[0];
    expect(after.status).toBe("pending");
    expect(after.assignee).toBeUndefined();
    expect(after.revision).toBe(before.revision);
  });
});

describe("MCP team dispatch (MCP level)", () => {
  it("fails a foreign explicit teamId as an MCP error without leaking the board", async () => {
    const { boardA, boardB } = seedBoards();

    const foreign = await runWithMcpWorkspace(WS_A, () =>
      dispatchTeamMcpTool(
        "superagent_team_status",
        { teamId: boardB.id },
        { identity, sessionId: "teamid-boundary-session" }
      )
    );
    expect(foreign?.isError).toBe(true);
    const text = textOf(foreign);
    const payload = JSON.parse(text);
    expect(payload.ok).toBe(false);
    expect(payload.error).toMatch(/not found/i);
    expect(payload.error).toMatch(/for this workspace/i);
    expect(text).not.toContain("Beta foreign objective");

    // A read of the caller workspace's own board still succeeds.
    const own = await runWithMcpWorkspace(WS_A, () =>
      dispatchTeamMcpTool(
        "superagent_team_status",
        { teamId: boardA.id },
        { identity, sessionId: "teamid-boundary-session" }
      )
    );
    expect(own?.isError).not.toBe(true);
    expect(JSON.parse(textOf(own)).team.id).toBe(boardA.id);
  });

  it("keeps a legacy NULL-workspace board readable over MCP from any workspace", async () => {
    const legacy = createTeam({ objective: "Legacy MCP board", createdBy: "lead", now: 3_000 });

    const read = await runWithMcpWorkspace(WS_A, () =>
      dispatchTeamMcpTool(
        "superagent_team_goal_get",
        { teamId: legacy.id },
        { identity, sessionId: "teamid-boundary-session" }
      )
    );
    expect(read?.isError).not.toBe(true);
    expect(JSON.parse(textOf(read)).teamId).toBe(legacy.id);
  });
});

describe("invoke_subagent team setup (subagent level)", () => {
  it("refuses a foreign explicit teamId before joining or claiming", async () => {
    const { boardB } = seedBoards();

    const result = String(
      await asParent(WS_A, () =>
        invokeSubagentTool.execute(
          {
            typeName: SCOPE_TYPE,
            role: "Boundary probe",
            prompt: "Probe the team seam",
            teamId: boardB.id,
            taskId: "t1",
          },
          WS_A
        )
      )
    );

    expect(result).toMatch(/^Error: team /);
    expect(result).toMatch(/not found for this workspace/i);
    // The foreign board was never touched: no member row, no claim.
    expect(getTeam(boardB.id)!.members).toHaveLength(0);
    expect(getTeam(boardB.id)!.tasks).toHaveLength(0);
  });
});
