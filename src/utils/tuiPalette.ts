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
