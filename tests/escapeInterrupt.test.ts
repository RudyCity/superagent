/**
 * escapeInterrupt.test.ts — the Esc decision is pure so the TUI key path is
 * covered without rendering Ink. A wizard owns Esc, and any of a busy lead, a
 * running tool, or a live worker is enough to interrupt.
 */
import { describe, expect, it } from "vitest";

import { shouldInterruptOnEscape } from "../src/hooks/escapeInterrupt.js";

const idle = {
  isEscape: true,
  wizardActive: false,
  isProcessing: false,
  isExecutingTool: false,
  leadRunning: false,
  activeSubagents: 0,
};

describe("shouldInterruptOnEscape", () => {
  it("does nothing when the key is not Esc", () => {
    expect(shouldInterruptOnEscape({ ...idle, isEscape: false, leadRunning: true })).toBe(false);
  });

  it("leaves Esc to an open wizard", () => {
    expect(shouldInterruptOnEscape({ ...idle, wizardActive: true, leadRunning: true, activeSubagents: 5 })).toBe(false);
  });

  it("leaves Esc to the open queue/insert submit dialog", () => {
    // Regression: the dialog owns Esc (dismiss/Back) via its own useInput, but
    // Ink fires every mounted handler — the global abort must defer so merely
    // dismissing the dialog does not kill the running turn.
    expect(shouldInterruptOnEscape({ ...idle, submitDialogOpen: true, isProcessing: true, leadRunning: true })).toBe(false);
    expect(shouldInterruptOnEscape({ ...idle, submitDialogOpen: true, activeSubagents: 3 })).toBe(false);
  });

  it("does nothing when the session is already idle", () => {
    expect(shouldInterruptOnEscape(idle)).toBe(false);
  });

  it.each([
    { field: "isProcessing" as const },
    { field: "isExecutingTool" as const },
    { field: "leadRunning" as const },
  ])("interrupts while $field is true", ({ field }) => {
    expect(shouldInterruptOnEscape({ ...idle, [field]: true })).toBe(true);
  });

  it("interrupts when only workers are alive", () => {
    expect(shouldInterruptOnEscape({ ...idle, activeSubagents: 5 })).toBe(true);
  });
});

describe("shouldInterruptOnEscape scrolled-away guard", () => {
  it("does not interrupt on first Esc while scrolled away from the tail", () => {
    expect(
      shouldInterruptOnEscape({
        isEscape: true,
        wizardActive: false,
        isProcessing: true,
        isExecutingTool: false,
        leadRunning: false,
        activeSubagents: 0,
        scrolledAway: true,
      }),
    ).toBe(false);
  });

  it("interrupts on Esc at the tail while processing", () => {
    expect(
      shouldInterruptOnEscape({
        isEscape: true,
        wizardActive: false,
        isProcessing: true,
        isExecutingTool: false,
        leadRunning: false,
        activeSubagents: 0,
        scrolledAway: false,
      }),
    ).toBe(true);
  });
});
