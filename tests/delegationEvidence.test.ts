import { describe, expect, it } from "vitest";
import {
  classifyDelegationReport,
  describeMissingCompletionEvidence,
  verifyDelegationCompletion,
} from "../src/core/tools/delegationOutcome.js";

describe("Phase 4: delegated completion evidence verification", () => {
  it("verifies a completed report that cites a path:line reference", () => {
    const report = "Status: completed\nEvidence: src/core/agent.ts:120 fixed";
    expect(verifyDelegationCompletion(report)).toBe("verified");
    expect(describeMissingCompletionEvidence(report)).toEqual([]);
  });

  it("verifies a completed report whose Tests line records a result", () => {
    const report = "Status: completed\nTests: passed";
    expect(verifyDelegationCompletion(report)).toBe("verified");
    expect(describeMissingCompletionEvidence(report)).toEqual([]);
  });

  it("flags a completed report without evidence as unverified", () => {
    const report = "Status: completed\nEverything is done and working.";
    expect(verifyDelegationCompletion(report)).toBe("unverified");
    const missing = describeMissingCompletionEvidence(report);
    expect(missing.length).toBeGreaterThan(0);
    expect(missing.join(" ").toLowerCase()).toContain("evidence");
  });

  it("does not treat placeholder evidence as verification", () => {
    const report = "Status: completed\nTests: n/a";
    expect(verifyDelegationCompletion(report)).toBe("unverified");
    expect(describeMissingCompletionEvidence(report).length).toBeGreaterThan(0);
  });

  it("returns not_completed for a blocked report", () => {
    const report = "Status: blocked\nVerification: false";
    expect(verifyDelegationCompletion(report)).toBe("not_completed");
    expect(describeMissingCompletionEvidence(report)).toEqual([]);
  });

  it("returns unverified for empty or non-string reports", () => {
    expect(verifyDelegationCompletion("")).toBe("unverified");
    expect(verifyDelegationCompletion("   ")).toBe("unverified");
    expect(verifyDelegationCompletion(undefined as unknown as string)).toBe("unverified");
  });

  it("treats a fenced command/output block as evidence", () => {
    const report = "Status: completed\n```\nbun --bun x vitest run tests/foo.test.ts\n```";
    expect(verifyDelegationCompletion(report)).toBe("verified");
  });

  it("keeps the existing Status: partial classification unchanged", () => {
    expect(classifyDelegationReport("Status: partial")).toBe("partial");
    expect(verifyDelegationCompletion("Status: partial")).toBe("not_completed");
  });
});
