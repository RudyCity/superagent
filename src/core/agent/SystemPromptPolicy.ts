import type { Message } from "../conversation.js";
import { contentToString } from "../conversation.js";

/** Build a stable skill-search query from the latest request, not old topics. */
export function getCurrentSkillQuery(messages: Message[]): string {
  const userRequests = messages.filter((m) => m.role === "user").map((m) => contentToString(m.content).trim()).filter(Boolean);
  const latest = userRequests.at(-1) || "";
  if (/^(?:lanjut|lanjutkan|continue|resume|go ahead|proceed|oke|ok|yes|iya|sip|gas|terus)[.!\s]*$/i.test(latest) && userRequests.length > 1) {
    return userRequests[userRequests.length - 2] + " " + latest;
  }
  return latest;
}

/** Keep operational instructions focused on the active mode. */
export function getModeGuidance(
  mode: string,
  canSwitchMode: boolean,
  modeSource?: "model" | "heuristic" | "override",
  modeReason?: string,
  preferParallel = false,
  preferParallelReason?: string
): string {
  const descriptions: Record<string, string> = {
    ask: "Answer directly. Inspect files/search only when evidence is needed. Do not edit or execute mutating commands.",
    assist: "Complete the requested general-purpose task with appropriate skills and authorized tools. Do not start a software engineering workflow unless code is explicitly involved.",
    research: "Explore with read/search tools, cite evidence, and avoid mutations.",
    implement: "Implement authorized changes; validate affected code and report evidence and remaining issues.",
    debug: "Investigate root cause, apply the smallest safe fix, test impacted paths, and report findings.",
    review: "Review with severity and file:line evidence; edit only if the user requests changes.",
    // `plan` is determined by the main agent in RequestProcessor (ModeRouter).
    plan: "Produce a concrete plan before editing: state the goal, constraints, affected files and interfaces, ordered steps, and verification. Do not modify files until the plan is confirmed or the user asks to proceed.",
  };
  const switchNotice = canSwitchMode
    ? "\n- If the selected mode blocks a user-requested action, use switch_mode; permissions still apply."
    : "";
  const sourceSuffix = modeSource ? ` (source: ${modeSource})` : "";
  const reasonLine = modeReason ? `\nMode reason: ${modeReason}` : "";
  const parallelLine = preferParallel ? "\nParallel team execution preferred for this turn: split decomposable work into parallel subagents with disjoint fileScope before solo sequential work." + (preferParallelReason ? ` (reason: ${preferParallelReason})` : "") : "";
  return "\n# ACTIVE MODE: " + mode + sourceSuffix + reasonLine + "\n" + (descriptions[mode] || descriptions.implement) + switchNotice + parallelLine;
}

/** Discovery is conditional: never tell the model to call tools it cannot see. */
export function getToolDiscoveryGuidance(tier: string, toolNames: string[], mode = "implement", discoveredNames: string[] = []): string {
  if (tier !== "single" || !toolNames.includes("describe_tool")) return "";
  const discoveredNote = discoveredNames.length > 0
    ? ` Tools already described and visible in this session: ${[...discoveredNames].sort().join(", ")} — call them directly, do not describe them again.`
    : "";
  if (mode === "ask") return ["# TOOL ACCESS", "- If evidence needs tools, describe_tool known names first." + (toolNames.includes("list_tools") ? " Otherwise infer intent with list_tools({intent}) or one keyword." : "") + " Only authorized tools; avoid unnecessary calls." + discoveredNote].join(String.fromCharCode(10));
  const listNotice = toolNames.includes("list_tools")
    ? "\n- Infer user intent automatically without waiting for explicit tool names: call list_tools({intent: task_summary}) for unknown capabilities (or query for one keyword / omit for catalog), then describe_tool({names:[...]})."
    : "";
  return "\n# TOOL DISCOVERY"
    + "\n- Call describe_tool({names:[\"tool1\",\"tool2\"]}) once for known tools. Invoke only authorized/described tools; discovery is not permission."
    + listNotice
    + "\n- File calls require arrays, even for one item: read({filePaths:[\"path\"]}) or read({filePaths:[{path:\"path\",offset:1,limit:800}]}), write_to_file({files:[{filePath,content}]}), replace_file_content({edits:[{filePath,targetContent,replacementContent,startLine,endLine}]}), multi_replace_file_content({files:[{filePath,chunks:[{targetContent,replacementContent,startLine,endLine}]}]}), apply_patch({patches:[{filePath,patchContent}]})."
    + `\n- Batch independent operations; serialize stateful and conflicting edits. Do not rediscover an already described tool.${discoveredNote}`;
}

export function getExecutionGuidance(maxIterations: string, canDelegate: boolean, goalMode: boolean, preferParallel = false): string {
  let text = "\n# EXECUTION AND STOP"
    + "\n- Iteration limit: " + maxIterations + ". Stop when the request is answered or the result verified; a synthetic task marker alone is not an unfinished objective."
    + "\n- Do not repeat unchanged tool calls or answers. If blocked or the loop guard stops execution, report incomplete with evidence."
    + "\n- CIRCUIT BREAKER (anti-loop): if the same approach fails twice with the same cause, STOP retrying it — state a new root-cause hypothesis, then pivot (delegate an independent reviewer/researcher subagent or change strategy). Never loop patch-test-patch on the same hypothesis. A runtime nudge may be injected mid-turn on repeated same-cause failures; obey it (pivot or delegate) rather than arguing with it."
    + "\n- Never claim edits, tests, external actions, or builds succeeded without observed results.";
  if (canDelegate && preferParallel) text += "\n- PARALLEL TEAM FIRST: this turn was classified as decomposable/complex. Before solo sequential work, split it into independent subtasks and spawn subagents in parallel in ONE turn with disjoint fileScope (researcher for broad discovery, coder for disjoint implementation slices, reviewer/tester for independent verification). Issue all independent invoke_subagent calls in the same turn, inspect their raw output/diff before accepting, and work solo only on the remaining sequential glue. Solo is reserved for trivial single-file/single-step work." + "\n- Delegation template (fill per subagent): role/typeName=<researcher|coder|reviewer|tester>; objective=<one concrete outcome>; fileScope=<disjoint paths, no overlap>; deliverable=<diff/report + evidence required>; verification=<exact test/command to run>; report=<status, file:line evidence, blockers>." + "\n- Coder->reviewer pipeline: parent must inspect each implementation subagent's raw diff/report before accepting it; for implementation work an independent reviewer (or tester) subagent must verify the result before completion is claimed, and for research work the parent must synthesize and cross-check subagent evidence before concluding.";
  else if (canDelegate) text += "\n- Delegate independent substantial work when useful; verify subagent results before completion.";
  if (goalMode) text += "\n- GOAL MODE: Verify success and emit GOAL_COMPLETE; when blocked or safety-limited, emit GOAL_PARTIAL with evidence. Never override loop guards.";
  return text;
}
