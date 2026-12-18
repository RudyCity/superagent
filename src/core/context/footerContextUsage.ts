/**
 * Context size shown in the CLI footer.
 *
 * Two numbers describe the same window:
 * - a local transcript estimate over the messages this CLI process holds, and
 * - the prompt token count the provider reported for its last request, which
 *   also covers the system prompt and tool schemas the transcript omits.
 *
 * The provider count is authoritative whenever it exists. Under the Rust Core
 * the Ink process keeps only a replica of the transcript, so the local estimate
 * can read 0 while the session is deep in the window; preferring the estimate
 * made the footer drop back to 0% after every turn. The estimate still matters
 * before the first reported request and while a provider omits usage, so the
 * larger value wins. Live streaming tokens are output not yet in either count.
 */
export function resolveContextUsage(
  estimatedPromptTokens: number | null,
  reportedPromptTokens: number,
  liveStreamTokens = 0,
): number {
  return Math.max(toTokenCount(estimatedPromptTokens), toTokenCount(reportedPromptTokens))
    + toTokenCount(liveStreamTokens);
}

function toTokenCount(value: number | null | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}
