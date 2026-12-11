import { blockedYoloToolCall } from "../yoloBlocklist.js";
import path from "path";
import {
  executeToolCall,
  getToolDescription,
  isDangerousCommand,
  MODIFYING_TOOLS,
  isToolCallOutOfBounds,
  isModelConfigAccess,
  isSensitiveEnvFileAccess,
  isYoloMode,
  isFullYoloMode,
  isToolCallWithinYoloScope,
  normalizeBatchArg,
  extractFilePath,
} from "../permissions.js";
import type { ToolCall, ToolResult } from "../conversation.js";
import type { QuestionItem } from "./AgentEvents.js";
import { failureSignature, isSoloWorkStepTool } from "./ParallelNudgePolicy.js";
import type { Agent } from "../agent.js";
import { mapConcurrentOrdered } from "../concurrency.js";
import { registeredFileToolGate } from "../tools/registeredFileToolGate.js";

function isAgentYoloMode(agent: Agent): boolean {
  return !agent.disableAmbientYoloMode && isYoloMode();
}

function isAgentFullYoloMode(agent: Agent): boolean {
  return !agent.disableAmbientYoloMode && isFullYoloMode();
}

/**
 * These tools are read-only and independent by contract. Calls from the same
 * model turn may run concurrently.
 * Mutating, interactive, shell, and stateful tools intentionally fail closed
 * to an ordered execution barrier.
 */
const PARALLEL_READ_ONLY_TOOL_NAMES = new Set([
  "read", "read_file", "view_file", "view",
  "glob", "grep", "ripgrep_search", "list_directory", "list_dir", "find_files",
  "git_status", "git_diff", "get_git_diff",
  "inspect_port", "find_process", "get_remote_service_status",
  "list_tools", "describe_tool", "read_shared_memory", "rmemory_search",
  "search_history", "inspect_session", "query_history",
]);
/**
 * Dispatch-only tools start asynchronous work and return an identifier. A batch
 * of them publishes independent jobs, so it may overlap like a read batch —
 * unless the call itself asks for a blocking run, which keeps it a barrier.
 */
const PARALLEL_DISPATCH_TOOL_NAMES = new Set([
  "invoke_subagent",
]);
const MAX_PARALLEL_TOOL_CALLS = 6;

function isBlockingDispatchCall(tc: ToolCall): boolean {
  const args = (tc.args ?? {}) as Record<string, unknown>;
  // Mirrors the tool's own precedence: an explicit mode wins over `wait`.
  if (args.mode === "inline") return true;
  if (args.mode === "background") return false;
  return args.wait === true;
}

function isIndependentReadOnlyCall(tc: ToolCall, workspacePath: string): boolean {
  return PARALLEL_READ_ONLY_TOOL_NAMES.has(tc.name) &&
    !MODIFYING_TOOLS.includes(tc.name) &&
    !isModelConfigAccess(tc, workspacePath) &&
    !isSensitiveEnvFileAccess(tc) &&
    !isToolCallOutOfBounds(tc, workspacePath);
}

/** A background delegation only starts a worker, so several can overlap. */
function isIndependentDispatchCall(tc: ToolCall, workspacePath: string): boolean {
  return PARALLEL_DISPATCH_TOOL_NAMES.has(tc.name) &&
    !isBlockingDispatchCall(tc) &&
    !isModelConfigAccess(tc, workspacePath) &&
    !isToolCallOutOfBounds(tc, workspacePath);
}

function isParallelSafeCall(tc: ToolCall, workspacePath: string): boolean {
  return isIndependentReadOnlyCall(tc, workspacePath) ||
    isIndependentDispatchCall(tc, workspacePath);
}

export interface ToolCallScheduleGroup {
  calls: ToolCall[];
  parallel: boolean;
}

/**
 * Build a conservative dependency-aware schedule for one model turn:
 * consecutive safe calls (independent reads and background delegation starts)
 * can overlap; every mutation, shell call, approval, blocking delegation, and
 * unknown/stateful tool acts as a barrier. That preserves model order across
 * side effects while still parallelizing independent batches on either side of
 * a barrier.
 */
export function buildToolCallSchedule(toolCalls: ToolCall[], workspacePath = process.cwd()): ToolCallScheduleGroup[] {
  const groups: ToolCallScheduleGroup[] = [];
  let parallelBatch: ToolCall[] = [];
  const flushParallel = () => {
    if (parallelBatch.length > 0) {
      groups.push({ calls: parallelBatch, parallel: parallelBatch.length > 1 });
      parallelBatch = [];
    }
  };

  for (const toolCall of toolCalls) {
    if (isParallelSafeCall(toolCall, workspacePath)) {
      parallelBatch.push(toolCall);
    } else {
      flushParallel();
      groups.push({ calls: [toolCall], parallel: false });
    }
  }
  flushParallel();
  return groups;
}

export function shouldParallelizeToolCalls(toolCalls: ToolCall[], workspacePath = process.cwd()): boolean {
  return toolCalls.length > 1 && toolCalls.every((tc) => isParallelSafeCall(tc, workspacePath));
}

export class ToolExecutor {
  public static normalizeToolCallArgs(tc: ToolCall): void {
    if (!tc || !tc.args) return;
    const requiredBatchField: Record<string, string> = {
      read: "filePaths",
      read_file: "filePaths",
      write_to_file: "files",
      write_file: "files",
      replace_file_content: "edits",
      multi_replace_file_content: "files",
      apply_patch: "patches",
    };
    const batchField = requiredBatchField[tc.name];
    if (!batchField) return;
    const isReadTool = tc.name === "read" || tc.name === "read_file";
    let rawBatch = tc.args[batchField];
    if (rawBatch === undefined) {
      // Rescue the common singular shapes models emit by wrapping them into
      // the required batch array instead of hard-failing at the gate below.
      // read: {filePath}/{path}/{file}; write_to_file: {filePath, content};
      // replace_file_content: {filePath, targetContent, ...};
      // multi_replace_file_content: {filePath, chunks};
      // apply_patch: {filePath, patchContent}.
      if (isReadTool) {
        rawBatch = tc.args.filePath ?? tc.args.path ?? tc.args.file ?? tc.args.file_path;
      } else if (tc.name === "write_to_file" || tc.name === "write_file") {
        if (typeof tc.args.filePath === "string" && typeof tc.args.content === "string") {
          rawBatch = [{ filePath: tc.args.filePath, content: tc.args.content, ...(typeof tc.args.overwrite === "boolean" ? { overwrite: tc.args.overwrite } : {}) }];
        }
      } else if (tc.name === "replace_file_content") {
        const fp = tc.args.filePath ?? tc.args.path ?? tc.args.file;
        const target = tc.args.targetContent ?? tc.args.oldString ?? tc.args.target;
        const replacement = tc.args.replacementContent ?? tc.args.newString ?? tc.args.replacement;
        if (typeof fp === "string" && typeof target === "string" && typeof replacement === "string") {
          rawBatch = [{
            filePath: fp,
            targetContent: target,
            replacementContent: replacement,
            ...(typeof tc.args.startLine === "number" ? { startLine: tc.args.startLine } : {}),
            ...(typeof tc.args.endLine === "number" ? { endLine: tc.args.endLine } : {}),
            ...(typeof tc.args.allowMultiple === "boolean" ? { allowMultiple: tc.args.allowMultiple } : {}),
          }];
        }
      } else if (tc.name === "multi_replace_file_content") {
        const fp = tc.args.filePath ?? tc.args.path ?? tc.args.file;
        const chunks = tc.args.chunks ?? tc.args.Chunks ?? tc.args.replacements;
        if (typeof fp === "string" && chunks !== undefined) {
          rawBatch = [{ filePath: fp, chunks }];
        }
      } else if (tc.name === "apply_patch") {
        const fp = tc.args.filePath ?? tc.args.path ?? tc.args.file;
        const patchContent = tc.args.patchContent ?? tc.args.patch ?? tc.args.content;
        if (typeof fp === "string" && typeof patchContent === "string") {
          rawBatch = [{ filePath: fp, patchContent }];
        }
      }
    }
    if (rawBatch === undefined) return;
    let normalized = normalizeBatchArg(rawBatch);
    if (batchField === "filePaths" && Array.isArray(normalized)) {
      // Preserve per-file {path, offset, limit} entries: collapsing them to bare
      // strings here silently dropped the requested line ranges before the
      // read tool (which already honors them) ever saw the call.
      const cleaned: Array<string | { path: string; offset?: number; limit?: number }> = [];
      for (const entry of normalized) {
        if (typeof entry === "string") {
          const trimmed = entry.trim();
          if (trimmed.length > 0) cleaned.push(trimmed);
          continue;
        }
        if (entry && typeof entry === "object") {
          const entryPath = extractFilePath(entry);
          if (!entryPath) continue;
          const obj = entry as Record<string, unknown>;
          const entryOffset = typeof obj.offset === "number" && Number.isFinite(obj.offset) ? obj.offset : undefined;
          const entryLimit = typeof obj.limit === "number" && Number.isFinite(obj.limit) ? obj.limit : undefined;
          if (entryOffset !== undefined || entryLimit !== undefined) {
            cleaned.push({
              path: entryPath,
              ...(entryOffset !== undefined ? { offset: entryOffset } : {}),
              ...(entryLimit !== undefined ? { limit: entryLimit } : {}),
            });
          } else {
            cleaned.push(entryPath);
          }
        }
      }
      normalized = cleaned;
    }
    if (isReadTool && normalized.length === 0) {
      const singular = tc.args.filePath ?? tc.args.path ?? tc.args.file ?? tc.args.file_path;
      const singularPath = typeof singular === "string" ? singular.trim() : extractFilePath(singular);
      if (singularPath) normalized = [singularPath];
    }
    if (normalized.length > 0) {
      tc.args[batchField] = normalized;
    }
  }

  public static async executeTools(
    agent: Agent,
    toolCalls: ToolCall[],
    toolDefs: any[],
    filteredToolDefs: any[],
    supportsNativeTools: boolean,
    systemPrompt: string,
    signal?: AbortSignal
  ): Promise<ToolResult[]> {
    // Upfront normalization of batch arguments across all toolCalls
    for (const tc of toolCalls) {
      ToolExecutor.normalizeToolCallArgs(tc);
    }

    // Schedule safe read groups concurrently but preserve barriers around mutations,
    // shell commands, approval prompts, and unknown tools. Both modes use this scheduler.
    if (toolCalls.length > 1) {
      const schedule = buildToolCallSchedule(toolCalls, agent.worktreePath || agent.workingDirectory);
      if (schedule.length > 1 || schedule.some((group) => group.parallel)) {
        const orderedResults: ToolResult[] = [];
        for (const group of schedule) {
          if (signal?.aborted) {
            const err = new Error("AbortError");
            err.name = "AbortError";
            throw err;
          }
          if (group.parallel) {
            const groupResults = await mapConcurrentOrdered(
              group.calls,
              MAX_PARALLEL_TOOL_CALLS,
              async (toolCall) => await ToolExecutor.executeTools(
                agent,
                [toolCall],
                toolDefs,
                filteredToolDefs,
                supportsNativeTools,
                systemPrompt,
                signal,
              ),
              signal,
            );
            orderedResults.push(...groupResults.flat());
          } else {
            orderedResults.push(...await ToolExecutor.executeTools(
              agent,
              group.calls,
              toolDefs,
              filteredToolDefs,
              supportsNativeTools,
              systemPrompt,
              signal,
            ));
          }
        }
        return orderedResults;
      }
    }

    const toolResults: ToolResult[] = [];

    // Pre-resolve active tools once for the batch (avoids per-tool dynamic imports)
    let cachedActiveTools: any[] | undefined;
    try {
      cachedActiveTools = await agent.getActiveTools();
    } catch {}

    // Deduplicate autoCheckpoint: run once per batch if any tool is modifying
    const hasModifyingTool = toolCalls.some(tc => MODIFYING_TOOLS.includes(tc.name) && (!agent.restrictHeadlessTools || agent.headlessAllowedTools.has(tc.name)));
    if (hasModifyingTool) {
      (agent as any).autoCheckpoint("Pre-edit");
    }

    for (const tc of toolCalls) {
      if (signal?.aborted) {
        const err = new Error("AbortError");
        err.name = "AbortError";
        throw err;
      }
      ToolExecutor.normalizeToolCallArgs(tc);
      const description = getToolDescription(tc);
      agent.onEvent({ type: "tool_start", toolCall: tc, description });

      // Superagent CLI is controlled by YOLO mode (Full, Scoped, or interactive prompt approvals).
      // When YOLO is active, tool execution is governed by YOLO policies and YOLO blocklist,
      // bypassing desktop Access Manager / host permanent file policy.
      // MCP connections independently enforce permanent file policy in superagentMcpServer.
      const registeredFileBlock = isAgentYoloMode(agent)
        ? null
        : registeredFileToolGate(tc, agent.worktreePath || agent.workingDirectory);
      if (registeredFileBlock) {
        const blocked: ToolResult = {
          toolCallId: tc.id, name: tc.name,
          result: "Access denied by permanent host file policy: " + registeredFileBlock,
          isError: true,
        };
        toolResults.push(blocked);
        agent.onEvent({ type: "tool_end", toolResult: blocked, description });
        continue;
      }

      // The approval-request tool itself carries no file access: it must pass
      // this gate without granting anything (the handler sanitizes requests).
      if (tc.name !== "request_parent_approval" && agent.fileScope && agent.fileScope.length > 0) {
        const { validateToolCallAgainstFileScope } = await import("./fileScopeGuard.js");
        const scopeCheck = validateToolCallAgainstFileScope(
          agent.fileScope,
          tc,
          agent.worktreePath || agent.workingDirectory,
          {
            grantedPaths: (agent as any).grantedFileScope ?? [],
            grantedShellPatterns: (agent as any).grantedShellPatterns ?? [],
          }
        );
        if (!scopeCheck.allowed) {
          const canAskParent =
            ((agent as any).delegationDepth ?? 0) > 0 &&
            typeof (agent as any).onParentApprovalRequest === "function";
          const approvalHint = canAskParent
            ? `\nHint: call request_parent_approval with reason, requestedPaths/requestedTools/requestedShellPatterns, and an honest riskTier ("read"|"shell"|"write") to ask the parent agent for approval (requestId example: par_${Date.now().toString(36)}xxxx). Max 3 parent requests per subagent — do not spam. After approval, retry this original call yourself; approval never auto-retries it.`
            : "";
          const blocked: ToolResult = {
            toolCallId: tc.id,
            name: tc.name,
            result: `Error: Access denied by delegated fileScope. ${scopeCheck.reason || "Operation touches files outside allowed scope."}${approvalHint}`,
            isError: true,
          };
          toolResults.push(blocked);
          agent.onEvent({ type: "tool_end", toolResult: blocked, description });
          continue;
        }
      }

      const blockedRoot = blockedYoloToolCall(tc.args, agent.worktreePath || agent.workingDirectory);
      if (blockedRoot) {
        const denied: ToolResult = { toolCallId: tc.id, name: tc.name, result: `Access denied by YOLO blocklist: ${blockedRoot}`, isError: true };
        toolResults.push(denied);
        agent.onEvent({ type: "tool_end", toolResult: denied, description, toolCall: tc });
        continue;
      }

      if (agent.restrictHeadlessTools && !agent.headlessAllowedTools.has(tc.name)) {
        const denied: ToolResult = {
          toolCallId: tc.id,
          name: tc.name,
          result: `Headless job denied tool "${tc.name}" because it is not explicitly allowlisted for this job.`,
          isError: true,
        };
        toolResults.push(denied);
        agent.onEvent({ type: "tool_end", toolResult: denied, description, toolCall: tc });
        continue;
      }

      // Subagent -> parent approval: handled here (like ask_question) because
      // it must pause the subagent on a synchronous parent decision and apply
      // grants to the agent's session fields. Fail-closed inside the handler:
      // no callback, timeout, abort, or handler error all resolve to denied.
      if (tc.name === "request_parent_approval") {
        const { handleParentApprovalRequest } = await import("./parentApproval.js");
        const decision = await handleParentApprovalRequest(agent as any, tc.args ?? {}, signal);
        const approvalResult: ToolResult = {
          toolCallId: tc.id,
          name: tc.name,
          result: JSON.stringify(decision),
          ...(decision.decision === "approved" ? {} : { isError: true }),
        };
        toolResults.push(approvalResult);
        agent.onEvent({ type: "tool_end", toolResult: approvalResult, description, toolCall: tc });
        continue;
      }

      // Legacy direct single-file mutation tools stay in source for compatibility,
      // but are disabled in both modes. All file operations must use batch args.
      const requiredBatchField: Record<string, string> = {
        read: "filePaths",
        read_file: "filePaths",
        write_to_file: "files",
        write_file: "files",
        replace_file_content: "edits",
        multi_replace_file_content: "files",
        apply_patch: "patches",
      };
      const batchField = requiredBatchField[tc.name];

      const disabledSingleOperation = tc.name === "write" || tc.name === "edit" ||
        (batchField !== undefined && (!Array.isArray(tc.args?.[batchField]) || tc.args[batchField].length === 0));
      if (disabledSingleOperation) {
        const expected = batchField ? `${batchField}:[...]` : "write_to_file with files:[...] or replace_file_content with edits:[...]";
        const blocked: ToolResult = {
          toolCallId: tc.id,
          name: tc.name,
          result: `Error: Single-file invocation '${tc.name}' is disabled in both single and multi modes. Use ${expected}, even when processing just one file.`,
          isError: true,
        };
        toolResults.push(blocked);
        agent.onEvent({ type: "tool_end", toolResult: blocked, description });
        continue;
      }

      if (tc.name === "ask_question") {
        if (Array.isArray(tc.args.questions) && tc.args.questions.length > 0) {
          const normalizedQuestions: QuestionItem[] = tc.args.questions.map((q: any) => {
            const qObj = q as Record<string, any>;
            const qOpts = Array.isArray(qObj.options) ? qObj.options.map((o: any) => {
              if (typeof o === "string") return o;
              if (o && typeof o === "object") {
                const label = o["label"] ?? o["name"] ?? o["command"] ?? o["title"] ?? o["value"];
                if (label !== undefined) return String(label);
                return JSON.stringify(o);
              }
              return String(o);
            }) : [];
            return {
              question: String(qObj.question || ""),
              options: qOpts,
              isMultiSelect: !!(qObj.is_multi_select ?? qObj.isMultiSelect),
              inputType: qObj.inputType as "select" | "text" | "password" | undefined,
            };
          });

          if (normalizedQuestions.length === 1) {
            try {
              const q = normalizedQuestions[0];
              const selected = await (agent as any).onQuestion(q.question, q.options, q.isMultiSelect, undefined, q.inputType);
              const toolResult: ToolResult = {
                toolCallId: tc.id,
                name: tc.name,
                result: `User selected option: "${selected}"`,
              };
              toolResults.push(toolResult);
              agent.onEvent({ type: "tool_end", toolResult, description });
              continue;
            } catch (err: any) {
              const toolResult: ToolResult = {
                toolCallId: tc.id,
                name: tc.name,
                result: `Error getting user answer: ${err.message}`,
                isError: true,
              };
              toolResults.push(toolResult);
              agent.onEvent({ type: "tool_end", toolResult, description });
              continue;
            }
          }

          try {
            const selected = await (agent as any).onQuestion(normalizedQuestions);
            const toolResult: ToolResult = {
              toolCallId: tc.id,
              name: tc.name,
              result: `User selected options: ${JSON.stringify(selected)}`,
            };
            toolResults.push(toolResult);
            agent.onEvent({ type: "tool_end", toolResult, description });
            continue;
          } catch (err: any) {
            const toolResult: ToolResult = {
              toolCallId: tc.id,
              name: tc.name,
              result: `Error getting user answers: ${err.message}`,
              isError: true,
            };
            toolResults.push(toolResult);
            agent.onEvent({ type: "tool_end", toolResult, description });
            continue;
          }
        }

        let question = tc.args.question as string || "";
        let rawOptionsVal = tc.args.options;
        let isMultiSelect = tc.args.isMultiSelect as boolean | undefined;
        let inputType = tc.args.type as string | undefined;
        inputType = inputType === "text" || inputType === "password" ? inputType : undefined;

        const rawOptions = Array.isArray(rawOptionsVal)
          ? rawOptionsVal
          : (rawOptionsVal !== undefined && rawOptionsVal !== null ? [rawOptionsVal] : []);
        const options: string[] = rawOptions.map((o) => {
          if (typeof o === "string") return o;
          if (o && typeof o === "object") {
            const obj = o as Record<string, unknown>;
            const label = obj["label"] ?? obj["name"] ?? obj["command"] ?? obj["title"] ?? obj["value"];
            if (label !== undefined) return String(label);
            return JSON.stringify(o);
          }
          return String(o);
        });
        try {
          const selected = await (agent as any).onQuestion(question, options, isMultiSelect, undefined, inputType);
          const toolResult: ToolResult = {
            toolCallId: tc.id,
            name: tc.name,
            result: `User selected option: "${selected}"`,
          };
          toolResults.push(toolResult);
          agent.onEvent({ type: "tool_end", toolResult, description });
          continue;
        } catch (err: any) {
          const toolResult: ToolResult = {
            toolCallId: tc.id,
            name: tc.name,
            result: `Error getting user answer: ${err.message}`,
            isError: true,
          };
          toolResults.push(toolResult);
          agent.onEvent({ type: "tool_end", toolResult, description });
          continue;
        }
      }

      if (MODIFYING_TOOLS.includes(tc.name)) {
        const fileBatch = Array.isArray(tc.args.files) ? tc.args.files as Array<Record<string, any>> : [];
        const writeBatch = (tc.name === "write_to_file" || tc.name === "write_file") ? fileBatch : [];
        const editBatch = tc.name === "replace_file_content" && Array.isArray(tc.args.edits) ? tc.args.edits as Array<Record<string, any>> : [];

        const patchBatch = tc.name === "apply_patch" && Array.isArray(tc.args.patches) ? tc.args.patches as Array<Record<string, any>> : [];
        const rawPathOf = (entry: Record<string, any> | undefined): string => String(
          entry?.filePath ?? entry?.TargetFile ?? entry?.targetFile ?? entry?.target_file ?? entry?.path ?? entry?.file ?? "",
        );
        const targetEntries = tc.name === "replace_file_content" ? editBatch
          : tc.name === "apply_patch" ? patchBatch
          : (tc.name === "write_to_file" || tc.name === "write_file" || tc.name === "multi_replace_file_content") ? (tc.args.files as Array<Record<string, any>> || [])
          : [];
        const rawTargets = targetEntries.map(rawPathOf);
        if (rawTargets.some((target) => !target.trim())) {
          const blocked: ToolResult = {
            toolCallId: tc.id,
            name: tc.name,
            result: `Error: Every entry in ${tc.name} batch must include a non-empty file path.`,
            isError: true,
          };
          toolResults.push(blocked);
          agent.onEvent({ type: "tool_end", toolResult: blocked, description });
          continue;
        }
        const effectiveWsForMod = agent.worktreePath || agent.workingDirectory;
        const filePath = rawTargets[0] || String(tc.args.outputPath ?? tc.args.outputPrefix ?? tc.args.filePath ?? tc.args.file_path ?? tc.args.TargetFile ?? "");
        if (isAgentYoloMode(agent) && (isAgentFullYoloMode(agent) || isToolCallWithinYoloScope(tc, effectiveWsForMod))) {
          agent.simpleTaskApproved = true;
        }

        if (agent.isSimpleTask && !agent.simpleTaskApproved) {
          const filename = path.basename(filePath);
          try {
            const selected = await (agent as any).onQuestion(
              `Agent is about to modify ${filename}. Proceed with modifications?`,
              ["Yes", "No"]
            );
            if (selected === "Yes") {
              agent.simpleTaskApproved = true;
            } else {
              const blocked: ToolResult = {
                toolCallId: tc.id,
                name: tc.name,
                result: `Error: User rejected modification of ${filename}.`,
                isError: true,
              };
              toolResults.push(blocked);
              agent.onEvent({ type: "tool_end", toolResult: blocked, description });
              continue;
            }
          } catch (err: any) {
            const blocked: ToolResult = {
              toolCallId: tc.id,
              name: tc.name,
              result: `Error: Modification confirmation failed: ${err.message}`,
              isError: true,
            };
            toolResults.push(blocked);
            agent.onEvent({ type: "tool_end", toolResult: blocked, description });
            continue;
          }
        }

      }

      if (
        tc.name === "bash" || tc.name === "run_command" || tc.name === "run_background_process"
      ) {
        const effectiveWorkspace = agent.worktreePath || agent.workingDirectory;
        const isModelCfgForCmd = isModelConfigAccess(tc, effectiveWorkspace);
        const withinYoloForCommand = isAgentFullYoloMode(agent) || (isAgentYoloMode(agent) && isToolCallWithinYoloScope(tc, effectiveWorkspace) && !isModelCfgForCmd);

        if (isDangerousCommand(tc.args.command as string) && !agent.allowSessionDangerous && !withinYoloForCommand) {
          const approved = await (agent as any).onPermission(tc, description);
          if (approved === "session") {
            agent.allowSessionDangerous = true;
          } else if (!approved) {
            const denied: ToolResult = {
              toolCallId: tc.id,
              name: tc.name,
              result: "User denied permission for this command.",
              isError: true,
            };
            try {
              const { appendToolsErrorLog } = await import("../tools/state.js");
              appendToolsErrorLog(agent.tier, agent.delegationDepth, tc.name, denied.result, { command: tc.args.command as string, reason: "user_permission_denied" });
            } catch {}
            (agent as any).emitViolation("user_permission_denied", tc.name, `Dangerous command denied by user/permission handler: "${tc.args.command as string}"`, "critical", { command: tc.args.command as string });
            toolResults.push(denied);
            agent.onEvent({ type: "tool_end", toolResult: denied, description });
            continue;
          }
        }
      }

      const effectiveWorkspace = agent.worktreePath || agent.workingDirectory;
      const isModelCfg = isModelConfigAccess(tc, effectiveWorkspace);
      const isEnvFile = !isModelCfg && isSensitiveEnvFileAccess(tc);
      const isFileWriteTool = MODIFYING_TOOLS.includes(tc.name);
      const withinYoloScope = isAgentFullYoloMode(agent) || (isAgentYoloMode(agent) && isToolCallWithinYoloScope(tc, effectiveWorkspace) && !isModelCfg);
      const needsPermission = isAgentFullYoloMode(agent)
        ? false
        : isModelCfg
        ? true
        : withinYoloScope
        ? false
        : isEnvFile
        ? !agent.allowSessionEnvAccess
        : isToolCallOutOfBounds(tc, effectiveWorkspace) &&
          (isFileWriteTool ? !agent.allowSessionFileWriteOutOfBounds : !agent.allowSessionOutOfBounds);
      if (needsPermission) {
        let details = "";
        if (tc.args) {
          const cmd = (tc.args.command ?? tc.args.cmd) as string | undefined;
          const targetPath = (tc.args.filePath ?? tc.args.file_path ?? tc.args.TargetFile ?? tc.args.path ?? tc.args.DirectoryPath ?? tc.args.SearchPath ?? tc.args.AbsolutePath) as string | undefined;
          const cwd = tc.args.cwd as string | undefined;
          const detailsParts: string[] = [];
          if (cmd) detailsParts.push(`Command: "${cmd}"`);
          if (targetPath) detailsParts.push(`Target Path: "${targetPath}"`);
          if (cwd) detailsParts.push(`CWD: "${cwd}"`);
          if (detailsParts.length > 0) {
            details = `\n  Details:\n    - ${detailsParts.join("\n    - ")}`;
          }
        }

        const permMessage = isModelCfg
          ? `⚠️  Protected file access detected: model-config.json contains your API keys and model presets. Tool "${tc.name}" is attempting to access this file. This requires your explicit permission.`
          : isEnvFile
          ? `⚠️  Sensitive file access detected: Tool "${tc.name}" is attempting to access a .env file which may contain API keys, database credentials, or other secrets. This requires your explicit permission.`
          : isFileWriteTool
          ? `⚠️  Out-of-bounds FILE WRITE detected: Tool "${tc.name}" is attempting to write a file OUTSIDE the workspace directory.${details}\n\n  ⚠️  WARNING: "Allow for This Session" for file writes grants permanent bypass for all future out-of-bounds writes this session.`
          : `Out-of-bounds access detected for tool: ${tc.name}. Requires permission to access files/directories/processes outside the workspace.${details}`;
        const approved = await (agent as any).onPermission(
          tc,
          permMessage
        );
        if (!isModelCfg && !isEnvFile && isFileWriteTool && approved === "session") {
          agent.allowSessionFileWriteOutOfBounds = true;
        } else if (!isModelCfg && !isEnvFile && !isFileWriteTool && approved === "session") {
          agent.allowSessionOutOfBounds = true;
        } else if (!isModelCfg && isEnvFile && approved === "session") {
          agent.allowSessionEnvAccess = true;
        } else if (!approved) {
          const blocked: ToolResult = {
            toolCallId: tc.id,
            name: tc.name,
            result: `Error: Access denied. Permission denied to access files/directories/processes outside the workspace directory: ${effectiveWorkspace}`,
            isError: true,
          };
          try {
            const { appendToolsErrorLog } = await import("../tools/state.js");
            appendToolsErrorLog(agent.tier, agent.delegationDepth, tc.name, blocked.result, { workspace: effectiveWorkspace, reason: "out_of_bounds_denied" });
          } catch {}
          (agent as any).emitViolation("out_of_bounds_denied", tc.name, `Access outside workspace denied by user/permission handler.`, "critical", { workspace: effectiveWorkspace });
          toolResults.push(blocked);
          agent.onEvent({ type: "tool_end", toolResult: blocked, description });
          continue;
        }
      }

      const effectiveCwd = agent.workingDirectory;

      const toolResult = await executeToolCall(
        tc,
        effectiveCwd,
        signal,
        cachedActiveTools
      );
      if (signal?.aborted) {
        const err = new Error("AbortError");
        err.name = "AbortError";
        throw err;
      }
      toolResults.push(toolResult);
      agent.onEvent({ type: "tool_end", toolResult, description, toolCall: tc });
    }

    // Centralized runtime tracking for preferParallel counters + circuit breaker.
    // Runs for every result (executed and blocked/denied alike): the sequential
    // loop pushes exactly one result per tool call, in order, so index pairing
    // with toolCalls is exact. The parallel path above recurses into this
    // function per group, so it is tracked there and must not be re-tracked.
    for (let i = 0; i < toolResults.length; i++) {
      const trackedResult = toolResults[i];
      const trackedCall = toolCalls[i];
      if (!trackedCall) continue;
      // Delegation: first invoke_subagent on a prefer-parallel turn counts once.
      if (trackedCall.name === "invoke_subagent") {
        if (!agent.hasDelegatedThisTurn && agent.initialPreferParallel) {
          agent.parallelDelegatedTurns++;
        }
        agent.hasDelegatedThisTurn = true;
      }
      // Solo work steps: discovery/management iterations do not count toward
      // the parallel-delegation nudge threshold.
      if (isSoloWorkStepTool(trackedCall.name)) {
        agent.soloWorkStepsThisTurn++;
      }
      // Circuit breaker: track consecutive identical failures.
      if (trackedResult.isError) {
        const resultText = typeof trackedResult.result === "string" ? trackedResult.result : JSON.stringify(trackedResult.result ?? "");
        const signature = failureSignature(trackedCall.name, resultText);
        if (signature === agent.lastFailureSignature) {
          agent.consecutiveSameFailureCount++;
        } else {
          agent.lastFailureSignature = signature;
          agent.consecutiveSameFailureCount = 1;
        }
      } else {
        agent.lastFailureSignature = "";
        agent.consecutiveSameFailureCount = 0;
      }
    }

    return toolResults;
  }
}
