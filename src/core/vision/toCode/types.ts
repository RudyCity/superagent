/**
 * Shared types for the vision-to-code pipeline.
 *
 * The pipeline turns a raster UI screenshot into a compact textual spec plus a
 * React/Tailwind scaffold, so a language model without image input can still
 * work on a design. Detection (UI-DETR-1) and text recognition (PP-OCRv6) are
 * local, offline and bounded; the spec below is the only thing the model sees.
 */

/** [x1, y1, x2, y2] in source-image pixels. */
export type Box = [number, number, number, number];

export interface DetectedElement {
  id: number;
  label: string;
  score: number;
  box: Box;
}

export interface OcrLine {
  text: string;
  box: Box;
  confidence: number;
  /** Tight glyph height inside the line box, measured by the analyzer. */
  textHeight?: number;
}

export interface PaletteEntry {
  hex: string;
  share: number;
}

export interface RegionColours {
  index: number;
  bg: string;
  fg: string;
}

/** Uniform fill recovered around a detected box: an input, button or card outline. */
export interface FillRegion {
  index: number;
  box: Box;
  coverage: number;
  /** Corner radius measured on the fill's top edge, 0 when square. */
  radius: number;
  /** Fill area / detected box area, used to tell a control from a card. */
  growth: number;
  bg?: string;
  fg?: string;
}

/** A cropped image region exported by the analyzer (logo, photo, iframe, icon). */
export interface ImageAsset {
  /** Index of the detected element the crop came from. */
  index: number;
  /** Absolute path the analyzer wrote the PNG to. */
  path: string;
  width: number;
  height: number;
  bytes: number;
}

/** Raw, still-unnormalised evidence gathered from the image. */
export interface ImageEvidence {
  width: number;
  height: number;
  background: string;
  palette: PaletteEntry[];
  elements: DetectedElement[];
  lines: OcrLine[];
  regions: RegionColours[];
  fills: FillRegion[];
  /** Same probe, keyed by OCR line index, for text that detection missed. */
  lineFills: FillRegion[];
  /** Cropped image regions, only when the caller asked for an asset directory. */
  assets?: ImageAsset[];
  /** Directory that `assetSrc` values should be relative to (usually the output dir). */
  assetBaseDir?: string;
  ocrEngine: string;
  detectionEngine: string;
  warnings: string[];
}

export type AtomKind = "heading" | "text" | "button" | "link" | "field" | "image";

export interface UiAtom {
  kind: AtomKind;
  box: Box;
  text: string;
  bg: string;
  fg: string;
  fontSize: number;
  weight: 400 | 500 | 600 | 700;
  /** Recovered fill outline (card/panel) when the atom sits on a distinct surface. */
  container?: Box;
  /** Measured corner radius of `box` (controls) or `container` (cards), 0 if square. */
  radius?: number;
  /** Measured line pitch (px) for paragraph text, when several lines were grouped. */
  lineHeight?: number;
  /** Relative source for a cropped bitmap, e.g. "./assets/asset-3.png". */
  assetSrc?: string;
  /** Alt text recovered near the image, empty when nothing was read. */
  assetAlt?: string;
}

export interface UiRow {
  box: Box;
  atoms: UiAtom[];
  gap: number;
  align: "start" | "center" | "end" | "between";
}

/** A card/panel-sized region whose atoms all sit on the same non-page surface. */
export interface UiSurface {
  box: Box;
  background: string;
  rows: UiRow[];
  radius: number;
}

export type SectionRole = "header" | "hero" | "form" | "footer" | "content";

export interface UiSection {
  role: SectionRole;
  box: Box;
  background: string;
  /** Card columns detected inside this section, rendered side by side. */
  surfaces: UiSurface[];
  /** Rows that belong to the section but not to any detected card. */
  rows: UiRow[];
}

export interface UiSpec {
  image: { width: number; height: number; background: string };
  palette: PaletteEntry[];
  /** Most saturated frequent colour, used for primary actions. */
  primary: string;
  /** Colour used for body copy, derived from the largest text share. */
  text: string;
  sections: UiSection[];
  container: { maxWidth: number; paddingX: number; align: "left" | "center" };
  fontSizeScale: number[];
  /** Measured rhythm, snapped to a 4px cadence and deduplicated. */
  tokens: { spacing: number[]; radii: number[] };
  warnings: string[];
  stats: { elements: number; lines: number; atoms: number; rows: number; sections: number };
}

export interface VisionToCodeOptions {
  /** UI-DETR-1 confidence threshold, 0.1-0.9. */
  threshold?: number;
  /** Skip text recognition for faster, colour-and-layout-only output. */
  skipOcr?: boolean;
  /** Absolute directory the analyzer may write cropped image assets into. */
  assetDir?: string;
  /**
   * Additional screenshots of the same UI (light/dark, desktop/mobile, default/hover).
   * The first image stays the layout source; the others contribute theme variants.
   */
  imagePaths?: string[];
  /** Base directory used to build relative asset sources for the scaffold. */
  assetBaseDir?: string;
}
