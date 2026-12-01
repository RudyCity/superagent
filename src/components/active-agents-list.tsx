import React, { memo, useState, useEffect } from "react";
import { Box, Text } from "ink";
import { subagentInstances, backgroundTasks, isTaskInWorkspace } from "../core/tools.js";
import { getSubagentActionStreams } from "../utils/uiHelpers.js";

interface ActiveAgentsListProps {
  focusMode: string;
  runningSubagentsCount: number;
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
  runningSubagentsCount,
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

  useEffect(() => {
    if (runningSubagentsCount === 0) return;
    const timer = setInterval(() => {
      setStreamTick((t) => (t + 1) % 1000);
    }, 2500);
    return () => clearInterval(timer);
  }, [runningSubagentsCount]);

  if (runningSubagentsCount === 0 && runningTasksCount === 0) {
    return null;
  }

  const runningSubagents = Array.from(subagentInstances.values()).filter((s) => s.status === "running");
  const workspacePath = workspace || process.cwd();
  const runningProcs = Array.from(backgroundTasks.entries()).filter(([_, task]) => !task.hasExited && !task.isHidden && isTaskInWorkspace(task.cwd, workspacePath));

  return (
    <Box flexDirection="column" marginBottom={0}>
      {/* === SUBAGENTS === */}
      {runningSubagentsCount > 0 && (() => {
        const totalSubs = runningSubagents.length;
        const isCollapsed = collapsedSections.subagents;
        const isFocused = focusMode === "subagents";
        const collapseIcon = isCollapsed ? "▶" : "▼";
        const headerColor = isFocused ? "gray" : "yellow";
        const branchPrefix = "┌───";

        if (isCollapsed) {
          return (
            <Box flexDirection="column" marginTop={0}>
              <Text color={headerColor} bold>
                {branchPrefix}[ {collapseIcon} 🤖 ACTIVE SUBAGENTS ({totalSubs}) ] <Text dimColor italic>click to expand</Text>
              </Text>
            </Box>
          );
        }

        const hasScroll = totalSubs > maxSubagentsVisible;
        const scrollIndicator = hasScroll
          ? ` [Scroll: ${subagentsScrollOffset + 1}-${Math.min(totalSubs, subagentsScrollOffset + maxSubagentsVisible)}/${totalSubs}]`
          : "";
        const helpText = isFocused ? " [↑/▼ Select │ Enter Open │ Esc Exit]" : "";
        const visibleSubs = runningSubagents.slice(subagentsScrollOffset, subagentsScrollOffset + maxSubagentsVisible);
        return (
          <Box flexDirection="column" marginTop={0}>
            <Text color={headerColor} bold>
              {branchPrefix}[ {collapseIcon} 🤖 ACTIVE SUBAGENTS ]{scrollIndicator}{helpText} <Text dimColor italic>click header to collapse</Text>
            </Text>
            {visibleSubs.map((inst, index) => {
              const isLast = index === visibleSubs.length - 1;
              const absIndex = subagentsScrollOffset + index;
              const isSelected = isFocused && absIndex === subagentsSelectedIndex;
              const branchChar = isLast ? "└──" : "├──";
              const cursor = isSelected ? "▶ " : "  ";
              const streams = getSubagentActionStreams(inst.logs, inst.prompt);
              const currentAction = streams[streamTick % streams.length];
              return (
                <Text key={inst.id} color={isSelected ? "white" : "yellow"} wrap="truncate">
                  │  {branchChar} {cursor}{inst.id} | Type: {inst.typeName} | Role: {inst.role} ({inst.status}) | Action: <Text italic color="white">{currentAction}</Text>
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
        const isFirstHeader = runningSubagentsCount === 0;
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
