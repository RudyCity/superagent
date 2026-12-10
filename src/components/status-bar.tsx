import React, { memo, useSyncExternalStore } from "react";
import { Box, Text } from "ink";
import { SessionSpinner } from "./common/LoadingIndicators.js";
import { FOOTER_PALETTE } from "../utils/tuiPalette.js";
import {
  computeCacheHitRate,
  getPromptCacheSnapshot,
  subscribePromptCache,
} from "../core/telemetry/promptCacheTelemetry.js";

export interface StatusBarProps {
  modelName: string;
  presetName?: string;
  contextPercentage: number;
  tokensUp: number;
  tokensDown: number;
  liveStreamTokens: number;
  activeContextUsage: number;
  contextLimit: number;
  /** True when contextLimit is the compaction working set, not the model window. */
  contextCapActive?: boolean;
  /** Model window, shown next to the working set when a cap is active. */
  modelWindow?: number;
  /** User turns accepted in this session. */
  turnCount: number;
  /** Model steps executed in the current turn. */
  stepCount: number;
  runningTasksCount: number;
  runningSubagentsCount: number;
  gitBranch: string;
  worktreeCount: number;
  lastSpeed: number | null;
  formatCompactNumber: (val: number) => string;
  rmemoryStatus?: "online" | "offline" | "ready" | "disabled";
  activeDevHook?: string | null;
  workspace?: string;
  isProcessing?: boolean;
  activeChainName?: string | null;
  activeChainNodeCount?: number;
  activeLocks?: number;
  yoloMode?: boolean;
  fullYoloMode?: boolean;
  isVisionActive?: boolean;
}

function LoadingIndicator() {
  // Single pulsing [R] mark; one row, so status rows below stay aligned.
  return <SessionSpinner />;
}

export const StatusBar = memo(function StatusBar(props: StatusBarProps) {
  const {
    modelName,
    presetName,
    contextPercentage,
    activeContextUsage,
    contextLimit,
    contextCapActive = false,
    modelWindow,
    tokensUp,
    tokensDown,
    turnCount,
    stepCount,
    runningTasksCount,
    runningSubagentsCount,
    gitBranch,
    formatCompactNumber,
    lastSpeed,
    isProcessing = false,
    rmemoryStatus,
    activeChainName,
    activeChainNodeCount,
    activeLocks,
    yoloMode,
    fullYoloMode,
    isVisionActive,
  } = props;

  // Session prompt-cache accounting lives in core telemetry: only the provider
  // knows how much of the prompt came from cache, and the footer is where the
  // operator reads that ratio next to the session token total.
  const promptCache = useSyncExternalStore(
    subscribePromptCache,
    getPromptCacheSnapshot,
    getPromptCacheSnapshot,
  );
  const sessionTokens = tokensUp + tokensDown;
  const cacheHitRate = computeCacheHitRate(
    tokensUp,
    promptCache.cachedPromptTokens,
    promptCache.cacheReported,
  );
  // A running subagent keeps the footer in its RUNNING state even while the
  // primary agent itself is idle between turns.
  const isRunning = isProcessing || runningSubagentsCount > 0;

  return (
    <Box flexDirection="column" paddingX={1} marginTop={1}>
      {/* Line 1: Environment & Session */}
      <Box flexWrap="nowrap">
        {isRunning ? (
          <LoadingIndicator />
        ) : (
          <Text color="gray" bold>READY</Text>
        )}
        <Text color="gray"> • </Text>
        <Text color={FOOTER_PALETTE.identity} wrap="truncate-end">{modelName}</Text>
        {presetName && (
          <>
            <Text color="gray"> • </Text>
            <Text color="gray">{presetName}</Text>
          </>
        )}
        {gitBranch && (
          <>
            <Text color="gray"> • </Text>
            <Text color="gray">{gitBranch}</Text>
          </>
        )}
        {sessionTokens > 0 && (
          <>
            <Text color="gray"> • </Text>
            <Text color={FOOTER_PALETTE.identity}><Text bold>{formatCompactNumber(sessionTokens)}</Text> tok</Text>
            {cacheHitRate !== null && (
              <Text color={FOOTER_PALETTE.accent} wrap="truncate-end">
                {" "}· Cache hit <Text bold>{Math.round(cacheHitRate * 100)}%</Text>
                {promptCache.cachedPromptTokens > 0 && (
                  <Text color="gray"> ({formatCompactNumber(promptCache.cachedPromptTokens)} cached)</Text>
                )}
              </Text>
            )}
          </>
        )}
        {activeChainName && (
          <>
            <Text color="gray"> • </Text>
            <Text color="gray" wrap="truncate-end">Chain: {activeChainName}{activeChainNodeCount ? ` (${activeChainNodeCount} nodes)` : ""}</Text>
          </>
        )}
        {fullYoloMode ? (
          <>
            <Text color="gray"> • </Text>
            <Text color={FOOTER_PALETTE.danger} bold>YOLO FULL</Text>
          </>
        ) : yoloMode ? (
          <>
            <Text color="gray"> • </Text>
            <Text color={FOOTER_PALETTE.danger} bold>YOLO</Text>
          </>
        ) : null}
      </Box>

      {/* Line 2: Metrics & Context */}
      <Box justifyContent="space-between" marginTop={0} flexWrap="nowrap">
        <Box flexWrap="nowrap" flexShrink={1}>
          <Text color={FOOTER_PALETTE.identity}>Turn: {turnCount}</Text>
          <Text color="gray"> • </Text>
          <Text color={FOOTER_PALETTE.identity}>Step: {stepCount}</Text>
          {activeLocks && activeLocks > 0 ? (
            <>
              <Text color="gray"> • </Text>
              <Text color={FOOTER_PALETTE.accent} bold>{activeLocks}</Text>
            </>
          ) : null}
          <Text color="gray"> • </Text>
          <Text color={runningTasksCount > 0 ? FOOTER_PALETTE.accent : FOOTER_PALETTE.muted} bold={runningTasksCount > 0}>Proc: {runningTasksCount}</Text>
          <Text color="gray"> • </Text>
          <Text color={runningSubagentsCount > 0 ? FOOTER_PALETTE.accent : FOOTER_PALETTE.muted} bold={runningSubagentsCount > 0}>Sub: {runningSubagentsCount}</Text>
          {lastSpeed !== null && (
            <>
              <Text color="gray"> • </Text>
              <Text color={FOOTER_PALETTE.accent} bold>{lastSpeed.toFixed(1)} t/s</Text>
            </>
          )}
          {isVisionActive ? (
            <>
              <Text color="gray"> • </Text>
              <Text color={FOOTER_PALETTE.accent} bold>DETR: ON </Text>
            </>
          ) : null}
          {rmemoryStatus === "online" && (
            <>
              <Text color="gray"> • </Text>
              <Text color={FOOTER_PALETTE.memory} bold>Mem: ON</Text>
            </>
          )}
          {rmemoryStatus === "offline" && (
            <>
              <Text color="gray"> • </Text>
              <Text color={FOOTER_PALETTE.danger} bold>Mem: OFFLINE</Text>
            </>
          )}
          {rmemoryStatus === "ready" && (
            <>
              <Text color="gray"> • </Text>
              <Text color={FOOTER_PALETTE.memory} bold>Mem: READY</Text>
            </>
          )}
          {(rmemoryStatus === "disabled" || !rmemoryStatus) && (
            <>
              <Text color="gray"> • </Text>
              <Text color={FOOTER_PALETTE.muted}>Mem: OFF</Text>
            </>
          )}
        </Box>
        <Box flexShrink={0}>
          <Text color={FOOTER_PALETTE.accent} bold>
            Ctx: {contextPercentage}% ({formatCompactNumber(activeContextUsage)}/{formatCompactNumber(contextLimit)}{contextCapActive ? " cap" : ""}{contextCapActive && modelWindow ? ` · win ${formatCompactNumber(modelWindow)}` : ""})
          </Text>
        </Box>
      </Box>
    </Box>
  );
});
