import fs from "fs/promises";
import fsSync from "fs";
import path from "path";
import type { Tool } from "./types.js";

type ExecaFn = typeof import("execa").execa;
let execaPromise: Promise<{ execa: ExecaFn }> | undefined;
const loadExeca = () => (execaPromise ??= import("execa"));
type Helpers = typeof import("./helpers.js");
let helpersPromise: Promise<Helpers> | undefined;
const loadHelpers = () => (helpersPromise ??= import("./helpers.js"));
type WorkspaceMode = typeof import("../ssh/workspaceMode.js").workspaceMode;
let workspaceModePromise: Promise<WorkspaceMode> | undefined;
const loadWorkspaceMode = () => (workspaceModePromise ??= import("../ssh/workspaceMode.js").then((m) => m.workspaceMode));
type SpawnPolicy = typeof import("../process/processSpawnPolicy.js");
let spawnPolicyPromise: Promise<SpawnPolicy> | undefined;
const loadSpawnPolicy = () => (spawnPolicyPromise ??= import("../process/processSpawnPolicy.js"));
async function headlessOpts<T extends Record<string, any>>(opts?: T, caller = "otherTools") {
  const { applyProcessIntent } = await loadSpawnPolicy();
  return applyProcessIntent(opts ?? ({} as T), "headless", { caller });
}
type StateModule = typeof import("./state.js");
let statePromise: Promise<StateModule> | undefined;
const loadState = () => (statePromise ??= import("./state.js"));
type ShellToolsModule = typeof import("./shellTools.js");
let shellToolsPromise: Promise<ShellToolsModule> | undefined;
const loadShellTools = () => (shellToolsPromise ??= import("./shellTools.js"));
type AndroidSetupModule = typeof import("../androidSetup.js");
let androidSetupPromise: Promise<AndroidSetupModule> | undefined;
const loadAndroidSetup = () => (androidSetupPromise ??= import("../androidSetup.js"));

export { askQuestionTool, scheduleTool } from "./interactionTools.js";


export const gitActionTool: Tool = {
  name: "git_action",
  description: "Execute a structured Git action (status, log, diff, commit, add, restore, clean).",
  parameters: {
    type: "object",
    properties: {
      action: {
        type: "string",
        enum: ["status", "diff", "commit", "log", "add", "restore", "clean"],
        description: "The git action to perform",
      },
      message: {
        type: "string",
        description: "Commit message (required for commit)",
      },
      limit: {
        type: "number",
        description: "Max commit log entries (default 5)",
      },
      files: {
        type: "array",
        items: { type: "string" },
        description: "List of files/paths to stage or restore (used for add and restore)",
      },
    },
    required: ["action"],
  },
  async execute(args, cwd, signal) {
    const action = args.action as string;
    const files = Array.isArray(args.files) ? args.files as string[] : [];
    // No implicit whole-tree staging, restoring or cleaning.
    const targeted = ["add", "restore", "clean"].includes(action);
    if (action === "log" && args.limit !== undefined &&
      (!Number.isSafeInteger(args.limit) || (args.limit as number) < 1 || (args.limit as number) > 50)) {
      return "Git action error: log limit must be an integer between 1 and 50.";
    }
    if (targeted && (files.length < 1 || files.length > 50 ||
      files.some(file => typeof file !== "string" || !file.trim() ||
        path.isAbsolute(file) || /[*?\[\]!:]/.test(file) ||
        file.split(/[\\\\/]/).some(part => [".", "..", ".git"].includes(part.toLowerCase()))))) {
      return "Git action error: explicit file paths are required for add/restore/clean.";
    }

    const workspaceMode = await loadWorkspaceMode();
    const { execa } = await loadExeca();
    const { resolveWindowsGitExecutable, augmentWindowsEnvPath } = await loadHelpers();
    // SSH routing: run git commands on remote host via sshProxy.
    if (workspaceMode.isSsh()) {
      try {
        const { sshProxy } = await import("../ssh/sshProxy.js");
        const remoteCwd = workspaceMode.getConfig()?.remoteCwd || cwd;
        const runRemote = async (cmd: string) => {
          const res = await sshProxy.exec(cmd, remoteCwd);
          if (res.exitCode !== 0) {
            return `Git action error: ${(res.stderr || res.stdout || `exit ${res.exitCode}`).trim()}`;
          }
          return res.stdout || "(no output)";
        };
        const esc = (s: string) => sshProxy.escapeShellArg(s);

        if (action === "status") {
          return await runRemote("git status --porcelain") || "Clean working tree.";
        }
        if (action === "diff") {
          const { truncateOutput } = await import("./helpers.js");
          return truncateOutput(await runRemote("git diff"), 120) || "No unstaged changes.";
        }
        if (action === "commit") {
          const message = args.message as string;
          if (!message) return "Error: Commit message is required.";
          // Commit only already staged files, never all local changes.
          return await runRemote(`git commit -m ${esc(message)}`);
        }
        if (action === "log") {
          const limit = (args.limit as number) || 5;
          return await runRemote(`git log -${limit} --oneline`);
        }
        if (action === "add") {
          const targets = files;
          const cmd = targets.map(esc).join(" ");
          await runRemote(`git add -- ${cmd}`);
          return `Successfully staged files: ${targets.join(", ")}`;
        }
        if (action === "restore") {
          if (files.length === 0) {
            return "Error: The 'files' parameter is required for the restore action.";
          }
          const cmd = files.map(esc).join(" ");
          await runRemote(`git restore -- ${cmd}`);
          return `Successfully restored files: ${files.join(", ")}`;
        }
        if (action === "clean") {
          return (await runRemote(`git clean -f -- ${files.map(esc).join(" ")}`)) || "No selected untracked files to remove.";
        }
        return "Unknown git action.";
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        return `Git SSH action error: ${message}`;
      }
    }

    // Native Windows MCP owners frequently run without Git's installer PATH.
    // Resolve an observed git.exe explicitly; never use a shell for Git args.
    const gitExecutable = resolveWindowsGitExecutable();
    const gitOpts = async (caller: string) => headlessOpts({
      cwd, cancelSignal: signal,
      // Discard Git environment overrides that could redirect operations to
      // an unrelated repository outside the approved project scope.
      env: augmentWindowsEnvPath(Object.fromEntries(
        Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)),
      ) as NodeJS.ProcessEnv),
    }, caller);
    try {
      if (action === "status") {
        const { stdout } = await execa(gitExecutable, ["status", "--porcelain"], await gitOpts("otherTools.git.status"));
        return stdout || "Clean working tree.";
      }
      if (action === "diff") {
        const { stdout } = await execa(gitExecutable, ["diff"], await gitOpts("otherTools.git.diff"));
        const truncateOutput = (await import("./helpers.js")).truncateOutput;
        return truncateOutput(stdout, 120) || "No unstaged changes.";
      }
      if (action === "commit") {
        const message = args.message as string;
        if (!message) return "Error: Commit message is required.";
        // Commit only already staged files, never all local changes.
        const { stdout } = await execa(gitExecutable, ["commit", "-m", message], await gitOpts("otherTools.git.commit"));
        return stdout;
      }
      if (action === "log") {
        const limit = (args.limit as number) || 5;
        const { stdout } = await execa(gitExecutable, ["log", `-${limit}`, "--oneline"], await gitOpts("otherTools.git.log"));
        return stdout;
      }
      if (action === "add") {
        const targets = files;
        await execa(gitExecutable, ["add", "--", ...targets], await gitOpts("otherTools.git.addTargets"));
        return `Successfully staged files: ${targets.join(", ")}`;
      }
      if (action === "restore") {
        if (files.length === 0) {
          return "Error: The 'files' parameter is required for the restore action.";
        }
        await execa(gitExecutable, ["restore", "--", ...files], await gitOpts("otherTools.git.restore"));
        return `Successfully restored files: ${files.join(", ")}`;
      }
      if (action === "clean") {
        const { stdout } = await execa(gitExecutable, ["clean", "-f", "--", ...files], await gitOpts("otherTools.git.clean"));
        return stdout || "No selected untracked files to remove.";
      }
      return "Unknown git action.";
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return `Git action error: ${message}`;
    }
  },
};

export const screenshotTool: Tool = {
  name: "screenshot",
  description: "Capture current desktop screenshot to debug visual compose UI.",
  parameters: {
    type: "object",
    properties: {},
  },
  async execute(args, cwd, signal) {
    const { execa } = await loadExeca();
    const screenshotsDir = path.resolve(cwd, "screenshots");
    await fs.mkdir(screenshotsDir, { recursive: true });
    const outputPath = path.resolve(screenshotsDir, `screenshot_${Date.now()}.png`);
    try {
      if (process.platform === "win32") {
        const psCommand = `
          Add-Type -AssemblyName System.Windows.Forms,System.Drawing;
          $bounds = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds;
          $bmp = New-Object System.Drawing.Bitmap $bounds.Width, $bounds.Height;
          $graphics = [System.Drawing.Graphics]::FromImage($bmp);
          $graphics.CopyFromScreen($bounds.Location, [System.Drawing.Point]::Empty, $bounds.Size);
          $bmp.Save('${outputPath.replace(/\\/g, "\\\\")}');
          $graphics.Dispose();
          $bmp.Dispose();
        `.replace(/\n/s, " ");
        await execa("powershell.exe", ["-Command", psCommand], await headlessOpts({ cancelSignal: signal }, "otherTools.screenshotTool.ps"));
        return `Screenshot successfully captured: ${outputPath}`;
      } else if (process.platform === "darwin") {
        await execa("screencapture", ["-x", outputPath], await headlessOpts({ cancelSignal: signal }, "otherTools.screenshotTool.mac"));
        return `Screenshot successfully captured: ${outputPath}`;
      } else if (process.platform === "linux") {
        try {
          await execa("scrot", [outputPath], await headlessOpts({ cancelSignal: signal }, "otherTools.screenshotTool.scrot"));
          return `Screenshot successfully captured: ${outputPath}`;
        } catch {
          try {
            await execa("gnome-screenshot", ["-f", outputPath], await headlessOpts({ cancelSignal: signal }, "otherTools.screenshotTool.gnome"));
            return `Screenshot successfully captured: ${outputPath}`;
          } catch (err: any) {
            return `Failed to capture screenshot on Linux: scrot or gnome-screenshot must be installed.`;
          }
        }
      } else {
        return `Screenshot tool is not supported on platform: ${process.platform}`;
      }
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return `Failed to capture screenshot: ${message}`;
    }
  },
};

export const playwrightScreenshotTool: Tool = {
  name: "playwright_screenshot",
  description: "Capture a web page screenshot using Playwright CLI (bun x playwright screenshot). Supports custom viewports, full page scroll, browser engine, wait timeout, color scheme, and element selectors.",
  parameters: {
    type: "object",
    properties: {
      url: {
        type: "string",
        description: "The web page URL to capture (e.g., 'https://example.com' or 'http://localhost:3000').",
      },
      outputPath: {
        type: "string",
        description: "Optional output file path or filename for the screenshot PNG/JPEG. Defaults to 'screenshots/playwright_screenshot_<timestamp>.png' in current workspace.",
      },
      fullPage: {
        type: "boolean",
        description: "Whether to capture full scrollable page. Defaults to false.",
      },
      viewportWidth: {
        type: "number",
        description: "Viewport width in pixels (e.g. 1280 or 1920). Defaults to 1280.",
      },
      viewportHeight: {
        type: "number",
        description: "Viewport height in pixels (e.g. 720 or 1080). Defaults to 720.",
      },
      waitMs: {
        type: "number",
        description: "Wait time in milliseconds before taking screenshot (e.g. 2000). Defaults to 0.",
      },
      waitForSelector: {
        type: "string",
        description: "Wait for a specific CSS selector to appear before taking screenshot.",
      },
      browser: {
        type: "string",
        enum: ["chromium", "firefox", "webkit"],
        description: "Browser engine to use. Defaults to 'chromium'.",
      },
      colorScheme: {
        type: "string",
        enum: ["light", "dark"],
        description: "Emulate color scheme. Defaults to 'light'.",
      },
      ignoreHttpsErrors: {
        type: "boolean",
        description: "Ignore HTTPS/SSL certificate errors. Defaults to false.",
      },
    },
    required: ["url"],
  },
  async execute(args, cwd, signal) {
    const { execa } = await loadExeca();
    const rawUrl = (args.url as string)?.trim();
    if (!rawUrl) {
      return "Error: URL parameter is required.";
    }

    let targetUrl = rawUrl;
    if (!/^https?:\/\//i.test(targetUrl)) {
      targetUrl = `http://${targetUrl}`;
    }

    const defaultFilename = `playwright_screenshot_${Date.now()}.png`;
    const targetOutputPath = args.outputPath
      ? path.resolve(cwd, args.outputPath as string)
      : path.resolve(cwd, "screenshots", defaultFilename);

    const cmdArgs = ["playwright", "screenshot"];

    if (args.fullPage) {
      cmdArgs.push("--full-page");
    }

    const width = typeof args.viewportWidth === "number" ? args.viewportWidth : 1280;
    const height = typeof args.viewportHeight === "number" ? args.viewportHeight : 720;
    cmdArgs.push("--viewport-size", `${width}, ${height}`);

    if (typeof args.waitMs === "number" && args.waitMs > 0) {
      cmdArgs.push("--wait-for-timeout", String(args.waitMs));
    }

    if (args.waitForSelector && typeof args.waitForSelector === "string") {
      cmdArgs.push("--wait-for-selector", args.waitForSelector.trim());
    }

    if (args.browser && typeof args.browser === "string") {
      cmdArgs.push("-b", args.browser.trim());
    }

    if (args.colorScheme && typeof args.colorScheme === "string") {
      cmdArgs.push("--color-scheme", args.colorScheme.trim());
    }

    if (args.ignoreHttpsErrors) {
      cmdArgs.push("--ignore-https-errors");
    }

    cmdArgs.push(targetUrl, targetOutputPath);

    const bunCommand = process.versions.bun ? process.execPath : "bun";
    try {
      await fs.mkdir(path.dirname(targetOutputPath), { recursive: true });
      await execa(bunCommand, ["x", ...cmdArgs], await headlessOpts({ cwd, cancelSignal: signal }, "otherTools.playwright.screenshot"));
      return `Playwright screenshot successfully captured and saved to: ${targetOutputPath}`;
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      if (
        message.includes("playwright install") ||
        message.includes("Executable doesn't exist") ||
        message.includes("Looks like Playwright was just installed") ||
        message.includes("browser has not been downloaded")
      ) {
        try {
          const browserType = (args.browser as string)?.trim() || "chromium";
          await execa(bunCommand, ["x", "playwright", "install", browserType], await headlessOpts({ cwd, cancelSignal: signal }, "otherTools.playwright.install"));
          await execa(bunCommand, ["x", ...cmdArgs], await headlessOpts({ cwd, cancelSignal: signal }, "otherTools.playwright.screenshot"));
          return `Playwright screenshot successfully captured and saved to: ${targetOutputPath}`;
        } catch (installErr: unknown) {
          const installMessage = installErr instanceof Error ? installErr.message : String(installErr);
          return `Failed to capture Playwright screenshot (auto-install failed): ${installMessage}`;
        }
      }
      return `Failed to capture Playwright screenshot: ${message}`;
    }
  },
};



export const androidCliTool: Tool = {
  name: "android_cli",
  description: "Execute an Android CLI command (e.g., 'sdk list', 'emulator list', 'run'). Returns the output.",
  parameters: {
    type: "object",
    properties: {
      command: {
        type: "string",
        description: "The android subcommand and options to run (e.g., 'sdk list', 'emulator list', 'info'). Do not include the 'android' command prefix.",
      },
    },
    required: ["command"],
  },
  async execute(args, cwd, signal) {
    const { ensureAndroidCliInstalled } = await loadAndroidSetup();
    const { execa } = await loadExeca();
    const { appendActiveToolOutput, clearActiveToolOutput } = await loadState();
    const { killProcessTree } = await loadShellTools();
    const { detectInteractivePrompt } = await loadHelpers();
    const subCommand = args.command as string;
    await ensureAndroidCliInstalled();
    const isWin = process.platform === "win32";
    let exe = "android";
    if (isWin) {
      const userProfile = process.env.USERPROFILE || process.env.HOMEPATH || "C:\\Users\\USER";
      const winPath = path.join(userProfile, "AppData", "AndroidCLI", "android.exe");
      try {
        await fs.access(winPath);
        exe = `"${winPath}"`;
      } catch {}
    } else {
      const home = process.env.HOME || "";
      const unixPath = path.join(home, ".android-cli", "bin", "android");
      try {
        await fs.access(unixPath);
        exe = unixPath;
      } catch {}
    }
    const fullCommand = isWin ? `& ${exe} ${subCommand}` : `${exe} ${subCommand}`;
    try {
      clearActiveToolOutput();
      const proc = execa(fullCommand, await headlessOpts({ cwd, shell: isWin ? "powershell.exe" : true, all: true }, "otherTools.androidCliTool"));

      const abortHandler = () => {
        killProcessTree(proc.pid);
      };

      if (signal) {
        if (signal.aborted) {
          killProcessTree(proc.pid);
          throw new Error("AbortError");
        }
        signal.addEventListener("abort", abortHandler);
      }

      let interactiveWarning: string | null = null;
      proc.all?.on("data", (data) => {
        const text = data.toString();
        appendActiveToolOutput(text);
        const warning = detectInteractivePrompt(text);
        if (warning && !interactiveWarning) {
          interactiveWarning = warning;
          killProcessTree(proc.pid);
        }
      });

      try {
        const result = await proc;
        clearActiveToolOutput();
        if (interactiveWarning) {
          return `Error: Interactive prompt detected. Execution aborted.\n\n${interactiveWarning}\n\nTo interact with this command, please run it using 'run_background_process', then send inputs using 'manage_background_process' (action: 'send_input').`;
        }
        let output = (result.all || "").trim();
        return output || "(no output)";
      } finally {
        if (signal) {
          signal.removeEventListener("abort", abortHandler);
        }
      }
    } catch (err: unknown) {
      clearActiveToolOutput();
      if (signal?.aborted || (err instanceof Error && (err.name === "AbortError" || err.name === "CancelError"))) {
        const abortErr = new Error("AbortError");
        abortErr.name = "AbortError";
        throw abortErr;
      }
      const message = err instanceof Error ? err.message : String(err);
      return `Android CLI error: ${message}`;
    }
  },
};

export const searchHistoryTool: Tool = {
  name: "search_history",
  description: "Search conversation history for a query string. By default searches current workspace sessions; set cross_session=true to search ALL sessions across all projects. Set debug=true to include verbose matching logs.",
  parameters: {
    type: "object",
    properties: {
      query: {
        type: "string",
        description: "The search query or keyword to look for in the history files (case-insensitive)",
      },
      cross_session: {
        type: "boolean",
        description: "If true, search ALL sessions across all projects/workspaces, not just the current one. Default: false.",
      },
      debug: {
        type: "boolean",
        description: "If true, include verbose step-by-step debug logs of the semantic search matching and prompts. Default: false.",
      },
    },
    required: ["query"],
  },
  async execute(args, cwd, signal) {
    const query = args.query as string;
    if (!query) {
      return "Error: query parameter is required.";
    }
    const crossSession = args.cross_session === true;
    const debug = args.debug === true;
    try {
      const { agentLocalStorage } = await import("../agent.js");
      const currentAgent = agentLocalStorage.getStore();
      const isMulti = false;
      const { historySearchService } = await import("../historySearchService.js");
      
      const debugLogs: string[] = [];
      const onDebug = (msg: string) => {
        if (debug) {
          debugLogs.push(msg);
        }
        if (currentAgent && typeof currentAgent.onEvent === "function") {
          currentAgent.onEvent({
            type: "tool_progress",
            toolCallId: "",
            message: msg,
          });
        }
      };
      const result = await historySearchService.searchHybrid(query, { isMulti, crossSession, onDebug, workspaceDir: cwd });
      if (debug && debugLogs.length > 0) {
        return `[DEBUG LOGS]\n${debugLogs.join("\n")}\n\n${result}`;
      }
      return result;
    } catch (err: any) {
      return `Error searching history: ${err.message}`;
    }
  },
};

// ─── load_pinned_session ─────────────────────────────────────────────────────

export const loadPinnedSessionTool: Tool = {
  name: "load_pinned_session",
  description: "Load and study the full conversation history from a past session that has pinned messages. Use this to learn from previous sessions' context, decisions, and implementations. Use search_history(cross_session=true) first to find relevant sessions, or check the pinned knowledge in your system prompt.",
  parameters: {
    type: "object",
    properties: {
      session_path: {
        type: "string",
        description: "Absolute path to the session JSON file to load. You can find these paths from pinned knowledge entries or search_history results.",
      },
      max_chars: {
        type: "number",
        description: "Maximum characters to return from the session transcript. Default: 30000.",
      },
    },
    required: ["session_path"],
  },
  async execute(args, cwd, signal) {
    const sessionPath = args.session_path as string;
    const maxChars = (args.max_chars as number) || 30000;
    if (!sessionPath) {
      return "Error: session_path parameter is required.";
    }
    try {
      const { getSessionTranscript, getAllKnowledge } = await import("../pinnedKnowledge.js");

      // Verify the session path exists in our knowledge store (security check)
      const allEntries = getAllKnowledge({ limit: 500 });
      const knownPaths = new Set(allEntries.map((e) => e.sourceSessionPath));

      let transcript: string | null = null;
      const { getSettings } = await import("../config.js");
      const settings = getSettings();
      if (settings.enableRmemory) {
        try {
          const { getRMemoryClient } = await import("../rmemoryUtil.js");
          const client = getRMemoryClient(3000);
          const sessionId = path.basename(sessionPath, ".json");
          const rmemoryMessages = await client.getConversationMessages(sessionId);
          if (rmemoryMessages.length > 0) {
            const lines = rmemoryMessages.map((m) => `[${m.role.toUpperCase()}]: ${m.content || ""}`);
            transcript = lines.join("\n\n");
            if (transcript.length > maxChars) {
              transcript = transcript.slice(-maxChars);
              transcript = "... [earlier content truncated] ...\n\n" + transcript;
            }
          }
        } catch {}
      }

      if (!transcript) {
        transcript = getSessionTranscript(sessionPath, maxChars);
      }

      if (!transcript) {
        return `Error: Could not read session at ${sessionPath}. File may not exist or is corrupted.`;
      }

      // Find pinned messages from this session for context
      const pinnedFromSession = allEntries.filter((e) => e.sourceSessionPath === sessionPath);
      let header = `📁 SESSION TRANSCRIPT: ${sessionPath}\n`;
      if (pinnedFromSession.length > 0) {
        header += `📌 ${pinnedFromSession.length} pinned message(s) from this session:\n`;
        for (const p of pinnedFromSession.slice(0, 5)) {
          header += `  - [${p.role}] ${p.preview.substring(0, 100)}${p.tag ? ` #${p.tag}` : ""}\n`;
        }
      }
      header += `\n${"─".repeat(60)}\n\n`;

      return header + transcript;
    } catch (err: any) {
      return `Error loading pinned session: ${err.message}`;
    }
  },
};

// ─── search_pinned_knowledge ─────────────────────────────────────────────────

export const searchPinnedKnowledgeTool: Tool = {
  name: "search_pinned_knowledge",
  description: "Search the global pinned knowledge base — important messages pinned across ALL sessions and projects. Returns pinned content with metadata (agent tags, session paths). Use load_pinned_session with the returned session_path to read full conversation history.",
  parameters: {
    type: "object",
    properties: {
      query: {
        type: "string",
        description: "Search query to find relevant pinned knowledge entries.",
      },
      working_directory: {
        type: "string",
        description: "Optional: filter results to only entries from this working directory/project.",
      },
      tag: {
        type: "string",
        description: "Optional: filter results to only entries with this specific tag.",
      },
      limit: {
        type: "number",
        description: "Maximum number of results to return. Default: 20.",
      },
    },
    required: ["query"],
  },
  async execute(args, cwd, signal) {
    const query = args.query as string;
    if (!query) return "Error: query parameter is required.";

    try {
      const { searchKnowledge } = await import("../pinnedKnowledge.js");
      const results = await searchKnowledge(query, {
        workingDirectory: (args.working_directory as string | undefined) || cwd,
        tag: args.tag as string | undefined,
        limit: (args.limit as number) || 20,
      });

      if (results.length === 0) {
        return `No pinned knowledge entries found for: "${query}"`;
      }

      const lines: string[] = [];
      lines.push(`📌 Found ${results.length} pinned knowledge entries for "${query}":\n`);

      for (let i = 0; i < results.length; i++) {
        const e = results[i];
        const tagStr = e.tag ? ` #${e.tag}` : "";
        const agentStr = e.agentTag ? ` [${e.agentTag.tier}${e.agentTag.subagentType ? ":" + e.agentTag.subagentType : ""}]` : "";
        lines.push(`[${i + 1}] ${e.role.toUpperCase()}${agentStr}${tagStr}`);
        lines.push(`    ${e.preview.replace(/\n/g, " ").substring(0, 200)}`);
        lines.push(`    📁 Session: ${e.sourceSessionPath}`);
        lines.push(`    📂 Project: ${e.workingDirectory}`);
        lines.push("");
      }

      lines.push("Tip: Use load_pinned_session(session_path) to read the full conversation from any of these sessions.");
      return lines.join("\n");
    } catch (err: any) {
      return `Error searching pinned knowledge: ${err.message}`;
    }
  },
};

// ─── git_worktree ────────────────────────────────────────────────────────────

export const gitWorktreeTool: Tool = {
  name: "git_worktree",
  description: "Manage Git worktrees (list, add, remove, prune) to inspect or clean up isolated workspaces.",
  parameters: {
    type: "object",
    properties: {
      action: {
        type: "string",
        enum: ["list", "add", "remove", "prune"],
        description: "The action to perform: 'list' (list worktrees), 'add' (create a worktree), 'remove' (remove a worktree), 'prune' (prune stale worktree metadata)",
      },
      path: {
        type: "string",
        description: "Path for the worktree directory (required for add and remove)",
      },
      branch: {
        type: "string",
        description: "Branch name or commit hash to check out (optional/required for add)",
      },
      force: {
        type: "boolean",
        description: "Force remove the worktree (optional for remove)",
      },
    },
    required: ["action"],
  },
  async execute(args, cwd, signal) {
    const { formatUnknownActionError } = await loadHelpers();
    const action = args.action as string;
    const validActions = ["list", "add", "remove", "prune"];
    if (!validActions.includes(action)) {
      return formatUnknownActionError(action, validActions);
    }
    const worktreePath = args.path as string;
    const branch = args.branch as string;
    const force = args.force === true;

    const workspaceMode = await loadWorkspaceMode();
    const { execa } = await loadExeca();
    // SSH routing: run git worktree commands on remote host via sshProxy.
    if (workspaceMode.isSsh()) {
      try {
        const { sshProxy } = await import("../ssh/sshProxy.js");
        const remoteCwd = workspaceMode.getConfig()?.remoteCwd || cwd;
        const esc = (s: string) => sshProxy.escapeShellArg(s);
        const runRemote = async (cmd: string) => {
          const res = await sshProxy.exec(cmd, remoteCwd);
          if (res.exitCode !== 0) {
            throw new Error((res.stderr || res.stdout || `exit ${res.exitCode}`).trim());
          }
          return res.stdout || "";
        };

        if (action === "list") {
          const out = await runRemote("git worktree list");
          return out || "No Git worktrees found.";
        }
        if (action === "prune") {
          const out = await runRemote("git worktree prune");
          return out || "Git worktrees pruned successfully.";
        }
        if (action === "add") {
          if (!worktreePath) return "Error: path parameter is required to add a worktree.";
          // Boundary enforcement: reject paths that escape remoteCwd.
          const candidate = `${remoteCwd.replace(/\/+$/, "")}/${worktreePath.replace(/^\/+/, "")}`.replace(/\/{2,}/g, "/");
          let absoluteRemote: string;
          try {
            absoluteRemote = sshProxy.normalizePosixPath(candidate);
          } catch (err: any) {
            return `Git SSH worktree error: ${err?.message || err}`;
          }
          const branchPart = branch ? ` ${esc(branch)}` : "";
          const out = await runRemote(`git worktree add ${esc(absoluteRemote)}${branchPart}`);
          return out || `Worktree added at ${absoluteRemote}`;
        }
        if (action === "remove") {
          if (!worktreePath) return "Error: path parameter is required to remove a worktree.";
          const candidate = `${remoteCwd.replace(/\/+$/, "")}/${worktreePath.replace(/^\/+/, "")}`.replace(/\/{2,}/g, "/");
          let absoluteRemote: string;
          try {
            absoluteRemote = sshProxy.normalizePosixPath(candidate);
          } catch (err: any) {
            return `Git SSH worktree error: ${err?.message || err}`;
          }
          const forcePart = force ? " --force" : "";
          try {
            const out = await runRemote(`git worktree remove ${esc(absoluteRemote)}${forcePart}`);
            return out || `Worktree at ${absoluteRemote} removed successfully.`;
          } catch (err: any) {
            const message = err instanceof Error ? err.message : String(err);
            if (force && /not a working tree/i.test(message)) {
              const out = await runRemote("git worktree prune");
              return out
                ? `Worktree metadata pruned after stale remove.\n${out}`
                : "Worktree metadata pruned after stale remove.";
            }
            if (force && /(filename too long|directory not empty|failed to delete)/i.test(message)) {
              await runRemote(`rm -rf ${esc(absoluteRemote)}`);
              const out = await runRemote("git worktree prune");
              return out
                ? `Worktree directory removed with filesystem fallback: ${absoluteRemote}\n${out}`
                : `Worktree directory removed with filesystem fallback: ${absoluteRemote}`;
            }
            throw err;
          }
        }
        return `Error: Unknown action "${action}"`;
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        return `Git SSH worktree error: ${message}`;
      }
    }

    try {
      if (action === "list") {
        const { stdout } = await execa("git", ["worktree", "list"], await headlessOpts({ cwd, cancelSignal: signal }, "otherTools.gitWorktree.list"));
        return stdout || "No Git worktrees found.";
      }

      if (action === "prune") {
        const { stdout } = await execa("git", ["worktree", "prune"], await headlessOpts({ cwd, cancelSignal: signal }, "otherTools.gitWorktree.prune"));
        return stdout || "Git worktrees pruned successfully.";
      }

      if (action === "add") {
        if (!worktreePath) {
          return "Error: path parameter is required to add a worktree.";
        }
        const absolutePath = path.resolve(cwd, worktreePath);
        const argsList = ["worktree", "add", absolutePath];
        if (branch) {
          argsList.push(branch);
        }
        const { stdout } = await execa("git", argsList, await headlessOpts({ cwd, cancelSignal: signal }, "otherTools.gitWorktree.action"));
        return stdout || `Worktree added at ${absolutePath}`;
      }

      if (action === "remove") {
        if (!worktreePath) {
          return "Error: path parameter is required to remove a worktree.";
        }
        const absolutePath = path.resolve(cwd, worktreePath);
        const argsList = ["worktree", "remove", absolutePath];
        if (force) {
          argsList.push("--force");
        }
        try {
          const { stdout } = await execa("git", argsList, await headlessOpts({ cwd, cancelSignal: signal }, "otherTools.gitWorktree.action"));
          return stdout || `Worktree at ${absolutePath} removed successfully.`;
        } catch (err: any) {
          const message = err instanceof Error ? err.message : String(err);
          if (force && /not a working tree/i.test(message)) {
            const { stdout } = await execa("git", ["worktree", "prune"], await headlessOpts({ cwd, cancelSignal: signal }, "otherTools.gitWorktree.prune"));
            return stdout
              ? `Worktree metadata pruned after stale remove.\n${stdout}`
              : "Worktree metadata pruned after stale remove.";
          }

          if (force && /(filename too long|directory not empty|failed to delete)/i.test(message)) {
            await fs.rm(path.toNamespacedPath(absolutePath), {
              recursive: true,
              force: true,
              maxRetries: 3,
              retryDelay: 100,
            });
            const { stdout } = await execa("git", ["worktree", "prune"], await headlessOpts({ cwd, cancelSignal: signal }, "otherTools.gitWorktree.prune"));
            return stdout
              ? `Worktree directory removed with filesystem fallback: ${absolutePath}\n${stdout}`
              : `Worktree directory removed with filesystem fallback: ${absolutePath}`;
          }

          throw err;
        }
      }

      return `Error: Unknown action "${action}"`;
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return `Git worktree error: ${message}`;
    }
  },
};

export const getSkillsTool: Tool = {
  name: "get_skills",
  description: "List installed skills relevant to a specific task or query. Always provide a descriptive query so the AI can return the most relevant skills. If no query is given, returns all skills available in the current mode.",
  parameters: {
    type: "object",
    properties: {
      query: {
        type: "string",
        description: "Descriptive query of the task you need skills for. Be specific: include the task type (e.g. 'debug', 'test', 'deploy', 'refactor'), the technology (e.g. 'React', 'TypeScript', 'PostgreSQL'), and the goal (e.g. 'fix failing test', 'deploy to Vercel', 'optimize database queries'). More context = better results.",
      },
    },
    required: [],
  },
  async execute(args, cwd, signal) {
    try {
      const { tryStatSync } = await loadHelpers();
      const { getInstalledSkills, filterSkillsByMode } = await import("../config.js");

      const allSkills = getInstalledSkills();
      const skills = filterSkillsByMode(allSkills, false);
      const query = typeof args.query === "string" ? args.query.trim().toLowerCase() : undefined;

      let filtered = skills;

      if (query) {
        let aiFiltered: any[] = [];
        let aiSuccess = false;

        try {
          const { searchSkillsByQuery } = await import("../rmemoryUtil.js");
          const semanticResults = await searchSkillsByQuery(query, skills, 8);
          if (semanticResults.length > 0) {
            aiFiltered = semanticResults;
            aiSuccess = true;
          }
        } catch (err) {
          // Gracefully ignore embedding errors and fallback to keyword search
        }

        if (aiSuccess && aiFiltered.length > 0) {
          filtered = aiFiltered;
        } else {
          // Fallback to keyword matching if AI search failed or returned no results
          const exactMatches = skills.filter(
            (s) =>
              s.name.toLowerCase().includes(query) ||
              s.description.toLowerCase().includes(query)
          );

          if (exactMatches.length > 0) {
            filtered = exactMatches;
          } else {
            const stopWords = new Set(["a", "an", "the", "and", "or", "but", "if", "then", "else", "of", "at", "by", "for", "with", "about", "against", "between", "into", "through", "during", "before", "after", "above", "below", "to", "from", "up", "down", "in", "out", "on", "off", "over", "under", "again", "further", "then", "once", "here", "there", "when", "where", "why", "how", "all", "any", "both", "each", "few", "more", "most", "other", "some", "such", "no", "nor", "not", "only", "own", "same", "so", "than", "too", "very", "can", "will", "just", "should", "now", "use", "when", "using", "your", "custom", "skills"]);
            const keywords = query
              .replace(/[^\w\s-]/g, "")
              .split(/\s+/)
              .filter((k) => k.length > 2 && !stopWords.has(k));

            if (keywords.length > 0) {
              const docFreqs: Record<string, number> = {};
              for (const kw of keywords) {
                let count = 0;
                for (const s of skills) {
                  if (s.name.toLowerCase().includes(kw) || s.description.toLowerCase().includes(kw)) {
                    count++;
                  }
                }
                docFreqs[kw] = count;
              }

              const scored = skills
                .map((s) => {
                  let score = 0;
                  let matchedKeywordCount = 0;
                  const nameLower = s.name.toLowerCase();
                  const descLower = s.description.toLowerCase();

                  for (const kw of keywords) {
                    let keywordMatched = false;
                    const idf = Math.log(skills.length / (docFreqs[kw] || 1)) + 1;

                    if (nameLower.includes(kw)) {
                      score += 3 * idf;
                      keywordMatched = true;
                    }
                    if (descLower.includes(kw)) {
                      score += 1 * idf;
                      keywordMatched = true;
                    }
                    if (keywordMatched) {
                      matchedKeywordCount++;
                    }
                  }

                  if (matchedKeywordCount > 1) {
                    score += matchedKeywordCount * 5;
                  }

                  return { skill: s, score };
                })
                .filter((item) => item.score > 0);

              scored.sort((a, b) => b.score - a.score);
              filtered = scored.slice(0, 15).map((item) => item.skill);
            } else {
              filtered = [];
            }
          }
        }
      }

      if (filtered.length === 0) {
        if (query) {
          return `No skills found matching query: ${args.query}`;
        }
        return "No installed skills found.";
      }

      let output = "Installed Skills:\n";

      for (const s of filtered) {
        const author = s.author || "local";
        output += `- name: ${s.name}\n`;
        output += `  author: ${author}\n`;
        output += `  description: ${s.description}\n`;
        output += `  path: ${s.path}\n`;

        if (query) {
          try {
            // 1 syscall via `tryStatSync` instead of `existsSync`.
            if (tryStatSync(s.path)) {
              const content = fsSync.readFileSync(s.path, "utf-8");
              const indented = content
                .split("\n")
                .map((line) => `  ${line}`)
                .join("\n");
              output += `  content:\n${indented}\n`;
            }
          } catch (fileErr) {
            // Ignore error reading skill file
          }
        }
        output += `\n`;
      }
      return output.trim();
    } catch (err: any) {
      return `Error retrieving skills: ${err.message}`;
    }
  }
};

export {
  browserControlHandler,
  setBrowserControlHandler,
  controlBrowserTabTool,
  controlBrowserMacroSaveTool,
  controlBrowserMacroRunTool
} from "./browserMacroTools.js";

export const useSkillTool: Tool = {
  name: "use_skill",
  description: "Activate and load the instructions for a specific skill. Provide either the exact skill name (e.g. 'systematic-debugging') or the absolute path to the skill's SKILL.md file. This returns the complete contents of the skill's instructions so you can follow them.",
  parameters: {
    type: "object",
    properties: {
      skillName: {
        type: "string",
        description: "The name of the skill to use (e.g., 'systematic-debugging', 'test-driven-development-tdd', 'getting-started-with-skills').",
      },
      path: {
        type: "string",
        description: "The absolute path to the skill's SKILL.md file, if known.",
      },
    },
    required: [],
  },
  async execute(args, cwd, signal) {
    try {
      const { tryStatSync } = await loadHelpers();
      const { getInstalledSkills, isMultiModeSkill } = await import("../config.js");

      const skills = getInstalledSkills();
      const skillName = typeof args.skillName === "string" ? args.skillName.trim() : undefined;
      const skillPath = typeof args.path === "string" ? args.path.trim() : undefined;

      if (!skillName && !skillPath) {
        return "Error: You must provide either 'skillName' or 'path' to use a skill.";
      }

      let foundSkill = null;

      if (skillPath) {
        foundSkill = skills.find(s => s.path === skillPath);
        if (!foundSkill) {
          if (fsSync.existsSync(skillPath)) {
            foundSkill = {
              name: path.basename(path.dirname(skillPath)),
              description: "Custom skill file directly provided via path.",
              path: skillPath,
            };
          }
        }
      }

      if (!foundSkill && skillName) {
        const queryLower = skillName.toLowerCase();
        foundSkill = skills.find(s => s.name.toLowerCase() === queryLower);
        if (!foundSkill) {
          foundSkill = skills.find(s => {
            const folderName = path.basename(path.dirname(s.path)).toLowerCase();
            return folderName === queryLower ||
                   folderName.replace(/-/g, "_") === queryLower.replace(/-/g, "_");
          });
        }
      }

      if (!foundSkill) {
        const availableSkills = skills.filter(s => !isMultiModeSkill(s));
        const availableNames = availableSkills.map(s => `"${s.name}"`).join(", ");
        return `Error: Skill "${skillName || skillPath}" not found. Available skills: ${availableNames}`;
      }

      if (isMultiModeSkill(foundSkill)) {
        return `Error: Skill "${foundSkill.name}" is a multi-agent orchestration skill and is not available in single-agent mode. Use single-agent skills such as "single-agent-cognitive-scaleup" or "systematic-debugging".`;
      }

      if (!tryStatSync(foundSkill.path)) {
        return `Error: Skill instruction file not found at path: ${foundSkill.path}`;
      }

      const content = fsSync.readFileSync(foundSkill.path, "utf-8");
      
      let output = `### Activated Skill: ${foundSkill.name}\n`;
      output += `**Path**: ${foundSkill.path}\n`;
      output += `**Description**: ${foundSkill.description}\n\n`;
      output += `#### Skill Instructions (Read and follow carefully):\n`;
      output += `\`\`\`markdown\n${content}\n\`\`\``;

      return output;
    } catch (err: any) {
      return `Error using skill: ${err.message}`;
    }
  }
};
