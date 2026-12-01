import { describe, it, expect } from "vitest";
import {
  createRetryingFetch,
  isTransientSocketError,
  isAbortError,
} from "../src/core/net/retryingFetch.js";

/** Verbatim message Bun emits when a pooled provider socket drops. */
function socketClosedError(): Error {
  return new Error(
    "The socket connection was closed unexpectedly. For more information, pass `verbose: true` in the second argument to fetch()",
  );
}

function okResponse(): Response {
  return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
}

function recordingSleep(): { sleep: (ms: number) => Promise<void>; delays: number[] } {
  const delays: number[] = [];
  return {
    delays,
    sleep: async (ms: number) => {
      delays.push(ms);
    },
  };
}

/** Capture the rejection so the error itself can be inspected. */
async function captureRejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("expected the request to reject");
}

describe("isTransientSocketError", () => {
  it("recognises Bun's closed-socket message", () => {
    expect(isTransientSocketError(socketClosedError())).toBe(true);
  });

  it("recognises Node-style reset codes and socket hang ups", () => {
    expect(isTransientSocketError(Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }))).toBe(true);
    expect(isTransientSocketError(new Error("socket hang up"))).toBe(true);
    expect(isTransientSocketError(new Error("other side closed"))).toBe(true);
  });

  it("follows nested causes", () => {
    const nested = new Error("fetch failed", { cause: Object.assign(new Error("reset by peer"), { code: "ECONNRESET" }) });
    expect(isTransientSocketError(nested)).toBe(true);
  });

  it("rejects non-transport failures and cancellations", () => {
    expect(isTransientSocketError(new Error("Incorrect API key provided"))).toBe(false);
    expect(isTransientSocketError(Object.assign(new Error("aborted"), { name: "AbortError" }))).toBe(false);
    expect(isTransientSocketError(undefined)).toBe(false);
  });
});

describe("createRetryingFetch", () => {
  it("retries a dropped socket and returns the successful response", async () => {
    const { sleep, delays } = recordingSleep();
    let calls = 0;
    const fetchFn = createRetryingFetch(
      async () => {
        calls++;
        if (calls === 1) throw socketClosedError();
        return okResponse();
      },
      { sleep },
    );

    const response = await fetchFn("http://127.0.0.1:9/v1/chat/completions", {
      method: "POST",
      body: '{"stream":false}',
    });

    expect(response.status).toBe(200);
    expect(calls).toBe(2);
    expect(delays).toEqual([400]);
  });

  it("gives up after the attempt budget with bounded exponential backoff", async () => {
    const { sleep, delays } = recordingSleep();
    let calls = 0;
    const fetchFn = createRetryingFetch(
      async () => {
        calls++;
        throw socketClosedError();
      },
      { sleep },
    );

    await expect(fetchFn("http://127.0.0.1:9/v1/chat/completions", { method: "POST", body: "{}" })).rejects.toThrow(
      /socket connection was closed/,
    );
    expect(calls).toBe(3);
    expect(delays).toEqual([400, 800]);
  });

  it("does not retry a non-transport failure", async () => {
    const { sleep, delays } = recordingSleep();
    let calls = 0;
    const fetchFn = createRetryingFetch(
      async () => {
        calls++;
        throw new Error("Incorrect API key provided");
      },
      { sleep },
    );

    await expect(fetchFn("http://127.0.0.1:9/v1/chat/completions", { method: "POST", body: "{}" })).rejects.toThrow(
      /Incorrect API key/,
    );
    expect(calls).toBe(1);
    expect(delays).toEqual([]);
  });

  it("never retries a caller cancellation", async () => {
    const { sleep } = recordingSleep();
    let calls = 0;
    const fetchFn = createRetryingFetch(
      async () => {
        calls++;
        throw Object.assign(new Error("The operation was aborted"), { name: "AbortError" });
      },
      { sleep },
    );

    const abortError = await captureRejection(
      fetchFn("http://127.0.0.1:9/v1/chat/completions", { method: "POST", body: "{}" }),
    );
    expect(isAbortError(abortError)).toBe(true);
    expect(calls).toBe(1);
  });

  it("dispatches nothing when the signal is already aborted", async () => {
    const { sleep } = recordingSleep();
    let calls = 0;
    const controller = new AbortController();
    controller.abort();
    const fetchFn = createRetryingFetch(
      async () => {
        calls++;
        return okResponse();
      },
      { sleep },
    );

    const abortError = await captureRejection(
      fetchFn("http://127.0.0.1:9/v1/chat/completions", { method: "POST", body: "{}", signal: controller.signal }),
    );
    expect(isAbortError(abortError)).toBe(true);
    expect(calls).toBe(0);
  });

  it("does not replay a streaming request body", async () => {
    const { sleep, delays } = recordingSleep();
    let calls = 0;
    const fetchFn = createRetryingFetch(
      async () => {
        calls++;
        throw socketClosedError();
      },
      { sleep },
    );

    await expect(
      fetchFn("http://127.0.0.1:9/v1/chat/completions", {
        method: "POST",
        body: new ReadableStream<Uint8Array>(),
        duplex: "half",
      } as RequestInit),
    ).rejects.toThrow(/socket connection was closed/);
    expect(calls).toBe(1);
    expect(delays).toEqual([]);
  });
});
