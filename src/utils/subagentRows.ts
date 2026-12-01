/**
 * subagentRows.ts — Pure row model for the subagent list above the input.
 *
 * Every subagent in the session gets a row (not just the running ones), so a
 * finished worker can still be opened and read. Transcripts found on disk are
 * merged in as `from disk` rows, using their `#meta` header when present.
 * Kept free of Ink/React so ordering and glyphs can be asserted without the TUI.
 */

export interface SubagentRow {
  id: string;
  typeName: string;
  role: string;
  /** Ordering/status bucket. Disk-only rows use "persisted". */
  status: string;
  /** Human-readable status shown in the list. */
  statusLabel: string;
  glyph: string;
  isRunning: boolean;
  /** What the action stream should describe; live workers only. */
  isActive: boolean;
  /** A persisted transcript exists for this id. */
  hasLog: boolean;
  /** Row came from a transcript on disk, not from the in-memory registry. */
  fromDisk: boolean;
}

/** Persisted input: either a bare id or a transcript entry with metadata. */
export type PersistedRowInput =
  | string
  | {
      id: string;
      typeName?: string;
      role?: string;
      status?: string;
      meta?: { typeName?: string; role?: string; status?: string };
    };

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

function normalizePersisted(entry: PersistedRowInput): {
  id: string;
  typeName?: string;
  role?: string;
  status?: string;
} {
  if (typeof entry === "string") return { id: entry };
  return {
    id: entry.id,
    typeName: entry.typeName ?? entry.meta?.typeName,
    role: entry.role ?? entry.meta?.role,
    status: entry.status ?? entry.meta?.status,
  };
}

/**
 * Build the ordered row list. Running work sorts first, then paused/waiting,
 * then finished work, then disk-only transcripts.
 */
export function collectSubagentRows(
  instances: Iterable<[string, any]>,
  persisted: Iterable<PersistedRowInput> = []
): SubagentRow[] {
  const disk = new Map<string, ReturnType<typeof normalizePersisted>>();
  for (const entry of persisted) {
    const normalized = normalizePersisted(entry);
    if (normalized.id) disk.set(normalized.id, normalized);
  }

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
      statusLabel: status,
      glyph: subagentStatusGlyph(status),
      isRunning: status === "running",
      isActive: isActiveSubagentStatus(status),
      hasLog: disk.has(id),
      fromDisk: false,
    });
  }

  for (const [id, entry] of disk) {
    if (seen.has(id)) continue;
    rows.push({
      id,
      typeName: entry.typeName ?? "subagent",
      role: entry.role ?? "from disk",
      status: "persisted",
      statusLabel: entry.status ?? "persisted",
      glyph: subagentStatusGlyph("persisted"),
      isRunning: false,
      isActive: false,
      hasLog: true,
      fromDisk: true,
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
