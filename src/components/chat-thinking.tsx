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

/**
 * First paragraph of a reasoning stream, flattened onto one row.
 *
 * Every thinking row leads with this text instead of a generic label, so the
 * reader sees what the model is actually reasoning about. Bullets and heading
 * marks are dropped because the row is prose, not the document itself, and the
 * result never contains a newline: `chat-area.tsx` maps one terminal row per
 * line entry, so a wrapping preview would break mouse hit tests.
 */
export function firstThinkingParagraph(reasoning: string): string {
  const text = resolveCarriageReturns(reasoning.replace(/\r\n/g, "\n")).trim();
  if (!text) return "";

  const paragraph = text.split(/\n[ \t]*\n/).map((part) => part.trim()).find(Boolean) ?? text;
  return paragraph
    .replace(/^#{1,6}[ \t]+/gm, "")
    .replace(/^[ \t]*[-*+>][ \t]+/gm, "")
    .replace(/\s+/g, " ")
    .trim();
}

export interface WrapThinkingOptions {
  reasoning: string;
  isExpanded: boolean;
  lineIndex: number;
  chatWidth: number;
  hideTimeline: boolean;
  isStreaming?: boolean;
}

/**
 * Wraps reasoning / thinking process into WrappedChatLine objects with
 * support for collapsed and expanded views. The expanded view is a flat,
 * borderless block: one `[R]` header row, then body lines indented to align
 * under the header text (the timeline margin is the only rail).
 */
export function wrapThinkingToLines({
  reasoning,
  isExpanded,
  lineIndex,
  chatWidth,
  hideTimeline,
  isStreaming = false,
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

  // Expanded or actively streaming view. The row leads with the first paragraph
  // of the reasoning instead of a generic title, mirroring the `[R]` mark the
  // loading row uses before any reasoning text exists. No box borders or
  // trailing loading word: the header suffix already states the phase, and
  // the body below repeats nothing the header did not introduce.
  const toggleSuffix = isStreaming ? " (streaming...)" : " [click or Ctrl+O to collapse]";
  const toggleBudget = Math.max(12, chatWidth - displayWidth(marginSpaces) - 4 - displayWidth(toggleSuffix) - 1);
  const togglePreview = truncateForRow(firstThinkingParagraph(cleanReasoning), toggleBudget);
  const toggleLabel = `[R] ${togglePreview}${toggleSuffix}`;
  const toggleNode = (
    <Box flexDirection="row">
      <Text color="gray" dimColor>{marginSpaces}</Text>
      <Text color="cyan" dimColor>
        [R] <Text italic>{togglePreview}</Text><Text dimColor>{toggleSuffix}</Text>
      </Text>
    </Box>
  );
  result.push({
    node: toggleNode,
    lineIndex,
    type: "thinking",
    isCollapsible: !isStreaming,
    isThinking: true,
    length: displayWidth(marginSpaces + toggleLabel),
  });

  // Body lines: indented by the width of the "[R] " mark so the text aligns
  // under the header preview, with no second rail inside the timeline margin.
  const bodyIndent = `${marginSpaces}    `;
  const innerWidth = Math.max(10, chatWidth - displayWidth(bodyIndent));
  for (const rLine of rLines) {
    const subLines = wrapTextForDisplay(rLine, innerWidth);
    for (const subLine of subLines) {
      const lineNode = (
        <Box flexDirection="row">
          <Text color="gray" dimColor>{bodyIndent}</Text>
          <Text color="gray" dimColor italic>{subLine || " "}</Text>
        </Box>
      );
      result.push({ node: lineNode, lineIndex, type: "thinking", isThinking: true });
    }
  }

  return result;
}
