import type { Agent } from "../agent.js";
import { getEffectiveMasterModel, getActiveProviderName } from "../config.js";

export interface ChatLine {
  type: "user" | "assistant" | "system" | "error" | "tool_start" | "tool_end";
  content: string;
  timestamp: number;
  reasoning?: string;
  /**
   * Render this line in a dimmed tone. Used for low-signal background notices
   * (e.g. auto-checkpoint confirmations) that should recede behind real output.
   */
  dim?: boolean;
  /** Nested child lines (e.g. tool_start/tool_end grouped under the parent assistant response) */
  children?: ChatLine[];
  /**
   * Merged result from tool_end — patched onto the tool_start child after the tool completes.
   * When present, the tool_start is rendered as a single merged row showing both input and output.
   */
  mergedResult?: {
    isError: boolean;
    content: string;
    description: string;
  };
}

export interface SlashCommandContext {
  addLine: (line: ChatLine) => void;
  exit: () => void;
  agent: Agent | null;
  /** Open the interactive subagent transcript view for a worker id. */
  onOpenSubagent?: (id: string) => void;
  clearLines?: () => void;
  /** Reset footer token/step counters for a fresh session (used by /new). */
  resetFooterStats?: () => void;
  setContextLimit?: (limit: number) => void;
  setActiveModel?: (model: string) => void;
  /** Persist a /mode parallel|solo toggle before an Agent exists (applied on Agent creation). */
  setPreferParallelOverride?: (val: boolean) => void;
  setActiveWizard?: (val: { type: "login" | "model" | "permission" | "question" | "resume" | "goal" | "checkpoint" | "skills" | "workspace"; step: number; data: Record<string, string> } | null) => void;
  setWizardOptions?: (options: string[]) => void;
  setWizardSelectedIndex?: (index: number) => void;
  setCheckpointsList?: (list: any[]) => void;
  resumeSession?: () => Promise<void>;
  resumeFromPath?: (filePath: string) => Promise<void>;
  setGoalMode?: (val: { goal: string; startedAt: number } | null) => void;
  setIsProcessing?: (val: boolean) => void;
  /** Clear the arrow-key input history log (used by /new and /clear) */
  setInputHistory?: (history: string[]) => void;
  setLines?: (fn: (prev: ChatLine[]) => ChatLine[]) => void;
  runInteractiveProcess?: (command: string, cwd: string, env?: Record<string, string | undefined>, onData?: (chunk: string) => void) => Promise<number | { exitCode: number; output?: string }>;
  attachImage?: (filePath: string) => Promise<void>;
  pasteImage?: () => Promise<void>;
  setActiveDevHook?: (name: string | null) => void;
  setWorkingDirectory?: (path: string) => void;
  setSessionId?: (id: string) => void;
  onSessionPath?: (filePath: string) => void;
  handleSubmit?: (value: string) => void;
}

export interface SlashCommand {
  name: string;
  aliases?: string[];
  description: string;
  execute(args: string, ctx: SlashCommandContext): Promise<void> | void;
}

export function getProviderLabel(): string {
  // Surface the missing-credential case explicitly rather than displaying "openai" as a fake fallback.
  return getActiveProviderName() ?? "(no provider — /login)";
}

export function getDefaultModel(): string {
  return getEffectiveMasterModel("auto") || "gpt-4o";
}

export function formatPresetValue(preset: any): string {
  if (!preset) return "";
  if (typeof preset === "string") {
    return preset;
  }
  if (Array.isArray(preset)) {
    return `[ ${preset.map(p => formatPresetValue(p)).join(" ; ")} ]`;
  }
  if (typeof preset === "object" && preset !== null) {
    const parts: string[] = [];
    if (preset.command) {
      parts.push(`cmd: "${preset.command}"`);
    }
    if (preset.description) {
      parts.push(`desc: "${preset.description}"`);
    }
    if (preset.cwd) {
      parts.push(`cwd: "${preset.cwd}"`);
    }
    if (preset.background) {
      parts.push("bg: true");
    }
    if (preset.env && Object.keys(preset.env).length > 0) {
      parts.push(`env: ${JSON.stringify(preset.env)}`);
    }
    return `{ ${parts.join(", ")} }`;
  }
  return JSON.stringify(preset);
}

export function getPresetLabel(key: string, val: any): string {
  if (val && typeof val === "object" && val.name) {
    return val.name;
  }
  return key;
}

export function findPreset(presets: Record<string, any>, nameOrKey: string): { key: string; value: any } | null {
  if (presets[nameOrKey] !== undefined) {
    return { key: nameOrKey, value: presets[nameOrKey] };
  }
  const lowerName = nameOrKey.toLowerCase();
  for (const k of Object.keys(presets)) {
    if (k.toLowerCase() === lowerName) {
      return { key: k, value: presets[k] };
    }
    const val = presets[k];
    if (val && typeof val === "object" && val.name && String(val.name).toLowerCase() === lowerName) {
      return { key: k, value: val };
    }
  }
  return null;
}
