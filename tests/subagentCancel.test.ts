/**
 * subagentCancel.test.ts — Esc/Ctrl+C must leave the board clean without waiting
 * for the worker's promise chain to settle.
 *
 * The cancel path releases the claim and marks the member `left` synchronously,
 * then marks the instance `terminated` so a late report cannot pass as a
 * completed result or re-join the board.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
  resetTeamStoreForTests,
} from "../src/core/team/teamStore.js";
import { subagentInstances } from "../src/core/tools/state.js";
import { cancelAllSubagents, cancelSubagent } from "../src/core/tools/subagentCancel.js";
import {
  startTeamHeartbeat,
  stopAllTeamHeartbeats,
  teamHeartbeatCount,
} from "../src/core/team/teamHeartbeat.js";
import type { SubagentInstance } from "../src/core/tools/types.js";

const WS = "D:\\CancelWs";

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

function seedBoard(now = 1_000) {
  const board = createTeam({ objective: "Audit board", createdBy: "lead", now, workspace: WS });
  addTasks(board.id, [{ title: "Audit the store", description: "Check the CAS writes" }], "lead", now);
  joinTeam(board.id, { agentId: "worker-1", typeName: "reviewer", role: "auditor" }, now + 1);
  expect(claimTask(board.id, "t1", "worker-1", 60_000, now + 2).ok).toBe(true);
  return board.id;
}

function fakeInstance(status: SubagentInstance["status"], teamId: string): SubagentInstance {
  return {
    id: "worker-1",
    typeName: "reviewer",
    role: "auditor",
    status,
    logs: [],
    agent: {
      teamId,
      agentId: "worker-1",
      abort: vi.fn(),
      saveHistorySync: vi.fn(),
    },
  };
}

beforeEach(() => {
  freshDb();
  subagentInstances.clear();
  stopAllTeamHeartbeats();
});

afterEach(() => {
  subagentInstances.clear();
  stopAllTeamHeartbeats();
});

describe("cancelSubagent", () => {
  it("releases the claim and marks the member left immediately", () => {
    const teamId = seedBoard();
    subagentInstances.set("worker-1", fakeInstance("running", teamId));

    expect(cancelAllSubagents("Esc")).toBe(1);

    expect(getTask(teamId, "t1")!.status).toBe("pending");
    expect(getTask(teamId, "t1")!.assignee).toBeUndefined();
    const member = getTeam(teamId)!.members.find((entry) => entry.agentId === "worker-1")!;
    expect(member.status).toBe("left");
    expect(member.currentTaskId).toBeUndefined();
  });

  it("marks the worker terminated instead of completed and drops it from the map", () => {
    const teamId = seedBoard();
    const inst = fakeInstance("running", teamId);
    subagentInstances.set("worker-1", inst);

    cancelSubagent("worker-1", "Esc");

    expect(inst.status).toBe("terminated");
    expect(inst.completedAt).toBeGreaterThan(0);
    expect(inst.result).toContain("Esc");
    expect(inst.cancelledAt).toBeGreaterThan(0);
    expect(subagentInstances.has("worker-1")).toBe(false);
    expect(inst.agent).toBeUndefined();
  });

  it("aborts and saves history of the worker it cancels", () => {
    const teamId = seedBoard();
    const inst = fakeInstance("running", teamId);
    const agent = inst.agent;
    subagentInstances.set("worker-1", inst);

    cancelSubagent("worker-1", "SIGINT");

    expect(agent.abort).toHaveBeenCalledTimes(1);
    expect(agent.saveHistorySync).toHaveBeenCalledTimes(1);
  });

  it("cancels a waiting worker too, and leaves finished ones alone", () => {
    const teamId = seedBoard();
    subagentInstances.set("worker-1", fakeInstance("waiting", teamId));
    subagentInstances.set("worker-2", { ...fakeInstance("completed", teamId), id: "worker-2" });
    subagentInstances.set("worker-3", { ...fakeInstance("error", teamId), id: "worker-3" });

    expect(cancelAllSubagents("Esc")).toBe(1);
    expect(subagentInstances.has("worker-2")).toBe(true);
    expect(subagentInstances.has("worker-3")).toBe(true);
  });

  it("is idempotent so a second Esc cannot add a second member.left", () => {
    const teamId = seedBoard();
    subagentInstances.set("worker-1", fakeInstance("running", teamId));

    expect(cancelAllSubagents("Esc")).toBe(1);
    expect(cancelAllSubagents("Esc")).toBe(0);
    expect(cancelSubagent("worker-1", "Esc")).toBe(false);

    const leftEvents = getTeam(teamId)!.members.filter((member) => member.status === "left");
    expect(leftEvents).toHaveLength(1);
  });

  it("stops the lease beat when the worker is cancelled", () => {
    const teamId = seedBoard();
    subagentInstances.set("worker-1", fakeInstance("running", teamId));
    startTeamHeartbeat(teamId, "worker-1", { leaseMs: 600_000, intervalMs: 60_000 });
    expect(teamHeartbeatCount()).toBe(1);

    cancelSubagent("worker-1", "Esc");

    expect(teamHeartbeatCount()).toBe(0);
  });

  it("cancels a worker that never joined a board without touching the store", () => {
    const inst = fakeInstance("running", "");
    subagentInstances.set("worker-1", inst);

    expect(cancelAllSubagents("Esc")).toBe(1);
    expect(inst.status).toBe("terminated");
    expect(subagentInstances.size).toBe(0);
  });
});
