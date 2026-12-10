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
 * Deliberately stricter than isRepetitiveNarration: exact normalized match
 * only, and a minimum length so short legitimate text ("Baik.", "Oke.") is
 * never suppressed. Final answers (no tool calls) are never touched.
 */
export const DUPLICATE_NARRATION_MIN_LENGTH = 30;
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

/** True only for an exact normalized duplicate of a previous narration at/above the minimum length. */
export function isDuplicateNarration(currentText: string, previousTexts: string[]): boolean {
  const curr = normalizeNarration(currentText);
  if (curr.length < DUPLICATE_NARRATION_MIN_LENGTH) return false;
  for (const prev of previousTexts || []) {
    if (normalizeNarration(prev) === curr) return true;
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
