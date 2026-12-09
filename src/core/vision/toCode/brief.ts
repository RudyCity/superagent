/** Compact textual brief: the only representation a text-only model needs. */
import type { UiAtom, UiSpec } from "./types.js";

const MAX_WORDS_PER_ATOM = 90;
const MAX_ATOMS_PER_ROW = 12;

function quote(text: string): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (!clean) return "";
  return `"${clean.length > MAX_WORDS_PER_ATOM ? clean.slice(0, MAX_WORDS_PER_ATOM) + "…" : clean}"`;
}

function atomLine(atom: UiAtom): string {
  const label = atom.kind === "image" ? "image placeholder" : quote(atom.text) || "(no text)";
  const size = `${atom.fontSize}px/${atom.weight}`;
  return `- ${atom.kind} ${label} · ${size} · ${atom.box[2] - atom.box[0]}×${atom.box[3] - atom.box[1]}px at (${atom.box[0]},${atom.box[1]}) · fg ${atom.fg}`;
}

function rowLines(row: UiSpec["sections"][number]["rows"][number], indent: string): string[] {
  const lines = [
    `${indent}row ${row.box[2] - row.box[0]}×${row.box[3] - row.box[1]}px · gap ${row.gap}px · align ${row.align}`,
  ];
  for (const atom of row.atoms.slice(0, MAX_ATOMS_PER_ROW)) lines.push(`${indent}  ${atomLine(atom)}`);
  if (row.atoms.length > MAX_ATOMS_PER_ROW) {
    lines.push(`${indent}  … ${row.atoms.length - MAX_ATOMS_PER_ROW} more atoms`);
  }
  return lines;
}

export function renderUiBrief(spec: UiSpec, sourceName: string): string {
  const { image, stats } = spec;
  const lines: string[] = [];
  lines.push(`# UI SPEC — ${sourceName} (${image.width}×${image.height})`);
  lines.push(
    `palette: bg ${image.background} · surface ${spec.palette[1]?.hex ?? image.background} · accent ${spec.primary} · text ${spec.text}`,
  );
  lines.push(
    `container: max-width ${spec.container.maxWidth}px · side padding ${spec.container.paddingX}px · ${spec.container.align}-aligned · type scale ${spec.fontSizeScale.join("/") || "n/a"}`,
  );
  lines.push(
    `tokens: spacing ${spec.tokens.spacing.join("/") || "n/a"}px · radius ${spec.tokens.radii.join("/") || "n/a"}px`,
  );
  lines.push(
    `evidence: ${stats.elements} detected elements · ${stats.lines} OCR lines · ${stats.atoms} atoms · ${stats.rows} rows · ${stats.sections} sections`,
  );
  if (spec.warnings.length) lines.push(`warnings: ${spec.warnings.join("; ")}`);
  lines.push("");

  spec.sections.forEach((section, index) => {
    lines.push(
      `## ${index + 1}. ${section.role} — y ${section.box[1]}..${section.box[3]} · ${section.surfaces.length} surfaces · ${section.rows.length} rows`,
    );
    for (const surface of section.surfaces) {
      lines.push(
        `surface ${surface.box[2] - surface.box[0]}×${surface.box[3] - surface.box[1]}px at (${surface.box[0]},${surface.box[1]}) · bg ${surface.background}`,
      );
      for (const row of surface.rows) lines.push(...rowLines(row, "  "));
    }
    for (const row of section.rows) lines.push(...rowLines(row, ""));
    lines.push("");
  });
  return lines.join("\n").trimEnd();
}
