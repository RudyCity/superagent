import { describe, it, expect, beforeEach } from "vitest";
import fs from "fs";
import {
  addTasks,
  amendGoal,
  claimTask,
  closeTeam,
  createTeam,
  getTask,
  getTeam,
  getTeamDbPath,
  joinTeam,
  leaveTeam,
  listEvents,
  listTasks,
  releaseTask,
  resetTeamStoreForTests,
  sweepExpiredLeases,
  updateTask,
} from "../src/core/team/teamStore.js";

const LEASE = 60_000;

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

function seedTeam(now = 1_000_000) {
  const team = createTeam({
    objective: "Ship the team coordination layer",
    acceptance: ["build green", "tests green"],
    createdBy: "lead",
    now,
  });
  joinTeam(team.id, { agentId: "lead", typeName: "single", role: "lead" }, now);
  joinTeam(team.id, { agentId: "w1", typeName: "coder", role: "coder" }, now);
  joinTeam(team.id, { agentId: "w2", typeName: "researcher", role: "researcher" }, now);
  return team;
}

describe("teamStore", () => {
  beforeEach(() => {
    freshDb();
  });

  it("creates a team with a single revisioned goal", () => {
    const team = seedTeam();
    const loaded = getTeam(team.id);
    expect(loaded).toBeDefined();
    expect(loaded!.goal.objective).toBe("Ship the team coordination layer");
    expect(loaded!.goal.revision).toBe(1);
    expect(loaded!.goal.acceptance).toHaveLength(2);
    expect(loaded!.status).toBe("open");
    expect(loaded!.members.map((m) => m.agentId).sort()).toEqual(["lead", "w1", "w2"]);
  });

  it("rejects a stale goal amendment instead of overwriting a newer writer", () => {
    const team = seedTeam();
    const first = amendGoal(team.id, { objective: "Ship TCL v2" }, 1, "lead", 1_000_100);
    expect(first.ok).toBe(true);
    expect(first.revision).toBe(2);

    const stale = amendGoal(team.id, { objective: "Ship TCL v3" }, 1, "lead", 1_000_200);
    expect(stale.ok).toBe(false);
    expect(stale.reason).toBe("conflict");
    expect(stale.currentRevision).toBe(2);
    expect(getTeam(team.id)!.goal.objective).toBe("Ship TCL v2");
  });

  it("gives a task to exactly one claimer", () => {
    const team = seedTeam();
    const [task] = addTasks(team.id, [{ title: "Implement store", fileScope: ["src/core/team/**"] }], "lead", 1_000_100);
    expect(task.id).toBe("t1");

    const first = claimTask(team.id, "t1", "w1", LEASE, 1_000_200);
    expect(first.ok).toBe(true);
    expect(first.task!.status).toBe("claimed");
    expect(first.task!.assignee).toBe("w1");
    expect(first.task!.leaseExpiresAt).toBe(1_000_200 + LEASE);

    const second = claimTask(team.id, "t1", "w2", LEASE, 1_000_300);
    expect(second.ok).toBe(false);
    expect(second.reason).toBe("taken");
    expect(second.assignee).toBe("w1");
    expect(getTask(team.id, "t1")!.assignee).toBe("w1");
  });

  it("blocks a dependent task until its dependency is done", () => {
    const team = seedTeam();
    addTasks(team.id, [{ title: "Store" }, { title: "Tools", dependsOn: ["t1"] }], "lead", 1_000_100);

    const blocked = claimTask(team.id, "t2", "w1", LEASE, 1_000_200);
    expect(blocked.ok).toBe(false);
    expect(blocked.reason).toBe("dependency");
    expect(blocked.blockingDeps).toEqual(["t1"]);

    claimTask(team.id, "t1", "w1", LEASE, 1_000_300);
    const noEvidence = updateTask(team.id, "t1", { status: "done" }, "w1", { now: 1_000_400 });
    expect(noEvidence.ok).toBe(false);
    expect(noEvidence.reason).toBe("invalid_status");

    const done = updateTask(
      team.id,
      "t1",
      { status: "done", addEvidence: ["tests/teamStore.test.ts:1"] },
      "w1",
      { now: 1_000_500 }
    );
    expect(done.ok).toBe(true);
    expect(done.task!.status).toBe("done");

    const unblocked = claimTask(team.id, "t2", "w2", LEASE, 1_000_600);
    expect(unblocked.ok).toBe(true);
    expect(unblocked.task!.assignee).toBe("w2");
  });

  it("returns an expired lease to pending so work cannot get stuck", () => {
    const team = seedTeam();
    addTasks(team.id, [{ title: "Lease me" }], "lead", 1_000_100);
    claimTask(team.id, "t1", "w1", 30_000, 1_000_200);
    expect(getTask(team.id, "t1")!.status).toBe("claimed");

    const reclaimed = sweepExpiredLeases(team.id, 1_000_200 + 30_001, "system");
    expect(reclaimed).toEqual(["t1"]);
    const task = getTask(team.id, "t1")!;
    expect(task.status).toBe("pending");
    expect(task.assignee).toBeUndefined();
    expect(task.leaseExpiresAt).toBeUndefined();
  });

  it("releases held tasks when a worker leaves", () => {
    const team = seedTeam();
    addTasks(team.id, [{ title: "Owned work" }], "lead", 1_000_100);
    claimTask(team.id, "t1", "w1", LEASE, 1_000_200);

    const released = leaveTeam(team.id, "w1", 1_000_300);
    expect(released).toEqual(["t1"]);
    expect(getTask(team.id, "t1")!.status).toBe("pending");
    expect(getTask(team.id, "t1")!.assignee).toBeUndefined();
    expect(getTeam(team.id)!.members.find((m) => m.agentId === "w1")!.status).toBe("left");
  });

  it("only lets the assignee (or lead) update a task", () => {
    const team = seedTeam();
    addTasks(team.id, [{ title: "Scoped" }], "lead", 1_000_100);
    claimTask(team.id, "t1", "w1", LEASE, 1_000_200);

    const foreign = updateTask(team.id, "t1", { status: "in_progress" }, "w2", { now: 1_000_300 });
    expect(foreign.ok).toBe(false);
    expect(foreign.reason).toBe("forbidden");

    const lead = updateTask(team.id, "t1", { status: "review" }, "lead", { isLead: true, now: 1_000_400 });
    expect(lead.ok).toBe(true);
    expect(lead.task!.status).toBe("review");

    const reopen = releaseTask(team.id, "t1", "w1", 1_000_500);
    expect(reopen).toBe(true);
    expect(getTask(team.id, "t1")!.status).toBe("pending");
  });

  it("records board events and refuses to close with open tasks", () => {
    const team = seedTeam();
    addTasks(team.id, [{ title: "Remaining" }], "lead", 1_000_100);
    const events = listEvents(team.id, 0, 50);
    expect(events.some((e) => e.kind === "team.created")).toBe(true);
    expect(events.some((e) => e.kind === "task.added")).toBe(true);

    expect(closeTeam(team.id, "lead", "completed", 1_000_600)).toBe(true);
    expect(getTeam(team.id)!.status).toBe("closed");

    expect(() => addTasks(team.id, [{ title: "After close" }], "lead", 1_000_700)).toThrow(/closed/);
    expect(listTasks(team.id)).toHaveLength(1);
  });
});
