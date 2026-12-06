/**
 * teamReliability.test.ts — attempt accounting, review gate, dependency cycles,
 * claim cap, stale-board sweep, retention, stall detection, inbox push.
 */
import { beforeEach, describe, expect, it } from "vitest";
import fs from "fs";
import {
  addTasks,
  advanceInboxCursor,
  appendMessage,
  claimTask,
  closeTeam,
  createTeam,
  getTask,
  getTeam,
  getTeamDbPath,
  joinTeam,
  leaveTeam,
  listTasks,
  resetTeamStoreForTests,
  updateTask,
} from "../src/core/team/teamStore.js";
import {
  detectStalledTasks,
  listUnreadMessages,
  pruneClosedTeams,
  recordTaskFailure,
  sweepStaleTeams,
  touchLead,
} from "../src/core/team/teamStoreOps.js";
import { DEFAULT_STALE_TEAM_MS } from "../src/core/team/teamTypes.js";

const LEASE = 60_000;
const T0 = 1_000_000;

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

function seedTeam(now = T0) {
  const team = createTeam({ objective: "Reliability board", createdBy: "lead", now });
  joinTeam(team.id, { agentId: "lead", typeName: "single", role: "lead" }, now);
  joinTeam(team.id, { agentId: "w1", typeName: "coder", role: "coder" }, now);
  joinTeam(team.id, { agentId: "w2", typeName: "reviewer", role: "reviewer" }, now);
  return team.id;
}

describe("team task attempts and recovery", () => {
  beforeEach(freshDb);

  it("counts an attempt on every claim and parks the task at the ceiling", () => {
    const teamId = seedTeam();
    const [task] = addTasks(teamId, [{ title: "retention sweep", maxAttempts: 2 }], "lead", T0);

    expect(claimTask(teamId, task.id, "w1", LEASE, T0).ok).toBe(true);
    expect(getTask(teamId, task.id)?.attempts).toBe(1);
    const first = recordTaskFailure(teamId, task.id, "w1", { reason: "timeout after 25m", now: T0 + 1 });
    expect(first).toMatchObject({ ok: true, parked: false, status: "pending" });
    expect(getTask(teamId, task.id)?.lastError).toBe("timeout after 25m");
    expect(getTask(teamId, task.id)?.blockers.some((b) => b.includes("timeout"))).toBe(true);

    expect(claimTask(teamId, task.id, "w2", LEASE, T0 + 2).ok).toBe(true);
    const second = recordTaskFailure(teamId, task.id, "w2", { reason: "still timing out", now: T0 + 3 });
    expect(second).toMatchObject({ ok: true, parked: true, status: "blocked" });
    expect(getTask(teamId, task.id)?.assignee).toBeUndefined();

    // A parked task must not be silently retried by another worker.
    expect(claimTask(teamId, task.id, "w1", LEASE, T0 + 4)).toMatchObject({ ok: false, reason: "exhausted" });
  });

  it("records the failure reason as evidence so the next worker inherits context", () => {
    const teamId = seedTeam();
    const [task] = addTasks(teamId, [{ title: "audit" }], "lead", T0);
    claimTask(teamId, task.id, "w1", LEASE, T0);

    recordTaskFailure(teamId, task.id, "w1", {
      reason: "worker timed out",
      addEvidence: ["partial: ttl compare uses ISO strings"],
      now: T0 + 1,
    });

    expect(getTask(teamId, task.id)?.evidence).toContain("partial: ttl compare uses ISO strings");
    expect(getTask(teamId, task.id)?.status).toBe("pending");
  });

  it("refuses to record a failure for another worker's task", () => {
    const teamId = seedTeam();
    const [task] = addTasks(teamId, [{ title: "audit" }], "lead", T0);
    claimTask(teamId, task.id, "w1", LEASE, T0);

    expect(recordTaskFailure(teamId, task.id, "w2", { reason: "nope" }).reason).toBe("not_owner");
  });
});

describe("team review gate", () => {
  beforeEach(freshDb);

  it("requires the lead to accept a task that has acceptance criteria", () => {
    const teamId = seedTeam();
    const [task] = addTasks(
      teamId,
      [{ title: "memory audit", acceptance: ["every finding cites file:line"] }],
      "lead",
      T0
    );
    claimTask(teamId, task.id, "w1", LEASE, T0);

    // Simulate the settlement path: a completed worker report moves it to review.
    updateTask(teamId, task.id, { status: "review", addEvidence: ["report excerpt"] }, "w1", { leaseMs: LEASE });
    expect(getTask(teamId, task.id)?.status).toBe("review");

    // The worker that wrote it cannot accept its own work.
    expect(updateTask(teamId, task.id, { status: "done" }, "w1", { leaseMs: LEASE })).toMatchObject({
      ok: false,
      reason: "forbidden",
    });

    const accepted = updateTask(teamId, task.id, { status: "done" }, "lead", { isLead: true, leaseMs: LEASE });
    expect(accepted.ok).toBe(true);
    expect(getTask(teamId, task.id)?.verifiedBy).toBe("lead");
    expect(getTask(teamId, task.id)?.verifiedAt).toBeGreaterThan(0);
  });
});

describe("team dependency graph", () => {
  beforeEach(freshDb);

  it("rejects a cycle introduced by a new task batch", () => {
    const teamId = seedTeam();
    addTasks(teamId, [{ id: "a", title: "a" }], "lead", T0);

    expect(() =>
      addTasks(
        teamId,
        [
          { id: "b", title: "b", dependsOn: ["c"] },
          { id: "c", title: "c", dependsOn: ["b"] },
        ],
        "lead",
        T0
      )
    ).toThrow(/Dependency cycle detected/);
    // The failed batch is rolled back: neither task exists.
    expect(listTasks(teamId).map((t) => t.id)).toEqual(["a"]);
  });

  it("unblocks a blocked dependent when its dependency is done", () => {
    const teamId = seedTeam();
    addTasks(teamId, [{ id: "a", title: "a" }], "lead", T0);
    addTasks(teamId, [{ id: "b", title: "b", dependsOn: ["a"] }], "lead", T0);
    updateTask(teamId, "b", { status: "blocked" }, "lead", { isLead: true, leaseMs: LEASE });

    updateTask(teamId, "a", { status: "done", evidence: ["a landed"] }, "lead", { isLead: true, leaseMs: LEASE });

    expect(getTask(teamId, "b")?.status).toBe("pending");
  });
});

describe("team concurrency cap", () => {
  beforeEach(freshDb);

  it("refuses a claim past the board's active-claim cap", () => {
    const teamId = seedTeam();
    addTasks(teamId, [{ id: "a", title: "a" }, { id: "b", title: "b" }], "lead", T0);

    expect(claimTask(teamId, "a", "w1", LEASE, T0, 1).ok).toBe(true);
    expect(claimTask(teamId, "b", "w2", LEASE, T0, 1)).toMatchObject({ ok: false, reason: "claim_cap" });
  });
});

describe("team liveness and housekeeping", () => {
  beforeEach(freshDb);

  it("closes a board whose lead went silent and has no live worker", () => {
    const teamId = seedTeam();
    leaveTeam(teamId, "w1");
    leaveTeam(teamId, "w2");

    expect(sweepStaleTeams({ now: T0 + DEFAULT_STALE_TEAM_MS + 1 })).toContain(teamId);
    expect(getTeam(teamId)?.status).toBe("closed");
  });

  it("keeps a board alive while the lead keeps touching it", () => {
    const teamId = seedTeam();
    leaveTeam(teamId, "w1");
    leaveTeam(teamId, "w2");
    touchLead(teamId, T0 + DEFAULT_STALE_TEAM_MS);

    expect(sweepStaleTeams({ now: T0 + DEFAULT_STALE_TEAM_MS + 1 })).toEqual([]);
  });

  it("prunes closed boards past the retention window", () => {
    const teamId = seedTeam();
    closeTeam(teamId, "lead", "completed", T0);

    expect(pruneClosedTeams({ now: T0 + 31 * 24 * 60 * 60 * 1000 })).toContain(teamId);
    expect(getTeam(teamId)).toBeUndefined();
  });

  it("reports stalled non-terminal tasks", () => {
    const teamId = seedTeam();
    addTasks(teamId, [{ id: "a", title: "a" }], "lead", T0);

    const stalls = detectStalledTasks(teamId, { now: T0 + 30 * 60_000, staleMs: 10 * 60_000 });
    expect(stalls.map((s) => s.taskId)).toEqual(["a"]);
    expect(stalls[0].idleMs).toBeGreaterThanOrEqual(10 * 60_000);
  });
  it("keeps board state across a store reopen (WAL durability)", () => {
    const teamId = seedTeam();
    addTasks(teamId, [{ id: "a", title: "a" }], "lead", T0);

    resetTeamStoreForTests();

    expect(getTeam(teamId)?.tasks.map((t) => t.id)).toEqual(["a"]);
  });
});

describe("team unread messages", () => {
  beforeEach(freshDb);

  it("returns broadcast and direct messages, then nothing once the cursor advances", () => {
    const teamId = seedTeam();
    appendMessage(teamId, "lead", "blocker", "store locked", "broadcast", T0);
    appendMessage(teamId, "lead", "note", "for w1 only", "w1", T0 + 1);
    appendMessage(teamId, "lead", "note", "for w2 only", "w2", T0 + 2);

    const unread = listUnreadMessages(teamId, "w1");
    expect(unread.map((e) => e.payload.message)).toEqual(["store locked", "for w1 only"]);

    advanceInboxCursor(teamId, "w1", Math.max(...unread.map((e) => e.seq)));
    expect(listUnreadMessages(teamId, "w1")).toEqual([]);
  });
});
