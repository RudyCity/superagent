import { describe, it, expect, vi } from "vitest";
import React from "react";
import { render } from "ink-testing-library";
import { StatusBar } from "../src/components/status-bar.js";
import { ThinkingWord } from "../src/components/common/LoadingIndicators.js";

// The idle-CPU fix must not freeze the footer: the status bar still paints its
// READY state, and the processing spinner still animates while a turn runs.
const baseProps = {
  modelName: "deepseek/deepseek-v4.1-flash",
  contextPercentage: 12,
  tokensUp: 1200,
  tokensDown: 340,
  liveStreamTokens: 0,
  activeContextUsage: 1200,
  contextLimit: 128000,
  turnCount: 1,
  stepCount: 2,
  runningTasksCount: 0,
  runningSubagentsCount: 0,
  gitBranch: "main",
  worktreeCount: 1,
  lastSpeed: null,
  formatCompactNumber: (value: number) => String(value),
};

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("idle CPU fix keeps the footer alive", () => {
  it("paints READY and the session metrics when idle", () => {
    const { lastFrame, unmount } = render(
      React.createElement(StatusBar, { ...baseProps, isProcessing: false })
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("READY");
    expect(frame).toContain("Turn: 1");
    expect(frame).toContain("Ctx: 12%");
    unmount();
  });

  it("animates the processing word on its own timer", async () => {
    // The [R] pulse is colour-only, so the text-visible animation lives in the
    // thinking word. It must keep ticking while a turn is running.
    const { lastFrame, unmount } = render(React.createElement(ThinkingWord, {}));
    const first = lastFrame() ?? "";
    expect(first.trim().length).toBeGreaterThan(0);

    await vi.waitFor(
      () => {
        expect(lastFrame() ?? "").not.toBe(first);
      },
      { timeout: 2000, interval: 60 }
    );

    unmount();
  });

  it("keeps the processing footer marking a running turn", () => {
    const { lastFrame, unmount } = render(
      React.createElement(StatusBar, { ...baseProps, isProcessing: true })
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("RUNNING");
    expect(frame).not.toContain("READY");
    unmount();
  });

  it("rotates a spinner beside a steady RUNNING label without shifting the footer text after it", async () => {
    const { lastFrame, unmount } = render(
      React.createElement(StatusBar, { ...baseProps, isProcessing: true })
    );
    const columnOfModel = (frame: string) =>
      frame.split("\n").find((line) => line.includes(baseProps.modelName))?.indexOf(baseProps.modelName);
    const spinnerGlyphs = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
    const glyphOf = (frame: string) => spinnerGlyphs.find((glyph) => frame.includes(glyph));

    const first = lastFrame() ?? "";
    expect(first).toContain("RUNNING");
    expect(first).not.toContain("READY");
    expect(glyphOf(first)).toBeDefined();
    const firstColumn = columnOfModel(first);

    // The label never blinks off and the footer layout never shifts, while
    // the 1-char spinner glyph keeps rotating.
    const seenGlyphs = new Set([glyphOf(first)]);
    await vi.waitFor(
      () => {
        const frame = lastFrame() ?? "";
        expect(frame).toContain("RUNNING");
        expect(columnOfModel(frame)).toBe(firstColumn);
        seenGlyphs.add(glyphOf(frame));
        expect(seenGlyphs.size).toBeGreaterThan(1);
      },
      { timeout: 3000, interval: 50 }
    );

    unmount();
  });

  it("does not repaint an idle footer on a timer", async () => {
    const { lastFrame, unmount } = render(
      React.createElement(StatusBar, { ...baseProps, isProcessing: false })
    );
    const first = lastFrame() ?? "";
    await wait(700);
    expect(lastFrame() ?? "").toBe(first);
    unmount();
  });
});
