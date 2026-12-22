import { registry } from "./registry.js";
import { SlashCommand } from "./types.js";
import { getSettings, updateSettings, getContextWindowLimit, getEffectiveMasterModel } from "../config.js";
import { getActivePreset, savePreset } from "../config/jsonConfig.js";
import { setCustomPresetRememberLLMConsolidation } from "../config/presets.js";
import { getAdvisorMetrics, clearAdvisorEvents } from "../advisorLogger.js";

import { getConfiguredProviders, getTierModelWithProvider } from "../config/providers.js";
import fs from "fs";
import os from "os";
import path from "path";
import { exec, spawn } from "child_process";
import { promisify } from "util";
import { fileURLToPath } from "url";
import { execa } from "execa";
import net from "net";

function pingPort(port: number): Promise<boolean> {
  if (process.env.VITEST || process.env.NODE_ENV === "test") {
    return Promise.resolve(false);
  }
  return new Promise((resolve) => {
    const socket = new net.Socket();
    socket.setTimeout(100);
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("timeout", () => {
      socket.destroy();
      resolve(false);
    });
    socket.once("error", () => {
      socket.destroy();
      resolve(false);
    });
    socket.connect(port, "127.0.0.1");
  });
}

// /settings command — show all settings from JSON config
export const settingsCommand: SlashCommand = {
  name: "settings",
  description: "Show current settings (rate limit, concurrency, streaming, focus, etc.)",
  async execute(args, ctx) {
    const s = getSettings();
    const activeModelPreset = getActivePreset<any>("single");
    const llmConsolidationEnabled = activeModelPreset?.rememberLLMConsolidation !== false;
    const llmConsolidationModelObj = activeModelPreset?.rememberLLMConsolidationModel;
    const llmConsolidationModelLabel =
      llmConsolidationModelObj && typeof llmConsolidationModelObj.model === "string" && llmConsolidationModelObj.model.trim()
        ? (llmConsolidationModelObj.providerProfileId
            ? `${llmConsolidationModelObj.providerProfileId}@${llmConsolidationModelObj.model.trim()}`
            : llmConsolidationModelObj.model.trim())
        : "";
    const isServerOnline = await pingPort(7888);
    const isChromeBridgeOnline = await pingPort(9223);

    // Active sessions now live in the native Core; read them over its
    // authenticated HTTP surface instead of the deleted in-process map.
    let activeSessionsList: any[] = [];
    try {
      const { getServerAuthToken } = await import("../utils/serverSecurity.js");
      const token = getServerAuthToken(7888);
      if (token) {
        const res = await fetch("http://127.0.0.1:7888/api/history/sessions?limit=50", {
          headers: { Authorization: `Bearer ${token}` },
        });
        if (res.ok) {
          const data: any = await res.json();
          const rows = Array.isArray(data?.sessions) ? data.sessions : [];
          activeSessionsList = rows.map((row: any) => ({
            sessionId: String(row?.sessionId || row?.session_id || row?.id || ""),
            workspace: row?.workingDirectory || row?.working_directory || row?.workspace || "",
            clientMode: row?.clientMode || row?.client_mode || "tline",
            mode: row?.mode || "single",
          })).filter((row: any) => row.sessionId);
        }
      }
    } catch {}

    let chromeConnected = false;
    let chromeMeta = "";
    try {
      const bridgeModule = await import("../tools/remoteChromeBridge.js");
      chromeConnected = bridgeModule.isRemoteChromeConnected();
      const meta = bridgeModule.getRemoteChromeClientMetadata();
      if (meta) {
        chromeMeta = ` (${meta.platform || "unknown"}, v${meta.extensionVersion || "?"})`;
      }
    } catch {}

    const sessionLines: string[] = [];
    if (activeSessionsList.length > 0) {
      sessionLines.push("│ ACTIVE SERVER SESSIONS:");
      for (const sess of activeSessionsList) {
        const status = sess.agent?.isAgentRunning() ? "RUNNING" : "IDLE";
        const name = sess.workspace ? path.basename(sess.workspace) : "unknown";
        sessionLines.push(`│   • [${sess.clientMode.toUpperCase()}] ID: ${sess.sessionId.slice(0, 8)}... (${sess.mode}) [${status}]`);
        sessionLines.push(`│     Workspace: ${sess.workspace}`);
      }
    } else {
      sessionLines.push("│ ACTIVE SERVER SESSIONS: None");
    }

    ctx.addLine({
      type: "system",
      content: [
        "┌───[ ⚙️ SUPERAGENT SETTINGS ]",
        "│ ",
        `│ • Concurrency Limit  : ${s.concurrencyLimit > 0 ? `${s.concurrencyLimit} (active)` : "0 (unlimited/disabled)"}`,
        `│ • Rate Limit (RPM)   : ${s.rateLimitRpm === 0 ? "0 (disabled)" : `${s.rateLimitRpm} RPM`}`,
        `│ • Limit Capacity     : ${s.rateLimitCapacity}`,
        `│ • Streaming          : ${s.disableStreaming ? "DISABLED" : "ENABLED"}`,
        `│ • Context Window     : ${s.contextWindowLimit > 0 ? `${s.contextWindowLimit} tokens` : "auto (model default)"}`,
        `│ • Context Working Set: ${s.contextWorkingLimit > 0 ? `${s.contextWorkingLimit} tokens` : "auto (80% of window, 300k cap for 500k+ windows)"}`,
        `│ • Max Iterations     : ${s.maxIterations === 0 ? "0 (unlimited)" : s.maxIterations}`,
        `│ • Processes Limit    : ${s.maxProcsVisible} items`,
        `│ • Force Prompt Tools : ${s.forcePromptBasedToolCalling ? "ENABLED" : "DISABLED"}`,
        `│ • Time Context Block : ${s.timeContextEnabled !== false ? "ENABLED (per-step clock + zone)" : "DISABLED"}`,
        `│ • Remember Auto Recall: ${s.rememberAutoRecall !== false ? `ENABLED (project + global, max ${s.rememberAutoRecallMaxEntries ?? 4} entries / ${s.rememberAutoRecallMaxChars ?? 2400} chars)` : "DISABLED"}`,
        `│ • Remember Auto Summary: ${s.rememberAutoSummarize !== false ? "ENABLED (LLM summaries -> episodic memory)" : "DISABLED"}`,
        `│ • Remember LLM Consolid.: ${
          !llmConsolidationEnabled
            ? "DISABLED (extractive)"
            : llmConsolidationModelLabel
              ? `ENABLED (remember_consolidate -> ${llmConsolidationModelLabel})`
              : "ENABLED (remember_consolidate -> active preset model)"
        }`,
        `│ • Hide Timeline Line : ${s.hideTimeline ? "ENABLED" : "DISABLED"}`,
        `│ • MCP Activity (chat): ${s.hideMcpActivity !== false ? "HIDDEN (journal only)" : "VISIBLE"}`,
        `│ • Team Coordination: ${s.teamCoordination === true ? "ENABLED (shared board)" : "DISABLED"}`,
        `│ • Fast-Path Rules    : ${s.guidelines?.fastPathRulesLines ?? 40} lines (0 = condensed AGENTS.md digest off)`,
        `│ • Subagent Rows Shown: ${s.maxSubagentsVisible ?? 3}`,
        `│ • MCP Activity Journal: ~/.superagent-r/mcp-activity.jsonl`,
        `│ • Startup Setup Prompt: ${s.skipStartupPrompt ? "OFF (SKIPPED)" : "ON (ENABLED)"}`,
        `│ • Request Classifier : ${s.classifierEnabled !== false ? "ENABLED" : "DISABLED"}`,
        `│ • Classifier Threshold: ${s.classifierConfidenceThreshold ?? "high"}`,
        `│ • Advisor Active      : ${s.enableAdvisor !== false ? "ENABLED" : "DISABLED"}  warn=${s.advisorWarningThreshold ?? 3}  pause=${s.advisorPauseThreshold ?? 5}  error=${s.advisorErrorThreshold ?? 5}  window=${s.advisorReadRepeatWindow ?? 4}  adaptive=${s.advisorAdaptiveScaling !== false ? "on" : "off"}  pattern=${s.advisorPatternMemory !== false ? "on" : "off"}`,
        "│ ",
        "│ SYSTEM SERVICES STATUS",
        `│ • SuperAgent Server  : ${isServerOnline ? "ONLINE" : "OFFLINE"} (port 7888)`,
        `│ • Chrome Remote WSS  : ${isChromeBridgeOnline ? "ONLINE" : "OFFLINE"} (port 9223)${chromeConnected ? ` [CONNECTED${chromeMeta}]` : ""}`,
        `│ • Local Router       : ${s.classifierEnabled !== false ? "ONLINE" : "OFFLINE"} (Senopati System-1 Native ONNX)`,
        "│ ",
        ...sessionLines,
        "│ ",
        "└─────────────────────────────────",
        "Configure these settings using:",
        "  /setting-concurrency <0|1>",
        "  /setting-rpm <number>",
        "  /setting-capacity <number>",
        "  /setting-streaming <on|off>",
        "  /setting-context-limit <number> (0 = auto)",
        "  /setting-context-working <number> (compaction working set, 0 = auto)",
        "  /setting-max-iterations <number> (0 = unlimited)",
        "  /setting-procs-limit <number>",
        "  /setting-force-prompt-tools <on|off>",
        "  /setting-hide-timeline <on|off>",
        "  /setting-hide-mcp-activity <on|off> (on = journal only, off = show in chat)",
        "  /setting-time-context <on|off> (per-step clock/zone block in every prompt)",
        "  /setting-remember-auto-recall <on|off> (auto-inject project/global remember context)",
        "  /setting-remember-recall-limits <entries 1-8> <chars 200-4200> (auto-recall block caps)",
        "  /setting-remember-auto-summarize <on|off> (store non-fallback LLM compaction summaries in remember)",
        "  /setting-remember-llm-consolidation <on|off> (use the active preset's Superagent model for remember_consolidate)",
        "  /setting-team-coordination <on|off> (on = shared goal/task board tools)",
        "  /setting-fastpath-rules <0-300> (condensed AGENTS.md digest on the conversational fast path; 0 = off)",
        "  /setting-max-subagents <1-10> (subagent rows listed above the input)",
        "  /setting-startup-prompt <on|off>",
        "  /setting-advisor <on|off>",
        "  /setting-classifier <on|off>",
        "  /setting-classifier-threshold <high|medium|low>",
      ].join("\n"),
      timestamp: Date.now(),
    });
  }
};

// /setting-concurrency command
export const settingConcurrencyCommand: SlashCommand = {
  name: "setting-concurrency",
  description: "Set LLM concurrency limit",
  execute(args, ctx) {
    const val = args.trim();
    const now = Date.now();
    if (!val) {
      ctx.addLine({
        type: "system",
        content: `Usage: /setting-concurrency <number>\nCurrent value: ${getSettings().concurrencyLimit > 0 ? `${getSettings().concurrencyLimit} (active)` : "0 (unlimited/disabled)"}`,
        timestamp: now,
      });
      return;
    }
    const parsedNum = parseInt(val, 10);
    if (isNaN(parsedNum) || parsedNum < 0) {
      ctx.addLine({
        type: "error",
        content: "Invalid value. Must be a non-negative number (0 for unlimited).",
        timestamp: now,
      });
      return;
    }
    try {
      updateSettings({ concurrencyLimit: parsedNum });
      ctx.addLine({
        type: "system",
        content: `✓ Concurrency limit set to: ${parsedNum > 0 ? `${parsedNum} (active)` : "0 (unlimited/disabled)"}`,
        timestamp: now,
      });
    } catch (err: any) {
      ctx.addLine({
        type: "error",
        content: `Failed to save setting: ${err.message}`,
        timestamp: now,
      });
    }
  }
};

// /setting-rpm command
export const settingRpmCommand: SlashCommand = {
  name: "setting-rpm",
  description: "Set rate limit RPM",
  execute(args, ctx) {
    const val = args.trim();
    const now = Date.now();
    if (!val) {
      ctx.addLine({
        type: "system",
        content: `Usage: /setting-rpm <number>\nCurrent value: ${getSettings().rateLimitRpm}`,
        timestamp: now,
      });
      return;
    }
    const num = parseInt(val, 10);
    if (isNaN(num) || num < 0) {
      ctx.addLine({
        type: "error",
        content: "Invalid value. Must be a non-negative integer.",
        timestamp: now,
      });
      return;
    }
    try {
      updateSettings({ rateLimitRpm: num });
      ctx.addLine({
        type: "system",
        content: `✓ Rate limit set to: ${val === "0" ? "0 (disabled)" : `${val} RPM`}`,
        timestamp: now,
      });
    } catch (err: any) {
      ctx.addLine({
        type: "error",
        content: `Failed to save setting: ${err.message}`,
        timestamp: now,
      });
    }
  }
};

// /setting-capacity command
export const settingCapacityCommand: SlashCommand = {
  name: "setting-capacity",
  description: "Set rate limit capacity",
  execute(args, ctx) {
    const val = args.trim();
    const now = Date.now();
    if (!val) {
      ctx.addLine({
        type: "system",
        content: `Usage: /setting-capacity <number>\nCurrent value: ${getSettings().rateLimitCapacity}`,
        timestamp: now,
      });
      return;
    }
    const num = parseInt(val, 10);
    if (isNaN(num) || num <= 0) {
      ctx.addLine({
        type: "error",
        content: "Invalid value. Must be a positive integer.",
        timestamp: now,
      });
      return;
    }
    try {
      updateSettings({ rateLimitCapacity: num });
      ctx.addLine({
        type: "system",
        content: `✓ Rate limit capacity set to: ${val}`,
        timestamp: now,
      });
    } catch (err: any) {
      ctx.addLine({
        type: "error",
        content: `Failed to save setting: ${err.message}`,
        timestamp: now,
      });
    }
  }
};

// /setting-streaming command
export const settingStreamingCommand: SlashCommand = {
  name: "setting-streaming",
  description: "Enable or disable streaming",
  execute(args, ctx) {
    const val = args.trim().toLowerCase();
    const now = Date.now();
    if (!val) {
      ctx.addLine({
        type: "system",
        content: `Usage: /setting-streaming <on|off>\nCurrent value: ${getSettings().disableStreaming ? "DISABLED" : "ENABLED"}`,
        timestamp: now,
      });
      return;
    }
    if (val !== "on" && val !== "off" && val !== "true" && val !== "false" && val !== "enable" && val !== "disable") {
      ctx.addLine({
        type: "error",
        content: "Invalid value. Use 'on' or 'off'.",
        timestamp: now,
      });
      return;
    }
    const disabled = val === "off" || val === "false" || val === "disable";
    try {
      updateSettings({ disableStreaming: disabled });
      ctx.addLine({
        type: "system",
        content: `✓ Streaming set to: ${disabled ? "DISABLED" : "ENABLED"}`,
        timestamp: now,
      });
    } catch (err: any) {
      ctx.addLine({
        type: "error",
        content: `Failed to save setting: ${err.message}`,
        timestamp: now,
      });
    }
  }
};

// /setting-context-limit command
export const settingContextLimitCommand: SlashCommand = {
  name: "setting-context-limit",
  description: "Set custom context window limit (0 = auto)",
  execute(args, ctx) {
    const val = args.trim();
    const now = Date.now();
    if (!val) {
      const current = getSettings().contextWindowLimit;
      ctx.addLine({
        type: "system",
        content: `Usage: /setting-context-limit <number> (0 = auto/model default)\nCurrent value: ${current > 0 ? `${current} tokens` : "auto"}`,
        timestamp: now,
      });
      return;
    }
    const num = parseInt(val, 10);
    if (isNaN(num) || num < 0) {
      ctx.addLine({
        type: "error",
        content: "Invalid value. Must be a non-negative integer (0 = auto).",
        timestamp: now,
      });
      return;
    }
    try {
      updateSettings({ contextWindowLimit: num });

      // Refresh ContextManager if it exists
      const cm = ctx.agent?.getContextManager?.();
      if (cm) {
        if (num > 0) {
          cm.setThreshold(num);
        } else {
          // Auto mode - reset to model default
          const currentModel = getEffectiveMasterModel("auto") || "gpt-4o";
          const modelLimit = getContextWindowLimit(currentModel);
          cm.setThreshold(modelLimit);
        }
        ctx.addLine({
          type: "system",
          content: `✓ Context window limit set to: ${num > 0 ? `${num} tokens` : "auto (model default)"}\n  ContextManager threshold updated.`,
          timestamp: now,
        });
      } else {
        ctx.addLine({
          type: "system",
          content: `✓ Context window limit set to: ${num > 0 ? `${num} tokens` : "auto (model default)"}`,
          timestamp: now,
        });
      }

      // Update UI context limit display
      if (ctx.setContextLimit) {
        const currentModel = getEffectiveMasterModel("auto") || "gpt-4o";
        ctx.setContextLimit(num > 0 ? num : getContextWindowLimit(currentModel));
      }
    } catch (err: any) {
      ctx.addLine({
        type: "error",
        content: `Failed to save setting: ${err.message}`,
        timestamp: now,
      });
    }
  }
};

// /setting-context-working command
export const settingContextWorkingCommand: SlashCommand = {
  name: "setting-context-working",
  description: "Set the compaction working set in tokens (0 = auto)",
  execute(args, ctx) {
    const val = args.trim();
    const now = Date.now();
    if (!val) {
      const settings = getSettings();
      const effective = ctx.agent?.getContextManager?.()?.getAdaptiveThreshold?.();
      ctx.addLine({
        type: "system",
        content: `Usage: /setting-context-working <number> (0 = auto)\nCurrent value: ${settings.contextWorkingLimit > 0 ? `${settings.contextWorkingLimit} tokens` : "auto"}${effective ? `\nEffective compaction threshold: ${effective.toLocaleString()} tokens` : ""}`,
        timestamp: now,
      });
      return;
    }
    const num = parseInt(val, 10);
    if (isNaN(num) || num < 0) {
      ctx.addLine({
        type: "error",
        content: "Invalid value. Must be a non-negative integer (0 = auto).",
        timestamp: now,
      });
      return;
    }
    try {
      updateSettings({ contextWorkingLimit: num });
      const cm = ctx.agent?.getContextManager?.();
      if (cm) {
        cm.setWorkingLimit(num);
        ctx.addLine({
          type: "system",
          content: `✓ Context working set set to: ${num > 0 ? `${num} tokens` : "auto"}\n  Effective compaction threshold: ${cm.getAdaptiveThreshold().toLocaleString()} tokens.`,
          timestamp: now,
        });
      } else {
        ctx.addLine({
          type: "system",
          content: `✓ Context working set set to: ${num > 0 ? `${num} tokens` : "auto"}`,
          timestamp: now,
        });
      }
    } catch (err: any) {
      ctx.addLine({
        type: "error",
        content: `Failed to save setting: ${err.message}`,
        timestamp: now,
      });
    }
  }
};

// /setting-max-iterations command
export const settingMaxIterationsCommand: SlashCommand = {
  name: "setting-max-iterations",
  description: "Set max agent loop iterations",
  execute(args, ctx) {
    const val = args.trim();
    const now = Date.now();
    if (!val) {
      const current = getSettings().maxIterations;
      ctx.addLine({
        type: "system",
        content: `Usage: /setting-max-iterations <number>\nCurrent value: ${current === 0 ? "0 (unlimited)" : current}`,
        timestamp: now,
      });
      return;
    }
    const num = parseInt(val, 10);
    if (isNaN(num) || num < 0) {
      ctx.addLine({
        type: "error",
        content: "Invalid value. Must be a non-negative integer (0 for unlimited).",
        timestamp: now,
      });
      return;
    }
    try {
      updateSettings({ maxIterations: num });
      ctx.addLine({
        type: "system",
        content: `✓ Max iterations set to: ${num === 0 ? "unlimited" : num}`,
        timestamp: now,
      });
    } catch (err: any) {
      ctx.addLine({
        type: "error",
        content: `Failed to save setting: ${err.message}`,
        timestamp: now,
      });
    }
  }
};

// /setting-procs-limit command
export const settingProcsLimitCommand: SlashCommand = {
  name: "setting-procs-limit",
  description: "Set maximum visible items in active background processes panel",
  execute(args, ctx) {
    const val = args.trim();
    const now = Date.now();
    if (!val) {
      ctx.addLine({
        type: "system",
        content: `Usage: /setting-procs-limit <number>\nCurrent value: ${getSettings().maxProcsVisible}`,
        timestamp: now,
      });
      return;
    }
    const num = parseInt(val, 10);
    if (isNaN(num) || num < 1) {
      ctx.addLine({
        type: "error",
        content: "Invalid value. Must be a positive integer (minimum 1).",
        timestamp: now,
      });
      return;
    }
    try {
      updateSettings({ maxProcsVisible: num });
      ctx.addLine({
        type: "system",
        content: `✓ Processes visible limit set to: ${num}`,
        timestamp: now,
      });
    } catch (err: any) {
      ctx.addLine({
        type: "error",
        content: `Failed to save setting: ${err.message}`,
        timestamp: now,
      });
    }
  }
};

// /setting-force-prompt-tools command
export const settingForcePromptToolsCommand: SlashCommand = {
  name: "setting-force-prompt-tools",
  description: "Force prompt-based (XML) tool calling even if the model/endpoint supports native tools",
  execute(args, ctx) {
    const now = Date.now();
    const val = args.trim();
    if (!val || (val !== "on" && val !== "off")) {
      ctx.addLine({
        type: "error",
        content: "Usage: /setting-force-prompt-tools <on|off>",
        timestamp: now,
      });
      return;
    }
    const force = val === "on";
    try {
      updateSettings({ forcePromptBasedToolCalling: force });
      ctx.addLine({
        type: "system",
        content: `✓ Force prompt-based tool calling set to: ${force ? "ENABLED" : "DISABLED"}`,
        timestamp: now,
      });
    } catch (err: any) {
      ctx.addLine({
        type: "error",
        content: `Failed to save setting: ${err.message}`,
        timestamp: now,
      });
    }
  }
};




// /setting-hide-timeline command
export const settingHideTimelineCommand: SlashCommand = {
  name: "setting-hide-timeline",
  description: "Hide or show the timeline lines connecting conversation turns",
  execute(args, ctx) {
    const now = Date.now();
    const val = args.trim();
    if (!val || (val !== "on" && val !== "off")) {
      ctx.addLine({
        type: "error",
        content: "Usage: /setting-hide-timeline <on|off>",
        timestamp: now,
      });
      return;
    }
    const hide = val === "on";
    try {
      updateSettings({ hideTimeline: hide });
      ctx.addLine({
        type: "system",
        content: `✓ Hide timeline set to: ${hide ? "ENABLED" : "DISABLED"}`,
        timestamp: now,
      });
    } catch (err: any) {
      ctx.addLine({
        type: "error",
        content: `Failed to save setting: ${err.message}`,
        timestamp: now,
      });
    }
  }
};

// /setting-team-coordination command
export const settingTeamCoordinationCommand: SlashCommand = {
  name: "setting-team-coordination",
  description: "Enable or disable the shared team goal/task board (team_* tools)",
  execute(args, ctx) {
    const now = Date.now();
    const val = args.trim().toLowerCase();
    if (!val || (val !== "on" && val !== "off")) {
      const enabled = getSettings().teamCoordination === true;
      ctx.addLine({
        type: "system",
        content:
          "Usage: /setting-team-coordination <on|off>\n" +
          "  on  = register the team_* tools and the TEAM CONTRACT for agents\n" +
          "  off = hide every team_* tool (default)\n" +
          `Current value: ${enabled ? "on" : "off"}\n` +
          "Board: ~/.superagent-r/teams.db",
        timestamp: now,
      });
      return;
    }
    const enabled = val === "on";
    try {
      updateSettings({ teamCoordination: enabled });
      ctx.addLine({
        type: "system",
        content: enabled
          ? "✓ Team coordination enabled. The primary agent can create a team with team_create; subagents receive the shared board."
          : "✓ Team coordination disabled. team_* tools are hidden; existing board data stays in ~/.superagent-r/teams.db.",
        timestamp: now,
      });
    } catch (err: any) {
      ctx.addLine({
        type: "error",
        content: `Failed to save setting: ${err.message}`,
        timestamp: now,
      });
    }
  }
};


export const settingHideMcpActivityCommand: SlashCommand = {
  name: "setting-hide-mcp-activity",
  description: "Hide or show MCP tool-call activity in the chat (events always stay in the journal)",
  execute(args, ctx) {
    const now = Date.now();
    const val = args.trim().toLowerCase();
    if (!val || (val !== "on" && val !== "off")) {
      const hidden = getSettings().hideMcpActivity !== false;
      ctx.addLine({
        type: "system",
        content:
          "Usage: /setting-hide-mcp-activity <on|off>\n" +
          "  on  = keep MCP activity out of the chat (journal only)\n" +
          "  off = print MCP activity in the chat\n" +
          `Current value: ${hidden ? "on (hidden, journal only)" : "off (visible in chat)"}\n` +
          "Journal: ~/.superagent-r/mcp-activity.jsonl",
        timestamp: now,
      });
      return;
    }
    const hide = val === "on";
    try {
      updateSettings({ hideMcpActivity: hide });
      ctx.addLine({
        type: "system",
        content: hide
          ? "✓ MCP activity hidden from chat. Events continue to be saved to ~/.superagent-r/mcp-activity.jsonl"
          : "✓ MCP activity will be shown in the chat again (journal writing continues).",
        timestamp: now,
      });
    } catch (err: any) {
      ctx.addLine({
        type: "error",
        content: `Failed to save setting: ${err.message}`,
        timestamp: now,
      });
    }
  }
};

// /setting-time-context command
export const settingTimeContextCommand: SlashCommand = {
  name: "setting-time-context",
  description: "Inject or remove the per-step time-context block (clock, time zone, elapsed)",
  execute(args, ctx) {
    const now = Date.now();
    const val = args.trim().toLowerCase();
    if (!val || (val !== "on" && val !== "off")) {
      const enabled = getSettings().timeContextEnabled !== false;
      ctx.addLine({
        type: "system",
        content:
          "Usage: /setting-time-context <on|off>\n" +
          "  on  = every step states the current time, the zone and the elapsed time since the previous step\n" +
          "  off = no time block (saves tokens, leaves the model without an authoritative clock)\n" +
          `Current value: ${enabled ? "on" : "off"}`,
        timestamp: now,
      });
      return;
    }
    const enabled = val === "on";
    try {
      updateSettings({ timeContextEnabled: enabled });
      ctx.addLine({
        type: "system",
        content: enabled
          ? "✓ Per-step time context enabled. Each step now carries the current instant, the time zone and the elapsed time since the previous step."
          : "✓ Per-step time context disabled. The model no longer receives a clock and must not state the current time.",
        timestamp: now,
      });
    } catch (err: any) {
      ctx.addLine({
        type: "error",
        content: `Failed to save setting: ${err.message}`,
        timestamp: now,
      });
    }
  }
};

// /setting-remember-auto-recall command
export const settingRememberAutoRecallCommand: SlashCommand = {
  name: "setting-remember-auto-recall",
  description: "Enable or disable automatic project/global remember recall in the primary-agent system prompt",
  execute(args, ctx) {
    const now = Date.now();
    const val = args.trim().toLowerCase();
    if (!val || (val !== "on" && val !== "off")) {
      const enabled = getSettings().rememberAutoRecall !== false;
      ctx.addLine({
        type: "system",
        content:
          "Usage: /setting-remember-auto-recall <on|off>\n" +
          "  on  = relevant project/global remember memories are injected automatically into the system prompt\n" +
          "  off = no automatic recall; remember tools stay available for explicit use\n" +
          `Current value: ${enabled ? "on" : "off"}`,
        timestamp: now,
      });
      return;
    }
    const enabled = val === "on";
    try {
      updateSettings({ rememberAutoRecall: enabled });
      ctx.addLine({
        type: "system",
        content: enabled
          ? "✓ Automatic remember recall enabled. Relevant project/global memories are injected into the primary-agent system prompt."
          : "✓ Automatic remember recall disabled. No memory context is injected automatically; remember tools remain available.",
        timestamp: now,
      });
    } catch (err: any) {
      ctx.addLine({
        type: "error",
        content: `Failed to save setting: ${err.message}`,
        timestamp: now,
      });
    }
  }
};

// /setting-remember-recall-limits command
export const settingRememberRecallLimitsCommand: SlashCommand = {
  name: "setting-remember-recall-limits",
  description: "Set the auto-recall block caps (entries 1-8, chars 200-4200)",
  execute(args, ctx) {
    const now = Date.now();
    const s = getSettings();
    const parts = args.trim().split(/\s+/).filter(Boolean);
    const currentEntries = s.rememberAutoRecallMaxEntries ?? 4;
    const currentChars = s.rememberAutoRecallMaxChars ?? 2400;
    const usage =
      "Usage: /setting-remember-recall-limits <entries 1-8> <chars 200-4200>\n" +
      "  entries = max recalled memories injected per turn (default 4)\n" +
      "  chars   = max characters of the injected block (default 2400; the\n" +
      "            promptContextBudget also caps it at 12% of the token budget)\n" +
      `Current value: entries=${currentEntries} chars=${currentChars}`;
    if (parts.length === 0) {
      ctx.addLine({ type: "system", content: usage, timestamp: now });
      return;
    }
    const entries = Number(parts[0]);
    const chars = parts.length > 1 ? Number(parts[1]) : NaN;
    if (
      !Number.isFinite(entries) ||
      !Number.isFinite(chars) ||
      entries < 1 ||
      entries > 8 ||
      chars < 200 ||
      chars > 4200
    ) {
      ctx.addLine({ type: "error", content: usage, timestamp: now });
      return;
    }
    try {
      updateSettings({
        rememberAutoRecallMaxEntries: Math.floor(entries),
        rememberAutoRecallMaxChars: Math.floor(chars),
      });
      ctx.addLine({
        type: "system",
        content: `✓ Auto-recall caps set to ${Math.floor(entries)} entries / ${Math.floor(chars)} chars. Applies to the next turn.`,
        timestamp: now,
      });
    } catch (err: any) {
      ctx.addLine({
        type: "error",
        content: `Failed to save setting: ${err.message}`,
        timestamp: now,
      });
    }
  }
};

// /setting-remember-auto-summarize command
export const settingRememberAutoSummarizeCommand: SlashCommand = {
  name: "setting-remember-auto-summarize",
  description: "Enable or disable storing non-fallback LLM compaction summaries in remember",
  execute(args, ctx) {
    const now = Date.now();
    const val = args.trim().toLowerCase();
    if (!val || (val !== "on" && val !== "off")) {
      const enabled = getSettings().rememberAutoSummarize !== false;
      ctx.addLine({
        type: "system",
        content:
          "Usage: /setting-remember-auto-summarize <on|off>\n" +
          "  on  = non-fallback LLM compaction summaries are stored as episodic remember memories\n" +
          "  off = compaction summaries stay local to session history only\n" +
          `Current value: ${enabled ? "on" : "off"}`,
        timestamp: now,
      });
      return;
    }
    const enabled = val === "on";
    try {
      updateSettings({ rememberAutoSummarize: enabled });
      ctx.addLine({
        type: "system",
        content: enabled
          ? "✓ Automatic remember summarization enabled. Non-fallback LLM compaction summaries are stored as episodic memories."
          : "✓ Automatic remember summarization disabled. Compaction summaries are no longer persisted to remember.",
        timestamp: now,
      });
    } catch (err: any) {
      ctx.addLine({
        type: "error",
        content: `Failed to save setting: ${err.message}`,
        timestamp: now,
      });
    }
  }
};

// /setting-remember-llm-consolidation command
export const settingRememberLlmConsolidationCommand: SlashCommand = {
  name: "setting-remember-llm-consolidation",
  description: "Use the active Superagent model for remember_consolidate in the active model preset",
  execute(args, ctx) {
    const now = Date.now();
    const val = args.trim().toLowerCase();
    let preset: any = null;
    try {
      preset = getActivePreset<any>("single");
    } catch {}
    const current = preset?.rememberLLMConsolidation !== false;
    if (!val || (val !== "on" && val !== "off")) {
      ctx.addLine({
        type: "system",
        content:
          "Usage: /setting-remember-llm-consolidation <on|off>\n" +
          "  on  = remember_consolidate clusters/distils with the active Superagent model\n" +
          "  off = remember_consolidate uses remember's extractive consolidation\n" +
          `Applies to active model preset: ${preset?.name || preset?.id || "(unknown)"}\n` +
          `Current value: ${current ? "on" : "off"}`,
        timestamp: now,
      });
      return;
    }
    if (!preset || typeof preset !== "object" || !preset.id) {
      ctx.addLine({
        type: "error",
        content: "Failed to save setting: no active model preset found.",
        timestamp: now,
      });
      return;
    }
    const enabled = val === "on";
    try {
      preset.rememberLLMConsolidation = enabled;
      savePreset("single", preset);
      try {
        setCustomPresetRememberLLMConsolidation(String(preset.id || preset.name || ""), enabled);
      } catch {}
      ctx.addLine({
        type: "system",
        content: enabled
          ? `✓ LLM consolidation enabled for model preset "${preset.name || preset.id}". remember_consolidate will use the active Superagent model; extractive fallback remains.`
          : `✓ LLM consolidation disabled for model preset "${preset.name || preset.id}". remember_consolidate will use remember's extractive consolidation.`,
        timestamp: now,
      });
    } catch (err: any) {
      ctx.addLine({
        type: "error",
        content: `Failed to save setting: ${err.message}`,
        timestamp: now,
      });
    }
  }
};

// /setting-max-subagents command
export const settingMaxSubagentsCommand: SlashCommand = {
  name: "setting-max-subagents",
  description: "Set how many subagent rows are listed above the input (1-10)",
  execute(args, ctx) {
    const now = Date.now();
    const val = args.trim();
    const current = getSettings().maxSubagentsVisible ?? 3;
    if (!val) {
      ctx.addLine({
        type: "system",
        content:
          "Usage: /setting-max-subagents <1-10>\n" +
          "  Controls how many subagent rows are visible above the input before the list scrolls.\n" +
          `Current value: ${current}`,
        timestamp: now,
      });
      return;
    }
    const next = Number.parseInt(val, 10);
    if (!Number.isFinite(next) || next < 1 || next > 10) {
      ctx.addLine({
        type: "error",
        content: "Error: value must be an integer between 1 and 10.",
        timestamp: now,
      });
      return;
    }
    try {
      updateSettings({ maxSubagentsVisible: next });
      ctx.addLine({
        type: "system",
        content: `✓ Subagent rows visible: ${next}.`,
        timestamp: now,
      });
    } catch (err: any) {
      ctx.addLine({
        type: "error",
        content: `Failed to save setting: ${err.message}`,
        timestamp: now,
      });
    }
  }
};


// /setting-startup-prompt command
export const settingStartupPromptCommand: SlashCommand = {
  name: "setting-startup-prompt",
  description: "Configure whether to show or skip the startup setup prompt when no providers are configured",
  execute(args, ctx) {
    const now = Date.now();
    const val = args.trim().toLowerCase();
    if (!val) {
      const current = getSettings().skipStartupPrompt;
      ctx.addLine({
        type: "system",
        content: `Usage: /setting-startup-prompt <on|off>\nCurrent value: ${current ? "off (skipped/suppressed)" : "on (will prompt if unconfigured)"}`,
        timestamp: now,
      });
      return;
    }
    if (val !== "on" && val !== "off") {
      ctx.addLine({
        type: "error",
        content: "Invalid value. Must be 'on' (show prompt when unconfigured) or 'off' (skip/suppress prompt).",
        timestamp: now,
      });
      return;
    }
    const skip = val === "off";
    try {
      updateSettings({ skipStartupPrompt: skip });
      ctx.addLine({
        type: "system",
        content: `✓ Startup setup prompt set to: ${skip ? "OFF (skipped/suppressed)" : "ON (enabled)"}`,
        timestamp: now,
      });
    } catch (err: any) {
      ctx.addLine({
        type: "error",
        content: `Failed to save setting: ${err.message}`,
        timestamp: now,
      });
    }
  }
};

// /setting-classifier command
export const settingClassifierCommand: SlashCommand = {
  name: "setting-classifier",
  aliases: ["classifier"],
  description: "Enable, disable, or pre-download the multi-category request classifier model",
  async execute(args, ctx) {
    const now = Date.now();
    const val = args.trim().toLowerCase();
    if (!val) {
      const settings = getSettings();
      ctx.addLine({
        type: "system",
        content: `Usage: /setting-classifier <on|off|warmup>\nCurrent value: ${settings.classifierEnabled !== false ? "on" : "off"}\nConfidence threshold: ${settings.classifierConfidenceThreshold ?? "high"}\nEngine: Senopati System-1 Native ONNX (Author: Rudy Hermawan <hrudy715@gmail.com>)`,
        timestamp: now,
      });
      return;
    }
    if (val === "download" || val === "warmup") {
      ctx.addLine({
        type: "system",
        content: "Warming up local Senopati System-1 ONNX classifier (by Rudy Hermawan)...",
        timestamp: now,
      });
      try {
        const { warmUpClassifier, isLocalClassifierLoaded } = await import("../requestClassifier.js");
        await warmUpClassifier();
        const loaded = isLocalClassifierLoaded();
        ctx.addLine({
          type: "system",
          content: `✓ Senopati System-1 ONNX classifier ready! Status: ${loaded ? "LOADED (In Memory)" : "STANDBY (Local ONNX)"}\nAuthor: Rudy Hermawan (hrudy715@gmail.com)`,
          timestamp: Date.now(),
        });
      } catch (err: any) {
        ctx.addLine({
          type: "error",
          content: `Failed to warm up Senopati classifier: ${err.message}`,
          timestamp: Date.now(),
        });
      }
      return;
    }
    if (val !== "on" && val !== "off") {
      ctx.addLine({
        type: "error",
        content: "Invalid value. Must be 'on', 'off', or 'download'.",
        timestamp: now,
      });
      return;
    }
    const enable = val === "on";
    try {
      updateSettings({ classifierEnabled: enable });
      ctx.addLine({
        type: "system",
        content: `✓ Request classifier set to: ${enable ? "ENABLED" : "DISABLED"}`,
        timestamp: now,
      });
    } catch (err: any) {
      ctx.addLine({
        type: "error",
        content: `Failed to save setting: ${err.message}`,
        timestamp: now,
      });
    }
  }
};

// /setting-classifier-threshold command
export const settingClassifierThresholdCommand: SlashCommand = {
  name: "setting-classifier-threshold",
  aliases: ["classifier-threshold"],
  description: "Set the minimum heuristic confidence level to skip LLM classification (high|medium|low)",
  execute(args, ctx) {
    const now = Date.now();
    const val = args.trim().toLowerCase();
    if (!val) {
      ctx.addLine({
        type: "system",
        content: `Usage: /setting-classifier-threshold <high|medium|low>\nCurrent value: ${getSettings().classifierConfidenceThreshold ?? "high"}\n\n- high: Only skip LLM when heuristic is very confident (most LLM calls, highest accuracy)\n- medium: Skip LLM for medium+ confidence (balanced)\n- low: Skip LLM for any heuristic match (fewest LLM calls, fastest but less accurate)`,
        timestamp: now,
      });
      return;
    }
    if (val !== "high" && val !== "medium" && val !== "low") {
      ctx.addLine({
        type: "error",
        content: "Invalid value. Must be 'high', 'medium', or 'low'.",
        timestamp: now,
      });
      return;
    }
    try {
      updateSettings({ classifierConfidenceThreshold: val as any });
      ctx.addLine({
        type: "system",
        content: `✓ Classifier confidence threshold set to: ${val}`,
        timestamp: now,
      });
    } catch (err: any) {
      ctx.addLine({
        type: "error",
        content: `Failed to save setting: ${err.message}`,
        timestamp: now,
      });
    }
  }
};

// /setting-advisor command
export const settingAdvisorCommand: SlashCommand = {
  name: "setting-advisor",
  aliases: ["advisor"],
  description: "Configure the Real-Time Execution Advisor (on/off, thresholds, features)",
  execute(args, ctx) {
    const now = Date.now();
    const val = args.trim();

    // No args → show current status of all advisor settings
    if (!val) {
      const s = getSettings();
      ctx.addLine({
        type: "system",
        content: [
          "Advisor settings:",
          `  enabled   : ${s.enableAdvisor !== false ? "on" : "off"}`,
          `  warn      : ${s.advisorWarningThreshold ?? 3}   (same-call repeat count before warn)`,
          `  pause     : ${s.advisorPauseThreshold ?? 5}   (same-call repeat count before pause)`,
          `  error     : ${s.advisorErrorThreshold ?? 5}   (consecutive error count before warn)`,
          `  adaptive  : ${s.advisorAdaptiveScaling !== false ? "on" : "off"}   (scale thresholds for benign tools)`,
          `  pattern   : ${s.advisorPatternMemory !== false ? "on" : "off"}   (warn on historically failing patterns)`,
          `  window    : ${s.advisorReadRepeatWindow ?? 4}   (telemetry window; repeated reads are never enforced)`,
          "",
          "Usage: /setting-advisor <on|off|warn=N|pause=N|error=N|window=N|adaptive=on/off|pattern=on/off|metrics|reset|audit|standard>",
        ].join("\n"),
        timestamp: now,
      });
      return;
    }

    // metrics
    if (val === "metrics" || val === "stats") {
      const m = getAdvisorMetrics();
      const reasonsList = Object.entries(m.reasonsCount)
        .map(([k, v]) => `    ${k}: ${v}`)
        .join("\n") || "    (none)";
      const toolsList = m.topLoopTools
        .map(t => `    ${t.tool}: ${t.count}`)
        .join("\n") || "    (none)";
      ctx.addLine({
        type: "system",
        content: [
          "Advisor Execution Metrics:",
          `  Total Events   : ${m.totalEvents}`,
          `  Total Warnings : ${m.totalWarnings}`,
          `  Total Pauses   : ${m.totalPauses}`,
          `  Telemetry      : ${m.totalTelemetry}   (soft signals; never shown to the model)`,
          `  Repeat Warns   : ${m.repeatedWarnings}   (same warning earned again on a later step)`,
          "  Warning Breakdown:",
          reasonsList,
          "  Top Repeated Tools:",
          toolsList,
        ].join("\n"),
        timestamp: now,
      });
      return;
    }

    // reset
    if (val === "reset" || val === "clear") {
      clearAdvisorEvents();
      if (ctx.agent?.advisor) {
        ctx.agent.advisor.reset();
      }
      ctx.addLine({
        type: "system",
        content: "✓ Advisor event logs, pattern memory, and agent execution states cleared.",
        timestamp: now,
      });
      return;
    }

    // mode presets (audit, standard, lenient)
    if (val === "audit" || val === "mode audit") {
      try {
        updateSettings({
          advisorWarningThreshold: 5,
          advisorPauseThreshold: 8,
          advisorErrorThreshold: 6,
          advisorAdaptiveScaling: true,
          enableAdvisor: true,
        });
        ctx.addLine({
          type: "system",
          content: "✓ Advisor configured for Browser/Audit Mode: warn=5, pause=8, adaptive=on (optimal for Chrome testing and web exploration).",
          timestamp: now,
        });
      } catch (err: any) {
        ctx.addLine({ type: "error", content: `Failed to apply audit mode: ${err.message}`, timestamp: now });
      }
      return;
    }

    if (val === "standard" || val === "mode standard") {
      try {
        updateSettings({
          advisorWarningThreshold: 3,
          advisorPauseThreshold: 5,
          advisorErrorThreshold: 5,
          advisorAdaptiveScaling: true,
          enableAdvisor: true,
        });
        ctx.addLine({
          type: "system",
          content: "✓ Advisor reset to Standard Mode: warn=3, pause=5, adaptive=on.",
          timestamp: now,
        });
      } catch (err: any) {
        ctx.addLine({ type: "error", content: `Failed to apply standard mode: ${err.message}`, timestamp: now });
      }
      return;
    }

    // on / off
    if (val === "on" || val === "off") {
      try {
        updateSettings({ enableAdvisor: val === "on" });
        ctx.addLine({
          type: "system",
          content: `✓ Advisor set to: ${val === "on" ? "ENABLED" : "DISABLED"}`,
          timestamp: now,
        });
      } catch (err: any) {
        ctx.addLine({ type: "error", content: `Failed to save: ${err.message}`, timestamp: now });
      }
      return;
    }

    // key=value sub-commands
    const match = val.match(/^(warn|pause|error|window|adaptive|pattern)=(.+)$/i);
    if (!match) {
      ctx.addLine({
        type: "error",
        content: `Unknown option "${val}". Use: on | off | warn=N | pause=N | error=N | window=N | adaptive=on/off | pattern=on/off | metrics | reset | audit | standard`,
        timestamp: now,
      });
      return;
    }

    const [, key, rawValue] = match;

    // Numeric threshold keys
    if (key === "warn" || key === "pause" || key === "error" || key === "window") {
      const n = parseInt(rawValue, 10);
      const isWindow = key === "window";
      const minValue = isWindow ? 2 : 1;
      const maxValue = isWindow ? 50 : 100;
      if (isNaN(n) || n < minValue || n > maxValue) {
        ctx.addLine({ type: "error", content: `Invalid value "${rawValue}" — must be an integer between ${minValue} and ${maxValue}.`, timestamp: now });
        return;
      }
      const settingKey =
        key === "warn"   ? "advisorWarningThreshold" :
        key === "pause"  ? "advisorPauseThreshold" :
        key === "window" ? "advisorReadRepeatWindow" :
                           "advisorErrorThreshold";
      try {
        updateSettings({ [settingKey]: n });
        ctx.addLine({
          type: "system",
          content: isWindow
            ? `✓ Advisor read repeat window set to: ${n} steps (a repeated read older than this is forgotten)`
            : `✓ Advisor ${key} threshold set to: ${n}`,
          timestamp: now,
        });
      } catch (err: any) {
        ctx.addLine({ type: "error", content: `Failed to save: ${err.message}`, timestamp: now });
      }
      return;
    }

    // Boolean feature flags
    if (key === "adaptive" || key === "pattern") {
      if (rawValue !== "on" && rawValue !== "off") {
        ctx.addLine({ type: "error", content: `Invalid value "${rawValue}" — must be on or off.`, timestamp: now });
        return;
      }
      const enabled = rawValue === "on";
      const settingKey = key === "adaptive" ? "advisorAdaptiveScaling" : "advisorPatternMemory";
      try {
        updateSettings({ [settingKey]: enabled });
        ctx.addLine({
          type: "system",
          content: `✓ Advisor ${key} set to: ${enabled ? "ENABLED" : "DISABLED"}`,
          timestamp: now,
        });
      } catch (err: any) {
        ctx.addLine({ type: "error", content: `Failed to save: ${err.message}`, timestamp: now });
      }
      return;
    }
  }
};

registry.register(settingsCommand);
registry.register(settingConcurrencyCommand);
registry.register(settingRpmCommand);
registry.register(settingCapacityCommand);
registry.register(settingStreamingCommand);
registry.register(settingContextLimitCommand);
registry.register(settingContextWorkingCommand);
registry.register(settingMaxIterationsCommand);
registry.register(settingProcsLimitCommand);
registry.register(settingForcePromptToolsCommand);
registry.register(settingHideTimelineCommand);
registry.register(settingHideMcpActivityCommand);
registry.register(settingTimeContextCommand);
registry.register(settingRememberAutoRecallCommand);
registry.register(settingRememberRecallLimitsCommand);
registry.register(settingRememberAutoSummarizeCommand);
registry.register(settingRememberLlmConsolidationCommand);
registry.register(settingTeamCoordinationCommand);
registry.register(settingMaxSubagentsCommand);
registry.register(settingStartupPromptCommand);
registry.register(settingClassifierCommand);
registry.register(settingClassifierThresholdCommand);
registry.register(settingAdvisorCommand);
