import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "fs";
import path from "path";
import os from "os";

/**
 * Phase 2 characterization lock for shared visibility (team/subagent) —
 * pins the CURRENT rules of shared-memory reads, workspace-state injection,
 * RMemory project identity, and team-board workspace visibility before the
 * unified scope vocabulary lands. [CONTRACT-CHANGE] marks rules the rewrite
 * intentionally unifies.
 */
describe("shared visibility characterization (rewrite lock)", () => {
  let tempDir: string;
  let projA: string;
  let projB: string;

  beforeEach(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "superagent-rewrite-share-"));
    process.env.SUPERAGENT_CONFIG_DIR = tempDir;
    projA = path.join(tempDir, "projA");
    projB = path.join(tempDir, "projB");
    fs.mkdirSync(projA, { recursive: true });
    fs.mkdirSync(projB, { recursive: true });
  });

  afterEach(async () => {
    try {
      const teamStore = await import("../src/core/team/teamStore.js");
      teamStore.resetTeamStoreForTests();
    } catch {}
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
  });

  it("read_shared_memory: global visible everywhere, project bound to its path, legacy rows quarantined", async () => {
    const entries = [
      { key: "global-fact", value: "g", source: "single", timestamp: Date.now(), scope: "global" },
      { key: "proj-a-fact", value: "a", source: "single", timestamp: Date.now(), scope: "project", projectPath: projA },
      { key: "proj-b-fact", value: "b", source: "single", timestamp: Date.now(), scope: "project", projectPath: projB },
      // Legacy row: project-scoped but no projectPath (pre-scope-vocabulary data).
      { key: "legacy-fact", value: "old", source: "single", timestamp: Date.now(), scope: "project" },
    ];
    fs.writeFileSync(path.join(tempDir, "shared-memory.json"), JSON.stringify(entries), "utf-8");

    const { readSharedMemoryTool } = await import("../src/core/tools/sharedMemoryTools.js");
    const exec = (readSharedMemoryTool as any).execute as (args: any, cwd: string) => Promise<string>;

    const fromA = await exec({ scope: "all" }, projA);
    expect(fromA).toContain("global-fact");
    expect(fromA).toContain("proj-a-fact");
    expect(fromA).not.toContain("proj-b-fact");
    // Unified rule (storage/sharedMemoryVisibility.ts): legacy rows without
    // projectPath are quarantined by every reader — read tool, HTTP layer,
    // and the ContextBuilder injector (which previously leaked them).
    expect(fromA).not.toContain("legacy-fact");

    const fromB = await exec({ scope: "global" }, projB);
    expect(fromB).toContain("global-fact");
    expect(fromB).not.toContain("proj-a-fact");
  });

  it("buildWorkspaceStateBlock: empty for subagent tier, identity+branch line for single", async () => {
    const { buildWorkspaceStateBlock } = await import("../src/core/context/WorkspaceStateTracker.js");

    // By design: the LIVE workspace-state block is withheld from subagent
    // tiers (ContextBuilder also guards at the call site). The spawn-time
    // inheritContext snapshot is built separately in subagentTools.
    const sub = buildWorkspaceStateBlock({ cwd: projA, tier: "subagent" });
    expect(sub.text).toBe("");

    const single = buildWorkspaceStateBlock({ cwd: projA, tier: "single" });
    expect(single.text).toContain(projA);
    expect(single.text).toContain("tier: Single Agent");
  });

  it("getRMemoryProjectId: stable p_<16hex> identity, path-sensitive, win32 case-insensitive", async () => {
    const { getRMemoryProjectId } = await import("../src/core/rmemoryUtil.js");
    const idA = getRMemoryProjectId(projA);
    expect(idA).toMatch(/^p_[0-9a-f]{16}$/);
    expect(getRMemoryProjectId(projA)).toBe(idA);
    expect(getRMemoryProjectId(projB)).not.toBe(idA);
    if (process.platform === "win32") {
      expect(getRMemoryProjectId(projA.toUpperCase())).toBe(idA);
    }
  });

  it("team board: NULL-workspace legacy board visible from any workspace; bound board hidden elsewhere", async () => {
    const teamStore = await import("../src/core/team/teamStore.js");
    teamStore.resetTeamStoreForTests();

    const legacy = teamStore.createTeam({ objective: "legacy board", createdBy: "lead" });
    const bound = teamStore.createTeam({ objective: "bound board", createdBy: "lead", workspace: projA });

    // CURRENT rule: NULL workspace == profile-wide (visible everywhere).
    expect(teamStore.getTeamForWorkspace(legacy.id, projB)?.id).toBe(legacy.id);
    // Bound board only visible from its own workspace.
    expect(teamStore.getTeamForWorkspace(bound.id, projA)?.id).toBe(bound.id);
    expect(teamStore.getTeamForWorkspace(bound.id, projB)).toBeUndefined();
  });

  it("subagent team-scoped shared memory: write allowed only inside its team, reads bounded to that team", async () => {
    const { agentLocalStorage } = await import("../src/core/agent.js");
    const { saveSharedMemoryTool, readSharedMemoryTool } = await import("../src/core/tools/sharedMemoryTools.js");
    const save = (saveSharedMemoryTool as any).execute as (args: any, cwd: string) => Promise<string>;
    const read = (readSharedMemoryTool as any).execute as (args: any, cwd: string) => Promise<string>;
    const asAgent = (agent: any, fn: () => Promise<string>) => agentLocalStorage.run(agent, fn);

    // Team-scoped write succeeds for a subagent with an active team.
    const saved = await asAgent({ tier: "subagent", subagentType: "coder", teamId: "team-1" }, () =>
      save({ key: "team-fact", value: "from worker", scope: "team" }, projA));
    expect(saved).toContain("Successfully saved");

    // Same write without a team is refused.
    const noTeam = await asAgent({ tier: "subagent", subagentType: "coder" }, () =>
      save({ key: "team-fact-2", value: "x", scope: "team" }, projA));
    expect(noTeam).toMatch(/requires an active team/);

    // Project scope stays refused for subagents (M4/M5 guard).
    const projScope = await asAgent({ tier: "subagent", subagentType: "coder", teamId: "team-1" }, () =>
      save({ key: "proj-fact", value: "x", scope: "project" }, projA));
    expect(projScope).toMatch(/restricted to the primary agent tier/);

    // Reads are bounded to the owning team.
    const ownTeam = await asAgent({ tier: "subagent", subagentType: "coder", teamId: "team-1" }, () =>
      read({ scope: "all" }, projA));
    expect(ownTeam).toContain("team-fact");

    const otherTeam = await asAgent({ tier: "subagent", subagentType: "coder", teamId: "team-2" }, () =>
      read({ scope: "all" }, projA));
    expect(otherTeam).not.toContain("team-fact");

    const primary = await asAgent({ tier: "single" }, () => read({ scope: "all" }, projA));
    expect(primary).not.toContain("team-fact");
  });
});
