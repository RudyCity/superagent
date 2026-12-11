/**
 * Structured memory handoff from subagents.
 *
 * Subagents are read-only for long-term memory (audit M4/M5): they PROPOSE
 * durable facts as a final `MEMORY_CANDIDATES <json-array>` line in their
 * report, and the primary agent validates + persists accepted entries
 * (`rmemory_save` for global/project facts, `save_shared_memory` scope
 * "team" for team findings). This module extracts and validates those
 * proposals from a subagent report and renders a distinct section that the
 * runtime appends to the parent-visible result, so proposals are never
 * buried in prose — and never auto-persisted.
 */

export interface SubagentMemoryCandidate {
  content: string;
  scope: "global" | "project" | "team";
  confidence: number;
  evidence: string;
}

export type MemoryCandidateExtraction =
  | { status: "none" }
  | { status: "empty" }
  | { status: "ok"; candidates: SubagentMemoryCandidate[]; dropped: number }
  | { status: "malformed"; raw: string };

export const MEMORY_CANDIDATES_MARKER = "MEMORY_CANDIDATES";
export const MAX_MEMORY_CANDIDATES_KEPT = 10;

const MAX_CONTENT_CHARS = 1000;
const MAX_RAW_CHARS = 1500;
const VALID_SCOPES: ReadonlySet<string> = new Set(["global", "project", "team"]);

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function validateCandidate(raw: unknown): SubagentMemoryCandidate | null {
  const record = asRecord(raw);
  const content = typeof record.content === "string" ? record.content.trim() : "";
  if (!content || content.length > MAX_CONTENT_CHARS) return null;
  if (typeof record.scope !== "string" || !VALID_SCOPES.has(record.scope)) return null;
  if (typeof record.confidence !== "number" || !Number.isFinite(record.confidence)) return null;
  const evidence = typeof record.evidence === "string" ? record.evidence.trim() : "";
  if (!evidence) return null;
  return {
    content,
    scope: record.scope as SubagentMemoryCandidate["scope"],
    confidence: Math.min(1, Math.max(0, record.confidence)),
    evidence,
  };
}

export function extractSubagentMemoryCandidates(reportText: string): MemoryCandidateExtraction {
  const markerIndex = reportText.lastIndexOf(MEMORY_CANDIDATES_MARKER);
  if (markerIndex < 0) return { status: "none" };

  const remainder = reportText
    .slice(markerIndex + MEMORY_CANDIDATES_MARKER.length)
    .replace(/^\s*:\s*/, "");
  const arrayStart = remainder.indexOf("[");
  if (arrayStart < 0) return { status: "malformed", raw: remainder.slice(0, MAX_RAW_CHARS) };

  const jsonText = remainder.slice(arrayStart).trim();
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    const lastClose = jsonText.lastIndexOf("]");
    if (lastClose < 0) return { status: "malformed", raw: jsonText.slice(0, MAX_RAW_CHARS) };
    try {
      parsed = JSON.parse(jsonText.slice(0, lastClose + 1));
    } catch {
      return { status: "malformed", raw: jsonText.slice(0, MAX_RAW_CHARS) };
    }
  }
  if (!Array.isArray(parsed)) {
    return { status: "malformed", raw: jsonText.slice(0, MAX_RAW_CHARS) };
  }
  if (parsed.length === 0) return { status: "empty" };

  const candidates: SubagentMemoryCandidate[] = [];
  let dropped = 0;
  for (const entry of parsed) {
    const candidate = validateCandidate(entry);
    if (!candidate || candidates.length >= MAX_MEMORY_CANDIDATES_KEPT) {
      dropped += 1;
      continue;
    }
    candidates.push(candidate);
  }
  return { status: "ok", candidates, dropped };
}

/**
 * Appends a parent-facing MEMORY CANDIDATES section to a subagent report
 * when the report carries proposals. Reports without a marker, or with an
 * explicit empty `[]`, are returned unchanged.
 */
export function surfaceSubagentMemoryCandidates(reportText: string): string {
  const extraction = extractSubagentMemoryCandidates(reportText);
  if (extraction.status === "none" || extraction.status === "empty") {
    return reportText;
  }
  if (extraction.status === "malformed") {
    return (
      `${reportText}\n\n## MEMORY CANDIDATES (malformed block from subagent — verify manually)\n` +
      `The subagent emitted a ${MEMORY_CANDIDATES_MARKER} block that is not valid JSON. Treat the raw block below as untrusted proposal text; persist only items you can verify:\n\n` +
      extraction.raw
    );
  }
  const lines: string[] = [
    "",
    "## MEMORY CANDIDATES (subagent proposal — parent validates & persists)",
    "Subagents are read-only for long-term memory. Verify each evidence ref, dedupe via rmemory_search/read_shared_memory, then persist accepted entries yourself (rmemory_save for global/project facts; save_shared_memory scope:\"team\" for team findings). Persist nothing unverifiable or ephemeral.",
    "```json",
    JSON.stringify(extraction.candidates, null, 2),
    "```",
  ];
  if (extraction.dropped > 0) {
    lines.push(
      `(${extraction.dropped} candidate(s) dropped as invalid: bad scope, missing evidence/confidence, oversize content, or over the ${MAX_MEMORY_CANDIDATES_KEPT}-item cap.)`,
    );
  }
  return `${reportText}\n${lines.join("\n")}`;
}
