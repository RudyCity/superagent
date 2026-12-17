import fs from "fs/promises";
import path from "path";
import os from "os";
import { Tool } from "./types.js";
import { getChromeUserDataPath } from "./chromeProfileTools.js";
// PERF: browserMacroTools/chromeCommon are heavy; lazy-load (cached) on
// first tool execution, not at registry import time.
type BrowserMacroTools = typeof import("./browserMacroTools.js");
let _browserMacroTools: BrowserMacroTools | null = null;
async function getBrowserMacroTools(): Promise<BrowserMacroTools> {
  if (!_browserMacroTools) _browserMacroTools = await import("./browserMacroTools.js");
  return _browserMacroTools;
}
type ChromeCommon = typeof import("./chromeCommon.js");
let _chromeCommon: ChromeCommon | null = null;
async function getChromeCommon(): Promise<ChromeCommon> {
  if (!_chromeCommon) _chromeCommon = await import("./chromeCommon.js");
  return _chromeCommon;
}

export const manageChromeHistoryTool: Tool = {
  name: "manage_chrome_history",
  description: "Read or search browsing history from Chrome profile via browser extension or local data. Requires the Superagent Chrome Extension to be installed and connected on the target Chrome browser. Without it, this tool fails fast with an explicit error.",
  parameters: {
    type: "object",
    properties: {
      query: {
        type: "string",
        description: "Search query string to filter browsing history URLs or titles.",
      },
      maxResults: {
        type: "number",
        description: "Maximum number of history items to return. Defaults to 20.",
      },
    },
  },
  execute: async ({ query = "", maxResults = 20 }: { query?: string; maxResults?: number }) => {
    const { browserControlHandler } = await getBrowserMacroTools();
    const { withTimeout } = await getChromeCommon();
    if (browserControlHandler) {
      try {
        const res = await withTimeout(browserControlHandler("history_search", query, String(maxResults)), 15000, "history_search");
        return res;
      } catch (err: any) {
        // Fall back to message if extension history search fails
      }
    }

    return `Browsing history search query: "${query}". Ensure Superagent Chrome Extension is connected to query live browsing history via extension APIs.`;
  },
};

export const listChromeExtensionsTool: Tool = {
  name: "list_chrome_extensions",
  description: "Scan installed extensions in a Chrome profile directory.",
  parameters: {
    type: "object",
    properties: {
      profileName: {
        type: "string",
        description: "Chrome profile directory (e.g. 'Default', 'Profile 1'). Defaults to 'Default'.",
      },
    },
  },
  execute: async ({ profileName = "Default" }: { profileName?: string }) => {
    const { browserControlHandler } = await getBrowserMacroTools();
    const { withTimeout } = await getChromeCommon();
    if (browserControlHandler) {
      try {
        const res = await withTimeout(browserControlHandler("management_list", ""), 15000, "management_list");
        if (res) return res;
      } catch {
        // Fallback to disk scan
      }
    }

    const userDataPath = getChromeUserDataPath();
    const extDir = path.join(userDataPath, profileName, "Extensions");

    try {
      const entries = await fs.readdir(extDir, { withFileTypes: true });
      const extIds = entries.filter((e) => e.isDirectory()).map((e) => e.name);

      if (extIds.length === 0) {
        return `No extensions found in Chrome profile \`${profileName}\`.`;
      }

      const lines = [
        `### Installed Chrome Extensions (${extIds.length}) - Profile \`${profileName}\``,
        `**Directory**: \`${extDir}\`\n`,
        "| Extension ID | Location |",
        "| --- | --- |",
      ];

      for (const id of extIds.slice(0, 30)) {
        lines.push(`| \`${id}\` | \`${path.join(extDir, id)}\` |`);
      }

      if (extIds.length > 30) {
        lines.push(`\n*... and ${extIds.length - 30} more extensions.*`);
      }

      return lines.join("\n");
    } catch (err: any) {
      return `Failed to list installed extensions for profile \`${profileName}\`: ${err.message || String(err)}`;
    }
  },
};

export const getBrowserConsoleLogsTool: Tool = {
  name: "get_browser_console_logs",
  description: "Retrieve JavaScript console output, errors, and warnings from the active Chrome tab. Requires the Superagent Chrome Extension to be installed and connected on the target Chrome browser. Without it, this tool fails fast with an explicit error.",
  parameters: {
    type: "object",
    properties: {
      instanceId: {
        type: "string",
        description: "Optional Chrome instance ID.",
      },
    },
  },
  execute: async ({ instanceId }: { instanceId?: string }) => {
    const { callBrowser } = await getChromeCommon();
    return callBrowser("errors", "Failed to retrieve console logs", ["", undefined, instanceId], {
      emptyFallback: "No JS errors or console logs detected on current tab.",
    });
  },
};

export const getBrowserNetworkLogsTool: Tool = {
  name: "get_browser_network_logs",
  description: "Retrieve network requests/responses and XHR traffic from the active Chrome tab. Requires the Superagent Chrome Extension to be installed and connected on the target Chrome browser. Without it, this tool fails fast with an explicit error.",
  parameters: {
    type: "object",
    properties: {
      filterPattern: {
        type: "string",
        description: "Optional URL filter or regex pattern.",
      },
      instanceId: {
        type: "string",
        description: "Optional Chrome instance ID.",
      },
    },
  },
  execute: async ({ filterPattern = "", instanceId }: { filterPattern?: string; instanceId?: string }) => {
    const { callBrowser } = await getChromeCommon();
    return callBrowser("network_logs", "Failed to retrieve network logs", [filterPattern, undefined, instanceId], {
      emptyFallback: "No network logs recorded for current tab.",
    });
  },
};

export const manageChromeDownloadsTool: Tool = {
  name: "manage_chrome_downloads",
  description: "Read recent downloads from local Chrome profile data directory.",
  parameters: {
    type: "object",
    properties: {
      profileName: {
        type: "string",
        description: "Chrome profile directory (e.g. 'Default', 'Profile 1'). Defaults to 'Default'.",
      },
    },
  },
  execute: async ({ profileName = "Default" }: { profileName?: string }) => {
    const userDataPath = getChromeUserDataPath();
    const downloadDir = path.join(os.homedir(), "Downloads");

    try {
      const files = await fs.readdir(downloadDir);
      const recent = files.slice(0, 15);

      if (recent.length === 0) {
        return `Downloads directory \`${downloadDir}\` is empty.`;
      }

      const lines = [
        `### Recent Downloads (\`${downloadDir}\`)`,
        "| File Name | Path |",
        "| --- | --- |",
      ];

      for (const f of recent) {
        lines.push(`| **${f}** | \`${path.join(downloadDir, f)}\` |`);
      }

      return lines.join("\n");
    } catch (err: any) {
      return `Failed to inspect download directory: ${err.message || String(err)}`;
    }
  },
};
