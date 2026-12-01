/**
 * Prompt slot registry (M1).
 *
 * Plugins may extend the system prompt through bounded, ordered slots instead of
 * injecting raw text. Every rendered fragment carries a provenance fence and is
 * capped by a token budget, and the registry renders nothing when no plugin
 * contributes — so a zero-plugin prompt is byte-identical to the base prompt.
 */

export const PROMPT_SLOTS = [
  "core.rules",
  "task.guidance",
  "domain.scope",
  "tools.hints",
  "subagent.*",
  "response.format",
] as const;

export type PromptSlot = (typeof PROMPT_SLOTS)[number];

export interface PromptWhen {
  regex?: string;
  tier?: "single" | "subagent";
  always?: boolean;
}

export interface PromptEntry {  pluginId: string;
  id: string;
  slot: string;
  when: PromptWhen;
  priority: number;
  budgetTokens: number;
  content: string;
  precedence: number;
}

export interface PromptRenderContext {
  userText: string;
  tier: "single" | "subagent";
  subagentType?: string;
  command?: string;
}

export interface RenderedPromptSection {
  pluginId: string;
  id: string;
  slot: string;
  text: string;
  truncated: boolean;
}

/** Conservative estimate: 4 bytes per token, matching PromptContextBudget. */
function estimateTokens(text: string): number {
  return Math.ceil(Buffer.byteLength(text, "utf-8") / 4);
}

function truncateAtParagraph(text: string, budgetTokens: number): { text: string; truncated: boolean } {
  if (budgetTokens <= 0) return { text: "", truncated: true };
  if (estimateTokens(text) <= budgetTokens) return { text, truncated: false };

  const maxBytes = budgetTokens * 4;
  const hardCut = Buffer.from(text, "utf-8").subarray(0, maxBytes).toString("utf-8");
  const paragraphBreak = Math.max(hardCut.lastIndexOf("\n\n"), hardCut.lastIndexOf("\n"));
  const body = (paragraphBreak > hardCut.length * 0.5 ? hardCut.slice(0, paragraphBreak) : hardCut).trimEnd();
  return { text: `${body} [truncated]`, truncated: true };
}

function slotMatchesEntry(entry: PromptEntry, context: PromptRenderContext): boolean {
  if (entry.slot === "subagent.*") {
    if (context.tier !== "subagent") return false;
    // `subagent.*` applies to every subagent role; a role-specific slot is
    // expressed as `subagent.<type>` and matched by the caller below.
    return true;
  }
  if (entry.slot.startsWith("subagent.")) {
    if (context.tier !== "subagent") return false;
    return entry.slot.slice("subagent.".length) === (context.subagentType || "");
  }
  return true;
}

function whenMatches(entry: PromptEntry, context: PromptRenderContext): boolean {
  if (entry.when.always) return true;
  if (entry.when.tier && entry.when.tier !== context.tier) return false;
  if (entry.when.regex) {
    try {
      if (!new RegExp(entry.when.regex, "i").test(context.userText)) return false;
    } catch {
      return false;
    }
  }
  return true;
}

export class PromptRegistry {
  private entries: PromptEntry[] = [];
  private diagnostics: string[] = [];

  reset(): void {
    this.entries = [];
    this.diagnostics = [];
  }

  register(entry: PromptEntry): void {
    if (!entry.content.trim()) {
      this.diagnostics.push(`Prompt "${entry.id}" from "${entry.pluginId}" has empty content and was skipped`);
      return;
    }
    this.entries.push(entry);
  }

  getDiagnostics(): string[] {
    return [...this.diagnostics];
  }

  getEntries(): PromptEntry[] {
    return [...this.entries];
  }

  /** Ordered, budgeted sections that apply to the current turn. */
  renderSections(context: PromptRenderContext): RenderedPromptSection[] {
    const ordered = this.entries
      .filter((entry) => slotMatchesEntry(entry, context) && whenMatches(entry, context))
      .sort(
        (left, right) =>
          right.precedence - left.precedence ||
          left.priority - right.priority ||
          left.pluginId.localeCompare(right.pluginId) ||
          left.id.localeCompare(right.id),
      );

    const sections: RenderedPromptSection[] = [];
    for (const entry of ordered) {
      const { text, truncated } = truncateAtParagraph(entry.content, entry.budgetTokens);
      if (!text.trim()) continue;
      sections.push({
        pluginId: entry.pluginId,
        id: entry.id,
        slot: entry.slot,
        text,
        truncated,
      });
    }
    return sections;
  }

  /**
   * Compose the plugin guidance block for the system prompt.
   * Returns an empty string when nothing applies, which keeps the assembled
   * prompt byte-identical to the plugin-free baseline.
   */
  renderBlock(context: PromptRenderContext): string {
    const sections = this.renderSections(context);
    if (sections.length === 0) return "";

    return sections
      .map((section) => `[plugin:${section.pluginId}/${section.id}]\n${section.text}`)
      .join("\n\n");
  }
}

export const promptRegistry = new PromptRegistry();

/** Test seam: exported so suites can build a deterministic token estimate. */
export const __promptInternals = { estimateTokens, truncateAtParagraph };
