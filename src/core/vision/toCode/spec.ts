/**
 * Deterministic spec builder: raw detection + OCR evidence -> UI structure.
 *
 * Everything here is a pure function of its inputs so the layout inference can
 * be unit tested without Python, a browser, or model weights.
 */
import path from "node:path";
import type {
  AtomKind,
  Box,
  DetectedElement,
  FillRegion,
  ImageAsset,
  ImageEvidence,
  OcrLine,
  SectionRole,
  UiAtom,
  UiRow,
  UiSection,
  UiSpec,
  UiSurface,
} from "./types.js";
import {
  area,
  centerOf,
  chroma,
  colourDistance,
  containsRatio,
  contrastInk,
  height,
  isHexColor,
  luminance,
  median,
  overlapRatio,
  overlapX,
  overlapY,
  saturation,
  snap,
  union,
  width,
} from "./geometry.js";

const TEXT_LABELS = new Set(["heading", "text", "label", "link", "button", "field"]);
const FONT_SCALE = [11, 12, 13, 14, 15, 16, 17, 18, 20, 22, 24, 28, 32, 40, 48, 56, 64];

function snapFont(value: number): number {
  const clamped = Math.min(64, Math.max(11, value));
  return FONT_SCALE.reduce((best, size) => (Math.abs(size - clamped) < Math.abs(best - clamped) ? size : best), 11);
}

function mapKind(label: string): AtomKind | null {
  switch (label) {
    case "heading":
      return "heading";
    case "button":
      return "button";
    case "link":
      return "link";
    case "field":
      return "field";
    case "image":
    case "iframe":
      return "image";
    case "text":
    case "label":
      return "text";
    default:
      return null;
  }
}

function containsPoint(box: Box, point: [number, number]): boolean {
  return point[0] >= box[0] && point[0] <= box[2] && point[1] >= box[1] && point[1] <= box[3];
}

function isSurfaceKind(kind: AtomKind): boolean {
  return kind === "heading" || kind === "text" || kind === "link";
}

interface IndexedElement {
  element: DetectedElement;
  /** Position in the original detection array, which is what region colours use. */
  index: number;
}

function dedupe(elements: DetectedElement[]): IndexedElement[] {
  const ordered = elements
    .map((element, index) => ({ element, index }))
    .sort((a, b) => b.element.score - a.element.score || area(b.element.box) - area(a.element.box));
  const kept: IndexedElement[] = [];
  for (const entry of ordered) {
    if (kept.some((other) => overlapRatio(entry.element.box, other.element.box) > 0.8 && other.element.label === entry.element.label)) {
      continue;
    }
    kept.push(entry);
  }
  return kept;
}

interface AttachedText {
  text: string;
  lineHeight: number;
  lineWidth: number;
  textHeight?: number;
}

/** Relative `<img src>` for a cropped asset, or undefined when it is outside the base dir. */
function assetSrcFor(evidence: ImageEvidence, asset: ImageAsset | undefined): string | undefined {
  if (!asset || !evidence.assetBaseDir) return undefined;
  const relative = path.relative(path.resolve(evidence.assetBaseDir), asset.path);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) return undefined;
  return `./${relative.split(path.sep).join("/")}`;
}

/** Infer paragraph line pitch from vertically adjacent text atoms with the same left edge. */
function applyLineHeights(atoms: UiAtom[]): void {
  const text = atoms
    .filter((atom) => atom.kind === "text" || atom.kind === "link")
    .sort((a, b) => a.box[1] - b.box[1]);
  for (let index = 0; index < text.length - 1; index++) {
    const current = text[index];
    for (let next = index + 1; next < text.length; next++) {
      const candidate = text[next];
      const gap = candidate.box[1] - current.box[3];
      if (gap > 12) break;
      if (Math.abs(candidate.box[0] - current.box[0]) > 12 || gap < -4) continue;
      const pitch = candidate.box[1] - current.box[1];
      if (pitch >= current.fontSize * 1.1 && pitch <= current.fontSize * 2.2) {
        current.lineHeight = pitch;
        candidate.lineHeight = pitch;
      }
      break;
    }
  }
}

/**
 * Detection labels are coarse: paragraphs, nav items, inputs and buttons all
 * come back as "button" on many pages. Geometry plus a sampled fill colour is
 * a better signal than the label alone.
 */
function classify(label: string, box: Box, bg: string, textWidthRatio: number): AtomKind | null {
  const mapped = mapKind(label);
  if (!mapped) return null;
  if (mapped === "button") {
    if (chroma(bg) >= 60) return "button";
    const controlSized = height(box) >= 26 && height(box) <= 64 && width(box) >= 120 && textWidthRatio < 0.75;
    if (controlSized) return "field";
    return "text";
  }
  return mapped;
}

function attachText(
  elements: IndexedElement[],
  lines: OcrLine[],
): { attached: Map<number, AttachedText>; used: Set<number> } {
  const attached = new Map<number, AttachedText>();
  const used = new Set<number>();
  lines.forEach((line, lineIndex) => {
    let match: IndexedElement | null = null;
    let matchArea = Number.POSITIVE_INFINITY;
    for (const entry of elements) {
      if (!TEXT_LABELS.has(entry.element.label)) continue;
      if (!containsPoint(entry.element.box, centerOf(line.box))) continue;
      if (area(entry.element.box) < matchArea) {
        match = entry;
        matchArea = area(entry.element.box);
      }
    }
    if (!match) return;
    const previous = attached.get(match.index);
    const textHeight = Math.max(previous?.textHeight ?? 0, line.textHeight ?? 0);
    attached.set(match.index, {
      text: previous ? `${previous.text} ${line.text}` : line.text,
      lineHeight: Math.max(previous?.lineHeight ?? 0, height(line.box)),
      lineWidth: Math.max(previous?.lineWidth ?? 0, width(line.box)),
      ...(textHeight > 0 ? { textHeight } : {}),
    });
    used.add(lineIndex);
  });
  return { attached, used };
}

interface IndexedLine extends OcrLine {
  lineIndex: number;
}

function mergeFreeLines(lines: IndexedLine[]): IndexedLine[] {
  const sorted = [...lines].sort((a, b) => a.box[1] - b.box[1] || a.box[0] - b.box[0]);
  const merged: IndexedLine[] = [];
  for (const line of sorted) {
    const previous = merged[merged.length - 1];
    const contiguous =
      previous &&
      Math.abs(previous.box[0] - line.box[0]) <= 8 &&
      line.box[1] - previous.box[3] <= 6 &&
      overlapX(previous.box, line.box) > 0.5 * Math.min(width(previous.box), width(line.box));
    if (contiguous) {
      previous.text = `${previous.text} ${line.text}`;
      previous.box = union([previous.box, line.box]);
      previous.confidence = Math.min(previous.confidence, line.confidence);
      continue;
    }
    merged.push({ ...line });
  }
  return merged;
}

function inkFor(bg: string, fg: string): string {
  if (!isHexColor(fg) || colourDistance(bg, fg) < 42) return contrastInk(bg);
  return fg;
}

function contrastBetween(a: string, b: string): number {
  const first = luminance(a);
  const second = luminance(b);
  return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05);
}

/**
 * Primary body ink: the frequent foreground that actually reads on the page,
 * not merely the largest text box (a dim lede must not become the token).
 */
function bodyInk(atoms: UiAtom[], background: string): string | undefined {
  const counts = new Map<string, number>();
  for (const atom of atoms) {
    if (atom.kind !== "text" && atom.kind !== "heading" && atom.kind !== "link") continue;
    if (!isHexColor(atom.fg)) continue;
    counts.set(atom.fg, (counts.get(atom.fg) ?? 0) + 1);
  }
  const ranked = [...counts.entries()].sort((a, b) => b[1] - a[1]);
  const readable = ranked
    .filter(([colour, count]) => count >= 2 && contrastBetween(colour, background) >= 4.5)
    .map(([colour]) => colour)
    .sort((a, b) => contrastBetween(b, background) - contrastBetween(a, background));
  if (readable.length) return readable[0];
  const byContrast = ranked
    .map(([colour]) => colour)
    .sort((a, b) => contrastBetween(b, background) - contrastBetween(a, background));
  return byContrast.length && contrastBetween(byContrast[0], background) >= 3 ? byContrast[0] : undefined;
}

interface ControlFit {
  kind: AtomKind;
  box: Box;
  container?: Box;
  radius?: number;
}

/** Decide whether a recovered fill makes this atom a control or a card child. */
function fitControl(
  kind: AtomKind,
  detected: Box,
  text: string,
  textHeight: number,
  textWidth: number,
  fill: FillRegion | undefined,
  fillBg: string,
  pageWidth: number,
): ControlFit {
  if (!fill) return { kind, box: detected };
  const fillHeight = height(fill.box);
  const fillWidth = width(fill.box);
  const vivid = chroma(fillBg) >= 60;
  const controlSized = fillHeight >= 26 && fillHeight <= 72 && fillWidth >= 90 && fillWidth <= pageWidth * 0.6;
  // A page-level flood (text on the bare background) also produces a large
  // "fill"; require control-like proportions relative to the glyph box.
  const fits = fillHeight <= textHeight * 2.4 && fillWidth <= textWidth * 8 && fill.growth <= 12;
  const short = text.length > 0 && text.length <= 80;
  if (controlSized && fits && vivid) return { kind: "button", box: fill.box, radius: fill.radius };
  if (controlSized && fits && short && !vivid) return { kind: "field", box: fill.box, radius: fill.radius };
  if (fill.growth >= 2.5) return { kind, box: detected, container: fill.box, radius: fill.radius };
  return { kind, box: detected };
}

function atomsFromEvidence(evidence: ImageEvidence): UiAtom[] {
  const elements = dedupe(evidence.elements);
  const { attached, used } = attachText(elements, evidence.lines);
  const atoms: UiAtom[] = [];

  for (const { element, index } of elements) {
    const attachedText = attached.get(index);
    const text = attachedText?.text ?? "";
    const region = evidence.regions.find((entry) => entry.index === index);
    const bg = region?.bg && isHexColor(region.bg) ? region.bg : evidence.background;
    const detected = element.box;

    // A cropped bitmap whose element carries no copy is an image, whatever the
    // detector label said (UI-DETR reports logos/photos as "button" or "text").
    const asset = evidence.assets?.find((entry) => entry.index === index);
    if (asset && !text) {
      const boxCentreY = (detected[1] + detected[3]) / 2;
      const altLine = evidence.lines.find((line) => {
        const lineCentreY = (line.box[1] + line.box[3]) / 2;
        return Math.abs(lineCentreY - boxCentreY) <= height(detected) / 2 + 4
          && line.box[0] >= detected[2] - 2
          && line.box[0] <= detected[2] + 48;
      });
      const assetSrc = assetSrcFor(evidence, asset);
      if (assetSrc) {
        atoms.push({
          kind: "image",
          box: detected,
          text: altLine?.text ?? "",
          bg,
          fg: contrastInk(bg),
          fontSize: 14,
          weight: 400,
          assetSrc,
          assetAlt: altLine?.text ?? "",
        });
        continue;
      }
    }

    const textWidthRatio = attachedText?.lineWidth ? Math.min(1, attachedText.lineWidth / Math.max(1, width(detected))) : 1;
    let kind = classify(element.label, detected, bg, textWidthRatio);
    if (!kind) continue;

    // The detector often reports only the placeholder/label box. The recovered
    // fill tells apart an input (uniform fill, short copy), a filled button
    // (vivid fill) and a card the label sits on (large growth).
    const fill = evidence.fills.find((entry) => entry.index === index);
    let box: Box = detected;
    let container: Box | undefined;
    let radius: number | undefined;
    const fitted = fitControl(
      kind,
      detected,
      text,
      attachedText?.lineHeight ?? height(detected),
      attachedText?.lineWidth ?? width(detected),
      fill,
      bg,
      evidence.width,
    );
    kind = fitted.kind;
    box = fitted.box;
    container = fitted.container;
    radius = fitted.radius;

    const fg = inkFor(bg, region?.fg ?? "");
    if (kind === "text" && !text && area(detected) < 400) continue;
    if (kind === "heading" && !text && width(detected) < 24) continue;
    const lineHeight = attachedText?.lineHeight ?? 0;
    const tightHeight = attachedText?.textHeight ?? 0;
    const controlText = kind === "button" || kind === "field";
    const estimate = controlText
      ? height(box) * 0.45
      : kind === "heading"
        ? height(box) * 0.72
        : height(box) * 0.7;
    const baseFont = snapFont(controlText ? estimate : lineHeight ? lineHeight * 0.72 : estimate);
    // The analyzer's tight glyph height is closer to a cap height, so it can
    // correct the box-height estimate; keep the correction bounded.
    const tightFont = snapFont(tightHeight * 0.95);
    const fontSize = controlText || !tightHeight
      ? baseFont
      : Math.max(Math.round(baseFont * 0.8), Math.min(Math.round(baseFont * 1.25), tightFont));
    const weight: UiAtom["weight"] =
      kind === "heading" || kind === "button" ? 600 : kind === "link" ? 500 : 400;
    const assetForKind = kind === "image" ? asset : undefined;
    const assetSrc = assetSrcFor(evidence, assetForKind);
    atoms.push({
      kind,
      box,
      text,
      bg,
      fg,
      fontSize,
      weight,
      ...(container ? { container } : {}),
      ...(radius ? { radius } : {}),
      ...(assetSrc ? { assetSrc, assetAlt: text } : {}),
    });
  }

  const free = mergeFreeLines(
    evidence.lines
      .map((line, index) => ({ ...line, lineIndex: index }))
      .filter((line) => !used.has(line.lineIndex)),
  );
  for (const line of free) {
    if (elements.some((entry) => containsRatio(line.box, entry.element.box))) continue;
    const fill = evidence.lineFills.find((entry) => entry.index === line.lineIndex);
    const bg = fill?.bg && isHexColor(fill.bg) ? fill.bg : evidence.background;
    const fg = inkFor(bg, fill?.fg ?? contrastInk(bg));
    const baseKind: AtomKind = height(line.box) >= 26 ? "heading" : "text";
    const fitted = fitControl(baseKind, line.box, line.text, height(line.box), width(line.box), fill, bg, evidence.width);
    const controlText = fitted.kind === "field" || fitted.kind === "button";
    const fontSize = snapFont(controlText ? height(fitted.box) * 0.45 : height(line.box) * 0.72);
    atoms.push({
      kind: fitted.kind,
      box: fitted.box,
      text: line.text,
      bg,
      fg,
      fontSize,
      weight: fitted.kind === "heading" || fitted.kind === "button" ? 600 : 400,
      ...(fitted.container ? { container: fitted.container } : {}),
      ...(fitted.radius ? { radius: fitted.radius } : {}),
    });
  }
  applyLineHeights(atoms);
  return atoms;
}

interface RowBand {
  box: Box;
  atoms: UiAtom[];
  gap: number;
}

export function groupRows(atoms: UiAtom[]): RowBand[] {
  const sorted = [...atoms].sort((a, b) => a.box[1] - b.box[1] || a.box[0] - b.box[0]);
  const rows: RowBand[] = [];
  for (const atom of sorted) {
    let target: RowBand | null = null;
    for (let index = rows.length - 1; index >= 0 && index >= rows.length - 4; index--) {
      const row = rows[index];
      const shared = overlapY(row.box, atom.box) / Math.max(1, Math.min(height(row.box), height(atom.box)));
      const aligned = Math.abs(centerOf(row.box)[1] - centerOf(atom.box)[1]) <= 0.45 * Math.max(height(row.box), height(atom.box));
      if (shared >= 0.45 || aligned) {
        target = row;
        break;
      }
    }
    if (target) {
      target.atoms.push(atom);
      target.box = union([target.box, atom.box]);
    } else {
      rows.push({ box: [...atom.box] as Box, atoms: [atom], gap: 0 });
    }
  }
  return rows.map((row) => {
    const ordered = row.atoms.sort((a, b) => a.box[0] - b.box[0]);
    const gaps: number[] = [];
    for (let index = 1; index < ordered.length; index++) {
      const gap = ordered[index].box[0] - ordered[index - 1].box[2];
      if (gap > 0) gaps.push(gap);
    }
    return { box: row.box, atoms: ordered, gap: snap(median(gaps)) };
  });
}

function rowToUiRow(row: RowBand, pageWidth: number): UiRow {
  const first = row.atoms[0];
  const last = row.atoms[row.atoms.length - 1];
  const spansEdges = first.box[0] < pageWidth * 0.12 && last.box[2] > pageWidth * 0.88;
  const center = (row.box[0] + row.box[2]) / 2;
  const align: UiRow["align"] =
    row.atoms.length >= 2 && spansEdges
      ? "between"
      : row.atoms.length >= 2 && Math.abs(center - pageWidth / 2) < pageWidth * 0.06
        ? "center"
        : "start";
  return { box: row.box, atoms: row.atoms, gap: row.gap, align };
}

function splitSections(rows: RowBand[], pageHeight: number): RowBand[][] {
  if (!rows.length) return [];
  const ordered = [...rows].sort((a, b) => a.box[1] - b.box[1]);
  const gaps = ordered.slice(1).map((row, index) => row.box[1] - ordered[index].box[3]).filter((gap) => gap > 0);
  const threshold = Math.max(24, median(gaps) * 2.2);
  const sections: RowBand[][] = [[ordered[0]]];
  for (let index = 1; index < ordered.length; index++) {
    const gap = ordered[index].box[1] - ordered[index - 1].box[3];
    const current = sections[sections.length - 1];
    if (gap > threshold && gap > pageHeight * 0.015) sections.push([ordered[index]]);
    else current.push(ordered[index]);
  }
  return sections;
}

function sectionRole(rows: RowBand[], index: number, total: number, pageHeight: number, top: number): SectionRole {
  const atoms = rows.flatMap((row) => row.atoms);
  if (atoms.some((atom) => atom.kind === "field")) return "form";
  if (index === 0 && top <= pageHeight * 0.12) return "header";
  if (index === total - 1 && top >= pageHeight * 0.8) return "footer";
  if (atoms.some((atom) => atom.kind === "heading" && atom.fontSize >= 24)) return "hero";
  return "content";
}

interface SurfaceCluster {
  atoms: UiAtom[];
  box: Box;
  background: string;
  radius: number;
}

export function detectSurfaces(rows: RowBand[], pageBackground: string, pageArea: number): SurfaceCluster[] {
  const allAtoms = rows.flatMap((row) => row.atoms);
  const clusters: SurfaceCluster[] = [];

  // 1. Recovered fills are exact: every atom sharing one fill is one surface,
  //    and controls whose box sits inside that fill belong to it too.
  const byContainer = new Map<string, UiAtom[]>();
  for (const atom of allAtoms) {
    if (!atom.container) continue;
    const key = atom.container.join(",");
    const group = byContainer.get(key);
    if (group) group.push(atom);
    else byContainer.set(key, [atom]);
  }
  for (const [key, atoms] of byContainer) {
    const box = key.split(",").map((value) => Number(value)) as Box;
    const copy = atoms.filter((atom) => isSurfaceKind(atom.kind) && isHexColor(atom.bg) && colourDistance(atom.bg, pageBackground) > 14);
    if (!copy.length || area(box) < pageArea * 0.01) continue;
    const radii = atoms
      .map((atom) => atom.radius)
      .filter((value): value is number => typeof value === "number" && value > 0);
    clusters.push({
      atoms: [...atoms],
      box,
      background: dominantBackground(copy, pageBackground),
      radius: radii.length ? Math.round(median(radii)) : 0,
    });
  }
  for (const atom of allAtoms) {
    if (atom.container) continue;
    const host = clusters.find((cluster) => containsPoint(cluster.box, centerOf(atom.box)));
    if (host) host.atoms.push(atom);
  }
  // One panel can be recovered with slightly different extents from two seeds;
  // merge overlapping same-background fills into a single surface.
  const merged: SurfaceCluster[] = [];
  for (const cluster of clusters) {
    const host = merged.find((entry) => entry.background === cluster.background && overlapRatio(entry.box, cluster.box) > 0.5);
    if (host) {
      host.box = union([host.box, cluster.box]);
      host.atoms = [...new Set([...host.atoms, ...cluster.atoms])];
      host.radius = Math.max(host.radius, cluster.radius);
    } else {
      merged.push(cluster);
    }
  }
  clusters.length = 0;
  clusters.push(...merged);
  const surfaced = new Set(clusters.flatMap((cluster) => cluster.atoms));
  const loose = allAtoms.filter((atom) => !surfaced.has(atom));

  // 2. No exact fill: fall back to grouping consecutive same-background rows.
  const rowsWithLoose = rows
    .map((row) => ({ ...row, atoms: row.atoms.filter((atom) => loose.includes(atom)) }))
    .filter((row) => row.atoms.length > 0);
  const qualifying = rowsWithLoose.map((row) => {
    const candidates = row.atoms.filter((atom) => isSurfaceKind(atom.kind) && isHexColor(atom.bg));
    const backgrounds = new Set(candidates.filter((atom) => colourDistance(atom.bg, pageBackground) > 14).map((atom) => atom.bg));
    if (!candidates.length || backgrounds.size !== 1) return null;
    const background = [...backgrounds][0];
    const surfaceAtoms = candidates.filter((atom) => atom.bg === background);
    return surfaceAtoms.length ? { background, atoms: surfaceAtoms } : null;
  });

  let index = 0;
  while (index < rowsWithLoose.length) {
    const first = qualifying[index];
    if (!first) {
      index++;
      continue;
    }
    let end = index;
    while (end + 1 < rowsWithLoose.length && qualifying[end + 1]?.background === first.background) end++;
    const bandAtoms = qualifying.slice(index, end + 1).flatMap((entry) => entry!.atoms);
    if (bandAtoms.length >= 2) {
      const columns: UiAtom[][] = [];
      for (const atom of [...bandAtoms].sort((a, b) => a.box[0] - b.box[0])) {
        const column = columns[columns.length - 1];
        const columnRight = column ? Math.max(...column.map((item) => item.box[2])) : -Infinity;
        if (column && atom.box[0] <= columnRight + 32) column.push(atom);
        else columns.push([atom]);
      }
      for (const column of columns) {
        const box = union(column.map((atom) => atom.box));
        if (column.length < 2 && area(box) < pageArea * 0.04) continue;
        const radii = column
          .map((atom) => atom.radius)
          .filter((value): value is number => typeof value === "number" && value > 0);
        clusters.push({
          atoms: column,
          box,
          background: first.background,
          radius: radii.length ? Math.round(median(radii)) : 0,
        });
      }
    }
    index = end + 1;
  }
  return clusters;
}

function dominantBackground(atoms: UiAtom[], fallback: string): string {
  const counts = new Map<string, number>();
  for (const atom of atoms) counts.set(atom.bg, (counts.get(atom.bg) ?? 0) + 1);
  return [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? fallback;
}

function pickPrimary(palette: ImageEvidence["palette"], background: string): string {
  const candidates = palette
    .filter((entry) => isHexColor(entry.hex) && colourDistance(entry.hex, background) > 40)
    .filter((entry) => saturation(entry.hex) >= 0.25)
    .sort((a, b) => b.share * 2 + saturation(b.hex) - (a.share * 2 + saturation(a.hex)));
  return candidates[0]?.hex ?? "#3f8cff";
}

export function buildUiSpec(evidence: ImageEvidence): UiSpec {
  const atoms = atomsFromEvidence(evidence);
  const rows = groupRows(atoms);
  const pageArea = evidence.width * evidence.height;
  const sectionBands = splitSections(rows, evidence.height);
  const sections: UiSection[] = [];

  sectionBands.forEach((band, index) => {
    const bandAtoms = band.flatMap((row) => row.atoms);
    const background = evidence.background || dominantBackground(bandAtoms, evidence.background);
    const role = sectionRole(band, index, sectionBands.length, evidence.height, union(band.map((row) => row.box))[1]);
    const clusters = detectSurfaces(band, background, pageArea);
    const surfacedBoxes = clusters.flatMap((cluster) => cluster.atoms.map((atom) => atom.box));
    const surfaceKeys = new Set(surfacedBoxes.map((box) => box.join(",")));
    const leftover = band
      .map((row) => ({ ...row, atoms: row.atoms.filter((atom) => !surfaceKeys.has(atom.box.join(","))) }))
      .filter((row) => row.atoms.length > 0);
    const surfaces: UiSurface[] = clusters.map((cluster) => {
      const clusterRows = groupRows(cluster.atoms).map((row) => rowToUiRow(row, evidence.width));
      return { box: cluster.box, background: cluster.background, radius: cluster.radius, rows: clusterRows };
    });
    if (surfaces.length > 1) {
      // Cards in one row share a type scale; detection noise on one card must
      // not produce a 12px label beside a 16px one.
      const depth = Math.max(...surfaces.map((surface) => surface.rows.length));
      for (let level = 0; level < depth; level++) {
        const sizes = surfaces
          .map((surface) => surface.rows[level]?.atoms[0]?.fontSize)
          .filter((size): size is number => typeof size === "number");
        if (sizes.length < 2) continue;
        const shared = median(sizes);
        for (const surface of surfaces) {
          for (const atom of surface.rows[level]?.atoms ?? []) atom.fontSize = shared;
        }
      }
    }
    sections.push({
      role,
      box: union([...band.map((row) => row.box), ...surfaces.map((surface) => surface.box)]),
      background,
      surfaces,
      rows: leftover.map((row) => rowToUiRow(row, evidence.width)),
    });
  });

  const paddingX = snap(
    Math.min(
      ...atoms.map((atom) => atom.box[0]).filter((value) => value > 0 && value < evidence.width * 0.25),
      evidence.width * 0.05,
    ),
  );
  const fontSizeScale = [...new Set(atoms.map((atom) => atom.fontSize))].sort((a, b) => a - b);
  const spacing = [...new Set([
    ...rows.map((row) => row.gap).filter((gap) => gap >= 4),
    ...sections.slice(1).map((section, index) => snap(section.box[1] - sections[index].box[3])).filter((gap) => gap >= 4),
  ])].filter((value) => value <= 64).sort((a, b) => a - b).slice(0, 8);
  const radii = [...new Set(
    atoms.map((atom) => atom.radius).filter((value): value is number => typeof value === "number" && value > 0),
  )].sort((a, b) => a - b).slice(0, 6);
  const bodyText = bodyInk(atoms, evidence.background);
  // A centred app shell (max-width) would otherwise be re-created full-bleed:
  // measure how far the real content reaches and keep that as the container.
  const contentRight = Math.max(
    0,
    ...sections.filter((section) => section.role !== "header" && section.role !== "footer").map((section) => section.box[2]),
  );
  const rawMax = contentRight > 0 && contentRight < evidence.width * 0.92 ? contentRight + paddingX : evidence.width;
  const maxWidth = Math.min(
    evidence.width,
    Math.max(Math.round(evidence.width * 0.5), Math.round(rawMax / 8) * 8),
  );
  const contentLeft = Math.min(...atoms.map((atom) => atom.box[0]), evidence.width);
  const leftMargin = contentLeft;
  const rightMargin = evidence.width - (contentRight || evidence.width);
  const align: "left" | "center" =
    Math.abs(leftMargin - rightMargin) <= Math.max(16, evidence.width * 0.04) ? "center" : "left";

  return {
    image: { width: evidence.width, height: evidence.height, background: evidence.background },
    palette: evidence.palette.slice(0, 8),
    primary: pickPrimary(evidence.palette, evidence.background),
    text: bodyText ?? contrastInk(evidence.background),
    sections,
    container: { maxWidth, paddingX: Math.min(64, Math.max(12, paddingX)), align },
    fontSizeScale,
    tokens: { spacing, radii },
    warnings: evidence.warnings,
    stats: {
      elements: evidence.elements.length,
      lines: evidence.lines.length,
      atoms: atoms.length,
      rows: rows.length,
      sections: sections.length,
    },
  };
}
