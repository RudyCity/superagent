/**
 * End-of-generation classification for the agent turn loop.
 *
 * Every generation ends in exactly one classified decision — there is no
 * implicit fall-through break. `classifyEnd` is pure: it consumes the
 * generation result plus turn context and returns what the loop must do
 * next. All termination policy (truncation recovery, parent-approval
 * continuation, preamble continuation, autonomous continuation) lives in
 * this one table instead of being scattered across the driver, the
 * iteration processor, and guard helpers.
 */

export const MAX_TEXT_ONLY_CONTINUATIONS = 2;
export const MAX_AUTONOMOUS_CONTINUATIONS = 10;
export const MAX_TRUNCATED_OUTPUT_RETRIES = 2;

export const TRUNCATED_OUTPUT_NUDGE =
  "[SYS] Output truncated at the token limit before a tool call completed — the previous response was cut off mid-generation, not a final answer. Continue now: emit the tool call directly with minimal reasoning text and keep arguments compact. Do not repeat the preamble.";

export const TRUNCATED_OUTPUT_EXHAUSTED_TEXT =
  "\n\n⚠️ [System Warning: Model output was truncated at the token limit repeatedly and no complete tool call was produced. Stopping here — the task may be incomplete. Send 'lanjut' to resume.]\n";

export const PREAMBLE_CONTINUE_NUDGE =
  "[SYS] Continue immediately. Use the available tools to perform the search, inspection, or actions you described and provide the result.";

export const AUTONOMOUS_CONTINUE_NUDGE =
  "[SYS] Autonomous execution is in progress. Do not stop or wait for user confirmation. Continue with the next step using available tools. When all tasks are fully accomplished, output 'TASK_COMPLETE: <summary>' or 'GOAL_COMPLETE: <summary>'.";

export const EMPTY_AUTONOMOUS_CONTINUE_NUDGE =
  "[SYS] Autonomous execution is in progress. Continue with the next step using available tools. When all tasks are fully accomplished, output 'TASK_COMPLETE: <summary>' or 'GOAL_COMPLETE: <summary>'.";

export const PREAMBLE_EXHAUSTED_TEXT =
  "\n\n⚠️ [System Warning: The model repeatedly announced an action without emitting a tool call and the continuation budget is exhausted. Stopping here as incomplete — send 'lanjut' to resume.]\n";

/**
 * Guard against treating a conversational question as an unfinished implementation.
 * The request (rather than the model's answer) determines whether an auto-continue
 * nudge makes sense. This is a safety net for classifier mistakes.
 */
export function isInformationalRequest(input: string, category?: string): boolean {
  const text = input.trim();
  if (!text) return false;

  // A user can ask for an action in question form ("Can you fix this?").
  // Never suppress continuation nudges when an explicit execution verb exists.
  const hasAction = /\b(?:tolong|please|kerjakan|lakukan|buat|buatkan|perbaiki|betulkan|fix|implement|implementasikan|ubah|update|edit|hapus|delete|remove|install|pasang|jalankan|run|execute|eksekusi|commit|push|deploy|build|audit|debug|cek|check|periksa|test|uji|tulis|write|generate|create|add|tambahkan|migrasi|lanjut|lanjutkan)\b/i.test(text);
  if (hasAction) return false;

  const withoutConversationalPrefix = text.replace(/^(?:(?:ok|oke|okay|nah|btw|jadi|so|well)\b[\s,:-]*)+/i, "");
  const looksLikeQuestion =
    /[?？]\s*$/.test(text) ||
    /^(?:apa|apakah|ada|bagaimana|gimana|kenapa|mengapa|siapa|kapan|dimana|di mana|berapa|what|which|who|where|when|why|how|do|does|did|is|are|can|could|would|should)\b/i.test(withoutConversationalPrefix);

  return looksLikeQuestion || category === "question" || category === "conversation";
}

/**
 * Auto-continue system nudges are scoped to one execution turn. Keeping them
 * across user messages pollutes later prompts and can restart a resolved loop.
 * Every nudge kind the loop can inject must be listed here.
 */
export function isTransientContinuationNudge(role: string, content: string): boolean {
  if (role !== "system") return false;
  return content.startsWith("[SYS] Continue immediately. Use the available tools to perform the search") ||
    content.startsWith("[SYS] Autonomous execution is in progress.") ||
    content.startsWith("[SYS] Output truncated at the token limit") ||
    content.startsWith("[SYS] Read-stagnation guard:");
}

/**
 * Detects whether the model's text is explicitly asking the user for input,
 * reporting a blocking limitation, or waiting for confirmation/permission.
 * In these cases, the agent should NOT be auto-nudged to continue acting.
 */
export function isNeedsInputOrLimitation(textContent: string): boolean {
  const text = (textContent || "").trim();
  if (!text) return false;

  // 1. Explicit needs-input phrases
  const needsInputRegex = /\b(?:please (?:provide|specify|choose|select|confirm|clarify|enter|tell me|let me know)|needs? user input|waiting for (?:user|human|your) (?:input|approval|confirmation|response)|which option would you prefer|could you (?:please )?(?:provide|clarify|confirm)|do you want me to|would you like me to|should i proceed with|silakan (?:berikan|pilih|konfirmasi))\b/i;
  if (needsInputRegex.test(text)) return true;

  // 2. Permission / confirmation required
  const permissionRegex = /\b(?:requires? (?:your )?(?:explicit )?permission|need (?:your )?approval|waiting for permission|do you approve|apakah anda setuju|mohon persetujuan)\b/i;
  if (permissionRegex.test(text)) return true;

  // 3. Explicit blocker / limitation
  const blockerRegex = /\b(?:cannot proceed (?:without|because|due to)|unable to (?:proceed|continue|complete)|blocked by|i am blocked|i don't have access to|tidak dapat melanjutkan|terhalang oleh)\b/i;
  if (blockerRegex.test(text)) return true;

  // 4. Ends with a direct question to the user (and is not mere planning narration)
  const lines = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  const lastLine = lines[lines.length - 1] || "";
  if (/\?$/.test(lastLine)) {
    const isQuestionToUser = /\b(would you|could you|do you|should we|shall we|can you|what would you|which|apakah)\b/i.test(lastLine);
    if (isQuestionToUser) return true;
  }

  return false;
}

/**
 * Detects whether the model is looping on the same repetitive narration without progress.
 */
export function isRepetitiveNarration(currentText: string, previousTexts: string[]): boolean {
  if (!previousTexts || previousTexts.length === 0) return false;
  const clean = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, " ").trim();
  const currClean = clean(currentText);
  if (!currClean) return false;

  for (const prev of previousTexts) {
    const prevClean = clean(prev);
    if (!prevClean) continue;
    if (currClean === prevClean) return true;
    if (currClean.length > 20 && prevClean.length > 20) {
      if (currClean.includes(prevClean) || prevClean.includes(currClean)) return true;
    }
  }
  return false;
}

/**
 * Action-announcement narration: the text promises a concrete next action
 * ("let me check…", "saya ambil potongan presisi…", "lanjut ke perbaikan…")
 * rather than delivering a result. With no tool call attached, such a turn
 * is a preamble the loop must continue from — at any iteration, not only
 * the first three steps of a turn.
 */
const ACTION_NARRATION_REGEX = /\b(let me|i will|i'll|going to|will check|will search|will look|will inspect|will find|checking|searching|inspecting|examining|scanning|investigating|mencari|memeriksa|mengecek|saya akan|mari kita|mari periksa|sedang mencari|lanjut(?:kan)?\s+ke|saya\s+(?:ambil|cek|periksa|kerjakan|jalankan|lanjut)|ambil\s+(?:potongan|kode|presisi)|patch|perbaiki|menjalankan|sedang\s+(?:mengambil|memperbaiki|menjalankan|mengerjakan))\b/i;

export function hasActionNarration(textContent: string): boolean {
  return ACTION_NARRATION_REGEX.test(textContent || "");
}

/** True when generation hit the output cap without producing a complete tool call. */
export function isTruncatedOutput(finishReason: string | undefined | null, toolCallCount: number): boolean {
  return finishReason === "length" && toolCallCount === 0;
}

/** Whether another auto-continue nudge is available for a truncated turn. */
export function shouldRetryTruncatedOutput(truncatedRetries: number): boolean {
  return truncatedRetries < MAX_TRUNCATED_OUTPUT_RETRIES;
}

export interface EndClassificationInput {
  textContent: string;
  toolCallCount: number;
  finishReason?: string | null;
  iteration: number;
  maxIterations: number;
  isAutonomous: boolean;
  isInformational: boolean;
  goalComplete: boolean;
  goalPartial: boolean;
  needsInputOrBlocked: boolean;
  hasActionNarration: boolean;
  isRepetitive: boolean;
  textOnlyNudgesUsed: number;
  truncatedRetriesUsed: number;
  /** Remaining parent-approval continuation nudges; 0 when no approval is pending. */
  pendingApprovalNudgesLeft: number;
}

export type EndDecision =
  | { kind: "executeTools" }
  | { kind: "finish"; goalStatus: "complete" | "incomplete"; emitGitSummary: boolean }
  | { kind: "continue"; reason: "truncated" | "parentApproval" | "preamble" | "autonomous" | "emptyAutonomous" }
  | { kind: "failIncomplete"; reason: "truncatedExhausted" | "preambleExhausted"; message: string };

/**
 * The single termination table for a generation. Order matters and mirrors
 * the historical precedence: tools first, truncation recovery, freshly
 * granted parent approval, announced-action preamble, autonomous
 * continuation, then a genuine finish.
 */
export function classifyEnd(input: EndClassificationInput): EndDecision {
  if (input.toolCallCount > 0) {
    return { kind: "executeTools" };
  }

  const allowedTextOnlyNudges = input.isAutonomous ? MAX_AUTONOMOUS_CONTINUATIONS : MAX_TEXT_ONLY_CONTINUATIONS;
  const trimmed = (input.textContent || "").trim();

  // Token-cap truncation is not a final answer: the provider cut the
  // generation mid-stream (finishReason "length"), often before any tool
  // call was emitted. Nudge-continue within budget instead of breaking as
  // if the model chose to stop; informational requests keep the plain
  // text-only path (a long answer has no tool call to recover).
  if (!input.isInformational && isTruncatedOutput(input.finishReason, input.toolCallCount)) {
    if (shouldRetryTruncatedOutput(input.truncatedRetriesUsed)) {
      return { kind: "continue", reason: "truncated" };
    }
    return { kind: "failIncomplete", reason: "truncatedExhausted", message: TRUNCATED_OUTPUT_EXHAUSTED_TEXT };
  }

  // Parent-approval continuation: a fresh approval already unlocked the
  // access that blocked this subagent. Stopping text-only here would strand
  // that granted access (and the work behind it), so continue the subagent
  // back into its task until it resumes with tool calls or genuinely
  // finishes.
  if (!input.isInformational && input.pendingApprovalNudgesLeft > 0) {
    return { kind: "continue", reason: "parentApproval" };
  }

  if (trimmed) {
    const preambleLike =
      !input.isInformational &&
      !input.needsInputOrBlocked &&
      !(input.isAutonomous && (input.goalComplete || input.goalPartial)) &&
      input.hasActionNarration &&
      trimmed.length < 600 &&
      !/\?$/.test(trimmed);

    if (preambleLike) {
      if (input.textOnlyNudgesUsed < allowedTextOnlyNudges) {
        return { kind: "continue", reason: "preamble" };
      }
      return { kind: "failIncomplete", reason: "preambleExhausted", message: PREAMBLE_EXHAUSTED_TEXT };
    }

    // Autonomous loop execution: if agent is in autonomous/goal mode and
    // the goal is NOT complete, do not break on a text-only response unless
    // the agent explicitly needs input, is blocked, is repeating itself, or
    // has exceeded the max autonomous continuation nudges.
    if (
      input.isAutonomous &&
      !input.goalComplete &&
      !input.goalPartial &&
      !input.needsInputOrBlocked &&
      !input.isRepetitive &&
      input.textOnlyNudgesUsed < allowedTextOnlyNudges &&
      input.iteration < input.maxIterations - 1
    ) {
      return { kind: "continue", reason: "autonomous" };
    }

    return {
      kind: "finish",
      goalStatus: input.goalComplete ? "complete" : "incomplete",
      emitGitSummary: trimmed.length > 0,
    };
  }

  // Empty text.
  if (
    input.isAutonomous &&
    input.textOnlyNudgesUsed < allowedTextOnlyNudges &&
    input.iteration < input.maxIterations - 1
  ) {
    return { kind: "continue", reason: "emptyAutonomous" };
  }
  return {
    kind: "finish",
    goalStatus: input.goalComplete ? "complete" : "incomplete",
    emitGitSummary: false,
  };
}
