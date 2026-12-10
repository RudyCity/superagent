/**
 * teamContext.ts — Flag gating, active-team resolution, and prompt snapshot
 * rendering for the Team Coordination Layer.
 *
 * Kept separate from teamTools.ts so that both the toolset assembly
 * (`src/core/agent.ts`) and the tools can share one source of truth without
 * importing tool definitions.
 */

import type { Tool } from "../tools/types.js";
import { getSettings } from "../config/jsonConfig.js";
import {
  DEFAULT_LEASE_MS,
  DEFAULT_MAX_ACTIVE_CLAIMS,
  MAX_LEASE_MS,
  MAX_MEMBERS_DEFAULT,
  type TeamState,
} from "./teamTypes.js";
import { listTeams } from "./teamStore.js";

/** Every tool that belongs to the team layer. Necessary for flag-based filtering. */
export const TEAM_TOOL_NAMES: ReadonlySet<string> = new Set([
  "team_create",
  "team_goal",
  "team_task",
  "team_status",
  "team_message",
  "team_inbox",
  "team_leave",
  "team_close",
]);

export function isTeamCoordinationEnabled(): boolean {
  try {
    return getSettings().teamCoordination === true;
  } catch {
    return false;
  }
}

export function getTeamLeaseMs(): number {
  const configured = getSettings().teamLeaseMs;
  const value = typeof configured === "number" && Number.isFinite(configured) ? configured : DEFAULT_LEASE_MS;
  return Math.min(Math.max(value, 30_000), MAX_LEASE_MS);
}

export function getTeamMaxMembers(): number {
  const configured = getSettings().teamMaxMembers;
  return typeof configured === "number" && Number.isFinite(configured) && configured > 0
    ? configured
    : MAX_MEMBERS_DEFAULT;
}

/**
 * Cap on simultaneously claimed tasks. It is a safety ceiling, not a tuning
 * knob: past this point SQLite write contention and unseen file-scope
 * collisions grow faster than throughput.
 */
export function getTeamMaxClaims(): number {
  return DEFAULT_MAX_ACTIVE_CLAIMS;
}

/**
 * Drop team tools when the layer is disabled. Applied after toolset assembly so
 * the model never sees a tool it cannot use.
 */
export function filterTeamTools(tools: Tool[], enabled: boolean = isTeamCoordinationEnabled()): Tool[] {
  if (enabled) return tools;
  return tools.filter((tool) => !TEAM_TOOL_NAMES.has(tool.name));
}

/**
 * Newest open team wins when the caller does not name one explicitly. When a
 * `workspace` is supplied the candidates follow `listTeams`' rule: matching
 * boards plus legacy NULL-workspace boards (profile-wide), so an old board
 * stays resolvable from any workspace.
 */
export function resolveActiveTeamId(explicit?: string, workspace?: string): string | undefined {
  if (explicit && explicit.trim()) return explicit.trim();
  try {
    const open = listTeams(workspace).filter((team) => team.status === "open");
    return open.length > 0 ? open[0].id : undefined;
  } catch {
    return undefined;
  }
}

const MAX_SNAPSHOT_CHARS = 1500;

/**
 * Render the shared goal and board for prompt injection. Capped so a large
 * board cannot crowd out the task itself.
 */
export function buildTeamSnapshot(state: TeamState, agentId?: string, taskId?: string): string {
  const total = state.tasks.length;
  const done = state.tasks.filter((t) => t.status === "done").length;
  const pending = state.tasks.filter((t) => t.status === "pending").length;
  const claimed = state.tasks.filter((t) => t.status === "claimed" || t.status === "in_progress").length;
  const lines: string[] = [
    "# TEAM CONTEXT",
    `Team: ${state.id}  Goal(rev ${state.goal.revision}): ${state.goal.objective}`,
  ];
  if (state.goal.acceptance.length > 0) {
    lines.push(`Acceptance: ${state.goal.acceptance.map((a) => `- ${a}`).join(" ")}`);
  }
  const own = taskId ? state.tasks.find((t) => t.id === taskId) : undefined;
  if (own) {
    lines.push(
      `Your task: ${own.id} | ${own.title} | status ${own.status}` +
        (own.fileScope.length > 0 ? ` | scope ${own.fileScope.join(", ")}` : "")
    );
  } else if (agentId) {
    const current = state.tasks.find((t) => t.assignee === agentId && t.status !== "done");
    if (current) {
      lines.push(`Your task: ${current.id} | ${current.title} | status ${current.status}`);
    }
  }
  const boardStatus = state.status === "paused" ? "PAUSED \u2014 resume with team_resume. " : state.status === "closed" ? "CLOSED. " : "";
  lines.push(`${boardStatus}Board: ${pending} pending, ${claimed} claimed, ${done}/${total} done`);
  const blockerCount = state.tasks.reduce((sum, t) => sum + t.blockers.length, 0);
  if (blockerCount > 0) lines.push(`Blockers on board: ${blockerCount}`);
  const text = lines.join("\n");
  return text.length > MAX_SNAPSHOT_CHARS ? `${text.slice(0, MAX_SNAPSHOT_CHARS - 3)}...` : text;
}
