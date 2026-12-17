import { StringDecoder } from "node:string_decoder";
import { exec, execSync } from "child_process";
import path from "path";
import fs from "fs";
import type { Tool, BackgroundTask } from "./types.js";
import { getGlobalConfigDir, getRootConfigDir, getWorkspaceTasksLogDir } from "../config/paths.js";
import {
  applyProcessIntent,
  traceChildProcess,
} from "../process/processSpawnPolicy.js";
import { 
  formatCommandForPowerShell, 
  truncateOutput, 
  detectInteractivePrompt, 
  resolveWindowsShell,
  normalizeGitPaths,
  normalizeWindowsPackageRunner,
  formatUnknownActionError,
  augmentWindowsEnvPath,
  killProcessTree,
} from "./helpers.js";

import { workspaceMode } from "../ssh/workspaceMode.js";
import { createCommandLog, formatOutputWithLogReference } from "./commandLogger.js";
import { assessShellDeleteCommand } from "./shellDeleteGuard.js";
import { rollingCommandOutput } from "./commandOutputPaging.js";
import { agentLocalStorage } from "../agentLocalStorage.js";
import { classifyVerificationCommand, queueTaskVerificationEvidence } from "../selfdev/taskEvidence.js";
import net from "net";
import { getProcessSupervisor } from "../process/processSupervisor.js";

function queueVerificationEvidence(command: string, toolName: "bash" | "run_command", exitCode: unknown): void {
  if (typeof exitCode !== "number" || !Number.isSafeInteger(exitCode)) return;
  const classification = classifyVerificationCommand(command);
  if (!classification) return;
  const agent = agentLocalStorage.getStore();
  if (!agent) return;
  queueTaskVerificationEvidence(agent, { ...classification, toolName, exitCode });
}

function blockedShellDeleteMessage(command: string, cwd: string, workspaceRoot: string): string | null {
  const assessment = assessShellDeleteCommand(command, { cwd, workspaceRoot });
  return assessment.action === "block" ? `Error: Blocked destructive command: ${assessment.reason}` : null;
}

/**
 * Bound the caller-supplied timeout. A negative, zero, NaN or Infinity value
 * used to reach setTimeout directly, where it fired on the next tick and
 * killed the command with a bogus "timeout" error.
 */
function normalizeCommandTimeout(value: unknown, fallbackMs = 120000): number {
  const parsed = Math.floor(Number(value));
  if (!Number.isFinite(parsed) || parsed <= 0) return fallbackMs;
  return Math.min(3600000, Math.max(1000, parsed));
}

/** Resolve the working directory only from a non-empty string argument. */
function resolveCommandCwd(baseCwd: string, value: unknown): string {
  return typeof value === "string" && value.trim() ? path.resolve(baseCwd, value) : baseCwd;
}

async function isPortAvailable(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once("error", () => resolve(false));
    server.once("listening", () => {
      server.close();
      resolve(true);
    });
    server.listen(port);
  });
}

async function findAvailablePort(startPort: number): Promise<number> {
  let port = startPort;
  while (port <= 65535) {
    if (await isPortAvailable(port)) return port;
    port++;
  }
  return startPort;
}

export async function adjustCommandPorts(command: string): Promise<string> {
  let adjusted = command;
  const portRegexes = [
    /(PORT=)(\d+)/gi,
    /(--port\s+)(\d+)/gi,
    /(-p\s+)(\d+)/gi
  ];

  for (const regex of portRegexes) {
    let match;
    while ((match = regex.exec(adjusted)) !== null) {
      const prefix = match[1];
      const originalPort = parseInt(match[2], 10);
      if (Number.isInteger(originalPort) && originalPort >= 1 && originalPort <= 65535) {
        const newPort = await findAvailablePort(originalPort);
        if (newPort !== originalPort) {
          adjusted = adjusted.replace(match[0], `${prefix}${newPort}`);
        }
      }
    }
  }
  return adjusted;
}

export async function acquireNpmLock(): Promise<() => void> {
  const lockPath = path.join(getRootConfigDir(), "npm_install.lock");
  const start = Date.now();
  while (true) {
    try {
      const fd = fs.openSync(lockPath, "wx");
      fs.writeSync(fd, String(process.pid));
      fs.closeSync(fd);
      return () => {
        try {
          fs.unlinkSync(lockPath);
        } catch {}
      };
    } catch (err: any) {
      if (err.code === "EEXIST") {
        try {
          const stat = fs.statSync(lockPath);
          if (Date.now() - stat.mtimeMs > 120000) {
            try { fs.unlinkSync(lockPath); } catch {}
            continue;
          }
        } catch {}
      }
      if (Date.now() - start > 60000) {
        return () => {};
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
}

export function formatAndTruncateOutput(output: string, maxLines: number, logPath: string): string {
  const trimmed = output.trim();
  const lines = trimmed.split(/\r?\n/);
  if (lines.length > maxLines) {
    const lastLines = lines.slice(lines.length - maxLines).join("\n");
    return `${lastLines}\n\n... (output truncated, full logs saved at: ${logPath})`;
  }
  return trimmed;
}

export { killProcessTree } from "./helpers.js";


export const bashTool: Tool = {
  name: "bash",
  description:
    "Execute a shell command with a 120s default timeout (max 1h). Use for git, npm, build tools, etc. Returns stdout+stderr.",
  parameters: {
    type: "object",
    properties: {
      command: {
        type: "string",
        description: "The command to execute",
      },
      timeout: {
        type: "number",
        minimum: 1000,
        maximum: 3600000,
        description: "Timeout in ms (default 120000)",
      },
    },
    required: ["command"],
  },
  async execute(args, cwd, signal) {
    const { sshRunCommandExecute } = await import("../ssh/sshCommands.js");
    const { clearActiveToolOutput, appendActiveToolOutput } = await import("./state.js");
    const rawCommand = (args.command ?? args.cmd) as string | undefined;
    if (!rawCommand || typeof rawCommand !== "string" || rawCommand.trim() === "") {
      return "Error: Missing required parameter 'command'. Provide the shell command to execute.";
    }
    if (workspaceMode.isSsh()) {
      // In SSH mode, default cwd to remote workspace cwd so commands like `dir`, `pwd`, `ls`
      // resolve correctly without violating workspace boundaries.
      // Skip pathHelpers boundary validation entirely — sshProxy.normalizePosixPath enforces
      // it correctly for remote paths.
      const sshCfg = workspaceMode.getConfig();
      const remoteCwd = sshCfg?.remoteCwd || ".";
      const requestedCwd = (args.cwd as string | undefined) || remoteCwd;
      return await sshRunCommandExecute(rawCommand, requestedCwd, undefined, signal);
    }
    let command = normalizeGitPaths(rawCommand).replace(/\r\n/g, "\n");
    const timeout = normalizeCommandTimeout(args.timeout);
    
    let shellPath: string | boolean = true;
    if (process.platform === "win32") {
      const resolved = resolveWindowsShell();
      shellPath = resolved.shellPath;
      if (!resolved.isBash) {
        command = formatCommandForPowerShell(command);
      }
    }

    const blockedDelete = blockedShellDeleteMessage(command, cwd, cwd);
    if (blockedDelete) return blockedDelete;

    const cmdLogger = createCommandLog(command, cwd);

    let timeoutId: NodeJS.Timeout | undefined;
    const timeoutPromise = new Promise<never>((_, reject) => {
      timeoutId = setTimeout(() => {
        const err = new Error("TimeoutError");
        err.name = "TimeoutError";
        reject(err);
      }, timeout);
    });

    const unbufferedEnv: NodeJS.ProcessEnv = augmentWindowsEnvPath({
      ...process.env,
      PYTHONUNBUFFERED: "1",
      FORCE_COLOR: "1",
      CI: "1",
    });

    try {
      clearActiveToolOutput();
      const capture = rollingCommandOutput();
      const decoder = new StringDecoder("utf8");
      let procRecordId: string | undefined;
      try {
        const reg = await getProcessSupervisor().registerProcess({
          component: "shell_tool",
          executable: String(shellPath),
          args: [command],
          workspaceRoot: cwd,
          launchIntent: "headless",
          cleanupPolicy: "caller_owned",
          taskId: cmdLogger.id,
        });
        procRecordId = reg.recordId;
      } catch {}
      const bashExecOpts = applyProcessIntent({
        shell: shellPath,
        cwd,
        reject: false,
        buffer: false,
        all: true,
        env: unbufferedEnv,
        stdin: "ignore" as const,
      }, "headless");
      const { execa } = await import("execa");
      const proc = traceChildProcess(
        execa(command, bashExecOpts),
        {
          caller: "shellTools.bash",
          executable: String(shellPath),
          args: [command],
          cwd,
          intent: "headless",
          options: bashExecOpts,
        }
      );

      if (signal?.aborted) {
        try { proc.kill("SIGKILL"); } catch {}
        killProcessTree(proc.pid);
        cmdLogger.end(null, "Aborted");
        const abortErr = new Error("AbortError");
        abortErr.name = "AbortError";
        throw abortErr;
      }

      let abortPromiseReject: ((err: any) => void) | undefined;
      const abortPromise = new Promise<never>((_, reject) => {
        abortPromiseReject = reject;
      });

      const abortHandler = () => {
        try {
          proc.kill("SIGKILL");
        } catch {}
        killProcessTree(proc.pid);
        cmdLogger.end(null, "Aborted");
        const err = new Error("AbortError");
        err.name = "AbortError";
        abortPromiseReject?.(err);
      };

      if (signal) {
        signal.addEventListener("abort", abortHandler, { once: true });
      }

      if (procRecordId && proc.pid) {
        void getProcessSupervisor().recordProcessSpawn(procRecordId, proc.pid).catch(() => {});
      }
      let interactiveWarning: string | null = null;
      proc.all?.on("data", (data) => {
        const text = decoder.write(Buffer.isBuffer(data) ? data : Buffer.from(data));
        appendActiveToolOutput(text);
        cmdLogger.write(text);
        capture.append(text);
        const warning = detectInteractivePrompt(text);
        if (warning) {
          interactiveWarning = warning;
          killProcessTree(proc.pid);
        }
      });

      try {
        const result = await Promise.race([proc, timeoutPromise, abortPromise]);
        const remaining = decoder.end();
        if (remaining) { cmdLogger.write(remaining); capture.append(remaining); }
        clearActiveToolOutput();
        let output = capture.preview(cmdLogger.id).trim();
        if (!interactiveWarning) queueVerificationEvidence(rawCommand, "bash", result.exitCode);
        const exitCodeNum = typeof result.exitCode === "number" ? result.exitCode : 0;
        if (procRecordId) {
          void getProcessSupervisor().recordProcessExit(procRecordId, {
            exitCode: exitCodeNum,
            source: "shellTools.exec",
          }).catch(() => {});
        }
        cmdLogger.end(exitCodeNum, interactiveWarning || undefined);
        output = formatOutputWithLogReference(output, 100, cmdLogger.logPath);
        
        if (interactiveWarning) {
          return `Error: Interactive prompt detected. Foreground execution aborted.\n\n${interactiveWarning}\n\nTo interact with this command, please run it in the background using 'run_background_process', then monitor it with 'manage_background_process' (action: 'status') and send inputs using 'manage_background_process' (action: 'send_input'). Full command log saved at: ${cmdLogger.logPath}`;
        }

        if (exitCodeNum !== 0) {
          return `Exit code: ${exitCodeNum}\n${output}`;
        }
        return output || "(no output)";
      } catch (innerErr: any) {
        if (innerErr && (innerErr.name === "AbortError" || signal?.aborted)) {
          try {
            proc.kill("SIGKILL");
          } catch {}
          killProcessTree(proc.pid);
          cmdLogger.end(null, "Aborted");
          const abortErr = new Error("AbortError");
          abortErr.name = "AbortError";
          throw abortErr;
        }
        if (innerErr && innerErr.name === "TimeoutError") {
          try {
            proc.kill("SIGKILL");
          } catch {}
          killProcessTree(proc.pid);
          cmdLogger.end(null, `Timeout of ${timeout}ms exceeded`);
          return `Error executing command: Timeout of ${timeout}ms exceeded. Full command log saved at: ${cmdLogger.logPath}`;
        }
        throw innerErr;
      } finally {
        cmdLogger.end();
        if (timeoutId) clearTimeout(timeoutId);
        if (signal) {
          signal.removeEventListener("abort", abortHandler);
        }
      }
    } catch (err: unknown) {
      clearActiveToolOutput();
      cmdLogger.end(null, err instanceof Error ? err.message : String(err));
      if (signal?.aborted || (err instanceof Error && (err.name === "AbortError" || err.name === "CancelError"))) {
        const abortErr = new Error("AbortError");
        abortErr.name = "AbortError";
        throw abortErr;
      }
      const message = err instanceof Error ? err.message : String(err);
      return `Error executing command: ${message}. Full command log saved at: ${cmdLogger.logPath}`;
    }
  },
};

export const runCommandTool: Tool = {
  name: "run_command",
  description: "Run a terminal command (Git Bash or PowerShell on Windows, default shell on other OS).",
  parameters: {
    type: "object",
    properties: {
      command: {
        type: "string",
        description: "The command to run",
      },
      cwd: {
        type: "string",
        description: "Optional working directory to run the command in (relative to current directory or absolute)",
      },
      timeout: {
        type: "number",
        minimum: 1000,
        maximum: 3600000,
        description: "Timeout in milliseconds (default 120000 / 2 minutes)",
      },
    },
    required: ["command"],
  },
  async execute(args, cwd, signal) {
    const { sshRunCommandExecute } = await import("../ssh/sshCommands.js");
    const { clearActiveToolOutput, appendActiveToolOutput } = await import("./state.js");
    const rawCommand = (args.command ?? args.cmd) as string | undefined;
    if (!rawCommand || typeof rawCommand !== "string" || rawCommand.trim() === "") {
      return "Error: Missing required parameter 'command'. Provide the shell command to execute.";
    }
    if (workspaceMode.isSsh()) {
      return await sshRunCommandExecute(rawCommand, args.cwd as string | undefined, undefined, signal);
    }
    let command = normalizeGitPaths(rawCommand).replace(/\r\n/g, "\n");
    const targetCwd = resolveCommandCwd(cwd, args.cwd);
    const timeout = normalizeCommandTimeout(args.timeout);

    try {
      command = await adjustCommandPorts(command);
    } catch (err: unknown) {
      return `Error: Could not check command ports: ${err instanceof Error ? err.message : String(err)}`;
    }

    const blockedDelete = blockedShellDeleteMessage(command, targetCwd, cwd);
    if (blockedDelete) return blockedDelete;

    let releaseLock: (() => void) | undefined;
    if (command.includes("npm install") || command.includes("npm i") || command.includes("yarn install") || command.includes("bun install") || command.includes("bun i")) {
      releaseLock = await acquireNpmLock();
    }

    let shellPath: string | boolean = true;
    if (process.platform === "win32") {
      const resolved = resolveWindowsShell();
      shellPath = resolved.shellPath;
      if (resolved.isBash && /^(npm|npx|pnpm|yarn|bun)(\s|$)/.test(command)) {
        command = normalizeWindowsPackageRunner(command);
      } else if (!resolved.isBash) {
        command = formatCommandForPowerShell(command);
      }
    }

    const cmdLogger = createCommandLog(command, targetCwd);

    let timeoutId: NodeJS.Timeout | undefined;
    const timeoutPromise = new Promise<never>((_, reject) => {
      timeoutId = setTimeout(() => {
        const err = new Error("TimeoutError");
        err.name = "TimeoutError";
        reject(err);
      }, timeout);
    });

    const unbufferedEnv: NodeJS.ProcessEnv = augmentWindowsEnvPath({
      ...process.env,
      PYTHONUNBUFFERED: "1",
      FORCE_COLOR: "1",
      CI: "1",
    });

    try {
      clearActiveToolOutput();
      const capture = rollingCommandOutput();
      const decoder = new StringDecoder("utf8");
      let procRecordId: string | undefined;
      try {
        const reg = await getProcessSupervisor().registerProcess({
          component: "shell_tool",
          executable: String(shellPath),
          args: [command],
          workspaceRoot: targetCwd,
          launchIntent: "headless",
          cleanupPolicy: "caller_owned",
          taskId: cmdLogger.id,
        });
        procRecordId = reg.recordId;
      } catch {}
      const runCmdOpts = applyProcessIntent({
        shell: shellPath,
        cwd: targetCwd,
        reject: false,
        buffer: false,
        all: true,
        env: unbufferedEnv,
        stdin: "ignore" as const,
      }, "headless");
      const { execa } = await import("execa");
      const proc = traceChildProcess(
        execa(command, runCmdOpts),
        {
          caller: "shellTools.run_command",
          executable: String(shellPath),
          args: [command],
          cwd: targetCwd,
          intent: "headless",
          options: runCmdOpts,
        }
      );

      if (signal?.aborted) {
        try { proc.kill("SIGKILL"); } catch {}
        killProcessTree(proc.pid);
        cmdLogger.end(null, "Aborted");
        const abortErr = new Error("AbortError");
        abortErr.name = "AbortError";
        throw abortErr;
      }

      let abortPromiseReject: ((err: any) => void) | undefined;
      const abortPromise = new Promise<never>((_, reject) => {
        abortPromiseReject = reject;
      });

      const abortHandler = () => {
        try {
          proc.kill("SIGKILL");
        } catch {}
        killProcessTree(proc.pid);
        cmdLogger.end(null, "Aborted");
        const err = new Error("AbortError");
        err.name = "AbortError";
        abortPromiseReject?.(err);
      };

      if (signal) {
        signal.addEventListener("abort", abortHandler, { once: true });
      }

      if (procRecordId && proc.pid) {
        void getProcessSupervisor().recordProcessSpawn(procRecordId, proc.pid).catch(() => {});
      }
      let interactiveWarning: string | null = null;
      proc.all?.on("data", (data) => {
        const text = decoder.write(Buffer.isBuffer(data) ? data : Buffer.from(data));
        appendActiveToolOutput(text);
        cmdLogger.write(text);
        capture.append(text);
        const warning = detectInteractivePrompt(text);
        if (warning) {
          interactiveWarning = warning;
          killProcessTree(proc.pid);
        }
      });

      try {
        const result = await Promise.race([proc, timeoutPromise, abortPromise]);
        const remaining = decoder.end();
        if (remaining) { cmdLogger.write(remaining); capture.append(remaining); }
        clearActiveToolOutput();
        let output = capture.preview(cmdLogger.id).trim();
        if (!interactiveWarning) queueVerificationEvidence(rawCommand, "run_command", result.exitCode);
        const exitCodeNum = typeof result.exitCode === "number" ? result.exitCode : 0;
        if (procRecordId) {
          void getProcessSupervisor().recordProcessExit(procRecordId, {
            exitCode: exitCodeNum,
            source: "shellTools.exec",
          }).catch(() => {});
        }
        cmdLogger.end(exitCodeNum, interactiveWarning || undefined);
        output = formatOutputWithLogReference(output, 100, cmdLogger.logPath);

        if (interactiveWarning) {
          return `Error: Interactive prompt detected. Foreground execution aborted.\n\n${interactiveWarning}\n\nTo interact with this command, please run it in the background using 'run_background_process', then monitor it with 'manage_background_process' (action: 'status') and send inputs using 'manage_background_process' (action: 'send_input'). Full command log saved at: ${cmdLogger.logPath}`;
        }

        if (exitCodeNum !== 0) {
          const reporterHint = /Failed to load custom Reporter from (\w+)/.exec(output)?.[1];
          const hint = reporterHint ? `\nFix: Vitest reporter "${reporterHint}" is unavailable. Use default output, --reporter=dot, or --reporter=json.` : "";
          return `Exit code: ${exitCodeNum}\n${output}${hint}`;
        }

        return output || "(no output)";
      } catch (innerErr: any) {
        if (innerErr && (innerErr.name === "AbortError" || signal?.aborted)) {
          try {
            proc.kill("SIGKILL");
          } catch {}
          killProcessTree(proc.pid);
          cmdLogger.end(null, "Aborted");
          const abortErr = new Error("AbortError");
          abortErr.name = "AbortError";
          throw abortErr;
        }
        if (innerErr && innerErr.name === "TimeoutError") {
          try {
            proc.kill("SIGKILL");
          } catch {}
          killProcessTree(proc.pid);
          cmdLogger.end(null, `Timeout of ${timeout}ms exceeded`);
          return `Error executing command: Timeout of ${timeout}ms exceeded. Full command log saved at: ${cmdLogger.logPath}. If this command is a long-running process (like a dev server, watcher, or database), please run it in the background using 'run_background_process' instead.`;
        }
        throw innerErr;
      } finally {
        cmdLogger.end();
        if (timeoutId) clearTimeout(timeoutId);
        if (signal) {
          signal.removeEventListener("abort", abortHandler);
        }
        if (releaseLock) releaseLock();
      }
    } catch (err: unknown) {
      clearActiveToolOutput();
      cmdLogger.end(null, err instanceof Error ? err.message : String(err));
      if (signal?.aborted || (err instanceof Error && (err.name === "AbortError" || err.name === "CancelError"))) {
        const abortErr = new Error("AbortError");
        abortErr.name = "AbortError";
        throw abortErr;
      }
      const message = err instanceof Error ? err.message : String(err);
      return `Error executing command: ${message}. Full command log saved at: ${cmdLogger.logPath}`;
    }
  },
};

import http from "http";
import url from "url";

async function pingPort(port: number, host: string = "localhost"): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.createConnection({ port, host, timeout: 1000 });
    socket.on("connect", () => {
      socket.end();
      resolve(true);
    });
    socket.on("error", () => {
      resolve(false);
    });
    socket.on("timeout", () => {
      socket.destroy();
      resolve(false);
    });
  });
}

async function pingHttp(targetUrl: string): Promise<boolean> {
  return new Promise((resolve) => {
    try {
      const parsed = url.parse(targetUrl);
      const req = http.get({
        hostname: parsed.hostname || "localhost",
        port: parsed.port ? Number(parsed.port) : (parsed.protocol === "https:" ? 443 : 80),
        path: parsed.path || "/",
        timeout: 1000,
      }, (res) => {
        res.resume();
        resolve(true);
      });
      req.on("error", () => {
        resolve(false);
      });
      req.on("timeout", () => {
        req.destroy();
        resolve(false);
      });
    } catch {
      resolve(false);
    }
  });
}

export const runBackgroundProcessTool: Tool = {
  name: "run_background_process",
  description: "Run a shell command in the background. Returns a process ID.",
  parameters: {
    type: "object",
    properties: {
      command: {
        type: "string",
        description: "The command to run in the background",
      },
      cwd: {
        type: "string",
        description: "Optional working directory to run the command in (relative to current directory or absolute)",
      },
      autoRetry: {
        type: "boolean",
        description: "Automatically prefix with package runner and retry if the command fails during health check",
      },
      onExit: {
        type: "string",
        description: "Lifecycle action on exit, e.g. 'restart'",
      },
      healthCheckUrl: {
        type: "string",
        description: "Optional HTTP URL (e.g. 'http://localhost:3000') to check if the process is healthy during start/retry.",
      },
      healthCheckPort: {
        type: "integer",
        description: "Optional TCP port number to check if the process is healthy during start/retry.",
      },
    },
    required: ["command"],
  },
  async execute(args, cwd, signal) {
    const { sshRunBackgroundProcessExecute } = await import("../ssh/sshCommands.js");
    const { backgroundTasks, notifyTasksChanged, appendCapped } = await import("./state.js");
    const rawCommand = (args.command ?? args.cmd) as string | undefined;
    if (!rawCommand || typeof rawCommand !== "string" || rawCommand.trim() === "") {
      return "Error: Missing required parameter 'command'. Provide the command to run in the background.";
    }
    if (workspaceMode.isSsh()) {
      return await sshRunBackgroundProcessExecute(rawCommand, args.cwd as string | undefined);
    }
    const targetCwd = args.cwd 
      ? path.resolve(cwd, args.cwd as string)
      : cwd;

    const autoRetry = !!args.autoRetry;
    const onExit = args.onExit as string | undefined;

    let commandToRun = normalizeGitPaths(rawCommand).replace(/\r\n/g, "\n");

    const blockedDelete = blockedShellDeleteMessage(commandToRun, targetCwd, cwd);
    if (blockedDelete) return blockedDelete;

    let shellPath: string | boolean = true;
    if (process.platform === "win32") {
      const resolved = resolveWindowsShell();
      shellPath = resolved.shellPath;
    }

    const taskId = Math.random().toString(36).substring(2, 9);
    let sessionPath = process.env.SUPERAGENT_SESSION_PATH;
    try {
      const { agentLocalStorage } = await import("../agent.js");
      const activeAgent = agentLocalStorage.getStore();
      if (activeAgent) {
        sessionPath = activeAgent.getCurrentHistoryFilePath() || sessionPath;
      }
    } catch {
      // Ignored
    }

    const tasksLogDir = sessionPath
      ? path.join(path.dirname(sessionPath), "tasks")
      : getWorkspaceTasksLogDir();
    if (!fs.existsSync(tasksLogDir)) {
      fs.mkdirSync(tasksLogDir, { recursive: true });
    }
    const logPath = path.join(tasksLogDir, `${taskId}.log`);
    try {
      fs.writeFileSync(logPath, "");
    } catch {
      // Ignore write errors
    }

    let currentProc: any = null;
    let hasExited = false;
    let exitCode: number | null = null;
    // Each spawn gets its own generation so a killed attempt's late "close"
    // event cannot mark the retried process as exited.
    let runGeneration = 0;
    let restartAttempts = 0;
    const maxRestarts = 5;
    let task: any = undefined;

    const startProcess = async () => {
      const generation = ++runGeneration;
      hasExited = false;
      exitCode = null;

      let finalCommand = await adjustCommandPorts(commandToRun);
      if (process.platform === "win32") {
        const resolved = resolveWindowsShell();
        if (!resolved.isBash) {
          finalCommand = formatCommandForPowerShell(finalCommand);
        }
      }

      const bgOpts = applyProcessIntent({
        shell: shellPath,
        cwd: targetCwd,
        reject: false,
        all: true,
        env: augmentWindowsEnvPath({ ...process.env, PYTHONUNBUFFERED: "1" }),
      }, "headless");
      let bgProcRecordId: string | undefined;
      try {
        const reg = await getProcessSupervisor().registerProcess({
          component: "background_task",
          taskId,
          executable: String(shellPath),
          args: [finalCommand],
          workspaceRoot: targetCwd,
          launchIntent: "headless",
          cleanupPolicy: "caller_owned",
        });
        bgProcRecordId = reg.recordId;
      } catch {}
      const { execa } = await import("execa");
      currentProc = traceChildProcess(
        execa(finalCommand, bgOpts),
        {
          caller: "shellTools.run_background_process",
          executable: String(shellPath),
          args: [finalCommand],
          cwd: targetCwd,
          intent: "headless",
          options: bgOpts,
        }
      );

      if (bgProcRecordId && currentProc.pid) {
        void getProcessSupervisor().recordProcessSpawn(bgProcRecordId, currentProc.pid).catch(() => {});
      }
      let currentTask: BackgroundTask;
      if (!task) {
        currentTask = {
          id: taskId,
          command: commandToRun,
          process: currentProc,
          output: [],
          logPath,
          autoRetry,
          onExit,
          cwd: targetCwd,
        };
        task = currentTask;
        backgroundTasks.set(taskId, task);
      } else {
        task.process = currentProc;
        task.command = commandToRun;
        task.hasExited = false;
        task.exitCode = undefined;
        task.cwd = targetCwd;
        currentTask = task;
      }

      notifyTasksChanged();

      currentProc.all?.on("data", (data: any) => {
        const text = data.toString();
        appendCapped(currentTask.output, text);
        try {
          fs.appendFileSync(logPath, text);
        } catch {
          // ignore
        }
      });

      currentProc.on("close", async (code: number | null) => {
        if (generation !== runGeneration) return; // stale process from a previous attempt
        hasExited = true;
        exitCode = code;
        currentTask.hasExited = true;
        currentTask.exitCode = code;
        if (bgProcRecordId) {
          void getProcessSupervisor().recordProcessExit(bgProcRecordId, {
            exitCode: code,
            source: "shellTools.run_background_process",
          }).catch(() => {});
        }
        const exitMsg = `\n[Process exited with code ${code}]`;
        appendCapped(currentTask.output, exitMsg);
        try {
          fs.appendFileSync(logPath, exitMsg);
        } catch {
          // ignore
        }
        notifyTasksChanged();

        if (code !== 0 && code !== null) {
          if (onExit === "restart" && restartAttempts < maxRestarts) {
            restartAttempts++;
            const restartMsg = `\n[System: Restarting background process (attempt ${restartAttempts}/${maxRestarts})...]\n`;
            appendCapped(currentTask.output, restartMsg);
            try {
              fs.appendFileSync(logPath, restartMsg);
            } catch {}
            try {
              await startProcess();
            } catch (restartErr: any) {
              const failMsg = `\n[System: Restart failed: ${restartErr?.message || String(restartErr)}. Marking task as stopped.]\n`;
              appendCapped(currentTask.output, failMsg);
              try {
                fs.appendFileSync(logPath, failMsg);
              } catch {}
              currentTask.hasExited = true;
              currentTask.exitCode = currentTask.exitCode ?? -1;
              try {
                const { agentLocalStorage: restartLocalStorage } = await import("../agent.js");
                const activeAgent = restartLocalStorage.getStore();
                if (activeAgent && typeof activeAgent.getHistory === "function") {
                  activeAgent.getHistory().addMessage({
                    role: "system",
                    content: `[NOTIFICATION] Background process "${taskId}" (${commandToRun}) could not be restarted after exit with code ${code}: ${restartErr?.message || String(restartErr)}. The task is marked stopped.`,
                    timestamp: Date.now(),
                  });
                  await activeAgent.saveHistory();
                }
              } catch {
                // Ignored
              }
              notifyTasksChanged();
            }
            return;
          }

          try {
            const { agentLocalStorage } = await import("../agent.js");
            const activeAgent = agentLocalStorage.getStore();
            if (activeAgent && typeof activeAgent.getHistory === "function") {
              activeAgent.getHistory().addMessage({
                role: "system",
                content: `[NOTIFICATION] Background process "${taskId}" (${commandToRun}) exited unexpectedly with code ${code}.`,
                timestamp: Date.now(),
              });
              await activeAgent.saveHistory();
            }
          } catch (err) {
            // Ignored
          }
        }
      });
    };

    let fallbackPrefix = "bunx";
    if (fs.existsSync(path.join(targetCwd, "pnpm-lock.yaml"))) {
      fallbackPrefix = "pnpm dlx";
    } else if (fs.existsSync(path.join(targetCwd, "yarn.lock"))) {
      fallbackPrefix = "yarn dlx";
    } else if (fs.existsSync(path.join(targetCwd, "bun.lockb")) || fs.existsSync(path.join(targetCwd, "bun.lock"))) {
      fallbackPrefix = "bunx";
    }

    const waitForHealth = async (): Promise<boolean> => {
      let elapsedMs = 0;
      const checkInterval = 100;
      const timeoutMs = (args.healthCheckUrl || args.healthCheckPort) ? 3000 : 2000;
      
      while (elapsedMs < timeoutMs) {
        if (hasExited) {
          return exitCode === 0;
        }
        
        if (args.healthCheckUrl || args.healthCheckPort) {
          let healthPassed = true;
          if (args.healthCheckUrl) {
            healthPassed = await pingHttp(args.healthCheckUrl as string);
          } else if (args.healthCheckPort) {
            healthPassed = await pingPort(Number(args.healthCheckPort));
          }

          if (healthPassed) {
            return true;
          }
        }

        await new Promise<void>((resolve) => setTimeout(resolve, checkInterval));
        elapsedMs += checkInterval;
      }
      return !(args.healthCheckUrl || args.healthCheckPort);
    };

    try {
      await startProcess();

      let isHealthy = await waitForHealth();

      if (!isHealthy) {
        const trimmedLower = commandToRun.trim().toLowerCase();
        const hasPrefix = trimmedLower.startsWith("npx") || trimmedLower.startsWith("pnpm") || trimmedLower.startsWith("yarn") || trimmedLower.startsWith("bun");
        if (autoRetry && !hasPrefix) {
          if (currentProc && !hasExited) {
            currentProc.kill("SIGKILL");
          }
          commandToRun = `${fallbackPrefix} ${commandToRun}`;
          const retryMsg = `\n[System: Process failed health check. Retrying with '${fallbackPrefix}' prefix...]\n`;
          try {
            fs.appendFileSync(logPath, retryMsg);
          } catch {}
          
          await startProcess();

          isHealthy = await waitForHealth();
        }
      }

      if (!isHealthy) {
        if (hasExited) {
          backgroundTasks.delete(taskId);
          notifyTasksChanged();
          const logs = (task?.output || []).join("");
          const formattedLogs = formatAndTruncateOutput(logs, 20, logPath);
          if (args.healthCheckUrl || args.healthCheckPort) {
            return `Error: Background process failed health check (exited with code ${exitCode}).\nLogs:\n${formattedLogs}`;
          } else {
            return `Error: Background process failed instantly (exit code ${exitCode}).\nLogs:\n${formattedLogs}`;
          }
        } else {
          if (currentProc && typeof currentProc.kill === "function" && !hasExited) {
            currentProc.kill("SIGKILL");
          }
          backgroundTasks.delete(taskId);
          notifyTasksChanged();
          return `Error: Background process failed health check (did not become healthy on URL/port within 3s).`;
        }
      }

      if (hasExited) {
        backgroundTasks.delete(taskId);
        notifyTasksChanged();
        const logs = (task?.output || []).join("");
        const formattedLogs = formatAndTruncateOutput(logs, 20, logPath);
        if (exitCode !== 0) {
          return `Error: Background process failed instantly (exit code ${exitCode}).\nLogs:\n${formattedLogs}`;
        }
        return `Background process finished successfully immediately.\nOutput:\n${formattedLogs}`;
      }

      return `Started background process. Process ID: ${taskId}`;
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return `Failed to start background process: ${message}`;
    }
  },
};

export {
  killBackgroundProcessTool,
  viewBackgroundProcessesTool,
  manageBackgroundProcessTool,
  inspectBackgroundLogTool,
} from "./backgroundProcessTools.js";
