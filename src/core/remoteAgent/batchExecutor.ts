import path from "path";
import type { BatchToolCall, BatchToolResult } from "./protocol.js";
import type { Agent } from "../agent.js";
import {
  MODIFYING_TOOLS,
  getToolDescription,
  isDangerousCommand,
  isSystemDestructiveCommand,
  isDeleteToolCall,
  isMuseOutOfBounds,
} from "../permissions.js";
import { scrubToolOutput } from "./contextSanitizer.js";


export interface BatchExecutorOptions {
  workspace: string;
  workspaces?: string[];
  batchWorkspace?: string;
  batchProject?: string;
  agent?: Agent | null;
  signal?: AbortSignal;
  autoApproveWorkspace?: boolean;
  onProgress?: (message: string) => void;
  onPermissionPrompt?: (toolCall: any, description: string) => Promise<boolean | "session">;
  onWaitingPermission?: (toolCall: any, description: string) => void | Promise<void>;
  onPermissionDecision?: (toolCall: any, description: string, approved: boolean) => void | Promise<void>;
  onToolStart?: (toolCall: any, description: string) => void;
  onToolEnd?: (toolCall: any, toolResult: any, description: string) => void;
  /** Synchronous durable boundary before tool.execute. Throw to fail closed. */
  beforeToolInvoke?: (callId: string) => void;
  /** Durable progress metadata after a call returns, before another wave. */
  afterToolResult?: (callId: string) => void;
}

export const MAX_TOOL_OUTPUT_CHARS = 3500;

export function truncateOutput(text: string, maxChars = MAX_TOOL_OUTPUT_CHARS): string {
  if (!text || text.length <= maxChars) {
    return text;
  }
  return text.slice(0, maxChars) + "\n[truncated]";
}

function isErrorResult(resultStr: string): boolean {
  const trimmed = resultStr.trim();
  return (
    /^Error(?:\b|:)/i.test(trimmed) ||
    /^Error reading file:/i.test(trimmed) ||
    /^Git worktree error:/i.test(trimmed) ||
    /^Exit code:\s*[1-9]\d*/i.test(trimmed)
  );
}

/**
 * Maps common tool aliases (e.g. shell, exec, terminal -> run_command).
 */
export function normalizeToolName(tool: string): string {
  const lower = (tool || "").toLowerCase().trim();
  if (["shell", "exec", "terminal", "cmd", "sh"].includes(lower)) {
    return "run_command";
  }
  if (["read_file", "view_file"].includes(lower)) {
    return "read";
  }
  if (["write_file"].includes(lower)) {
    return "write";
  }
  return tool;
}

/**
 * Normalizes tool arguments (e.g. mapping path -> filePath for file tools, cmd -> command for shell tools).
 */
function normalizeArgs(tool: string, rawArgs?: Record<string, any>): Record<string, any> {
  const args = { ...(rawArgs || {}) };
  // Keep compatibility with older remote Muse clients while executing reads
  // through the current batch-only read contract.
  if (tool === "read" && !Array.isArray(args.filePaths)) {
    const legacyPath = args.filePath ?? args.file_path ?? args.TargetFile ?? args.path;
    if (typeof legacyPath === "string" && legacyPath.trim()) {
      args.filePaths = [legacyPath.trim()];
    }
  }
  if (["read", "write", "edit", "write_to_file", "replace_file_content", "apply_patch"].includes(tool)) {
    if (args.path && !args.filePath && !args.TargetFile) {
      args.filePath = args.path;
    }
  }
  if (["run_command", "bash", "shell", "exec", "terminal", "cmd", "sh"].includes(tool)) {
    if (!args.command && (args.cmd || args.script || args.input)) {
      args.command = args.cmd || args.script || args.input;
    }
  }
  return args;
}

/**
 * Executes a batch of tool calls sequentially, enforcing permission gates and truncating outputs.
 */
/**
 * Computes execution waves for a batch of tool calls based on `depends_on`.
 * Each wave lists call ids whose dependencies are all satisfied by earlier waves.
 * Calls with unknown dependencies or participating in dependency cycles are
 * reported in `errors` (call id -> message) and excluded from waves.
 */
export function computeExecutionWaves(calls: BatchToolCall[]): {
  waves: string[][];
  errors: Map<string, string>;
} {
  const errors = new Map<string, string>();
  const callById = new Map<string, BatchToolCall>();
  for (const c of calls) {
    if (!callById.has(c.id)) callById.set(c.id, c);
  }
  const deps = new Map<string, Set<string>>();
  for (const c of calls) {
    if (!callById.has(c.id) || errors.has(c.id)) continue;
    const d = new Set<string>();
    for (const depId of c.depends_on || []) {
      if (depId === c.id) continue;
      if (!callById.has(depId)) {
        errors.set(c.id, `Unknown dependency: ${depId}`);
        break;
      }
      d.add(depId);
    }
    if (!errors.has(c.id)) deps.set(c.id, d);
  }
  // Preserve original call order inside each wave for determinism
  const order = new Map<string, number>();
  calls.forEach((c, i) => {
    if (!order.has(c.id)) order.set(c.id, i);
  });
  const waves: string[][] = [];
  const remaining = new Set<string>(deps.keys());
  while (remaining.size > 0) {
    const wave = [...remaining]
      .filter((id) => {
        for (const dep of deps.get(id)!) {
          if (remaining.has(dep)) return false;
        }
        return true;
      })
      .sort((a, b) => (order.get(a) ?? 0) - (order.get(b) ?? 0));
    if (wave.length === 0) {
      for (const id of remaining) {
        errors.set(id, "Circular dependency detected");
      }
      break;
    }
    waves.push(wave);
    for (const id of wave) remaining.delete(id);
  }
  return { waves, errors };
}

function effectiveSignal(
  call: BatchToolCall,
  batchSignal?: AbortSignal
): {
  signal?: AbortSignal;
  timeoutMs?: number;
  isTimedOut: () => boolean;
  clearCallTimeout: () => void;
} {
  // If call specifies timeout_ms, use it. Otherwise default to 120,000ms (2 minutes) to avoid indefinite hangs
  const timeoutMs =
    call.timeout_ms && call.timeout_ms > 0 ? call.timeout_ms : 120000;
  // Own controller instead of AbortSignal.timeout() so we can record that the
  // deadline fired: some tools turn an abort into a normal "Exit code: 1"
  // result instead of throwing AbortError.
  const timeoutController = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    timeoutController.abort();
  }, timeoutMs);
  return {
    signal: batchSignal
      ? AbortSignal.any([batchSignal, timeoutController.signal])
      : timeoutController.signal,
    timeoutMs,
    isTimedOut: () => timedOut,
    clearCallTimeout: () => clearTimeout(timer),
  };
}

async function promptForPermission(
  toolCallObj: any,
  reason: string,
  options: BatchExecutorOptions
): Promise<boolean> {
  // 1. Notify external listeners (e.g. Muse) that Superagent is idle waiting for human permission
  if (options.onWaitingPermission) {
    try {
      await options.onWaitingPermission(toolCallObj, reason);
    } catch {}
  }

  let approved = false;

  // 2. Explicit permission callback
  if (options.onPermissionPrompt) {
    try {
      const res = await options.onPermissionPrompt(toolCallObj, reason);
      approved = res === true || res === "session";
    } catch {
      approved = false;
    }
  } else if (options.agent && typeof (options.agent as any).onPermission === "function") {
    // 3. Agent's onPermission handler (triggers interactive terminal permission modal)
    try {
      const res = await (options.agent as any).onPermission(toolCallObj, reason);
      approved = res === true || res === "session";
    } catch {
      approved = false;
    }
  } else if (options.agent && typeof (options.agent as any).onQuestion === "function") {
    // 4. Agent's onQuestion handler (interactive question dialog fallback)
    try {
      const res = await (options.agent as any).onQuestion(
        `[Permission Required] ${reason}\nDo you want to allow this action?`,
        ["Allow Execution", "Deny Execution"]
      );
      if (Array.isArray(res)) {
        approved = res[0] === "Allow Execution";
      } else {
        approved = typeof res === "string" && (res === "Allow Execution" || res.toLowerCase().includes("allow"));
      }
    } catch {
      approved = false;
    }
  }

  // 5. Notify external listeners of operator's decision
  if (options.onPermissionDecision) {
    try {
      await options.onPermissionDecision(toolCallObj, reason, approved);
    } catch {}
  }

  return approved;
}

/**
 * Matches a target workspace name or path against a list of watched workspace directories.
 */
export function findMatchingWorkspace(
  target: string,
  workspaces: string[]
): string | undefined {
  if (!target || typeof target !== "string") return undefined;
  const trimmed = target.trim();
  const resolvedTarget = path.resolve(trimmed);
  const isWin = process.platform === "win32";

  // 1. Exact match on resolved path
  const exact = workspaces.find((w) =>
    isWin ? path.resolve(w).toLowerCase() === resolvedTarget.toLowerCase() : path.resolve(w) === resolvedTarget
  );
  if (exact) return exact;

  // 2. Basename match (e.g. "backend" matches "/path/to/backend")
  const baseMatch = workspaces.find((w) =>
    isWin ? path.basename(w).toLowerCase() === trimmed.toLowerCase() : path.basename(w) === trimmed
  );
  if (baseMatch) return baseMatch;

  // 3. Substring / partial match
  const partial = workspaces.find((w) => {
    const wBase = path.basename(w);
    return isWin
      ? wBase.toLowerCase().includes(trimmed.toLowerCase()) || w.toLowerCase().includes(trimmed.toLowerCase())
      : wBase.includes(trimmed) || w.includes(trimmed);
  });
  if (partial) return partial;

  return undefined;
}

/**
 * Resolves the appropriate workspace execution directory for a given tool call.
 * Checks tool arguments (workspace, project, cwd, filePath), batch targets, and fallbacks.
 */
export function resolveCallWorkspace(
  call: BatchToolCall,
  options: BatchExecutorOptions,
  defaultCwd: string
): string {
  const allWorkspaces =
    options.workspaces && options.workspaces.length > 0
      ? options.workspaces
      : [defaultCwd];

  const args = call.args || {};

  // 1. Direct workspace or project in tool args
  const directTarget = args.workspace || args.project;
  if (typeof directTarget === "string" && directTarget.trim()) {
    const matched = findMatchingWorkspace(directTarget, allWorkspaces);
    if (matched) return matched;
  }

  // 2. Explicit cwd in tool args
  if (typeof args.cwd === "string" && args.cwd.trim()) {
    const resolvedCwd = path.resolve(args.cwd.trim());
    const matched = allWorkspaces.find((w) => {
      const rw = path.resolve(w);
      const isWin = process.platform === "win32";
      return isWin
        ? resolvedCwd.toLowerCase().startsWith(rw.toLowerCase())
        : resolvedCwd.startsWith(rw);
    });
    if (matched) return resolvedCwd;
  }

  // 3. Batch-level target workspace or project
  const batchTarget = options.batchWorkspace || options.batchProject;
  if (typeof batchTarget === "string" && batchTarget.trim()) {
    const matched = findMatchingWorkspace(batchTarget, allWorkspaces);
    if (matched) return matched;
  }

  // 4. File path argument in file tools. Prefer explicit single-path fields;
  // for a batch, select the first valid file entry while skipping malformed items.
  const firstMultiRead = Array.isArray(args.filePaths)
    ? args.filePaths.map((entry: unknown) => {
        if (typeof entry === "string") return entry;
        if (entry && typeof entry === "object" && typeof (entry as any).path === "string") return (entry as any).path;
        return undefined;
      }).find((entry: unknown) => typeof entry === "string" && entry.trim())
    : undefined;
  const candidateFilePath = args.filePath || args.TargetFile || args.path || firstMultiRead;
  if (typeof candidateFilePath === "string" && candidateFilePath.trim()) {
    const isAbs =
      path.isAbsolute(candidateFilePath) ||
      (process.platform === "win32" && new RegExp("^/[a-zA-Z]/").test(candidateFilePath));
    if (isAbs) {
      const resolvedFp = path.resolve(candidateFilePath);
      const matched = allWorkspaces.find((w) => {
        const rw = path.resolve(w);
        const isWin = process.platform === "win32";
        return isWin
          ? resolvedFp.toLowerCase().startsWith(rw.toLowerCase())
          : resolvedFp.startsWith(rw);
      });
      if (matched) return matched;
    } else {
      const firstSegment = candidateFilePath.split(/[\\/\\\\]/)[0];
      const matched = allWorkspaces.find((w) => {
        const isWin = process.platform === "win32";
        return isWin
          ? path.basename(w).toLowerCase() === firstSegment.toLowerCase()
          : path.basename(w) === firstSegment;
      });
      if (matched) return matched;
    }
  }
  return defaultCwd;
}

/**
 * Executes a single tool call: name/arg normalization, permission gate,
 * per-call timeout, output truncation, and tool_start/tool_end events.
 */
async function executeOneCall(
  call: BatchToolCall,
  options: BatchExecutorOptions,
  cwd: string
): Promise<BatchToolResult> {
  const toolName = normalizeToolName(call.tool);
  const toolArgs = normalizeArgs(toolName, call.args);
  const callCwd = resolveCallWorkspace(call, options, cwd);

  if (
    ["bash", "run_command", "run_background_process"].includes(toolName) &&
    !toolArgs.cwd
  ) {
    toolArgs.cwd = callCwd;
  }

  const toolCallObj = {
    id: call.id,
    name: toolName,
    args: toolArgs,
  };

  const description = getToolDescription(toolCallObj);

  const emitStart = () => {
    if (options.onToolStart) {
      options.onToolStart(toolCallObj, description);
    } else if (options.agent?.onEvent) {
      options.agent.onEvent({
        type: "tool_start",
        toolCall: toolCallObj,
        description,
      });
    }
  };
  const emitEnd = (toolResult: any) => {
    if (options.onToolEnd) {
      options.onToolEnd(toolCallObj, toolResult, description);
    } else if (options.agent?.onEvent) {
      options.agent.onEvent({
        type: "tool_end",
        toolCall: toolCallObj,
        toolResult,
        description,
      });
    }
  };

  // Conservative checkpoint: record intent before lookup, permission prompts,
  // or invocation. Denied/unknown tools count as attempted for safe recovery.
  options.beforeToolInvoke?.(call.id);
  emitStart();

  // Load the catalog on first use: idle Muse watchers import this module but may
  // never execute a batch, and the registry costs ~132 MB.
  const { getToolByName } = await import("../tools/index.js");
  let tool = getToolByName(toolName);
  if (!tool) {
    if (toolName === "write") {
      try {
        const { writeTool } = await import("../tools/fileEditTools.js");
        tool = writeTool;
      } catch {}
    } else if (toolName === "run_command") {
      try {
        const { runCommandTool } = await import("../tools/shellTools.js");
        tool = runCommandTool;
      } catch {}
    } else if (toolName === "bash") {
      try {
        const { bashTool } = await import("../tools/shellTools.js");
        tool = bashTool;
      } catch {}
    }
  }
  if (!tool) {
    const unknownMsg = `Unknown tool: ${toolName}`;
    emitEnd({
      toolCallId: call.id,
      name: toolName,
      result: unknownMsg,
      isError: true,
    });
    return { id: call.id, ok: false, error: unknownMsg };
  }

  // Permission enforcement for Muse:
  // Allow all operations within the workspace EXCEPT:
  // 1. Out-of-workspace access (whether via shell/bash or file tools)
  // 2. Deletion operations (whether via shell/bash or tools)
  // 3. Dangerous system commands (mkfs, dd, forkbomb, etc.)
  // 4. Sensitive configuration files (.env, model-config.json)

  // Gate 1: Check out-of-workspace access
  const oobCheck = isMuseOutOfBounds(toolCallObj, callCwd, options.workspaces);
  if (oobCheck.isOutOfBounds) {
    const promptReason = `Access outside workspace: ${oobCheck.reason || description}`;
    const approved = await promptForPermission(toolCallObj, promptReason, options);
    if (!approved) {
      const deniedMsg = `Permission denied: Access outside workspace is not allowed for Muse (${oobCheck.reason}).`;
      emitEnd({
        toolCallId: call.id,
        name: toolName,
        result: deniedMsg,
        isError: true,
      });
      return { id: call.id, ok: false, error: deniedMsg };
    }
  }

  // Gate 2: Check deletion operations
  const deleteCheck = isDeleteToolCall(toolCallObj);
  if (deleteCheck.isDelete) {
    const promptReason = `Deletion operation: ${deleteCheck.reason || description}`;
    const approved = await promptForPermission(toolCallObj, promptReason, options);
    if (!approved) {
      const deniedMsg = `Permission denied: Deletion operations are not allowed for Muse (${deleteCheck.reason}).`;
      emitEnd({
        toolCallId: call.id,
        name: toolName,
        result: deniedMsg,
        isError: true,
      });
      return { id: call.id, ok: false, error: deniedMsg };
    }
  }

  // Gate 3: Check system-destructive commands
  const isDestructive =
    ["bash", "run_command", "run_background_process"].includes(toolName) &&
    isSystemDestructiveCommand(toolArgs.command || "");
  if (isDestructive) {
    const promptReason = `System-destructive command: ${description}`;
    const approved = await promptForPermission(toolCallObj, promptReason, options);
    if (!approved) {
      const deniedMsg = `Permission denied: System-destructive command is not allowed for Muse.`;
      emitEnd({
        toolCallId: call.id,
        name: toolName,
        result: deniedMsg,
        isError: true,
      });
      return { id: call.id, ok: false, error: deniedMsg };
    }
  }

  // Gate 4: Check sensitive files (.env, model-config.json)
  const targetPath = toolArgs.filePath || toolArgs.path || toolArgs.TargetFile;
  const isSensitive =
    typeof targetPath === "string" &&
    (/\.env($|\.)/i.test(targetPath) || /model-config\.json/i.test(targetPath));
  if (isSensitive) {
    const promptReason = `Access to sensitive file: ${targetPath}`;
    const approved = await promptForPermission(toolCallObj, promptReason, options);
    if (!approved) {
      const deniedMsg = `Permission denied: Access to sensitive file is not allowed for Muse (${targetPath}).`;
      emitEnd({
        toolCallId: call.id,
        name: toolName,
        result: deniedMsg,
        isError: true,
      });
      return { id: call.id, ok: false, error: deniedMsg };
    }
  }

  // Gate 5: General workspace-modifying tools
  // Policy for Muse: allow all inside workspace unless onPermissionPrompt is explicitly provided, or autoApproveWorkspace === false
  const isModifying = MODIFYING_TOOLS.includes(toolName);
  if (isModifying) {
    let approved = options.autoApproveWorkspace !== false;
    if (options.onPermissionPrompt) {
      approved = await promptForPermission(toolCallObj, description, options);
    } else if (!approved) {
      approved = await promptForPermission(toolCallObj, description, options);
    }

    if (!approved) {
      const deniedMsg = `User denied permission to execute tool '${toolName}'.`;
      emitEnd({
        toolCallId: call.id,
        name: toolName,
        result: deniedMsg,
        isError: true,
      });
      return { id: call.id, ok: false, error: deniedMsg };
    }
  }

  const { signal, timeoutMs, isTimedOut, clearCallTimeout } = effectiveSignal(
    call,
    options.signal
  );
  const timeoutError = () =>
    `Tool '${toolName}' timed out after ${timeoutMs}ms`;
  try {
    const rawOutput = await tool.execute(toolArgs, callCwd, signal);
    clearCallTimeout();
    if (isTimedOut()) {
      const errMsg = timeoutError();
      emitEnd({
        toolCallId: call.id,
        name: toolName,
        result: errMsg,
        isError: true,
      });
      return { id: call.id, ok: false, error: errMsg };
    }
    const isErr = isErrorResult(String(rawOutput));
    const truncated = truncateOutput(String(rawOutput));
    const scrubbed = scrubToolOutput(truncated);

    emitEnd({
      toolCallId: call.id,
      name: toolName,
      result: scrubbed,
      isError: isErr,
    });

    return isErr
      ? { id: call.id, ok: false, error: scrubbed }
      : { id: call.id, ok: true, output: scrubbed };
  } catch (err: any) {
    clearCallTimeout();
    const batchAborted = !!options.signal?.aborted;
    const timedOut = isTimedOut() && !batchAborted;
    const errMsg = batchAborted
      ? "Tool execution aborted"
      : timedOut
        ? timeoutError()
        : scrubToolOutput(truncateOutput(err.message || String(err)));

    emitEnd({
      toolCallId: call.id,
      name: toolName,
      result: errMsg,
      isError: true,
    });

    return { id: call.id, ok: false, error: errMsg };
  }

}

function isGatedCall(call: BatchToolCall): boolean {
  const toolName = normalizeToolName(call.tool);
  const toolArgs = normalizeArgs(toolName, call.args);
  // All shell executions run sequentially: even "safe-looking" commands can
  // race on files, branches, or ports when run in parallel (audit F6).
  if (["bash", "run_command", "run_background_process"].includes(toolName)) {
    return true;
  }
  return (
    MODIFYING_TOOLS.includes(toolName) ||
    isDangerousCommand(toolArgs.command || "")
  );
}

/**
 * Executes a batch of tool calls in dependency waves.
 *
 * - Calls carrying `depends_on` wait for the listed call ids (topological waves).
 * - Within a wave, read-only calls run concurrently; modifying/dangerous calls run
 *   sequentially to keep permission prompts orderly and avoid write conflicts.
 * - Per-call `timeout_ms` bounds individual tool execution (tool.execute only).
 * - Results are returned in the original call order.
 */
export async function executeBatch(
  calls: BatchToolCall[],
  options: BatchExecutorOptions
): Promise<BatchToolResult[]> {
  const cwd = path.resolve(options.workspace);
  const resultsById = new Map<string, BatchToolResult>();
  const callById = new Map<string, BatchToolCall>();
  for (const c of calls) {
    if (!callById.has(c.id)) callById.set(c.id, c);
  }

  const { waves, errors } = computeExecutionWaves(calls);
  for (const [id, msg] of errors) {
    resultsById.set(id, { id, ok: false, error: msg });
  }

  const markAborted = (ids: Iterable<string>) => {
    for (const id of ids) {
      if (!resultsById.has(id)) {
        resultsById.set(id, { id, ok: false, error: "Execution aborted" });
      }
    }
  };

  for (const wave of waves) {
    if (options.signal?.aborted) {
      markAborted(wave);
      continue;
    }
    const parallelIds: string[] = [];
    const sequentialIds: string[] = [];
    for (const id of wave) {
      (isGatedCall(callById.get(id)!) ? sequentialIds : parallelIds).push(id);
    }
    // Read-only calls run concurrently
    await Promise.all(
      parallelIds.map(async (id) => {
        const result = await executeOneCall(callById.get(id)!, options, cwd);
        if (options.beforeToolInvoke) options.afterToolResult?.(id);
        resultsById.set(id, result);
      })
    );
    // Modifying calls run sequentially (orderly permission prompts, no write conflicts)
    for (const id of sequentialIds) {
      if (options.signal?.aborted) {
        markAborted([id]);
        continue;
      }
      const result = await executeOneCall(callById.get(id)!, options, cwd);
      if (options.beforeToolInvoke) options.afterToolResult?.(id);
      resultsById.set(id, result);
    }
  }

  return calls.map(
    (c) =>
      resultsById.get(c.id) ?? { id: c.id, ok: false, error: "Execution aborted" }
  );
}
