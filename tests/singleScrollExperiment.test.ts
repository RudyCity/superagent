import { describe, expect, it } from "vitest";
import React from "react";
import { computeWrappedLines, wrapChatLineToLines } from "../src/components/chat-area.js";
import type { ChatLine } from "../src/core/slash-commands.js";

/** Flatten the text content of a rendered Ink node so a row's text can be asserted on. */
function flatten(node: unknown): string {
  if (node === null || node === undefined || node === false || node === true) return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(flatten).join("");
  if (React.isValidElement(node)) return flatten((node.props as { children?: unknown }).children);
  return "";
}

/** Every Ink element in a node tree, so a specific Text's props can be inspected. */
function collectElements(node: unknown, out: React.ReactElement[] = []): React.ReactElement[] {
  if (React.isValidElement(node)) {
    out.push(node);
    collectElements((node.props as { children?: unknown }).children, out);
  } else if (Array.isArray(node)) {
    for (const child of node) collectElements(child, out);
  }
  return out;
}

describe("single-agent line-by-line scrolling", () => {
  const formatCompactNumber = (val: number) => String(val);

  it("should wrap user message into margin, header, content lines, and separator", () => {
    const line: ChatLine = {
      type: "user",
      content: "Hello World",
    };

    const wrapped = wrapChatLineToLines({
      line,
      isFirst: true,
      lineIndex: 0,
      tokensUp: 0,
      tokensDown: 0,
      modelName: "test-model",
      maxResponseLines: 12,
      chatWidth: 80,
      isLastAssistant: false,
      isCollapsed: false,
      expandedChildren: new Set(),
      // The shipped default (`settings.hideTimeline`) hides the vertical rule, so
      // the margin row is pure whitespace above the header.
      hideTimeline: true,
    });

    // 1 margin + 1 header + 1 content line (wrapped to 75 chars) + 1 separator = 4 lines
    expect(wrapped.length).toBe(4);
    expect(wrapped[0].isHeader).toBeFalsy();
    expect(flatten(wrapped[0].node).trim()).toBe("");
    expect(wrapped[1].isHeader).toBe(true);
    expect(wrapped[2].lineIndex).toBe(0);
    expect(wrapped[3].isSeparator).toBe(true);
  });

  it("paints the user header label with the bright cyan tone, not the dimmed chrome", () => {
    const wrapped = wrapChatLineToLines({
      line: { type: "user", content: "hi" },
      isFirst: true,
      lineIndex: 0,
      tokensUp: 0,
      tokensDown: 0,
      modelName: "test-model",
      maxResponseLines: 12,
      chatWidth: 80,
      isLastAssistant: false,
      isCollapsed: false,
      expandedChildren: new Set(),
    });

    const label = collectElements(wrapped[1].node).find(
      (element) => flatten((element.props as { children?: unknown }).children) === "👤 ACCESS_POINT: USER",
    );

    expect(label, "the user header must keep its ACCESS_POINT label").toBeDefined();
    expect((label!.props as { color?: string }).color).toBe("cyanBright");
  });

  it("should compute wrapped lines for entire conversation and live status", () => {
    const lines: ChatLine[] = [
      { type: "user", content: "hi" },
      { type: "assistant", content: "hello there" },
    ];

    const wrapped = computeWrappedLines({
      lines,
      chatWidth: 80,
      maxAssistantResponseLines: 12,
      expandedLines: new Set(),
      expandedChildren: new Map(),
      tokensUp: 10,
      tokensDown: 20,
      modelName: "test-model",
      isProcessing: true,
      streamDisplay: "typing...",
      isExecutingTool: false,
      activeToolOutput: "",
      timeLeft: null,
      formatCompactNumber,
    });

    // hi (4 lines: margin, header, body, separator) + hello there (3 lines) + streaming header + typing content = 9 lines
    expect(wrapped.length).toBe(9);
  });

  it("should mark all lines as truncated for a truncated assistant response, including header and separator", () => {
    const lines: ChatLine[] = [
      { type: "assistant", content: "line 1\nline 2\nline 3\nline 4\nline 5\nline 6\nline 7\nline 8\nline 9\nline 10\nline 11\nline 12\nline 13\nline 14\nline 15" },
      { type: "assistant", content: "second assistant response" }
    ];

    const wrapped = computeWrappedLines({
      lines,
      chatWidth: 80,
      maxAssistantResponseLines: 5,
      expandedLines: new Set(),
      expandedChildren: new Map(),
      tokensUp: 10,
      tokensDown: 20,
      modelName: "test-model",
      isProcessing: false,
      streamDisplay: "",
      isExecutingTool: false,
      activeToolOutput: "",
      timeLeft: null,
      formatCompactNumber,
    });

    const truncatedLines = wrapped.filter(w => w.lineIndex === 0 && w.type === "assistant");
    expect(truncatedLines.length).toBeGreaterThan(0);
    for (const w of truncatedLines) {
      expect(w.isTruncated).toBe(true);
    }
  });

  it("should safely handle over-scrolling without slicing backwards or overflowing", () => {
    const lines: ChatLine[] = [
      { type: "user", content: "test user message" },
      { type: "assistant", content: "test assistant reply" },
    ];

    const wrapped = computeWrappedLines({
      lines,
      chatWidth: 80,
      maxAssistantResponseLines: 12,
      expandedLines: new Set(),
      expandedChildren: new Map(),
      tokensUp: 10,
      tokensDown: 20,
      modelName: "test-model",
      isProcessing: false,
      streamDisplay: "",
      isExecutingTool: false,
      activeToolOutput: "",
      timeLeft: null,
      formatCompactNumber,
    });

    const totalLines = wrapped.length;
    const excessiveScrollOffset = totalLines + 50;
    const chatHeightLimit = 10;

    const safeEndIdx = Math.max(0, Math.min(totalLines, totalLines - excessiveScrollOffset));
    const safeStartIdx = Math.max(0, safeEndIdx - chatHeightLimit);
    const visibleLines = wrapped.slice(safeStartIdx, safeEndIdx);

    expect(safeEndIdx).toBe(0);
    expect(safeStartIdx).toBe(0);
    expect(visibleLines.length).toBe(0);
  });
});

