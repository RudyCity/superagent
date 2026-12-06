import { describe, expect, it, vi, afterEach } from "vitest";
import {
  MAX_INBOX_NUDGE_CHARS,
  formatInboxNudge,
  inboxPumpCount,
  startInboxPump,
  stopAllInboxPumps,
  stopInboxPump,
} from "../src/core/team/teamInboxPump.js";

const event = (seq: number, payload: Record<string, unknown>, agentId = "lead") => ({
  seq,
  kind: "message",
  agentId,
  payload,
});

afterEach(() => {
  stopAllInboxPumps();
  vi.useRealTimers();
});

describe("team inbox pump", () => {
  it("renders unread board messages as one actionable system note", () => {
    const text = formatInboxNudge([
      event(3, { kind: "blocker", message: "store.ts  is  locked by another task" }),
      event(4, { kind: "handoff", message: "t3 finished" }, "w2"),
    ]);

    expect(text).toContain("[TEAM_INBOX]");
    expect(text).toContain("lead (blocker): store.ts is locked by another task");
    expect(text).toContain("w2 (handoff): t3 finished");
    expect(text).toContain("Act on blockers/handoffs");
  });

  it("returns empty text when there is nothing new", () => {
    expect(formatInboxNudge([])).toBe("");
    expect(formatInboxNudge([event(1, { kind: "note" })])).toBe("");
  });

  it("caps the nudge so a chatty board cannot crowd the worker context", () => {
    const events = Array.from({ length: 40 }, (_, i) =>
      event(i + 1, { kind: "note", message: "x".repeat(200) })
    );
    expect(formatInboxNudge(events).length).toBeLessThanOrEqual(MAX_INBOX_NUDGE_CHARS);
  });

  it("starts and stops one timer per worker", () => {
    vi.useFakeTimers();
    startInboxPump({ teamId: "team-1", agentId: "w1", inject: () => {}, intervalMs: 5_000 });
    startInboxPump({ teamId: "team-1", agentId: "w2", inject: () => {}, intervalMs: 5_000 });
    expect(inboxPumpCount()).toBe(2);

    expect(stopInboxPump("w1")).toBe(true);
    expect(inboxPumpCount()).toBe(1);
    expect(stopAllInboxPumps()).toBe(1);
    expect(inboxPumpCount()).toBe(0);
  });
});
