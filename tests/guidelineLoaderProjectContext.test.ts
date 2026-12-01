/**
 * Project-context injection tests.
 *
 * Covers the two gaps reported after the bootstrap audit:
 *  1. The conversational fast path previously disabled project rules entirely
 *     (`includeProjectRules=false`), so AGENTS.md was never visible there.
 *  2. `design.md` / `soul.md` were not recognised by the loader at all.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "fs";
import path from "path";
import os from "os";
import { GuidelineLoader } from "../src/core/agent/GuidelineLoader.js";
import { getWorkspaceFingerprint } from "../src/core/workspaceDiscovery.js";
import { getSettings } from "../src/core/config/jsonConfig.js";

describe("GuidelineLoader — fast path project context", () => {
  let workspace: string;
  let emptyCwd: string;
  let originalCwd: string;

  const build = (includeProjectRules: boolean) =>
    GuidelineLoader.buildFastPathWorkspaceContext(workspace, includeProjectRules);

  beforeEach(() => {
    workspace = fs.mkdtempSync(path.join(os.tmpdir(), "gl-fastpath-"));
    emptyCwd = fs.mkdtempSync(path.join(os.tmpdir(), "gl-empty-cwd-"));
    originalCwd = process.cwd();
    process.chdir(emptyCwd);
  });

  afterEach(() => {
    process.chdir(originalCwd);
    fs.rmSync(workspace, { recursive: true, force: true });
    fs.rmSync(emptyCwd, { recursive: true, force: true });
  });

  it("injects a condensed digest of .agents/AGENTS.md and caps it", () => {
    fs.mkdirSync(path.join(workspace, ".agents"), { recursive: true });
    const longRule = Array.from({ length: 200 }, (_, i) => `RULE-${i + 1}: never skip verification.`).join("\n");
    fs.writeFileSync(path.join(workspace, ".agents", "AGENTS.md"), longRule, "utf-8");

    const out = build(true);

    expect(out).toContain("PROJECT-SCOPED RULES");
    expect(out).toContain("RULE-1:");
    expect(out).toContain("[truncated");
    const ruleSection = out.split("PROJECT-SCOPED RULES")[1].split("\n\n")[0];
    // 40 capped lines + label line + truncation marker.
    expect(ruleSection.split("\n").length).toBeLessThanOrEqual(45);
  });

  it("still returns only workspace facts when project rules are disabled", () => {
    fs.mkdirSync(path.join(workspace, ".agents"), { recursive: true });
    fs.writeFileSync(path.join(workspace, ".agents", "AGENTS.md"), "RULE-ONLY-IN-SCOPED", "utf-8");
    fs.writeFileSync(path.join(workspace, "AGENTS.md"), "ROOT-ONLY", "utf-8");

    const out = build(false);

    expect(out).toContain("ACTIVE WORKSPACE");
    expect(out).not.toContain("RULE-ONLY-IN-SCOPED");
    expect(out).not.toContain("ROOT-ONLY");
  });

  it("injects design.md and soul.md when they exist", () => {
    fs.writeFileSync(path.join(workspace, "design.md"), "PALETTE: slate-900 base, amber accent.", "utf-8");
    fs.writeFileSync(path.join(workspace, "soul.md"), "PERSONA: terse, evidence-first operator.", "utf-8");

    const out = build(true);

    expect(out).toContain("PROJECT DESIGN SYSTEM (design.md)");
    expect(out).toContain("PALETTE: slate-900 base, amber accent.");
    expect(out).toContain("AGENT PERSONA (soul.md)");
    expect(out).toContain("PERSONA: terse, evidence-first operator.");
  });

  it("omits design/persona sections when the documents are absent", () => {
    const out = build(true);
    expect(out).not.toContain("PROJECT DESIGN SYSTEM");
    expect(out).not.toContain("AGENT PERSONA");
  });
});

describe("GuidelineLoader — full guideline path project docs", () => {
  let workspace: string;
  let emptyCwd: string;
  let originalCwd: string;

  const build = () =>
    GuidelineLoader.buildGuidelines({
      workingDirectory: workspace,
      isSimpleTask: true,
      planState: "",
      tier: "subagent",
      skillContentCache: new Map(),
      preloadedSkillKeys: new Set(),
    });

  beforeEach(() => {
    workspace = fs.mkdtempSync(path.join(os.tmpdir(), "gl-full-"));
    emptyCwd = fs.mkdtempSync(path.join(os.tmpdir(), "gl-empty-cwd-"));
    originalCwd = process.cwd();
    process.chdir(emptyCwd);
  });

  afterEach(() => {
    process.chdir(originalCwd);
    fs.rmSync(workspace, { recursive: true, force: true });
    fs.rmSync(emptyCwd, { recursive: true, force: true });
  });

  it("adds PROJECT DESIGN SYSTEM and AGENT PERSONA blocks", () => {
    fs.writeFileSync(path.join(workspace, "DESIGN.md"), "TYPE: Fraunces display + Söhne text.", "utf-8");
    fs.mkdirSync(path.join(workspace, ".agents"), { recursive: true });
    fs.writeFileSync(path.join(workspace, ".agents", "SOUL.md"), "VOICE: Indonesian, direct, no filler.", "utf-8");

    const out = build();

    expect(out).toMatch(/PROJECT DESIGN SYSTEM \((?:\.agents\/)?(design|DESIGN)\.md\)/);
    expect(out).toContain("TYPE: Fraunces display + Söhne text.");
    expect(out).toMatch(/AGENT PERSONA \((?:\.agents\/)?(soul|SOUL)\.md\)/);
    expect(out).toContain("VOICE: Indonesian, direct, no filler.");
  });

  it("does not change the prompt shape when the optional docs are missing", () => {
    const out = build();
    expect(out).not.toContain("PROJECT DESIGN SYSTEM");
    expect(out).not.toContain("AGENT PERSONA");
  });
});

describe("GuidelineLoader — monorepo docs, skill headers, config budget", () => {
  let workspace: string;
  let emptyCwd: string;
  let originalCwd: string;

  beforeEach(() => {
    workspace = fs.mkdtempSync(path.join(os.tmpdir(), "gl-mono-"));
    emptyCwd = fs.mkdtempSync(path.join(os.tmpdir(), "gl-empty-cwd-"));
    originalCwd = process.cwd();
    process.chdir(emptyCwd);
  });

  afterEach(() => {
    process.chdir(originalCwd);
    fs.rmSync(workspace, { recursive: true, force: true });
    fs.rmSync(emptyCwd, { recursive: true, force: true });
  });

  it("injects per-app design.md from apps/<name>/ with a relative label", () => {
    fs.mkdirSync(path.join(workspace, "apps", "admin"), { recursive: true });
    fs.writeFileSync(path.join(workspace, "apps", "admin", "design.md"), "APP-ACCENT: teal.", "utf-8");

    const out = GuidelineLoader.buildFastPathWorkspaceContext(workspace, true);

    expect(out).toContain("PROJECT DESIGN SYSTEM (apps/admin/design.md)");
    expect(out).toContain("APP-ACCENT: teal.");
  });

  it("shows mandatory skill headers on the fast path without the full body", () => {
    const skillDir = path.join(workspace, ".agents", "skills", "instruction-fidelity");
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(
      path.join(skillDir, "SKILL.md"),
      ["---", "name: instruction-fidelity", "---", "# Instruction Fidelity: The Universal Execution Discipline", "", "BODY_LINE_SHOULD_NOT_BE_INJECTED", "More body."].join("\n"),
      "utf-8"
    );

    const out = GuidelineLoader.buildFastPathWorkspaceContext(workspace, true);

    expect(out).toContain("MANDATORY SKILLS (headers only");
    expect(out).toContain("instruction-fidelity (full text:");
    expect(out).toContain("Instruction Fidelity: The Universal Execution Discipline");
    expect(out).not.toContain("BODY_LINE_SHOULD_NOT_BE_INJECTED");
  });

  it("exposes settings.guidelines.fastPathRulesLines with a sane default", () => {
    const value = getSettings().guidelines?.fastPathRulesLines;
    expect(typeof value).toBe("number");
    expect(value).toBeGreaterThanOrEqual(0);
    expect(value).toBeLessThanOrEqual(300);
  });
});

describe("workspaceDiscovery — optional project docs invalidate the cache", () => {
  it("tracks root design.md and .agents/soul.md even though .agents is an ignored dir", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gl-fingerprint-"));
    try {
      fs.mkdirSync(path.join(dir, ".agents"), { recursive: true });
      fs.writeFileSync(path.join(dir, "design.md"), "PALETTE: one.", "utf-8");
      fs.writeFileSync(path.join(dir, ".agents", "soul.md"), "VOICE: one.", "utf-8");

      const first = await getWorkspaceFingerprint(dir);
      expect(first.fileList).toContain("design.md");
      expect(first.fileList).toContain(".agents/soul.md");

      fs.writeFileSync(path.join(dir, ".agents", "soul.md"), "VOICE: two, much longer than before.", "utf-8");
      const second = await getWorkspaceFingerprint(dir);

      expect(second.fingerprint).not.toBe(first.fingerprint);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 30000);
});
