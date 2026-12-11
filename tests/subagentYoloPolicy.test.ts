import { describe, expect, it } from "vitest";
import {
  AMBIENT_YOLO_INHERIT_ROLES,
  describeSubagentYoloPolicy,
  isSimpleTaskModifyConfirm,
  subagentInheritsAmbientYolo,
} from "../src/core/tools/subagentYoloPolicy.js";

const INHERIT_ROLES = [
  "coder",
  "devops-engineer",
  "performance-engineer",
  "software-tester",
  "chrome-agent",
] as const;

const READ_ONLY_NAMES = [
  "researcher",
  "reviewer",
  "architect",
  "docs-writer",
  "data-analyst",
  "writer",
  "general",
  "security-engineer",
  "unknown-read-only-agent",
] as const;

describe("subagentInheritsAmbientYolo", () => {
  it("inherits ambient YOLO for every listed built-in role", () => {
    for (const role of INHERIT_ROLES) {
      expect(subagentInheritsAmbientYolo(role), role).toBe(true);
      expect(AMBIENT_YOLO_INHERIT_ROLES.has(role), role).toBe(true);
    }
  });

  it("never inherits ambient YOLO for read-only, documentation, data, unknown, and empty names", () => {
    for (const name of READ_ONLY_NAMES) {
      expect(subagentInheritsAmbientYolo(name), name).toBe(false);
    }
    expect(subagentInheritsAmbientYolo(undefined)).toBe(false);
    expect(subagentInheritsAmbientYolo("")).toBe(false);
    expect(subagentInheritsAmbientYolo("   ")).toBe(false);
  });

  it("inherits ambient YOLO for custom command-executing names via heuristics", () => {
    expect(subagentInheritsAmbientYolo("python-coder")).toBe(true);
    expect(subagentInheritsAmbientYolo("migration-coder")).toBe(true);
    expect(subagentInheritsAmbientYolo("qa-tester")).toBe(true);
    expect(subagentInheritsAmbientYolo("solution-architect")).toBe(false);
    expect(subagentInheritsAmbientYolo("api-reviewer")).toBe(false);
    expect(subagentInheritsAmbientYolo("docs-maintainer")).toBe(false);
  });

  it("normalizes case and surrounding whitespace before deciding", () => {
    expect(subagentInheritsAmbientYolo("  CODER  ")).toBe(true);
    expect(subagentInheritsAmbientYolo("  Researcher ")).toBe(false);
  });
});

describe("describeSubagentYoloPolicy", () => {
  it("states inheritance for built-in and heuristic roles", () => {
    for (const role of [...INHERIT_ROLES, "python-coder", "qa-tester", "browser-operator"]) {
      const description = describeSubagentYoloPolicy(role);
      expect(description, role).toMatch(/inherits ambient YOLO mode/i);
      expect(description, role).not.toMatch(/does not inherit/i);
    }
  });

  it("states non-inheritance for read-only roles and missing names", () => {
    for (const name of [...READ_ONLY_NAMES, undefined, ""]) {
      const description = describeSubagentYoloPolicy(name);
      expect(description).toMatch(/does not inherit ambient YOLO mode/i);
      expect(description).not.toMatch(/\binherits ambient YOLO mode\b/i);
    }
  });

  it("explains the reason: exact built-in role versus heuristic versus read-only default", () => {
    expect(describeSubagentYoloPolicy("coder")).toMatch(/built-in role/i);
    expect(describeSubagentYoloPolicy("python-coder")).toMatch(/"coder" command-executing heuristic/i);
    expect(describeSubagentYoloPolicy("reviewer")).toMatch(/read-only role/i);
    expect(describeSubagentYoloPolicy(undefined)).toMatch(/no command-executing role/i);
  });
});

describe("isSimpleTaskModifyConfirm", () => {
  it("matches the ToolExecutor simple-task permission confirm shape", () => {
    expect(isSimpleTaskModifyConfirm(
      "Agent is about to modify foo.ts. Proceed with modifications?",
      ["Yes", "No"],
    )).toBe(true);
  });

  it("rejects generic questions and every non Yes/No shape", () => {
    expect(isSimpleTaskModifyConfirm("Which file should I edit?", ["a.ts", "b.ts"])).toBe(false);
    expect(isSimpleTaskModifyConfirm("Agent is about to modify foo.ts. Proceed?", ["Yes"])).toBe(false);
    expect(isSimpleTaskModifyConfirm("Agent is about to modify foo.ts. Proceed?", ["yes", "no"])).toBe(false);
    expect(isSimpleTaskModifyConfirm([{ question: "x" }] as any, ["Yes", "No"])).toBe(false);
    expect(isSimpleTaskModifyConfirm(undefined, undefined)).toBe(false);
  });
});
