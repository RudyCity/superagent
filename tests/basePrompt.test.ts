import { describe, expect, it, vi } from "vitest";

vi.mock("../src/core/tools/helpers.js", () => ({
  resolveWindowsShell: () => ({ isBash: false, shellPath: "powershell.exe" }),
}));

import { getSystemPrompt } from "../src/core/config/base.js";
import { MASTER_AGENT_SYSTEM_PROMPT, CHROME_EXTENSION_SYSTEM_PROMPT } from "../src/core/prompts.js";
import { SUBAGENT_SYSTEM_PROMPTS, SUPERAGENT_SYSTEM_PROMPT } from "../src/core/prompts.js";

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
    expect(prompt).toContain("4. CONCLUSION: project completion conclusion");
  });
});

describe("tier reasoning prompt", () => {
  it("uses bounded divergent thinking for open-ended work", () => {
    expect(MASTER_AGENT_SYSTEM_PROMPT).toContain("CREATIVE_RANGE");
    expect(MASTER_AGENT_SYSTEM_PROMPT).toContain("2-3 materially different options");
    expect(MASTER_AGENT_SYSTEM_PROMPT).toContain("REASONING_PRIVACY");
  });

  it("assigns decision rights to the correct tier", () => {
    expect(MASTER_AGENT_SYSTEM_PROMPT).toContain("MASTER: Own decomposition");
    expect(SUPERAGENT_SYSTEM_PROMPT("feature", "branch", "worktree")).toContain("SUPERAGENT: Own technical design");
    expect(SUBAGENT_SYSTEM_PROMPTS.coder).toContain("SUBAGENT: Execute only the assigned atomic objective");
    expect(SUBAGENT_SYSTEM_PROMPTS.coder).not.toContain("May spawn subagents recursively");
  });

  it("enforces completion conclusion across Master, Superagent, and Subagent tiers", () => {
    expect(MASTER_AGENT_SYSTEM_PROMPT).toContain("PROJECT_COMPLETION_SUMMARY");
    expect(MASTER_AGENT_SYSTEM_PROMPT).toContain("Complete plain-text summary and project completion conclusion");
    const superagentPrompt = SUPERAGENT_SYSTEM_PROMPT("feature", "branch", "worktree");
    expect(superagentPrompt).toContain("PROJECT_COMPLETION_SUMMARY");
    expect(superagentPrompt).toContain("- Conclusion: [structured completion summary");
    expect(SUBAGENT_SYSTEM_PROMPTS.coder).toContain("PROJECT_COMPLETION_SUMMARY");
    expect(SUBAGENT_SYSTEM_PROMPTS.coder).toContain("- Conclusion: [concise completion summary");
    expect(SUBAGENT_SYSTEM_PROMPTS.researcher).toContain("- Conclusion: [concise completion summary");
  });

  it("enforces intent-based tool discovery and routing in MASTER_AGENT_SYSTEM_PROMPT", () => {
    expect(MASTER_AGENT_SYSTEM_PROMPT).toContain("INTENT_TOOL_ROUTING");
    expect(MASTER_AGENT_SYSTEM_PROMPT).toContain("NEVER wait for explicit tool names");
    expect(MASTER_AGENT_SYSTEM_PROMPT).toContain("list_tools({intent");
    expect(MASTER_AGENT_SYSTEM_PROMPT).toContain("describe_tool({names:[");
    expect(MASTER_AGENT_SYSTEM_PROMPT).toContain("ANALYZE & ROUTE");
  });

  it("puts the ordered execution contract first for every executing tier", () => {
    const prompts = [
      MASTER_AGENT_SYSTEM_PROMPT,
      SUPERAGENT_SYSTEM_PROMPT("feature", "branch", "worktree"),
      CHROME_EXTENSION_SYSTEM_PROMPT,
      SUBAGENT_SYSTEM_PROMPTS.coder,
    ];
    for (const prompt of prompts) {
      expect(prompt).toContain("EXECUTION_ORDER");
      expect(prompt).toContain("READ_BEFORE_EDIT");
      expect(prompt).toContain("TOOL_INTEGRITY");
    }
  });

  it("does not forbid markdown that the active renderer supports", () => {
    const prompts = [
      MASTER_AGENT_SYSTEM_PROMPT,
      SUPERAGENT_SYSTEM_PROMPT("feature", "branch", "worktree"),
      CHROME_EXTENSION_SYSTEM_PROMPT,
    ];
    for (const prompt of prompts) {
      expect(prompt).toContain("Match the active renderer");
      expect(prompt).not.toContain("No markdown headings");
    }
  });
});
