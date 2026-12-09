/**
 * Named design tokens derived from a raw UI spec.
 *
 * Measurements alone (sampled pixel colours, radii, rhythm) are not a design
 * system. This module collapses them into a small, stable token set so the
 * scaffold and the model can talk about roles instead of hex values.
 */
import type { UiAtom, UiSpec } from "./types.js";
import { chroma, colourDistance, contrastInk, hexToRgb, isHexColor, median } from "./geometry.js";

export interface ThemeTokens {
  colors: {
    background: string;
    surface: string;
    surfaceAlt: string;
    border: string;
    text: string;
    muted: string;
    accent: string;
    accentInk: string;
  };
  radius: { sm: number; md: number; lg: number; pill: number };
  spacing: { xs: number; sm: number; md: number; lg: number; xl: number };
  font: { body: number; heading: number; caption: number };
}

/** Below this distance a colour is the page fill, not a distinct surface. */
const PAGE_DISTANCE = 14;
/** Below this distance a colour belongs to the accent family, not to a surface. */
const ACCENT_DISTANCE = 24;
/** Saturated fills are controls; a surface is quiet. */
const VIVID_CHROMA = 60;

const FALLBACK_RADIUS = [4, 8, 12];
const FALLBACK_SPACING = [4, 8, 12, 16, 24];

function mix(a: string, b: string, ratio: number): string {
  const [r1, g1, b1] = hexToRgb(a);
  const [r2, g2, b2] = hexToRgb(b);
  const channel = (from: number, to: number) =>
    Math.round(from + (to - from) * ratio)
      .toString(16)
      .padStart(2, "0");
  return `#${channel(r1, r2)}${channel(g1, g2)}${channel(b1, b2)}`;
}

function colourOr(value: string, fallback: string): string {
  return isHexColor(value) ? value.toLowerCase() : fallback;
}

function atomsOf(spec: UiSpec): UiAtom[] {
  const atoms: UiAtom[] = [];
  for (const section of spec.sections) {
    for (const row of section.rows) atoms.push(...row.atoms);
    for (const surface of section.surfaces) {
      for (const row of surface.rows) atoms.push(...row.atoms);
    }
  }
  return atoms;
}

/** Surface colours ordered by how often they occur, most common first. */
function rankSurfaceColours(spec: UiSpec, page: string, accent: string): string[] {
  const counts = new Map<string, number>();
  const add = (colour: string) => {
    if (!isHexColor(colour)) return;
    if (colourDistance(colour, page) < PAGE_DISTANCE) return;
    if (colourDistance(colour, accent) < ACCENT_DISTANCE) return;
    if (chroma(colour) >= VIVID_CHROMA) return;
    counts.set(colour, (counts.get(colour) ?? 0) + 1);
  };
  for (const atom of atomsOf(spec)) {
    if (atom.kind !== "button") add(atom.bg);
  }
  for (const section of spec.sections) {
    for (const surface of section.surfaces) add(surface.background);
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([colour]) => colour);
}

/** Secondary ink candidates: text foregrounds that are not the accent itself. */
function rankMutedColours(atoms: UiAtom[], accent: string): string[] {
  const counts = new Map<string, number>();
  for (const atom of atoms) {
    if (atom.kind !== "text" || !isHexColor(atom.fg)) continue;
    if (colourDistance(atom.fg, accent) < ACCENT_DISTANCE) continue;
    counts.set(atom.fg, (counts.get(atom.fg) ?? 0) + 1);
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([colour]) => colour);
}

function positiveUnique(values: number[]): number[] {
  return [...new Set(values.filter((value) => Number.isFinite(value) && value > 0).map((value) => Math.round(value)))].sort(
    (a, b) => a - b,
  );
}

function deriveFont(scale: number[]): ThemeTokens["font"] {
  const sizes = positiveUnique(scale);
  if (!sizes.length) return { body: 16, heading: 32, caption: 12 };
  const bodyRange = sizes.filter((size) => size >= 13 && size <= 17);
  return {
    body: Math.round(median(bodyRange.length ? bodyRange : sizes)),
    heading: sizes[sizes.length - 1],
    caption: sizes[0],
  };
}

/** Pad a measured scale so every slot is present and the values never decrease. */
function padScale(values: number[], fallbacks: number[], count: number): number[] {
  const out: number[] = [];
  for (let index = 0; index < count; index++) {
    if (index < values.length) {
      out.push(values[index]);
      continue;
    }
    const previous = out[index - 1] ?? 0;
    out.push(Math.max(previous + 4, fallbacks[index] ?? previous + 4));
  }
  for (let index = 1; index < out.length; index++) {
    out[index] = Math.max(out[index], out[index - 1]);
  }
  return out;
}

export function deriveTheme(spec: UiSpec): ThemeTokens {
  const background = colourOr(spec.image.background, "#0e1116");
  const text = colourOr(spec.text, contrastInk(background));
  const accent = colourOr(spec.primary, "#3f8cff");
  const atoms = atomsOf(spec);
  const rankedSurfaces = rankSurfaceColours(spec, background, accent);
  const surface = rankedSurfaces[0] ?? mix(background, text, 0.08);
  const surfaceAlt = rankedSurfaces[1] ?? mix(surface, background, 0.35);
  // `muted` must stay a secondary ink: never collapse it into the body colour.
  const mutedCandidates = rankMutedColours(atoms, accent).filter((colour) => colour !== text);
  const muted = mutedCandidates[0] ?? mix(text, background, 0.45);
  const radii = positiveUnique(spec.tokens.radii);
  const spacing = positiveUnique(spec.tokens.spacing);
  const radiusScale = padScale(radii, FALLBACK_RADIUS, 3);
  const spacingScale = padScale(spacing, FALLBACK_SPACING, 5);
  return {
    colors: {
      background,
      surface,
      surfaceAlt,
      border: mix(background, text, 0.14),
      text,
      muted,
      accent,
      accentInk: contrastInk(accent),
    },
    radius: {
      sm: radiusScale[0],
      md: radiusScale[1],
      lg: radiusScale[2],
      pill: 9999,
    },
    spacing: {
      xs: spacingScale[0],
      sm: spacingScale[1],
      md: spacingScale[2],
      lg: spacingScale[3],
      xl: spacingScale[4],
    },
    font: deriveFont(spec.fontSizeScale),
  };
}

/** Tailwind v4 `@theme` block: one custom property per line, fixed order. */
export function renderTailwindTheme(tokens: ThemeTokens): string {
  const { colors, radius, spacing, font } = tokens;
  const lines = [
    "@theme {",
    `  --color-background:${colors.background};`,
    `  --color-surface:${colors.surface};`,
    `  --color-surface-alt:${colors.surfaceAlt};`,
    `  --color-border:${colors.border};`,
    `  --color-text:${colors.text};`,
    `  --color-muted:${colors.muted};`,
    `  --color-accent:${colors.accent};`,
    `  --color-accent-ink:${colors.accentInk};`,
    `  --radius-sm:${radius.sm}px;`,
    `  --radius-md:${radius.md}px;`,
    `  --radius-lg:${radius.lg}px;`,
    `  --radius-pill:${radius.pill}px;`,
    `  --spacing-xs:${spacing.xs}px;`,
    `  --spacing-sm:${spacing.sm}px;`,
    `  --spacing-md:${spacing.md}px;`,
    `  --spacing-lg:${spacing.lg}px;`,
    `  --spacing-xl:${spacing.xl}px;`,
    `  --text-body:${font.body}px;`,
    `  --text-heading:${font.heading}px;`,
    `  --text-caption:${font.caption}px;`,
    "}",
    "",
  ];
  return lines.join("\n");
}

/** Root utilities generated by the `@theme` block. */
export function themeClassName(_tokens: ThemeTokens): string {
  return "bg-background text-text";
}
