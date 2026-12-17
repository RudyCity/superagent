/**
 * Shared loopback callback listener for the browser OAuth logins.
 *
 * Both OAuth providers pin their redirect URI to a fixed loopback port
 * (ChatGPT `localhost:1455`, Antigravity `localhost:51121`), so the login only
 * works while this process owns that exact port. Two things must therefore be
 * handled in one place:
 *
 * - an attempt abandoned mid-flow (Esc, wizard reset) keeps its listener bound
 *   until the five-minute timeout, so the next attempt must supersede it;
 * - a busy port is often another app holding the same fixed callback, and the
 *   failure must name that occupant instead of only echoing the OS error.
 */
import type { Server } from "node:http";

/** Total bind attempts, including the first try. */
const BIND_ATTEMPTS = 3;
/** Pause between bind attempts (a previous listener may still be closing). */
const BIND_RETRY_DELAY_MS = 400;
/** How long the occupant probe may wait for an HTTP response. */
const OCCUPANT_PROBE_TIMEOUT_MS = 500;

/** Logins waiting for their browser callback, keyed by callback port. */
const pendingLogins = new Map<number, (reason: Error) => void>();

export function registerPendingLogin(port: number, cancel: (reason: Error) => void): void {
  pendingLogins.set(port, cancel);
}

export function unregisterPendingLogin(port: number, cancel: (reason: Error) => void): void {
  if (pendingLogins.get(port) === cancel) pendingLogins.delete(port);
}

/**
 * Cancels the attempt already waiting on `port` so its listener is released
 * before the new one binds. No-op when nothing is pending.
 */
export function cancelPendingLogin(port: number, reason: Error): void {
  const cancel = pendingLogins.get(port);
  if (!cancel) return;
  pendingLogins.delete(port);
  cancel(reason);
}

/**
 * True when something answers HTTP on `port`. Distinguishes another OAuth
 * callback server (an HTTP responder, typically another tool's login flow)
 * from a process that merely listens on the port.
 */
async function probeHttpOccupant(port: number): Promise<boolean> {
  const controller = new AbortController();
  const probeTimer = setTimeout(() => controller.abort(), OCCUPANT_PROBE_TIMEOUT_MS);
  try {
    const res = await fetch(`http://127.0.0.1:${port}/`, { signal: controller.signal });
    try {
      await res.text();
    } catch {}
    return true;
  } catch {
    return false;
  } finally {
    clearTimeout(probeTimer);
  }
}

export interface LoginCallbackListenerOptions {
  server: Server;
  port: number;
  redirectUri: string;
  authorizeUrl: URL;
  /** Display name used in the failure message, e.g. "ChatGPT". */
  loginLabel: string;
  onListening: () => void | Promise<void>;
  /** Called once binding has definitively failed (after the retries). */
  onFailure: (error: Error) => void;
}

function buildFailure(
  options: LoginCallbackListenerOptions,
  error: Error,
  occupantAnswersHttp: boolean
): Error {
  const detail = occupantAnswersHttp
    ? `Port ${options.port} is already served by another application that answers HTTP requests. ` +
      `The ${options.loginLabel} redirect URI is fixed to ${options.redirectUri}, so that application must release the port before this login can complete.`
    : `Port ${options.port} is already used by another process, and the ${options.loginLabel} redirect URI is fixed to ${options.redirectUri}.`;
  return new Error(
    `Could not start the ${options.loginLabel} login callback server on port ${options.port}: ${error.message} ` +
      `${detail} Close the application using port ${options.port}, then start the login again. ` +
      `Open this URL manually to sign in: ${options.authorizeUrl.toString()}`
  );
}

/**
 * Binds `options.server` to the fixed callback port, retrying `EADDRINUSE`
 * briefly, then reports a failure that names the occupant.
 *
 * @returns a cancel function that stops further bind attempts.
 */
export function startLoginCallbackListener(options: LoginCallbackListenerOptions): () => void {
  let attempts = 1;
  let cancelled = false;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;

  const bind = () => {
    if (cancelled) return;
    try {
      options.server.listen(options.port, "127.0.0.1", () => {
        void options.onListening();
      });
    } catch (error) {
      options.onFailure(error instanceof Error ? error : new Error(String(error)));
    }
  };

  options.server.on("error", (error: Error) => {
    if (cancelled) return;
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EADDRINUSE" && attempts < BIND_ATTEMPTS) {
      attempts += 1;
      retryTimer = setTimeout(bind, BIND_RETRY_DELAY_MS);
      retryTimer.unref?.();
      return;
    }
    void probeHttpOccupant(options.port).then((occupant) => {
      if (cancelled) return;
      options.onFailure(buildFailure(options, error, occupant));
    });
  });

  bind();

  return () => {
    cancelled = true;
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
  };
}
