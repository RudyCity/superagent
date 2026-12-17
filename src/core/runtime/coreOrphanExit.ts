/**
 * A dependent MCP owner exits when the Core serving this profile is gone.
 *
 * Core restarts must never stop an independent owner, so the watch waits out a
 * grace window and arms only for profiles that already registered a Core. It
 * never signals another process and never adopts a listener.
 */
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

export const DEFAULT_ORPHAN_GRACE_MS = 120_000;
const DEFAULT_INTERVAL_MS = 5_000;
const PROBE_TIMEOUT_MS = 400;

export interface OrphanExitOptions {
  configDir?: string;
  port?: number;
  graceMs?: number;
  intervalMs?: number;
  probe?: (port: number) => Promise<boolean>;
  exit?: (code: number) => void;
  log?: (message: string) => void;
}

export function registeredCorePort(
  configDir: string, environment: NodeJS.ProcessEnv = process.env,
): number | null {
  const explicit = Number(environment.SUPERAGENT_CORE_PORT?.trim());
  if (Number.isInteger(explicit) && explicit > 0 && explicit <= 65535) return explicit;
  if (fs.existsSync(path.join(configDir, "server-info-7888.json"))) return 7888;
  for (const name of ["server-info.json"]) {
    try {
      const value = JSON.parse(fs.readFileSync(path.join(configDir, name), "utf8")) as { port?: unknown };
      const port = Number(value?.port);
      if (Number.isInteger(port) && port > 0 && port <= 65535) return port;
    } catch {}
  }
  try {
    for (const name of fs.readdirSync(configDir)) {
      const port = Number(/^server-info-(\d+)\.json$/.exec(name)?.[1]);
      if (Number.isInteger(port) && port > 0 && port <= 65535) return port;
    }
  } catch {}
  return null;
}

function orphanDisabled(environment: NodeJS.ProcessEnv): boolean {
  const value = environment.SUPERAGENT_ORPHAN_EXIT?.trim().toLowerCase();
  return value === "0" || value === "false" ||
    environment.SUPERAGENT_CORE_WORKER === "1" ||
    environment.VITEST === "true" || environment.NODE_ENV === "test";
}

function probeTcp(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host: "127.0.0.1", port });
    const finish = (alive: boolean) => { socket.destroy(); resolve(alive); };
    socket.setTimeout(PROBE_TIMEOUT_MS);
    socket.once("connect", () => finish(true));
    socket.once("timeout", () => finish(false));
    socket.once("error", () => finish(false));
  });
}

/** Starts the watch; returns a stop function. Never throws. */
export function startCoreOrphanExit(options: OrphanExitOptions = {}): () => void {
  const environment = process.env;
  if (orphanDisabled(environment)) return () => {};
  const configDir = options.configDir ??
    environment.SUPERAGENT_CONFIG_DIR?.trim() ??
    path.join(os.homedir(), ".superagent-r");
  const port = options.port ?? registeredCorePort(configDir, environment);
  if (port === null) return () => {};
  const configuredGrace = Number(environment.SUPERAGENT_ORPHAN_EXIT_GRACE_SECONDS) * 1000;
  const graceMs = options.graceMs ??
    (Number.isFinite(configuredGrace) && configuredGrace > 0 ? configuredGrace : DEFAULT_ORPHAN_GRACE_MS);
  const intervalMs = options.intervalMs ?? DEFAULT_INTERVAL_MS;
  const probe = options.probe ?? probeTcp;
  const exit = options.exit ?? ((code: number) => process.exit(code));
  const log = options.log ?? ((message: string) => console.error(message));
  let lastAlive = Date.now();
  let stopped = false;
  const timer = setInterval(() => {
    if (stopped) return;
    void probe(port).then((alive) => {
      if (stopped) return;
      if (alive) { lastAlive = Date.now(); return; }
      if (Date.now() - lastAlive < graceMs) return;
      stopped = true;
      clearInterval(timer);
      log(`[orphan-watch] Core on port ${port} has been absent for ${Math.round((Date.now() - lastAlive) / 1000)}s; exiting this owner.`);
      exit(0);
    });
  }, intervalMs);
  timer.unref?.();
  return () => { stopped = true; clearInterval(timer); };
}
