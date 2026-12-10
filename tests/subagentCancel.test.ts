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
  pauseTeam,
  resetTeamStoreForTests,
  resumeTeam,
} from "../src/core/team/teamStore.js";
import { subagentInstances, subscribeToSubagents } from "../src/core/tools/state.js";
import {
  cancelAllSubagents,
  cancelSubagent,
  isSubagentPaused,
  pauseSubagent,
  resumeSubagent,
} from "../src/core/tools/subagentCancel.js";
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

describe("pauseSubagent / resumeSubagent", () => {
  it("pauses a running worker cooperatively and records pause metadata", () => {
    const teamId = seedBoard();
    const inst = fakeInstance("running", teamId);
    const pause = vi.fn();
    (inst.agent as any).pause = pause;
    subagentInstances.set("worker-1", inst);

    expect(pauseSubagent("worker-1", 2_000)).toEqual({ ok: true });
    expect(inst.status).toBe("paused");
    expect(inst.prePauseStatus).toBe("running");
    expect(inst.pausedAt).toBe(2_000);
    expect(pause).toHaveBeenCalledTimes(1);
    expect(isSubagentPaused("worker-1")).toBe(true);
  });

  it("rejects double-pause and pausing a completed worker", () => {
    const teamId = seedBoard();
    const inst = fakeInstance("running", teamId);
    subagentInstances.set("worker-1", inst);
    expect(pauseSubagent("worker-1", 2_000).ok).toBe(true);
    expect(pauseSubagent("worker-1", 2_100)).toEqual({ ok: false, reason: "already paused" });

    const done = fakeInstance("completed", teamId);
    subagentInstances.set("worker-2", { ...done, id: "worker-2" });
    expect(pauseSubagent("worker-2", 2_200)).toEqual({
      ok: false,
      reason: "not active (status: completed)",
    });
    expect(pauseSubagent("missing", 2_200)).toEqual({ ok: false, reason: "not found" });
  });

  it("resumes a paused worker, restores status, and accumulates paused duration", () => {
    const teamId = seedBoard();
    const inst = fakeInstance("waiting", teamId);
    const resume = vi.fn();
    (inst.agent as any).resume = resume;
    subagentInstances.set("worker-1", inst);

    expect(pauseSubagent("worker-1", 2_000).ok).toBe(true);
    expect(resumeSubagent("worker-1", 5_500)).toEqual({ ok: true });
    expect(inst.status).toBe("waiting");
    expect(inst.prePauseStatus).toBeUndefined();
    expect(inst.pausedAt).toBeUndefined();
    expect(inst.pausedTotalMs).toBe(3_500);
    expect(resume).toHaveBeenCalledTimes(1);
    expect(isSubagentPaused("worker-1")).toBe(false);
  });

  it("does not fail pause/resume when a change listener throws", () => {
    const teamId = seedBoard();
    const inst = fakeInstance("running", teamId);
    subagentInstances.set("worker-1", inst);
    const healthy = vi.fn();
    const unsubThrowing = subscribeToSubagents(() => {
      throw new Error("listener boom");
    });
    const unsubHealthy = subscribeToSubagents(healthy);
    try {
      // Regression: a throwing subscriber (e.g. a server bridge resolving a
      // path from a missing workingDirectory) used to surface as a tool
      // error even though the status transition had already applied, so
      // callers retried resume and polled status after every attempt.
      expect(pauseSubagent("worker-1", 2_000)).toEqual({ ok: true });
      expect(inst.status).toBe("paused");
      expect(resumeSubagent("worker-1", 3_000)).toEqual({ ok: true });
      expect(inst.status).toBe("running");
      expect(healthy).toHaveBeenCalled();
    } finally {
      unsubThrowing();
      unsubHealthy();
    }
  });

  it("rejects resuming a worker that is not paused", () => {
    const teamId = seedBoard();
    subagentInstances.set("worker-1", fakeInstance("running", teamId));
    expect(resumeSubagent("worker-1", 2_000)).toEqual({
      ok: false,
      reason: "not paused (status: running)",
    });
    expect(resumeSubagent("missing", 2_000)).toEqual({ ok: false, reason: "not found" });
  });

  it("still cancels a paused worker", () => {
    const teamId = seedBoard();
    const inst = fakeInstance("running", teamId);
    subagentInstances.set("worker-1", inst);
    expect(pauseSubagent("worker-1", 2_000).ok).toBe(true);
    expect(cancelSubagent("worker-1", "Esc", 3_000)).toBe(true);
    expect(inst.status).toBe("terminated");
  });
});

describe("pauseTeam / resumeTeam", () => {
  it("pauses and resumes a team, gating claims and task creation while paused", () => {
    const teamId = seedBoard();
    expect(pauseTeam(teamId, "lead", 2_000)).toBe(true);
    expect(getTeam(teamId)?.status).toBe("paused");
    expect(pauseTeam(teamId, "lead", 2_100)).toBe(false);

    expect(claimTask(teamId, "t1", "worker-1", 60_000, 2_200)).toEqual({
      ok: false,
      reason: "paused",
    });
    expect(() => addTasks(teamId, [{ title: "Blocked while paused" }], "lead", 2_300)).toThrow(
      /is paused/,
    );

    expect(resumeTeam(teamId, "lead", 3_000)).toBe(true);
    expect(getTeam(teamId)?.status).toBe("open");
    expect(resumeTeam(teamId, "lead", 3_100)).toBe(false);
    const [task] = addTasks(teamId, [{ title: "After resume" }], "lead", 3_200);
    expect(task.title).toBe("After resume");
  });

  it("records team.paused and team.resumed events", () => {
    const teamId = seedBoard();
    expect(pauseTeam(teamId, "lead", 2_000)).toBe(true);
    expect(resumeTeam(teamId, "lead", 3_000)).toBe(true);
    const rows = getTeamDb()
      .prepare("SELECT kind FROM team_events WHERE team_id = ? AND kind IN ('team.paused','team.resumed') ORDER BY seq")
      .all(teamId) as Array<{ kind: string }>;
    expect(rows.map((r) => r.kind)).toEqual(["team.paused", "team.resumed"]);
  });
});
