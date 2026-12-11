import { describe, it, expect, beforeEach } from "vitest";
import fs from "fs";
import path from "path";
import { createSqliteDb } from "../src/core/storage/historyCore.js";
import {
  closeTeam,
  createTeam,
  getTeam,
  getTeamDb,
  getTeamDbPath,
  listTeams,
  pauseTeam,
  resetTeamStoreForTests,
} from "../src/core/team/teamStore.js";
import { resolveActiveTeamId, resolvePausedTeamId } from "../src/core/team/teamContext.js";

const IS_WINDOWS = process.platform === "win32";
const WS_A = IS_WINDOWS ? "D:\\Proj" : "/tmp/proj-a";
const WS_B = IS_WINDOWS ? "E:\\Other" : "/tmp/proj-b";

function freshDb(): void {
  resetTeamStoreForTests();
  const db = getTeamDb();
  db.exec("DELETE FROM team_events; DELETE FROM team_tasks; DELETE FROM team_members; DELETE FROM teams;");
}

function teamIds(teams: Array<{ id: string }>): string[] {
  return teams.map((team) => team.id).sort();
}

/** The `teams` table as it shipped before session_id existed (also pre-paused). */
const PRE_SESSION_TEAMS_SCHEMA = `
CREATE TABLE teams (
  id         TEXT PRIMARY KEY,
  goal_json  TEXT NOT NULL,
  revision   INTEGER NOT NULL DEFAULT 1,
  status     TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed')),
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
`;

const LEGACY_GOAL_JSON = JSON.stringify({
  objective: "Pre-session board",
  acceptance: [],
  nonGoals: [],
  constraints: [],
  revision: 1,
  updatedAt: 1_000,
  updatedBy: "lead",
});

describe("team session scoping", () => {
  beforeEach(() => {
    freshDb();
  });

  it("persists the owning chat session and scopes listings by it", () => {
    const boardA = createTeam({ objective: "A", createdBy: "lead", now: 1_000, workspace: WS_A, sessionId: "sess-a" });
    const boardB = createTeam({ objective: "B", createdBy: "lead", now: 2_000, workspace: WS_A, sessionId: "sess-b" });

    expect(getTeam(boardA.id)!.sessionId).toBe("sess-a");
    expect(teamIds(listTeams(WS_A, "sess-a"))).toEqual([boardA.id]);
    expect(teamIds(listTeams(WS_A, "sess-b"))).toEqual([boardB.id]);
    // Session-less listings (MCP, legacy callers) keep the old behaviour.
    expect(teamIds(listTeams(WS_A))).toEqual(teamIds([boardA, boardB]));
    const listed = listTeams(WS_A, "sess-a")[0];
    expect(listed.sessionId).toBe("sess-a");
  });

  it("resolves each chat session to its own board on the same workspace", () => {
    const boardA = createTeam({ objective: "A older", createdBy: "lead", now: 1_000, workspace: WS_A, sessionId: "sess-a" });
    const boardB = createTeam({ objective: "B newer", createdBy: "lead", now: 2_000, workspace: WS_A, sessionId: "sess-b" });

    // The second terminal must not steal the first terminal's board just
    // because it was created most recently.
    expect(resolveActiveTeamId(undefined, WS_A, "sess-a")).toBe(boardA.id);
    expect(resolveActiveTeamId(undefined, WS_A, "sess-b")).toBe(boardB.id);
    // A session that owns no board gets none instead of another session's.
    expect(resolveActiveTeamId(undefined, WS_A, "sess-stranger")).toBeUndefined();
    // Session-less resolution keeps the pre-session newest-open rule.
    expect(resolveActiveTeamId(undefined, WS_A)).toBe(boardB.id);
    // Explicit ids still win over every scope.
    expect(resolveActiveTeamId(boardA.id, WS_A, "sess-b")).toBe(boardA.id);
  });

  it("keeps legacy NULL-session boards out of session-scoped resolution only", () => {
    const legacy = createTeam({ objective: "Legacy", createdBy: "lead", now: 1_000, workspace: WS_A });
    expect(legacy.sessionId).toBeUndefined();

    expect(resolveActiveTeamId(undefined, WS_A, "sess-a")).toBeUndefined();
    expect(listTeams(WS_A, "sess-a")).toEqual([]);
    // Still reachable session-less, and by explicit id from any session.
    expect(resolveActiveTeamId(undefined, WS_A)).toBe(legacy.id);
    expect(resolveActiveTeamId(legacy.id, WS_A, "sess-a")).toBe(legacy.id);
  });

  it("honours a sticky open board over the session's newest, then falls through", () => {
    const older = createTeam({ objective: "Older own", createdBy: "lead", now: 1_000, workspace: WS_A, sessionId: "sess-a" });
    const newer = createTeam({ objective: "Newer own", createdBy: "lead", now: 2_000, workspace: WS_A, sessionId: "sess-a" });
    const foreign = createTeam({ objective: "Foreign ws", createdBy: "lead", now: 3_000, workspace: WS_B, sessionId: "sess-a" });

    // Sticky (spawned worker / freshly created board on this agent instance).
    expect(resolveActiveTeamId(undefined, WS_A, "sess-a", older.id)).toBe(older.id);
    // A sticky board from another workspace is not visible here.
    expect(resolveActiveTeamId(undefined, WS_A, "sess-a", foreign.id)).toBe(newer.id);
    // Once the sticky board closes, resolution falls through to the session's.
    expect(closeTeam(older.id, "lead", "completed", 4_000)).toBe(true);
    expect(resolveActiveTeamId(undefined, WS_A, "sess-a", older.id)).toBe(newer.id);
  });

  it("resolves paused boards with the same session priority", () => {
    const boardA = createTeam({ objective: "A", createdBy: "lead", now: 1_000, workspace: WS_A, sessionId: "sess-a" });
    const boardB = createTeam({ objective: "B", createdBy: "lead", now: 2_000, workspace: WS_A, sessionId: "sess-b" });
    expect(pauseTeam(boardA.id, "lead")).toBe(true);
    expect(pauseTeam(boardB.id, "lead")).toBe(true);

    expect(resolvePausedTeamId(undefined, WS_A, "sess-a")).toBe(boardA.id);
    expect(resolvePausedTeamId(undefined, WS_A, "sess-b")).toBe(boardB.id);
    expect(resolvePausedTeamId(undefined, WS_A, "sess-stranger")).toBeUndefined();
    expect(resolvePausedTeamId(undefined, WS_A)).toBe(boardB.id);
  });

  it("migrates a pre-session database forward without guessing a session", () => {
    const migrateDir = fs.mkdtempSync(path.join(path.dirname(getTeamDbPath()), "teams-session-migrate-"));
    const previousConfigDir = process.env.SUPERAGENT_CONFIG_DIR;
    process.env.SUPERAGENT_CONFIG_DIR = migrateDir;
    try {
      resetTeamStoreForTests();
      const raw = createSqliteDb(getTeamDbPath());
      try {
        raw.exec(PRE_SESSION_TEAMS_SCHEMA);
        raw
          .prepare(
            "INSERT INTO teams (id, goal_json, revision, status, created_by, created_at, updated_at) " +
              "VALUES (?, ?, 1, 'open', 'lead', ?, ?)"
          )
          .run("legacy-1", LEGACY_GOAL_JSON, 1_000, 1_000);
      } finally {
        raw.close();
      }

      // Opening through the store adds session_id (and rebuilds the status
      // CHECK for 'paused' without losing the column).
      const db = getTeamDb();
      const columns = (db.prepare("PRAGMA table_info(teams)").all() as any[]).map((c) => String(c.name));
      expect(columns).toContain("session_id");

      const legacy = getTeam("legacy-1");
      expect(legacy).toBeDefined();
      expect(legacy!.sessionId).toBeUndefined();
      expect(listTeams(WS_A, "sess-a")).toEqual([]);
      expect(teamIds(listTeams())).toContain("legacy-1");

      const scoped = createTeam({ objective: "Post-migration", createdBy: "lead", now: 2_000, workspace: WS_A, sessionId: "sess-a" });
      expect(teamIds(listTeams(WS_A, "sess-a"))).toEqual([scoped.id]);
      expect(resolveActiveTeamId(undefined, WS_A, "sess-a")).toBe(scoped.id);
    } finally {
      resetTeamStoreForTests();
      if (previousConfigDir === undefined) delete process.env.SUPERAGENT_CONFIG_DIR;
      else process.env.SUPERAGENT_CONFIG_DIR = previousConfigDir;
    }
  });
});
