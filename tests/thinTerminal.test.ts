import "./mocks/optionalEsmSpies.js";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { PassThrough } from "node:stream";
import { ThinCoreClient } from "../src/core/remote/thinClientCore.js";
import { ThinTerminal, runThinTerminal } from "../src/core/remote/thinTerminal.js";

/**
 * End-to-end coverage for the raw-ANSI `--attach` terminal against an
 * in-process stub Core: attach header -> submit a message -> streamed reply is
 * rewritten in place -> permission/question prompts round-trip to the Core with
 * the exact REST contract. Streams are injected, so no TTY is required.
 */

function frameOf(obj: unknown): string {
  return `data: ${JSON.stringify(obj)}\n\n`;
}

async function waitFor<T>(probe: () => T | undefined | false, label: string, timeoutMs = 8000): Promise<T> {
  const started = Date.now();
  for (;;) {
    const value = probe();
    if (value) return value;
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface Harness {
  terminal: ThinTerminal;
  input: PassThrough;
  output: () => string;
  exited: () => number | null;
  type(text: string): Promise<void>;
  detach(): void;
}

describe("ThinTerminal against a stub Core", () => {
  let server: any;
  let baseUrl = "";
  const encoder = new TextEncoder();
  const clients = new Set<any>();
  const received: Array<{ path: string; body: any }> = [];
  let onChat: ((body: any) => void) | null = null;

  function broadcast(event: unknown): void {
    const frame = encoder.encode(frameOf(event));
    for (const client of [...clients]) {
      try {
        client.enqueue(frame);
      } catch {
        clients.delete(client);
      }
    }
  }

  function lastRequest(path: string): any {
    return [...received].reverse().find((entry) => entry.path === path)?.body ?? null;
  }

  beforeAll(() => {
    server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/api/ping") return Response.json({ ok: true });
        if (url.pathname === "/api/chat" && req.method === "POST") {
          const body = await req.json().catch(() => ({}));
          received.push({ path: "/api/chat", body });
          // Reply on the next tick so the client's subscription is in place.
          setTimeout(() => onChat?.(body), 20);
          return Response.json({ success: true, sessionId: "sess_stub", turnId: "t1", state: "running" });
        }
        if (url.pathname === "/api/approve" || url.pathname === "/api/answer") {
          received.push({ path: url.pathname, body: await req.json().catch(() => null) });
          return Response.json({ success: true });
        }
        if (url.pathname === "/api/events") {
          let controller: any;
          const stream = new ReadableStream({
            start(c) {
              controller = c;
              clients.add(c);
              c.enqueue(encoder.encode(": connected\n\n"));
            },
            cancel() {
              clients.delete(controller);
            },
          });
          return new Response(stream, { headers: { "Content-Type": "text/event-stream" } });
        }
        return new Response("not found", { status: 404 });
      },
    });
    baseUrl = `http://127.0.0.1:${server.port}`;
  });

  afterAll(() => {
    server?.stop(true);
  });

  beforeEach(() => {
    received.length = 0;
    onChat = null;
  });

  function attach(): Harness {
    const input = new PassThrough();
    let text = "";
    let exitCode: number | null = null;
    const client = new ThinCoreClient({ baseUrl, port: server.port, token: "stub-token" });
    const terminal = new ThinTerminal({
      client,
      input: input as any,
      output: {
        write(chunk: string) {
          text += chunk;
          return true;
        },
      },
      color: false,
      onExit: (code) => {
        exitCode = code;
      },
    });
    terminal.start();
    return {
      terminal,
      input,
      output: () => text,
      exited: () => exitCode,
      async type(value: string) {
        for (const ch of value) {
          input.write(ch);
          await sleep(5);
        }
      },
      detach() {
        terminal.stop(0);
      },
    };
  }

  it("streams a reply in place and round-trips a permission approval", async () => {
    const harness = attach();
    try {
      expect(harness.output()).toContain("superagent attach");
      expect(harness.output()).toContain(baseUrl);
      await waitFor(() => clients.size > 0, "SSE subscription");

      onChat = () => {
        broadcast({ type: "agent_event", event: { type: "text", content: "Hel" } });
        broadcast({ type: "agent_event", event: { type: "text", content: "lo from stub" } });
        broadcast({ type: "agent_event", event: { type: "done" } });
        broadcast({
          type: "permission_required",
          permissionId: "perm1",
          description: "Run this command?",
          toolCall: { name: "run_command" },
          sessionId: "sess_stub",
        });
      };

      await harness.type("hello core\r");
      expect(lastRequest("/api/chat")).toEqual({ message: "hello core" });

      const rendered = await waitFor(
        () => (harness.output().includes("Hello from stub") ? harness.output() : false),
        "streamed reply",
      );
      // Streamed text is accumulated, not appended token-by-token per line.
      expect(rendered.match(/Hello from stub/g)).toHaveLength(1);
      expect(harness.terminal.getChat()).toEqual([
        { kind: "user", text: "hello core" },
        { kind: "assistant", text: "Hello from stub" },
      ]);

      await waitFor(() => (harness.output().includes("PERMISSION run_command") ? true : false), "permission prompt");
      await harness.type("y");

      const approval = await waitFor(() => lastRequest("/api/approve"), "/api/approve");
      expect(approval).toEqual({ permissionId: "perm1", approval: true, sessionId: "sess_stub" });
      await waitFor(() => (harness.output().includes("approved") ? true : false), "approval echo");
      expect(harness.terminal.getSessionId()).toBe("sess_stub");
    } finally {
      harness.detach();
    }
  }, 30000);

  it("renders option questions and answers by number", async () => {
    const harness = attach();
    try {
      await waitFor(() => clients.size > 0, "SSE subscription");

      onChat = () => {
        broadcast({
          type: "question_required",
          questionId: "q1",
          question: "Which target?",
          options: ["staging", "production"],
          sessionId: "sess_stub",
        });
      };

      await harness.type("deploy\r");
      await waitFor(() => (harness.output().includes("[1] staging") ? true : false), "question options");

      await harness.type("2");
      const answer = await waitFor(() => lastRequest("/api/answer"), "/api/answer");
      expect(answer).toEqual({ questionId: "q1", answer: "production", sessionId: "sess_stub" });
    } finally {
      harness.detach();
    }
  }, 30000);

  it("accepts a free-text question answer through the line editor", async () => {
    const harness = attach();
    try {
      await waitFor(() => clients.size > 0, "SSE subscription");

      onChat = () => {
        broadcast({
          type: "question_required",
          questionId: "q2",
          question: "Name the branch?",
          sessionId: "sess_stub",
        });
      };

      await harness.type("branch please\r");
      await waitFor(() => (harness.output().includes("Name the branch?") ? true : false), "free-text question");

      await harness.type("feat/attach\r");
      const answer = await waitFor(() => lastRequest("/api/answer"), "/api/answer");
      expect(answer).toEqual({ questionId: "q2", answer: "feat/attach", sessionId: "sess_stub" });
    } finally {
      harness.detach();
    }
  }, 30000);

  it("detaches on Ctrl+C without leaving the input listener attached", async () => {
    const harness = attach();
    await waitFor(() => clients.size > 0, "SSE subscription");
    await harness.type("\x03");
    await waitFor(() => (harness.exited() !== null ? true : false), "exit callback");
    expect(harness.exited()).toBe(0);
    expect(harness.input.listenerCount("data")).toBe(0);
  }, 30000);

  it("refuses to run without an interactive terminal instead of emitting escapes", async () => {
    expect(await runThinTerminal(["--attach", "17888", "--attach-token", "x"])).toBe(1);
  }, 30000);
});
