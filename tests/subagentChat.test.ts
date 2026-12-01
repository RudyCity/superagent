import { beforeEach, describe, expect, it, vi } from "vitest";
import { resolveSubagentChat, sendSubagentChatMessage } from "../src/core/tools/subagentChat.js";
import { subagentInstances } from "../src/core/tools/state.js";
import type { SubagentInstance } from "../src/core/tools/types.js";

function inst(overrides: Partial<SubagentInstance> = {}): SubagentInstance {
  return {
    id: "w1",
    typeName: "coder",
    role: "coder",
    agent: undefined,
    status: "completed",
    logs: [],
    ...overrides,
  } as SubagentInstance;
}

function register(instance: SubagentInstance): SubagentInstance {
  subagentInstances.set(instance.id, instance);
  return instance;
}

describe("subagent chat availability", () => {
  beforeEach(() => {
    subagentInstances.clear();
  });

  it("refuses a worker that only exists as a saved transcript", () => {
    const result = resolveSubagentChat("ghost");
    expect(result.ok).toBe(false);
    expect(result.mode).toBe("readonly");
    expect(result.reason).toContain("previous Superagent process");
  });

  it("refuses an empty selection", () => {
    expect(resolveSubagentChat(null).ok).toBe(false);
    expect(resolveSubagentChat("   ").mode).toBe("readonly");
  });

  it("treats a running or waiting worker as busy, not read-only", () => {
    register(inst({ id: "run", status: "running" }));
    register(inst({ id: "ask", status: "waiting" }));
    expect(resolveSubagentChat("run").mode).toBe("busy");
    expect(resolveSubagentChat("ask").mode).toBe("busy");
    expect(resolveSubagentChat("run").ok).toBe(false);
  });

  it("keeps a quarantined worker read-only", () => {
    register(inst({ id: "bad", status: "quarantined" }));
    expect(resolveSubagentChat("bad").mode).toBe("readonly");
  });

  it("marks a finished worker resumable and a paused worker live", () => {
    register(inst({ id: "done", status: "completed" }));
    register(inst({ id: "hold", status: "paused" }));
    expect(resolveSubagentChat("done")).toMatchObject({ ok: true, mode: "chat", resumable: true });
    expect(resolveSubagentChat("hold")).toMatchObject({ ok: true, mode: "chat", resumable: false });
  });
});

describe("sendSubagentChatMessage", () => {
  beforeEach(() => {
    subagentInstances.clear();
  });

  it("revives a finished worker through the send_message contract", async () => {
    const instance = register(inst({ status: "completed" }));
    const seen: Array<{ args: Record<string, unknown>; cwd: string; status: string }> = [];
    const send = vi.fn(async (args: Record<string, unknown>, cwd: string) => {
      seen.push({ args, cwd, status: String(instance.status) });
      instance.status = "completed";
      return "Subagent \"w1\" finished execution; reported outcome: completed.";
    });

    const result = await sendSubagentChatMessage("w1", "  please continue  ", {
      send,
      cwd: "/tmp/ws",
      persist: false,
    });

    expect(result.ok).toBe(true);
    expect(result.resumable).toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
    expect(seen[0].args).toEqual({ recipientId: "w1", message: "please continue", wait: true });
    expect(seen[0].cwd).toBe("/tmp/ws");
    // The worker must be "paused" at call time: that is the only status the
    // send_message tool revives, and a finished worker is revived through it.
    expect(seen[0].status).toBe("paused");
    expect(instance.logs.join("")).toContain("💬 YOU");
    expect(instance.logs.join("")).toContain("please continue");
  });

  it("restores the previous status when delivery throws", async () => {
    const instance = register(inst({ status: "error" }));
    const send = vi.fn(async () => {
      throw new Error("worker exploded");
    });

    const result = await sendSubagentChatMessage("w1", "retry", { send, persist: false });

    expect(result.ok).toBe(false);
    expect(result.detail).toContain("worker exploded");
    expect(instance.status).toBe("error");
    expect(instance.logs.join("")).toContain("SEND FAILED");
  });

  it("treats a tool-reported Error string as a failed send", async () => {
    const instance = register(inst({ status: "completed" }));
    const send = vi.fn(async () => "Error: Subagent \"w1\" is not active or paused (status: completed).");

    const result = await sendSubagentChatMessage("w1", "hello", { send, persist: false });

    expect(result.ok).toBe(false);
    expect(instance.status).toBe("completed");
    expect(instance.logs.join("")).toContain("SEND FAILED");
  });

  it("never calls the tool for a busy worker or an empty message", async () => {
    register(inst({ id: "run", status: "running" }));
    const send = vi.fn(async () => "ok");

    const busy = await sendSubagentChatMessage("run", "hi", { send, persist: false });
    expect(busy.ok).toBe(false);
    expect(send).not.toHaveBeenCalled();

    const missing = await sendSubagentChatMessage("ghost", "hi", { send, persist: false });
    expect(missing.ok).toBe(false);

    register(inst({ id: "idle1", status: "idle" }));
    const empty = await sendSubagentChatMessage("idle1", "   ", { send, persist: false });
    expect(empty.ok).toBe(false);
    expect(send).not.toHaveBeenCalled();
  });

  it("refuses a second message while one turn is already in flight", async () => {
    register(inst({ id: "w2", status: "idle" }));
    let release: (value: string) => void = () => {};
    const send = vi.fn(
      () =>
        new Promise<string>((resolve) => {
          release = resolve;
        })
    );

    const first = sendSubagentChatMessage("w2", "one", { send, persist: false });
    const second = await sendSubagentChatMessage("w2", "two", { send, persist: false });

    expect(second.ok).toBe(false);
    expect(second.detail).toContain("already handling");
    expect(send).toHaveBeenCalledTimes(1);

    release("done");
    expect((await first).ok).toBe(true);
  });
});
