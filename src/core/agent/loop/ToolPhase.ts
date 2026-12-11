import { getSettings } from "../../config/jsonConfig.js";
import type { ToolCall } from "../../conversation.js";
import type { Agent } from "../../agent.js";
import { ToolExecutor } from "../ToolExecutor.js";
import { ProgressLedger } from "./ProgressLedger.js";
import { isDuplicateNarration } from "./narrationDedup.js";

/**
 * A worker that spends longer than one lease inside a single step (a long build,
 * a big audit) must not lose its board claim to the sweep while it is still
 * working — a second worker could then claim the same task. Renewal is
 * best-effort: a session without a board pays nothing and never fails a step.
 */
export async function renewTeamWorkerLease(agent: Agent): Promise<void> {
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

export interface ToolPhaseDeps {
  agent: Agent;
  iteration: number;
  textContent: string;
  reasoningContent?: string;
  finishReason?: string;
  toolCalls: ToolCall[];
  toolDefs: any[];
  filteredToolDefs: any[];
  supportsNativeTools: boolean;
  finalSystemPrompt: string;
  signal?: AbortSignal;
  ledger: ProgressLedger;
  /**
   * Assistant narration texts from before this step (TurnLoop's incremental
   * cache), used only for duplicate-narration detection against the ledger.
   */
  previousNarrationTexts: string[];
  /** Called when the batch made real progress (mutating tool or new information). */
  onProgressMade: () => void;
  /** Single application site for transient system nudges (owned by TurnLoop). */
  applyNudge: (content: string) => void;
  /** Turn journal hook (owned by TurnLoop). */
  journal: (decision: string) => void;
}

export type ToolPhaseOutcome =
  | { kind: "continue" }
  | { kind: "stopIncomplete" }
  | { kind: "advisorError" };

/**
 * Execute one tool batch and everything that must happen around it, in order:
 * parent-approval flag clearing, executor safety cap, lease renewal,
 * progress accounting, transcript storage, the hard progress boundary
 * (ProgressLedger), and the optional advisor. Returns a classified outcome;
 * the caller (TurnLoop) owns journals-for-finish and iteration accounting.
 */
export async function executeToolPhase(deps: ToolPhaseDeps): Promise<ToolPhaseOutcome> {
  const {
    agent, iteration, textContent, reasoningContent, finishReason,
    toolCalls, toolDefs, filteredToolDefs, supportsNativeTools,
    finalSystemPrompt, signal, ledger, previousNarrationTexts,
    onProgressMade, applyNudge, journal,
  } = deps;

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
      onProgressMade();
    }
    agent.lastToolProgressSignature = signature;
  }

  // Computed before the current assistant message is stored, so the
  // comparison is against genuinely previous narrations only.
  const narrationRepeated = isDuplicateNarration(textContent, previousNarrationTexts);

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
  const loopDecision = ledger.recordToolStep(toolCalls, toolResults, { narrationRepeated });
  if (loopDecision.action === "stop") {
    journal(`loopStop:${loopDecision.reason}`);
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
    return { kind: "stopIncomplete" };
  }
  if (loopDecision.action === "continue" && loopDecision.hint) {
    agent.writeToLogFile("WARN", `READ_STAGNATION: ${loopDecision.hint}`);
    // No saveHistory() here (same pattern as the advisor warning below):
    // the message persists with the next iteration's save.
    applyNudge(loopDecision.hint);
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
      applyNudge(warningContent);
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
      journal("advisorPause");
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

      return { kind: "advisorError" };
    }
  }

  // No post-iteration compaction check here: ContextBuilder runs the same
  // shouldCompact scan as a pre-flight at the start of the next iteration,
  // before the next model call. Checking twice scanned the full token
  // breakdown twice per iteration boundary for one compaction decision.
  void iteration;
  void finishReason;
  return { kind: "continue" };
}
