import { describe, it, expect } from "vitest";
import { getGitDiffSummary, type GitSnapshot } from "../src/core/agent/GitUtils.js";

/**
 * Regression: files committed mid-turn vanish from `git diff HEAD`, so the
 * end-of-turn snapshot no longer contains them. They must be labeled
 * "committed", not "discarded". `__headSha` (non-enumerable, set by
 * captureGitSnapshot) tells getGitDiffSummary that HEAD moved.
 */
function snap(files: Record<string, { added: number; deleted: number }>, headSha?: string): GitSnapshot {
  const s: GitSnapshot = { ...files };
  if (headSha) {
    Object.defineProperty(s, "__headSha", { value: headSha, enumerable: false });
  }
  return s;
}

const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");

describe("getGitDiffSummary discarded vs committed", () => {
  it("labels vanished files as discarded when HEAD did not move", () => {
    const start = snap({ "a.ts": { added: 10, deleted: 2 } }, "aaa1111");
    const end = snap({}, "aaa1111");
    const summary = stripAnsi(getGitDiffSummary(start, end) ?? "");
    expect(summary).toContain("a.ts: discarded");
  });

  it("labels vanished files as committed when HEAD moved mid-turn", () => {
    const start = snap({ "a.ts": { added: 10, deleted: 2 } }, "aaa1111");
    const end = snap({}, "bbb2222");
    const summary = stripAnsi(getGitDiffSummary(start, end) ?? "");
    expect(summary).toContain("a.ts: committed");
    expect(summary).not.toContain("discarded");
  });

  it("does not count __headSha as a file", () => {
    const start = snap({ "a.ts": { added: 1, deleted: 0 } }, "aaa1111");
    const end = snap({ "a.ts": { added: 1, deleted: 0 } }, "aaa1111");
    const summary = getGitDiffSummary(start, end);
    // Identical snapshots -> no changes -> null (no __headSha noise).
    expect(summary).toBeNull();
  });

  it("still reports normal modifications", () => {
    const start = snap({ "a.ts": { added: 1, deleted: 0 } }, "aaa1111");
    const end = snap({ "a.ts": { added: 5, deleted: 1 } }, "aaa1111");
    const summary = stripAnsi(getGitDiffSummary(start, end) ?? "");
    expect(summary).toContain("a.ts:");
    expect(summary).not.toContain("discarded");
    expect(summary).not.toContain("committed");
  });
});
