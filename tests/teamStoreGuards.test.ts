/**
 * teamStoreGuards.test.ts — the store is the single choke point for the team
 * rules the tool layer used to enforce alone: the member cap, the write-scope
 * guard on a claim, and a bounded event log.
 */
import { beforeEach, describe, expect, it } from "vitest";
import fs from "fs";

import {
  addTasks,
  appendMessage,
  claimTask,
  createTeam,
  getTask,
  getTeam,
  getTeamDb,
  getTeamDbPath,
  joinTeam,
  listMembers,
  resetTeamStoreForTests,
  updateTask,
} from "../src/core/team/teamStore.js";

const WS = "D:\\GuardsWs";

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

beforeEach(() => {
  freshDb();
});

describe("joinTeam member cap", () => {
  it("refuses a sixth worker when five are already active", () => {
    const board = createTeam({ objective: "Cap board", createdBy: "lead", now: 1_000, workspace: WS });
    joinTeam(board.id, { agentId: "lead", typeName: "single", role: "lead" }, 1_001, 6);
    for (let index = 1; index <= 5; index += 1) {
      expect(joinTeam(board.id, { agentId: `w${index}` }, 1_002, 6)).toBeDefined();
    }

    expect(joinTeam(board.id, { agentId: "w6" }, 1_003, 6)).toBeUndefined();
    expect(listMembers(board.id).filter((member) => member.status !== "left")).toHaveLength(6);
  });

  it("lets a returning member refresh without counting twice", () => {
    const board = createTeam({ objective: "Cap board", createdBy: "lead", now: 1_000, workspace: WS });
    joinTeam(board.id, { agentId: "lead", typeName: "single", role: "lead" }, 1_001, 1);

    expect(joinTeam(board.id, { agentId: "lead", typeName: "single", role: "lead" }, 1_002, 1)).toBeDefined();
  });

  it("has no cap when none is supplied", () => {
    const board = createTeam({ objective: "Open board", createdBy: "lead", now: 1_000, workspace: WS });
    for (let index = 1; index <= 10; index += 1) {
      expect(joinTeam(board.id, { agentId: `w${index}` }, 1_001)).toBeDefined();
    }
  });
});

describe("claimTask write-scope guard", () => {
  it("refuses a claim that overlaps a task already in progress", () => {
    const board = createTeam({ objective: "Scope board", createdBy: "lead", now: 1_000, workspace: WS });
    addTasks(board.id, [
      { title: "Store audit", fileScope: ["src/core/team/teamStore.ts"] },
      { title: "Team audit", fileScope: ["src/core/**"] },
    ], "lead", 1_100);
    joinTeam(board.id, { agentId: "w1" }, 1_101);
    joinTeam(board.id, { agentId: "w2" }, 1_101);
    expect(claimTask(board.id, "t1", "w1", 60_000, 1_200).ok).toBe(true);

    const claim = claimTask(board.id, "t2", "w2", 60_000, 1_200);

    expect(claim.ok).toBe(false);
    expect(claim.reason).toBe("scope_conflict");
    expect(claim.conflictTaskId).toBe("t1");
    expect(claim.conflictPath).toBe("src/core/**");
    expect(getTask(board.id, "t2")!.status).toBe("pending");
  });

  it("allows a disjoint task to be claimed in parallel", () => {
    const board = createTeam({ objective: "Scope board", createdBy: "lead", now: 1_000, workspace: WS });
    addTasks(board.id, [
      { title: "Team audit", fileScope: ["src/core/team/**"] },
      { title: "API audit", fileScope: ["src/api/**"] },
    ], "lead", 1_100);
    joinTeam(board.id, { agentId: "w1" }, 1_101);
    joinTeam(board.id, { agentId: "w2" }, 1_101);

    expect(claimTask(board.id, "t1", "w1", 60_000, 1_200).ok).toBe(true);
    expect(claimTask(board.id, "t2", "w2", 60_000, 1_200).ok).toBe(true);
  });

  it("releases the path once the holding task is done", () => {
    const board = createTeam({ objective: "Scope board", createdBy: "lead", now: 1_000, workspace: WS });
    addTasks(board.id, [
      { title: "Team audit", fileScope: ["src/core/**"] },
      { title: "Store audit", fileScope: ["src/core/team/teamStore.ts"] },
    ], "lead", 1_100);
    joinTeam(board.id, { agentId: "w1" }, 1_101);
    joinTeam(board.id, { agentId: "w2" }, 1_101);
    claimTask(board.id, "t1", "w1", 60_000, 1_200);
    expect(claimTask(board.id, "t2", "w2", 60_000, 1_200).reason).toBe("scope_conflict");

    updateTask(board.id, "t1", { status: "done", evidence: ["audited"] }, "w1", { isLead: true, now: 1_300 });

    expect(claimTask(board.id, "t2", "w2", 60_000, 1_400).ok).toBe(true);
  });
});

describe("event retention", () => {
  it("keeps the newest window and drops the oldest events", () => {
    const board = createTeam({ objective: "Retention board", createdBy: "lead", now: 1_000, workspace: WS });
    for (let index = 0; index < 2_050; index += 1) {
      appendMessage(board.id, "lead", "note", `note ${index}`, "broadcast", 1_100 + index);
    }

    const count = getTeamDb()
      .prepare("SELECT COUNT(*) AS n FROM team_events WHERE team_id = ?")
      .get(board.id) as { n: number };

    expect(Number(count.n)).toBeLessThanOrEqual(2_000);
    expect(getTeam(board.id)!.tasks).toHaveLength(0);
  });
});
