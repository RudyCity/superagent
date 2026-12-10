/**
 * teamMcpTools.ts — MCP exposure of the Team Coordination Layer (TCL).
 *
 * Exposes the durable shared goal/task board (src/core/team/teamStore.ts) to
 * MCP clients. Nothing here introduces new board semantics: it maps MCP
 * arguments onto the same store calls the agent-side `team_*` tools use, so the
 * store stays the single source of truth for claims, leases, dependencies and
 * event cursors.
 *
 * Two deliberate differences from the agent-side tools:
 *  - The actor is derived from the MCP session, never from `agentLocalStorage`.
 *    `resolveTeamMcpActor` hashes the verified transport identity plus the
 *    stable per-session key into an opaque `mcp:<hex>` id.
 *  - There is no goal amendment: the goal is read-only over MCP in this
 *    version (an operator-approval path does not exist yet).
 *
 * Feature flag: every tool fails closed with a clear error when
 * `teamCoordination` is off; the store is never touched in that case.
 *
 * Workspace scoping: the caller's workspace is the one the MCP server already
 * resolved for this dispatch (`runWithMcpWorkspace`), never a client-supplied
 * argument. Reads resolve the default board with
 * `resolveActiveTeamId(args.teamId, workspace)`, then validate the result with
 * the store's workspace-bound lookup (`getTeamForWorkspace`), and `team_create`
 * persists that workspace on the new board, so a client defaults to its own
 * workspace's board instead of the newest board in the profile. Naming an
 * explicit `teamId` is still an explicit lookup, but it can only reach a board
 * of the dispatch workspace: a foreign board answers "not found for this
 * workspace" without exposing its content. Legacy boards without a workspace
 * (NULL) stay visible everywhere.
 */

import crypto from "node:crypto";
import type { McpToolResult } from "../types.js";
import { getMcpWorkspacePath } from "./workspaceContext.js";
import {
  addTasks,
  advanceInboxCursor,
  amendGoal,
  appendMessage,
  claimTask,
  closeTeam,
  createTeam,
  getInboxCursor,
  getTask,
  getTeam,
  getTeamForWorkspace,
  joinTeam,
  leaveTeam,
  listEvents,
  releaseTask,
  removeTask,
  sweepExpiredLeases,
  updateTask,
} from "../../team/teamStore.js";
import {
  getTeamLeaseMs,
  getTeamMaxClaims,
  getTeamMaxMembers,
  isTeamCoordinationEnabled,
  resolveActiveTeamId,
} from "../../team/teamContext.js";
import {
  MAX_MESSAGE_CHARS,
  TERMINAL_TASK_STATUSES,
  type TeamMessageKind,
  type TeamState,
  type TeamTask,
  type TeamTaskStatus,
} from "../../team/teamTypes.js";

const TASK_STATUSES: TeamTaskStatus[] = [
  "pending",
  "claimed",
  "in_progress",
  "blocked",
  "review",
  "done",
  "cancelled",
];

const TASK_ACTIONS = [
  "add",
  "add_bulk",
  "claim",
  "update",
  "release",
  "remove",
  "list",
] as const;

const MESSAGE_KINDS: TeamMessageKind[] = ["note", "blocker", "handoff", "question"];

const DETAIL_LEVELS = ["summary", "board", "full"] as const;

const TEAM_DISABLED_ERROR =
  "Team coordination is disabled. Enable it with /setting-team-coordination on before using team MCP tools.";

export const TEAM_MCP_TOOL_CLASSIFICATIONS: Record<string, "safe" | "dangerous"> = {
  // Read-only board observability.
  superagent_team_status: "safe",
  superagent_team_inbox: "safe",
  superagent_team_goal_get: "safe",
  superagent_team_task_list: "safe",
  // Shared-state mutation.
  superagent_team_create: "dangerous",
  superagent_team_goal_amend: "dangerous",
  superagent_team_task: "dangerous",
  superagent_team_message: "dangerous",
  superagent_team_leave: "dangerous",
  superagent_team_close: "dangerous",
};

const teamIdProperty = {
  type: "string",
  description: "Team id. Defaults to the newest open team when omitted.",
};

const stringArray = (items: Record<string, unknown> = { type: "string" }, description?: string) => ({
  type: "array",
  items,
  ...(description ? { description } : {}),
});

export const TEAM_MCP_TOOL_DEFS = [
  {
    name: "superagent_team_status",
    description:
      "Read the shared team board: goal, members, task rows, per-status counts, and leases reclaimed by this call (stale claims). detail='summary' omits the task/member arrays; detail='full' also returns recent board events. Read-only; requires the team coordination feature flag.",
    inputSchema: {
      type: "object",
      properties: {
        teamId: teamIdProperty,
        detail: { type: "string", enum: ["summary", "board", "full"], description: "Default: board." },
      },
    },
  },
  {
    name: "superagent_team_inbox",
    description:
      "Read team board events newer than the caller's stored cursor and advance that cursor. By default only message, goal.updated, task.reclaimed and team.closed events are returned; set all=true for every board event. since overrides the stored cursor; max is capped at 200. Non-blocking.",
    inputSchema: {
      type: "object",
      properties: {
        teamId: teamIdProperty,
        since: { type: "integer", minimum: 0, description: "Override the stored inbox cursor (team event sequence)." },
        max: { type: "integer", minimum: 1, maximum: 200, description: "Maximum events to return (default 50, cap 200)." },
        all: { type: "boolean", description: "Include non-message board events too." },
      },
    },
  },
  {
    name: "superagent_team_goal_get",
    description:
      "Read the single shared goal: objective, acceptance list, explicit non-goals, constraints, and the current revision. Read-only; amend it with superagent_team_goal_amend (lead only). Requires the team coordination feature flag.",
    inputSchema: {
      type: "object",
      properties: { teamId: teamIdProperty },
    },
  },
  {
    name: "superagent_team_goal_amend",
    description:
      "Amend the shared goal (lead only). expectedRevision is required: read the goal first and pass the revision you saw to avoid clobbering another writer. Dangerous: mutates the shared goal every member reads.",
    inputSchema: {
      type: "object",
      properties: {
        teamId: teamIdProperty,
        expectedRevision: { type: "integer", minimum: 1, description: "Revision returned by superagent_team_goal_get." },
        objective: { type: "string", description: "New objective (omit to keep)." },
        acceptance: stringArray(undefined, "Replacement acceptance checklist."),
        nonGoals: stringArray(undefined, "Replacement non-goal list."),
        constraints: stringArray(undefined, "Replacement constraint list."),
      },
      required: ["expectedRevision"],
    },
  },
  {
    name: "superagent_team_leave",
    description:
      "Leave the board as a member and release every claim this caller holds. Workers call this before exiting so their tasks become claimable again instead of waiting for the lease to expire. Dangerous: mutates membership and task ownership.",
    inputSchema: {
      type: "object",
      properties: { teamId: teamIdProperty },
    },
  },
  {
    name: "superagent_team_task_list",
    description:
      "List shared task rows with id, title, status, assignee, dependencies, file scope, acceptance, evidence, blockers and revision. Optional status filter. Read-only; requires the team coordination feature flag.",
    inputSchema: {
      type: "object",
      properties: {
        teamId: teamIdProperty,
        status: { type: "string", enum: TASK_STATUSES, description: "Only return tasks in this status." },
      },
    },
  },
  {
    name: "superagent_team_create",
    description:
      "Create a team with one shared goal and an empty shared task board, and join the caller as its lead. Returns the new team id and board snapshot. Dangerous: mutates shared durable state. Only the MCP actor that created a team may add/remove its tasks, post messages to it, or close it.",
    inputSchema: {
      type: "object",
      properties: {
        objective: { type: "string", minLength: 1, description: "The single verifiable goal shared by all members." },
        acceptance: stringArray(undefined, "Checklist that defines 'done' for the goal."),
        nonGoals: stringArray(undefined, "Explicit exclusions so workers do not widen scope."),
        constraints: stringArray(undefined, "Technical or permission limits that apply to every task."),
      },
      required: ["objective"],
    },
  },
  {
    name: "superagent_team_task",
    description:
      "Operate the shared task board. action=list reads rows (optionally filtered by status); action=add/add_bulk creates pending tasks; claim takes an unclaimed task under the configured lease; update changes status/evidence/blockers/acceptance/fileScope (status='done' requires evidence); release returns a claimed task to pending; remove deletes a task. Mutations are rejected on a closed team; add/remove are lead-only (the MCP actor that created the team).",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: [...TASK_ACTIONS] },
        teamId: teamIdProperty,
        taskId: { type: "string", description: "Task id, e.g. t1." },
        title: { type: "string", description: "Task title for add / update." },
        description: { type: "string", description: "Task description for add / update." },
        tasks: {
          type: "array",
          items: {
            type: "object",
            properties: {
              title: { type: "string" },
              description: { type: "string" },
              dependsOn: stringArray(),
              fileScope: stringArray(),
              acceptance: stringArray(),
            },
            required: ["title"],
          },
          description: "Batch of tasks for action=add_bulk.",
        },
        status: { type: "string", enum: TASK_STATUSES, description: "Target status for update / filter for list." },
        evidence: stringArray(undefined, "Replacement evidence list (file:line or command refs)."),
        addEvidence: stringArray(undefined, "Append evidence entries."),
        blockers: stringArray(undefined, "Replacement blocker list."),
        addBlockers: stringArray(undefined, "Append blocker entries."),
        dependsOn: stringArray(undefined, "Task ids that must be done before this one can be claimed."),
        fileScope: stringArray(undefined, "Globs the assignee is allowed to touch."),
        acceptance: stringArray(undefined, "Checklist for this task."),
        expectedRevision: { type: "integer", minimum: 1, description: "Optimistic concurrency guard for update." },
      },
      required: ["action"],
    },
  },
  {
    name: "superagent_team_message",
    description:
      "Post a non-blocking note, blocker, handoff or question to the team event log, optionally addressed to one member. The body is capped at 500 characters. Never waits for a reply; peers read it with superagent_team_inbox. Joins the caller as a board member when needed. Dangerous: appends durable shared state.",
    inputSchema: {
      type: "object",
      properties: {
        teamId: teamIdProperty,
        to: { type: "string", description: "Member agent id, or 'broadcast' (default)." },
        kind: { type: "string", enum: ["note", "blocker", "handoff", "question"], description: "Default: note." },
        message: {
          type: "string",
          minLength: 1,
          maxLength: MAX_MESSAGE_CHARS,
          description: `Message body, capped at ${MAX_MESSAGE_CHARS} characters.`,
        },
      },
      required: ["message"],
    },
  },
  {
    name: "superagent_team_close",
    description:
      "Close the team board (lead-only: the MCP actor that created the team). outcome='completed' requires every task to be done or cancelled; use outcome='aborted' to close with unfinished work. The board becomes read-only. Dangerous: mutates shared durable state.",
    inputSchema: {
      type: "object",
      properties: {
        teamId: teamIdProperty,
        outcome: { type: "string", enum: ["completed", "aborted"], description: "Default: completed." },
      },
    },
  },
];

// ─── Helpers ─────────────────────────────────────────────────────────────────

export interface TeamMcpActorContext {
  identity?: { mode?: string; subject?: string; credentialHash?: string } | null;
  sessionId?: string;
}

/**
 * Stable per-MCP-session actor id. The verified transport identity (OAuth
 * subject / bearer credential) is combined with the stable transport session
 * key, so two clients never share claims or inbox cursors and one client keeps
 * them across calls. This is the MCP analogue of the agent's `agentId`.
 */
export function resolveTeamMcpActor(context: TeamMcpActorContext = {}): string {
  const principal = context.identity
    ? `${context.identity.mode ?? "unknown"}:${context.identity.subject || context.identity.credentialHash || ""}`
    : "unauthenticated";
  const session = typeof context.sessionId === "string" && context.sessionId.trim()
    ? context.sessionId.trim()
    : "no-session";
  const digest = crypto.createHash("sha256")
    .update(`superagent:team-mcp-actor:v1\0${principal}\0${session}`)
    .digest("hex")
    .slice(0, 16);
  return `mcp:${digest}`;
}

const result = (value: unknown, isError = false): McpToolResult => ({
  content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value, null, 2) }],
  ...(isError ? { isError: true } : {}),
});

const fail = (message: string): McpToolResult => result({ ok: false, error: message }, true);

const str = (value: unknown): string => (typeof value === "string" ? value : "");

const integer = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isSafeInteger(value) ? value : undefined;

function strings(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((entry) => (typeof entry === "string" ? entry.trim() : ""))
    .filter((entry) => entry.length > 0);
}

function countTasks(tasks: TeamTask[]): Record<string, number> {
  const counts: Record<string, number> = { total: tasks.length };
  for (const status of TASK_STATUSES) counts[status] = 0;
  for (const task of tasks) counts[task.status] = (counts[task.status] ?? 0) + 1;
  return counts;
}

function memberPayload(team: TeamState) {
  return team.members.map((member) => ({
    agentId: member.agentId,
    typeName: member.typeName,
    role: member.role,
    status: member.status,
    currentTaskId: member.currentTaskId,
    lastSeenSeq: member.lastSeenSeq,
    joinedAt: member.joinedAt,
  }));
}

function compactTask(task: TeamTask) {
  return {
    id: task.id,
    title: task.title,
    status: task.status,
    assignee: task.assignee,
    dependsOn: task.dependsOn,
    fileScope: task.fileScope,
    blockers: task.blockers,
    revision: task.revision,
    leaseExpiresAt: task.leaseExpiresAt,
    updatedAt: task.updatedAt,
  };
}

function boardSnapshot(team: TeamState, detail: (typeof DETAIL_LEVELS)[number]) {
  const snapshot: Record<string, unknown> = {
    ok: true,
    team: {
      id: team.id,
      status: team.status,
      createdBy: team.createdBy,
      createdAt: team.createdAt,
      updatedAt: team.updatedAt,
      goal: team.goal,
    },
    counts: countTasks(team.tasks),
  };
  if (detail === "summary") return snapshot;
  snapshot.members = memberPayload(team);
  snapshot.tasks = detail === "full" ? team.tasks : team.tasks.map(compactTask);
  return snapshot;
}

/**
 * Workspace this MCP dispatch belongs to. The server runs every tool call
 * inside `runWithMcpWorkspace(targetWorkspace, ...)` (superagentMcpServer.ts),
 * which is the same async-local value the file/workspace tools read; no new
 * argument or auth path is added here. In-process callers without a server
 * context get `getMcpWorkspacePath()`'s documented fallback (the MCP server's
 * base workspace), never a workspace guessed from tool arguments.
 */
function resolveCallWorkspace(): string | undefined {
  const workspace = getMcpWorkspacePath();
  return typeof workspace === "string" && workspace.trim() ? workspace.trim() : undefined;
}

function resolveTeamForCall(
  explicitTeamId: unknown,
  options: { mutation: boolean; workspace?: string },
): { team?: TeamState; teamId?: string; error?: string } {
  const teamId = resolveActiveTeamId(
    typeof explicitTeamId === "string" ? explicitTeamId : undefined,
    options.workspace,
  );
  if (!teamId) {
    return { error: "No open team. Create one with superagent_team_create(objective:'...') first." };
  }
  const team = getTeamForWorkspace(teamId, options.workspace);
  if (!team) {
    // A board that belongs to another workspace is indistinguishable from a
    // missing one on purpose: the response names the requested id, never the
    // foreign board or its content.
    return {
      error: options.workspace
        ? `Team "${teamId}" not found for this workspace.`
        : `Team "${teamId}" not found.`,
    };
  }
  if (options.mutation && team.status === "paused") {
    return { error: `Team "${teamId}" is paused; board mutations are rejected. Resume it with team_resume first.` };
  }
  if (options.mutation && team.status !== "open") {
    return { error: `Team "${teamId}" is closed; board mutations are rejected.` };
  }
  return { team, teamId };
}

/** The MCP actor that created a team is its lead; every other client is a worker. */
function isTeamLead(team: TeamState, actor: string): boolean {
  return team.createdBy === actor;
}

function ensureMember(
  team: TeamState,
  actor: string,
): { ok: true } | { ok: false; error: string } {
  if (team.members.some((member) => member.agentId === actor && member.status !== "left")) {
    return { ok: true };
  }
  const active = team.members.filter(
    (member) => member.status === "active" || member.status === "idle",
  );
  const maxMembers = getTeamMaxMembers();
  if (active.length >= maxMembers) {
    return { ok: false, error: `Team member limit reached (${maxMembers}).` };
  }
  joinTeam(team.id, {
    agentId: actor,
    typeName: "mcp",
    role: isTeamLead(team, actor) ? "lead" : "worker",
  });
  return { ok: true };
}

function requireString(value: unknown, field: string): { value: string } | { error: string } {
  const parsed = str(value).trim();
  if (!parsed) return { error: `${field} is required for this action.` };
  return { value: parsed };
}

// ─── Dispatch ────────────────────────────────────────────────────────────────

export async function dispatchTeamMcpTool(
  name: string,
  args: Record<string, unknown> = {},
  context: TeamMcpActorContext = {},
): Promise<McpToolResult | null> {
  if (!Object.prototype.hasOwnProperty.call(TEAM_MCP_TOOL_CLASSIFICATIONS, name)) return null;

  try {
    // Flag gate runs before any store call: a disabled layer must never touch
    // the database, even to look up the active team.
    if (!isTeamCoordinationEnabled()) return fail(TEAM_DISABLED_ERROR);

    const actor = resolveTeamMcpActor(context);
    const teamIdArg = args.teamId;
    const workspace = resolveCallWorkspace();

    switch (name) {
      case "superagent_team_status": {
        const resolved = resolveTeamForCall(teamIdArg, { mutation: false, workspace });
        if (!resolved.team || !resolved.teamId) return fail(resolved.error!);
        const detail = str(args.detail) || "board";
        if (!DETAIL_LEVELS.includes(detail as (typeof DETAIL_LEVELS)[number])) {
          return fail(`Unknown detail "${detail}". Use summary, board, or full.`);
        }
        const staleLeases = sweepExpiredLeases(resolved.teamId, Date.now(), actor);
        const team = getTeam(resolved.teamId) ?? resolved.team;
        const snapshot = boardSnapshot(team, detail as (typeof DETAIL_LEVELS)[number]);
        snapshot.staleLeases = staleLeases;
        return result(snapshot);
      }

      case "superagent_team_inbox": {
        const resolved = resolveTeamForCall(teamIdArg, { mutation: false, workspace });
        if (!resolved.team || !resolved.teamId) return fail(resolved.error!);
        const teamId = resolved.teamId;
        const team = resolved.team;
        const max = integer(args.max) ?? 50;
        const cursor = integer(args.since) ?? getInboxCursor(teamId, actor);
        const events = listEvents(teamId, cursor, max);
        const relevant = args.all === true
          ? events
          : events.filter(
              (event) =>
                event.kind === "message" ||
                event.kind === "goal.updated" ||
                event.kind === "task.reclaimed" ||
                event.kind === "team.closed",
            );
        const nextCursor = relevant.length > 0 ? relevant[relevant.length - 1].seq : cursor;
        const isMember = team.members.some(
          (member) => member.agentId === actor && member.status !== "left",
        );
        // Cursors live on the member row; a non-member caller can still read
        // events but has nowhere durable to advance, so the response says so.
        if (isMember && nextCursor > cursor) advanceInboxCursor(teamId, actor, nextCursor);
        return result({
          ok: true,
          teamId,
          cursor,
          nextCursor,
          cursorPersisted: isMember,
          events: relevant.map((event) => ({
            seq: event.seq,
            at: event.at,
            kind: event.kind,
            agentId: event.agentId,
            payload: event.payload,
          })),
        });
      }

      case "superagent_team_goal_get": {
        const resolved = resolveTeamForCall(teamIdArg, { mutation: false, workspace });
        if (!resolved.team || !resolved.teamId) return fail(resolved.error!);
        const goal = resolved.team.goal;
        return result({
          ok: true,
          teamId: resolved.teamId,
          status: resolved.team.status,
          goal,
          revision: goal.revision,
        });
      }

      case "superagent_team_task_list": {
        const resolved = resolveTeamForCall(teamIdArg, { mutation: false, workspace });
        if (!resolved.team || !resolved.teamId) return fail(resolved.error!);
        const status = str(args.status);
        if (status && !TASK_STATUSES.includes(status as TeamTaskStatus)) {
          return fail(`Unknown task status "${status}". Use one of: ${TASK_STATUSES.join(", ")}.`);
        }
        const tasks = resolved.team.tasks.filter((task) => !status || task.status === status);
        return result({
          ok: true,
          teamId: resolved.teamId,
          status: resolved.team.status,
          count: tasks.length,
          tasks,
        });
      }

      case "superagent_team_create": {
        const objective = requireString(args.objective, "objective");
        if ("error" in objective) return fail(objective.error);
        const team = createTeam({
          objective: objective.value,
          acceptance: strings(args.acceptance),
          nonGoals: strings(args.nonGoals),
          constraints: strings(args.constraints),
          createdBy: actor,
          workspace,
        });
        joinTeam(team.id, { agentId: actor, typeName: "mcp", role: "lead" });
        const state = getTeam(team.id) ?? team;
        const snapshot = boardSnapshot(state, "board");
        snapshot.teamId = team.id;
        return result(snapshot);
      }

      case "superagent_team_task": {
        const action = str(args.action);
        if (!(TASK_ACTIONS as readonly string[]).includes(action)) {
          return fail(`Unknown action "${action || "(missing)"}". Use one of: ${TASK_ACTIONS.join(", ")}.`);
        }
        const mutation = action !== "list";
        const resolved = resolveTeamForCall(teamIdArg, { mutation, workspace });
        if (!resolved.team || !resolved.teamId) return fail(resolved.error!);
        const team = resolved.team;
        const teamId = resolved.teamId;
        const lead = isTeamLead(team, actor);

        if (action === "list") {
          const status = str(args.status);
          if (status && !TASK_STATUSES.includes(status as TeamTaskStatus)) {
            return fail(`Unknown task status "${status}". Use one of: ${TASK_STATUSES.join(", ")}.`);
          }
          const tasks = team.tasks.filter((task) => !status || task.status === status);
          return result({ ok: true, action, teamId, count: tasks.length, tasks });
        }

        if (action === "add" || action === "add_bulk") {
          if (!lead) {
            return fail(
              "Only the team lead (the MCP client that created the team) adds tasks to the shared board.",
            );
          }
          const batch: Array<{
            title: string;
            description?: string;
            dependsOn?: string[];
            fileScope?: string[];
            acceptance?: string[];
          }> = Array.isArray(args.tasks)
            ? (args.tasks as Array<Record<string, unknown>>).map((entry) => ({
                title: str(entry?.title),
                description: str(entry?.description) || undefined,
                dependsOn: strings(entry?.dependsOn),
                fileScope: strings(entry?.fileScope),
                acceptance: strings(entry?.acceptance),
              }))
            : [{
                title: str(args.title),
                description: str(args.description) || undefined,
                dependsOn: strings(args.dependsOn),
                fileScope: strings(args.fileScope),
                acceptance: strings(args.acceptance),
              }];
          const valid = batch.filter((task) => task.title.trim().length > 0);
          if (valid.length === 0) return fail("title is required for add.");
          const created = addTasks(teamId, valid, actor);
          return result({ ok: true, action, teamId, added: created });
        }

        const taskId = str(args.taskId).trim();
        if (!taskId) return fail("taskId is required for claim, update and release.");

        if (action === "claim") {
          const membership = ensureMember(team, actor);
          if (!membership.ok) return fail(membership.error);
          const claimed = claimTask(teamId, taskId, actor, getTeamLeaseMs(), Date.now(), getTeamMaxClaims());
          if (!claimed.ok) {
            if (claimed.reason === "taken") {
              return fail(
                `Task ${taskId} is already claimed by ${claimed.assignee ?? "another member"}. ` +
                  "Re-read the board; do not retry blindly.",
              );
            }
            if (claimed.reason === "dependency") {
              return fail(`Task ${taskId} is blocked by unfinished dependencies: ${(claimed.blockingDeps ?? []).join(", ")}.`);
            }
            if (claimed.reason === "terminal") return fail(`Task ${taskId} is already ${claimed.task?.status}.`);
            if (claimed.reason === "claim_cap") {
              return fail(
                `${claimed.activeClaims ?? getTeamMaxClaims()} task(s) are already claimed on this board ` +
                  `(concurrency cap ${getTeamMaxClaims()}). Finish or release one first.`,
              );
            }
            if (claimed.reason === "exhausted") {
              return fail(
                `Task ${taskId} hit its attempt limit and is parked for the lead; do not retry it.`,
              );
            }
            if (claimed.reason === "paused") return fail(`Team "${teamId}" is paused; board mutations are rejected. Resume it with team_resume first.`);
            if (claimed.reason === "closed") return fail(`Team "${teamId}" is closed; board mutations are rejected.`);
            if (claimed.reason === "not_member") return fail("You are not a member of this team.");
            return fail(`Task ${taskId} not found.`);
          }
          return result({ ok: true, action, teamId, task: claimed.task });
        }

        if (action === "update") {
          const status = str(args.status);
          if (status && !TASK_STATUSES.includes(status as TeamTaskStatus)) {
            return fail(`Unknown task status "${status}". Use one of: ${TASK_STATUSES.join(", ")}.`);
          }
          if (status === "claimed" || status === "in_progress") {
            const membership = ensureMember(team, actor);
            if (!membership.ok) return fail(membership.error);
          }
          const existing = getTask(teamId, taskId);
          if (!existing) return fail(`Task ${taskId} not found.`);
          const updated = updateTask(
            teamId,
            taskId,
            {
              status: status ? (status as TeamTaskStatus) : undefined,
              title: typeof args.title === "string" ? args.title : undefined,
              description: typeof args.description === "string" ? args.description : undefined,
              evidence: Array.isArray(args.evidence) ? strings(args.evidence) : undefined,
              addEvidence: Array.isArray(args.addEvidence) ? strings(args.addEvidence) : undefined,
              blockers: Array.isArray(args.blockers) ? strings(args.blockers) : undefined,
              addBlockers: Array.isArray(args.addBlockers) ? strings(args.addBlockers) : undefined,
              acceptance: Array.isArray(args.acceptance) ? strings(args.acceptance) : undefined,
              fileScope: Array.isArray(args.fileScope) ? strings(args.fileScope) : undefined,
              expectedRevision: integer(args.expectedRevision),
            },
            actor,
            { isLead: lead, leaseMs: getTeamLeaseMs() },
          );
          if (!updated.ok) {
            if (updated.reason === "forbidden") {
              return fail(`Task ${taskId} is not assigned to you; ask the lead or claim a pending task.`);
            }
            if (updated.reason === "conflict") {
              return fail(`Task revision conflict (current ${updated.currentRevision}). Re-read the board and retry.`);
            }
            if (updated.reason === "invalid_status") {
              return fail("Status 'done' requires at least one evidence entry (file:line or command output).");
            }
            return fail(`Task ${taskId} not found.`);
          }
          return result({ ok: true, action, teamId, task: updated.task });
        }

        if (action === "release") {
          const released = releaseTask(teamId, taskId, actor);
          if (!released) return fail(`Task ${taskId} is not claimed by you (or is already terminal).`);
          return result({ ok: true, action, teamId, taskId, status: "pending" });
        }

        // action === "remove"
        if (!lead) {
          return fail("Only the team lead (the MCP client that created the team) removes tasks.");
        }
        const removed = removeTask(teamId, taskId, actor);
        if (!removed) return fail(`Task ${taskId} not found.`);
        return result({ ok: true, action, teamId, taskId, removed: true });
      }

      case "superagent_team_goal_amend": {
        const resolved = resolveTeamForCall(teamIdArg, { mutation: true, workspace });
        if (!resolved.team || !resolved.teamId) return fail(resolved.error!);
        if (!isTeamLead(resolved.team, actor)) {
          return fail("Only the team lead (the MCP client that created the team) amends the shared goal.");
        }
        const expected = Number(args.expectedRevision);
        if (!Number.isFinite(expected) || expected < 1) {
          return fail("expectedRevision is required for amend; read the goal first.");
        }
        const amended = amendGoal(
          resolved.teamId,
          {
            objective: str(args.objective) || undefined,
            acceptance: Array.isArray(args.acceptance) ? strings(args.acceptance) : undefined,
            nonGoals: Array.isArray(args.nonGoals) ? strings(args.nonGoals) : undefined,
            constraints: Array.isArray(args.constraints) ? strings(args.constraints) : undefined,
          },
          expected,
          actor,
        );
        if (!amended.ok) {
          if (amended.reason === "conflict") {
            return fail(
              `Goal revision conflict (expected ${expected}, current ${amended.currentRevision}). Re-read and retry.`,
            );
          }
          if (amended.reason === "closed") return fail("Team is closed.");
          if (amended.reason === "empty") return fail("objective cannot be empty.");
          return fail(`Cannot amend goal (${amended.reason}).`);
        }
        return result({
          ok: true,
          teamId: resolved.teamId,
          revision: amended.revision,
          goal: getTeam(resolved.teamId)?.goal,
        });
      }

      case "superagent_team_leave": {
        const resolved = resolveTeamForCall(teamIdArg, { mutation: true, workspace });
        if (!resolved.team || !resolved.teamId) return fail(resolved.error!);
        const released = leaveTeam(resolved.teamId, actor);
        return result({ ok: true, teamId: resolved.teamId, left: true, releasedTasks: released });
      }

      case "superagent_team_message": {
        const resolved = resolveTeamForCall(teamIdArg, { mutation: true, workspace });
        if (!resolved.team || !resolved.teamId) return fail(resolved.error!);
        const kind = (str(args.kind) || "note") as TeamMessageKind;
        if (!MESSAGE_KINDS.includes(kind)) {
          return fail(`Unknown message kind "${kind}". Use one of: ${MESSAGE_KINDS.join(", ")}.`);
        }
        // Trim then cap before the value reaches the store or any response
        // surface: a message body never exceeds MAX_MESSAGE_CHARS.
        const body = str(args.message).trim().slice(0, MAX_MESSAGE_CHARS);
        if (!body) return fail("message is required.");
        const membership = ensureMember(resolved.team, actor);
        if (!membership.ok) return fail(membership.error);
        const to = str(args.to).trim() || "broadcast";
        const event = appendMessage(resolved.teamId, actor, kind, body, to);
        if (!event) return fail("message is empty.");
        return result({ ok: true, teamId: resolved.teamId, seq: event.seq, kind, to, message: body });
      }

      case "superagent_team_close": {
        const resolved = resolveTeamForCall(teamIdArg, { mutation: true, workspace });
        if (!resolved.team || !resolved.teamId) return fail(resolved.error!);
        if (!isTeamLead(resolved.team, actor)) {
          return fail("Only the team lead (the MCP client that created the team) closes the team.");
        }
        const outcome = str(args.outcome) === "aborted" ? "aborted" : "completed";
        const openTasks = resolved.team.tasks.filter(
          (task) => !TERMINAL_TASK_STATUSES.has(task.status),
        );
        if (outcome === "completed" && openTasks.length > 0) {
          return fail(
            `${openTasks.length} task(s) are still open (${openTasks
              .map((task) => `${task.id}:${task.status}`)
              .join(", ")}). Finish or cancel them, or close with outcome:'aborted'.`,
          );
        }
        const closed = closeTeam(resolved.teamId, actor, outcome);
        if (!closed) return fail("Team not found or already closed.");
        return result({
          ok: true,
          teamId: resolved.teamId,
          status: "closed",
          outcome,
          openTasks: openTasks.map((task) => ({ id: task.id, status: task.status })),
        });
      }

      default:
        return null;
    }
  } catch (error) {
    // MCP errors are results, never exceptions escaping the dispatcher.
    return fail(error instanceof Error ? error.message : String(error));
  }
}
