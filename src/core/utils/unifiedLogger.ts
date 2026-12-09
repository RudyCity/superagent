import fs from "fs";
import path from "path";
import { getGlobalConfigDir } from "../config/paths.js";

export type LogCategory = "SQL" | "SUPERAGENT-SERVER" | "TLINE-BACKEND" | "TLINE-UI" | "REMOTE-AGENT" | "CLI" | "STARTUP" | "INPUT" | "DISPATCH" | "HANG" | "PERF";

// Diagnostic logging must never block the event loop: writes are queued as
// fire-and-forget promises, serialized per file to preserve ordering. The
// directory existence check runs once per process instead of on every call.
// Trade-off: the very last lines may be lost on an abrupt process exit,
// which is acceptable for diagnostic logs.
let dirEnsured = false;
let logsDirEnsured = false;
const writeBuffers = new Map<string, string[]>();
const isWriting = new Set<string>();

function flushQueue(filePath: string): void {
  if (isWriting.has(filePath)) return;
  const buffer = writeBuffers.get(filePath);
  if (!buffer || buffer.length === 0) return;

  isWriting.add(filePath);
  const chunk = buffer.join("");
  buffer.length = 0;

  fs.appendFile(filePath, chunk, "utf-8", () => {
    isWriting.delete(filePath);
    const remaining = writeBuffers.get(filePath);
    if (remaining && remaining.length > 0) {
      flushQueue(filePath);
    }
  });
}

function enqueueAppend(filePath: string, line: string): void {
  let buf = writeBuffers.get(filePath);
  if (!buf) {
    buf = [];
    writeBuffers.set(filePath, buf);
  }
  buf.push(line);
  flushQueue(filePath);
}

export function logE2E(category: LogCategory, message: string, meta?: any): void {
  try {
    const dir = getGlobalConfigDir();
    if (!dirEnsured) {
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      dirEnsured = true;
    }
    const logPath = path.join(dir, "e2e-unified.log");
    const superagentLogPath = path.join(dir, "superagent.log");

    const timestamp = new Date().toISOString();
    const metaStr = meta !== undefined ? ` | ${typeof meta === "string" ? meta : JSON.stringify(meta)}` : "";
    const line = `[${timestamp}] [${category}] ${message}${metaStr}\n`;

    enqueueAppend(logPath, line);
    enqueueAppend(superagentLogPath, line);

    if (category === "CLI" || category === "STARTUP" || category === "INPUT" || category === "DISPATCH" || category === "HANG" || category === "PERF") {
      const logsDir = path.join(dir, "logs");
      if (!logsDirEnsured) {
        if (!fs.existsSync(logsDir)) {
          fs.mkdirSync(logsDir, { recursive: true });
        }
        logsDirEnsured = true;
      }
      const cliDebugLogPath = path.join(logsDir, "cli-debug.log");
      enqueueAppend(cliDebugLogPath, line);
    }
  } catch {}
}

export function logCli(message: string, meta?: any): void {
  logE2E("CLI", message, meta);
}

// Synchronous variant for process-exit paths. The async queue above can lose
// its last lines when the process dies — exactly when an exit record matters
// most (e.g. a CLI window that closes without leaving any trace). Writes the
// same line format to the same files as logCli, but blocks until flushed.
// Never throws: logging must not break shutdown.
export function logCliSync(message: string, meta?: any): void {
  try {
    const dir = getGlobalConfigDir();
    fs.mkdirSync(dir, { recursive: true });
    const logsDir = path.join(dir, "logs");
    fs.mkdirSync(logsDir, { recursive: true });
    const timestamp = new Date().toISOString();
    const metaStr = meta !== undefined ? ` | ${typeof meta === "string" ? meta : JSON.stringify(meta)}` : "";
    const line = `[${timestamp}] [CLI] ${message}${metaStr}\n`;
    fs.appendFileSync(path.join(dir, "e2e-unified.log"), line, "utf-8");
    fs.appendFileSync(path.join(dir, "superagent.log"), line, "utf-8");
    fs.appendFileSync(path.join(logsDir, "cli-debug.log"), line, "utf-8");
  } catch {}
}

export function logStartup(message: string, meta?: any): void {
  logE2E("STARTUP", message, meta);
}

export function logInput(message: string, meta?: any): void {
  logE2E("INPUT", message, meta);
}

export function logDispatch(message: string, meta?: any): void {
  logE2E("DISPATCH", message, meta);
}

export function logHang(message: string, meta?: any): void {
  logE2E("HANG", message, meta);
}

export function logPerf(message: string, meta?: any): void {
  logE2E("PERF", message, meta);
}
