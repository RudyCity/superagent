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
