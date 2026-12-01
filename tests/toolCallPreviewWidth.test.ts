import React from "react";
import { describe, expect, it } from "vitest";
import { truncateForRow, displayWidth, compactToolDescription, isGenericToolDescription } from "../src/utils/text.js";
import { computeWrappedLines } from "../src/components/chat-area.js";
import { computeWrappedLogs } from "../src/utils/dashboardLogFormatter.js";
import type { ChatLine } from "../src/core/commands/types.js";
import type { AgentSession } from "../src/components/multi-agent-dashboard.js";

const TOOL_NAME = "control_chrome_cdp";
const TOOL_ARGS = `{"command":"navigate","url":"http://localhost:3000","waitUntil":"load"}`;
const TOOL_DESCRIPTION = `Running tool ${TOOL_NAME} with parameters ${TOOL_ARGS}`;

/** Flatten the text content of a React node so rendered rows can be asserted on. */
function collectText(node: unknown): string {
  if (node === null || node === undefined || node === false || node === true) return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(collectText).join("");
  if (React.isValidElement(node)) return collectText((node.props as { children?: unknown }).children);
  return "";
}

function collapsedNestedToolRow(chatWidth: number): string {
  const child: ChatLine = {
    type: "tool_start",
    content: `⚡ ${TOOL_DESCRIPTION}\n   Detail: ${TOOL_NAME}(${TOOL_ARGS})`,
    timestamp: Date.now(),
    mergedResult: {
      isError: false,
      content: "Output: ok",
      description: TOOL_DESCRIPTION,
    },
  };
  const parent: ChatLine = {
    type: "assistant",
    content: "Navigating to the preview server.",
    timestamp: Date.now(),
    children: [child],
  };

  const wrapped = computeWrappedLines({
    lines: [parent],
    chatWidth,
    maxAssistantResponseLines: 12,
    expandedLines: new Set(),
    // Empty child set keeps the tool child collapsed (its merged row).
    expandedChildren: new Map(),
    expandedThinking: new Set(),
    tokensUp: 0,
    tokensDown: 0,
    modelName: "test-model",
    isProcessing: false,
    streamDisplay: "",
    isExecutingTool: false,
    activeToolOutput: "",
    timeLeft: null,
    formatCompactNumber: (n: number) => String(n),
  });

  const row = wrapped.find((line) => line.type === "tool_start" && line.childIndex !== undefined);
  expect(row).toBeDefined();
  return collectText(row!.node);
}

function collapsedDashboardToolRow(feedWidth: number): string {
  const session: AgentSession = {
    id: "session-preview-width",
    type: "MASTER",
    task: "Test tool preview width",
    status: "WORKING",
    tokens: 10,
    logs: [
      `[TOOL:START] ${TOOL_DESCRIPTION}`,
      "[TOOL:OK] Output: ok",
    ],
    branch: "main",
  };

  const wrapped = computeWrappedLogs(session, feedWidth, false, new Set());
  return wrapped.map(collectText).join("\n");
}

describe("truncateForRow", () => {
  it("keeps text that already fits the row", () => {
    expect(truncateForRow("short description", 40)).toBe("short description");
    expect(truncateForRow("exactly ten", "exactly ten".length)).toBe("exactly ten");
  });

  it("cuts with an ellipsis inside the given width", () => {
    const result = truncateForRow(TOOL_DESCRIPTION, 80);
    expect(result.endsWith("...")).toBe(true);
    expect(result.length).toBe(80);
    expect(TOOL_DESCRIPTION.startsWith(result.slice(0, -3))).toBe(true);
  });

  it("returns the raw text when no width is known", () => {
    expect(truncateForRow(TOOL_DESCRIPTION, Number.POSITIVE_INFINITY)).toBe(TOOL_DESCRIPTION);
    expect(truncateForRow(TOOL_DESCRIPTION, Number.NaN)).toBe(TOOL_DESCRIPTION);
  });

  it("never returns an empty or negative slice", () => {
    expect(truncateForRow(TOOL_DESCRIPTION, 0)).toBe("R...");
    expect(truncateForRow(TOOL_DESCRIPTION, -5)).toBe("R...");
  });

  it("never splits a surrogate pair when cutting emoji", () => {
    const emoji = "🎉".repeat(20);
    const result = truncateForRow(emoji, 20);
    expect(result.endsWith("...")).toBe(true);
    // A lone surrogate renders as a replacement glyph, so reject any half pair.
    for (const ch of result) {
      const cp = ch.codePointAt(0)!;
      expect(cp >= 0xd800 && cp <= 0xdfff).toBe(false);
    }
    expect(displayWidth(result)).toBeLessThanOrEqual(20);
  });

  it("counts wide CJK glyphs as two columns so the row cannot overflow", () => {
    const cjk = "日本語のテキストです".repeat(4);
    const result = truncateForRow(cjk, 20);
    expect(result.endsWith("...")).toBe(true);
    // The old code-unit slice produced 20 code units == 40 painted columns.
    expect(displayWidth(result)).toBeLessThanOrEqual(20);
    expect(result.length).toBeLessThanOrEqual(20);
  });

  it("keeps a mixed ASCII/CJK row inside its column budget", () => {
    const mixed = "Reading file: 日本語/パス/ファイル.ts";
    const result = truncateForRow(mixed, 20);
    expect(displayWidth(result)).toBeLessThanOrEqual(20);
    expect(result.startsWith("Reading file: ")).toBe(true);
  });

  it("ignores ANSI color codes when measuring width", () => {
    const colored = "\x1b[90mabcdefghij\x1b[39m";
    expect(displayWidth(colored)).toBe(10);
    expect(truncateForRow(colored, 10)).toBe(colored);
  });
});

describe("displayWidth", () => {
  it("matches String#length for plain ASCII", () => {
    expect(displayWidth("plain ascii")).toBe("plain ascii".length);
  });

  it("counts wide glyphs as two columns and combining marks as zero", () => {
    expect(displayWidth("日本")).toBe(4);
    expect(displayWidth("🎉")).toBe(2);
    expect(displayWidth("e\u0301")).toBe(1);
  });
});

describe("compactToolDescription", () => {
  it("rewrites the generic fallback sentence into tool(params)", () => {
    expect(compactToolDescription(TOOL_DESCRIPTION)).toBe(`${TOOL_NAME}(${TOOL_ARGS})`);
    expect(isGenericToolDescription(TOOL_DESCRIPTION)).toBe(true);
  });

  it("handles a leading tool glyph from transcript rows", () => {
    expect(compactToolDescription(`⚡ ${TOOL_DESCRIPTION}`)).toBe(`${TOOL_NAME}(${TOOL_ARGS})`);
  });

  it("leaves tool-specific descriptions untouched", () => {
    const specific = "Reading file: src/app.ts";
    expect(compactToolDescription(specific)).toBe(specific);
    expect(isGenericToolDescription(specific)).toBe(false);
  });
});

describe("collapsed tool row previews", () => {
  it("leads with the tool name and parameters instead of the boilerplate sentence", () => {
    const row = collapsedNestedToolRow(140);
    expect(row).toContain(`${TOOL_NAME}(`);
    expect(row).not.toContain("Running tool");
    expect(row).toContain('"command":"navigate"');
    expect(row).toContain('"url":"http://localhost:3000"');
    expect(row).not.toContain('{"co...');
  });

  it("keeps the merged status suffix and the row within the chat width", () => {
    const row = collapsedNestedToolRow(140);
    expect(row).toContain("✓ done");
    expect(row).toContain("(Ctrl+O)");
    expect(row.length).toBeLessThanOrEqual(140);
  });

  it("still truncates at a narrow chat width", () => {
    const row = collapsedNestedToolRow(50);
    expect(row).toContain("...");
    expect(row.length).toBeLessThanOrEqual(50);
  });

  it("shows the full parameter list when the terminal is wide enough", () => {
    const row = collapsedNestedToolRow(220);
    expect(row).toContain(`${TOOL_NAME}(${TOOL_ARGS})`);
    expect(row).not.toContain("...");
  });

  it("shows tool parameters in collapsed dashboard log rows", () => {
    const row = collapsedDashboardToolRow(140);
    expect(row).toContain('"command":"navigate"');
    expect(row).not.toContain('{"co...');
  });
});
