/**
 * toolsets.ts — Per-tier tool definitions for the single-agent runtime.
 *
 * Single agent (depth 0): full dev toolset, scoped to its authorized workspace
 * Subagent     (depth 1): restricted toolset per specialization type
 */

import { Tool } from "./types.js";
import {
  delegateCreateChatTool,
  delegateReadChatTool,
  delegateListChatsTool,
  delegateReadChatFullTool,
  delegateSearchHistoryTool,
  delegateSyncHistoryTool,
  delegateSearchIndexTool,
  delegateDoctorTool,
  delegateRunUntilDoneTool,
  delegateInspectChatConfigTool,
  delegateConfigureChatTool,
  delegateSendMessageTool,
  delegateStopGenerationTool,
} from "./delegateTools.js";
import {
  studioGenerateTool,
  studioReviseTool,
  studioStatusTool,
  studioUpscaleTool,
  studioListProjectsTool,
  studioInspectProjectTool,
  studioEditProjectTool,
  studioClipEditTool,
  studioDesktopFocusTool,
  motionGenerateTool,
  motionReviseTool,
  motionStatusTool,
  motionUpscaleTool,
} from "./motionAgentTools.js";
import {
  readTool,

  globTool,
  grepTool,
  ripgrepSearchTool,
  writeToFileTool,
  replaceFileContentTool,
  multiReplaceFileContentTool,
  applyPatchTool,
} from "./systemTools.js";
import {
  bashTool,
  runCommandTool,
  runBackgroundProcessTool,
  manageBackgroundProcessTool,
  inspectBackgroundLogTool,
} from "./shellTools.js";
import { webSearchTool, fetchUrlTool } from "./networkTools.js";
import { searchJournalTool } from "./academicSearchTools.js";
import { readDocumentTool } from "./documentReadTools.js";
import { pdfInspectTool, pdfExtractTool, pdfOcrTool, pdfOcrSearchableTool, pdfRenderTool, pdfEditTool, pdfSplitTool, pdfVerifyTool, pdfRedactRasterTool, pdfEditVectorExactTool, pdfSignTool, pdfVerifySignatureTool } from "./pdfTools.js";
import { officeCliTool } from "./officeCliTools.js";
import { mediaInspectTool, mediaCapabilitiesTool, mediaPlanTool, mediaTransformTool, mediaConvertTool, mediaBatchTool } from "./mediaTools.js";
import {
  defineSubagentTool,
  invokeSubagentTool,
  sendMessageTool,
  manageSubagentsTool,
} from "./subagentTools.js";
import { presentPlanTool } from "./planTools.js";
import {
  askQuestionTool,
  scheduleTool,
  gitActionTool,  screenshotTool,
  playwrightScreenshotTool,
  androidCliTool,
  searchHistoryTool,
  loadPinnedSessionTool,
  searchPinnedKnowledgeTool,
  gitWorktreeTool,
  getSkillsTool,
  useSkillTool,
  controlBrowserTabTool,
  controlBrowserMacroSaveTool,
  controlBrowserMacroRunTool,
} from "./otherTools.js";
import { listChromeProfilesTool } from "./chromeProfileTools.js";
import {
  launchChromeProfileTool,
  getActiveBrowserTabsTool,
  chromeExtensionStatusTool,
  manageChromeBookmarksTool,
  extractPageContentMarkdownTool,
  captureTabFullpagePdfTool,
} from "./chromeBrowserTools.js";
import {
  manageChromeHistoryTool,
  listChromeExtensionsTool,
  getBrowserConsoleLogsTool,
  getBrowserNetworkLogsTool,
  manageChromeDownloadsTool,
} from "./chromeAdvancedTools.js";
import {
  manageBrowserCookiesStorageTool,
  setBrowserEmulationTool,
  setNetworkConditionsTool,
} from "./chromeExtraTools.js";
import {
  listRunningChromeTool,
  closeChromeProfileTool,
} from "./chromeProcessTools.js";
import {
  runHeadlessBrowserTool,
  simulateVirtualCursorTool,
  controlIsolatedCdpTool,
} from "./advancedAutomationTools.js";
import { controlChromeCdpTool } from "./chromeCdpTools.js";
import { lanSupportTool } from "./lanSupportTool.js";
import { controlChromeVisionTool } from "./chromeVisionTools.js";
import { visionToCodeTool } from "./visionToCodeTool.js";
import { desktopUiTool } from "./desktopUiTools.js";
import { runListTools, runDescribeTool } from "./toolDiscoveryTools.js";
import { requestParentApprovalTool } from "./parentApprovalTool.js";

import {
  rmemoryStatusTool,
  rmemoryRetryTool,
  rmemorySearchTool,
  rmemoryConversationSearchTool,
  rmemoryReadCosTool,
  rmemorySaveTool,
  rmemoryConversationAddTool,
  rmemoryInspectTool,
  rmemoryExportTool,
  rmemoryDeleteTool,
  rmemoryMigrateLegacyTool,
  rmemoryReviseTool,
  rmemoryMemoryReviewTool,
  rmemoryRetentionReviewTool,
  rmemoryTaskSummaryTool,
  rmemoryArchiveRecoveryTool,
  rmemorySuggestTool,
  rmemoryNativeTool,
  rmemoryDoctorTool,
  rmemoryStatsTool,
  rmemoryConsolidateTool,
} from "./rmemoryTools.js";

import { manageMcpTool } from "./mcpTools.js";
import { manageCoreTool } from "./coreLifecycleTools.js";
import { manageServicesTool } from "./serviceManagerTools.js";
import { controlSuperagentTrayTool } from "./trayTools.js";
import { saveSharedMemoryTool, readSharedMemoryTool } from "./sharedMemoryTools.js";
import { manageWorkspaceChainTool, crossWorkspaceExecTool } from "../workspace/workspaceChainTools.js";
import { unlockFileTool, getLockStatsTool, resolveConflictTool, generateLockReportTool } from "./lockTools.js";
import { transferSshFileTool } from "./sshTransferTools.js";
import { cliBridgeTool } from "./cliBridgeTool.js";
import { inspectSessionTool, readToolArchiveTool } from "./sessionTools.js";
import { synthesizeSkillTool } from "./synthesizeSkillTool.js";
import { listToolsTool, describeToolTool } from "./toolDiscoveryTools.js";
import {
  inspectPortTool,
  freePortTool,
  findProcessTool,
  killProcessTool,
} from "./processInspectionTools.js";
import { switchModeTool } from "./modeTools.js";
import { getRemoteServiceStatusTool } from "./remoteServiceTools.js";
import { getMuseDirectChatReadinessTool } from "./remoteChatTools.js";
import { pluginAuthoringTools } from "./pluginTools.js";
import { teamTools, teamWorkerTools } from "./teamTools.js";

// ─── Studio Agent Toolset (dedicated editor chat) ───────────────────────────
// Only the Studio tool family: no shell, filesystem, browser, MCP or delegate
// tools, so the editor assistant cannot wander outside the canonical project
// and its schema stays small enough for fast, frequent turns.
export const studioChatToolset: Tool[] = [
  studioGenerateTool,
  studioReviseTool,
  studioStatusTool,
  studioUpscaleTool,
  studioListProjectsTool,
  studioInspectProjectTool,
  studioEditProjectTool,
  studioClipEditTool,
  studioDesktopFocusTool,
];

// ─── Single-Agent Toolset (depth 0) ─────────────────────────────────────────
// Full development toolset for the single agent; scoped to its workspace at runtime via permission layer.
export const superagentToolset: Tool[] = [
  studioGenerateTool,
  studioReviseTool,
  studioStatusTool,
  studioUpscaleTool,
  studioListProjectsTool,
  studioInspectProjectTool,
  studioEditProjectTool,
  studioClipEditTool,
  studioDesktopFocusTool,
  motionGenerateTool,
  motionReviseTool,
  motionStatusTool,
  motionUpscaleTool,
  switchModeTool,
  ...pluginAuthoringTools,
  transferSshFileTool,
  readTool,
  readDocumentTool,
  pdfInspectTool,
  pdfExtractTool,
  pdfOcrTool,
  pdfOcrSearchableTool,
  pdfRenderTool,
  pdfEditTool,
  pdfSplitTool,
  pdfRedactRasterTool,
  pdfEditVectorExactTool,
  pdfSignTool,
  pdfVerifyTool,
  pdfVerifySignatureTool,
  officeCliTool,
  mediaInspectTool,
  mediaCapabilitiesTool,
  mediaPlanTool,
  mediaTransformTool,
  mediaConvertTool,
  mediaBatchTool,
  writeToFileTool,
  replaceFileContentTool,
  multiReplaceFileContentTool,
  applyPatchTool,
  globTool,
  grepTool,
  ripgrepSearchTool,
  bashTool,
  runCommandTool,
  lanSupportTool,
  runBackgroundProcessTool,
  manageBackgroundProcessTool,
  inspectPortTool,
  freePortTool,
  findProcessTool,
  killProcessTool,
  getRemoteServiceStatusTool,
  getMuseDirectChatReadinessTool,
  inspectBackgroundLogTool,
  webSearchTool,
  fetchUrlTool,
  searchJournalTool,
  gitActionTool,         // commit to own branch
  gitWorktreeTool,
  getSkillsTool,
  useSkillTool,
  synthesizeSkillTool,
  manageMcpTool,
  manageCoreTool,
  manageServicesTool,
  controlSuperagentTrayTool,
  defineSubagentTool,    // define specialized subagents
  invokeSubagentTool,    // spawn subagents (depth 2)
  sendMessageTool,
  manageSubagentsTool,
  askQuestionTool,
  presentPlanTool,
  scheduleTool,
  searchHistoryTool,
  loadPinnedSessionTool,
  searchPinnedKnowledgeTool,
  inspectSessionTool,
  readToolArchiveTool,
  androidCliTool,
  playwrightScreenshotTool,
  rmemoryStatusTool,
  rmemoryRetryTool,
  rmemorySearchTool,
  rmemoryConversationSearchTool,
  rmemoryReadCosTool,
  rmemorySaveTool,
  rmemoryConversationAddTool,
  rmemoryInspectTool,
  rmemoryExportTool,
  rmemoryDeleteTool,
  rmemoryMigrateLegacyTool,
  rmemoryReviseTool,
  rmemoryMemoryReviewTool,
  rmemoryRetentionReviewTool,
  rmemoryTaskSummaryTool,
  rmemoryArchiveRecoveryTool,
  rmemorySuggestTool,
  rmemoryNativeTool,
  rmemoryDoctorTool,
  rmemoryStatsTool,
  rmemoryConsolidateTool,
  saveSharedMemoryTool,
  readSharedMemoryTool,
  getLockStatsTool,
  generateLockReportTool,
  manageWorkspaceChainTool,
  crossWorkspaceExecTool,
  cliBridgeTool,           // delegate tasks to external AI CLIs (codex/claude/agy)
  // ─── Chrome Automation & Browser Control (Extension-Free) ───
  controlChromeCdpTool,    // extension-free native Chrome DevTools Protocol automation (port 9222)
  controlChromeVisionTool, // local UI-DETR-1 vision AI automation (port 8095)
  visionToCodeTool,        // screenshot -> textual UI spec + React/Tailwind scaffold for text-only models
  desktopUiTool,           // host-local native desktop UI with scoped consent
  listRunningChromeTool,   // inspect running Chrome windows, tabs, and profiles
  closeChromeProfileTool,  // close target Chrome profile window
  listChromeProfilesTool,  // list available Chrome user profiles
  launchChromeProfileTool, // launch Chrome with profile, optional URL, and remoteDebuggingPort
  listToolsTool,
  describeToolTool,
  // Team Coordination Layer (lead set; gated at assembly by filterTeamTools).
  ...teamTools,
];

// ─── Chrome Extension Toolset ────────────────────────────────────────────────
// --- Visible ONLY in chrome-extension chat mode --------------------------------
// The 12 browser tools below require the Superagent Chrome Extension on the
// TARGET Chrome. They are registered ONLY when this server serves the extension
// sidepanel chat (clientMode "chrome-extension") -- the one mode where the
// extension is guaranteed present. In every other mode, filterExtensionChatTools()
// excludes them from the registered tool list (and therefore from the model
// prompt). control_chrome_cdp is the extension-free path and is never filtered.
export const EXTENSION_CHAT_HIDDEN_TOOL_NAMES: ReadonlySet<string> = new Set([
  "get_active_browser_tabs",
  "control_isolated_cdp",
  "extract_page_content_markdown",
  "capture_tab_fullpage_pdf",
  "manage_chrome_history",
  "get_browser_console_logs",
  "get_browser_network_logs",
  "manage_browser_cookies_storage",
  "set_browser_emulation",
  "set_network_conditions",
  "run_headless_browser",
  "simulate_virtual_cursor",
]);

export function filterExtensionChatTools(tools: Tool[]): Tool[] {
  return tools.filter((t) => !EXTENSION_CHAT_HIDDEN_TOOL_NAMES.has(t.name));
}

/**
 * Replace list_tools / describe_tool with mode-aware versions bound to the
 * given visible toolset. In non-extension modes the 12 extension-dependent
 * browser tools (EXTENSION_CHAT_HIDDEN_TOOL_NAMES) are absent from listings,
 * and describe_tool reports them as unavailable-in-this-mode instead of
 * returning their schema. control_chrome_cdp is never hidden.
 * In chrome-extension chat mode (isExtensionChatMode=true) listings cover
 * the full toolset.
 */
export function withModeAwareDiscoveryTools(tools: Tool[], isExtensionChatMode: boolean): Tool[] {
  const base = tools.filter((t) => t.name !== "list_tools" && t.name !== "describe_tool");
  const visible: Tool[] = [...base];

  const listTools: Tool = {
    ...listToolsTool,
    execute: async (args: Record<string, unknown>) =>
      runListTools(
        visible.map((t) => ({ name: t.name, description: t.description })),
        args
      ),
  };

  const matchVisible = (name: string) => {
    const clean = name.trim().replace(/^['"`]+|['"`]+$/g, "");
    if (!clean) return undefined;
    return (
      visible.find((t) => t.name === clean) ??
      visible.find((t) => t.name.toLowerCase() === clean.toLowerCase()) ??
      visible.find(
        (t) => t.name.toLowerCase().replace(/[-_]/g, "_") === clean.toLowerCase().replace(/[-_]/g, "_")
      )
    );
  };

  const describeTool: Tool = {
    ...describeToolTool,
    execute: async (args: Record<string, unknown>) =>
      runDescribeTool(visible, args, {
        findTool: matchVisible,
        unavailableMessage: (name: string) =>
          !isExtensionChatMode && EXTENSION_CHAT_HIDDEN_TOOL_NAMES.has(name)
            ? `"${name}" is not available in this mode. It requires the Superagent Chrome Extension and is only active in chrome-extension chat mode. For extension-free Chrome automation, use control_chrome_cdp.`
            : undefined,
      }),
  };

  visible.push(listTools, describeTool);
  return visible;
}

// Dedicated delegate extension RPC tools; not part of the main agent toolset.
export const delegateToolset: Tool[] = [
  delegateCreateChatTool,
  delegateReadChatTool,
  delegateListChatsTool,
  delegateReadChatFullTool,
  delegateSearchHistoryTool,
  delegateSyncHistoryTool,
  delegateSearchIndexTool,
  delegateDoctorTool,
  delegateRunUntilDoneTool,
  delegateInspectChatConfigTool,
  delegateConfigureChatTool,
  delegateSendMessageTool,
  delegateStopGenerationTool,
];

export const chromeExtensionToolset: Tool[] = [
  switchModeTool,
  readTool,
  pdfInspectTool,
  pdfExtractTool,
  pdfOcrTool,
  pdfOcrSearchableTool,
  pdfRenderTool,
  pdfEditTool,
  pdfSplitTool,
  pdfRedactRasterTool,
  pdfEditVectorExactTool,
  pdfSignTool,
  pdfVerifyTool,
  pdfVerifySignatureTool,
  mediaInspectTool,
  mediaCapabilitiesTool,
  mediaPlanTool,
  mediaTransformTool,
  mediaConvertTool,
  mediaBatchTool,
  writeToFileTool,
  replaceFileContentTool,
  multiReplaceFileContentTool,
  applyPatchTool,
  globTool,
  grepTool,
  ripgrepSearchTool,
  bashTool,
  runCommandTool,
  runBackgroundProcessTool,
  manageBackgroundProcessTool,
  inspectPortTool,
  freePortTool,
  findProcessTool,
  killProcessTool,
  inspectBackgroundLogTool,
  webSearchTool,
  fetchUrlTool,
  gitActionTool,
  gitWorktreeTool,
  getSkillsTool,
  useSkillTool,
  manageMcpTool,
  manageCoreTool,
  manageServicesTool,
  defineSubagentTool,
  invokeSubagentTool,
  sendMessageTool,
  manageSubagentsTool,
  askQuestionTool,
  presentPlanTool,
  scheduleTool,
  searchHistoryTool,
  loadPinnedSessionTool,
  searchPinnedKnowledgeTool,
  inspectSessionTool,
  readToolArchiveTool,
  listToolsTool,
  describeToolTool,
  androidCliTool,
  rmemoryStatusTool,
  rmemorySearchTool,
  rmemoryConversationSearchTool,
  rmemoryReadCosTool,
  rmemorySaveTool,
  rmemoryConversationAddTool,
  saveSharedMemoryTool,
  readSharedMemoryTool,
  getLockStatsTool,
  generateLockReportTool,
  // ─── Chrome & Browser Control Tools ───
  controlBrowserTabTool,
  controlBrowserMacroSaveTool,
  controlBrowserMacroRunTool,
  listChromeProfilesTool,
  launchChromeProfileTool,
  getActiveBrowserTabsTool,
  chromeExtensionStatusTool,
  manageChromeBookmarksTool,
  extractPageContentMarkdownTool,
  captureTabFullpagePdfTool,
  manageChromeHistoryTool,
  listChromeExtensionsTool,
  getBrowserConsoleLogsTool,
  getBrowserNetworkLogsTool,
  manageChromeDownloadsTool,
  manageBrowserCookiesStorageTool,
  setBrowserEmulationTool,
  setNetworkConditionsTool,
  runHeadlessBrowserTool,
  simulateVirtualCursorTool,
  controlIsolatedCdpTool,
  controlChromeCdpTool,
  controlChromeVisionTool,
  screenshotTool,
  playwrightScreenshotTool,
  listRunningChromeTool,
  closeChromeProfileTool,
];


// ─── Subagent Toolsets — keyed by type name ──────────────────────────────────
export const subagentToolsets: Record<string, Tool[]> = {
  researcher: [
    readTool,
    readDocumentTool,
    pdfInspectTool,
    pdfExtractTool,
    pdfOcrTool,
    pdfVerifyTool,
    pdfVerifySignatureTool,
    officeCliTool,
    mediaInspectTool,
    mediaCapabilitiesTool,
    mediaPlanTool,
    globTool,
    grepTool,
    ripgrepSearchTool,
    webSearchTool,
    fetchUrlTool,
    searchJournalTool,
    searchHistoryTool,
    loadPinnedSessionTool,
    searchPinnedKnowledgeTool,
    inspectSessionTool,
    readToolArchiveTool,
    inspectBackgroundLogTool,
    getRemoteServiceStatusTool,
    getMuseDirectChatReadinessTool,
    askQuestionTool,
    requestParentApprovalTool,
    getSkillsTool,
    useSkillTool,
    rmemorySearchTool,
    rmemoryConversationSearchTool,
    rmemoryReadCosTool,
    saveSharedMemoryTool,
    readSharedMemoryTool,
    sendMessageTool,
    ...teamWorkerTools,
  ],

  coder: [
    transferSshFileTool,
    readTool,
    readDocumentTool,
    pdfInspectTool,
    pdfExtractTool,
    pdfOcrTool,
    pdfOcrSearchableTool,
    pdfRenderTool,
    pdfEditTool,
    pdfSplitTool,
    pdfRedactRasterTool,
    pdfEditVectorExactTool,
    pdfSignTool,
    pdfVerifyTool,
    pdfVerifySignatureTool,
    officeCliTool,
    mediaInspectTool,
    mediaCapabilitiesTool,
    mediaPlanTool,
    mediaTransformTool,
    mediaConvertTool,
    mediaBatchTool,
    writeToFileTool,
    replaceFileContentTool,
    multiReplaceFileContentTool,
    applyPatchTool,
    globTool,
    grepTool,
    ripgrepSearchTool,
    runCommandTool,
    bashTool,
    inspectPortTool,
    freePortTool,
    findProcessTool,
    killProcessTool,
    inspectBackgroundLogTool,
    webSearchTool,
    searchJournalTool,
    askQuestionTool,
    requestParentApprovalTool,
    getSkillsTool,
    useSkillTool,
    rmemorySearchTool,
    rmemoryConversationSearchTool,
    rmemoryReadCosTool,
    saveSharedMemoryTool,
    readSharedMemoryTool,
    getLockStatsTool,
    sendMessageTool,
    ...teamWorkerTools,
  ],

  reviewer: [
    readTool,
    readDocumentTool,
    pdfInspectTool,
    pdfExtractTool,
    pdfOcrTool,
    pdfVerifyTool,
    pdfVerifySignatureTool,
    officeCliTool,
    mediaInspectTool,
    mediaCapabilitiesTool,
    mediaPlanTool,
    globTool,
    grepTool,
    ripgrepSearchTool,
    inspectBackgroundLogTool,
    webSearchTool,
    searchJournalTool,
    askQuestionTool,
    requestParentApprovalTool,
    getSkillsTool,
    useSkillTool,
    rmemorySearchTool,
    rmemoryConversationSearchTool,
    rmemoryReadCosTool,
    saveSharedMemoryTool,
    readSharedMemoryTool,
    ...teamWorkerTools,
  ],

  "software-tester": [
    readTool,
    globTool,
    grepTool,
    runCommandTool,
    bashTool,
    runBackgroundProcessTool,
    manageBackgroundProcessTool,
    inspectPortTool,
    freePortTool,
    findProcessTool,
    killProcessTool,
    inspectBackgroundLogTool,
    getRemoteServiceStatusTool,
    webSearchTool,
    controlChromeCdpTool,
    controlChromeVisionTool,
    desktopUiTool, // host-local native desktop QA
    screenshotTool,
    playwrightScreenshotTool,
    askQuestionTool,
    requestParentApprovalTool,
    getSkillsTool,
    useSkillTool,
    rmemorySearchTool,
    rmemoryConversationSearchTool,
    rmemoryReadCosTool,
    ...teamWorkerTools,
  ],

  "security-engineer": [
    readTool,
    globTool,
    grepTool,
    ripgrepSearchTool,
    webSearchTool,
    askQuestionTool,
    requestParentApprovalTool,
    getSkillsTool,
    useSkillTool,
    rmemorySearchTool,
    rmemoryConversationSearchTool,
    rmemoryReadCosTool,
    saveSharedMemoryTool,
    readSharedMemoryTool,
    ...teamWorkerTools,
  ],

  "docs-writer": [
    readTool,
    readDocumentTool,
    officeCliTool,
    writeToFileTool,
    replaceFileContentTool,
    multiReplaceFileContentTool,
    applyPatchTool,
    globTool,
    grepTool,
    ripgrepSearchTool,
    webSearchTool,
    searchJournalTool,
    askQuestionTool,
    requestParentApprovalTool,
    getSkillsTool,
    useSkillTool,
    rmemorySearchTool,
    rmemoryConversationSearchTool,
    rmemoryReadCosTool,
    saveSharedMemoryTool,
    readSharedMemoryTool,
    sendMessageTool,
    ...teamWorkerTools,
  ],

  "data-analyst": [
    readTool,
    globTool,
    grepTool,
    ripgrepSearchTool,
    runCommandTool,
    bashTool,
    inspectBackgroundLogTool,
    webSearchTool,
    askQuestionTool,
    requestParentApprovalTool,
    getSkillsTool,
    useSkillTool,
    rmemorySearchTool,
    rmemoryConversationSearchTool,
    rmemoryReadCosTool,
    saveSharedMemoryTool,
    readSharedMemoryTool,
    sendMessageTool,
    ...teamWorkerTools,
  ],

  "chrome-agent": [
    controlBrowserTabTool,
    controlBrowserMacroSaveTool,
    controlBrowserMacroRunTool,
    listChromeProfilesTool,
    launchChromeProfileTool,
    listRunningChromeTool,
    closeChromeProfileTool,
    getActiveBrowserTabsTool,
    chromeExtensionStatusTool,
    manageChromeBookmarksTool,
    extractPageContentMarkdownTool,
    captureTabFullpagePdfTool,
    manageChromeHistoryTool,
    listChromeExtensionsTool,
    getBrowserConsoleLogsTool,
    getBrowserNetworkLogsTool,
    manageChromeDownloadsTool,
    manageBrowserCookiesStorageTool,
    setBrowserEmulationTool,
    setNetworkConditionsTool,
    runHeadlessBrowserTool,
    simulateVirtualCursorTool,
    controlIsolatedCdpTool,
    controlChromeCdpTool,
    controlChromeVisionTool,
    screenshotTool,
    playwrightScreenshotTool,
    readTool,
    globTool,
    grepTool,
    ripgrepSearchTool,
    webSearchTool,
    askQuestionTool,
    requestParentApprovalTool,
    getSkillsTool,
    useSkillTool,
    sendMessageTool,
    ...teamWorkerTools,
  ],
};

/**
 * `general` — the catch-all worker. It previously had no entry here and no
 * keyword match in `resolveBaseTypeFromTypeName`, so it silently fell through
 * to `defaultSubagentToolset` (19 tools: bare read/glob/grep/web + team worker
 * tools) and was the weakest member of the roster.
 *
 * It now inherits the `coder` surface (read/write/shell), which is what its own
 * system prompt already promises: "Edits outside assigned files BLOCKED"
 * (edits inside the assigned scope are allowed) plus POST_CHANGE_INTEGRITY and
 * NON_LINEAR_DEBUG, both of which require running builds and tests.
 *
 * Note on YOLO: `general` is deliberately absent from
 * AMBIENT_YOLO_INHERIT_ROLES, so it does NOT auto-run commands — every shell
 * call takes the normal approval path. That is an *approval* posture, not a
 * read-only one: `docs-writer` (write tools) and `data-analyst` (shell) are in
 * the same bucket. Do not "fix" this by stripping tools; the capability and
 * the approval gate are independent.
 *
 * A copy, not an alias: the dynamic-plugin loader pushes into every array in
 * `subagentToolsets`, so sharing one array would append each plugin tool twice.
 */
subagentToolsets.general = [...subagentToolsets.coder];

/**
 * Tools a subagent must never receive, even under the opt-in `full` toolset.
 *
 * Three groups, all deliberate:
 *  - Orchestration/lead tools (`invoke_subagent`, `manage_subagents`,
 *    `define_subagent`, `switch_mode`, `synthesize_skill`, `team_create`,
 *    `team_close`) re-enter the parent's control plane. A worker that can spawn
 *    workers, redefine types, or flip the parent's mode is no longer a worker.
 *  - Shared-runtime lifecycle (`manage_core`, `manage_mcp`) can restart the
 *    Core/MCP owner the whole session depends on. The primary agent keeps these
 *    and can act on a worker's report.
 *  - Long-term memory writes and memory review (`rmemory_save`,
 *    `rmemory_conversation_add`, `rmemory_revise`, `rmemory_review`,
 *    `rmemory_retention_review`, `rmemory_task_summary`). Audit M4/M5: only
 *    the primary agent tier may write or curate long-term (r-memory) memory,
 *    so these stay out of every subagent toolset — `full` included.
 *
 * Deliberately NOT excluded: `save_shared_memory`. Curated subagent toolsets
 * grant it, but its runtime guard binds subagent writes to team-scoped
 * entries inside the worker's active team (project/global writes refused),
 * keeping the M4/M5 poisoning bound while letting workers share findings
 * with their team. Excluding it here would break the superset invariant
 * below, exactly like `kill_process`:
 *
 * Deliberately NOT excluded: `kill_process` / `free_port`. The curated `coder`
 * and `software-tester` toolsets already grant them (pinned by
 * tests/processInspectionTools.test.ts), so excluding them here would make
 * `full` weaker than `coder` and break the superset invariant.
 */
const SUBAGENT_FORBIDDEN_TOOL_NAMES: ReadonlySet<string> = new Set([
  "invoke_subagent",
  "manage_subagents",
  "define_subagent",
  "switch_mode",
  "synthesize_skill",
  "team_create",
  "team_close",
  "manage_core",
  "manage_mcp",
  "rmemory_save",
  "rmemory_conversation_add",
  "rmemory_revise",
  "rmemory_review",
  "rmemory_retention_review",
  "rmemory_task_summary",
]);

/**
 * `full` — every primary-agent tool except the forbidden set above
 * (orchestration/lead, shared-runtime lifecycle, and memory writes/curation).
 *
 * Deliberately NOT a key of `subagentToolsets`. That registry is consulted by
 * `resolveBaseTypeFromTypeName`, which treats every key as a valid *base type*.
 * Registering `full` there made it a base type, and the spawn path then paired
 * 107 tools (shell + write) with the read-only `researcher` prompt, because no
 * `full` prompt exists. Keeping it out of the registry removes it from
 * base-type resolution and from the exact-match branch in one move, so `full`
 * is reachable only through the explicit `toolset` option.
 *
 * A getter, not a snapshot: the dynamic-plugin loader pushes into every array
 * in `subagentToolsets`, so a static copy would silently miss plugin tools.
 */
export function getFullSubagentToolset(): Tool[] {
  return superagentToolset.filter(
    (tool) => !SUBAGENT_FORBIDDEN_TOOL_NAMES.has(tool.name)
  );
}

/**
 * Resolve a toolset by name for the *explicit* `toolset` / `baseType` options.
 * Unlike `subagentToolsets[name]`, this also serves `full`, which is not a
 * registry key. Returns undefined for unknown names so callers can fall back.
 */
export function resolveToolsetByName(name?: string): Tool[] | undefined {
  if (!name) return undefined;
  if (name === "full") return getFullSubagentToolset();
  return subagentToolsets[name];
}

/** Read-only fallback toolset for unrecognized subagent types */
export const defaultSubagentToolset: Tool[] = [
  readTool,
  globTool,
  grepTool,
  ripgrepSearchTool,
  webSearchTool,
  inspectSessionTool,
  readToolArchiveTool,
  getRemoteServiceStatusTool,
  askQuestionTool,
  requestParentApprovalTool,
  getSkillsTool,
  useSkillTool,
  sendMessageTool,
  listToolsTool,
  describeToolTool,
  ...teamWorkerTools,
];

/**
 * Options for resolving subagent toolset.
 */
export interface ResolveSubagentToolsetOptions {
  toolset?: string;
  baseType?: string;
  enableWriteTools?: boolean;
}

/**
 * Determine the base specialization type from a subagent type name.
 */
export function resolveBaseTypeFromTypeName(typeName?: string): string | undefined {
  if (!typeName) return undefined;
  const normalized = typeName.toLowerCase().trim();

  // Direct match with built-in subagent types
  if (subagentToolsets[normalized]) return normalized;

  // Architecture is read-only by contract: never hand it write tools.
  if (normalized.includes("architect")) return "researcher";

  // Coder / file modification patterns
  if (
    normalized.includes("coder") ||
    normalized.includes("coding") ||
    normalized.includes("developer") ||
    normalized.includes("dev") ||
    (normalized.includes("engineer") && !normalized.includes("security")) ||
    normalized.includes("migration") ||
    normalized.includes("port") ||
    normalized.includes("writer") ||
    normalized.includes("editor") ||
    normalized.includes("builder") ||
    normalized.includes("fixer") ||
    normalized.includes("fix") ||
    normalized.includes("patch") ||
    normalized.includes("refactor") ||
    normalized.includes("creator") ||
    normalized.includes("generator") ||
    normalized.includes("dataset") ||
    normalized.includes("devops") ||
    normalized.includes("infra") ||
    normalized.includes("pipeline") ||
    normalized.includes("sre") ||
    normalized.includes("release") ||
    normalized.includes("analyst") ||
    normalized.includes("etl") ||
    normalized.includes("docs") ||
    normalized.includes("documentation") ||
    normalized.includes("scaffold")
  ) {
    return "coder";
  }

  // Software tester / QA patterns
  if (
    normalized.includes("test") ||
    normalized.includes("qa") ||
    normalized.includes("cypress") ||
    normalized.includes("playwright") ||
    normalized.includes("benchmark")
  ) {
    return "software-tester";
  }

  // Security engineer patterns
  if (
    normalized.includes("security") ||
    normalized.includes("vuln") ||
    normalized.includes("audit") ||
    normalized.includes("scanner")
  ) {
    return "security-engineer";
  }

  // Reviewer patterns
  if (
    normalized.includes("review") ||
    normalized.includes("critique") ||
    normalized.includes("evaluat") ||
    normalized.includes("checker")
  ) {
    return "reviewer";
  }

  // Chrome agent patterns
  if (
    normalized.includes("chrome") ||
    normalized.includes("browser") ||
    normalized.includes("web-control") ||
    normalized.includes("dom")
  ) {
    return "chrome-agent";
  }

  // Researcher patterns
  if (
    normalized.includes("research") ||
    normalized.includes("search") ||
    normalized.includes("explore") ||
    normalized.includes("gather") ||
    normalized.includes("scout") ||
    normalized.includes("survey")
  ) {
    return "researcher";
  }

  return undefined;
}

/**
 * Intelligently resolves the toolset for any subagent type.
 * Handles exact matches, explicit options (toolset/baseType/enableWriteTools),
 * and semantic/keyword heuristics so that custom names like "migration-coder"
 * or "python-developer" automatically receive the appropriate tools (e.g. coder).
 */
export function resolveSubagentToolset(
  typeName?: string,
  options?: ResolveSubagentToolsetOptions
): Tool[] {
  if (!typeName && !options) return defaultSubagentToolset;

  // 1. Explicit options.
  // An explicit `toolset`/`baseType` outranks `enableWriteTools`: the old order
  // returned `coder` first, so `{ toolset: "full", enableWriteTools: true }`
  // silently downgraded 107 tools to 53. `enableWriteTools` is a coarse "give
  // me write access" flag, not a request to narrow an explicit toolset.
  const explicitToolset =
    resolveToolsetByName(options?.toolset) ?? resolveToolsetByName(options?.baseType);
  if (explicitToolset) {
    return explicitToolset;
  }
  if (options?.enableWriteTools === true) {
    return subagentToolsets["coder"] || defaultSubagentToolset;
  }

  if (!typeName) return defaultSubagentToolset;

  // 2. Exact match in subagentToolsets
  if (subagentToolsets[typeName]) {
    return subagentToolsets[typeName];
  }

  // 3. Resolve base type by keyword/semantic heuristic
  const baseType = resolveBaseTypeFromTypeName(typeName);
  if (baseType && subagentToolsets[baseType]) {
    return subagentToolsets[baseType];
  }

  return defaultSubagentToolset;
}