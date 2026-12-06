import { beforeAll, describe, expect, it } from "vitest";
import { bootstrapSubagentTypes } from "../src/core/tools/index.js";
import { subagentTypes } from "../src/core/tools/state.js";
import { resolveBaseTypeFromTypeName, resolveSubagentToolset } from "../src/core/tools/toolsets.js";

const NEW_ROLES = [
  "architect",
  "docs-writer",
  "devops-engineer",
  "performance-engineer",
  "data-analyst",
] as const;

function toolNames(tools: Array<{ name: string }>): string[] {
  return tools.map((tool) => tool.name);
}

beforeAll(async () => {
  await bootstrapSubagentTypes();
});

describe("expanded default subagent roster", () => {
  it("registers every new role with a description, a prompt and a toolset", () => {
    for (const role of NEW_ROLES) {
      const type = subagentTypes.get(role);
      expect(type, role).toBeDefined();
      expect(type!.description.length, role).toBeGreaterThan(40);
      expect(type!.systemPrompt, role).toContain("# ROLE");
      expect(type!.systemPrompt, role).toContain("# EXECUTION CONTRACT");
      expect(type!.toolset, role).toBeTruthy();
    }
  });

  it("maps each new role onto its registered toolset", () => {
    expect(subagentTypes.get("architect")!.toolset).toBe("researcher");
    for (const role of ["docs-writer", "data-analyst"] as const) {
      expect(subagentTypes.get(role)!.toolset, role).toBe(role);
    }

    const architectTools = toolNames(resolveSubagentToolset("architect", { toolset: "researcher" }));
    expect(architectTools).toContain("read");
    expect(architectTools).not.toContain("write_to_file");
    expect(architectTools).not.toContain("run_command");
  });

  it("maps custom role names onto the same bases by heuristic", () => {
    expect(resolveBaseTypeFromTypeName("solution-architect")).toBe("researcher");
    expect(resolveBaseTypeFromTypeName("devops-engineer")).toBe("coder");
    expect(resolveBaseTypeFromTypeName("site-reliability-sre")).toBe("coder");
    expect(resolveBaseTypeFromTypeName("release-manager")).toBe("coder");
    expect(resolveBaseTypeFromTypeName("docs-maintainer")).toBe("coder");
    // Exact toolset keys resolve to themselves.
    expect(resolveBaseTypeFromTypeName("data-analyst")).toBe("data-analyst");
    expect(resolveBaseTypeFromTypeName("docs-writer")).toBe("docs-writer");
    // Existing mappings must not regress.
    expect(resolveBaseTypeFromTypeName("security-engineer")).toBe("security-engineer");
    expect(resolveBaseTypeFromTypeName("api-reviewer")).toBe("reviewer");
  });
});
