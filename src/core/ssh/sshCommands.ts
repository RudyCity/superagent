import { sshProxy } from "./sshProxy.js";
import { sshLogger } from "./sshLogger.js";
import { mapConcurrentOrdered } from "../concurrency.js";

/**
 * Coerces a caller-supplied count to a bounded integer. These values are
 * interpolated into remote shell commands (tail/head/grep/sed), so a string
 * argument must never reach the command line verbatim.
 */
export function boundedCountForShell(value: unknown, fallback: number, min: number, max: number): number {
  const parsed = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(parsed)));
}

/**
 * Log SSH tool use entry — called when a tool detects SSH mode and routes
 * to the remote execution path. Uses the dedicated TOOL_USE log level so
 * SSH tool invocations are easy to filter in ssh-workspace.log.
 */
function logToolEntry(op: string, meta: Record<string, unknown>): void {
  sshLogger.toolUse(op, "tool entry — routing to SSH remote", { meta });
}

/**
 * Log SSH tool use exit — called after the remote operation completes
 * (success or error). Includes duration and status for performance tracking.
 */
function logToolExit(op: string, meta: Record<string, unknown>): void {
  sshLogger.toolUse(op, "tool exit — SSH remote operation complete", { meta });
}

/**
 * Redacts inline credentials before a remote command is written to
 * ssh-workspace.log. The log is plaintext on disk, so a command such as
 * `export TOKEN=abc` or `mysql -psecret` must never be persisted verbatim.
 * The command itself is still executed unmodified; only the log copy changes.
 */
export function redactCommandForLog(command: string): string {
  if (typeof command !== "string" || command.length === 0) return command;
  return command
    // --password=value / --token=value / --api-key=value style flags
    .replace(/(--(?:password|passwd|pass|token|secret|api[-_]?key|auth[-_]?token)[=\s]+)("[^"]*"|'[^']*'|\S+)/gi, "$1***")
    // -p<value> (mysql) and -p <value>
    .replace(/(\s-p)("[^"]*"|'[^']*'|\S+)/g, "$1***")
    // KEY=value assignments for credential-shaped names
    .replace(/(\b[A-Za-z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|APIKEY|API_KEY|CREDENTIAL)[A-Za-z0-9_]*\s*=\s*)("[^"]*"|'[^']*'|\S+)/gi, "$1***")
    // Authorization: Bearer <token> and similar header forms
    .replace(/((?:authorization|bearer)\s*:?\s*(?:bearer\s+)?)(\S+)/gi, "$1***")
    // URL userinfo: scheme://user:password@host
    .replace(/(\/\/[^\s/:@]+:)([^\s/@]+)(@)/g, "$1***$3");
}

export async function sshReadToolExecute(
  filePath: string | Array<string | { path: string; offset?: number; limit?: number }>,
  offset: number = 1,
  limit: number = 800
): Promise<string> {
  const start = Date.now();
  const fileCount = Array.isArray(filePath) ? filePath.length : 1;
  logToolEntry("ssh.read", { files: fileCount, offset, limit, concurrency: 6 });
  try {
    const sliceContent = (content: string, fileOffset: number, fileLimit: number): string => {
      if (fileOffset === 1 && fileLimit >= 800 && content.split("\n").length <= fileLimit) {
        return content;
      }
      const lines = content.split("\n");
      const startIdx = Math.max(0, fileOffset - 1);
      const endIdx = startIdx + fileLimit;
      return lines.slice(startIdx, endIdx).map((line, idx) => `${startIdx + idx + 1}: ${line}`).join("\n");
    };

    if (Array.isArray(filePath)) {
      const results = await mapConcurrentOrdered(filePath, 6, async (item): Promise<string> => {
        const pathStr = typeof item === "string" ? item : item.path;
        const fileOffset = typeof item === "string" ? offset : Math.max(1, item.offset || offset);
        const fileLimit = typeof item === "string" ? limit : Math.max(1, item.limit || limit);
        try {
          const content = await sshProxy.readFile(pathStr);
          return `=== File: ${pathStr} ===\n${sliceContent(content, fileOffset, fileLimit)}`;
        } catch (err: any) {
          return `=== File: ${pathStr} ===\nError reading file: ${err.message}`;
        }
      });
      logToolExit("ssh.read", { files: fileCount, durationMs: Date.now() - start, status: results.some((result) => result.includes("Error reading file:")) ? "partial_error" : "ok", concurrency: Math.min(6, fileCount) });
      return results.join("\n\n");
    }
    const content = await sshProxy.readFile(filePath);
    const out = sliceContent(content, offset, limit);
    logToolExit("ssh.read", { files: fileCount, path: filePath, durationMs: Date.now() - start, status: "ok" });
    return out;
  } catch (err: any) {
    logToolExit("ssh.read", { files: fileCount, durationMs: Date.now() - start, status: "error", error: err.message });
    return `Error reading SSH remote file: ${err.message}`;
  }
}

export async function sshWriteToolExecute(
  filePath: string | Array<{ filePath?: string; TargetFile?: string; targetFile?: string; path?: string; file?: string; content?: string; CodeContent?: string; codeContent?: string }>,
  content?: string
): Promise<string> {
  const start = Date.now();
  const fileCount = Array.isArray(filePath) ? filePath.length : 1;
  logToolEntry("ssh.write", { files: fileCount });
  try {
    if (Array.isArray(filePath)) {
      const identities = filePath.map((file) => {
        const target = file.filePath || file.TargetFile || file.targetFile || file.path || file.file;
        return target ? (process.platform === "win32" ? target.toLowerCase() : target) : "";
      });
      const counts = new Map<string, number>();
      for (const identity of identities) if (identity) counts.set(identity, (counts.get(identity) || 0) + 1);
      const results = await mapConcurrentOrdered(filePath, 6, async (file, index): Promise<string> => {
        const targetPath = file.filePath || file.TargetFile || file.targetFile || file.path || file.file;
        const targetContent = file.content ?? file.CodeContent ?? file.codeContent;
        if (!targetPath || targetContent === undefined) {
          return `Error: Missing filePath or content for SSH write on ${targetPath || "unknown file"}`;
        }
        if ((counts.get(identities[index]) || 0) > 1) {
          return `Error: Duplicate target in SSH write batch: ${targetPath}. Each file may appear only once per batch.`;
        }
        try {
          await sshProxy.writeFile(targetPath, targetContent);
          return `Successfully wrote remote SSH file: ${targetPath}`;
        } catch (err: any) {
          return `Error writing SSH remote file ${targetPath}: ${err.message}`;
        }
      });
      logToolExit("ssh.write", { files: fileCount, durationMs: Date.now() - start, status: results.some((result) => result.startsWith("Error:")) ? "error" : "ok" });
      return results.join("\n");
    }
    if (!content && content !== "") {
      logToolExit("ssh.write", { files: fileCount, durationMs: Date.now() - start, status: "error", error: "Missing content" });
      return "Error: Missing content for file write";
    }
    await sshProxy.writeFile(filePath, content);
    logToolExit("ssh.write", { files: fileCount, path: filePath, durationMs: Date.now() - start, status: "ok" });
    return `Successfully wrote remote SSH file: ${filePath}`;
  } catch (err: any) {
    logToolExit("ssh.write", { files: fileCount, durationMs: Date.now() - start, status: "error", error: err.message });
    return `Error writing SSH remote file: ${err.message}`;
  }
}

export async function sshEditToolExecute(filePath: string, oldString: string, newString: string): Promise<string> {
  const start = Date.now();
  logToolEntry("ssh.edit", { filePath });
  try {
    const original = await sshProxy.readFile(filePath);
    if (original.includes(oldString)) {
      const updated = original.replace(oldString, newString);
      await sshProxy.writeFile(filePath, updated);
      logToolExit("ssh.edit", { path: filePath, durationMs: Date.now() - start, status: "ok" });
      return `Successfully updated SSH remote file: ${filePath}`;
    }

    // CRLF vs LF line ending normalization fallback
    const normOriginal = original.replace(/\r\n/g, "\n");
    const normOld = oldString.replace(/\r\n/g, "\n");
    if (normOriginal.includes(normOld)) {
      const isCrlf = original.includes("\r\n");
      const normNew = newString.replace(/\r\n/g, "\n");
      const updated = normOriginal.replace(normOld, normNew);
      await sshProxy.writeFile(filePath, isCrlf ? updated.replace(/\n/g, "\r\n") : updated);
      logToolExit("ssh.edit", { path: filePath, durationMs: Date.now() - start, status: "ok" });
      return `Successfully updated SSH remote file: ${filePath}`;
    }

    logToolExit("ssh.edit", { path: filePath, durationMs: Date.now() - start, status: "error", error: "target string not found" });
    return `Error: target string not found in SSH remote file ${filePath}`;
  } catch (err: any) {
    logToolExit("ssh.edit", { path: filePath, durationMs: Date.now() - start, status: "error", error: err.message });
    return `Error editing SSH remote file ${filePath}: ${err.message}`;
  }
}

export async function sshMultiEditToolExecute(
  filePath: string,
  chunks: Array<{ targetContent?: string; TargetContent?: string; target_content?: string; oldString?: string; old_string?: string; oldText?: string; replacementContent?: string; ReplacementContent?: string; replacement_content?: string; newString?: string; new_string?: string; newText?: string }>
): Promise<string> {
  const start = Date.now();
  logToolEntry("ssh.multi_edit", { filePath, chunks: chunks.length });
  try {
    let content = await sshProxy.readFile(filePath);
    const isCrlf = content.includes("\r\n");
    let appliedCount = 0;
    for (const chunk of chunks) {
      const target = chunk.targetContent ?? chunk.TargetContent ?? chunk.target_content ?? chunk.oldString ?? chunk.old_string ?? chunk.oldText ?? "";
      const replacement = chunk.replacementContent ?? chunk.ReplacementContent ?? chunk.replacement_content ?? chunk.newString ?? chunk.new_string ?? chunk.newText ?? "";
      if (content.includes(target)) {
        content = content.replace(target, replacement);
        appliedCount++;
      } else {
        const normContent = content.replace(/\r\n/g, "\n");
        const normTarget = target.replace(/\r\n/g, "\n");
        if (normContent.includes(normTarget)) {
          const normReplacement = replacement.replace(/\r\n/g, "\n");
          content = normContent.replace(normTarget, normReplacement);
          if (isCrlf) content = content.replace(/\n/g, "\r\n");
          appliedCount++;
        } else {
          logToolExit("ssh.multi_edit", { path: filePath, durationMs: Date.now() - start, status: "error", error: "target string not found", appliedCount });
          return `Error: target string "${target.slice(0, 40)}..." not found in SSH remote file ${filePath}`;
        }
      }
    }
    await sshProxy.writeFile(filePath, content);
    logToolExit("ssh.multi_edit", { path: filePath, durationMs: Date.now() - start, status: "ok", appliedCount });
    return `Successfully applied ${appliedCount} chunk edit(s) to SSH remote file: ${filePath}`;
  } catch (err: any) {
    logToolExit("ssh.multi_edit", { path: filePath, durationMs: Date.now() - start, status: "error", error: err.message });
    return `Error applying multi-edit to SSH remote file ${filePath}: ${err.message}`;
  }
}

export async function sshRunCommandExecute(command: string, cwd?: string, timeoutMs?: number, signal?: AbortSignal): Promise<string> {
  const start = Date.now();
  logToolEntry("ssh.run", { command, cwd });
  try {
    const res = await sshProxy.exec(command, cwd, timeoutMs, signal);
    let output = res.stdout;
    if (res.stderr) {
      output += (output ? "\n--- STDERR ---\n" : "") + res.stderr;
    }
    const exitCodeNum = typeof res.exitCode === "number" && !isNaN(res.exitCode) ? res.exitCode : 0;
    if (exitCodeNum !== 0) {
      output += `\n[Process exited with status code ${exitCodeNum}]`;
    }
    logToolExit("ssh.run", { command: redactCommandForLog(command), durationMs: Date.now() - start, exitCode: exitCodeNum, status: exitCodeNum === 0 ? "ok" : "error" });
    return output || "(no output)";
  } catch (err: any) {
    logToolExit("ssh.run", { command: redactCommandForLog(command), durationMs: Date.now() - start, status: "error", error: err.message });
    return `Error executing remote SSH command: ${err.message}`;
  }
}

export async function sshRunBackgroundProcessExecute(command: string, cwd?: string): Promise<string> {
  const start = Date.now();
  logToolEntry("ssh.run_bg", { command, cwd });
  try {
    const pid = await sshProxy.execBackground(command, ".superagent-bg.log", cwd);
    logToolExit("ssh.run_bg", { command: redactCommandForLog(command), durationMs: Date.now() - start, status: "ok", meta: { pid } });
    return `Started remote background process PID ${pid}. Output logged to .superagent-bg.log on SSH remote host.`;
  } catch (err: any) {
    logToolExit("ssh.run_bg", { command: redactCommandForLog(command), durationMs: Date.now() - start, status: "error", error: err.message });
    return `Error starting remote SSH background process: ${err.message}`;
  }
}

export async function sshKillBackgroundProcessExecute(processId: string): Promise<string> {
  const start = Date.now();
  logToolEntry("ssh.kill_bg", { processId });
  try {
    const pid = String(processId ?? "").trim();
    if (!/^[1-9][0-9]{0,9}$/.test(pid)) {
      return `Error: Invalid remote PID "${processId}". Pass the numeric PID reported by run_background_process.`;
    }
    // Only kill processes this session started; an arbitrary PID can be the
    // remote init, a database, or another user's job.
    if (!sshProxy.isPidTracked(pid)) {
      return `Error: Remote PID ${pid} was not started by this session's background processes; refusing to kill an unrelated process.`;
    }
    const res = await sshProxy.exec(`kill -9 ${pid}`);
    if (res.exitCode !== 0) {
      return `Error: Failed to terminate remote PID ${pid}: ${(res.stderr || res.stdout || `exit ${res.exitCode}`).trim()}`;
    }
    logToolExit("ssh.kill_bg", { processId, durationMs: Date.now() - start, status: "ok" });
    return `Sent termination signal to remote SSH background process PID ${processId}.`;
  } catch (err: any) {
    logToolExit("ssh.kill_bg", { processId, durationMs: Date.now() - start, status: "error", error: err.message });
    return `Error terminating remote SSH background process: ${err.message}`;
  }
}

export async function sshViewBackgroundProcessesExecute(processId?: string): Promise<string> {
  const start = Date.now();
  logToolEntry("ssh.view_bg", { processId });
  try {
    if (processId) {
      const res = await sshProxy.exec(`ps -p ${sshProxy.escapeShellArg(processId)} -o pid,stat,time,command 2>/dev/null || echo "Process not running."`);
      const logRes = await sshProxy.exec(`tail -n 50 .superagent-bg.log 2>/dev/null || true`);
      logToolExit("ssh.view_bg", { processId, durationMs: Date.now() - start, status: "ok" });
      return `Remote Process PID ${processId}:\n${res.stdout}\n\nRecent Log Output (.superagent-bg.log):\n${logRes.stdout || "(empty)"}`;
    }
    const res = await sshProxy.exec(`ps aux | grep -i superagent-bg | grep -v grep || echo "No active SSH background processes found."`);
    logToolExit("ssh.view_bg", { durationMs: Date.now() - start, status: "ok" });
    return `Remote SSH Background Processes:\n${res.stdout}`;
  } catch (err: any) {
    logToolExit("ssh.view_bg", { processId, durationMs: Date.now() - start, status: "error", error: err.message });
    return `Error viewing remote SSH background processes: ${err.message}`;
  }
}

export async function sshManageBackgroundProcessExecute(
  action: string,
  processId?: string,
  input?: string,
  options?: {
    query?: string;
    offset?: number;
    limit?: number;
    lines?: number;
    contextLines?: number;
  }
): Promise<string> {
  if (action === "list") {
    return sshViewBackgroundProcessesExecute();
  }
  if (action === "list_logs") {
    try {
      const res = await sshProxy.exec("ls -lh .superagent-bg.log ~/.superagent-bg.log 2>/dev/null || echo 'No SSH background logs.'");
      return res.stdout || "No SSH background logs.";
    } catch {
      return "No SSH background logs.";
    }
  }
  if (action === "tail") {
    const n = boundedCountForShell(options?.lines ?? options?.limit, 50, 1, 5000);
    try {
      const res = await sshProxy.exec(`tail -n ${n} .superagent-bg.log 2>/dev/null || true`);
      return res.stdout || "(empty log)";
    } catch (e: any) {
      return `Error reading SSH log: ${e.message}`;
    }
  }
  if (action === "head") {
    const n = boundedCountForShell(options?.lines ?? options?.limit, 50, 1, 5000);
    try {
      const res = await sshProxy.exec(`head -n ${n} .superagent-bg.log 2>/dev/null || true`);
      return res.stdout || "(empty log)";
    } catch (e: any) {
      return `Error reading SSH log: ${e.message}`;
    }
  }
  if (action === "grep" || action === "search") {
    const q = options?.query || "";
    if (!q) return "Error: query is required for grep/search.";
    const ctx = boundedCountForShell(options?.contextLines, 2, 0, 50);
    try {
      const res = await sshProxy.exec(`grep -n -C ${ctx} -i ${sshProxy.escapeShellArg(q)} .superagent-bg.log 2>/dev/null || echo "No matches found."`);
      return res.stdout || "No matches found.";
    } catch (e: any) {
      return `Error searching SSH log: ${e.message}`;
    }
  }
  if (action === "read" || action === "slice") {
    const off = boundedCountForShell(options?.offset, 1, 1, 1_000_000);
    const lim = boundedCountForShell(options?.limit, 100, 1, 5000);
    try {
      const res = await sshProxy.exec(`sed -n '${off},${off + lim - 1}p' .superagent-bg.log 2>/dev/null || true`);
      return res.stdout || "(empty)";
    } catch (e: any) {
      return `Error slicing SSH log: ${e.message}`;
    }
  }
  if (!processId) {
    return "Error: processId is required for SSH background process actions.";
  }
  if (action === "kill") {
    return sshKillBackgroundProcessExecute(processId);
  }
  if (action === "status" || action === "logs" || action === "log") {
    return sshViewBackgroundProcessesExecute(processId);
  }
  if (action === "send_input") {
    return "Notice: Interactive stdin input is not supported for remote SSH background processes.";
  }
  return `Error: Unknown background process action "${action}" for SSH remote workspace.`;
}

export async function sshGlobToolExecute(pattern: string, signal?: AbortSignal): Promise<string> {
  const start = Date.now();
  logToolEntry("ssh.glob", { pattern });
  try {
    const escapedPattern = sshProxy.escapeShellArg(pattern);
    const res = await sshProxy.exec(`find . -path ${escapedPattern} -o -name ${escapedPattern} 2>/dev/null | head -n 500`, undefined, 600000, signal);
    // CRITICAL: surface stream/SSH failures instead of silently returning "No files found".
    // When exec() fails (exitCode -1) but stdout happens to be empty, the previous
    // `res.stdout || "No files found."` masked real errors. Now any non-zero exit
    // returns the error so the agent can see what actually went wrong.
    if (res.exitCode !== 0) {
      const errMsg = (res.stderr || `exit code ${res.exitCode}`).trim();
      logToolExit("ssh.glob", { pattern, durationMs: Date.now() - start, exitCode: res.exitCode, status: "error", error: errMsg });
      return `Error running remote SSH glob: ${errMsg}`;
    }
    const fileCount = res.stdout ? res.stdout.split("\n").filter(Boolean).length : 0;
    logToolExit("ssh.glob", { pattern, durationMs: Date.now() - start, exitCode: 0, status: "ok", meta: { fileCount } });
    return res.stdout || "No files found matching pattern.";
  } catch (err: any) {
    logToolExit("ssh.glob", { pattern, durationMs: Date.now() - start, status: "error", error: err.message });
    return `Error running remote SSH glob: ${err.message}`;
  }
}

export async function sshGrepToolExecute(pattern: string, pathPattern?: string, signal?: AbortSignal): Promise<string> {
  const start = Date.now();
  logToolEntry("ssh.grep", { pattern, pathPattern });
  try {
    const escapedPattern = sshProxy.escapeShellArg(pattern);
    const cmd = pathPattern
      ? `grep -rnE ${escapedPattern} --include=${sshProxy.escapeShellArg(pathPattern)} . | head -n 200`
      : `grep -rnE ${escapedPattern} . | head -n 200`;
    const res = await sshProxy.exec(cmd, undefined, 600000, signal);
    // CRITICAL: same fix as sshGlobToolExecute — surface SSH failures instead of
    // silently returning "No matches found" when exit is non-zero.
    if (res.exitCode !== 0) {
      const errMsg = (res.stderr || `exit code ${res.exitCode}`).trim();
      logToolExit("ssh.grep", { pattern, pathPattern, durationMs: Date.now() - start, exitCode: res.exitCode, status: "error", error: errMsg });
      return `Error running remote SSH grep: ${errMsg}`;
    }
    const matchCount = res.stdout ? res.stdout.split("\n").filter(Boolean).length : 0;
    logToolExit("ssh.grep", { pattern, pathPattern, durationMs: Date.now() - start, exitCode: 0, status: "ok", meta: { matchCount } });
    return res.stdout || "No matches found.";
  } catch (err: any) {
    logToolExit("ssh.grep", { pattern, pathPattern, durationMs: Date.now() - start, status: "error", error: err.message });
    return `Error running remote SSH grep: ${err.message}`;
  }
}
