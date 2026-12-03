/**
 * Proof helpers for the Core drain path.
 *
 * A PID taken from a registration JSON file is not proof of ownership: PIDs are
 * recycled, files go stale, and a wrong kill hits an unrelated host process.
 * The drain therefore proves the target by asking the OS which PID currently
 * listens on the Core port and only signals that PID when it is also a recorded
 * owner. Everything else is reported, never killed.
 */
import { execFile } from "node:child_process";
import net from "node:net";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const PROBE_TIMEOUT_MS = 4000;
const PROBE_MAX_BUFFER = 1 << 20;

function toPid(value: string | undefined): number | null {
  if (!value) return null;
  const pid = Number(value);
  return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
}

/** Parses `netstat -ano -p TCP` output. */
export function parseWindowsNetstatListener(stdout: string, port: number): number | null {
  for (const line of stdout.split(/\r?\n/)) {
    const match = /^\s*TCP\s+\S+:(\d+)\s+\S+\s+LISTENING\s+(\d+)\s*$/i.exec(line);
    if (!match) continue;
    if (Number(match[1]) !== port) continue;
    const pid = toPid(match[2]);
    if (pid !== null) return pid;
  }
  return null;
}

/** Parses `lsof -t` output (one PID per line). */
export function parseLsofListener(stdout: string): number | null {
  for (const line of stdout.split(/\r?\n/)) {
    const pid = toPid(line.trim());
    if (pid !== null) return pid;
  }
  return null;
}

/** Parses `ss -ltnp` output. */
export function parseSsListener(stdout: string, port: number): number | null {
  for (const line of stdout.split(/\r?\n/)) {
    if (!new RegExp(`:${port}\\s`).test(line)) continue;
    const match = /pid=(\d+)/.exec(line);
    if (!match) continue;
    const pid = toPid(match[1]);
    if (pid !== null) return pid;
  }
  return null;
}

async function runProbe(command: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync(command, args, {
    timeout: PROBE_TIMEOUT_MS,
    maxBuffer: PROBE_MAX_BUFFER,
    windowsHide: true,
  });
  return stdout;
}

/** Returns the PID listening on `port`, or null when it cannot be proven. */
export async function findListeningPid(port: number): Promise<number | null> {
  try {
    if (process.platform === "win32") {
      return parseWindowsNetstatListener(await runProbe("netstat", ["-ano", "-p", "TCP"]), port);
    }
    if (process.platform === "linux") {
      try {
        const fromSs = parseSsListener(await runProbe("ss", ["-ltnp"]), port);
        if (fromSs !== null) return fromSs;
      } catch {
        // `ss` is missing on some minimal images; fall through to lsof.
      }
    }
    return parseLsofListener(await runProbe("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-t"]));
  } catch {
    return null;
  }
}

/** True when something accepts TCP connections on the loopback port. */
export function isPortListening(port: number, timeoutMs: number = 800): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    let settled = false;
    const finish = (value: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => finish(true));
    socket.once("timeout", () => finish(false));
    socket.once("error", () => finish(false));
    try {
      socket.connect(port, "127.0.0.1");
    } catch {
      finish(false);
    }
  });
}

/** Observation only: never used as authorization to signal a process. */
export function isPidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export interface DrainTargetPlan {
  /** PIDs the drain is allowed to signal. */
  kill: number[];
  /** Recorded PIDs left alone because ownership was not proven. */
  skipped: number[];
  verified: boolean;
  reason: string;
}

/**
 * Only the verified port listener is signalable. A recorded owner that is not
 * the listener may be a worker and is reported, never killed blind.
 */
export function selectDrainTargets(
  listenerPid: number | null,
  recordedPids: ReadonlyArray<number>,
): DrainTargetPlan {
  const recorded = [...new Set(recordedPids.filter((pid) => Number.isSafeInteger(pid) && pid > 0))];
  if (listenerPid === null) {
    return { kill: [], skipped: recorded, verified: true, reason: "no listener on the Core port" };
  }
  if (recorded.includes(listenerPid)) {
    return {
      kill: [listenerPid],
      skipped: recorded.filter((pid) => pid !== listenerPid),
      verified: true,
      reason: "listener PID matches a recorded Core owner",
    };
  }
  return {
    kill: [],
    skipped: recorded,
    verified: false,
    reason: "listener PID is not a recorded Core owner",
  };
}
