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
}

export const SubagentChatView = memo(function SubagentChatView({
  subagentId,
  terminalHeight,
}: SubagentChatViewProps) {
  const instance = subagentInstances.get(subagentId);
  const height = Math.max(6, terminalHeight - 8);
  const lines = buildSubagentTranscript(instance, { maxLines: height });

  return (
    <Box flexDirection="column" paddingX={1} height={height}>
      <Box flexDirection="row" justifyContent="space-between">
        <Text color="magenta" bold>
          ╭───[ {instance ? subagentStatusGlyph(String(instance.status)) : "•"} 🤖 SUBAGENT CHAT · {subagentId}
          {instance ? ` · ${instance.status}` : ""} ]
        </Text>
        <Text dimColor>[Esc / Ctrl+G] back to main chat</Text>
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
