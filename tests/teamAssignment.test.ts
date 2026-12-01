/**
 * teamAssignment.test.ts — the spawn-time board decision: a team worker always
 * owns a task, so `assignTeamWorkerTask` either claims the named one, takes the
 * first ready one, or refuses the spawn with a reason the lead can act on.
 */
import { describe, expect, it } from "vitest";

import { assignTeamWorkerTask, type TeamAssignmentStore } from "../src/core/team/teamAssignment.js";

interface FakeTask {
  id: string;
  status: string;
  assignee?: string;
  dependsOn?: string[];
}

function fakeStore(tasks: FakeTask[]) {
  const claims: string[] = [];
  const store: TeamAssignmentStore = {
    listTasks: () => tasks.map(({ id, status, assignee }) => ({ id, status, assignee })),
    claimTask: (_teamId, taskId, agentId) => {
      claims.push(taskId);
      const task = tasks.find((entry) => entry.id === taskId);
      if (!task) return { ok: false, reason: "not_found" };
      if (task.assignee && task.assignee !== agentId) {
        return { ok: false, reason: "taken", assignee: task.assignee };
      }
      if (task.status === "done" || task.status === "cancelled") return { ok: false, reason: "terminal" };
      const blocking = (task.dependsOn ?? []).filter(
        (dep) => tasks.find((entry) => entry.id === dep)?.status !== "done"
      );
      if (blocking.length > 0) return { ok: false, reason: "dependency", blockingDeps: blocking };
      task.status = "claimed";
      task.assignee = agentId;
      return { ok: true };
    },
  };
  return { store, claims, tasks };
}

const LEASE = 60_000;

describe("assignTeamWorkerTask", () => {
  it("claims the task the lead named", () => {
    const { store, claims } = fakeStore([
      { id: "t1", status: "pending" },
      { id: "t2", status: "pending" },
    ]);

    expect(assignTeamWorkerTask(store, "team-1", "worker-1", LEASE, "t2")).toEqual({
      ok: true,
      taskId: "t2",
      autoClaimed: false,
    });
    expect(claims).toEqual(["t2"]);
  });

  it("reports the holder instead of falling back when the named task is taken", () => {
    const { store, claims } = fakeStore([
      { id: "t1", status: "claimed", assignee: "worker-9" },
      { id: "t2", status: "pending" },
    ]);

    const result = assignTeamWorkerTask(store, "team-1", "worker-1", LEASE, "t1");

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected a refusal");
    expect(result.message).toContain('cannot claim task "t1"');
    expect(result.message).toContain("held by worker-9");
    // An explicit request never quietly retargets to another worker's job.
    expect(claims).toEqual(["t1"]);
  });

  it("takes the first ready task in creation order and skips a blocked one", () => {
    const { store, claims } = fakeStore([
      { id: "t1", status: "pending", dependsOn: ["t0"] },
      { id: "t2", status: "pending" },
      { id: "t3", status: "pending" },
    ]);

    expect(assignTeamWorkerTask(store, "team-1", "worker-1", LEASE)).toEqual({
      ok: true,
      taskId: "t2",
      autoClaimed: true,
    });
    expect(claims).toEqual(["t1", "t2"]);
  });

  it("leaves tasks already assigned to another member alone", () => {
    const { store } = fakeStore([
      { id: "t1", status: "claimed", assignee: "worker-9" },
      { id: "t2", status: "pending" },
    ]);

    expect(assignTeamWorkerTask(store, "team-1", "worker-1", LEASE)).toEqual({
      ok: true,
      taskId: "t2",
      autoClaimed: true,
    });
  });

  it("refuses the spawn when the board has no pending task", () => {
    const { store } = fakeStore([{ id: "t1", status: "done" }]);

    const result = assignTeamWorkerTask(store, "team-1", "worker-1", LEASE);

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected a refusal");
    expect(result.message).toContain("no pending task");
    expect(result.message).toContain("team_task");
  });

  it("names the blocking dependency when every pending task is unready", () => {
    const { store } = fakeStore([
      { id: "t1", status: "pending", dependsOn: ["t0"] },
      { id: "t2", status: "pending", dependsOn: ["t0"] },
    ]);

    const result = assignTeamWorkerTask(store, "team-1", "worker-1", LEASE);

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected a refusal");
    expect(result.message).toContain("no ready task");
    expect(result.message).toContain("blocked by t0");
  });

  it("explains a board that is only unclaimed because another worker won the race", () => {
    const tasks: FakeTask[] = [{ id: "t1", status: "pending" }];
    const store: TeamAssignmentStore = {
      listTasks: () => tasks.map(({ id, status }) => ({ id, status })),
      // The row still looked pending when it was listed; another member claimed it first.
      claimTask: () => ({ ok: false, reason: "taken", assignee: "worker-9" }),
    };

    const result = assignTeamWorkerTask(store, "team-1", "worker-1", LEASE);

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected a refusal");
    expect(result.message).toContain("every pending task is already claimed");
  });
});

describe("assignTeamWorkerTask write scopes", () => {
  it("skips a task whose scope is busy and takes the next ready one", () => {
    const claims: string[] = [];
    const store: TeamAssignmentStore = {
      listTasks: () => [
        { id: "t1", status: "pending" },
        { id: "t2", status: "pending" },
      ],
      claimTask: (_teamId, taskId) => {
        claims.push(taskId);
        return taskId === "t1"
          ? { ok: false, reason: "scope_conflict", conflictTaskId: "tx", conflictPath: "src/core/**" }
          : { ok: true };
      },
    };

    expect(assignTeamWorkerTask(store, "team-1", "worker-1", LEASE)).toEqual({
      ok: true,
      taskId: "t2",
      autoClaimed: true,
    });
    expect(claims).toEqual(["t1", "t2"]);
  });

  it("explains a board whose write scopes are all busy", () => {
    const store: TeamAssignmentStore = {
      listTasks: () => [{ id: "t1", status: "pending" }],
      claimTask: () => ({ ok: false, reason: "scope_conflict", conflictTaskId: "tx", conflictPath: "src/**" }),
    };

    const result = assignTeamWorkerTask(store, "team-1", "worker-1", LEASE);

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected a refusal");
    expect(result.message).toContain("write scope is busy");
    expect(result.message).toContain("src/**");
  });
});
