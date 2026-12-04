/**
 * mcpOAuthAccessSetup.ts - Post-consent access setup for MCP tunnel OAuth mode.
 *
 * After the owner enters the one-time bootstrap code, the authorization flow
 * pauses on an access-setup page instead of returning to the client
 * immediately. This module owns:
 *
 * - the short-lived, single-use setup ticket that binds that page to exactly
 *   one pending authorization request WITHOUT consuming or replaying the
 *   bootstrap code, and
 * - the default provider that turns the operator's choices into persistent
 *   project grants plus *pending* native active-rule requests.
 *
 * SECURITY INVARIANTS:
 * - The ticket lives only in memory, is 192-bit, TTL-bound, single-use, and
 *   bound to one authorization request id. It carries no grant authority.
 * - Project grants are bound to the OAuth client id resolved from the pending
 *   authorization request, never from a form field, so the page cannot grant
 *   access to a different connection.
 * - Active rules are NOT written here. The native Tray remains the only writer
 *   of desktop-access-registry.json; this module only queues auditable pending
 *   requests that require attended approval in the native dialog.
 */

import crypto from "node:crypto";
import path from "node:path";
import {
  PROJECT_ACCESS_CAPABILITIES,
  type ProjectAccessCapability,
  type ProjectAccessIdentity,
} from "../project/projectAccessPolicy.js";
import { grantProjectAccessToIdentity } from "../project/projectAccessRequestStore.js";
import { getProject, listProjects } from "../project/projectRegistry.js";
import { createActiveFileAccessRequest } from "../desktopUi/activeFileAccessRequestStore.js";
import { readPermanentAccessRegistry } from "../desktopUi/permanentRegistryStore.js";

export const ACCESS_SETUP_TTL_MS = 10 * 60 * 1000;
export const ACCESS_SETUP_MAX_PENDING = 32;
/**
 * Bound on how many projects one authorization may touch.
 *
 * The registry is not capped (an operator can register dozens), so this must
 * stay comfortably above a realistic registry: "Select all" on a machine with
 * more projects than this limit used to fail with "Too many projects selected".
 */
export const ACCESS_SETUP_MAX_GRANTS = 256;
export const ACCESS_SETUP_MAX_RULE_ROOTS = 256;

/** Operator grant provenance recorded in the project access audit history. */
const ACCESS_SETUP_DECIDED_BY = "mcp-oauth-consent";

export interface PendingAccessSetup {
  ticket: string;
  requestId: string;
  clientId: string;
  /** SHA-256 of the verified bootstrap code; consumed only when the flow finishes. */
  bootstrapHash: string;
  connectionName?: string;
  createdAt: number;
}

export interface AccessSetupProject {
  projectId: string;
  name: string;
  type: string;
  target: string;
}

export interface ActiveRulesSummary {
  defaultEffect: "deny";
  ruleCount: number;
  /** Project roots that an existing allow rule already covers. */
  coveredRoots: string[];
}

export interface AccessSetupGrantInput {
  projectId: string;
  capabilities: string[];
}

export interface AccessSetupApplyInput {
  clientId: string;
  grants: AccessSetupGrantInput[];
  /** Project roots the operator wants queued as pending native rule requests. */
  ruleRoots: string[];
}

export interface AccessSetupApplyResult {
  grants: AccessSetupGrantInput[];
  ruleRequests: number;
}

export interface McpOAuthAccessSetupProvider {
  listProjects(): AccessSetupProject[];
  describeActiveRules(requestedRoots: string[]): ActiveRulesSummary;
  apply(input: AccessSetupApplyInput): AccessSetupApplyResult;
}

const pendingSetups = new Map<string, PendingAccessSetup>();

function pruneExpiredSetups(now: number): void {
  for (const [ticket, setup] of pendingSetups) {
    if (now - setup.createdAt > ACCESS_SETUP_TTL_MS) pendingSetups.delete(ticket);
  }
}

/** Creates the single live ticket for one pending authorization request. */
export function createAccessSetupTicket(
  input: { requestId: string; clientId: string; bootstrapHash: string; connectionName?: string },
  now = Date.now(),
): PendingAccessSetup {
  if (!input.requestId || !input.clientId || !/^[a-f0-9]{64}$/i.test(input.bootstrapHash)) {
    throw new Error("An access setup ticket requires a pending request, client id and bootstrap hash.");
  }
  pruneExpiredSetups(now);
  for (const [ticket, setup] of pendingSetups) {
    if (setup.requestId === input.requestId) pendingSetups.delete(ticket);
  }
  while (pendingSetups.size >= ACCESS_SETUP_MAX_PENDING) {
    const oldest = [...pendingSetups.values()].sort((a, b) => a.createdAt - b.createdAt)[0];
    if (!oldest) break;
    pendingSetups.delete(oldest.ticket);
  }
  const setup: PendingAccessSetup = {
    ticket: `setup_${crypto.randomBytes(24).toString("hex")}`,
    requestId: input.requestId,
    clientId: input.clientId,
    bootstrapHash: input.bootstrapHash.toLowerCase(),
    ...(input.connectionName ? { connectionName: input.connectionName } : {}),
    createdAt: now,
  };
  pendingSetups.set(setup.ticket, setup);
  return setup;
}

/** Reads a live ticket without consuming it; expired tickets are discarded. */
export function readAccessSetupTicket(ticket: string, now = Date.now()): PendingAccessSetup | null {
  if (!ticket || typeof ticket !== "string") return null;
  pruneExpiredSetups(now);
  return pendingSetups.get(ticket) ?? null;
}

/** Consumes a live ticket. A second call for the same ticket always returns null. */
export function consumeAccessSetupTicket(ticket: string, now = Date.now()): PendingAccessSetup | null {
  const setup = readAccessSetupTicket(ticket, now);
  if (!setup) return null;
  pendingSetups.delete(setup.ticket);
  return setup;
}

/** Test/lifecycle helper: drops every pending ticket. */
export function resetAccessSetupTickets(): void {
  pendingSetups.clear();
}

export function getAccessSetupTicketCount(): number {
  pruneExpiredSetups(Date.now());
  return pendingSetups.size;
}

function normalizeCapabilities(capabilities: unknown): ProjectAccessCapability[] {
  if (!Array.isArray(capabilities) || capabilities.length === 0) {
    throw new Error(`Select at least one capability: ${PROJECT_ACCESS_CAPABILITIES.join(", ")}.`);
  }
  const unique = [...new Set(capabilities.map(String))];
  const invalid = unique.filter(item => !(PROJECT_ACCESS_CAPABILITIES as readonly string[]).includes(item));
  if (invalid.length > 0) throw new Error(`Unsupported capability: ${invalid.join(", ")}.`);
  return unique.sort() as ProjectAccessCapability[];
}

/** Accepts only a normalized absolute local path that identifies a directory. */
function normalizeRuleRoot(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048 || trimmed.includes("\0")) return null;
  if (process.platform === "win32") {
    if (!/^[a-zA-Z]:\\/.test(trimmed) || trimmed.startsWith("\\\\")) return null;
    const normalized = path.win32.normalize(trimmed);
    if (path.win32.parse(normalized).root === normalized) return null;
    return normalized;
  }
  if (!trimmed.startsWith("/")) return null;
  const normalized = path.posix.normalize(trimmed);
  return normalized === "/" ? null : normalized;
}

function samePath(left: string, right: string): boolean {
  return process.platform === "win32"
    ? left.toLowerCase() === right.toLowerCase()
    : left === right;
}

function isCoveredBy(root: string, rulePath: string, recursive: boolean): boolean {
  const normalizedRoot = normalizeRuleRoot(root);
  const normalizedRule = normalizeRuleRoot(rulePath);
  if (!normalizedRoot || !normalizedRule) return false;
  if (samePath(normalizedRoot, normalizedRule)) return true;
  if (!recursive) return false;
  const separator = process.platform === "win32" ? "\\" : "/";
  const prefix = normalizedRule.endsWith(separator) ? normalizedRule : normalizedRule + separator;
  return process.platform === "win32"
    ? normalizedRoot.toLowerCase().startsWith(prefix.toLowerCase())
    : normalizedRoot.startsWith(prefix);
}

/**
 * Default provider backed by the existing project registry, project access
 * policy and pending active-rule queue. No new persistence is introduced.
 */
export function createDefaultAccessSetupProvider(): McpOAuthAccessSetupProvider {
  return {
    listProjects(): AccessSetupProject[] {
      return listProjects()
        .filter(project => project.enabled && (project.type === "local" || project.type === "chain"))
        .map(project => ({
          projectId: project.id,
          name: project.name,
          type: project.type,
          target: project.root || project.target || "",
        }))
        .filter(project => Boolean(project.target))
        .sort((a, b) => a.name.localeCompare(b.name));
    },

    describeActiveRules(requestedRoots: string[]): ActiveRulesSummary {
      const policy = readPermanentAccessRegistry();
      if (!policy) return { defaultEffect: "deny", ruleCount: 0, coveredRoots: [] };
      const allowRules = policy.rules.filter(rule => rule.kind === "file" && rule.effect === "allow");
      const coveredRoots = requestedRoots.filter(root =>
        allowRules.some(rule => rule.kind === "file" && isCoveredBy(root, rule.scope.path, rule.scope.recursive)));
      return { defaultEffect: "deny", ruleCount: policy.rules.length, coveredRoots };
    },

    apply(input: AccessSetupApplyInput): AccessSetupApplyResult {
      if (!input || typeof input.clientId !== "string" || !input.clientId.trim()) {
        throw new Error("Access setup requires the authenticated OAuth client id.");
      }
      if (!Array.isArray(input.grants) || input.grants.length > ACCESS_SETUP_MAX_GRANTS) {
        const count = Array.isArray(input.grants) ? input.grants.length : 0;
        throw new Error(`You selected ${count} projects; at most ${ACCESS_SETUP_MAX_GRANTS} can be granted in one authorization.`);
      }
      // Validate every selection before writing anything, so a bad project,
      // capability or queued root cannot leave a half-applied authorization.
      const requestedRoots = Array.isArray(input.ruleRoots) ? input.ruleRoots : [];
      if (requestedRoots.length > ACCESS_SETUP_MAX_RULE_ROOTS) {
        throw new Error(`You queued ${requestedRoots.length} rule roots; at most ${ACCESS_SETUP_MAX_RULE_ROOTS} are supported per authorization.`);
      }
      const prepared = input.grants.map(grant => {
        const project = getProject(grant.projectId);
        if (!project || !project.enabled) {
          throw new Error(`Project '${grant.projectId}' is not an enabled registered project.`);
        }
        return { projectId: project.id, capabilities: normalizeCapabilities(grant.capabilities) };
      });
      const duplicate = new Set<string>();
      for (const grant of prepared) {
        if (duplicate.has(grant.projectId)) throw new Error(`Project '${grant.projectId}' was selected twice.`);
        duplicate.add(grant.projectId);
      }

      // An OAuth principal is its client id; this is the exact identity the
      // pending request will authenticate as once the code is exchanged.
      const identity: ProjectAccessIdentity = { mode: "oauth", subject: input.clientId };
      const applied: AccessSetupGrantInput[] = [];
      for (const grant of prepared) {
        grantProjectAccessToIdentity(identity, grant.projectId, grant.capabilities, {
          decidedBy: ACCESS_SETUP_DECIDED_BY,
        });
        applied.push(grant);
      }

      let ruleRequests = 0;
      for (const root of requestedRoots) {
        const filePath = normalizeRuleRoot(root);
        if (!filePath) continue;
        try {
          createActiveFileAccessRequest(identity, {
            filePath,
            operations: ["read", "write"],
            recursive: true,
            reason: "Queued by the operator during MCP OAuth access setup.",
          });
          ruleRequests += 1;
        } catch {
          // A rejected root must never block or fail the authorization itself.
        }
      }
      return { grants: applied, ruleRequests };
    },
  };
}
