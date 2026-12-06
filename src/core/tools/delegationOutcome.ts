/** Normalized outcome explicitly declared by delegated agent reports.
 * Unknown means there is no trustworthy completion claim, not success.
 */
export type DelegationReportOutcome = "completed" | "blocked" | "partial" | "failed" | "cancelled" | "unverified";

export function classifyDelegationReport(report: string): DelegationReportOutcome {
  if (typeof report !== "string" || !report.trim()) return "unverified";
  const statusMatch = report.match(/^\s*(?:[-*]\s*)?(?:\*\*)?Status(?:\*\*)?\s*[:=]\s*(?:\*\*)?([a-z_-]+)/im);
  const status = statusMatch?.[1]?.toLowerCase();
  const failedVerification = /^\s*(?:[-*]\s*)?(?:\*\*)?Verification(?:\*\*)?\s*[:=]\s*(?:\*\*)?(?:false|failed|❌)/im.test(report) ||
    /^\s*(?:[-*]\s*)?(?:\*\*)?Tests(?:\*\*)?\s*[:=]\s*(?:\*\*)?(?:failed|failing)/im.test(report);
  if (status === "cancelled" || status === "canceled") return "cancelled";
  if (status === "blocked") return "blocked";
  if (status === "partial" || status === "incomplete") return "partial";
  if (status === "failed" || status === "error") return "failed";
  if (failedVerification) return "failed";
  if (status === "completed" || status === "complete" || status === "success" || status === "succeeded") return "completed";
  return "unverified";
}

export function delegationReportFailed(outcome: DelegationReportOutcome): boolean {
  return outcome === "blocked" || outcome === "partial" || outcome === "failed" || outcome === "cancelled";
}

export type CompletionEvidenceVerdict = "verified" | "unverified" | "not_completed";

const EVIDENCE_LINE_RE = /^\s*(?:[-*]\s*)?(?:\*\*)?(?:verification|evidence|tests)(?:\*\*)?\s*[:=]\s*(.*)$/i;
const BUILD_OR_TEST_RESULT_RE =
  /^\s*(?:[-*]\s*)?(?:\*\*)?(?:build|tests)(?:\*\*)?\s*[:=]\s*(?:\*\*)?(?:passed|failed|pass|fail|passing|failing)\b/i;
const PATH_LINE_RE = /[\w./\\-]+\.[A-Za-z0-9]+:\d+/;
const PLACEHOLDER_EVIDENCE_RE = /^(?:n\/a|na|none)$/i;
const FENCED_BLOCK_RE = /```[^\n]*\r?\n([\s\S]*?)```/g;

interface CompletionEvidenceChecks {
  evidenceLine: boolean;
  pathReference: boolean;
  buildOrTestResult: boolean;
  commandOutput: boolean;
}

function trimEvidenceValue(value: string): string {
  return value.replace(/^\*+/, "").replace(/\*+$/, "").trim();
}

function hasUsableEvidenceLine(report: string): boolean {
  return report.split(/\r?\n/).some(line => {
    const match = line.match(EVIDENCE_LINE_RE);
    if (!match) return false;
    const value = trimEvidenceValue(match[1] ?? "");
    return value.length > 0 && !PLACEHOLDER_EVIDENCE_RE.test(value);
  });
}

function hasExplicitBuildOrTestResult(report: string): boolean {
  return report.split(/\r?\n/).some(line => BUILD_OR_TEST_RESULT_RE.test(line));
}

function hasFencedCommandOutput(report: string): boolean {
  FENCED_BLOCK_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = FENCED_BLOCK_RE.exec(report)) !== null) {
    const body = match[1] ?? "";
    if (body.split(/\r?\n/).some(line => line.trim().length > 0)) return true;
  }
  return false;
}

function collectCompletionEvidence(report: string): CompletionEvidenceChecks {
  return {
    evidenceLine: hasUsableEvidenceLine(report),
    pathReference: PATH_LINE_RE.test(report),
    buildOrTestResult: hasExplicitBuildOrTestResult(report),
    commandOutput: hasFencedCommandOutput(report),
  };
}

/** Checks that a "completed" report carries re-checkable evidence. */
export function verifyDelegationCompletion(report: string): CompletionEvidenceVerdict {
  if (typeof report !== "string" || !report.trim()) return "unverified";
  if (classifyDelegationReport(report) !== "completed") return "not_completed";
  const checks = collectCompletionEvidence(report);
  return checks.evidenceLine || checks.pathReference || checks.buildOrTestResult || checks.commandOutput
    ? "verified"
    : "unverified";
}

export function describeMissingCompletionEvidence(report: string): string[] {
  if (verifyDelegationCompletion(report) !== "unverified") return [];
  const checks = collectCompletionEvidence(typeof report === "string" ? report : "");
  const missing: string[] = [];
  if (!checks.evidenceLine) missing.push("no Verification/Evidence/Tests line");
  if (!checks.pathReference) missing.push("no path:line reference");
  if (!checks.buildOrTestResult && !checks.commandOutput) missing.push("no build/test result or command output");
  return missing.slice(0, 3);
}
