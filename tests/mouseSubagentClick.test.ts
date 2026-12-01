import { describe, it, expect, beforeEach, afterEach } from "vitest";
import React, { useRef } from "react";
import { EventEmitter } from "node:events";
import { Box, Text } from "ink";
import { render } from "ink-testing-library";
import { useMouseScroll } from "../src/hooks/useMouseScroll.js";
import { subagentInstances } from "../src/core/tools.js";
import { collectSubagentRows, resolveSubagentRowClick } from "../src/utils/subagentRows.js";

/**
 * Mouse hit-test coverage for the subagent section.
 *
 * Two layers:
 *  1. `resolveSubagentRowClick` — the pure mapping used by the hook (row math,
 *     scroll offset, header vs row, out-of-section clicks).
 *  2. A real `useMouseScroll` render that receives an SGR escape sequence through
 *     stdin, proving the wiring end to end.
 */

const SECTIONS = [
  { name: "subagents_header", startRow: 9, endRow: 9 },
  { name: "subagents", startRow: 9, endRow: 12 },
];

function seedWorkers() {
  subagentInstances.set("run1", {
    id: "run1",
    typeName: "coder",
    role: "coder",
    status: "running",
    logs: [],
    prompt: "",
  } as any);
  subagentInstances.set("done2", {
    id: "done2",
    typeName: "researcher",
    role: "researcher",
    status: "completed",
    logs: [],
    prompt: "",
  } as any);
}

describe("resolveSubagentRowClick", () => {
  beforeEach(() => {
    subagentInstances.clear();
    seedWorkers();
  });
  afterEach(() => {
    subagentInstances.clear();
  });

  it("maps the first body row to the first worker", () => {
    const rows = collectSubagentRows(subagentInstances.entries());
    const hit = resolveSubagentRowClick({ sections: SECTIONS, y: 10, rows, maxVisible: 3 });
    expect(hit).toEqual({ rowIndex: 0, absoluteIndex: 0, id: "run1" });
  });

  it("maps the next row to the finished worker", () => {
    const rows = collectSubagentRows(subagentInstances.entries());
    const hit = resolveSubagentRowClick({ sections: SECTIONS, y: 11, rows, maxVisible: 3 });
    expect(hit?.id).toBe("done2");
    expect(hit?.absoluteIndex).toBe(1);
  });

  it("treats the header row as a header, not a worker", () => {
    const rows = collectSubagentRows(subagentInstances.entries());
    const hit = resolveSubagentRowClick({ sections: SECTIONS, y: 9, rows, maxVisible: 3 });
    expect(hit).toEqual({ rowIndex: -1, absoluteIndex: -1 });
  });

  it("ignores clicks outside the subagent section", () => {
    const rows = collectSubagentRows(subagentInstances.entries());
    expect(resolveSubagentRowClick({ sections: SECTIONS, y: 40, rows, maxVisible: 3 })).toBeUndefined();
  });

  it("applies the scroll offset so a scrolled list opens the visible row", () => {
    const rows = collectSubagentRows(subagentInstances.entries());
    const hit = resolveSubagentRowClick({
      sections: SECTIONS,
      y: 10,
      rows,
      scrollOffset: 1,
      maxVisible: 3,
    });
    expect(hit?.absoluteIndex).toBe(1);
    expect(hit?.id).toBe("done2");
  });

  it("clamps to the last row instead of returning a ghost id", () => {
    const rows = collectSubagentRows(subagentInstances.entries());
    const hit = resolveSubagentRowClick({ sections: SECTIONS, y: 12, rows, maxVisible: 3 });
    expect(hit?.absoluteIndex).toBe(1);
    expect(hit?.id).toBe("done2");
  });
});

function Harness({ ctx, emitter }: { ctx: any; emitter: any }) {
  const ref = useRef<any>(null);
  ref.current = ctx;
  useMouseScroll(ref, emitter);
  return React.createElement(Box, null, React.createElement(Text, null, "mouse-harness"));
}

function makeCtx() {
  const opened: string[] = [];
  const collapsed: string[] = [];
  const ctx: any = {
    scrollChat: () => {},
    terminalHeight: 40,
    focusMode: "input",
    setFocusMode: () => {},
    setScrollOffset: () => {},
    focusedResponseIndex: null,
    setFocusedResponseIndex: () => {},
    setFocusedResponseOffset: () => {},
    focusWindowHeight: 10,
    responseLinesCount: 0,
    sections: SECTIONS,
    setSubagentsScrollOffset: () => {},
    setProcsScrollOffset: () => {},
    setChecklistScrollOffset: () => {},
    runningSubagentsCount: 2,
    runningTasksCount: 0,
    checklistTasksCount: 0,
    maxSubagentsVisible: 3,
    maxProcsVisible: 3,
    maxChecklistVisible: 3,
    toggleCollapse: (name: string) => collapsed.push(name),
    openResponseAtIndex: () => {},
    visibleLinePositions: [],
    subagentsScrollOffset: 0,
    subagentsSelectedIndex: 0,
    setSubagentsSelectedIndex: () => {},
    onOpenSubagent: (id: string) => opened.push(id),
  };
  return { ctx, opened, collapsed };
}

const wait = (ms = 40) => new Promise((resolve) => setTimeout(resolve, ms));

describe("useMouseScroll subagent rows", () => {
  const originalIsTTY = process.stdin.isTTY;

  beforeEach(() => {
    subagentInstances.clear();
    seedWorkers();
    // The hook only listens when stdin looks like a terminal.
    Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
  });

  afterEach(() => {
    Object.defineProperty(process.stdin, "isTTY", {
      value: originalIsTTY,
      configurable: true,
    });
    subagentInstances.clear();
  });

  it("opens a worker from its SGR mouse click", async () => {
    const { ctx, opened } = makeCtx();
    const emitter = new EventEmitter();
    const { unmount } = render(React.createElement(Harness, { ctx, emitter }));
    await wait(30); // let the hook's effect register its listener
    emitter.emit("input", Buffer.from("\u001b[<0;5;10M"));
    await wait();
    expect(opened).toEqual(["run1"]);
    unmount();
  });

  it("does not open a worker when the header is clicked", async () => {
    const { ctx, opened, collapsed } = makeCtx();
    const emitter = new EventEmitter();
    const { unmount } = render(React.createElement(Harness, { ctx, emitter }));
    await wait(30); // let the hook's effect register its listener
    emitter.emit("input", Buffer.from("\u001b[<0;5;9M"));
    await wait();
    expect(opened).toEqual([]);
    expect(collapsed).toContain("subagents");
    unmount();
  });
});
