import React, { memo } from "react";
import { Box, Text } from "ink";
import { subagentInstances } from "../core/tools.js";
import { buildSubagentTranscript } from "../utils/subagentTranscript.js";
import { subagentStatusGlyph } from "../utils/subagentRows.js";

/**
 * Subagent chat view — read-only transcript for one ephemeral subagent.
 *
 * The transcript is derived from data the runtime already keeps in memory:
 * the prompt, the captured process log (thinking, tool calls, tool results) and
 * the final report. Nothing is copied from the parent's chat, so the main
 * conversation and a worker's cannot be confused.
 *
 * Navigation: the row list above the input selects a worker (Up/Down, Enter to
 * open); Esc here returns to the main chat.
 */

export { buildSubagentTranscript } from "../utils/subagentTranscript.js";

interface SubagentChatViewProps {
  subagentId: string;
  terminalHeight: number;
  /** Lines scrolled up from the tail; 0 follows the newest output. */
  scroll?: number;
}

export const SubagentChatView = memo(function SubagentChatView({
  subagentId,
  terminalHeight,
  scroll = 0,
}: SubagentChatViewProps) {
  const instance = subagentInstances.get(subagentId);
  const height = Math.max(6, terminalHeight - 8);
  const allLines = buildSubagentTranscript(instance);
  const maxScroll = Math.max(0, allLines.length - height);
  const clampedScroll = Math.min(Math.max(0, scroll), maxScroll);
  const end = allLines.length - clampedScroll;
  const lines = allLines.slice(Math.max(0, end - height), end);

  return (
    <Box flexDirection="column" paddingX={1} height={height}>
      <Box flexDirection="row" justifyContent="space-between">
        <Text color="magenta" bold>
          ╭───[ {instance ? subagentStatusGlyph(String(instance.status)) : "•"} 🤖 SUBAGENT CHAT · {subagentId}
          {instance ? ` · ${instance.status}` : ""} ]
        </Text>
        <Text dimColor>
          {clampedScroll > 0 ? `[↑/↓ scroll ${clampedScroll}/${maxScroll}] ` : ""}
          [Esc / Ctrl+G] back
        </Text>
      </Box>
      {!instance && (
        <Text color="red">This subagent is no longer in memory; its final report may still exist on disk.</Text>
      )}
      <Box flexDirection="column" flexGrow={1} overflow="hidden">
        {lines.map((line, index) => (
          <Text key={`${index}-${line.slice(0, 12)}`} wrap="truncate-end">
            {line}
          </Text>
        ))}
      </Box>
    </Box>
  );
});
