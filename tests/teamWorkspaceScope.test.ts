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
  resetTeamStoreForTests,
} from "../src/core/team/teamStore.js";
import { resolveActiveTeamId } from "../src/core/team/teamContext.js";

const IS_WINDOWS = process.platform === "win32";
const WS_A = IS_WINDOWS ? "D:\\Proj" : "/tmp/proj-a";
const WS_B = IS_WINDOWS ? "E:\\Other" : "/tmp/proj-b";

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
  // On Windows bun:sqlite keeps the file locked after close, so the rmSync above
  // can no-op (the mirrored helper in teamStore.test.ts relies on per-team
  // assertions and never notices). Clearing the tables gives every test a clean
  // board regardless of whether the file was actually replaced.
  const db = getTeamDb();
  db.exec("DELETE FROM team_events; DELETE FROM team_tasks; DELETE FROM team_members; DELETE FROM teams;");
}

/** The `teams` table exactly as it shipped before boards gained a workspace. */
const PRE_WORKSPACE_TEAMS_SCHEMA = `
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
  objective: "Legacy profile-wide board",
  acceptance: [],
  nonGoals: [],
  constraints: [],
  revision: 1,
  updatedAt: 1_000,
  updatedBy: "lead",
});

/** Write an old-format database with one board, as an upgrade would find it. */
function seedPreWorkspaceDb(): void {
  resetTeamStoreForTests();
  const raw = createSqliteDb(getTeamDbPath());
  try {
    raw.exec(PRE_WORKSPACE_TEAMS_SCHEMA);
    raw
      .prepare(
        "INSERT INTO teams (id, goal_json, revision, status, created_by, created_at, updated_at) " +
          "VALUES (?, ?, 1, 'open', 'lead', ?, ?)"
      )
      .run("legacy-1", LEGACY_GOAL_JSON, 1_000, 1_000);
  } finally {
    raw.close();
  }
}

function teamIds(teams: Array<{ id: string }>): string[] {
  return teams.map((team) => team.id).sort();
}

describe("team workspace scoping", () => {
  beforeEach(() => {
    freshDb();
  });

  it("returns only a workspace's boards plus legacy boards, never another workspace's", () => {
    const boardA = createTeam({ objective: "Alpha board", createdBy: "lead", now: 1_000, workspace: WS_A });
    const boardB = createTeam({ objective: "Beta board", createdBy: "lead", now: 2_000, workspace: WS_B });
    const legacy = createTeam({ objective: "Legacy board", createdBy: "lead", now: 3_000 });

    const visibleA = listTeams(WS_A);
    expect(teamIds(visibleA)).toEqual(teamIds([boardA, legacy]));
    expect(visibleA.some((team) => team.id === boardB.id)).toBe(false);

    // No workspaces given → everything, the pre-workspace behaviour.
    expect(teamIds(listTeams())).toEqual(teamIds([boardA, boardB, legacy]));
  });

  it("normalizes trailing and mixed separators so one directory is one board", () => {
    if (IS_WINDOWS) {
      const board = createTeam({ objective: "Separator board", createdBy: "lead", now: 1_000, workspace: "D:/proj/" });
      // Stored form is the normalized absolute path, not the caller's spelling.
      expect(getTeam(board.id)!.workspace).toBe("D:\\proj");
      expect(teamIds(listTeams("d:\\proj"))).toContain(board.id);
      expect(teamIds(listTeams("D:\\proj\\"))).toContain(board.id);
      expect(teamIds(listTeams("D:/proj/"))).toContain(board.id);
      const raw = getTeamDb().prepare("SELECT workspace FROM teams WHERE id = ?").get(board.id) as any;
      expect(String(raw.workspace)).toBe("D:\\proj");
    } else {
      const board = createTeam({ objective: "Separator board", createdBy: "lead", now: 1_000, workspace: "/tmp/proj/" });
      expect(getTeam(board.id)!.workspace).toBe("/tmp/proj");
      expect(teamIds(listTeams("/tmp/proj"))).toContain(board.id);
      expect(teamIds(listTeams("/tmp/proj/"))).toContain(board.id);
    }
  });

  it("compares the workspace case-insensitively on Windows and exactly on POSIX", () => {
    if (IS_WINDOWS) {
      // Windows: casing is not part of directory identity, so it must not split
      // a board — `COLLATE NOCASE` equality on the normalized absolute path.
      const board = createTeam({ objective: "Case board", createdBy: "lead", now: 1_000, workspace: "D:/Proj/" });
      expect(getTeam(board.id)!.workspace).toBe("D:\\Proj");
      expect(teamIds(listTeams("d:\\proj"))).toContain(board.id);
      expect(teamIds(listTeams("D:\\PROJ"))).toContain(board.id);
    } else {
      // POSIX: a case-sensitive comparison is acceptable, so a differently
      // cased path is asserted to be a different workspace.
      const board = createTeam({ objective: "Case board", createdBy: "lead", now: 1_000, workspace: "/tmp/CaseProj" });
      expect(teamIds(listTeams("/tmp/caseproj"))).not.toContain(board.id);
      expect(teamIds(listTeams("/tmp/CaseProj"))).toContain(board.id);
    }
  });

  it("keeps a bare root workspace intact", () => {
    const root = path.parse(process.cwd()).root;
    const board = createTeam({ objective: "Root board", createdBy: "lead", now: 1_000, workspace: root });

    expect(getTeam(board.id)!.workspace).toBe(root);
    expect(teamIds(listTeams(root))).toContain(board.id);
    // Trailing-separator stripping must not turn the root into `C:` or ``.
    expect(getTeam(board.id)!.workspace).not.toBe(root.replace(/[\\/]$/, ""));
  });

  it("treats a board created without a workspace as legacy and keeps it visible", () => {
    const legacy = createTeam({ objective: "Implicit legacy board", createdBy: "lead", now: 1_000 });
    expect(legacy.workspace).toBeUndefined();

    expect(teamIds(listTeams("anything"))).toContain(legacy.id);
    expect(teamIds(listTeams())).toContain(legacy.id);

    const blank = createTeam({ objective: "Blank workspace board", createdBy: "lead", now: 2_000, workspace: "   " });
    expect(blank.workspace).toBeUndefined();
    expect(teamIds(listTeams(WS_A))).toContain(blank.id);
  });

  it("resolves the newest open board of a workspace, skipping other workspaces and closed boards", () => {
    const openOldA = createTeam({ objective: "Older open A", createdBy: "lead", now: 1_000, workspace: WS_A });
    const openB = createTeam({ objective: "Newer open B", createdBy: "lead", now: 3_000, workspace: WS_B });
    const closedA = createTeam({ objective: "Newest but closed A", createdBy: "lead", now: 4_000, workspace: WS_A });
    expect(closeTeam(closedA.id, "lead", "completed", 4_100)).toBe(true);

    expect(resolveActiveTeamId(undefined, WS_A)).toBe(openOldA.id);
    expect(resolveActiveTeamId(undefined, WS_B)).toBe(openB.id);
    // An explicit id is an explicit lookup and wins over workspace resolution.
    expect(resolveActiveTeamId(openB.id, WS_A)).toBe(openB.id);
    expect(resolveActiveTeamId(undefined, "Z:\\Nowhere")).toBeUndefined();
  });

  it("migrates a pre-workspace database forward and keeps legacy rows readable", () => {
    // A dedicated temp DB file, so `teams` can be seeded in its pre-workspace
    // shape without disturbing the database `beforeEach` just opened.
    const migrateDir = fs.mkdtempSync(path.join(path.dirname(getTeamDbPath()), "teams-migrate-"));
    const previousConfigDir = process.env.SUPERAGENT_CONFIG_DIR;
    process.env.SUPERAGENT_CONFIG_DIR = migrateDir;
    try {
      seedPreWorkspaceDb();

      // Opening through the store API must add the column to the existing table.
      const db = getTeamDb();
      const columns = db.prepare("PRAGMA table_info(teams)").all() as any[];
      expect(columns.map((column) => String(column.name))).toContain("workspace");

      const legacy = getTeam("legacy-1");
      expect(legacy).toBeDefined();
      expect(legacy!.goal.objective).toBe("Legacy profile-wide board");
      // Backfill is intentionally NULL: no workspace is guessed for old boards.
      expect(legacy!.workspace).toBeUndefined();
      expect(teamIds(listTeams("anything"))).toContain("legacy-1");

      // The migration must be idempotent: reopening the same file is a no-op.
      resetTeamStoreForTests();
      const reopened = getTeamDb();
      const reopenedColumns = reopened.prepare("PRAGMA table_info(teams)").all() as any[];
      expect(reopenedColumns.filter((column) => String(column.name) === "workspace")).toHaveLength(1);
      expect(getTeam("legacy-1")!.workspace).toBeUndefined();

      // And new workspace-scoped boards coexist with the migrated legacy board.
      const scoped = createTeam({ objective: "Post-migration board", createdBy: "lead", now: 2_000, workspace: WS_A });
      expect(teamIds(listTeams(WS_A))).toEqual(teamIds([scoped, { id: "legacy-1" }]));
    } finally {
      resetTeamStoreForTests();
      if (previousConfigDir === undefined) delete process.env.SUPERAGENT_CONFIG_DIR;
      else process.env.SUPERAGENT_CONFIG_DIR = previousConfigDir;
    }
  });

  it("round-trips a workspace through createTeam, getTeam and listTeams", () => {
    const board = createTeam({
      objective: "Round trip",
      createdBy: "lead",
      now: 1_000,
      workspace: `  ${WS_A}${path.sep}  `,
    });

    expect(board.workspace).toBe(WS_A);
    expect(getTeam(board.id)!.workspace).toBe(WS_A);

    const listed = listTeams(WS_A).find((team) => team.id === board.id);
    expect(listed).toBeDefined();
    expect(listed!.workspace).toBe(WS_A);

    const raw = getTeamDb().prepare("SELECT workspace FROM teams WHERE id = ?").get(board.id) as any;
    expect(String(raw.workspace)).toBe(WS_A);
  });
});
