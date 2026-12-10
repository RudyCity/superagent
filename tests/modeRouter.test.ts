import { describe, expect, it, vi } from "vitest";
import {
  categoryForMode,
  determineInitialMode,
  hasUserNegatedParallel,
  heuristicMode,
  inferPreferParallel,
  inferPreferParallelDetailed,
  inferPreferParallelReason,
  parseModeDecision,
  parseModeResponse,
} from "../src/core/agent/ModeRouter.js";
import type { ClassificationResult, RequestCategory } from "../src/core/requestClassifier.js";

function heuristic(category: RequestCategory, extra: Partial<ClassificationResult> = {}): ClassificationResult {
  return {
    category,
    confidence: "medium",
    reason: "test heuristic",
    heuristicOnly: true,
    classificationTokens: 0,
    ...extra,
  };
}

describe("ModeRouter", () => {
  it("manual override wins without calling the model", async () => {
    const generate = vi.fn(async () => ({ text: "implement" }));
    const decision = await determineInitialMode(
      { activeModeOverride: "research" },
      "fix the login bug",
      heuristic("debug"),
      { generate }
    );
    expect(decision.mode).toBe("research");
    expect(decision.source).toBe("override");
    expect(decision.category).toBe("research");
    expect(generate).not.toHaveBeenCalled();
  });

  it("main-agent model decision is used when it returns a valid mode", async () => {
    const generate = vi.fn(async () => ({ text: "debug", promptTokens: 10, completionTokens: 2 }));
    const decision = await determineInitialMode(
      {},
      "fix the login bug",
      heuristic("complex_task"),
      { generate }
    );
    expect(decision.mode).toBe("debug");
    expect(decision.source).toBe("model");
    expect(decision.category).toBe("debug");
    expect(decision.classificationTokens).toBe(12);
    expect(generate).toHaveBeenCalledTimes(1);
  });

  it("unparseable model output falls back to the heuristic mode", async () => {
    const decision = await determineInitialMode(
      {},
      "halo, apa kabar?",
      heuristic("conversation"),
      { generate: async () => ({ text: "banana" }) }
    );
    expect(decision.mode).toBe("ask");
    expect(decision.source).toBe("heuristic");
    // Conversation category is preserved so the fast-path can still trigger.
    expect(decision.category).toBe("conversation");
  });

  it("model failure falls back to the heuristic mode", async () => {
    const decision = await determineInitialMode(
      {},
      "cari tahu kenapa test gagal",
      heuristic("research"),
      {
        generate: async () => {
          throw new Error("network down");
        },
      }
    );
    expect(decision.mode).toBe("research");
    expect(decision.source).toBe("heuristic");
  });

  it("skipModel uses the heuristic mode without touching the model", async () => {
    const decision = await determineInitialMode(
      {
        getModel: () => {
          throw new Error("model must not be called");
        },
      },
      "fix the typo",
      heuristic("simple_edit"),
      { skipModel: true }
    );
    expect(decision.mode).toBe("implement");
    expect(decision.source).toBe("heuristic");
  });

  it("heuristicMode keeps the legacy plan/review/assist mapping as fallback", () => {
    expect(heuristicMode("plan the architecture", heuristic("complex_task"))).toBe("plan");
    expect(heuristicMode("review this diff", heuristic("simple_edit"))).toBe("review");
    expect(heuristicMode("write a poem", heuristic("question", { domain: "writing" }))).toBe("assist");
    expect(heuristicMode("halo", heuristic("conversation"))).toBe("ask");
  });

  it("parseModeResponse extracts the first valid mode word", () => {
    expect(parseModeResponse("  Debug\n")).toBe("debug");
    expect(parseModeResponse("IMPLEMENT")).toBe("implement");
    expect(parseModeResponse("banana")).toBeNull();
  });

  it("categoryForMode preserves conversation for the fast-path", () => {
    expect(categoryForMode("ask", heuristic("conversation"))).toBe("conversation");
    expect(categoryForMode("ask", heuristic("question"))).toBe("question");
    expect(categoryForMode("plan", heuristic("complex_task"))).toBe("complex_task");
    expect(categoryForMode("review", heuristic("simple_edit"))).toBe("complex_task");
  });

  it("parseModeDecision parses JSON output and code fences", () => {
    expect(parseModeDecision('{"mode":"debug","reason":"fix bug"}')).toEqual({ mode: "debug", reason: "fix bug", preferParallel: false, preferParallelExplicit: false });
    expect(parseModeDecision('```json {"mode":"plan","reason":"big change"} ```')).toEqual({ mode: "plan", reason: "big change", preferParallel: false, preferParallelExplicit: false });
    expect(parseModeDecision('{"mode":"implement","preferParallel":true,"reason":"split work"}')).toEqual({ mode: "implement", reason: "split work", preferParallel: true, preferParallelExplicit: true });
    expect(parseModeDecision('{"mode":"implement","preferParallel":false,"reason":"solo"}')).toEqual({ mode: "implement", reason: "solo", preferParallel: false, preferParallelExplicit: true });
    expect(parseModeDecision('{"mode":"banana"}')).toBeNull();
    expect(parseModeDecision("debug")).toEqual({ mode: "debug", reason: "", preferParallel: false, preferParallelExplicit: false });
  });

  it("inferPreferParallel prefers parallel team work for decomposable tasks and stays solo for trivial ones", () => {
    // complex_task is always decomposable enough for parallel subagents
    expect(inferPreferParallel("refactor the auth module", heuristic("complex_task"), "implement")).toBe(true);
    // trivial single-step edit stays solo
    expect(inferPreferParallel("fix typo in README", heuristic("simple_edit"), "implement")).toBe(false);
    // ask/assist never parallelize, even for long text
    expect(inferPreferParallel("jelaskan cara kerja sistem routing mode dan classifier secara detail sekali", heuristic("question"), "ask")).toBe(false);
    // explicit parallel/team ask wins even on a simple category
    expect(inferPreferParallel("kerjakan secara paralel di beberapa file", heuristic("simple_edit"), "implement")).toBe(true);
    expect(inferPreferParallel("bangun tim untuk implementasi fitur baru", heuristic("simple_edit"), "implement")).toBe(true);
    // long multi-step implement request (>25 words) prefers parallel
    const longRequest = "tolong refactor seluruh modul routing dan classifier serta perbarui test terkait agar mode awal selalu mempertimbangkan pekerjaan paralel untuk tugas kompleks yang bisa dipecah menjadi beberapa subagent independen dengan fileScope yang terpisah dan jelas";
    expect(longRequest.trim().split(/\s+/).length).toBeGreaterThan(25);
    expect(inferPreferParallel(longRequest, heuristic("simple_edit"), "implement")).toBe(true);
    // complex keyword on implement/plan/debug prefers parallel
    expect(inferPreferParallel("redesign the database schema", heuristic("simple_edit"), "implement")).toBe(true);
    expect(inferPreferParallel("migrate oauth provider", heuristic("simple_edit"), "plan")).toBe(true);
  });

  it("skips the model call for high-confidence conversation/question", async () => {
    const generate = vi.fn(async () => ({ text: "implement" }));
    const decision = await determineInitialMode({}, "halo", heuristic("conversation", { confidence: "high" }), { generate });
    expect(decision.source).toBe("heuristic");
    expect(decision.mode).toBe("ask");
    expect(decision.reason).toContain("Skipped model call");
    expect(generate).not.toHaveBeenCalled();
  });

  it("uses the model-provided reason from JSON output", async () => {
    const decision = await determineInitialMode({}, "fix the login bug", heuristic("complex_task"), {
      generate: async () => ({ text: '{"mode":"debug","reason":"login bug"}' }),
    });
    expect(decision.mode).toBe("debug");
    expect(decision.source).toBe("model");
    expect(decision.reason).toContain("login bug");
    // heuristic floor: complex_task stays parallel-preferred even when the model omits the flag
    expect(decision.preferParallel).toBe(true);
    expect(decision.preferParallelReason).toBe("complex-task");
  });

  it("honors model preferParallel and heuristic fallback preferParallel", async () => {
    const fromModel = await determineInitialMode({}, "fix typo", heuristic("simple_edit"), {
      generate: async () => ({ text: '{"mode":"implement","preferParallel":true,"reason":"split across files"}' }),
    });
    expect(fromModel.preferParallel).toBe(true);
    expect(fromModel.preferParallelReason).toBe("model-decision");
    const fromHeuristic = await determineInitialMode({}, "halo", heuristic("conversation", { confidence: "high" }), {
      generate: async () => { throw new Error("model must not be called"); },
    });
    expect(fromHeuristic.preferParallel).toBe(false);
  });

  it("user negation wins over complex_task, explicit keywords, and the model flag", () => {
    const negated: Array<[string, RequestCategory, "implement" | "debug"]> = [
      ["jangan pakai subagent, kerjakan refactor besar ini sendiri", "complex_task", "implement"],
      ["kerjakan sendiri refactor database ini", "complex_task", "implement"],
      ["solo saja, jangan delegasi refactor ini", "complex_task", "implement"],
      ["tanpa subagent kerjakan redesign schema ini", "complex_task", "implement"],
      ["tidak usah delegasi, migrate oauth provider ini", "complex_task", "implement"],
      ["jangan delegasi migrasi oauth ini", "complex_task", "implement"],
      ["no subagent, redesign the database schema", "complex_task", "implement"],
      ["do it yourself, refactor the auth module", "complex_task", "implement"],
      ["work solo on the database migration", "complex_task", "implement"],
      ["don't delegate the oauth migration", "complex_task", "implement"],
    ];
    for (const [text, category, mode] of negated) {
      expect(hasUserNegatedParallel(text), text).toBe(true);
      expect(inferPreferParallel(text, heuristic(category), mode), text).toBe(false);
      expect(inferPreferParallelReason(text, heuristic(category), mode), text).toBe("user-negated");
    }
  });

  it("negation must bind to delegation words, not any 'jangan'", () => {
    expect(hasUserNegatedParallel("jangan loop, pakai tim paralel untuk refactor ini")).toBe(false);
    expect(inferPreferParallel("jangan loop, pakai tim paralel untuk refactor ini", heuristic("simple_edit"), "implement")).toBe(true);
    expect(inferPreferParallelReason("jangan loop, pakai tim paralel untuk refactor ini", heuristic("simple_edit"), "implement")).toBe("explicit-request");
    expect(hasUserNegatedParallel("jangan lupa pakai subagent untuk audit ini")).toBe(false);
    expect(inferPreferParallel("jangan lupa pakai subagent untuk audit ini", heuristic("simple_edit"), "review")).toBe(true);
    expect(hasUserNegatedParallel("jangan berhenti, kerjakan secara paralel")).toBe(false);
    expect(inferPreferParallel("jangan berhenti, kerjakan secara paralel", heuristic("simple_edit"), "implement")).toBe(true);
  });

  it("preferParallelReason is deterministic for every floor", () => {
    expect(inferPreferParallelReason("kerjakan secara paralel di beberapa file", heuristic("simple_edit"), "implement")).toBe("explicit-request");
    expect(inferPreferParallelReason("refactor the auth module", heuristic("complex_task"), "implement")).toBe("complex-task");
    expect(inferPreferParallelReason("redesign the database schema", heuristic("simple_edit"), "implement")).toBe("complex-keyword");
    const longNeutral = "tolong perbarui halaman profil pengguna dan halaman pengaturan akun serta halaman notifikasi lalu sesuaikan juga teks bantuan di setiap halaman tersebut agar konsisten dengan gaya bahasa yang dipakai pada setiap halaman lain di aplikasi saat ini";
    expect(longNeutral.trim().split(/\s+/).length).toBeGreaterThan(25);
    expect(inferPreferParallelDetailed(longNeutral, heuristic("simple_edit"), "implement")).toEqual({ preferParallel: true, reason: "long-multi-step" });
    expect(inferPreferParallelReason("fix typo in README", heuristic("simple_edit"), "implement")).toBe("none");
    expect(inferPreferParallelReason("jelaskan cara kerja sistem routing", heuristic("question"), "ask")).toBe("none");
  });

  it("single-bug debug stays solo even when long; multi-area debug goes parallel", () => {
    const singleBugLong = "tolong selidiki kenapa login gagal hanya untuk satu pengguna tertentu setelah deploy terakhir kemarin sore dan periksa log autentikasi yang relevan tanpa mengubah perilaku lain di sistem ini sama sekali sekarang";
    expect(singleBugLong.trim().split(/\s+/).length).toBeGreaterThan(25);
    expect(inferPreferParallel(singleBugLong, heuristic("debug"), "debug")).toBe(false);
    expect(inferPreferParallelReason(singleBugLong, heuristic("debug"), "debug")).toBe("none");
    // complex keyword alone no longer parallelizes a single-bug debug
    expect(inferPreferParallel("redesign the database schema for the login bug", heuristic("debug"), "debug")).toBe(false);
    const multiAreaLong = "tolong selidiki kenapa banyak error muncul di beberapa modul sekaligus setelah deploy terakhir kemarin sore dan periksa log yang relevan tanpa mengubah perilaku lain di sistem ini sama sekali sekarang";
    expect(multiAreaLong.trim().split(/\s+/).length).toBeGreaterThan(25);
    expect(inferPreferParallel(multiAreaLong, heuristic("debug"), "debug")).toBe(true);
    expect(inferPreferParallel("flaky tests across modules after the last deploy", heuristic("debug"), "debug")).toBe(true);
    // complex_task category debug still parallelizes
    expect(inferPreferParallel("fix the login bug", heuristic("complex_task"), "debug")).toBe(true);
    expect(inferPreferParallelReason("fix the login bug", heuristic("complex_task"), "debug")).toBe("complex-task");
  });

  it("broad-scope wording parallelizes research/review/implement in ID and EN", () => {
    expect(inferPreferParallel("audit semua modul routing dan classifier", heuristic("simple_edit"), "review")).toBe(true);
    expect(inferPreferParallel("cek seluruh codebase untuk regresi", heuristic("simple_edit"), "research")).toBe(true);
    expect(inferPreferParallel("seluruh proyek harus direview", heuristic("simple_edit"), "review")).toBe(true);
    expect(inferPreferParallel("review the whole codebase", heuristic("simple_edit"), "review")).toBe(true);
    expect(inferPreferParallel("end-to-end audit of the payment flow", heuristic("simple_edit"), "review")).toBe(true);
    expect(inferPreferParallelReason("audit semua modul routing", heuristic("simple_edit"), "review")).toBe("complex-keyword");
    // negation still wins over broad scope
    expect(inferPreferParallel("jangan pakai subagent, audit semua modul routing", heuristic("complex_task"), "review")).toBe(false);
  });

  it("model explicit false softens only a long-multi-step floor", async () => {
    const longNeutral = "tolong perbarui halaman profil pengguna dan halaman pengaturan akun serta halaman notifikasi lalu sesuaikan juga teks bantuan di setiap halaman tersebut agar konsisten dengan gaya bahasa yang dipakai pada setiap halaman lain di aplikasi saat ini";
    const softened = await determineInitialMode({}, longNeutral, heuristic("simple_edit"), {
      generate: async () => ({ text: '{"mode":"implement","preferParallel":false,"reason":"sequential"}' }),
    });
    expect(softened.preferParallel).toBe(false);
    expect(softened.preferParallelReason).toBe("model-decision");
    // missing flag (not explicit false) keeps the long-multi-step floor
    const floorKept = await determineInitialMode({}, longNeutral, heuristic("simple_edit"), {
      generate: async () => ({ text: '{"mode":"implement","reason":"no flag"}' }),
    });
    expect(floorKept.preferParallel).toBe(true);
    expect(floorKept.preferParallelReason).toBe("long-multi-step");
    // explicit false cannot override complex_task or complex-keyword floors
    const complexTask = await determineInitialMode({}, "refactor the auth module", heuristic("complex_task"), {
      generate: async () => ({ text: '{"mode":"implement","preferParallel":false,"reason":"solo"}' }),
    });
    expect(complexTask.preferParallel).toBe(true);
    expect(complexTask.preferParallelReason).toBe("complex-task");
    const complexKeyword = await determineInitialMode({}, "redesign the database schema", heuristic("simple_edit"), {
      generate: async () => ({ text: '{"mode":"implement","preferParallel":false,"reason":"solo"}' }),
    });
    expect(complexKeyword.preferParallel).toBe(true);
    expect(complexKeyword.preferParallelReason).toBe("complex-keyword");
  });

  it("user negation beats an explicit model preferParallel:true", async () => {
    const decision = await determineInitialMode({}, "jangan pakai subagent, refactor the auth module", heuristic("complex_task"), {
      generate: async () => ({ text: '{"mode":"implement","preferParallel":true,"reason":"split it"}' }),
    });
    expect(decision.preferParallel).toBe(false);
    expect(decision.preferParallelReason).toBe("user-negated");
  });

  it("heuristic and override branches carry the deterministic reason", async () => {
    const fromHeuristic = await determineInitialMode({}, "refactor the auth module", heuristic("complex_task"), { skipModel: true });
    expect(fromHeuristic.preferParallel).toBe(true);
    expect(fromHeuristic.preferParallelReason).toBe("complex-task");
    const fromOverride = await determineInitialMode({ activeModeOverride: "implement" }, "jangan pakai subagent, refactor the auth module", heuristic("complex_task"), {
      generate: async () => { throw new Error("model must not be called"); },
    });
    expect(fromOverride.preferParallel).toBe(false);
    expect(fromOverride.preferParallelReason).toBe("user-negated");
  });
});
