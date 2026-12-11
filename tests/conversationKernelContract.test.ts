import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const configDir = fs.mkdtempSync(path.join(os.tmpdir(), "superagent-kernel-contract-"));
process.env.SUPERAGENT_CONFIG_DIR = configDir;

const kernel = await import("../src/core/conversation/index.js");
const { closeHistoryDb } = await import("../src/core/storage/historyCore.js");;

afterEach(() => { vi.useRealTimers(); });
afterAll(() => {
  try { closeHistoryDb(); } catch {}
  try { fs.rmSync(configDir, { recursive: true, force: true }); } catch {}
});

const scope = { sessionId: "contract-session", workspace: "D:/contract" };

/** A fake transport: the kernel emits here instead of an SSE socket. */
function fakeTransport() {
  const events: Array<Record<string, unknown>> = [];
  const observerEvents: Array<{ hook: string; args: unknown[] }> = [];
  const observer: import("../src/core/conversation/observers.js").ConversationObserver = {
    onPromptOpened: (...args) => observerEvents.push({ hook: "opened", args }),
    onPromptResolved: (...args) => observerEvents.push({ hook: "resolved", args }),
    onTurnState: (...args) => observerEvents.push({ hook: "turn", args }),
    onSessionLifecycle: (...args) => observerEvents.push({ hook: "lifecycle", args }),
  };
  const prompts = new kernel.PromptRegistry({
    emit: (event) => events.push(event),
    observer,
    permissionTtlMs: 1_000,
    questionTtlMs: 1_000,
    planTtlMs: 1_000,
  });
  const sessions = new kernel.SessionService((event) => events.push(event), observer);
  return { events, observerEvents, prompts, sessions, observer };
}

describe("conversation kernel contract over a fake transport", () => {
  it("runs init → submit → stream → approve → answer → plan → abort → resume", async () => {
    const { events, observerEvents, prompts, sessions } = fakeTransport();

    // init: one bound lifecycle frame, no session id invented by a client.
    sessions.publish("bound", { ...scope, clientMode: "chrome-extension", mode: "single" });
    expect(events.at(-1)).toMatchObject({ type: "session_lifecycle", action: "bound", ...scope });

    // submit: the first turn is accepted, the second is visibly queued.
    const first = kernel.acceptChatTurn({ turnId: "t1", ...scope, clientMode: "chrome-extension", message: "hello" });
    expect(first.turn.state).toBe("accepted");
    const second = kernel.acceptChatTurn({
      turnId: "t2", ...scope, clientMode: "chrome-extension", message: "next", queueHint: true,
    });
    expect(second.turn.state).toBe("queued");
    events.push(kernel.chatTurnStatusEvent({ ...scope, turnId: "t2", state: "queued" }));
    expect(events.at(-1)).toMatchObject({ type: "chat_turn_status", turnId: "t2", state: "queued" });

    // stream: a journaled frame replays with its cursor, scoped to the session.
    const frame = JSON.stringify({ type: "chat_turn_status", turnId: "t1", state: "running" });
    const cursor = kernel.appendChatEvent(scope.sessionId, frame);
    expect(cursor).toBeTypeOf("number");
    const replay = kernel.replayChatEvents(scope.sessionId, String(Number(cursor) - 1));
    expect(replay.events.join("")).toContain('"turnId":"t1"');
    expect(kernel.replayChatEvents("another-session", "0").events).toHaveLength(0);

    // approve: one required frame, one decision, one observer notification.
    const permission = prompts.requestPermission({
      permissionId: "p1", toolCall: { name: "shell" }, description: "run",
      sessionId: scope.sessionId, workspace: scope.workspace,
    });
    expect(events.at(-1)).toMatchObject({ type: "permission_required", permissionId: "p1" });
    expect(prompts.resolvePermission("p1", true)).toBe(true);
    await expect(permission).resolves.toBe(true);
    // A resolved prompt is gone: a replay of the same decision is not authority.
    expect(prompts.resolvePermission("p1", false)).toBe(false);
    expect(observerEvents).toContainEqual({
      hook: "resolved", args: [expect.objectContaining({ promptId: "p1" }), "decided", { permissionDecision: true }],
    });

    // answer
    const question = prompts.requestQuestion({
      questionId: "q1", question: "Which?", options: ["a", "b"],
      isMultiSelect: false, initialCheckedIndices: [], inputType: "select",
      sessionId: scope.sessionId, workspace: scope.workspace,
    });
    expect(prompts.resolveQuestion("q1", "a")).toBe(true);
    await expect(question).resolves.toBe("a");

    // plan
    const plan = prompts.requestPlan({
      planId: "plan1", plan: "do work", title: "Plan",
      sessionId: scope.sessionId, workspace: scope.workspace,
    });
    expect(prompts.pendingPlanIds(scope.sessionId)).toEqual(["plan1"]);
    expect(prompts.resolvePlan("plan1", { approved: true })).toBe(true);
    await expect(plan).resolves.toEqual({ approved: true });

    // abort: pending prompts settle fail-closed and publish no expiry frame.
    const pendingQuestion = prompts.requestQuestion({
      questionId: "q2", question: "Still there?", options: [], isMultiSelect: false,
      initialCheckedIndices: [], inputType: "select",
      sessionId: scope.sessionId, workspace: scope.workspace,
    });
    const expiryFramesBefore = events.filter(e => String(e.type).endsWith("_expired")).length;
    expect(prompts.cancelForSession(scope.sessionId)).toBe(1);
    await expect(pendingQuestion).resolves.toBeNull();
    expect(events.filter(e => String(e.type).endsWith("_expired")).length).toBe(expiryFramesBefore);
    expect(prompts.counts()).toEqual({ permission: 0, question: 0, plan: 0 });

    // the worker's terminal state is exactly one cancelled frame per turn
    const cancelled = kernel.cancelChatSessionTurns(scope.sessionId);
    for (const turnId of cancelled) {
      events.push(kernel.chatTurnStatusEvent({ ...scope, turnId, state: "cancelled" }));
    }
    expect(cancelled.sort()).toEqual(["t1", "t2"]);
    expect(events.filter(e => e.type === "chat_turn_status" && e.state === "cancelled")).toHaveLength(2);
    expect(kernel.getChatTurn("t1")?.state).toBe("cancelled");

    // resume: a recoverable turn is re-queued, never auto-executed
    kernel.acceptChatTurn({ turnId: "t3", ...scope, clientMode: "chrome-extension", message: "later", queueHint: true });
    kernel.cancelChatSessionTurns(scope.sessionId);
    expect(kernel.getChatTurn("t3")?.state).toBe("cancelled");
    const queued = kernel.acceptChatTurn({
      turnId: "t4", ...scope, clientMode: "chrome-extension", message: "queued", queueHint: true,
    });
    expect(queued.turn.state).toBe("queued");
  });

  it("expires every prompt fail-closed exactly once", async () => {
    vi.useFakeTimers();
    const { events, observerEvents, prompts } = fakeTransport();

    const permission = prompts.requestPermission({
      permissionId: "p-exp", toolCall: { name: "shell" }, description: "run",
      sessionId: scope.sessionId, workspace: scope.workspace,
    });
    const question = prompts.requestQuestion({
      questionId: "q-exp", question: "Which?", options: ["a"], isMultiSelect: false,
      initialCheckedIndices: [], inputType: "select",
      sessionId: scope.sessionId, workspace: scope.workspace,
    });
    const plan = prompts.requestPlan({
      planId: "plan-exp", plan: "work",
      sessionId: scope.sessionId, workspace: scope.workspace,
    });

    vi.advanceTimersByTime(1_001);
    await expect(permission).resolves.toBe(false);
    await expect(question).resolves.toBeNull();
    await expect(plan).resolves.toMatchObject({ approved: false });

    const expired = events.filter(e => String(e.type).endsWith("_expired"));
    expect(expired.map(e => e.type).sort()).toEqual(["permission_expired", "plan_expired", "question_expired"]);
    // Advancing further never emits a second terminal frame.
    vi.advanceTimersByTime(10_000);
    expect(events.filter(e => String(e.type).endsWith("_expired"))).toHaveLength(3);
    expect(observerEvents.filter(e => e.hook === "resolved" && e.args[1] === "expired")).toHaveLength(3);
  });

  it("refuses a question or plan that has no owning session", async () => {
    const { events, prompts } = fakeTransport();
    await expect(prompts.requestQuestion({
      questionId: "q-orphan", question: "?", options: [], isMultiSelect: false,
      initialCheckedIndices: [], inputType: "select", workspace: scope.workspace,
    })).resolves.toBeNull();
    await expect(prompts.requestPlan({ planId: "plan-orphan", plan: "work", workspace: scope.workspace }))
      .resolves.toMatchObject({ approved: false });
    expect(events).toHaveLength(0);
  });
});
