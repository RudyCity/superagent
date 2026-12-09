/**
 * Palette for the terminal chrome that surrounds metadata cards
 * (system info, auto-checkpoint, collapsed previews).
 *
 * These tones must stay legible on BOTH light and dark terminals, so they are
 * expressed as ANSI color names rather than hex values. Ink resolves a named
 * color through the terminal's own palette, which the user's theme has already
 * calibrated for its background. A hardcoded hex value cannot do that: a
 * near-black hex disappears on a dark canvas, and a near-white hex disappears
 * on a light one.
 *
 * `gray` (ANSI bright black) is the conventional muted-chrome tone and is the
 * only named color that clears the 3:1 large-text floor against both a pure
 * black and a pure white background in the standard xterm palette. Visual
 * hierarchy comes from `bold` / `dimColor` / `italic` at the call sites, not
 * from the color value.
 *
 * Do not replace these with hex literals. See tests/tuiPalette.test.ts.
 */
export const SYSTEM_INFO_PALETTE = {
  /** Card header, brackets, and connector prefix. */
  title: "gray",
  /** Body lines rendered inside the card. */
  body: "gray",
  /** Secondary affordances such as the Ctrl+O hint. */
  hint: "gray",
} as const;

/**
 * Palette for the status-bar footer.
 *
 * The footer used to recede by setting `dimColor` (SGR 2) on bright accents.
 * Dimming halves the rendered luminance, which pushes those accents below the
 * 3:1 floor on a light terminal — the exact failure this palette prevents.
 *
 * Every tone below clears 3:1 against BOTH a pure black and a pure white
 * canvas in the standard xterm palette, so hierarchy comes from weight, glyphs
 * and spacing instead of from dimming. Bright yellow/green/cyan are excluded on
 * purpose: they measure 1.07-1.37 against white and are unreadable there.
 *
 * Do not replace these with hex literals. See tests/tuiPalette.test.ts.
 */
export const FOOTER_PALETTE = {
  /** Session identity: model name, turn and step counters. */
  identity: "gray",
  /** Neutral separators and idle counters. */
  muted: "gray",
  /** Running work and telemetry: tasks, subagents, locks, throughput, vision. */
  accent: "blueBright",
  /** Memory service state. */
  memory: "magenta",
  /** Safety-critical warnings such as YOLO mode. */
  danger: "redBright",
} as const;
