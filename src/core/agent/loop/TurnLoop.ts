import { getSettings } from "../../config/jsonConfig.js";
import { contentToString } from "../../conversation.js";
import type { CoreMessage } from "ai";
import { ContextBuilder } from "../ContextBuilder.js";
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
import { executeToolPhase, renewTeamWorkerLease } from "./ToolPhase.js";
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

interface NarrationEntry {
  text: string;
  hasToolCalls: boolean;
}

interface TurnState {
  ledger: ProgressLedger;
  truncatedRetries: number;
  textOnlyNudges: number;
  /**
   * Incremental cache of assistant narration texts for this turn. Seeded
   * from the conversation on first use and extended by appending only the
   * messages added since the last sync, so per-step duplicate/repetition
   * checks stay O(new messages) instead of rescanning the whole transcript.
   * `narrationConvLen` is the conversation length the cache is synced to;
   * a shrink (compaction/eviction) forces a reseed.
   */
  narrationCache: NarrationEntry[];
  narrationConvLen: number;
}

const turnStates = new WeakMap<object, TurnState>();

function stateFor(agent: Agent): TurnState {
  let state = turnStates.get(agent);
  if (!state) {
    state = {
      ledger: new ProgressLedger(),
      truncatedRetries: 0,
      textOnlyNudges: agent.textOnlyContinuationNudges ?? 0,
      narrationCache: [],
      narrationConvLen: -1,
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
  const settings = getSettings() as any;
  state.ledger.setThresholds({
    stagnationHintAt: settings.loopStagnationHintAt,
    stagnationStopAt: settings.loopStagnationStopAt,
    resultClassLimit: settings.loopResultClassLimit,
  });
  state.truncatedRetries = 0;
  state.textOnlyNudges = 0;
  state.narrationCache = [];
  state.narrationConvLen = -1;
  agent.textOnlyContinuationNudges = 0;
}

/**
 * Assistant narration entries synced with the conversation (see TurnState).
 * Returns the live cache array — callers must not mutate it.
 */
function assistantNarrationEntries(agent: Agent, state: TurnState): NarrationEntry[] {
  const msgs = agent.conversation.getMessages() || [];
  if (state.narrationConvLen === msgs.length) return state.narrationCache;
  const collect = (from: number) => {
    for (let idx = from; idx < msgs.length; idx++) {
      const m: any = msgs[idx];
      if (m.role === "assistant") {
        state.narrationCache.push({
          text: contentToString(m.content),
          hasToolCalls: Array.isArray(m.toolCalls) && m.toolCalls.length > 0,
        });
      }
    }
  };
  if (state.narrationConvLen < 0 || state.narrationConvLen > msgs.length) {
    state.narrationCache = [];
    collect(0);
  } else {
    collect(state.narrationConvLen);
  }
  state.narrationConvLen = msgs.length;
  return state.narrationCache;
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
      {
        finalSystemPrompt,
        messages,
        toolDefs,
        supportsNativeTools,
        injectDynamicContext,
        previousNarrations: assistantNarrationEntries(agent, state)
          .filter((e) => e.hasToolCalls && e.text.trim().length > 0)
          .slice(-8)
          .map((e) => e.text),
      },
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
        ? assistantNarrationEntries(agent, state).map((e) => e.text)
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

    const phase = await executeToolPhase({
      agent,
      iteration: i,
      textContent,
      reasoningContent,
      finishReason,
      toolCalls,
      toolDefs,
      filteredToolDefs,
      supportsNativeTools,
      finalSystemPrompt,
      signal,
      ledger: state.ledger,
      previousNarrationTexts: assistantNarrationEntries(agent, state).map((e) => e.text),
      onProgressMade: () => {
        state.textOnlyNudges = 0;
        syncTextOnlyNudges(agent, state);
        state.truncatedRetries = 0;
      },
      applyNudge: (content) => applyNudge(agent, content),
      journal: (decision) => journalTurnEnd(agent, i, finishReason, toolCalls.length, decision),
    });
    if (phase.kind === "stopIncomplete") {
      return { shouldBreak: true, goalStatus: "incomplete", taskIncomplete: true };
    }
    if (phase.kind === "advisorError") {
      return { shouldBreak: true, goalStatus: "error" };
    }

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
