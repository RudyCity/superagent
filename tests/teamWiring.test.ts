import { describe, it, expect, beforeEach } from "vitest";
import fs from "fs";
import { agentLocalStorage } from "../src/core/agent.js";
import { filterTeamTools, TEAM_TOOL_NAMES, buildTeamSnapshot } from "../src/core/team/teamContext.js";
import {
  getTeamDbPath,
  resetTeamStoreForTests,
  createTeam,
  joinTeam,
  addTasks,
  getTeam,
} from "../src/core/team/teamStore.js";
import { teamTools, teamWorkerTools, teamCreateTool, teamTaskTool } from "../src/core/tools/teamTools.js";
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
}

function asSubagent<T>(fn: () => T): T {
  const fake = { tier: "subagent", agentId: "worker-1", subagentType: "coder" } as any;
  return agentLocalStorage.run(fake, fn) as T;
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
    const all = [...superagentToolset, ...teamTools];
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
});
