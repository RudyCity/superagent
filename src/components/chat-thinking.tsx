import React from "react";
import { Box, Text } from "ink";
import { wrapTextForDisplay } from "../utils/responseScroll.js";
import { displayWidth, resolveCarriageReturns, truncateForRow } from "../utils/text.js";
import type { WrappedChatLine } from "./chat-area.js";

/**
 * Extracts thinking/reasoning tags from content if not already supplied separately.
 * Supports <think>, <thought>, <reasoning>, and <thinking> tags.
 */
export function extractThinkingAndContent(
  content: string,
  reasoning?: string
): { cleanContent: string; reasoning: string } {
  let finalReasoning = (reasoning || "").trim();
  let cleanContent = content;

  if (!finalReasoning && content) {
    const thinkRegex = /<(?:think|thought|reasoning|thinking)(?:\s+[^>]*)?>([\s\S]*?)<\/(?:think|thought|reasoning|thinking)>/gi;
    let match: RegExpExecArray | null;
    const extractedParts: string[] = [];
    while ((match = thinkRegex.exec(content)) !== null) {
      if (match[1]?.trim()) {
        extractedParts.push(match[1].trim());
      }
    }
    if (extractedParts.length > 0) {
      finalReasoning = extractedParts.join("\n\n");
      cleanContent = content.replace(thinkRegex, "").trim();
    }
  }

  return { cleanContent, reasoning: finalReasoning };
}

export interface WrapThinkingOptions {
  reasoning: string;
  isExpanded: boolean;
  lineIndex: number;
  chatWidth: number;
  hideTimeline: boolean;
  isStreaming?: boolean;
  /**
   * Live reasoning (still arriving): only the 3 newest source lines are
   * shown, rotating as the stream grows, with the `[R]` mark on the first
   * visible line. History rows omit this and show every line.
   */
  isLive?: boolean;
}

/**
 * Wraps reasoning / thinking process into WrappedChatLine objects with
 * support for collapsed and expanded views. The expanded history view is a
 * flat, borderless block with no header row: every reasoning line renders
 * directly at the timeline gutter, closed by one blank separator row. The
 * live view instead shows only the 3 newest source lines with the `[R]`
 * mark on the first visible line. The collapsed view keeps the
 * `[R] <preview> (N lines · Ctrl+O)` row, since there it is the whole
 * block rather than a label over the text.
 */
export function wrapThinkingToLines({
  reasoning,
  isExpanded,
  lineIndex,
  chatWidth,
  hideTimeline,
  isStreaming = false,
  isLive = false,
}: WrapThinkingOptions): WrappedChatLine[] {
  const cleanReasoning = resolveCarriageReturns(reasoning.replace(/\r\n/g, "\n")).trim();
  if (!cleanReasoning) {
    return [];
  }

  const result: WrappedChatLine[] = [];
  const marginSpaces = hideTimeline ? "  " : "│    ";
  const rLines = cleanReasoning.split("\n");
  const lineCount = rLines.length;

  if (!isExpanded && !isStreaming) {
    // Collapsed preview shows the reasoning text itself (first lines joined into
    // one row) so the thinking is readable without expanding the box. The label
    // is width-aware, matching the other collapsed rows.
    const previewText = rLines
      .map((l) => l.replace(/\s+/g, " ").trim())
      .filter(Boolean)
      .join(" » ");
    const suffix = ` (${lineCount} line${lineCount === 1 ? "" : "s"} · Ctrl+O)`;
    // "[R] " renders 4 columns and matches the loading row's brand mark.
    const previewWidth = Math.max(12, chatWidth - displayWidth(marginSpaces) - 4 - displayWidth(suffix) - 1);
    const preview = truncateForRow(previewText, previewWidth);
    const labelText = `[R] ${preview}${suffix}`;
    const node = (
      <Box flexDirection="row">
        <Text color="gray" dimColor>{marginSpaces}</Text>
        <Text color="cyan" dimColor>
          [R] <Text italic>{preview}</Text><Text dimColor>{suffix}</Text>
        </Text>
      </Box>
    );
    result.push({
      node,
      lineIndex,
      type: "thinking",
      isCollapsible: true,
      isThinking: true,
      length: displayWidth(marginSpaces + labelText),
    });
    return result;
  }

  // Expanded view: the reasoning text directly, with no header row. The
  // old `[R] <first paragraph> ...` toggle row only repeated the first body
  // line, so history text now starts at the timeline gutter, the same
  // column the answer text uses. Clicking any thinking row still toggles
  // collapse (the mouse handler keys off `isThinking`), and Ctrl+O works
  // through the keyboard handler.
  //
  // Live view (`isLive`) differs: only the 3 newest source lines are shown
  // (lines here means newline-delimited entries, before wrapping), rotating
  // as the stream grows so the block never floods the chat area. The first
  // visible row carries the `[R]` mark; following rows indent by its width
  // so their text aligns under the first row's text.
  const visibleSourceLines = isLive ? rLines.slice(-3) : rLines;
  if (isLive) {
    // Leading blank lines would strand the `[R]` mark on an empty row.
    while (visibleSourceLines.length > 1 && !visibleSourceLines[0].trim()) {
      visibleSourceLines.shift();
    }
  }
  const markWidth = isLive ? 4 : 0; // "[R] " / "    "
  const innerWidth = Math.max(10, chatWidth - displayWidth(marginSpaces) - markWidth);
  let isFirstVisibleRow = true;
  for (const rLine of visibleSourceLines) {
    const subLines = wrapTextForDisplay(rLine, innerWidth);
    for (const subLine of subLines) {
      const showMark = isLive && isFirstVisibleRow;
      const lineNode = (
        <Box flexDirection="row">
          <Text color="gray" dimColor>{marginSpaces}</Text>
          {isLive ? (
            showMark ? (
              <Text color="cyan" dimColor>[R] </Text>
            ) : (
              <Text dimColor>{"    "}</Text>
            )
          ) : null}
          <Text color="gray" dimColor italic>{subLine || " "}</Text>
        </Box>
      );
      result.push({ node: lineNode, lineIndex, type: "thinking", isThinking: true });
      isFirstVisibleRow = false;
    }
  }

  // Bottom spacing: one blank row closes the block so the answer (history)
  // or stream/tool row (live) below is not glued to the last reasoning line.
  const spacerNode = (
    <Box flexDirection="row">
      <Text color="gray" dimColor>{marginSpaces}</Text>
    </Box>
  );
  result.push({ node: spacerNode, lineIndex, type: "thinking", isSeparator: true });

  return result;
}
