/**
 * Best-effort, read-only process start identity for CLI Bridge crash diagnostics.
 * No PID observation proves that descendants exited, and no result authorizes
 * cancellation, automatic job reattachment or stale artifact claim removal.
 */
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const WINDOWS_PROBE_TIMEOUT_MS = 4000;
const WINDOWS_BATCH_TIMEOUT_MS = 15000;
// One Win32_Process projection costs roughly the same as one per-PID probe, so
// a diagnostics pass over the whole registry must never spawn PowerShell per
// record. Chunks stay well below the Windows command-line limit.
const WINDOWS_BATCH_SIZE = 512;

function isSafePid(pid: number | null | undefined): pid is number {
  return typeof pid === "number" && Number.isSafeInteger(pid) && pid > 0;
}

/**
 * Fingerprints are host-local process creation metadata. They are not secret
 * or cryptographic attestations. Cross-machine portability is not intended.
 * Null means unavailable, not that the process is absent.
 */
export async function readProcessStartIdentity(pid: number | null | undefined): Promise<string | null> {
  if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0) return null;
  try {
    if (process.platform === "linux") {
      const [stat, bootId] = await Promise.all([
        readFile("/proc/" + pid + "/stat", "utf8"),
        readFile("/proc/sys/kernel/random/boot_id", "utf8"),
      ]);
      // comm may contain spaces and ')'; fields after the final ") " start at
      // Linux /proc stat field 3. starttime is field 22, hence index 19.
      const close = stat.lastIndexOf(")");
      if (close < 0 || stat[close + 1] !== " ") return null;
      const fields = stat.slice(close + 2).trim().split(/\s+/);
      const startTicks = fields[19];
      if (!/^\d+$/.test(startTicks) || !/^[a-f0-9-]{36}$/i.test(bootId.trim())) return null;
      return "linux:" + bootId.trim().toLowerCase() + ":" + startTicks;
    }
    if (process.platform === "win32") {
      // ProcessId is integer-validated above, never interpolated user text.
      // CreationDate is a UTC .NET tick value from Win32_Process.
      const command = "$p=Get-CimInstance Win32_Process -Filter 'ProcessId = " + pid
        + "' -ErrorAction Stop; if ($null -ne $p) { [string]$p.CreationDate.ToUniversalTime().Ticks }";
      const { stdout } = await execFileAsync("powershell.exe",
        ["-NoProfile", "-NonInteractive", "-Command", command],
        { timeout: WINDOWS_PROBE_TIMEOUT_MS, maxBuffer: 2048, windowsHide: true });
      const ticks = stdout.trim();
      if (!/^\d{15,20}$/.test(ticks)) return null;
      return "win:" + ticks;
    }
    return null;
  } catch {
    // Permission denied, process exited, missing PowerShell, timeouts or
    // unsupported /proc are all inconclusive; never equate with "dead".
    return null;
  }
}

/** Reads CreationDate ticks for many PIDs in a single Win32_Process call. */
async function readWindowsStartIdentities(
  pids: number[],
): Promise<{ ok: boolean; identities: Map<number, string | null> }> {
  const identities = new Map<number, string | null>();
  const requested = new Set(pids);
  const ids = pids.join(",");
  const command = "$ids=@(" + ids + "); "
    + "Get-CimInstance Win32_Process -Property ProcessId,CreationDate | "
    + "Where-Object { $ids -contains [int]$_.ProcessId } | "
    + "ForEach-Object { \"$([int]$_.ProcessId)=$($_.CreationDate.ToUniversalTime().Ticks)\" }";
  try {
    const { stdout } = await execFileAsync("powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", command],
      { timeout: WINDOWS_BATCH_TIMEOUT_MS, maxBuffer: 262144, windowsHide: true });
    for (const line of stdout.split(/\r?\n/)) {
      const match = /^(\d+)=(\d{15,20})$/.exec(line.trim());
      if (!match) continue;
      const pid = Number(match[1]);
      if (requested.has(pid)) identities.set(pid, "win:" + match[2]);
    }
    return { ok: true, identities };
  } catch {
    // A failed batch is inconclusive, exactly like a failed single probe. The
    // caller falls back to the bounded per-PID path; absence is never invented.
    return { ok: false, identities };
  }
}

/**
 * Batch variant of {@link readProcessStartIdentity}. One OS call per chunk on
 * Windows instead of one PowerShell spawn per PID; unknown PIDs stay null.
 */
export async function readProcessStartIdentities(
  pids: ReadonlyArray<number | null | undefined>,
): Promise<Map<number, string | null>> {
  const unique = [...new Set(pids.filter(isSafePid))];
  const identities = new Map<number, string | null>();
  for (let index = 0; index < unique.length; index += WINDOWS_BATCH_SIZE) {
    const chunk = unique.slice(index, index + WINDOWS_BATCH_SIZE);
    if (process.platform === "win32" && chunk.length > 1) {
      const batch = await readWindowsStartIdentities(chunk);
      if (batch.ok) {
        for (const pid of chunk) identities.set(pid, batch.identities.get(pid) ?? null);
        continue;
      }
    }
    const observed = await Promise.all(chunk.map(async pid =>
      [pid, await readProcessStartIdentity(pid)] as const));
    for (const [pid, identity] of observed) identities.set(pid, identity);
  }
  return identities;
}

export type ProcessIdentityComparison = "matched_unverified" | "mismatch" | "unknown";

/** The saved fingerprint must match current process start identity exactly. */
export function compareProcessStartIdentity(
  persisted: string | null | undefined,
  observed: string | null | undefined,
): ProcessIdentityComparison {
  if (!persisted || !observed) return "unknown";
  return persisted === observed ? "matched_unverified" : "mismatch";
}
