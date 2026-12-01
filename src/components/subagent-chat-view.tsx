import React, { memo } from "react";
import { Box, Text } from "ink";
import { subagentInstances } from "../core/tools.js";
import { buildSubagentTranscript } from "../utils/subagentTranscript.js";
import { subagentStatusGlyph } from "../utils/subagentRows.js";
import {
  readPersistedSubagentTranscript,
  subagentTranscriptExists,
  subagentTranscriptPath,
} from "../utils/subagentTranscriptFile.js";

/**
 * Subagent chat view — read-only transcript for one ephemeral subagent.
 *
 * Source of truth is the in-memory instance while it exists; once the worker is
 * gone (killed, or the CLI restarted) the persisted `<id>.log` is rendered
 * instead, so a finished worker stays readable.
 *
 * Navigation: row list above the input (Up/Down, Enter; or click a row) opens a
 * worker; Esc / Enter / Ctrl+G returns to the main chat, Up/Down scrolls.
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
  const fromDisk = !instance;
  const persisted = fromDisk ? readPersistedSubagentTranscript(subagentId) : undefined;
  const allLines = instance
    ? buildSubagentTranscript(instance)
    : persisted ?? ["(subagent not found — no transcript on disk either)"];
  const hasLog = subagentTranscriptExists(subagentId);

  const height = Math.max(6, terminalHeight - 8);
  const bodyHeight = Math.max(1, height - 2);
  const maxScroll = Math.max(0, allLines.length - bodyHeight);
  const clampedScroll = Math.min(Math.max(0, scroll), maxScroll);
  const end = allLines.length - clampedScroll;
  const lines = allLines.slice(Math.max(0, end - bodyHeight), end);

  return (
    <Box flexDirection="column" paddingX={1} height={height}>
      <Box flexDirection="row" justifyContent="space-between">
        <Text color="magenta" bold>
          ╭───[ {fromDisk ? subagentStatusGlyph("persisted") : subagentStatusGlyph(String(instance!.status))} 🤖 SUBAGENT CHAT · {subagentId}
          {fromDisk ? " · from disk" : ` · ${instance!.status}`} ]
        </Text>
        <Text dimColor>
          {clampedScroll > 0 ? `[↑/↓ scroll ${clampedScroll}/${maxScroll}] ` : ""}
          [Esc / Ctrl+G] back
        </Text>
      </Box>
      <Box flexDirection="column" flexGrow={1} overflow="hidden">
        {lines.map((line, index) => (
          <Text key={`${index}-${line.slice(0, 12)}`} wrap="truncate-end">
            {line}
          </Text>
        ))}
      </Box>
      <Text dimColor wrap="truncate-end">
        {hasLog
          ? `📄 log: ${subagentTranscriptPath(subagentId)}`
          : fromDisk
            ? "No transcript on disk — the worker was never persisted."
            : "📄 log pending (written when the worker finishes)"}
      </Text>
    </Box>
  );
});
