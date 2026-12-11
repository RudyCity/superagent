import type { Tool } from "./types.js";
import {
  describeToolTool,
  extractToolNames,
  listToolsTool,
  runDescribeTool,
  runListTools,
  type DiscoveryDef,
} from "./toolDiscoveryTools.js";

const DISCOVERY_TOOL_NAMES = new Set(["list_tools", "describe_tool"]);

/**
 * Core file/search/shell, memory, and Chrome CDP/vision tools that are
 * always model-visible without a prior describe_tool call. Visibility
 * only — execution still passes the normal mode/permission gates, and
 * tools outside the authorized catalog never show.
 */
export const PRE_EXPOSED_TOOL_NAMES = new Set([
  "read",
  "read_document",
  "write_to_file",
  "replace_file_content",
  "multi_replace_file_content",
  "apply_patch",
  "ripgrep_search",
  "grep",
  "glob",
  "git_action",
  "run_command",
  "bash",
  "read_tool_archive",
  // Memory tools (RMemory + shared memory) — always visible so the model
  // can recall/save context without a discovery round-trip.
  "rmemory_archive_recovery",
  "rmemory_conversation_add",
  "rmemory_conversation_search",
  "rmemory_delete",
  "rmemory_export",
  "rmemory_inspect",
  "rmemory_migrate_legacy",
  "rmemory_read_cos",
  "rmemory_retention_review",
  "rmemory_retry",
  "rmemory_review",
  "rmemory_revise",
  "rmemory_save",
  "rmemory_search",
  "rmemory_status",
  "rmemory_suggest",
  "rmemory_task_summary",
  "rmemory_native",
  "rmemory_doctor",
  "rmemory_stats",
  "rmemory_consolidate",
  "save_shared_memory",
  "read_shared_memory",
  // Chrome CDP/vision tools — always visible so browser automation can
  // start without a discovery round-trip. control_isolated_cdp stays
  // catalog-gated: filterExtensionChatTools removes it outside
  // chrome-extension chat mode, so this entry only takes effect where
  // the tool is actually authorized.
  "control_chrome_cdp",
  "control_chrome_vision",
  "control_isolated_cdp",
]);

function getToolSignature(tool: Tool): string {
  // Discovery wrappers intentionally replace these two schemas. For other tools,
  // the current parameter schema is part of that tool's discovery identity.
  return JSON.stringify(
    DISCOVERY_TOOL_NAMES.has(tool.name)
      ? [tool.name, "<agent-discovery-wrapper>"]
      : [tool.name, tool.parameters],
  );
}

function toDiscoveryDefs(tools: Tool[]): DiscoveryDef[] {
  return tools.map(({ name, description, parameters }) => ({
    name,
    description,
    parameters,
  }));
}

/**
 * Keeps the tool registry authoritative while gradually exposing schemas to the
 * model. Discovery state belongs to one Agent instance, never to a global set.
 */
export class ToolDiscoveryState {
  private discoveredNames = new Set<string>();
  private catalogSignatures = new Map<string, string>();
  private authorizedNames = new Set<string>();

  private synchronizeCatalog(authorizedTools: Tool[]): void {
    const nextSignatures = new Map(authorizedTools.map((tool) => [tool.name, getToolSignature(tool)]));
    // A new unrelated tool must not hide tools the model already discovered.
    // Only a removed or schema-changed tool loses its discovery flag; new names
    // remain hidden until explicitly described from the current authorized catalog.
    for (const discoveredName of this.discoveredNames) {
      if (this.catalogSignatures.get(discoveredName) !== nextSignatures.get(discoveredName)) {
        this.discoveredNames.delete(discoveredName);
      }
    }
    this.catalogSignatures = nextSignatures;
    this.authorizedNames = new Set(nextSignatures.keys());
  }

  public reset(): void {
    this.discoveredNames.clear();
  }

  public hasDiscovered(name: string): boolean {
    return this.discoveredNames.has(name);
  }

  /** Names of tools successfully described in this session (still authorized). */
  public getDiscoveredNames(): string[] {
    return [...this.discoveredNames].filter((name) => this.authorizedNames.has(name));
  }

  /**
   * Return the model-visible tool list: discovery tools plus successfully
   * described tools that remain part of the agent's authorized catalog.
   */
  public getModelVisibleTools(authorizedTools: Tool[]): Tool[] {
    this.synchronizeCatalog(authorizedTools);
    const hasList = authorizedTools.some((tool) => tool.name === "list_tools");
    const hasDescribe = authorizedTools.some((tool) => tool.name === "describe_tool");

    // Respect explicitly supplied custom toolsets that do not opt into discovery.
    if (!hasList || !hasDescribe) return authorizedTools;

    return authorizedTools.filter(
      (tool) =>
        DISCOVERY_TOOL_NAMES.has(tool.name) ||
        PRE_EXPOSED_TOOL_NAMES.has(tool.name) ||
        this.discoveredNames.has(tool.name),
    );
  }

  /**
   * Bind list/describe execution to this agent's authorized catalog. Describing
   * a tool exposes its schema on the next model iteration; it grants no runtime
   * permission and never adds tools outside the catalog.
   */
  public wrapTools(
    authorizedTools: Tool[],
    unavailableMessage?: (name: string) => string | undefined,
  ): Tool[] {
    this.synchronizeCatalog(authorizedTools);
    const catalog = toDiscoveryDefs(authorizedTools);

    return authorizedTools.map((tool) => {
      if (tool.name === "list_tools") {
        return {
          ...listToolsTool,
          execute: async (args, _cwd, _signal) => runListTools(catalog, args),
        };
      }

      if (tool.name === "describe_tool") {
        return {
          ...describeToolTool,
          execute: async (args, _cwd, _signal) => {
            this.synchronizeCatalog(authorizedTools);
            // Re-describing an already-discovered tool whose schema is
            // unchanged must not burn a step returning the full schema again:
            // the model already has it in context and in the visible catalog.
            const requestedNames = extractToolNames(args);
            if (
              requestedNames.length > 0 &&
              requestedNames.every((name) => this.discoveredNames.has(name))
            ) {
              return JSON.stringify(
                requestedNames.map((name) => ({
                  name,
                  alreadyDescribed: true,
                  note: "Schema already described earlier this session and unchanged; the tool remains in the authorized catalog — call it directly.",
                })),
                null,
                2,
              );
            }
            const output = await runDescribeTool(catalog, args, {
              unavailableMessage,
            });

            try {
              const results = JSON.parse(output) as Array<{
                name?: unknown;
                error?: unknown;
              }>;
              for (const result of results) {
                if (
                  typeof result.name === "string" &&
                  !result.error &&
                  this.authorizedNames.has(result.name)
                ) {
                  this.discoveredNames.add(result.name);
                }
              }
            } catch {
              // An unexpected discovery result must not activate any tool.
            }

            return output;
          },
        };
      }

      return tool;
    });
  }
}
