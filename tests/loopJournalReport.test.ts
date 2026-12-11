import { describe, it, expect } from "vitest";
import { summarizeTurnEndEvents } from "../scripts/loop-journal-report.js";

const row = (session_id: string, decision: string) => ({
  session_id,
  event_json: JSON.stringify({ type: "turn_end", iteration: 3, finishReason: "stop", toolCalls: 0, decision, ts: 1 }),
});

describe("summarizeTurnEndEvents", () => {
  it("counts decisions, sessions, preamble and incomplete sessions", () => {
    const summary = summarizeTurnEndEvents([
      row("sess-a", "executeTools"),
      row("sess-a", "continue:preamble"),
      row("sess-a", "continue:preamble"),
      row("sess-b", "failIncomplete:preambleExhausted"),
      row("sess-c", "loopStop:read_stagnation"),
      row("sess-c", "finish"),
    ]);
    expect(summary.total).toBe(6);
    expect(summary.sessions).toBe(3);
    expect(summary.byDecision["continue:preamble"]).toBe(2);
    expect(summary.byDecision["failIncomplete:preambleExhausted"]).toBe(1);
    expect(summary.preambleSessions).toEqual(["sess-a"]);
    expect(summary.incompleteSessions).toEqual(["sess-b", "sess-c"]);
  });

  it("ignores non-turn_end and malformed events", () => {
    const summary = summarizeTurnEndEvents([
      { session_id: "sess-x", event_json: JSON.stringify({ type: "something_else" }) },
      { session_id: "sess-x", event_json: "not json" },
      row("sess-x", "finish"),
    ]);
    expect(summary.total).toBe(1);
    expect(summary.sessions).toBe(1);
    expect(summary.incompleteSessions).toEqual([]);
  });

  it("handles an empty journal", () => {
    expect(summarizeTurnEndEvents([])).toEqual({
      total: 0,
      byDecision: {},
      sessions: 0,
      incompleteSessions: [],
      preambleSessions: [],
    });
  });
});
