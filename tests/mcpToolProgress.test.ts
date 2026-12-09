import { afterEach, describe, expect, it, vi } from "vitest";
import { withToolProgress } from "../src/core/mcp/superagentMcpServer.js";

afterEach(() => { vi.useRealTimers(); });

function callWith(progressToken?: number | string) {
  return {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "superagent_exec_command", arguments: {}, ...(progressToken === undefined ? {} : { _meta: { progressToken } }) },
  };
}

describe("MCP tool progress heartbeat", () => {
  it("sends no notification when the client supplies no progress token", async () => {
    const sendNotification = vi.fn();
    const run = vi.fn(async () => ({ content: [{ type: "text", text: "ok" }] }));
    const result = await withToolProgress(callWith(), { sendNotification }, run);
    expect(result).toEqual({ content: [{ type: "text", text: "ok" }] });
    expect(sendNotification).not.toHaveBeenCalled();
  });

  it("publishes a monotonic heartbeat for one open call and stops at completion", async () => {
    vi.useFakeTimers();
    const notifications: any[] = [];
    const sendNotification = vi.fn(async (message: any) => { notifications.push(message); });
    let finish!: () => void;
    const run = () => new Promise<any>(resolve => { finish = () => resolve({ content: [] }); });

    const pending = withToolProgress(callWith(7), { sendNotification }, run);
    await vi.advanceTimersByTimeAsync(31_000);
    expect(notifications.length).toBeGreaterThanOrEqual(2);
    expect(notifications[0]).toMatchObject({
      method: "notifications/progress",
      params: { progressToken: 7 },
    });
    const progressValues = notifications.map(n => n.params.progress as number);
    expect(progressValues).toEqual([...progressValues].sort((a, b) => a - b));

    finish();
    await expect(pending).resolves.toEqual({ content: [] });
    const settledCount = notifications.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(notifications.length).toBe(settledCount);
  });

  it("never fails the tool call because a heartbeat could not be delivered", async () => {
    vi.useFakeTimers();
    const sendNotification = vi.fn(async () => { throw new Error("transport closed"); });
    let finish!: () => void;
    const run = () => new Promise<any>(resolve => { finish = () => resolve({ content: [{ type: "text", text: "done" }] }); });

    const pending = withToolProgress(callWith("token-1"), { sendNotification }, run);
    await vi.advanceTimersByTimeAsync(16_000);
    finish();
    await expect(pending).resolves.toEqual({ content: [{ type: "text", text: "done" }] });
    expect(sendNotification).toHaveBeenCalled();
  });
});
