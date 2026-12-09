/**
 * MessageSubmitDialog — shown when the user submits a message while the agent
 * is still running.
 *
 * v2 design goals:
 *  - Compact: ~14 rows, so the chat stays readable on a 30-row terminal.
 *  - Risk-aware: "Insert" aborts the live run, so it needs a second Enter.
 *  - Contextual: shows what is running and for how long.
 *  - No nested borders: the preview is a gutter, not a box.
 *
 * Keyboard:
 *   Up/Left    - previous option
 *   Down/Right - next option
 *   1/2/3      - direct choice
 *   Enter      - confirm (twice for Insert)
 *   Esc        - back (also cancels a pending Insert confirmation)
 */

import React, { useEffect, useRef, useState } from "react";
import { Box, Text, useInput } from "ink";

export type MessageSubmitChoice = "queue" | "insert" | "back";

interface MessageSubmitDialogProps {
  messagePreview: string;
  attachmentCount: number;
  queuedCount: number;
  /** Tool currently executing, if any (falls back to "thinking"). */
  activeToolName?: string;
  /** Epoch ms when the current run/tool started, used for the elapsed clock. */
  startedAt?: number | null;
  onChoose: (choice: MessageSubmitChoice) => void;
}

const OPTIONS: Array<{
  id: MessageSubmitChoice;
  label: string;
  hint: string;
  danger: boolean;
}> = [
  { id: "queue", label: "Queue", hint: "after this run", danger: false },
  { id: "insert", label: "Insert", hint: "abort & send", danger: true },
  { id: "back", label: "Back", hint: "edit again", danger: false },
];

const PREVIEW_LINES = 2;
const PREVIEW_WIDTH = 56;

function formatElapsed(ms?: number): string {
  if (ms === undefined || ms < 0) return "";
  const total = Math.floor(ms / 1000);
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

function buildPreview(
  text: string,
  attachmentCount: number,
): { lines: string[]; more: number } {
  const all = text.replace(/\r\n/g, "\n").split("\n");
  const lines = all
    .slice(0, PREVIEW_LINES)
    .map((line) =>
      line.length > PREVIEW_WIDTH
        ? `${line.slice(0, PREVIEW_WIDTH - 1)}…`
        : line,
    );
  const more = all.length > PREVIEW_LINES ? all.length - PREVIEW_LINES : 0;
  if (attachmentCount > 0) {
    const noun = attachmentCount === 1 ? "attachment" : "attachments";
    lines.push(`[${attachmentCount} ${noun}]`);
  }
  return { lines, more };
}

export function MessageSubmitDialog({
  messagePreview,
  attachmentCount,
  queuedCount,
  activeToolName,
  startedAt,
  onChoose,
}: MessageSubmitDialogProps) {
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [confirmInsert, setConfirmInsert] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const handlerRef = useRef<(input: string, key: any) => void>();
  const onChooseRef = useRef(onChoose);
  onChooseRef.current = onChoose;

  // Keep the elapsed clock live without depending on parent re-renders.
  useEffect(() => {
    if (!startedAt) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [startedAt]);

  const choose = (choice: MessageSubmitChoice) => {
    // Keep the highlight in sync when a number shortcut is used, so the
    // confirmation prompt and the selected row never disagree.
    const index = OPTIONS.findIndex((opt) => opt.id === choice);
    if (index >= 0) setSelectedIndex(index);

    // Insert kills the live run: require a second Enter.
    if (choice === "insert" && !confirmInsert) {
      setConfirmInsert(true);
      return;
    }
    onChooseRef.current(choice);
  };

  const move = (delta: number) => {
    setConfirmInsert(false);
    setSelectedIndex((idx) => (idx + delta + OPTIONS.length) % OPTIONS.length);
  };

  handlerRef.current = (input, key) => {
    if (key.upArrow || key.leftArrow) return move(-1);
    if (key.downArrow || key.rightArrow) return move(1);
    if (key.escape) {
      if (confirmInsert) {
        setConfirmInsert(false);
        return;
      }
      onChooseRef.current("back");
      return;
    }
    if (key.return) return choose(OPTIONS[selectedIndex].id);
    if (input === "1") return choose("queue");
    if (input === "2") return choose("insert");
    if (input === "3") return choose("back");
  };

  useInput((input, key) => {
    handlerRef.current?.(input, key);
  });

  const status = [
    activeToolName || "thinking",
    formatElapsed(startedAt ? now - startedAt : undefined),
    queuedCount > 0 ? `${queuedCount} queued` : "",
  ]
    .filter(Boolean)
    .join(" · ");

  const preview = buildPreview(messagePreview, attachmentCount);

  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor={confirmInsert ? "red" : "yellow"}
      paddingX={1}
      marginY={1}
    >
      <Text bold color={confirmInsert ? "red" : "yellow"}>
        {`⏸  Run in progress — ${status}`}
      </Text>

      <Box flexDirection="column" marginTop={1}>
        {OPTIONS.map((opt, idx) => {
          const isSelected = idx === selectedIndex;
          const color = isSelected ? (opt.danger ? "red" : "cyan") : "gray";
          return (
            <Box key={opt.id}>
              <Text color={color} bold={isSelected}>
                {`${isSelected ? "❯" : " "} ${idx + 1} ${opt.label.padEnd(7)}`}
              </Text>
              <Text color="gray" dimColor>
                {opt.danger ? `⚡ ${opt.hint}` : opt.hint}
              </Text>
            </Box>
          );
        })}
      </Box>

      {confirmInsert ? (
        <Box marginTop={1}>
          <Text color="red">
            ⚠ Aborts the current run. Enter again to confirm · Esc to cancel.
          </Text>
        </Box>
      ) : null}

      <Box flexDirection="column" marginTop={1}>
        {preview.lines.map((line, i) => (
          <Box key={i}>
            <Text color="gray" dimColor>
              {"▎ "}
            </Text>
            <Text wrap="truncate-end">{line || " "}</Text>
          </Box>
        ))}
        {preview.more > 0 ? (
          <Box>
            <Text color="gray" dimColor>
              {"▎ "}
            </Text>
            <Text color="gray" dimColor>
              {`… ${preview.more} more line${preview.more > 1 ? "s" : ""}`}
            </Text>
          </Box>
        ) : null}
      </Box>

      <Box marginTop={1}>
        <Text color="gray" dimColor>
          [↑/↓] move  [1/2/3] shortcut  [Enter] confirm  [Esc] back
        </Text>
      </Box>
    </Box>
  );
}
