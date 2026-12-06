/**
 * teamSettlement.test.ts — a report that says "completed" must close its task;
 * anything else records why and leaves the claim for `leaveTeam` to release.
 */
import { describe, expect, it } from "vitest";

import { settlementExcerpt, settleTeamTask, type SettlementStore } from "../src/core/team/teamSettlement.js";

interface FakeTask {
  id: string;
  status: string;
  assignee?: string;
}

function fakeStore(task: FakeTask | undefined) {
  const updates: Array<{ patch: Record<string, unknown>; agentId: string }> = [];
  const store: SettlementStore = {
    getTask: () => task,
    updateTask: (_teamId, _taskId, patch, agentId) => {
      updates.push({ patch, agentId });
      return { ok: true };
    },
  };
  return { store, updates };
}

const LEASE = 600_000;

describe("settleTeamTask", () => {
  it("closes a completed task with the report as evidence", () => {
    const { store, updates } = fakeStore({ id: "t1", status: "claimed", assignee: "worker-1" });

    const result = settleTeamTask(store, "team-1", "t1", "worker-1", "Done.   Ran build\nand tests.", "completed", LEASE);

    expect(result).toEqual({ ok: true, status: "done" });
    expect(updates).toHaveLength(1);
    expect(updates[0].patch.status).toBe("done");
    expect(updates[0].patch.addEvidence).toEqual(["Done. Ran build and tests."]);
    expect(updates[0].agentId).toBe("worker-1");
  });

  it("records the reason as a blocker when the outcome is not completed", () => {
    const { store, updates } = fakeStore({ id: "t1", status: "claimed", assignee: "worker-1" });

    const result = settleTeamTask(store, "team-1", "t1", "worker-1", "Half the API is wired.", "partial", LEASE);

    expect(result).toEqual({ ok: true, status: "blocked" });
    expect(updates[0].patch).toEqual({ addBlockers: ["partial: Half the API is wired."] });
  });

  it("refuses to touch a task owned by another worker", () => {
    const { store, updates } = fakeStore({ id: "t1", status: "claimed", assignee: "worker-9" });

    expect(settleTeamTask(store, "team-1", "t1", "worker-1", "Done.", "completed", LEASE)).toEqual({
      ok: false,
      reason: "not_owner",
    });
    expect(updates).toHaveLength(0);
  });

  it("leaves a terminal task alone", () => {
    const { store, updates } = fakeStore({ id: "t1", status: "done", assignee: "worker-1" });

    expect(settleTeamTask(store, "team-1", "t1", "worker-1", "Done.", "completed", LEASE)).toEqual({
      ok: false,
      reason: "terminal",
    });
    expect(updates).toHaveLength(0);
  });

  it("cannot close a task without a report to use as evidence", () => {
    const { store, updates } = fakeStore({ id: "t1", status: "claimed", assignee: "worker-1" });

    expect(settleTeamTask(store, "team-1", "t1", "worker-1", "   ", "completed", LEASE)).toEqual({
      ok: false,
      reason: "no_report",
    });
    expect(updates).toHaveLength(0);
  });

  it("sends a task with acceptance criteria to review instead of closing it", () => {
    const { store, updates } = fakeStore({
      id: "t1",
      status: "claimed",
      assignee: "worker-1",
      acceptance: ["every finding cites file:line"],
    });

    const result = settleTeamTask(store, "team-1", "t1", "worker-1", "Audit done.", "completed", LEASE);

    expect(result).toEqual({ ok: true, status: "review" });
    expect(updates[0].patch.status).toBe("review");
  });

  it("delegates failure accounting to recordTaskFailure when the store supports it", () => {
    const failures: Array<Record<string, unknown>> = [];
    const store = {
      getTask: () => ({ id: "t1", status: "claimed", assignee: "worker-1" }),
      updateTask: () => ({ ok: true }),
      recordTaskFailure: (_teamId: string, _taskId: string, agentId: string, input: Record<string, unknown>) => {
        failures.push({ agentId, ...input });
        return { ok: true, armed: false, attempts: 1, status: "pending" };
      },
    } as unknown as SettlementStore;

    const result = settleTeamTask(store, "team-1", "t1", "worker-1", "half done", "partial", LEASE);

    expect(result).toEqual({ ok: true, status: "pending" });
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({
      agentId: "worker-1",
      reason: "partial: half done",
      addEvidence: ["half done"],
    });
  });

  it("caps the evidence excerpt and collapses whitespace", () => {
    expect(settlementExcerpt(`a\n\n   b ${"x".repeat(500)}`)).toHaveLength(400);
    expect(settlementExcerpt(undefined)).toBe("");
  });
});
