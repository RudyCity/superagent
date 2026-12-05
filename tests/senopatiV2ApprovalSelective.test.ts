import { describe, expect, it } from "vitest";
import { inferSelectiveApproval, observeSelectiveApproval } from "../src/core/senopatiV2ApprovalSelective.js";

describe("Senopati V2 experimental selective approval", () => {
  it.each([
    ["silakan dilanjutkan", "CONSENT_PENDING", "affirm"],
    ["yes, approve", "CONSENT_PENDING", "affirm"],
    ["saya setujui rencana ini", "CONSENT_PENDING", "affirm"],
    ["saya menolak rencana yang diajukan", "CONSENT_PENDING", "deny"],
    ["approve after the deployment window", "CONSENT_PENDING", "conditional"],
    ["sure, but not now", "CONSENT_PENDING", "conditional"],
    ["Approved—only after backup", "CONSENT_PENDING", "conditional"],
    ["yes?", "CONSENT_PENDING", "none"],
    ["approved?", "CONSENT_PENDING", "none"],
    ["I approve this plan?", "CONSENT_PENDING", "none"],
    ["please approve this plan", "CONSENT_PENDING", "none"],
    ["yes", "IDLE", "none"],
    ["silakan dilanjutkan", "IDLE", "none"]
  ])("labels '%s' in %s as %s", (text, context, label) => {
    expect(inferSelectiveApproval(text, context)).toBe(label);
  });

  it("never grants execution authority even for explicit affirmative text", () => {
    const result = observeSelectiveApproval("yes, approve", "CONSENT_PENDING");
    expect(result.label).toBe("affirm");
    expect(result.authorizesExecution).toBe(false);
    expect(result.requiresIndependentToolAuthorization).toBe(true);
    expect(result.confidenceCalibrated).toBe(false);
  });
});
