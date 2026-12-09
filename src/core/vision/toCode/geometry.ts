/** Pure geometry and colour helpers for the vision-to-code spec builder. */
import type { Box } from "./types.js";

export function width(box: Box): number {
  return Math.max(0, box[2] - box[0]);
}

export function height(box: Box): number {
  return Math.max(0, box[3] - box[1]);
}

export function area(box: Box): number {
  return width(box) * height(box);
}

export function centerOf(box: Box): [number, number] {
  return [(box[0] + box[2]) / 2, (box[1] + box[3]) / 2];
}

export function union(boxes: Box[]): Box {
  if (!boxes.length) return [0, 0, 0, 0];
  let [x1, y1, x2, y2] = boxes[0];
  for (const box of boxes.slice(1)) {
    x1 = Math.min(x1, box[0]);
    y1 = Math.min(y1, box[1]);
    x2 = Math.max(x2, box[2]);
    y2 = Math.max(y2, box[3]);
  }
  return [x1, y1, x2, y2];
}

export function overlapX(a: Box, b: Box): number {
  return Math.max(0, Math.min(a[2], b[2]) - Math.max(a[0], b[0]));
}

export function overlapY(a: Box, b: Box): number {
  return Math.max(0, Math.min(a[3], b[3]) - Math.max(a[1], b[1]));
}

export function overlapRatio(a: Box, b: Box): number {
  const overlap = overlapX(a, b) * overlapY(a, b);
  return overlap / Math.max(1, Math.min(area(a), area(b)));
}

export function containsRatio(inner: Box, outer: Box): boolean {
  const overlap = overlapX(inner, outer) * overlapY(inner, outer);
  return overlap / Math.max(1, area(inner)) >= 0.6;
}

export function iou(a: Box, b: Box): number {
  const overlap = overlapX(a, b) * overlapY(a, b);
  if (!overlap) return 0;
  return overlap / Math.max(1, area(a) + area(b) - overlap);
}

export function median(values: number[]): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/** Snap a measurement to a Tailwind-friendly 4px cadence, keeping small values exact. */
export function snap(value: number): number {
  if (value <= 0) return 0;
  if (value < 8) return Math.round(value);
  return Math.round(value / 4) * 4;
}

function channelToLinear(value: number): number {
  const c = value / 255;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

export function luminance(hex: string): number {
  const [r, g, b] = hexToRgb(hex);
  return 0.2126 * channelToLinear(r) + 0.7152 * channelToLinear(g) + 0.0722 * channelToLinear(b);
}

export function hexToRgb(hex: string): [number, number, number] {
  const value = hex.replace("#", "");
  if (value.length !== 6) return [0, 0, 0];
  return [
    Number.parseInt(value.slice(0, 2), 16) || 0,
    Number.parseInt(value.slice(2, 4), 16) || 0,
    Number.parseInt(value.slice(4, 6), 16) || 0,
  ];
}

export function isHexColor(value: string): boolean {
  return /^#[0-9a-f]{6}$/i.test(value);
}

/** HSL saturation, 0..1. Used to pick the primary accent from the palette. */
export function saturation(hex: string): number {
  const [r, g, b] = hexToRgb(hex).map((v) => v / 255);
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  if (max === min) return 0;
  const lightness = (max + min) / 2;
  return lightness > 0.5 ? (max - min) / (2 - max - min) : (max - min) / (max + min);
}

/** Raw chroma 0..255: unlike HSL saturation it does not explode on near-black. */
export function chroma(hex: string): number {
  const [r, g, b] = hexToRgb(hex);
  return Math.max(r, g, b) - Math.min(r, g, b);
}

/** Relative colour distance, 0..441. Used to reject near-identical text colours. */
export function colourDistance(a: string, b: string): number {
  const [r1, g1, b1] = hexToRgb(a);
  const [r2, g2, b2] = hexToRgb(b);
  return Math.hypot(r1 - r2, g1 - g2, b1 - b2);
}

/** Legible fallback text colour for a surface. */
export function contrastInk(background: string): string {
  return luminance(background) > 0.45 ? "#111111" : "#f5f7fa";
}
