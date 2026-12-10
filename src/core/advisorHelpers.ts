import { createHash } from "node:crypto";
import type { ToolCall, ToolResult } from "./conversation.js";
import { snapshotStore } from "./tools/chromeCdpHelpers.js";
import { normalizeBatchArg, extractFilePath } from "./permissions.js";

export const WRITE_TOOLS = new Set([
  "write_to_file",
  "replace_file_content",
  "multi_replace_file_content",
  "apply_patch",
  "patch",
  "edit_file",
  "edit",
  "write",
  "write_file",
  "superagent_write_file",
  "superagent_write_files",
  "superagent_replace_file_content",
  "superagent_apply_patch",
  "pdf_edit",
  "pdf_split",
  "pdf_render",
  "pdf_redact_raster",
  "pdf_edit_vector_exact",
  "pdf_sign",
  "pdf_ocr_searchable",
]);

export const READ_TOOLS = new Set([
  "read",
  "view_file",
  "view",
  "cat",
  "read_file",
  "superagent_read_file",
  "superagent_read_files",
  "pdf_inspect",
  "pdf_extract",
  "pdf_verify",
  "pdf_verify_signature",
]);

/**
 * Read-only research/discovery tools. An alternating cycle made up solely of
 * these tools is re-inspection (read -> grep -> read), not stagnation: the
 * advisor records telemetry only and never warns/pauses or lowers health for
 * it. LoopProgressGuard remains the hard stop for true period-2 loops.
 */
export const READ_ONLY_RESEARCH_TOOLS = new Set([
  ...READ_TOOLS,
  "grep",
  "grep_search",
  "ripgrep_search",
  "glob",
  "list_dir",
  "list_directory",
  "read_document",
  "get_skills",
  "list_tools",
  "describe_tool",
]);

export function isReadOnlyResearchTool(name: string): boolean {
  const normalized = name.toLowerCase().replace(/^default_api:/, "");
  return READ_ONLY_RESEARCH_TOOLS.has(normalized);
}

/**
 * Tools that run shell commands. A command that failed twice within the pattern
 * TTL is usually an expected failure the agent is fixing (a red test), not a
 * misuse of the tool signature, so pattern memory must not pre-warn on them.
 */
export const COMMAND_RUNNER_TOOLS = new Set([
  "run_command",
  "bash",
  "bash_command",
  "shell",
  "execute_command",
  "run_shell_command",
  "exec_command",
  "powershell",
]);

export function isCommandRunnerTool(name: string): boolean {
  const normalized = name.startsWith("default_api:") ? name.slice(12) : name;
  return COMMAND_RUNNER_TOOLS.has(normalized.toLowerCase());
}

export interface ReadTarget {
  filePath: string;
  rangeKey: string;
  rangeLabel: string;
  isChunk: boolean;
}

export interface HistoryEntry {
  callKey: string;
  toolNames: string[];
  resultSig: string;
  isMutating: boolean;
}

export interface CycleDetectionResult {
  detected: boolean;
  isPause: boolean;
  cyclePeriod: number;
  occurrences: number;
  toolNames: string[];
  targetDetails?: string;
}

const POLLING_STATUS_ACTIONS = new Set(["list", "status", "report", "logs", "violations"]);
const BG_PROCESS_ACTIONS = new Set(["list", "status", "stream", "logs", "log", "tail", "head", "read", "slice", "grep", "search", "list_logs"]);

/**
 * Truncates and sanitizes large payload parameters to keep callKey fingerprinting
 * memory-efficient and fast (under 1ms even for 1MB+ file contents or image base64).
 */
export function sanitizeToolArgsForFingerprint(args: unknown): unknown {
  if (args === null || typeof args !== "object") {
    return args;
  }
  if (Array.isArray(args)) {
    return args.slice(0, 20).map(sanitizeToolArgsForFingerprint);
  }
  const source = args as Record<string, unknown>;
  const result: Record<string, unknown> = {};

  for (const [key, val] of Object.entries(source)) {
    if (typeof val === "string") {
      // Truncate huge code or image payloads while keeping identity keys intact
      if (val.length > 256) {
        result[key] = `${val.slice(0, 128)}...[len:${val.length}]`;
      } else {
        result[key] = val;
      }
    } else if (typeof val === "object" && val !== null) {
      result[key] = sanitizeToolArgsForFingerprint(val);
    } else {
      result[key] = val;
    }
  }
  return result;
}

/**
 * Fast stable JSON serialization with sorted keys and payload truncation.
 */
export function sortedJsonStringify(obj: unknown): string {
  const sanitized = sanitizeToolArgsForFingerprint(obj);
  if (sanitized === null || typeof sanitized !== "object" || Array.isArray(sanitized)) {
    return JSON.stringify(sanitized);
  }
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(sanitized as Record<string, unknown>).sort()) {
    sorted[key] = (sanitized as Record<string, unknown>)[key];
  }
  return JSON.stringify(sorted);
}

/**
 * Generates a fast, memory-bounded call key string for single or batched tool calls.
 */
export function buildCallKey(toolCalls: ToolCall[]): string {
  if (toolCalls.length === 0) return "";
  if (toolCalls.length === 1) {
    const tc = toolCalls[0];
    return `${tc.name}:${sortedJsonStringify(tc.args)}`;
  }
  const callKeys = new Array<string>(toolCalls.length);
  for (let i = 0; i < toolCalls.length; i++) {
    const tc = toolCalls[i];
    callKeys[i] = `${tc.name}:${sortedJsonStringify(tc.args)}`;
  }
  callKeys.sort();
  return callKeys.join("|");
}

export function extractReadTargets(tc: ToolCall): ReadTarget[] {
  const targets: ReadTarget[] = [];
  if (!tc.args || typeof tc.args !== "object") return targets;
  const args = tc.args as Record<string, unknown>;

  const globalOffset = args.offset !== undefined ? Number(args.offset) : undefined;
  const globalLimit = args.limit !== undefined ? Number(args.limit) : undefined;
  const globalStartLine =
    args.StartLine !== undefined ? Number(args.StartLine)
    : args.start_line !== undefined ? Number(args.start_line)
    : args.startLine !== undefined ? Number(args.startLine)
    : args.line_start !== undefined ? Number(args.line_start)
    : undefined;
  const globalEndLine =
    args.EndLine !== undefined ? Number(args.EndLine)
    : args.end_line !== undefined ? Number(args.end_line)
    : args.endLine !== undefined ? Number(args.endLine)
    : args.line_end !== undefined ? Number(args.line_end)
    : undefined;
  const globalContentOffset = args.ContentOffset !== undefined ? Number(args.ContentOffset) : undefined;

  const buildRange = (
    offset?: number,
    limit?: number,
    startLine?: number,
    endLine?: number,
    contentOffset?: number
  ): { rangeKey: string; rangeLabel: string; isChunk: boolean } => {
    if (startLine !== undefined || endLine !== undefined) {
      const s = startLine ?? 1;
      const e = endLine !== undefined ? String(endLine) : "end";
      return {
        rangeKey: `lines:${s}-${e}`,
        rangeLabel: `lines ${s}-${e}`,
        isChunk: true,
      };
    }
    if (offset !== undefined || limit !== undefined) {
      const o = offset ?? 1;
      const l = limit !== undefined ? String(limit) : "all";
      return {
        rangeKey: `offset:${o},limit:${l}`,
        rangeLabel: `offset ${o}, limit ${l}`,
        isChunk: true,
      };
    }
    if (contentOffset !== undefined) {
      return {
        rangeKey: `contentOffset:${contentOffset}`,
        rangeLabel: `byte offset ${contentOffset}`,
        isChunk: true,
      };
    }
    return {
      rangeKey: "full",
      rangeLabel: "entire file",
      isChunk: false,
    };
  };

  const addPath = (
    rawPath: string,
    itemOffset?: number,
    itemLimit?: number,
    itemStartLine?: number,
    itemEndLine?: number
  ) => {
    if (!rawPath || typeof rawPath !== "string") return;
    const off = itemOffset ?? globalOffset;
    const lim = itemLimit ?? globalLimit;
    const sLine = itemStartLine ?? globalStartLine;
    const eLine = itemEndLine ?? globalEndLine;
    const { rangeKey, rangeLabel, isChunk } = buildRange(off, lim, sLine, eLine, globalContentOffset);
    targets.push({
      filePath: rawPath,
      rangeKey,
      rangeLabel,
      isChunk,
    });
  };

  if (typeof args.filePath === "string") addPath(args.filePath);
  if (typeof args.path === "string") addPath(args.path);
  if (typeof args.AbsolutePath === "string") addPath(args.AbsolutePath);

  const rawFilePaths = normalizeBatchArg(args.filePaths);
  for (const item of rawFilePaths) {
    if (typeof item === "string") {
      addPath(item);
    } else if (item && typeof item === "object") {
      const itemObj = item as Record<string, unknown>;
      const p = extractFilePath(itemObj) ?? (typeof itemObj.path === "string" ? itemObj.path : typeof itemObj.filePath === "string" ? itemObj.filePath : undefined);
      if (p) {
        const itemOff = itemObj.offset !== undefined ? Number(itemObj.offset) : undefined;
        const itemLim = itemObj.limit !== undefined ? Number(itemObj.limit) : undefined;
        const itemStart =
          itemObj.StartLine !== undefined ? Number(itemObj.StartLine)
          : itemObj.start_line !== undefined ? Number(itemObj.start_line)
          : itemObj.startLine !== undefined ? Number(itemObj.startLine)
          : undefined;
        const itemEnd =
          itemObj.EndLine !== undefined ? Number(itemObj.EndLine)
          : itemObj.end_line !== undefined ? Number(itemObj.end_line)
          : itemObj.endLine !== undefined ? Number(itemObj.endLine)
          : undefined;
        addPath(p, itemOff, itemLim, itemStart, itemEnd);
      }
    }
  }

  const rawFiles = normalizeBatchArg(args.files);
  for (const item of rawFiles) {
    const p = extractFilePath(item);
    if (p) addPath(p);
  }

  // Shell-mediated reads (`sed -n 'A,Bp' file`, `cat file`, `head`/`tail`)
  // were invisible to read-repeat tracking: the model could re-read the same
  // slice through bash forever without ever touching the `read` tool.
  if (isCommandRunnerTool(tc.name)) {
    const command = typeof args.command === "string" ? args.command : "";
    if (command) targets.push(...extractShellReadTargets(command));
  }

  return targets;
}

const stripShellQuotes = (token: string): string => token.replace(/^['"]+|['"]+$/g, "");

/**
 * Extract file read targets from simple shell read commands. Conservative by
 * design: only `sed` (quoted script or numeric address), `cat`, `head`, and
 * `tail` segments are recognised, redirections cut the segment, and unknown
 * shapes contribute nothing rather than guessing.
 */
export function extractShellReadTargets(command: string): ReadTarget[] {
  const targets: ReadTarget[] = [];
  for (const rawSegment of command.split(/&&|\|\||;|\|/)) {
    const segment = rawSegment.split(">")[0].trim();
    if (!segment) continue;

    const sed = /^sed\s+(?:-\S+\s+)*['"]([^'"]+)['"]\s+(.+)$/.exec(segment)
      ?? /^sed\s+(?:-\S+\s+)*([0-9,/+$]+)\s+(.+)$/.exec(segment);
    if (sed) {
      for (const tok of sed[2].split(/\s+/).filter((t) => t && !t.startsWith("-"))) {
        targets.push({
          filePath: stripShellQuotes(tok),
          rangeKey: `sed:${sed[1]}`,
          rangeLabel: `lines ${sed[1]}`,
          isChunk: true,
        });
      }
      continue;
    }

    const cat = /^cat\s+(.+)$/.exec(segment);
    if (cat) {
      for (const tok of cat[1].split(/\s+/).filter((t) => t && !t.startsWith("-"))) {
        targets.push({
          filePath: stripShellQuotes(tok),
          rangeKey: "full",
          rangeLabel: "entire file",
          isChunk: false,
        });
      }
      continue;
    }

    const headTail = /^(head|tail)\s+(.*)$/.exec(segment);
    if (headTail) {
      const tool = headTail[1];
      let rest = headTail[2];
      let countSpec = "default";
      const countFlag = /(?:^|\s)(?:-n\s*(\d+)|--lines[=\s](\d+)|-(\d+))(?=\s|$)/.exec(rest);
      if (countFlag) {
        countSpec = countFlag[1] ?? countFlag[2] ?? countFlag[3] ?? countSpec;
        rest = `${rest.slice(0, countFlag.index)} ${rest.slice(countFlag.index + countFlag[0].length)}`;
      }
      for (const tok of rest.split(/\s+/).filter((t) => t && !t.startsWith("-"))) {
        targets.push({
          filePath: stripShellQuotes(tok),
          rangeKey: `${tool}:${countSpec}`,
          rangeLabel: `${tool} ${countSpec}`,
          isChunk: true,
        });
      }
    }
  }
  return targets;
}

export function extractReadPaths(tc: ToolCall): string[] {
  return extractReadTargets(tc).map(t => t.filePath);
}

export function isPollingOrStatusCall(name: string, args: any): boolean {
  const normalizedName = name.startsWith("default_api:") ? name.slice(12) : name;

  switch (normalizedName) {
    case "manage_subagents":
    case "manage_superagents": {
      const action = args?.action;
      return typeof action === "string" && POLLING_STATUS_ACTIONS.has(action);
    }
    case "manage_background_process": {
      const action = args?.action;
      return typeof action === "string" && BG_PROCESS_ACTIONS.has(action);
    }
    case "inspect_background_log":
    case "view_background_processes":
      return true;
    case "manage_task": {
      const action = args?.action;
      return action === "status" || action === "list";
    }
    default:
      return false;
  }
}

export function hasStateMutatingAction(toolCalls: ToolCall[], toolResults: ToolResult[]): boolean {
  for (let i = 0; i < toolCalls.length; i++) {
    const tc = toolCalls[i];
    const res = toolResults.find(r => r.toolCallId === tc.id) || toolResults[i];
    if (res?.isError) continue;

    const name = tc.name.toLowerCase();
    if (WRITE_TOOLS.has(name)) return true;

    if (name === "control_chrome_cdp") {
      const args = tc.args as Record<string, unknown> | undefined;
      const cmd = String(args?.command || args?.cmd || "").toLowerCase();
      if (["navigate", "click", "type", "activate", "new_tab", "close_tab", "scroll", "submit", "key", "wait_for"].includes(cmd)) {
        return true;
      }
    }
    if (name === "control_chrome_vision") {
      const args = tc.args as Record<string, unknown> | undefined;
      const cmd = String(args?.command || args?.cmd || "").toLowerCase();
      if (["click_label", "type_label", "press_key"].includes(cmd)) {
        return true;
      }
    }
    if (name.startsWith("chrome_") || name.includes("remote_chrome")) {
      if (["click", "type", "navigate", "select", "submit", "open_tab", "close_tab", "press"].some(a => name.includes(a))) {
        return true;
      }
    }
    if (name.includes("invoke_subagent") || name.includes("invoke_superagent") || name.includes("merge_superagents")) {
      return true;
    }
  }
  return false;
}

export function computeResultSignature(toolResults: ToolResult[]): string {
  if (!toolResults || toolResults.length === 0) return "";
  // Hash the whole payload: tool outputs frequently share a long prefix (JSON
  // envelopes, page headers) while their status changed further down. A prefix
  // fingerprint reported those changed steps as a cycle. Mirrors the exact
  // hashing contract of LoopProgressGuard.
  const digest = createHash("sha256");
  for (const result of toolResults) {
    digest.update(result.name);
    digest.update("\u0000");
    digest.update(result.isError ? "\u0001" : "\u0002");
    digest.update(typeof result.result === "string" ? result.result : String(result.result ?? ""));
    digest.update("\u0003");
  }
  return digest.digest("hex");
}

/**
 * Extracts human-readable target details from a set of callKeys in a cycle
 * (e.g. element index, selector, target URL, or target file).
 */
export function extractCycleTargetDetails(callKeys: string[]): string | undefined {
  for (const ck of callKeys) {
    // Check for element index (e.g. "index": 31, \"index\": 31, or index: 31)
    const indexMatch = ck.match(/\\*"?index\\*"?\s*:\s*(\d+)/i);
    if (indexMatch) {
      return `element [${indexMatch[1]}]`;
    }
    // Check for CSS selector
    const selectorMatch = ck.match(/\\*"?selector\\*"?\s*:\s*\\*"?([^"\\{}]+)\\*"?/i);
    if (selectorMatch) {
      return `selector '${selectorMatch[1].trim()}'`;
    }
    // Check for URL
    const urlMatch = ck.match(/\\*"?url\\*"?\s*:\s*\\*"?([^"\\{}]+)\\*"?/i);
    if (urlMatch) {
      return `url '${urlMatch[1].trim()}'`;
    }
    // Check for filePaths array (batch read): report the first element, not '['
    const filePathsMatch = ck.match(/\\*"?filePaths\\*"?\s*:\s*\[\s*\\*"?([^"\\{}[\]]+)/i);
    if (filePathsMatch) {
      const parts = filePathsMatch[1].trim().replace(/\\/g, "/").split("/");
      return `file '${parts[parts.length - 1]}'`;
    }
    // Check for filePath, TargetFile, path, or filePaths
    const fileMatch = ck.match(/\\*"?(?:filePath|TargetFile|path|filePaths)\\*"?\s*:\s*\\*"?([^"\\{}]+)\\*"?/i);
    if (fileMatch) {
      const parts = fileMatch[1].trim().replace(/\\/g, "/").split("/");
      return `file '${parts[parts.length - 1]}'`;
    }
  }
  return undefined;
}

/**
 * Extracts candidate alternative interactive elements from the active DOM snapshot
 * to recommend to the agent when it is looping or repeating actions on a single target.
 */
export function getCandidateBrowserElements(excludedTargetDetails?: string, limit: number = 3): string[] {
  try {
    if (!snapshotStore || snapshotStore.size === 0) return [];
    const excludedIndexMatch = excludedTargetDetails?.match(/element \[(\d+)\]/i);
    const excludedIndex = excludedIndexMatch ? parseInt(excludedIndexMatch[1], 10) : undefined;

    const allEntries = Array.from(snapshotStore.values());
    const latestEntries = allEntries[allEntries.length - 1];
    if (!latestEntries || !Array.isArray(latestEntries)) return [];

    const candidates: string[] = [];
    for (const e of latestEntries) {
      if (excludedIndex !== undefined && e.index === excludedIndex) continue;
      const tag = (e.tag || "").toLowerCase();
      const role = (e.role || "").toLowerCase();
      const type = (e.type || "").toLowerCase();
      const isActionable =
        tag === "button" ||
        tag === "select" ||
        role === "button" ||
        role === "combobox" ||
        (tag === "input" && type !== "hidden") ||
        tag === "a";

      if (isActionable) {
        const rawLabel = (e.text || e.placeholder || e.ariaLabel || "").trim();
        const label = rawLabel.length > 28 ? rawLabel.slice(0, 25) + "..." : rawLabel;
        const labelPart = label ? ` "${label}"` : "";
        candidates.push(`[${e.index}] <${tag}>${labelPart}`);
        if (candidates.length >= limit) break;
      }
    }
    return candidates;
  } catch {
    return [];
  }
}

export function generateCycleSuggestion(toolNames: string[], targetDetails?: string): string {
  const isBrowser = toolNames.some(t => t.includes("chrome") || t.includes("browser") || t.includes("url"));
  if (isBrowser) {
    if (targetDetails) {
      const candidates = getCandidateBrowserElements(targetDetails);
      const candStr = candidates.length > 0 ? ` Candidate alternative elements: ${candidates.join(", ")}.` : "";
      return `Do not alternate between the same repeated browser actions on ${targetDetails}. Target state is unchanged.${candStr} Interact with a different element, run 'check_form', scroll, or summarize findings.`;
    }
    return "Do not alternate between the same repeated browser actions. Try a different interaction or summarize your findings.";
  }
  const isSearchOrRead = toolNames.some(t => t.includes("read") || t.includes("grep") || t.includes("find") || t.includes("list") || t.includes("view"));
  if (isSearchOrRead) {
    if (targetDetails) {
      return `Do not alternate between repeated search or read calls on ${targetDetails}. Synthesize collected findings or change your search criteria.`;
    }
    return "Do not alternate between repeated search or read calls. Synthesize collected findings or change your search criteria.";
  }
  const isEdit = toolNames.some(t => WRITE_TOOLS.has(t.toLowerCase()));
  if (isEdit) {
    if (targetDetails) {
      return `Do not alternate between repeated failing edits on ${targetDetails}. Inspect file contents directly before attempting another edit.`;
    }
    return "Do not alternate between repeated failing edits. Inspect file contents directly before attempting another edit.";
  }
  if (targetDetails) {
    return `Do not alternate between repeated tool calls on ${targetDetails}. Change strategy, use alternative tools, or conclude your task.`;
  }
  return "Do not alternate between repeated tool calls. Change strategy, use alternative tools, or conclude your task.";
}

export function generateRecoverySuggestion(toolNames: string[], hasError: boolean, targetDetails?: string): string {
  if (toolNames.some(t => t.includes("chrome") || t.includes("browser"))) {
    if (targetDetails) {
      const candidates = getCandidateBrowserElements(targetDetails);
      const candStr = candidates.length > 0 ? ` Candidate alternative elements: ${candidates.join(", ")}.` : "";
      return hasError
        ? `Check Chrome connection, target tab, or selector syntax before retrying browser action on ${targetDetails}.${candStr}`
        : `Page content or state has not changed after interacting with ${targetDetails}. Do not repeat action on ${targetDetails}.${candStr} Try checking form readiness with 'check_form', navigating to another URL, or interacting with an alternative element.`;
    }
    return hasError
      ? "Check Chrome connection, target tab, or selector syntax before retrying browser action."
      : "Page content or state has not changed. Try navigating to another URL, interacting with a different element, or summarizing audit findings.";
  }
  if (toolNames.includes("edit") || toolNames.includes("replace_file_content")) {
    if (targetDetails) {
      return hasError
        ? `Check exact string match or line range using 'read' before editing ${targetDetails}.`
        : `The file ${targetDetails} might already contain the requested changes. Verify file content using 'read'.`;
    }
    return hasError
      ? "Check exact string match or line range using 'read' before editing."
      : "The file might already contain the requested changes. Verify file content using 'read'.";
  }
  if (toolNames.includes("run_command") || toolNames.includes("bash")) {
    return "Check command syntax, dependencies, or environment variables.";
  }
  if (toolNames.includes("manage_subagents")) {
    return "Use 'schedule' or allow subagent background execution to proceed without continuous polling.";
  }
  if (targetDetails) {
    return `Try an alternative tool or read relevant context before repeating the action on ${targetDetails}.`;
  }
  return "Try an alternative tool or read relevant context before repeating the action.";
}

/**
 * Rigorous Period-2 and Period-3 cycle detector.
 * Returns a CycleDetectionResult only when actions oscillate with identical call keys AND results.
 */
export function detectCycle(
  history: HistoryEntry[],
  warningThreshold: number,
  pauseThreshold: number
): CycleDetectionResult | null {
  const n = history.length - 1;
  if (n < 4) return null;

  for (const P of [2, 3]) {
    const minStepsForWarning = (warningThreshold - 1) * P + 1;
    if (history.length < minStepsForWarning) continue;

    // Check distinct call keys within one period
    const periodKeys = new Set<string>();
    for (let i = 0; i < P; i++) {
      periodKeys.add(history[n - i].callKey);
    }
    if (periodKeys.size !== P) {
      continue;
    }

    let matchCount = 0;
    let allResultsMatch = true;
    for (let k = 0; k <= n; k++) {
      const current = history[n - k];
      const expected = history[n - (k % P)];

      if (current.callKey !== expected.callKey) {
        break;
      }
      if (current.resultSig !== expected.resultSig) {
        allResultsMatch = false;
        break;
      }
      matchCount++;
    }

    if (!allResultsMatch) {
      continue;
    }

    const occurrences = Math.floor(matchCount / P) + (matchCount % P > 0 ? 1 : 0);

    if (occurrences >= warningThreshold) {
      const toolNamesSet = new Set<string>();
      for (let i = 0; i < matchCount; i++) {
        for (const name of history[n - i].toolNames) {
          toolNamesSet.add(name);
        }
      }
      const targetDetails = extractCycleTargetDetails(Array.from(periodKeys));
      return {
        detected: true,
        isPause: occurrences >= pauseThreshold,
        cyclePeriod: P,
        occurrences,
        toolNames: Array.from(toolNamesSet),
        targetDetails,
      };
    }
  }

  return null;
}
