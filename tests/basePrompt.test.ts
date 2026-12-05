import { describe, expect, it, vi } from "vitest";

vi.mock("../src/core/tools/helpers.js", () => ({
  resolveWindowsShell: () => ({ isBash: false, shellPath: "powershell.exe" }),
}));

import { getSystemPrompt } from "../src/core/config/base.js";
import { SUBAGENT_SYSTEM_PROMPTS } from "../src/core/prompts.js";

describe("base system prompt", () => {
  it("encourages evidence-led creative problem solving without prescribing hidden reasoning", () => {
    const prompt = getSystemPrompt();

    expect(prompt).toContain("# CREATIVE PROBLEM SOLVING");
    expect(prompt).toContain("Evidence > Inference");
    expect(prompt).toContain("deep private reasoning");
    expect(prompt).toContain("2-3 materially different approaches");
    expect(prompt).not.toContain("Mental MCTS & UCB");
    expect(prompt).not.toContain("Maximum Compression Mode");
  });

  it("enforces project completion summary and conclusion rules", () => {
    const prompt = getSystemPrompt();
    expect(prompt).toContain("PROJECT_COMPLETION_SUMMARY");
    expect(prompt).toContain("Outcome & goal");
    expect(prompt).toContain("3. CONCLUSION: project completion conclusion");
  });
});

describe("subagent reasoning prompt", () => {
  it("keeps subagents scoped to the assigned atomic objective", () => {
    expect(SUBAGENT_SYSTEM_PROMPTS.coder).toContain("SUBAGENT: Execute only the assigned atomic objective");
    expect(SUBAGENT_SYSTEM_PROMPTS.coder).not.toContain("May spawn subagents recursively");
  });

  it("enforces completion conclusions in subagent prompts", () => {
    expect(SUBAGENT_SYSTEM_PROMPTS.coder).toContain("PROJECT_COMPLETION_SUMMARY");
    expect(SUBAGENT_SYSTEM_PROMPTS.coder).toContain("- Conclusion: [concise completion summary");
    expect(SUBAGENT_SYSTEM_PROMPTS.researcher).toContain("- Conclusion: [concise completion summary");
  });
});
