import { describe, expect, it } from "vitest";
import { gitWorktreeTool } from "../src/core/tools/otherTools.js";

const cwd = process.cwd();

describe("expanded tool reliability guards", () => {
  it("suggests valid actions for git_worktree with typo hint", async () => {
    const result = await gitWorktreeTool.execute({ action: "listy" }, cwd);

    expect(result).toContain("Unknown action \"listy\"");
    expect(result).toContain("Use action \"list\"");
  });
});
