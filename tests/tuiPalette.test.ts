import { describe, expect, it } from "vitest";
import { FOOTER_PALETTE, SYSTEM_INFO_PALETTE } from "../src/utils/tuiPalette.js";

/**
 * Guards the metadata-card palette against the regression it was written for:
 * hardcoded near-black hex values that vanish on a dark terminal.
 *
 * The palette must stay legible on both a light and a dark canvas, so it uses
 * ANSI color names that the terminal resolves through the user's own theme.
 */

/** Standard xterm RGB values for the ANSI names this palette is allowed to use. */
const XTERM_RGB: Record<string, string> = {
  black: "#000000",
  red: "#cd0000",
  green: "#00cd00",
  yellow: "#cdcd00",
  blue: "#0000ee",
  magenta: "#cd00cd",
  cyan: "#00cdcd",
  white: "#e5e5e5",
  gray: "#808080",
  grey: "#808080",
  redBright: "#ff0000",
  greenBright: "#00ff00",
  yellowBright: "#ffff00",
  blueBright: "#5c5cff",
  magentaBright: "#ff00ff",
  cyanBright: "#00ffff",
  whiteBright: "#ffffff",
};

const BACKGROUNDS = { dark: "#000000", light: "#ffffff" } as const;

function channelLuminance(value: number): number {
  const c = value / 255;
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

function relativeLuminance(hex: string): number {
  const n = Number.parseInt(hex.slice(1), 16);
  const r = (n >> 16) & 255;
  const g = (n >> 8) & 255;
  const b = n & 255;
  return 0.2126 * channelLuminance(r) + 0.7152 * channelLuminance(g) + 0.0722 * channelLuminance(b);
}

function contrastRatio(a: string, b: string): number {
  const l1 = relativeLuminance(a);
  const l2 = relativeLuminance(b);
  const hi = Math.max(l1, l2);
  const lo = Math.min(l1, l2);
  return (hi + 0.05) / (lo + 0.05);
}

const ENTRIES = Object.entries(SYSTEM_INFO_PALETTE);

/** WCAG AA large-text floor; terminal chrome is small text, so this is a minimum. */
const MIN_CONTRAST = 3;

describe("SYSTEM_INFO_PALETTE", () => {
  it("uses ANSI color names rather than hardcoded hex values", () => {
    for (const [role, value] of ENTRIES) {
      expect(value, `${role} must not be a hex literal`).not.toMatch(/^#/);
      expect(XTERM_RGB[value], `${role} must be a known ANSI color name`).toBeDefined();
    }
  });

  it("stays legible on a dark terminal", () => {
    for (const [role, value] of ENTRIES) {
      const ratio = contrastRatio(XTERM_RGB[value], BACKGROUNDS.dark);
      expect(ratio, `${role} on dark background`).toBeGreaterThanOrEqual(MIN_CONTRAST);
    }
  });

  it("stays legible on a light terminal", () => {
    for (const [role, value] of ENTRIES) {
      const ratio = contrastRatio(XTERM_RGB[value], BACKGROUNDS.light);
      expect(ratio, `${role} on light background`).toBeGreaterThanOrEqual(MIN_CONTRAST);
    }
  });
});

const FOOTER_ENTRIES = Object.entries(FOOTER_PALETTE);

describe("FOOTER_PALETTE", () => {
  it("uses ANSI color names rather than hardcoded hex values", () => {
    for (const [role, value] of FOOTER_ENTRIES) {
      expect(value, `${role} must not be a hex literal`).not.toMatch(/^#/);
      expect(XTERM_RGB[value], `${role} must be a known ANSI color name`).toBeDefined();
    }
  });

  it("stays legible on a dark terminal", () => {
    for (const [role, value] of FOOTER_ENTRIES) {
      const ratio = contrastRatio(XTERM_RGB[value], BACKGROUNDS.dark);
      expect(ratio, `${role} on dark background`).toBeGreaterThanOrEqual(MIN_CONTRAST);
    }
  });

  it("stays legible on a light terminal", () => {
    for (const [role, value] of FOOTER_ENTRIES) {
      const ratio = contrastRatio(XTERM_RGB[value], BACKGROUNDS.light);
      expect(ratio, `${role} on light background`).toBeGreaterThanOrEqual(MIN_CONTRAST);
    }
  });

  it("uses a single uniform dark tone for all footer text and icons", () => {
    for (const [role, value] of FOOTER_ENTRIES) {
      expect(value, `${role} must be uniform dark gray`).toBe("gray");
    }
  });

  it("rejects the bright tones that collapse on a light canvas", () => {
    // Guards the regression this palette replaced: bright yellow/green/cyan
    // measure 1.07-1.37 against white, so they cannot carry footer text.
    for (const banned of ["yellowBright", "greenBright", "cyanBright", "whiteBright"]) {
      const ratio = contrastRatio(XTERM_RGB[banned], BACKGROUNDS.light);
      expect(ratio, `${banned} must stay below the floor on light`).toBeLessThan(MIN_CONTRAST);
    }
  });
});
