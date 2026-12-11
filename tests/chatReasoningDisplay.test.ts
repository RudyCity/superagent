import { describe, it, expect } from "vitest";
import React from "react";
import { extractThinkingAndContent, wrapThinkingToLines } from "../src/components/chat-thinking.js";
import { displayWidth } from "../src/utils/text.js";
import { wrapChatLineToLines, computeWrappedLines } from "../src/components/chat-area.js";
import type { ChatLine } from "../src/core/slash-commands.js";

describe("chat-thinking", () => {
  describe("extractThinkingAndContent", () => {
    it("should return unchanged content and reasoning when reasoning is already provided", () => {
      const result = extractThinkingAndContent("Hello world", "I am thinking");
      expect(result.cleanContent).toBe("Hello world");
      expect(result.reasoning).toBe("I am thinking");
    });

    it("should extract <think> tags from content if reasoning is not provided", () => {
      const content = "<think>Step 1: Check files\nStep 2: Edit code</think>Here is the answer";
      const result = extractThinkingAndContent(content);
      expect(result.cleanContent).toBe("Here is the answer");
      expect(result.reasoning).toBe("Step 1: Check files\nStep 2: Edit code");
    });

    it("should support alternate tags like <thought> and case-insensitivity", () => {
      const content = "<THOUGHT>Internal monologue</THOUGHT>Final output";
      const result = extractThinkingAndContent(content);
      expect(result.cleanContent).toBe("Final output");
      expect(result.reasoning).toBe("Internal monologue");
    });
  });

  describe("wrapThinkingToLines", () => {
    it("should return empty array for empty reasoning", () => {
      const result = wrapThinkingToLines({
        reasoning: "   ",
        isExpanded: false,
        lineIndex: 0,
        chatWidth: 80,
        hideTimeline: false,
      });
      expect(result).toEqual([]);
    });

    it("should render collapsed single-line preview when isExpanded is false", () => {
      const result = wrapThinkingToLines({
        reasoning: "First thought\nSecond thought",
        isExpanded: false,
        lineIndex: 1,
        chatWidth: 80,
        hideTimeline: false,
      });

      expect(result.length).toBe(1);
      expect(result[0].lineIndex).toBe(1);
      expect(result[0].type).toBe("thinking");
      expect(result[0].isCollapsible).toBe(true);
      expect(result[0].isThinking).toBe(true);
    });

    it("should render a borderless expanded block when isExpanded is true", () => {
      const result = wrapThinkingToLines({
        reasoning: "Analyzing architecture\nChecking components",
        isExpanded: true,
        lineIndex: 2,
        chatWidth: 80,
        hideTimeline: false,
      });

      // No header row: one body row per reasoning line, then one blank
      // separator row closing the block (bottom spacing).
      expect(result.length).toBe(3);
      expect(result[0].isThinking).toBe(true);
      expect(result[0].isCollapsible).toBeUndefined();
      expect(result[2].isSeparator).toBe(true);
      expect(result[2].isThinking).toBeFalsy();
      expect(result.some((r) => r.isThinking)).toBe(true);
    });

    it("should render body text only (plus separator) when isStreaming is true", () => {
      const result = wrapThinkingToLines({
        reasoning: "Thinking on the fly",
        isExpanded: true,
        lineIndex: -1,
        chatWidth: 80,
        hideTimeline: false,
        isStreaming: true,
        isLive: true,
      });

      expect(result.length).toBe(2);
      expect(result.every((r) => !r.isCollapsible)).toBe(true);
      expect(result[0].isThinking).toBe(true);
      expect(result[1].isSeparator).toBe(true);
    });
  });
});

describe("collapsed thinking preview", () => {
  /** Flatten the text content of the rendered row so the preview can be asserted on. */
  function collectText(node: unknown): string {
    if (node === null || node === undefined || node === false || node === true) return "";
    if (typeof node === "string" || typeof node === "number") return String(node);
    if (Array.isArray(node)) return node.map(collectText).join("");
    if (React.isValidElement(node)) return collectText((node.props as { children?: unknown }).children);
    return "";
  }

  it("renders the reasoning text instead of only a label", () => {
    const result = wrapThinkingToLines({
      reasoning: "Pengguna meminta teks thinking ditampilkan\nbaris kedua tetap diringkas",
      isExpanded: false,
      lineIndex: 4,
      chatWidth: 120,
      hideTimeline: true,
    });

    expect(result.length).toBe(1);
    const row = collectText(result[0].node);
    expect(row).toContain("Pengguna meminta teks thinking ditampilkan");
    expect(row).toContain("baris kedua tetap diringkas");
    expect(row).toContain("2 lines");
    expect(row).toContain("Ctrl+O");
    expect(row.length).toBeLessThanOrEqual(120);
  });

  it("truncates the preview at the chat width", () => {
    const result = wrapThinkingToLines({
      reasoning: "Analisis panjang ".repeat(20),
      isExpanded: false,
      lineIndex: 5,
      chatWidth: 60,
      hideTimeline: true,
    });

    const row = collectText(result[0].node);
    expect(row).toContain("Analisis panjang");
    expect(row.endsWith("...") || row.includes("...")).toBe(true);
    expect(row.length).toBeLessThanOrEqual(60);
  });

  it("renders the expanded view without box borders", () => {
    const result = wrapThinkingToLines({
      reasoning: "Step 1\nStep 2",
      isExpanded: true,
      lineIndex: 6,
      chatWidth: 120,
      hideTimeline: true,
    });

    const text = result.map((line) => collectText(line.node)).join("\n");
    expect(text).not.toContain("REASONING PROCESS");
    expect(text).not.toContain("END REASONING");
    expect(text).not.toContain("🧠");
    expect(text).toContain("Step 1");
    expect(text).toContain("Step 2");
  });

  it("renders expanded body text directly at the timeline gutter, with no header", () => {
    const result = wrapThinkingToLines({
      reasoning: "Analyzing architecture\nChecking components",
      isExpanded: true,
      lineIndex: 7,
      chatWidth: 100,
      hideTimeline: false,
    });

    const first = collectText(result[0].node);
    const second = collectText(result[1].node);
    // Timeline rail only: no [R] header row and no label indent, so the
    // thinking text starts in the same column as the answer text.
    expect(first).toBe("│    Analyzing architecture");
    expect(second).toBe("│    Checking components");
    expect(first).not.toContain("[R]");
  });

  it("closes the expanded block with a blank separator row (bottom spacing)", () => {
    const result = wrapThinkingToLines({
      reasoning: "Step 1\nStep 2",
      isExpanded: true,
      lineIndex: 8,
      chatWidth: 100,
      hideTimeline: true,
    });

    const last = result[result.length - 1];
    expect(last.isSeparator).toBe(true);
    expect(last.type).toBe("thinking");
    expect(collectText(last.node).trim()).toBe("");
    // The row before it is the last reasoning line, shown directly.
    expect(collectText(result[result.length - 2].node)).toContain("Step 2");
  });
});

describe("collapsed and live thinking keep the [R] mark; expanded history shows text directly", () => {
  /** Flatten the text content of a rendered row so its label can be asserted on. */
  function collectText(node: unknown): string {
    if (node === null || node === undefined || node === false || node === true) return "";
    if (typeof node === "string" || typeof node === "number") return String(node);
    if (Array.isArray(node)) return node.map(collectText).join("");
    if (React.isValidElement(node)) return collectText((node.props as { children?: unknown }).children);
    return "";
  }

  it("labels the collapsed preview with the mark instead of an arrow and brain glyph", () => {
    const result = wrapThinkingToLines({
      reasoning: "Analisis arsitektur",
      isExpanded: false,
      lineIndex: 0,
      chatWidth: 100,
      hideTimeline: true,
    });

    const row = collectText(result[0].node);
    expect(row).toContain("[R] Analisis arsitektur");
    expect(row).not.toContain("▶");
    expect(row).not.toContain("🧠");
  });

  it("renders streaming reasoning as direct text with [R] on the first row, no header", () => {
    const result = wrapThinkingToLines({
      reasoning: "Menimbang dua pendekatan.\n\nParagraf kedua ikut tampil sebagai teks.",
      isExpanded: true,
      lineIndex: -1,
      chatWidth: 100,
      hideTimeline: true,
      isStreaming: true,
      isLive: true,
    });

    const text = result.map((line) => collectText(line.node)).join("\n");
    expect(text).toContain("[R] Menimbang dua pendekatan.");
    expect(text).toContain("Paragraf kedua ikut tampil sebagai teks.");
    expect(text).not.toContain("(streaming...)");
    expect(text).not.toContain("▼");
    expect(text).not.toContain("🧠");
  });

  it("shows only the 3 newest source lines in the live view, [R] first, rotating", () => {
    const result = wrapThinkingToLines({
      reasoning: "Line one\nLine two\nLine three\nLine four\nLine five",
      isExpanded: true,
      lineIndex: -1,
      chatWidth: 80,
      hideTimeline: false,
      isLive: true,
    });

    // 3 visible body rows (newest source lines) + blank separator row.
    expect(result.length).toBe(4);
    expect(collectText(result[0].node)).toBe("│    [R] Line three");
    expect(collectText(result[1].node)).toBe("│        Line four");
    expect(collectText(result[2].node)).toBe("│        Line five");
    expect(result[3].isSeparator).toBe(true);

    const text = result.map((line) => collectText(line.node)).join("\n");
    expect(text).not.toContain("Line one");
    expect(text).not.toContain("Line two");
  });

  it("keeps every history line when the live tail does not apply", () => {
    const result = wrapThinkingToLines({
      reasoning: "Line one\nLine two\nLine three\nLine four\nLine five",
      isExpanded: true,
      lineIndex: 9,
      chatWidth: 80,
      hideTimeline: false,
    });

    const text = result.map((line) => collectText(line.node)).join("\n");
    expect(text).toContain("Line one");
    expect(text).toContain("Line five");
    expect(text).not.toContain("[R]");
    expect(result.filter((l) => l.isThinking).length).toBe(5);
  });

  it("renders expanded reasoning as direct text with no collapse hint", () => {
    const result = wrapThinkingToLines({
      reasoning: "Membaca ulang kontrak animasi.",
      isExpanded: true,
      lineIndex: 2,
      chatWidth: 100,
      hideTimeline: true,
    });

    const text = result.map((line) => collectText(line.node)).join("\n");
    expect(text).toContain("Membaca ulang kontrak animasi.");
    expect(text).not.toContain("[R]");
    expect(text).not.toContain("Ctrl+O to collapse");
  });

  it("never wraps expanded/streaming thinking rows on a narrow terminal", () => {
    for (const chatWidth of [40, 60, 80]) {
      const result = wrapThinkingToLines({
        reasoning: "Paragraf pertama yang sangat panjang ".repeat(6),
        isExpanded: true,
        lineIndex: -1,
        chatWidth,
        hideTimeline: false,
        isStreaming: true,
        isLive: true,
      });

      for (const line of result) {
        const row = collectText(line.node);
        expect(row).not.toContain("\n");
        expect(displayWidth(row)).toBeLessThanOrEqual(chatWidth);
      }
    }
  });
});

describe("chat-area reasoning integration", () => {
  it("labels a history row with its index tag instead of the speaker banner", () => {
    function flatten(node: unknown): string {
      if (node === null || node === undefined || node === false || node === true) return "";
      if (typeof node === "string" || typeof node === "number") return String(node);
      if (Array.isArray(node)) return node.map(flatten).join("");
      if (React.isValidElement(node)) return flatten((node.props as { children?: unknown }).children);
      return "";
    }

    const rows = wrapChatLineToLines({
      line: { type: "assistant", content: "Final answer", timestamp: Date.now() },
      isFirst: false,
      lineIndex: 16,
      tokensUp: 10,
      tokensDown: 20,
      modelName: "test-model",
      maxResponseLines: 12,
      chatWidth: 80,
      isLastAssistant: true,
      isCollapsed: false,
      expandedChildren: new Set(),
      hideTimeline: false,
      isThinkingExpanded: false,
    });

    const header = flatten(rows[0].node);
    expect(header).toContain("[#16]");
    expect(header).not.toContain("SUPERAGENT R");
    expect(header).not.toContain("✦");
  });

  it("aligns a history row's index tag with the body gutter", () => {
    function flatten(node: unknown): string {
      if (node === null || node === undefined || node === false || node === true) return "";
      if (typeof node === "string" || typeof node === "number") return String(node);
      if (Array.isArray(node)) return node.map(flatten).join("");
      if (React.isValidElement(node)) return flatten((node.props as { children?: unknown }).children);
      return "";
    }

    const rows = wrapChatLineToLines({
      line: { type: "assistant", content: "Final answer", timestamp: Date.now() },
      isFirst: false,
      lineIndex: 2,
      tokensUp: 10,
      tokensDown: 20,
      modelName: "test-model",
      maxResponseLines: 12,
      chatWidth: 80,
      isLastAssistant: true,
      isCollapsed: false,
      expandedChildren: new Set(),
      hideTimeline: true,
      isThinkingExpanded: false,
    });

    const header = flatten(rows[0].node);
    // Two-space gutter plus the tag: only the redundant third space is gone.
    expect(header).toBe("  [#2]");

    const body = flatten(rows[1].node);
    const headerIndent = header.length - header.trimStart().length;
    const bodyIndent = body.length - body.trimStart().length;
    expect(headerIndent).toBe(bodyIndent);
    expect(bodyIndent).toBe(2);
  });

  it("should render thinking block in wrapChatLineToLines when reasoning is present", () => {
    const line: ChatLine = {
      type: "assistant",
      content: "Final answer",
      reasoning: "Detailed reasoning steps",
      timestamp: Date.now(),
    };

    const collapsedLines = wrapChatLineToLines({
      line,
      isFirst: false,
      lineIndex: 3,
      tokensUp: 10,
      tokensDown: 20,
      modelName: "test-model",
      maxResponseLines: 12,
      chatWidth: 80,
      isLastAssistant: true,
      isCollapsed: false,
      expandedChildren: new Set(),
      hideTimeline: false,
      isThinkingExpanded: false,
    });

    // Should include assistant header, collapsed thinking preview, and markdown content lines
    const thinkingNodes = collapsedLines.filter((l) => l.isThinking);
    expect(thinkingNodes.length).toBe(1);
    expect(thinkingNodes[0].isCollapsible).toBe(true);
    expect(thinkingNodes[0].lineIndex).toBe(3);

    const expandedLines = wrapChatLineToLines({
      line,
      isFirst: false,
      lineIndex: 3,
      tokensUp: 10,
      tokensDown: 20,
      modelName: "test-model",
      maxResponseLines: 12,
      chatWidth: 80,
      isLastAssistant: true,
      isCollapsed: false,
      expandedChildren: new Set(),
      hideTimeline: false,
      isThinkingExpanded: true,
    });

    const expandedThinkingNodes = expandedLines.filter((l) => l.isThinking);
    // Single reasoning line: one direct-text body row (no header row), then
    // a blank separator closing the block above the answer content.
    expect(expandedThinkingNodes.length).toBe(1);
    expect(expandedLines.some((l) => l.isSeparator && l.type === "thinking")).toBe(true);
  });

  it("should render thinking above streaming text in computeWrappedLines when both are present", () => {
    const wrapped = computeWrappedLines({
      lines: [],
      chatWidth: 80,
      maxAssistantResponseLines: 12,
      expandedLines: new Set(),
      expandedChildren: new Map(),
      expandedThinking: new Set(),
      tokensUp: 0,
      tokensDown: 0,
      modelName: "deepseek-r1",
      isProcessing: true,
      streamDisplay: "Streaming answer...",
      reasoningDisplay: "Live thinking process",
      isExecutingTool: false,
      activeToolOutput: "",
      timeLeft: null,
      formatCompactNumber: (n) => String(n),
    });

    // Both streaming header and thinking text should be present.
    // Thinking is expanded by default, so the live reasoning renders as
    // direct text rows plus a blank separator instead of a 1-line preview.
    expect(wrapped.length).toBeGreaterThan(2);
    const thinkingNodes = wrapped.filter((l) => l.isThinking);
    expect(thinkingNodes.length).toBe(1);
    expect(wrapped.some((l) => l.isSeparator && l.type === "thinking")).toBe(true);
    // Expanded box nodes carry no plain-text `content` (they are React nodes);
    // the collapsed 1-line preview is the only thinking node shape with text.
    expect(thinkingNodes.every((l) => l.content === undefined)).toBe(true);
  });

  it("should expand history thinking by default and collapse only manually toggled indices", () => {
    const line = {
      type: "assistant" as const,
      content: "Final answer",
      reasoning: "First thinking paragraph.\n\nSecond thinking paragraph.",
      timestamp: Date.now(),
    };
    const base = {
      lines: [line],
      chatWidth: 80,
      maxAssistantResponseLines: 12,
      expandedLines: new Set<number>(),
      expandedChildren: new Map<number, Set<number>>(),
      tokensUp: 0,
      tokensDown: 0,
      modelName: "deepseek-r1",
      isProcessing: false,
      streamDisplay: "",
      reasoningDisplay: "",
      isExecutingTool: false,
      activeToolOutput: "",
      timeLeft: null,
      formatCompactNumber: (n: number) => String(n),
    };

    // Default (empty set): thinking box is expanded.
    const expanded = computeWrappedLines({ ...base, expandedThinking: new Set<number>() });
    const expandedThinking = expanded.filter((l) => l.isThinking);
    expect(expandedThinking.length).toBeGreaterThan(1);
    expect(expandedThinking.every((l) => l.content === undefined)).toBe(true);

    // Manually collapsed (index in set): single-line preview.
    const collapsed = computeWrappedLines({ ...base, expandedThinking: new Set([0]) });
    const collapsedThinking = collapsed.filter((l) => l.isThinking);
    expect(collapsedThinking.length).toBe(1);
    // Collapsed preview is a single React node row (no plain-text content).
    expect(collapsedThinking[0].content).toBeUndefined();
    expect(collapsedThinking[0].isCollapsible).toBe(true);
  });

  it("should render active thinking stream when streamDisplay is empty", () => {
    const wrapped = computeWrappedLines({
      lines: [],
      chatWidth: 80,
      maxAssistantResponseLines: 12,
      expandedLines: new Set(),
      expandedChildren: new Map(),
      expandedThinking: new Set(),
      tokensUp: 0,
      tokensDown: 0,
      modelName: "deepseek-r1",
      isProcessing: true,
      streamDisplay: "",
      reasoningDisplay: "Step 1: thinking\nStep 2: reasoning",
      isExecutingTool: false,
      activeToolOutput: "",
      timeLeft: null,
      formatCompactNumber: (n) => String(n),
    });

    const thinkingNodes = wrapped.filter((l) => l.isThinking);
    expect(thinkingNodes.length).toBeGreaterThan(1);
  });

  it("does not draw the THINKING banner above the reasoning text", () => {
    function flatten(node: unknown): string {
      if (node === null || node === undefined || node === false || node === true) return "";
      if (typeof node === "string" || typeof node === "number") return String(node);
      if (Array.isArray(node)) return node.map(flatten).join("");
      if (React.isValidElement(node)) return flatten((node.props as { children?: unknown }).children);
      return "";
    }

    const wrapped = computeWrappedLines({
      lines: [],
      chatWidth: 80,
      maxAssistantResponseLines: 12,
      expandedLines: new Set(),
      expandedChildren: new Map(),
      expandedThinking: new Set(),
      tokensUp: 0,
      tokensDown: 0,
      modelName: "deepseek-r1",
      isProcessing: true,
      streamDisplay: "",
      reasoningDisplay: "Menimbang dua pendekatan.",
      isExecutingTool: false,
      activeToolOutput: "",
      timeLeft: null,
      formatCompactNumber: (n) => String(n),
    });

    const text = wrapped.map((line) => flatten(line.node)).join("\n");
    expect(text).not.toContain("THINKING...");
    expect(text).not.toContain("SUPERAGENT R (THINKING");
    // Live view: no header/banner row, reasoning text directly with the
    // [R] mark on its first row.
    expect(text).toContain("[R] Menimbang dua pendekatan.");
  });
});
