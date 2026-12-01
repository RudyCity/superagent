import { describe, it, expect } from "vitest";
import React from "react";
import { wrapChatLineToLines } from "../src/components/chat-area.js";

/** Flatten the text content of a rendered Ink row so its label can be asserted on. */
function flatten(node: unknown): string {
  if (node === null || node === undefined || node === false || node === true) return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(flatten).join("");
  if (React.isValidElement(node)) return flatten((node.props as { children?: unknown }).children);
  return "";
}

function renderSystemLine(content: string, isCollapsed: boolean, hideTimeline = true) {
  return wrapChatLineToLines({
    line: { type: "system", content, timestamp: Date.now() },
    isFirst: false,
    lineIndex: 3,
    tokensUp: 0,
    tokensDown: 0,
    modelName: "test-model",
    maxResponseLines: 12,
    chatWidth: 80,
    isLastAssistant: false,
    isCollapsed,
    expandedChildren: new Set(),
    hideTimeline,
    isThinkingExpanded: false,
  });
}

describe("system rows render their content without a title heading", () => {
  it("shows the content directly when the entry is collapsed", () => {
    const rows = renderSystemLine("Task checklist saved to disk.", true);
    const text = rows.map((row) => flatten(row.node)).join("\n");

    expect(text).toContain("Task checklist saved to disk.");
    expect(text).not.toContain("SYSTEM_INFO");
    expect(text).not.toContain("System:");
    expect(text).not.toContain("Ctrl+O");
  });

  it("shows the content directly when the entry is expanded", () => {
    const rows = renderSystemLine("Task checklist saved to disk.", false);
    const text = rows.map((row) => flatten(row.node)).join("\n");

    expect(text).toContain("Task checklist saved to disk.");
    expect(text).not.toContain("SYSTEM_INFO");
    expect(text).not.toContain("Ctrl+O");
  });

  it("renders every content line instead of a one-line preview", () => {
    const rows = renderSystemLine("first line\nsecond line\nthird line", true);
    const text = rows.map((row) => flatten(row.node)).join("\n");

    expect(text).toContain("first line");
    expect(text).toContain("second line");
    expect(text).toContain("third line");
  });

  it("leaves nothing for Ctrl+O to toggle", () => {
    const rows = renderSystemLine("Output truncated after 40 lines.", true);

    expect(rows.some((row) => row.isCollapsible)).toBe(false);
  });

  it("keeps the trailing separator so blocks stay separated", () => {
    const rows = renderSystemLine("Done.", true);
    const last = rows[rows.length - 1];

    expect(last.isSeparator).toBe(true);
  });
});
