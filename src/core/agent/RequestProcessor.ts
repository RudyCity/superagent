import { getSettings } from "../config/jsonConfig.js";
import { captureGitSnapshot } from "./GitUtils.js";
import { contentToString } from "../conversation.js";
import { isTransientContinuationNudge } from "./loop/EndClassifier.js";
import { isParallelNudgeMessage } from "./loop/nudgePolicy.js";
import type { Agent } from "../agent.js";
import { isExactContinuation } from "./ApprovalIntent.js";

import { analyzePromptIntent, translationBadgeEmitter } from "../promptClarification.js";

export class RequestProcessor {
  public static async processRequest(
    agent: Agent,
    userInput: string | import("../conversation.js").MessageContent
  ): Promise<boolean> {
    const currentCwd = agent.workingDirectory;
    // Capture previous turn's preferParallel before the per-turn reset so
    // continuation turns inherit it instead of hardcoding true.
    const previousPreferParallel = agent.initialPreferParallel;
    const previousPreferParallelReason = agent.initialPreferParallelReason;
    // Reset per-turn mode state so a previous turn's mode never leaks.
    agent.initialMode = undefined;
    agent.initialModeSource = undefined;
    agent.initialModeReason = undefined;
    agent.initialPreferParallel = undefined;
    agent.initialPreferParallelReason = undefined;
    // Remove turn-scoped self-nudges before classification or context-building.
    // Preserve all user messages, tool results, and advisor diagnostics.
    const previousMessages = agent.conversation.getMessages();
    const durableMessages = previousMessages.filter((message) =>
      !isTransientContinuationNudge(message.role, contentToString(message.content)) &&
      !isParallelNudgeMessage(message.role, contentToString(message.content))
    );
    if (durableMessages.length !== previousMessages.length) {
      agent.conversation.replaceMessages(durableMessages);
      agent.writeToLogFile("INFO", `Discarded ${previousMessages.length - durableMessages.length} stale loop continuation nudges.`);
    }
    if (!(agent as any).__badgeListenerAttached) {
      const onBadge = (badge: any) => {
        agent.writeToLogFile("INFO", `[🌐 Desktop Badge UI] [${badge.detectedLanguage.toUpperCase()}] "${badge.originalPrompt}" -> "${badge.translatedPrompt}"`);
        if (typeof (agent as any).emit === "function") {
          (agent as any).emit("translationBadge", badge);
        }
      };
      translationBadgeEmitter.on("badge", onBadge);
      (agent as any).__badgeListenerAttached = true;
    }

    const isTestEnv = process.env.VITEST && process.env.SUPERAGENT_TEST_SIMPLE_TASK !== "true" && !process.env.MODE_ROUTER_FORCE_MODEL;
    if (!isTestEnv) {
      const settings = getSettings();
      const { classifyHeuristic } = await import("../requestClassifier.js");
      const textInput = typeof userInput === "string"
        ? userInput
        : (userInput as any[]).map((p: any) => p.type === "text" ? p.text : "").join(" ");
      // Heuristic is computed outside try so catch can use it as silent fallback
      const heuristicResult = classifyHeuristic(textInput, settings.classifierKeywords as any);

      const messages = agent.conversation.getMessages();
      const hasToolCalls = messages.some(m => m.role === "tool" || (m.role === "assistant" && m.toolCalls && m.toolCalls.length > 0));
      const lowerInput = textInput.toLowerCase().trim();
      const isContinuation = isExactContinuation(textInput);

      const modeSwitchMatch = lowerInput.match(/^(?:ganti\s+mode|ubah\s+mode|switch\s+mode|change\s+mode|pindah\s+mode)(?:\s+(?:ke\s+|to\s+)?([a-z_]+))?$/i);
      if (modeSwitchMatch) {
        let targetMode: "implement" | "debug" | "research" | "review" | "ask" | "assist" | "plan" = "implement";
        const rawTarget = (modeSwitchMatch[1] || "").toLowerCase();
        if (rawTarget === "debug" || rawTarget === "fix") targetMode = "debug";
        else if (rawTarget === "research" || rawTarget === "explore") targetMode = "research";
        else if (rawTarget === "review") targetMode = "review";
        else if (rawTarget === "ask" || rawTarget === "qna" || rawTarget === "tanya") targetMode = "ask";
        else if (rawTarget === "assist" || rawTarget === "writing") targetMode = "assist";
        else if (rawTarget === "plan") targetMode = "plan";
        else targetMode = "implement";

        agent.setMode(targetMode, `User requested mode switch via message: "${textInput}"`);
      } else if (hasToolCalls && isContinuation) {
        const classification = {
          category: "complex_task" as const,
          confidence: "high" as const,
          reason: "User requested continuation of task; bypassed classification to allow full toolset",
          heuristicOnly: true,
          classificationTokens: 0,
        };
        agent.currentClassification = classification;
        agent.writeToLogFile("INFO", `Request classified (continuation): category=${classification.category}, confidence=${classification.confidence}, reason=${classification.reason}`);

        agent.initialMode = agent.initialMode || "implement";
        agent.initialModeSource = "heuristic";
        agent.initialModeReason = "Continuation turn";
        agent.initialPreferParallel = agent.preferParallelOverride ?? previousPreferParallel ?? false;
        agent.initialPreferParallelReason = agent.preferParallelOverride !== undefined ? "user-toggle" : (previousPreferParallelReason ?? "none");
        agent.isSimpleTask = true;
        agent.simpleTaskApproved = true;
      } else {
        try {
          // The main agent determines the initial mode at this first layer
          // (ModeRouter); the heuristic result is only a fallback.
          const { determineInitialMode } = await import("./ModeRouter.js");
          const decision = await determineInitialMode(agent, textInput, heuristicResult, {
            // Only Senopati is gated by classifierEnabled; ModeRouter is governed by modeRouterEnabled alone.
            skipModel: settings.modeRouterEnabled === false,
            modelTier: settings.modeRouterModelTier,
          });
          agent.initialMode = decision.mode;
          agent.initialModeSource = decision.source;
          agent.initialModeReason = decision.reason;
          agent.initialPreferParallel = agent.preferParallelOverride ?? decision.preferParallel;
          agent.initialPreferParallelReason = agent.preferParallelOverride !== undefined ? "user-toggle" : (decision.preferParallelReason ?? "none");
          if (agent.initialPreferParallel) agent.preferParallelTurns++;
          agent.currentClassification = {
            category: decision.category,
            confidence: decision.source === "heuristic" ? heuristicResult.confidence : "high",
            reason: decision.reason,
            heuristicOnly: decision.source !== "model",
            classificationTokens: decision.classificationTokens,
            isDestructive: decision.isDestructive,
            domain: decision.domain,
          };
          agent.writeToLogFile("INFO", `Initial mode determined: mode=${decision.mode}, source=${decision.source}, category=${decision.category}, preferParallel=${decision.preferParallel}, reason=${decision.reason}`);

          if (decision.classificationTokens > 0) {
            try {
              const { addMasterTokens } = await import("../tools/state.js");
              addMasterTokens(decision.classificationTokens, 0);
            } catch {}
          }

          if (decision.isDestructive) {
            agent.isSimpleTask = false;
            agent.simpleTaskApproved = false;
            agent.writeToLogFile("WARN", `Destructive action flagged by Senopati Guardrail: "${decision.reason}". Requiring explicit confirmation before execution.`);
          } else if (decision.mode === "plan") {
            agent.isSimpleTask = false;
          } else if (decision.mode === "ask" || decision.mode === "assist" || decision.mode === "research" || decision.mode === "review") {
            agent.isSimpleTask = true;
            agent.simpleTaskApproved = true;
          } else if (decision.mode === "implement" || decision.mode === "debug") {
            const isComplex = /refactor|rewrite|architecture|design|feature|migration|oauth|database|schema|multi-file/i.test(lowerInput) || lowerInput.split(/\s+/).length > 25;
            if (isComplex && decision.mode === "implement") {
              agent.isSimpleTask = false;
            } else {
              agent.isSimpleTask = true;
              agent.simpleTaskApproved = true;
            }
          }
        } catch (err: any) {
          // Silently fall back to heuristic when mode determination fails.
          // No user-facing warning — heuristic result is good enough to continue.
          agent.writeToLogFile("WARN", `Mode determination failed, using heuristic fallback (category=${heuristicResult.category}, confidence=${heuristicResult.confidence}): ${err.message}`);
          agent.currentClassification = { ...heuristicResult, heuristicOnly: true };
          try {
            const { heuristicMode, inferPreferParallel, inferPreferParallelReason } = await import("./ModeRouter.js");
            agent.initialMode = heuristicMode(textInput, heuristicResult);
            agent.initialModeSource = "heuristic";
            agent.initialModeReason = `Heuristic fallback (category=${heuristicResult.category})`;
            agent.initialPreferParallel = agent.preferParallelOverride ?? inferPreferParallel(textInput, heuristicResult, agent.initialMode);
            agent.initialPreferParallelReason = agent.preferParallelOverride !== undefined ? "user-toggle" : inferPreferParallelReason(textInput, heuristicResult, agent.initialMode);
            if (agent.initialPreferParallel) agent.preferParallelTurns++;
          } catch {}
          const skipPlanningCategories = ["conversation", "question", "research"];
          if (skipPlanningCategories.includes(heuristicResult.category)) {
            agent.isSimpleTask = true;
            agent.simpleTaskApproved = true;
          } else if (heuristicResult.category === "simple_edit" || heuristicResult.category === "command" || heuristicResult.category === "debug") {
            agent.isSimpleTask = true;
            agent.simpleTaskApproved = true;
          }
          // complex_task with low heuristic confidence → left to the main loop
        }
      }
    }

    if (agent.currentClassification) {
      try {
        const messages = agent.conversation.getMessages();
        const hasToolCalls = messages.some(m => m.role === "tool" || (m.role === "assistant" && m.toolCalls && m.toolCalls.length > 0));
        const { isHighConfidenceConversation } = await import("../requestClassifier.js");
        const userText = typeof userInput === "string" ? userInput : "";
        const cleanLower = userText.toLowerCase().replace(/^[!?.,\s()'""-]+|[!?.,\s()'""-]+$/g, "").trim();
        const isModeCmd = /^(?:ganti|ubah|switch|change|pindah)\s+mode(?:\s+(?:ke\s+|to\s+)?[a-z_]+)?$/i.test(cleanLower);
        const isContinuation = isModeCmd || (hasToolCalls && isExactContinuation(userText));

        if (isContinuation) {
          // Promote continuation command ("lanjut", "continue", "iya", mode change, etc.) to command/task category so full toolset is available
          agent.currentClassification = {
            category: "command",
            confidence: "high",
            reason: `User continuation/mode command ("${cleanLower}") in active conversation`,
            heuristicOnly: true,
            classificationTokens: 0,
          };
          agent.isSimpleTask = true;
          agent.simpleTaskApproved = true;
        } else if (!hasToolCalls && isHighConfidenceConversation(agent.currentClassification, agent.tier, messages.length > 0, userText)) {
          agent.writeToLogFile("INFO", `Conversation fast-path activated (category=conversation, confidence=high)`);
          const { FastPath } = await import("./FastPath.js");
          await FastPath.runConversationFastPath(agent, userInput);
          return false;
        }
      } catch (err: any) {
        agent.writeToLogFile("WARN", `Conversation fast-path check failed, falling through to agent loop: ${err.message}`);
      }
    }

    agent.writeToLogFile("INFO", `Agent execution started (tier: ${agent.tier}, depth: ${agent.delegationDepth}, workingDirectory: ${agent.workingDirectory}, worktreePath: ${agent.worktreePath})`);
    agent.writeToLogFile("USER", typeof userInput === "string" ? userInput : "[multimodal message]");

    // Conversational fast-path returns above without any repo work.
    // Snapshot only for a full execution loop that could modify files.
    (agent as any).gitStartSnapshot = await captureGitSnapshot(currentCwd);
    agent.conversation.addUserMessage(userInput);
    await agent.compactHistoryIfNeeded();
    await agent.saveHistory();

    agent.autoCheckpoint("User message");

    return true;
  }
}
