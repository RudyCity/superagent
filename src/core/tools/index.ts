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
import { registerSubagentType } from "./state.js";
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

// â”€â”€â”€ H2+H8 (audit fix) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
//
// We must NOT statically import `../prompts.js` here. The prompts
// module depends on the tools registry (or on toolsets.js, which in
// turn lazily imports prompts.js), so a top-level import of
// SUBAGENT_SYSTEM_PROMPTS would create a circular dependency that
// resolves with an empty `{}` at module load time and silently breaks
// subagent system prompts.
//
// We instead lazily import prompts.js inside a tiny async bootstrap
// helper, and defer `registerSubagentType(...)` calls until the
// registry is asked for the first time. This preserves the public
// shape of the module while breaking the cycle.
let _promptsReady: Promise<{ SUBAGENT_SYSTEM_PROMPTS: Record<string, string> }> | null = null;
async function loadPrompts() {
  if (!_promptsReady) {
    _promptsReady = import("../prompts.js").then((m) => ({
      SUBAGENT_SYSTEM_PROMPTS: m.SUBAGENT_SYSTEM_PROMPTS as Record<string, string>,
    }));
  }
  return _promptsReady;
}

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
import { lanSupportTool } from "./lanSupportTool.js";
import { desktopUiTool } from "./desktopUiTools.js";
import { transferSshFileTool } from "./sshTransferTools.js";
import { cliBridgeTool } from "./cliBridgeTool.js";
import { inspectSessionTool } from "./sessionTools.js";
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
  cliBridgeTool,
  inspectSessionTool,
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

// Register default subagent types â€” performed lazily to break the
// static `../prompts.js` import cycle (audit fix H2+H8). The CLI
// entry point awaits `bootstrapSubagentTypes()` before any subagent
// is invoked.
let _defaultTypesRegistered = false;
export async function bootstrapSubagentTypes(): Promise<void> {
  if (_defaultTypesRegistered) return;
  const { SUBAGENT_SYSTEM_PROMPTS } = await loadPrompts();
  registerSubagentType(
    "researcher",
    "Specialized in codebase research, file analysis, web searching, and gathering context/information without modifications.",
    SUBAGENT_SYSTEM_PROMPTS.researcher
  );
  registerSubagentType(
    "coder",
    "Specialized in writing code, editing files, implementing features, and refactoring codebase files.",
    SUBAGENT_SYSTEM_PROMPTS.coder
  );
  registerSubagentType(
    "reviewer",
    "Specialized in code review, quality checks, debugging, testing, and finding bugs/flaws.",
    SUBAGENT_SYSTEM_PROMPTS.reviewer
  );
  registerSubagentType(
    "software-tester",
    "Specialized in browser testing (Playwright), analyzing console logs/errors, and visual UI/UX design taste checks.",
    SUBAGENT_SYSTEM_PROMPTS["software-tester"]
  );
  registerSubagentType(
    "security-engineer",
    "Specialized in identifying vulnerabilities, performing threat modeling, auditing code, and security architecture review.",
    SUBAGENT_SYSTEM_PROMPTS["security-engineer"]
  );
  registerSubagentType(
    "general",
    "General purpose subagent for multi-disciplinary tasks, versatile execution, and general problem solving.",
    SUBAGENT_SYSTEM_PROMPTS.general
  );
  registerSubagentType(
    "writer",
    "Specialized in technical writing, documentation, blog posts, articles, release notes, and copy creation.",
    SUBAGENT_SYSTEM_PROMPTS.writer
  );
  registerSubagentType(
    "chrome-agent",
    "Specialized subagent for browser automation, web research, Chrome profiles, DOM automation, and handling all Chrome-related tools.",
    SUBAGENT_SYSTEM_PROMPTS["chrome-agent"]
  );
  registerSubagentType(
    "architect",
    "Read-only architecture authority: maps modules, data flow, seams and trade-offs, and returns decision-ready options with file:line evidence.",
    SUBAGENT_SYSTEM_PROMPTS.architect,
    { toolset: "researcher" }
  );
  registerSubagentType(
    "docs-writer",
    "Documentation specialist for READMEs, guides, changelogs and release notes; verifies commands and API signatures before writing.",
    SUBAGENT_SYSTEM_PROMPTS["docs-writer"],
    { toolset: "docs-writer" }
  );
  registerSubagentType(
    "devops-engineer",
    "CI/CD and platform specialist: pipelines, build scripts, containers, packaging and release automation with rollback awareness.",
    SUBAGENT_SYSTEM_PROMPTS["devops-engineer"],
    { toolset: "coder" }
  );
  registerSubagentType(
    "performance-engineer",
    "Profiling and benchmarking specialist: measures a baseline first, changes one variable, and keeps only measured wins that stay correct.",
    SUBAGENT_SYSTEM_PROMPTS["performance-engineer"],
    { toolset: "coder" }
  );
  registerSubagentType(
    "data-analyst",
    "Data specialist for SQL, datasets, logs and metrics turned into evidence-backed tables with explicit assumptions (read-only against production data).",
    SUBAGENT_SYSTEM_PROMPTS["data-analyst"],
    { toolset: "data-analyst" }
  );
  _defaultTypesRegistered = true;
}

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
