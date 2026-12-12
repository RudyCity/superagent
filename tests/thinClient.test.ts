import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  ThinCoreClient,
  parseAttachArgs,
  parseSseFrames,
  readServerToken,
  reduceThinEvent,
  resolveAttachConfig,
} from "../src/core/remote/thinClientCore.js";

describe("parseAttachArgs", () => {
  it("defaults to port 7888 on loopback", () => {
    expect(parseAttachArgs(["--attach"])).toEqual({
      baseUrl: "http://127.0.0.1:7888",
      port: 7888,
    });
  });

  it("accepts a bare port and the --attach=<port> form", () => {
    expect(parseAttachArgs(["--attach", "17888"]).port).toBe(17888);
    expect(parseAttachArgs(["--attach=17889"]).port).toBe(17889);
  });

  it("accepts a full URL and strips the trailing slash", () => {
    const parsed = parseAttachArgs(["--attach", "http://127.0.0.1:9999/"]);
    expect(parsed.baseUrl).toBe("http://127.0.0.1:9999");
    expect(parsed.port).toBe(9999);
  });

  it("captures --attach-token in both forms", () => {
    expect(parseAttachArgs(["--attach", "17888", "--attach-token", "abc"]).tokenArg).toBe("abc");
    expect(parseAttachArgs(["--attach", "--attach-token=xyz"]).tokenArg).toBe("xyz");
  });
});

describe("readServerToken", () => {
  it("prefers the per-port server-info file, then a port-matching shared file", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "sa-thin-home-"));
    const dir = path.join(home, ".superagent-r");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "server-info-17888.json"), JSON.stringify({ authToken: "per-port-token" }));
    fs.writeFileSync(path.join(dir, "server-info.json"), JSON.stringify({ authToken: "shared-token", port: 7888 }));

    expect(readServerToken(17888, home)).toBe("per-port-token");
    expect(readServerToken(7888, home)).toBe("shared-token");
    expect(readServerToken(9999, home)).toBe("");
    fs.rmSync(home, { recursive: true, force: true });
  });

  it("resolveAttachConfig prefers an explicit token arg over files", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "sa-thin-home-"));
    const cfg = resolveAttachConfig(["--attach", "17888", "--attach-token", "explicit"], home);
    expect(cfg).toEqual({ baseUrl: "http://127.0.0.1:17888", port: 17888, token: "explicit" });
    fs.rmSync(home, { recursive: true, force: true });
  });
});

describe("parseSseFrames", () => {
  it("parses complete frames, ignores comments, and keeps the partial tail", () => {
    const buffer = ': connected\n\ndata: {"type":"status"}\n\ndata: {"type":"agent_event",\ndata: "event":{"type":"text","content":"hi"}}\n\ndata: {"type":"trunc';
    const { events, rest } = parseSseFrames(buffer);
    expect(events).toHaveLength(2);
    expect(events[0]).toEqual({ type: "status" });
    expect(events[1]).toEqual({ type: "agent_event", event: { type: "text", content: "hi" } });
    expect(rest).toBe('data: {"type":"trunc');
  });

  it("skips malformed JSON payloads", () => {
    const { events } = parseSseFrames("data: not-json\n\ndata: {\"ok\":true}\n\n");
    expect(events).toEqual([{ ok: true }]);
  });
});

describe("reduceThinEvent", () => {
  it("coalesces streamed text into one assistant line until done", () => {
    let state = { lines: [] as any[], streaming: false };
    state = reduceThinEvent(state, { type: "agent_event", event: { type: "text", content: "Hel" } });
    state = reduceThinEvent(state, { type: "agent_event", event: { type: "text", content: "lo" } });
    expect(state.lines).toEqual([{ kind: "assistant", text: "Hello" }]);
    state = reduceThinEvent(state, { type: "agent_event", event: { type: "done" } });
    state = reduceThinEvent(state, { type: "agent_event", event: { type: "text", content: "Next" } });
    expect(state.lines).toEqual([
      { kind: "assistant", text: "Hello" },
      { kind: "assistant", text: "Next" },
    ]);
  });

  it("renders tool start/end and errors, and leaves permission events to the UI layer", () => {
    let state = { lines: [] as any[], streaming: false };
    state = reduceThinEvent(state, { type: "agent_event", event: { type: "tool_start", toolCall: { name: "run_command" } } });
    state = reduceThinEvent(state, { type: "agent_event", event: { type: "tool_end", content: "exit 0" } });
    const before = state.lines.length;
    state = reduceThinEvent(state, { type: "permission_required", permissionId: "p1", description: "run?" });
    expect(state.lines).toHaveLength(before);
    state = reduceThinEvent(state, { type: "error", message: "boom" });
    expect(state.lines[0]).toEqual({ kind: "tool", text: "⚙ run_command" });
    expect(state.lines[state.lines.length - 1]).toEqual({ kind: "error", text: "boom" });
  });
});

describe("ThinCoreClient (fake fetch)", () => {
  it("posts chat with auth/client-mode headers and maps the response", async () => {
    const calls: Array<{ url: string; init: any }> = [];
    const fetchImpl = async (url: string, init: any) => {
      calls.push({ url, init });
      return { ok: true, status: 200, json: async () => ({ success: true, sessionId: "sess_1", turnId: "t1", state: "running" }) };
    };
    const client = new ThinCoreClient(
      { baseUrl: "http://127.0.0.1:7888", port: 7888, token: "tok123" },
      { fetchImpl: fetchImpl as any, cwd: "D:\\work" },
    );
    const result = await client.sendChat("hello");
    expect(result).toEqual({ sessionId: "sess_1", turnId: "t1", state: "running" });
    expect(calls[0].url).toBe("http://127.0.0.1:7888/api/chat");
    expect(calls[0].init.headers.Authorization).toBe("Bearer tok123");
    expect(calls[0].init.headers["x-client-mode"]).toBe("tline");
    expect(JSON.parse(calls[0].init.body)).toEqual({ message: "hello" });
  });

  it("posts approve decisions in the Core shape", async () => {
    const calls: Array<{ url: string; init: any }> = [];
    const fetchImpl = async (url: string, init: any) => {
      calls.push({ url, init });
      return { ok: true, status: 200, json: async () => ({ success: true }) };
    };
    const client = new ThinCoreClient({ baseUrl: "http://127.0.0.1:7888", port: 7888, token: "" }, { fetchImpl: fetchImpl as any });
    await client.approve("perm1", "session", "sess_1");
    expect(calls[0].url).toBe("http://127.0.0.1:7888/api/approve");
    expect(JSON.parse(calls[0].init.body)).toEqual({ permissionId: "perm1", approval: "session", sessionId: "sess_1" });
  });

  it("surfaces Core error bodies as thrown errors", async () => {
    const fetchImpl = async () => ({ ok: false, status: 400, json: async () => ({ error: "Empty message" }) });
    const client = new ThinCoreClient({ baseUrl: "http://127.0.0.1:7888", port: 7888, token: "" }, { fetchImpl: fetchImpl as any });
    await expect(client.sendChat("")).rejects.toThrow("Empty message");
  });
});
