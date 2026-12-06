// Canonical ANSI escape stripping for model-facing output.
//
// Command output captured from a TTY (or from tools that colourise their own
// output, e.g. vitest, tsc, git) is full of SGR sequences. Those bytes are
// meaningless to the model, inflate the token count, and break naive parsing.
// The raw log on disk keeps the original bytes; only the model-facing view is
// cleaned.

/**
 * Strip ANSI CSI/OSC escape sequences from a string.
 *
 * Handles:
 *  - CSI sequences: ESC [ ... final-byte  (colours, cursor movement, erase)
 *  - OSC sequences: ESC ] ... BEL|ST     (window titles, hyperlinks)
 */
export function stripAnsi(s: string): string {
  if (!s) return s;
  // Fast path: most output has no ESC at all.
  if (!s.includes("\u001b")) return s;
  return s
    .replace(/\u001b\[[0-9;?]*[a-zA-Z]/g, "")
    .replace(/\u001b\][^\u0007]*\u0007/g, "")
    .replace(/\u001b\][^\u001b]*\u001b\\/g, "");
}
