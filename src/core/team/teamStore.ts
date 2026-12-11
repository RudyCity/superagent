/**
 * teamStore.ts — Durable store for the Team Coordination Layer.
 *
 * One SQLite file (`~/.superagent-r/teams.db`, WAL) holds four tables: teams,
 * team_members, team_tasks, team_events. A shared task board is a concurrent
 * writers problem, so this intentionally does not use the JSON + spin-lock
 * pattern from sharedMemoryTools.ts.
 *
 * Invariants are enforced here, not in prompts:
 *  - one goal per team, amended only with the expected revision
 *  - one claim per task (conditional UPDATE; changes === 0 means lost race)
 *  - dependency gate before claiming
 *  - expired leases return tasks to `pending` (lazy sweep on board reads)
 *  - leaving/killed workers release their claims
 */

import fs from "fs";
import path from "path";
import { getGlobalConfigDir } from "../config/paths.js";
import { createSqliteDb } from "../storage/historyCore.js";
import { findScopeConflict } from "./teamScopeLock.js";
import {
  DEFAULT_LEASE_MS,
  DEFAULT_MAX_ATTEMPTS,
  MAX_LEASE_MS,
  MAX_MESSAGE_CHARS,
  type TeamEvent,
  type TeamEventKind,
  type TeamGoal,
  type TeamMember,
  type TeamMemberStatus,
  type TeamMessageKind,
  type TeamState,
  type TeamStatus,
  type TeamSummary,
  type TeamTask,
  type TeamTaskStatus,
} from "./teamTypes.js";

/** Newest events kept per board; older rows are pruned on append. */
const TEAM_EVENT_RETENTION = 2_000;

const SCHEMA = `CREATE TABLE IF NOT EXISTS teams (
  id         TEXT PRIMARY KEY,
  goal_json  TEXT NOT NULL,
  revision   INTEGER NOT NULL DEFAULT 1,
  status     TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','paused','closed')),
  created_by TEXT NOT NULL,
  workspace  TEXT,
  session_id TEXT,
  last_lead_seen_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS team_members (
  team_id         TEXT NOT NULL,
  agent_id        TEXT NOT NULL,
  type_name       TEXT NOT NULL,
  role            TEXT NOT NULL,
  status          TEXT NOT NULL CHECK (status IN ('active','idle','left','failed')),
  current_task_id TEXT,
  last_seen_seq   INTEGER NOT NULL DEFAULT 0,
  joined_at       INTEGER NOT NULL,
  PRIMARY KEY (team_id, agent_id)
);

CREATE TABLE IF NOT EXISTS team_tasks (
  team_id          TEXT NOT NULL,
  id               TEXT NOT NULL,
  title            TEXT NOT NULL,
  description      TEXT NOT NULL DEFAULT '',
  status           TEXT NOT NULL CHECK (status IN
                     ('pending','claimed','in_progress','blocked','review','done','cancelled')),
  assignee         TEXT,
  claimed_at       INTEGER,
  lease_expires_at INTEGER,
  depends_on       TEXT NOT NULL DEFAULT '[]',
  file_scope       TEXT NOT NULL DEFAULT '[]',
  acceptance       TEXT NOT NULL DEFAULT '[]',
  evidence         TEXT NOT NULL DEFAULT '[]',
  blockers         TEXT NOT NULL DEFAULT '[]',
  revision         INTEGER NOT NULL DEFAULT 1,
  attempts         INTEGER NOT NULL DEFAULT 0,
  max_attempts     INTEGER NOT NULL DEFAULT 3,
  last_error       TEXT,
  verified_by      TEXT,
  verified_at      INTEGER,
  created_at       INTEGER NOT NULL,
  updated_at       INTEGER NOT NULL,
  PRIMARY KEY (team_id, id)
);

CREATE TABLE IF NOT EXISTS team_events (
  seq      INTEGER PRIMARY KEY AUTOINCREMENT,
  team_id  TEXT NOT NULL,
  at       INTEGER NOT NULL,
  kind     TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  payload  TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_team_tasks_board  ON team_tasks(team_id, status);
CREATE INDEX IF NOT EXISTS idx_team_events_team  ON team_events(team_id, seq);
CREATE INDEX IF NOT EXISTS idx_team_members_live ON team_members(team_id, status);
-- idx_teams_workspace is created by migrateTeamsWorkspace(): an old teams
-- table has no workspace column until that migration runs
`;

let dbInstance: any = null;
let dbInstancePath = "";

export function getTeamDbPath(): string {
  return path.join(getGlobalConfigDir(), "teams.db");
}

/**
 * Forward migration for databases created before boards carried a workspace.
 * `CREATE TABLE IF NOT EXISTS` never alters an existing table, so the column is
 * added explicitly when `PRAGMA table_info` does not list it. Pre-existing rows
 * are deliberately left NULL ("legacy, profile-wide"): guessing a workspace for
 * an old board would silently move it. Safe to run on every open.
 */
function migrateTeamsWorkspace(db: any): void {
  const columns = db.prepare("PRAGMA table_info(teams)").all() as any[];
  const hasWorkspace = columns.some((column) => String(column.name) === "workspace");
  if (!hasWorkspace) db.exec("ALTER TABLE teams ADD COLUMN workspace TEXT;");
  db.exec("CREATE INDEX IF NOT EXISTS idx_teams_workspace ON teams(workspace COLLATE NOCASE);");
}

/** Adds one column when an older database predates it. */
function ensureColumn(db: any, table: string, column: string, ddl: string): void {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all() as any[];
  if (!columns.some((entry) => String(entry.name) === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl};`);
  }
}

/**
 * Forward migration for the reliability columns: attempt accounting, the review
 * verdict, the recorded failure reason, and lead liveness. `CREATE TABLE IF NOT
 * EXISTS` never alters an existing table, so each column is added explicitly.
 * Defaults keep old rows valid: attempts 0, max_attempts 3, no verifier.
 */
function migrateCoordinationColumns(db: any): void {
  ensureColumn(db, "teams", "last_lead_seen_at", "last_lead_seen_at INTEGER");
  // Owning chat session. Rows created before this column (and MCP-created
  // boards, which have no chat session) stay NULL: session-scoped lookups
  // skip them, session-less lookups (MCP, legacy callers) still see them.
  ensureColumn(db, "teams", "session_id", "session_id TEXT");
  ensureColumn(db, "team_tasks", "attempts", `attempts INTEGER NOT NULL DEFAULT 0`);
  ensureColumn(db, "team_tasks", "max_attempts", `max_attempts INTEGER NOT NULL DEFAULT ${DEFAULT_MAX_ATTEMPTS}`);
  ensureColumn(db, "team_tasks", "last_error", "last_error TEXT");
  ensureColumn(db, "team_tasks", "verified_by", "verified_by TEXT");
  ensureColumn(db, "team_tasks", "verified_at", "verified_at INTEGER");
}

/**
 * Rebuild `teams` when its CHECK constraint predates the `paused` status.
 * SQLite cannot alter a CHECK in place, so the table is recreated with the
 * same columns (migrations above have already added workspace/last_lead_seen_at)
 * and every row copied over. Idempotent: a no-op once the sql mentions 'paused'.
 */
function migrateTeamsStatusCheck(db: any): void {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'teams'").get();
  const sql = String(row?.sql ?? "");
  if (!sql || sql.includes("'paused'")) return;
  db.exec("PRAGMA foreign_keys = OFF;");
  try {
    db.exec("BEGIN IMMEDIATE");
    db.exec("DROP TABLE IF EXISTS teams_new");
    db.exec(`CREATE TABLE teams_new (
  id         TEXT PRIMARY KEY,
  goal_json  TEXT NOT NULL,
  revision   INTEGER NOT NULL DEFAULT 1,
  status     TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','paused','closed')),
  created_by TEXT NOT NULL,
  workspace  TEXT,
  session_id TEXT,
  last_lead_seen_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
)`);
    db.exec("INSERT INTO teams_new (id, goal_json, revision, status, created_by, workspace, session_id, last_lead_seen_at, created_at, updated_at) SELECT id, goal_json, revision, status, created_by, workspace, session_id, last_lead_seen_at, created_at, updated_at FROM teams");
    db.exec("DROP TABLE teams");
    db.exec("ALTER TABLE teams_new RENAME TO teams");
    db.exec("COMMIT");
  } catch (err) {
    try { db.exec("ROLLBACK"); } catch {}
    throw err;
  } finally {
    db.exec("PRAGMA foreign_keys = ON;");
  }
  try { db.exec("CREATE INDEX IF NOT EXISTS idx_teams_workspace ON teams(workspace COLLATE NOCASE);"); } catch {}
}

export function getTeamDb(dbPath: string = getTeamDbPath()): any {
  if (dbInstance && dbInstancePath === dbPath) return dbInstance;
  try {
    const dir = path.dirname(dbPath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  } catch {
    /* the driver reports the real failure */
  }
  const db = createSqliteDb(dbPath);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA synchronous = NORMAL;");
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec("PRAGMA busy_timeout = 5000;");
  db.exec(SCHEMA);
  migrateTeamsWorkspace(db);
  migrateCoordinationColumns(db);
  migrateTeamsStatusCheck(db);
  dbInstance = db;
  dbInstancePath = dbPath;
  return db;
}

/** Test hook: drop the cached connection so a fresh temp DB can be opened. */
export function resetTeamStoreForTests(): void {
  try {
    dbInstance?.close?.();
  } catch {
    /* ignore */
  }
  dbInstance = null;
  dbInstancePath = "";
}

// ─── Row mapping ─────────────────────────────────────────────────────────────

function parseArray(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.filter((v): v is string => typeof v === "string");
  if (typeof raw !== "string" || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((v): v is string => typeof v === "string")
      : [];
  } catch {
    return [];
  }
}

/** Workspace equality is case-insensitive on Windows (ASCII, like NOCASE). */
const WORKSPACE_MATCH_SQL =
  process.platform === "win32" ? "workspace = ? COLLATE NOCASE" : "workspace = ?";

/**
 * One normalization for both sides of the workspace check, so a write and a
 * lookup can never disagree: trim, resolve to an absolute path (`path.resolve`
 * semantics, which also collapses `.`/`..` and duplicate separators), then drop
 * a trailing separator while keeping a bare root (`C:\`, `/`) intact. Casing is
 * preserved; equality is case-insensitive on Windows via `WORKSPACE_MATCH_SQL`.
 * Blank → undefined so callers can store the legacy NULL marker.
 */
function normalizeWorkspace(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const resolved = path.resolve(trimmed);
  const root = path.parse(resolved).root;
  return resolved.length > root.length ? resolved.replace(/[\\/]+$/, "") : resolved;
}

/**
 * Stored column → API value. Only trims: rows written before workspace
 * normalization keep their literal text and are deliberately not rewritten or
 * migrated, so they match a lookup only if that text still matches.
 */
function storedWorkspace(raw: unknown): string | undefined {
  return typeof raw === "string" && raw.trim() ? raw.trim() : undefined;
}

/** Chat-session scope: trimmed non-blank id, or undefined for session-less callers. */
function normalizeSessionId(raw: unknown): string | undefined {
  return typeof raw === "string" && raw.trim() ? raw.trim() : undefined;
}

function toGoal(raw: unknown, now: number, by: string): TeamGoal {
  const fallback: TeamGoal = {
    objective: "",
    acceptance: [],
    nonGoals: [],
    constraints: [],
    revision: 1,
    updatedAt: now,
    updatedBy: by,
  };
  if (typeof raw !== "string" || !raw.trim()) return fallback;
  try {
    const parsed = JSON.parse(raw) as Partial<TeamGoal>;
    return {
      objective: typeof parsed.objective === "string" ? parsed.objective : "",
      acceptance: parseArray(parsed.acceptance),
      nonGoals: parseArray(parsed.nonGoals),
      constraints: parseArray(parsed.constraints),
      revision: typeof parsed.revision === "number" ? parsed.revision : 1,
      updatedAt: typeof parsed.updatedAt === "number" ? parsed.updatedAt : now,
      updatedBy: typeof parsed.updatedBy === "string" ? parsed.updatedBy : by,
    };
  } catch {
    return fallback;
  }
}

function rowToTask(row: any): TeamTask {
  return {
    id: String(row.id),
    teamId: String(row.team_id),
    title: String(row.title),
    description: String(row.description ?? ""),
    status: String(row.status) as TeamTaskStatus,
    assignee: row.assignee ? String(row.assignee) : undefined,
    claimedAt: row.claimed_at ?? undefined,
    leaseExpiresAt: row.lease_expires_at ?? undefined,
    dependsOn: parseArray(row.depends_on),
    fileScope: parseArray(row.file_scope),
    acceptance: parseArray(row.acceptance),
    evidence: parseArray(row.evidence),
    blockers: parseArray(row.blockers),
    attempts: Number(row.attempts ?? 0),
    maxAttempts: Number(row.max_attempts ?? DEFAULT_MAX_ATTEMPTS),
    lastError: row.last_error ? String(row.last_error) : undefined,
    verifiedBy: row.verified_by ? String(row.verified_by) : undefined,
    verifiedAt: row.verified_at ? Number(row.verified_at) : undefined,
    revision: Number(row.revision ?? 1),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function rowToMember(row: any): TeamMember {
  return {
    agentId: String(row.agent_id),
    typeName: String(row.type_name),
    role: String(row.role),
    status: String(row.status) as TeamMemberStatus,
    currentTaskId: row.current_task_id ? String(row.current_task_id) : undefined,
    lastSeenSeq: Number(row.last_seen_seq ?? 0),
    joinedAt: Number(row.joined_at),
  };
}

export function appendEvent(
  db: any,
  teamId: string,
  kind: TeamEventKind,
  agentId: string,
  payload: Record<string, unknown>,
  at: number
): void {
  db.prepare(
    "INSERT INTO team_events (team_id, at, kind, agent_id, payload) VALUES (?, ?, ?, ?, ?)"
  ).run(teamId, at, kind, agentId, JSON.stringify(payload));

  // Bounded log: a board that runs for days must not grow the database forever.
  // `listEvents` already caps a read at 200, so keeping the newest window is
  // enough for the inbox and for `team_status`.
  const cutoff = db
    .prepare("SELECT seq FROM team_events WHERE team_id = ? ORDER BY seq DESC LIMIT 1 OFFSET ?")
    .get(teamId, TEAM_EVENT_RETENTION);
  if (cutoff?.seq !== undefined) {
    db.prepare("DELETE FROM team_events WHERE team_id = ? AND seq <= ?").run(teamId, Number(cutoff.seq));
  }
}

// ─── Teams and goals ─────────────────────────────────────────────────────────

export function createTeam(args: {
  objective: string;
  acceptance?: string[];
  nonGoals?: string[];
  constraints?: string[];
  createdBy: string;
  teamId?: string;
  now?: number;
  workspace?: string;
  sessionId?: string;
}): TeamState {
  const now = args.now ?? Date.now();
  const db = getTeamDb();
  const id = args.teamId?.trim() || `team-${now.toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const goal: TeamGoal = {
    objective: args.objective.trim(),
    acceptance: (args.acceptance ?? []).map((s) => String(s)).filter(Boolean),
    nonGoals: (args.nonGoals ?? []).map((s) => String(s)).filter(Boolean),
    constraints: (args.constraints ?? []).map((s) => String(s)).filter(Boolean),
    revision: 1,
    updatedAt: now,
    updatedBy: args.createdBy,
  };
  db.prepare(
    "INSERT INTO teams (id, goal_json, revision, status, created_by, workspace, session_id, last_lead_seen_at, created_at, updated_at) VALUES (?, ?, 1, 'open', ?, ?, ?, ?, ?, ?)"
  ).run(id, JSON.stringify(goal), args.createdBy, normalizeWorkspace(args.workspace) ?? null, normalizeSessionId(args.sessionId) ?? null, now, now, now);
  appendEvent(db, id, "team.created", args.createdBy, { objective: goal.objective }, now);
  return getTeam(id)!;
}

export function getTeam(teamId: string, now: number = Date.now()): TeamState | undefined {
  const db = getTeamDb();
  sweepExpiredLeases(teamId, now);
  const row = db.prepare("SELECT * FROM teams WHERE id = ?").get(teamId);
  if (!row) return undefined;
  const members = db
    .prepare("SELECT * FROM team_members WHERE team_id = ? ORDER BY joined_at ASC")
    .all(teamId) as any[];
  const tasks = db
    .prepare("SELECT * FROM team_tasks WHERE team_id = ? ORDER BY created_at ASC, id ASC")
    .all(teamId) as any[];
  return {
    id: String(row.id),
    workspace: storedWorkspace(row.workspace),
    sessionId: storedWorkspace(row.session_id),
    goal: toGoal(row.goal_json, Number(row.created_at), String(row.created_by)),
    status: String(row.status) as TeamStatus,
    createdBy: String(row.created_by),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    members: members.map(rowToMember),
    tasks: tasks.map(rowToTask),
  };
}

/**
 * Workspace-bound team lookup — the store's single source of truth for whether
 * a board may be reached from a workspace. Rules:
 *  - board not found → `undefined`;
 *  - `workspace` omitted or blank → exactly `getTeam` (callers that legitimately
 *    have no workspace keep the pre-workspace behaviour);
 *  - board has a workspace that differs from the normalized query → `undefined`,
 *    compared with the same rule `listTeams` uses (SQL `COLLATE NOCASE` on
 *    Windows, exact elsewhere);
 *  - board has a NULL workspace (created before the column existed) → returned,
 *    because legacy boards are profile-wide and visible from any workspace.
 */
export function getTeamForWorkspace(
  teamId: string,
  workspace?: string,
  now: number = Date.now()
): TeamState | undefined {
  const scope = normalizeWorkspace(workspace);
  if (!scope) return getTeam(teamId, now);
  const db = getTeamDb();
  const allowed = db
    .prepare("SELECT 1 FROM teams WHERE id = ? AND (workspace IS NULL OR " + WORKSPACE_MATCH_SQL + ")")
    .get(teamId, scope);
  if (!allowed) return undefined;
  return getTeam(teamId, now);
}

/**
 * Boards visible to a workspace. With `workspace` omitted every board is
 * returned (pre-workspace behaviour, kept for backward compatibility). With a
 * workspace the argument is normalized with the same helper used on write and
 * only boards whose stored `workspace` matches it are returned — plus legacy
 * boards whose workspace is NULL, because rows created before the column
 * existed are profile-wide and must stay reachable from any workspace.
 *
 * No backfill is attempted: rows written before normalization keep their
 * literal text, so they match only if that text still matches the normalized
 * query value (case-insensitively on Windows).
 *
 * With a `sessionId` the listing is additionally restricted to boards that
 * chat created (`session_id = ?`); legacy NULL-session boards are excluded
 * there but remain visible to session-less listings and explicit lookups.
 */
export function listTeams(workspace?: string, sessionId?: string): TeamSummary[] {
  const db = getTeamDb();
  const scope = normalizeWorkspace(workspace);
  const sessionScope = normalizeSessionId(sessionId);
  // With a session scope only that chat's own boards are listed: another
  // terminal's board and legacy NULL-session boards are skipped on purpose,
  // so a chat never auto-attaches to a board it did not create (an explicit
  // teamId lookup can still reach any of them). Without a session scope the
  // pre-session behaviour is kept for MCP and legacy callers.
  const conditions: string[] = [];
  const params: unknown[] = [];
  if (scope) {
    conditions.push("(workspace IS NULL OR " + WORKSPACE_MATCH_SQL + ")");
    params.push(scope);
  }
  if (sessionScope) {
    conditions.push("session_id = ?");
    params.push(sessionScope);
  }
  const rows = (conditions.length > 0
    ? db.prepare(`SELECT * FROM teams WHERE ${conditions.join(" AND ")} ORDER BY created_at DESC`).all(...params)
    : db.prepare("SELECT * FROM teams ORDER BY created_at DESC").all()) as any[];
  return rows.map((row) => {
    const counts = db
      .prepare("SELECT status, COUNT(*) AS n FROM team_tasks WHERE team_id = ? GROUP BY status")
      .all(row.id) as any[];
    const byStatus: Record<string, number> = {};
    let total = 0;
    for (const c of counts) {
      byStatus[String(c.status)] = Number(c.n);
      total += Number(c.n);
    }
    const members = db
      .prepare("SELECT COUNT(*) AS n FROM team_members WHERE team_id = ? AND status IN ('active','idle')")
      .get(row.id);
    return {
      id: String(row.id),
      objective: toGoal(row.goal_json, Number(row.created_at), String(row.created_by)).objective,
      status: String(row.status) as TeamStatus,
      workspace: storedWorkspace(row.workspace),
      sessionId: storedWorkspace(row.session_id),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
      members: Number(members?.n ?? 0),
      tasksTotal: total,
      tasksDone: byStatus["done"] ?? 0,
      tasksPending: byStatus["pending"] ?? 0,
      tasksClaimed: (byStatus["claimed"] ?? 0) + (byStatus["in_progress"] ?? 0),
    };
  });
}

export interface GoalAmendResult {
  ok: boolean;
  reason?: "not_found" | "conflict" | "closed" | "paused" | "empty";
  revision?: number;
  currentRevision?: number;
}

export function amendGoal(
  teamId: string,
  patch: Partial<Pick<TeamGoal, "objective" | "acceptance" | "nonGoals" | "constraints">>,
  expectedRevision: number | undefined,
  agentId: string,
  now: number = Date.now()
): GoalAmendResult {
  const db = getTeamDb();
  const row = db.prepare("SELECT * FROM teams WHERE id = ?").get(teamId);
  if (!row) return { ok: false, reason: "not_found" };
  if (String(row.status) === "paused") return { ok: false, reason: "paused" };
  if (String(row.status) !== "open") return { ok: false, reason: "closed" };
  const current = toGoal(row.goal_json, Number(row.created_at), String(row.created_by));
  if (expectedRevision !== undefined && expectedRevision !== current.revision) {
    return { ok: false, reason: "conflict", currentRevision: current.revision };
  }
  const nextObjective = patch.objective !== undefined ? patch.objective.trim() : current.objective;
  if (!nextObjective) return { ok: false, reason: "empty" };
  const next: TeamGoal = {
    objective: nextObjective,
    acceptance: patch.acceptance !== undefined ? patch.acceptance.map(String) : current.acceptance,
    nonGoals: patch.nonGoals !== undefined ? patch.nonGoals.map(String) : current.nonGoals,
    constraints: patch.constraints !== undefined ? patch.constraints.map(String) : current.constraints,
    revision: current.revision + 1,
    updatedAt: now,
    updatedBy: agentId,
  };
  const res = db
    .prepare(
      "UPDATE teams SET goal_json = ?, revision = ?, updated_at = ? WHERE id = ? AND revision = ?"
    )
    .run(JSON.stringify(next), next.revision, now, teamId, current.revision);
  if (Number(res.changes) === 0) {
    const latest = db.prepare("SELECT revision FROM teams WHERE id = ?").get(teamId);
    return { ok: false, reason: "conflict", currentRevision: Number(latest?.revision ?? 0) };
  }
  appendEvent(db, teamId, "goal.updated", agentId, { revision: next.revision }, now);
  return { ok: true, revision: next.revision };
}

export function pauseTeam(teamId: string, agentId: string, now: number = Date.now()): boolean {
  const db = getTeamDb();
  const res = db.prepare("UPDATE teams SET status = 'paused', updated_at = ? WHERE id = ? AND status = 'open'").run(now, teamId);
  if (Number(res.changes) === 0) return false;
  appendEvent(db, teamId, "team.paused", agentId, {}, now);
  return true;
}

export function resumeTeam(teamId: string, agentId: string, now: number = Date.now()): boolean {
  const db = getTeamDb();
  const res = db.prepare("UPDATE teams SET status = 'open', updated_at = ? WHERE id = ? AND status = 'paused'").run(now, teamId);
  if (Number(res.changes) === 0) return false;
  appendEvent(db, teamId, "team.resumed", agentId, {}, now);
  return true;
}

export function closeTeam(
  teamId: string,
  agentId: string,
  outcome: "completed" | "aborted",
  now: number = Date.now()
): boolean {
  const db = getTeamDb();
  const res = db
    .prepare("UPDATE teams SET status = 'closed', updated_at = ? WHERE id = ? AND status IN ('open', 'paused')")
    .run(now, teamId);
  if (Number(res.changes) === 0) return false;
  appendEvent(db, teamId, "team.closed", agentId, { outcome }, now);
  return true;
}

// ─── Tasks ───────────────────────────────────────────────────────────────────

export interface TaskInput {
  id?: string;
  title: string;
  description?: string;
  dependsOn?: string[];
  fileScope?: string[];
  acceptance?: string[];
  /** Retry ceiling; defaults to DEFAULT_MAX_ATTEMPTS. */
  maxAttempts?: number;
}

function nextTaskId(db: any, teamId: string): string {
  const rows = db.prepare("SELECT id FROM team_tasks WHERE team_id = ?").all(teamId) as any[];
  let max = 0;
  for (const row of rows) {
    const m = /^t(\d+)$/.exec(String(row.id));
    if (m) max = Math.max(max, Number(m[1]));
  }
  return `t${max + 1}`;
}

export function addTasks(
  teamId: string,
  inputs: TaskInput[],
  agentId: string,
  now: number = Date.now()
): TeamTask[] {
  const db = getTeamDb();
  const team = db.prepare("SELECT status FROM teams WHERE id = ?").get(teamId);
  if (!team) throw new Error(`Team "${teamId}" not found.`);
  if (String(team.status) === "paused") throw new Error(`Team "${teamId}" is paused.`);
  if (String(team.status) !== "open") throw new Error(`Team "${teamId}" is closed.`);
  const created: TeamTask[] = [];
  const createdIds: string[] = [];
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const input of inputs) {
      const id = input.id?.trim() || nextTaskId(db, teamId);
      const existed = db
        .prepare("SELECT 1 FROM team_tasks WHERE team_id = ? AND id = ?")
        .get(teamId, id);
      if (existed) continue;
      const maxAttempts = Math.max(1, Math.min(10, Math.trunc(input.maxAttempts ?? DEFAULT_MAX_ATTEMPTS)));
      db.prepare(
        "INSERT INTO team_tasks (team_id, id, title, description, status, depends_on, file_scope, acceptance, max_attempts, created_at, updated_at) " +
          "VALUES (?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?)"
      ).run(
        teamId,
        id,
        input.title.trim(),
        input.description?.trim() ?? "",
        JSON.stringify(input.dependsOn ?? []),
        JSON.stringify(input.fileScope ?? []),
        JSON.stringify(input.acceptance ?? []),
        maxAttempts,
        now,
        now
      );
      appendEvent(db, teamId, "task.added", agentId, { taskId: id, title: input.title }, now);
      createdIds.push(id);
      created.push(getTaskRow(db, teamId, id)!);
    }
    // Reject a cycle that this call introduced. A pre-existing legacy cycle is
    // left alone (the dependency gate already reports it at claim time).
    const rows = db
      .prepare("SELECT id, depends_on FROM team_tasks WHERE team_id = ?")
      .all(teamId) as any[];
    const graph = new Map<string, string[]>(
      rows.map((row) => [String(row.id), parseArray(row.depends_on)])
    );
    const cycle = findDependencyCycle(graph);
    if (cycle && cycle.some((id) => createdIds.includes(id))) {
      throw new Error(
        `Dependency cycle detected: ${cycle.join(" -> ")}. Remove one of those dependsOn edges; a cycle can never be claimed.`
      );
    }
    db.exec("COMMIT");
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      /* ignore */
    }
    throw err;
  }
  return created;
}

export function getTaskRow(db: any, teamId: string, taskId: string): TeamTask | undefined {
  const row = db.prepare("SELECT * FROM team_tasks WHERE team_id = ? AND id = ?").get(teamId, taskId);
  return row ? rowToTask(row) : undefined;
}

export function getTask(teamId: string, taskId: string): TeamTask | undefined {
  return getTaskRow(getTeamDb(), teamId, taskId);
}

export function listTasks(teamId: string): TeamTask[] {
  const rows = getTeamDb()
    .prepare("SELECT * FROM team_tasks WHERE team_id = ? ORDER BY created_at ASC, id ASC")
    .all(teamId) as any[];
  return rows.map(rowToTask);
}

export interface ClaimResult {
  ok: boolean;
  reason?: "not_found" | "closed" | "paused" | "taken" | "dependency" | "terminal" | "not_member" | "scope_conflict" | "claim_cap" | "exhausted";
  task?: TeamTask;
  assignee?: string;
  blockingDeps?: string[];
  /** Set with `scope_conflict`: the in-progress task that already holds a path. */
  conflictTaskId?: string;
  conflictPath?: string;
  /** Set with `claim_cap`: currently claimed tasks on this board. */
  activeClaims?: number;
}

export function claimTask(
  teamId: string,
  taskId: string,
  agentId: string,
  leaseMs: number = DEFAULT_LEASE_MS,
  now: number = Date.now(),
  maxActiveClaims?: number
): ClaimResult {
  const db = getTeamDb();
  const lease = Math.min(Math.max(leaseMs, 30_000), MAX_LEASE_MS);
  db.exec("BEGIN IMMEDIATE");
  try {
    const team = db.prepare("SELECT status FROM teams WHERE id = ?").get(teamId);
    if (!team) {
      db.exec("ROLLBACK");
      return { ok: false, reason: "not_found" };
    }
    if (String(team.status) === "paused") {
      db.exec("ROLLBACK");
      return { ok: false, reason: "paused" };
    }
    if (String(team.status) !== "open") {
      db.exec("ROLLBACK");
      return { ok: false, reason: "closed" };
    }
    const member = db
      .prepare("SELECT status FROM team_members WHERE team_id = ? AND agent_id = ?")
      .get(teamId, agentId);
    if (!member || String(member.status) === "left") {
      db.exec("ROLLBACK");
      return { ok: false, reason: "not_member" };
    }
    // Concurrency cap: a board with many ready tasks must not fan out into an
    // unbounded number of simultaneous claims (SQLite write contention and,
    // more importantly, file-scope collisions the model did not foresee).
    if (maxActiveClaims !== undefined && maxActiveClaims > 0) {
      const active = db
        .prepare(
          "SELECT COUNT(*) AS n FROM team_tasks WHERE team_id = ? AND id != ? " +
            "AND status IN ('claimed','in_progress','blocked','review')"
        )
        .get(teamId, taskId);
      const activeClaims = Number(active?.n ?? 0);
      if (activeClaims >= maxActiveClaims) {
        db.exec("ROLLBACK");
        return { ok: false, reason: "claim_cap", activeClaims, task: getTaskRow(db, teamId, taskId) };
      }
    }
    sweepExpiredLeasesLocked(db, teamId, now, agentId);

    const task = getTaskRow(db, teamId, taskId);
    if (!task) {
      db.exec("ROLLBACK");
      return { ok: false, reason: "not_found" };
    }
    if (task.status === "done" || task.status === "cancelled") {
      db.exec("ROLLBACK");
      return { ok: false, reason: "terminal", task };
    }
    if (task.assignee && task.assignee !== agentId) {
      db.exec("ROLLBACK");
      return { ok: false, reason: "taken", assignee: task.assignee, task };
    }
    // A task parked at the attempt ceiling is a lead decision, not another
    // worker's retry: claiming it again would silently reset the loop.
    if (!task.assignee && task.attempts >= task.maxAttempts) {
      db.exec("ROLLBACK");
      return { ok: false, reason: "exhausted", task };
    }
    const blocking = task.dependsOn.filter((dep) => {
      const depTask = getTaskRow(db, teamId, dep);
      return !depTask || depTask.status !== "done";
    });
    if (blocking.length > 0) {
      db.exec("ROLLBACK");
      return { ok: false, reason: "dependency", blockingDeps: blocking, task };
    }

    // Write-scope guard: another in-progress task that declares overlapping
    // paths must not be worked in parallel, whatever the model was told.
    if (task.fileScope.length > 0) {
      const inProgress = db
        .prepare(
          "SELECT id, file_scope FROM team_tasks WHERE team_id = ? AND id != ? " +
            "AND status IN ('claimed','in_progress','blocked','review')"
        )
        .all(teamId, taskId) as any[];
      const occupied = inProgress
        .map((row) => ({ taskId: String(row.id), scope: parseArray(row.file_scope) }))
        .filter((entry) => entry.scope.length > 0);
      const conflict = findScopeConflict(task.fileScope, occupied);
      if (conflict) {
        db.exec("ROLLBACK");
        return {
          ok: false,
          reason: "scope_conflict",
          task,
          conflictTaskId: conflict.taskId,
          conflictPath: conflict.candidateEntry,
        };
      }
    }

    const res = db
      .prepare(
        "UPDATE team_tasks SET status = 'claimed', assignee = ?, claimed_at = ?, lease_expires_at = ?, " +
          "attempts = attempts + 1, revision = revision + 1, updated_at = ? " +
          "WHERE team_id = ? AND id = ? AND (assignee IS NULL OR assignee = ?) " +
          "AND status IN ('pending','blocked','review','in_progress','claimed')"
      )
      .run(agentId, now, now + lease, now, teamId, taskId, agentId);
    if (Number(res.changes) === 0) {
      db.exec("ROLLBACK");
      const latest = getTaskRow(db, teamId, taskId);
      return { ok: false, reason: "taken", assignee: latest?.assignee, task: latest };
    }
    db.prepare(
      "UPDATE team_members SET current_task_id = ?, status = 'active' WHERE team_id = ? AND agent_id = ?"
    ).run(taskId, teamId, agentId);
    appendEvent(db, teamId, "task.claimed", agentId, { taskId, leaseExpiresAt: now + lease }, now);
    const claimed = getTaskRow(db, teamId, taskId);
    db.exec("COMMIT");
    return { ok: true, task: claimed };
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      /* ignore */
    }
    throw err;
  }
}

/**
 * Flip tasks that wait on `doneTaskId` from `blocked` back to `pending` once
 * every dependency is done. Without this a task parked as `blocked` stays
 * parked forever, even after the dependency it waited on is resolved.
 */
function unblockDependents(db: any, teamId: string, doneTaskId: string, now: number, actor: string): string[] {
  const rows = db
    .prepare("SELECT id, depends_on FROM team_tasks WHERE team_id = ? AND status = 'blocked'")
    .all(teamId) as any[];
  const unblocked: string[] = [];
  for (const row of rows) {
    const deps = parseArray(row.depends_on);
    if (!deps.includes(doneTaskId)) continue;
    const stillBlocked = deps.filter((dep) => {
      const depTask = getTaskRow(db, teamId, dep);
      return !depTask || depTask.status !== "done";
    });
    if (stillBlocked.length > 0) continue;
    db.prepare(
      "UPDATE team_tasks SET status = 'pending', assignee = NULL, claimed_at = NULL, lease_expires_at = NULL, " +
        "revision = revision + 1, updated_at = ? WHERE team_id = ? AND id = ? AND status = 'blocked'"
    ).run(now, teamId, row.id);
    appendEvent(db, teamId, "task.unblocked", actor, { taskId: String(row.id) }, now);
    unblocked.push(String(row.id));
  }
  return unblocked;
}

/** Depth-first cycle detection over a task → dependencies graph. */
export function findDependencyCycle(graph: Map<string, string[]>): string[] | undefined {
  const state = new Map<string, "visiting" | "done">();
  const stack: string[] = [];
  const visit = (node: string): string[] | undefined => {
    const current = state.get(node);
    if (current === "done") return undefined;
    if (current === "visiting") {
      const start = stack.indexOf(node);
      return [...stack.slice(start), node];
    }
    state.set(node, "visiting");
    stack.push(node);
    for (const dep of graph.get(node) ?? []) {
      const cycle = visit(dep);
      if (cycle) return cycle;
    }
    stack.pop();
    state.set(node, "done");
    return undefined;
  };
  for (const node of graph.keys()) {
    const cycle = visit(node);
    if (cycle) return cycle;
  }
  return undefined;
}

export interface TaskUpdatePatch {
  status?: TeamTaskStatus;
  title?: string;
  description?: string;
  evidence?: string[];
  blockers?: string[];
  addEvidence?: string[];
  addBlockers?: string[];
  acceptance?: string[];
  fileScope?: string[];
  /** Recorded failure reason; set with a non-terminal failed run. */
  lastError?: string;
  /** Verification verdict for `done`; defaults to the lead's agent id. */
  verifiedBy?: string;
  verifiedAt?: number;
  maxAttempts?: number;
  expectedRevision?: number;
}

export interface TaskUpdateResult {
  ok: boolean;
  reason?: "not_found" | "conflict" | "forbidden" | "invalid_status";
  task?: TeamTask;
  currentRevision?: number;
}

export function updateTask(
  teamId: string,
  taskId: string,
  patch: TaskUpdatePatch,
  agentId: string,
  opts: { isLead?: boolean; leaseMs?: number; now?: number } = {}
): TaskUpdateResult {
  const now = opts.now ?? Date.now();
  const db = getTeamDb();
  const task = getTaskRow(db, teamId, taskId);
  if (!task) return { ok: false, reason: "not_found" };
  if (!opts.isLead && task.assignee !== agentId) return { ok: false, reason: "forbidden" };
  if (!opts.isLead && (patch.fileScope !== undefined || patch.acceptance !== undefined)) {
    return { ok: false, reason: "forbidden" };
  }
  if (patch.expectedRevision !== undefined && patch.expectedRevision !== task.revision) {
    return { ok: false, reason: "conflict", currentRevision: task.revision, task };
  }

  const nextStatus = patch.status ?? task.status;
  const evidence = patch.evidence ?? [...task.evidence, ...(patch.addEvidence ?? [])];
  const blockers = patch.blockers ?? [...task.blockers, ...(patch.addBlockers ?? [])];
  const terminal = nextStatus === "done" || nextStatus === "cancelled";
  if (nextStatus === "done" && evidence.length === 0) {
    return { ok: false, reason: "invalid_status", task };
  }
  // A task with acceptance criteria must be accepted by the lead, not by the
  // worker that wrote it. `releaseTask`/settlement put such a task in `review`.
  if (nextStatus === "done" && task.status === "review" && !opts.isLead) {
    return { ok: false, reason: "forbidden", task };
  }
  const verifiedBy = nextStatus === "done" ? (patch.verifiedBy ?? task.verifiedBy ?? (opts.isLead ? agentId : undefined)) : task.verifiedBy;
  const verifiedAt = nextStatus === "done" ? (patch.verifiedAt ?? task.verifiedAt ?? now) : task.verifiedAt;

  const lease = Math.min(Math.max(opts.leaseMs ?? DEFAULT_LEASE_MS, 30_000), MAX_LEASE_MS);
  const keepClaim = !terminal && (nextStatus === "claimed" || nextStatus === "in_progress" || nextStatus === "blocked" || nextStatus === "review");
  const res = db
    .prepare(
      "UPDATE team_tasks SET title = ?, description = ?, status = ?, evidence = ?, blockers = ?, " +
        "acceptance = ?, file_scope = ?, lease_expires_at = ?, assignee = ?, " +
        "max_attempts = ?, last_error = ?, verified_by = ?, verified_at = ?, " +
        "revision = revision + 1, updated_at = ? WHERE team_id = ? AND id = ? AND revision = ?"
    )
    .run(
      patch.title ?? task.title,
      patch.description ?? task.description,
      nextStatus,
      JSON.stringify(evidence),
      JSON.stringify(blockers),
      JSON.stringify(patch.acceptance ?? task.acceptance),
      JSON.stringify(patch.fileScope ?? task.fileScope),
      keepClaim ? now + lease : terminal ? null : task.leaseExpiresAt ?? null,
      terminal ? task.assignee ?? null : task.assignee ?? null,
      patch.maxAttempts ?? task.maxAttempts,
      patch.lastError ?? task.lastError ?? null,
      verifiedBy ?? null,
      verifiedAt ?? null,
      now,
      teamId,
      taskId,
      task.revision
    );
  if (Number(res.changes) === 0) {
    const latest = getTaskRow(db, teamId, taskId);
    return { ok: false, reason: "conflict", currentRevision: latest?.revision, task: latest };
  }
  appendEvent(db, teamId, "task.updated", agentId, { taskId, status: nextStatus }, now);
  if (nextStatus === "done") {
    appendEvent(db, teamId, "task.verified", agentId, { taskId, verifiedBy: verifiedBy ?? agentId }, now);
    unblockDependents(db, teamId, taskId, now, agentId);
  }
  return { ok: true, task: getTaskRow(db, teamId, taskId) };
}

export function releaseTask(
  teamId: string,
  taskId: string,
  agentId: string,
  now: number = Date.now()
): boolean {
  const db = getTeamDb();
  const res = db
    .prepare(
      "UPDATE team_tasks SET status = 'pending', assignee = NULL, claimed_at = NULL, lease_expires_at = NULL, " +
        "revision = revision + 1, updated_at = ? " +
        "WHERE team_id = ? AND id = ? AND assignee = ? AND status IN ('claimed','in_progress','blocked','review')"
    )
    .run(now, teamId, taskId, agentId);
  if (Number(res.changes) === 0) return false;
  db.prepare(
    "UPDATE team_members SET current_task_id = NULL, status = 'idle' WHERE team_id = ? AND agent_id = ?"
  ).run(teamId, agentId);
  appendEvent(db, teamId, "task.released", agentId, { taskId }, now);
  return true;
}

export function removeTask(teamId: string, taskId: string, agentId: string, now: number = Date.now()): boolean {
  const db = getTeamDb();
  const res = db.prepare("DELETE FROM team_tasks WHERE team_id = ? AND id = ?").run(teamId, taskId);
  if (Number(res.changes) === 0) return false;
  appendEvent(db, teamId, "task.removed", agentId, { taskId }, now);
  return true;
}

// ─── Leases ──────────────────────────────────────────────────────────────────

function sweepExpiredLeasesLocked(db: any, teamId: string, now: number, actor: string): string[] {
  const teamRow = db.prepare("SELECT status FROM teams WHERE id = ?").get(teamId);
  if (teamRow && String(teamRow.status) === "paused") return [];
  const expired = db
    .prepare(
      "SELECT id, assignee FROM team_tasks WHERE team_id = ? AND status IN ('claimed','in_progress') " +
        "AND lease_expires_at IS NOT NULL AND lease_expires_at < ?"
    )
    .all(teamId, now) as any[];
  const reclaimed: string[] = [];
  for (const row of expired) {
    db.prepare(
      "UPDATE team_tasks SET status = 'pending', assignee = NULL, claimed_at = NULL, lease_expires_at = NULL, " +
        "revision = revision + 1, updated_at = ? WHERE team_id = ? AND id = ?"
    ).run(now, teamId, row.id);
    db.prepare(
      "UPDATE team_members SET current_task_id = NULL, status = 'idle' WHERE team_id = ? AND agent_id = ?"
    ).run(teamId, row.assignee);
    appendEvent(db, teamId, "task.reclaimed", actor, { taskId: row.id, previousAssignee: row.assignee }, now);
    reclaimed.push(String(row.id));
  }
  return reclaimed;
}

export function sweepExpiredLeases(
  teamId: string,
  now: number = Date.now(),
  actor: string = "system"
): string[] {
  const db = getTeamDb();
  db.exec("BEGIN IMMEDIATE");
  try {
    const reclaimed = sweepExpiredLeasesLocked(db, teamId, now, actor);
    db.exec("COMMIT");
    return reclaimed;
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      /* ignore */
    }
    throw err;
  }
}

/**
 * Extend the lease on every task this member still holds. A worker that spends
 * longer than one lease inside a single step (a long build, a big audit) must
 * not lose its claim to the sweep while it is still working. Content does not
 * change, so the revision is deliberately NOT bumped: renewal must not
 * invalidate the worker's own compare-and-set update.
 */
export function renewLease(
  teamId: string,
  agentId: string,
  leaseMs: number = DEFAULT_LEASE_MS,
  now: number = Date.now()
): string[] {
  const db = getTeamDb();
  const lease = Math.min(Math.max(leaseMs, 30_000), MAX_LEASE_MS);
  const rows = db
    .prepare(
      "SELECT id FROM team_tasks WHERE team_id = ? AND assignee = ? " +
        "AND status IN ('claimed','in_progress','blocked','review')"
    )
    .all(teamId, agentId) as any[];
  if (rows.length === 0) return [];
  const update = db.prepare(
    "UPDATE team_tasks SET lease_expires_at = ? WHERE team_id = ? AND id = ? AND assignee = ?"
  );
  const renewed: string[] = [];
  for (const row of rows) {
    const id = String(row.id);
    update.run(now + lease, teamId, id, agentId);
    renewed.push(id);
  }
  return renewed;
}

// ─── Members ─────────────────────────────────────────────────────────────────

export function joinTeam(
  teamId: string,
  member: { agentId: string; typeName?: string; role?: string },
  now: number = Date.now(),
  maxMembers?: number
): TeamMember | undefined {
  const db = getTeamDb();
  const team = db.prepare("SELECT status FROM teams WHERE id = ?").get(teamId);
  if (!team || String(team.status) !== "open") return undefined;

  // Capacity belongs to the store, not to one tool: the spawn path, the model
  // tools and MCP all join here, so a limit enforced at any single caller would
  // leave the other two open.
  if (maxMembers !== undefined) {
    const existing = db
      .prepare("SELECT status FROM team_members WHERE team_id = ? AND agent_id = ?")
      .get(teamId, member.agentId);
    const alreadyActive = existing && String(existing.status) !== "left";
    if (!alreadyActive) {
      const row = db
        .prepare(
          "SELECT COUNT(*) AS n FROM team_members WHERE team_id = ? AND status IN ('active','idle')"
        )
        .get(teamId);
      if (Number(row?.n ?? 0) >= maxMembers) return undefined;
    }
  }

  db.prepare(
    "INSERT INTO team_members (team_id, agent_id, type_name, role, status, last_seen_seq, joined_at) " +
      "VALUES (?, ?, ?, ?, 'active', 0, ?) " +
      "ON CONFLICT(team_id, agent_id) DO UPDATE SET status = 'active', " +
      "type_name = excluded.type_name, role = excluded.role"
  ).run(teamId, member.agentId, member.typeName ?? "subagent", member.role ?? "worker", now);
  appendEvent(db, teamId, "member.joined", member.agentId, { role: member.role }, now);
  const row = db
    .prepare("SELECT * FROM team_members WHERE team_id = ? AND agent_id = ?")
    .get(teamId, member.agentId);
  return row ? rowToMember(row) : undefined;
}

/** Mark a member gone and release every claim it holds. */
export function leaveTeam(teamId: string, agentId: string, now: number = Date.now()): string[] {
  const db = getTeamDb();
  const held = db
    .prepare(
      "SELECT id FROM team_tasks WHERE team_id = ? AND assignee = ? " +
        "AND status IN ('claimed','in_progress','blocked','review')"
    )
    .all(teamId, agentId) as any[];
  const released: string[] = [];
  for (const row of held) {
    db.prepare(
      "UPDATE team_tasks SET status = 'pending', assignee = NULL, claimed_at = NULL, lease_expires_at = NULL, " +
        "revision = revision + 1, updated_at = ? WHERE team_id = ? AND id = ?"
    ).run(now, teamId, row.id);
    appendEvent(db, teamId, "task.released", agentId, { taskId: row.id, reason: "member_left" }, now);
    released.push(String(row.id));
  }
  const res = db
    .prepare(
      "UPDATE team_members SET status = 'left', current_task_id = NULL WHERE team_id = ? AND agent_id = ?"
    )
    .run(teamId, agentId);
  if (Number(res.changes) > 0) {
    appendEvent(db, teamId, "member.left", agentId, { releasedTasks: released }, now);
  }
  return released;
}

export function listMembers(teamId: string): TeamMember[] {
  const rows = getTeamDb()
    .prepare("SELECT * FROM team_members WHERE team_id = ? ORDER BY joined_at ASC")
    .all(teamId) as any[];
  return rows.map(rowToMember);
}

// ─── Messages and inbox ──────────────────────────────────────────────────────

export function appendMessage(
  teamId: string,
  agentId: string,
  kind: TeamMessageKind,
  message: string,
  to: string = "broadcast",
  now: number = Date.now()
): TeamEvent | undefined {
  const db = getTeamDb();
  const team = db.prepare("SELECT status FROM teams WHERE id = ?").get(teamId);
  if (!team) return undefined;
  const body = message.trim().slice(0, MAX_MESSAGE_CHARS);
  if (!body) return undefined;
  appendEvent(db, teamId, "message", agentId, { to, kind, message: body }, now);
  const row = db
    .prepare("SELECT * FROM team_events WHERE team_id = ? ORDER BY seq DESC LIMIT 1")
    .get(teamId);
  return rowToEvent(row);
}

export function rowToEvent(row: any): TeamEvent {
  let payload: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(String(row.payload));
    payload = parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    payload = {};
  }
  return {
    seq: Number(row.seq),
    teamId: String(row.team_id),
    at: Number(row.at),
    kind: String(row.kind) as TeamEventKind,
    agentId: String(row.agent_id),
    payload,
  };
}

export function listEvents(teamId: string, since = 0, max = 50): TeamEvent[] {
  const rows = getTeamDb()
    .prepare("SELECT * FROM team_events WHERE team_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?")
    .all(teamId, since, Math.min(Math.max(max, 1), 200)) as any[];
  return rows.map(rowToEvent);
}

export function getInboxCursor(teamId: string, agentId: string): number {
  const row = getTeamDb()
    .prepare("SELECT last_seen_seq FROM team_members WHERE team_id = ? AND agent_id = ?")
    .get(teamId, agentId);
  return Number(row?.last_seen_seq ?? 0);
}

export function advanceInboxCursor(teamId: string, agentId: string, seq: number): void {
  getTeamDb()
    .prepare("UPDATE team_members SET last_seen_seq = ? WHERE team_id = ? AND agent_id = ? AND last_seen_seq < ?")
    .run(seq, teamId, agentId, seq);
}
