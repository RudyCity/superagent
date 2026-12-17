import { describe, expect, it, vi } from "vitest";

vi.mock("../src/core/tools/helpers.js", () => ({
  resolveWindowsShell: () => ({ isBash: false, shellPath: "powershell.exe" }),
}));

import {
  extractSubagentMemoryCandidates,
  surfaceSubagentMemoryCandidates,
  MAX_MEMORY_CANDIDATES_KEPT,
} from "../src/core/tools/subagentMemoryCandidates.js";
import { SUBAGENT_SYSTEM_PROMPTS } from "../src/core/prompts.js";
import { getSystemPrompt } from "../src/core/config/base.js";

const validEntry = {
  content: "Tests run with bun --bun x vitest run",
  scope: "project",
  confidence: 0.9,
  evidence: "package.json scripts.test",
};

describe("extractSubagentMemoryCandidates", () => {
  it("returns none when the report has no marker", () => {
    expect(extractSubagentMemoryCandidates("# REPORT\n- Status: Completed").status).toBe("none");
  });

  it("returns empty for an explicit empty proposal", () => {
    const report = "# REPORT\n- Status: Completed\nMEMORY_CANDIDATES []";
    expect(extractSubagentMemoryCandidates(report).status).toBe("empty");
  });

  it("extracts valid candidates and clamps confidence into [0, 1]", () => {
    const report = `report text\nMEMORY_CANDIDATES ${JSON.stringify([
      validEntry,
      { ...validEntry, content: "second fact", confidence: 1.4 },
    ])}`;
    const extraction = extractSubagentMemoryCandidates(report);
    expect(extraction.status).toBe("ok");
    if (extraction.status !== "ok") return;
    expect(extraction.dropped).toBe(0);
    expect(extraction.candidates).toHaveLength(2);
    expect(extraction.candidates[0]).toEqual(validEntry);
    expect(extraction.candidates[1]?.confidence).toBe(1);
  });

  it("tolerates trailing prose after the JSON array", () => {
    const report = `MEMORY_CANDIDATES ${JSON.stringify([validEntry])} — let me know if unclear`;
    const extraction = extractSubagentMemoryCandidates(report);
    expect(extraction.status).toBe("ok");
    if (extraction.status !== "ok") return;
    expect(extraction.candidates).toHaveLength(1);
  });

  it("drops invalid entries: bad scope, missing evidence/confidence, empty or oversize content, non-objects", () => {
    const report = `MEMORY_CANDIDATES ${JSON.stringify([
      validEntry,
      { ...validEntry, scope: "world" },
      { content: "no evidence", scope: "project", confidence: 0.9 },
      { content: "no confidence", scope: "project", evidence: "x.ts:1" },
      { content: "   ", scope: "project", confidence: 0.9, evidence: "x.ts:1" },
      { content: "x".repeat(1001), scope: "project", confidence: 0.9, evidence: "x.ts:1" },
      "just a string",
    ])}`;
    const extraction = extractSubagentMemoryCandidates(report);
    expect(extraction.status).toBe("ok");
    if (extraction.status !== "ok") return;
    expect(extraction.candidates).toEqual([validEntry]);
    expect(extraction.dropped).toBe(6);
  });

  it(`keeps at most ${MAX_MEMORY_CANDIDATES_KEPT} candidates and counts overflow as dropped`, () => {
    const many = Array.from({ length: MAX_MEMORY_CANDIDATES_KEPT + 2 }, (_, i) => ({
      ...validEntry,
      content: `fact ${i}`,
    }));
    const extraction = extractSubagentMemoryCandidates(`MEMORY_CANDIDATES ${JSON.stringify(many)}`);
    expect(extraction.status).toBe("ok");
    if (extraction.status !== "ok") return;
    expect(extraction.candidates).toHaveLength(MAX_MEMORY_CANDIDATES_KEPT);
    expect(extraction.dropped).toBe(2);
  });

  it("reports malformed JSON instead of throwing", () => {
    const extraction = extractSubagentMemoryCandidates("MEMORY_CANDIDATES [{not json");
    expect(extraction.status).toBe("malformed");
    const noArray = extractSubagentMemoryCandidates("MEMORY_CANDIDATES none");
    expect(noArray.status).toBe("malformed");
  });
});

describe("surfaceSubagentMemoryCandidates", () => {
  it("leaves reports without proposals byte-identical", () => {
    const plain = "# REPORT\n- Status: Completed";
    expect(surfaceSubagentMemoryCandidates(plain)).toBe(plain);
    const empty = `${plain}\nMEMORY_CANDIDATES []`;
    expect(surfaceSubagentMemoryCandidates(empty)).toBe(empty);
  });

  it("appends a parent-facing section with validated candidates and dropped count", () => {
    const report = `# REPORT\nMEMORY_CANDIDATES ${JSON.stringify([
      validEntry,
      { ...validEntry, scope: "bogus" },
    ])}`;
    const surfaced = surfaceSubagentMemoryCandidates(report);
    expect(surfaced.startsWith(report)).toBe(true);
    expect(surfaced).toContain("## MEMORY CANDIDATES (subagent proposal — parent validates & persists)");
    expect(surfaced).toContain('"content": "Tests run with bun --bun x vitest run"');
    expect(surfaced).toContain("1 candidate(s) dropped as invalid");
    expect(surfaced).toContain("save_shared_memory");
  });

  it("surfaces malformed blocks raw with a verify-manually warning", () => {
    const report = "# REPORT\nMEMORY_CANDIDATES [{broken";
    const surfaced = surfaceSubagentMemoryCandidates(report);
    expect(surfaced).toContain("## MEMORY CANDIDATES (malformed block from subagent — verify manually)");
    expect(surfaced).toContain("[{broken");
  });
});

describe("memory handoff prompt contract", () => {
  it("every subagent prompt instructs the MEMORY_CANDIDATES proposal and read-only posture", () => {
    for (const [name, body] of Object.entries(SUBAGENT_SYSTEM_PROMPTS)) {
      expect(body, `${name} must instruct MEMORY_CANDIDATES emission`).toContain(
        'MEMORY_CANDIDATES [{"content":"<durable fact>"',
      );
      expect(body, `${name} must state read-only long-term memory`).toContain(
        "read-only for long-term memory",
      );
    }
  });

  it("primary prompt instructs MEMORY_HANDOFF validation + persistence", () => {
    const prompt = getSystemPrompt();
    expect(prompt).toContain("MEMORY_HANDOFF");
    expect(prompt).toContain("candidates are proposals, never auto-truth");
  });
});
