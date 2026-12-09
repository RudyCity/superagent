import "./mocks/optionalEsmSpies.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React from "react";
import { render } from "ink-testing-library";
import * as inkModule from "ink";
import {
  MessageSubmitDialog,
  type MessageSubmitChoice,
} from "../src/components/message-submit-dialog.js";

/**
 * Render + keyboard contract tests for the "message submitted while the agent is
 * still running" dialog. They lock in the v2 design:
 *  - the live run context (tool + elapsed + queue depth) is visible,
 *  - Insert is marked destructive and needs a second Enter,
 *  - the preview is a gutter, not a nested bordered box,
 *  - the keyboard contract (arrows / 1-2-3 / Enter / Esc) is preserved.
 *
 * `useInput` is stubbed so the tests can drive the handler directly instead of
 * depending on raw stdin parsing.
 */

function stripAnsi(text: string): string {
  return text.replace(/\x1b\[[0-9;]*m/g, "");
}

interface MountOverrides {
  messagePreview?: string;
  attachmentCount?: number;
  queuedCount?: number;
  activeToolName?: string;
  startedAt?: number | null;
}

describe("MessageSubmitDialog", () => {
  let inputHandler: ((input: string, key: any) => void) | undefined;
  const cleanups: Array<() => void> = [];

  beforeEach(() => {
    inputHandler = undefined;
    vi.spyOn(inkModule, "useInput").mockImplementation((handler: any) => {
      inputHandler = handler;
    });
  });

  afterEach(() => {
    cleanups.splice(0).forEach((cleanup) => cleanup());
    vi.restoreAllMocks();
  });

  function mount(overrides: MountOverrides = {}) {
    const choices: MessageSubmitChoice[] = [];
    const instance = render(
      React.createElement(MessageSubmitDialog, {
        messagePreview: "fix the failing test in agent.ts",
        attachmentCount: 0,
        queuedCount: 0,
        onChoose: (choice: MessageSubmitChoice) => choices.push(choice),
        ...overrides,
      }),
    );
    cleanups.push(() => instance.unmount());
    return {
      choices,
      frame: () => stripAnsi(instance.lastFrame() ?? ""),
      press: (input: string, key: Record<string, boolean> = {}) => {
        expect(inputHandler).toBeDefined();
        inputHandler!(input, key);
      },
    };
  }

  it("shows the live run context in the header", () => {
    const { frame } = mount({
      activeToolName: "run_command",
      startedAt: Date.now() - 42_000,
      queuedCount: 2,
    });
    const output = frame();
    expect(output).toContain("Run in progress");
    expect(output).toContain("run_command");
    expect(output).toContain("00:42");
    expect(output).toContain("2 queued");
  });

  it("falls back to 'thinking' when no tool is active", () => {
    expect(mount().frame()).toContain("thinking");
  });

  it("renders all three options with their hints", () => {
    const output = mount().frame();
    expect(output).toContain("Queue");
    expect(output).toContain("after this run");
    expect(output).toContain("Insert");
    expect(output).toContain("abort & send");
    expect(output).toContain("Back");
    expect(output).toContain("edit again");
  });

  it("marks Insert as destructive", () => {
    expect(mount().frame()).toContain("⚡");
  });

  it("renders the preview as a gutter without a nested box", () => {
    const output = mount().frame();
    expect(output).toContain("▎ fix the failing test in agent.ts");
    // The old design wrapped the preview in a second border; the gutter must not.
    expect(output).not.toContain("Message preview:");
  });

  it("truncates long previews and reports the hidden line count", () => {
    const output = mount({ messagePreview: "one\ntwo\nthree\nfour\nfive" }).frame();
    expect(output).toContain("one");
    expect(output).toContain("two");
    expect(output).not.toContain("three");
    expect(output).toContain("3 more lines");
  });

  it("reports attachments in the preview", () => {
    expect(mount({ attachmentCount: 2 }).frame()).toContain("[2 attachments]");
  });

  it("queues on the first Enter when Queue is selected", () => {
    const { choices, press } = mount();
    press("", { return: true });
    expect(choices).toEqual(["queue"]);
  });

  it("requires a second Enter before Insert aborts the run", () => {
    const { choices, frame, press } = mount();
    press("2");
    expect(choices).toEqual([]);
    expect(frame()).toContain("Enter again to confirm");

    press("", { return: true });
    expect(choices).toEqual(["insert"]);
  });

  it("cancels a pending Insert confirmation on Esc instead of leaving", () => {
    const { choices, frame, press } = mount();
    press("2");
    expect(frame()).toContain("Enter again to confirm");

    press("", { escape: true });
    expect(choices).toEqual([]);
    expect(frame()).not.toContain("Enter again to confirm");
  });

  it("goes back on Esc when no confirmation is pending", () => {
    const { choices, press } = mount();
    press("", { escape: true });
    expect(choices).toEqual(["back"]);
  });

  it("supports the 1/2/3 shortcuts", () => {
    const first = mount();
    first.press("1");
    expect(first.choices).toEqual(["queue"]);

    const third = mount();
    third.press("3");
    expect(third.choices).toEqual(["back"]);
  });

  it("moves the selection with the arrow keys", () => {
    const { choices, frame, press } = mount();
    press("", { downArrow: true });
    expect(frame()).toContain("❯ 2 Insert");

    press("", { return: true });
    expect(choices).toEqual([]); // Insert needs confirmation
    press("", { return: true });
    expect(choices).toEqual(["insert"]);
  });

  it("wraps the selection around with the up arrow", () => {
    const { frame, press } = mount();
    press("", { upArrow: true });
    expect(frame()).toContain("❯ 3 Back");
  });
});
