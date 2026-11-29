export const THINKING_WORD = "THINKING";
export const THINKING_WINDOW_WIDTH = 12;
export const THINKING_FRAME_COUNT = 8;
export const THINKING_TICK_MS = 240;
export const THINKING_HIGHLIGHT_COLUMN = 5;

export type ThinkingCell = { char: string; bright: boolean };

const TRAIL_GLYPH = ".";

export function thinkingFrameAt(timestampMs: number): number {
  const ticks = Math.floor(timestampMs / THINKING_TICK_MS);
  return ((ticks % THINKING_FRAME_COUNT) + THINKING_FRAME_COUNT) % THINKING_FRAME_COUNT;
}

export function buildThinkingFrame(frame: number, width: number = THINKING_WINDOW_WIDTH): ThinkingCell[] {
  const cells: ThinkingCell[] = [];
  for (let column = 0; column < width; column += 1) {
    cells.push({ char: " ", bright: false });
  }

  const step = ((frame % THINKING_FRAME_COUNT) + THINKING_FRAME_COUNT) % THINKING_FRAME_COUNT;
  // 8 frames, one column per tick; the word turns around at column 4 and slides
  // under a fixed scanner highlight.
  const offset = step <= 4 ? step : 8 - step;
  const pos = Math.min(offset, Math.max(0, width - THINKING_WORD.length));
  const highlightColumn = Math.min(THINKING_HIGHLIGHT_COLUMN, width - 1);

  for (let index = 0; index < THINKING_WORD.length; index += 1) {
    const column = pos + index;
    if (column < 0 || column >= width) continue;
    cells[column] = { char: THINKING_WORD[index], bright: column === highlightColumn };
  }

  const movingLeft = step > 4;
  // The wake marks the cell the word vacated on the previous tick. At the
  // right-hand turnaround that cell is the one just ahead of the word, so the
  // left side falls out of bounds and the far side carries the wake instead.
  let trailColumn = movingLeft ? pos + THINKING_WORD.length : pos - 1;
  if (trailColumn < 0 || trailColumn >= width) {
    trailColumn = pos + THINKING_WORD.length;
  }
  if (trailColumn >= 0 && trailColumn < width) {
    cells[trailColumn] = { char: TRAIL_GLYPH, bright: false };
  }

  return cells;
}

export function renderThinkingFrame(frame: number): string {
  return buildThinkingFrame(frame)
    .map((cell) => cell.char)
    .join("");
}
