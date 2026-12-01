/**
 * teamHeartbeat.test.ts — a claim must not expire under a worker that is still
 * working, even when one tool call outlives the whole lease.
 *
 * The beat renews on a wall-clock interval, independent of the agent loop, and
 * must stop the moment the worker finishes or is cancelled.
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
import {
  heartbeatIntervalMs,
  startTeamHeartbeat,
  stopAllTeamHeartbeats,
  stopTeamHeartbeat,
  teamHeartbeatCount,
} from "../src/core/team/teamHeartbeat.js";

const WS = "D:\\BeatWs";
const LEASE_MS = 600_000;
const START = 1_000_000;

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

function seedClaim(leaseMs = 30_000): string {
  const board = createTeam({ objective: "Beat board", createdBy: "lead", now: START, workspace: WS });
  addTasks(board.id, [{ title: "Long build", description: "Runs longer than the lease" }], "lead", START);
  joinTeam(board.id, { agentId: "worker-1", typeName: "reviewer", role: "builder" }, START + 1);
  expect(claimTask(board.id, "t1", "worker-1", leaseMs, START + 2).ok).toBe(true);
  return board.id;
}

beforeEach(() => {
  stopAllTeamHeartbeats();
  freshDb();
  vi.useFakeTimers();
  vi.setSystemTime(START);
});

afterEach(() => {
  stopAllTeamHeartbeats();
  vi.useRealTimers();
});

describe("team heartbeat", () => {
  it("renews the claim on its interval", async () => {
    const teamId = seedClaim();
    expect(getTask(teamId, "t1")!.leaseExpiresAt).toBe(START + 2 + 30_000);

    startTeamHeartbeat(teamId, "worker-1", { leaseMs: LEASE_MS, intervalMs: 1_000 });
    await vi.advanceTimersByTimeAsync(1_000);

    expect(getTask(teamId, "t1")!.leaseExpiresAt).toBe(START + 1_000 + LEASE_MS);
  });

  it("keeps the claim through a sweep that would have reclaimed the original lease", async () => {
    const teamId = seedClaim();
    startTeamHeartbeat(teamId, "worker-1", { leaseMs: LEASE_MS, intervalMs: 1_000 });

    // 60 seconds of wall clock: the original 30s lease is long gone.
    await vi.advanceTimersByTimeAsync(60_000);
    const team = getTeam(teamId, Date.now())!;

    expect(team.tasks.find((task) => task.id === "t1")!.status).toBe("claimed");
    expect(team.members.find((member) => member.agentId === "worker-1")!.currentTaskId).toBe("t1");
  });

  it("stops renewing once the beat is stopped", async () => {
    const teamId = seedClaim();
    startTeamHeartbeat(teamId, "worker-1", { leaseMs: LEASE_MS, intervalMs: 1_000 });
    await vi.advanceTimersByTimeAsync(1_000);
    const renewed = getTask(teamId, "t1")!.leaseExpiresAt;

    expect(stopTeamHeartbeat("worker-1")).toBe(true);
    expect(stopTeamHeartbeat("worker-1")).toBe(false);
    await vi.advanceTimersByTimeAsync(10_000);

    expect(getTask(teamId, "t1")!.leaseExpiresAt).toBe(renewed);
    expect(teamHeartbeatCount()).toBe(0);
    // Without the beat, the sweep reclaims the task after the lease ends.
    const team = getTeam(teamId, renewed! + 1)!;
    expect(team.tasks.find((task) => task.id === "t1")!.status).toBe("pending");
  });

  it("keeps one beat per worker even when started twice", async () => {
    const teamId = seedClaim();
    startTeamHeartbeat(teamId, "worker-1", { leaseMs: LEASE_MS, intervalMs: 1_000 });
    startTeamHeartbeat(teamId, "worker-1", { leaseMs: LEASE_MS, intervalMs: 1_000 });

    expect(teamHeartbeatCount()).toBe(1);
  });

  it("computes half the lease, with a one-second floor", () => {
    expect(heartbeatIntervalMs(600_000)).toBe(300_000);
    expect(heartbeatIntervalMs(30_000)).toBe(15_000);
    expect(heartbeatIntervalMs(2_000)).toBe(1_000);
    expect(heartbeatIntervalMs(500)).toBe(1_000);
  });
});
