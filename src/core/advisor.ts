import type { ToolCall, ToolResult } from "./conversation.js";
import { logAdvisorEvent, logFailedPattern, getFailedPattern } from "./advisorLogger.js";
import {
  WRITE_TOOLS,
  READ_TOOLS,
  type HistoryEntry,
  type ReadTarget,
  buildCallKey,
  sortedJsonStringify,
  extractReadTargets,
  extractReadPaths,
  isPollingOrStatusCall,
  hasStateMutatingAction,
  isCommandRunnerTool,
  computeResultSignature,
  generateCycleSuggestion,
  generateRecoverySuggestion,
  detectCycle,
  extractCycleTargetDetails,
  isReadOnlyResearchTool,
} from "./advisorHelpers.js";

export type { HistoryEntry, ReadTarget };
export { extractReadTargets, extractReadPaths };

export interface AdvisorAction {
  action: "pass" | "warn_agent" | "pause_execution";
  message?: string;
  suggestion?: string;
  recommendedBackoffMs?: number;
  healthScore?: number;
  autoCorrectionHint?: string;
}

export interface AdvisorOptions {
  warningThreshold?: number;
  pauseThreshold?: number;
  errorThreshold?: number;
  readRepeatWindow?: number;
  enableLogging?: boolean;
  enableAdaptiveScaling?: boolean;
  enablePatternMemory?: boolean;
}

interface ReadTracker {
  /** Count within the configured (narrow) telemetry window. */
  count: number;
  stepIndex: number;
  reported?: boolean;
  /** Count within the wide enforcement window (warn/pause thresholds). */
  wideCount: number;
  wideStepIndex: number;
  warned?: boolean;
}

interface CommandFormTracker {
  count: number;
  stepIndex: number;
  warned?: boolean;
}

interface AgentState {
  consecutiveErrorsCount: number;
  consecutiveSameCallCount: number;
  lastCallKey: string;
  lastResultSig: string;
  successStreak: number;
  cycleWarningHits: number;
  recentReads: Map<string, ReadTracker>;
  commandFormCounts: Map<string, CommandFormTracker>;
  reportedPatterns: Set<string>;
  callHistory: HistoryEntry[];
  stepIndex: number;
}

const MAX_TRACKED_AGENTS = 30;
const MAX_RECENT_READS_PER_AGENT = 100;
const MAX_CALL_HISTORY_STEPS = 12;
// A re-read of the same path+range stays relevant to telemetry, and to the hard
// guard's window, only while the previous read is this many steps old or newer.
const READ_REPEAT_WINDOW_STEPS = 4;
const MIN_READ_REPEAT_WINDOW = 2;
const MAX_READ_REPEAT_WINDOW = 50;
// Enforcement windows are deliberately wider than the telemetry window: the
// pathological pattern is re-reads spaced far apart (each old enough to have
// been stripped to a preview), which a 4-step window counted as unrelated.
const READ_ENFORCEMENT_MIN_WINDOW_STEPS = 24;
const COMMAND_FORM_WINDOW_STEPS = 25;
const COMMAND_FORM_WARN_THRESHOLD = 6;
const COMMAND_FORM_PAUSE_THRESHOLD = 12;
const MAX_COMMAND_FORMS_PER_AGENT = 100;

function clampReadRepeatWindow(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return READ_REPEAT_WINDOW_STEPS;
  return Math.min(MAX_READ_REPEAT_WINDOW, Math.max(MIN_READ_REPEAT_WINDOW, Math.trunc(value)));
}

export class RealtimeAdvisor {
  private agentStates: Map<string, AgentState> = new Map();
  private baseWarningThreshold: number;
  private basePauseThreshold: number;
  private baseErrorThreshold: number;
  private readRepeatWindow: number;
  private enableLogging: boolean;
  private enableAdaptiveScaling: boolean;
  private enablePatternMemory: boolean;

  constructor(options?: AdvisorOptions) {
    this.baseWarningThreshold = options?.warningThreshold ?? 3;
    this.basePauseThreshold = options?.pauseThreshold ?? 5;
    this.baseErrorThreshold = options?.errorThreshold ?? 5;
    this.readRepeatWindow = clampReadRepeatWindow(options?.readRepeatWindow);
    this.enableLogging = options?.enableLogging ?? true;
    this.enableAdaptiveScaling = options?.enableAdaptiveScaling ?? true;
    this.enablePatternMemory = options?.enablePatternMemory ?? true;
  }

  public updateOptions(options: AdvisorOptions): void {
    if (options.warningThreshold !== undefined) this.baseWarningThreshold = options.warningThreshold;
    if (options.pauseThreshold !== undefined) this.basePauseThreshold = options.pauseThreshold;
    if (options.errorThreshold !== undefined) this.baseErrorThreshold = options.errorThreshold;
    if (options.readRepeatWindow !== undefined) this.readRepeatWindow = clampReadRepeatWindow(options.readRepeatWindow);
    if (options.enableLogging !== undefined) this.enableLogging = options.enableLogging;
    if (options.enableAdaptiveScaling !== undefined) this.enableAdaptiveScaling = options.enableAdaptiveScaling;
    if (options.enablePatternMemory !== undefined) this.enablePatternMemory = options.enablePatternMemory;
  }

  /**
   * Syncs live advisor settings from model-config.json.
   * Call this at the start of each agent loop run so runtime config changes
   * (e.g. /setting-advisor warn=2) take effect without restarting.
   */
  public syncSettings(s: {
    advisorWarningThreshold?: number;
    advisorPauseThreshold?: number;
    advisorErrorThreshold?: number;
    advisorReadRepeatWindow?: number;
    advisorAdaptiveScaling?: boolean;
    advisorPatternMemory?: boolean;
  }): void {
    if (s.advisorWarningThreshold !== undefined) this.baseWarningThreshold = s.advisorWarningThreshold;
    if (s.advisorPauseThreshold   !== undefined) this.basePauseThreshold   = s.advisorPauseThreshold;
    if (s.advisorErrorThreshold   !== undefined) this.baseErrorThreshold   = s.advisorErrorThreshold;
    if (s.advisorReadRepeatWindow !== undefined) this.readRepeatWindow     = clampReadRepeatWindow(s.advisorReadRepeatWindow);
    if (s.advisorAdaptiveScaling  !== undefined) this.enableAdaptiveScaling = s.advisorAdaptiveScaling;
    if (s.advisorPatternMemory    !== undefined) this.enablePatternMemory   = s.advisorPatternMemory;
  }

  private getEffectiveThresholds(toolCalls: ToolCall[]) {
    let warningThreshold = this.baseWarningThreshold;
    let pauseThreshold = this.basePauseThreshold;

    if (this.enableAdaptiveScaling && toolCalls.length > 0) {
      const toolNames = toolCalls.map(tc => tc.name);
      const isComplexTool = toolNames.some(name =>
        name.includes("replace_file") || name.includes("apply_patch") || name.includes("run_command") ||
        name.includes("chrome") || name.includes("browser")
      );
      if (isComplexTool) {
        warningThreshold += 1;
        pauseThreshold += 1;
      }
    }

    return { warningThreshold, pauseThreshold };
  }

  private getAgentState(agentId = "default"): AgentState {
    let state = this.agentStates.get(agentId);
    if (!state) {
      // Memory bound: prevent unbounded growth from ephemeral subagents
      if (this.agentStates.size >= MAX_TRACKED_AGENTS) {
        const oldestKey = this.agentStates.keys().next().value;
        if (oldestKey && oldestKey !== "default" && oldestKey !== "single" && oldestKey !== "master") {
          this.agentStates.delete(oldestKey);
        }
      }

      state = {
        consecutiveErrorsCount: 0,
        consecutiveSameCallCount: 0,
        lastCallKey: "",
        lastResultSig: "",
        successStreak: 0,
        cycleWarningHits: 0,
        recentReads: new Map(),
        commandFormCounts: new Map(),
        reportedPatterns: new Set(),
        callHistory: [],
        stepIndex: 0,
      };
      this.agentStates.set(agentId, state);
    }
    if (!state.recentReads) state.recentReads = new Map();
    if (!state.commandFormCounts) state.commandFormCounts = new Map();
    if (!state.reportedPatterns) state.reportedPatterns = new Set();
    if (!state.callHistory) state.callHistory = [];
    return state;
  }

  /**
   * Calculates execution stability score (0-100%).
   */
  public getHealthScore(agentId = "default"): number {
    const state = this.getAgentState(agentId);
    let score = 100;
    // Penalize consecutive errors (capped at 6 for max -90)
    score -= Math.min(state.consecutiveErrorsCount, 6) * 15;
    // Penalize loop repetition
    if (state.consecutiveSameCallCount > 1) {
      score -= (state.consecutiveSameCallCount - 1) * 20;
    }
    // Penalize alternating cycle warning hits
    if (state.cycleWarningHits > 0) {
      score -= Math.min(state.cycleWarningHits * 25, 50);
    }
    // Soft signals (read churn, pattern memory) are telemetry only and no longer
    // lower the score; the score is shown with hard warnings and must reflect
    // what actually blocked progress.
    // Boost score for sustained successful execution
    if (state.successStreak >= 5) {
      score = Math.min(100, score + 10);
    }
    return Math.max(0, score);
  }

  /**
   * Returns contextual auto-self-correction skill instructions.
   */
  public getAutoCorrectionSkillHint(action: AdvisorAction, toolNames: string[] = [], targetDetails?: string): string {
    if (action.action === "pause_execution") {
      if (toolNames.some(t => t.includes("chrome") || t.includes("browser"))) {
        const detailSuffix = targetDetails ? ` on ${targetDetails}` : "";
        return `[SYSTEM AUTO-CORRECTION SKILL]: Browser automation loop limit reached${detailSuffix}. Stop repeating the same page actions. Summarize test results, proceed to next verification target, or close audit.`;
      }
      return "[SYSTEM AUTO-CORRECTION SKILL]: Loop limit reached. STOP repeating current calls. Switch to 'systematic-debugging' skill: 1) Re-read file range using 'read', 2) Check parameters & paths, 3) Modify strategy before executing tools.";
    }
    if (action.action === "warn_agent") {
      if (toolNames.some(t => t.includes("edit") || t.includes("replace"))) {
        return "[SYSTEM AUTO-CORRECTION SKILL]: Edit pattern warning. Re-read target lines using 'read' to verify exact string match and whitespace before re-applying edit.";
      }
      if (toolNames.some(t => t.includes("chrome") || t.includes("browser"))) {
        const detailSuffix = targetDetails ? ` on ${targetDetails}. Do NOT interact with ${targetDetails} again.` : ".";
        return `[SYSTEM AUTO-CORRECTION SKILL]: Browser action warning. Target element or page state is unchanged${detailSuffix} Navigate to a different page, choose another element, or conclude verification.`;
      }
      return "[SYSTEM AUTO-CORRECTION SKILL]: Execution warning triggered. Analyze prior tool output carefully and change parameters or tool selection.";
    }
    return "";
  }

  /**
   * Evaluates the latest step's tool calls and results.
   * Returns an AdvisorAction indicating what action the execution loop should take.
   */
  public evaluateStep(
    toolCalls: ToolCall[],
    toolResults: ToolResult[],
    agentId = "default"
  ): AdvisorAction {
    if (toolCalls.length === 0) {
      return { action: "pass", healthScore: this.getHealthScore(agentId) };
    }

    const state = this.getAgentState(agentId);
    state.stepIndex++;
    const { warningThreshold, pauseThreshold } = this.getEffectiveThresholds(toolCalls);

    // Record failing patterns into Pattern Memory & detect transient errors
    let transientErrorDetected = false;
    let transientErrorMessage = "";
    for (let i = 0; i < toolResults.length; i++) {
      const result = toolResults[i];
      if (result.isError && result.result) {
        const resStr = result.result;
        const matchingCall = toolCalls.find(tc => tc.id === result.toolCallId) || toolCalls[i];
        if (matchingCall) {
          const sig = `${matchingCall.name}:${sortedJsonStringify(matchingCall.args)}`;
          logFailedPattern(sig, matchingCall.name, resStr.slice(0, 200));
        }

        if (
          resStr.includes("429") ||
          resStr.includes("rate limit") ||
          resStr.includes("ETIMEDOUT") ||
          resStr.includes("ECONNRESET") ||
          resStr.includes("503 Service Unavailable")
        ) {
          transientErrorDetected = true;
          transientErrorMessage = resStr.slice(0, 150);
        }
      }
    }

    // Pattern memory is a soft signal: record it once per signature for telemetry,
    // never interrupt the agent for it. The hard tiers below (identical calls,
    // cycles, errors) are what actually stop unproductive work.
    if (this.enablePatternMemory && toolCalls.length > 0) {
      for (const tc of toolCalls) {
        // A failing test or build command is expected work, not a broken call.
        if (isCommandRunnerTool(tc.name)) continue;
        const sig = `${tc.name}:${sortedJsonStringify(tc.args)}`;
        if (state.reportedPatterns.has(sig)) continue;
        const pattern = getFailedPattern(sig);
        if (!pattern) continue;
        state.reportedPatterns.add(sig);

        if (this.enableLogging) {
          logAdvisorEvent({
            agentId,
            action: "telemetry",
            reason: "pattern_memory_telemetry",
            toolNames: [tc.name],
            message: `Advisor telemetry: '${tc.name}' previously failed ${pattern.failCount} times with "${pattern.errorMessage}" (soft signal, no enforcement).`,
          });
        }
      }
    }

    // 1. Check for hallucinated/inaccessible tools
    for (let i = 0; i < toolResults.length; i++) {
      const result = toolResults[i];
      if (result.isError) {
        const resStr = result.result || "";
        if (
          resStr.includes("not a registered tool") ||
          resStr.includes("Tool not found") ||
          resStr.includes("Access denied")
        ) {
          const suggestion = `Tool '${result.name}' is unavailable. Use 'get_skills' or check tool definitions to choose a registered alternative.`;
          const message = `ADVISOR WARNING: You attempted to call the tool "${result.name}" but it failed. Please verify that this tool is available in your active toolset before trying again. Suggestion: ${suggestion}`;
          const autoCorrectionHint = this.getAutoCorrectionSkillHint({ action: "warn_agent" }, [result.name]);

          if (this.enableLogging) {
            logAdvisorEvent({
              agentId,
              action: "warn_agent",
              reason: "hallucinated_tool",
              toolNames: [result.name],
              message,
              suggestion,
            });
          }
          return {
            action: "warn_agent",
            message,
            suggestion,
            healthScore: this.getHealthScore(agentId),
            autoCorrectionHint,
          };
        }
      }
    }

    // 2. Check for consecutively repeated identical tool calls
    let allArePolling = true;
    for (let i = 0; i < toolCalls.length; i++) {
      const tc = toolCalls[i];
      if (!isPollingOrStatusCall(tc.name, tc.args)) {
        allArePolling = false;
        break;
      }
    }

    if (!allArePolling) {
      const currentCallKey = buildCallKey(toolCalls);
      const currentResultSig = computeResultSignature(toolResults);

      if (currentCallKey === state.lastCallKey) {
        // If results changed between calls, output or environment state updated
        if (state.lastResultSig && currentResultSig !== state.lastResultSig) {
          state.consecutiveSameCallCount = 1;
        } else {
          state.consecutiveSameCallCount++;
        }
      } else {
        state.consecutiveSameCallCount = 1;
        state.lastCallKey = currentCallKey;
      }
      state.lastResultSig = currentResultSig;

      // If repeating the exact same calls
      if (state.consecutiveSameCallCount >= warningThreshold) {
        const toolNamesList = toolCalls.map(tc => tc.name);
        const toolNames = toolNamesList.join(", ");
        const targetDetails = extractCycleTargetDetails([currentCallKey]);

        if (state.consecutiveSameCallCount >= pauseThreshold) {
          const suggestion = `Execution paused. Modify file contents directly or try a different strategy instead of repeating ${toolNames}.`;
          const message = `Advisor detected an infinite loop of executing the same tool calls (${toolNames}) consecutively ${state.consecutiveSameCallCount} times. Pausing execution. Suggestion: ${suggestion}`;
          const autoCorrectionHint = this.getAutoCorrectionSkillHint({ action: "pause_execution" }, toolNamesList, targetDetails);

          if (this.enableLogging) {
            logAdvisorEvent({
              agentId,
              action: "pause_execution",
              reason: "loop_pause",
              toolNames: toolNamesList,
              consecutiveCount: state.consecutiveSameCallCount,
              message,
              suggestion,
            });
          }
          return {
            action: "pause_execution",
            message,
            suggestion,
            healthScore: this.getHealthScore(agentId),
            autoCorrectionHint,
          };
        }

        let hasError = false;
        for (let i = 0; i < toolResults.length; i++) {
          if (toolResults[i].isError) {
            hasError = true;
            break;
          }
        }

        const suggestion = generateRecoverySuggestion(toolNamesList, hasError, targetDetails);
        const message = hasError
          ? `ADVISOR WARNING: You have executed the exact same tool calls (${toolNames}) consecutively ${state.consecutiveSameCallCount} times, and they returned errors. Do not repeat the same failing actions. Change your approach or inspect your input parameters. Suggestion: ${suggestion}`
          : `ADVISOR WARNING: You have executed the exact same tool calls (${toolNames}) consecutively ${state.consecutiveSameCallCount} times without any state changes. Check if you are stuck in a loop and try a different action. Suggestion: ${suggestion}`;

        const autoCorrectionHint = this.getAutoCorrectionSkillHint({ action: "warn_agent" }, toolNamesList, targetDetails);

        if (this.enableLogging) {
          logAdvisorEvent({
            agentId,
            action: "warn_agent",
            reason: "loop_warning",
            toolNames: toolNamesList,
            consecutiveCount: state.consecutiveSameCallCount,
            message,
            suggestion,
          });
        }

        return {
          action: "warn_agent",
          message,
          suggestion,
          healthScore: this.getHealthScore(agentId),
          autoCorrectionHint,
        };
      }

      // Repeated reads of the same path+range: telemetry at the threshold,
      // warn two reads later, pause three reads after that. Counts persist
      // over a wide step window (not just consecutive steps) because the
      // pathological pattern is re-reading a file whose earlier result has
      // aged into a truncated preview — spaced far apart, between other work.
      // Any write batch clears the counters: editing the file legitimises
      // reading it again. Shell-mediated reads (sed/cat/head/tail via bash)
      // count too, via extractReadTargets' command parsing.
      const hasWriteTool = toolCalls.some(tc => WRITE_TOOLS.has(tc.name.toLowerCase()));
      if (hasWriteTool) {
        state.recentReads.clear();
      } else {
        const readCallTargets: Array<{ tc: ToolCall; targets: ReadTarget[] }> = [];
        for (const tc of toolCalls) {
          const isReadTool = READ_TOOLS.has(tc.name.toLowerCase());
          const targets = isReadTool
            ? extractReadTargets(tc)
            : isCommandRunnerTool(tc.name)
              ? extractReadTargets(tc)
              : [];
          if (targets.length > 0) readCallTargets.push({ tc, targets });
        }
        if (readCallTargets.length > 0) {
          const telemetryThreshold = Math.max(3, warningThreshold);
          const warnAtReadCount = telemetryThreshold + 2;
          const pauseAtReadCount = warnAtReadCount + 3;
          // Telemetry keeps the configured narrow window exactly; enforcement
          // uses its own wide window so spaced re-reads still accumulate.
          const readWindowSteps = Math.max(this.readRepeatWindow, warningThreshold);
          const enforcementWindowSteps = Math.max(
            READ_ENFORCEMENT_MIN_WINDOW_STEPS,
            this.readRepeatWindow * 6,
            warningThreshold * 3
          );
          const seenThisStep = new Set<string>();
          for (const { tc: rc, targets } of readCallTargets) {
            for (const target of targets) {
              const norm = target.filePath.trim().toLowerCase();
              const targetKey = `${norm}::${target.rangeKey}`;
              // A batch may list the same path twice; count it once.
              if (seenThisStep.has(targetKey)) continue;
              seenThisStep.add(targetKey);

              const previous = state.recentReads.get(targetKey);
              const stillInsideWindow =
                previous !== undefined && state.stepIndex - previous.stepIndex <= readWindowSteps;
              const readCount = (stillInsideWindow && previous ? previous.count : 0) + 1;
              const alreadyReported = stillInsideWindow && previous ? previous.reported === true : false;
              const wideStillInside =
                previous !== undefined && state.stepIndex - previous.wideStepIndex <= enforcementWindowSteps;
              const wideReadCount = (wideStillInside && previous ? previous.wideCount : 0) + 1;
              const alreadyWarned = wideStillInside && previous ? previous.warned === true : false;

              // Bound recentReads map size
              if (state.recentReads.size >= MAX_RECENT_READS_PER_AGENT) {
                const oldest = state.recentReads.keys().next().value;
                if (oldest) state.recentReads.delete(oldest);
              }

              const baseName = target.filePath.split(/[\/\\]/).pop() || target.filePath;
              const rangeDesc = target.isChunk ? ` (${target.rangeLabel})` : "";
              let reported = alreadyReported;
              if (readCount >= telemetryThreshold && !alreadyReported) {
                reported = true;
                if (this.enableLogging) {
                  logAdvisorEvent({
                    agentId,
                    action: "telemetry",
                    reason: "repeated_read_telemetry",
                    toolNames: [rc.name],
                    consecutiveCount: readCount,
                    message: `Advisor telemetry: '${baseName}'${rangeDesc} read ${readCount} times within ${readWindowSteps} steps.`,
                  });
                }
              }

              if (wideReadCount >= pauseAtReadCount) {
                state.recentReads.set(targetKey, { count: readCount, stepIndex: state.stepIndex, reported, wideCount: wideReadCount, wideStepIndex: state.stepIndex, warned: true });
                const suggestion = "Stop re-reading the same target. Work from the content already retrieved, fetch the archived original referenced by a truncated preview marker, or move on to a different target.";
                const message = `Advisor detected a repeated-read loop: '${baseName}'${rangeDesc} was read ${wideReadCount} times without intervening edits. Pausing execution. Suggestion: ${suggestion}`;
                if (this.enableLogging) {
                  logAdvisorEvent({
                    agentId,
                    action: "pause_execution",
                    reason: "repeated_read_loop",
                    toolNames: [rc.name],
                    consecutiveCount: wideReadCount,
                    message,
                    suggestion,
                  });
                }
                return {
                  action: "pause_execution",
                  message,
                  suggestion,
                  healthScore: this.getHealthScore(agentId),
                  autoCorrectionHint: this.getAutoCorrectionSkillHint({ action: "pause_execution" }, [rc.name]),
                };
              }

              if (wideReadCount >= warnAtReadCount && !alreadyWarned) {
                state.recentReads.set(targetKey, { count: readCount, stepIndex: state.stepIndex, reported, wideCount: wideReadCount, wideStepIndex: state.stepIndex, warned: true });
                const suggestion = "Use the content you already retrieved instead of re-reading the same range; if the earlier result arrived as a truncated preview, inspect the archived original it references.";
                const message = `ADVISOR WARNING: You have read '${baseName}'${rangeDesc} ${wideReadCount} times without modifying it. Suggestion: ${suggestion}`;
                if (this.enableLogging) {
                  logAdvisorEvent({
                    agentId,
                    action: "warn_agent",
                    reason: "repeated_read_warning",
                    toolNames: [rc.name],
                    consecutiveCount: wideReadCount,
                    message,
                    suggestion,
                  });
                }
                return {
                  action: "warn_agent",
                  message,
                  suggestion,
                  healthScore: this.getHealthScore(agentId),
                  autoCorrectionHint: this.getAutoCorrectionSkillHint({ action: "warn_agent" }, [rc.name]),
                };
              }

              state.recentReads.set(targetKey, { count: readCount, stepIndex: state.stepIndex, reported, wideCount: wideReadCount, wideStepIndex: state.stepIndex, warned: alreadyWarned });
            }
          }
        }
      }

      // Repeated identical shell command forms (e.g. `git status --short`)
      // count even when the output changes between runs. The identical-call
      // check above resets to 1 whenever the result signature changes, which
      // is exactly what happens while the agent itself edits files — so
      // status polling through bash was previously invisible to every guard.
      // A write batch legitimises the next check, so writes reset the counts.
      if (hasWriteTool) {
        state.commandFormCounts.clear();
      } else {
        for (const tc of toolCalls) {
          if (!isCommandRunnerTool(tc.name)) continue;
          const rawCommand = (tc.args as Record<string, unknown> | null)?.command;
          if (typeof rawCommand !== "string" || !rawCommand.trim()) continue;
          const formKey = rawCommand.trim().replace(/\s+/g, " ").slice(0, 200);
          const previous = state.commandFormCounts.get(formKey);
          const stillInsideWindow =
            previous !== undefined && state.stepIndex - previous.stepIndex <= COMMAND_FORM_WINDOW_STEPS;
          const count = (stillInsideWindow && previous ? previous.count : 0) + 1;
          const alreadyWarned = stillInsideWindow && previous ? previous.warned === true : false;

          if (state.commandFormCounts.size >= MAX_COMMAND_FORMS_PER_AGENT) {
            const oldest = state.commandFormCounts.keys().next().value;
            if (oldest) state.commandFormCounts.delete(oldest);
          }

          const suggestion = "Stop re-running this command. Reuse the last output, make the specific change you are waiting to observe, then check once.";
          if (count >= COMMAND_FORM_PAUSE_THRESHOLD) {
            state.commandFormCounts.set(formKey, { count, stepIndex: state.stepIndex, warned: true });
            const message = `Advisor detected a repeated-command loop: '${formKey.slice(0, 120)}' ran ${count} times without intervening file writes. Pausing execution. Suggestion: ${suggestion}`;
            if (this.enableLogging) {
              logAdvisorEvent({
                agentId,
                action: "pause_execution",
                reason: "repeated_command_pause",
                toolNames: [tc.name],
                consecutiveCount: count,
                message,
                suggestion,
              });
            }
            return {
              action: "pause_execution",
              message,
              suggestion,
              healthScore: this.getHealthScore(agentId),
              autoCorrectionHint: this.getAutoCorrectionSkillHint({ action: "pause_execution" }, [tc.name]),
            };
          }

          if (count >= COMMAND_FORM_WARN_THRESHOLD && !alreadyWarned) {
            state.commandFormCounts.set(formKey, { count, stepIndex: state.stepIndex, warned: true });
            const message = `ADVISOR WARNING: You have run the same shell command ${count} times without modifying any files: '${formKey.slice(0, 120)}'. Reuse the last output instead of re-running it. Suggestion: ${suggestion}`;
            if (this.enableLogging) {
              logAdvisorEvent({
                agentId,
                action: "warn_agent",
                reason: "repeated_command_warning",
                toolNames: [tc.name],
                consecutiveCount: count,
                message,
                suggestion,
              });
            }
            return {
              action: "warn_agent",
              message,
              suggestion,
              healthScore: this.getHealthScore(agentId),
              autoCorrectionHint: this.getAutoCorrectionSkillHint({ action: "warn_agent" }, [tc.name]),
            };
          }

          state.commandFormCounts.set(formKey, { count, stepIndex: state.stepIndex, warned: alreadyWarned });
        }
      }

      // Sliding window pattern detection for alternating non-consecutive loops
      const isMutating = hasStateMutatingAction(toolCalls, toolResults);
      const resultSig = computeResultSignature(toolResults);
      const currentEntry: HistoryEntry = {
        callKey: currentCallKey,
        toolNames: toolCalls.map(tc => tc.name),
        resultSig,
        isMutating,
      };
      state.callHistory.push(currentEntry);
      if (state.callHistory.length > MAX_CALL_HISTORY_STEPS) {
        state.callHistory.shift();
      }

      const cycle = detectCycle(state.callHistory, warningThreshold, pauseThreshold);
      if (cycle && state.consecutiveSameCallCount < cycle.occurrences) {
        const toolNamesList = cycle.toolNames;
        // Progress-aware classification: a cycle made up solely of read-only
        // research tools (read/grep/glob/list_dir/...) is re-inspection, not
        // stagnation — the agent is cross-checking findings, and identical
        // results are expected when re-opening the same targets. Record
        // telemetry only: no model-facing warning, no health penalty, no
        // pause. LoopProgressGuard remains the hard stop for true loops.
        const isResearchCycle =
          toolNamesList.length > 0 &&
          toolNamesList.every(isReadOnlyResearchTool) &&
          !state.callHistory.some(
            entry => entry.isMutating && entry.toolNames.some(name => toolNamesList.includes(name))
          );
        if (isResearchCycle) {
          state.cycleWarningHits = 0;
          if (this.enableLogging && cycle.occurrences === warningThreshold) {
            logAdvisorEvent({
              agentId,
              action: "telemetry",
              reason: "alternating_research_telemetry",
              toolNames: toolNamesList,
              consecutiveCount: cycle.occurrences,
              message: `Advisor telemetry: read-only research cycle (${toolNamesList.join(", ")}) repeated ${cycle.occurrences} times with identical results (soft signal, no enforcement).`,
            });
          }
        } else {
          state.cycleWarningHits++;
          const toolNames = toolNamesList.join(", ");
          const suggestion = generateCycleSuggestion(toolNamesList, cycle.targetDetails);

          if (cycle.isPause) {
            const message = `Advisor detected an alternating loop repeating the same tool actions (${toolNames}) ${cycle.occurrences} times. Pausing execution. Suggestion: ${suggestion}`;
            const autoCorrectionHint = this.getAutoCorrectionSkillHint({ action: "pause_execution" }, toolNamesList, cycle.targetDetails);

            if (this.enableLogging) {
              logAdvisorEvent({
                agentId,
                action: "pause_execution",
                reason: "alternating_loop_pause",
                toolNames: toolNamesList,
                consecutiveCount: cycle.occurrences,
                message,
                suggestion,
              });
            }
            return {
              action: "pause_execution",
              message,
              suggestion,
              healthScore: this.getHealthScore(agentId),
              autoCorrectionHint,
            };
          } else {
            const message = `ADVISOR WARNING: You are cycling between repeated tool actions (${toolNames}) across recent steps. Suggestion: ${suggestion}`;
            const autoCorrectionHint = this.getAutoCorrectionSkillHint({ action: "warn_agent" }, toolNamesList, cycle.targetDetails);

            if (this.enableLogging) {
              logAdvisorEvent({
                agentId,
                action: "warn_agent",
                reason: "alternating_loop_warning",
                toolNames: toolNamesList,
                consecutiveCount: cycle.occurrences,
                message,
                suggestion,
              });
            }
            return {
              action: "warn_agent",
              message,
              suggestion,
              healthScore: this.getHealthScore(agentId),
              autoCorrectionHint,
            };
          }
        }
      } else {
        state.cycleWarningHits = 0;
      }
    }

    // Track consecutive errors with Transient Error Backoff logic
    let stepErrorCount = 0;
    for (let i = 0; i < toolResults.length; i++) {
      if (toolResults[i].isError) {
        stepErrorCount++;
      }
    }

    if (stepErrorCount > 0) {
      state.consecutiveErrorsCount += stepErrorCount;
      state.successStreak = 0;

      if (transientErrorDetected) {
        const backoffMs = Math.min(1000 * Math.pow(2, state.consecutiveErrorsCount), 16000);
        const suggestion = `Transient API/Network error detected (${transientErrorMessage}). Applying exponential backoff delay of ${backoffMs}ms before retrying.`;
        const message = `ADVISOR TRANSIENT ERROR: ${suggestion}`;

        if (this.enableLogging) {
          logAdvisorEvent({
            agentId,
            action: "warn_agent",
            reason: "consecutive_errors",
            consecutiveCount: state.consecutiveErrorsCount,
            message,
            suggestion,
          });
        }
        return {
          action: "warn_agent",
          message,
          suggestion,
          recommendedBackoffMs: backoffMs,
          healthScore: this.getHealthScore(agentId),
          autoCorrectionHint: "[SYSTEM AUTO-CORRECTION SKILL]: Transient error encountered. Allow backoff timer to complete before retrying.",
        };
      }
    } else {
      state.consecutiveErrorsCount = 0;
      state.successStreak++;
    }

    // Consecutive error thresholds
    if (state.consecutiveErrorsCount >= this.baseErrorThreshold * 2) {
      const suggestion = `Stop attempting failing tool calls. Review error messages, inspect target environment, or switch approach.`;
      const message = `Advisor paused execution: encountered ${state.consecutiveErrorsCount} consecutive tool execution errors without progress. Pausing execution to prevent infinite failure loops. Suggestion: ${suggestion}`;
      const autoCorrectionHint = this.getAutoCorrectionSkillHint({ action: "pause_execution" });

      if (this.enableLogging) {
        logAdvisorEvent({
          agentId,
          action: "pause_execution",
          reason: "consecutive_errors_pause",
          consecutiveCount: state.consecutiveErrorsCount,
          message,
          suggestion,
        });
      }
      return {
        action: "pause_execution",
        message,
        suggestion,
        healthScore: this.getHealthScore(agentId),
        autoCorrectionHint,
      };
    } else if (state.consecutiveErrorsCount >= this.baseErrorThreshold) {
      const suggestion = `Multiple tool errors detected. Re-read recent tool outputs or error messages, verify parameters, or read target files before retrying.`;
      const message = `ADVISOR WARNING: You have encountered ${state.consecutiveErrorsCount} consecutive tool execution errors in recent steps. Please pause and carefully debug the root cause of these failures before calling more tools. Suggestion: ${suggestion}`;
      const autoCorrectionHint = this.getAutoCorrectionSkillHint({ action: "warn_agent" });

      if (this.enableLogging) {
        logAdvisorEvent({
          agentId,
          action: "warn_agent",
          reason: "consecutive_errors",
          consecutiveCount: state.consecutiveErrorsCount,
          message,
          suggestion,
        });
      }
      return {
        action: "warn_agent",
        message,
        suggestion,
        healthScore: this.getHealthScore(agentId),
        autoCorrectionHint,
      };
    }

    return { action: "pass", healthScore: this.getHealthScore(agentId) };
  }

  public reset(agentId?: string): void {
    if (agentId) {
      this.agentStates.delete(agentId);
    } else {
      this.agentStates.clear();
    }
  }
}
