import { Tool } from "./types.js";
import { agentLocalStorage } from "../agentLocalStorage.js";

/**
 * `request_parent_approval` — subagent-only channel to ask the parent agent
 * for explicit, bounded grants (extra paths / tools / shell prefixes) when
 * the immutable delegated fileScope or the role toolset blocks the task.
 *
 * The primary execution path is intercepted in ToolExecutor (same precedent
 * as `ask_question`) so grants can be applied to the agent's session fields.
 * This `execute` is the fallback for any other dispatch path and resolves
 * the current agent from execution-scoped storage; without an agent context
 * it denies (fail-closed).
 */
export const requestParentApprovalTool: Tool = {
  name: "request_parent_approval",
  description:
    "Subagents only: ask the parent agent for approval when a call is blocked by delegated fileScope or a needed tool is missing from your toolset. " +
    "Provide a concrete reason, the exact requestedPaths / requestedTools / requestedShellPatterns, and an honest riskTier. " +
    "The parent may approve fully, partially (subset), or deny. Max 3 requests per subagent; identical repeats are deduped. " +
    "Never request paths outside the workspace, .env/secret or model-config files, root-recursive wildcards, or shell patterns with metacharacters. " +
    "After approval, retry your original blocked call yourself. On denied/timeout, report the block in your final report — do not retry blindly or spam requests.",
  parameters: {
    type: "object",
    properties: {
      reason: {
        type: "string",
        description:
          "Why this access is needed to complete the assigned task (required; recorded in the audit log).",
      },
      requestedPaths: {
        type: "array",
        items: { type: "string" },
        description:
          "Exact workspace-relative paths or scope patterns to additionally access (e.g. ['package.json']). No outside-workspace paths, .env/model-config targets, or root-recursive '**' wildcards.",
      },
      requestedTools: {
        type: "array",
        items: { type: "string" },
        description:
          "Exact tool names to enable for this session (e.g. ['run_command']). Orchestration, lifecycle, and memory-write tools can never be granted.",
      },
      requestedShellPatterns: {
        type: "array",
        items: { type: "string" },
        description:
          "Exact shell command prefixes to allow (e.g. ['nvidia-smi --query-gpu', 'git ls-files']). No shell metacharacters ($(), backticks, ;, |, >, encoded commands).",
      },
      riskTier: {
        type: "string",
        enum: ["read", "shell", "write"],
        description:
          "Honest risk tier of the requested access: 'read' = inspection only, 'shell' = running commands, 'write' = modifying files. Mismatched tools are stripped.",
      },
    },
    required: ["reason", "riskTier"],
  },
  async execute(args, _cwd, signal) {
    const denied = (message: string) =>
      JSON.stringify({
        decision: "denied",
        grantedPaths: [],
        grantedTools: [],
        grantedShellPatterns: [],
        requestId: "par_unavailable",
        message,
      });
    const agent = agentLocalStorage.getStore() as unknown as Record<string, unknown> | undefined;
    if (!agent) {
      return denied("No parent approval channel is connected for this execution context; DENIED (fail-closed).");
    }
    const { handleParentApprovalRequest } = await import("../agent/parentApproval.js");
    const decision = await handleParentApprovalRequest(
      agent as Parameters<typeof handleParentApprovalRequest>[0],
      args,
      signal
    );
    return JSON.stringify(decision);
  },
};
