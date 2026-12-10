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

export type PreferParallelReason =
  | "user-negated"
  | "explicit-request"
  | "complex-task"
  | "complex-keyword"
  | "long-multi-step"
  | "model-decision"
  | "none";

export interface ModeDecision {
  mode: AgentMode;
  source: "override" | "model" | "heuristic";
  reason: string;
  /** Legacy category derived from the mode, so toolset filtering/FastPath keep working. */
  category: RequestCategory;
  classificationTokens: number;
  isDestructive: boolean;
  /** True when the task should be split into parallel subagent/team work instead of solo sequential execution. */
  preferParallel: boolean;
  /** Deterministic reason behind preferParallel (see inferPreferParallelDetailed). */
  preferParallelReason: PreferParallelReason;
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

# PARALLEL WORK
Set "preferParallel":true when the request can be split into independent subtasks that subagents can run concurrently (broad research + implementation + review/test, multiple files/modules, or multi-step work); set false for trivial single-file or single-step tasks and for ask/assist.

# OUTPUT REQUIREMENT
Reply with ONLY a JSON object: {"mode":"<mode>","preferParallel":<true|false>,"reason":"<short reason, max 120 chars>"}.`;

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
export function parseModeDecision(text: string): { mode: AgentMode; reason: string; preferParallel: boolean; preferParallelExplicit?: boolean } | null {
  const cleaned = text.replace(/```(?:json)?/gi, "").trim();
  const jsonMatch = cleaned.match(/\{[\s\S]*?\}/);
  if (jsonMatch) {
    try {
      const parsed = JSON.parse(jsonMatch[0]);
      const rawMode = typeof parsed?.mode === "string" ? parsed.mode.toLowerCase() : "";
      if ((AGENT_MODES as readonly string[]).includes(rawMode)) {
        const reason = typeof parsed.reason === "string" ? parsed.reason.trim().slice(0, 200) : "";
        const preferParallelExplicit = Object.prototype.hasOwnProperty.call(parsed, "preferParallel");
        const preferParallel = parsed?.preferParallel === true;
        return { mode: rawMode as AgentMode, reason, preferParallel, preferParallelExplicit };
      }
    } catch {}
  }
  const mode = parseModeWord(text);
  return mode ? { mode, reason: "", preferParallel: false, preferParallelExplicit: false } : null;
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

/**
 * True when the user explicitly negates delegation or asks to work solo.
 * The negation must bind to a delegation noun within a short filler
 * window, so "jangan loop, pakai tim paralel" and "jangan lupa pakai
 * subagent" are NOT negations: "loop"/"lupa" are not filler words.
 */
const USER_NEGATED_PARALLEL_RE =
  /\b(?:jangan|tidak|tak|bukan|no|not|never|without|tanpa|don't|dont|do\s+not|doesn't|does\s+not|cannot|can\s+not)\b(?:\s+(?:pakai|memakai|gunakan|menggunakan|dengan|use|using|any|the|a|an|to|for|usah|perlu|need|needs|please|tolong|pernah|just|bantuan|help|assistance))*\s+(?:sub-?agents?(?:nya)?|sub\s+agen(?:nya)?|delegasi(?:nya)?|delegasikan|delegation|delegates?|delegating|multi-agents?|parallel\s+teams?|tim\s+paralel|tim\s+kerja|teamwork|parallel|paralel|tim(?:nya)?|teams?)\b/i;

const USER_SOLO_REQUEST_RE =
  /\b(?:do\s+it\s+yourself|by\s+yourself|on\s+your\s+own|handle\s+it\s+yourself|do\s+it\s+alone|just\s+solo|work\s+solo|go\s+solo|sendirian|solo\s+(?:saja|aja|please)|sendiri\s+(?:saja|aja))\b|\b(?:kerjakan|selesaikan|erjakan|tangani|work|do|handle)\s+(?:sendiri|solo|alone)\b/i;

export function hasUserNegatedParallel(text: string): boolean {
  return USER_NEGATED_PARALLEL_RE.test(text) || USER_SOLO_REQUEST_RE.test(text);
}

/** Broad-scope wording (whole codebase/project, all modules, end-to-end audit). */
const BROAD_SCOPE_RE =
  /\b(?:audit\s+semua|cek\s+semua|cek\s+seluruh|audit\s+seluruh|review\s+seluruh|review\s+semua|periksa\s+seluruh|seluruh\s+(?:proyek|project|codebase|modul|module|files?|aplikasi|repo|repository)|semua\s+(?:modul|module|files?|proyek|project|codebase)|across\s+(?:all\s+)?(?:modules?|files?|areas?|the\s+codebase|the\s+project)|whole\s+(?:codebase|project|repo|repository)|end-to-end\s+(?:audit|review|check|pemeriksaan))\b/i;

/** Broad-scope signals that make a debug request multi-area instead of a single bug. */
const DEBUG_BROAD_SCOPE_RE =
  /\b(?:multiple|several|banyak|beberapa|berbagai)\s+(?:errors?|bugs?|issues?|failures?|kesalahan|masalah|kegagalan)\b|\b(?:errors?|bugs?|issues?|failures?)\s+(?:di|in|across)\s+(?:banyak|beberapa|multiple|several|semua|all|berbagai)\b|\bacross\s+(?:modules?|areas?|files?|services?|the\s+codebase|multiple|several|banyak|beberapa|semua|all)\b|\b(?:flaky|intermittent)\b[^.]{0,40}\b(?:across|multiple|several|banyak|beberapa|semua|berbagai|modules?|areas?|services?)\b|\bsemua\s+(?:modul|module|files?|areas?|bagian)\b/i;

function hasDebugBroadScope(text: string): boolean {
  return DEBUG_BROAD_SCOPE_RE.test(text) || BROAD_SCOPE_RE.test(text);
}

/**
 * Deterministic floor for parallel/team execution: true when the request is
 * decomposable into independent subtasks (complex_task, long multi-step
 * request, complex keywords, or an explicit team/parallel ask). User
 * negation wins before every other rule. The model router may only add to
 * this signal, except that an explicit model false may soften a pure
 * long-multi-step floor (see determineInitialMode). Trivial single-file
 * or single-step tasks (simple_edit/command, short ask/assist) stay solo.
 * A single specific debug bug stays solo even when long, unless
 * broad-scope signals show the problem spans multiple areas.
 */
export function inferPreferParallelDetailed(
  text: string,
  heuristic: ClassificationResult,
  mode: AgentMode
): { preferParallel: boolean; reason: PreferParallelReason } {
  if (hasUserNegatedParallel(text)) return { preferParallel: false, reason: "user-negated" };
  if (mode === "ask" || mode === "assist") return { preferParallel: false, reason: "none" };
  if (/\b(parallel|paralel|subagent|multi-agent|teamwork|concurrent|simultaneously|serentak|bersama-sama)\b/i.test(text)) {
    return { preferParallel: true, reason: "explicit-request" };
  }
  if (/\b(tim|team)\b/i.test(text) && /\b(kerja|work|kerjakan|bangun|build|implement|buat|review|audit|riset|research)\b/i.test(text)) {
    return { preferParallel: true, reason: "explicit-request" };
  }
  if (heuristic.category === "complex_task") return { preferParallel: true, reason: "complex-task" };
  if ((mode === "research" || mode === "review" || mode === "implement") && BROAD_SCOPE_RE.test(text)) {
    return { preferParallel: true, reason: "complex-keyword" };
  }
  const wordCount = text.trim().split(/\s+/).filter(Boolean).length;
  const complexKeyword = /refactor|rewrite|redesign|architecture|arsitektur|design|desain|feature|fitur|migration|migrasi|oauth|database|schema|skema|multi-file|multi file|end-to-end|full-stack|seluruh codebase|across the codebase/i.test(text);
  const debugBroad = mode === "debug" && hasDebugBroadScope(text);
  if (complexKeyword) {
    if (mode === "implement" || mode === "plan") return { preferParallel: true, reason: "complex-keyword" };
    if (mode === "debug" && debugBroad) return { preferParallel: true, reason: "complex-keyword" };
    if (mode === "research" && /seluruh|across|banyak|multi/i.test(text)) return { preferParallel: true, reason: "complex-keyword" };
  }
  if (mode === "debug" && debugBroad) return { preferParallel: true, reason: "complex-keyword" };
  if (wordCount > 25 && (mode === "implement" || mode === "research" || mode === "review" || mode === "plan")) {
    return { preferParallel: true, reason: "long-multi-step" };
  }
  if (wordCount > 25 && mode === "debug" && debugBroad) return { preferParallel: true, reason: "long-multi-step" };
  return { preferParallel: false, reason: "none" };
}

/** Deterministic reason behind inferPreferParallelDetailed. */
export function inferPreferParallelReason(text: string, heuristic: ClassificationResult, mode: AgentMode): PreferParallelReason {
  return inferPreferParallelDetailed(text, heuristic, mode).reason;
}

export function inferPreferParallel(text: string, heuristic: ClassificationResult, mode: AgentMode): boolean {
  return inferPreferParallelDetailed(text, heuristic, mode).preferParallel;
}

function heuristicDecision(text: string, heuristic: ClassificationResult, reasonOverride?: string): ModeDecision {
  const mode = heuristicMode(text, heuristic);
  const parallel = inferPreferParallelDetailed(text, heuristic, mode);
  return {
    mode,
    source: "heuristic",
    reason: reasonOverride ?? `Heuristic fallback selected mode '${mode}' (category=${heuristic.category})`,
    category: categoryForMode(mode, heuristic),
    classificationTokens: 0,
    isDestructive: hasExplicitDestructiveIntent(text),
    preferParallel: parallel.preferParallel,
    preferParallelReason: parallel.reason,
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
    const parallel = inferPreferParallelDetailed(text, heuristic, mode);
    return {
      mode,
      source: "override",
      reason: `Manual mode override '${mode}'`,
      category: categoryForMode(mode, heuristic),
      classificationTokens: 0,
      isDestructive: hasExplicitDestructiveIntent(text),
      preferParallel: parallel.preferParallel,
      preferParallelReason: parallel.reason,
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
        const floor = inferPreferParallelDetailed(text, heuristic, mode);
        let preferParallel = floor.preferParallel;
        let preferParallelReason: PreferParallelReason = floor.reason;
        if (floor.reason === "user-negated") {
          preferParallel = false;
          preferParallelReason = "user-negated";
        } else if (parsed.preferParallelExplicit && parsed.preferParallel === false && floor.reason === "long-multi-step") {
          // The model may only soften the weakest floor: a pure long-multi-step signal.
          preferParallel = false;
          preferParallelReason = "model-decision";
        } else if (floor.preferParallel) {
          preferParallel = true;
          preferParallelReason = floor.reason;
        } else if (parsed.preferParallel) {
          preferParallel = true;
          preferParallelReason = "model-decision";
        }
        return {
          mode,
          source: "model",
          reason: parsed.reason ? `Main agent selected mode '${mode}': ${parsed.reason}` : `Main agent selected mode '${mode}'`,
          category: categoryForMode(mode, heuristic),
          classificationTokens: (result.promptTokens || 0) + (result.completionTokens || 0),
          isDestructive: hasExplicitDestructiveIntent(text),
          preferParallel,
          preferParallelReason,
          domain: heuristic.domain || inferAssistantDomain(text)?.domain,
        };
      }
    } catch {
      // Fall through to the heuristic fallback below.
    }
  }

  return heuristicDecision(text, heuristic);
}
