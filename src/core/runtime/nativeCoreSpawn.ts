// Native Core spawn helper (production flip): the TS server graph is
// replaced by the Rune+Rust Core binary (apps/superagent-core). This
// module only resolves and spawns that binary; all serving logic lives
// in the native Core. Resolution order mirrors the tray/launcher:
// SUPERAGENT_CORE_BIN env, installed sibling in ~/.superagent-r/bin,
// then in-repo release builds (dev).
import { spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import { createConnection } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

export function resolveNativeCoreBinary(): string | null {
  const explicit = process.env.SUPERAGENT_CORE_BIN?.trim();
  if (explicit && fs.existsSync(explicit)) return explicit;

  const exeName = process.platform === "win32" ? "superagent-core.exe" : "superagent-core";
  const candidates: string[] = [];

  const homeBin = path.join(os.homedir(), ".superagent-r", "bin", exeName);
  candidates.push(homeBin);

  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const roots = new Set<string>();
    // Bundled runtime: here = <root>/dist
    roots.add(path.resolve(here, ".."));
    // Dev runtime: here = <root>/src/core/runtime
    roots.add(path.resolve(here, "..", "..", ".."));
    for (const root of roots) {
      candidates.push(path.join(root, "apps", "superagent-core", "target", "release", exeName));
      candidates.push(path.join(root, "apps", "superagent-core", "target", "release-fast", exeName));
    }
  } catch {}

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

function nativeCoreMissingError(): Error {
  return new Error(
    "Native SuperAgent Core binary not found. Build it with " +
      "`cargo build --release --manifest-path apps/superagent-core/Cargo.toml` " +
      "or set SUPERAGENT_CORE_BIN to its path.",
  );
}

async function waitForCoreReady(configDir: string, port: number, timeoutMs: number, child: ChildProcess, supervisedWorker: boolean): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  let spawnFailed = false;
  child.once("error", () => { spawnFailed = true; });
  while (Date.now() < deadline) {
    if (spawnFailed || child.exitCode !== null || child.signalCode !== null) return false;
    if (await probeCorePing(port) &&
        (supervisedWorker || await probeCoreAuth(port, readCoreTokenForPort(configDir, port, true)))) {
      return !spawnFailed && child.exitCode === null && child.signalCode === null;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
}

export interface StartNativeCoreOptions {
  silent?: boolean;
  detached?: boolean;
  timeoutMs?: number;
  supervisedWorker?: boolean;
}
async function spawnNativeCoreServer(
  configDir: string,
  port: number,
  clientMode: string,
  opts: StartNativeCoreOptions,
  supervisedWorker = false,
): Promise<ChildProcess | null> {
  const binary = resolveNativeCoreBinary();
  if (!binary) throw nativeCoreMissingError();

  if (!supervisedWorker) rememberStartupPort(configDir, port);
  const child = spawn(binary, ["core", "boot", "--port", String(port), "--client-mode", clientMode], {
    stdio: opts.silent ? "ignore" : "inherit",
    detached: opts.detached ?? false,
    windowsHide: true,
    // The supervisor records THIS process as the worker pid; the native
    // binary reports it back in its drain report for crash-recovery adoption.
    env: { ...process.env, SUPERAGENT_CORE_WORKER_PID: String(process.pid) },
  });

  const killChild = () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
  };
  if (!opts.detached) {
    process.once("SIGINT", killChild);
    process.once("SIGTERM", killChild);
    child.once("close", () => {
      process.removeListener("SIGINT", killChild);
      process.removeListener("SIGTERM", killChild);
    });
  }

  const ready = await waitForCoreReady(configDir, port, opts.timeoutMs ?? 30000, child, supervisedWorker);
  if (!ready) {
    killChild();
    return null;
  }
  if (opts.detached) child.unref();
  return child;
}

function configuredCoreConfigDir(): string {
  const envDir = process.env.SUPERAGENT_CONFIG_DIR?.trim();
  return envDir
    ? path.resolve(envDir)
    : path.join(process.env.USERPROFILE || process.env.HOME || os.homedir(), ".superagent-r");
}

function readCoreTokenForPort(configDir: string, port: number, allowOverride: boolean): string {
  const direct = allowOverride && process.env.SUPERAGENT_CORE_TOKEN?.trim();
  if (direct) return direct;
  for (const name of [`server-info-${port}.json`, "server-info.json"]) {
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(configDir, name), "utf8"));
      const token = typeof raw?.authToken === "string" ? raw.authToken : "";
      if (!token) continue;
      if (name === "server-info.json") {
        const p = raw?.port;
        if (p !== undefined && p !== null && p !== "" && Number(p) !== port) continue;
      }
      return token;
    } catch {}
  }
  return "";
}

async function probeCorePing(port: number, timeoutMs = 500): Promise<boolean> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/ping`, { redirect: "error", signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return false;
    const payload = await res.json();
    return payload?.status === "ok" && typeof payload.version === "string";
  } catch {
    return false;
  }
}

async function probeCoreAuth(port: number, token: string): Promise<boolean> {
  if (!token) return false;
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/config`, {
      headers: { Authorization: `Bearer ${token}` }, redirect: "error", signal: AbortSignal.timeout(1500),
    });
    await res.body?.cancel();
    return res.ok;
  } catch {
    return false;
  }
}

function validPort(port: number): boolean {
  return Number.isInteger(port) && port > 0 && port <= 65535;
}

function rememberStartupPort(configDir: string, port: number): void {
  // Older Cores can reuse a shared token without publishing a per-port record.
  fs.writeFileSync(path.join(configDir, "native-core-startup.port"), `${port}\n`, { mode: 0o600 });
}

function knownCorePorts(configDir: string, desired: number): number[] {
  const ports = new Set([desired]);
  const names = fs.readdirSync(configDir);
  for (const name of names) {
    const port = Number(/^server-info-(\d+)\.json$/.exec(name)?.[1]);
    if (validPort(port)) ports.add(port);
  }
  if (names.includes("native-core-startup.port")) {
    const port = Number(fs.readFileSync(path.join(configDir, "native-core-startup.port"), "utf8"));
    if (!validPort(port)) throw new Error("Native Core startup port record is invalid; verify the owner before retrying.");
    ports.add(port);
  }
  try {
    const shared = JSON.parse(fs.readFileSync(path.join(configDir, "server-info.json"), "utf8"));
    const port = Number(shared?.port);
    if (validPort(port)) ports.add(port);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return [...ports];
}

function portIsConfirmedFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ host: "127.0.0.1", port });
    const finish = (free: boolean) => { socket.destroy(); resolve(free); };
    socket.setTimeout(500);
    socket.once("connect", () => finish(false));
    socket.once("timeout", () => finish(false));
    socket.once("error", (error: NodeJS.ErrnoException) => finish(error.code === "ECONNREFUSED"));
  });
}

async function withCoreStartupLock<T>(configDir: string, action: () => Promise<T>): Promise<T> {
  fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
  const lock = path.join(configDir, "native-core-startup.lock");
  const deadline = Date.now() + 35_000;
  for (;;) {
    try {
      fs.mkdirSync(lock, { mode: 0o700 });
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (Date.now() >= deadline) throw new Error("Native Core startup lock is still held; verify the owner before retrying.");
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  try {
    return await action();
  } finally {
    fs.rmdirSync(lock);
  }
}

async function selectExistingCore(configDir: string, desired: number, explicit: boolean): Promise<number | null> {
  const states = await Promise.all(knownCorePorts(configDir, desired).map(async (port) => {
    if (await portIsConfirmedFree(port)) return { port, state: "free" };
    const token = readCoreTokenForPort(configDir, port, port === desired);
    const verified = token && await probeCorePing(port) && await probeCoreAuth(port, token);
    return { port, state: verified ? "verified" : "unverified" };
  }));
  const verified = states.filter(({ state }) => state === "verified");
  if (verified.length > 1) throw new Error(`Multiple native Cores authenticate for this profile (${verified.map(({ port }) => port).join(", ")}); verify ownership before selecting a target.`);
  if (verified.length === 1) {
    if (explicit && verified[0].port !== desired) throw new Error(`Native Core is already running on port ${verified[0].port}; refusing to start or switch to port ${desired}.`);
    return verified[0].port;
  }
  const blocked = states.filter(({ state }) => state === "unverified");
  if (blocked.some(({ port }) => port === desired)) {
    throw new Error(`Native Core listener ownership is unverified on port(s) ${blocked.filter(({ port }) => port === desired).map(({ port }) => port).join(", ")}; refusing to start another Core.`);
  }
  return null;
}

/**
 * Ports in this profile that answer an authenticated Core probe. Used by the
 * boot path (tray, logon task, T-Line) to refuse a second Core on another port.
 */
export async function findAuthenticatedProfileCores(
  configDir: string, preferredPort = 7888,
): Promise<number[]> {
  const ports = knownCorePorts(configDir, preferredPort);
  const verified = await Promise.all(ports.map(async (port) => {
    if (await portIsConfirmedFree(port)) return null;
    const token = readCoreTokenForPort(configDir, port, port === preferredPort);
    if (!token || !(await probeCorePing(port))) return null;
    return (await probeCoreAuth(port, token)) ? port : null;
  }));
  return verified.filter((port): port is number => port !== null).sort((a, b) => a - b);
}

/** Explicit boot returns only a child started and owned by this launcher. */
export async function startNativeCoreServer(
  port: number, clientMode = "tline", opts: StartNativeCoreOptions = {},
): Promise<ChildProcess | null> {
  if (!validPort(port)) throw new Error(`Invalid native Core port: ${port}`);
  const configDir = configuredCoreConfigDir();
  // The CLI has already completed the supervisor IPC handshake on this path.
  // Private worker generations are not additional public Core owners.
  if (opts.supervisedWorker) {
    const publicPort = Number(process.env.SUPERAGENT_CORE_PUBLIC_PORT);
    if (process.env.SUPERAGENT_CORE_WORKER !== "1" || !process.connected ||
        !validPort(publicPort) || publicPort === port) {
      throw new Error("Invalid native Core supervisor worker launch.");
    }
    return spawnNativeCoreServer(configDir, port, clientMode, opts, true);
  }
  return withCoreStartupLock(configDir, async () => {
    const existing = await selectExistingCore(configDir, port, true);
    if (existing !== null) throw new Error(`Native Core is already running on port ${existing}.`);
    return spawnNativeCoreServer(configDir, port, clientMode, opts);
  });
}

/** Reuse a profile-authenticated Core, or start only on the requested free port. */
export async function ensureNativeCoreForProfile(preferredPort = 7888): Promise<number> {
  const explicit = process.env.SUPERAGENT_CORE_PORT?.trim();
  const desired = explicit ? Number(explicit) : preferredPort;
  if (!validPort(desired)) throw new Error(`Invalid native Core port: ${desired}`);
  const configDir = configuredCoreConfigDir();
  return withCoreStartupLock(configDir, async () => {
    const existing = await selectExistingCore(configDir, desired, Boolean(explicit));
    if (existing !== null) return existing;
    const child = await spawnNativeCoreServer(configDir, desired, "tline", { silent: true, detached: true });
    if (!child) throw new Error(`Native Core failed to become ready on port ${desired}`);
    return desired;
  });
}

/**
 * Resolve the native ACP server binary (Rune+Rust, apps/superagent-core
 * bin `superagent-acp`, slice 148): SUPERAGENT_ACP_BIN env, installed
 * sibling in ~/.superagent-r/bin, then in-repo release builds (dev).
 */
export function resolveNativeAcpBinary(): string | null {
  const explicit = process.env.SUPERAGENT_ACP_BIN?.trim();
  if (explicit && fs.existsSync(explicit)) return explicit;

  const exeName = process.platform === "win32" ? "superagent-acp.exe" : "superagent-acp";
  const candidates: string[] = [path.join(os.homedir(), ".superagent-r", "bin", exeName)];

  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const roots = new Set<string>();
    roots.add(path.resolve(here, ".."));
    roots.add(path.resolve(here, "..", "..", ".."));
    for (const root of roots) {
      candidates.push(path.join(root, "apps", "superagent-core", "target", "release", exeName));
      candidates.push(path.join(root, "apps", "superagent-core", "target", "release-fast", exeName));
    }
  } catch {}

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

/**
 * Resolve the native daemon CLI binary (Rune+Rust, apps/superagent-core
 * bin `superagent-daemon`, slice 149): SUPERAGENT_DAEMON_BIN env,
 * installed sibling in ~/.superagent-r/bin, then in-repo release
 * builds (dev).
 */
export function resolveNativeDaemonBinary(): string | null {
  const explicit = process.env.SUPERAGENT_DAEMON_BIN?.trim();
  if (explicit && fs.existsSync(explicit)) return explicit;

  const exeName = process.platform === "win32" ? "superagent-daemon.exe" : "superagent-daemon";
  const candidates: string[] = [path.join(os.homedir(), ".superagent-r", "bin", exeName)];

  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const roots = new Set<string>();
    roots.add(path.resolve(here, ".."));
    roots.add(path.resolve(here, "..", "..", ".."));
    for (const root of roots) {
      candidates.push(path.join(root, "apps", "superagent-core", "target", "release", exeName));
      candidates.push(path.join(root, "apps", "superagent-core", "target", "release-fast", exeName));
    }
  } catch {}

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

/**
 * Resolve the native MCP stdio server binary (Rune+Rust,
 * apps/superagent-core bin `superagent-mcp`, slice 142):
 * SUPERAGENT_MCP_BIN env, installed sibling in ~/.superagent-r/bin,
 * then in-repo release builds (dev).
 */
export function resolveNativeMcpBinary(): string | null {
  const explicit = process.env.SUPERAGENT_MCP_BIN?.trim();
  if (explicit && fs.existsSync(explicit)) return explicit;

  const exeName = process.platform === "win32" ? "superagent-mcp.exe" : "superagent-mcp";
  const candidates: string[] = [path.join(os.homedir(), ".superagent-r", "bin", exeName)];

  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const roots = new Set<string>();
    roots.add(path.resolve(here, ".."));
    roots.add(path.resolve(here, "..", "..", ".."));
    for (const root of roots) {
      candidates.push(path.join(root, "apps", "superagent-core", "target", "release", exeName));
      candidates.push(path.join(root, "apps", "superagent-core", "target", "release-fast", exeName));
    }
  } catch {}

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

/**
 * Resolve the native first-run setup wizard binary (Rune+Rust,
 * apps/superagent-core bin `superagent-wizard`, slice 171):
 * SUPERAGENT_WIZARD_BIN env, installed sibling in
 * ~/.superagent-r/bin, then in-repo release builds (dev).
 */
export function resolveNativeWizardBinary(): string | null {
  const explicit = process.env.SUPERAGENT_WIZARD_BIN?.trim();
  if (explicit && fs.existsSync(explicit)) return explicit;

  const exeName = process.platform === "win32" ? "superagent-wizard.exe" : "superagent-wizard";
  const candidates: string[] = [path.join(os.homedir(), ".superagent-r", "bin", exeName)];

  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const roots = new Set<string>();
    roots.add(path.resolve(here, ".."));
    roots.add(path.resolve(here, "..", "..", ".."));
    for (const root of roots) {
      candidates.push(path.join(root, "apps", "superagent-core", "target", "release", exeName));
      candidates.push(path.join(root, "apps", "superagent-core", "target", "release-fast", exeName));
    }
  } catch {}

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}
