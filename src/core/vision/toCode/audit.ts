/**
 * Deterministic accessibility audit of a UI spec.
 *
 * The spec describes what was measured, not what is usable: low-contrast copy,
 * sub-target controls, unlabeled buttons and overlapping cards are all cheap to
 * detect from the same numbers and worth reporting before code is generated.
 */
import type { UiAtom, UiSection, UiSpec } from "./types.js";
import { isHexColor, luminance, overlapRatio } from "./geometry.js";

export interface AuditFinding {
  severity: "error" | "warn" | "info";
  rule: string;
  message: string;
  detail?: string;
}

/** WCAG 2.1 large text starts at 18px (24px, or 18.66px bold, in CSS terms). */
const LARGE_TEXT_PX = 18;
const TEXT_RATIO = 4.5;
const LARGE_TEXT_RATIO = 3;
/** WCAG 2.2 AA target size; below it a control gets a warning. */
const TARGET_WARN_PX = 24;
/** A target this small is practically unusable, so it is an error. */
const TARGET_ERROR_PX = 16;
const LABEL_MAX = 40;
const SEVERITIES: AuditFinding["severity"][] = ["error", "warn", "info"];
const CONTRAST_KINDS = new Set<UiAtom["kind"]>(["button", "link", "heading", "text"]);
const TARGET_KINDS = new Set<UiAtom["kind"]>(["button", "link", "field"]);

/** WCAG 2.1 contrast ratio in 1..21; invalid input returns 1. */
export function contrastRatio(foreground: string, background: string): number {
  if (!isHexColor(foreground) || !isHexColor(background)) return 1;
  const foregroundLuminance = luminance(foreground);
  const backgroundLuminance = luminance(background);
  const lighter = Math.max(foregroundLuminance, backgroundLuminance);
  const darker = Math.min(foregroundLuminance, backgroundLuminance);
  return Math.min(21, Math.max(1, (lighter + 0.05) / (darker + 0.05)));
}

function labelOf(atom: UiAtom): string {
  const clean = atom.text.replace(/\s+/g, " ").trim();
  if (!clean) return "(no text)";
  return clean.length <= LABEL_MAX ? clean : `${clean.slice(0, LABEL_MAX - 1)}…`;
}

function atomsOf(section: UiSection): UiAtom[] {
  return [
    ...section.rows.flatMap((row) => row.atoms),
    ...section.surfaces.flatMap((surface) => surface.rows.flatMap((row) => row.atoms)),
  ];
}

function contrastFinding(atom: UiAtom, checkedAtoms: { count: number }): AuditFinding | null {
  checkedAtoms.count += 1;
  const ratio = contrastRatio(atom.fg, atom.bg);
  const large = atom.fontSize >= LARGE_TEXT_PX;
  let severity: AuditFinding["severity"] | null = null;
  if (ratio < LARGE_TEXT_RATIO) severity = "error";
  else if (ratio < TEXT_RATIO) severity = large ? "warn" : "error";
  if (!severity) return null;
  return {
    severity,
    rule: "contrast",
    message: `${atom.kind} "${labelOf(atom)}" contrast ${ratio.toFixed(2)}:1`,
    detail: `fg ${atom.fg} on bg ${atom.bg}; ${atom.fontSize}px weight ${atom.weight}; target ${TEXT_RATIO}:1 (${LARGE_TEXT_RATIO}:1 for large text)`,
  };
}

/** Rule order is fixed so the report is deterministic for the same spec. */
export function auditSpec(spec: UiSpec): AuditFinding[] {
  const findings: AuditFinding[] = [];
  const checked = { count: 0 };
  let contrastFailures = 0;
  let targetFailures = 0;
  const seen = new Set<UiAtom>();

  for (const section of spec.sections) {
    for (const atom of atomsOf(section)) {
      if (seen.has(atom)) continue;
      seen.add(atom);

      if (CONTRAST_KINDS.has(atom.kind)) {
        const finding = contrastFinding(atom, checked);
        if (finding) {
          contrastFailures += 1;
          findings.push(finding);
        }
      }

      if (TARGET_KINDS.has(atom.kind)) {
        const width = atom.box[2] - atom.box[0];
        const height = atom.box[3] - atom.box[1];
        const smaller = Math.min(width, height);
        if (smaller < TARGET_WARN_PX) {
          targetFailures += 1;
          findings.push({
            severity: smaller <= TARGET_ERROR_PX ? "error" : "warn",
            rule: "touch-target",
            message: `${atom.kind} "${labelOf(atom)}" is ${width}×${height}px`,
            detail: `targets need at least ${TARGET_WARN_PX}px; ${TARGET_ERROR_PX}px or less is an error`,
          });
        }
      }

      if (atom.kind === "button" && !atom.text.trim()) {
        findings.push({
          severity: "warn",
          rule: "unlabeled",
          message: "button has no label text",
          detail: `box ${atom.box.join(",")}`,
        });
      }
      if (atom.kind === "image" && !atom.text.trim()) {
        findings.push({
          severity: "info",
          rule: "unlabeled",
          message: "image atom has no text alternative",
          detail: `box ${atom.box.join(",")}`,
        });
      }
      if ((atom.kind === "text" || atom.kind === "heading") && !atom.text.trim()) {
        findings.push({
          severity: "info",
          rule: "empty-copy",
          message: `${atom.kind} atom has no copy`,
          detail: `box ${atom.box.join(",")}`,
        });
      }
    }

    for (let first = 0; first < section.surfaces.length; first += 1) {
      for (let second = first + 1; second < section.surfaces.length; second += 1) {
        const overlap = overlapRatio(section.surfaces[first].box, section.surfaces[second].box);
        if (overlap <= 0.5) continue;
        findings.push({
          severity: "warn",
          rule: "overlap",
          message: `surfaces ${first + 1} and ${second + 1} overlap ${Math.round(overlap * 100)}%`,
          detail: `${section.role} section`,
        });
      }
    }
  }

  findings.push({
    severity: "info",
    rule: "contrast-summary",
    message: `${checked.count} text atoms checked · ${contrastFailures} contrast failures · ${targetFailures} touch-target failures`,
  });
  return findings;
}

/** Markdown grouped by severity, errors first. */
export function renderAuditMarkdown(findings: AuditFinding[]): string {
  if (!findings.length) return "# UI audit\n\nnone";
  const lines: string[] = ["# UI audit", ""];
  for (const severity of SEVERITIES) {
    const group = findings.filter((finding) => finding.severity === severity);
    if (!group.length) continue;
    lines.push(`## ${severity} (${group.length})`);
    for (const finding of group) lines.push(`- **${finding.rule}** — ${finding.message}`);
    lines.push("");
  }
  return lines.join("\n").trimEnd();
}
