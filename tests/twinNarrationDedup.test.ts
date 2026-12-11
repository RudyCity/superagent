import { describe, it, expect } from "vitest";
import {
  normalizeNarration,
  isDuplicateNarration,
  couldStillBeDuplicateNarration,
  resolveDuplicateNarrationForHistory,
  DUPLICATE_NARRATION_PLACEHOLDER,
  DUPLICATE_NARRATION_HINT,
} from "../src/core/agent/ChecklistContinuationGuard.js";
import { Conversation } from "../src/core/conversation.js";

const PREAMBLE =
  "Bisa — saya buat deteksinya progress-aware: yang ditegur hanya stagnasi nyata (call + hasil identik berulang tanpa informasi baru), bukan pola riset read lalu grep lalu read yang argumennya berbeda. Saya cek dulu titik persisnya di evaluateStep sebelum edit.";

const tc = (name: string) => [{ id: `call_${name}`, name, args: {} }];

describe("normalizeNarration", () => {
  it("lowercases, strips punctuation, collapses whitespace", () => {
    expect(normalizeNarration("  Hello,   WORLD!  ")).toBe("hello world");
    expect(normalizeNarration("Baik.")).toBe("baik");
  });
});

describe("isDuplicateNarration", () => {
  it("detects an exact normalized duplicate", () => {
    expect(isDuplicateNarration(PREAMBLE, [PREAMBLE])).toBe(true);
  });

  it("detects a duplicate that differs only in case/punctuation/spacing", () => {
    const variant = PREAMBLE.toUpperCase().replace(/,/g, " , ");
    expect(isDuplicateNarration(variant, [PREAMBLE])).toBe(true);
  });

  it("does not flag different narration", () => {
    expect(isDuplicateNarration("Saya baca file advisorHelpers sekarang.", [PREAMBLE])).toBe(false);
  });

  it("detects a paraphrased near-duplicate preamble", () => {
    const prev = "Lanjutkan verifikasi fix Ctrl+V bracketed paste di ChatTextInput sekarang";
    const curr = "Lanjutkan audit fix Ctrl+V bracketed paste di ChatTextInput sekarang";
    expect(isDuplicateNarration(curr, [prev])).toBe(true);
  });

  it("does not flag narration that only shares some tokens", () => {
    const prev = "Saya periksa jalur paste gambar dari input menuju model sekarang";
    const curr = "Saya periksa jalur teks biasa dari berkas menuju dasar sekarang";
    expect(isDuplicateNarration(curr, [prev])).toBe(false);
  });

  it("never flags short legitimate text", () => {
    expect(isDuplicateNarration("Baik.", ["Baik."])).toBe(false);
    expect(isDuplicateNarration("Oke, lanjut.", ["Oke, lanjut."])).toBe(false);
  });

  it("returns false with no previous texts", () => {
    expect(isDuplicateNarration(PREAMBLE, [])).toBe(false);
  });
});

describe("resolveDuplicateNarrationForHistory", () => {
  it("keeps the original text when not a duplicate and resets the counter", () => {
    const r = resolveDuplicateNarrationForHistory("Narasi baru yang berbeda sama sekali dari sebelumnya.", [PREAMBLE], 2);
    expect(r.isDuplicate).toBe(false);
    expect(r.storedText).toBe("Narasi baru yang berbeda sama sekali dari sebelumnya.");
    expect(r.nextConsecutiveDuplicates).toBe(0);
  });

  it("stores the placeholder for a duplicate and increments the counter", () => {
    const r = resolveDuplicateNarrationForHistory(PREAMBLE, [PREAMBLE], 0);
    expect(r.isDuplicate).toBe(true);
    expect(r.storedText).toBe(DUPLICATE_NARRATION_PLACEHOLDER);
    expect(r.nextConsecutiveDuplicates).toBe(1);
  });

  it("escalates to placeholder + hint on the third consecutive duplicate", () => {
    const r = resolveDuplicateNarrationForHistory(PREAMBLE, [PREAMBLE], 2);
    expect(r.isDuplicate).toBe(true);
    expect(r.storedText).toContain(DUPLICATE_NARRATION_PLACEHOLDER);
    expect(r.storedText).toContain(DUPLICATE_NARRATION_HINT);
    expect(r.nextConsecutiveDuplicates).toBe(3);
  });
});

describe("Conversation twin-narration history-strip", () => {
  it("stores the full preamble the first time it appears with tool calls", () => {
    const conv = new Conversation();
    conv.addAssistantMessage(PREAMBLE, tc("read"));
    const msgs = conv.getMessages();
    expect(msgs[msgs.length - 1].content).toBe(PREAMBLE);
  });

  it("replaces a verbatim repeat before a different tool call with the placeholder", () => {
    const conv = new Conversation();
    conv.addAssistantMessage(PREAMBLE, tc("read"));
    conv.addAssistantMessage(PREAMBLE, tc("grep"));
    const msgs = conv.getMessages();
    expect(msgs[msgs.length - 1].content).toBe(DUPLICATE_NARRATION_PLACEHOLDER);
    // Tool calls are preserved untouched — dedup never blocks execution.
    expect(msgs[msgs.length - 1].toolCalls?.[0].name).toBe("grep");
  });

  it("never rewrites a final answer without tool calls, even if repeated", () => {
    const conv = new Conversation();
    conv.addAssistantMessage(PREAMBLE, tc("read"));
    conv.addAssistantMessage(PREAMBLE);
    const msgs = conv.getMessages();
    expect(msgs[msgs.length - 1].content).toBe(PREAMBLE);
  });

  it("never suppresses short text repeated before tool calls", () => {
    const conv = new Conversation();
    conv.addAssistantMessage("Baik.", tc("read"));
    conv.addAssistantMessage("Baik.", tc("grep"));
    const msgs = conv.getMessages();
    expect(msgs[msgs.length - 1].content).toBe("Baik.");
  });

  it("escalates to placeholder + hint after three consecutive repeats", () => {
    const conv = new Conversation();
    conv.addAssistantMessage(PREAMBLE, tc("read"));
    conv.addAssistantMessage(PREAMBLE, tc("grep"));
    conv.addAssistantMessage(PREAMBLE, tc("read"));
    conv.addAssistantMessage(PREAMBLE, tc("grep"));
    const msgs = conv.getMessages();
    const last = msgs[msgs.length - 1].content as string;
    expect(last).toContain(DUPLICATE_NARRATION_PLACEHOLDER);
    expect(last).toContain(DUPLICATE_NARRATION_HINT);
  });
});

describe("couldStillBeDuplicateNarration (streaming early release)", () => {
  it("holds while the partial text is still a prefix of a previous narration", () => {
    expect(couldStillBeDuplicateNarration("Bisa — saya buat deteksinya", [PREAMBLE])).toBe(true);
    expect(couldStillBeDuplicateNarration(PREAMBLE, [PREAMBLE])).toBe(true);
  });

  it("releases as soon as the text diverges from every previous narration", () => {
    expect(couldStillBeDuplicateNarration("Jawaban yang sama sekali berbeda", [PREAMBLE])).toBe(false);
    expect(couldStillBeDuplicateNarration(PREAMBLE + " tambahan baru", [PREAMBLE])).toBe(false);
  });

  it("releases immediately when there are no previous narrations", () => {
    expect(couldStillBeDuplicateNarration("Teks apa pun", [])).toBe(false);
  });

  it("holds empty/whitespace partials (nothing to release yet)", () => {
    expect(couldStillBeDuplicateNarration("", [PREAMBLE])).toBe(true);
    expect(couldStillBeDuplicateNarration("   ", [PREAMBLE])).toBe(true);
  });
});
