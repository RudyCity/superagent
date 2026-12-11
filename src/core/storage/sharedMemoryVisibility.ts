import { getNormalizedProjectPath } from "../tools/helpers.js";
import type { SharedMemoryEntry } from "../tools/sharedMemoryTools.js";

/**
 * The single shared-memory visibility rule (r-rewrite unification).
 *
 * Three readers used to disagree: the read tool and the HTTP layer
 * quarantined legacy project rows that lack a `projectPath`, while the
 * ContextBuilder prompt injector included them in every workspace. The
 * unified rule follows the quarantine precedent already encoded in
 * tests/memoryRoutes.test.ts ("Must not leak into all projects") and
 * tests/memoryRecallEvaluation.test.ts (legacy-ambiguous never returned):
 *
 * - `global` entries are visible from any project (unless scope-filtered
 *   to project/team-only reads).
 * - `project` entries are visible only from their canonical project path.
 * - `team` entries are visible only to members of the bound team
 *   (`activeTeamId` match) — this is the one scope subagents may write.
 * - Legacy project entries without a usable `projectPath` are invisible
 *   everywhere until explicitly migrated with a scope (the RMemory legacy
 *   mapping flow), never silently promoted to global.
 */
export function isSharedMemoryEntryVisible(
  entry: Pick<SharedMemoryEntry, "scope" | "projectPath" | "teamId"> | null | undefined,
  scope: "all" | "project" | "global" | "team",
  activeProjectPath: string,
  activeTeamId?: string,
): boolean {
  if (entry?.scope === "global") return scope !== "project" && scope !== "team";
  if (entry?.scope === "team") {
    return (scope === "all" || scope === "team") && !!activeTeamId && entry.teamId === activeTeamId;
  }
  if (scope === "global" || scope === "team" || entry?.scope !== "project") return false;
  if (typeof entry.projectPath !== "string" || !entry.projectPath) return false;
  try {
    return getNormalizedProjectPath(entry.projectPath) === getNormalizedProjectPath(activeProjectPath);
  } catch {
    return false;
  }
}
