import React, { memo } from "react";
import { Box, Text } from "ink";
import { subagentInstances } from "../core/tools/state.js";
import { resolveSubagentChat } from "../core/tools/subagentChat.js";
import { buildSubagentTranscript } from "../utils/subagentTranscript.js";
import { subagentStatusGlyph } from "../utils/subagentRows.js";
import {
  readPersistedSubagentTranscript,
  subagentTranscriptExists,
  subagentTranscriptPath,
} from "../utils/subagentTranscriptFile.js";

/**
 * Subagent chat view — one worker's conversation, in place of the main chat.
 *
 * The pane is a chat, not a dead log: the main input stays at the bottom and
 * sends to this worker (see `sendSubagentChatMessage`), so a live worker can be
 * asked a follow-up and a finished worker is revived from its own history file
 * through the same `send_message` contract the primary agent uses.
 *
 * Source of truth is the in-memory instance while it exists; once the worker is
 * gone (killed, or the CLI restarted) the persisted `<id>.log` is rendered
 * instead, and the pane drops to read-only because the parent, toolset and
 * scope that shaped the worker no longer exist in this process.
 *
 * Navigation: row list above the input (Up/Down, Enter; or click a row) opens a
 * worker; Esc / Ctrl+G returns to the main chat, Up/Down scrolls.
 */

export { buildSubagentTranscript } from "../utils/subagentTranscript.js";

interface SubagentChatViewProps {
  subagentId: string;
  terminalHeight: number;
  /** Lines scrolled up from the tail; 0 follows the newest output. */
  scroll?: number;
  /** True while a message is being delivered to this worker. */
  busy?: boolean;
  /** Refusal or failure shown under the transcript instead of the log path. */
  notice?: string | null;
}

export const SubagentChatView = memo(function SubagentChatView({
  subagentId,
  terminalHeight,
  scroll = 0,
  busy = false,
  notice = null,
}: SubagentChatViewProps) {
  const instance = subagentInstances.get(subagentId);
  const fromDisk = !instance;
  const availability = resolveSubagentChat(subagentId);
  const readOnly = availability.mode === "readonly";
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

  const mode = busy || availability.mode === "busy"
    ? "⏳ working"
    : readOnly
      ? "🔒 read-only"
      : "💬 chat";

  return (
    <Box flexDirection="column" paddingX={1} height={height}>
      <Box flexDirection="row" justifyContent="space-between">
        <Text color="magenta" bold>
          ───[ {fromDisk ? subagentStatusGlyph("persisted") : subagentStatusGlyph(String(instance!.status))} 🤖 SUBAGENT CHAT · {subagentId}
          {fromDisk ? " · from disk" : ` · ${instance!.status}`} · {mode} ]
        </Text>
        <Text dimColor>
          {clampedScroll > 0 ? `[↑/↓ scroll ${clampedScroll}/${maxScroll}] ` : ""}
          {availability.ok ? "[Enter send · Esc] back" : "[Esc] back"}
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
        {notice
          ? `⚠️  ${notice}`
          : !availability.ok
            ? availability.reason || "This worker cannot accept a message."
            : hasLog
              ? `📄 log: ${subagentTranscriptPath(subagentId)}`
              : "📄 transcript will be written when this worker finishes"}
      </Text>
    </Box>
  );
});
