/**
 * Twin-narration dedup (preamble + tool-call path).
 *
 * When the model repeats the exact same preamble before a *different* tool
 * call, the duplicate is stored in history and the model copies it again on
 * the next step — a self-reinforcing loop that the tool-progress advisor
 * cannot see (calls/results keep changing). The fix is hygiene only:
 * replace the repeated preamble in history with a short placeholder so the
 * copy-paste source disappears, and show a one-line marker instead of
 * re-rendering the full text. Tool execution is never blocked.
 *
 * Deliberately stricter than isRepetitiveNarration: exact normalized match,
 * or a near-duplicate whose token Jaccard similarity reaches
 * DUPLICATE_NARRATION_NEAR_THRESHOLD (paraphrased preamble repeats such as
 * "Lanjutkan verifikasi fix …" → "Lanjutkan audit fix …" evade exact match
 * but share almost every content token). A minimum length so short
 * legitimate text ("Baik.", "Oke.") is never suppressed. Final answers
 * (no tool calls) are never touched.
 */
export const DUPLICATE_NARRATION_MIN_LENGTH = 30;
export const DUPLICATE_NARRATION_NEAR_THRESHOLD = 0.7;
export const DUPLICATE_NARRATION_PLACEHOLDER = "(narasi sama seperti step sebelumnya)";
export const DUPLICATE_NARRATION_HINT =
  "[SYS] Narasi preamble berulang persis sama seperti step sebelumnya. Lanjut langsung ke tool call berikutnya tanpa preamble — jangan ulangi teks yang sama.";

/** Normalize narration for duplicate comparison: lowercase, strip non-alnum, collapse whitespace. */
export function normalizeNarration(text: string): string {
  return (text || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * True for an exact normalized duplicate of a previous narration, or a
 * near-duplicate at/above the minimum length (token Jaccard similarity
 * >= DUPLICATE_NARRATION_NEAR_THRESHOLD over normalized tokens).
 */
export function isDuplicateNarration(currentText: string, previousTexts: string[]): boolean {
  const curr = normalizeNarration(currentText);
  if (curr.length < DUPLICATE_NARRATION_MIN_LENGTH) return false;
  const currTokens = new Set(curr.split(" "));
  for (const prev of previousTexts || []) {
    const prevNorm = normalizeNarration(prev);
    if (prevNorm === curr) return true;
    if (prevNorm.length < DUPLICATE_NARRATION_MIN_LENGTH) continue;
    const prevTokens = new Set(prevNorm.split(" "));
    if (currTokens.size < 5 || prevTokens.size < 5) continue;
    let intersection = 0;
    for (const token of currTokens) {
      if (prevTokens.has(token)) intersection++;
    }
    const union = currTokens.size + prevTokens.size - intersection;
    if (union > 0 && intersection / union >= DUPLICATE_NARRATION_NEAR_THRESHOLD) return true;
  }
  return false;
}

/**
 * Streaming early-release check: true while `partialText` could still grow
 * into an exact duplicate of one of `previousTexts`. Once the normalized
 * partial text is no longer a prefix of any previous narration (and is not
 * itself already a full duplicate), it can never become one — the caller may
 * flush held text immediately and resume normal per-chunk streaming instead
 * of holding a long text-only answer until stream end.
 */
export function couldStillBeDuplicateNarration(partialText: string, previousTexts: string[]): boolean {
  const curr = normalizeNarration(partialText);
  if (!curr) return true;
  for (const prev of previousTexts || []) {
    const p = normalizeNarration(prev);
    if (!p) continue;
    if (p === curr || p.startsWith(curr)) return true;
  }
  return false;
}

/**
 * Decide what to store in history for an assistant message that carries tool
 * calls. Returns the original text when it is not a duplicate; otherwise a
 * short placeholder, escalating to a one-time hint after repeated duplicates
 * of the same text so the model stops copying its own preamble.
 */
export function resolveDuplicateNarrationForHistory(
  currentText: string,
  previousTexts: string[],
  consecutiveDuplicates: number,
): { storedText: string; isDuplicate: boolean; nextConsecutiveDuplicates: number } {
  if (!isDuplicateNarration(currentText, previousTexts)) {
    return { storedText: currentText, isDuplicate: false, nextConsecutiveDuplicates: 0 };
  }
  const next = consecutiveDuplicates + 1;
  return {
    storedText: next >= 3 ? `${DUPLICATE_NARRATION_PLACEHOLDER}\n${DUPLICATE_NARRATION_HINT}` : DUPLICATE_NARRATION_PLACEHOLDER,
    isDuplicate: true,
    nextConsecutiveDuplicates: next,
  };
}
