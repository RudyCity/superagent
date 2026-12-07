import { describe, it, expect, beforeEach } from "vitest";
import fs from "fs";
import path from "path";
import os from "os";
import { agentLocalStorage } from "../src/core/agent.js";
import { filterTeamTools, TEAM_TOOL_NAMES, buildTeamSnapshot } from "../src/core/team/teamContext.js";
import {
  getTeamDb,
  getTeamDbPath,
  resetTeamStoreForTests,
  createTeam,
  joinTeam,
  addTasks,
  getTeam,
} from "../src/core/team/teamStore.js";
import { teamTools, teamWorkerTools, teamCreateTool, teamTaskTool, teamStatusTool } from "../src/core/tools/teamTools.js";
import { superagentToolset, subagentToolsets } from "../src/core/tools/toolsets.js";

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
  // On Windows bun:sqlite can keep the file locked after close, so the rmSync
  // above may no-op. Clearing the tables gives every test a clean board anyway.
  const db = getTeamDb();
  db.exec("DELETE FROM team_events; DELETE FROM team_tasks; DELETE FROM team_members; DELETE FROM teams;");
}

function asSubagent<T>(fn: () => T): T {
  const fake = { tier: "subagent", agentId: "worker-1", subagentType: "coder" } as any;
  return agentLocalStorage.run(fake, fn) as T;
}

// Platform-agnostic absolute workspace fixtures. The store normalizes with
// path.resolve(), so a drive-letter literal would resolve against cwd on POSIX
// and never match the stored value. Both stay distinct from each other and from
// process.cwd(), which is what the workspace-scoping assertions rely on.
const WS_A = path.resolve(os.tmpdir(), "superagent-ws-a");
const WS_B = path.resolve(os.tmpdir(), "superagent-ws-b");

/** Run a tool call with a fake calling agent, exactly as the real agent loop does. */
function asAgent<T>(agent: { agentId: string; tier: string; workingDirectory?: string }, fn: () => T): T {
  return agentLocalStorage.run(agent as any, fn) as T;
}

function createdTeamId(result: string): string {
  const match = /Team "([^"]+)" created/.exec(result);
  if (!match) throw new Error(`team_create did not report a team id: ${result}`);
  return match[1];
}

describe("team tool wiring", () => {
  beforeEach(() => {
    freshDb();
  });

  it("exposes exactly the eight team tools and keeps lead-only ones out of the worker set", () => {
    expect(teamTools.map((t) => t.name).sort()).toEqual([...TEAM_TOOL_NAMES].sort());
    expect(teamWorkerTools.map((t) => t.name)).not.toContain("team_create");
    expect(teamWorkerTools.map((t) => t.name)).not.toContain("team_close");
    expect(teamWorkerTools.map((t) => t.name)).toContain("team_task");
  });

  it("filters team tools out of any toolset when the layer is disabled", () => {
    const all = [...superagentToolset];
    const off = filterTeamTools(all, false);
    expect(off.some((t) => TEAM_TOOL_NAMES.has(t.name))).toBe(false);
    expect(off.length).toBe(all.length - teamTools.length);

    const on = filterTeamTools(all, true);
    expect(on.length).toBe(all.length);
  });

  it("never puts a subagent spawner into a subagent toolset", () => {
    // `send_message` is deliberately allowed for some worker roles so they can
    // report to their parent; only actual spawners are forbidden by the tier rule.
    const spawners = ["define_subagent", "invoke_subagent", "manage_subagents"];
    for (const [role, tools] of Object.entries(subagentToolsets)) {
      for (const name of spawners) {
        expect(
          tools.some((t) => t.name === name),
          `${role} must not expose ${name}`
        ).toBe(false);
      }
    }
  });

  it("refuses lead-only actions from a subagent", async () => {
    const result = await asSubagent(() =>
      teamCreateTool.execute({ objective: "worker wants a team" }, process.cwd())
    );
    expect(result).toMatch(/restricted to the primary agent/);
  });

  it("reports a clear error when no open team exists", async () => {
    const result = await teamTaskTool.execute({ action: "list" }, process.cwd());
    expect(result).toMatch(/No open team/);
  });

  it("is enabled by default and discoverable in the command palette", async () => {
    const { getSettings } = await import("../src/core/config/jsonConfig.js");
    expect(getSettings().teamCoordination).toBe(true);

    const { getDashboardSuggestions, getSuggestionDescriptions } = await import(
      "../src/utils/dashboardSuggestions.js"
    );
    expect(getSuggestionDescriptions()["/setting-team-coordination"]).toMatch(/team/i);
    expect(getDashboardSuggestions("/setting-team-coordination o")).toContain(
      "/setting-team-coordination on"
    );
  });

  it("appends the TEAM CONTRACT plus snapshot only when a team context is supplied", async () => {
    const { getSubagentSystemPrompt, TEAM_CONTRACT_RULE } = await import("../src/core/prompts.js");
    const withoutTeam = await getSubagentSystemPrompt("unregistered-type", "BASE PROMPT");
    expect(withoutTeam).toBe("BASE PROMPT");

    const withTeam = await getSubagentSystemPrompt(
      "unregistered-type",
      "BASE PROMPT",
      "## TEAM CONTEXT\nTeam: t1"
    );
    expect(withTeam).toContain("BASE PROMPT");
    expect(withTeam).toContain(TEAM_CONTRACT_RULE);
    expect(withTeam).toContain("Team: t1");
  });

  it("renders a capped snapshot with goal, board and own task", async () => {
    const team = createTeam({ objective: "Shared goal", createdBy: "lead", now: 1_000_000 });
    joinTeam(team.id, { agentId: "worker-1", typeName: "coder", role: "coder" }, 1_000_000);
    addTasks(team.id, [{ title: "Do the thing", fileScope: ["src/**"] }], "lead", 1_000_100);
    const snapshot = buildTeamSnapshot(getTeam(team.id)!, "worker-1");
    expect(snapshot).toContain("TEAM CONTEXT");
    expect(snapshot).toContain("Shared goal");
    expect(snapshot).toContain("1 pending");
    expect(snapshot.length).toBeLessThanOrEqual(1500);
  });

  it("records the calling agent's workspace on a board created through team_create", async () => {
    const result = await asAgent({ agentId: "lead-a", tier: "single", workingDirectory: WS_A }, () =>
      teamCreateTool.execute({ objective: "Alpha board" }, process.cwd())
    );
    const teamId = createdTeamId(result);

    // The agent's working directory wins over the tool's cwd (the repo root here).
    expect(getTeam(teamId)!.workspace).toBe(WS_A);
  });

  it("keeps team_status and team_task inside the calling agent's workspace", async () => {
    const boardA = createdTeamId(
      await asAgent({ agentId: "lead-a", tier: "single", workingDirectory: WS_A }, () =>
        teamCreateTool.execute({ objective: "Alpha goal" }, process.cwd())
      )
    );
    const boardB = createdTeamId(
      await asAgent({ agentId: "lead-b", tier: "single", workingDirectory: WS_B }, () =>
        teamCreateTool.execute({ objective: "Beta goal" }, process.cwd())
      )
    );

    const statusA = await asAgent({ agentId: "lead-a", tier: "single", workingDirectory: WS_A }, () =>
      teamStatusTool.execute({}, process.cwd())
    );
    expect(statusA).toContain(`Team ${boardA}`);
    expect(statusA).toContain("Alpha goal");
    expect(statusA).not.toContain(boardB);
    expect(statusA).not.toContain("Beta goal");

    const statusB = await asAgent({ agentId: "lead-b", tier: "single", workingDirectory: WS_B }, () =>
      teamStatusTool.execute({}, process.cwd())
    );
    expect(statusB).toContain(`Team ${boardB}`);
    expect(statusB).toContain("Beta goal");
    expect(statusB).not.toContain(boardA);
    expect(statusB).not.toContain("Alpha goal");

    // team_task shares the resolver, so the same call cannot reach the other board either.
    const tasksB = await asAgent({ agentId: "lead-b", tier: "single", workingDirectory: WS_B }, () =>
      teamTaskTool.execute({ action: "list" }, process.cwd())
    );
    expect(tasksB).toContain(`Team ${boardB}`);
    expect(tasksB).not.toContain(boardA);
  });

  it("keeps a legacy NULL-workspace board visible from every workspace", async () => {
    const boardA = createdTeamId(
      await asAgent({ agentId: "lead-a", tier: "single", workingDirectory: WS_A }, () =>
        teamCreateTool.execute({ objective: "Alpha goal" }, process.cwd())
      )
    );
    const boardB = createdTeamId(
      await asAgent({ agentId: "lead-b", tier: "single", workingDirectory: WS_B }, () =>
        teamCreateTool.execute({ objective: "Beta goal" }, process.cwd())
      )
    );
    // A NULL workspace is exactly the pre-workspace row shape; the store must
    // keep it resolvable from any workspace (asserted, not re-implemented).
    const legacy = createTeam({ objective: "Legacy goal", createdBy: "lead", now: Date.now() + 10_000 });
    expect(legacy.workspace).toBeUndefined();

    const fromA = await asAgent({ agentId: "worker-a", tier: "subagent", workingDirectory: WS_A }, () =>
      teamStatusTool.execute({}, process.cwd())
    );
    expect(fromA).toContain(`Team ${legacy.id}`);
    expect(fromA).toContain("Legacy goal");
    expect(fromA).not.toContain(boardB);

    const fromB = await asAgent({ agentId: "worker-b", tier: "subagent", workingDirectory: WS_B }, () =>
      teamStatusTool.execute({}, process.cwd())
    );
    expect(fromB).toContain(`Team ${legacy.id}`);
    expect(fromB).toContain("Legacy goal");
    expect(fromB).not.toContain(boardA);

    // The listing path is scoped too: each workspace sees the legacy board but
    // never the other workspace's board.
    const listA = await asAgent({ agentId: "worker-a", tier: "subagent", workingDirectory: WS_A }, () =>
      teamStatusTool.execute({ allTeams: true }, process.cwd())
    );
    expect(listA).toContain(legacy.id);
    expect(listA).not.toContain(boardB);

    const listB = await asAgent({ agentId: "worker-b", tier: "subagent", workingDirectory: WS_B }, () =>
      teamStatusTool.execute({ allTeams: true }, process.cwd())
    );
    expect(listB).toContain(legacy.id);
    expect(listB).not.toContain(boardA);
  });

  it("rejects an explicit teamId that belongs to another workspace", async () => {
    const boardA = createdTeamId(
      await asAgent({ agentId: "lead-a", tier: "single", workingDirectory: WS_A }, () =>
        teamCreateTool.execute({ objective: "Alpha goal" }, process.cwd())
      )
    );
    const boardB = createdTeamId(
      await asAgent({ agentId: "lead-b", tier: "single", workingDirectory: WS_B }, () =>
        teamCreateTool.execute({ objective: "Beta goal" }, process.cwd())
      )
    );

    // Knowing another workspace's id is not permission to read it: the board
    // lookup is workspace-bound, so a foreign id is reported as not found.
    const foreign = await asAgent({ agentId: "lead-a", tier: "single", workingDirectory: WS_A }, () =>
      teamStatusTool.execute({ teamId: boardB }, process.cwd())
    );
    expect(foreign).toMatch(/not found for this workspace/i);
    expect(foreign).not.toContain("Beta goal");

    // An explicit id from the caller's own workspace still works.
    const own = await asAgent({ agentId: "lead-a", tier: "single", workingDirectory: WS_A }, () =>
      teamStatusTool.execute({ teamId: boardA }, process.cwd())
    );
    expect(own).toContain(`Team ${boardA}`);
    expect(own).toContain("Alpha goal");

    // Without the id the workspace still decides.
    const implicit = await asAgent({ agentId: "lead-a", tier: "single", workingDirectory: WS_A }, () =>
      teamStatusTool.execute({}, process.cwd())
    );
    expect(implicit).toContain(`Team ${boardA}`);
    expect(implicit).not.toContain(boardB);
  });
});
