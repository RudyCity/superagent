import { afterAll, beforeAll, describe, expect, it } from "vitest";
import React from "react";
import { render } from "ink-testing-library";
import { ThinCoreClient } from "../src/core/remote/thinClientCore.js";
import { ThinAttachApp } from "../src/core/remote/thinClient.js";

/**
 * End-to-end thin-client render test against an in-process stub Core:
 * attach header -> submit a chat message -> streamed reply renders ->
 * permission prompt round-trips back to the Core as an approval.
 */

function stripAnsi(text: string): string {
  return text.replace(/\x1b\[[0-9;]*m/g, "");
}

function frameOf(obj: unknown): string {
  return `data: ${JSON.stringify(obj)}\n\n`;
}

describe("ThinAttachApp against a stub Core", () => {
  let server: any;
  let baseUrl = "";
  let lastApprove: any = null;
  const encoder = new TextEncoder();
  const clients = new Set<any>();

  beforeAll(() => {
    server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/api/ping") return Response.json({ ok: true });
        if (url.pathname === "/api/chat" && req.method === "POST") {
          await req.json().catch(() => ({}));
          setTimeout(() => {
            for (const c of clients) {
              c.enqueue(encoder.encode(frameOf({ type: "agent_event", event: { type: "text", content: "Hello from stub Core" } })));
              c.enqueue(encoder.encode(frameOf({
                type: "permission_required",
                permissionId: "perm1",
                description: "Run this command?",
                toolCall: { name: "run_command" },
                sessionId: "sess_stub",
              })));
            }
          }, 50);
          return Response.json({ success: true, sessionId: "sess_stub", turnId: "t1", state: "running" });
        }
        if (url.pathname === "/api/approve") {
          lastApprove = await req.json().catch(() => null);
          return Response.json({ success: true });
        }
        if (url.pathname === "/api/answer") return Response.json({ success: true });
        if (url.pathname === "/api/events") {
          let ctrl: any;
          const stream = new ReadableStream({
            start(c) {
              ctrl = c;
              clients.add(c);
              c.enqueue(encoder.encode(": connected\n\n"));
            },
            cancel() { clients.delete(ctrl); },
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

  async function waitForFrame(getFrame: () => string, needle: string, timeoutMs = 8000): Promise<string> {
    const started = Date.now();
    for (;;) {
      const frame = getFrame();
      if (frame.includes(needle)) return frame;
      if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${JSON.stringify(needle)} in frame:\n${frame}`);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }

  it("renders the attach header, streams a reply, and round-trips a permission approval", async () => {
    const client = new ThinCoreClient({ baseUrl, port: server.port, token: "stub-token" });
    const instance = render(React.createElement(ThinAttachApp, { client }));
    const frame = () => stripAnsi(instance.lastFrame() ?? "");
    try {
      await waitForFrame(frame, "superagent attach");
      expect(frame()).toContain(baseUrl);

      // Give TextInput a beat to subscribe to stdin, then type like a human
      // (one write per char) — a single bulk write right after mount can be
      // emitted before the input listener attaches and is lost.
      await new Promise((resolve) => setTimeout(resolve, 300));
      for (const ch of "hello from thin client") {
        instance.stdin.write(ch);
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      instance.stdin.write("\r");
      await waitForFrame(frame, "hello from thin client");
      await waitForFrame(frame, "Hello from stub Core");

      await waitForFrame(frame, "PERMISSION run_command");
      instance.stdin.write("y");
      await waitForFrame(frame, "Hello from stub Core"); // frame still renders after decision
      // Approval must have reached the Core with the exact contract shape.
      const deadline = Date.now() + 8000;
      while (!lastApprove && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(lastApprove).toEqual({ permissionId: "perm1", approval: true, sessionId: "sess_stub" });
    } finally {
      instance.unmount();
    }
  }, 30000);
});
