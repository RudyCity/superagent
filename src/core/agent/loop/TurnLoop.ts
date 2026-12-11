import { getSettings } from "../../config.js";
import { contentToString } from "../../conversation.js";
import type { CoreMessage } from "ai";
import { ContextBuilder } from "../ContextBuilder.js";
import { ToolExecutor } from "../ToolExecutor.js";
import { captureGitSnapshot, getGitDiffSummary } from "../GitUtils.js";
import { isGoalCompleteResponse, isGoalPartialResponse } from "../GoalCompletion.js";
import type { Agent } from "../../agent.js";
import {
  classifyEnd,
  hasActionNarration,
  isInformationalRequest,
  isNeedsInputOrLimitation,
  isRepetitiveNarration,
  TRUNCATED_OUTPUT_NUDGE,
  PREAMBLE_CONTINUE_NUDGE,
  AUTONOMOUS_CONTINUE_NUDGE,
  EMPTY_AUTONOMOUS_CONTINUE_NUDGE,
  type EndDecision,
} from "./EndClassifier.js";
import { ProgressLedger } from "./ProgressLedger.js";
import { appendChatEvent } from "../../utils/chatRuntimeLedger.js";
import { runGeneration } from "./Generation.js";
import { isDuplicateNarration } from "./narrationDedup.js";
import {
  shouldInjectParallelNudge,
  shouldInjectCircuitBreakerNudge,
  PARALLEL_NUDGE_MESSAGE,
  CIRCUIT_BREAKER_NUDGE_MESSAGE,
} from "./nudgePolicy.js";

export interface IterationOutcome {
  shouldBreak: boolean;
  goalStatus?: "complete" | "aborted" | "error" | "incomplete";
  taskIncomplete?: boolean;
}

export interface TurnLoopRunResult {
  completion: "completed" | "incomplete";
  goalStatus: "complete" | "incomplete" | "aborted" | "error" | "maxed";
}

interface TurnState {
  ledger: ProgressLedger;
  truncatedRetries: number;
  textOnlyNudges: number;
}

const turnStates = new WeakMap<object, TurnState>();

function stateFor(agent: Agent): TurnState {
  let state = turnStates.get(agent);
  if (!state) {
    state = {
      ledger: new ProgressLedger(),
      truncatedRetries: 0,
      textOnlyNudges: agent.textOnlyContinuationNudges ?? 0,
    };
    turnStates.set(agent, state);
  }
  // The Agent field remains the externally visible counter (tests and the
  // driver set/read it directly); adopt external writes made since the last
  // iteration instead of a stale cached copy.
  if (agent.textOnlyContinuationNudges !== state.textOnlyNudges) {
    state.textOnlyNudges = agent.textOnlyContinuationNudges ?? 0;
  }
  return state;
}

function syncTextOnlyNudges(agent: Agent, state: TurnState): void {
  agent.textOnlyContinuationNudges = state.textOnlyNudges;
}

export function resetTurnState(agent: Agent): void {
  const state = stateFor(agent);
  state.ledger.reset();
  state.truncatedRetries = 0;
  state.textOnlyNudges = 0;
  agent.textOnlyContinuationNudges = 0;
}

/** The single application site for turn-scoped transient system nudges. */
function applyNudge(agent: Agent, content: string): void {
  agent.conversation.addMessage({
    role: "system",
    content,
    timestamp: Date.now(),
  });
}

function journalTurnEnd(
  agent: Agent,
  iteration: number,
  finishReason: string | undefined,
  toolCallCount: number,
  decision: string,
): void {
  agent.writeToLogFile(
    "INFO",
    `[TURN_END] iteration=${iteration} finishReason=${finishReason ?? "unknown"} toolCalls=${toolCallCount} decision=${decision}`,
  );
  // Persist alongside the log line so a stopped session can be diagnosed
  // from the database (chat_event_journal) without tailing superagent.log.
  // Best-effort: journaling must never fail a turn.
  try {
    if (agent.sessionId) {
      appendChatEvent(agent.sessionId, JSON.stringify({
        type: "turn_end",
        iteration,
        finishReason: finishReason ?? null,
        toolCalls: toolCallCount,
        decision,
        ts: Date.now(),
      }));
    }
  } catch {}
}

/**
 * A worker that spends longer than one lease inside a single step (a long build,
 * a big audit) must not lose its board claim to the sweep while it is still
 * working — a second worker could then claim the same task. Renewal is
 * best-effort: a session without a board pays nothing and never fails a step.
 */
async function renewTeamWorkerLease(agent: Agent): Promise<void> {
  if (agent.tier !== "subagent" || !agent.teamId || !agent.agentId) return;
  try {
    const { getTeamLeaseMs, isTeamCoordinationEnabled } = await import("../../team/teamContext.js");
    if (!isTeamCoordinationEnabled()) return;
    const { renewLease } = await import("../../team/teamStore.js");
    renewLease(agent.teamId, agent.agentId, getTeamLeaseMs());
  } catch {
    /* a missing or locked board must not fail the step */
  }
}

export class TurnLoop {
  public static async processIteration(
    agent: Agent,
    i: number,
    maxIterations: number,
    signal?: AbortSignal
  ): Promise<IterationOutcome> {
    const state = stateFor(agent);
    if (i === 0) state.truncatedRetries = 0;
    await renewTeamWorkerLease(agent);
    const {
      finalSystemPrompt,
      messages,
      toolDefs,
      filteredToolDefs,
      supportsNativeTools,
      dynamicContext,
    } = await ContextBuilder.buildContext(agent, signal);

    const injectDynamicContext = (msgs: CoreMessage[]) => {
      if (!dynamicContext) return;
      // Append-only: never mutate an existing message (see ContextBuilder).
      // Mutating the last user/tool message rewrites cached-prefix bytes and
      // busts prefix-cache hits on every step.
      msgs.push({
        role: "user",
        content: dynamicContext,
      });
    };

    const outcome = await runGeneration(
      agent,
      { finalSystemPrompt, messages, toolDefs, supportsNativeTools, injectDynamicContext },
      signal,
    );
    if (outcome.handled) {
      journalTurnEnd(agent, i, undefined, 0, "generationHandled");
      return { shouldBreak: false };
    }
    const { textContent, toolCalls, reasoningContent, finishReason } = outcome.result;

    if (toolCalls.length === 0) {
      const goalComplete = isGoalCompleteResponse(textContent);
      const goalPartial = !goalComplete && isGoalPartialResponse(textContent);
      const isAutonomous = Boolean(agent.goalMode || (agent as any).isAutonomous);
      const latestUserMessage = [...agent.getConversationMessages()].reverse().find((message) => message.role === "user");
      const latestUserText = latestUserMessage ? contentToString(latestUserMessage.content) : "";
      const isInformational = !isAutonomous && isInformationalRequest(latestUserText, agent.currentClassification?.category);
      const previousAssistantTexts = textContent.trim()
        ? (agent.getConversationMessages ? agent.getConversationMessages() : agent.conversation.getMessages())
            .filter((message: any) => message.role === "assistant")
            .map((message: any) => contentToString(message.content))
        : [];
      const pendingApproval = (agent as any).pendingParentApprovalContinuation as
        | import("../parentApproval.js").PendingParentApprovalContinuation
        | null
        | undefined;

      const decision: EndDecision = classifyEnd({
        textContent,
        toolCallCount: toolCalls.length,
        finishReason,
        iteration: i,
        maxIterations,
        isAutonomous,
        isInformational,
        goalComplete,
        goalPartial,
        needsInputOrBlocked: isNeedsInputOrLimitation(textContent),
        hasActionNarration: hasActionNarration(textContent),
        isRepetitive: isRepetitiveNarration(textContent, previousAssistantTexts),
        textOnlyNudgesUsed: state.textOnlyNudges,
        truncatedRetriesUsed: state.truncatedRetries,
        pendingApprovalNudgesLeft: pendingApproval?.nudgesLeft ?? 0,
      });

      if (decision.kind === "continue") {
        journalTurnEnd(agent, i, finishReason, toolCalls.length, `continue:${decision.reason}`);
        if (decision.reason === "truncated") {
          agent.writeToLogFile(
            "WARN",
            `[OUTPUT_TRUNCATED] finishReason=length with no complete tool call (retry ${state.truncatedRetries + 1}/2). Auto-continuing with nudge.`,
          );
          state.truncatedRetries++;
          agent.conversation.addAssistantMessage(textContent, undefined, undefined, reasoningContent);
          applyNudge(agent, TRUNCATED_OUTPUT_NUDGE);
          await agent.saveHistory();
          return { shouldBreak: false };
        }
        if (decision.reason === "parentApproval") {
          // classifyEnd only returns this reason when a pending approval with
          // nudges left was present in the turn context.
          const approval = pendingApproval!;
          approval.nudgesLeft--;
          const { buildParentApprovalContinuationMessage } = await import("../parentApproval.js");
          agent.writeToLogFile(
            "INFO",
            `Parent approval ${approval.requestId} granted access but the subagent stopped text-only; auto-continuing with approval nudge (remaining budget: ${approval.nudgesLeft}).`
          );
          agent.conversation.addAssistantMessage(textContent || "Continuing after parent approval.", undefined, undefined, reasoningContent);
          applyNudge(agent, buildParentApprovalContinuationMessage(approval));
          await agent.saveHistory();
          return { shouldBreak: false };
        }
        if (decision.reason === "preamble") {
          state.textOnlyNudges++;
          syncTextOnlyNudges(agent, state);
          agent.writeToLogFile(
            "INFO",
            `Text-only response on iteration ${i} (action/planning narration). Auto-continuing with nudge.`
          );
          agent.conversation.addAssistantMessage(textContent, undefined, undefined, reasoningContent);
          applyNudge(agent, PREAMBLE_CONTINUE_NUDGE);
          await agent.saveHistory();
          return { shouldBreak: false };
        }
        if (decision.reason === "autonomous") {
          state.textOnlyNudges++;
          syncTextOnlyNudges(agent, state);
          agent.writeToLogFile(
            "INFO",
            `Autonomous execution continuation on iteration ${i} (${state.textOnlyNudges} nudges used). Prompting agent to proceed with tools.`
          );
          agent.conversation.addAssistantMessage(textContent, undefined, undefined, reasoningContent);
          applyNudge(agent, AUTONOMOUS_CONTINUE_NUDGE);
          await agent.saveHistory();
          return { shouldBreak: false };
        }
        // emptyAutonomous
        state.textOnlyNudges++;
        syncTextOnlyNudges(agent, state);
        agent.writeToLogFile("INFO", `Empty response on iteration ${i} during autonomous execution. Auto-continuing with nudge.`);
        applyNudge(agent, EMPTY_AUTONOMOUS_CONTINUE_NUDGE);
        await agent.saveHistory();
        return { shouldBreak: false };
      }

      if (decision.kind === "failIncomplete") {
        journalTurnEnd(agent, i, finishReason, toolCalls.length, `failIncomplete:${decision.reason}`);
        if (decision.reason === "truncatedExhausted") {
          agent.writeToLogFile(
            "WARN",
            `[OUTPUT_TRUNCATED] finishReason=length persisted after ${state.truncatedRetries} retries; stopping as incomplete.`,
          );
        } else {
          agent.writeToLogFile(
            "WARN",
            `[PREAMBLE_EXHAUSTED] action narration without a tool call persisted past the continuation budget on iteration ${i}; stopping as incomplete.`,
          );
        }
        agent.onEvent({ type: "text", content: decision.message });
        agent.conversation.addAssistantMessage(textContent, undefined, undefined, reasoningContent);
        await agent.saveHistory();
        return { shouldBreak: true, goalStatus: "incomplete", taskIncomplete: true };
      }

      // finish (executeTools is impossible here: this branch runs only when
      // toolCalls.length === 0, and classifyEnd returns executeTools only
      // for a positive count — the guard keeps the narrowing honest.)
      if (decision.kind !== "finish") {
        return { shouldBreak: false };
      }
      journalTurnEnd(agent, i, finishReason, toolCalls.length, "finish");
      if (decision.emitGitSummary && textContent.trim()) {
        // Git status/diff is only needed for the final answer, not every
        // intermediate planning or checklist continuation.
        const endSnapshot = await captureGitSnapshot(agent.workingDirectory, (agent.gitStartSnapshot as any)?.__headSha);
        const gitSummary = getGitDiffSummary(agent.gitStartSnapshot, endSnapshot);
        if (gitSummary) {
          const summaryHeader = "\n\nChanges summary:\n" + gitSummary;
          // Emit only — do NOT append to textContent. The summary is a
          // display-only footer: appending it to the stored assistant
          // message made it render twice (once from the live stream buffer,
          // once from the persisted conversation message).
          agent.onEvent({ type: "text", content: summaryHeader });
        }
        agent.conversation.addAssistantMessage(textContent, undefined, undefined, reasoningContent);
        await agent.saveHistory();
      } else {
        agent.conversation.addAssistantMessage(textContent || "Completed task.", undefined, undefined, reasoningContent);
        await agent.saveHistory();
      }
      if (goalPartial) {
        agent.writeToLogFile("INFO", "Goal reported GOAL_PARTIAL (blocked/partial); ending autonomous loop.");
      }
      return { shouldBreak: true, goalStatus: decision.goalStatus };
    }

    // The subagent resumed work with tool calls: any parent-approval
    // continuation pending flag has served its purpose.
    if ((agent as any).pendingParentApprovalContinuation) {
      (agent as any).pendingParentApprovalContinuation = null;
    }

    const rawToolResults = await ToolExecutor.executeTools(
      agent,
      toolCalls,
      toolDefs,
      filteredToolDefs,
      supportsNativeTools,
      finalSystemPrompt,
      signal
    );
    // Executor safety cap: per-tool line caps cannot bound single-line
    // outputs, so bound each result before it enters the transcript and
    // poisons every later prompt. The marker matches the stripped-token
    // accounting format so the removed size stays visible to compaction.
    const MAX_TOOL_RESULT_CHARS = 200_000;
    const toolResults = rawToolResults.map((r) => {
      if (typeof r.result !== "string" || r.result.length <= MAX_TOOL_RESULT_CHARS) return r;
      const originalLength = r.result.length;
      return {
        ...r,
        result: `${r.result.slice(0, 150_000)}\n...\n[truncated — structured tool result: ${originalLength} characters; executor safety cap]\n...\n${r.result.slice(-30_000)}`,
      };
    });
    // A tool batch can outlive the lease on its own: renew again before the next
    // model step so the claim never expires under an active worker.
    await renewTeamWorkerLease(agent);
    // Reset the text-only nudge counter only on real progress: a mutating
    // tool ran, or this batch returned information different from the
    // previous batch. Repeating the same successful read must not erase
    // the nudge budget — that pattern (1 successful read -> narration ->
    // repeat) previously looped forever in goal mode.
    if (toolResults.length > 0 && !toolResults.every(r => r.isError)) {
      const MUTATING_TOOLS = new Set(["write_to_file", "replace_file_content", "apply_patch", "run_command"]);
      const signature = toolResults
        .map(r => `${r.name}:${String(r.result ?? "").slice(0, 200)}`)
        .join("\n");
      const madeProgress =
        toolResults.some(r => MUTATING_TOOLS.has(r.name)) ||
        signature !== agent.lastToolProgressSignature;
      if (madeProgress) {
        state.textOnlyNudges = 0;
        syncTextOnlyNudges(agent, state);
        state.truncatedRetries = 0;
      }
      agent.lastToolProgressSignature = signature;
    }

    // Computed before the current assistant message is stored, so the
    // comparison is against genuinely previous narrations only.
    const narrationRepeated = isDuplicateNarration(
      textContent,
      (agent.conversation.getMessages() || [])
        .filter((m: any) => m.role === "assistant")
        .map((m: any) => contentToString(m.content)),
    );

    agent.conversation.addAssistantMessage(
      textContent,
      toolCalls,
      toolResults,
      reasoningContent
    );

    agent.conversation.addMessage({
      role: "tool",
      content: "",
      toolResults,
      timestamp: Date.now(),
    });
    await agent.saveHistory();

    // Run the hard progress boundary before optional advisor analysis.
    // It also detects unchanged status polling, which advisor deliberately excludes.
    const loopDecision = state.ledger.recordToolStep(toolCalls, toolResults, { narrationRepeated });
    if (loopDecision.action === "stop") {
      journalTurnEnd(agent, i, finishReason, toolCalls.length, `loopStop:${loopDecision.reason}`);
      const reason = loopDecision.reason === "alternating_tools"
        ? "alternating tool calls"
        : loopDecision.reason === "read_stagnation"
          ? `read-only stagnation (${loopDecision.repeated} consecutive non-mutating steps after a hint, with repeated narration)`
          : loopDecision.reason === "result_class_repeat"
            ? `repeated identical tool outcomes (${loopDecision.repeated} times, no new information)`
            : "repeated identical tool calls and results";
      const message = `Loop guard stopped after ${loopDecision.repeated} unchanged steps (${reason}). Work may be incomplete; use /resume after reviewing the last output.`;
      agent.writeToLogFile("WARN", `LOOP_GUARD: ${message}`);
      agent.onEvent({ type: "text", content: `

⚠️ ${message}
` });
      return { shouldBreak: true, goalStatus: "incomplete", taskIncomplete: true };
    }
    if (loopDecision.action === "continue" && loopDecision.hint) {
      agent.writeToLogFile("WARN", `READ_STAGNATION: ${loopDecision.hint}`);
      // No saveHistory() here (same pattern as the advisor warning below):
      // the message persists with the next iteration's save.
      applyNudge(agent, loopDecision.hint);
    }
    if (loopDecision.backoffMs > 0) {
      await agent.delayWithCountdown(1, loopDecision.backoffMs, signal);
    }

    if (getSettings().enableAdvisor ?? true) {
      const advisorResult = agent.advisor.evaluateStep(toolCalls, toolResults, agent.tier);
      const healthScore = advisorResult.healthScore ?? 100;

      if (advisorResult.action === "warn_agent" && advisorResult.message) {
        const warningContent = `${advisorResult.message}\n[Advisor Health Score: ${healthScore}%]${advisorResult.autoCorrectionHint ? `\n${advisorResult.autoCorrectionHint}` : ""}`;
        agent.onEvent({
          type: "advisor_warning",
          action: "warn_agent",
          message: advisorResult.message,
          healthScore,
          autoCorrectionHint: advisorResult.autoCorrectionHint,
        });
        applyNudge(agent, warningContent);
        // No saveHistory() here: the warning is already in the in-memory
        // transcript and persists on the next iteration's save (or the
        // turn-end flush). A dedicated save here rewrote the whole
        // transcript to SQLite a second time within one iteration.

        // Apply transient-error backoff if advisor recommends it
        if (advisorResult.recommendedBackoffMs && advisorResult.recommendedBackoffMs > 0) {
          const backoffSec = Math.round(advisorResult.recommendedBackoffMs / 1000);
          agent.onEvent({
            type: "text",
            content: `\n[Advisor] Applying transient-error backoff: ${backoffSec}s before retry...\n`,
          });
          await agent.delayWithCountdown(1, advisorResult.recommendedBackoffMs, signal);
        }
      } else if (advisorResult.action === "pause_execution" && advisorResult.message) {
        journalTurnEnd(agent, i, finishReason, toolCalls.length, "advisorPause");
        const pauseContent = `${advisorResult.message}\n[Advisor Health Score: ${healthScore}%]${advisorResult.autoCorrectionHint ? `\n${advisorResult.autoCorrectionHint}` : ""}`;
        agent.onEvent({
          type: "advisor_warning",
          action: "pause_execution",
          message: advisorResult.message,
          healthScore,
          autoCorrectionHint: advisorResult.autoCorrectionHint,
        });
        agent.onEvent({
          type: "error",
          message: pauseContent,
        });

        // Auto-quarantine subagent if this agent is a subagent instance
        try {
          const { subagentInstances } = await import("../../tools/state.js");
          for (const [id, instance] of subagentInstances.entries()) {
            if (instance.agent === agent) {
              instance.status = "quarantined";
              instance.completedAt = Date.now();
              instance.result = `[AUTO-QUARANTINED BY ADVISOR]: Subagent loop/error threshold exceeded. Execution safely terminated without freezing parent agent. Health Score: ${healthScore}%. Details: ${advisorResult.message}`;
              agent.writeToLogFile("WARN", `Subagent ${id} (${instance.role}) auto-quarantined by RealtimeAdvisor.`);
              break;
            }
          }
        } catch {}

        return { shouldBreak: true, goalStatus: "error" };
      }
    }

    // No post-iteration compaction check here: ContextBuilder runs the same
    // shouldCompact scan as a pre-flight at the start of the next iteration,
    // before the next model call. Checking twice scanned the full token
    // breakdown twice per iteration boundary for one compaction decision.

    journalTurnEnd(agent, i, finishReason, toolCalls.length, "executeTools");
    return { shouldBreak: false };
  }

  /**
   * Drive iterations until a classified finish, a guard stop, the iteration
   * budget, or abort. The caller (Agent.runAgentLoop) owns turn setup,
   * abort/error mapping, and post-turn summary — this driver owns only the
   * loop itself: pause/abort waits, transient driver nudges, and the
   * max-iteration continuation contract.
   */
  public static async run(agent: Agent, signal?: AbortSignal): Promise<TurnLoopRunResult> {
    resetTurnState(agent);
    (agent as any).pendingParentApprovalContinuation = null;
    agent.lastToolProgressSignature = "";
    agent.advisor.reset();
    // Sync advisor thresholds/flags from live config so runtime changes take effect
    agent.advisor.syncSettings(getSettings());

    const activeGoal = agent.goalMode;
    const activeAutonomous = agent.isAutonomous;
    const isGoalMode = Boolean(activeGoal || activeAutonomous);
    let goalStatus: TurnLoopRunResult["goalStatus"] = "maxed";
    // Fail closed: hitting a limit or stopping without
    // an explicit terminal iteration is not a verified task completion.
    let completion: "completed" | "incomplete" = "incomplete";
    const configuredMax = getSettings().maxIterations;
    // 0 or unset = unlimited; only an explicit positive value caps the loop.
    const defaultMax = configuredMax && configuredMax > 0 ? configuredMax : Infinity;
    const maxIterations = isGoalMode ? agent.goalMaxIterations : defaultMax;
    let continueCount = 0;
    const maxContinues = isGoalMode ? 10 : 3;

    for (let i = 0; i < maxIterations; i++) {
      if (signal?.aborted) {
        const err = new Error("AbortError");
        err.name = "AbortError";
        throw err;
      }

      while (agent.isPaused && !signal?.aborted) {
        await new Promise((resolve) => setTimeout(resolve, 300));
      }
      if (signal?.aborted) {
        const err = new Error("AbortError");
        err.name = "AbortError";
        throw err;
      }

      agent.stepCount++;
      // Runtime preferParallel nudges: transient system messages appended to
      // the conversation (never the stable system-prompt prefix), discarded
      // by RequestProcessor at the next user turn. At most once per turn each.
      if (
        shouldInjectParallelNudge({
          preferParallel: agent.initialPreferParallel ?? false,
          stepsThisTurn: agent.soloWorkStepsThisTurn,
          hasDelegatedThisTurn: agent.hasDelegatedThisTurn,
          alreadyNudged: agent.parallelNudgeInjectedThisTurn,
        })
      ) {
        agent.parallelNudgeInjectedThisTurn = true;
        applyNudge(agent, PARALLEL_NUDGE_MESSAGE);
        agent.writeToLogFile("INFO", "Injected parallel-execution nudge (preferParallel turn, no delegation yet).");
      }
      if (
        shouldInjectCircuitBreakerNudge({
          consecutiveSameFailureCount: agent.consecutiveSameFailureCount,
          alreadyNudgedForSignature: agent.circuitBreakerNudgedSignatures.has(agent.lastFailureSignature),
        })
      ) {
        agent.circuitBreakerNudgedSignatures.add(agent.lastFailureSignature);
        applyNudge(agent, CIRCUIT_BREAKER_NUDGE_MESSAGE);
        agent.writeToLogFile("INFO", `Injected circuit-breaker nudge (repeated failure: ${agent.lastFailureSignature}).`);
      }

      const iteration = await TurnLoop.processIteration(agent, i, maxIterations, signal);
      if (iteration.shouldBreak) {
        goalStatus = iteration.goalStatus ?? "incomplete";
        const terminalError = goalStatus === "error" || goalStatus === "aborted";
        completion = !terminalError && !iteration.taskIncomplete && !signal?.aborted
          && (!isGoalMode || goalStatus === "complete")
          ? "completed"
          : "incomplete";
        break;
      }
      if (i === maxIterations - 1) {
        if (continueCount >= maxContinues) {
          const stopMsg = isGoalMode
            ? `\n\n⚠️ [GOAL MODE: Reached maximum auto-continue limit (${maxContinues}x). Stopping to prevent infinite loop. Your goal was: "${agent.goalMode || "autonomous execution"}". You can continue with '/resume'.]\n`
            : `\n\n⚠️ [System Warning: Reached maximum iteration limit and maximum auto-continues (${maxContinues}). Stopping to prevent infinite loop. You can continue the session by sending a message or running '/resume'.]\n`;
          agent.onEvent({ type: "text", content: stopMsg });
        } else if (isGoalMode) {
          continueCount++;
          agent.onEvent({
            type: "text",
            content: `\n\n🎯 [GOAL MODE: Auto-continuing iteration block ${continueCount}/${maxContinues} to achieve goal: "${agent.goalMode || "autonomous execution"}"]\n`,
          });
          i = -1;
          continue;
        } else {
          try {
            const selected = await (agent as any).onQuestion(
              `Reached maximum iteration limit of ${maxIterations} steps. The task may be incomplete. Would you like to continue for another ${maxIterations} steps?`,
              ["Yes, continue", "No, stop here"]
            );
            if (selected === "Yes, continue") {
              continueCount++;
              i = -1;
              continue;
            }
          } catch (err) {
            agent.onEvent({
              type: "text",
              content: `\n\n⚠️ [System Warning: Reached maximum iteration limit of ${maxIterations} steps. The task may be incomplete. You can continue the session by sending a message or running '/resume'.]\n`
            });
          }
        }
      }
    }
    return { completion, goalStatus };
  }
}
