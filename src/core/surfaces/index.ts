/**
 * Surface profile index (P2).
 *
 * Resolves a host surface from its transport mode and states which prompt
 * authority, toolset and delivery it uses. The prompt/toolset *content* stays
 * owned by the modules that already define it, so this descriptor is
 * structural and cannot drift into a second copy of the rules.
 */
import { describeConversationCapabilities, type ConversationCapabilities } from "./capabilities.js";

export * from "./capabilities.js";

export type HostSurface = "tline" | "chrome" | "cli" | "mcp" | "studio";

export interface HostSurfaceProfile {
  surface: HostSurface;
  /** `dedicated` means the surface ships its own system prompt. */
  promptAuthority: "dedicated" | "default";
  toolset: "extension" | "core" | "studio" | "none";
  delivery: "sse" | "in-process" | "tools-only";
  activeModeOverride?: "implement";
  capabilities: ConversationCapabilities;
}

/** Map a transport client mode (plus an optional editor profile) to a surface. */
export function resolveHostSurface(clientMode?: string | null, agentProfile?: string | null): HostSurface {
  if (agentProfile === "studio") return "studio";
  const mode = typeof clientMode === "string" ? clientMode.toLowerCase() : "";
  if (mode.includes("chrome") || mode.includes("extension")) return "chrome";
  if (mode === "cli" || mode.includes("cli")) return "cli";
  if (mode === "mcp") return "mcp";
  return "tline";
}

export function describeHostSurfaceProfile(surface: HostSurface): HostSurfaceProfile {
  const capabilities = describeConversationCapabilities();
  switch (surface) {
    case "chrome":
      return { surface, promptAuthority: "dedicated", toolset: "extension", delivery: "sse", capabilities };
    case "studio":
      return {
        surface, promptAuthority: "dedicated", toolset: "studio", delivery: "sse",
        activeModeOverride: "implement", capabilities,
      };
    case "cli":
      return { surface, promptAuthority: "default", toolset: "core", delivery: "in-process", capabilities };
    case "mcp":
      return { surface, promptAuthority: "default", toolset: "none", delivery: "tools-only", capabilities };
    case "tline":
    default:
      return { surface: "tline", promptAuthority: "default", toolset: "core", delivery: "sse", capabilities };
  }
}

/** Resolve a profile directly from the request's client mode and profile. */
export function describeClientSurface(clientMode?: string | null, agentProfile?: string | null): HostSurfaceProfile {
  return describeHostSurfaceProfile(resolveHostSurface(clientMode, agentProfile));
}
