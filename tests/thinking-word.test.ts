import React from "react";
import fs from "node:fs";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { render } from "ink";

vi.unmock("react");
vi.unmock("ink");

import { LoadingIndicator, ThinkingWord } from "../src/components/common/LoadingIndicators.js";
import {
  THINKING_FRAME_COUNT,
  THINKING_HIGHLIGHT_COLUMN,
  THINKING_TICK_MS,
  THINKING_WINDOW_WIDTH,
  THINKING_WORD,
  buildThinkingFrame,
  renderThinkingFrame,
  thinkingFrameAt,
} from "../src/components/common/thinking-word.js";

const componentSource = fs.readFileSync(
  fileURLToPath(new URL("../src/components/common/LoadingIndicators.tsx", import.meta.url)),
  "utf8",
);
const frames = Array.from({ length: THINKING_FRAME_COUNT }, (_, index) => buildThinkingFrame(index));

function stripAnsi(text: string): string {
  return text.replace(/\x1b\[[0-9;]*m/g, "");
}

const cleanups: Array<() => void> = [];

afterEach(() => {
  cleanups.splice(0).forEach((cleanup) => cleanup());
});

type InkFrameSource = { lastFrame?: () => string };

async function start(element: React.ReactElement, columns = 60) {
  const stdout = new PassThrough();
  Object.assign(stdout, { columns, isTTY: false });
  const stdin = new PassThrough();
  const stderr = new PassThrough();
  const chunks: string[] = [];
  stdout.on("data", (chunk) => {
    chunks.push(chunk.toString());
  });
  const app = render(element, {
    stdout: stdout as NodeJS.WriteStream,
    stdin: stdin as NodeJS.ReadStream,
    stderr: stderr as NodeJS.WriteStream,
    debug: true,
    exitOnCtrlC: false,
    patchConsole: false,
  });
  let disposed = false;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    app.unmount();
    app.cleanup();
    stdout.destroy();
    stdin.destroy();
    stderr.destroy();
  };
  cleanups.push(dispose);
  const read = () => stripAnsi(chunks.join(""));
  // ink 5.2.x has no lastFrame(); each debug paint is one stdout write, so the
  // last chunk is exactly the most recently painted frame.
  const lastFrame = () => {
    const instance = app as unknown as InkFrameSource;
    if (typeof instance.lastFrame === "function") return stripAnsi(instance.lastFrame());
    return stripAnsi(chunks[chunks.length - 1] ?? "");
  };
  const paintCount = () => chunks.length;
  return { app, read, lastFrame, paintCount, dispose };
}

describe("thinking-word frames", () => {
  it("renders every frame as a single fixed-width ASCII row", () => {
    expect(THINKING_FRAME_COUNT).toBe(8);
    expect(THINKING_WINDOW_WIDTH).toBe(12);
    expect(THINKING_TICK_MS).toBe(240);
    expect(THINKING_HIGHLIGHT_COLUMN).toBe(5);
    for (let index = 0; index < THINKING_FRAME_COUNT; index += 1) {
      const line = renderThinkingFrame(index);
      expect(line).toHaveLength(THINKING_WINDOW_WIDTH);
      expect(line).not.toContain("\n");
      expect(line).toMatch(/^[A-Z.: ]{12}$/);
      expect(frames[index]).toHaveLength(THINKING_WINDOW_WIDTH);
    }
    expect(buildThinkingFrame(0, 20)).toHaveLength(20);
  });

  it("keeps THINKING contiguous in every frame", () => {
    for (let index = 0; index < THINKING_FRAME_COUNT; index += 1) {
      expect(renderThinkingFrame(index)).toContain(THINKING_WORD);
    }
  });

  it("moves the word one column every tick and turns around at column 4", () => {
    const starts = frames.map((_, index) => renderThinkingFrame(index).indexOf(THINKING_WORD));
    expect(starts).toEqual([0, 1, 2, 3, 4, 3, 2, 1]);
    for (let index = 0; index < THINKING_FRAME_COUNT; index += 1) {
      const next = (index + 1) % THINKING_FRAME_COUNT;
      expect(renderThinkingFrame(index)).not.toBe(renderThinkingFrame(next));
      expect(Math.abs(starts[next] - starts[index])).toBe(1);
    }
  });

  it("keeps the scanner head stationary at column 5", () => {
    const letters = new Set<string>();
    for (let index = 0; index < THINKING_FRAME_COUNT; index += 1) {
      const frame = frames[index];
      const brightColumns = frame.flatMap((cell, column) => (cell.bright ? [column] : []));
      expect(brightColumns).toEqual([THINKING_HIGHLIGHT_COLUMN]);
      const brightChar = frame[THINKING_HIGHLIGHT_COLUMN].char;
      expect(brightChar).toMatch(/^[A-Z]$/);
      letters.add(brightChar);
    }
    expect(letters.size).toBeGreaterThan(1);
  });

  it("leaves a two-level ASCII fade in the cells the word just vacated", () => {
    const golden = [
      "THINKING:.  ",
      ":THINKING   ",
      ".:THINKING  ",
      " .:THINKING ",
      "  .:THINKING",
      "   THINKING:",
      "  THINKING:.",
      " THINKING:. ",
    ];
    expect(frames.map((_, index) => renderThinkingFrame(index))).toEqual(golden);
    // A cell the word has since covered is absorbed rather than drawn over a letter.
    expect(renderThinkingFrame(1).split("").filter((char) => char === ".")).toHaveLength(0);
    expect(renderThinkingFrame(5).split("").filter((char) => char === ".")).toHaveLength(0);
    for (const line of golden) {
      expect(line.split(":").length - 1).toBeLessThanOrEqual(1);
      expect(line.split(".").length - 1).toBeLessThanOrEqual(1);
    }
  });

  it("keeps the 8 loop frames distinct and wraps deterministically", () => {
    expect(new Set(frames.map((frame) => JSON.stringify(frame))).size).toBe(THINKING_FRAME_COUNT);
    expect(buildThinkingFrame(THINKING_FRAME_COUNT)).toEqual(frames[0]);
    expect(buildThinkingFrame(THINKING_FRAME_COUNT * 4 + 5)).toEqual(frames[5]);
    expect(buildThinkingFrame(-1)).toEqual(frames[THINKING_FRAME_COUNT - 1]);
  });

  it("marks exactly one bright cell per frame", () => {
    for (const frame of frames) {
      expect(frame.filter((cell) => cell.bright)).toHaveLength(1);
    }
  });
});

describe("thinkingFrameAt", () => {
  it("is deterministic and repeats every frame cycle", () => {
    for (let timestamp = 0; timestamp < 5000; timestamp += 37) {
      expect(thinkingFrameAt(timestamp)).toBe(thinkingFrameAt(timestamp));
      expect(thinkingFrameAt(timestamp)).toBe(
        thinkingFrameAt(timestamp + THINKING_TICK_MS * THINKING_FRAME_COUNT),
      );
    }
  });

  it("advances exactly one frame per tick", () => {
    for (let index = 0; index < THINKING_FRAME_COUNT; index += 1) {
      const timestamp = THINKING_TICK_MS * index;
      expect(thinkingFrameAt(timestamp)).toBe(index);
      expect(thinkingFrameAt(timestamp + THINKING_TICK_MS)).toBe((index + 1) % THINKING_FRAME_COUNT);
    }
  });

  it("maps a late-cycle timestamp to the same frame as its aligned tick", () => {
    const timestamp = THINKING_TICK_MS * 5;
    expect(thinkingFrameAt(timestamp)).toBe(5);
    expect(thinkingFrameAt(timestamp + 1)).toBe(5);
    expect(thinkingFrameAt(timestamp + THINKING_TICK_MS - 1)).toBe(5);
  });

  it("keeps negative timestamps inside the frame range", () => {
    expect(thinkingFrameAt(-1)).toBe(THINKING_FRAME_COUNT - 1);
    expect(thinkingFrameAt(-THINKING_TICK_MS)).toBe(THINKING_FRAME_COUNT - 1);
    expect(thinkingFrameAt(-THINKING_TICK_MS * 3)).toBe(THINKING_FRAME_COUNT - 3);
    for (let timestamp = -5000; timestamp <= 0; timestamp += 17) {
      const frame = thinkingFrameAt(timestamp);
      expect(frame).toBeGreaterThanOrEqual(0);
      expect(frame).toBeLessThan(THINKING_FRAME_COUNT);
    }
  });
});

describe("LoadingIndicator source", () => {
  it("no longer rotates the hardcoded thinking phrases", () => {
    expect(componentSource).not.toContain("Analyzing request context");
    expect(componentSource).not.toContain("thinkingPhrases");
    expect(componentSource).not.toMatch(/\b2000\b/);
  });

  it("drives the animation from the pure module", () => {
    expect(componentSource).toContain("buildThinkingFrame");
    expect(componentSource).toContain("THINKING_TICK_MS");
    expect(componentSource).toContain('wrap="truncate-end"');
  });
});

describe("LoadingIndicator ink render", () => {
  it("renders the animated word in the prop-less indicator as one row", async () => {
    const output = await start(React.createElement(LoadingIndicator));
    await vi.waitFor(() => expect(output.read()).toContain(THINKING_WORD));
    const frame = output.lastFrame();
    expect(frame).not.toContain("\n");
    expect(frame).toMatch(/^\[R\] [A-Z.: ]*THINKING[A-Z.: ]*$/);
    expect(frame.length).toBeLessThanOrEqual(4 + THINKING_WINDOW_WIDTH);
  });

  it("renders a static label unchanged when text is provided", async () => {
    const output = await start(React.createElement(LoadingIndicator, { text: "BOOTING" }));
    await vi.waitFor(() => expect(output.lastFrame()).toBe("[R] BOOTING"));
    expect(output.lastFrame()).toBe("[R] BOOTING");
  });

  it("does not repaint a static label", async () => {
    const output = await start(React.createElement(LoadingIndicator, { text: "BOOTING" }));
    await vi.waitFor(() => expect(output.lastFrame()).toBe("[R] BOOTING"));
    const paintsAfterMount = output.paintCount();
    await new Promise((resolve) => setTimeout(resolve, 550));
    expect(paintsAfterMount).toBe(1);
    expect(output.paintCount()).toBe(paintsAfterMount);
  });

  it("unmounts and cleans up without throwing", async () => {
    const output = await start(React.createElement(LoadingIndicator));
    await vi.waitFor(() => expect(output.read()).toContain(THINKING_WORD));
    expect(() => output.dispose()).not.toThrow();
  });
});

describe("ThinkingWord ink render", () => {
  it.each([20, 40, 80])("renders one fixed-width row at %i columns", async (columns) => {
    const output = await start(React.createElement(ThinkingWord), columns);
    await vi.waitFor(() => expect(output.read()).toContain(THINKING_WORD));
    const frame = output.lastFrame();
    expect(frame).not.toContain("\n");
    expect(frame).toMatch(/^[A-Z.: ]*THINKING[A-Z.: ]*$/);
    expect(frame.length).toBeLessThanOrEqual(THINKING_WINDOW_WIDTH);
  });

  it("unmounts and cleans up without throwing", async () => {
    const output = await start(React.createElement(ThinkingWord));
    await vi.waitFor(() => expect(output.read()).toContain(THINKING_WORD));
    expect(() => output.dispose()).not.toThrow();
  });
});

describe("ThinkingWord remount continuity", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const plainRow = (frame: number) => renderThinkingFrame(frame).trimEnd();

  it("takes its phase from the clock so a fresh mount resumes mid-animation", async () => {
    const stub = THINKING_TICK_MS * 3;
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(stub);

    const first = await start(React.createElement(ThinkingWord));
    await vi.waitFor(() => expect(first.lastFrame()).toBe(plainRow(thinkingFrameAt(stub))));
    const firstRow = first.lastFrame();
    expect(firstRow).toBe(plainRow(3));
    first.dispose();

    const second = await start(React.createElement(ThinkingWord));
    await vi.waitFor(() => expect(second.lastFrame()).toBe(firstRow));
    expect(second.lastFrame()).toBe(plainRow(thinkingFrameAt(stub)));
    second.dispose();

    nowSpy.mockReturnValue(stub + THINKING_TICK_MS);
    const third = await start(React.createElement(ThinkingWord));
    await vi.waitFor(() =>
      expect(third.lastFrame()).toBe(plainRow(thinkingFrameAt(stub + THINKING_TICK_MS))),
    );
    expect(third.lastFrame()).not.toBe(firstRow);
    expect(third.lastFrame()).not.toBe(plainRow(0));
    third.dispose();
  });
});

describe("ThinkingWord painted golden rows", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  // Exactly what the 12-column row must paint for phases 0..7, trailing blanks
  // trimmed by Ink. Pinned here so a styling or wiring regression cannot pass.
  const goldenRows = [
    "THINKING:.",
    ":THINKING",
    ".:THINKING",
    " .:THINKING",
    "  .:THINKING",
    "   THINKING:",
    "  THINKING:.",
    " THINKING:.",
  ];

  it.each(goldenRows.map((row, frame) => ({ frame, row })))(
    "paints phase $frame as $row",
    async ({ frame, row }) => {
      vi.spyOn(Date, "now").mockReturnValue(THINKING_TICK_MS * frame);

      const word = await start(React.createElement(ThinkingWord));
      await vi.waitFor(() => expect(word.lastFrame()).toBe(row));
      expect(word.lastFrame()).toBe(row);
      word.dispose();

      const indicator = await start(React.createElement(LoadingIndicator));
      await vi.waitFor(() => expect(indicator.lastFrame()).toBe(`[R] ${row}`));
      expect(indicator.lastFrame()).toBe(`[R] ${row}`);
      indicator.dispose();
    },
  );
});

