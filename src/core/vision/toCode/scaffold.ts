/**
 * Deterministic React + Tailwind scaffold from a UI spec.
 *
 * This is a starting point, not a pixel-perfect clone: semantic sections, row
 * layout, measured type sizes and sampled colours are real; radii, shadows,
 * hover states and responsive breakpoints still need a human decision.
 */
import type { UiAtom, UiRow, UiSection, UiSpec, UiSurface } from "./types.js";
import { themeClassName, type ThemeTokens } from "./theme.js";
import { clamp, hexToRgb, median, overlapY, snap } from "./geometry.js";

const SAFE_TEXT = /^[A-Za-z0-9 .,:;!?'"+\-–—%()/&·@$#°*]+$/u;

export interface ScaffoldOptions {
  /** Named tokens from `deriveTheme`; switches the scaffold to role classes. */
  theme?: ThemeTokens;
}

function tokenBackground(colour: string, theme?: ThemeTokens): string {
  if (!theme) return `bg-[${colour}]`;
  const value = colour.toLowerCase();
  const { background, surface, surfaceAlt, accent } = theme.colors;
  if (value === background) return "bg-background";
  if (value === surface) return "bg-surface";
  if (value === surfaceAlt) return "bg-surface-alt";
  if (value === accent) return "bg-accent";
  return `bg-[${colour}]`;
}

function tokenInk(colour: string, theme?: ThemeTokens): string {
  if (!theme) return `text-[${colour}]`;
  const value = colour.toLowerCase();
  const { background, text, muted, accent, accentInk } = theme.colors;
  if (value === text) return "text-text";
  if (value === muted) return "text-muted";
  if (value === accent) return "text-accent";
  if (value === accentInk) return "text-accent-ink";
  if (value === background) return "text-background";
  return `text-[${colour}]`;
}

function tokenBorder(colour: string, theme?: ThemeTokens): string {
  if (!theme) return `border-[${colour}]`;
  return colour.toLowerCase() === theme.colors.border ? "border-border" : `border-[${colour}]`;
}

function px(value: number): string {
  return `[${Math.max(0, Math.round(value))}px]`;
}

function mix(a: string, b: string, ratio: number): string {
  const [r1, g1, b1] = hexToRgb(a);
  const [r2, g2, b2] = hexToRgb(b);
  const channel = (from: number, to: number) =>
    Math.round(from + (to - from) * ratio)
      .toString(16)
      .padStart(2, "0");
  return `#${channel(r1, r2)}${channel(g1, g2)}${channel(b1, b2)}`;
}

function jsxText(text: string, fallback: string): string {
  const clean = text.replace(/\s+/g, " ").trim() || fallback;
  return SAFE_TEXT.test(clean) ? clean : `{${JSON.stringify(clean)}}`;
}

function jsxAttribute(text: string, fallback: string): string {
  const clean = text.replace(/\s+/g, " ").trim() || fallback;
  return `"${clean.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function weightClass(weight: UiAtom["weight"]): string {
  return weight === 700 ? "font-bold" : weight === 600 ? "font-semibold" : weight === 500 ? "font-medium" : "font-normal";
}

function headingLevel(spec: UiSpec, fontSize: number): number {
  const sizes = [...new Set(spec.sections.flatMap((section) => [
    ...section.rows.flatMap((row) => row.atoms.filter((atom) => atom.kind === "heading").map((atom) => atom.fontSize)),
    ...section.surfaces.flatMap((surface) => surface.rows.flatMap((row) =>
      row.atoms.filter((atom) => atom.kind === "heading").map((atom) => atom.fontSize))),
  ]))].sort((a, b) => b - a);
  const index = sizes.indexOf(fontSize);
  return Math.min(3, Math.max(1, index + 1));
}

function renderAtom(atom: UiAtom, spec: UiSpec, indent: string, fill: boolean, theme?: ThemeTokens): string {
  const size = `text-${px(atom.fontSize)}`;
  const ink = tokenInk(atom.fg, theme);
  const font = weightClass(atom.weight);
  switch (atom.kind) {
    case "heading": {
      const level = headingLevel(spec, atom.fontSize);
      return `${indent}<h${level} className="${size} ${font} leading-tight tracking-tight ${ink}">${jsxText(atom.text, "Section heading")}</h${level}>`;
    }
    case "link":
      return `${indent}<a href="#" className="${size} ${font} ${ink} hover:underline">${jsxText(atom.text, "Link")}</a>`;
    case "button": {
      const padX = clamp(snap((atom.box[2] - atom.box[0]) * 0.22), 8, 28);
      const padY = clamp(snap(((atom.box[3] - atom.box[1]) - atom.fontSize * 1.15) / 2), 4, 16);
      const radius = atom.radius && atom.radius > 0 ? atom.radius : 8;
      return `${indent}<button type="button" className="inline-flex items-center justify-center rounded-${px(radius)} ${tokenBackground(atom.bg, theme)} px-${px(padX)} py-${px(padY)} ${size} ${font} ${ink}">${jsxText(atom.text, "Action")}</button>`;
    }
    case "field": {
      const padX = clamp(snap((atom.box[3] - atom.box[1]) * 0.3), 8, 20);
      const padY = clamp(snap(((atom.box[3] - atom.box[1]) - atom.fontSize * 1.2) / 2), 6, 14);
      const border = mix(atom.bg, atom.fg, 0.18);
      const radius = atom.radius && atom.radius > 0 ? atom.radius : 8;
      const focus = theme ? "focus:border-accent" : `focus:border-[${spec.primary}]`;
      return `${indent}<input type="text" placeholder=${jsxAttribute(atom.text, "Placeholder")} className="${fill ? "w-full" : "w-" + px(atom.box[2] - atom.box[0])} rounded-${px(radius)} border ${tokenBorder(border, theme)} ${tokenBackground(atom.bg, theme)} px-${px(padX)} py-${px(padY)} ${size} ${ink} outline-none ${focus}" />`;
    }
    case "image": {
      const size = `h-${px(atom.box[3] - atom.box[1])} w-${px(atom.box[2] - atom.box[0])}`;
      const radius = atom.radius && atom.radius > 0
        ? atom.radius
        : clamp(snap(Math.min(atom.box[2] - atom.box[0], atom.box[3] - atom.box[1]) * 0.12), 2, 12);
      if (atom.assetSrc) {
        return `${indent}<img src=${jsxAttribute(atom.assetSrc, "")} alt=${jsxAttribute(atom.assetAlt ?? "", "")} className="${size} rounded-${px(radius)} object-cover" />`;
      }
      return `${indent}<div role="img" aria-label=${jsxAttribute(atom.assetAlt || "Image placeholder", "Image placeholder")} className="${size} rounded-${px(radius)} ${tokenBackground(atom.bg, theme)}" />`;
    }
    default: {
      const leading = atom.lineHeight ? `leading-${px(atom.lineHeight)}` : "leading-snug";
      return `${indent}<p className="${size} ${font} ${leading} ${ink}${fill ? " flex-1" : ""}">${jsxText(atom.text, "Copy")}</p>`;
    }
  }
}

function renderGroup(atoms: UiAtom[], row: UiRow, spec: UiSpec, indent: string, theme?: ThemeTokens): string[] {
  const gap = `gap-${px(Math.min(48, Math.max(4, row.gap || 12)))}`;
  const lines = [`${indent}<div className="flex items-center ${gap}">`];
  for (const atom of atoms) lines.push(renderAtom(atom, spec, indent + "  ", false, theme));
  lines.push(`${indent}</div>`);
  return lines;
}

function renderRow(row: UiRow, spec: UiSpec, indent: string, theme?: ThemeTokens): string[] {
  if (row.atoms.length === 1) {
    const atom = row.atoms[0];
    return [renderAtom(atom, spec, indent, atom.kind === "field", theme)];
  }
  // Cluster atoms separated by an unusually large gap into sub-groups, so a
  // brand + navigation + actions bar keeps its groups instead of spreading
  // every item evenly across the row.
  const threshold = Math.max(32, (row.gap || 12) * 3);
  const groups: UiAtom[][] = [[row.atoms[0]]];
  for (let index = 1; index < row.atoms.length; index++) {
    const gap = row.atoms[index].box[0] - row.atoms[index - 1].box[2];
    if (gap > threshold) groups.push([row.atoms[index]]);
    else groups[groups.length - 1].push(row.atoms[index]);
  }
  const justify = row.align === "between" ? " justify-between" : row.align === "center" ? " justify-center" : "";
  if (groups.length > 1) {
    const lines = [`${indent}<div className="flex w-full items-center${justify}">`];
    for (const group of groups) lines.push(...renderGroup(group, row, spec, indent + "  "));
    lines.push(`${indent}</div>`);
    return lines;
  }
  const wrap = row.atoms.length > 4 ? " flex-wrap" : "";
  const lines = [`${indent}<div className="flex w-full items-center ${`gap-${px(Math.min(48, Math.max(4, row.gap || 12)))}`}${justify}${wrap}">`];
  for (const atom of row.atoms) {
    const fill = atom.kind === "text" && row.atoms.length <= 3;
    lines.push(renderAtom(atom, spec, indent + "  ", fill, theme));
  }
  lines.push(`${indent}</div>`);
  return lines;
}

function renderSurface(surface: UiSurface, spec: UiSpec, indent: string, theme?: ThemeTokens): string[] {
  const offsets = surface.rows.flatMap((row) => row.atoms.map((atom) =>
    atom.container
      ? Math.min(atom.box[0] - surface.box[0], atom.box[1] - surface.box[1])
      : Number.NaN));
  const inset = offsets.filter((value) => Number.isFinite(value) && value > 0);
  const padding = clamp(snap(inset.length ? median(inset) : 20), 12, 32);
  const radius = surface.radius > 0 ? surface.radius : 12;
  const lines = [`${indent}<div className="rounded-${px(radius)} ${tokenBackground(surface.background, theme)} p-${px(padding)}">`];
  surface.rows.forEach((row, index) => {
    if (index > 0) {
      const previous = surface.rows[index - 1];
      const gap = clamp(snap(row.box[1] - previous.box[3]), 4, 32);
      lines.push(`${indent}  <div className="mt-${px(gap)}">`);
      lines.push(...renderRow(row, spec, indent + "    ", theme));
      lines.push(`${indent}  </div>`);
      return;
    }
    lines.push(...renderRow(row, spec, indent + "  ", theme));
  });
  lines.push(`${indent}</div>`);
  return lines;
}

interface Block {
  top: number;
  bottom: number;
  lines: string[];
  surface?: UiSurface;
}

function sectionBlocks(section: UiSection, spec: UiSpec, indent: string, theme?: ThemeTokens): Block[] {
  const blocks: Block[] = section.rows.map((row) => ({
    top: row.box[1],
    bottom: row.box[3],
    lines: renderRow(row, spec, indent, theme),
  }));
  // Group side-by-side surfaces into one band, then keep left-to-right order
  // inside the band; a grid must not be ordered by a 1px y difference.
  const bands: UiSurface[][] = [];
  for (const surface of [...section.surfaces].sort((a, b) => a.box[1] - b.box[1] || a.box[0] - b.box[0])) {
    const band = bands.find((candidate) => candidate.some((member) => overlapY(member.box, surface.box) > 0));
    if (band) band.push(surface);
    else bands.push([surface]);
  }
  for (const band of bands) {
    const group = band.sort((a, b) => a.box[0] - b.box[0]);
    const top = Math.min(...group.map((surface) => surface.box[1]));
    const bottom = Math.max(...group.map((surface) => surface.box[3]));
    if (group.length === 1) {
      blocks.push({ top, bottom, lines: renderSurface(group[0], spec, indent, theme), surface: group[0] });
      continue;
    }
    const measured = group[1].box[0] - group[0].box[2];
    const gap = measured >= 4 ? clamp(snap(measured), 8, 32) : 16;
    const lines = [`${indent}<div className="grid grid-cols-${group.length} gap-${px(gap)}">`];
    for (const surface of group) lines.push(...renderSurface(surface, spec, indent + "  ", theme));
    lines.push(`${indent}</div>`);
    blocks.push({ top, bottom, lines, surface: group[0] });
  }
  return blocks.sort((a, b) => a.top - b.top);
}

function sectionTag(section: UiSection): string {
  if (section.role === "header") return "header";
  if (section.role === "footer") return "footer";
  return "section";
}

function renderSection(
  section: UiSection,
  spec: UiSpec,
  indent: string,
  marginTop?: number,
  horizontalPadding?: string,
  theme?: ThemeTokens,
): string[] {
  const tag = sectionTag(section);
  const divider = mix(spec.image.background, spec.text, 0.12);
  const borderClass = theme ? " border-border" : ` border-[${divider}]`;
  const border =
    section.role === "header"
      ? ` border-b${borderClass}`
      : section.role === "footer"
        ? ` border-t${borderClass}`
        : "";
  const spacing = marginTop ? ` mt-${px(marginTop)}` : "";
  const padY = section.role === "header" || section.role === "footer" ? " py-4" : "";
  const padX = horizontalPadding ? ` px-${horizontalPadding}` : "";
  const lines = [`${indent}<${tag} className="w-full${border}${padY}${padX}${spacing}">`];
  const blocks = sectionBlocks(section, spec, indent + "  ", theme);
  blocks.forEach((block, index) => {
    if (index === 0) {
      lines.push(...block.lines);
      return;
    }
    const gap = clamp(snap(block.top - blocks[index - 1].bottom), 8, 56);
    lines.push(`${indent}  <div className="mt-${px(gap)}">`);
    lines.push(...block.lines.map((line) => `  ${line}`));
    lines.push(`${indent}  </div>`);
  });
  lines.push(`${indent}</${tag}>`);
  return lines;
}

export function renderReactScaffold(spec: UiSpec, sourceName: string, options: ScaffoldOptions = {}): string {
  const theme = options.theme;
  const rootTone = theme
    ? themeClassName(theme)
    : `bg-[${spec.image.background}] text-[${spec.text}]`;
  const lines: string[] = [
    `// Generated by vision_to_code from ${sourceName} (${spec.image.width}×${spec.image.height}).`,
    "// Structure, type sizes and colours were measured from the screenshot.",
    "// Radii, shadows, hover states and responsive breakpoints still need a design decision.",
    "",
    "export default function GeneratedScreen() {",
    "  return (",
    `    <div className="min-h-screen w-full ${rootTone}">`,
  ];
  const shellRoles = new Set(["header", "footer"]);
  const content = spec.sections.filter((section) => !shellRoles.has(section.role));
  const padX = px(spec.container.paddingX);

  // A full-bleed header/footer keeps the page padding, while the centred app
  // shell constrains only the content sections.
  for (const section of spec.sections.filter((entry) => entry.role === "header")) {
    lines.push(...renderSection(section, spec, "      ", 0, padX, theme));
  }
  if (content.length) {
    const shell = spec.container.align === "center" ? "mx-auto " : "";
    lines.push(`      <div className="${shell}w-full max-w-${px(spec.container.maxWidth)} px-${padX}">`);
    content.forEach((section, index) => {
      const previous = index === 0 ? null : content[index - 1];
      const marginTop = previous
        ? clamp(snap(section.box[1] - previous.box[3]), 8, 64)
        : clamp(snap(section.box[1]), 8, 64);
      lines.push(...renderSection(section, spec, "        ", marginTop, undefined, theme));
    });
    lines.push("      </div>");
  }
  for (const section of spec.sections.filter((entry) => entry.role === "footer")) {
    lines.push(...renderSection(section, spec, "      ", 0, padX, theme));
  }
  lines.push("    </div>", "  );", "}", "");
  return lines.join("\n");
}
