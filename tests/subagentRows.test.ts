import { describe, it, expect } from "vitest";
import {
  collectSubagentRows,
  countActiveSubagents,
  isActiveSubagentStatus,
  subagentStatusGlyph,
} from "../src/utils/subagentRows.js";

function inst(overrides: Record<string, unknown> = {}) {
  return {
    typeName: "coder",
    role: "coder",
    status: "running",
    ...overrides,
  };
}

describe("subagent rows", () => {
  it("lists every subagent, including finished workers", () => {
    const rows = collectSubagentRows([
      ["a1", inst({ status: "completed" })],
      ["b2", inst({ status: "running" })],
      ["c3", inst({ status: "error" })],
    ]);
    expect(rows.map((r) => r.id)).toEqual(["b2", "a1", "c3"]);
  });

  it("orders running first, then waiting/paused, then finished, then failed", () => {
    const rows = collectSubagentRows([
      ["done", inst({ status: "completed" })],
      ["fail", inst({ status: "error" })],
      ["pause", inst({ status: "paused" })],
      ["run", inst({ status: "running" })],
    ]);
    expect(rows.map((r) => r.id)).toEqual(["run", "pause", "done", "fail"]);
  });

  it("marks only running rows as streaming and keeps the rest as finished", () => {
    const [running, completed] = collectSubagentRows([
      ["r", inst({ status: "running" })],
      ["c", inst({ status: "completed" })],
    ]);
    expect(running.isRunning).toBe(true);
    expect(running.isActive).toBe(true);
    expect(completed.isRunning).toBe(false);
    expect(completed.isActive).toBe(false);
  });

  it("gives every status a glyph and falls back for unknown ones", () => {
    expect(subagentStatusGlyph("running")).toBe("●");
    expect(subagentStatusGlyph("completed")).toBe("✓");
    expect(subagentStatusGlyph("error")).toBe("✕");
    expect(subagentStatusGlyph("paused")).toBe("⏸");
    expect(subagentStatusGlyph("something-new")).toBe("•");
  });

  it("counts only subagents that can still make progress", () => {
    const rows = collectSubagentRows([
      ["r", inst({ status: "running" })],
      ["w", inst({ status: "waiting" })],
      ["d", inst({ status: "completed" })],
      ["e", inst({ status: "error" })],
    ]);
    expect(countActiveSubagents(rows)).toBe(2);
    expect(isActiveSubagentStatus("idle")).toBe(true);
    expect(isActiveSubagentStatus("terminated")).toBe(false);
  });

  it("ignores empty slots so the list cannot render a ghost row", () => {
    const rows = collectSubagentRows([
      ["ok", inst()],
      ["gone", undefined],
    ]);
    expect(rows).toHaveLength(1);
  });
});
