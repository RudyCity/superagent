/**
 * teamLease.test.ts — a worker must keep its board claim while it is working.
 *
 * The lease exists so a dead worker's task returns to the board. A live worker
 * that spends longer than one lease inside a single step must renew it, or a
 * second worker can claim the same task while the first is still on it.
 */
import { beforeEach, describe, expect, it } from "vitest";
import fs from "fs";

import {
  addTasks,
  claimTask,
  createTeam,
  getTask,
  getTeam,
  getTeamDb,
  getTeamDbPath,
  joinTeam,
  listEvents,
  renewLease,
  resetTeamStoreForTests,
} from "../src/core/team/teamStore.js";

const WS = "D:\\LeaseWs";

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
  const db = getTeamDb();
  db.exec("DELETE FROM team_events; DELETE FROM team_tasks; DELETE FROM team_members; DELETE FROM teams;");
}

function seededTask(now: number) {
  const board = createTeam({ objective: "Lease board", createdBy: "lead", now, workspace: WS });
  addTasks(board.id, [{ title: "Audit the store", description: "Check the CAS writes" }], "lead", now);
  joinTeam(board.id, { agentId: "worker-1", typeName: "reviewer", role: "auditor" }, now + 1);
  const claim = claimTask(board.id, "t1", "worker-1", 60_000, now + 2);
  expect(claim.ok).toBe(true);
  return board.id;
}

beforeEach(() => {
  freshDb();
});

describe("renewLease", () => {
  it("extends the claim of the tasks this member holds, without bumping the revision", () => {
    const now = 5_000_000;
    const teamId = seededTask(now);
    const before = getTask(teamId, "t1")!;
    expect(before.leaseExpiresAt).toBe(now + 2 + 60_000);

    const renewed = renewLease(teamId, "worker-1", 600_000, now + 30_000);

    expect(renewed).toEqual(["t1"]);
    const after = getTask(teamId, "t1")!;
    expect(after.leaseExpiresAt).toBe(now + 30_000 + 600_000);
    // Content did not change, so the worker's own compare-and-set stays valid.
    expect(after.revision).toBe(before.revision);
    expect(after.assignee).toBe("worker-1");
    expect(after.status).toBe("claimed");
  });

  it("keeps the claim through a sweep that would otherwise reclaim it", () => {
    const now = 6_000_000;
    const teamId = seededTask(now);
    renewLease(teamId, "worker-1", 600_000, now + 30_000);

    // 5 minutes later: past the original 60s lease, before the renewed one.
    const team = getTeam(teamId, now + 300_000)!;
    expect(team.tasks.find((task) => task.id === "t1")!.status).toBe("claimed");
    expect(team.members.find((member) => member.agentId === "worker-1")!.currentTaskId).toBe("t1");
  });

  it("still lets the sweep reclaim once the renewed lease expires", () => {
    const now = 7_000_000;
    const teamId = seededTask(now);
    renewLease(teamId, "worker-1", 600_000, now + 30_000);

    const team = getTeam(teamId, now + 30_000 + 600_000 + 1)!;

    expect(team.tasks.find((task) => task.id === "t1")!.status).toBe("pending");
    expect(team.members.find((member) => member.agentId === "worker-1")!.status).toBe("idle");
    expect(listEvents(teamId, 0, 200).some((event) => event.kind === "task.reclaimed")).toBe(true);
  });

  it("renews nothing for a member that holds no task", () => {
    const now = 8_000_000;
    const teamId = seededTask(now);
    expect(renewLease(teamId, "worker-2", 600_000, now)).toEqual([]);
    expect(getTask(teamId, "t1")!.assignee).toBe("worker-1");
  });
});
