/**
 * Plugin execution boundary (M0).
 *
 * A contribution runs as a child process in its own directory, receives its
 * arguments on stdin as JSON, and returns data on stdout. SSH workspaces are
 * routed to the remote host so hooks operate against the real workspace.
 *
 * The trace caller label is intentionally kept as
 * "dynamicHooks.executeHookCommand" because existing process-supervisor tests
 * and diagnostics assert on that exact string.
 */

import fs from "fs";
import { resolveWindowsShell, formatCommandForPowerShell } from "../tools/helpers.js";
import { applyProcessIntent, traceChildProcess } from "../process/processSpawnPolicy.js";
import { getProcessSupervisor } from "../process/processSupervisor.js";

const STDOUT_LIMIT_BYTES = 1024 * 1024;
const TRACE_CALLER = "dynamicHooks.executeHookCommand";

/** Environment keys a plugin always needs to run a toolchain at all. */
const RESTRICTED_ENV_KEYS = [
  "PATH", "Path", "PATHEXT", "HOME", "USERPROFILE", "SystemRoot", "WINDIR",
  "TEMP", "TMP", "APPDATA", "LOCALAPPDATA", "ComSpec", "SHELL", "LANG", "LC_ALL",
];

export interface HookExecutionOptions {
  /** Replace the ambient environment with a small allowlist (v2 plugins). */
  restrictEnv?: boolean;
  /** Extra variable names or prefixes (e.g. "WP_*") allowed through. */
  envAllowlist?: string[];
}

export function buildRestrictedEnv(allowlist: string[] = []): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of RESTRICTED_ENV_KEYS) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  for (const pattern of allowlist) {
    if (pattern.endsWith("*")) {
      const prefix = pattern.slice(0, -1);
      for (const [key, value] of Object.entries(process.env)) {
        if (value !== undefined && key.startsWith(prefix)) env[key] = value;
      }
    } else {
      const value = process.env[pattern];
      if (value !== undefined) env[pattern] = value;
    }
  }
  return env;
}

function capOutput(stream: string | undefined): string {
  if (!stream) return "";
  if (stream.length <= STDOUT_LIMIT_BYTES) return stream;
  return `${stream.slice(0, STDOUT_LIMIT_BYTES)}\n[truncated: output exceeded ${STDOUT_LIMIT_BYTES} bytes]`;
}

/**
 * Quote a single argument for the shell used by the hook runner.
 * POSIX shells use single-quote escaping; PowerShell doubles single quotes.
 */
export function quoteShellArg(value: string): string {
  if (process.platform === "win32") {
    const resolved = resolveWindowsShell();
    if (!resolved.isBash) {
      return `'${value.replace(/'/g, "''")}'`;
    }
  }
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * Append user-typed command arguments in a shell-safe way.
 * Only used for v2 manifests; legacy `hook.json` commands keep the historical
 * raw concatenation so existing hooks do not change behavior.
 */
export function appendQuotedArgs(command: string, args: string): string {
  const trimmed = args.trim();
  if (!trimmed) return command;
  const parts = trimmed.split(/\s+/).filter(Boolean);
  return `${command} ${parts.map(quoteShellArg).join(" ")}`;
}

export async function executeHookCommand(
  finalCommand: string,
  cwd: string,
  signal?: AbortSignal,
  stdinInput?: string,
  timeoutMs?: number,
  hookDir?: string,
  event?: string,
  extraEnv?: Record<string, string>,
  options?: HookExecutionOptions,
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  // Dynamic import avoids a circular dependency with sshCommands.ts (which
  // itself imports tools/state).
  const { workspaceMode } = await import("../ssh/workspaceMode.js");
  if (workspaceMode.isSsh()) {
    const { sshProxy } = await import("../ssh/sshProxy.js");
    const remoteCwd = hookDir || workspaceMode.getConfig()?.remoteCwd || ".";
    const commandWithStdin = stdinInput
      ? `printf '%s' ${sshProxy.escapeShellArg(stdinInput)} | ${finalCommand}`
      : finalCommand;
    const res = await sshProxy.exec(commandWithStdin, remoteCwd, timeoutMs ?? 600000, signal);
    return {
      stdout: capOutput(res.stdout || ""),
      stderr: res.stderr || "",
      exitCode: res.exitCode,
    };
  }

  let shellPath: string | boolean = true;
  let cmd = finalCommand;
  if (process.platform === "win32") {
    const resolved = resolveWindowsShell();
    shellPath = resolved.shellPath;
    if (!resolved.isBash) {
      cmd = formatCommandForPowerShell(cmd);
    }
  }

  const execDir = hookDir && fs.existsSync(hookDir) ? hookDir : cwd;
  const baseEnv = options?.restrictEnv ? buildRestrictedEnv(options.envAllowlist) : process.env;
  const hookExecOpts = applyProcessIntent(
    {
      shell: shellPath,
      cwd: execDir,
      env: {
        ...baseEnv,
        SUPERAGENT_HOOK_DIR: hookDir || cwd,
        SUPERAGENT_CWD: cwd,
        SUPERAGENT_WORKSPACE: cwd,
        ...(event ? { SUPERAGENT_EVENT: event } : {}),
        ...(extraEnv || {}),
      },
      input: stdinInput ?? "",
      reject: true,
      timeout: timeoutMs,
      maxBuffer: STDOUT_LIMIT_BYTES,
      // execa merges process.env by default; a restricted plugin run must not
      // inherit ambient variables it never declared.
      extendEnv: !options?.restrictEnv,
    },
    "headless",
  );

  let procRecordId: string | undefined;
  try {
    const reg = await getProcessSupervisor().registerProcess({
      component: "dynamic_hook",
      executable: String(shellPath),
      args: [cmd],
      launchIntent: "headless",
      lifecycle: "ephemeral",
      cleanupPolicy: "caller_owned",
      workspaceRoot: cwd,
    });
    procRecordId = reg.recordId;
  } catch {
    // Process supervision is best-effort for hooks; execution must still run.
  }

  const { execa } = await import("execa");
  const proc = execa(cmd, hookExecOpts);
  if (procRecordId && proc.pid) {
    void getProcessSupervisor().recordProcessSpawn(procRecordId, proc.pid).catch(() => {});
  }
  const child = traceChildProcess(proc, {
    caller: TRACE_CALLER,
    executable: String(shellPath),
    args: [cmd],
    cwd: execDir,
    intent: "headless",
    options: hookExecOpts,
  });

  try {
    const result = await child;
    if (procRecordId) {
      void getProcessSupervisor()
        .recordProcessExit(procRecordId, {
          exitCode: result.exitCode ?? 0,
          signal: null,
          source: TRACE_CALLER,
        })
        .catch(() => {});
    }
    return {
      stdout: capOutput(result.stdout || ""),
      stderr: result.stderr || "",
      exitCode: result.exitCode ?? 0,
    };
  } catch (err: any) {
    if (procRecordId) {
      void getProcessSupervisor()
        .recordProcessExit(procRecordId, {
          exitCode: typeof err?.exitCode === "number" ? err.exitCode : -1,
          signal: err?.signal ?? null,
          source: `${TRACE_CALLER}.error`,
        })
        .catch(() => {});
    }
    throw err;
  }
}
