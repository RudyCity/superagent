import { describe, expect, it } from "vitest";
import {
  buildOrchestratorPayload,
  formatClients,
  formatDelegateStatus,
  formatDiagnostics,
  formatOrchestratorStatus,
  formatPairCodeResult,
  formatTaskResult,
  parseDelegateCliArgs,
} from "../src/core/commands/delegateCliHandler.js";

describe("parseDelegateCliArgs", () => {
  it("defaults to help with port 7888", () => {
    const options = parseDelegateCliArgs([]);
    expect(options.action).toBe("help");
    expect(options.port).toBe(7888);
    expect(options.json).toBe(false);
    expect(options.watch).toBe(false);
    expect(options.copy).toBe(false);
    expect(options.yes).toBe(false);
    expect(options.intervalMs).toBe(5000);
  });

  it("parses status/pair-code/start/stop and --port= form", () => {
    expect(parseDelegateCliArgs(["status"]).action).toBe("status");
    expect(parseDelegateCliArgs(["pair-code"]).action).toBe("pair-code");
    expect(parseDelegateCliArgs(["start"]).action).toBe("start");
    expect(parseDelegateCliArgs(["stop"]).action).toBe("stop");
    expect(parseDelegateCliArgs(["status", "--port=9999"]).port).toBe(9999);
    expect(parseDelegateCliArgs(["status", "--port", "9999"]).port).toBe(9999);
    expect(parseDelegateCliArgs(["status", "--json"]).json).toBe(true);
  });

  it("rejects invalid --port values", () => {
    expect(() => parseDelegateCliArgs(["status", "--port", "abc"])).toThrow(/Invalid --port/);
    expect(() => parseDelegateCliArgs(["status", "--port=0"])).toThrow(/Invalid --port/);
    expect(() => parseDelegateCliArgs(["status", "--port"])).toThrow(/Invalid --port/);
  });

  it("parses --watch/--interval/--copy/--yes", () => {
    const options = parseDelegateCliArgs(["status", "--watch", "--interval", "2", "--copy"]);
    expect(options.watch).toBe(true);
    expect(options.intervalMs).toBe(2000);
    expect(options.copy).toBe(true);
    expect(parseDelegateCliArgs(["status", "--interval=1.5"]).intervalMs).toBe(1500);
    expect(parseDelegateCliArgs(["disconnect", "c1", "--yes"]).yes).toBe(true);
  });

  it("rejects invalid --interval values", () => {
    expect(() => parseDelegateCliArgs(["status", "--interval", "0"])).toThrow(/Invalid --interval/);
    expect(() => parseDelegateCliArgs(["status", "--interval", "abc"])).toThrow(/Invalid --interval/);
    expect(() => parseDelegateCliArgs(["status", "--interval"])).toThrow(/Invalid --interval/);
  });

  it("parses P0 actions and positionals", () => {
    expect(parseDelegateCliArgs(["clients"]).action).toBe("clients");
    expect(parseDelegateCliArgs(["tabs"]).action).toBe("tabs");
    expect(parseDelegateCliArgs(["diagnostics"]).action).toBe("diagnostics");
    const disconnect = parseDelegateCliArgs(["disconnect", "client-123"]);
    expect(disconnect.action).toBe("disconnect");
    expect(disconnect.clientId).toBe("client-123");
    expect(parseDelegateCliArgs(["disconnect", "--client", "client-9"]).clientId).toBe("client-9");
  });

  it("parses orchestrator flags in space and = forms", () => {
    const options = parseDelegateCliArgs([
      "enqueue", "--client", "c1", "--tab=12", "--worker", "w1",
      "--message", "hello world", "--title", "Hi", "--priority", "3",
      "--request-id", "req-1", "--chat-id", "chat-1",
    ]);
    expect(options.action).toBe("enqueue");
    expect(options.clientId).toBe("c1");
    expect(options.tabId).toBe("12");
    expect(options.workerId).toBe("w1");
    expect(options.message).toBe("hello world");
    expect(options.title).toBe("Hi");
    expect(options.priority).toBe(3);
    expect(options.requestId).toBe("req-1");
    expect(options.chatId).toBe("chat-1");
  });

  it("parses parallel/aggregate/cancel/set-concurrency positionals and flags", () => {
    const parallel = parseDelegateCliArgs(["parallel", "--client", "c1", "--tabs", "1,2,3", "--goal", "do it"]);
    expect(parallel.tabIds).toEqual(["1", "2", "3"]);
    expect(parallel.goal).toBe("do it");
    expect(parseDelegateCliArgs(["aggregate", "t1,t2"]).taskIds).toEqual(["t1", "t2"]);
    expect(parseDelegateCliArgs(["aggregate", "--tasks", "t1,t2"]).taskIds).toEqual(["t1", "t2"]);
    expect(parseDelegateCliArgs(["cancel", "task-9"]).taskId).toBe("task-9");
    expect(parseDelegateCliArgs(["stop-generation", "--task", "task-9"]).taskId).toBe("task-9");
    expect(parseDelegateCliArgs(["set-concurrency", "4"]).maxConcurrent).toBe(4);
    expect(parseDelegateCliArgs(["set-concurrency", "--max-concurrent", "2"]).maxConcurrent).toBe(2);
    expect(parseDelegateCliArgs(["forward", "--source-task", "src-1"]).sourceTaskId).toBe("src-1");
  });

  it("rejects invalid --priority and --max-concurrent values", () => {
    expect(() => parseDelegateCliArgs(["enqueue", "--priority", "abc"])).toThrow(/Invalid --priority/);
    expect(() => parseDelegateCliArgs(["enqueue", "--priority", "-1"])).toThrow(/Invalid --priority/);
    expect(() => parseDelegateCliArgs(["enqueue", "--priority", "1.5"])).toThrow(/Invalid --priority/);
    expect(() => parseDelegateCliArgs(["set-concurrency", "0"])).toThrow(/Invalid --max-concurrent/);
    expect(() => parseDelegateCliArgs(["set-concurrency", "9"])).toThrow(/Invalid --max-concurrent/);
    expect(() => parseDelegateCliArgs(["set-concurrency", "abc"])).toThrow(/Invalid --max-concurrent/);
  });

  it("rejects unknown flags and stray positionals", () => {
    expect(() => parseDelegateCliArgs(["status", "--bogus"])).toThrow(/Unknown delegate argument/);
    expect(() => parseDelegateCliArgs(["status", "extra"])).toThrow(/Unknown delegate argument/);
  });
});

describe("formatDelegateStatus", () => {
  it("renders running status with pairing code and TTL", () => {
    const text = formatDelegateStatus({
      running: true,
      endpoint: "ws://127.0.0.1:17341",
      authMode: "pairing_required",
      openSockets: 1,
      pendingRequests: 0,
      activeProfiles: [{ clientId: "c1" }],
      pairingCode: "ABCD-EFGH",
      pairingTtlMs: 9 * 60_000 + 42_000,
    });
    expect(text).toContain("RUNNING");
    expect(text).toContain("ABCD-EFGH");
    expect(text).toContain("9m 42s");
  });

  it("renders stopped status with start hint", () => {
    const text = formatDelegateStatus({ running: false });
    expect(text).toContain("STOPPED");
    expect(text).toContain("delegate start");
  });

  it("warns on desiredEnabled mismatch and portOwnerUnknown", () => {
    const text = formatDelegateStatus({
      running: false,
      desiredEnabled: true,
      healthy: false,
      portOwnerUnknown: true,
    });
    expect(text).toContain("desiredEnabled");
    expect(text).toContain("portOwnerUnknown");
  });

  it("does not warn when desiredEnabled matches running state", () => {
    const text = formatDelegateStatus({ running: true, desiredEnabled: true, pairingCode: "WXYZ-1234", pairingTtlMs: 600_000 });
    expect(text).not.toContain("desiredEnabled=true but");
  });
});

describe("formatPairCodeResult", () => {
  it("renders new code with TTL and popup hint", () => {
    const text = formatPairCodeResult({ code: "M99M-NS4R", ttlRemainingMs: 600_000 });
    expect(text).toContain("M99M-NS4R");
    expect(text).toContain("10m 0s");
    expect(text).toContain("popup");
  });
});

describe("formatClients", () => {
  it("renders profile details", () => {
    const text = formatClients([
      { label: "Profile A", clientId: "c1", extensionId: "ext-1", connectedAt: 1_700_000_000_000, tabs: [{}, {}] },
    ]);
    expect(text).toContain("Profile A");
    expect(text).toContain("c1");
    expect(text).toContain("ext-1");
    expect(text).toContain("tabs=2");
  });

  it("handles empty and non-array input", () => {
    expect(formatClients([])).toContain("No Delegate clients connected");
    expect(formatClients(undefined)).toContain("No Delegate clients connected");
    expect(formatClients(null)).toContain("No Delegate clients connected");
  });
});

describe("formatOrchestratorStatus", () => {
  it("summarizes snapshot defensively", () => {
    const text = formatOrchestratorStatus({
      maxConcurrent: 3,
      profiles: [{ label: "P1", clientId: "c1", tabs: [{}] }],
      counts: { queued: 1, monitoring: 2 },
      tasks: [{}, {}],
      sessionsStatus: "known",
      observedAt: 1_700_000_000_000,
    });
    expect(text).toContain("3");
    expect(text).toContain("P1");
    expect(text).toContain("queued=1");
  });

  it("never throws on empty input", () => {
    expect(() => formatOrchestratorStatus({})).not.toThrow();
    expect(() => formatOrchestratorStatus(null)).not.toThrow();
    expect(() => formatOrchestratorStatus(undefined)).not.toThrow();
  });
});

describe("formatDiagnostics", () => {
  it("renders diagnostic entries", () => {
    const text = formatDiagnostics([{ action: "enqueue", status: "failed", message: "boom" }]);
    expect(text).toContain("enqueue");
    expect(text).toContain("boom");
  });

  it("handles empty input", () => {
    expect(formatDiagnostics([])).toContain("No action diagnostics");
    expect(formatDiagnostics(undefined)).toContain("No action diagnostics");
  });
});

describe("buildOrchestratorPayload", () => {
  const base = parseDelegateCliArgs([]);

  it("builds new-tab payload", () => {
    expect(buildOrchestratorPayload({ ...base, action: "new-tab", clientId: "c1" }))
      .toEqual({ action: "new-tab", clientId: "c1" });
  });

  it("builds claim/release payloads with numeric tab conversion", () => {
    expect(buildOrchestratorPayload({ ...base, action: "claim", clientId: "c1", tabId: "12", workerId: "w1" }))
      .toEqual({ action: "claim", clientId: "c1", tabId: 12, workerId: "w1" });
    expect(buildOrchestratorPayload({ ...base, action: "release", clientId: "c1", tabId: "tab-x", workerId: "w1" }))
      .toEqual({ action: "release", clientId: "c1", tabId: "tab-x", workerId: "w1" });
  });

  it("builds set-concurrency payload", () => {
    expect(buildOrchestratorPayload({ ...base, action: "set-concurrency", maxConcurrent: 4 }))
      .toEqual({ action: "set-concurrency", maxConcurrent: 4 });
  });

  it("builds enqueue payload with Tray defaults (title slice, priority 5, generated requestId)", () => {
    const message = "x".repeat(120);
    const payload = buildOrchestratorPayload({
      ...base, action: "enqueue", clientId: "c1", tabId: "7", workerId: "w1", message,
    });
    expect(payload.clientId).toBe("c1");
    expect(payload.tabId).toBe(7);
    expect(payload.title).toBe(message.slice(0, 90));
    expect(payload.priority).toBe(5);
    expect(typeof payload.requestId).toBe("string");
    expect(payload.chatId).toBeUndefined();
  });

  it("keeps explicit enqueue title/priority/requestId/chatId", () => {
    const payload = buildOrchestratorPayload({
      ...base, action: "enqueue", clientId: "c1", tabId: "7", workerId: "w1",
      message: "hi", title: "T", priority: 9, requestId: "req-9", chatId: "chat-9",
    });
    expect(payload).toMatchObject({ title: "T", priority: 9, requestId: "req-9", chatId: "chat-9" });
  });

  it("builds parallel payload with numeric tabIds", () => {
    const payload = buildOrchestratorPayload({
      ...base, action: "parallel", clientId: "c1", tabIds: ["1", "2"], goal: "goal text", requestId: "req-p",
    });
    expect(payload).toEqual({ action: "parallel", requestId: "req-p", clientId: "c1", tabIds: [1, 2], goal: "goal text" });
  });

  it("builds aggregate/cancel/stop-generation/reconcile payloads", () => {
    expect(buildOrchestratorPayload({ ...base, action: "aggregate", taskIds: ["t1", "t2"] }))
      .toEqual({ action: "aggregate", taskIds: ["t1", "t2"] });
    expect(buildOrchestratorPayload({ ...base, action: "cancel", taskId: "t1" }))
      .toEqual({ action: "cancel", taskId: "t1" });
    expect(buildOrchestratorPayload({ ...base, action: "stop-generation", taskId: "t1" }))
      .toEqual({ action: "stop-generation", taskId: "t1" });
    expect(buildOrchestratorPayload({ ...base, action: "reconcile", taskId: "t1" }))
      .toEqual({ action: "reconcile", taskId: "t1" });
  });

  it("builds forward payload", () => {
    const payload = buildOrchestratorPayload({
      ...base, action: "forward", clientId: "c1", tabId: "3", workerId: "w1",
      sourceTaskId: "src-1", requestId: "req-f",
    });
    expect(payload).toEqual({
      action: "forward", clientId: "c1", tabId: 3, workerId: "w1", requestId: "req-f", sourceTaskId: "src-1",
    });
  });

  it("throws on missing required fields", () => {
    expect(() => buildOrchestratorPayload({ ...base, action: "new-tab" })).toThrow(/--client/);
    expect(() => buildOrchestratorPayload({ ...base, action: "claim", clientId: "c1" })).toThrow(/--tab/);
    expect(() => buildOrchestratorPayload({ ...base, action: "enqueue", clientId: "c1", tabId: "1", workerId: "w1" })).toThrow(/--message/);
    expect(() => buildOrchestratorPayload({ ...base, action: "parallel", clientId: "c1", goal: "g", tabIds: ["1"] })).toThrow(/--tabs/);
    expect(() => buildOrchestratorPayload({ ...base, action: "aggregate" })).toThrow(/task/);
    expect(() => buildOrchestratorPayload({ ...base, action: "cancel" })).toThrow(/--task/);
    expect(() => buildOrchestratorPayload({ ...base, action: "forward", clientId: "c1", tabId: "1", workerId: "w1" })).toThrow(/--source-task/);
    expect(() => buildOrchestratorPayload({ ...base, action: "set-concurrency" })).toThrow(/--max-concurrent/);
  });

  it("rejects invalid workerId", () => {
    expect(() => buildOrchestratorPayload({
      ...base, action: "claim", clientId: "c1", tabId: "1", workerId: "bad worker!",
    })).toThrow(/Invalid --worker/);
  });
});

describe("formatTaskResult", () => {
  it("renders enqueue taskId", () => {
    expect(formatTaskResult("enqueue", { success: true, result: { taskId: "task-1", state: "queued" } })).toContain("task-1");
  });

  it("renders parallel taskIds", () => {
    const text = formatTaskResult("parallel", { success: true, result: [{ taskId: "t1" }, { taskId: "t2" }] });
    expect(text).toContain("t1");
    expect(text).toContain("t2");
  });

  it("renders aggregate text", () => {
    expect(formatTaskResult("aggregate", { success: true, result: { text: "combined answer" } })).toContain("combined answer");
  });

  it("renders new-tab tabId and set-concurrency value", () => {
    expect(formatTaskResult("new-tab", { success: true, result: { tabId: 42, clientId: "c1" } })).toContain("42");
    expect(formatTaskResult("set-concurrency", { success: true, result: { maxConcurrent: 4 } })).toContain("4");
  });

  it("never throws on empty body", () => {
    expect(() => formatTaskResult("enqueue", {})).not.toThrow();
    expect(() => formatTaskResult("parallel", null)).not.toThrow();
    expect(() => formatTaskResult("aggregate", undefined)).not.toThrow();
  });
});
