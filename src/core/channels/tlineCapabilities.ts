/**
 * Authenticated T-Line / SuperAgent capability contract.
 * Declares runtime registry names separately from HTTP actions: listing a slash
 * command NEVER implies it can execute through the desktop bridge.
 */
import { registry } from "../commands/index.js";
import { TLINE_INSPECTION_ACTIONS } from "./tlineInspection.js";
import { describeVisualContentCapabilities } from "../content/visualBlocks.js";
import { describeConversationCapabilities } from "../surfaces/capabilities.js";

export const TLINE_CAPABILITY_CONTRACT_VERSION = 1 as const;
export const TLINE_HTTP_ACTIONS = [
  { id: "daemon.status", method: "GET", path: "/api/daemon/status", access: "read" },
  { id: "gateway.status", method: "GET", path: "/api/gateway/status", access: "read" },
  { id: "studio.status", method: "GET", path: "/api/motion", access: "read" },
  { id: "studio.projects", method: "GET", path: "/api/motion/projects", access: "read" },
  { id: "studio.bundle", method: "POST", path: "/api/motion/projects/:id/bundle", access: "workspace-operator" },
  // Read-only team board. Appended, never reordered: a client that does not
  // know this id ignores it and keeps the panel hidden.
  { id: "team_state", method: "GET", path: "/api/team/state", access: "read" },
] as const;

export const TLINE_STREAM_ACTIONS = [
  { id: "tasks.events", method: "GET", path: "/api/tline/tasks/events", access: "read", transport: "sse" },
  { id: "studio.events", method: "GET", path: "/api/motion/events", access: "read", transport: "sse" },
] as const;

export const TLINE_OPERATOR_ACTIONS = [
  { id: "tasks.cancel.prepare", method: "POST", path: "/api/tline/tasks/cancel/prepare", access: "workspace-operator" },
  { id: "tasks.cancel.confirm", method: "POST", path: "/api/tline/tasks/cancel/confirm", access: "workspace-operator" },
] as const;

export const TLINE_RETRY_ACTIONS = [
  { id: "tasks.retry.prepare", method: "POST", path: "/api/tline/tasks/retry/prepare", access: "creator-confirmed" },
  { id: "tasks.retry.confirm", method: "POST", path: "/api/tline/tasks/retry/confirm", access: "creator-confirmed" },
] as const;

export function buildTlineCapabilityManifest(version: string) {
  const commands = registry.getAll()
    .map((c) => ({
      name: c.name,
      aliases: [...(c.aliases || [])].filter((a) => /^[a-z][a-z0-9-]*$/.test(a)),
      description: c.description,
      desktopExecution: "cli-only" as const,
    }))
    .filter((c) => /^[a-z][a-z0-9-]*$/.test(c.name))
    .sort((a, b) => a.name.localeCompare(b.name));
  // `schemaVersion` is the contract generation, not the action count. Appending
  // a known-safe read action is additive and needs no bump: a client that does
  // not know `team_state` ignores the unknown id and keeps working.
  return {
    schemaVersion: TLINE_CAPABILITY_CONTRACT_VERSION,
    server: "superagent",
    version,
    commands,
    // Additive: an older desktop ignores this object and keeps parsing fences itself.
    render: describeVisualContentCapabilities(),
    // Same conversation descriptor `/api/init` and MCP `initialize` advertise.
    capabilities: describeConversationCapabilities(),
    httpActions: [...TLINE_HTTP_ACTIONS, ...TLINE_INSPECTION_ACTIONS, ...TLINE_STREAM_ACTIONS,
      ...(process.env.SUPERAGENT_TLINE_WORKSPACE_CANCEL === "1" ? TLINE_OPERATOR_ACTIONS : []),
      ...(process.env.SUPERAGENT_TLINE_TASK_RETRY === "1" ? TLINE_RETRY_ACTIONS : [])],
    note: "Command names describe the CLI registry; HTTP actions are independently allowlisted. No general shell or arbitrary slash executor is exposed.",
  };
}
