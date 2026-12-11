/**
 * teamTools.ts — The `team_*` tool family for the Team Coordination Layer.
 *
 * Star topology: the primary agent is the lead (creates the team, owns the goal,
 * adds/removes tasks) and ephemeral subagents are workers (claim, update,
 * release). Nothing here blocks on another agent: the board is read/write state,
 * and messaging is an append-only event log with per-member cursors.
 */

import { Tool } from "./types.js";
import { formatUnknownActionError } from "./helpers.js";
import { agentLocalStorage } from "../agentLocalStorage.js";
import {
  addTasks,
  advanceInboxCursor,
  amendGoal,
  appendMessage,
  claimTask,
  closeTeam,
  pauseTeam,
  resumeTeam,
  createTeam,
  getInboxCursor,
  getTask,
  getTeam,
  getTeamForWorkspace,
  joinTeam,
  leaveTeam,
  listEvents,
  listMembers,
  listTasks,
  listTeams,
  releaseTask,
  removeTask,
  updateTask,
} from "../team/teamStore.js";
import {
  countActiveClaims,
  detectStalledTasks,
  sweepStaleTeams,
  touchLead,
} from "../team/teamStoreOps.js";
import {
  buildTeamSnapshot,
  getTeamLeaseMs,
  getTeamMaxClaims,
  getTeamMaxMembers,
  resolveActiveTeamId,
  resolvePausedTeamId,
} from "../team/teamContext.js";
import type { TeamMessageKind, TeamState, TeamTask, TeamTaskStatus } from "../team/teamTypes.js";
import { CLAIMABLE_TASK_STATUSES, TERMINAL_TASK_STATUSES } from "../team/teamTypes.js";

const TASK_STATUSES: TeamTaskStatus[] = [
  "pending",
  "claimed",
  "in_progress",
  "blocked",
  "review",
  "done",
  "cancelled",
];

const MESSAGE_KINDS: TeamMessageKind[] = ["note", "blocker", "handoff", "question"];

function currentAgent(): any {
  return agentLocalStorage.getStore();
}

function callerId(): string {
  return currentAgent()?.agentId ?? "agent-unknown";
}

function callerRole(): string {
  return currentAgent()?.subagentType ?? currentAgent()?.tier ?? "worker";
}

function callerTier(): string {
  return currentAgent()?.tier ?? "single";
}

function isLead(): boolean {
  return callerTier() === "single";
}

/**
 * The workspace whose board this call belongs to. Derived, never caller-supplied:
 * the calling agent's working directory first, then the tool's `cwd` argument,
 * then the process cwd. Only trimming happens here — blank→legacy and the
 * case-insensitive match are the store's job (`listTeams`/`normalizeWorkspace`).
 */
function callerWorkspace(cwd?: string): string | undefined {
  for (const candidate of [currentAgent()?.workingDirectory, cwd, process.cwd()]) {
    if (typeof candidate === "string" && candidate.trim()) return candidate.trim();
  }
  return undefined;
}

/**
 * The calling chat session, when the agent instance knows it. This is the
 * session dimension of board resolution: two terminals on one workspace are
 * different sessions, so each resolves to its own board. Workers inherit the
 * lead's board through the sticky teamId instead (spawn sets it), because a
 * worker's own sessionId is not the board-owning chat.
 */
function callerSessionId(): string | undefined {
  const sessionId = currentAgent()?.sessionId;
  return typeof sessionId === "string" && sessionId.trim() ? sessionId.trim() : undefined;
}

function callerStickyTeamId(): string | undefined {
  const teamId = currentAgent()?.teamId;
  return typeof teamId === "string" && teamId.trim() ? teamId.trim() : undefined;
}

/** Stick this agent instance to a board it created, for later bare calls. */
function bindCallerTeam(teamId: string): void {
  const agent = currentAgent();
  if (agent && typeof agent === "object") agent.teamId = teamId;
}

/** Lead must always be a board member so listings and messaging are uniform. */
function ensureMember(teamId: string, team?: TeamState): boolean {
  const agent = currentAgent();
  const id = callerId();
  const state = team ?? getTeam(teamId);
  if (!state) return false;
  if (state.members.some((m) => m.agentId === id && m.status !== "left")) return true;
  if (isLead() && state.members.some((m) => m.role === "lead" && m.status !== "left")) {
    // A different lead identity (e.g. after a restart) adopts the team.
    joinTeam(teamId, { agentId: id, typeName: "single", role: "lead" }, Date.now(), getTeamMaxMembers());
    return true;
  }
  if (!isLead()) {
    joinTeam(teamId, {
      agentId: id,
      typeName: agent?.subagentType ?? "subagent",
      role: agent?.subagentType ?? "worker",
    }, Date.now(), getTeamMaxMembers());
    return true;
  }
  joinTeam(teamId, { agentId: id, typeName: "single", role: "lead" }, Date.now(), getTeamMaxMembers());
  return true;
}

/**
 * Resolve the board for this call. An explicit `teamId` is an explicit lookup
 * and wins; otherwise only a board visible from `workspace` (matching plus
 * legacy NULL-workspace boards) may become active. The lookup itself is
 * workspace-bound: naming another workspace's board yields a not-found error
 * rather than that board. Legacy NULL-workspace boards stay reachable
 * everywhere, and a caller with no workspace keeps the pre-workspace lookup.
 */
function resolveTeamOrError(
  explicit: string | undefined,
  workspace: string | undefined
): { team?: TeamState; teamId?: string; error?: string } {
  const teamId = resolveActiveTeamId(explicit, workspace, callerSessionId(), callerStickyTeamId());
  if (!teamId) {
    return { error: "No open team. Create one with team_create(objective:'...') first." };
  }
  const team = getTeamForWorkspace(teamId, workspace);
  if (!team) {
    return {
      error: workspace
        ? `Team "${teamId}" not found for this workspace.`
        : `Team "${teamId}" not found.`,
    };
  }
  return { team, teamId };
}

function fmtTask(task: TeamTask): string {
  const parts = [`${task.id} [${task.status}] ${task.title}`];
  if (task.assignee) parts.push(`assignee=${task.assignee}`);
  if (task.dependsOn.length > 0) parts.push(`dependsOn=${task.dependsOn.join(",")}`);
  if (task.fileScope.length > 0) parts.push(`scope=${task.fileScope.join(",")}`);
  if (task.blockers.length > 0) parts.push(`blockers=${task.blockers.length}`);
  if (task.evidence.length > 0) parts.push(`evidence=${task.evidence.length}`);
  return `- ${parts.join(" | ")}`;
}

function fmtBoard(state: TeamState, workerView: boolean): string {
  const me = callerId();
  const tasks = workerView
    ? state.tasks.filter(
        (t) =>
          t.assignee === me ||
          t.dependsOn.length === 0 ||
          state.tasks.some((dep) => dep.assignee === me && t.dependsOn.includes(dep.id))
      )
    : state.tasks;
  const lines = [
    `Team ${state.id} (${state.status}) — goal rev ${state.goal.revision}`,
    `Goal: ${state.goal.objective}`,
  ];
  if (state.goal.acceptance.length > 0) {
    lines.push(`Acceptance: ${state.goal.acceptance.join("; ")}`);
  }
  lines.push(
    `Progress: ${state.tasks.filter((t) => t.status === "done").length}/${state.tasks.length} done`
  );
  lines.push("Members: " + (state.members.length === 0
    ? "(none)"
    : state.members.map((m) => `${m.agentId}:${m.role}:${m.status}`).join(", ")));
  lines.push("Tasks:");
  lines.push(tasks.length === 0 ? "  (none)" : tasks.map(fmtTask).join("\n"));
  return lines.join("\n");
}

export const teamCreateTool: Tool = {
  name: "team_create",
  description:
    "Create a team with one shared goal and an empty shared task board. Lead only. Returns the team id.",
  parameters: {
    type: "object",
    properties: {
      objective: { type: "string", description: "The single verifiable goal shared by all members." },
      acceptance: {
        type: "array",
        items: { type: "string" },
        description: "Checklist that defines 'done' for the goal.",
      },
      nonGoals: {
        type: "array",
        items: { type: "string" },
        description: "Explicit exclusions so workers do not widen scope.",
      },
      constraints: {
        type: "array",
        items: { type: "string" },
        description: "Technical or permission limits that apply to every task.",
      },
      teamId: { type: "string", description: "Optional explicit team id." },
    },
    required: ["objective"],
  },
  async execute(args, cwd) {
    if (!isLead()) return "Error: team_create is restricted to the primary agent (lead).";
    const objective = String(args.objective ?? "").trim();
    if (!objective) return "Error: objective is required.";
    const workspace = callerWorkspace(cwd);
    try {
      const state = createTeam({
        objective,
        acceptance: (args.acceptance as string[]) ?? [],
        nonGoals: (args.nonGoals as string[]) ?? [],
        constraints: (args.constraints as string[]) ?? [],
        createdBy: callerId(),
        teamId: typeof args.teamId === "string" ? args.teamId : undefined,
        workspace,
        sessionId: callerSessionId(),
      });
      joinTeam(state.id, { agentId: callerId(), typeName: "single", role: "lead" });
      bindCallerTeam(state.id);
      return `Team "${state.id}" created.\n${buildTeamSnapshot(getTeam(state.id)!, callerId())}`;
    } catch (err: any) {
      return `Error creating team: ${err?.message ?? String(err)}`;
    }
  },
};

export const teamGoalTool: Tool = {
  name: "team_goal",
  description:
    "Read the shared goal (all members) or amend it (lead only, with expectedRevision to avoid overwriting).",
  parameters: {
    type: "object",
    properties: {
      action: { type: "string", enum: ["get", "amend"], description: "Default: get." },
      teamId: { type: "string", description: "Team id; defaults to the active open team." },
      expectedRevision: {
        type: "integer",
        description: "Current revision you last read. Required for amend to detect a conflicting writer.",
      },
      objective: { type: "string", description: "Replacement objective text." },
      acceptance: { type: "array", items: { type: "string" } },
      nonGoals: { type: "array", items: { type: "string" } },
      constraints: { type: "array", items: { type: "string" } },
    },
    required: ["action"],
  },
  async execute(args, cwd) {
    const action = String(args.action ?? "get");
    const workspace = callerWorkspace(cwd);
    const resolved = resolveTeamOrError(
      typeof args.teamId === "string" ? args.teamId : undefined,
      workspace
    );
    if (!resolved.team || !resolved.teamId) return `Error: ${resolved.error}`;

    if (action === "get") {
      const goal = resolved.team.goal;
      return [
        `Team ${resolved.teamId} goal (revision ${goal.revision}, updated by ${goal.updatedBy})`,
        `Objective: ${goal.objective}`,
        `Acceptance: ${goal.acceptance.length ? goal.acceptance.join("; ") : "(none)"}`,
        `Non-goals: ${goal.nonGoals.length ? goal.nonGoals.join("; ") : "(none)"}`,
        `Constraints: ${goal.constraints.length ? goal.constraints.join("; ") : "(none)"}`,
      ].join("\n");
    }

    if (action !== "amend") {
      return formatUnknownActionError(action, ["get", "amend"]);
    }
    if (!isLead()) {
      return "Error: only the lead amends the shared goal. Report a blocker with team_message(kind:'blocker') instead.";
    }
    const expected = typeof args.expectedRevision === "number" ? args.expectedRevision : undefined;
    if (expected === undefined) {
      return "Error: expectedRevision is required for amend. Read the goal first to avoid overwriting another writer.";
    }
    // A lead that amends the goal is alive; keep the stale-board sweep honest.
    touchLead(resolved.teamId);
    const result = amendGoal(
      resolved.teamId,
      {
        objective: typeof args.objective === "string" ? args.objective : undefined,
        acceptance: Array.isArray(args.acceptance) ? (args.acceptance as string[]) : undefined,
        nonGoals: Array.isArray(args.nonGoals) ? (args.nonGoals as string[]) : undefined,
        constraints: Array.isArray(args.constraints) ? (args.constraints as string[]) : undefined,
      },
      expected,
      callerId()
    );
    if (!result.ok) {
      if (result.reason === "conflict") {
        return `Error: goal revision conflict (expected ${expected}, current ${result.currentRevision}). Re-read with team_goal(action:'get') and retry.`;
      }
      if (result.reason === "paused") return "Error: team is paused. Resume it with team_resume first.";
      if (result.reason === "closed") return "Error: team is closed.";
      if (result.reason === "empty") return "Error: objective cannot be empty.";
      return `Error: cannot amend goal (${result.reason}).`;
    }
    return `Goal amended to revision ${result.revision}.`;
  },
};

export const teamTaskTool: Tool = {
  name: "team_task",
  description:
    "Shared task board. Lead: add, add_bulk, remove, list, update, release. Worker: list, claim, update (own task), release (own task).",
  parameters: {
    type: "object",
    properties: {
      action: {
        type: "string",
        enum: ["add", "add_bulk", "list", "claim", "update", "release", "remove"],
      },
      teamId: { type: "string" },
      taskId: { type: "string", description: "Task id (e.g. t1)." },
      taskIds: { type: "array", items: { type: "string" } },
      title: { type: "string" },
      description: { type: "string" },
      tasks: {
        type: "array",
        items: {
          type: "object",
          properties: {
            title: { type: "string" },
            description: { type: "string" },
            dependsOn: { type: "array", items: { type: "string" } },
            fileScope: { type: "array", items: { type: "string" } },
            acceptance: { type: "array", items: { type: "string" } },
          },
          required: ["title"],
        },
      },
      status: { type: "string", enum: TASK_STATUSES },
      dependsOn: { type: "array", items: { type: "string" } },
      fileScope: { type: "array", items: { type: "string" } },
      acceptance: { type: "array", items: { type: "string" } },
      evidence: { type: "array", items: { type: "string" }, description: "file:line or command refs." },
      addEvidence: { type: "array", items: { type: "string" } },
      blockers: { type: "array", items: { type: "string" } },
      addBlockers: { type: "array", items: { type: "string" } },
      expectedRevision: { type: "integer" },
    },
    required: ["action"],
  },
  async execute(args, cwd) {
    const action = String(args.action ?? "list");
    const workspace = callerWorkspace(cwd);
    const resolved = resolveTeamOrError(
      typeof args.teamId === "string" ? args.teamId : undefined,
      workspace
    );
    if (!resolved.team || !resolved.teamId) return `Error: ${resolved.error}`;
    const teamId = resolved.teamId;
    const lead = isLead();

    try {
      if (action === "list") {
        return fmtBoard(resolved.team, !lead);
      }

      if (action === "add" || action === "add_bulk") {
        if (!lead) return "Error: only the lead adds tasks to the shared board.";
        const batch = Array.isArray(args.tasks)
          ? (args.tasks as any[]).map((t) => ({
              title: String(t.title ?? ""),
              description: t.description ? String(t.description) : undefined,
              dependsOn: Array.isArray(t.dependsOn) ? (t.dependsOn as string[]) : undefined,
              fileScope: Array.isArray(t.fileScope) ? (t.fileScope as string[]) : undefined,
              acceptance: Array.isArray(t.acceptance) ? (t.acceptance as string[]) : undefined,
            }))
          : [
              {
                title: String(args.title ?? ""),
                description: args.description ? String(args.description) : undefined,
                dependsOn: Array.isArray(args.dependsOn) ? (args.dependsOn as string[]) : undefined,
                fileScope: Array.isArray(args.fileScope) ? (args.fileScope as string[]) : undefined,
                acceptance: Array.isArray(args.acceptance) ? (args.acceptance as string[]) : undefined,
              },
            ];
        const valid = batch.filter((t) => t.title.trim().length > 0);
        if (valid.length === 0) return "Error: title is required for add.";
        if (lead) touchLead(teamId);
        const created = addTasks(teamId, valid, callerId());
        return `Added ${created.length} task(s):\n${created.map(fmtTask).join("\n")}`;
      }

      if (action === "remove") {
        if (!lead) return "Error: only the lead removes tasks.";
        const ids = Array.isArray(args.taskIds)
          ? (args.taskIds as string[])
          : args.taskId
            ? [String(args.taskId)]
            : [];
        if (ids.length === 0) return "Error: taskId or taskIds is required for remove.";
        const removed = ids.filter((id) => removeTask(teamId, id, callerId()));
        return removed.length === 0
          ? "Error: no matching task removed."
          : `Removed: ${removed.join(", ")}`;
      }

      const taskId = String(args.taskId ?? "");
      if (!taskId) return "Error: taskId is required for claim, update and release.";

      if (action === "claim") {
        ensureMember(teamId, resolved.team);
        if (lead) touchLead(teamId);
        const maxMembers = getTeamMaxMembers();
        const active = listMembers(teamId).filter((m) => m.status === "active" || m.status === "idle");
        if (active.length >= maxMembers && !active.some((m) => m.agentId === callerId())) {
          return `Error: team member limit reached (${maxMembers}).`;
        }
        const maxClaims = getTeamMaxClaims();
        const result = claimTask(teamId, taskId, callerId(), getTeamLeaseMs(), Date.now(), maxClaims);
        if (!result.ok) {
          if (result.reason === "taken") {
            return `Error: task ${taskId} is already claimed by ${result.assignee ?? "another member"}. Re-read the board; do not retry blindly.`;
          }
          if (result.reason === "claim_cap") {
            return (
              `Error: ${result.activeClaims ?? maxClaims} tasks are already claimed on this board ` +
              `(concurrency cap ${maxClaims}). Finish or release one before claiming another.`
            );
          }
          if (result.reason === "exhausted") {
            return (
              `Error: task ${taskId} hit its attempt limit and is parked for the lead. ` +
              "Do not retry it; the lead must reset maxAttempts/status or replace the task."
            );
          }
          if (result.reason === "dependency") {
            return `Error: blocked by unfinished dependencies: ${(result.blockingDeps ?? []).join(", ")}.`;
          }
          if (result.reason === "terminal") return `Error: task ${taskId} is already ${result.task?.status}.`;
          if (result.reason === "scope_conflict") {
            return `Error: task ${taskId} writes ${result.conflictPath ?? "a path"} that task ${result.conflictTaskId ?? "(in progress)"} is already working in. Pick a task with a disjoint fileScope or wait for that one to finish.`;
          }
          if (result.reason === "not_member") return "Error: you are not a member of this team.";
          if (result.reason === "paused") return "Error: team is paused. Resume it with team_resume first.";
          if (result.reason === "closed") return "Error: team is closed.";
          return `Error: task ${taskId} not found.`;
        }
        return `Claimed ${taskId}:\n${fmtTask(result.task!)}`;
      }

      if (action === "release") {
        const ok = releaseTask(teamId, taskId, callerId());
        return ok
          ? `Released ${taskId} back to pending.`
          : `Error: ${taskId} is not claimed by you (or is already terminal).`;
      }

      if (action === "update") {
        const status = typeof args.status === "string" ? (args.status as TeamTaskStatus) : undefined;
        if (status && !TASK_STATUSES.includes(status)) {
          return formatUnknownActionError(status, TASK_STATUSES);
        }
        if (status === "claimed" || status === "in_progress") {
          ensureMember(teamId, resolved.team);
        }
        const existing = getTask(teamId, taskId);
        if (!existing) return `Error: task ${taskId} not found.`;
        const result = updateTask(
          teamId,
          taskId,
          {
            status,
            title: typeof args.title === "string" ? args.title : undefined,
            description: typeof args.description === "string" ? args.description : undefined,
            evidence: Array.isArray(args.evidence) ? (args.evidence as string[]) : undefined,
            addEvidence: Array.isArray(args.addEvidence) ? (args.addEvidence as string[]) : undefined,
            blockers: Array.isArray(args.blockers) ? (args.blockers as string[]) : undefined,
            addBlockers: Array.isArray(args.addBlockers) ? (args.addBlockers as string[]) : undefined,
            acceptance: Array.isArray(args.acceptance) ? (args.acceptance as string[]) : undefined,
            fileScope: Array.isArray(args.fileScope) ? (args.fileScope as string[]) : undefined,
            expectedRevision:
              typeof args.expectedRevision === "number" ? args.expectedRevision : undefined,
          },
          callerId(),
          { isLead: lead, leaseMs: getTeamLeaseMs() }
        );
        if (!result.ok) {
          if (result.reason === "forbidden") {
            if (existing?.status === "review" && status === "done") {
              return `Error: task ${taskId} is in review and only the lead may accept it as done.`;
            }
            return `Error: task ${taskId} is not assigned to you; ask the lead or claim a pending task.`;
          }
          if (result.reason === "conflict") {
            return `Error: task revision conflict (current ${result.currentRevision}). Re-read the board and retry.`;
          }
          if (result.reason === "invalid_status") {
            return "Error: status 'done' requires at least one evidence entry (file:line or command output).";
          }
          return `Error: task ${taskId} not found.`;
        }
        return `Updated ${taskId}:\n${fmtTask(result.task!)}`;
      }

      return formatUnknownActionError(action, [
        "add",
        "add_bulk",
        "list",
        "claim",
        "update",
        "release",
        "remove",
      ]);
    } catch (err: any) {
      return `Error: ${err?.message ?? String(err)}`;
    }
  },
};

export const teamStatusTool: Tool = {
  name: "team_status",
  description: "Read the shared board: goal, members, tasks, progress, and stale claims.",
  parameters: {
    type: "object",
    properties: {
      teamId: { type: "string" },
      detail: { type: "string", enum: ["summary", "board", "full", "timeline"], description: "Default: board." },
      allTeams: { type: "boolean", description: "List every team instead of one." },
    },
    required: [],
  },
  async execute(args, cwd) {
    const workspace = callerWorkspace(cwd);
    try {
      // Lazy housekeeping: a board whose lead vanished must not stay "open"
      // forever and keep stealing future sessions' default-team resolution.
      sweepStaleTeams();
      if (args.allTeams === true) {
        // A listing is still scoped: an agent must not enumerate another
        // workspace's boards, while legacy NULL-workspace boards stay visible.
        const teams = listTeams(workspace);
        if (teams.length === 0) return "No teams.";
        return teams
          .map(
            (t) =>
              `- ${t.id} (${t.status}) ${t.tasksDone}/${t.tasksTotal} done, ${t.members} member(s): ${t.objective}`
          )
          .join("\n");
      }
      const resolved = resolveTeamOrError(
        typeof args.teamId === "string" ? args.teamId : undefined,
        workspace
      );
      if (!resolved.team || !resolved.teamId) return `Error: ${resolved.error}`;
      // Reading the board is a liveness signal from the lead; without it a
      // long-running lead session looks dead to sweepStaleTeams.
      if (isLead()) {
        try {
          touchLead(resolved.teamId);
        } catch {
          /* liveness must never break a read */
        }
      }
      const detail = String(args.detail ?? "board");
      const stalled = detectStalledTasks(resolved.teamId);
      const stallBlock = stalled.length > 0
        ? `\nStalled tasks (no board change recently):\n${stalled
            .map((s) => `- ${s.taskId} ${s.status}${s.assignee ? ` (${s.assignee})` : ""} idle ${Math.round(s.idleMs / 60_000)}m`)
            .join("\n")}`
        : "";
      if (detail === "summary") {
        const s = resolved.team;
        return (
          `Team ${s.id} (${s.status}) goal rev ${s.goal.revision}: ${s.goal.objective}\n` +
          `Tasks ${s.tasks.filter((t) => t.status === "done").length}/${s.tasks.length} done; ` +
          `members ${s.members.filter((m) => m.status !== "left").length}` +
          stallBlock
        );
      }
      if (detail === "timeline") {
        const events = listEvents(resolved.teamId, 0, 60);
        const rendered = events.map((e) => {
          const fields = ["taskId", "status", "reason", "parked", "outcome"]
            .filter((key) => e.payload[key] !== undefined)
            .map((key) => `${key}=${String(e.payload[key])}`)
            .join(" ");
          return `- #${e.seq} ${new Date(e.at).toISOString()} ${e.kind} by ${e.agentId}${fields ? ` | ${fields}` : ""}`;
        });
        return `Team ${resolved.teamId} timeline (${events.length} events):\n${rendered.join("\n")}${stallBlock}`;
      }
      const board = `${fmtBoard(resolved.team, false)}${stallBlock}`;
      if (detail !== "full") return board;
      const events = listEvents(resolved.teamId, 0, 40);
      return `${board}\nRecent events:\n${events
        .map((e) => `- #${e.seq} ${e.kind} by ${e.agentId}`)
        .join("\n")}`;
    } catch (err: any) {
      return `Error: ${err?.message ?? String(err)}`;
    }
  },
};

export const teamMessageTool: Tool = {
  name: "team_message",
  description:
    "Post a non-blocking note/blocker/handoff/question to the team log. Never waits for a reply.",
  parameters: {
    type: "object",
    properties: {
      teamId: { type: "string" },
      to: { type: "string", description: "Agent id or 'broadcast' (default)." },
      kind: { type: "string", enum: MESSAGE_KINDS, description: "Default: note." },
      message: { type: "string", description: "Max 500 characters." },
    },
    required: ["message"],
  },
  async execute(args, cwd) {
    const workspace = callerWorkspace(cwd);
    const resolved = resolveTeamOrError(
      typeof args.teamId === "string" ? args.teamId : undefined,
      workspace
    );
    if (!resolved.team || !resolved.teamId) return `Error: ${resolved.error}`;
    const kind = (typeof args.kind === "string" ? args.kind : "note") as TeamMessageKind;
    if (!MESSAGE_KINDS.includes(kind)) return formatUnknownActionError(kind, MESSAGE_KINDS);
    ensureMember(resolved.teamId, resolved.team);
    const event = appendMessage(
      resolved.teamId,
      callerId(),
      kind,
      String(args.message ?? ""),
      typeof args.to === "string" && args.to.trim() ? args.to.trim() : "broadcast"
    );
    if (!event) return "Error: message is empty.";
    return `Posted #${event.seq} (${kind}). Non-blocking; peers read it with team_inbox.`;
  },
};

export const teamInboxTool: Tool = {
  name: "team_inbox",
  description: "Read team events newer than your cursor and advance it. Non-blocking.",
  parameters: {
    type: "object",
    properties: {
      teamId: { type: "string" },
      since: { type: "integer", description: "Override the stored cursor." },
      max: { type: "integer", description: "Max events (default 50, cap 200)." },
      all: { type: "boolean", description: "Include non-message events too." },
    },
    required: [],
  },
  async execute(args, cwd) {
    const workspace = callerWorkspace(cwd);
    const resolved = resolveTeamOrError(
      typeof args.teamId === "string" ? args.teamId : undefined,
      workspace
    );
    if (!resolved.team || !resolved.teamId) return `Error: ${resolved.error}`;
    const me = callerId();
    const cursor =
      typeof args.since === "number" ? args.since : getInboxCursor(resolved.teamId, me);
    const events = listEvents(resolved.teamId, cursor, typeof args.max === "number" ? args.max : 50);
    const relevant =
      args.all === true
        ? events
        : events.filter(
            (e) =>
              e.kind === "message" ||
              e.kind === "goal.updated" ||
              e.kind === "task.reclaimed" ||
              e.kind === "team.closed"
          );
    if (relevant.length === 0) return "No new team events.";
    const last = relevant[relevant.length - 1].seq;
    advanceInboxCursor(resolved.teamId, me, last);
    return relevant
      .map((e) => {
        const payload = e.payload as Record<string, unknown>;
        const body =
          typeof payload.message === "string"
            ? ` ${payload.message}`
            : payload.taskId
              ? ` ${String(payload.taskId)}`
              : "";
        return `#${e.seq} ${e.kind} ${e.agentId}${body}`;
      })
      .join("\n");
  },
};

export const teamLeaveTool: Tool = {
  name: "team_leave",
  description:
    "Leave the team and release every task you hold back to pending. Ephemeral workers must call this before finishing.",
  parameters: {
    type: "object",
    properties: {
      teamId: { type: "string" },
    },
    required: [],
  },
  async execute(args, cwd) {
    const workspace = callerWorkspace(cwd);
    const resolved = resolveTeamOrError(
      typeof args.teamId === "string" ? args.teamId : undefined,
      workspace
    );
    if (!resolved.teamId) return `Error: ${resolved.error}`;
    const released = leaveTeam(resolved.teamId, callerId());
    return released.length === 0
      ? `Left team ${resolved.teamId}. No held tasks.`
      : `Left team ${resolved.teamId}. Released: ${released.join(", ")}.`;
  },
};

export const teamCloseTool: Tool = {
  name: "team_close",
  description:
    "Close the team (lead only) after checking the shared goal's acceptance list. Board becomes read-only.",
  parameters: {
    type: "object",
    properties: {
      teamId: { type: "string" },
      outcome: { type: "string", enum: ["completed", "aborted"], description: "Default: completed." },
    },
    required: [],
  },
  async execute(args, cwd) {
    if (!isLead()) return "Error: only the lead closes the team.";
    const workspace = callerWorkspace(cwd);
    const resolved = resolveTeamOrError(
      typeof args.teamId === "string" ? args.teamId : undefined,
      workspace
    );
    if (!resolved.team || !resolved.teamId) return `Error: ${resolved.error}`;
    const open = resolved.team.tasks.filter((t) => !TERMINAL_TASK_STATUSES.has(t.status));
    const outcome = args.outcome === "aborted" ? "aborted" : "completed";
    if (outcome === "completed" && open.length > 0) {
      return (
        `Error: ${open.length} task(s) are still open (${open.map((t) => `${t.id}:${t.status}`).join(", ")}). ` +
        "Finish or cancel them, or close with outcome:'aborted'."
      );
    }
    const ok = closeTeam(resolved.teamId, callerId(), outcome);
    if (!ok) return "Error: team not found or already closed.";
    const unclaimed = resolved.team.tasks.filter((t) => CLAIMABLE_TASK_STATUSES.has(t.status)).length;
    return `Team ${resolved.teamId} closed (${outcome}). Unfinished non-terminal tasks: ${unclaimed}.`;
  },
};

async function executeTeamResume(args: any, cwd: string): Promise<string> {
  if (!isLead()) return "Error: only the lead resumes the team.";
  const workspace = callerWorkspace(cwd);
  const explicit = typeof args.teamId === "string" ? args.teamId.trim() : "";
  const teamId = resolvePausedTeamId(explicit || undefined, workspace, callerSessionId(), callerStickyTeamId());
  if (!teamId) return "Error: No paused team to resume.";
  const team = getTeamForWorkspace(teamId, workspace);
  if (!team) return `Error: Team "${teamId}" not found${workspace ? " for this workspace" : ""}.`;
  if (team.status === "open") return `Team ${teamId} is not paused (already open).`;
  if (team.status !== "paused") return `Error: Team "${teamId}" is closed.`;
  const ok = resumeTeam(teamId, callerId());
  if (!ok) return "Error: team not found or not paused.";
  return `Team ${teamId} resumed.`;
}

export const teamPauseTool: Tool = {
  name: "team_pause",
  description:
    "Pause the team board (lead only). Claims and leases are preserved; spawning, claiming and board mutations are rejected until team_resume.",
  parameters: {
    type: "object",
    properties: {
      teamId: { type: "string", description: "Optional; defaults to the active open team." },
    },
    required: [],
  },
  async execute(args, cwd) {
    if (!isLead()) return "Error: only the lead pauses the team.";
    const workspace = callerWorkspace(cwd);
    const explicit = typeof args.teamId === "string" ? args.teamId.trim() : "";
    const teamId = resolveActiveTeamId(explicit || undefined, workspace, callerSessionId(), callerStickyTeamId());
    if (!teamId) return "Error: No open team to pause. Create one with team_create(objective:'...') first.";
    const team = getTeamForWorkspace(teamId, workspace);
    if (!team) return `Error: Team "${teamId}" not found${workspace ? " for this workspace" : ""}.`;
    if (team.status === "paused") return `Team ${teamId} is already paused.`;
    if (team.status !== "open") return `Error: Team "${teamId}" is closed.`;
    const ok = pauseTeam(teamId, callerId());
    if (!ok) return "Error: team not found or not open.";
    return `Team ${teamId} paused. Workers keep their claims; resume with team_resume.`;
  },
};

export const teamResumeTool: Tool = {
  name: "team_resume",
  description:
    "Resume a paused team board (lead only), returning it to open so spawning and claiming work again.",
  parameters: {
    type: "object",
    properties: {
      teamId: { type: "string", description: "Optional; defaults to the paused team." },
    },
    required: [],
  },
  async execute(args, cwd) {
    return executeTeamResume(args, cwd);
  },
};

export const teamStartTool: Tool = {
  name: "team_start",
  description:
    "Start/resume a paused team board (lead only). Alias of team_resume: returns the board to open.",
  parameters: {
    type: "object",
    properties: {
      teamId: { type: "string", description: "Optional; defaults to the paused team." },
    },
    required: [],
  },
  async execute(args, cwd) {
    return executeTeamResume(args, cwd);
  },
};

export const teamTools: Tool[] = [
  teamCreateTool,
  teamGoalTool,
  teamTaskTool,
  teamStatusTool,
  teamMessageTool,
  teamInboxTool,
  teamLeaveTool,
  teamCloseTool,
  teamPauseTool,
  teamResumeTool,
  teamStartTool,
];

/**
 * Worker subset: everything a subagent may use. Lead-only tools (`team_create`,
 * `team_close`) are deliberately absent so a worker cannot reshape the team.
 */
export const teamWorkerTools: Tool[] = [
  teamGoalTool,
  teamTaskTool,
  teamStatusTool,
  teamMessageTool,
  teamInboxTool,
  teamLeaveTool,
];
