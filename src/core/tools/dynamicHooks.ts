/**
 * Legacy compatibility facade for the internal-hooks API (M0).
 *
 * Every export here is preserved for existing call sites and tests
 * (`/ih` command, HTTP routes, event hooks in permissions.ts and
 * slash-commands.ts, process-supervisor tests). The implementation now lives
 * in `src/core/plugins/`.
 */

import type { Tool } from "./types.js";
import { pluginHost, type HookMetadata } from "../plugins/host.js";

export { executeHookCommand } from "../plugins/runtime.js";
export { getActiveHooksForProject, saveActiveHooksForProject } from "../plugins/host.js";
export type { HookMetadata };

/** Fresh disk scan of discoverable plugins/hooks (no registration side effects). */
export function getAvailableHooks(): HookMetadata[] {
  return pluginHost.scanAvailable();
}

/**
 * Reload contributions and return the tools that should be exposed.
 * Preserved for callers and tests that expect a single synchronous entry point.
 */
export function loadDynamicHooks(): Tool[] {
  pluginHost.reload();
  return pluginHost.getToolEntries().map((entry) => entry.tool);
}

/**
 * Fire an event hook. Returns `undefined` because hook output is logged, not
 * consumed, in M0. Decision-capable events land in M2 behind an opt-in flag.
 */
export async function runEventHooks(
  event: "pre_tool" | "post_tool" | "pre_command" | "post_command",
  contextData: unknown,
): Promise<void> {
  await pluginHost.runEvent(event, contextData);
}

/**
 * Decision-capable variant used by the tool executor. Returns `denied` when a
 * plugin with `canDeny` vetoes the call, plus an optional argument patch.
 */
export async function runEventDecision(
  event: string,
  contextData: unknown,
): Promise<{ denied: boolean; reason?: string; patch?: Record<string, unknown>; pluginId?: string } | undefined> {
  return pluginHost.runEventDecision(event, contextData);
}
