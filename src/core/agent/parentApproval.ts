/**
 * Subagent -> parent approval channel (`request_parent_approval`).
 *
 * A delegated subagent blocked by its immutable `fileScope` or missing a tool
 * may synchronously ask its parent agent for explicit, bounded grants: extra
 * paths, extra tools, and/or exact shell-command prefixes. The parent decides
 * (full / partial / deny); the child-side handler below re-sanitizes every
 * decision before applying it, so a buggy or compromised parent callback can
 * never widen access beyond what was validly requested in the first place.
 *
 * Design decisions (explicit):
 *  - Synchronous blocking ask with a 120s timeout (configurable per agent).
 *    Timeout, abort, missing callback, or a thrown handler are all DENIED.
 *  - No conversation queue: the callback is an immediate prompt on the parent
 *    side, so `parentWaiting: true` (inline spawn) and background spawns both
 *    resolve through the same prompt; a busy background parent simply lets the
 *    request time out instead of auto-approving.
 *  - Manual retry + continuation guard: approval only records grants on the
 *    child; the executor never fabricates a retry tool call the model did not
 *    make. But a fresh approval arms `pendingParentApprovalContinuation`, and
 *    if the subagent then tries to end its turn text-only instead of using
 *    the granted access, the agent loop nudges it back into the work
 *    (bounded, 2x) — approved access must not strand the task behind it.
 *  - Grants live in separate agent fields (`grantedFileScope` /
 *    `grantedTools` / `grantedShellPatterns`) for this session only. The
 *    immutable spawn `fileScope` is never mutated, and grants are not
 *    inherited by the subagent's own children.
 *  - At most 3 forwarded requests per subagent; identical requests are deduped
 *    against the cached decision without re-asking the parent.
 */
import {
  canonicalizeTarget,
  validateShellCommandString,
  SHELL_TOOL_NAMES,
} from "./fileScopeGuard.js";
import {
  MODIFYING_TOOLS,
  isFullYoloMode,
  isModelConfigAccess,
  isYoloMode,
} from "../permissions.js";
import { findScopeConflict, type ScopeOccupancy } from "../team/teamScopeLock.js";

export const REQUEST_PARENT_APPROVAL_TOOL_NAME = "request_parent_approval";
export const PARENT_APPROVAL_TIMEOUT_MS = 120_000;
export const PARENT_APPROVAL_MAX_REQUESTS = 3;
/**
 * How many times the agent loop may force-continue a subagent that tries to
 * stop text-only right after a parent approval granted it new access. The
 * approval already unlocked the blocked work; ending the turn there would
 * strand that work (the exact waste this channel exists to prevent).
 */
export const PARENT_APPROVAL_CONTINUATION_NUDGES = 2;

export interface PendingParentApprovalContinuation {
  requestId: string;
  grantedPaths: string[];
  grantedTools: string[];
  grantedShellPatterns: string[];
  nudgesLeft: number;
}

export function buildParentApprovalContinuationMessage(
  pending: Pick<PendingParentApprovalContinuation, "requestId" | "grantedPaths" | "grantedTools" | "grantedShellPatterns">
): string {
  return (
    `[SYS] Parent approval ${pending.requestId} was granted (paths=[${pending.grantedPaths.join(", ")}] ` +
    `tools=[${pending.grantedTools.join(", ")}] shellPatterns=[${pending.grantedShellPatterns.join(", ")}]) so the access that blocked you is now open. ` +
    `Continue your assigned task NOW in this same turn: retry the original blocked call yourself, then finish the remaining work and report once at the end. ` +
    `Do not stop here and do not report blocked solely because of the earlier denial — that block no longer exists.`
  );
}

export type ParentApprovalRiskTier = "read" | "shell" | "write";
export type ParentApprovalDecisionKind = "approved" | "denied" | "timeout";

export interface ParentApprovalRequest {
  requestId: string;
  /** Subagent instance id (board identity) when known. */
  subagentId?: string;
  agentId?: string;
  role?: string;
  typeName?: string;
  delegationDepth: number;
  /** Human-readable origin: type/role plus the spawn prompt's first line. */
  taskOrigin?: string;
  teamId?: string;
  taskId?: string;
  reason: string;
  requestedPaths: string[];
  requestedTools: string[];
  requestedShellPatterns: string[];
  riskTier: ParentApprovalRiskTier;
  /** True when the parent spawned this subagent inline and is waiting on it. */
  parentWaiting?: boolean;
  workspaceRoot: string;
}

export interface ParentApprovalDecision {
  decision: "approved" | "denied";
  grantedPaths?: string[];
  grantedTools?: string[];
  grantedShellPatterns?: string[];
  reason?: string;
}

export type ParentApprovalHandler = (
  request: ParentApprovalRequest,
  signal?: AbortSignal
) => Promise<ParentApprovalDecision>;

export interface ParentApprovalToolResult {
  decision: ParentApprovalDecisionKind;
  grantedPaths: string[];
  grantedTools: string[];
  grantedShellPatterns: string[];
  requestId: string;
  message?: string;
}

/** Structural view of the agents this module operates on (real `Agent` or test doubles). */
export interface ParentApprovalAgentLike {
  tier?: string;
  delegationDepth?: number;
  subagentType?: string;
  agentId?: string;
  teamId?: string;
  fileScope?: readonly string[];
  grantedFileScope?: readonly string[];
  grantedTools?: string[];
  grantedShellPatterns?: string[];
  onParentApprovalRequest?: ParentApprovalHandler;
  parentApprovalTimeoutMs?: number;
  parentApprovalRequestCount?: number;
  parentApprovalDecisionCache?: Map<string, ParentApprovalToolResult>;
  pendingParentApprovalContinuation?: PendingParentApprovalContinuation | null;
  workingDirectory?: string;
  worktreePath?: string | null;
  invalidateActiveToolsCache?: () => void;
  writeToLogFile?: (level: string, message: string) => void;
  emitViolation?: (...args: unknown[]) => void;
}

/**
 * Tools a parent grant must never enable for a subagent: orchestration and
 * escalation channels (a subagent must not approve for itself, siblings, or
 * its parent), shared-runtime lifecycle, long-term memory writes, and this
 * approval tool itself. Mirrors the `full`-toolset exclusion set on purpose.
 */
export const PARENT_APPROVAL_FORBIDDEN_TOOLS: ReadonlySet<string> = new Set([
  "invoke_subagent",
  "manage_subagents",
  "define_subagent",
  "send_message",
  "switch_mode",
  "synthesize_skill",
  "team_create",
  "team_close",
  "manage_core",
  "manage_mcp",
  "rmemory_save",
  "rmemory_conversation_add",
  "save_shared_memory",
  "rmemory_revise",
  "rmemory_review",
  "rmemory_retention_review",
  "rmemory_task_summary",
  "superagent_tool_execute",
  REQUEST_PARENT_APPROVAL_TOOL_NAME,
]);

const MODIFYING_TOOL_SET = new Set<string>(MODIFYING_TOOLS);
const MAX_ITEMS_PER_FIELD = 20;

function makeRequestId(): string {
  return `par_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

function asStringArray(value: unknown, maxLength: number): string[] {
  const raw: unknown[] = Array.isArray(value)
    ? value
    : typeof value === "string"
      ? [value]
      : [];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed || trimmed.length > maxLength) continue;
    if (!out.includes(trimmed)) out.push(trimmed);
    if (out.length >= MAX_ITEMS_PER_FIELD) break;
  }
  return out;
}

function cleanSlashes(p: string): string {
  return p.replace(/\\/g, "/");
}

/** Literal (non-wildcard) prefix path of a scope pattern, resolved in the workspace. */
function literalPrefixResolved(pattern: string, workspaceRoot: string): string {
  const norm = cleanSlashes(pattern).trim();
  const segments = norm.split("/");
  const literalSegments: string[] = [];
  for (const segment of segments) {
    if (segment.includes("*") || segment.includes("?")) break;
    if (segment) literalSegments.push(segment);
  }
  const literal = literalSegments.join("/") || ".";
  return canonicalizeTarget(literal, workspaceRoot).canonicalResolved;
}

function isPathWithinWorkspace(pattern: string, workspaceRoot: string): boolean {
  const root = canonicalizeTarget(".", workspaceRoot).canonicalResolved;
  const literal = literalPrefixResolved(pattern, workspaceRoot).replace(/\/+$/, "");
  const rootTrimmed = root.replace(/\/+$/, "");
  return literal === rootTrimmed || literal.startsWith(`${rootTrimmed}/`);
}

function isRootRecursivePattern(pattern: string): boolean {
  const norm = cleanSlashes(pattern).trim().replace(/^\.\//, "");
  return norm === "**" || norm.startsWith("**/");
}

function isSensitiveRequestedPath(pattern: string, workspaceRoot: string): boolean {
  const norm = cleanSlashes(pattern).toLowerCase();
  const segments = norm.split("/").filter(Boolean);
  for (const segment of segments) {
    if (
      segment === ".env" ||
      segment.startsWith(".env.") ||
      segment.startsWith(".env_") ||
      segment.startsWith(".env-") ||
      segment.endsWith(".env")
    ) {
      return true;
    }
  }
  if (norm.includes("model-config.json")) return true;
  try {
    return isModelConfigAccess({ name: "read", args: { filePaths: [pattern] } }, workspaceRoot);
  } catch {
    return false;
  }
}

function isSensitiveShellPattern(pattern: string, workspaceRoot: string): boolean {
  const norm = cleanSlashes(pattern).toLowerCase();
  if (/(^|[\s"'/\\])\.env([._\-][^\s"'/\\]*)?($|[\s"'/\\])/.test(norm)) return true;
  if (norm.includes("model-config.json")) return true;
  try {
    return isModelConfigAccess(
      { name: "run_command", args: { command: pattern } },
      workspaceRoot
    );
  } catch {
    return false;
  }
}

const SHELL_METACHAR_PATTERN = /[;&|`$<>\r\n]|\$\(/;

function filterRequestedPaths(
  requested: string[],
  workspaceRoot: string,
  stripped: string[]
): string[] {
  const valid: string[] = [];
  for (const p of requested) {
    if (isRootRecursivePattern(p)) {
      stripped.push(`path "${p}" (root-recursive wildcard)`);
      continue;
    }
    if (!isPathWithinWorkspace(p, workspaceRoot)) {
      stripped.push(`path "${p}" (outside workspace root)`);
      continue;
    }
    if (isSensitiveRequestedPath(p, workspaceRoot)) {
      stripped.push(`path "${p}" (sensitive .env/model-config target)`);
      continue;
    }
    valid.push(p);
  }
  return valid;
}

let toolRegistryPromise: Promise<{ getToolByName: (name: string) => { name: string } | undefined } | null> | null = null;

async function resolveRegisteredToolName(name: string): Promise<string | null> {
  const lower = name.toLowerCase();
  if (PARENT_APPROVAL_FORBIDDEN_TOOLS.has(lower)) return null;
  try {
    toolRegistryPromise ??= import("../tools/index.js").then(
      (m) => m as unknown as { getToolByName: (name: string) => { name: string } | undefined },
      () => null
    );
    const registry = await toolRegistryPromise;
    if (!registry) return name;
    const tool = registry.getToolByName(name);
    return tool ? tool.name : null;
  } catch {
    return name;
  }
}

async function filterRequestedTools(
  requested: string[],
  riskTier: ParentApprovalRiskTier,
  stripped: string[]
): Promise<string[]> {
  const valid: string[] = [];
  for (const name of requested) {
    const canonical = await resolveRegisteredToolName(name);
    if (!canonical) {
      stripped.push(`tool "${name}" (unknown or never grantable)`);
      continue;
    }
    if (PARENT_APPROVAL_FORBIDDEN_TOOLS.has(canonical.toLowerCase())) {
      stripped.push(`tool "${name}" (never grantable)`);
      continue;
    }
    // Honest-tier guard: a "read" request cannot smuggle write/shell tools,
    // and a "shell" request cannot smuggle file-modifying tools.
    if (riskTier === "read" && (MODIFYING_TOOL_SET.has(canonical) || SHELL_TOOL_NAMES.has(canonical))) {
      stripped.push(`tool "${name}" (inconsistent with declared riskTier "read")`);
      continue;
    }
    if (riskTier === "shell" && MODIFYING_TOOL_SET.has(canonical)) {
      stripped.push(`tool "${name}" (inconsistent with declared riskTier "shell")`);
      continue;
    }
    if (!valid.includes(canonical)) valid.push(canonical);
  }
  return valid;
}

function filterRequestedShellPatterns(
  requested: string[],
  workspaceRoot: string,
  scopeForValidation: readonly string[],
  stripped: string[]
): string[] {
  const valid: string[] = [];
  for (const pattern of requested) {
    if (pattern.length > 256 || SHELL_METACHAR_PATTERN.test(pattern)) {
      stripped.push(`shell pattern "${pattern}" (shell metacharacters are never grantable)`);
      continue;
    }
    if (isSensitiveShellPattern(pattern, workspaceRoot)) {
      stripped.push(`shell pattern "${pattern}" (sensitive .env/model-config target)`);
      continue;
    }
    // The pattern itself must survive the same string validation every
    // granted command faces at execution time.
    const check = validateShellCommandString(pattern, workspaceRoot, scopeForValidation, workspaceRoot);
    if (!check.allowed) {
      stripped.push(`shell pattern "${pattern}" (${check.reason ?? "fails shell validation"})`);
      continue;
    }
    valid.push(pattern);
  }
  return valid;
}

async function auditParentApproval(
  agent: ParentApprovalAgentLike,
  message: string,
  meta: Record<string, unknown>
): Promise<void> {
  try {
    if (typeof agent.writeToLogFile === "function") {
      agent.writeToLogFile("PARENT_APPROVAL", message);
    }
  } catch {}
  try {
    const { appendToolsErrorLog } = await import("../tools/state.js");
    appendToolsErrorLog(
      agent.tier ?? "subagent",
      agent.delegationDepth ?? 0,
      REQUEST_PARENT_APPROVAL_TOOL_NAME,
      message,
      meta
    );
  } catch {}
}

function deniedResult(requestId: string, message: string): ParentApprovalToolResult {
  return {
    decision: "denied",
    grantedPaths: [],
    grantedTools: [],
    grantedShellPatterns: [],
    requestId,
    message,
  };
}

/**
 * Child-side entry point: validate the request, ask the parent callback,
 * sanitize the decision against the valid requested items, apply grants to
 * the agent's separate grant fields, audit everything, and return the
 * tool result for the subagent. Fail-closed on every error path.
 */
export async function handleParentApprovalRequest(
  agent: ParentApprovalAgentLike,
  rawArgs: Record<string, unknown>,
  signal?: AbortSignal
): Promise<ParentApprovalToolResult> {
  const workspaceRoot = agent.worktreePath || agent.workingDirectory || process.cwd();
  const requestId = makeRequestId();
  const finish = async (result: ParentApprovalToolResult, auditMeta?: Record<string, unknown>) => {
    await auditParentApproval(
      agent,
      `request ${result.requestId}: decision=${result.decision}` +
        (result.message ? ` — ${result.message}` : ""),
      { requestId: result.requestId, decision: result.decision, ...auditMeta }
    );
    return result;
  };

  const depth = agent.delegationDepth ?? 0;
  const isDelegated = depth > 0 || agent.tier === "subagent";
  if (!isDelegated) {
    return finish(
      deniedResult(
        requestId,
        "request_parent_approval is only available to subagents with a parent agent; the main agent cannot use it."
      )
    );
  }
  if (typeof agent.onParentApprovalRequest !== "function") {
    return finish(
      deniedResult(
        requestId,
        "No parent approval channel is connected for this subagent (headless or unsupervised spawn); the blocked operation stays blocked. Report the block in your final report."
      )
    );
  }
  if (signal?.aborted) {
    return finish(deniedResult(requestId, "Request aborted before it was sent to the parent."));
  }

  const reason = typeof rawArgs.reason === "string" ? rawArgs.reason.trim().slice(0, 2000) : "";
  if (!reason) {
    return finish(
      deniedResult(requestId, "A non-empty `reason` is required for every parent approval request (audit trail).")
    );
  }
  const riskTierRaw = rawArgs.riskTier;
  if (riskTierRaw !== "read" && riskTierRaw !== "shell" && riskTierRaw !== "write") {
    return finish(
      deniedResult(requestId, 'A truthful `riskTier` ("read" | "shell" | "write") is required for every parent approval request.')
    );
  }
  const riskTier = riskTierRaw;

  const stripped: string[] = [];
  const requestedPaths = filterRequestedPaths(asStringArray(rawArgs.requestedPaths, 1024), workspaceRoot, stripped);
  const requestedTools = await filterRequestedTools(asStringArray(rawArgs.requestedTools, 128), riskTier, stripped);
  const unionScope = [...(agent.fileScope ?? []), ...requestedPaths];
  const requestedShellPatterns = filterRequestedShellPatterns(
    asStringArray(rawArgs.requestedShellPatterns, 256),
    workspaceRoot,
    unionScope,
    stripped
  );

  if (requestedPaths.length === 0 && requestedTools.length === 0 && requestedShellPatterns.length === 0) {
    return finish(
      deniedResult(
        requestId,
        `Nothing grantable remained after validation (stripped: ${stripped.join("; ") || "empty request"}). Outside-workspace and sensitive (.env/model-config) targets are denied without asking the parent.`
      ),
      { stripped }
    );
  }

  const signature = JSON.stringify({
    p: [...requestedPaths].sort(),
    t: [...requestedTools].sort(),
    s: [...requestedShellPatterns].sort(),
    r: riskTier,
  });
  agent.parentApprovalDecisionCache ??= new Map();
  const cached = agent.parentApprovalDecisionCache.get(signature);
  if (cached) {
    if (cached.decision === "approved") {
      agent.pendingParentApprovalContinuation = {
        requestId: cached.requestId,
        grantedPaths: [...cached.grantedPaths],
        grantedTools: [...cached.grantedTools],
        grantedShellPatterns: [...cached.grantedShellPatterns],
        nudgesLeft: PARENT_APPROVAL_CONTINUATION_NUDGES,
      };
    }
    return finish(
      {
        ...cached,
        grantedPaths: [...cached.grantedPaths],
        grantedTools: [...cached.grantedTools],
        grantedShellPatterns: [...cached.grantedShellPatterns],
        requestId,
        message: `Identical request already decided (deduplicated; parent not re-asked). ${cached.message ?? ""}`.trim(),
      },
      { deduped: true }
    );
  }

  const forwarded = agent.parentApprovalRequestCount ?? 0;
  if (forwarded >= PARENT_APPROVAL_MAX_REQUESTS) {
    try {
      if (typeof agent.emitViolation === "function") {
        agent.emitViolation(
          "parent_approval_rate_limited",
          REQUEST_PARENT_APPROVAL_TOOL_NAME,
          `Subagent exceeded the ${PARENT_APPROVAL_MAX_REQUESTS}-request parent approval limit.`,
          "warning",
          { requestId }
        );
      }
    } catch {}
    return finish(
      deniedResult(
        requestId,
        `Parent approval rate limit reached (${PARENT_APPROVAL_MAX_REQUESTS} requests per subagent). This request was denied without asking the parent; report the block in your final report instead of spamming requests.`
      ),
      { rateLimited: true }
    );
  }
  agent.parentApprovalRequestCount = forwarded + 1;

  const request: ParentApprovalRequest = {
    requestId,
    subagentId: agent.agentId,
    agentId: agent.agentId,
    typeName: agent.subagentType,
    delegationDepth: depth,
    teamId: agent.teamId,
    reason,
    requestedPaths,
    requestedTools,
    requestedShellPatterns,
    riskTier,
    workspaceRoot,
  };

  const timeoutMs = Math.min(
    Math.max(agent.parentApprovalTimeoutMs ?? PARENT_APPROVAL_TIMEOUT_MS, 1000),
    600_000
  );
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  type RaceOutcome =
    | { kind: "value"; decision: ParentApprovalDecision }
    | { kind: "error"; error: unknown }
    | { kind: "timeout" }
    | { kind: "aborted" };
  const outcome = await Promise.race([
    (async (): Promise<RaceOutcome> => {
      try {
        const decision = await agent.onParentApprovalRequest!(request, controller.signal);
        return { kind: "value", decision };
      } catch (error) {
        return { kind: "error", error };
      }
    })(),
    new Promise<RaceOutcome>((resolve) => {
      timer = setTimeout(() => resolve({ kind: "timeout" }), timeoutMs);
    }),
    new Promise<RaceOutcome>((resolve) => {
      if (!signal) return;
      if (signal.aborted) {
        resolve({ kind: "aborted" });
        return;
      }
      onAbort = () => resolve({ kind: "aborted" });
      signal.addEventListener("abort", onAbort, { once: true });
    }),
  ]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
    if (signal && onAbort) signal.removeEventListener("abort", onAbort);
    controller.abort();
  });

  if (outcome.kind === "timeout") {
    return finish(
      {
        decision: "timeout",
        grantedPaths: [],
        grantedTools: [],
        grantedShellPatterns: [],
        requestId,
        message: `Parent did not answer within ${Math.round(timeoutMs / 1000)}s; request timed out and is DENIED (fail-closed). Report the block in your final report.`,
      },
      { riskTier, requestedPaths, requestedTools, requestedShellPatterns, stripped }
    );
  }
  if (outcome.kind === "aborted") {
    return finish(deniedResult(requestId, "Request aborted while waiting for the parent; DENIED (fail-closed)."), {
      riskTier,
    });
  }
  if (outcome.kind === "error") {
    const message = outcome.error instanceof Error ? outcome.error.message : String(outcome.error);
    return finish(deniedResult(requestId, `Parent approval handler failed (${message}); DENIED (fail-closed).`), {
      riskTier,
    });
  }

  const parentDecision = outcome.decision;
  // Intersect with the valid requested items: the parent can only ever grant
  // a subset of what was validly asked for — never new paths/tools/patterns.
  const intersect = (granted: readonly string[] | undefined, valid: readonly string[]) => {
    const validSet = new Set(valid);
    const out: string[] = [];
    for (const item of granted ?? []) {
      const trimmed = typeof item === "string" ? item.trim() : "";
      if (trimmed && validSet.has(trimmed) && !out.includes(trimmed)) out.push(trimmed);
    }
    return out;
  };
  const grantedPaths = intersect(parentDecision.grantedPaths, requestedPaths);
  const grantedTools = intersect(parentDecision.grantedTools, requestedTools);
  const grantedShellPatterns = intersect(parentDecision.grantedShellPatterns, requestedShellPatterns);

  if (parentDecision.decision !== "approved" || (grantedPaths.length === 0 && grantedTools.length === 0 && grantedShellPatterns.length === 0)) {
    return finish(
      deniedResult(
        requestId,
        parentDecision.reason
          ? `Parent denied this request: ${parentDecision.reason}`
          : "Parent denied this request; nothing was granted. Report the block in your final report."
      ),
      { riskTier, requestedPaths, requestedTools, requestedShellPatterns, parentReason: parentDecision.reason ?? null, stripped }
    );
  }

  // Apply grants to the session-only fields. The immutable spawn fileScope
  // is never touched.
  agent.grantedFileScope = [...new Set([...(agent.grantedFileScope ?? []), ...grantedPaths])];
  agent.grantedTools = [...new Set([...(agent.grantedTools ?? []), ...grantedTools])];
  agent.grantedShellPatterns = [...new Set([...(agent.grantedShellPatterns ?? []), ...grantedShellPatterns])];
  try {
    agent.invalidateActiveToolsCache?.();
  } catch {}

  const result: ParentApprovalToolResult = {
    decision: "approved",
    grantedPaths,
    grantedTools,
    grantedShellPatterns,
    requestId,
    message:
      `Parent approved: paths=[${grantedPaths.join(", ")}] tools=[${grantedTools.join(", ")}] ` +
      `shellPatterns=[${grantedShellPatterns.join(", ")}]. Grants apply to this subagent session only; ` +
      `continue your assigned task NOW in this same turn — retry your original blocked call yourself, ` +
      `then finish the remaining work. Do not end your turn with a text-only or blocked report while ` +
      `the granted work remains undone.` +
      (parentDecision.reason ? ` Parent note: ${parentDecision.reason}` : "") +
      (stripped.length > 0 ? ` Stripped before asking: ${stripped.join("; ")}.` : ""),
  };
  // Arm the loop-level continuation guard: if the subagent tries to stop
  // text-only next instead of using the granted access, TurnLoop
  // nudges it back into the work (bounded) rather than ending the turn.
  agent.pendingParentApprovalContinuation = {
    requestId,
    grantedPaths: [...grantedPaths],
    grantedTools: [...grantedTools],
    grantedShellPatterns: [...grantedShellPatterns],
    nudgesLeft: PARENT_APPROVAL_CONTINUATION_NUDGES,
  };
  agent.parentApprovalDecisionCache.set(signature, {
    ...result,
    grantedPaths: [...grantedPaths],
    grantedTools: [...grantedTools],
    grantedShellPatterns: [...grantedShellPatterns],
  });
  return finish(result, { riskTier, requestedPaths, requestedTools, requestedShellPatterns, stripped });
}

// ─── Parent-side handler factory ─────────────────────────────────────────────

export const PARENT_APPROVAL_OPTION_DENY = "Deny — do not grant any access";
export const PARENT_APPROVAL_OPTION_APPROVE_ALL = "Approve all requested access";
export const PARENT_APPROVAL_OPTION_PATHS_ONLY = "Approve paths only (no tools or shell)";
export const PARENT_APPROVAL_OPTION_PATHS_AND_TOOLS = "Approve paths and tools (no shell)";

/** Minimal structural view of the parent agent a factory handler may consult. */
export interface ParentApprovalDeciderLike {
  /** Daemon/headless parents set this; they never auto-approve via main YOLO policy. */
  disableAmbientYoloMode?: boolean;
  onQuestion?: (question: string, options?: string[]) => Promise<unknown>;
  answerQuestionAsMaster?: (
    question: string,
    options: string[],
    context: Record<string, unknown>
  ) => Promise<string>;
  sessionId?: string;
}

export interface ParentApprovalHandlerOptions {
  parentAgent?: ParentApprovalDeciderLike | null;
  subagentId: string;
  role: string;
  typeName: string;
  /** True for inline spawns where the parent is blocked waiting on this subagent. */
  parentWaiting?: boolean;
  teamId?: string;
  taskId?: string;
  taskOrigin?: string;
  /** Write scopes held by OTHER tasks on the same team board (teamScopeLock check). */
  resolveTeamOccupiedScopes?: () => readonly ScopeOccupancy[];
  log?: (message: string) => void;
}

/**
 * Build the parent-side approval handler injected into a freshly spawned
 * subagent. Decision order:
 *  1. Team lock: write-tier paths conflicting with another in-flight task's
 *     scope are removed before asking (never silently violate the lock).
 *  2. Main-process YOLO policy: the parent (lead/main) session is the
 *     decision authority for delegated permissions. Full YOLO auto-approves
 *     every surviving grant; Scoped YOLO auto-approves paths/tools only
 *     when no shell access was requested. Parents that disable ambient
 *     YOLO (daemon/headless) skip this step entirely.
 *  3. User prompt through the parent's own question handler (the interactive
 *     surface already wired for permissions), so a human sees the grant.
 *  4. Master-LLM fallback via `answerQuestionAsMaster` with DENY as option 0 —
 *     that helper returns `options[0]` on any internal failure, so its
 *     failure mode is a denial, never an approval.
 *  5. No decider available: deny.
 */
export function createParentApprovalHandler(
  opts: ParentApprovalHandlerOptions
): ParentApprovalHandler {
  const log = opts.log ?? (() => {});
  return async (request: ParentApprovalRequest): Promise<ParentApprovalDecision> => {
    const provenance = `[Subagent ${opts.subagentId} (${opts.role}, type: ${opts.typeName}, depth: ${request.delegationDepth})]`;
    log(
      `[PARENT_APPROVAL_REQUEST] ${provenance} riskTier=${request.riskTier} ` +
        `paths=[${request.requestedPaths.join(", ")}] tools=[${request.requestedTools.join(", ")}] ` +
        `shell=[${request.requestedShellPatterns.join(", ")}] reason: ${request.reason}`
    );

    // 1. teamScopeLock: write paths must not collide with another task's scope.
    const lockNotes: string[] = [];
    let approvablePaths = [...request.requestedPaths];
    if (request.riskTier === "write" && opts.resolveTeamOccupiedScopes && approvablePaths.length > 0) {
      try {
        const occupied = opts.resolveTeamOccupiedScopes();
        let conflict = findScopeConflict(approvablePaths, occupied);
        while (conflict) {
          lockNotes.push(
            `path "${conflict.candidateEntry}" conflicts with task ${conflict.taskId} scope "${conflict.heldEntry}" — removed (teamScopeLock)`
          );
          approvablePaths = approvablePaths.filter((p) => p !== conflict!.candidateEntry);
          conflict = findScopeConflict(approvablePaths, occupied);
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        log(`[PARENT_APPROVAL_DENIED] ${provenance} team scope check failed: ${message}; denying write paths.`);
        lockNotes.push(`team scope check failed (${message}) — all write paths removed`);
        approvablePaths = [];
      }
    }

    const hasPaths = approvablePaths.length > 0;
    const hasTools = request.requestedTools.length > 0;
    const hasShell = request.requestedShellPatterns.length > 0;
    if (!hasPaths && !hasTools && !hasShell) {
      log(`[PARENT_APPROVAL_DENIED] ${provenance} nothing approvable remained after team lock check.`);
      return {
        decision: "denied",
        reason: lockNotes.join("; ") || "Nothing grantable remained after validation.",
      };
    }

    // Deny-first ordering is load-bearing: the master fallback returns
    // options[0] on failure, which must be the safe answer.
    const options: string[] = [PARENT_APPROVAL_OPTION_DENY];
    if (hasPaths && (hasTools || hasShell)) options.push(PARENT_APPROVAL_OPTION_PATHS_ONLY);
    if (hasPaths && hasTools && hasShell) options.push(PARENT_APPROVAL_OPTION_PATHS_AND_TOOLS);
    options.push(PARENT_APPROVAL_OPTION_APPROVE_ALL);

    const promptText =
      `${provenance} requests parent approval mid-task.\n` +
      `Task origin: ${opts.taskOrigin ?? `${opts.typeName}/${opts.role}`}` +
      (opts.teamId ? ` | team: ${opts.teamId} | task: ${opts.taskId ?? "?"}` : "") +
      ` | parent ${opts.parentWaiting ? "is waiting inline for this subagent" : "spawned this subagent in background"}.\n` +
      `Reason: ${request.reason}\n` +
      `riskTier: ${request.riskTier}\n` +
      `Requested paths: ${request.requestedPaths.join(", ") || "(none)"}\n` +
      `Requested tools: ${request.requestedTools.join(", ") || "(none)"}\n` +
      `Requested shell patterns: ${request.requestedShellPatterns.join(", ") || "(none)"}` +
      (lockNotes.length > 0 ? `\nTeam lock removals: ${lockNotes.join("; ")}` : "") +
      `\nChoose exactly one option. Partial approval is available via the subset options.`;

    const applyChoice = (selected: string): ParentApprovalDecision => {
      const notePrefix = lockNotes.length > 0 ? `${lockNotes.join("; ")}. ` : "";
      if (selected === PARENT_APPROVAL_OPTION_APPROVE_ALL) {
        return {
          decision: "approved",
          grantedPaths: approvablePaths,
          grantedTools: [...request.requestedTools],
          grantedShellPatterns: [...request.requestedShellPatterns],
          reason: `${notePrefix}Parent approved all requested access.`,
        };
      }
      if (selected === PARENT_APPROVAL_OPTION_PATHS_ONLY) {
        return {
          decision: "approved",
          grantedPaths: approvablePaths,
          grantedTools: [],
          grantedShellPatterns: [],
          reason: `${notePrefix}Parent approved paths only (no tools or shell).`,
        };
      }
      if (selected === PARENT_APPROVAL_OPTION_PATHS_AND_TOOLS) {
        return {
          decision: "approved",
          grantedPaths: approvablePaths,
          grantedTools: [...request.requestedTools],
          grantedShellPatterns: [],
          reason: `${notePrefix}Parent approved paths and tools (no shell).`,
        };
      }
      return { decision: "denied", reason: `${notePrefix}Parent denied this request.` };
    };

    const parent = opts.parentAgent ?? null;

    // 2. Main-process YOLO policy: the lead/main session is the decision
    // authority for delegated permissions, so its YOLO mode decides here
    // before any human prompt. Team-lock removals above still apply, and
    // child-side sanitization already stripped sensitive/out-of-workspace
    // targets. Parents that disable ambient YOLO (daemon/headless) skip
    // this step and keep the fail-closed prompt path below.
    if (parent && !parent.disableAmbientYoloMode) {
      if (isFullYoloMode()) {
        const decision = applyChoice(PARENT_APPROVAL_OPTION_APPROVE_ALL);
        log(`[PARENT_APPROVAL_AUTO] ${provenance} auto-approved by main-process Full YOLO (full grant: paths=[${decision.grantedPaths?.join(", ")}] tools=[${decision.grantedTools?.join(", ")}] shell=[${decision.grantedShellPatterns?.join(", ")}]).`);
        return { ...decision, reason: `${decision.reason ?? ""} Auto-approved by main-process Full YOLO policy; no human prompt was shown.`.trim() };
      }
      if (isYoloMode() && !hasShell && !request.requestedTools.some((t) => SHELL_TOOL_NAMES.has(t))) {
        const decision = applyChoice(hasTools ? PARENT_APPROVAL_OPTION_PATHS_AND_TOOLS : PARENT_APPROVAL_OPTION_PATHS_ONLY);
        log(`[PARENT_APPROVAL_AUTO] ${provenance} auto-approved by main-process Scoped YOLO (no shell requested; paths=[${decision.grantedPaths?.join(", ")}] tools=[${decision.grantedTools?.join(", ")}]).`);
        return { ...decision, reason: `${decision.reason ?? ""} Auto-approved by main-process Scoped YOLO policy (no shell requested); no human prompt was shown.`.trim() };
      }
    }

    let selected: string | undefined;

    // 3. Interactive user prompt through the parent's question handler.
    if (parent && typeof parent.onQuestion === "function") {
      try {
        const answer = await parent.onQuestion(promptText, options);
        const text = Array.isArray(answer) ? String(answer[0] ?? "") : String(answer ?? "");
        if (options.includes(text)) {
          selected = text;
        } else {
          const loose = options.find((o) => text && o.toLowerCase() === text.trim().toLowerCase());
          if (loose) selected = loose;
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        log(`[PARENT_APPROVAL] ${provenance} parent question prompt failed (${message}); falling back to master answer.`);
      }
    }

    // 4. Master-LLM fallback (deny-first options make its failures safe).
    if (!selected && parent && typeof parent.answerQuestionAsMaster === "function") {
      try {
        const answer = await parent.answerQuestionAsMaster(promptText, options, {
          source: "subagent_parent_approval",
          role: opts.role,
          typeName: opts.typeName,
          task: opts.taskOrigin ?? `${opts.typeName}/${opts.role}`,
        });
        if (options.includes(answer)) selected = answer;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        log(`[PARENT_APPROVAL_DENIED] ${provenance} master answer failed (${message}); denying (fail-closed).`);
      }
    }

    if (!selected) {
      log(`[PARENT_APPROVAL_DENIED] ${provenance} no parent decider available; denying (fail-closed).`);
      return { decision: "denied", reason: "No parent decider available to answer this request." };
    }

    const decision = applyChoice(selected);
    log(
      `[PARENT_APPROVAL_RESULT] ${provenance} -> ${decision.decision}` +
        ` paths=[${(decision.grantedPaths ?? []).join(", ")}] tools=[${(decision.grantedTools ?? []).join(", ")}] ` +
        `shell=[${(decision.grantedShellPatterns ?? []).join(", ")}]`
    );
    return decision;
  };
}
