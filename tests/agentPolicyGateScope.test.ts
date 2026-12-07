import { describe, expect, it } from "vitest";
import fs from "fs";
import path from "path";

// Guards the scoped approval gate: read-only work may proceed after the intent
// statement, while stop-and-wait confirmation is reserved for ambiguous or
// risky work. A blanket "stop on every prompt" rule would deadlock daemon,
// gateway and T-Line flows.
const repoRoot = process.cwd();
const read = (relativePath: string): string =>
  fs.readFileSync(path.join(repoRoot, relativePath), "utf8");

describe("agent approval gate scope", () => {
  it("scopes the workspace gate to risky or ambiguous work", () => {
    const agents = read(".agents/AGENTS.md");
    expect(agents).toContain("Explicit low-risk requests proceed directly");
    expect(agents).toContain(
      "only when intent is materially ambiguous or the action is destructive"
    );
  });

  it("keeps instruction-fidelity free of a blanket stop on every prompt", () => {
    const skill = read(".agents/skills/instruction-fidelity/SKILL.md");
    expect(skill).toContain("explicit low-risk requests proceed directly");
    expect(skill).toContain("berhenti hanya bila ambigu/berisiko");
    expect(skill).not.toContain("STRICTLY FORBIDDEN from immediately invoking");
    expect(skill).not.toContain("DILARANG LANGSUNG MEMANGGIL WRITE/EDIT TOOLS");

    const refsDir = path.join(repoRoot, ".agents", "skills", "instruction-fidelity", "references");
    for (const file of fs.readdirSync(refsDir)) {
      if (!file.endsWith(".md")) continue;
      const refBody = fs.readFileSync(path.join(refsDir, file), "utf8");
      expect(refBody, file).not.toContain("strictly prohibited from immediately executing tools");
      expect(refBody, file).not.toContain("STRICTLY FORBIDDEN from immediately invoking");
      expect(refBody, file).not.toContain("DILARANG LANGSUNG MEMANGGIL WRITE/EDIT TOOLS");
    }
  });

  it("enforces quick turn contract, bukti sc, anti-loop circuit breaker, Option C next steps, and Single-Agent Runtime alignment", () => {
    const skill = read(".agents/skills/instruction-fidelity/SKILL.md");
    expect(skill).toContain("Quick Turn Contract");
    expect(skill).toContain("Finish-to-Done Invariant");
    expect(skill).toContain("End-to-End Persistence");
    expect(skill).toContain("Skill Composition");
    expect(skill).toContain("Bukti SC Bila Perlu");
    expect(skill).toContain("Circuit Breaker Anti-Loop");
    expect(skill).toContain("Compact Decision Table");
    expect(skill).not.toContain("Master Agent");

    const refsDir = path.join(repoRoot, ".agents", "skills", "instruction-fidelity", "references");
    expect(fs.existsSync(path.join(refsDir, "turn-output-examples.md"))).toBe(true);
    for (const file of fs.readdirSync(refsDir)) {
      if (!file.endsWith(".md")) continue;
      const refBody = fs.readFileSync(path.join(refsDir, file), "utf8");
      expect(refBody, file).not.toContain("Master Agent");
    }

    const evals = JSON.parse(read(".agents/skills/instruction-fidelity/evals/evals.json"));
    expect(evals.skill_name).toBe("instruction-fidelity");
    expect(Array.isArray(evals.evals)).toBe(true);
    expect(evals.evals.length).toBeGreaterThanOrEqual(5);
  });

  it("does not reintroduce a blanket stop rule in any workspace skill", () => {
    const skillsDir = path.join(repoRoot, ".agents", "skills");
    const offenders: string[] = [];
    for (const entry of fs.readdirSync(skillsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const skillPath = path.join(skillsDir, entry.name, "SKILL.md");
      if (!fs.existsSync(skillPath)) continue;
      const body = fs.readFileSync(skillPath, "utf8");
      const blanket = /on every (new )?(user )?prompt[\s\S]{0,160}?\b(STOP|wait)\b/i.test(body);
      if (blanket && !/(low-risk|berisiko rendah)/i.test(body)) offenders.push(entry.name);
    }
    expect(offenders).toEqual([]);
  });
});
