import { describe, expect, it, vi } from "vitest";

vi.mock("../src/core/tools/helpers.js", () => ({
  resolveWindowsShell: () => ({ isBash: false, shellPath: "powershell.exe" }),
}));

import { getSystemPrompt } from "../src/core/config/base.js";
import { SUBAGENT_SYSTEM_PROMPTS } from "../src/core/prompts.js";

describe("instruction-fidelity execution contract", () => {
  const prompt = getSystemPrompt();

  it("renders as the first system-prompt block, ahead of the role definition", () => {
    expect(prompt.startsWith("# EXECUTION CONTRACT")).toBe(true);
    expect(prompt.indexOf("# EXECUTION CONTRACT")).toBeLessThan(prompt.indexOf("# ROLE"));
    expect(prompt.match(/# EXECUTION CONTRACT/g)).toHaveLength(1);
  });

  it("states the fidelity laws in full instead of a pointer-only stub", () => {
    for (const rule of [
      "INTENT_CONFIRM",
      "ACTION_GATE",
      "MINIMAL_BLAST_RADIUS",
      "ZERO_OMISSION",
      "NEGATIVE_CONSTRAINTS",
      "EVIDENCE_GATED",
      "DELEGATION_FIDELITY",
    ]) {
      expect(prompt).toContain(rule);
    }
    expect(prompt).toContain("Never claim completion without observed build/test/command/artifact output");
    expect(prompt).toContain("Delegation never dilutes constraints");
  });

  it("references the full contract and keeps the gate scoped to risky or ambiguous work", () => {
    expect(prompt).toContain('use_skill("instruction-fidelity")');
    expect(prompt).toContain("Explicit low-risk requests proceed directly");
    // A blanket stop on every turn would deadlock daemon, gateway and T-Line flows.
    expect(prompt).not.toContain("on every prompt");
  });
});

describe("result-first narration before tool calls", () => {
  const prompt = getSystemPrompt();

  it("requires pre-tool text to lead with the previous tool result in the primary prompt", () => {
    expect(prompt).toContain("must lead with the previous tool result (key finding/count/error/file:line)");
    expect(prompt).toContain("how it changes the next action");
    expect(prompt).toContain("Never restate intent/scope/plan per step");
    expect(prompt).toContain("audit result → decision from the text alone");
  });

  it("carries RESULT_FIRST_NARRATION in every subagent prompt that uses EXECUTION_ORDER", () => {
    for (const [name, body] of Object.entries(SUBAGENT_SYSTEM_PROMPTS)) {
      if (body.includes("EXECUTION_ORDER:")) {
        expect(body, name).toContain("RESULT_FIRST_NARRATION");
        expect(body, name).toContain("what the PREVIOUS tool result returned");
      }
    }
    // Roles routed through READ_ONLY_GATEWAY_RULES get the result-led
    // progress-update wording instead of the EXECUTION_ORDER bullet.
    expect(SUBAGENT_SYSTEM_PROMPTS.researcher).toContain(
      "led by what the previous tool result returned (key finding/count/error/file:line)",
    );
  });
});

describe("subagent execution contract", () => {
  const entries = Object.entries(SUBAGENT_SYSTEM_PROMPTS);

  it("covers every subagent role", () => {
    expect(entries.map(([name]) => name).sort()).toEqual([
      "architect",
      "chrome-agent",
      "coder",
      "data-analyst",
      "devops-engineer",
      "docs-writer",
      "general",
      "performance-engineer",
      "researcher",
      "reviewer",
      "security-engineer",
      "software-tester",
      "writer",
    ]);
  });

  it("opens every subagent prompt with the contract and keeps the role body intact", () => {
    for (const [name, body] of entries) {
      expect(body.startsWith("# EXECUTION CONTRACT"), name).toBe(true);
      expect(body.match(/# EXECUTION CONTRACT/g), name).toHaveLength(1);
      expect(body.indexOf("# EXECUTION CONTRACT"), name).toBeLessThan(body.indexOf("# ROLE"));
      // The derived wrapper prepends one block and must not strip the role body.
      expect(body.length, name).toBeGreaterThan(5_000);
    }
    expect(SUBAGENT_SYSTEM_PROMPTS.coder).toContain("SUBAGENT: Execute only the assigned atomic objective");
    expect(SUBAGENT_SYSTEM_PROMPTS.researcher).toContain("Read-only");
  });
});
