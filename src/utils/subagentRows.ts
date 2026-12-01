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
 */
export function collectSubagentRows(instances: Iterable<[string, any]>): SubagentRow[] {
  const rows: SubagentRow[] = [];
  for (const [id, inst] of instances) {
    if (!inst) continue;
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
  return rows.sort(
    (a, b) => (STATUS_ORDER[a.status] ?? 99) - (STATUS_ORDER[b.status] ?? 99)
  );
}

/** Count of rows that can still make progress (used for the header hint). */
export function countActiveSubagents(rows: SubagentRow[]): number {
  return rows.filter((row) => row.isActive).length;
}
