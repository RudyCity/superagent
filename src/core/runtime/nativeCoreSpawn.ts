// Native Core spawn helper (production flip): the TS server graph is
// replaced by the Rune+Rust Core binary (apps/superagent-core). This
// module only resolves and spawns that binary; all serving logic lives
// in the native Core. Resolution order mirrors the tray/launcher:
// SUPERAGENT_CORE_BIN env, installed sibling in ~/.superagent-r/bin,
// then in-repo release builds (dev).
import { spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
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

async function waitForCorePing(port: number, timeoutMs: number, child: ChildProcess): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) return false;
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/ping`, { method: "GET" });
      if (res.ok) return true;
    } catch {}
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
}

export interface StartNativeCoreOptions {
  silent?: boolean;
  detached?: boolean;
  timeoutMs?: number;
}
/**
 * Spawn the native Core with tray-style boot args and wait until it
 * answers /api/ping. Returns the child process, or null when the child
 * exited before becoming ready (mirrors the old runServer null path).
 */
export async function startNativeCoreServer(
  port: number,
  clientMode: string = "tline",
  opts: StartNativeCoreOptions = {},
): Promise<ChildProcess | null> {
  const binary = resolveNativeCoreBinary();
  if (!binary) throw nativeCoreMissingError();

  const child = spawn(binary, ["core", "boot", "--port", String(port), "--client-mode", clientMode], {
    stdio: opts.silent ? "ignore" : "inherit",
    detached: opts.detached ?? false,
    windowsHide: true,
  });

  if (opts.detached) {
    child.unref();
  } else {
    const killChild = () => {
      try {
        if (child.exitCode === null) child.kill();
      } catch {}
    };
    process.once("SIGINT", killChild);
    process.once("SIGTERM", killChild);
  }

  const ready = await waitForCorePing(port, opts.timeoutMs ?? 30000, child);
  if (!ready) {
    try {
      if (child.exitCode === null) child.kill();
    } catch {}
    return null;
  }
  return child;
}

function configuredCoreConfigDir(): string {
  const envDir = process.env.SUPERAGENT_CONFIG_DIR?.trim();
  return envDir
    ? path.resolve(envDir)
    : path.join(process.env.USERPROFILE || process.env.HOME || os.homedir(), ".superagent-r");
}

function readCoreTokenForPort(configDir: string, port: number): string {
  const direct = process.env.SUPERAGENT_CORE_TOKEN?.trim();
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
    const res = await fetch(`http://127.0.0.1:${port}/api/ping`, { signal: AbortSignal.timeout(timeoutMs) });
    return res.ok;
  } catch {
    return false;
  }
}

async function probeCoreAuth(port: number, token: string): Promise<boolean> {
  try {
    const headers: Record<string, string> = {};
    if (token) headers.Authorization = `Bearer ${token}`;
    const res = await fetch(`http://127.0.0.1:${port}/api/config`, { headers, signal: AbortSignal.timeout(1500) });
    return res.ok;
  } catch {
    return false;
  }
}

async function findOwnRunningNativeCore(): Promise<number | null> {
  const configDir = configuredCoreConfigDir();
  const ports = new Set<number>();
  try {
    for (const name of fs.readdirSync(configDir)) {
      const match = /^server-info-(\d+)\.json$/.exec(name);
      if (match) ports.add(Number(match[1]));
    }
  } catch {}
  try {
    const shared = JSON.parse(fs.readFileSync(path.join(configDir, "server-info.json"), "utf8"));
    const port = Number(shared?.port);
    if (Number.isInteger(port) && port > 0) ports.add(port);
  } catch {}
  const ordered = [...ports].sort((a, b) => {
    if (a === 7888) return -1;
    if (b === 7888) return 1;
    return a - b;
  });
  for (const port of ordered) {
    if (!(await probeCorePing(port, 350))) continue;
    const token = readCoreTokenForPort(configDir, port);
    if (await probeCoreAuth(port, token)) return port;
  }
  return null;
}

async function findFreeCorePort(startPort: number): Promise<number> {
  for (let port = startPort; port < startPort + 50; port++) {
    if (!(await probeCorePing(port, 200))) return port;
  }
  throw new Error(`No free loopback port found near ${startPort} for a profile-owned Core`);
}

/**
 * Resolve the native Core endpoint for the active profile and make sure one
 * is running: reuse an existing Core that accepts this profile's token, start
 * one on the preferred port when free, or (when another profile/leftover Core
 * occupies the default port) reuse/start a profile-owned Core on the next free
 * loopback port. Never disturbs an unauthenticated existing listener.
 */
export async function ensureNativeCoreForProfile(preferredPort = 7888): Promise<number> {
  const explicitEnv = process.env.SUPERAGENT_CORE_PORT?.trim();
  const desired = Number(explicitEnv || preferredPort) || preferredPort;
  const configDir = configuredCoreConfigDir();
  if (await probeCorePing(desired)) {
    const token = readCoreTokenForPort(configDir, desired);
    if (await probeCoreAuth(desired, token)) return desired;
    if (explicitEnv) {
      throw new Error(
        `Core on port ${desired} rejected this profile's auth token. Use a free SUPERAGENT_CORE_PORT or the matching SUPERAGENT_CONFIG_DIR.`,
      );
    }
  } else {
    const child = await startNativeCoreServer(desired, "tline", { silent: true, detached: true });
    if (!child) throw new Error(`Native Core failed to become ready on port ${desired}`);
    return desired;
  }
  const own = await findOwnRunningNativeCore();
  if (own !== null) return own;
  const fallbackPort = await findFreeCorePort(desired === 7888 ? 7889 : desired + 1);
  const child = await startNativeCoreServer(fallbackPort, "tline", { silent: true, detached: true });
  if (!child) throw new Error(`Native Core failed to become ready on port ${fallbackPort}`);
  return fallbackPort;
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
