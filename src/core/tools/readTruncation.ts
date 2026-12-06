/**
 * Shared notices for partially returned read results.
 *
 * A truncated read that only reports "N more lines" leaves the caller guessing,
 * and callers that cannot see the end of a file tend to re-issue the exact same
 * read until their execution budget expires. Every truncated read must instead
 * state the exact next call to make.
 */
export interface ReadTruncationInput {
  displayPath: string;
  /** Lines actually returned by this call. */
  shownLines: number;
  /** Total lines in the file. */
  totalLines: number;
  /** 1-indexed line where the next call must resume. */
  nextOffset: number;
  /** Line budget used by this call, echoed into the suggested continuation. */
  limit?: number;
}

/** Cap for the echoed path, keeping the notice short for very long paths. */
const MAX_DISPLAY_PATH_CHARS = 512;

function clampPositive(value: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.max(1, Math.trunc(value));
}

/**
 * Builds the trailing notice appended to a truncated read result.
 * Pure so the worker script, the in-process reader and tests share one contract.
 */
export function formatReadTruncationNotice(input: ReadTruncationInput): string {
  const shown = Math.max(0, Math.trunc(Number.isFinite(input.shownLines) ? input.shownLines : 0));
  const total = Math.max(0, Math.trunc(Number.isFinite(input.totalLines) ? input.totalLines : 0));
  const next = clampPositive(input.nextOffset, shown + 1);
  const limit = clampPositive(input.limit ?? shown, Math.max(1, shown));
  const path = input.displayPath.length > MAX_DISPLAY_PATH_CHARS
    ? `${input.displayPath.slice(0, MAX_DISPLAY_PATH_CHARS - 3)}...`
    : input.displayPath;
  const quotedPath = JSON.stringify(path);
  return (
    `... (output truncated: showing ${shown} of ${total} lines. ` +
    `NEXT: read({ filePaths: [{ path: ${quotedPath}, offset: ${next}, limit: ${limit} }] }) ` +
    `— do NOT re-request the same range.)`
  );
}
