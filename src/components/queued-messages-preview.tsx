/**
 * QueuedMessagesPreview — persistent above-input strip showing the messages
 * waiting in the agent's pending queue (chosen via the submit dialog's
 * "Queue" / "Insert" actions) while the current run finishes.
 *
 * Before this strip existed, choosing Queue closed the dialog and the only
 * trace of the queued message was a system line in the transcript; the
 * queued content itself had no visible preview until the run drained.
 *
 * The queue content is read at render time from the agent object (same
 * pattern as the dialog's queuedCount): queueing triggers an immediate
 * re-render via the system line, and streaming/tool updates keep the strip
 * fresh while the queue drains.
 */

import React from "react";
import { Box, Text } from "ink";

const MAX_SHOWN = 3;
const MAX_LINE_CHARS = 100;

/** Plain-text preview for one queued item (`string | MessageContent`). */
export function queuedMessagePreviewText(item: unknown): string {
  if (typeof item === "string") return item;
  if (Array.isArray(item)) {
    const texts: string[] = [];
    let images = 0;
    for (const part of item) {
      if (!part || typeof part !== "object") continue;
      const record = part as { type?: unknown; text?: unknown };
      if (record.type === "text" && typeof record.text === "string") {
        texts.push(record.text);
      } else if (record.type === "image") {
        images += 1;
      }
    }
    const base = texts.join(" ").trim();
    if (images > 0) {
      return base ? `${base} 📎×${images}` : `[${images} image${images > 1 ? "s" : ""}]`;
    }
    return base || "[multimodal message]";
  }
  return "[multimodal message]";
}

function truncatePreviewLine(text: string): string {
  const all = text.replace(/\r\n/g, "\n").split("\n");
  const first = all[0] ?? "";
  const clipped = first.length > MAX_LINE_CHARS ? `${first.slice(0, MAX_LINE_CHARS - 1)}…` : first;
  return all.length > 1 ? `${clipped} …` : clipped;
}

export function QueuedMessagesPreview({ queued }: { queued: unknown[] }) {
  if (!queued || queued.length === 0) return null;
  const shown = queued.slice(0, MAX_SHOWN);
  return (
    <Box flexDirection="column" marginBottom={1}>
      {shown.map((item, index) => (
        <Text key={index} color="yellow" dimColor wrap="truncate-end">
          {`⏳ Queued: ${truncatePreviewLine(queuedMessagePreviewText(item))}`}
        </Text>
      ))}
      {queued.length > MAX_SHOWN ? (
        <Text color="yellow" dimColor>
          {`… +${queued.length - MAX_SHOWN} more queued`}
        </Text>
      ) : null}
    </Box>
  );
}
