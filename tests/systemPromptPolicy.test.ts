import { describe, expect, it } from "vitest";
import type { Message } from "../src/core/conversation.js";
import {
  getCurrentSkillQuery, getModeGuidance, getToolDiscoveryGuidance,
  getExecutionGuidance,
} from "../src/core/agent/SystemPromptPolicy.js";

describe("system prompt runtime policy", () => {
  it("uses only the current user request for skill selection", () => {
    const messages = [
      { role: "user", content: "Audit browser integrations", timestamp: 1 },
      { role: "assistant", content: "Browser audit completed", timestamp: 2 },
      { role: "user", content: "Fix backend API rate limiting", timestamp: 3 },
      { role: "assistant", content: "Working...", timestamp: 4 },
    ] as Message[];
    expect(getCurrentSkillQuery(messages)).toBe("Fix backend API rate limiting");
    expect(getCurrentSkillQuery([{ role: "user", content: [{ type: "text", text: "Check UI" }], timestamp: 1 }])).toBe("Check UI");
    expect(getCurrentSkillQuery([])).toBe("");
  });

  it("keeps the substantive task for a bare continuation prompt", () => {
    const msgs = [
      { role: "user", content: "Implement Motion Studio new effects", timestamp: 1 },
      { role: "assistant", content: "Phase 1 done", timestamp: 2 },
      { role: "user", content: "lanjut", timestamp: 3 },
    ] as Message[];
    expect(getCurrentSkillQuery(msgs)).toBe("Implement Motion Studio new effects lanjut");
    msgs.push({ role: "user", content: "audit security now", timestamp: 4 });
    expect(getCurrentSkillQuery(msgs)).toBe("audit security now");
  });
  it("keeps Q&A read-only and does not demand code tools without evidence", () => {
    const ask = getModeGuidance("ask", true);
    expect(ask).toContain("Answer directly");
    expect(ask).toContain("Do not edit");
    expect(ask).not.toContain("immediately to inspect");
    expect(ask).toContain("switch_mode");
    expect(getModeGuidance("ask", false)).not.toContain("switch_mode");
  });

  it("does not advertise discovery tools outside authorized catalog or subagent tier", () => {
    expect(getToolDiscoveryGuidance("single", [])).toBe("");
    expect(getToolDiscoveryGuidance("subagent", ["describe_tool", "list_tools"])).toBe("");
    const noCatalog = getToolDiscoveryGuidance("single", ["describe_tool"]);
    expect(noCatalog).not.toContain("For unknown tool names");
    expect(noCatalog).toContain("authorized/described tools");
    expect(getToolDiscoveryGuidance("single", ["describe_tool", "list_tools"])).toContain("File calls require arrays");
  });

  it("uses a smaller discovery prompt for Q&A and retains tool permission gates", () => {
    const tools = ["describe_tool", "list_tools"];
    const full = getToolDiscoveryGuidance("single", tools, "implement");
    const ask = getToolDiscoveryGuidance("single", tools, "ask");
    expect(ask.length).toBeLessThan(full.length / 2);
    expect(ask).toContain("authorized tools");
    expect(full).toContain("replace_file_content");
    expect(full).toContain("apply_patch");
    expect(full).toContain("Infer user intent automatically without waiting for explicit tool names");
    // Single-agent is the only tier: a legacy "master" argument must behave like
    // the primary agent and never advertise retired orchestration routing.
    const legacyMaster = getToolDiscoveryGuidance("master", tools, "implement");
    expect(legacyMaster).not.toContain("Master routing:");
    expect(legacyMaster).not.toContain("invoke_superagent");
  });

  it("requires explicit completion evidence and preserves goal mode partial status", () => {
    const goal = getExecutionGuidance("500", true, true);
    expect(goal).toContain("GOAL_COMPLETE");
    expect(goal).toContain("GOAL_PARTIAL");
    expect(goal).toContain("Never override loop guards");
    expect(goal).toContain("observed results");
    expect(goal).toContain("subagent results");
    const question = getExecutionGuidance("3", false, false);
    expect(question).not.toContain("GOAL_COMPLETE");
    expect(question).not.toContain("Delegate");
    expect(question).toContain("Stop when the request is answered");
  });

  it("prioritizes parallel team execution and anti-loop circuit breaker when preferParallel is set", () => {
    const parallel = getExecutionGuidance("500", true, false, true);
    expect(parallel).toContain("PARALLEL TEAM FIRST");
    expect(parallel).toContain("disjoint fileScope");
    expect(parallel).toContain("invoke_subagent");
    expect(parallel).toContain("CIRCUIT BREAKER");
    expect(parallel).toContain("same approach fails twice");
    // without delegation tools the parallel directive must not be advertised
    const noDelegate = getExecutionGuidance("500", false, false, true);
    expect(noDelegate).not.toContain("PARALLEL TEAM FIRST");
    expect(noDelegate).toContain("CIRCUIT BREAKER");
    // default (solo) path keeps the softer delegation hint, still anti-loop
    const solo = getExecutionGuidance("500", true, false);
    expect(solo).not.toContain("PARALLEL TEAM FIRST");
    expect(solo).toContain("Delegate independent substantial work when useful");
    expect(solo).toContain("CIRCUIT BREAKER");
  });

  it("surfaces parallel preference in mode guidance only when requested", () => {
    expect(getModeGuidance("implement", true, "heuristic", "complex task", true)).toContain("Parallel team execution preferred");
    expect(getModeGuidance("implement", true, "heuristic", "complex task")).not.toContain("Parallel team execution preferred");
    expect(getModeGuidance("ask", true, "heuristic", "question", false)).not.toContain("Parallel team execution preferred");
  });

  it("includes the delegation template and reviewer pipeline only on the parallel+delegate path", () => {
    const parallel = getExecutionGuidance("500", true, false, true);
    expect(parallel).toContain("Delegation template");
    expect(parallel).toContain("role/typeName");
    expect(parallel).toContain("objective=");
    expect(parallel).toContain("deliverable=");
    expect(parallel).toContain("verification=");
    expect(parallel).toContain("report=");
    expect(parallel).toContain("Coder->reviewer pipeline");
    expect(parallel).toContain("independent reviewer (or tester) subagent must verify");
    expect(parallel).toContain("cross-check subagent evidence");
    const solo = getExecutionGuidance("500", true, false);
    expect(solo).not.toContain("PARALLEL TEAM FIRST");
    expect(solo).not.toContain("Delegation template");
    expect(solo).not.toContain("Coder->reviewer pipeline");
    const noDelegate = getExecutionGuidance("500", false, false, true);
    expect(noDelegate).not.toContain("Delegation template");
    expect(noDelegate).not.toContain("Coder->reviewer pipeline");
  });

  it("circuit breaker mentions obeying a runtime mid-turn nudge", () => {
    for (const guidance of [
      getExecutionGuidance("500", true, false, true),
      getExecutionGuidance("500", true, false),
      getExecutionGuidance("500", false, false),
    ]) {
      expect(guidance).toContain("same approach fails twice");
      expect(guidance).toContain("runtime nudge");
      expect(guidance).toContain("mid-turn");
      expect(guidance).toContain("rather than arguing with it");
    }
  });

  it("shows preferParallelReason only when preferParallel is true", () => {
    const withReason = getModeGuidance("implement", true, "heuristic", "complex task", true, "decomposable across 3 files");
    expect(withReason).toContain("Parallel team execution preferred");
    expect(withReason).toContain("(reason: decomposable across 3 files)");
    const noReason = getModeGuidance("implement", true, "heuristic", "complex task", true);
    expect(noReason).toContain("Parallel team execution preferred");
    expect(noReason).not.toContain("(reason:");
    const soloWithReason = getModeGuidance("implement", true, "heuristic", "complex task", false, "decomposable across 3 files");
    expect(soloWithReason).not.toContain("Parallel team execution preferred");
    expect(soloWithReason).not.toContain("(reason: decomposable across 3 files)");
  });
});
