import React, { memo, useState, useEffect } from "react";
import { Box, Text } from "ink";
import { subagentInstances, backgroundTasks, isTaskInWorkspace } from "../core/tools/state.js";
import { getSubagentActionStreams } from "../utils/uiHelpers.js";
import { collectSubagentRows } from "../utils/subagentRows.js";

interface ActiveAgentsListProps {
  focusMode: string;
  /** Total subagent rows (finished workers stay listed so they can be read). */
  subagentRowsCount: number;
  /** Transcripts found on disk that are no longer in memory. */
  persistedTranscripts?: import("../utils/subagentRows.js").PersistedRowInput[];
  runningTasksCount: number;
  subagentsScrollOffset: number;
  subagentsSelectedIndex?: number;
  procsScrollOffset: number;
  maxSubagentsVisible: number;
  maxProcsVisible: number;
  collapsedSections: { subagents: boolean; procs: boolean };
  workspace?: string;
  procsSelectedIndex?: number;
}

export const ActiveAgentsList = memo(function ActiveAgentsList({
  focusMode,
  subagentRowsCount,
  persistedTranscripts = [],
  runningTasksCount,
  subagentsScrollOffset,
  subagentsSelectedIndex = 0,
  procsScrollOffset,
  maxSubagentsVisible,
  maxProcsVisible,
  collapsedSections,
  workspace,
  procsSelectedIndex,
}: ActiveAgentsListProps) {
  const [streamTick, setStreamTick] = useState(0);

  const subagentRows = collectSubagentRows(subagentInstances.entries(), persistedTranscripts);
  // Finished workers only ever show "(idle)"; ticking for them repaints the same
  // rows forever. Keep the action-cycle timer alive only while a worker runs.
  const hasActiveRow = subagentRows.some((row) => row.isActive);

  useEffect(() => {
    if (!hasActiveRow) return;
    const timer = setInterval(() => {
      setStreamTick((t) => (t + 1) % 1000);
    }, 2500);
    return () => clearInterval(timer);
  }, [hasActiveRow]);

  if (subagentRowsCount === 0 && runningTasksCount === 0) {
    return null;
  }

  const workspacePath = workspace || process.cwd();
  const runningProcs = Array.from(backgroundTasks.entries()).filter(([_, task]) => !task.hasExited && !task.isHidden && isTaskInWorkspace(task.cwd, workspacePath));

  return (
    <Box flexDirection="column" marginBottom={0}>
      {/* === SUBAGENTS === */}
      {subagentRowsCount > 0 && (() => {
        const totalSubs = subagentRows.length;
        const isCollapsed = collapsedSections.subagents;
        const isFocused = focusMode === "subagents";
        const collapseIcon = isCollapsed ? "▶" : "▼";
        const headerColor = isFocused ? "gray" : "yellow";
        const branchPrefix = "┌───";

        if (isCollapsed) {
          return (
            <Box flexDirection="column" marginTop={0}>
              <Text color={headerColor} bold>
                {branchPrefix}[ {collapseIcon} 🤖 SUBAGENTS ({totalSubs}) ] <Text dimColor italic>click to expand</Text>
              </Text>
            </Box>
          );
        }

        const hasScroll = totalSubs > maxSubagentsVisible;
        const scrollIndicator = hasScroll
          ? ` [Scroll: ${subagentsScrollOffset + 1}-${Math.min(totalSubs, subagentsScrollOffset + maxSubagentsVisible)}/${totalSubs}]`
          : "";
        const helpText = isFocused ? " [Ctrl+G/↑/↓ Select │ Enter Open │ Esc Exit]" : " [Ctrl+G Select]";
        const visibleSubs = subagentRows.slice(subagentsScrollOffset, subagentsScrollOffset + maxSubagentsVisible);
        return (
          <Box flexDirection="column" marginTop={0}>
            <Text color={headerColor} bold>
              {branchPrefix}[ {collapseIcon} 🤖 SUBAGENTS ]{scrollIndicator}{helpText} <Text dimColor italic>click header to collapse</Text>
            </Text>
            {visibleSubs.map((row, index) => {
              const isLast = index === visibleSubs.length - 1;
              const absIndex = subagentsScrollOffset + index;
              const isSelected = isFocused && absIndex === subagentsSelectedIndex;
              const branchChar = isLast ? "└──" : "├──";
              const cursor = isSelected ? "▶ " : "  ";
              const inst = subagentInstances.get(row.id);
              const streams = row.isActive && inst
                ? getSubagentActionStreams(inst.logs, inst.prompt)
                : ["(idle)"];
              const currentAction = streams[streamTick % streams.length];
              return (
                <Text key={row.id} color={isSelected ? "white" : row.isActive ? "yellow" : "gray"} wrap="truncate">
                  │  {branchChar} {cursor}{row.hasLog ? "📄 " : ""}{row.glyph} {row.id} | {row.typeName} | {row.role} ({row.statusLabel}) | {currentAction}
                </Text>
              );
            })}
          </Box>
        );
      })()}

      {/* === PROCESSES === */}
      {runningTasksCount > 0 && (() => {
        const totalProcs = runningProcs.length;
        const isCollapsed = collapsedSections.procs;
        const isFocused = focusMode === "procs";
        const collapseIcon = isCollapsed ? "▶" : "▼";
        const headerColor = isFocused ? "gray" : "cyan";
        const isFirstHeader = subagentRowsCount === 0;
        const branchPrefix = isFirstHeader ? "┌───" : "├───";

        if (isCollapsed) {
          return (
            <Box flexDirection="column" marginTop={0}>
              <Text color={headerColor} bold>
                {branchPrefix}[ {collapseIcon} ⚙️ ACTIVE PROCESSES ({totalProcs}) ] <Text dimColor italic>click to expand</Text>
              </Text>
            </Box>
          );
        }

        const hasScroll = totalProcs > maxProcsVisible;
        const scrollIndicator = hasScroll
          ? ` [Scroll: ${procsScrollOffset + 1}-${Math.min(totalProcs, procsScrollOffset + maxProcsVisible)}/${totalProcs}]`
          : "";
        const helpText = isFocused ? " [↑/▼ Scroll │ Esc Exit]" : "";
        const visibleProcs = runningProcs.slice(procsScrollOffset, procsScrollOffset + maxProcsVisible);
        return (
          <Box flexDirection="column" marginTop={0}>
            <Text color={headerColor} bold>
              {branchPrefix}[ {collapseIcon} ⚙️ ACTIVE PROCESSES ]{scrollIndicator}{helpText} <Text dimColor italic>click header to collapse</Text>
            </Text>
            {visibleProcs.map(([id, task], index) => {
              const absIndex = procsScrollOffset + index;
              const isSelected = isFocused && absIndex === procsSelectedIndex;
              const prefix = isSelected ? "├─── ▶" : "├───  ";
              const textColor = isSelected ? "white" : "cyan";
              return (
                <Text key={id} color={textColor}>
                  {prefix} [{id}] Command: {task.command}
                </Text>
              );
            })}
          </Box>
        );
      })()}
    </Box>
  );
});
