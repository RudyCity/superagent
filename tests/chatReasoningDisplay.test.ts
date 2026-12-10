import { describe, it, expect } from "vitest";
import React from "react";
import { extractThinkingAndContent, firstThinkingParagraph, wrapThinkingToLines } from "../src/components/chat-thinking.js";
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

      // Header row plus one body row per reasoning line; no box borders or spacer.
      expect(result.length).toBe(3);
      expect(result[0].isCollapsible).toBe(true);
      expect(result[0].isThinking).toBe(true);
      expect(result.some((r) => r.isThinking)).toBe(true);
    });

    it("should render header and body only when isStreaming is true", () => {
      const result = wrapThinkingToLines({
        reasoning: "Thinking on the fly",
        isExpanded: true,
        lineIndex: -1,
        chatWidth: 80,
        hideTimeline: false,
        isStreaming: true,
      });

      expect(result.length).toBe(2);
      expect(result[0].isCollapsible).toBe(false); // not collapsible while actively streaming
      expect(result[0].isThinking).toBe(true);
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

  it("aligns expanded body lines under the header text", () => {
    const result = wrapThinkingToLines({
      reasoning: "Analyzing architecture\nChecking components",
      isExpanded: true,
      lineIndex: 7,
      chatWidth: 100,
      hideTimeline: false,
    });

    const header = collectText(result[0].node);
    const body = collectText(result[1].node);
    expect(body.indexOf("Analyzing architecture")).toBe(header.indexOf("Analyzing architecture"));
    expect(body).not.toContain("│ Analyzing");
  });
});

describe("thinking rows lead with the [R] mark", () => {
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

  it("labels the streaming header with the mark and only the first paragraph", () => {
    const result = wrapThinkingToLines({
      reasoning: "Menimbang dua pendekatan.\n\nParagraf kedua tidak boleh jadi label.",
      isExpanded: true,
      lineIndex: -1,
      chatWidth: 100,
      hideTimeline: true,
      isStreaming: true,
    });

    const header = collectText(result[0].node);
    expect(header).toContain("[R] Menimbang dua pendekatan.");
    expect(header).toContain("(streaming...)");
    expect(header).not.toContain("Paragraf kedua");
    expect(header).not.toContain("▼");
    expect(header).not.toContain("🧠");
  });

  it("labels the expanded header with the mark and keeps the collapse hint", () => {
    const result = wrapThinkingToLines({
      reasoning: "Membaca ulang kontrak animasi.",
      isExpanded: true,
      lineIndex: 2,
      chatWidth: 100,
      hideTimeline: true,
    });

    const header = collectText(result[0].node);
    expect(header).toContain("[R] Membaca ulang kontrak animasi.");
    expect(header).toContain("Ctrl+O to collapse");
  });

  it("never wraps the thinking header on a narrow terminal", () => {
    for (const chatWidth of [40, 60, 80]) {
      const result = wrapThinkingToLines({
        reasoning: "Paragraf pertama yang sangat panjang ".repeat(6),
        isExpanded: true,
        lineIndex: 3,
        chatWidth,
        hideTimeline: false,
        isStreaming: true,
      });

      const header = collectText(result[0].node);
      expect(header).not.toContain("\n");
      expect(displayWidth(header)).toBeLessThanOrEqual(chatWidth);
    }
  });
});

describe("firstThinkingParagraph", () => {
  it("returns the first paragraph flattened onto one row", () => {
    expect(firstThinkingParagraph("Heading\n\nbody text")).toBe("Heading");
  });

  it("drops markdown bullets and heading marks", () => {
    expect(firstThinkingParagraph("## Judul\n- poin satu\n* poin dua")).toBe("Judul poin satu poin dua");
  });

  it("returns an empty string for blank reasoning", () => {
    expect(firstThinkingParagraph("   \n\n  ")).toBe("");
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
    expect(expandedThinkingNodes.length).toBeGreaterThan(1);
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

    // Both streaming header and thinking box should be present.
    // Thinking is expanded by default, so the live reasoning renders as a
    // multi-line box (header + body + footer) instead of a 1-line preview.
    expect(wrapped.length).toBeGreaterThan(2);
    const thinkingNodes = wrapped.filter((l) => l.isThinking);
    expect(thinkingNodes.length).toBeGreaterThan(1);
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

  it("does not draw the THINKING banner above the reasoning box", () => {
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
    expect(text).toContain("[R] Menimbang dua pendekatan.");
  });
});
