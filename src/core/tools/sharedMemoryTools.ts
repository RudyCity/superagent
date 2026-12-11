import path from "path";
import { Tool } from "./types.js";
import { getNormalizedProjectPath } from "./helpers.js";
import { isSharedMemoryEntryVisible } from "../storage/sharedMemoryVisibility.js";
import { listSharedEntries, saveSharedEntry } from "../storage/memoryRepo.js";

export interface SharedMemoryEntry {
  key: string;
  value: string;
  source: string;
  timestamp: number;
  scope?: "global" | "project" | "team";
  projectPath?: string;
  teamId?: string;
}

export const saveSharedMemoryTool: Tool = {
  name: "save_shared_memory",
  description: "Save a key finding, API change, or crucial codebase fact to shared memory so other parallel Superagents/Subagents can see it. Specify scope as 'project' (default, workspace-specific) or 'global' (universal preference) to optimize token usage.",
  parameters: {
    type: "object",
    properties: {
      key: {
        type: "string",
        description: "A short, descriptive identifier or title of the finding, e.g., 'auth-api-deprecated' or 'vitest-require-setup'",
      },
      value: {
        type: "string",
        description: "The detailed finding, codebase fact, or context to share",
      },
      scope: {
        type: "string",
        enum: ["project", "global", "team"],
        description: "Scope of the memory. 'project' (default) isolates memory to the current workspace. 'global' shares it universally across all projects. 'team' binds memory to the current agent's active team — the only scope subagents may write.",
      },
    },
    required: ["key", "value"],
  },
  async execute(args, cwd, signal) {
    void signal;
    const key = (args.key as string).trim();
    const value = (args.value as string).trim();
    const scope: "global" | "project" | "team" = args.scope === "global" ? "global" : args.scope === "team" ? "team" : "project";
    const projectPath = getNormalizedProjectPath(cwd || process.cwd());

    if (!key || !value) {
      return "Error: key and value cannot be empty.";
    }

    const { agentLocalStorage } = await import("../agent.js");
    const currentAgent = agentLocalStorage.getStore();

    // Tier guard: the primary (single) agent may write any scope. Subagents
    // may write ONLY team-scoped entries bound to their active team (provenance
    // kept via `source`), so one subagent cannot poison cross-session or
    // cross-project knowledge (audit M4/M5). Project/global writes by
    // subagents stay refused at runtime even if a custom toolset exposes
    // this tool.
    const activeTeamId = (currentAgent as any)?.teamId as string | undefined;
    if (currentAgent && currentAgent.tier !== "single" && scope !== "team") {
      return `Error: save_shared_memory is restricted to the primary agent tier for project/global scope. Current tier: ${currentAgent.tier}. Subagents may save with scope "team" inside their active team; otherwise return findings to the parent agent and let it decide what to persist.`;
    }
    if (scope === "team" && !activeTeamId) {
      return `Error: save_shared_memory with scope "team" requires an active team on the current agent. Join a team first, or have the primary agent persist the finding.`;
    }

    let source = "system";
    if (currentAgent) {
      source = currentAgent.tier === "subagent"
        ? (currentAgent.subagentType || "subagent")
        : currentAgent.tier;
    }

    try {
      // Persistence is MemoryRepo's job (SQLite memory_records, kind=shared):
      // same-key upsert within scope/binding, 7-day TTL + 30-entry prune,
      // transactional instead of the former spin-lock + tmp-rename file flow.
      // No RMemory shadow-sync anymore (Phase D-3): one store, no divergence.
      saveSharedEntry({
        key,
        value,
        source,
        timestamp: Date.now(),
        scope,
        projectPath: scope === "project" ? projectPath : undefined,
        teamId: scope === "team" ? activeTeamId : undefined,
      });
      return `Successfully saved memory "${key}" (${scope} scope) to shared memory cache.`;
    } catch (err: any) {
      return `Error saving memory: ${err.message}`;
    }
  }
};

export const readSharedMemoryTool: Tool = {
  name: "read_shared_memory",
  description: "Read shared memory entries. Returns entries matching the current project scope or global scope.",
  parameters: {
    type: "object",
    properties: {
      query: {
        type: "string",
        description: "Optional search query to filter memory keys or values.",
      },
      scope: {
        type: "string",
        enum: ["all", "project", "global", "team"],
        description: "Scope filter: 'project' (current workspace only), 'global' (global memories only), 'team' (current agent's active team only), or 'all' (default).",
      },
    },
  },
  async execute(args, cwd) {
    const filterScope = args.scope === "project" ? "project" : args.scope === "global" ? "global" : args.scope === "team" ? "team" : "all";
    const query = args.query ? String(args.query).trim().toLowerCase() : "";
    const activeProjectPath = getNormalizedProjectPath(cwd || process.cwd());
    let activeTeamId: string | undefined;
    try {
      const { agentLocalStorage } = await import("../agent.js");
      activeTeamId = (agentLocalStorage.getStore() as any)?.teamId;
    } catch {}

    try {
      const memories = listSharedEntries();
      if (memories.length === 0) {
        return "No shared memories found.";
      }

      const filtered = memories.filter(m => {
        // Single visibility rule (storage/sharedMemoryVisibility.ts):
        // global = cross-project, project = canonical path only,
        // team = bound team only, legacy rows without projectPath quarantined.
        if (!isSharedMemoryEntryVisible(m, filterScope, activeProjectPath, activeTeamId)) return false;

        // Query check
        if (query) {
          const matchKey = m.key.toLowerCase().includes(query);
          const matchVal = m.value.toLowerCase().includes(query);
          if (!matchKey && !matchVal) return false;
        }

        return true;
      });

      if (filtered.length === 0) {
        return "No shared memory entries matched your criteria.";
      }

      return filtered
        .map(m => {
          const scopeLabel = m.scope === "global" ? "[global]" : m.scope === "team" ? `[team:${m.teamId || "unknown"}]` : `[project:${m.projectPath ? path.basename(m.projectPath) : "local"}]`;
          const timeLabel = new Date(m.timestamp).toISOString();
          return `- ${scopeLabel} [${m.source}] ${m.key}: ${m.value} (${timeLabel})`;
        })
        .join("\n");
    } catch (err: any) {
      return `Error reading shared memory: ${err.message}`;
    }
  },
};
