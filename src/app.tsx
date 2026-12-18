import React, { useState, useCallback, useRef, useEffect, useMemo, Suspense } from "react";
import { Box, Text, useApp } from "ink";
import ChatTextInput, { ChatTextInputRef } from "./components/ChatTextInput.js";
import type { Agent, AgentEvent, PermissionHandler, QuestionHandler, QuestionItem } from "./core/agent.js";
import type { ToolCall } from "./core/conversation.js";
import { getContextWindowLimit, getInstalledSkills, getConfiguredProviders, switchActiveProvider, fetchAndCacheModels, getRootConfigDir, getEffectiveMasterModel, getSettings, getModelPresets, getActivePreset, setActivePreset, getSessionPresetRevision, getTrustedDirectories } from "./core/config.js";
import { type MessageContent, contentToString } from "./core/conversation.js";
import ImageAttachmentBar from "./components/ImageAttachmentBar.js";
import {
  readImageFromPath,
  readImageFromClipboard,
  readClipboardText,
  isImageFilePath,
  attachmentToImagePart,
  formatFileSize,
  type ImageAttachment,
} from "./utils/imageUtils.js";
import fs from "fs/promises";
import fsSync from "fs";
import { handleSlashCommand, getDefaultModel } from "./core/slash-commands.js";
import { registry } from "./core/commands/index.js";
import { createCheckpoint, terminateActiveTasksAndSubagents } from "./core/checkpoints.js";
import { getToolDescription, isYoloMode, isFullYoloMode, isToolCallWithinYoloScope } from "./core/permissions.js";
import path from "path";
import { backgroundTasks, subagentInstances, subscribeToTasks, subscribeToSubagents, subscribeToSchedules, subscribeToActiveOutput, registerQuestionHandler, notifyTasksChanged, setActiveDevHookGlobal, isTaskInWorkspace, clearActiveToolOutput, appendActiveToolOutput } from "./core/tools/state.js";
import { cancelAllSubagents } from "./core/tools/subagentCancel.js";
import { ProcessingIndicator } from "./components/common/LoadingIndicators.js";
import { ActiveAgentsList } from "./components/active-agents-list.js";
// Subagent chat view only renders when inspecting a worker; defer its graph.
const SubagentChatView = React.lazy(() =>
  import("./components/subagent-chat-view.js").then((m) => ({ default: m.SubagentChatView }))
);
import { HistoryPanel } from "./components/history-panel.js";
import { execa } from "execa";
import { resolveCarriageReturns, formatArgs, formatCompactNumber, filterSuggestions, getInsertion, getPasteSplit, stripSgrMouseSequences, updatePasteState, getActiveCommandContext, isRetryStatusBanner, stripTrailingRetryStatusLines, applyRetryCountdownTick } from "./utils/text.js";
import { createIncrementalStreamCleaner } from "./utils/streamText.js";
import { reconstructChatLines } from "./utils/uiHelpers.js";
import { listPersistedSubagentTranscripts } from "./utils/subagentTranscriptFile.js";
import { sendSubagentChatMessage, resolveSubagentChat } from "./core/tools/subagentChat.js";
import { tryStatSync } from "./core/tools/helpers.js";
import { getTruncatedAssistantIndexes } from "./utils/responseScroll.js";
import { wrapTextForDisplay } from "./utils/responseScroll.js";
import type { ChatLine } from "./core/slash-commands.js";
import { getActiveChainId, getWorkspaceChain } from "./core/workspace/WorkspaceChainConfig.js";
import { lockEventEmitter, getLockStats } from "./core/storage/sharedMemory.js";
import { PROVIDER_TEMPLATE_LABELS } from "./core/loginWizardLogic.js";
import { isMuseRunnerActive } from "./core/remoteAgent/config.js";
import { isMuseWatcherActive } from "./core/remoteAgent/museWatcher.js";
import { getDashboardSuggestions } from "./utils/dashboardSuggestions.js";
import { describeCliStdin, ensureCliStdinFlowing } from "./utils/cliStdin.js";
import { logCli, logInput, logDispatch, logHang } from "./core/utils/unifiedLogger.js";

// Hook & Component Baru
import { StatusBar } from "./components/status-bar.js";
import { resolveContextUsage } from "./core/context/footerContextUsage.js";
// Wizard panels (login/model/permission/question dialogs) only render in
// specific flows; defer their module graph until first use instead of paying
// for it in every terminal at startup.
const WizardPanels = React.lazy(() =>
  import("./components/wizard-panels.js").then((m) => ({ default: m.WizardPanels }))
);
import type { MessageSubmitChoice } from "./components/message-submit-dialog.js";

// Submit-while-processing dialog only renders on that specific interaction.
const MessageSubmitDialog = React.lazy(() =>
  import("./components/message-submit-dialog.js").then((m) => ({ default: m.MessageSubmitDialog }))
);
import { QueuedMessagesPreview } from "./components/queued-messages-preview.js";
import type { TunnelMenuChoice } from "./components/tunnel-menu-dialog.js";

// ESC tunnel menu only renders while a tunnel is active.
const TunnelMenuDialog = React.lazy(() =>
  import("./components/tunnel-menu-dialog.js").then((m) => ({ default: m.TunnelMenuDialog }))
);
import { ChatArea, computeWrappedLines } from "./components/chat-area.js";
import { WizardHeaderRowsContext } from "./components/wizardHeaderContext.js";
import { useWizardSubmit } from "./hooks/useWizardSubmit.js";
import { useKeyboardHandler } from "./hooks/useKeyboardHandler.js";
import { useMouseScroll, type SectionBoundary, type ChatLinePosition } from "./hooks/useMouseScroll.js";
import { useVisionStatus } from "./hooks/useVisionStatus.js";

export { stripSgrMouseSequences } from "./utils/text.js";

/** Cheap size signal for memoizing token recounts: measures only the last message content. */
function lastContentLength(m?: { content?: unknown }): number {
  if (!m) return 0;
  const c = m.content as any;
  if (typeof c === "string") return c.length;
  if (Array.isArray(c)) {
    const lastPart = c[c.length - 1];
    if (!lastPart) return 0;
    if (lastPart.type === "text") return typeof lastPart.text === "string" ? lastPart.text.length : 0;
    if (lastPart.type === "image") return typeof lastPart.image === "string" ? lastPart.image.length : 0;
    return 0;
  }
  return 0;
}

/**
 * FNV-1a (32-bit) string hash. Fast, no dependencies, deterministic.
 * Used for content-aware memoization key so mid-history edits (e.g. tool
 * result updates) trigger token recount, not just last-message changes.
 */
function fnv1a(str: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36);
}

/**
 * Content-aware recount key.
 *
 * Previous version only checked `messages.length` + `lastContentLength(last)`.
 * That misses mid-history mutations: a tool result update, an in-place edit
 * to an earlier assistant message, or a re-issued system prompt would all
 * leave the Ctx:% bar stale until the *next* user turn.
 *
 * Now we hash a compact fingerprint of every message's content length + role
 * + first/last character sample. FNV-1a over this fingerprint stays cheap
 * (O(total chars)) but is collision-resistant enough for memo invalidation.
 */
function getContextRecountKey(messages: { role?: string; content?: unknown; toolCalls?: unknown[]; toolResults?: unknown[] }[]): string {
  if (messages.length === 0) return "0:";
  let totalLen = 0;
  const samples: string[] = [];
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    const len = lastContentLength(m);
    totalLen += len;
    const role = m.role || "?";
    // Sample first 8 chars and last 8 chars of content to detect in-place edits
    const c = m.content as any;
    let textSample = "";
    if (typeof c === "string") {
      textSample = c.length > 16 ? c.slice(0, 8) + c.slice(-8) : c;
    } else if (Array.isArray(c) && c.length > 0) {
      const first = c[0];
      if (first?.type === "text") textSample = first.text?.slice(0, 16) || "";
    }
    // Include tool call/result counts to detect tool-related changes
    const tcCount = Array.isArray(m.toolCalls) ? m.toolCalls.length : 0;
    const trCount = Array.isArray(m.toolResults) ? m.toolResults.length : 0;
    samples.push(`${role}:${len}:${tcCount}:${trCount}:${textSample}`);
  }
  return `${messages.length}:${totalLen}:${fnv1a(samples.join("|"))}`;
}

function getWizardBorderColor(activeWizard: any): "yellow" | "cyan" | "blue" | "gray" | "red" {
  if (!activeWizard) return "cyan";
  switch (activeWizard.type) {
    case "permission":
    case "goal":
      return "yellow";
    case "question":
    case "skills":
      return "cyan";
    case "resume":
      return "blue";
    case "checkpoint":
      return activeWizard.step === 2 ? "yellow" : "gray";
    case "login":
      return activeWizard.step === 13 ? "blue" : "cyan";
    case "model":
      return activeWizard.step === 41 ? "red" : "cyan";
    default:
      return "cyan";
  }
}

function cleanXmlForDisplay(text: string): string {
  let cleaned = text;

  // 1. Remove closed tool calls
  cleaned = cleaned.replace(/<function_calls\s*>[\s\S]*?<\/function_calls>/gi, "");
  cleaned = cleaned.replace(/<invoke\s+name="[^"]+"[^>]*>[\s\S]*?<\/invoke>/gi, "");

  const knownTools = [
    "ask_question", "run_command", "view_file", "write_to_file",
    "replace_file_content", "multi_replace_file_content", "search_web",
    "read_url_content", "invoke_subagent", "manage_subagents", "list_dir",
    "schedule", "manage_task", "ask_permission", "list_permissions"
  ];
  for (const tool of knownTools) {
    const escaped = tool.replace(/[-\/\\^$*+?.()|[\]{}]/g, "\\$&");
    const regex = new RegExp(`<${escaped}\\s*>([\\s\\S]*?)<\\/${escaped}>`, "gi");
    cleaned = cleaned.replace(regex, "");
  }

  // 2. If there's an unclosed tool call at the end, strip it
  const unclosedRegex = /<(function_calls|invoke|ask_question|run_command|view_file|write_to_file|replace_file_content|multi_replace_file_content|search_web|read_url_content|invoke_subagent|manage_subagents|list_dir|schedule|manage_task|ask_permission|list_permissions)\b[^>]*>[\s\S]*$/i;
  cleaned = cleaned.replace(unclosedRegex, "");

  // Also strip any partial opening tag at the very end of the string (e.g. "<ask_" or "<invo")
  cleaned = cleaned.replace(/<[a-zA-Z0-9_]*$/i, "");

  return cleaned;
}

/**
 * Shared incremental cleaners for the streaming display buffers.
 *
 * cleanXmlForDisplay runs ~25 regexes over its input; calling it on the
 * growing buffer every 40ms is O(n²) over a long response. The wrappers
 * freeze already-settled plain-prose content and only re-clean the volatile
 * tail. Final messages still go through a full clean via cleanFinal.
 */
const textStreamCleaner = createIncrementalStreamCleaner(cleanXmlForDisplay);
const reasoningStreamCleaner = createIncrementalStreamCleaner(cleanXmlForDisplay);


/**
 * Persisted transcript rows are polled from disk every few seconds. Comparing
 * the board before storing it keeps an unchanged board from re-rendering App.
 */
function persistedTranscriptsEqual(
  prev: import("./utils/subagentTranscriptFile.js").PersistedTranscript[],
  next: import("./utils/subagentTranscriptFile.js").PersistedTranscript[],
): boolean {
  if (prev === next) return true;
  if (prev.length !== next.length) return false;
  for (let i = 0; i < prev.length; i++) {
    const a = prev[i];
    const b = next[i];
    if (a.id !== b.id || a.mtimeMs !== b.mtimeMs) return false;
    if (a.meta?.status !== b.meta?.status) return false;
    if (a.meta?.typeName !== b.meta?.typeName) return false;
    if (a.meta?.role !== b.meta?.role) return false;
    if (a.meta?.sessionId !== b.meta?.sessionId) return false;
    if (a.meta?.at !== b.meta?.at) return false;
  }
  return true;
}

export function App({
  autoResume = false,
  onHistoryChange,
  onSessionPath,
  initialPrompt,
  startWithWizard = false,
}: {
  autoResume?: boolean | string;
  onHistoryChange?: (exists: boolean) => void;
  onSessionPath?: (filePath: string) => void;
  initialPrompt?: string;
  startWithWizard?: boolean;
}) {
  const { exit } = useApp();
  const [lines, _setLines] = useState<ChatLine[]>([]);
  const linesRef = useRef<ChatLine[]>([]);
  const setLines = useCallback((val: ChatLine[] | ((prev: ChatLine[]) => ChatLine[])) => {
    _setLines((prev) => {
      const next = typeof val === "function" ? val(prev) : val;
      const finalVal = next.length > 1000 ? next.slice(-1000) : next;
      linesRef.current = finalVal;
      return finalVal;
    });
  }, []);
  const [input, setInput] = useState("");
  const [tunnelMenuOpen, setTunnelMenuOpen] = useState(false);
  const [tunnelMenuCount, setTunnelMenuCount] = useState(0);
  const [isPasted, setIsPasted] = useState(false);
  const [pastePrefixLength, setPastePrefixLength] = useState(0);
  const [pasteSuffixLength, setPasteSuffixLength] = useState(0);
  const [attachments, setAttachments] = useState<ImageAttachment[]>([]);
  const [pendingSubmitMessage, setPendingSubmitMessage] = useState<{
    text: string;
    attachments: ImageAttachment[];
  } | null>(null);
  const [isProcessing, setIsProcessing] = useState(false);
  const [isExecutingTool, setIsExecutingTool] = useState(false);
  const [streamDisplay, setStreamDisplay] = useState("");
  const [activeToolName, setActiveToolName] = useState("");
  const [activeToolDesc, setActiveToolDesc] = useState("");
  
  const [pendingPermission, setPendingPermission] = useState<{
    toolCall: ToolCall;
    description: string;
    resolve: (value: boolean | "session") => void;
  } | null>(null);

  const [pendingQuestion, setPendingQuestion] = useState<{
    question: string;
    options: string[];
    resolve: (value: any) => void;
    inputType?: "select" | "text" | "password";
  } | null>(null);

  const [lastTabPrefix, setLastTabPrefix] = useState<string | null>(null);
  const [tokensUp, setTokensUp] = useState(0);
  const [tokensDown, setTokensDown] = useState(0);
  const [lastPromptTokens, setLastPromptTokens] = useState(0);
  const [lastSpeed, setLastSpeed] = useState<number | null>(null);
  const [contextLimit, setContextLimit] = useState(() => {
    try {
      const modelName = getEffectiveMasterModel("single") || getDefaultModel();
      return getContextWindowLimit(modelName);
    } catch {
      return 256000;
    }
  });
  const [activeLocks, setActiveLocks] = useState(0);
  const [sessionId, setSessionId] = useState<string>("");
  
  const streamBufferRef = useRef("");
  // Last prompt sent by the user; re-shown at the end of each turn so it
  // stays visible without scrolling back up the chat.
  const lastUserPromptRef = useRef("");
  const lastStreamUpdateRef = useRef<number>(0);
  const streamTimeoutRef = useRef<NodeJS.Timeout | null>(null);
  const deferredStreamTimeoutRef = useRef<NodeJS.Timeout | null>(null);
  
  const [reasoningDisplay, setReasoningDisplay] = useState("");
  const reasoningBufferRef = useRef("");
  const lastReasoningUpdateRef = useRef<number>(0);
  const deferredReasoningTimeoutRef = useRef<NodeJS.Timeout | null>(null);
  
  const [history, setHistory] = useState<string[]>([]);
  const [historyIndex, setHistoryIndex] = useState<number>(-1);
  const [tempInput, setTempInput] = useState("");
  const agentRef = useRef<Agent | null>(null);
  const pendingPreferParallelOverrideRef = useRef<boolean | undefined>(undefined);

  // Footer counters are session-scoped: /new resets them via the slash
  // command context so token/step/cache stats start from zero.
  const resetFooterStats = useCallback(() => {
    setTokensUp(0);
    setTokensDown(0);
    setLastPromptTokens(0);
    setLastSpeed(null);
    if (agentRef.current) {
      agentRef.current.stepCount = 0;
    }
  }, []);

  // Input history (up/down) is scoped per workspace: it is loaded from the
  // history DB for the active workspace only, and reloaded whenever the
  // working directory changes. Session/checkpoint restores must not
  // overwrite it with inputs from another project.
  const getActiveWorkspaceId = useCallback(async (): Promise<string> => {
    const { getWorkspaceId } = await import("./core/config/paths.js");
    return getWorkspaceId(agentRef.current?.workingDirectory || process.cwd());
  }, []);

  const reloadInputHistoryForWorkspace = useCallback(async () => {
    try {
      const wsId = await getActiveWorkspaceId();
      const { getInputHistoryFromDb } = await import("./core/storage/historyWorkspaces.js");;
      setHistory(getInputHistoryFromDb(wsId));
    } catch {}
    setHistoryIndex(-1);
    setLastTabPrefix(null);
  }, [getActiveWorkspaceId]);

  useEffect(() => {
    void reloadInputHistoryForWorkspace();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  
  const [scrollOffset, setScrollOffset] = useState(0);
  const [focusedResponseIndex, setFocusedResponseIndex] = useState<number | null>(null);
  const [focusedResponseOffset, setFocusedResponseOffset] = useState(0);
  
  const wrappedLinesLengthRef = useRef(0);
  const lastWrappedLinesLengthRef = useRef(0);
  const chatHeightLimitRef = useRef(15);
  
  const [runningTasksCount, setRunningTasksCount] = useState(0);
  const [runningSubagentsCount, setRunningSubagentsCount] = useState(0);
  /** Transcript ids found on disk (workers that may no longer be in memory). */
  const [persistedTranscripts, setPersistedTranscripts] = useState<
    import("./utils/subagentTranscriptFile.js").PersistedTranscript[]
  >([]);

  useEffect(() => {
    // Poll instead of fs.watch: a watcher would hold an OS handle on a directory
    // the CLI cannot guarantee it will close cleanly on every exit path.
    const load = () => {
      try {
        // Transcripts are scoped to the chat session: disk history from earlier
        // sessions must not leak into a fresh one (`/new` included).
        const activeSessionId = sessionId || agentRef.current?.sessionId || "";
        const next = activeSessionId ? listPersistedSubagentTranscripts(50, activeSessionId) : [];
        // A fresh array on every poll forced an App re-render every 5 s even when
        // nothing changed; keep the previous reference when the board is identical.
        setPersistedTranscripts((prev) => (persistedTranscriptsEqual(prev, next) ? prev : next));
      } catch {
        /* board stays empty if the directory is unreadable */
      }
    };
    load();
    const timer = setInterval(load, 5000);
    return () => clearInterval(timer);
  }, [sessionId]);
  
  const [goalMode, setGoalMode] = useState<{ goal: string; startedAt: number } | null>(null);
  const isVisionActive = useVisionStatus();
  const [toolTimeout, setToolTimeout] = useState<number | null>(null);
  const [toolStartTime, setToolStartTime] = useState<number | null>(null);
  const [runStartedAt, setRunStartedAt] = useState<number | null>(null);
  const [timeLeft, setTimeLeft] = useState<number | null>(null);

  const [activeWizard, setActiveWizard] = useState<{
    type: "login" | "model" | "permission" | "question" | "resume" | "goal" | "checkpoint" | "skills" | "exit_confirm" | "workspace";
    step: number;
    data: Record<string, string>;
    isMultiSelect?: boolean;
    questions?: QuestionItem[];
    currentQuestionIndex?: number;
    answers?: string[];
  } | null>(() => {
    if (startWithWizard) {
      return {
        type: "login",
        step: 2,
        data: {},
      };
    }
    return null;
  });

  const [workspacePath, setWorkspacePath] = useState<string>(process.cwd());

  const [wizardSelectedSet, setWizardSelectedSet] = useState<Set<number>>(new Set());
  const [checkpointsList, setCheckpointsList] = useState<any[]>([]);
  const [wizardSelectedIndex, setWizardSelectedIndex] = useState(0);
  const [wizardOptions, setWizardOptions] = useState<string[]>(() => {
    if (startWithWizard) {
      return [...PROVIDER_TEMPLATE_LABELS];
    }
    return [];
  });
  const [wizardIsLoadingModels, setWizardIsLoadingModels] = useState(false);
  const [activeModel, setActiveModel] = useState(() => getEffectiveMasterModel("single") || getDefaultModel());
  const [activePresetName, setActivePresetName] = useState(() => {
    try { return getActivePreset<any>("single")?.name || ""; } catch { return ""; }
  });
  /** Bumped whenever this terminal applies a preset, even when the master model is unchanged. */
  const [presetRevision, setPresetRevision] = useState(0);
  /** setActiveModel + preset revision sync so the footer re-reads the preset name. */
  const applyActiveModel: React.Dispatch<React.SetStateAction<string>> = useCallback((value) => {
    setActiveModel(value);
    setPresetRevision(getSessionPresetRevision());
  }, []);

  // Pin this terminal's preset at startup. Another terminal switching presets writes
  // activePresetId to disk; without a session pin this session would silently follow it.
  useEffect(() => {
    try {
      const pinned = getActivePreset<any>("single");
      if (pinned) setActivePreset("single", pinned);
    } catch {
      // Fall back to the disk-resolved preset.
    }
  }, []);

  // Sync contextLimit with the active model's context window limit.
  // This ensures the Ctx: percentage display uses the correct denominator
  // on startup and whenever the model changes (e.g. via /model wizard).
  useEffect(() => {
    try {
      const limit = getContextWindowLimit(activeModel);
      setContextLimit(limit);
      // Also update the ContextManager if it exists
      const cm = agentRef.current?.getContextManager?.();
      if (cm) {
        cm.setThreshold(limit);
        cm.setModel(activeModel);
      }
    } catch {
      // Fall back to default if model lookup fails
      setContextLimit(256000);
    }
  }, [activeModel]);
  const [classifierStatus, setClassifierStatus] = useState<"offline" | "loading" | "online">(() => {
    try {
      return getSettings().classifierEnabled !== false ? "online" : "offline";
    } catch {
      return "online";
    }
  });
  const [focusMode, setFocusMode] = useState<"input" | "history" | "subagents" | "procs" | "chat">("input");

  const chatTextInputRef = useRef<ChatTextInputRef>(null);

  // Automatically focus the input area when any wizard is active
  useEffect(() => {
    if (activeWizard) {
      setFocusMode("input");
    }
  }, [activeWizard]);

  // Resume the interactive TTY before logging anything about it: Ink never
  // calls resume(), so a stream paused by an earlier prompt or cleanup stays
  // paused and the mounted UI ignores every key.
  useEffect(() => {
    const stdinState = describeCliStdin(process.stdin, process.stdout);
    const stdinResumed = ensureCliStdinFlowing(process.stdin);
    logCli("App component mounted", {
      ...stdinState,
      stdinResumed,
      initialPromptLength: initialPrompt?.length ?? 0
    });
    return () => {
      logCli("App component unmounting");
    };
  }, []);

  useEffect(() => {
    logInput(`CLI focusMode changed to: ${focusMode}`);
    // Returning focus to the input re-arms the stream too: a wizard prompt,
    // readline question or piped command can leave it paused.
    if (focusMode === "input") ensureCliStdinFlowing(process.stdin);
  }, [focusMode]);

  useEffect(() => {
    logDispatch(`Agent processing state changed: isProcessing=${isProcessing}`);
  }, [isProcessing]);


  // Refresh active preset name whenever model changes, the wizard closes (e.g. after /model or
  // /login), or a preset is applied without changing the master model (presetRevision).
  useEffect(() => {
    try {
      setActivePresetName(getActivePreset<any>("single")?.name || "");
    } catch {
      setActivePresetName("");
    }
  }, [activeModel, activeWizard, presetRevision]);

  const [historySelectedIndex, setHistorySelectedIndex] = useState<number>(0);

  const [subagentsScrollOffset, setSubagentsScrollOffset] = useState(0);
  /** Cursor over the subagent rows above the input (Enter opens the selected one). */
  const [subagentsSelectedIndex, setSubagentsSelectedIndex] = useState(0);
  /** When set, the chat area shows that subagent's transcript instead of the main chat. */
  const [viewedSubagentId, setViewedSubagentId] = useState<string | null>(null);
  /** Lines scrolled up inside an open subagent transcript (0 = follow the tail). */
  const [subagentViewScroll, setSubagentViewScroll] = useState(0);
  /** True while a message is being delivered to the worker shown in the chat area. */
  const [subagentChatBusy, setSubagentChatBusy] = useState(false);
  /** One-line explanation shown in the worker view when a send is refused. */
  const [subagentChatNotice, setSubagentChatNotice] = useState<string | null>(null);
  const [procsScrollOffset, setProcsScrollOffset] = useState(0);
  const [procsSelectedIndex, setProcsSelectedIndex] = useState(0);

  // Collapsible sections state
  const [collapsedSections, setCollapsedSections] = useState({
    subagents: false,
    procs: false,
  });

  // Visible line positions for mouse click detection
  const [visibleLinePositions, setVisibleLinePositions] = useState<
    Array<{ index: number; startRow: number; endRow: number; isTruncated: boolean; type: string; isCollapsible?: boolean; parentIndex?: number; childIndex?: number }>
  >([]);

  // Computed wizard header rows for precise option click detection
  const [wizardHeaderRows, setWizardHeaderRows] = useState(3);

  // Collapsible chat lines state (tool_start, tool_end, system, error)
  const [expandedLines, setExpandedLines] = useState<Set<number>>(new Set());
  // Expanded children: Map<parentLineIndex, Set<childIndex>>
  const [expandedChildren, setExpandedChildren] = useState<Map<number, Set<number>>>(new Map());
  const expandCursorRef = useRef<number>(-1);


  // Smart collapse: auto-collapse completed tool calls, keep active ones expanded
  // Now handles nested children (tool events are children of assistant lines)
  useEffect(() => {
    setExpandedChildren(prev => {
      const next = new Map(prev);
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (line.type === "assistant" && line.children && line.children.length > 0) {
          const childSet = new Set(next.get(i) || []);
          for (let c = 0; c < line.children.length; c++) {
            const child = line.children[c];
            if (child.type === "tool_start") {
              if (child.mergedResult) {
                // Tool completed — auto-collapse to merged single row
                childSet.delete(c);
              } else if (isExecutingTool) {
                // Tool still running — keep expanded so user sees live progress
                childSet.add(c);
              }
            }
          }
          next.set(i, childSet);
        }
      }
      return next;
    });
  }, [lines, isExecutingTool]);


  const toggleLineExpand = useCallback((index: number) => {
    setExpandedLines(prev => {
      const next = new Set(prev);
      if (next.has(index)) {
        next.delete(index);
      } else {
        next.add(index);
      }
      return next;
    });
  }, []);

  const toggleChildExpand = useCallback((parentIndex: number, childIndex: number) => {
    setExpandedChildren(prev => {
      const next = new Map(prev);
      const childSet = new Set(next.get(parentIndex) || []);
      if (childSet.has(childIndex)) {
        childSet.delete(childIndex);
      } else {
        childSet.add(childIndex);
      }
      next.set(parentIndex, childSet);
      return next;
    });
  }, []);

  // Expanded thinking blocks state: Set<lineIndex> (including -1 for live stream)
  const [expandedThinking, setExpandedThinking] = useState<Set<number>>(new Set());

  const toggleThinkingExpand = useCallback((index: number) => {
    setExpandedThinking(prev => {
      const next = new Set(prev);
      if (next.has(index)) {
        next.delete(index);
      } else {
        next.add(index);
      }
      return next;
    });
  }, []);

  // Settings lookup may synchronously stat model-config.json; never do it
  // for every chat keystroke or active streaming repaint.
  const settings = useMemo(() => getSettings(), [activeWizard, workspacePath, lines.length]);
  const maxSubagentsVisible = Math.min(Math.max(settings.maxSubagentsVisible ?? 3, 1), 10);
  /** Rows = live workers + transcripts on disk that are no longer in memory. */
  const persistedOnlyIds = persistedTranscripts
    .filter((entry) => !subagentInstances.has(entry.id))
    .map((entry) => entry.id);
  const persistedOnlyTranscripts = persistedTranscripts.filter((entry) => !subagentInstances.has(entry.id));
  const subagentRowsCount = subagentInstances.size + persistedOnlyIds.length;
  const maxProcsVisible = settings.maxProcsVisible ?? 3;

  const [terminalHeight, setTerminalHeight] = useState(process.stdout.rows || 30);
  const [terminalWidth, setTerminalWidth] = useState(process.stdout.columns || 80);
  const [gitBranch, setGitBranch] = useState<string>("");
  const [worktreeCount, setWorktreeCount] = useState<number>(0);
  const [activeDevHook, setActiveDevHook] = useState<string | null>(null);
  const originalWorkingDirectoryRef = useRef<string>(process.cwd());
  const addLine = useCallback((line: ChatLine) => {
    const cleanLine: ChatLine = {
      ...line,
      content: typeof line.content === "string" ? line.content.replace(/\r\n/g, "\n").replace(/\r/g, "") : "",
    };
    if (cleanLine.type === "user" && cleanLine.content.trim()) {
      lastUserPromptRef.current = cleanLine.content;
    }
    setLines((prev) => {
      const nextIdx = prev.length;
      setExpandedLines((expanded) => {
        const next = new Set(expanded);
        next.add(nextIdx);
        return next;
      });
      return [...prev, cleanLine];
    });
  }, []);

  // Append a recap of the last user prompt at the end of a turn (done/error/
  // abort) so the user can see what they asked without scrolling up.
  const appendLastPromptRecap = useCallback(() => {
    const prompt = lastUserPromptRef.current.trim();
    if (!prompt) return;
    // Clear so a second terminal event for the same turn (e.g. abort followed
    // by done) does not append the recap twice. The next user line re-fills it.
    lastUserPromptRef.current = "";
    addLine({
      type: "system",
      content: `↩ Last prompt: ${prompt}`,
      timestamp: Date.now(),
    });
  }, [addLine]);

// Subscribe to real-time MCP activity (tool calls & results) from local or cross-process MCP servers.
  // Hidden by default: every event is still journaled to ~/.superagent-r/mcp-activity.jsonl.
  const mcpActivityInChat = !(settings.hideMcpActivity ?? true);
  useEffect(() => {
    let unsubscribe: (() => void) | undefined;
    import("./core/mcp/mcpActivityBus.js")
      .then(({ subscribeToMcpActivity }) => {
        unsubscribe = subscribeToMcpActivity((lineContent) => {
          addLine({
            type: "system",
            content: lineContent,
            timestamp: Date.now(),
          });
        }, { workspace: workspacePath, enabled: mcpActivityInChat });
      })
      .catch(() => {});

    return () => {
      if (unsubscribe) unsubscribe();
    };
  }, [addLine, workspacePath, mcpActivityInChat]);

  /** Append a tool-related line (tool_start/tool_end) as a child of the last assistant message */
  const addToolChild = useCallback((child: ChatLine) => {
    const cleanChild: ChatLine = {
      ...child,
      content: typeof child.content === "string" ? child.content.replace(/\r\n/g, "\n").replace(/\r/g, "") : "",
    };
    setLines((prev) => {
      if (prev.length === 0) {
        const newAssistant: ChatLine = {
          type: "assistant",
          content: "",
          timestamp: Date.now(),
          children: [cleanChild],
        };
        return [...prev, newAssistant];
      }
      const lastLine = prev[prev.length - 1];
      if (lastLine.type === "assistant") {
        const updated = [...prev];
        const parent = { ...updated[prev.length - 1] };
        parent.children = [...(parent.children || []), cleanChild];
        updated[prev.length - 1] = parent;
        return updated;
      } else {
        const newAssistant: ChatLine = {
          type: "assistant",
          content: "",
          timestamp: Date.now(),
          children: [cleanChild],
        };
        return [...prev, newAssistant];
      }
    });
  }, []);

  /**
   * Patch the most recent tool_start child with a mergedResult (from tool_end).
   * This avoids adding a separate tool_end child, keeping the display as a single merged row.
   */
  const patchLastToolStart = useCallback((result: { isError: boolean; content: string; description: string }) => {
    const cleanResult = {
      ...result,
      content: typeof result.content === "string" ? result.content.replace(/\r\n/g, "\n").replace(/\r/g, "") : "",
      description: typeof result.description === "string" ? result.description.replace(/\r\n/g, "\n").replace(/\r/g, "") : "",
    };
    setLines((prev) => {
      for (let i = prev.length - 1; i >= 0; i--) {
        if (prev[i].type === "assistant") {
          const children = prev[i].children;
          if (children && children.length > 0) {
            // Find the last tool_start child
            for (let c = children.length - 1; c >= 0; c--) {
              if (children[c].type === "tool_start") {
                const updated = [...prev];
                const parent = { ...updated[i] };
                const updatedChildren = [...children];
                updatedChildren[c] = { ...updatedChildren[c], mergedResult: cleanResult };
                parent.children = updatedChildren;
                updated[i] = parent;
                return updated;
              }
            }
          }
          break;
        }
      }
      return prev;
    });
  }, []);



  const scrollChat = useCallback((direction: "up" | "down", amount = 1) => {
    setScrollOffset((prev) => {
      if (direction === "down") {
        return Math.max(0, prev - amount);
      }
      const maxScroll = Math.max(0, wrappedLinesLengthRef.current - chatHeightLimitRef.current);
      return Math.min(prev + amount, maxScroll);
    });
  }, []);

  // Toggle collapsible section
  const toggleCollapse = useCallback((section: string) => {
    setCollapsedSections((prev) => ({
      ...prev,
      [section]: !prev[section as keyof typeof prev],
    }));
  }, []);

  // Open a specific truncated response by index (for mouse click)
  const openResponseAtIndex = useCallback((index: number) => {
    if (index >= 0 && index < lines.length && lines[index]?.type === "assistant") {
      setFocusedResponseIndex(index);
      setFocusedResponseOffset(0);
      setScrollOffset(0);
    }
  }, [lines]);

  // Mouse context ref - updated on each render with latest values
  const mouseCtxRef = useRef<any>(null);

  // Enable mouse scroll + click for the single-agent app
  useMouseScroll(mouseCtxRef);

  const flushBuffer = useCallback(() => {
    if (streamTimeoutRef.current) {
      clearTimeout(streamTimeoutRef.current);
      streamTimeoutRef.current = null;
    }
    if (deferredStreamTimeoutRef.current) {
      clearTimeout(deferredStreamTimeoutRef.current);
      deferredStreamTimeoutRef.current = null;
    }
    if (deferredReasoningTimeoutRef.current) {
      clearTimeout(deferredReasoningTimeoutRef.current);
      deferredReasoningTimeoutRef.current = null;
    }
    const rawContent = streamBufferRef.current.trim();
    const reasoning = reasoningBufferRef.current.trim();
    if (rawContent || reasoning) {
      let content = textStreamCleaner.cleanFinal(rawContent).trim();
      content = content.replace(/(?:\r?\n|^)\s*(?:\[SYS\]\s*)?Retrying in \d+s\.\.\.\s*$/g, "").trim();
      // Retry status is transient UI state, never part of the saved answer.
      content = stripTrailingRetryStatusLines(content).trim();
      if (content || reasoning) {
        addLine({
          type: "assistant",
          content,
          reasoning: reasoning || undefined,
          timestamp: Date.now(),
        });
      }
    }
    streamBufferRef.current = "";
    reasoningBufferRef.current = "";
    textStreamCleaner.reset();
    reasoningStreamCleaner.reset();
    setStreamDisplay("");
    setReasoningDisplay("");
  }, [addLine]);

  const stopRunningSubagents = useCallback(() => {
    const cancelled = cancelAllSubagents("Esc");
    if (cancelled === 0) {
      return 0;
    }

    addLine({
      type: "system",
      content: `Interrupted ${cancelled} active subagent${cancelled === 1 ? "" : "s"}.`,
      timestamp: Date.now(),
    });
    return cancelled;
  }, [addLine]);

  const openLatestTruncatedResponse = useCallback(() => {
    const width = Math.max(20, terminalWidth - 6);
    const maxLines = Math.max(8, Math.min(18, Math.floor(terminalHeight * 0.45)));
    const truncatedIndexes = getTruncatedAssistantIndexes(lines, maxLines, width);
    const latestIndex = truncatedIndexes[truncatedIndexes.length - 1];
    if (latestIndex !== undefined) {
      setFocusedResponseIndex(latestIndex);
      setFocusedResponseOffset(0);
      setScrollOffset(0);
      return true;
    }
    addLine({ type: "system", content: "No long response to open.", timestamp: Date.now() });
    return false;
  }, [addLine, lines, terminalHeight, terminalWidth]);

  const handlePermissionResponse = useCallback(
    (approved: boolean | "session") => {
      if (pendingPermission) {
        pendingPermission.resolve(approved);
        let content = "✗ Permission denied";
        if (approved === "session") {
          content = "✓ Permission granted (this session)";
        } else if (approved === true) {
          content = "✓ Permission granted";
        }
        addLine({
          type: "system",
          content,
          timestamp: Date.now(),
        });
        setPendingPermission(null);
        setActiveWizard(null);
        setWizardOptions([]);
        setWizardSelectedIndex(0);
      }
    },
    [pendingPermission, addLine]
  );

  /**
   * Run one real agent turn on behalf of a wizard (provider test message).
   *
   * The turn goes through the same engine as normal chat: streaming, tools,
   * token accounting and the SQLite transcript. The agent's onEvent wrapper is
   * chained, never replaced, so its own logging/telemetry still runs.
   */
  const runWizardChatTurn = useCallback(
    async (message: string, displayContent: string): Promise<{ ok: boolean; error?: string }> => {
      const agent = agentRef.current;
      if (!agent) return { ok: false, error: "AI Core is not initialized yet." };
      if (agent.isAgentRunning()) {
        return { ok: false, error: "A turn is already running; wait for it to finish and retry." };
      }

      let failure: string | null = null;
      const previousOnEvent = agent.onEvent;
      agent.onEvent = (event: AgentEvent) => {
        if (event.type === "error" && !failure) {
          failure = String(event.message || "Agent error");
        }
        previousOnEvent(event);
      };
      try {
        addLine({ type: "user", content: displayContent, timestamp: Date.now() });
        setIsProcessing(true);
        streamBufferRef.current = "";
        reasoningBufferRef.current = "";
        textStreamCleaner.reset();
        reasoningStreamCleaner.reset();
        setStreamDisplay("");
        setReasoningDisplay("");
        await agent.sendMessage(message);
      } catch (error: any) {
        if (!failure) failure = error?.message || String(error);
      } finally {
        agent.onEvent = previousOnEvent;
        setIsProcessing(false);
      }
      return { ok: !failure, error: failure || undefined };
    },
    [addLine]
  );

  // Bind useWizardSubmit Hook
  const handleWizardSubmit = useWizardSubmit({
    activeWizard,
    setActiveWizard,
    wizardOptions,
    setWizardOptions,
    wizardSelectedIndex,
    setWizardSelectedIndex,
    setWizardSelectedSet,
    setCheckpointsList,
    addLine,
    setInput,
    isProcessing,
    setIsProcessing,
    setContextLimit,
    setActiveModel: applyActiveModel,
    setGoalMode,
    agentRef,
    runChatTurn: runWizardChatTurn,
    pendingPermission,
    setPendingPermission,
    pendingQuestion,
    setPendingQuestion,
    wizardIsLoadingModels,
    setWizardIsLoadingModels,
    streamBufferRef,
    setStreamDisplay,
    exit,
    clearLines: () => setLines([]),
    setWorkingDirectory: (newPath: string) => {
      setWorkspacePath(newPath);
      originalWorkingDirectoryRef.current = newPath;
      if (agentRef.current) {
        agentRef.current.workingDirectory = newPath;
      }
      if (!newPath.startsWith("ssh:") && !newPath.startsWith("ssh://")) {
        process.chdir(newPath);
      }
      // History up/down must follow the new project, not keep the old one.
      void reloadInputHistoryForWorkspace();
    },
  });

  const handleSubmit = useCallback(
    async (value: string) => {
      const trimmed = value.trim();
      logInput("handleSubmit invoked", {
        rawLength: value.length,
        trimmedLength: trimmed.length,
        isProcessing,
        hasActiveWizard: Boolean(activeWizard),
        attachmentCount: attachments.length,
        preview: trimmed.slice(0, 100)
      });

      // Worker chat: while a subagent transcript is on screen the input belongs to
      // that worker, so a submitted turn never touches the main conversation, its
      // run state, or its token accounting.
      if (viewedSubagentId && !activeWizard) {
        if (attachments.length > 0) {
          setSubagentChatNotice("Images cannot be sent to a worker; remove the attachment first.");
          return;
        }
        if (!trimmed) return;
        setInput("");
        setIsPasted(false);
        setPastePrefixLength(0);
        setPasteSuffixLength(0);
        setLastTabPrefix(null);
        setHistoryIndex(-1);
        setScrollOffset(0);
        setHistory((prev) => {
          if (prev.length > 0 && prev[prev.length - 1] === trimmed) return prev;
          return [...prev, trimmed].slice(-200);
        });
        setSubagentChatNotice(null);
        setSubagentChatBusy(true);
        try {
          const availability = resolveSubagentChat(viewedSubagentId);
          const result = await sendSubagentChatMessage(viewedSubagentId, trimmed, {
            cwd: availability.instance?.parentAgent?.workingDirectory || agentRef.current?.workingDirectory,
          });
          if (!result.ok) {
            setSubagentChatNotice(result.detail || "Message was not delivered.");
          }
        } finally {
          setSubagentChatBusy(false);
        }
        return;
      }

      if (isProcessing && !activeWizard) {
        logInput("Message submitted during isProcessing=true, showing submit queue dialog", {
          preview: trimmed.slice(0, 100)
        });
        if (!trimmed && attachments.length === 0) return;

        // While the AI is still processing, show a dialog (Queue / Insert / Back)
        // so the user can decide what to do with the new message instead of
        // silently aborting the current run.
        setHistory((prev) => {
          if (prev.length > 0 && prev[prev.length - 1] === trimmed) {
            return prev;
          }
          if (trimmed) {
            try {
              void getActiveWorkspaceId().then((wsId) =>
                import("./core/storage/historyWorkspaces.js").then(({ saveInputHistoryToDb }) => {
                  saveInputHistoryToDb(wsId, trimmed);
                }).catch(() => {}),
              ).catch(() => {});
            } catch {}
          }
          return [...prev, trimmed].slice(-200);
        });

        const submittedAttachments = attachments;
        setInput("");
        setIsPasted(false);
        setPastePrefixLength(0);
        setPasteSuffixLength(0);
        setLastTabPrefix(null);
        setHistoryIndex(-1);
        setScrollOffset(0);
        setAttachments([]);

        setPendingSubmitMessage({
          text: trimmed,
          attachments: submittedAttachments,
        });
        return;
      }

      if (activeWizard) {
        setInput("");
        setIsPasted(false);
        setPastePrefixLength(0);
        setPasteSuffixLength(0);
        setLastTabPrefix(null);
        setHistoryIndex(-1);
        setScrollOffset(0);

        const isSelectionStep = 
          (activeWizard.type === "exit_confirm") ||
          (activeWizard.type === "login" && (activeWizard.step === 1 || activeWizard.step === 2 || activeWizard.step === 6 || activeWizard.step === 7 || activeWizard.step === 10 || activeWizard.step === 15 || activeWizard.step === 17)) ||
          (activeWizard.type === "model" && (activeWizard.step === 1 || activeWizard.step === 2 || activeWizard.step === 3 || activeWizard.step === 4 || activeWizard.step === 15 || activeWizard.step === 22 || activeWizard.step === 23 || activeWizard.step === 24 || activeWizard.step === 25 || activeWizard.step === 30 || activeWizard.step === 32 || activeWizard.step === 33 || activeWizard.step === 34 || activeWizard.step === 35 || activeWizard.step === 40 || activeWizard.step === 41 || activeWizard.step === 50)) ||
          (activeWizard.type === "permission") ||
          (activeWizard.type === "question" && wizardOptions.length > 0) ||
          (activeWizard.type === "workspace" && wizardOptions.length > 0);

        if (isSelectionStep) {
          return;
        }

        if (activeWizard.type === "login" && activeWizard.step === 8) {
          // Step 8: search-select model
          const currentInput = (typeof value === "string") ? value.trim() : "";
          const filteredModels = currentInput ? filterSuggestions(wizardOptions, currentInput) : wizardOptions;
          const clampedIdx = Math.min(wizardSelectedIndex, Math.max(0, filteredModels.length - 1));
          const chosenModel = filteredModels[clampedIdx] || wizardOptions[wizardSelectedIndex];
          if (chosenModel && chosenModel !== "(no results)") {
            handleWizardSubmit(chosenModel);
          }
        } else if (activeWizard.type === "login" && activeWizard.step === 14) {
          // Step 14: search-select provider to delete
          const currentInput = (typeof value === "string") ? value.trim() : "";
          const filteredProviders = currentInput ? filterSuggestions(wizardOptions, currentInput) : wizardOptions;
          const clampedIdx = Math.min(wizardSelectedIndex, Math.max(0, filteredProviders.length - 1));
          const chosenProvider = filteredProviders[clampedIdx];
          if (chosenProvider && chosenProvider !== "(no results)") {
            // Find the 1-based index in the original wizardOptions
            const origIdx = wizardOptions.indexOf(chosenProvider) + 1;
            handleWizardSubmit(String(origIdx));
          }
        } else {
          handleWizardSubmit(trimmed);
        }
        return;
      }

      if (!trimmed && attachments.length === 0) return;

      setHistory((prev) => {
        if (prev.length > 0 && prev[prev.length - 1] === trimmed) {
          return prev;
        }
        if (trimmed) {
          try {
            void getActiveWorkspaceId().then((wsId) =>
              import("./core/storage/historyWorkspaces.js").then(({ saveInputHistoryToDb }) => {
                saveInputHistoryToDb(wsId, trimmed);
              }).catch(() => {}),
            ).catch(() => {});
          } catch {}
        }
        return [...prev, trimmed].slice(-200);
      });

      setInput("");
      setIsPasted(false);
      setPastePrefixLength(0);
      setPasteSuffixLength(0);
      setLastTabPrefix(null);
      setHistoryIndex(-1);
      setScrollOffset(0);

      const runInteractiveProcess = async (
        command: string, 
        cwd: string, 
        env?: Record<string, string | undefined>,
        onData?: (chunk: string) => void
      ) => {
        // The subprocess uses piped stdio (execa), not the CLI terminal's
        // stdin. Never pause or switch Ink's raw-mode input while waiting for
        // a command: long-running commands would make all keys, including Esc
        // and Ctrl+C, appear completely unresponsive until the child exits.
        clearActiveToolOutput();
        setIsExecutingTool(true);
        setIsProcessing(true);
        setActiveToolName("command");
        setActiveToolDesc(command);
        let exitCode = 0;
        let output = "";
        try {
          const { execa } = await import("execa");
          let shellExe: string | boolean = true;
          if (process.platform === "win32") shellExe = "powershell.exe";
          
          const childProcess = execa(command, {
            cwd,
            env: { ...process.env, ...env },
            shell: shellExe,
            reject: false,
            all: true,
            windowsHide: true,
          });

          if (childProcess.all) {
            childProcess.all.on("data", (chunk: Buffer) => {
              const str = chunk.toString("utf-8");
              appendActiveToolOutput(str);
              output += str;
              if (onData) {
                onData(str);
              }
            });
          }

          const res = await childProcess;
          clearActiveToolOutput();
          exitCode = res.exitCode ?? 0;
          if (!output) {
            output = res.all || res.stdout || res.stderr || "";
          }
        } catch (err: any) {
          clearActiveToolOutput();
          exitCode = err.status ?? err.exitCode ?? 1;
          if (!output) {
            output = err.all || err.stdout || err.stderr || err.message || "";
          }
        } finally {
          clearActiveToolOutput();
          setIsExecutingTool(false);
          setIsProcessing(false);
          setActiveToolName("");
          setActiveToolDesc("");
        }

        return { exitCode, output };
      };

      if (trimmed.startsWith("/")) {
        await handleSlashCommand(trimmed, {
          addLine,
          exit,
          agent: agentRef.current,
          onOpenSubagent: (id: string) => {
            setViewedSubagentId(id);
            setSubagentViewScroll(0);
            setSubagentChatNotice(null);
            setFocusMode("input");
          },
          setActiveWizard: (w: any) => {
            setActiveWizard(w);
          },
          setWizardOptions,
          setWizardSelectedIndex,
          setCheckpointsList,
          setIsProcessing,
          setGoalMode: (val: { goal: string; startedAt: number } | null) => {
            setGoalMode(val);
          },
          setLines,
          setHistory,
          setContextLimit,
          setActiveModel: applyActiveModel,
          setPreferParallelOverride: (val: boolean) => {
            pendingPreferParallelOverrideRef.current = val;
            if (agentRef.current) agentRef.current.preferParallelOverride = val;
          },
          setInputHistory: setHistory,
          clearLines: () => {
            setLines([]);
          },
          resetFooterStats,
          runInteractiveProcess,
          attachImage: handleAttachImage,
          pasteImage: handlePasteImage,
          setActiveDevHook: (name: string | null) => {
            setActiveDevHook(name);
            setActiveDevHookGlobal(name);
            if (agentRef.current) {
              if (name) {
                agentRef.current.workingDirectory = path.join(
                  originalWorkingDirectoryRef.current,
                  tryStatSync(path.join(originalWorkingDirectoryRef.current, "plugins", name))?.isDirectory() ? "plugins" : "internal-hooks",
                  name,
                );
              } else {
                agentRef.current.workingDirectory = originalWorkingDirectoryRef.current;
              }
            }
          },
          setWorkingDirectory: (newPath: string) => {
            setWorkspacePath(newPath);
            originalWorkingDirectoryRef.current = newPath;
            if (agentRef.current) {
              agentRef.current.workingDirectory = newPath;
            }
            process.chdir(newPath);
          },
          setSessionId,
          onSessionPath,
          resumeFromPath: async (filePath: string) => {
            if (!agentRef.current) throw new Error("Agent not initialized.");
            await agentRef.current.loadHistoryFromPath(filePath);
            const msgs = agentRef.current.getHistory().getMessages();
            setLines(reconstructChatLines(msgs));
            // Keep up/down history scoped to the active workspace; do not
            // overwrite it with inputs restored from a session/checkpoint.
            void reloadInputHistoryForWorkspace?.();
            setScrollOffset(0);
            const newSessionId = path.basename(filePath, ".json");
            setSessionId?.(newSessionId);
            onSessionPath?.(filePath);
          },
          handleSubmit: (val: string) => { handleSubmit(val); },
        } as any);
        return;
      }

      if (trimmed.startsWith("!")) {
        const cmdVal = trimmed.slice(1).trim();
        await handleSlashCommand(`/terminal ${cmdVal}`, {
          addLine,
          exit,
          agent: agentRef.current,
          setActiveWizard: (w: any) => {
            setActiveWizard(w);
          },
          setWizardOptions,
          setWizardSelectedIndex,
          setCheckpointsList,
          setIsProcessing,
          setLines,
          setHistory,
          setContextLimit,
          setActiveModel: applyActiveModel,
          setPreferParallelOverride: (val: boolean) => {
            pendingPreferParallelOverrideRef.current = val;
            if (agentRef.current) agentRef.current.preferParallelOverride = val;
          },
          setInputHistory: setHistory,
          clearLines: () => {
            setLines([]);
          },
          resetFooterStats,
          runInteractiveProcess,
          attachImage: handleAttachImage,
          pasteImage: handlePasteImage,
          setActiveDevHook: (name: string | null) => {
            setActiveDevHook(name);
            setActiveDevHookGlobal(name);
            if (agentRef.current) {
              if (name) {
                agentRef.current.workingDirectory = path.join(
                  originalWorkingDirectoryRef.current,
                  tryStatSync(path.join(originalWorkingDirectoryRef.current, "plugins", name))?.isDirectory() ? "plugins" : "internal-hooks",
                  name,
                );
              } else {
                agentRef.current.workingDirectory = originalWorkingDirectoryRef.current;
              }
            }
          },
          setWorkingDirectory: (newPath: string) => {
            setWorkspacePath(newPath);
            originalWorkingDirectoryRef.current = newPath;
            if (agentRef.current) {
              agentRef.current.workingDirectory = newPath;
            }
            process.chdir(newPath);
          },
          setSessionId,
          onSessionPath,
        } as any);
        return;
      }

      // Build display label (text only, images shown via attachment bar)
      const displayText = trimmed || (attachments.length > 0 ? `[${attachments.length} image${attachments.length > 1 ? "s" : ""}]` : "");
      addLine({
        type: "user",
        content: attachments.length > 0
          ? `❯ ${displayText} 📎×${attachments.length}`
          : `❯ ${trimmed}`,
        timestamp: Date.now(),
      });

      if (isMuseWatcherActive()) {
        try {
          const { loadRemoteAgentConfig } = await import("./core/remoteAgent/config.js");
          const { sendMuseSteerMessage } = await import("./core/remoteAgent/museWatcher.js");
          const cfg = loadRemoteAgentConfig();

          const sentBrain = await sendMuseSteerMessage(trimmed);

          let sentTgText = false;
          if (cfg.botToken && cfg.groupId) {
            try {
              const { MuseClient } = await import("./core/remoteAgent/museClient.js");
              const client = new MuseClient(cfg);
              sentTgText = await client.sendMessage(cfg.groupId, trimmed);
            } catch {}
          }

          if (sentBrain || sentTgText) {
            addLine({
              type: "system",
              content: `[Muse Watch] Delivered message to Telegram & Muse: "${trimmed}"`,
              timestamp: Date.now(),
            });
          } else {
            addLine({
              type: "error",
              content: `[Muse Watch] Failed to deliver message to Telegram or Muse.`,
              timestamp: Date.now(),
            });
          }
        } catch (err: any) {
          addLine({
            type: "error",
            content: `[Muse Watch] Error sending message: ${err?.message || err}`,
            timestamp: Date.now(),
          });
        }
        return;
      }

      if (isMuseRunnerActive()) {
        await handleSlashCommand(`/muse ${trimmed}`, {
          addLine,
          exit,
          agent: agentRef.current,
          setActiveWizard: (w: any) => {
            setActiveWizard(w);
          },
          setWizardOptions,
          setWizardSelectedIndex,
          setCheckpointsList,
          setIsProcessing,
          setLines,
          setHistory,
          setContextLimit,
          setActiveModel: applyActiveModel,
          setPreferParallelOverride: (val: boolean) => {
            pendingPreferParallelOverrideRef.current = val;
            if (agentRef.current) agentRef.current.preferParallelOverride = val;
          },
          setInputHistory: setHistory,
          clearLines: () => {
            setLines([]);
          },
          resetFooterStats,
          runInteractiveProcess,
          attachImage: handleAttachImage,
          pasteImage: handlePasteImage,
          setActiveDevHook: (name: string | null) => {
            setActiveDevHook(name);
            setActiveDevHookGlobal(name);
            if (agentRef.current) {
              if (name) {
                agentRef.current.workingDirectory = path.join(
                  originalWorkingDirectoryRef.current,
                  tryStatSync(path.join(originalWorkingDirectoryRef.current, "plugins", name))?.isDirectory() ? "plugins" : "internal-hooks",
                  name,
                );
              } else {
                agentRef.current.workingDirectory = originalWorkingDirectoryRef.current;
              }
            }
          },
          setWorkingDirectory: (newPath: string) => {
            setWorkspacePath(newPath);
            originalWorkingDirectoryRef.current = newPath;
            if (agentRef.current) {
              agentRef.current.workingDirectory = newPath;
            }
            process.chdir(newPath);
          },
          setSessionId,
          onSessionPath,
        } as any);
        return;
      }

      if (agentRef.current) {
        const sessionPath = agentRef.current.getCurrentHistoryFilePath();
        const msgs = agentRef.current.getHistory().getMessages();
        if (msgs.length > 0) {
          const preview = trimmed.slice(0, 40) + (trimmed.length > 40 ? "…" : "");
          createCheckpoint(sessionPath, `Auto: ${preview}`, msgs, agentRef.current.workingDirectory).catch(() => {});
        }
      }

      setIsProcessing(true);
      streamBufferRef.current = "";
      reasoningBufferRef.current = "";
      textStreamCleaner.reset();
      reasoningStreamCleaner.reset();
      setStreamDisplay("");
      setReasoningDisplay("");

      // Build MessageContent — plain string or multimodal array
      let messageContent: MessageContent = trimmed;
      if (attachments.length > 0) {
        const textParts: Array<{ type: "text"; text: string }> = trimmed
          ? [{ type: "text" as const, text: trimmed }]
          : [{ type: "text" as const, text: "I've attached an image for you to analyze." }];
        const parts: import("./core/conversation.js").MessageContent = [
          ...textParts,
          ...attachments.map(attachmentToImagePart),
        ];
        messageContent = parts;
      }

      // Clear attachments before sending
      setAttachments([]);

      await agentRef.current?.sendMessage(messageContent);
    },
    [isProcessing, activeWizard, handleWizardSubmit, addLine, exit, wizardSelectedIndex, wizardOptions, attachments]
  );

  // ── TunnelMenuDialog (ESC menu) handlers ────────────────────────────────────
  // Shown when the user presses ESC while in Muse mode AND a tunnel is active.
  const handleTunnelMenuEscape = useCallback(() => {
    if (tunnelMenuOpen) return;
    if (!isMuseWatcherActive() && !isMuseRunnerActive()) return;
    import("./core/remoteAgent/cloudflareTunnel.js")
      .then(({ listActiveTunnels }) => {
        let count = 0;
        try {
          count = listActiveTunnels().length;
        } catch {
          count = 0;
        }
        if (count > 0) {
          setTunnelMenuCount(count);
          setTunnelMenuOpen(true);
        }
      })
      .catch(() => {});
  }, [tunnelMenuOpen]);

  const handleTunnelMenuChoice = useCallback(
    (choice: TunnelMenuChoice) => {
      setTunnelMenuOpen(false);
      if (choice === "back") return;
      if (choice === "message") {
        // Prefill the input; the user types the message and hits Enter.
        // The normal submit pipeline routes it to `/muse tunnel msg`.
        setInput("/muse tunnel msg ");
        return;
      }
      // choice === "stop": stop all tunnels + watchers
      (async () => {
        try {
          const [{ stopAllQuickTunnels }, { stopAllMuseWatchers }, { stopAllMcpServers }] = await Promise.all([
            import("./core/remoteAgent/cloudflareTunnel.js"),
            import("./core/remoteAgent/museWatcher.js"),
            import("./core/mcp/mcpTunnel.js"),
          ]);
          const watchers = await stopAllMuseWatchers();
          const tunnels = await stopAllQuickTunnels();
          await stopAllMcpServers();
          addLine({
            type: "system",
            content: `[Tunnel] Stopped ${tunnels} quick tunnel(s) and ${watchers} watcher(s).`,
            timestamp: Date.now(),
          });
        } catch (err: any) {
          addLine({
            type: "system",
            content: `[Tunnel] Stop failed: ${err?.message || String(err)}`,
            timestamp: Date.now(),
          });
        }
      })();
    },
    [addLine]
  );

  // ── MessageSubmitDialog handlers ──────────────────────────────────────────
  // When the user submits a message while the AI is still processing, we show
  // a dialog with three options: Queue (wait), Insert (stop now), Back (cancel).
  // These handlers implement the three choices.

  const buildUserLineContent = (
    text: string,
    attachmentsForLine: ImageAttachment[]
  ): string => {
    if (attachmentsForLine.length === 0) {
      return `❯ ${text}`;
    }
    const displayText = text || `[${attachmentsForLine.length} image${attachmentsForLine.length > 1 ? "s" : ""}]`;
    return `❯ ${displayText} 📎×${attachmentsForLine.length}`;
  };

  const buildMessageContent = (
    text: string,
    attachmentsForMessage: ImageAttachment[]
  ): MessageContent => {
    if (attachmentsForMessage.length === 0) return text;
    const textParts: Array<{ type: "text"; text: string }> = text
      ? [{ type: "text" as const, text }]
      : [{ type: "text" as const, text: "I've attached an image for you to analyze." }];
    return [
      ...textParts,
      ...attachmentsForMessage.map(attachmentToImagePart),
    ];
  };

  const handleMessageSubmitChoice = useCallback(
    (choice: MessageSubmitChoice) => {
      const pending = pendingSubmitMessage;
      if (!pending) return;

      const { text, attachments: submittedAttachments } = pending;
      setPendingSubmitMessage(null);

      if (choice === "back") {
        // Restore the typed text and attachments back into the input.
        setInput(text);
        setAttachments(submittedAttachments);
        return;
      }

      // Both Queue and Insert paths need to record the user line and build
      // the multimodal content payload.
      addLine({
        type: "user",
        content: buildUserLineContent(text, submittedAttachments),
        timestamp: Date.now(),
      });

      const messageContent = buildMessageContent(text, submittedAttachments);

      if (!agentRef.current) return;

      if (choice === "insert") {
        // Stop the current run first, then enqueue the new message so it runs
        // immediately after abort. abort() no longer clears the queue, but
        // enqueue-after-abort keeps the ordering explicit.
        agentRef.current.abort("insert message while running");
        agentRef.current.queueMessage(messageContent);
        addLine({ type: "system", content: "⚡ Interrupted — inserted message will run next.", timestamp: Date.now() });
        return;
      }

      // choice === "queue": enqueue without aborting; the agent will drain the
      // queue automatically when the current run finishes.
      agentRef.current.queueMessage(messageContent);
      addLine({ type: "system", content: "⏳ Message queued — will be sent after the current run finishes.", timestamp: Date.now() });
    },
    [pendingSubmitMessage, addLine]
  );

  const skillCommands = useMemo(() => {
    const installedSkills = getInstalledSkills();
    return installedSkills.map(s => {
      const slug = s.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, "");
      return `/${slug}`;
    });
  }, []);

  // ── Image attachment handlers ─────────────────────────────────────────────

  const handleAttachImage = useCallback(async (filePath: string) => {
    try {
      const attachment = await readImageFromPath(filePath);
      setAttachments((prev) => [...prev, attachment]);
    } catch (err: any) {
      addLine({
        type: "system",
        content: `Could not attach image: ${err.message}`,
        timestamp: Date.now(),
      });
    }
  }, [addLine]);

  const pasteClipboardInFlightRef = useRef(false);

  // Ctrl+V paste: attach a clipboard image when present. When the clipboard
  // holds text instead, resolve to that text so ChatTextInput inserts it at
  // the cursor (terminals that forward ^V never deliver the paste text).
  // Clipboard text that is an image file path attaches that file instead.
  // Resolves to null when an image was attached or nothing was pasted.
  const handlePasteClipboard = useCallback(async (): Promise<string | null> => {
    if (pasteClipboardInFlightRef.current) return null;
    pasteClipboardInFlightRef.current = true;
    try {
      const attachment = await readImageFromClipboard();
      if (attachment) {
        setAttachments((prev) => [...prev, attachment]);
        addLine({
          type: "system",
          content: `📎 Clipboard image attached: ${attachment.filename} (${formatFileSize(attachment.sizeBytes)})`,
          timestamp: Date.now(),
        });
        return null;
      }
      const text = await readClipboardText();
      const trimmed = text?.trim() ?? "";
      if (trimmed && isImageFilePath(trimmed)) {
        try {
          const pathAttachment = await readImageFromPath(trimmed);
          setAttachments((prev) => [...prev, pathAttachment]);
          addLine({
            type: "system",
            content: `📎 Clipboard image attached: ${pathAttachment.filename} (${formatFileSize(pathAttachment.sizeBytes)})`,
            timestamp: Date.now(),
          });
          return null;
        } catch {
          // Fall through and insert the path as text.
        }
      }
      if (trimmed) return text;
      addLine({
        type: "system",
        content: `⚠️ No image found in system clipboard (or clipboard format not supported). Make sure you copied an image or took a screenshot first.`,
        timestamp: Date.now(),
      });
      return null;
    } catch (err: any) {
      addLine({
        type: "error",
        content: `Could not read image from clipboard: ${err?.message || err}`,
        timestamp: Date.now(),
      });
      return null;
    } finally {
      pasteClipboardInFlightRef.current = false;
    }
  }, [addLine]);

  const handlePasteImage = useCallback(async () => {
    await handlePasteClipboard();
  }, [handlePasteClipboard]);

  const handleRemoveLastAttachment = useCallback(() => {
    setAttachments((prev) => prev.slice(0, -1));
  }, []);

  const handleRemoveAttachment = useCallback((id: string) => {
    setAttachments((prev) => prev.filter((a) => a.id !== id));
  }, []);


  const commands = useMemo(() => [
    ...new Set(
      registry.getAll().flatMap(cmd => {
        const names = [`/${cmd.name}`];
        if (cmd.aliases) names.push(...cmd.aliases.map(a => `/${a}`));
        return names;
      })
    ),
    ...skillCommands
  ], [skillCommands]);

  const getSuggestions = (originalInput = input) => {
    const context = getActiveCommandContext(originalInput, originalInput.length);
    if (!context) return [];

    const { commandSegment, isBang } = context;
    let currentInput = commandSegment;
    if (isBang) {
      currentInput = `/terminal ${commandSegment.slice(1).trim()}`;
    }

    const getRawSuggestions = () => {
      if (!currentInput.startsWith("/")) return [];
      const trimmed = currentInput.trim();
      const parts = trimmed.split(/\s+/);
      const mainCommand = parts[0];

      if (mainCommand === "/mp") {
        const presets = getModelPresets();
        const presetSuggestions = presets.length > 0
          ? presets.map(p => `/mp ${p.name}`)
          : ["/mp fast", "/mp default", "/mp balanced"];
        const searchTerm = currentInput.replace(/^\/mp\s*/i, "").trim();
        return searchTerm
          ? filterSuggestions(presetSuggestions, currentInput)
          : presetSuggestions;
      }

      if (mainCommand.startsWith("/mp-")) {
        const presets = getModelPresets();
        const presetSuggestions = presets.length > 0
          ? presets.map(p => `/mp-${p.name}`)
          : ["/mp-fast", "/mp-default", "/mp-balanced"];
        return filterSuggestions(presetSuggestions, currentInput);
      }

      if (!currentInput.includes(" ")) {
        return filterSuggestions(commands, currentInput);
      }

      if (mainCommand === "/processes" || mainCommand === "/procs") {
        if (currentInput.startsWith(`${mainCommand} stop`)) {
          const stopSuggestions = [`${mainCommand} stop all`];
          for (const [id, task] of backgroundTasks.entries()) {
            if (isTaskInWorkspace(task.cwd, workspacePath)) {
              stopSuggestions.push(`${mainCommand} stop ${id}`);
            }
          }
          return stopSuggestions.filter(p => p.startsWith(currentInput));
        }
        return [`${mainCommand} stop`, `${mainCommand} stop all`].filter(p => p.startsWith(currentInput));
      }

      if (mainCommand === "/workspace" || mainCommand === "/w") {
        if (currentInput.startsWith(`${mainCommand} use`)) {
          const dirs = getTrustedDirectories();
          const useSuggestions = dirs.map((_, idx) => `${mainCommand} use ${idx + 1}`);
          return useSuggestions.filter(p => p.startsWith(currentInput));
        }
        const workspaceSuggestions = [
          `${mainCommand} add`,
          `${mainCommand} use`
        ];
        return filterSuggestions(workspaceSuggestions, currentInput);
      }

      if (mainCommand === "/worktree" || mainCommand === "/worktrees") {
        const worktreeSuggestions = [
          `${mainCommand} list`,
          `${mainCommand} prune`,
          `${mainCommand} remove`
        ];
        return filterSuggestions(worktreeSuggestions, currentInput);
      }

      if (mainCommand === "/checkpoint") {
        const checkpointSuggestions = [
          `${mainCommand} list`,
          `${mainCommand} restore`,
          `${mainCommand} delete`
        ];
        return filterSuggestions(checkpointSuggestions, currentInput);
      }

      if (mainCommand === "/login") {
        const loginSuggestions = [
          `${mainCommand} add`,
          `${mainCommand} list`,
          `${mainCommand} remove`,
          `${mainCommand} edit`
        ];
        return filterSuggestions(loginSuggestions, currentInput);
      }

      if (mainCommand === "/terminal") {
        if (currentInput.startsWith(`${mainCommand} stop`)) {
          const stopSuggestions = [`${mainCommand} stop all`];
          for (const [id, task] of backgroundTasks.entries()) {
            if (id.startsWith("term-") && isTaskInWorkspace(task.cwd, workspacePath)) {
              stopSuggestions.push(`${mainCommand} stop ${id}`);
            }
          }
          return stopSuggestions.filter(p => p.startsWith(currentInput));
        }
        if (currentInput.startsWith(`${mainCommand} bg`)) {
          const bgSuggestions = [`${mainCommand} bg preset`];
          return bgSuggestions.filter(p => p.startsWith(currentInput));
        }
        const terminalSuggestions = [
          `${mainCommand} init`,
          `${mainCommand} bg`,
          `${mainCommand} stop`,
          `${mainCommand} stop all`,
          `${mainCommand} all`,
          `${mainCommand} preset`
        ];
        return filterSuggestions(terminalSuggestions, currentInput);
      }

      if (
        mainCommand === "/plugin" ||
        mainCommand === "/plugins" ||
        mainCommand === "/internal-hooks" ||
        mainCommand === "/ih"
      ) {
        const isPluginCommand = mainCommand === "/plugin" || mainCommand === "/plugins";
        const subSuggestions = isPluginCommand
          ? ["list", "info", "enable", "disable", "init", "dev", "active"].map(sub => `${mainCommand} ${sub}`)
          : [`${mainCommand} init`, `${mainCommand} dev`, `${mainCommand} active`];
        if (parts.length === 2) {
          return filterSuggestions(subSuggestions, currentInput);
        }
        if (parts.length >= 3 && parts[1].toLowerCase() === "dev") {
          const pluginRoots = [path.join(process.cwd(), "plugins"), path.join(process.cwd(), "internal-hooks")];
          const hookDirs: string[] = [];
          for (const hooksRoot of pluginRoots) {
            if (!tryStatSync(hooksRoot)?.isDirectory()) continue;
            try {
              hookDirs.push(
                ...fsSync.readdirSync(hooksRoot, { withFileTypes: true })
                  .filter(item => item.isDirectory() && !item.name.startsWith("."))
                  .map(item => `${mainCommand} dev ${item.name}`),
              );
            } catch {}
          }
          return filterSuggestions(hookDirs, currentInput);
        }
        return filterSuggestions(subSuggestions, currentInput);
      }

      if (mainCommand === "/model") {
        const currentParts = currentInput.trim().split(/\s+/);
        const endsWithSpace = currentInput.endsWith(" ");

        if (currentInput.startsWith(`${mainCommand} preset`)) {
          if (currentParts.length >= 3 && !["list", "save"].includes(currentParts[2])) {
            const prefix = currentParts.slice(0, 3).join(" ");
            const flagSuggestions = [
              `${prefix} --save`,
              `${prefix} --global`
            ];
            return filterSuggestions(flagSuggestions, currentInput);
          }
          
          const presets = getModelPresets("single").map(p => `${mainCommand} preset ${p.name}`);
          const presetSuggestions = [
            `${mainCommand} preset list`,
            `${mainCommand} preset save`,
            ...presets
          ];
          return filterSuggestions(presetSuggestions, currentInput);
        }

        if (currentParts.length >= 3 && ["subagent"].includes(currentParts[1])) {
          if (currentParts.length === 3 && endsWithSpace) {
            const prefix = currentParts.join(" ");
            return [
              `${prefix} --save`,
              `${prefix} --global`
            ];
          }
          if (currentParts.length === 4) {
            const prefix = currentParts.slice(0, 3).join(" ");
            const flagSuggestions = [
              `${prefix} --save`,
              `${prefix} --global`
            ];
            return filterSuggestions(flagSuggestions, currentInput);
          }
        }

        const modelSuggestions = [
          `${mainCommand} preset`,
          `${mainCommand} subagent`
        ];
        return filterSuggestions(modelSuggestions, currentInput);
      }

      if (mainCommand === "/compact") {
        const compactSuggestions = [
          `${mainCommand} now`
        ];
        return filterSuggestions(compactSuggestions, currentInput);
      }

      if (mainCommand === "/pin") {
        const pinSuggestions = [
          `${mainCommand} list`,
          `${mainCommand} list-messages`,
          `${mainCommand} last`,
          `${mainCommand} view`,
          `${mainCommand} tag`,
          `${mainCommand} unpin`
        ];
        return filterSuggestions(pinSuggestions, currentInput);
      }

      if (mainCommand === "/knowledge") {
        const knowledgeSuggestions = [
          `${mainCommand} list`,
          `${mainCommand} projects`
        ];
        return filterSuggestions(knowledgeSuggestions, currentInput);
      }

      if (mainCommand === "/search-history") {
        const shSuggestions = [
          `${mainCommand} --all`
        ];
        return filterSuggestions(shSuggestions, currentInput);
      }

      if (mainCommand === "/mcp") {
        const mcpSuggestions = [
          `${mainCommand} list`,
          `${mainCommand} add`,
          `${mainCommand} remove`,
          `${mainCommand} reload`
        ];
        return filterSuggestions(mcpSuggestions, currentInput);
      }

      if (mainCommand === "/ssh") {
        const sshSuggestions = [
          `${mainCommand} expand`,
          `${mainCommand} allowed`,
          `${mainCommand} status`
        ];
        return filterSuggestions(sshSuggestions, currentInput);
      }

      if (mainCommand === "/muse" || mainCommand === "/tunnel" || mainCommand === "/tunnels") {
        return getDashboardSuggestions(currentInput);
      }

      const fallback = getDashboardSuggestions(currentInput);
      if (fallback.length > 0) {
        return fallback;
      }

      return [];
    };

    const res = getRawSuggestions();
    if (isBang) {
      return res.map(s => {
        if (s.startsWith("/terminal")) {
          const suffix = s.slice(9);
          if (suffix.startsWith(" ")) {
            return `!${suffix.trim()}`;
          }
          return `!${suffix}`;
        }
        return s;
      });
    }
    return res;
  };

  const handleInputChange = useCallback((val: string) => {
    const inputStart = performance.now();
    const sanitizedVal = stripSgrMouseSequences(val);

    const nextPasteState = updatePasteState(input, sanitizedVal, {
      isPasted,
      pastePrefixLength,
      pasteSuffixLength,
    });
    setIsPasted(nextPasteState.isPasted);
    setPastePrefixLength(nextPasteState.pastePrefixLength);
    setPasteSuffixLength(nextPasteState.pasteSuffixLength);
    setInput(sanitizedVal);
    if (lastTabPrefix) {
      const suggs = getSuggestions(lastTabPrefix);
      if (!suggs.includes(sanitizedVal) && sanitizedVal !== lastTabPrefix) {
        setLastTabPrefix(null);
      }
    }
    if (
      (activeWizard?.type === "model" ||
        (activeWizard?.type === "login" && (activeWizard.step === 8 || activeWizard.step === 14)) ||
        activeWizard?.type === "workspace") &&
      wizardOptions.length > 0
    ) {
      setWizardSelectedIndex(0);
    }
    const inputDurationMs = performance.now() - inputStart;
    if (inputDurationMs > 30) {
      logHang("handleInputChange slow execution", {
        durationMs: Number(inputDurationMs.toFixed(2)),
        valLength: val.length,
        isPasted
      });
    }
  }, [input, lastTabPrefix, activeWizard, wizardOptions, isPasted, pastePrefixLength, pasteSuffixLength]);

  const getWizardQuestion = () => {
    if (!activeWizard) return null;
    if (activeWizard.type === "login") {
      if (activeWizard.step === 1) return "Select whether to view configured providers or create a new one.";
      if (activeWizard.step === 2) return "Select the provider type to configure.";
      if (activeWizard.step === 3) return "Enter a name for the provider profile (or press Enter for default).";
      if (activeWizard.step === 4) return "Enter the custom endpoint base URL.";
      if (activeWizard.step === 5) return "Paste the API key for this provider.";
      if (activeWizard.step === 6) return "Select a provider from the configured list.";
      if (activeWizard.step === 7) return "Select whether to test the provider connection first.";
      if (activeWizard.step === 8) return "Select an available model (type to filter).";
      if (activeWizard.step === 9) return "Type a test message to send to the model.";
      if (activeWizard.step === 10) return "Select the technology stack for the new project.";
      if (activeWizard.step === 11) return "Enter the project name (or press Enter for folder default).";
      if (activeWizard.step === 12) return "Enter a short project description.";
      if (activeWizard.step === 13) return "Describe the project you want to build; AI will create a specification.";
      if (activeWizard.step === 14) return "Select the provider to remove using arrows and Enter.";
      if (activeWizard.step === 15) return "Confirm deletion of the selected provider.";
      if (activeWizard.step === 20) return "Waiting for the OAuth login in your browser — this screen updates automatically.";

    }
    if (activeWizard.type === "model") {
      if (activeWizard.step === 1) return "Select model configuration option.";
      if (activeWizard.step === 2) return "Select provider for model tier.";
      if (activeWizard.step === 3) return "Select a configured provider profile, or create a new one.";
      if (activeWizard.step === 6) return "Enter a name for the new provider profile.";
      if (activeWizard.step === 7) return "Enter the custom endpoint base URL.";
      if (activeWizard.step === 8) return "Paste the API key for the new provider profile.";
      if (activeWizard.step === 15 || activeWizard.step === 24 || activeWizard.step === 34) return "Select an available model (type to filter).";
      if (activeWizard.step === 70) return "Waiting for the OAuth login in your browser — this screen updates automatically.";
      if (activeWizard.step === 60 || activeWizard.step === 61 || activeWizard.step === 62) {
        const modelName = activeWizard.data.tempModelName || activeWizard.data.tempFinalModelName || "";
        const cleanName = modelName.includes("@") ? modelName.split("@")[1] : modelName;
        return `Does the model "${cleanName}" support vision/image inputs?`;
      }
    }
    if (activeWizard.type === "question") {
      return pendingQuestion?.question || "Select an option or type a custom answer.";
    }
    if (activeWizard.type === "workspace") {
      if (activeWizard.step === 1) return "Select a workspace option using arrows and Enter.";
      if (activeWizard.step === 2) return "Select a workspace directory to switch to.";
      if (activeWizard.step === 3) return "Enter the directory path of the new workspace:";
      if (activeWizard.step === 6) return "Enter a friendly display name for the new workspace:";
      if (activeWizard.step === 4) return "Select a workspace directory to remove.";
      if (activeWizard.step === 5) return "Confirm removal of the selected workspace.";
      if (activeWizard.step === 7) return "Select a workspace chain to manage or create a new one.";
      if (activeWizard.step === 8) return "Select an action for the chosen workspace chain.";
      if (activeWizard.step === 9) return "Enter a name for the new workspace chain:";
      if (activeWizard.step === 10) return "Enter a new name for the workspace chain:";
      if (activeWizard.step === 11) return "Select a workspace to add as a node:";
      if (activeWizard.step === 12) return "Select a role for the new node:";
      if (activeWizard.step === 13) return "Select a node to remove from the chain:";
      if (activeWizard.step === 14) return "Confirm deletion of the workspace chain.";
      if (activeWizard.step === 15) return "Enter directory path or SSH target for the new node:";
      if (activeWizard.step === 20) return "Enter a name for your new workspace project:";
      if (activeWizard.step === 21) return "Enter destination directory (or press Enter for default):";
      if (activeWizard.step === 23) return "Select project template (Empty Project recommended):";
      if (activeWizard.step === 22) return "Select whether to switch to the new workspace now:";
    }
    if (activeWizard.type === "permission") {
      return pendingPermission?.description || "Allow or deny this action.";
    }
    return null;
  };

  const getWizardPlaceholder = () => {
    if (!activeWizard) return "Type a message or /help (Ctrl+V: paste image)...";
    if (activeWizard.type === "skills") {
      if (activeWizard.step === 1) return "🔍 Search skills (type to filter, arrows to navigate, Enter to select)...";
      if (activeWizard.step === 2) return "Select action using arrows and Enter (Esc: Back)...";
    }
    if (activeWizard.type === "login") {
      if (activeWizard.step === 1) return "Select option using arrows and Enter (Esc: Cancel)...";
      if (activeWizard.step === 2) return "Select provider template using arrows and Enter (Esc: Back)...";
      if (activeWizard.step === 3) return "Enter config profile name (or press Enter for default, Esc: Back)...";
      if (activeWizard.step === 4) return "Enter Custom Base URL (Esc: Back)...";
      if (activeWizard.step === 5) return "Paste API key (Esc: Back)...";
      if (activeWizard.step === 6) return "Select provider using arrows and Enter (Esc: Cancel)...";
      if (activeWizard.step === 7) return "Select option using arrows and Enter (Esc: Back)...";
      if (activeWizard.step === 8) return "🔍 Search models (type to filter, arrows to navigate, Enter to select)...";
      if (activeWizard.step === 9) return "Type your test message and press Enter...";
      if (activeWizard.step === 10) return "Select option using arrows and Enter (Esc: Cancel)...";
      if (activeWizard.step === 11) return "Enter project name (press Enter for folder default, Esc: Back)...";
      if (activeWizard.step === 12) return "Enter project description (press Enter for default, Esc: Back)...";
      if (activeWizard.step === 13) return "Describe the project (e.g. CLI tool in Rust, Esc: Back)...";
      if (activeWizard.step === 14) return "Select provider to delete using arrows and Enter (Esc: Back)...";
      if (activeWizard.step === 15) return "Confirm deletion using arrows and Enter (Esc: Back)...";
    }
    if (activeWizard.type === "model") {
      if (activeWizard.step === 1) return "Select option using arrows and Enter...";
      if (activeWizard.step === 2) return "Enter provider number or select using arrows...";
      if (activeWizard.step === 20) return "Type preset name and press Enter (or type 'back' to go back)...";
      if (activeWizard.step === 21) return "Type preset description and press Enter (or type 'back' to go back)...";
      if (activeWizard.step === 22 || activeWizard.step === 32) return "Select tier option using arrows and Enter...";
      if (activeWizard.step === 23 || activeWizard.step === 33) return "Select provider using arrows and Enter...";
      if (activeWizard.step === 3 || activeWizard.step === 25 || activeWizard.step === 35) return "🔍 Search profiles (type to filter, arrows to navigate, Enter to select)...";
      if (activeWizard.step === 15 || activeWizard.step === 24 || activeWizard.step === 34) return "🔍 Search models (type to filter, arrows to navigate, Enter to select)...";
      if (activeWizard.step === 4 || activeWizard.step === 30 || activeWizard.step === 40) return "🔍 Search presets (type to filter, arrows to navigate, Enter to select)...";
      if (activeWizard.step === 31) return "Type new description and press Enter (or type 'back' to go back)...";
      if (activeWizard.step === 41) return "Select confirmation using arrows and Enter...";
      if (activeWizard.step === 50) return "Select agent tier using arrows and Enter...";
      if (activeWizard.step === 60 || activeWizard.step === 61 || activeWizard.step === 62) return "Select Yes or No using arrows and Enter...";
      if (activeWizard.step === 6) return "Enter config profile name (or press Enter for default)...";
      if (activeWizard.step === 7) return "Enter Custom Base URL...";
      if (activeWizard.step === 8) return "Paste API key...";
      return wizardOptions.length > 0
        ? "🔍 Search models (type to filter, arrows to navigate, Enter to select)..."
        : "Enter model name (e.g. google/gemini-2.5-flash)...";
    }
    if (activeWizard.type === "workspace") {
      if (activeWizard.step === 1) return "Select workspace option using arrows and Enter (Esc: Cancel)...";
      if (activeWizard.step === 2) return "🔍 Search workspaces (type to filter, arrows to navigate, Enter to select)...";
      if (activeWizard.step === 3) return "Enter workspace directory path and press Enter...";
      if (activeWizard.step === 6) return "Enter workspace display name (or press Enter for default)...";
      if (activeWizard.step === 4) return "🔍 Search workspaces to remove (type to filter, Enter to select)...";
      if (activeWizard.step === 5) return "Select confirmation using arrows and Enter...";
      if (activeWizard.step === 7) return "🔍 Search workspace chains (type to filter, Enter to select)...";
      if (activeWizard.step === 8) return "Select action using arrows and Enter (Esc: Back)...";
      if (activeWizard.step === 9) return "Enter workspace chain name and press Enter...";
      if (activeWizard.step === 10) return "Enter new chain name and press Enter...";
      if (activeWizard.step === 11) return "🔍 Search workspaces (type to filter, arrows to navigate, Enter to select)...";
      if (activeWizard.step === 12) return "Select role using arrows and Enter (Esc: Back)...";
      if (activeWizard.step === 13) return "Select node using arrows and Enter (Esc: Back)...";
      if (activeWizard.step === 14) return "Select confirmation using arrows and Enter...";
      if (activeWizard.step === 15) return "Enter node path or user@host:port/path target and press Enter...";
      if (activeWizard.step === 20) return "Type project name and press Enter (Esc: Back)...";
      if (activeWizard.step === 21) return "Type target directory or press Enter for default (Esc: Back)...";
      if (activeWizard.step === 23) return "Select template using arrows and Enter (Esc: Back)...";
      if (activeWizard.step === 22) return "Select option using arrows and Enter...";
    }
    if (activeWizard.type === "question") {
      if (pendingQuestion?.inputType === "password") return "Enter password (hidden) and press Enter...";
      if (pendingQuestion?.inputType === "text") return "Type answer and press Enter...";
      if (activeWizard.step === 2) return "Type custom answer and press Enter...";
      return "Select option using arrows and Enter, or choose Custom...";
    }
    if (activeWizard.type === "resume") {
      return "🔍 Search sessions (type to filter by keyword or session ID, arrows to navigate, Enter to load)...";
    }
    return "Enter value...";
  };

  const suggestions = (activeWizard && activeWizard.type !== "question" && activeWizard.type !== "model") ? [] : getSuggestions(lastTabPrefix || input);

  // Bind Keyboard Handler Hook
  useKeyboardHandler({
    input,
    setInput,
    isProcessing,
    setIsProcessing,
    isExecutingTool,
    setIsExecutingTool,
    activeWizard,
    setActiveWizard,
    wizardOptions,
    setWizardOptions,
    wizardSelectedIndex,
    setWizardSelectedIndex,
    wizardSelectedSet,
    setWizardSelectedSet,
    checkpointsList,
    setCheckpointsList,
    lines,
    setLines,
    addLine,
    history,
    setHistory,
    reloadInputHistoryForWorkspace,
    historyIndex,
    setHistoryIndex,
    tempInput,
    setTempInput,
    scrollOffset,
    setScrollOffset,
    focusedResponseIndex,
    setFocusedResponseIndex,
    focusedResponseOffset,
    setFocusedResponseOffset,
    focusMode,
    setFocusMode,
    historySelectedIndex,
    setHistorySelectedIndex,
    subagentsScrollOffset,
    setSubagentsScrollOffset,
    subagentsSelectedIndex,
    setSubagentsSelectedIndex,
    viewedSubagentId,
    setViewedSubagentId,
    subagentViewScroll,
    setSubagentViewScroll,
    persistedSubagentIds: persistedOnlyIds,
    procsScrollOffset,
    setProcsScrollOffset,
    procsSelectedIndex,
    setProcsSelectedIndex,
    terminalHeight,
    terminalWidth,
    agentRef,
    pendingPermission,
    setPendingPermission,
    pendingQuestion,
    setPendingQuestion,
    handleWizardSubmit,
    handleSubmit,
    handlePermissionResponse,
    openLatestTruncatedResponse,
    stopRunningSubagents,
    scrollChat,
    setContextLimit,
    setActiveModel: applyActiveModel,
    exit,
    isPasted,
    setIsPasted,
    pastePrefixLength,
    pasteSuffixLength,
    lastTabPrefix,
    setLastTabPrefix,
    commands,
    suggestions,
    visibleLinePositions,
    toggleLineExpand,
    toggleChildExpand,
    toggleThinkingExpand,
    expandCursorRef,
    setSessionId,
    onSessionPath,
    submitDialogOpen: !!pendingSubmitMessage,
  });

  // Handle active outputs
  const [activeToolOutput, setActiveToolOutput] = useState("");
  useEffect(() => {
    return subscribeToActiveOutput((out) => {
      setActiveToolOutput(out);
    });
  }, []);

  // Track when the current agent run started so the submit dialog can show a
  // live elapsed clock. Derived from isProcessing transitions to avoid
  // touching every setIsProcessing(true) call site.
  useEffect(() => {
    if (isProcessing) {
      setRunStartedAt((prev) => prev ?? Date.now());
    } else {
      setRunStartedAt(null);
    }
  }, [isProcessing]);

  useEffect(() => {
    if (!isExecutingTool || !toolTimeout || !toolStartTime) {
      return;
    }
    const interval = setInterval(() => {
      const elapsed = Date.now() - toolStartTime;
      const remaining = Math.max(0, Math.ceil((toolTimeout - elapsed) / 1000));
      setTimeLeft(remaining);
    }, 1000);
    return () => clearInterval(interval);
  }, [isExecutingTool, toolTimeout, toolStartTime]);

  // Handle events and inits
  const handleEvent = useCallback(
    (event: AgentEvent) => {
      switch (event.type) {
        case "text": {
          if (streamTimeoutRef.current) {
            clearTimeout(streamTimeoutRef.current);
            streamTimeoutRef.current = null;
          }
          if (isRetryStatusBanner(event.content)) {
            // A new attempt's banner replaces the previous attempt's status line
            // instead of stacking one status line per retry.
            streamBufferRef.current = stripTrailingRetryStatusLines(streamBufferRef.current);
            textStreamCleaner.reset();
          }

          if (event.content.startsWith("\r") && !event.content.startsWith("\r\n")) {
            const tickContent = event.content.replace(/^\r/, "");
            // Countdown ticks rewrite the trailing retry status line in place so
            // the banner the user reads ("Retrying in 5s (attempt 1/5)...") is
            // the line whose number actually moves. A tick that starts on a
            // clean buffer gets a line of its own.
            if (/Retrying in \d+s\.\.\./.test(tickContent)) {
              streamBufferRef.current = applyRetryCountdownTick(streamBufferRef.current, tickContent);
              textStreamCleaner.reset();
            } else {
              const lastNewlineIdx = streamBufferRef.current.lastIndexOf("\n");
              const lineStart = lastNewlineIdx === -1 ? 0 : lastNewlineIdx + 1;
              streamBufferRef.current = streamBufferRef.current.slice(0, lineStart) + tickContent;
              textStreamCleaner.reset();
            }
          } else {
            // The retry status is transient: real content means the retried
            // attempt succeeded, so the banner and its countdown go away
            // instead of staying pinned above the answer.
            const withoutStatus = stripTrailingRetryStatusLines(streamBufferRef.current);
            if (withoutStatus !== streamBufferRef.current) {
              streamBufferRef.current = withoutStatus;
              textStreamCleaner.reset();
            }
            streamBufferRef.current += event.content;
          }

          // Throttle state updates to at most once every 65ms (~15 FPS) to prevent Ink render overload.
          const now = Date.now();
          if (now - lastStreamUpdateRef.current > 65) {
            setStreamDisplay(textStreamCleaner.clean(streamBufferRef.current));
            lastStreamUpdateRef.current = now;
            if (deferredStreamTimeoutRef.current) {
              clearTimeout(deferredStreamTimeoutRef.current);
              deferredStreamTimeoutRef.current = null;
            }
          } else {
            // Schedule a deferred update for the trailing characters if not already scheduled.
            if (!deferredStreamTimeoutRef.current) {
              deferredStreamTimeoutRef.current = setTimeout(() => {
                setStreamDisplay(textStreamCleaner.clean(streamBufferRef.current));
                lastStreamUpdateRef.current = Date.now();
                deferredStreamTimeoutRef.current = null;
              }, 65);
            }
          }
          break;
        }
        case "reasoning": {
          if (streamTimeoutRef.current) {
            clearTimeout(streamTimeoutRef.current);
            streamTimeoutRef.current = null;
          }
          reasoningBufferRef.current += event.content;
          
          const now = Date.now();
          if (now - lastReasoningUpdateRef.current > 65) {
            setReasoningDisplay(reasoningBufferRef.current);
            lastReasoningUpdateRef.current = now;
            if (deferredReasoningTimeoutRef.current) {
              clearTimeout(deferredReasoningTimeoutRef.current);
              deferredReasoningTimeoutRef.current = null;
            }
          } else {
            if (!deferredReasoningTimeoutRef.current) {
              deferredReasoningTimeoutRef.current = setTimeout(() => {
                setReasoningDisplay(reasoningBufferRef.current);
                lastReasoningUpdateRef.current = Date.now();
                deferredReasoningTimeoutRef.current = null;
              }, 65);
            }
          }
          break;
        }
        case "tool_start": {
          if (streamTimeoutRef.current) {
            clearTimeout(streamTimeoutRef.current);
            streamTimeoutRef.current = null;
          }
          const content = streamBufferRef.current.trim();
          const reasoning = reasoningBufferRef.current.trim();
          const effectiveContent = stripTrailingRetryStatusLines(content).trim();
          if (effectiveContent || reasoning) {
            flushBuffer();
          } else {
            streamBufferRef.current = "";
            reasoningBufferRef.current = "";
            textStreamCleaner.reset();
            reasoningStreamCleaner.reset();
            setStreamDisplay("");
            setReasoningDisplay("");
          }
          const timeoutArg = event.toolCall.args?.timeout;
          if (typeof timeoutArg === "number") {
            setToolTimeout(timeoutArg);
            setToolStartTime(Date.now());
            setTimeLeft(Math.ceil(timeoutArg / 1000));
          } else {
            setToolTimeout(null);
            setToolStartTime(null);
            setTimeLeft(null);
          }
          setIsExecutingTool(true);
          setActiveToolName(event.toolCall.name);
          setActiveToolDesc(event.description || "");
          let prefixEmoji = "⚡";
          let customTitle = event.description;
          if (event.toolCall.name === "read" && typeof event.toolCall.args.filePath === "string") {
            const filePath = event.toolCall.args.filePath;
            if (filePath.includes("skills") && filePath.endsWith("SKILL.md")) {
              prefixEmoji = "📖";
              const parts = filePath.replace(/\\/g, "/").split("/");
              const skillName = parts[parts.length - 2] || "unknown";
              customTitle = `[SKILL] Loading instructions for: ${skillName}`;
            }
          }
          addToolChild({
            type: "tool_start",
            content: `${prefixEmoji} ${customTitle}\n   Detail: ${event.toolCall.name}(${formatArgs(event.toolCall.args)})`,
            timestamp: Date.now(),
          });
          break;
        }
        case "tool_progress": {
          const { message } = event;
          setLines((prev) => {
            for (let i = prev.length - 1; i >= 0; i--) {
              if (prev[i].type === "assistant") {
                const children = prev[i].children;
                if (children && children.length > 0) {
                  for (let c = children.length - 1; c >= 0; c--) {
                    if (children[c].type === "tool_start" && !children[c].mergedResult) {
                      const updated = [...prev];
                      const parent = { ...updated[i] };
                      const updatedChildren = [...children];
                      updatedChildren[c] = {
                        ...updatedChildren[c],
                        content: updatedChildren[c].content + "\n" + message,
                      };
                      parent.children = updatedChildren;
                      updated[i] = parent;
                      return updated;
                    }
                  }
                }
                break;
              }
            }
            return prev;
          });
          break;
        }
        case "tool_end": {
          setIsExecutingTool(false);
          setActiveToolName("");
          setActiveToolDesc("");
          setToolTimeout(null);
          setToolStartTime(null);
          setTimeLeft(null);
          const r = event.toolResult;
          let prefixEmojiEnd = r.isError ? "✗" : "✓";
          let customTitleEnd = event.description;
          if (r.name === "read" && typeof event.description === "string") {
            const desc = event.description;
            if (desc.includes("skills") && desc.endsWith("SKILL.md")) {
              prefixEmojiEnd = r.isError ? "🚨" : "📖";
              const parts = desc.replace(/\\/g, "/").split("/");
              const skillName = parts[parts.length - 2] || "unknown";
              customTitleEnd = `[SKILL] Loaded instructions for: ${skillName}`;
            }
          }

          // Build result content — for bulk tools, list all files instead of truncating raw output
          let resultContent: string;
          if (r.isError) {
            resultContent = `Detail: ${r.result}`;
          } else {
            const tcArgs = event.toolCall?.args;
            // Bulk read: filePaths array with 2+ entries
            if (
              tcArgs?.filePaths &&
              Array.isArray(tcArgs.filePaths) &&
              tcArgs.filePaths.length > 1
            ) {
              const paths: string[] = tcArgs.filePaths.map((p: any) =>
                typeof p === "string" ? p : (p?.path ?? String(p))
              );
              resultContent = `Output: Read ${paths.length} files:\n${paths.map((p) => `  ${p}`).join("\n")}`;
            // Bulk edit: edits array with multiple unique file paths
            } else if (
              tcArgs?.edits &&
              Array.isArray(tcArgs.edits) &&
              tcArgs.edits.length > 0
            ) {
              const uniquePaths = Array.from(
                new Set(tcArgs.edits.map((e: any) => e.filePath ?? e.path).filter(Boolean))
              ) as string[];
              if (uniquePaths.length > 1) {
                resultContent = `Output: Edited ${uniquePaths.length} files:\n${uniquePaths.map((p) => `  ${p}`).join("\n")}`;
              } else {
                resultContent = `Output: ${r.result.slice(0, 500)}${r.result.length > 500 ? "..." : ""}`;
              }
            // Bulk write: files array with 2+ entries
            } else if (
              tcArgs?.files &&
              Array.isArray(tcArgs.files) &&
              tcArgs.files.length > 1
            ) {
              const paths = Array.from(
                new Set(tcArgs.files.map((f: any) => f.filePath ?? f.path).filter(Boolean))
              ) as string[];
              resultContent = `Output: Wrote ${paths.length} files:\n${paths.map((p) => `  ${p}`).join("\n")}`;
            // Bulk patch: patches array with 2+ entries
            } else if (
              tcArgs?.patches &&
              Array.isArray(tcArgs.patches) &&
              tcArgs.patches.length > 1
            ) {
              const paths = Array.from(
                new Set(tcArgs.patches.map((p: any) => p.filePath ?? p.path).filter(Boolean))
              ) as string[];
              resultContent = `Output: Patched ${paths.length} files:\n${paths.map((p) => `  ${p}`).join("\n")}`;
            } else {
              // Default: truncate raw output
              resultContent = `Output: ${r.result.slice(0, 500)}${r.result.length > 500 ? "..." : ""}`;
            }
          }

          // Patch the matching tool_start child with the result — no separate tool_end child needed
          patchLastToolStart({
            isError: !!r.isError,
            content: resultContent,
            description: customTitleEnd,
          });
          break;
        }


        case "error":
          if (streamTimeoutRef.current) {
            clearTimeout(streamTimeoutRef.current);
            streamTimeoutRef.current = null;
          }
          if (deferredStreamTimeoutRef.current) {
            clearTimeout(deferredStreamTimeoutRef.current);
            deferredStreamTimeoutRef.current = null;
          }
          if (deferredReasoningTimeoutRef.current) {
            clearTimeout(deferredReasoningTimeoutRef.current);
            deferredReasoningTimeoutRef.current = null;
          }
          setIsExecutingTool(false);
          setToolTimeout(null);
          setToolStartTime(null);
          setTimeLeft(null);
          flushBuffer();
          streamBufferRef.current = "";
          reasoningBufferRef.current = "";
          textStreamCleaner.reset();
          reasoningStreamCleaner.reset();
          setStreamDisplay("");
          setReasoningDisplay("");
          addLine({
            type: "error",
            content: `Error: ${event.message}`,
            timestamp: Date.now(),
          });
          appendLastPromptRecap();
          break;
        case "done":
          if (streamTimeoutRef.current) {
            clearTimeout(streamTimeoutRef.current);
            streamTimeoutRef.current = null;
          }
          flushBuffer();
          streamBufferRef.current = "";
          reasoningBufferRef.current = "";
          textStreamCleaner.reset();
          reasoningStreamCleaner.reset();
          setStreamDisplay("");
          setReasoningDisplay("");
          setIsExecutingTool(false);
          setToolTimeout(null);
          setToolStartTime(null);
          setTimeLeft(null);
          setIsProcessing(false);
          appendLastPromptRecap();
          break;
        case "goal_done":
          setGoalMode(null);
          addLine({
            type: "system",
            content: `🎯 GOAL MODE ${{ complete: "COMPLETED", aborted: "CANCELLED", maxed: "LIMIT REACHED", error: "FAILED", incomplete: "INCOMPLETE" }[event.status]}\n   Goal: "${event.goal}"\n   ${event.summary}`,
            timestamp: Date.now(),
          });
          break;
        case "token_usage":
          setTokensUp((prev) => prev + (event.promptTokens || 0));
          setTokensDown((prev) => prev + (event.completionTokens || 0));
          setLastPromptTokens(event.promptTokens || 0);
          if (event.durationMs && event.completionTokens > 0) {
            const speed = (event.completionTokens || 0) / (event.durationMs / 1000);
            setLastSpeed(speed);
          }
          break;
        case "checkpoint_auto":
          addLine({
            type: "system",
            content: `Auto-checkpoint: ${event.name} [${event.id}]`,
            timestamp: Date.now(),
            // Background bookkeeping: render dimmer so it recedes behind real output.
            dim: true,
          });
          break;
        case "advisor_warning": {
          flushBuffer();
          const icon = event.action === "pause_execution" ? "❌" : "⚠️";
          const label = event.action === "pause_execution" ? "Critical" : "Warning";
          addLine({
            type: "system",
            content: `${icon} [Advisor - Health Score: ${event.healthScore}%] ${label}: ${event.message}`,
            timestamp: Date.now(),
          });
          break;
        }
        case "model_download": {
          const { modelName, status, progress } = event;
          if (modelName === "classifier") {
            if (status === "downloading" || status === "progress") {
              setClassifierStatus("loading");
            } else if (status === "loaded") {
              setClassifierStatus("online");
            }
          }

          setLines((prev) => {
            const updated = [...prev];
            const searchKey = `Downloading local ${modelName} model`;
            for (let i = updated.length - 1; i >= 0; i--) {
              if (updated[i].type === "system" && (updated[i].content.includes(searchKey) || updated[i].content.includes(`Local ${modelName} model`))) {
                if (status === "progress" && typeof progress === "number") {
                  updated[i] = {
                    ...updated[i],
                    content: `⏳ Downloading local ${modelName} model: ${progress.toFixed(1)}%`,
                  };
                } else if (status === "loaded") {
                  updated[i] = {
                    ...updated[i],
                    content: `✅ Local ${modelName} model loaded successfully.`,
                  };
                }
                return updated;
              }
            }
            let initialContent = "";
            if (status === "downloading") {
              initialContent = `⏳ Downloading local ${modelName} model (~${modelName === "embedding" ? "100MB" : "66MB"}) to cache...`;
            } else if (status === "progress" && typeof progress === "number") {
              initialContent = `⏳ Downloading local ${modelName} model: ${progress.toFixed(1)}%`;
            } else {
              return prev;
            }
            updated.push({
              type: "system",
              content: initialContent,
              timestamp: Date.now(),
            });
            return updated;
          });
          break;
        }
      }
    },
    [flushBuffer, addLine, addToolChild]
  );

  const permissionHandler: PermissionHandler = useCallback(
    (toolCall: ToolCall, description: string) => {
      // In Full YOLO mode, auto-approve all operations system-wide
      if (isFullYoloMode()) {
        return Promise.resolve(true);
      }
      // In scoped YOLO mode, auto-approve actions within project and 1 parent level above, unless targeting model-config.json
      if (isYoloMode() && isToolCallWithinYoloScope(toolCall, workspacePath || process.cwd()) && !description.includes("model-config.json")) {
        return Promise.resolve(true);
      }

      return new Promise<boolean | "session">((resolve) => {
        // model-config.json is always protected — no session-level bypass option
        const isModelCfgAccess = description.includes("model-config.json");
        // .env files are sensitive but can be session-scoped (user might be doing env-related work)
        const isEnvFileAccess = description.includes(".env file");
        const isCmd = ["bash", "run_command", "run_background_process"].includes(toolCall.name);
        const isFileWriteAccess = ["write", "write_to_file", "edit", "replace_file_content", "multi_replace_file_content", "apply_patch"].includes(toolCall.name);
        const options = isModelCfgAccess
          ? ["Allow Access (one-time)", "Deny Access"]
          : isEnvFileAccess
          ? ["Allow Access (one-time)", "Allow for This Session", "Deny Access"]
          : isCmd
          ? ["Allow Command Execution", "Allow for This Session", "Deny Command Execution"]
          : isFileWriteAccess
          ? ["Allow File Write (one-time)", "⚠️ Allow All File Writes This Session", "Deny File Write"]
          : ["Allow File/Directory Access", "Allow for This Session", "Deny File/Directory Access"];
        setPendingPermission({ toolCall, description, resolve });
        setWizardOptions(options);
        setWizardSelectedIndex(0);
        setActiveWizard({
          type: "permission",
          step: 1,
          data: {},
        });
      });
    },
    []
  );  const questionHandler: QuestionHandler = useCallback(
    (question: string | QuestionItem[], options?: string[], isMultiSelect?: boolean, initialCheckedIndices?: number[], inputType?: "select" | "text" | "password") => {
      return new Promise<any>((resolve) => {
        if (Array.isArray(question)) {
          const questions = question;
          const answers = new Array(questions.length).fill("");
          const q0 = questions[0];
          const effectiveInputType = inputType || q0.inputType;
          const isTextMode = effectiveInputType === "text" || effectiveInputType === "password";
          const hasOptions = !isTextMode && Array.isArray(q0.options) && q0.options.length > 0;
          const allOptions = hasOptions ? [...q0.options, "Custom..."] : [];
          setPendingQuestion({ question: q0.question, options: allOptions, resolve, inputType: effectiveInputType });
          setWizardOptions(allOptions);
          setWizardSelectedIndex(0);
          setWizardSelectedSet(initialCheckedIndices ? new Set(initialCheckedIndices) : new Set());
          setActiveWizard({
            type: "question",
            step: hasOptions ? 1 : 2,
            data: { question: q0.question },
            isMultiSelect: q0.isMultiSelect,
            questions,
            currentQuestionIndex: 0,
            answers,
          });
        } else {
          const isTextMode = inputType === "text" || inputType === "password";
          const hasOptions = !isTextMode && Array.isArray(options) && options.length > 0;
          const allOptions = hasOptions ? [...options, "Custom..."] : [];
          setPendingQuestion({ question, options: allOptions, resolve, inputType });
          setWizardOptions(allOptions);
          setWizardSelectedIndex(0);
          setWizardSelectedSet(initialCheckedIndices ? new Set(initialCheckedIndices) : new Set());
          setActiveWizard({
            type: "question",
            step: hasOptions ? 1 : 2,
            data: { question },
            isMultiSelect,
          });
        }
      });
    },
    []
  );
  const activeWizardRef = useRef(activeWizard);
  activeWizardRef.current = activeWizard;
  const pendingPermissionRef = useRef(pendingPermission);
  pendingPermissionRef.current = pendingPermission;
  const pendingQuestionRef = useRef(pendingQuestion);
  pendingQuestionRef.current = pendingQuestion;
  const isProcessingRef = useRef(isProcessing);
  isProcessingRef.current = isProcessing;
  const isExecutingToolRef = useRef(isExecutingTool);
  isExecutingToolRef.current = isExecutingTool;

  useEffect(() => {
    registerQuestionHandler(questionHandler);
    let cancelled = false;
    let sigintHandler: (() => void) | null = null;
    void (async () => {
      let agent: any;
      let usedFallback = false;
      const backend = (process.env.SUPERAGENT_TUI_BACKEND || "core").toLowerCase();
      if (backend !== "ts") {
        try {
          const [{ RemoteCoreAgent, waitForCoreReady }, { resolveNativeCoreBinary }] = await Promise.all([
            import("./core/remoteCoreAgent.js"),
            import("./core/runtime/nativeCoreSpawn.js"),
          ]);
          const hasCoreBinary = Boolean(resolveNativeCoreBinary());
          const coreReady = await waitForCoreReady(hasCoreBinary ? 15000 : 750);
          if (coreReady) {
            agent = new RemoteCoreAgent(handleEvent, permissionHandler, questionHandler);
          }
        } catch {}
      }
      if (cancelled) return;
      if (!agent) {
        const { Agent: AgentCtor } = await import("./core/agent.js");
        if (cancelled) return;
        agent = new AgentCtor(handleEvent, permissionHandler, questionHandler);
        usedFallback = backend !== "ts";
      }
      agent.tier = "single";
      if (pendingPreferParallelOverrideRef.current !== undefined) {
        agent.preferParallelOverride = pendingPreferParallelOverrideRef.current;
        agent.initialPreferParallel = pendingPreferParallelOverrideRef.current;
        agent.initialPreferParallelReason = "user-toggle";
      }
      agentRef.current = agent as Agent;
      if (usedFallback || backend === "ts") {
        const reason = backend === "ts" ? "explicit-opt-in" : "core-unavailable";
        logCli("deprecated TS in-process core in use", {
          reason,
          corePort: process.env.SUPERAGENT_CORE_PORT ?? null,
        });
        addLine({
          type: "system",
          content:
            reason === "explicit-opt-in"
              ? "DEPRECATED: SUPERAGENT_TUI_BACKEND=ts runs the in-process TypeScript core. The Rust Core is the supported engine; this fallback is scheduled for removal."
              : "Native Core unavailable; using the DEPRECATED in-process TypeScript fallback engine. Start the Rust Core (superagent-core) to use the supported engine.",
          timestamp: Date.now(),
        });
      }
      void reloadInputHistoryForWorkspace();
      try {
        const initPath = agent.getCurrentHistoryFilePath();
        if (initPath) {
          setSessionId(path.basename(initPath, ".json"));
        }
      } catch {}

      // The native Rust Core owns sessions, evidence, and the turn engine;
      // this Ink process is its terminal frontend.

      const handleSigint = () => {
        if (stopRunningSubagents() > 0) {
          agent.abort("SIGINT");
          appendLastPromptRecap();
          setIsProcessing(false);
          setIsExecutingTool(false);
          setActiveToolName("");
          setActiveToolDesc("");
          setToolTimeout(null);
          setToolStartTime(null);
          setTimeLeft(null);
          clearActiveToolOutput();
          return;
        }
        if (activeWizardRef.current || pendingPermissionRef.current || pendingQuestionRef.current) {
          return;
        }
        if (agent.isAgentRunning() || agent.wasRunningBeforeAbort || isProcessingRef.current || isExecutingToolRef.current) {
          agent.abort("SIGINT");
          appendLastPromptRecap();
          setIsProcessing(false);
          setIsExecutingTool(false);
          setActiveToolName("");
          setActiveToolDesc("");
          setToolTimeout(null);
          setToolStartTime(null);
          setTimeLeft(null);
          clearActiveToolOutput();
          import("./core/remoteAgent/museWatcher.js").then(({ abortActiveMuseBatch }) => {
            abortActiveMuseBatch("User SIGINT");
          }).catch(() => {});
        } else {
          exit();
        }
      };
      process.on("SIGINT", handleSigint);
      sigintHandler = handleSigint;

      agent.loadHistory(autoResume)
        .catch((err: any) => {
          // A chat that belongs to another workspace is refused rather than
          // opened into this one. Show the reason and continue with a new chat.
          setLines((prev) => [
            ...prev,
            { type: "error", content: `⚠️  ${err?.message || String(err)}`, timestamp: Date.now() },
          ]);
          // Drop the refused identity so the retry opens a genuinely new chat
          // instead of resolving the same foreign session ID again.
          (agent as any).sessionId = undefined;
          (agent as any).currentHistoryFilePath = undefined;
          return agent.loadHistory(false);
        })
        .then(() => {
        const sessionPath = agent.getCurrentHistoryFilePath();
        onSessionPath?.(sessionPath);
        if (sessionPath) {
          setSessionId(path.basename(sessionPath, ".json"));
        }
        const msgs = agent.getHistory().getMessages();
        if (autoResume) {
          setLines(reconstructChatLines(msgs));
        } else {
          agent.getHistory().clear();
        }
        // Input history stays scoped to the active workspace (loaded from
        // the history DB above); never overwrite it with session inputs,
        // which may belong to a different project.
        void reloadInputHistoryForWorkspace();

        if (initialPrompt && initialPrompt.trim()) {
          const prompt = initialPrompt.trim();
          setLines((prev) => [
            ...prev,
            {
              type: "user",
              content: `❯ ${prompt}`,
              timestamp: Date.now(),
            },
          ]);
          if (isMuseRunnerActive()) {
            Promise.resolve(
              handleSlashCommand(`/muse ${prompt}`, {
                addLine,
                exit,
                agent,
                setIsProcessing,
                setLines,
                setHistory,
                setContextLimit,
                setActiveModel: applyActiveModel,
                setPreferParallelOverride: (val: boolean) => {
                  pendingPreferParallelOverrideRef.current = val;
                  agent.preferParallelOverride = val;
                },
                setInputHistory: setHistory,
                clearLines: () => {
                  setLines([]);
                },
                resetFooterStats,
                attachImage: handleAttachImage,
                pasteImage: handlePasteImage,
                setSessionId,
                onSessionPath,
              } as any)
            ).catch((err: any) => {
              addLine({
                type: "error",
                content: `[Muse Error]: ${err.message}`,
                timestamp: Date.now(),
              });
            });
            return;
          }
          setIsProcessing(true);
          streamBufferRef.current = "";
          reasoningBufferRef.current = "";
          textStreamCleaner.reset();
          reasoningStreamCleaner.reset();
          setStreamDisplay("");
          setReasoningDisplay("");
          agent.sendMessage(prompt).then(() => {
            // Turn complete; per-event UI state is already updated by handleEvent.
          });
        }
      });
    })().catch((err: any) => {
      if (!cancelled) {
        addLine({ type: "error", content: `Failed to initialize agent: ${err?.message || String(err)}`, timestamp: Date.now() });
      }
    });
    return () => {
      cancelled = true;
      if (sigintHandler) process.off("SIGINT", sigintHandler);
      registerQuestionHandler(null);
    };
  }, [handleEvent, permissionHandler, questionHandler, exit, autoResume, initialPrompt, stopRunningSubagents, onSessionPath, reloadInputHistoryForWorkspace]);

  useEffect(() => {
    const hasMessages = agentRef.current ? agentRef.current.getHistory().getMessages().length > 0 : false;
    onHistoryChange?.(hasMessages);
  }, [lines, onHistoryChange]);

  useEffect(() => {
    const handleResize = () => {
      setTerminalHeight(process.stdout.rows || 30);
      setTerminalWidth(process.stdout.columns || 80);
    };
    process.stdout.on("resize", handleResize);
    return () => {
      process.stdout.off("resize", handleResize);
    };
  }, []);

  // A finished turn is the moment branch/worktree data can change, so the
  // footer refreshes then instead of polling git every few seconds while idle.
  const [gitRefreshToken, setGitRefreshToken] = useState(0);
  const wasProcessingRef = useRef(false);
  useEffect(() => {
    if (wasProcessingRef.current && !isProcessing) {
      setGitRefreshToken((token) => token + 1);
    }
    wasProcessingRef.current = isProcessing;
  }, [isProcessing]);

  useEffect(() => {
    let active = true;
    const fetchGitData = async () => {
      const targetCwd = agentRef.current?.workingDirectory || process.cwd();
      try {
        const [branchRes, worktreeRes] = await Promise.all([
          execa("git", ["branch", "--show-current"], { cwd: targetCwd, reject: false, windowsHide: true }).catch(() => ({ stdout: "" })),
          execa("git", ["worktree", "list"], { cwd: targetCwd, reject: false, windowsHide: true }).catch(() => ({ stdout: "" }))
        ]);

        if (!active) return;

        let branch = branchRes.stdout?.trim() || "";
        if (!branch) {
          const shaRes = await execa("git", ["rev-parse", "--short", "HEAD"], { cwd: targetCwd, reject: false, windowsHide: true }).catch(() => ({ stdout: "" }));
          branch = shaRes.stdout?.trim() || "";
        }
        setGitBranch(branch);

        if (worktreeRes.stdout) {
          const lines = worktreeRes.stdout.split("\n").filter(Boolean);
          setWorktreeCount(lines.length);
        } else {
          setWorktreeCount(0);
        }
      } catch {
        if (active) setWorktreeCount(0);
      }
    };
    fetchGitData();
    // Two git processes on every tick cost ~100ms of CPU on Windows, and the
    // branch only moves when a turn runs. Poll slowly while idle and refresh
    // once a turn finishes through the token below.
    const interval = setInterval(fetchGitData, 60_000);
    return () => {
      active = false;
      clearInterval(interval);
    };
  }, [workspacePath, gitRefreshToken]);

  // Subscribe to lock status changes
  useEffect(() => {
    const updateLocks = () => {
      try {
        const stats = getLockStats(workspacePath);
        setActiveLocks(stats.totalActiveLocks);
      } catch (e) {
        // Ignore
      }
    };
    updateLocks();
    lockEventEmitter.on("lock_acquired", updateLocks);
    lockEventEmitter.on("lock_released", updateLocks);
    lockEventEmitter.on("lock_updated", updateLocks);
    lockEventEmitter.on("deadlock_recovered", updateLocks);
    return () => {
      lockEventEmitter.off("lock_acquired", updateLocks);
      lockEventEmitter.off("lock_released", updateLocks);
      lockEventEmitter.off("lock_updated", updateLocks);
      lockEventEmitter.off("deadlock_recovered", updateLocks);
    };
  }, [workspacePath]);

  // Subscribe to ContextManager compaction events so the user sees when
  // auto-compaction runs (previously silent). Re-subscribes when the agent
  // reference changes (session switch, etc).
  useEffect(() => {
    const cm = agentRef.current?.getContextManager?.();
    if (!cm || typeof cm.on !== "function") return;

    const handleCompactionComplete = (payload: {
      strategy?: string;
      tokensBefore?: number;
      tokensAfter?: number;
      messagesBefore?: number;
      messagesAfter?: number;
      metadata?: Record<string, unknown>;
    }) => {
      const strategy = payload.strategy || "unknown";
      const before = payload.tokensBefore ?? 0;
      const after = payload.tokensAfter ?? 0;
      const saved = Math.max(0, before - after);
      const msgBefore = payload.messagesBefore ?? 0;
      const msgAfter = payload.messagesAfter ?? 0;
      const reducedPct = before > 0 ? Math.round((saved / before) * 100) : 0;
      const usedFallback = (payload.metadata as any)?.usedFallback === true;
      const qScore = (payload.metadata as any)?.quality?.score;
      const qNote = typeof qScore === "number" ? `, quality ${qScore}/100` : "";
      const fallbackNote = usedFallback
        ? " (⚠️ heuristic fallback — lower quality, LLM unavailable)"
        : "";
      addLine({
        type: "system",
        content: `🧹 Context auto-compacted via "${strategy}": ${msgBefore}→${msgAfter} messages, ${before.toLocaleString()}→${after.toLocaleString()} tokens (saved ${saved.toLocaleString()} / ${reducedPct}%${qNote})${fallbackNote}`,
        timestamp: Date.now(),
      });
    };

    const handleCompactionStart = (payload: { strategy?: string }) => {
      addLine({
        type: "system",
        content: `⚙️ Compacting context via "${payload.strategy || "selected"}" strategy…`,
        timestamp: Date.now(),
      });
    };

    cm.on("compaction:start", handleCompactionStart);
    cm.on("compaction:complete", handleCompactionComplete);
    return () => {
      if (typeof cm.off === "function") {
        cm.off("compaction:start", handleCompactionStart);
        cm.off("compaction:complete", handleCompactionComplete);
      }
    };
    // Re-subscribe when the underlying agent changes; re-resolve the CM each run.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeModel]);

  // Sync scroll offsets on list length change
  useEffect(() => {
    const count = [...subagentInstances.values()].filter((s) => s.status === "running").length;
    if (subagentsScrollOffset >= count && count > 0) {
      setSubagentsScrollOffset(Math.max(0, count - maxSubagentsVisible));
    }
  }, [lines, subagentsScrollOffset]);

  useEffect(() => {
    const count = [...backgroundTasks.values()].filter((t) => !t.hasExited && !t.isHidden && isTaskInWorkspace(t.cwd, workspacePath)).length;
    if (procsScrollOffset >= count && count > 0) {
      setProcsScrollOffset(Math.max(0, count - maxProcsVisible));
    }
  }, [lines, procsScrollOffset, workspacePath]);

  // Sync background triggers/notifications
  useEffect(() => {
    const unsubTasks = subscribeToTasks(() => {
      const allTasks = Array.from(backgroundTasks.values());
      setRunningTasksCount(
        allTasks.filter((t) => !t.hasExited && !t.isHidden && isTaskInWorkspace(t.cwd, workspacePath)).length
      );
      let tasksChanged = false;
      allTasks.forEach((task) => {
        if (task.isDetachedWindow) return;
        if (task.hasExited && !(task as any).notified) {
          (task as any).notified = true;
          const msg = `⚙️ [BACKGROUND TASK NOTIFICATION]: Task ${task.id} ("${task.command}") has completed with exit code ${task.exitCode}!`;
          addLine({
            type: "system",
            content: msg,
            timestamp: Date.now()
          });

          if (task.notifyAgent && agentRef.current && !agentRef.current.isAgentRunning()) {
            setIsProcessing(true);
            addLine({
              type: "user",
              content: `❯ [SYSTEM TRIGGER] ${msg}`,
              timestamp: Date.now()
            });
            agentRef.current.sendMessage(msg).catch(() => {});
          }

          // Clean up completed headless tasks from the Map to prevent memory leaks
          backgroundTasks.delete(task.id);
          tasksChanged = true;
        }
      });
      if (tasksChanged) {
        notifyTasksChanged();
      }
    });

    const unsubSubagents = subscribeToSubagents(() => {
      setRunningSubagentsCount(
        Array.from(subagentInstances.values()).filter(
          (s) => s.status === "running" || s.status === "waiting"
        ).length
      );
      const activeList = Array.from(subagentInstances.values());
      activeList.forEach((inst) => {
        if (inst.status === "completed" && inst.result && !(inst as any).notified) {
          (inst as any).notified = true;
          const msg = `🤖 [SUBAGENT NOTIFICATION]: Subagent ${inst.id} (${inst.role}) has completed!\nReport Summary:\n${inst.result}`;
          addLine({
            type: "system",
            content: msg,
            timestamp: Date.now()
          });

          if (agentRef.current && !agentRef.current.isAgentRunning()) {
            setIsProcessing(true);
            addLine({
              type: "user",
              content: `❯ [SYSTEM TRIGGER] ${msg}`,
              timestamp: Date.now()
            });
            agentRef.current.sendMessage(msg).catch(() => {});
          }
        }
      });
    });

    const unsubSchedules = subscribeToSchedules((jobId, prompt) => {
      const msg = `⏳ [SCHEDULE NOTIFICATION]: Schedule job ${jobId} triggered! Prompt: ${prompt}`;
      addLine({
        type: "system",
        content: msg,
        timestamp: Date.now()
      });

      if (agentRef.current && !agentRef.current.isAgentRunning()) {
        setIsProcessing(true);
        addLine({
          type: "user",
          content: `❯ [SYSTEM TRIGGER] ${msg}`,
          timestamp: Date.now()
        });
        agentRef.current.sendMessage(msg).catch(() => {});
      }
    });

    return () => {
      unsubTasks();
      unsubSubagents();
      unsubSchedules();
    };
  }, [addLine, workspacePath]);

  // Setup layouts & heights calculation
  const messageCount = lines.filter((l) => l.type === "user" || l.type === "assistant").length;
  // Footer accounting is by conversation unit, not raw message count: one
  // "turn" per user prompt and one "step" per model loop iteration inside the
  // active turn (the Agent owns the step counter and resets it per turn).
  const turnCount = lines.filter((l) => l.type === "user").length;
  const stepCount = agentRef.current?.stepCount ?? 0;
  // Use the same tiktoken-backed estimator as the rest of the context
  // accounting, so the Ctx:% bar doesn't drift from the actual API usage
  // Live streaming updates every 40ms; use lightweight heuristic (chars / 4)
  // instead of invoking Tiktoken WASM encoding 25x/sec, which allocates
  // native string buffers and causes GC thrashing during active responses.
  const liveStreamTokens = useMemo(() => {
    if (!streamDisplay) return 0;
    return Math.ceil(streamDisplay.length / 4);
  }, [streamDisplay]);
  
  // Use ContextManager's TokenTracker for accurate context usage if available
  // History token recount hashes every message; do not rescan the entire
  // conversation for a keystroke or a streaming repaint. An agent phase
  // transition, completed log line, or tool-state change invalidates it.
  const tokenRecountKey = useMemo(() => {
    const historyMessages = agentRef.current?.getHistory ? agentRef.current.getHistory().getMessages() : [];
    return getContextRecountKey(historyMessages);
  }, [lines, isProcessing, isExecutingTool]);
  const baseContextUsage = useMemo(() => {
    const cm = agentRef.current?.getContextManager?.();
    if (cm && agentRef.current) {
      try {
        const breakdown = cm.estimateTokensForAll(agentRef.current.getHistory().getMessages());
        return breakdown.total;
      } catch {
        return null;
      }
    }
    return null;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tokenRecountKey]);
  const contextThreshold = useMemo(() => {
    const cm = agentRef.current?.getContextManager?.();
    if (!cm) return 0;
    try {
      return cm.getAdaptiveThreshold();
    } catch {
      return 0;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tokenRecountKey]);
  // The provider-reported prompt total is the honest context size: it includes
  // the system prompt and tool schemas the local transcript estimate omits, and
  // the Rust Core replica can read 0 between turns. Never let the estimate
  // override a real reported total.
  const activeContextUsage = resolveContextUsage(
    baseContextUsage,
    lastPromptTokens,
    liveStreamTokens,
  );

  // Below 500k windows the threshold is the normal 80% point, so the window
  // remains the honest denominator. Above that a working-set cap applies and
  // it becomes the number the user can actually act on.
  const contextCapActive =
    contextThreshold > 0 && contextLimit > 0 && contextThreshold < Math.floor(contextLimit * 0.75);
  const effectiveContextLimit = contextCapActive ? contextThreshold : contextLimit;
  const contextPercentage = parseFloat(effectiveContextLimit > 0 ? ((activeContextUsage / effectiveContextLimit) * 100).toFixed(2) : "0.00");

  const estimateMarkdownLines = (text: string, width: number): number => {
    let count = 0;
    const rawLines = text.split("\n");
    for (const l of rawLines) {
      count += Math.max(1, Math.ceil(l.length / width));
    }
    return count;
  };

  // Determine if current wizard step is a pure selection step (no text input needed)
  const isSelectionOnlyStep = (() => {
    if (!activeWizard) return false;
    if (activeWizard.type === "permission") return true;
    if (activeWizard.type === "resume") return true;
    if (activeWizard.type === "checkpoint") return true;
    if (activeWizard.type === "skills") return activeWizard.step !== 1;
    if (activeWizard.type === "question" && activeWizard.step !== 2) return true;
    if (activeWizard.type === "login") {
      // Steps 1,2,6,7,10,15 = pure selection; Step 8,14 = selection with search filter (needs input)
      return [1, 2, 6, 7, 10, 15].includes(activeWizard.step);
    }
    if (activeWizard.type === "model") {
      // Steps 15,24,34 = model search/filter (needs input); others with options are pure selection
      return [1, 2, 22, 23, 32, 33, 41, 50, 60, 61, 62].includes(activeWizard.step);
    }
    return false;
  })();

  // Account for input history panel height
  let historySectionHeight = 0;
  if (focusMode === "history") {
    const uniqueHistory = Array.from(new Set(history));
    if (uniqueHistory.length === 0) {
      historySectionHeight = 3;
    } else {
      const total = uniqueHistory.length;
      const maxVisible = 10;
      const half = Math.floor(maxVisible / 2);
      let startIdx = Math.max(0, historySelectedIndex - half);
      let endIdx = Math.min(total, startIdx + maxVisible);
      startIdx = Math.max(0, endIdx - maxVisible);
      const visibleCount = endIdx - startIdx;
      const hiddenAbove = startIdx;
      const hiddenBelow = total - endIdx;
      historySectionHeight = 2 + visibleCount;
      if (hiddenAbove > 0) historySectionHeight += 1;
      if (hiddenBelow > 0) historySectionHeight += 1;
    }
  }

  // --- Calculate section boundaries for mouse click detection ---
  // Layout from bottom: StatusBar(2 content lines + 1 marginTop = 3) + bottomChrome(content + margin) + ChatArea
  const statusBarTotalRows = 3;
  const mainContentHeight = Math.max(1, terminalHeight - statusBarTotalRows);

  // Agent section heights (for boundary calc)
  let subSectionHeight = 0;
  let procSectionHeight = 0;
  if (subagentRowsCount > 0) {
    subSectionHeight = collapsedSections.subagents
      ? 1
      : 1 + Math.min(subagentRowsCount, maxSubagentsVisible);
  }
  if (runningTasksCount > 0) {
    procSectionHeight = collapsedSections.procs
      ? 1
      : 1 + Math.min(runningTasksCount, maxProcsVisible);
  }
  const totalAgentsHeight = subSectionHeight + procSectionHeight;

  const inputLinesCount = input ? Math.max(1, Math.ceil((input.length + 6) / terminalWidth)) : 1;
  // LiveTerminalView box: 1 header + up to 10 output lines + 1 footer = 12 total;
  // +1 spinner line above = 13 fixed lines when a shell command is executing
  const activeToolLinesCount = isExecutingTool ? 13 : 0;
  const showBanner = messageCount === 0;

  // Wizard/suggestions height
  let wizardSectionHeight = 0;
  if (activeWizard) {
    wizardSectionHeight += 3;
    if (activeWizard.type === "login") {
      if (activeWizard.step === 1 || activeWizard.step === 2) wizardSectionHeight += 8;
      else if (activeWizard.step === 10) wizardSectionHeight += 8 + Math.min(6, wizardOptions.length);
      else if ([3,4,6,11,12,13].includes(activeWizard.step)) wizardSectionHeight += 6;
    } else if (activeWizard.type === "model") {
      wizardSectionHeight += wizardOptions.length > 0 ? 13 : 6;
    } else if (activeWizard.type === "permission") {
      wizardSectionHeight += 9;
    } else if (activeWizard.type === "question") {
      wizardSectionHeight += 8 + Math.min(6, wizardOptions.length);
    }
  } else if ((input.startsWith("/") || input.startsWith("!")) && suggestions.length > 0) {
    wizardSectionHeight += 2;
  }

  // Input section height (border line + input text lines + optional wizard question + optional image attachment bar) — hidden for selection-only wizard steps
  let inputSectionHeight = isSelectionOnlyStep ? 0 : 1 + inputLinesCount;
  if (!isSelectionOnlyStep && attachments.length > 0) {
    inputSectionHeight += 1;
  }
  if (!isSelectionOnlyStep && getWizardQuestion()) {
    inputSectionHeight += 2; // 1 question line + 1 marginBottom line
  }

  // Banner: marginY(1) + inner_row(4) + marginY(1) = 6 rows; +1 header row → content starts at row 8
  // No git warning adds ~2 extra rows (marginY(1) + 1 content row)
  const bannerHeight = showBanner ? (gitBranch ? 6 : 8) : 0;
  const chatContentStartRow = bannerHeight + 1 /* header */ + 1 /* first content row */;

  // Bottom chrome: marginTop(1) + agents + history + wizard + input + live terminal box
  const bottomChromeContentHeight = totalAgentsHeight + historySectionHeight + wizardSectionHeight + inputSectionHeight + activeToolLinesCount;
  const bottomChromeTotalHeight = 1 + bottomChromeContentHeight; // +1 for marginTop of the chrome box

  // Chat area height on screen
  const chatAreaScreenHeight = Math.max(1, mainContentHeight - bottomChromeTotalHeight);

  // Exact height limit for the scrollable chat messages to prevent any empty terminal gap
  // Reserve 2 rows for Conversation Log header + Workspace/Session indicator
  const chatHeightLimit = Math.max(1, chatAreaScreenHeight - bannerHeight - 2);

  // Build section boundaries (row numbers 1-indexed from top)
  const sectionBounds: SectionBoundary[] = [];

  // Chat area
  sectionBounds.push({ name: "chat", startRow: 1, endRow: Math.max(1, chatAreaScreenHeight) });

  // Bottom chrome content starts after chat area + margin
  let row = chatAreaScreenHeight + 2; // +1 for margin, +1 to start at first content row

  // Agents (from top: subagents → procs)
  if (subSectionHeight > 0) {
    sectionBounds.push({ name: "subagents_header", startRow: row, endRow: row, isHeader: true });
    sectionBounds.push({ name: "subagents", startRow: row, endRow: row + subSectionHeight - 1 });
    row += subSectionHeight;
  }
  if (procSectionHeight > 0) {
    sectionBounds.push({ name: "procs_header", startRow: row, endRow: row, isHeader: true });
    sectionBounds.push({ name: "procs", startRow: row, endRow: row + procSectionHeight - 1 });
    row += procSectionHeight;
  }

  // Input History Panel
  if (historySectionHeight > 0) {
    sectionBounds.push({ name: "history", startRow: row, endRow: row + historySectionHeight - 1 });
    row += historySectionHeight;
  }

  // Wizard/suggestions
  if (wizardSectionHeight > 0) {
    sectionBounds.push({ name: "wizard", startRow: row, endRow: row + wizardSectionHeight - 1 });
    row += wizardSectionHeight;
  }

  // Input
  if (inputSectionHeight > 0) {
    sectionBounds.push({ name: "input", startRow: row, endRow: row + inputSectionHeight - 1 });
    row += inputSectionHeight;
  }

  // Status bar
  sectionBounds.push({ name: "statusbar", startRow: Math.max(1, terminalHeight - 2), endRow: terminalHeight });

  // Focused response scroll metrics
  const focusRespWidth = Math.max(20, terminalWidth - 6);
  const focusRespMaxLines = Math.max(8, Math.min(18, Math.floor(terminalHeight * 0.45)));
  const focusWindowHeight = Math.max(5, chatHeightLimit - 3);
  let responseLinesCount = 0;
  if (focusedResponseIndex !== null && lines[focusedResponseIndex]?.type === "assistant") {
    responseLinesCount = wrapTextForDisplay(lines[focusedResponseIndex].content, focusRespWidth).length;
  }

  const wrappedLines = useMemo(() => {
    const memoStart = performance.now();
    const chatWidth = Math.max(20, terminalWidth - 6);
    const computed = computeWrappedLines({
      lines,
      chatWidth,
      maxAssistantResponseLines: 12,
      expandedLines,
      expandedChildren,
      expandedThinking,
      tokensUp,
      tokensDown,
      modelName: activeModel,
      isProcessing,
      streamDisplay,
      reasoningDisplay,
      isExecutingTool,
      activeToolOutput,
      timeLeft,
      formatCompactNumber,
      activeToolName,
      activeToolDesc,
    });
    const memoDurationMs = performance.now() - memoStart;
    if (memoDurationMs > 45) {
      logHang("App useMemo(wrappedLines) slow calculation across chatWidth", {
        durationMs: Number(memoDurationMs.toFixed(2)),
        chatWidth,
        terminalWidth,
        totalLines: lines.length,
        wrappedLinesCount: computed.length,
        isProcessing,
        hasActiveToolOutput: Boolean(activeToolOutput),
        activeToolOutputLength: activeToolOutput?.length ?? 0
      });
    }
    return computed;
  }, [
    lines,
    terminalWidth,
    expandedLines,
    expandedChildren,
    expandedThinking,
    tokensUp,
    tokensDown,
    activeModel,
    isProcessing,
    streamDisplay,
    reasoningDisplay,
    isExecutingTool,
    activeToolOutput,
    timeLeft,
    activeToolName,
    activeToolDesc,
  ]);

  wrappedLinesLengthRef.current = wrappedLines.length;
  chatHeightLimitRef.current = chatHeightLimit;

  useEffect(() => {
    const prevLength = lastWrappedLinesLengthRef.current;
    const newLength = wrappedLines.length;
    lastWrappedLinesLengthRef.current = newLength;

    if (scrollOffset > 0 && newLength > prevLength) {
      setScrollOffset((prev) => prev + (newLength - prevLength));
    }
  }, [wrappedLines.length]);

  // Automatically return focus mode to input when user scrolls back to the bottom
  useEffect(() => {
    if (scrollOffset === 0 && focusMode === "chat") {
      setFocusMode("input");
    }
  }, [scrollOffset, focusMode]);

  const handleWizardHeaderRowsChange = useCallback((internalRows: number) => {
    let containerOffset = 1;
    if (activeWizard && activeWizard.type !== "permission") {
      containerOffset = 2;
      if (activeWizard.type === "question" && activeWizard.questions && activeWizard.currentQuestionIndex !== undefined) {
        containerOffset = 4;
      }
    }
    setWizardHeaderRows(containerOffset + internalRows);
  }, [activeWizard]);

  // Update mouse context ref (read by mouse handler on each event)
  mouseCtxRef.current = {
    scrollChat,
    terminalHeight,
    focusMode,
    setFocusMode,
    setScrollOffset,
    activeWizard,
    setActiveWizard,
    wizardOptions,
    wizardSelectedIndex,
    setWizardSelectedIndex,
    focusedResponseIndex,
    setFocusedResponseIndex,
    setFocusedResponseOffset,
    focusWindowHeight,
    responseLinesCount,
    sections: sectionBounds,
    setSubagentsScrollOffset,
    subagentsScrollOffset,
    subagentsSelectedIndex,
    setSubagentsSelectedIndex,
    persistedSubagentIds: persistedOnlyIds,
    onOpenSubagent: (id: string) => {
      setViewedSubagentId(id);
      setSubagentViewScroll(0);
      setSubagentChatNotice(null);
      setFocusMode("input");
    },
    setProcsScrollOffset,
    runningSubagentsCount,
    runningTasksCount,
    maxSubagentsVisible,
    maxProcsVisible,
    toggleCollapse,
    toggleChildExpand,
    openResponseAtIndex,
    visibleLinePositions,
    toggleLineExpand,
    toggleThinkingExpand,
    handleWizardSubmit,
    history,
    historySelectedIndex,
    setHistorySelectedIndex,
    wizardHeaderRows,
    onInputClick: (x: number, y: number) => {
      if (isSelectionOnlyStep) return;
      const clickedSection = sectionBounds.find((s) => s.name === "input");
      if (!clickedSection) return;

      const rowOffset = y - (clickedSection.endRow - inputLinesCount + 1);
      const colOffset = Math.max(0, x - 5);
      const clickedIndex = rowOffset * (terminalWidth - 4) + colOffset;
      const clampedIndex = Math.max(0, Math.min(clickedIndex, input.length));
      chatTextInputRef.current?.setCursorOffset(clampedIndex);
    },
  };

  // Workspace-chain lookup loads model configuration synchronously. Avoid
  // repeated disk reads on every keystroke and every streaming repaint.
  // Recompute after workspace/wizard changes or when a new chat line (e.g.
  // a tool completing a chain update) enters the history.
  const { primaryWorkspacePath, activeChain } = useMemo(() => {
    const activeChainId = getActiveChainId(workspacePath);
    const activeChain = activeChainId ? getWorkspaceChain(activeChainId, workspacePath) : null;
    const primaryChainNode = activeChain?.nodes.find(
      (n) => n.id === activeChain.primaryNodeId || n.role === "main",
    );
    return { primaryWorkspacePath: primaryChainNode?.path || workspacePath, activeChain };
  }, [workspacePath, activeWizard, lines.length]);

  return (
    <Box flexDirection="column" height={terminalHeight}>
      <Box flexDirection="row" flexGrow={1}>
        <Box flexDirection="column" width="100%" flexGrow={1}>
          
          {/* Subagent chat view — Enter sends to the worker, Esc returns to the main chat */}
          {viewedSubagentId && (
            <Suspense fallback={null}>
              <SubagentChatView
                subagentId={viewedSubagentId}
                terminalHeight={terminalHeight}
                scroll={subagentViewScroll}
                busy={subagentChatBusy}
                notice={subagentChatNotice}
              />
            </Suspense>
          )}

          {/* Render Chat & Logs */}
          {!viewedSubagentId && <ChatArea
            showBanner={showBanner}
            classifierStatus={classifierStatus}
            workspacePath={workspacePath}
            primaryWorkspacePath={primaryWorkspacePath}
            sessionId={sessionId || agentRef.current?.sessionId || (process.env.SUPERAGENT_SESSION_PATH ? path.basename(process.env.SUPERAGENT_SESSION_PATH, ".json") : "")}
            focusMode={focusMode}
            scrollOffset={scrollOffset}
            focusedResponseIndex={focusedResponseIndex}
            setFocusedResponseIndex={setFocusedResponseIndex}
            focusedResponseOffset={focusedResponseOffset}
            setFocusedResponseOffset={setFocusedResponseOffset}
            lines={lines}
            chatHeightLimit={chatHeightLimit}
            terminalHeight={terminalHeight}
            terminalWidth={terminalWidth}
            isProcessing={isProcessing}
            streamDisplay={streamDisplay}
            reasoningDisplay={reasoningDisplay}
            tokensUp={tokensUp}
            tokensDown={tokensDown}
            liveStreamTokens={liveStreamTokens}
            modelName={activeModel}
            maxAssistantResponseLines={12}
            isExecutingTool={isExecutingTool}
            timeLeft={timeLeft}
            activeToolOutput={activeToolOutput}
            formatCompactNumber={formatCompactNumber}
            onVisibleLinesChange={setVisibleLinePositions}
            chatContentStartRow={chatContentStartRow}
            expandedLines={expandedLines}
            toggleLineExpand={toggleLineExpand}
            expandedChildren={expandedChildren}
            toggleChildExpand={toggleChildExpand}
            expandedThinking={expandedThinking}
            toggleThinkingExpand={toggleThinkingExpand}
            wrappedLines={wrappedLines}
            activeToolName={activeToolName}
            activeToolDesc={activeToolDesc}
          />}

          {/* Active Agents & Wizard dialogs */}
          <Box flexDirection="column" paddingX={1} marginTop={1} flexShrink={0}>
            <ActiveAgentsList
              focusMode={focusMode}
              subagentRowsCount={subagentRowsCount}
              persistedTranscripts={persistedOnlyTranscripts}
              runningTasksCount={runningTasksCount}
              subagentsScrollOffset={subagentsScrollOffset}
              subagentsSelectedIndex={subagentsSelectedIndex}
              procsScrollOffset={procsScrollOffset}
              maxSubagentsVisible={maxSubagentsVisible}
              maxProcsVisible={maxProcsVisible}
              collapsedSections={collapsedSections}
              workspace={workspacePath}
              procsSelectedIndex={procsSelectedIndex}
            />

            {/* Input History Panel — shown when Ctrl+H is pressed */}
            <HistoryPanel
              history={history}
              historySelectedIndex={historySelectedIndex}
              focusMode={focusMode}
            />

            <WizardHeaderRowsContext.Provider value={handleWizardHeaderRowsChange}>
              <Suspense fallback={null}>
              <WizardPanels
                activeWizard={activeWizard}
                wizardOptions={wizardOptions}
                wizardSelectedIndex={wizardSelectedIndex}
                wizardSelectedSet={wizardSelectedSet}
                pendingPermission={pendingPermission}
                pendingQuestion={pendingQuestion}
                input={input}
                wizardIsLoadingModels={wizardIsLoadingModels}
                checkpointsList={checkpointsList}
                goalMode={goalMode}
                suggestions={suggestions}
              />
              </Suspense>
            </WizardHeaderRowsContext.Provider>

            {/* MessageSubmitDialog — shown when the user submits a new message
                while the AI is still processing. Offers Queue / Insert / Back. */}
            {pendingSubmitMessage && (
              <Suspense fallback={null}>
                <MessageSubmitDialog
                  messagePreview={pendingSubmitMessage.text}
                  attachmentCount={pendingSubmitMessage.attachments.length}
                  queuedCount={
                    (agentRef.current as any)?.pendingMessagesQueue?.length ?? 0
                  }
                  activeToolName={activeToolName || undefined}
                  startedAt={runStartedAt}
                  onChoose={handleMessageSubmitChoice}
                />
              </Suspense>
            )}

            {/* QueuedMessagesPreview — persistent preview of messages waiting
                in the agent queue (Queue/Insert choices) above the input.
                Hidden while the submit dialog is open: the dialog itself
                previews the about-to-be-queued message. */}
            {!pendingSubmitMessage && (
              <QueuedMessagesPreview
                queued={
                  ((agentRef.current as any)?.pendingMessagesQueue as unknown[] | undefined) ?? []
                }
              />
            )}

            {/* TunnelMenuDialog — ESC menu while a tunnel is active */}
            {tunnelMenuOpen && (
              <Suspense fallback={null}>
                <TunnelMenuDialog
                  tunnelCount={tunnelMenuCount}
                  onChoose={handleTunnelMenuChoice}
                />
              </Suspense>
            )}

            {/* CommandLine Input — hidden for selection-only wizard steps */}
            {!isSelectionOnlyStep && (
            <Box flexDirection="column">
              {(() => {
                const question = getWizardQuestion();
                if (!question) return null;
                return (
                  <Box flexDirection="row" marginBottom={1}>
                    <Text color={activeWizard ? getWizardBorderColor(activeWizard) : "gray"}>│ </Text>
                    <Text color="cyan" wrap="truncate-end">{question}</Text>
                  </Box>
                );
              })()}
              {(activeWizard || isMuseWatcherActive() || isMuseRunnerActive()) && (
                <Text color={scrollOffset > 0 ? "yellow" : activeWizard ? getWizardBorderColor(activeWizard) : isProcessing ? "gray" : "gray"}>
                  └───[ <Text bold color={scrollOffset > 0 ? "yellow" : activeWizard ? getWizardBorderColor(activeWizard) : isProcessing ? "gray" : "gray"}>
                    {activeWizard ? `⚙️ WIZARD: ${activeWizard.type.toUpperCase()} (Step ${activeWizard.step})` : isMuseWatcherActive() ? "👁️ COMM_LINK: MUSE WATCH (CONTROLLED BY MUSE)" : "⌨️ COMM_LINK: MUSE REMOTE RUNNER"}
                  </Text> ]
                </Text>
              )}
              <Box flexDirection="row">
                <Text color={activeWizard ? getWizardBorderColor(activeWizard) : isProcessing ? "gray" : "gray"}>│ ❯ </Text>
                <Box flexDirection="column" flexGrow={1}>
                  {attachments.length > 0 && (
                    <ImageAttachmentBar
                      attachments={attachments}
                      onRemove={handleRemoveAttachment}
                      focused={focusMode === "input"}
                    />
                  )}
                  <ChatTextInput
                    ref={chatTextInputRef}
                    focus={focusMode === "input" && !pendingSubmitMessage && !tunnelMenuOpen}
                    onEscapeKey={(isMuseWatcherActive() || isMuseRunnerActive()) ? handleTunnelMenuEscape : undefined}
                    value={input}
                    onChange={handleInputChange}
                    onSubmit={pendingSubmitMessage ? () => {} : handleSubmit}
                    placeholder={
                      viewedSubagentId
                        ? "Message this worker (Enter send, Esc back)..."
                        : getWizardPlaceholder()
                    }
                    onAttachImage={handleAttachImage}
                    onPasteImage={handlePasteClipboard}
                    onRemoveLastAttachment={handleRemoveLastAttachment}
                    attachmentCount={attachments.length}
                    immediate={!!activeWizard}
                    isPasted={isPasted}
                    pastePrefixLength={pastePrefixLength}
                    pasteSuffixLength={pasteSuffixLength}
                    mask={pendingQuestion?.inputType === "password" ? "•" : undefined}
                  />
                </Box>
              </Box>
            </Box>
            )}

          </Box>
        </Box>
      </Box>

      {/* Render Status Bar */}
      <StatusBar
        modelName={isMuseWatcherActive() ? `${activeModel} (Controlled by Muse)` : isMuseRunnerActive() ? `${activeModel} (Muse Remote)` : activeModel}
        presetName={activePresetName}
        contextPercentage={contextPercentage}
        tokensUp={tokensUp}
        tokensDown={tokensDown}
        liveStreamTokens={liveStreamTokens}
        activeContextUsage={activeContextUsage}
        contextLimit={effectiveContextLimit}
        contextCapActive={contextCapActive}
        modelWindow={contextLimit}
        turnCount={turnCount}
        stepCount={stepCount}
        runningTasksCount={runningTasksCount}
        runningSubagentsCount={runningSubagentsCount}
        gitBranch={gitBranch}
        worktreeCount={worktreeCount}
        lastSpeed={lastSpeed}
        formatCompactNumber={formatCompactNumber}
        activeDevHook={activeDevHook}
        workspace={workspacePath}
        isProcessing={isProcessing}
        activeChainName={activeChain?.name || null}
        activeChainNodeCount={activeChain?.nodes.length}
        activeLocks={activeLocks}
        yoloMode={isYoloMode()}
        fullYoloMode={isFullYoloMode()}
        isVisionActive={isVisionActive}
      />
    </Box>
  );
}
