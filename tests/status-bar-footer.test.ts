import React from "react";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { render } from "ink";

vi.unmock("react");
vi.unmock("ink");

// Ink paints SGR only when chalk believes the stream supports color, and the
// contrast assertions below are about painted output. Without this the render
// contains no escapes at all and every assertion passes or fails vacuously.
// `vi.hoisted` runs before the `ink` import, so chalk sees the override.
vi.hoisted(() => {
  process.env.FORCE_COLOR = "3";
});

import { StatusBar, type StatusBarProps } from "../src/components/status-bar.js";
import { formatCompactNumber } from "../src/utils/text.js";
import {
  recordPromptCacheUsage,
  resetPromptCacheTelemetry,
} from "../src/core/telemetry/promptCacheTelemetry.js";

function stripAnsi(text: string): string {
  return text.replace(/\x1b\[[0-9;]*m/g, "");
}

const cleanups: Array<() => void> = [];

afterEach(() => {
  resetPromptCacheTelemetry();
  cleanups.splice(0).forEach((cleanup) => cleanup());
});

function baseProps(overrides: Partial<StatusBarProps> = {}): StatusBarProps {
  return {
    modelName: "test-model",
    contextPercentage: 12,
    tokensUp: 0,
    tokensDown: 0,
    liveStreamTokens: 0,
    activeContextUsage: 1200,
    contextLimit: 10000,
    turnCount: 3,
    stepCount: 12,
    runningTasksCount: 0,
    runningSubagentsCount: 0,
    gitBranch: "main",
    worktreeCount: 0,
    lastSpeed: null,
    formatCompactNumber: (value: number) => String(value),
    ...overrides,
  };
}

async function paint(element: React.ReactElement, columns = 80): Promise<string> {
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
  cleanups.push(() => {
    if (disposed) return;
    disposed = true;
    app.unmount();
    app.cleanup();
    stdout.destroy();
    stdin.destroy();
    stderr.destroy();
  });
  return stripAnsi(chunks.join(""));
}

/**
 * Like `paint`, but keeps SGR sequences so tests can assert on dimming.
 * Ink emits `\u001b[2m` for `dimColor`.
 */
async function paintRaw(element: React.ReactElement, columns = 80): Promise<string> {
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
  cleanups.push(() => {
    if (disposed) return;
    disposed = true;
    app.unmount();
    app.cleanup();
    stdout.destroy();
    stdin.destroy();
    stderr.destroy();
  });
  return chunks.join("");
}

/** True when `label` is painted with the dim SGR attribute. */
function isDimmed(raw: string, label: string): boolean {
  return sgrFor(raw, label) === "\u001b[2m";
}

/** The SGR run that opens `label`, or "" when the label is absent. */
function sgrFor(raw: string, label: string): string {
  const index = raw.indexOf(label);
  if (index === -1) return "";
  // The SGR run that opens this label is the last escape before it.
  const before = raw.slice(0, index);
  const lastOpen = before.lastIndexOf("\u001b[");
  if (lastOpen === -1) return "";
  const end = before.indexOf("m", lastOpen);
  if (end === -1) return "";
  return before.slice(lastOpen, end + 1);
}

/**
 * The color SGR still in effect at `label`.
 *
 * Ink emits attribute toggles (`\u001b[22m` for bold-off) without re-emitting the
 * color, so the last escape before a label is often not the color that paints
 * it. Scan every escape up to the label and keep the last color-setting one.
 */
function colorSgrFor(raw: string, label: string): string {
  const index = raw.indexOf(label);
  if (index === -1) return "";
  const before = raw.slice(0, index);
  const matches = before.match(/\u001b\[(?:3[0-7]|9[0-7])m/g);
  return matches ? matches[matches.length - 1]! : "";
}

function firstRow(output: string): string {
  return (
    output
      .split("\n")
      .map((line) => line.replace(/\s+$/, ""))
      .find((line) => line.trim().length > 0) ?? ""
  );
}

describe("status bar footer processing row", () => {
  it("renders the RUNNING mark instead of the animated THINKING word", async () => {
    const output = await paint(
      React.createElement(StatusBar, baseProps({ isProcessing: true })),
    );

    expect(firstRow(output)).toContain("RUNNING");
    expect(output).not.toContain("THINKING");
    expect(output).not.toContain("READY");
  });

  it("keeps the idle row unchanged", async () => {
    const output = await paint(
      React.createElement(StatusBar, baseProps({ isProcessing: false })),
    );

    expect(output).toContain("READY");
    expect(output).not.toContain("RUNNING");
  });

  it("shows RUNNING while a subagent runs even when the primary agent is idle", async () => {
    const output = await paint(
      React.createElement(
        StatusBar,
        baseProps({ isProcessing: false, runningSubagentsCount: 2 }),
      ),
    );

    expect(firstRow(output)).toContain("RUNNING");
    expect(output).not.toContain("READY");
    expect(output).toContain("Sub: 2");
  });

  it("keeps the subagent RUNNING mark on one terminal row", async () => {
    const output = await paint(
      React.createElement(
        StatusBar,
        baseProps({ isProcessing: false, runningSubagentsCount: 1 }),
      ),
    );

    expect(firstRow(output).trim()).toContain("RUNNING • test-model • main");
  });

  it("returns to READY once no subagent is running", async () => {
    const output = await paint(
      React.createElement(
        StatusBar,
        baseProps({ isProcessing: false, runningSubagentsCount: 0 }),
      ),
    );

    expect(output).toContain("READY");
    expect(output).not.toContain("RUNNING");
    expect(output).toContain("Sub: 0");
  });

  it("counts turns and steps instead of raw messages", async () => {
    const output = await paint(
      React.createElement(StatusBar, baseProps({ turnCount: 3, stepCount: 12 })),
    );

    expect(output).toContain("Turn: 3");
    expect(output).toContain("Step: 12");
    expect(output).not.toContain("Msg:");
  });

  it("keeps the RUNNING mark on one terminal row", async () => {
    const output = await paint(
      React.createElement(StatusBar, baseProps({ isProcessing: true })),
    );

    expect(firstRow(output).trim()).toContain("RUNNING • test-model • main");
  });

  it("labels the working set and keeps the model window visible", async () => {
    const output = await paint(
      React.createElement(
        StatusBar,
        baseProps({
          contextPercentage: 42,
          activeContextUsage: 128_000,
          contextLimit: 300_000,
          contextCapActive: true,
          modelWindow: 1_048_576,
        }),
      ),
    );

    expect(output).toContain("Ctx: 42% (128000/300000 cap · win 1048576)");
  });

  it("recedes low-signal accents by contrast, not by dimming", async () => {
    // Wide canvas so every footer label stays on one line and can be inspected.
    const raw = await paintRaw(
      React.createElement(
        StatusBar,
        baseProps({ lastSpeed: 42.5, runningTasksCount: 2, runningSubagentsCount: 1 }),
      ),
      200,
    );

    // Dimming (SGR 2) halves luminance and drops these accents below the 3:1
    // floor on a light terminal, so the footer must not use it at all.
    for (const label of ["test-model", "Turn: 3", "Step: 12", "Proc: 2", "Sub: 1", "42.5 t/s", "Ctx: 12%"]) {
      expect(isDimmed(raw, label), `${label} must not be dimmed`).toBe(false);
    }

    // Uniform dark footer: identity and live telemetry share the same gray.
    expect(colorSgrFor(raw, "test-model")).toBe("\u001b[90m");
    expect(colorSgrFor(raw, "42.5 t/s")).toBe("\u001b[90m");
  });

  it("keeps safety-critical warnings at full strength", async () => {
    const raw = await paintRaw(
      React.createElement(StatusBar, baseProps({ yoloMode: true, fullYoloMode: true })),
    );

    expect(isDimmed(raw, "YOLO")).toBe(false);
  });
});

describe("status bar session tokens and prompt cache", () => {
  it("shows session tokens with the provider cache hit ratio", async () => {
    recordPromptCacheUsage(970_000);

    const output = await paint(
      React.createElement(
        StatusBar,
        baseProps({
          tokensUp: 1_000_000,
          tokensDown: 200_000,
          formatCompactNumber,
        }),
      ),
      200,
    );

    expect(output).toContain("1.2M tok · Cache hit 97%");
  });

  it("omits the token segment before any usage is recorded", async () => {
    const output = await paint(
      React.createElement(StatusBar, baseProps({ formatCompactNumber })),
      200,
    );

    expect(output).not.toContain("tok");
    expect(output).not.toContain("Cache hit");
  });

  it("shows the token total alone when the provider reports no cache accounting", async () => {
    const output = await paint(
      React.createElement(
        StatusBar,
        baseProps({
          tokensUp: 1_000_000,
          tokensDown: 200_000,
          formatCompactNumber,
        }),
      ),
      200,
    );

    expect(output).toContain("1.2M tok");
    expect(output).not.toContain("Cache hit");
  });

  it("keeps the compact total and ratio readable on a long session", async () => {
    recordPromptCacheUsage(21_825_000);

    const output = await paint(
      React.createElement(
        StatusBar,
        baseProps({
          tokensUp: 22_500_000,
          tokensDown: 300_000,
          formatCompactNumber,
        }),
      ),
      200,
    );

    expect(output).toContain("22.8M tok · Cache hit 97%");
  });

  it("reports a real zero-miss reading instead of hiding it", async () => {
    recordPromptCacheUsage(0);

    const output = await paint(
      React.createElement(
        StatusBar,
        baseProps({
          tokensUp: 900_000,
          tokensDown: 100_000,
          formatCompactNumber,
        }),
      ),
      200,
    );

    expect(output).toContain("1M tok · Cache hit 0%");
  });
});
