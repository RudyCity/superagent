/**
 * teamScopeLock.test.ts — two tasks in progress must not be told to write the
 * same paths. The matcher is conservative on purpose: a false positive costs one
 * refused claim, a false negative costs a lost edit.
 */
import { describe, expect, it } from "vitest";

import { findScopeConflict, normalizeScopeEntry, scopeEntriesOverlap } from "../src/core/team/teamScopeLock.js";

describe("normalizeScopeEntry", () => {
  it("folds separators, ./ and case so Windows and POSIX spellings meet", () => {
    expect(normalizeScopeEntry(" .\\src\\Core\\Tools.ts ")).toBe("src/core/tools.ts");
    expect(normalizeScopeEntry("src/core/")).toBe("src/core");
    expect(normalizeScopeEntry("src//core///a.ts")).toBe("src/core/a.ts");
  });
});

describe("scopeEntriesOverlap", () => {
  it("matches identical paths and directories that contain each other", () => {
    expect(scopeEntriesOverlap("src/a.ts", "src/a.ts")).toBe(true);
    expect(scopeEntriesOverlap("src/core", "src/core/team/teamStore.ts")).toBe(true);
    expect(scopeEntriesOverlap("src/core/**", "src/core/team/teamStore.ts")).toBe(true);
  });

  it("does not match sibling files or a shared string prefix", () => {
    expect(scopeEntriesOverlap("src/a.ts", "src/ab.ts")).toBe(false);
    expect(scopeEntriesOverlap("src/core/a.ts", "src/core/b.ts")).toBe(false);
  });

  it("lets a glob decide against a literal path", () => {
    expect(scopeEntriesOverlap("src/*.ts", "src/core.ts")).toBe(true);
    expect(scopeEntriesOverlap("src/*.ts", "src/core/a.ts")).toBe(false);
    expect(scopeEntriesOverlap("**/*.ts", "src/core/a.ts")).toBe(true);
    expect(scopeEntriesOverlap("src/**/*.ts", "src/a.ts")).toBe(true);
  });

  it("treats two globs as conflicting when their literal halves overlap", () => {
    expect(scopeEntriesOverlap("src/**", "src/core/*.ts")).toBe(true);
    expect(scopeEntriesOverlap("tests/**", "src/**")).toBe(false);
  });
});

describe("findScopeConflict", () => {
  it("reports the task and the pair of entries that overlap", () => {
    const conflict = findScopeConflict(["src/core/team/teamStore.ts"], [
      { taskId: "t1", scope: ["src/core/**"] },
    ]);

    expect(conflict).toEqual({
      taskId: "t1",
      candidateEntry: "src/core/team/teamStore.ts",
      heldEntry: "src/core/**",
    });
  });

  it("ignores tasks whose scopes are disjoint", () => {
    expect(findScopeConflict(["src/api/a.ts"], [
      { taskId: "t1", scope: ["src/core/**"] },
      { taskId: "t2", scope: [] },
    ])).toBeUndefined();
  });
});
