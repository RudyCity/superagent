import React, { useState, useEffect, useReducer } from "react";
import { Text, Box } from "ink";
import { buildThinkingFrame, THINKING_TICK_MS, thinkingFrameAt } from "./thinking-word.js";

const rPulseColors = ["cyan", "cyanBright", "yellow", "white", "magenta", "yellow"];

export function ThinkingWord({ brightColor = "cyanBright" }: { brightColor?: string } = {}) {
  const [, repaint] = useReducer((count: number) => count + 1, 0);

  useEffect(() => {
    const interval = setInterval(repaint, THINKING_TICK_MS);
    return () => clearInterval(interval);
  }, []);

  // The phase comes from the clock, so a remount resumes mid-animation instead
  // of restarting at frame 0 (chat-area rebuilds row keys while reasoning streams).
  const cells = buildThinkingFrame(thinkingFrameAt(Date.now()));

  return (
    <Text wrap="truncate-end">
      {cells.map((cell, index) => (
        <Text key={index} bold={cell.bright} color={cell.bright ? brightColor : "gray"} dimColor={!cell.bright}>
          {cell.char}
        </Text>
      ))}
    </Text>
  );
}

export function LoadingIndicator({ text }: { text?: string } = {}) {
  const [tick, setTick] = useState(0);

  useEffect(() => {
    if (text) return;
    const interval = setInterval(() => {
      // Only the [R] pulse ticks here; the animated word takes its phase from the clock.
      setTick((prev) => (prev + 1) % 6);
    }, THINKING_TICK_MS);
    return () => clearInterval(interval);
  }, [text]);

  const frame = tick % 6;
  const rColor = rPulseColors[frame % rPulseColors.length];

  if (text) {
    return (
      <Text color="yellow">
        <Text bold color={rColor}>[R]</Text>
        <Text color="gray"> {text}</Text>
      </Text>
    );
  }

  return (
    <Text wrap="truncate-end">
      <Text bold color={rColor}>[R]</Text>
      <Text color="gray"> </Text>
      <ThinkingWord brightColor={rColor} />
    </Text>
  );
}

export function ToolLoadingIndicator({
  toolName,
  toolDesc,
  elapsedSeconds,
}: {
  toolName?: string;
  toolDesc?: string;
  elapsedSeconds?: number;
} = {}) {
  const [frame, setFrame] = useState(0);
  const [localElapsed, setLocalElapsed] = useState(0);

  useEffect(() => {
    const interval = setInterval(() => {
      setFrame((prev) => (prev + 1) % 6);
    }, 240);
    return () => clearInterval(interval);
  }, []);

  useEffect(() => {
    if (elapsedSeconds !== undefined) return;
    const interval = setInterval(() => {
      setLocalElapsed((prev) => prev + 1);
    }, 1000);
    return () => clearInterval(interval);
  }, [elapsedSeconds]);

  const currentElapsed = elapsedSeconds !== undefined ? elapsedSeconds : localElapsed;
  const rColor = rPulseColors[frame % rPulseColors.length];

  let displayMsg = "Executing system call...";
  if (toolName) {
    if (toolName === "command" || toolName === "bash" || toolName === "run_command" || toolName === "run_background_process") {
      let cleanDesc = toolDesc ? toolDesc.replace(/\r?\n/g, " ").trim() : "";
      if (cleanDesc.startsWith("Running command: ")) {
        cleanDesc = cleanDesc.slice(17).trim();
      } else if (cleanDesc.startsWith("Starting background process: ")) {
        cleanDesc = cleanDesc.slice(29).trim();
      }
      displayMsg = cleanDesc ? `Running: ${cleanDesc}` : `Running ${toolName}...`;
    } else if (toolName === "cli_bridge") {
      let action = "delegate";
      let cliName = "CLI";
      let summary = "";
      if (toolDesc) {
        try {
          const match = toolDesc.match(/parameters\s+(\{.*\})/s);
          if (match) {
            const parsed = JSON.parse(match[1]);
            action = parsed.action || action;
            cliName = parsed.cli ? String(parsed.cli).toUpperCase() : cliName;
            summary = parsed.prompt || parsed.message || parsed.initialMessage || parsed.sessionId || "";
            summary = summary.replace(/\r?\n/g, " ").trim();
          }
        } catch {}
      }
      if (action === "delegate") {
        displayMsg = summary ? `Delegating to ${cliName}: ${summary}` : `Delegating task to ${cliName}...`;
      } else if (action === "session.create") {
        displayMsg = `Starting ${cliName} session${summary ? ` (${summary})` : "..."}`;
      } else if (action === "session.send") {
        displayMsg = summary ? `Sending to ${cliName}: ${summary}` : `Sending to ${cliName}...`;
      } else {
        displayMsg = `CLI Bridge [${action}]: ${cliName}`;
      }
    } else {
      displayMsg = `Invoking tool: ${toolName}`;
      if (toolDesc) {
        const cleanDesc = toolDesc.replace(/\r?\n/g, " ").trim();
        displayMsg += ` (${cleanDesc})`;
      }
    }
  }

  const elapsedSuffix = currentElapsed > 0 ? ` (${currentElapsed}s)` : "";
  const maxLen = 80 - elapsedSuffix.length;
  if (displayMsg.length > maxLen) {
    displayMsg = displayMsg.substring(0, maxLen - 3) + "...";
  }

  return (
    <Text color="yellow">
      <Text bold color={rColor}>[R]</Text>
      <Text color="gray"> {displayMsg}</Text>
      {elapsedSuffix ? <Text color="gray" dimColor>{elapsedSuffix}</Text> : null}
    </Text>
  );
}

export function ProcessingIndicator({ scrollOffset }: { scrollOffset: number }) {
  const [frame, setFrame] = useState(0);

  useEffect(() => {
    const interval = setInterval(() => {
      setFrame((prev) => (prev + 1) % 6);
    }, 240);
    return () => clearInterval(interval);
  }, []);

  const rColor = rPulseColors[frame % rPulseColors.length];

  return (
    <Box flexDirection="row">
      <Text bold color={rColor}>[R]</Text>
      <Text dimColor> (Ctrl+C to abort)</Text>
      {scrollOffset > 0 && (
        <Text color="yellow" bold>
          [New outputs streaming at bottom]
        </Text>
      )}
    </Box>
  );
}

export function ThinkingSpinner({ type = "orchestrating" }: { type?: "orchestrating" | "processing" }) {
  const [frame, setFrame] = useState(0);

  useEffect(() => {
    const timer = setInterval(() => {
      setFrame((prev) => (prev + 1) % 6);
    }, 240);
    return () => clearInterval(timer);
  }, []);

  const label = type === "orchestrating" ? "ORCHESTRATING" : "PROCESSING";
  const rColor = rPulseColors[frame % rPulseColors.length];

  return (
    <Text color="yellow" bold>
      <Text color={rColor}>[R]</Text> {label}{" "}
    </Text>
  );
}

export function ActiveStatusBadge() {
  const [activeBlink, setActiveBlink] = useState(true);
  useEffect(() => {
    const timer = setInterval(() => {
      setActiveBlink((prev) => !prev);
    }, 600);
    return () => clearInterval(timer);
  }, []);

  return activeBlink ? (
    <Text color="black" backgroundColor="yellow" bold>● ACTIVE R</Text>
  ) : (
    <Text color="yellow" bold>  ACTIVE R</Text>
  );
}

export function BlinkingCursor() {
  const [activeBlink, setActiveBlink] = useState(true);
  useEffect(() => {
    const timer = setInterval(() => {
      setActiveBlink((prev) => !prev);
    }, 600);
    return () => clearInterval(timer);
  }, []);

  return <Text color="green" bold>{activeBlink ? "█" : " "}</Text>;
}

const BRAILLE_SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

export function SessionSpinner() {
  // Footer processing mark: a 1-char braille spinner beside a static RUNNING
  // label (same frames/tick as WizardSpinner). No blink: the word never
  // disappears and the mark only rotates in place, so the footer stays
  // readable at a glance and the model name after it keeps a fixed column.
  // Colour stays the footer's uniform gray.
  const [frame, setFrame] = useState(0);

  useEffect(() => {
    const timer = setInterval(
      () => setFrame((prev) => (prev + 1) % BRAILLE_SPINNER_FRAMES.length),
      80
    );
    return () => clearInterval(timer);
  }, []);

  return (
    <Text color="gray" bold>
      {BRAILLE_SPINNER_FRAMES[frame]} RUNNING
    </Text>
  );
}
