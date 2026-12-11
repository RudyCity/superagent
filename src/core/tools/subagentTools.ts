import { Tool, SubagentInstance } from "./types.js";
import { classifyDelegationReport, delegationReportFailed, verifyDelegationCompletion } from "./delegationOutcome.js";
import { formatUnknownActionError } from "./helpers.js";
import { agentLocalStorage } from "../agentLocalStorage.js";

const MAX_LOG_ENTRIES = 500;

function appendCapped<T>(arr: T[], item: T, max: number = MAX_LOG_ENTRIES): void {
  arr.push(item);
  if (arr.length > max) {
    arr.splice(0, arr.length - max);
  }
}
import { inheritTlineChildScope, recordTlineChildToolEvent } from "../channels/tlineAgentTimeline.js";
function contentToString(content: unknown): string {
  if (!content) return "";
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((p: any) => (p && p.type === "text" ? p.text : "[image]")).join(" ");
}
import { resolveCarriageReturns } from "../../utils/text.js";
import fs from "fs";
import path from "path";
import os from "os";
import { isDestructiveCommand } from "../requestClassifier.js";
import { persistSubagentTranscript } from "../../utils/subagentTranscriptFile.js";
import { startTeamHeartbeat, stopTeamHeartbeat } from "../team/teamHeartbeat.js";
import { narrowFileScope, renderFileScopeBlock } from "../team/teamFileScope.js";
import { startInboxPump, stopInboxPump } from "../team/teamInboxPump.js";
import { countActiveClaims } from "../team/teamStoreOps.js";
import { settleTeamTask } from "../team/teamSettlement.js";
import {
  buildDeadlineNudge,
  buildStallNudge,
  buildSubagentStallMessage,
  buildSubagentTaskBrief,
  buildSubagentTimeoutMessage,
  canSpawnSubagent,
  evaluateSubagentStall,
  SUBAGENT_CONTEXT_SNIPPET_CHARS,
  SUBAGENT_DEADLINE_NUDGE_RATIO,
  SUBAGENT_STALL_POLL_MS,
} from "./subagentBudget.js";
import { isSimpleTaskModifyConfirm, subagentInheritsAmbientYolo } from "./subagentYoloPolicy.js";
import { surfaceSubagentMemoryCandidates } from "./subagentMemoryCandidates.js";

/** Directory where subagent JSON reports are persisted. */
const SUBAGENT_REPORTS_DIR = path.join(os.homedir(), ".superagent-r", "subagents");

/**
 * Return the canonical JSON report file path for a given subagent ID.
 */
function subagentReportPath(subagentId: string): string {
  return path.join(SUBAGENT_REPORTS_DIR, `${subagentId}_report.json`);
}

/**
 * Session id captured at spawn time. A transcript persisted after the parent
 * starts a new session must still belong to the session that spawned it.
 */
/**
 * Main-process YOLO is the decision authority for a delegating subagent's
 * permission-shaped confirms. When the parent (main) agent runs under Full
 * YOLO, the simple-task modification confirm is answered here instead of
 * prompting the human directly from a worker. Parents that disable ambient
 * YOLO (daemon/headless) never auto-approve through this path, and generic
 * ask_question calls are never auto-answered.
 */
async function mainProcessAutoApproveSimpleTaskConfirm(
  parentAgent: any,
  question: unknown,
  options?: readonly string[],
): Promise<boolean> {
  if (!parentAgent || parentAgent.disableAmbientYoloMode) return false;
  if (!isSimpleTaskModifyConfirm(question, options)) return false;
  try {
    const { isFullYoloMode } = await import("../permissions.js");
    return isFullYoloMode();
  } catch {
    return false;
  }
}

function resolveParentSessionId(parentAgent: any): string | undefined {
  const fromField = typeof parentAgent?.sessionId === "string" ? parentAgent.sessionId.trim() : "";
  if (fromField) return fromField;
  try {
    const resolved = typeof parentAgent?.getSessionId === "function" ? parentAgent.getSessionId() : "";
    return typeof resolved === "string" && resolved.trim() ? resolved.trim() : undefined;
  } catch {
    return undefined;
  }
}

const SUBAGENT_REPORT_INSTRUCTION = (subagentId: string): string => `
# MANDATORY SUBAGENT REPORTING
When complete or blocked:
1. Write JSON report via write_to_file to: ${subagentReportPath(subagentId)}
{
  "subagentId": "${subagentId}",
  "goal": "<brief goal>",
  "status": "completed" | "blocked" | "error",
  "conclusion": "<concise completion summary and outcome>",
  "actionsTaken": ["<action 1>", ...],
  "keyFindings": ["<finding 1>", ...],
  "nextSteps": "<optional recommendations>",
  "verificationPassed": true | false
}
2. Include summary in final response:
SUBAGENT TASK REPORT
- Goal: [goal]
- Conclusion: [concise completion summary and verified outcome]
- Actions: [actions taken]
- Findings: [discoveries or changes]
- Status: [Completed / Blocked / Next]
`;

/**
 * Extract the best report from a subagent's conversation history.
 * Priority:
 *   1. JSON report file written by subagent (machine-readable, most reliable)
 *   2. Markdown SUBAGENT TASK REPORT section in chat history
 *   3. Any substantial assistant message
 *   4. Last assistant message (fallback)
 */
function extractSubagentReport(agentInstance: any, subagentId?: string): string {
  // 1. Try reading the JSON report file first
  if (subagentId) {
    try {
      const reportFile = subagentReportPath(subagentId);
      if (fs.existsSync(reportFile)) {
        const raw = fs.readFileSync(reportFile, "utf-8");
        const report = JSON.parse(raw);
        // Basic schema validation check
        if (
          report.subagentId === subagentId &&
          typeof report.goal === "string" &&
          typeof report.status === "string"
        ) {
          // Convert to readable markdown for the parent agent
          const lines: string[] = [
            `### SUBAGENT TASK REPORT (JSON verified)`,
            `- **Goal**: ${report.goal || "N/A"}`,
            `- **Status**: ${report.status || "unknown"}`,
          ];
          if (Array.isArray(report.actionsTaken) && report.actionsTaken.length > 0) {
            lines.push(`- **Actions Taken**:`);
            for (const a of report.actionsTaken) lines.push(`  - ${a}`);
          }
          if (Array.isArray(report.keyFindings) && report.keyFindings.length > 0) {
            lines.push(`- **Key Findings**:`);
            for (const f of report.keyFindings) lines.push(`  - ${f}`);
          }
          if (report.nextSteps) lines.push(`- **Next Steps**: ${report.nextSteps}`);
          if (report.verificationPassed !== undefined) {
            lines.push(`- **Verification**: ${report.verificationPassed ? "✅ passed" : "❌ failed"}`);
          }
          return lines.join("\n");
        }
      }
    } catch {
      // Fall through to markdown extraction
    }
  }

  const msgs = agentInstance.getHistory().getMessages();
  const assistantMsgs = [...msgs].filter((m: any) => m.role === "assistant");

  // 2. Look for messages containing the SUBAGENT TASK REPORT marker
  for (let i = assistantMsgs.length - 1; i >= 0; i--) {
    const content = contentToString(assistantMsgs[i].content || "");
    if (content.includes("SUBAGENT TASK REPORT") || content.includes("### SUBAGENT TASK REPORT")) {
      return content;
    }
  }

  // 3. Look for any message with substantial text content (not just tool calls)
  for (let i = assistantMsgs.length - 1; i >= 0; i--) {
    const content = contentToString(assistantMsgs[i].content || "");
    if (content.trim().length > 20) {
      return content;
    }
  }

  // 4. Fallback: last assistant message (even if short)
  const last = assistantMsgs[assistantMsgs.length - 1];
  return last ? contentToString(last.content || "") : "";
}

/**
 * Resolve the caller-provided subagent timeout to a finite millisecond value.
 * Honors caller-provided values with a 30s minimum floor and a 24h maximum cap.
 * Returns undefined for missing/invalid values (no timeout).
 *
 * There is deliberately NO implicit ceiling: agent work has no known duration,
 * so a default deadline only ever kills productive runs. `undefined` means the
 * worker runs until it reports, and the parent abort signal is the way to stop
 * it early.
 */
export const SUBAGENT_TIMEOUT_MIN_MS = 30_000;
export const SUBAGENT_TIMEOUT_MAX_MS = 24 * 60 * 60 * 1000;

export function resolveSubagentTimeoutMs(raw: unknown): number | undefined {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) {
    return undefined;
  }
  return Math.min(Math.max(raw, SUBAGENT_TIMEOUT_MIN_MS), SUBAGENT_TIMEOUT_MAX_MS);
}

/**
 * Resolve a subagent instance by ID first, then by typeName or role.
 * Returns undefined if no match found.
 */
async function resolveSubagentInstance(identifier: string): Promise<SubagentInstance | undefined> {
  const { subagentInstances } = await import("./state.js");
  // 1. Try direct ID lookup
  const byId = subagentInstances.get(identifier);
  if (byId) return byId;

  // 2. Try matching by typeName or role (case-insensitive)
  const lower = identifier.toLowerCase();
  for (const [, inst] of subagentInstances.entries()) {
    if (inst.typeName?.toLowerCase() === lower || inst.role?.toLowerCase() === lower) {
      return inst;
    }
  }

  return undefined;
}

export const defineSubagentTool: Tool = {
  name: "define_subagent",
  description: "Define a new subagent type with a specialized role and system prompt.",
  parameters: {
    type: "object",
    properties: {
      name: {
        type: "string",
        description: "Unique type name of the subagent",
      },
      description: {
        type: "string",
        description: "A description of what this subagent specializes in",
      },
      systemPrompt: {
        type: "string",
        description: "The system prompt defining the subagent's rules and role",
      },
      toolset: {
        type: "string",
        enum: ["coder", "researcher", "reviewer", "software-tester", "security-engineer", "chrome-agent", "docs-writer", "data-analyst", "general", "full"],
        description: "Optional toolset category to assign. 'coder' = read/write/shell; 'researcher' = read-only; 'general' = same as coder; 'full' = every primary-agent tool except orchestration/lead, shared-runtime lifecycle, and memory-write tools (large prompt, opt-in only). 'full' is reachable ONLY through this option, not through typeName. If omitted, inferred from name or defaults.",
      },
      baseType: {
        type: "string",
        description: "Optional base subagent type to inherit toolset and behavior from (e.g. 'coder', 'researcher')",
      },
      enableWriteTools: {
        type: "boolean",
        description: "Explicitly grant file writing and editing tools (writeToFile, replaceFileContent, edit) to this subagent.",
      },
    },
    required: ["name", "description", "systemPrompt"],
  },
  async execute(args, cwd, signal) {
    const { subagentTypes, subagentInstances, notifySubagentsChanged, getMasterAgent, getActiveQuestionHandler, appendMasterLog } = await import("./state.js");
    const name = args.name as string;
    const description = args.description as string;
    const systemPrompt = args.systemPrompt as string;
    const toolset = args.toolset as string | undefined;
    const baseType = args.baseType as string | undefined;
    const enableWriteTools = args.enableWriteTools as boolean | undefined;

    subagentTypes.set(name, { name, description, systemPrompt, toolset, baseType, enableWriteTools });
    return `Subagent type "${name}" defined successfully.`;
  },
};

/**
 * The workspace whose board an invoked subagent belongs to. Derived, never
 * caller-supplied: the calling agent's working directory first, then the tool's
 * `cwd` argument, then the process cwd. Only trimming happens here — blank→legacy
 * and the case-insensitive match are the store's job (`listTeams`).
 */
export function deriveTeamWorkspace(agentWorkingDirectory?: string, cwd?: string): string | undefined {
  for (const candidate of [agentWorkingDirectory, cwd, process.cwd()]) {
    if (typeof candidate === "string" && candidate.trim()) return candidate.trim();
  }
  return undefined;
}

export const invokeSubagentTool: Tool = {
  name: "invoke_subagent",
  description: "Invoke an instance of a defined subagent to run a background task.",
  parameters: {
    type: "object",
    properties: {
      typeName: {
        type: "string",
        description: "The name of the defined subagent type to invoke",
      },
      role: {
        type: "string",
        description: "Role / job title of this subagent instance",
      },
      prompt: {
        type: "string",
        description: "The initial instruction or prompt for the subagent",
      },
      wait: {
        type: "boolean",
        description: "Whether to wait synchronously for the subagent to finish and return its final report/output. Defaults to false.",
      },
      mode: {
        type: "string",
        enum: ["inline", "background"],
        description: "The execution mode: 'inline' (run synchronously and wait for completion) or 'background' (run asynchronously). If omitted, defaults to 'background'.",
      },
      timeoutMs: {
        type: "integer",
        description:
          "OPTIONAL wall-clock ceiling in milliseconds for subagent execution (applies to both inline/wait=true and background modes). " +
          "There is no default: omit it and the subagent runs until it reports, however long that takes. " +
          "Set it only when a bounded run is genuinely required; when exceeded, the subagent is aborted and its partial report is salvaged. " +
          "Values below 30000 are raised to 30000; values above 86400000 (24h) are capped.",
      },
      inheritContext: {
        type: "boolean",
        description:
          "If true, prepend a compact snapshot of the parent agent's current workspace state " +
          "(task progress, plan objective, working directory) to the subagent's system prompt. " +
          "Reduces redundant re-research by giving the subagent a head-start on context. " +
          "Snapshot is capped at 6000 characters. Default: false.",
      },
      acceptance: {
        type: "array",
        items: { type: "string" },
        description:
          "Optional acceptance checklist for this task. Rendered as a TASK BRIEF section and the worker " +
          "must report against each item; use it whenever 'done' has a verifiable definition.",
      },
      context: {
        type: "string",
        description:
          "Optional background the worker cannot infer from the task text (decisions already made, " +
          "constraints, links, prior findings). Rendered in the TASK BRIEF section.",
      },
      fileScope: {
        type: "array",
        items: { type: "string" },
        description:
          "Optional list of file paths or glob patterns this subagent is allowed to read/modify " +
          "(e.g. ['src/auth/**', 'tests/unit/auth/**']). When provided, a FILE SCOPE section is " +
          "automatically injected into the subagent system prompt. The subagent must not touch " +
          "files outside this list. If it needs to, it must STOP and report to the parent.",
      },
      teamId: {
        type: "string",
        description:
          "Optional team id from team_create. When set (and teamCoordination is enabled), the subagent " +
          "joins the shared board, receives the TEAM CONTRACT plus the current goal/board snapshot, " +
          "and releases its claims when it finishes.",
      },
      taskId: {
        type: "string",
        description:
          "Optional board task id to claim before the subagent starts (e.g. 't3'). Claiming fails closed " +
          "when the task is taken or its dependencies are unfinished. When the subagent joins a team and " +
          "taskId is omitted, the first ready pending task is claimed automatically, and a board with no " +
          "ready task refuses the spawn.",
      },
      reportTo: {
        type: "string",
        enum: ["lead", "team"],
        description:
          "Where the final report lands. 'team' also posts the outcome to the shared board log; " +
          "'lead' keeps it in the parent report only. Defaults to 'team' when the subagent joins a team, " +
          "otherwise 'lead'.",
      },
      toolset: {
        type: "string",
        enum: ["coder", "researcher", "reviewer", "software-tester", "security-engineer", "chrome-agent", "docs-writer", "data-analyst", "general", "full"],
        description: "Optional toolset category to force for this subagent instance. 'full' grants every primary-agent tool except orchestration/lead, shared-runtime lifecycle, and memory-write tools (large prompt, opt-in only); it is reachable ONLY through this option, not through typeName. An explicit toolset outranks enableWriteTools. If omitted, automatically inferred from typeName or registered definition.",
      },
      enableWriteTools: {
        type: "boolean",
        description: "Explicitly enable file creation and modification tools for this subagent instance.",
      },
    },
    required: ["typeName", "role", "prompt"],
  },
  async execute(args, cwd, signal) {
    const { subagentTypes, subagentInstances, notifySubagentsChanged, getMasterAgent, getActiveQuestionHandler, appendMasterLog } = await import("./state.js");
    const typeName = (args.typeName ?? args.agent_name ?? args.name) as string;
    const role = (args.role ?? args.agent_role ?? typeName ?? "subagent") as string;
    const prompt = (args.prompt ?? args.initial_message ?? args.message) as string;
    const explicitToolset = args.toolset as string | undefined;
    const explicitEnableWrite = args.enableWriteTools as boolean | undefined;
    const mode = args.mode as "inline" | "background" | undefined;
    let wait = false;
    if (mode === "inline") {
      wait = true;
    } else if (mode === "background") {
      wait = false;
    } else if (args.wait !== undefined) {
      wait = args.wait === true;
    }

    const parentAgent = agentLocalStorage.getStore();
    // Single-agent is the only mode: the parent is the primary agent session,
    // not a per-feature Superagent, so the label is "single".
    const parentId = "single";

    const parentDepth = parentAgent ? parentAgent.delegationDepth : 0;
    if (parentDepth >= 3) {
      return `Error: Maximum subagent delegation depth (3) reached. Spawning subagents from this subagent is blocked.`;
    }

    // Concurrency cap: an unbounded fan-out burns the session's token budget and
    // makes every worker slower. Refuse rather than queue silently.
    const activeCount = [...subagentInstances.values()].filter(
      (inst) => inst.status === "running" || inst.status === "paused" || inst.status === "waiting"
    ).length;
    const capacity = canSpawnSubagent(activeCount);
    if (!capacity.ok) {
      return (
        `Error: ${capacity.activeCount} subagents are already active (limit ${capacity.max}). ` +
        "Wait for one to finish, or use manage_subagents(action:'kill') on a stuck worker before spawning another."
      );
    }

    let subType = subagentTypes.get(typeName);
    if (!subType) {
      const { resolveBaseTypeFromTypeName, resolveToolsetByName } = await import("./toolsets.js");
      // An explicit `toolset` wins; otherwise infer a base type. The final
      // fallback is `defaultSubagentToolset` (via the empty base type) so this
      // path agrees with `resolveSubagentToolset` for unknown names — it used
      // to fall back to `researcher` (38 tools) while the resolver returned
      // `defaultSubagentToolset` (19), so one name produced two answers.
      const inferredBase = explicitToolset
        ? explicitToolset
        : resolveBaseTypeFromTypeName(typeName) || "";

      const { SUBAGENT_SYSTEM_PROMPTS } = await import("../prompts.js");
      // `full` has no prompt of its own; fall back to the coder prompt, which
      // matches its read/write/shell surface. Falling back to `researcher`
      // told a 107-tool agent it was read-only.
      const promptKey = inferredBase === "full" ? "coder" : inferredBase;
      const fallbackPrompt =
        SUBAGENT_SYSTEM_PROMPTS[promptKey] || SUBAGENT_SYSTEM_PROMPTS.researcher || "";
      subType = {
        name: typeName,
        description: `Auto-registered ${inferredBase || "default"}-specialized subagent for ${typeName}`,
        systemPrompt: fallbackPrompt,
        toolset: inferredBase || undefined,
        baseType: inferredBase || undefined,
        // Derive from the resolved toolset instead of comparing the name, so
        // `full`/`general`/`docs-writer` are not mislabelled as read-only.
        enableWriteTools:
          explicitEnableWrite ??
          (resolveToolsetByName(inferredBase) ?? []).some((t) => t.name === "write_to_file"),
      };
      subagentTypes.set(typeName, subType);
    }

    const subagentId = Math.random().toString(36).substring(2, 9);

    const logs: string[] = [];
    let lastTextIdx = -1;
    let isFirstNode = true;

    function appendToThinkingNode(text: string) {
      if (lastTextIdx === -1) {
        logs.push(`${isFirstNode ? "┌" : "├"}───[ ✦ COGNITIVE THINKING ]\n`);
        isFirstNode = false;
        logs.push(`│   `);
        lastTextIdx = logs.length - 1;
      }

      const parts = text.split("\n");
      if (parts.length === 1) {
        logs[lastTextIdx] += parts[0];
      } else {
        logs[lastTextIdx] += parts[0] + "\n";
        for (let i = 1; i < parts.length - 1; i++) {
          logs.push(`│   ${parts[i]}\n`);
        }
        logs.push(`│   `);
        lastTextIdx = logs.length - 1;
        logs[lastTextIdx] += parts[parts.length - 1];
      }
      if (lastTextIdx >= 0) {
        logs[lastTextIdx] = resolveCarriageReturns(logs[lastTextIdx]);
      }
    }

    function closeThinkingNode() {
      if (lastTextIdx >= 0) {
        if (logs[lastTextIdx] === "│   ") {
          logs.pop();
          const lastIndex = logs.length - 1;
          if (lastIndex >= 0 && logs[lastIndex].includes("[ ✦ COGNITIVE THINKING ]")) {
            logs.pop();
          } else {
            logs.push(`│\n`);
          }
        } else {
          if (!logs[lastTextIdx].endsWith("\n")) {
            logs[lastTextIdx] += "\n";
          }
          logs.push(`│\n`);
        }
        lastTextIdx = -1;
      }
    }

    function formatSubagentArgs(subArgs: Record<string, unknown>): string {
      const entries = Object.entries(subArgs);
      if (entries.length === 0) return "{}";
      const parts = entries.map(([k, v]) => {
        const val = typeof v === "string" ? v : JSON.stringify(v);
        const truncated = val.length > 50 ? val.slice(0, 50) + "..." : val;
        return `${k}: ${truncated}`;
      });
      return `{ ${parts.join(", ")} }`;
    }

    // Pick the restricted toolset and prompt (dynamic import to avoid circular dep with toolsets.ts)
    const { subagentToolsets, defaultSubagentToolset } = await import("./toolsets.js");
    const { getSubagentSystemPrompt, TEAM_CONTRACT_RULE, PARENT_APPROVAL_RULE } = await import("../prompts.js");
    const originalBasePrompt = await getSubagentSystemPrompt(typeName, subType.systemPrompt);
    let optimizedGuidelines = "";
    try {
      const { PromptOptimizer } = await import("../agent/promptOptimizer.js");
      optimizedGuidelines = PromptOptimizer.loadOptimizedGuidelines(typeName, prompt);
    } catch {}
    const baseSystemPrompt = optimizedGuidelines
      ? `${originalBasePrompt}\n\n## TRACE-OPTIMIZED GUIDELINES (Learned from past runs)\n${optimizedGuidelines}`
      : originalBasePrompt;
    const reportInstruction = SUBAGENT_REPORT_INSTRUCTION(subagentId);

    // ── Fix 2: Optional context inheritance — inject parent workspace snapshot ─
    const inheritContext = args.inheritContext === true;
    let contextSnippet = "";
    if (inheritContext && parentAgent) {
      const snippetParts: string[] = [];
      snippetParts.push(`Working directory: ${cwd}`);

      // Include live workspace state (branch, subagents) for the parent workspace
      try {
        const { buildWorkspaceStateBlock } = await import("../context/WorkspaceStateTracker.js");
        const block = buildWorkspaceStateBlock({
          cwd,
          tier: "single",
        });
        if (block.text) snippetParts.push(block.text.trim());
      } catch {
        // Non-critical — skip context injection if it fails
      }

      // ── Context Graph Integration ──
      try {
        const { ContextGraph } = await import("../context/ContextGraph.js");
        const graph = new ContextGraph(cwd);
        let changedFiles: string[] = [];
        try {
          const { execa } = await import("execa");
          const { applyProcessIntent } = await import("../process/processSpawnPolicy.js");
          const { stdout } = await execa("git", ["diff", "--name-only", "HEAD"], applyProcessIntent({ cwd }, "headless", { caller: "subagentTools.gitDiff", executable: "git", cwd }));
          changedFiles = stdout.split("\n").filter(Boolean);
        } catch {}

        await graph.buildGraph(changedFiles, snippetParts);
        const graphSummary = graph.compileSummary();
        if (graphSummary) {
          snippetParts.push(graphSummary);
        }
      } catch (graphErr) {
        // Non-critical
      }

      const rawSnippet = snippetParts.join("\n");
      // Cap at a bounded budget to protect the worker's context window; a
      // structured TASK BRIEF (acceptance + context args) carries the intent
      // that a workspace snapshot cannot express.
      contextSnippet = rawSnippet.length > SUBAGENT_CONTEXT_SNIPPET_CHARS
        ? rawSnippet.slice(0, SUBAGENT_CONTEXT_SNIPPET_CHARS) + "\n...[context truncated]"
        : rawSnippet;
    }

    const { resolveSubagentToolset } = await import("./toolsets.js");
    const toolset = resolveSubagentToolset(typeName, {
      toolset: explicitToolset || subType.toolset,
      baseType: subType.baseType,
      enableWriteTools: explicitEnableWrite ?? subType.enableWriteTools,
    });

    const hasWriteTools = toolset.some(t => t.name === "writeToFile" || t.name === "write_to_file" || t.name === "replaceFileContent" || t.name === "edit");
    const writeMandate = hasWriteTools
      ? `\n\n## FILE MODIFICATION MANDATE\n` +
        `You have batch file writing and editing tools enabled. In both single and multi modes, always use batch arguments: write_to_file(files:[...]), replace_file_content(edits:[...]), multi_replace_file_content(files:[...]), and apply_patch(patches:[...]) even for one file. ` +
        `Do not use legacy single-file write/edit calls; combine changes to each file and run independent file targets concurrently when safe. ` +
        `Do NOT merely print code blocks or scripts in your response text without creating or modifying the actual files on disk.\n`
      : "";

    // ── Team Coordination Layer: join the shared board before the agent starts ──
    let activeTeamId: string | undefined;
    let claimedTaskId: string | undefined;
    /** Write scope declared by the claimed board task; authoritative for edits. */
    let claimedTaskScope: string[] = [];
    /** Scope actually enforced on the worker's tools (spawn ∩ task scope). */
    let effectiveFileScope: string[] = [];
    let teamLeaseMs = 0;
    let teamContextBlock = "";
    let teamStore: typeof import("../team/teamStore.js") | undefined;
    try {
      const teamCtx = await import("../team/teamContext.js");
      if (teamCtx.isTeamCoordinationEnabled()) {
        const requestedTeam = typeof args.teamId === "string" && args.teamId.trim() ? args.teamId.trim() : undefined;
        const workspace = deriveTeamWorkspace(parentAgent?.workingDirectory, cwd);
        const resolvedTeamId = teamCtx.resolveActiveTeamId(
          requestedTeam,
          workspace,
          parentAgent?.sessionId,
          parentAgent?.teamId
        );
        if (requestedTeam && !resolvedTeamId) {
          return `Error: team "${requestedTeam}" not found.`;
        }
        if (resolvedTeamId) {
          teamStore = await import("../team/teamStore.js");
          // Workspace-bound lookup: an explicit teamId from another workspace
          // must fail here, before any join or claim touches that board.
          const team = teamStore.getTeamForWorkspace(resolvedTeamId, workspace);
          if (!team) {
            return `Error: team "${resolvedTeamId}" not found for this workspace.`;
          }
          if (team.status === "paused") return `Error: team "${resolvedTeamId}" is paused. Resume it with team_resume before spawning.`;
          if (team.status !== "open") return `Error: team "${resolvedTeamId}" is closed.`;
          const maxMembers = teamCtx.getTeamMaxMembers();
          const joined = teamStore.joinTeam(
            resolvedTeamId,
            { agentId: subagentId, typeName, role },
            Date.now(),
            maxMembers
          );
          if (!joined) {
            return `Error: team "${resolvedTeamId}" already has ${maxMembers} active members; finish or leave a worker before spawning another.`;
          }
          activeTeamId = resolvedTeamId;

          // A team worker owns one board task: the named one, or the first ready
          // one. A board with nothing claimable refuses the spawn instead of
          // starting a worker that has no job.
          const requestedTask = typeof args.taskId === "string" && args.taskId.trim() ? args.taskId.trim() : undefined;
          const { assignTeamWorkerTask } = await import("../team/teamAssignment.js");
          const maxClaims = teamCtx.getTeamMaxClaims();
          if (countActiveClaims(resolvedTeamId) >= maxClaims) {
            try {
              teamStore.leaveTeam(resolvedTeamId, subagentId);
            } catch {
              /* board cleanup must not mask the refusal */
            }
            return `Error: team "${resolvedTeamId}" already has ${maxClaims} claimed tasks in flight. Wait for one to finish before spawning another worker.`;
          }
          const assignment = assignTeamWorkerTask(teamStore, resolvedTeamId, subagentId, teamCtx.getTeamLeaseMs(), requestedTask);
          if (!assignment.ok) {
            // Do not leave a member row behind for a spawn that never starts.
            try {
              teamStore.leaveTeam(resolvedTeamId, subagentId);
            } catch {
              /* board cleanup must not mask the refusal */
            }
            return `Error: ${assignment.message}`;
          }
          claimedTaskId = assignment.taskId;
          teamLeaseMs = teamCtx.getTeamLeaseMs();
          // The task's declared write scope is the board contract. It is enforced
          // on the worker's tool calls even when the spawn named no fileScope.
          try {
            const claimedTask = teamStore.getTask(resolvedTeamId, claimedTaskId);
            claimedTaskScope = claimedTask?.fileScope ? [...claimedTask.fileScope] : [];
          } catch {
            claimedTaskScope = [];
          }

          // Wall-clock renewal: a single long tool call can outlive the lease on
          // its own, so the beat runs independently of the agent loop.
          startTeamHeartbeat(resolvedTeamId, subagentId, { leaseMs: teamLeaseMs });

          const refreshed = teamStore.getTeamForWorkspace(resolvedTeamId, workspace);
          if (refreshed) {
            teamContextBlock = teamCtx.buildTeamSnapshot(refreshed, subagentId, claimedTaskId);
          }
        }
      }
    } catch (err: any) {
      return `Error: team setup failed: ${err?.message ?? String(err)}`;
    }

    /**
     * Where the final report lands. Inside a team the board is the default
     * audience; outside one the lead is.
     */
    const reportTo: "lead" | "team" = args.reportTo === "lead" || args.reportTo === "team"
      ? args.reportTo
      : (activeTeamId ? "team" : "lead");

    /**
     * A report that says "completed" must also close its board task; otherwise
     * the board keeps showing `pending` for work that actually landed.
     */
    const settleBoardTask = (report: string | undefined, outcome: string | undefined) => {
      if (!activeTeamId || !teamStore || !claimedTaskId) return;
      try {
        settleTeamTask(teamStore, activeTeamId, claimedTaskId, subagentId, report, outcome, teamLeaseMs);
      } catch {
        /* settling is best-effort; the report itself is never lost */
      }
    };

    /**
     * Post the final report to the board (when reportTo:'team') and release every
     * claim this worker holds. Best-effort: cleanup must never mask the real result.
     */
    const finishTeamMembership = (report?: string, outcome?: string) => {
      stopTeamHeartbeat(subagentId);
      stopInboxPump(subagentId);
      if (!activeTeamId || !teamStore) return;
      try {
        settleBoardTask(report, outcome);
        if (reportTo === "team" && report && report.trim()) {
          teamStore.appendMessage(activeTeamId, subagentId, "handoff", report, "broadcast");
        }
        teamStore.leaveTeam(activeTeamId, subagentId);
      } catch {
        /* board cleanup must not fail the subagent */
      }
    };

    const resolvedPrompt = (() => {
      const withReport = baseSystemPrompt.includes("SUBAGENT TASK REPORT")
        ? `${baseSystemPrompt}${writeMandate}`
        : `${baseSystemPrompt}${writeMandate}\n\n${reportInstruction}`;

      // Enforced scope = spawn scope ∩ claimed task scope. Neither may widen the
      // other: the board contract is authoritative and the parent grant narrows.
      const narrowed = narrowFileScope(args.fileScope as string[] | undefined, claimedTaskScope);
      effectiveFileScope = narrowed.scope;
      const fileScopeBlock = renderFileScopeBlock(effectiveFileScope, claimedTaskScope.length > 0);

      const withScope = fileScopeBlock ? `${fileScopeBlock}${withReport}` : withReport;
      const withTeam = teamContextBlock
        ? `${TEAM_CONTRACT_RULE}\n\n${teamContextBlock}\n\n---\n\n${withScope}`
        : withScope;
      const taskBrief = buildSubagentTaskBrief({
        acceptance: Array.isArray(args.acceptance) ? (args.acceptance as string[]) : undefined,
        context: typeof args.context === "string" ? args.context : undefined,
      });
      const withApprovalRule = parentAgent ? `${withTeam}\n\n${PARENT_APPROVAL_RULE}` : withTeam;
      if (!contextSnippet) return `${taskBrief}${withApprovalRule}`;
      return `## INHERITED WORKSPACE CONTEXT (from parent agent)\n${contextSnippet}\n\n---\n\n${taskBrief}${withApprovalRule}`;
    })();
    // Ensure report directory exists before subagent starts
    try { fs.mkdirSync(SUBAGENT_REPORTS_DIR, { recursive: true }); } catch {}

    // Progress watchdog state. Any text/reasoning or tool boundary counts as
    // activity; a single long-running tool call is legitimate work, not a stall.
    let lastActivityAt = Date.now();
    let pendingToolStartedAt: number | undefined;
    let stallNudgeSent = false;
    let stallIdleMs = 0;
    let stallAbortReason = "";
    let stallWatchdog: ReturnType<typeof setInterval> | undefined;
    const stopStallWatchdog = () => {
      if (stallWatchdog !== undefined) {
        clearInterval(stallWatchdog);
        stallWatchdog = undefined;
      }
    };

    const agentInstance = new (await import("../agent.js")).Agent(
      (event) => {
        lastActivityAt = Date.now();
        if (event.type === "text" || event.type === "reasoning") {
          appendToThinkingNode(event.content);
          notifySubagentsChanged();
        } else if (event.type === "error") {
          closeThinkingNode();
          appendCapped(logs, `${isFirstNode ? "┌" : "├"}───[ 🚨 ERROR ]\n`);
          isFirstNode = false;
          const lines = event.message.split("\n");
          for (const line of lines) {
            appendCapped(logs, `│   ${line}\n`);
          }
          logs.push(`│\n`);
          instance.agent.writeToLogFile("SUBAGENT_ERROR", event.message);
          notifySubagentsChanged();
        } else if (event.type === "tool_start") {
          if (pendingToolStartedAt === undefined) pendingToolStartedAt = Date.now();
          lastActivityAt = Date.now();
          recordTlineChildToolEvent(agentInstance, subagentId, event);
          closeThinkingNode();
          appendCapped(logs, `${isFirstNode ? "┌" : "├"}───[ ⚙️ TOOL CALL: ${event.toolCall.name} ]\n`);
          isFirstNode = false;
          appendCapped(logs, `│   Description: ${event.description}\n`);
          const argLines = formatSubagentArgs(event.toolCall.args);
          appendCapped(logs, `│   Args: ${argLines}\n`);
          logs.push(`│\n`);
          notifySubagentsChanged();
        } else if (event.type === "tool_end") {
          pendingToolStartedAt = undefined;
          lastActivityAt = Date.now();
          recordTlineChildToolEvent(agentInstance, subagentId, event);
          closeThinkingNode();
          const r = event.toolResult;
          const status = r.isError ? "🔴 FAILED" : "🟢 SUCCESS";
          appendCapped(logs, `│   └───[ ${status} ]\n`);
          const resultStr = typeof r.result === "string" ? r.result : JSON.stringify(r.result);
          const truncated = resultStr.slice(0, 2000) + (resultStr.length > 2000 ? "..." : "");
          const resultLines = truncated.split("\n");
          for (const line of resultLines) {
            appendCapped(logs, `│       ${line}\n`);
          }
          logs.push(`│\n`);
          notifySubagentsChanged();
        } else if (event.type === "token_usage") {
          const inst = subagentInstances.get(subagentId);
          if (inst) {
            inst.tokenUsage = {
              prompt: (inst.tokenUsage?.prompt || 0) + (event.promptTokens || 0),
              completion: (inst.tokenUsage?.completion || 0) + (event.completionTokens || 0),
            };
            if (event.durationMs && event.durationMs > 0 && event.completionTokens > 0) {
              inst.speed = event.completionTokens / (event.durationMs / 1000);
            }
          }
          notifySubagentsChanged();
        } else if (event.type === "illegal_operation") {
          const v = event.violation;
          const icon = v.severity === "critical" ? "🚨" : "⚠️";
          closeThinkingNode();
          appendCapped(logs, `${isFirstNode ? "┌" : "├"}───[ ${icon} ILLEGAL OPERATION ]\n`);
          isFirstNode = false;
          appendCapped(logs, `│   Reason: ${v.reason}\n`);
          appendCapped(logs, `│   Tool: ${v.toolName}\n`);
          appendCapped(logs, `│   Detail: ${v.description}\n`);
          logs.push(`│\n`);
          const inst = subagentInstances.get(subagentId);
          if (inst) {
            if (!inst.violations) inst.violations = [];
            inst.violations.push(v);
          }
          appendMasterLog(`[ILLEGAL_OP] ${icon} Subagent ${subagentId} (${role}): ${v.reason} — ${v.description}`);
          notifySubagentsChanged();

          // Auto-escalation: inject system message into parent agent's conversation
          if (v.severity === "critical" && parentAgent && typeof parentAgent.getHistory === "function") {
            try {
              const criticalCount = (inst?.violations || []).filter(vv => vv.severity === "critical").length;
              parentAgent.getHistory().addMessage({
                role: "system",
                content: `[ILLEGAL_OPERATION — AUTO-ESCALATION]\n` +
                  `🚨 Subagent "${role}" (type: ${typeName}, ID: ${subagentId}) committed a CRITICAL violation.\n` +
                  `Reason: ${v.reason}\n` +
                  `Tool: ${v.toolName}\n` +
                  `Detail: ${v.description}\n` +
                  `Total critical violations for this Subagent: ${criticalCount}\n` +
                  `Consider using manage_subagents (action: "kill") to terminate this Subagent if it continues violating policies.`,
                timestamp: Date.now(),
              });
            } catch {}
          }
        }
      },
      // Permission: inherit parent approval or fail closed, block destructive commands
      async (toolCall, desc) => {
        const cmd = (toolCall.args?.command as string || "").trim();
        if (cmd && (await isDestructiveCommand(cmd))) {
          appendMasterLog(`[PERMISSION_DENIED] Destructive command blocked for Subagent ${subagentId} (${role}): "${cmd}"`);
          return false;
        }
        const provenance = `[Subagent ${subagentId} (${role}) via parent ${parentAgent?.sessionId || "root"}]`;
        appendMasterLog(`[PERMISSION_REQUEST] ${provenance} requests permission for ${toolCall.name}: ${desc}`);
        if (parentAgent && typeof (parentAgent as any).onPermission === "function") {
          try {
            const approved = await (parentAgent as any).onPermission(toolCall, `${provenance} ${desc}`);
            appendMasterLog(`[PERMISSION_RESULT] ${provenance} ${toolCall.name}: ${approved ? "APPROVED" : "DENIED"}`);
            return approved === "session" ? true : !!approved;
          } catch (err: any) {
            appendMasterLog(`[PERMISSION_ERROR] ${provenance} failed to resolve parent permission: ${err.message}`);
            return false;
          }
        }
        appendMasterLog(`[PERMISSION_DENIED] ${provenance} no parent permission handler available; failing closed.`);
        return false;
      },
      async (question, options = []) => {
        if (await mainProcessAutoApproveSimpleTaskConfirm(parentAgent, question, options)) {
          appendMasterLog(`[PERMISSION_AUTO] Subagent ${subagentId} (${role}) simple-task modify confirm auto-approved by main-process Full YOLO.`);
          return "Yes";
        }
        const master = getMasterAgent();
        if (master && typeof (master as any).answerQuestionAsMaster === "function") {
          appendMasterLog(`[QUESTION] Subagent ${subagentId} (${role}) asks: ${question} | Options: ${options.join(", ")}`);
          const answer = await (master as any).answerQuestionAsMaster(question, options, {
            source: "subagent",
            role,
            typeName,
          });
          appendMasterLog(`[MASTER ANSWER] For Subagent ${subagentId} (${role}): "${answer}"`);
          return answer;
        }
        // Single-mode fallback: route to user UI
        const handler = getActiveQuestionHandler();
        if (handler) {
          return handler(`[Subagent ${subagentId} (${role})]: ${question}`, options);
        }
        const qStr = typeof question === "string" ? question : JSON.stringify(question);
        appendMasterLog(`[NEEDS_INPUT] Subagent ${subagentId} (${role}) question unhandled: ${qStr}`);
        const inst = subagentInstances.get(subagentId);
        if (inst) inst.status = "waiting";
        throw new Error(
          `[NEEDS_INPUT] No active user interface or master orchestrator is available to answer question: "${qStr}". Execution paused pending user input.`
        );
      },
      resolvedPrompt,
      toolset,
      cwd
    );

    // Ambient YOLO is a session-wide auto-approval. A subagent inherits it only
    // when its role genuinely executes commands; a doc/data/read-only worker
    // must still hit the normal approval path (see subagentYoloPolicy).
    const inheritsAmbientYolo = subagentInheritsAmbientYolo(typeName);
    agentInstance.disableAmbientYoloMode = !inheritsAmbientYolo;
    appendMasterLog(
      `[INFO] Subagent "${typeName}" [ID: ${subagentId}] ambient YOLO ${inheritsAmbientYolo ? "inherited" : "disabled (approval required)"}.`
    );

    inheritTlineChildScope(parentAgent, agentInstance, subagentId);
    const fileScopeList = effectiveFileScope.length > 0
      ? Object.freeze([...effectiveFileScope])
      : undefined;
    agentInstance.fileScope = fileScopeList;
    agentInstance.delegationDepth = parentDepth + 1;
    agentInstance.tier = "subagent";
    agentInstance.subagentType = typeName;
    // Board identity: the conversation id is stable and unique per worker.
    agentInstance.agentId = subagentId;
    agentInstance.teamId = activeTeamId;

    // Parent approval channel: a real parent agent receives this subagent's
    // request_parent_approval calls. Without a parent (headless spawn) the
    // callback stays unset and the tool is filtered out of the catalog.
    if (parentAgent) {
      try {
        const { createParentApprovalHandler } = await import("../agent/parentApproval.js");
        agentInstance.onParentApprovalRequest = createParentApprovalHandler({
          parentAgent: parentAgent as any,
          subagentId,
          role,
          typeName,
          parentWaiting: wait,
          teamId: activeTeamId,
          taskId: claimedTaskId,
          taskOrigin: `${typeName} / ${role}: ${String(prompt).split("\n")[0]?.slice(0, 160) ?? ""}`,
          resolveTeamOccupiedScopes:
            activeTeamId && teamStore
              ? () => {
                  try {
                    const team = teamStore.getTeam(activeTeamId);
                    return (team?.tasks ?? [])
                      .filter(
                        (t) =>
                          t.id !== claimedTaskId &&
                          Array.isArray(t.fileScope) &&
                          t.fileScope.length > 0 &&
                          (t.status === "claimed" || t.status === "in_progress") &&
                          !!t.assignee &&
                          t.assignee !== subagentId
                      )
                      .map((t) => ({ taskId: t.id, scope: [...t.fileScope] }));
                  } catch {
                    return [];
                  }
                }
              : undefined,
          log: appendMasterLog,
        });
      } catch {}
    }

    // Push unread board traffic into the worker while it runs: a blocker or
    // handoff posted after the snapshot was rendered would otherwise be invisible.
    if (activeTeamId) {
      startInboxPump({
        teamId: activeTeamId,
        agentId: subagentId,
        inject: (text) => {
          try {
            agentInstance.getHistory().addMessage({ role: "system", content: text, timestamp: Date.now() });
            appendMasterLog(`[INFO] Subagent "${typeName}" [ID: ${subagentId}] received unread board messages.`);
          } catch {
            /* a failed nudge must never kill the worker */
          }
        },
      });
    }

    const instance: SubagentInstance = {
      id: subagentId,
      typeName,
      role,
      prompt,
      agent: agentInstance,
      parentAgent,
      status: "running",
      logs,
      parentId,
      parentSessionId: resolveParentSessionId(parentAgent),
      historyFilePath: agentInstance.getCurrentHistoryFilePath(),
      fileScope: fileScopeList,
    };

    instance.startedAt ??= Date.now();
    subagentInstances.set(subagentId, instance);
    notifySubagentsChanged();
    appendMasterLog(`[INFO] Spawning Subagent "${typeName}" (Role: ${role}) [ID: ${subagentId}]...`);

    /**
     * Watch progress, not wall-clock. A quiet worker is nudged once, then
     * aborted with its partial report; a long in-flight tool call is legitimate
     * work and gets the tool grace window instead.
     */
    const startStallWatchdog = (onAbort: () => void) => {
      stopStallWatchdog();
      stallWatchdog = setInterval(() => {
        if (stallAbortReason) return;
        if (subagentInstances.get(subagentId)?.status === "paused") {
          // Paused time is excluded from stall detection: restart the clocks
          // (only ones actually running) so resume inherits no idle time.
          lastActivityAt = Date.now();
          if (pendingToolStartedAt !== undefined) pendingToolStartedAt = Date.now();
          return;
        }
        const verdict = evaluateSubagentStall({ lastActivityAt, pendingToolStartedAt });
        if (verdict.state === "warn" && !stallNudgeSent) {
          stallNudgeSent = true;
          const nudge = buildStallNudge({ typeName, role, idleMs: verdict.idleMs });
          try {
            agentInstance.getHistory().addMessage({ role: "system", content: nudge, timestamp: Date.now() });
          } catch {}
          appendCapped(logs, `│   [STALL] ${nudge.split("\n")[0]}\n`);
          appendMasterLog(`[WARN] Subagent "${typeName}" [ID: ${subagentId}] progress watchdog: ${verdict.reason}.`);
          return;
        }
        if (verdict.state === "abort") {
          stallAbortReason = verdict.reason;
          stallIdleMs = verdict.idleMs;
          stopStallWatchdog();
          appendMasterLog(`[ERROR] Subagent "${typeName}" [ID: ${subagentId}] aborted by progress watchdog: ${verdict.reason}.`);
          try { agentInstance.abort("subagent stall watchdog"); } catch {}
          onAbort();
        }
      }, SUBAGENT_STALL_POLL_MS);
      stallWatchdog.unref?.();
    };

    const timeoutMs = resolveSubagentTimeoutMs(args.timeoutMs);
    if (wait) {
      // No implicit ceiling: without an explicit `timeoutMs` the wait ends only
      // when the worker reports, the parent abort signal fires, or a human
      // cancels it. Long-running agent work is expected, not a failure.
      let waitTimedOut = false;
      let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
      let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
      let syncPoll: ReturnType<typeof setInterval> | undefined;
      const clearWaitTimers = () => {
        if (deadlineTimer !== undefined) {
          clearTimeout(deadlineTimer);
          deadlineTimer = undefined;
        }
        if (timeoutTimer !== undefined) {
          clearTimeout(timeoutTimer);
          timeoutTimer = undefined;
        }
        if (syncPoll !== undefined) {
          clearInterval(syncPoll);
          syncPoll = undefined;
        }
      };
      let timeoutPromise: Promise<never> | undefined;
      if (timeoutMs !== undefined) {
        const budgetMs = timeoutMs;
        // Warn the worker before the hard abort so it can still emit a partial
        // report instead of losing every finding it collected.
        deadlineTimer = setTimeout(() => {
          if (subagentInstances.get(subagentId)?.status === "paused") return;
          const nudge = buildDeadlineNudge({ typeName, role, budgetMs });
          try {
            agentInstance.getHistory().addMessage({ role: "system", content: nudge, timestamp: Date.now() });
          } catch {}
          appendCapped(logs, `│   [DEADLINE] ${nudge.split("\n")[0]}\n`);
          appendMasterLog(`[WARN] Subagent "${typeName}" [ID: ${subagentId}] budget nudge sent at ${Math.round(SUBAGENT_DEADLINE_NUDGE_RATIO * 100)}% of ${budgetMs}ms.`);
        }, Math.max(1, Math.floor(budgetMs * SUBAGENT_DEADLINE_NUDGE_RATIO)));
        deadlineTimer.unref?.();
        timeoutPromise = new Promise<never>((_, reject) => {
          timeoutTimer = setTimeout(() => {
            const syncInst = subagentInstances.get(subagentId);
            const syncEffective = Date.now() - (syncInst?.startedAt ?? Date.now()) - (syncInst?.pausedTotalMs ?? 0);
            if (syncInst?.status === "paused" || syncEffective < budgetMs) {
              syncPoll = setInterval(() => {
                const cur = subagentInstances.get(subagentId);
                if (!cur) { if (syncPoll !== undefined) clearInterval(syncPoll); syncPoll = undefined; return; }
                if (cur.status === "paused") return;
                if (cur.cancelledAt || cur.status === "completed" || cur.status === "error" || cur.status === "terminated") { if (syncPoll !== undefined) clearInterval(syncPoll); syncPoll = undefined; return; }
                const eff = Date.now() - (cur.startedAt ?? Date.now()) - (cur.pausedTotalMs ?? 0);
                if (eff >= budgetMs) {
                  if (syncPoll !== undefined) clearInterval(syncPoll);
                  syncPoll = undefined;
                  waitTimedOut = true;
                  agentInstance.abort("subagent timeout");
                  reject(new Error(`Subagent timed out after ${budgetMs}ms`));
                }
              }, 1000);
              syncPoll.unref?.();
              return;
            }
            waitTimedOut = true;
            agentInstance.abort("subagent timeout");
            reject(new Error(`Subagent timed out after ${budgetMs}ms`));
          }, budgetMs);
          timeoutTimer.unref?.();
        });
      }
      startStallWatchdog(() => {
        /* the abort rejects sendMessage; the catch below reports the stall */
      });
      try {
        {
          const work = agentInstance.sendMessage(prompt, signal);
          await (timeoutPromise ? Promise.race([work, timeoutPromise]) : work);
        }
        clearWaitTimers();
        stopStallWatchdog();
        if (instance.cancelledAt) {
          // A human cancelled this worker; the board claim is already released
          // and the status is `terminated`, so this is not a completed run.
          return `Subagent "${typeName}" (Role: ${role}) was cancelled.`;
        }
        closeThinkingNode();
        logs.push(`└──────────────────────────────────────────────\n`);
        instance.result = extractSubagentReport(agentInstance, subagentId);
        let outcome = classifyDelegationReport(instance.result || "");
        // A completion claim without re-checkable evidence is unverified, not success.
        if (outcome === "completed" && verifyDelegationCompletion(instance.result || "") === "unverified") {
          outcome = "unverified";
        }
        instance.status = delegationReportFailed(outcome) ? "error" : "completed";
        instance.reportOutcome = outcome;
        instance.completedAt = Date.now();
        persistSubagentTranscript(instance);
        finishTeamMembership(instance.result, outcome);
        runSubagentPromptOptimization(typeName, baseSystemPrompt, prompt, agentInstance).catch(() => {});
        instance.agent = undefined;
        notifySubagentsChanged();
        appendMasterLog(`[INFO] Subagent "${typeName}" [ID: ${subagentId}] reported outcome: ${outcome}.`);
        return `Subagent "${typeName}" (Role: ${role}) reported outcome: ${outcome}. Report:\n\n${surfaceSubagentMemoryCandidates(instance.result || "(no report)")}`;
      } catch (err: any) {
        clearWaitTimers();
        stopStallWatchdog();
        if (instance.cancelledAt) {
          return `Subagent "${typeName}" (Role: ${role}) was cancelled.`;
        }
        closeThinkingNode();
        const partialReport = extractSubagentReport(agentInstance, subagentId);
        if (partialReport) instance.result = partialReport;
        const failureMessage = waitTimedOut && timeoutMs !== undefined
          ? buildSubagentTimeoutMessage({
              typeName,
              role,
              subagentId,
              budgetMs: timeoutMs,
              partialReport,
              retryTimeoutMs: resolveSubagentTimeoutMs(timeoutMs * 2),
            })
          : stallAbortReason
            ? buildSubagentStallMessage({
                typeName,
                role,
                subagentId,
                idleMs: stallIdleMs,
                partialReport,
                retryHint: `re-invoke "${typeName}"`,
              })
            : err.message;
        logs.push(`[ERROR] Subagent failed: ${failureMessage}\n`);
        logs.push(`└──────────────────────────────────────────────\n`);
        instance.status = "error";
        instance.completedAt = Date.now();
        persistSubagentTranscript(instance);
        finishTeamMembership(instance.result, "failed");
        runSubagentPromptOptimization(typeName, baseSystemPrompt, prompt, agentInstance).catch(() => {});
        notifySubagentsChanged();
        appendMasterLog(`[ERROR] Subagent "${typeName}" [ID: ${subagentId}] failed: ${err.message}`);
        if (instance.agent) {
          instance.agent.writeToLogFile("SUBAGENT_FAILED", failureMessage);
        }
        instance.agent = undefined;
        return `Subagent failed: ${failureMessage}`;
      }
    } else {
      let settled = false;
      let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
      let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
      let bgPoll: ReturnType<typeof setInterval> | undefined;

      const clearTimer = () => {
        if (timeoutTimer !== undefined) {
          clearTimeout(timeoutTimer);
          timeoutTimer = undefined;
        }
        if (bgPoll !== undefined) {
          clearInterval(bgPoll);
          bgPoll = undefined;
        }
      };

      const finalizeSuccess = () => {
        if (settled) return;
        // Cancelled workers were already settled by cancelSubagent: keep the
        // `terminated` status and the board release it performed.
        if (instance.cancelledAt) return;
        settled = true;
        if (deadlineTimer !== undefined) {
          clearTimeout(deadlineTimer);
          deadlineTimer = undefined;
        }
        stopStallWatchdog();
        clearTimer();
        closeThinkingNode();
        logs.push(`└──────────────────────────────────────────────\n`);
        instance.result = extractSubagentReport(agentInstance, subagentId);
        let outcome = classifyDelegationReport(instance.result || "");
        // A completion claim without re-checkable evidence is unverified, not success.
        if (outcome === "completed" && verifyDelegationCompletion(instance.result || "") === "unverified") {
          outcome = "unverified";
        }
        instance.status = delegationReportFailed(outcome) ? "error" : "completed";
        instance.reportOutcome = outcome;
        instance.completedAt = Date.now();
        persistSubagentTranscript(instance);
        finishTeamMembership(instance.result, outcome);
        runSubagentPromptOptimization(typeName, baseSystemPrompt, prompt, agentInstance).catch(() => {});
        instance.agent = undefined;
        notifySubagentsChanged();
        appendMasterLog(`[INFO] Subagent "${typeName}" [ID: ${subagentId}] reported outcome: ${outcome}.`);

        // Reactive background wakeup: automatically inform parent agent of completion
        if (parentAgent && typeof parentAgent.getHistory === "function") {
          try {
            parentAgent.getHistory().addMessage({
              role: "system",
              content: `[${delegationReportFailed(outcome) ? "SUBAGENT_BLOCKED" : outcome === "unverified" ? "SUBAGENT_UNVERIFIED" : "SUBAGENT_COMPLETED"}]\nSubagent "${typeName}" (Role: ${role}, ID: ${subagentId}) reported outcome: ${outcome}.\nReport:\n${instance.result || "(no report)"}`,
              timestamp: Date.now(),
            });
          } catch {}
        }
      };

      const finalizeError = (message: string) => {
        if (settled) return;
        if (instance.cancelledAt) return;
        settled = true;
        stopStallWatchdog();
        clearTimer();
        if (deadlineTimer !== undefined) {
          clearTimeout(deadlineTimer);
          deadlineTimer = undefined;
        }
        closeThinkingNode();
        logs.push(`[ERROR] Subagent failed: ${message}\n`);
        logs.push(`└──────────────────────────────────────────────\n`);
        instance.status = "error";
        instance.completedAt = Date.now();
        const partialReport = extractSubagentReport(agentInstance, subagentId);
        if (partialReport) instance.result = partialReport;
        persistSubagentTranscript(instance);
        finishTeamMembership(instance.result, "failed");
        runSubagentPromptOptimization(typeName, baseSystemPrompt, prompt, agentInstance).catch(() => {});
        notifySubagentsChanged();
        appendMasterLog(`[ERROR] Subagent "${typeName}" [ID: ${subagentId}] failed: ${message}`);
        if (instance.agent) {
          instance.agent.writeToLogFile("SUBAGENT_FAILED", message);
        }
        instance.agent = undefined;

        // Reactive background wakeup: automatically inform parent agent of error
        if (parentAgent && typeof parentAgent.getHistory === "function") {
          try {
            parentAgent.getHistory().addMessage({
              role: "system",
              content: `[SUBAGENT_FAILED]\nSubagent "${typeName}" (Role: ${role}, ID: ${subagentId}) failed: ${message}\n${instance.result ? `Report:\n${instance.result}` : ""}`,
              timestamp: Date.now(),
            });
          } catch {}
        }
      };

      if (timeoutMs !== undefined) {
        const limit = timeoutMs;
        // Warn the worker before the hard abort so it can still emit a partial
        // report instead of losing every finding it collected.
        deadlineTimer = setTimeout(() => {
          if (subagentInstances.get(subagentId)?.status === "paused") return;
          const nudge = buildDeadlineNudge({ typeName, role, budgetMs: limit });
          try {
            agentInstance.getHistory().addMessage({ role: "system", content: nudge, timestamp: Date.now() });
          } catch {}
          appendCapped(logs, `│   [DEADLINE] ${nudge.split("\n")[0]}\n`);
          appendMasterLog(`[WARN] Subagent "${typeName}" [ID: ${subagentId}] budget nudge sent at ${Math.round(SUBAGENT_DEADLINE_NUDGE_RATIO * 100)}% of ${limit}ms.`);
        }, Math.max(1, Math.floor(limit * SUBAGENT_DEADLINE_NUDGE_RATIO)));
        deadlineTimer.unref?.();
        timeoutTimer = setTimeout(() => {
          const bgInst = subagentInstances.get(subagentId);
          const bgEffective = Date.now() - (bgInst?.startedAt ?? Date.now()) - (bgInst?.pausedTotalMs ?? 0);
          if (bgInst?.status === "paused" || bgEffective < timeoutMs) {
            bgPoll = setInterval(() => {
              const cur = subagentInstances.get(subagentId);
              if (!cur) { if (bgPoll !== undefined) clearInterval(bgPoll); bgPoll = undefined; return; }
              if (cur.status === "paused") return;
              if (cur.cancelledAt || cur.status === "completed" || cur.status === "error" || cur.status === "terminated") { if (bgPoll !== undefined) clearInterval(bgPoll); bgPoll = undefined; return; }
              const eff = Date.now() - (cur.startedAt ?? Date.now()) - (cur.pausedTotalMs ?? 0);
              if (eff >= timeoutMs) {
                if (bgPoll !== undefined) clearInterval(bgPoll);
                bgPoll = undefined;
                try { agentInstance.abort("subagent timeout"); } catch {}
                finalizeError(buildSubagentTimeoutMessage({
                  typeName,
                  role,
                  subagentId,
                  budgetMs: limit,
                  partialReport: extractSubagentReport(agentInstance, subagentId),
                  retryTimeoutMs: resolveSubagentTimeoutMs(limit * 2),
                }));
              }
            }, 1000);
            bgPoll.unref?.();
            return;
          }
          try { agentInstance.abort("subagent timeout"); } catch {}
          finalizeError(buildSubagentTimeoutMessage({
            typeName,
            role,
            subagentId,
            budgetMs: limit,
            partialReport: extractSubagentReport(agentInstance, subagentId),
            retryTimeoutMs: resolveSubagentTimeoutMs(limit * 2),
          }));
        }, timeoutMs);
        timeoutTimer.unref?.();
      }

      startStallWatchdog(() => {
        finalizeError(buildSubagentStallMessage({
          typeName,
          role,
          subagentId,
          idleMs: stallIdleMs,
          partialReport: extractSubagentReport(agentInstance, subagentId),
          retryHint: `re-invoke "${typeName}"`,
        }));
      });
      agentInstance.sendMessage(prompt).then(() => {
        finalizeSuccess();
      }).catch((err: any) => {
        finalizeError(stallAbortReason
          ? buildSubagentStallMessage({
              typeName,
              role,
              subagentId,
              idleMs: stallIdleMs,
              partialReport: extractSubagentReport(agentInstance, subagentId),
              retryHint: `re-invoke "${typeName}"`,
            })
          : err.message || String(err));
      });

      return `Invoked subagent "${typeName}" (Role: ${role}) in background. Conversation ID: ${subagentId}`;
    }
  },
};

export const sendMessageTool: Tool = {
  name: "send_message",
  description: "Send a follow-up message to an active subagent.",
  parameters: {
    type: "object",
    properties: {
      recipientId: {
        type: "string",
        description: "The conversation ID or role/type name of the subagent (e.g. 'researcher', 'coder')",
      },
      message: {
        type: "string",
        description: "The follow-up message to send",
      },
      wait: {
        type: "boolean",
        description: "Whether to wait synchronously for the subagent to finish and return its final report/output. Defaults to true.",
      },
    },
    required: ["recipientId", "message"],
  },
  async execute(args, cwd, signal) {
    const { subagentTypes, subagentInstances, notifySubagentsChanged, getMasterAgent, getActiveQuestionHandler, appendMasterLog } = await import("./state.js");
    const recipientId = (args.recipientId ?? args.recipient_id ?? args.recipient ?? args.conversationId ?? args.conversation_id) as string;
    const message = (args.message ?? args.prompt ?? args.initial_message) as string;
    const wait = args.wait !== false;
    const sendParentAgent = agentLocalStorage.getStore();

    const instance = await resolveSubagentInstance(recipientId);
    if (!instance) {
      return `Error: Subagent instance "${recipientId}" not found. Use 'list' action to see available IDs and role names.`;
    }

    if (instance.status !== "running" && instance.status !== "paused" && instance.status !== "idle") {
      return `Error: Subagent "${recipientId}" is not active or paused (status: ${instance.status}).`;
    }

    const isPaused = instance.status === "paused";
    const wasRunning = instance.status === "running";
    let agentInstance = instance.agent;

    if (isPaused) {
      const { typeName, role, logs, historyFilePath } = instance;
      const logsList = logs || [];
      let lastTextIdx = -1;
      let isFirstNode = logsList.length === 0;

      const appendToThinkingNode = (text: string) => {
        if (lastTextIdx === -1) {
          logsList.push(`${isFirstNode ? "┌" : "├"}───[ ✦ COGNITIVE THINKING ]\n`);
          isFirstNode = false;
          logsList.push(`│   `);
          lastTextIdx = logsList.length - 1;
        }

        const parts = text.split("\n");
        if (parts.length === 1) {
          logsList[lastTextIdx] += parts[0];
        } else {
          logsList[lastTextIdx] += parts[0] + "\n";
          for (let i = 1; i < parts.length - 1; i++) {
            logsList.push(`│   ${parts[i]}\n`);
          }
          logsList.push(`│   `);
          lastTextIdx = logsList.length - 1;
          logsList[lastTextIdx] += parts[parts.length - 1];
        }
      };

      const closeThinkingNode = () => {
        if (lastTextIdx >= 0) {
          if (logsList[lastTextIdx] === "│   ") {
            logsList.pop();
            const lastIndex = logsList.length - 1;
            if (lastIndex >= 0 && logsList[lastIndex].includes("[ ✦ COGNITIVE THINKING ]")) {
              logsList.pop();
            } else {
              logsList.push(`│\n`);
            }
          } else {
            if (!logsList[lastTextIdx].endsWith("\n")) {
              logsList[lastTextIdx] += "\n";
            }
            logsList.push(`│\n`);
          }
          lastTextIdx = -1;
        }
      };

      // Import prompt & toolset
      const { resolveSubagentToolset } = await import("./toolsets.js");
      const { getSubagentSystemPrompt, PARENT_APPROVAL_RULE } = await import("../prompts.js");
      const subType = subagentTypes.get(typeName);
      const baseSystemPrompt = await getSubagentSystemPrompt(typeName, subType?.systemPrompt || "");
      const resumeReportInstruction = SUBAGENT_REPORT_INSTRUCTION(recipientId);
      const toolset = resolveSubagentToolset(typeName, {
        toolset: subType?.toolset,
        baseType: subType?.baseType,
        enableWriteTools: subType?.enableWriteTools,
      });
      const hasWriteTools = toolset.some(t => t.name === "writeToFile" || t.name === "write_to_file" || t.name === "replaceFileContent" || t.name === "edit");
      const writeMandate = hasWriteTools
        ? `\n\n## FILE MODIFICATION MANDATE\n` +
          `You have file writing and editing tools enabled. When implementing changes, porting, or writing files, ` +
          `you MUST write and save all files directly to disk using the file tools (e.g. writeToFile, replaceFileContent, edit). ` +
          `Do NOT merely print code blocks or scripts in your response text without creating or modifying the actual files on disk.\n`
        : "";
      const approvalRuleBlock = instance.parentAgent ? `\n\n${PARENT_APPROVAL_RULE}` : "";
      const systemPrompt = baseSystemPrompt.includes("SUBAGENT TASK REPORT")
        ? `${baseSystemPrompt}${writeMandate}${approvalRuleBlock}`
        : `${baseSystemPrompt}${writeMandate}\n\n${resumeReportInstruction}${approvalRuleBlock}`;

      agentInstance = new (await import("../agent.js")).Agent(
        (event) => {
          if (event.type === "text" || event.type === "reasoning") {
            appendToThinkingNode(event.content);
            notifySubagentsChanged();
          } else if (event.type === "error") {
            closeThinkingNode();
            appendCapped(logsList, `${isFirstNode ? "┌" : "├"}───[ 🚨 ERROR ]\n`);
            isFirstNode = false;
            const lines = event.message.split("\n");
            for (const line of lines) {
              appendCapped(logsList, `│   ${line}\n`);
            }
            logsList.push(`│\n`);
            agentInstance.writeToLogFile("SUBAGENT_ERROR", event.message);
            notifySubagentsChanged();
          } else if (event.type === "tool_start") {
            recordTlineChildToolEvent(agentInstance, recipientId, event);
            closeThinkingNode();
            appendCapped(logsList, `${isFirstNode ? "┌" : "├"}───[ ⚙️ TOOL CALL: ${event.toolCall.name} ]\n`);
            isFirstNode = false;
            appendCapped(logsList, `│   Description: ${event.description}\n`);
            // Format args
            const entries = Object.entries(event.toolCall.args);
            const formatted = entries.map(([k, v]) => `${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`).join(", ");
            appendCapped(logsList, `│   Args: { ${formatted} }\n`);
            logsList.push(`│\n`);
            notifySubagentsChanged();
          } else if (event.type === "tool_end") {
            recordTlineChildToolEvent(agentInstance, recipientId, event);
            closeThinkingNode();
            const r = event.toolResult;
            const status = r.isError ? "🔴 FAILED" : "🟢 SUCCESS";
            appendCapped(logsList, `│   └───[ ${status} ]\n`);
            const resultStr = typeof r.result === "string" ? r.result : JSON.stringify(r.result);
            const truncated = resultStr.slice(0, 2000) + (resultStr.length > 2000 ? "..." : "");
            const resultLines = truncated.split("\n");
            for (const line of resultLines) {
              appendCapped(logsList, `│       ${line}\n`);
            }
            logsList.push(`│\n`);
            notifySubagentsChanged();
          } else if (event.type === "token_usage") {
            const inst = subagentInstances.get(recipientId);
            if (inst) {
              inst.tokenUsage = {
                prompt: (inst.tokenUsage?.prompt || 0) + (event.promptTokens || 0),
                completion: (inst.tokenUsage?.completion || 0) + (event.completionTokens || 0),
              };
              if (event.durationMs && event.durationMs > 0 && event.completionTokens > 0) {
                inst.speed = event.completionTokens / (event.durationMs / 1000);
              }
            }
            notifySubagentsChanged();
          } else if (event.type === "illegal_operation") {
            const v = event.violation;
            const icon = v.severity === "critical" ? "🚨" : "⚠️";
            closeThinkingNode();
            appendCapped(logsList, `${isFirstNode ? "┌" : "├"}───[ ${icon} ILLEGAL OPERATION ]\n`);
            isFirstNode = false;
            appendCapped(logsList, `│   Reason: ${v.reason}\n`);
            appendCapped(logsList, `│   Tool: ${v.toolName}\n`);
            appendCapped(logsList, `│   Detail: ${v.description}\n`);
            logsList.push(`│\n`);
            const inst = subagentInstances.get(recipientId);
            if (inst) {
              if (!inst.violations) inst.violations = [];
              inst.violations.push(v);
            }
            appendMasterLog(`[ILLEGAL_OP] ${icon} Subagent ${recipientId} (${role}): ${v.reason} — ${v.description}`);
            notifySubagentsChanged();

            // Auto-escalation: inject system message into parent agent's conversation
            if (v.severity === "critical" && sendParentAgent && typeof sendParentAgent.getHistory === "function") {
              try {
                const criticalCount = (inst?.violations || []).filter(vv => vv.severity === "critical").length;
                sendParentAgent.getHistory().addMessage({
                  role: "system",
                  content: `[ILLEGAL_OPERATION — AUTO-ESCALATION]\n` +
                    `🚨 Subagent "${role}" (type: ${typeName}, ID: ${recipientId}) committed a CRITICAL violation.\n` +
                    `Reason: ${v.reason}\n` +
                    `Tool: ${v.toolName}\n` +
                    `Detail: ${v.description}\n` +
                    `Total critical violations for this Subagent: ${criticalCount}\n` +
                    `Consider using manage_subagents (action: "kill") to terminate this Subagent if it continues violating policies.`,
                  timestamp: Date.now(),
                });
              } catch {}
            }
          }
        },
        // Permission: inherit parent approval or fail closed, block destructive commands
        async (toolCall, desc) => {
          const cmd = (toolCall.args?.command as string || "").trim();
          if (cmd && (await isDestructiveCommand(cmd))) {
            appendMasterLog(`[PERMISSION_DENIED] Destructive command blocked for Subagent ${recipientId} (${role}): "${cmd}"`);
            return false;
          }
          const provenance = `[Subagent ${recipientId} (${role}) via parent ${instance.parentAgent?.sessionId || "root"}]`;
          appendMasterLog(`[PERMISSION_REQUEST] ${provenance} requests permission for ${toolCall.name}: ${desc}`);
          if (instance.parentAgent && typeof (instance.parentAgent as any).onPermission === "function") {
            try {
              const approved = await (instance.parentAgent as any).onPermission(toolCall, `${provenance} ${desc}`);
              appendMasterLog(`[PERMISSION_RESULT] ${provenance} ${toolCall.name}: ${approved ? "APPROVED" : "DENIED"}`);
              return approved === "session" ? true : !!approved;
            } catch (err: any) {
              appendMasterLog(`[PERMISSION_ERROR] ${provenance} failed to resolve parent permission: ${err.message}`);
              return false;
            }
          }
          appendMasterLog(`[PERMISSION_DENIED] ${provenance} no parent permission handler available; failing closed.`);
          return false;
        },
        async (question, options = []) => {
          if (await mainProcessAutoApproveSimpleTaskConfirm(instance.parentAgent, question, options)) {
            appendMasterLog(`[PERMISSION_AUTO] Subagent ${recipientId} (${role}) simple-task modify confirm auto-approved by main-process Full YOLO.`);
            return "Yes";
          }
          const master = getMasterAgent();
          if (master && typeof (master as any).answerQuestionAsMaster === "function") {
            appendMasterLog(`[QUESTION] Subagent ${recipientId} (${role}) asks: ${question} | Options: ${options.join(", ")}`);
            const answer = await (master as any).answerQuestionAsMaster(question, options, {
              source: "subagent",
              role,
              typeName,
            });
            appendMasterLog(`[MASTER ANSWER] For Subagent ${recipientId} (${role}): "${answer}"`);
            return answer;
          }
          // Single-mode fallback: route to user UI
          const handler = getActiveQuestionHandler();
          if (handler) {
            return handler(`[Subagent ${recipientId} (${role})]: ${question}`, options);
          }
          const qStr = typeof question === "string" ? question : JSON.stringify(question);
          appendMasterLog(`[NEEDS_INPUT] Subagent ${recipientId} (${role}) question unhandled: ${qStr}`);
          instance.status = "waiting";
          throw new Error(
            `[NEEDS_INPUT] No active user interface or master orchestrator is available to answer question: "${qStr}". Execution paused pending user input.`
          );
        },
        systemPrompt,
        toolset,
        cwd
      );

      // Resume only the originally owned agent journal scope; never inherit
      // from a different caller that happened to find the subagent ID.
      inheritTlineChildScope(instance.parentAgent, agentInstance, recipientId);
      if (instance.fileScope && instance.fileScope.length > 0) {
        agentInstance.fileScope = instance.fileScope;
      }
      // Re-setup delegation properties
      const parentAgent = agentLocalStorage.getStore();
      const parentDepth = parentAgent ? parentAgent.delegationDepth : 0;
      agentInstance.delegationDepth = parentDepth + 1;
      agentInstance.tier = "subagent";
      agentInstance.subagentType = typeName;
      // Resumed workers keep the same YOLO policy as a fresh spawn.
      agentInstance.disableAmbientYoloMode = !subagentInheritsAmbientYolo(typeName);

      // Parent approval channel for the resumed incarnation (grants from the
      // previous incarnation are session-scoped and intentionally not carried).
      if (instance.parentAgent) {
        try {
          const { createParentApprovalHandler } = await import("../agent/parentApproval.js");
          const resumedTeamId = (instance.agent as any)?.teamId as string | undefined;
          let resumedTeamStore: typeof import("../team/teamStore.js") | undefined;
          if (resumedTeamId) {
            try {
              resumedTeamStore = await import("../team/teamStore.js");
            } catch {}
          }
          agentInstance.onParentApprovalRequest = createParentApprovalHandler({
            parentAgent: instance.parentAgent as any,
            subagentId: recipientId,
            role,
            typeName,
            parentWaiting: wait,
            teamId: resumedTeamId,
            taskOrigin: `${typeName} / ${role} (resumed)`,
            resolveTeamOccupiedScopes:
              resumedTeamId && resumedTeamStore
                ? () => {
                    try {
                      const team = resumedTeamStore.getTeam(resumedTeamId);
                      return (team?.tasks ?? [])
                        .filter(
                          (t) =>
                            Array.isArray(t.fileScope) &&
                            t.fileScope.length > 0 &&
                            (t.status === "claimed" || t.status === "in_progress") &&
                            !!t.assignee &&
                            t.assignee !== recipientId
                        )
                        .map((t) => ({ taskId: t.id, scope: [...t.fileScope] }));
                    } catch {
                      return [];
                    }
                  }
                : undefined,
            log: appendMasterLog,
          });
        } catch {}
      }

      // Load history
      if (historyFilePath) {
        await agentInstance.loadHistoryFromPath(historyFilePath);
      }

      instance.agent = agentInstance;
      instance.status = "running";
      notifySubagentsChanged();
      appendMasterLog(`[INFO] Resuming Subagent "${role}" from pause...`);
    } else {
      instance.status = "running";
      notifySubagentsChanged();
    }

    if (wait && wasRunning) {
      // A running agent only enqueues the message and resolves immediately, so
      // awaiting it would report the previous turn as this outcome and drop the
      // live worker from the registry. Queue, then let the caller poll status.
      agentInstance.sendMessage(message, signal).catch(() => {});
      return `Subagent "${recipientId}" is still running; the message was queued for its next turn. ` +
        `Check manage_subagents(action:"status", conversationIds:["${recipientId}"]) before expecting a report.`;
    }

    if (wait) {
      try {
        await agentInstance.sendMessage(message, signal);
        let result = instance.result;
        if (agentInstance && typeof agentInstance.getHistory === "function") {
          const msgs = agentInstance.getHistory().getMessages();
          const lastAssistantMsg = [...msgs].reverse().find(m => m.role === "assistant");
          if (lastAssistantMsg) {
            result = contentToString(lastAssistantMsg.content);
          }
        }
        instance.result = result;
        const outcome = classifyDelegationReport(result || "");
        instance.status = delegationReportFailed(outcome) ? "error" : "completed";
        instance.reportOutcome = outcome;
        instance.agent = undefined;
        notifySubagentsChanged();
        return `Subagent "${recipientId}" finished execution; reported outcome: ${outcome}. Report:\n\n${surfaceSubagentMemoryCandidates(result || "(no report)")}`;
      } catch (err: any) {
        instance.status = "error";
        instance.result = extractSubagentReport(agentInstance, recipientId) || instance.result;
        notifySubagentsChanged();
        if (agentInstance) {
          agentInstance.writeToLogFile("SUBAGENT_FAILED", err.message);
        }
        instance.agent = undefined;
        return `Subagent failed: ${err.message}`;
      }
    } else {
      agentInstance.sendMessage(message).then(() => {
        let result = instance.result;
        if (agentInstance && typeof agentInstance.getHistory === "function") {
          const msgs = agentInstance.getHistory().getMessages();
          const lastAssistantMsg = [...msgs].reverse().find(m => m.role === "assistant");
          if (lastAssistantMsg) {
            result = contentToString(lastAssistantMsg.content);
          }
        }
        instance.result = result;
        const outcome = classifyDelegationReport(result || "");
        instance.status = delegationReportFailed(outcome) ? "error" : "completed";
        instance.reportOutcome = outcome;
        instance.agent = undefined;
        notifySubagentsChanged();

        if (sendParentAgent && typeof sendParentAgent.getHistory === "function") {
          try {
            sendParentAgent.getHistory().addMessage({
              role: "system",
              content: `[${delegationReportFailed(outcome) ? "SUBAGENT_MESSAGE_BLOCKED" : outcome === "unverified" ? "SUBAGENT_MESSAGE_UNVERIFIED" : "SUBAGENT_MESSAGE_COMPLETED"}]\nSubagent "${recipientId}" reported outcome: ${outcome}.\nOutput:\n${result || "(no output)"}`,
              timestamp: Date.now(),
            });
          } catch {}
        }
      }).catch((err: any) => {
        instance.status = "error";
        instance.result = extractSubagentReport(agentInstance, recipientId) || instance.result;
        notifySubagentsChanged();
        if (agentInstance) {
          agentInstance.writeToLogFile("SUBAGENT_FAILED", err.message || String(err));
        }
        instance.agent = undefined;

        if (sendParentAgent && typeof sendParentAgent.getHistory === "function") {
          try {
            sendParentAgent.getHistory().addMessage({
              role: "system",
              content: `[SUBAGENT_MESSAGE_FAILED]\nSubagent "${recipientId}" failed to process follow-up message: ${err.message || String(err)}`,
              timestamp: Date.now(),
            });
          } catch {}
        }
      });

      return `Message sent to subagent "${recipientId}". Subagent is processing.`;
    }
  },
};

export const manageSubagentsTool: Tool = {
  name: "manage_subagents",
  description: "List subagent types/instances, check status/logs, retrieve reports, or terminate them.",
  parameters: {
    type: "object",
    properties: {
      action: {
        type: "string",
        enum: ["list", "status", "logs", "report", "violations", "team", "kill", "kill_all", "pause", "resume", "start"],
        description: "Action to perform",
      },
      conversationIds: {
        type: "array",
        items: { type: "string" },
        description: "List of conversation IDs or role/type names (e.g. 'researcher', 'coder') to check status, kill, or read logs/reports from",
      },
    },
    required: ["action"],
  },
  async execute(args, cwd, signal) {
    const { subagentTypes, subagentInstances, notifySubagentsChanged, getMasterAgent, getActiveQuestionHandler, appendMasterLog } = await import("./state.js");
    const action = args.action as string;
    const rawIds = args.conversationIds ?? args.conversation_ids ?? args.conversation_id ?? args.conversationId;
    const conversationIds = Array.isArray(rawIds) ? (rawIds as string[]) : (rawIds ? [String(rawIds)] : []);

    if (action === "list") {
      const lines: string[] = ["Defined Subagent Types:"];
      if (subagentTypes.size === 0) lines.push("  None");
      for (const [name, t] of subagentTypes.entries()) {
        lines.push(`  - ${name}: ${t.description}`);
      }
      lines.push("\nActive Subagent Instances:");
      if (subagentInstances.size === 0) lines.push("  None");
      for (const [id, inst] of subagentInstances.entries()) {
        let line = `  - ID: ${id} | Type: ${inst.typeName} | Role: ${inst.role} | Status: ${inst.status}`;
        if (inst.violations && inst.violations.length > 0) {
          line += ` | Violations: ${inst.violations.length}`;
        }
        if (inst.status === "completed" && inst.result) {
          const snippet = inst.result.length > 120 ? inst.result.slice(0, 120) + "..." : inst.result;
          line += `\n    Report: ${snippet.replace(/\n/g, "\n    ")}`;
        }
        lines.push(line);
      }
      return lines.join("\n");
    }

    if (action === "status") {
      if (conversationIds.length > 0) {
        const lines: string[] = [];
        for (const id of conversationIds) {
          const inst = await resolveSubagentInstance(id);
          if (!inst) {
            lines.push(`Error: Subagent instance "${id}" not found. Use 'list' action to see available IDs and role names.`);
          } else {
            let line = `Subagent Status for "${id}": ID: ${inst.id} | Type: ${inst.typeName} | Role: ${inst.role} | Status: ${inst.status}`;
            if (inst.violations && inst.violations.length > 0) {
              line += ` | Violations: ${inst.violations.length}`;
            }
            if (inst.status === "completed" && inst.result) {
              const snippet = inst.result.length > 120 ? inst.result.slice(0, 120) + "..." : inst.result;
              line += `\n  Report: ${snippet.replace(/\n/g, "\n  ")}`;
            }
            lines.push(line);
          }
        }
        return lines.join("\n\n");
      }

      const lines: string[] = ["Active Subagent Statuses:"];
      if (subagentInstances.size === 0) lines.push("  None");
      for (const [id, inst] of subagentInstances.entries()) {
        let line = `  - ID: ${id} | Type: ${inst.typeName} | Role: ${inst.role} | Status: ${inst.status}`;
        if (inst.violations && inst.violations.length > 0) {
          line += ` | Violations: ${inst.violations.length}`;
        }
        if (inst.status === "completed" && inst.result) {
          const snippet = inst.result.length > 120 ? inst.result.slice(0, 120) + "..." : inst.result;
          line += `\n    Report: ${snippet.replace(/\n/g, "\n    ")}`;
        }
        lines.push(line);
      }
      return lines.join("\n");
    }

    if (action === "logs") {
      if (!conversationIds || conversationIds.length === 0) {
        return "Error: conversationIds is required to retrieve logs.";
      }
      const id = conversationIds[0];
      const inst = await resolveSubagentInstance(id);
      if (!inst) {
        return `Error: Subagent instance "${id}" not found. Use 'list' action to see available IDs and role names.`;
      }
      return `Logs for Subagent ${inst.id} (${inst.role}):\n${inst.logs.join("") || "(no logs yet)"}`;
    }

    if (action === "report") {
      if (!conversationIds || conversationIds.length === 0) {
        return "Error: conversationIds is required to retrieve the report.";
      }
      const id = conversationIds[0];
      const inst = await resolveSubagentInstance(id);
      if (!inst) {
        return `Error: Subagent instance "${id}" not found. Use 'list' action to see available IDs and role names.`;
      }
      return `Report for Subagent ${inst.id} (${inst.role}):\n\n${surfaceSubagentMemoryCandidates(inst.result || "No report available yet.")}`;
    }

    if (action === "violations") {
      const lines: string[] = ["Subagent Violations Report:"];
      let hasViolations = false;
      for (const [id, inst] of subagentInstances.entries()) {
        const vList = inst.violations || [];
        if (vList.length === 0) continue;
        hasViolations = true;
        lines.push(`\n  ${inst.typeName} / ${inst.role} (ID: ${id}) — ${vList.length} violation(s):`);
        for (const v of vList) {
          const icon = v.severity === "critical" ? "🚨" : "⚠️";
          const time = new Date(v.timestamp).toISOString();
          lines.push(`    ${icon} [${time}] ${v.reason}: ${v.description}`);
        }
      }
      if (!hasViolations) lines.push("  No violations recorded.");
      return lines.join("\n");
    }

        if (action === "pause" || action === "resume" || action === "start") {
      if (!conversationIds || conversationIds.length === 0) {
        return `Error: conversationIds is required for ${action} action.`;
      }
      const { pauseSubagent, resumeSubagent } = await import("./subagentCancel.js");
      const done: string[] = [];
      const errors: string[] = [];
      for (const id of conversationIds) {
        const inst = await resolveSubagentInstance(id);
        if (!inst) {
          errors.push(`"${id}" not found`);
          continue;
        }
        try {
          const res = action === "pause" ? pauseSubagent(inst.id) : resumeSubagent(inst.id);
          // Report the resulting status per ID so one batch call is
          // self-verifying; callers must not need a follow-up status poll.
          if (res.ok) done.push(`${inst.id} (${inst.status})`);
          else errors.push(`"${inst.id}" ${res.reason}`);
        } catch (err) {
          // One failing ID must not abort the rest of the batch.
          errors.push(`"${inst.id}" ${(err as Error)?.message ?? String(err)}`);
        }
      }
      const verb = action === "pause" ? "Paused" : "Resumed";
      const parts: string[] = [];
      if (done.length > 0) parts.push(`${verb} subagents: ${done.join(", ")}`);
      if (errors.length > 0) parts.push(`Errors: ${errors.join("; ")}`);
      return parts.length > 0 ? `${parts.join(". ")}.` : `No subagent matched: ${conversationIds.join(", ")}.`;
    }

    if (action === "kill") {
      if (!conversationIds || conversationIds.length === 0) {
        return "Error: conversationIds is required for kill action.";
      }
      const { cancelSubagent } = await import("./subagentCancel.js");
      const cancelled: string[] = [];
      for (const id of conversationIds) {
        const inst = await resolveSubagentInstance(id);
        if (inst && cancelSubagent(inst.id, "kill")) cancelled.push(inst.id);
      }
      return cancelled.length > 0
        ? `Terminated subagents: ${cancelled.join(", ")} (board claims released).`
        : `No running subagent matched: ${conversationIds.join(", ")}.`;
    }

    if (action === "kill_all") {
      const { cancelAllSubagents } = await import("./subagentCancel.js");
      const cancelled = cancelAllSubagents("kill_all");
      return `Terminated ${cancelled} subagent instance${cancelled === 1 ? "" : "s"}; board claims released.`;
    }

    if (action === "team") {
      const { getTeam, listTeams } = await import("../team/teamStore.js");
      // A listing is still scoped: an agent must not enumerate another
      // workspace's boards, while legacy NULL-workspace boards stay visible.
      const teams = listTeams(deriveTeamWorkspace(agentLocalStorage.getStore()?.workingDirectory, cwd));
      if (teams.length === 0) return "No teams. Create one with team_create(objective:'...').";
      const lines: string[] = ["Team Boards:"];
      for (const summary of teams) {
        lines.push(
          `  - ${summary.id} (${summary.status}) ${summary.tasksDone}/${summary.tasksTotal} done, ` +
            `${summary.members} member(s): ${summary.objective}`
        );
        const state = getTeam(summary.id);
        for (const task of state?.tasks ?? []) {
          lines.push(
            `      ${task.id} [${task.status}] ${task.title}` +
              (task.assignee ? ` <- ${task.assignee}` : "")
          );
        }
        const stale = (state?.tasks ?? []).filter(
          (task) => task.leaseExpiresAt !== undefined && task.leaseExpiresAt < Date.now()
        );
        if (stale.length > 0) {
          lines.push(`      stale leases (will be reclaimed on next read): ${stale.map((t) => t.id).join(", ")}`);
        }
      }
      return lines.join("\n");
    }

    return formatUnknownActionError(action, ["list", "status", "logs", "report", "violations", "team", "kill", "kill_all", "pause", "resume", "start"], "Use \"report\" (singular), not \"reports\".");
  },
};

async function collectAgentTraces(agentInstance: any): Promise<any[]> {
  try {
    const messages = await agentInstance.getMessages();
    const traces: any[] = [];
    for (let i = 0; i < messages.length; i++) {
      const msg = messages[i];
      if (msg.role === "assistant" && msg.toolCalls) {
        for (const tc of msg.toolCalls) {
          let resultText = "No result";
          let isError = false;
          const toolMsg = messages.find((m: any) => m.role === "tool" && m.toolCallId === tc.id);
          if (toolMsg) {
            resultText = typeof toolMsg.content === "string" ? toolMsg.content : JSON.stringify(toolMsg.content);
            isError = toolMsg.isError === true;
          }
          traces.push({
            name: tc.name,
            args: tc.args,
            result: resultText,
            isError,
          });
        }
      }
    }
    return traces;
  } catch {
    return [];
  }
}

async function runSubagentPromptOptimization(
  typeName: string,
  baseSystemPrompt: string,
  goal: string,
  agentInstance: any
) {
  try {
    const traces = await collectAgentTraces(agentInstance);
    if (traces.length > 0) {
      const { getModelInstanceForTier } = await import("../config.js");
      const model = getModelInstanceForTier("single", 0, undefined, true);
      const { PromptOptimizer } = await import("../agent/promptOptimizer.js");
      const optimizer = new PromptOptimizer(model);
      await optimizer.optimizePrompt(typeName, baseSystemPrompt, goal, traces);
    }
  } catch {
    // Non-critical
  }
}
