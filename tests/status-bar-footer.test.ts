import React from "react";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { render } from "ink";

vi.unmock("react");
vi.unmock("ink");

import { StatusBar, type StatusBarProps } from "../src/components/status-bar.js";

function stripAnsi(text: string): string {
  return text.replace(/\x1b\[[0-9;]*m/g, "");
}

const cleanups: Array<() => void> = [];

afterEach(() => {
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
    messageCount: 3,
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

function firstRow(output: string): string {
  return (
    output
      .split("\n")
      .map((line) => line.replace(/\s+$/, ""))
      .find((line) => line.trim().length > 0) ?? ""
  );
}

describe("status bar footer processing row", () => {
  it("renders the pulsing [R] mark instead of the animated THINKING word", async () => {
    const output = await paint(
      React.createElement(StatusBar, baseProps({ isProcessing: true })),
    );

    expect(firstRow(output)).toContain("[R]");
    expect(output).not.toContain("THINKING");
    expect(output).not.toContain("● READY");
  });

  it("keeps the idle row unchanged", async () => {
    const output = await paint(
      React.createElement(StatusBar, baseProps({ isProcessing: false })),
    );

    expect(output).toContain("● READY");
    expect(output).not.toContain("[R]");
  });

  it("keeps the [R] mark on one terminal row", async () => {
    const output = await paint(
      React.createElement(StatusBar, baseProps({ isProcessing: true })),
    );

    expect(firstRow(output).trim()).toBe("[R] • test-model • 🌿 main");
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
});
