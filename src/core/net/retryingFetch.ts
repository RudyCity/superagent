/**
 * Transport-level resilience for model provider calls.
 *
 * Bun's fetch rejects with "The socket connection was closed unexpectedly"
 * when an upstream endpoint, router, or tunnel drops a pooled keep-alive
 * connection before the response starts. Nothing has been consumed at that
 * point, so replaying the identical request is safe and keeps the whole prompt
 * prefill from being thrown away.
 *
 * Retry happens only for that pre-response socket family. HTTP status errors
 * are responses (not thrown), so they pass straight through untouched and stay
 * the caller's decision. A failure while reading a response body is also
 * outside this module: bytes may already be on screen, so the streaming layer
 * must own that case.
 *
 * Every scheduled retry is countable and reportable: the counters feed
 * `/doctor transport` and the optional sink keeps a durable audit trail, so a
 * silent recovery never hides a degrading endpoint.
 */

/** Argument/return shape accepted by the AI SDK provider `fetch` hook. */
export type FetchFunction = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

/** Built-in policy. Centralised so a future settings key has one source. */
export const PROVIDER_TRANSPORT_DEFAULTS = {
  attempts: 3,
  baseDelayMs: 400,
  maxDelayMs: 4000,
} as const;

export interface RetryingFetchOptions {
  /** Total attempts including the first request. Defaults to 3. */
  attempts?: number;
  /** First backoff delay in milliseconds. Defaults to 400. */
  baseDelayMs?: number;
  /** Backoff ceiling in milliseconds. Defaults to 4000. */
  maxDelayMs?: number;
  /** Injectable delay, used by tests to avoid real waiting. */
  sleep?: (delayMs: number) => Promise<void>;
  /** Optional observer; fired once per scheduled retry. */
  onRetry?: (info: { attempt: number; delayMs: number; error: unknown }) => void;
}

export interface ProviderTransportRetryRecord {
  attempt: number;
  delayMs: number;
  message: string;
  at: number;
}

export interface ProviderTransportMetrics {
  /** Retries scheduled by the transport, this process only. */
  retries: number;
  /** Requests that succeeded on a retry instead of failing the turn. */
  recovered: number;
  /** Requests that used the whole attempt budget and failed. */
  exhausted: number;
  lastRetry?: ProviderTransportRetryRecord;
}

export type ProviderTransportLogSink = (message: string) => void;

const TRANSIENT_SOCKET_PATTERNS = [
  "socket connection was closed",
  "socket hang up",
  "connection reset",
  "connection closed",
  "other side closed",
  "econnreset",
  "epipe",
];

const MAX_CAUSE_DEPTH = 4;
const MAX_LOGGED_MESSAGE = 320;

const metrics: ProviderTransportMetrics = { retries: 0, recovered: 0, exhausted: 0 };
let logSink: ProviderTransportLogSink | null = null;

/** Read the transport counters; `/doctor transport` renders this verbatim. */
export function getProviderTransportMetrics(): Readonly<ProviderTransportMetrics> {
  return { ...metrics, lastRetry: metrics.lastRetry ? { ...metrics.lastRetry } : undefined };
}

/** Test hook: clear counters between cases. */
export function resetProviderTransportMetrics(): void {
  metrics.retries = 0;
  metrics.recovered = 0;
  metrics.exhausted = 0;
  metrics.lastRetry = undefined;
}

/**
 * Install the durable log sink (the host wires `superagent-server.log`).
 * A diagnostic sink must never break a request, so sink failures are dropped.
 */
export function setProviderTransportLogSink(sink: ProviderTransportLogSink | null): void {
  logSink = sink;
}

function emitTransportLog(message: string): void {
  if (!logSink) return;
  try {
    logSink(message);
  } catch {
    // Ignore logging failures: transport correctness outranks diagnostics.
  }
}

function collectErrorSignals(error: unknown, depth = 0): string[] {
  if (!error || depth > MAX_CAUSE_DEPTH) return [];

  const signals: string[] = [];
  if (typeof error === "string") {
    signals.push(error.toLowerCase());
    return signals;
  }
  if (typeof error !== "object") return signals;

  const candidate = error as {
    message?: unknown;
    code?: unknown;
    name?: unknown;
    cause?: unknown;
    errors?: unknown;
  };

  if (typeof candidate.message === "string") signals.push(candidate.message.toLowerCase());
  if (typeof candidate.code === "string") signals.push(candidate.code.toLowerCase());
  if (Array.isArray(candidate.errors)) {
    for (const nested of candidate.errors) signals.push(...collectErrorSignals(nested, depth + 1));
  }
  if (candidate.cause) signals.push(...collectErrorSignals(candidate.cause, depth + 1));

  return signals;
}

function describeError(error: unknown): string {
  const message =
    error && typeof error === "object" && typeof (error as { message?: unknown }).message === "string"
      ? (error as { message: string }).message
      : String(error);
  const collapsed = message.replace(/\s+/g, " ").trim();
  return collapsed.length > MAX_LOGGED_MESSAGE ? `${collapsed.slice(0, MAX_LOGGED_MESSAGE)}…` : collapsed;
}

/** True when the failure is a dropped connection that never produced a response. */
export function isTransientSocketError(error: unknown): boolean {
  if (!error) return false;
  if (isAbortError(error)) return false;

  const haystack = collectErrorSignals(error).join(" | ");
  if (!haystack) return false;

  return TRANSIENT_SOCKET_PATTERNS.some((pattern) => haystack.includes(pattern));
}

/** True for caller-requested cancellation, which must never be retried. */
export function isAbortError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const candidate = error as { name?: unknown; message?: unknown };
  if (candidate.name === "AbortError") return true;
  return typeof candidate.message === "string" && /\babort/i.test(candidate.message);
}

/** A request body can only be replayed when its bytes are still available. */
function isReplayableBody(init?: RequestInit): boolean {
  const body = init?.body;
  if (!body || typeof body !== "object") return true;

  const streamLike = body as { getReader?: unknown; locked?: unknown };
  return typeof streamLike.getReader !== "function";
}

const defaultSleep = (delayMs: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, delayMs));

/**
 * Wrap a fetch implementation so pre-response socket drops are retried with
 * bounded exponential backoff. Everything else is handed through unchanged.
 */
export function createRetryingFetch(
  baseFetch: FetchFunction = globalThis.fetch,
  options: RetryingFetchOptions = {},
): FetchFunction {
  const attempts = Math.max(1, Math.floor(options.attempts ?? PROVIDER_TRANSPORT_DEFAULTS.attempts));
  const baseDelayMs = Math.max(0, options.baseDelayMs ?? PROVIDER_TRANSPORT_DEFAULTS.baseDelayMs);
  const maxDelayMs = Math.max(baseDelayMs, options.maxDelayMs ?? PROVIDER_TRANSPORT_DEFAULTS.maxDelayMs);
  const sleep = options.sleep ?? defaultSleep;

  return async function retryingFetch(input, init) {
    const signal = init?.signal;
    if (signal?.aborted) {
      throw signal.reason ?? Object.assign(new Error("Request aborted"), { name: "AbortError" });
    }
    // A consumed stream cannot be replayed, so one attempt is all we can offer.
    const replayable = isReplayableBody(init);
    let lastError: unknown;
    let retried = false;

    for (let attempt = 1; attempt <= attempts; attempt++) {
      try {
        const response = await baseFetch(input, init);
        if (retried) {
          metrics.recovered++;
          emitTransportLog(`[provider-transport] recovered on attempt ${attempt}`);
        }
        return response;
      } catch (error) {
        lastError = error;
        if (isAbortError(error) || signal?.aborted) throw error;
        if (!replayable || !isTransientSocketError(error) || attempt === attempts) {
          if (retried) metrics.exhausted++;
          throw error;
        }

        const delayMs = Math.min(maxDelayMs, baseDelayMs * Math.pow(2, attempt - 1));
        retried = true;
        metrics.retries++;
        metrics.lastRetry = { attempt, delayMs, message: describeError(error), at: Date.now() };
        emitTransportLog(
          `[provider-transport] retrying after socket drop: attempt ${attempt}/${attempts} in ${delayMs}ms - ${metrics.lastRetry.message}`,
        );
        options.onRetry?.({ attempt, delayMs, error });
        await sleep(delayMs);
        if (signal?.aborted) throw lastError;
      }
    }

    throw lastError;
  };
}
