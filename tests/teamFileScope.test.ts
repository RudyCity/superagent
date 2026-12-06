import { describe, expect, it } from "vitest";
import {
  narrowFileScope,
  normalizeScopeEntries,
  renderFileScopeBlock,
} from "../src/core/team/teamFileScope.js";

describe("team file scope narrowing", () => {
  it("normalizes slashes, trailing separators and duplicates", () => {
    expect(normalizeScopeEntries(["src\\core\\", "src/core", "  ", "docs/"])).toEqual(["src/core", "docs"]);
    expect(normalizeScopeEntries(undefined)).toEqual([]);
  });

  it("inherits the claimed task scope when the spawn named none", () => {
    const result = narrowFileScope(undefined, ["src/core/memoryLifecycle.ts"]);
    expect(result.scope).toEqual(["src/core/memoryLifecycle.ts"]);
    expect(result.narrowed).toBe(false);
  });

  it("keeps the spawn scope when the task declares none", () => {
    expect(narrowFileScope(["src/core/team"], undefined).scope).toEqual(["src/core/team"]);
  });

  it("never widens the spawn scope with the task scope", () => {
    // Spawn: repo-wide. Task: one directory. Effective must be the task's file.
    const result = narrowFileScope(["src/**"], ["src/core/memoryLifecycle.ts"]);
    expect(result.scope).toEqual(["src/core/memoryLifecycle.ts"]);
  });

  it("drops explicit entries the task scope does not allow", () => {
    const result = narrowFileScope(["src/core/team", "docs/plans"], ["src/core/team"]);
    expect(result.scope).toEqual(["src/core/team"]);
    expect(result.dropped).toEqual(["docs/plans"]);
    expect(result.narrowed).toBe(true);
  });

  it("falls back to the explicit spawn scope when the two are disjoint", () => {
    const result = narrowFileScope(["docs/plans"], ["src/core/team"]);
    expect(result.scope).toEqual(["docs/plans"]);
    expect(result.narrowed).toBe(false);
  });

  it("renders an enforced-scope block that states where the scope came from", () => {
    const taskBlock = renderFileScopeBlock(["src/core/team"], true);
    expect(taskBlock).toContain("## FILE SCOPE (Enforced)");
    expect(taskBlock).toContain("src/core/team");
    expect(taskBlock).toContain("board task you claimed");
    expect(renderFileScopeBlock([], true)).toBe("");
  });
});
