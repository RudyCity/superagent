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

/**
 * Resolve the native attach client binary (Rune+Rust, apps/superagent-attach):
 * SUPERAGENT_ATTACH_BIN env, installed sibling in ~/.superagent-r/bin,
 * then in-repo release builds (dev).
 */
export function resolveNativeAttachBinary(): string | null {
  const explicit = process.env.SUPERAGENT_ATTACH_BIN?.trim();
  if (explicit && fs.existsSync(explicit)) return explicit;

  const exeName = process.platform === "win32" ? "superagent-attach.exe" : "superagent-attach";
  const candidates: string[] = [path.join(os.homedir(), ".superagent-r", "bin", exeName)];

  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const roots = new Set<string>();
    roots.add(path.resolve(here, ".."));
    roots.add(path.resolve(here, "..", "..", ".."));
    for (const root of roots) {
      candidates.push(path.join(root, "apps", "superagent-attach", "target", "release", exeName));
      candidates.push(path.join(root, "apps", "superagent-attach", "target", "release-fast", exeName));
    }
  } catch {}

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

/**
 * Run the native attach client in the foreground with inherited stdio
 * (raw terminal). Returns its exit code. Throws when no binary resolves.
 */
export async function runNativeAttachForeground(args: string[]): Promise<number> {
  const binary = resolveNativeAttachBinary();
  if (!binary) {
    throw new Error(
      "Native attach binary (superagent-attach) not found. Build it with " +
        "`cargo build --release --manifest-path apps/superagent-attach/Cargo.toml` " +
        "or set SUPERAGENT_ATTACH_BIN to its path.",
    );
  }
  const child = spawn(binary, args, { stdio: "inherit", windowsHide: false });
  return await new Promise<number>((resolve) => {
    child.once("error", () => resolve(1));
    child.once("exit", (code, signal) => {
      if (typeof code === "number") resolve(code);
      else resolve(signal ? 130 : 1);
    });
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
