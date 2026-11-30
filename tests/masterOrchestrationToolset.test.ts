/**
 * Regression tests for subagent toolset side-effect constraints.
 *
 * The retired Master tier curated an orchestration-only toolset; those
 * assertions were removed with the tier. The subagent constraints below are
 * still enforced by the single-mode runtime: read-only roles must never gain
 * shell execution or direct memory writes.
 */
import { describe, it, expect } from "vitest";

describe("Subagent read-only toolsets do not include shell", () => {
  it("reviewer does not have bash/run_command", async () => {
    const { subagentToolsets } = await import("../src/core/tools/toolsets.js");
    const reviewer = subagentToolsets.reviewer || [];
    const names = new Set(reviewer.map((t) => t.name));
    expect(names.has("run_command")).toBe(false);
    expect(names.has("bash")).toBe(false);
  });

  it("researcher does not have bash/run_command", async () => {
    const { subagentToolsets } = await import("../src/core/tools/toolsets.js");
    const researcher = subagentToolsets.researcher || [];
    const names = new Set(researcher.map((t) => t.name));
    expect(names.has("run_command")).toBe(false);
    expect(names.has("bash")).toBe(false);
  });

  it("security-engineer does not have bash/run_command", async () => {
    const { subagentToolsets } = await import("../src/core/tools/toolsets.js");
    const sec = subagentToolsets["security-engineer"] || [];
    const names = new Set(sec.map((t) => t.name));
    expect(names.has("run_command")).toBe(false);
    expect(names.has("bash")).toBe(false);
  });
});

describe("Memory review tools stay out of subagent toolsets", () => {
  it("registers memory review tools for the single-agent toolset, never subagents", async () => {
    const { superagentToolset, subagentToolsets } = await import("../src/core/tools/toolsets.js");
    const protectedMemoryTools = ["rmemory_revise", "rmemory_review", "rmemory_retention_review", "rmemory_task_summary"];
    const superagent = new Set(superagentToolset.map(tool => tool.name));
    for (const name of protectedMemoryTools) {
      expect(superagent.has(name), `Single-agent toolset should include ${name}`).toBe(true);
      for (const [tier, tools] of Object.entries(subagentToolsets)) {
        expect(tools.some(tool => tool.name === name), `${tier} must not include ${name}`).toBe(false);
      }
    }
  });
});
