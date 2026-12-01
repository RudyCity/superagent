import { registry } from "./registry.js";
import { SlashCommand } from "./types.js";
import { getSettings, updateSettings } from "../config.js";

export const FASTPATH_RULES_MIN = 0;
export const FASTPATH_RULES_MAX = 300;

/** Parses the `/setting-fastpath-rules` argument; `null` means reject. */
export function parseFastPathRulesLines(raw: string): number | null {
  const value = raw.trim();
  if (!/^\d+$/.test(value)) return null;
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed < FASTPATH_RULES_MIN || parsed > FASTPATH_RULES_MAX) {
    return null;
  }
  return parsed;
}

export const settingFastPathRulesCommand: SlashCommand = {
  name: "setting-fastpath-rules",
  aliases: ["setting-guidelines-rules"],
  description:
    "Cap the project-rules digest injected on the conversational fast path (0-300 lines; 0 disables)",
  execute(args, ctx) {
    const now = Date.now();
    const current = getSettings().guidelines?.fastPathRulesLines ?? 40;

    if (!args.trim()) {
      ctx.addLine({
        type: "system",
        content: [
          "Usage: /setting-fastpath-rules <0-300>",
          `Current value: ${current}${current === 0 ? " (digest disabled)" : ` lines${current === 1 ? "" : "s"}`}`,
          "",
          "Conversational replies bypass the full agent loop. That fast path receives a condensed",
          "digest of .agents/AGENTS.md plus the headings of the mandatory skills, capped at this",
          "many lines so the first reply stays cheap.",
          "0 disables the digest; the full loop always injects the complete rules.",
        ].join("\n"),
        timestamp: now,
      });
      return;
    }

    const parsed = parseFastPathRulesLines(args);
    if (parsed === null) {
      ctx.addLine({
        type: "error",
        content: `Invalid value "${args.trim()}". Use an integer between ${FASTPATH_RULES_MIN} and ${FASTPATH_RULES_MAX}.`,
        timestamp: now,
      });
      return;
    }

    try {
      updateSettings({ guidelines: { fastPathRulesLines: parsed } });
      ctx.addLine({
        type: "system",
        content:
          parsed === 0
            ? "✓ Fast-path rules digest disabled. The full loop still injects the complete .agents/AGENTS.md."
            : `✓ Fast-path rules digest capped at ${parsed} line${parsed === 1 ? "" : "s"}.`,
        timestamp: now,
      });
    } catch (err: any) {
      ctx.addLine({
        type: "error",
        content: `Failed to save setting: ${err.message}`,
        timestamp: now,
      });
    }
  },
};

registry.register(settingFastPathRulesCommand);
