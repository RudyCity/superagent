/**
 * ModeRouter.ts — initial operational mode determination by the main agent.
 *
 * The main agent (the agent's own tier model, via `agent.getModel()`) decides
 * the initial mode for a turn in RequestProcessor, before the agent loop
 * starts. This replaces the previous two-step chain:
 *   1. a separate `subagent`-tier classifier (`classifyRequest`), and
 *   2. a category->mode mapping with plan/review regexes in ContextBuilder.
 *
 * Priority:
 *   1. Manual override (`agent.activeModeOverride`, via /mode, "ganti mode",
 *      or the switch_mode tool) — always wins, no model call.
 *   2. Main-agent model call — one small prompt, one mode word back.
 *   3. Heuristic fallback (the old category->mode mapping) — only when the
 *      model call is skipped, fails, or returns an unparseable answer.
 */
import { generateText } from "ai";
import { hasExplicitDestructiveIntent, inferAssistantDomain } from "../assistantRouting.js";
import type { ClassificationResult, RequestCategory } from "../requestClassifier.js";

export type AgentMode =
  | "ask"
  | "assist"
  | "research"
  | "implement"
  | "debug"
  | "review"
  | "plan";

export const AGENT_MODES: readonly AgentMode[] = [
  "ask",
  "assist",
  "research",
  "implement",
  "debug",
  "review",
  "plan",
];

export interface ModeDecision {
  mode: AgentMode;
  source: "override" | "model" | "heuristic";
  reason: string;
  /** Legacy category derived from the mode, so toolset filtering/FastPath keep working. */
  category: RequestCategory;
  classificationTokens: number;
  isDestructive: boolean;
  domain?: ClassificationResult["domain"];
}

/** Minimal agent surface ModeRouter needs (satisfied by the real Agent). */
export interface ModeRouterAgent {
  activeModeOverride?: string;
  getModel?: () => any;
  getModelForTier?: (tier: string) => any;
}

export type ModeGenerateFn = (prompt: string) => Promise<{
  text: string;
  promptTokens?: number;
  completionTokens?: number;
}>;

const MODE_PROMPT = `# ROLE
You are the main agent about to handle a user request. Choose the single operational mode that best fits this request.

# MODES
- ask: answer a question or conversation directly; inspect/search only when evidence is needed; no edits or mutating commands.
- assist: general writing, creative, productivity, or documentation task (not software engineering).
- research: explore/read/search the codebase or web, cite evidence, no mutations.
- implement: make authorized code or file changes and validate them.
- debug: investigate a bug/error, find the root cause, apply the smallest safe fix.
- review: review code/changes with severity and file:line evidence; edit only if asked.
- plan: produce a concrete plan first (goal, constraints, affected files/interfaces, steps, verification); do not modify files yet.

# OUTPUT REQUIREMENT
Reply with ONLY a JSON object: {"mode":"<mode>","reason":"<short reason, max 120 chars>"}.`;

/** Extract the first valid mode word from a model response, or null. */
function parseModeWord(text: string): AgentMode | null {
  const match = text.toLowerCase().match(/\b(ask|assist|research|implement|debug|review|plan)\b/);
  return match ? (match[1] as AgentMode) : null;
}

/**
 * Parse a model response into a mode decision. Accepts the structured JSON
 * form {"mode":"debug","reason":"..."} (optionally code-fenced) and falls
 * back to the legacy single-mode-word form for robustness.
 */
export function parseModeDecision(text: string): { mode: AgentMode; reason: string } | null {
  const cleaned = text.replace(/```(?:json)?/gi, "").trim();
  const jsonMatch = cleaned.match(/\{[\s\S]*?\}/);
  if (jsonMatch) {
    try {
      const parsed = JSON.parse(jsonMatch[0]);
      const rawMode = typeof parsed?.mode === "string" ? parsed.mode.toLowerCase() : "";
      if ((AGENT_MODES as readonly string[]).includes(rawMode)) {
        const reason = typeof parsed.reason === "string" ? parsed.reason.trim().slice(0, 200) : "";
        return { mode: rawMode as AgentMode, reason };
      }
    } catch {}
  }
  const mode = parseModeWord(text);
  return mode ? { mode, reason: "" } : null;
}

/** Extract the mode from a model response (JSON or plain word), or null. */
export function parseModeResponse(text: string): AgentMode | null {
  return parseModeDecision(text)?.mode ?? null;
}

/**
 * Legacy category->mode mapping, kept ONLY as fallback when the main-agent
 * model call is unavailable. Mirrors the old ContextBuilder mapping,
 * including the plan/review regex overrides.
 */
export function heuristicMode(text: string, heuristic: ClassificationResult): AgentMode {
  const domain = heuristic.domain || inferAssistantDomain(text)?.domain;
  let mode: AgentMode = "implement";
  if (domain === "writing" || domain === "creative" || domain === "productivity") {
    mode = "assist";
  } else if (heuristic.category === "conversation" || heuristic.category === "question") {
    mode = "ask";
  } else if (heuristic.category === "research") {
    mode = "research";
  } else if (heuristic.category === "debug") {
    mode = "debug";
  } else if (heuristic.category === "complex_task") {
    mode = /plan|design|architecture/i.test(text) ? "plan" : "implement";
  } else if (heuristic.category === "simple_edit" || heuristic.category === "command") {
    mode = "implement";
  }
  if (/review|audit|diff\b/i.test(text)) {
    mode = "review";
  }
  return mode;
}

/** Derive the legacy request category for a mode (toolset/FastPath compatibility). */
export function categoryForMode(mode: AgentMode, heuristic: ClassificationResult): RequestCategory {
  switch (mode) {
    case "ask":
      // Preserve the conversation fast-path for greetings/small talk.
      return heuristic.category === "conversation" ? "conversation" : "question";
    case "research":
      return "research";
    case "debug":
      return "debug";
    case "assist":
      return heuristic.category === "question" || heuristic.category === "command" || heuristic.category === "conversation"
        ? heuristic.category
        : "question";
    case "plan":
    case "review":
      return "complex_task";
    case "implement":
      return heuristic.category === "simple_edit" || heuristic.category === "command" || heuristic.category === "complex_task"
        ? heuristic.category
        : "complex_task";
  }
}

function heuristicDecision(text: string, heuristic: ClassificationResult, reasonOverride?: string): ModeDecision {
  const mode = heuristicMode(text, heuristic);
  return {
    mode,
    source: "heuristic",
    reason: reasonOverride ?? `Heuristic fallback selected mode '${mode}' (category=${heuristic.category})`,
    category: categoryForMode(mode, heuristic),
    classificationTokens: 0,
    isDestructive: hasExplicitDestructiveIntent(text),
    domain: heuristic.domain || inferAssistantDomain(text)?.domain,
  };
}

/**
 * Determine the initial mode for a turn. Manual override wins without a
 * model call; otherwise the main agent's own model decides, with the
 * heuristic mapping as fallback.
 */
export async function determineInitialMode(
  agent: ModeRouterAgent,
  text: string,
  heuristic: ClassificationResult,
  options?: { skipModel?: boolean; generate?: ModeGenerateFn; modelTier?: string; forceModel?: boolean }
): Promise<ModeDecision> {
  if (agent.activeModeOverride) {
    const mode = agent.activeModeOverride as AgentMode;
    return {
      mode,
      source: "override",
      reason: `Manual mode override '${mode}'`,
      category: categoryForMode(mode, heuristic),
      classificationTokens: 0,
      isDestructive: hasExplicitDestructiveIntent(text),
      domain: heuristic.domain,
    };
  }

  // Clear-cut cases (high-confidence conversation/question) never need a
  // model call: the heuristic mode is already unambiguous.
  if (
    (heuristic.category === "conversation" || heuristic.category === "question") &&
    heuristic.confidence === "high"
  ) {
    return heuristicDecision(text, heuristic, `Skipped model call: heuristic ${heuristic.category} with high confidence`);
  }

  // In tests without an injected generator, never touch the network:
  // the heuristic fallback keeps classification deterministic.
  // MODE_ROUTER_FORCE_MODEL=1 (integration tests) opts back into the model.
  const skipModel =
    options?.skipModel ||
    (!options?.forceModel && !options?.generate && !!process.env.VITEST && !process.env.MODE_ROUTER_FORCE_MODEL);
  if (!skipModel) {
    try {
      const generate: ModeGenerateFn = options?.generate || (async (prompt: string) => {
        const model = options?.modelTier ? agent.getModelForTier?.(options.modelTier) : agent.getModel?.();
        if (!model) throw new Error("Main agent model unavailable for mode determination");
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 8000);
        try {
          const response = await generateText({ model, prompt, abortSignal: controller.signal, maxTokens: 64 });
          return {
            text: response.text,
            promptTokens: response.usage?.promptTokens || 0,
            completionTokens: response.usage?.completionTokens || 0,
          };
        } finally {
          clearTimeout(timer);
        }
      });
      const result = await generate(`${MODE_PROMPT}\n\n# USER REQUEST\n"${text}"`);
      const parsed = parseModeDecision(result.text || "");
      if (parsed) {
        const mode = parsed.mode;
        return {
          mode,
          source: "model",
          reason: parsed.reason ? `Main agent selected mode '${mode}': ${parsed.reason}` : `Main agent selected mode '${mode}'`,
          category: categoryForMode(mode, heuristic),
          classificationTokens: (result.promptTokens || 0) + (result.completionTokens || 0),
          isDestructive: hasExplicitDestructiveIntent(text),
          domain: heuristic.domain || inferAssistantDomain(text)?.domain,
        };
      }
    } catch {
      // Fall through to the heuristic fallback below.
    }
  }

  return heuristicDecision(text, heuristic);
}
