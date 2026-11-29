export const THINKING_WORD = "THINKING";
export const THINKING_WINDOW_WIDTH = 12;
export const THINKING_FRAME_COUNT = 8;
export const THINKING_TICK_MS = 240;
export const THINKING_HIGHLIGHT_COLUMN = 5;

export type ThinkingCell = { char: string; bright: boolean };

// Wake glyphs, newest first: the cell vacated on the previous tick, then the one
// vacated a tick earlier. Two levels of fade soften the handover when the word
// reverses, instead of a single dot that teleports across the word.
const WAKE_GLYPHS = [":", "."] as const;

export function thinkingFrameAt(timestampMs: number): number {
  const ticks = Math.floor(timestampMs / THINKING_TICK_MS);
  return ((ticks % THINKING_FRAME_COUNT) + THINKING_FRAME_COUNT) % THINKING_FRAME_COUNT;
}

function normaliseStep(step: number): number {
  return ((step % THINKING_FRAME_COUNT) + THINKING_FRAME_COUNT) % THINKING_FRAME_COUNT;
}

function wordColumnAt(step: number, width: number): number {
  const normalised = normaliseStep(step);
  // 8 frames, one column per tick; the word turns around at column 4.
  const offset = normalised <= 4 ? normalised : 8 - normalised;
  return Math.min(offset, Math.max(0, width - THINKING_WORD.length));
}

export function buildThinkingFrame(frame: number, width: number = THINKING_WINDOW_WIDTH): ThinkingCell[] {
  const cells: ThinkingCell[] = [];
  for (let column = 0; column < width; column += 1) {
    cells.push({ char: " ", bright: false });
  }

  const step = normaliseStep(frame);
  const pos = wordColumnAt(step, width);
  // The word slides under a scanner highlight that never moves.
  const highlightColumn = Math.min(THINKING_HIGHLIGHT_COLUMN, width - 1);

  for (let index = 0; index < THINKING_WORD.length; index += 1) {
    const column = pos + index;
    if (column < 0 || column >= width) continue;
    cells[column] = { char: THINKING_WORD[index], bright: column === highlightColumn };
  }

  // Each wake marks a cell the word vacated. A cell the word has since covered is
  // absorbed, so the trail can never overwrite a letter.
  let currentColumn = pos;
  for (let age = 0; age < WAKE_GLYPHS.length; age += 1) {
    const previousColumn = wordColumnAt(step - age - 1, width);
    const vacated = currentColumn > previousColumn ? currentColumn - 1 : currentColumn + THINKING_WORD.length;
    currentColumn = previousColumn;
    if (vacated < 0 || vacated >= width) continue;
    if (cells[vacated].char !== " ") continue;
    cells[vacated] = { char: WAKE_GLYPHS[age], bright: false };
  }

  return cells;
}

export function renderThinkingFrame(frame: number): string {
  return buildThinkingFrame(frame)
    .map((cell) => cell.char)
    .join("");
}
