/**
 * Typed contribution registry for plugins (M0).
 *
 * The registry is the single place where contribution name collisions are
 * resolved. Tools are resolved by precedence; commands are delegated to the
 * existing CommandRegistry by the host so built-ins always win.
 */

import type { Tool } from "../tools/types.js";
import type { PluginManifest, PluginRisk, PluginRunSpec, PluginTier } from "./manifest.js";

/** Higher precedence wins when two plugins contribute the same tool name. */
export const PLUGIN_PRECEDENCE = {
  bundled: 0,
  user: 1,
  project: 2,
} as const;

export interface PluginToolEntry {
  pluginId: string;
  dirName: string;
  dir: string;
  legacy: boolean;
  precedence: number;
  tool: Tool;
  tier: PluginTier;
  risk: PluginRisk;
  toolsets: string[];
  manifest: PluginManifest;
  run: PluginRunSpec;
  extraEnv?: Record<string, string>;
}

export interface PluginEventEntry {
  pluginId: string;
  dirName: string;
  dir: string;
  precedence: number;
  event: string;
  onTools: string[];
  canDeny: boolean;
  canPatch: boolean;
  timeoutMs: number;
  execOptions?: { restrictEnv?: boolean; envAllowlist?: string[] };
  run: PluginRunSpec;
  manifest: PluginManifest;
}

export interface RegistryDiagnostic {
  level: "warning" | "error";
  code: string;
  pluginId: string;
  contribution?: string;
  message: string;
}

export class PluginRegistry {
  private tools = new Map<string, PluginToolEntry>();
  private events: PluginEventEntry[] = [];
  private diagnostics: RegistryDiagnostic[] = [];

  reset(): void {
    this.tools.clear();
    this.events = [];
    this.diagnostics = [];
  }

  addDiagnostic(diagnostic: RegistryDiagnostic): void {
    this.diagnostics.push(diagnostic);
  }

  /**
   * Register a tool contribution.
   *
   * - Higher precedence shadows a lower-precedence entry (recorded, not silent).
   * - Equal precedence is a hard collision: both plugins are refused so the
   *   runtime never exposes two tools with the same name.
   */
  addTool(entry: PluginToolEntry): boolean {
    const name = entry.tool.name;
    const existing = this.tools.get(name);

    if (!existing) {
      this.tools.set(name, entry);
      return true;
    }

    if (existing.precedence === entry.precedence) {
      this.tools.delete(name);
      this.diagnostics.push({
        level: "error",
        code: "tool_collision",
        pluginId: entry.pluginId,
        contribution: name,
        message: `Tool name "${name}" is contributed by both "${existing.pluginId}" and "${entry.pluginId}" at the same precedence; both are refused`,
      });
      return false;
    }

    if (existing.precedence > entry.precedence) {
      this.diagnostics.push({
        level: "warning",
        code: "tool_shadowed",
        pluginId: entry.pluginId,
        contribution: name,
        message: `Tool "${name}" from "${entry.pluginId}" is shadowed by higher-precedence "${existing.pluginId}"`,
      });
      return false;
    }

    this.tools.set(name, entry);
    this.diagnostics.push({
      level: "warning",
      code: "tool_shadowed",
      pluginId: existing.pluginId,
      contribution: name,
      message: `Tool "${name}" from "${existing.pluginId}" is shadowed by higher-precedence "${entry.pluginId}"`,
    });
    return true;
  }

  addEvent(entry: PluginEventEntry): void {
    this.events.push(entry);
  }

  getToolEntries(): PluginToolEntry[] {
    return Array.from(this.tools.values());
  }

  getTool(name: string): PluginToolEntry | undefined {
    return this.tools.get(name);
  }

  /** Event entries in registration order; precedence desc, then plugin id. */
  getEventEntries(event?: string): PluginEventEntry[] {
    const entries = event ? this.events.filter((entry) => entry.event === event) : [...this.events];
    return entries.sort(
      (left, right) => right.precedence - left.precedence || left.pluginId.localeCompare(right.pluginId),
    );
  }

  getDiagnostics(): RegistryDiagnostic[] {
    return [...this.diagnostics];
  }
}
