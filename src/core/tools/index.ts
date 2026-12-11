import fs from "fs";
import path from "path";
import { Tool } from "./types.js";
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
  superagentToolset,
  subagentToolsets,
  defaultSubagentToolset,
  chromeExtensionToolset,
  delegateToolset
} from "./toolsets.js";
import { pluginAuthoringTools } from "./pluginTools.js";
import { pluginHost } from "../plugins/host.js";
import { bumpToolRegistryVersion } from "./toolRegistryVersion.js";

// Subagent role bootstrap lives in ./defaultSubagentTypes.ts so callers can
// register roles without importing the tool catalog.

import {
  readTool,
  writeTool,
  editTool,
  globTool,
  grepTool,
  ripgrepSearchTool,
  writeToFileTool,
  replaceFileContentTool, 
  multiReplaceFileContentTool, 
  applyPatchTool 
} from "./systemTools.js";

import { 
  bashTool, 
  runCommandTool, 
  runBackgroundProcessTool, 
  manageBackgroundProcessTool,
  inspectBackgroundLogTool
} from "./shellTools.js";

import { 
  webSearchTool, 
  fetchUrlTool 
} from "./networkTools.js";

import { 
  defineSubagentTool, 
  invokeSubagentTool, 
  sendMessageTool, 
  manageSubagentsTool 
} from "./subagentTools.js";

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
import { saveSharedMemoryTool, readSharedMemoryTool } from "./sharedMemoryTools.js";
import { unlockFileTool, getLockStatsTool, resolveConflictTool, generateLockReportTool } from "./lockTools.js";

import { 
  askQuestionTool, 
  scheduleTool, 
  gitActionTool, 
  screenshotTool, 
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
  controlBrowserMacroRunTool
} from "./otherTools.js";

import { searchJournalTool } from "./academicSearchTools.js";
import { readDocumentTool } from "./documentReadTools.js";
import { pdfInspectTool, pdfExtractTool, pdfOcrTool, pdfOcrSearchableTool, pdfRenderTool, pdfEditTool, pdfSplitTool, pdfVerifyTool, pdfRedactRasterTool, pdfEditVectorExactTool, pdfSignTool, pdfVerifySignatureTool } from "./pdfTools.js";
import { officeCliTool } from "./officeCliTools.js";
import { MEDIA_TOOLS } from "./mediaTools.js";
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
  closeChromeWindowTool,
} from "./chromeProcessTools.js";
import {
  runHeadlessBrowserTool,
  simulateVirtualCursorTool,
  controlIsolatedCdpTool,
} from "./advancedAutomationTools.js";
import { controlChromeCdpTool } from "./chromeCdpTools.js";
import { controlChromeVisionTool } from "./chromeVisionTools.js";
import { visionToCodeTool } from "./visionToCodeTool.js";
import { lanSupportTool } from "./lanSupportTool.js";
import { desktopUiTool } from "./desktopUiTools.js";
import { transferSshFileTool } from "./sshTransferTools.js";
import { cliBridgeTool } from "./cliBridgeTool.js";
import { inspectSessionTool, readToolArchiveTool } from "./sessionTools.js";
import { manageCoreTool } from "./coreLifecycleTools.js";
import { manageServicesTool } from "./serviceManagerTools.js";
import { synthesizeSkillTool } from "./synthesizeSkillTool.js";

import {
  inspectPortTool,
  freePortTool,
  findProcessTool,
  killProcessTool,
} from "./processInspectionTools.js";
import { getRemoteServiceStatusTool } from "./remoteServiceTools.js";
import { getMuseDirectChatReadinessTool } from "./remoteChatTools.js";

export {
  getRemoteServiceStatusTool,
  getMuseDirectChatReadinessTool,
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
  listRunningChromeTool,
  closeChromeProfileTool,
  closeChromeWindowTool,
  runHeadlessBrowserTool,
  simulateVirtualCursorTool,
  controlIsolatedCdpTool,
  controlChromeCdpTool,
  controlChromeVisionTool,
  visionToCodeTool,
  cliBridgeTool,
  inspectSessionTool,
  readToolArchiveTool,
  synthesizeSkillTool,
  inspectPortTool,
  freePortTool,
  findProcessTool,
  killProcessTool,
  inspectBackgroundLogTool,
  switchModeTool,
  manageCoreTool,
  manageServicesTool,
};
import { manageWorkspaceChainTool, crossWorkspaceExecTool } from "../workspace/workspaceChainTools.js";
import { listToolsTool, describeToolTool } from "./toolDiscoveryTools.js";
import { switchModeTool } from "./modeTools.js";
import { teamTools } from "./teamTools.js";
import { controlSuperagentTrayTool } from "./trayTools.js";
import { requestParentApprovalTool } from "./parentApprovalTool.js";


export const allTools: Tool[] = [
  ...delegateToolset,
  ...pluginAuthoringTools,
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
  runHeadlessBrowserTool,
  simulateVirtualCursorTool,
  controlIsolatedCdpTool,
  controlChromeCdpTool,
  controlChromeVisionTool,
  visionToCodeTool,
  lanSupportTool,
  desktopUiTool,
  listRunningChromeTool,
  closeChromeProfileTool,
  closeChromeWindowTool,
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
  searchJournalTool,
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
  ...MEDIA_TOOLS,
  readTool,
  writeTool,
  editTool,
  askQuestionTool,
  requestParentApprovalTool,
  globTool,
  grepTool,
  webSearchTool,
  fetchUrlTool,
  ripgrepSearchTool,
  bashTool,
  runBackgroundProcessTool,
  writeToFileTool,
  replaceFileContentTool,
  multiReplaceFileContentTool,
  runCommandTool,
  manageBackgroundProcessTool,
  scheduleTool,
  defineSubagentTool,
  invokeSubagentTool,
  sendMessageTool,
  manageSubagentsTool,
  applyPatchTool,
  listToolsTool,
  describeToolTool,
  gitActionTool,
  gitWorktreeTool,
  screenshotTool,
  playwrightScreenshotTool,
  androidCliTool,
  searchHistoryTool,
  loadPinnedSessionTool,
  searchPinnedKnowledgeTool,
  getSkillsTool,
  useSkillTool,
  controlBrowserTabTool,
  controlBrowserMacroSaveTool,
  controlBrowserMacroRunTool,
  manageMcpTool,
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
  unlockFileTool,
  getLockStatsTool,
  resolveConflictTool,
  generateLockReportTool,
  manageWorkspaceChainTool,
  crossWorkspaceExecTool,
  transferSshFileTool,
  cliBridgeTool,
  inspectSessionTool,
  readToolArchiveTool,
  synthesizeSkillTool,
  inspectPortTool,
  freePortTool,
  findProcessTool,
  killProcessTool,
  inspectBackgroundLogTool,
  getRemoteServiceStatusTool,
  getMuseDirectChatReadinessTool,
  manageCoreTool,
  manageServicesTool,
  controlSuperagentTrayTool,
  // Declared in toolsets.ts as well: the registry must resolve every exposed name.
  ...teamTools,
];

import { TOOL_ALIASES, canonicalizeToolName } from "./toolAliases.js";
export { TOOL_ALIASES, canonicalizeToolName };

export function getToolByName(name: string): Tool | undefined {
  if (!name || typeof name !== "string") return undefined;
  const clean = name.trim().replace(/^['"`]+|['"`]+$/g, "");
  if (!clean) return undefined;

  // 1. Exact match
  const exact = allTools.find((t) => t.name === clean);
  if (exact) return exact;

  // 2. Case-insensitive match
  const lower = clean.toLowerCase();
  const caseMatch = allTools.find((t) => t.name.toLowerCase() === lower);
  if (caseMatch) return caseMatch;

  // 3. Hyphen vs underscore normalization
  const norm = lower.replace(/[-_]/g, "_");
  const normMatch = allTools.find((t) => t.name.toLowerCase().replace(/[-_]/g, "_") === norm);
  if (normMatch) return normMatch;

  // 4. Common aliases
  const aliasTarget = TOOL_ALIASES[norm];
  if (aliasTarget) {
    const aliasMatch = allTools.find((t) => t.name === aliasTarget);
    if (aliasMatch) return aliasMatch;
  }

  return undefined;
}

export function getToolDefinitions(): Array<{
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
}> {
  return allTools.map((t) => ({
    name: t.name,
    description: t.description,
    input_schema: t.parameters,
  }));
}

// Re-export state, helpers, and toolsets
export * from "./types.js";
export * from "./helpers.js";
export * from "./state.js";
export * from "./toolsets.js";
export { killProcessTree } from "./shellTools.js";

// Default subagent roles live in ./defaultSubagentTypes.ts; re-exported here
// for callers that already import the catalog.
export { bootstrapSubagentTypes } from "./defaultSubagentTypes.js";

let loadedDynamicTools: Tool[] = [];
let watchers: fs.FSWatcher[] = [];

/** Resolve a manifest-declared toolset name to its live array. */
function resolvePluginToolset(name: string): Tool[] | null {
  if (name === "superagentToolset") return superagentToolset;
  if (name === "chromeExtensionToolset") return chromeExtensionToolset;
  if (name === "defaultSubagentToolset") return defaultSubagentToolset;
  if (subagentToolsets && Object.prototype.hasOwnProperty.call(subagentToolsets, name)) {
    return subagentToolsets[name] || null;
  }
  return null;
}

export function refreshDynamicHooks(): void {
  bumpToolRegistryVersion();
  // 1. Remove previous dynamic tools from all sets
  if (loadedDynamicTools.length > 0) {
    const toRemoveNames = new Set(loadedDynamicTools.map(t => t.name));
    
    const filterArray = (arr: any[]) => {
      for (let i = arr.length - 1; i >= 0; i--) {
        const item = arr[i];
        const name = typeof item === "string" ? item : item?.name;
        if (name && toRemoveNames.has(name)) {
          arr.splice(i, 1);
        }
      }
    };

    if (Array.isArray(allTools)) filterArray(allTools);
    if (Array.isArray(superagentToolset)) filterArray(superagentToolset);
    if (Array.isArray(chromeExtensionToolset)) filterArray(chromeExtensionToolset);
    if (Array.isArray(defaultSubagentToolset)) filterArray(defaultSubagentToolset);
    if (subagentToolsets && typeof subagentToolsets === "object") {
      for (const key of Object.keys(subagentToolsets)) {
        if (Array.isArray(subagentToolsets[key])) {
          filterArray(subagentToolsets[key]);
        }
      }
    }
  }

  // 2. Load and add new dynamic tools
  try {
    pluginHost.reload();
    const pluginEntries = pluginHost.getToolEntries();
    loadedDynamicTools = pluginEntries.map((entry) => entry.tool);
    for (const entry of pluginEntries) {
      const tool = entry.tool;
      // The catalog always lists the tool so describe_tool can resolve it.
      if (Array.isArray(allTools)) allTools.push(tool);

      const reachesPrimary = entry.tier !== "subagent";
      const reachesSubagents = entry.tier === "both" || entry.tier === "subagent";
      if (reachesPrimary) {
        if (Array.isArray(superagentToolset)) superagentToolset.push(tool);
        if (Array.isArray(chromeExtensionToolset)) chromeExtensionToolset.push(tool);
      }
      if (reachesSubagents) {
        if (Array.isArray(defaultSubagentToolset)) defaultSubagentToolset.push(tool);
        if (subagentToolsets && typeof subagentToolsets === "object") {
          for (const key of Object.keys(subagentToolsets)) {
            if (Array.isArray(subagentToolsets[key])) subagentToolsets[key].push(tool);
          }
        }
      }
      for (const toolsetName of entry.toolsets) {
        const target = resolvePluginToolset(toolsetName);
        if (!target) {
          console.warn(`[Plugin Host] Plugin "${entry.pluginId}" targets unknown toolset "${toolsetName}"`);
          continue;
        }
        if (!target.includes(tool)) target.push(tool);
      }
    }
  } catch (err: any) {
    console.error("[Dynamic Hooks Loader Error]", err.message);
  }

  // 3. Setup file watcher for hot-reloading (skip in Vitest to avoid open handle warnings)
  if (watchers.length === 0 && !process.env.VITEST) {
    for (const rootName of ["plugins", "internal-hooks"]) {
      try {
        const root = path.join(process.cwd(), rootName);
        if (!fs.existsSync(root)) continue;
        watchers.push(
          fs.watch(root, { recursive: true }, (_eventType, filename) => {
            if (!filename) return;
            const changed = String(filename);
            if (changed.endsWith("plugin.json") || changed.endsWith("hook.json")) {
              refreshDynamicHooks();
            }
          }),
        );
      } catch {
        // Hot reload is best-effort; a missing watch root must not break startup.
      }
    }
  }
}

// Load dynamic internal hooks on startup
refreshDynamicHooks();
