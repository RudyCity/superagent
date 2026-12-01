/**
 * subagentRows.ts — Pure row model for the subagent list above the input.
 *
 * Every subagent in the session gets a row (not just the running ones), so a
 * finished worker can still be opened and read. Kept free of Ink/React so the
 * ordering and glyphs can be asserted without mounting the TUI.
 */

export interface SubagentRow {
  id: string;
  typeName: string;
  role: string;
  status: string;
  glyph: string;
  isRunning: boolean;
  /** What the action stream should describe; running workers only. */
  isActive: boolean;
}

const STATUS_ORDER: Record<string, number> = {
  running: 0,
  waiting: 1,
  paused: 2,
  idle: 3,
  completed: 4,
  error: 5,
  quarantined: 6,
  terminated: 7,
  persisted: 8,
};

const STATUS_GLYPH: Record<string, string> = {
  running: "●",
  waiting: "◌",
  paused: "⏸",
  idle: "○",
  completed: "✓",
  error: "✕",
  quarantined: "⚠",
  terminated: "✖",
  persisted: "▤",
};

export function subagentStatusGlyph(status: string): string {
  return STATUS_GLYPH[status] ?? "•";
}

/** Statuses that mean the worker can still make progress. */
export function isActiveSubagentStatus(status: string): boolean {
  return status === "running" || status === "waiting" || status === "paused" || status === "idle";
}

/**
 * Build the ordered row list. Running work sorts first, then paused/waiting,
 * then finished work, so the list stays useful as workers complete.
 *
 * `persistedIds` are transcript ids found on disk that no longer exist in
 * memory: they are appended as `persisted` rows so a finished worker can still
 * be opened and read after its process exited.
 */
export function collectSubagentRows(
  instances: Iterable<[string, any]>,
  persistedIds: Iterable<string> = []
): SubagentRow[] {
  const rows: SubagentRow[] = [];
  const seen = new Set<string>();
  for (const [id, inst] of instances) {
    if (!inst) continue;
    seen.add(id);
    const status = String(inst.status ?? "idle");
    rows.push({
      id,
      typeName: String(inst.typeName ?? "subagent"),
      role: String(inst.role ?? "worker"),
      status,
      glyph: subagentStatusGlyph(status),
      isRunning: status === "running",
      isActive: isActiveSubagentStatus(status),
    });
  }
  for (const id of persistedIds) {
    if (!id || seen.has(id)) continue;
    seen.add(id);
    rows.push({
      id,
      typeName: "subagent",
      role: "from disk",
      status: "persisted",
      glyph: subagentStatusGlyph("persisted"),
      isRunning: false,
      isActive: false,
    });
  }
  return rows.sort(
    (a, b) => (STATUS_ORDER[a.status] ?? 99) - (STATUS_ORDER[b.status] ?? 99)
  );
}

/** Count of rows that can still make progress (used for the header hint). */
export function countActiveSubagents(rows: SubagentRow[]): number {
  return rows.filter((row) => row.isActive).length;
}

export interface SubagentClickResolution {
  /** Row within the visible window (0-based), or -1 for the section header. */
  rowIndex: number;
  /** Row within the full list (0-based). */
  absoluteIndex: number;
  /** Worker id to open, absent for a header click. */
  id?: string;
}

/**
 * Map a mouse click row onto a subagent row.
 *
 * The section boundary starts at the header row, so entries begin at
 * `startRow + 1`. Returns undefined when the click is outside the subagents
 * section entirely, and `rowIndex: -1` for the header (which toggles collapse,
 * it does not open a worker).
 */
export function resolveSubagentRowClick(args: {
  sections: Array<{ name: string; startRow: number; endRow: number }>;
  y: number;
  rows: SubagentRow[];
  scrollOffset?: number;
  maxVisible?: number;
}): SubagentClickResolution | undefined {
  const { sections, y, rows } = args;
  const section = sections.find(
    (candidate) => candidate.name === "subagents" && y >= candidate.startRow && y <= candidate.endRow
  );
  if (!section) return undefined;

  const rowIndex = y - (section.startRow + 1);
  if (rowIndex < 0) return { rowIndex: -1, absoluteIndex: -1 };
  const maxVisible = args.maxVisible ?? Number.POSITIVE_INFINITY;
  if (rowIndex >= maxVisible || rows.length === 0) return { rowIndex, absoluteIndex: -1 };

  const absoluteIndex = Math.min(
    Math.max(0, rowIndex + (args.scrollOffset ?? 0)),
    rows.length - 1
  );
  return { rowIndex, absoluteIndex, id: rows[absoluteIndex]?.id };
}
