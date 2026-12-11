/**
 * Guard against treating a conversational question as an unfinished implementation.
 * The request (rather than the model's answer) determines whether an auto-continue
 * nudge makes sense. This is a safety net for classifier mistakes.
 */
export const MAX_TEXT_ONLY_CONTINUATIONS = 2;
export const MAX_AUTONOMOUS_CONTINUATIONS = 10;

export function isInformationalRequest(input: string, category?: string): boolean {
  const text = input.trim();
  if (!text) return false;

  // A user can ask for an action in question form ("Can you fix this?").
  // Never suppress continuation nudges when an explicit execution verb exists.
  const hasAction = /\b(?:tolong|please|kerjakan|lakukan|buat|buatkan|perbaiki|betulkan|fix|implement|implementasikan|ubah|update|edit|hapus|delete|remove|install|pasang|jalankan|run|execute|eksekusi|commit|push|deploy|build|audit|debug|cek|check|periksa|test|uji|tulis|write|generate|create|add|tambahkan|migrasi|lanjut|lanjutkan)\b/i.test(text);
  if (hasAction) return false;

  const withoutConversationalPrefix = text.replace(/^(?:(?:ok|oke|okay|nah|btw|jadi|so|well)\b[\s,:-]*)+/i, "");
  const looksLikeQuestion =
    /[?？]\s*$/.test(text) ||
    /^(?:apa|apakah|ada|bagaimana|gimana|kenapa|mengapa|siapa|kapan|dimana|di mana|berapa|what|which|who|where|when|why|how|do|does|did|is|are|can|could|would|should)\b/i.test(withoutConversationalPrefix);

  return looksLikeQuestion || category === "question" || category === "conversation";
}

/**
 * Auto-continue system nudges are scoped to one execution turn. Keeping them
 * across user messages pollutes later prompts and can restart a resolved loop.
 */
export function isTransientContinuationNudge(role: string, content: string): boolean {
  if (role !== "system") return false;
  return content.startsWith("[SYS] Continue immediately. Use the available tools to perform the search") ||
    content.startsWith("[SYS] Autonomous execution is in progress.");
}

/**
 * Detects whether the model's text is explicitly asking the user for input,
 * reporting a blocking limitation, or waiting for confirmation/permission.
 * In these cases, the agent should NOT be auto-nudged to continue acting.
 */
export function isNeedsInputOrLimitation(textContent: string): boolean {
  const text = (textContent || "").trim();
  if (!text) return false;

  // 1. Explicit needs-input phrases
  const needsInputRegex = /\b(?:please (?:provide|specify|choose|select|confirm|clarify|enter|tell me|let me know)|needs? user input|waiting for (?:user|human|your) (?:input|approval|confirmation|response)|which option would you prefer|could you (?:please )?(?:provide|clarify|confirm)|do you want me to|would you like me to|should i proceed with|silakan (?:berikan|pilih|konfirmasi))\b/i;
  if (needsInputRegex.test(text)) return true;

  // 2. Permission / confirmation required
  const permissionRegex = /\b(?:requires? (?:your )?(?:explicit )?permission|need (?:your )?approval|waiting for permission|do you approve|apakah anda setuju|mohon persetujuan)\b/i;
  if (permissionRegex.test(text)) return true;

  // 3. Explicit blocker / limitation
  const blockerRegex = /\b(?:cannot proceed (?:without|because|due to)|unable to (?:proceed|continue|complete)|blocked by|i am blocked|i don't have access to|tidak dapat melanjutkan|terhalang oleh)\b/i;
  if (blockerRegex.test(text)) return true;

  // 4. Ends with a direct question to the user (and is not mere planning narration)
  const lines = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  const lastLine = lines[lines.length - 1] || "";
  if (/\?$/.test(lastLine)) {
    const isQuestionToUser = /\b(would you|could you|do you|should we|shall we|can you|what would you|which|apakah)\b/i.test(lastLine);
    if (isQuestionToUser) return true;
  }

  return false;
}

/**
 * Detects whether the model is looping on the same repetitive narration without progress.
 */
export function isRepetitiveNarration(currentText: string, previousTexts: string[]): boolean {
  if (!previousTexts || previousTexts.length === 0) return false;
  const clean = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, " ").trim();
  const currClean = clean(currentText);
  if (!currClean) return false;

  for (const prev of previousTexts) {
    const prevClean = clean(prev);
    if (!prevClean) continue;
    if (currClean === prevClean) return true;
    if (currClean.length > 20 && prevClean.length > 20) {
      if (currClean.includes(prevClean) || prevClean.includes(currClean)) return true;
    }
  }
  return false;
}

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

/**
 * Output-truncation guard.
 *
 * A generation that ends with finishReason "length" was cut off by the
 * provider token cap — it is NOT a final answer, even when the visible text
 * looks like a complete preamble. Treating it as text-only completion made
 * the loop stop silently mid-task (no tool call was ever emitted). Such a
 * turn gets a bounded number of auto-continue nudges instead; only when the
 * budget is exhausted does the loop stop, and then as explicitly incomplete.
 */
export const MAX_TRUNCATED_OUTPUT_RETRIES = 2;

export const TRUNCATED_OUTPUT_NUDGE =
  "[SYS] Output truncated at the token limit before a tool call completed — the previous response was cut off mid-generation, not a final answer. Continue now: emit the tool call directly with minimal reasoning text and keep arguments compact. Do not repeat the preamble.";

export const TRUNCATED_OUTPUT_EXHAUSTED_TEXT =
  "\n\n⚠️ [System Warning: Model output was truncated at the token limit repeatedly and no complete tool call was produced. Stopping here — the task may be incomplete. Send 'lanjut' to resume.]\n";

/** True when generation hit the output cap without producing a complete tool call. */
export function isTruncatedOutput(finishReason: string | undefined | null, toolCallCount: number): boolean {
  return finishReason === "length" && toolCallCount === 0;
}

/** Whether another auto-continue nudge is available for a truncated turn. */
export function shouldRetryTruncatedOutput(truncatedRetries: number): boolean {
  return truncatedRetries < MAX_TRUNCATED_OUTPUT_RETRIES;
}
