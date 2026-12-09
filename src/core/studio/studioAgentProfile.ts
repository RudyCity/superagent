/**
 * Studio agent profile: a second, workspace-scoped assistant session that edits
 * the Canonical Studio project with a Studio-only prompt and toolset. It exists
 * so long Studio turns cannot occupy the general chat agent's queue.
 */

export const STUDIO_AGENT_PROFILE = "studio" as const;
export type StudioAgentProfile = typeof STUDIO_AGENT_PROFILE;

/** Studio sessions must be explicitly named so they can never adopt a normal chat. */
export const STUDIO_AGENT_SESSION_PREFIX = "studio-";
const STUDIO_SESSION_ID = /^studio-[A-Za-z0-9][A-Za-z0-9._:-]{6,120}$/;

export function resolveStudioAgentProfile(value: unknown): StudioAgentProfile | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toLowerCase();
  return normalized === STUDIO_AGENT_PROFILE ? STUDIO_AGENT_PROFILE : undefined;
}

export function isStudioAgentSessionId(value: unknown): boolean {
  return typeof value === "string" && STUDIO_SESSION_ID.test(value);
}

/** Shared guard for every entry point that can create a Studio agent session. */
export function validateStudioAgentSessionRequest(
  profile: StudioAgentProfile | undefined,
  sessionId: unknown
): string | null {
  if (!profile) return null;
  if (!isStudioAgentSessionId(sessionId)) {
    return `A Studio agent session requires a sessionId starting with '${STUDIO_AGENT_SESSION_PREFIX}'.`;
  }
  return null;
}
