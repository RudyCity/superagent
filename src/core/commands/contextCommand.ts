import { registry } from "./registry.js";
import { SlashCommand } from "./types.js";
import { getContextWindowLimit, getSettings } from "../config.js";
import { getAgentActiveModelName } from "../agent/AgentUtils.js";

/**
 * /context — compaction telemetry for the active model.
 *
 * Surfaces the numbers that cannot be inferred from "Ctx %" alone: the working
 * set, the calibrated trigger, the learned tokenizer ratio and the latency of
 * the most recent summary (map chunks + total).
 */
export const contextCommand: SlashCommand = {
  name: "context",
  description: "Show context window, working set, calibration and last compaction",
  execute(_args, ctx) {
    const now = Date.now();
    const add = (content: string, error = false) =>
      ctx.addLine({ type: error ? "error" : "system", content, timestamp: now });

    const agent = ctx.agent;
    const cm = agent?.getContextManager?.();
    if (!agent || !cm) {
      add("ContextManager not initialized. Send a message first.", true);
      return;
    }

    const model = getAgentActiveModelName(agent);
    const window = getContextWindowLimit(model);
    const settings = getSettings();
    const threshold = cm.getAdaptiveThreshold();
    const messages = agent.getHistory().getMessages();
    const usage = cm.estimateTokensForAll(messages).total;
    const usagePct = threshold > 0 ? ((usage / threshold) * 100).toFixed(1) : "0.0";
    const windowPct = window > 0 ? ((usage / window) * 100).toFixed(1) : "0.0";
    const calibration = cm.getCalibrationRatio();
    const configuredWorking = settings.contextWorkingLimit;
    const workingLabel =
      configuredWorking > 0 ? `${configuredWorking.toLocaleString()} (configured)` : "auto";
    const triggerPct = window > 0 ? ((threshold / window) * 100).toFixed(1) : "0.0";
    const last = cm.getLastCompactionTelemetry();

    const lastLine = last
      ? `${last.strategy}${last.emergency ? " (emergency)" : ""}, ` +
        `${last.tokensBefore.toLocaleString()} -> ${last.tokensAfter.toLocaleString()} tokens, ` +
        `${last.messagesBefore} -> ${last.messagesAfter} msgs, ` +
        `${last.summaryChunks ?? 0} summary chunk(s) in ${(last.summaryMs ?? 0).toLocaleString()}ms, ` +
        `total ${last.durationMs.toLocaleString()}ms`
      : "none this session";

    add(
      [
        "┌───[ 🧠 CONTEXT TELEMETRY ]",
        "│ ",
        `│ Model             : ${model}`,
        `│ Window            : ${window.toLocaleString()} tokens`,
        `│ Working set       : ${workingLabel}`,
        `│ Compaction at     : ${threshold.toLocaleString()} tokens (${triggerPct}% of window)`,
        `│ Current usage     : ${usage.toLocaleString()} tokens (${usagePct}% of trigger, ${windowPct}% of window)`,
        `│ Token calibration : ×${calibration.toFixed(2)} (provider prompt tokens / local estimate)`,
        `│ Last compaction   : ${lastLine}`,
        "│ ",
        "│ Tune with /setting-context-working <tokens> (0 = auto).",
        "│ Latency line in the log: \"Compaction completed: … summary N chunk(s) … total Mms\".",
        "└─────────────────────────────────",
      ].join("\n")
    );
  },
};

registry.register(contextCommand);
